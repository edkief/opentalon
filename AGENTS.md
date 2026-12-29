# OpenTalon Agent Development Guide

Self-hosted AI personal agent: Telegram, email, web chat and embed channels; a Next.js dashboard; multi-agent orchestration with stateless specialists; hybrid-RAG vector memory; pg-boss scheduled tasks; React Flow workflows; MCP tools; hot-reload of config and AGENT.md files.

**Stack:** Node 22+, Next.js 16 (App Router), Vercel AI SDK `ai@6`, PostgreSQL + Drizzle, Qdrant, pg-boss, grammY v1, IMAP/SMTP (IDLE), MCP SDK, Tailwind v4 + shadcn/ui, React Flow, Pino. Optional coding harness: pi `>=1.1 <2` over `pi --mode rpc`. Package manager: **pnpm**.

## Running

```bash
pnpm deps            # docker compose up -d: postgres, qdrant, adminer, greenmail, fastembed
pnpm dev             # Next.js dev server
pnpm dev:bot         # Telegram bot (scripts/run-bot.ts)
pnpm chat            # CLI chat (scripts/chat.ts)
pnpm check           # eslint + tsc --noemit
pnpm db:generate | db:migrate | db:push
pnpm test:<name>     # tsx scripts in scripts/test-*.ts; see package.json
```

Env vars: `.env.example`.

## Layout

- `src/app/api/` route handlers; `src/app/dashboard/` dashboard pages
- `src/lib/agent/` LLM execution, specialists, log bus, turn parts, harness glue
- `src/lib/{telegram,email,embed,channels,threads,commands}/` channels and shared chat plumbing
- `src/lib/{memory,tools,scheduler,workflow,soul,config,db,harness,skills,lsp}/`
- `skills/` user skills, `system-skills/` built-in skills (Anthropic SKILL.md format)
- `drizzle/` migrations, `specs/` design docs, `docs/` channel docs, `extensions/pi/` pi extension

## Architecture

### Supervisor and specialists

The supervisor handles user turns and delegates via `spawn_specialist`. Specialists are **stateless**: no Core Memory, no automatic RAG, no memory tools. The supervisor must `memory_recall`/`memory_read` itself and paste relevant excerpts into `context_snapshot`.

Depth: specialists can't spawn specialists, except an agent with `canSpawnSubAgents` and a non-empty `allowedSubAgents` running as a background specialist: it gets `spawn_specialist`/`await_specialists` and may run one more level, waited on inline (hard cap depth 2). A specialist's volatile prompt block holds only the clock and its own todos (scoped to its specialist id); it never sees the supervisor's todos or the chat's running jobs, and `await_specialists` accepts only job ids it spawned.

Background results (#101): each is used **once**. A job that finishes while its spawning supervisor turn still runs is handed to that turn at the next step (`turn-deliveries.ts`, via `prepareStep`) and removed from `turnJobIds`. Each channel passes what is left to `dispatchTurnSpecialists` in a `finally`, **after** its awaited reply write, so the synthesis turn finds the answer in the transcript. Synthesis runs with `llm.synthesisMaxSteps` (default 10), is asked for only what is new, and may reply `NO_REPLY` (`agent/no-reply.ts`): nothing is posted, the run is still stored. Never register a batch before the reply is stored. A `prepareStep` override lasts one step (the SDK rebuilds each step from the initial messages), so anything injected there must be re-applied on every step: add it as a source of `createTurnNotes` (`agent/turn-notes.ts`), which does.

Waiting (#103): a supervisor turn also has `await_specialists` for the jobs it spawned this turn (`agent/supervisor-await.ts`). It waits at most `llm.supervisorAwaitMaxMs` (default 10 min; `timeout_seconds` can only shorten it), ends on graceful or force `/cancel`, and consumes what it returns (the job leaves `turnJobIds`). Unfinished jobs stay owed and the output starts with `Still running`, which the loop breaker treats as a poll. The chat waits meanwhile. Background specialists never take a chat lane: they run in process-wide slots (`concurrency/specialist-slots.ts`), uncapped unless `llm.maxConcurrentSpecialists` is set (read per job; 1 is honoured), so a waiting turn can never sit in front of its own specialist.

Append-only turns (#107): model servers cache a prompt by its prefix, so within a turn each step must send the previous step's messages unchanged plus new ones. The system prompt is fixed for the turn. The clock, todos and running jobs (`agent/volatile-system.ts`) are prepended to the last user message, then repeated in a note at the end when they change (or after 10 minutes); the newest note replaces the older ones, which stay. Notes are user messages, because the Anthropic and Google adapters reject later system messages. The two exceptions: old tool results are compacted in bulk, once that frees `llm.toolResultCompactChars` (`planCompaction` in `agent/middleware.ts`), and `load_tools` still changes the tool list (#108).

History and compaction (#110): between turns, history only grows at the end too. `loadTurnHistory` (`agent/compactor.ts`) loads every row not marked `conversations.compacted`; never window or edit older messages per turn. Once the prompt the *next* turn would start from (`nextPromptTokens` in `agent/compaction-plan.ts`: this turn's first step plus what it adds to the history, not its last step) reaches `llm.compaction.triggerTokens`, `compactAfterTurn` replaces the older turns with one summary row and keeps the newest turns word for word. The summary is asked for as a continuation of the turn's own prompt (same system, tools and model, so it is a cache hit); if that fails, by a separate request on `llm.auxModel`. Only the rows it was made from are marked, in the same transaction as the insert, so a failure, a `/new` or a message arriving meanwhile loses nothing. Compacted rows stay `active` and searchable. Telegram runs it inside the turn's place on the `user` lane, after the reply and after the recovery record is cleared, so messages sent before it ends wait for it; web and email run it unawaited and `loadTurnHistory` waits. `/cancel`, `/new` and `/reset` stop it. One per chat and agent (`claimCompaction`, #62), `/compact` included. Not for embed (`historyLimit`) or pi agents. In-turn tool-result trimming skips replayed history (`replayed` in `agent/middleware.ts`).

Run scope (#105): scheduled and heartbeat runs overlap with the chat's user turns, so each owns its todo list and background jobs through a `runScopeId` (its turn id; `ChatOptions.runScopeId`, `jobs.run_scope_id`). No scope means the conversation: user and synthesis turns use the chat's list and only see jobs with a null scope. Never read todos or running jobs by `chatId` alone for a run that may be scheduled. The list is deleted when the run ends, except after a step-limit stop, where the resumed run takes it over.

### Agents

Each agent has `agents/<id>/AGENT.md` (`## Identity` / `## Soul`), a model with fallback chain, a tool allowlist, a RAG toggle, and `agent.yml` with `executor`: `native` (default, AI SDK loop) or `pi`.

### pi executor (epic #66)

An agent with `executor: pi` runs **every** turn in pi (requires `harness.pi.enabled`):

- **Specialist runs**: all spawn paths (sync, inline background, pg-boss background) call `runHarnessSpecialist` (`src/lib/agent/harness-run.ts`) and get back what a native run returns, so lifecycle events, job records, cancel and truncation are unchanged. pi events become the same `StepEvent`s (`harness-steps.ts`), tagged `harness: 'pi'`.
- **Direct turns** (#93): `LLMExecutor.chat()` hands every non-specialist turn (Telegram, web, email, embed, scheduled tasks, heartbeats, crash recovery) to `runHarnessChat`. It starts a fresh pi with soul, read-only Core Memory, recalled notes, channel context and the transcript (newest `HARNESS_TRANSCRIPT_LIMIT` = 40,000 chars). pi's final answer is the reply, its steps are the turn's `main` steps, `/cancel` aborts it. A pi that can't run is a `[Harness]` error; **never** fall back to the native loop.
- pi has none of OpenTalon's tools (memory writes, delegation, scheduling, todos, skills) and stores no `parts` for replay.
- `agent.yml` also takes `workdir` and `harnessTimeoutMs`.

**Permission gate (#70)**: every pi tool call passes through `harnessTrust` (`harness-gate.ts`):
- `gate` (default): `bash` is asked as `run_shell`; `write`/`edit` behave like the built-in file tools unless `dangerousTools` lists `write_file`/`str_replace_based_edit`; unknown tools are asked as `pi:<tool>`.
- `workdir`: unattended; writes outside workdir blocked (bash not confined).
- `full`: unattended.

"Asked" goes through the spawning channel's `sendApprovalRequest` (from `createSpecialistTools`; for direct turns `ChatOptions.sendApprovalRequest`, else `createChatApprover(chatId)`). pg-boss background specialists (native and pi) ask their origin chat via `createChatApprover` (`src/lib/channels/approval.ts`). Cron/heartbeat runs and workflow agent nodes auto-approve.

### Memory and events

- RAG: dense + sparse (BM25) hybrid search fused with RRF (`memory/retrieve.ts`, `memory/ingest.ts`). Memories are scoped (`private` for DMs, `shared` for groups) and agent-tagged.
- `logBus` (EventEmitter) streams step/specialist/workflow events over SSE. pg-boss queues async jobs. Editing `config.yaml` triggers hot reconfiguration.

## Key modules and invariants

| File | Notes |
|------|-------|
| `agent/llm-executor.ts` | Core chat loop: cache-friendly prompts, fallback chains, aux routing, RAG injection. tsx can't load it, so tests check it as source invariants |
| `agent/specialist.ts` | Spawns specialists (sync, or async via pg-boss) |
| `agent/turn-deliveries.ts`, `agent/specialist-batch.ts` | Mid-turn delivery of finished background jobs; batching and dispatch of the rest to a synthesis turn (prompt in `synthesis-prompt.ts`) |
| `agent/turn-notes.ts`, `agent/volatile-system.ts` | Append-only mid-turn notes (#107) and the turn state they report (#55) |
| `agent/compactor.ts`, `agent/compaction-plan.ts` | Automatic compaction and `/compact` (#110): when, how much, the summary call, one at a time. The chat notice is `telegram/compaction-notice.ts` |
| `agent/turn-parts.ts` | `buildTurnParts` stores tool calls/results on the assistant row (`conversations.parts`); `toModelMessages` replays them. Replay capped (#85): 2,000 chars per output, 20,000 per turn, newest first; cuts are marked and call/result pairs stay matched. Stored row keeps everything |
| `agent/harness-steps.ts` | `HarnessStepFolder`: one `StepEvent` per model call; retry/compaction/failure/abort become marker steps (finishReason `retry`/`compaction`/`error`/`aborted`); gate decisions land on the tool call as `permission` |
| `db/pg-safe.ts` | `pgSafe`/`pgSafeText` replace NUL bytes and unpaired surrogates with U+FFFD before every `conversations`/`conversation_steps` write; `truncateText` never splits a surrogate pair (#83) |
| `db/conversation.ts` | `addMessage` never throws: on failure retries without `parts`, then emits an error step (`Reply could not be stored: …`) so the turn shows **failed** (#84) |
| `concurrency/turn-queue.ts` | Per-chat queue with two independent lanes (#99). `user`: Telegram user turns, live and recovered, one at a time so each sees the previous answer. `default`: scheduled, heartbeat and synthesis turns, embed turns. Background specialists use `specialist-slots.ts` instead (#103). Never put user turns on `default` (they'd wait for every specialist), and never queue what a running turn may be blocked on (guidance answers, approvals, `/cancel`) |
| `concurrency/specialist-slots.ts` | Process-wide FIFO slots for background specialists (#103). Cap = `llm.maxConcurrentSpecialists`, none when unset; a job cancelled while queued is skipped. The pg-boss one-off handler only hands jobs off, so its `localConcurrency` is not a cap |
| `agent/abort-race.ts` | `raceAbort`: a force `/cancel` ends a user turn without waiting for the running tool, which may still finish on its own |
| `telegram/message.ts`, `telegram/resume-turn.ts` | `executeTurn` queues, `runTurn` runs; transcript writes are awaited so the next turn sees them. With `llm.resumeTurnsOnRestart`, turns are recorded when queued and all resumed oldest first (`recovery-plan.ts`: age limit, global cap) |
| `telegram/attachments.ts` | Inbound photos/documents/voice/audio/video (#97): downloaded into the workspace inbox, described in a note appended to the user text; images go on the current `Message.images` only (never stored), so history, crash recovery and pi get the note. Albums (`media_group_id`) are buffered 1.5 s into one turn. Groups still need a @mention (in the caption) or reply |
| `telegram/scheduled-task.ts` | `runScheduledTask`: scheduled tasks, heartbeats, pg-boss background specialists. A crashed scheduled run is posted to the chat (#95); heartbeat and synthesis crashes are not |
| `telegram/scheduled-prompt.ts` | Scheduled run message and `QUIET_REPLY_RULE` (#95, resumed runs too): a run replies `NO_REPLY` only when its task description asks for quiet and that case applies. Nothing is posted, the run is still stored. Step-limit stops always post. Heartbeats keep `HEARTBEAT_OK` |
| `telegram/scheduled-resume.ts` | Step-limit resume (#86): `resume_run_<runId>_<n>` queues a one-off run of the same task/agent/chat replaying the stopped turn with `n` steps (`TaskData.resumeOfRunId`/`maxSteps`). Heartbeats get **Close task** only; legacy `resume_main_*` buttons say resume isn't available |
| `email/imap-manager.ts`, `email/process-inbound.ts` | IMAP IDLE, resync; inbound dedup and threading |
| `tools/built-in.ts` | Resolves which built-in tool families are injected per request |
| `tools/registry.ts` | MCP client registry; also registers Playwright MCP (`@playwright/mcp`, stdio) when `tools.browser.enabled` |
| `tools/talonpress-policy.ts` | Which `@talonpress/mcp-tools` tools and actions an agent gets (`enableDangerousTools`) and which ask (`dangerousTools`). Lists what is **safe**, so new library tools stay off until listed |
| `tools/loop-breaker.ts` | Blocks repeated identical tool calls, per execution context |
| `workflow/engine.ts` | Stateless workflow engine. Node types: `agent`, `parallel`, `condition` (JS expression), `hitl`, `input`, `output` |
| `soul/soul-manager.ts` | AGENT.md parsing, snapshots, hot-reload |
| `config/config-manager.ts` | config/secrets hot-reload; `config/secret-refs.ts` resolves `${secrets.…}` |
| `scheduler/index.ts` | pg-boss singleton and scheduling API |

### Harness (`src/lib/harness/`)

The pi adapter is vendored from edkief/ralph; keep each file's provenance header and stay close to Ralph so fixes flow both ways.

| File | Notes |
|------|-------|
| `events.ts` | Harness-neutral events and `HarnessError` |
| `pi/rpc.ts` | `PiProcess`: JSONL client for `pi --mode rpc`; child tied to OpenTalon's lifetime (`process-guard.ts`) |
| `pi/translate.ts` | pi frames → harness events (pi 1.1 `agent_settled`, retry, overflow compaction) |
| `pi/session.ts` | `PiSession`: one process per session; cancels extension dialogs |
| `pi/task.ts` | `runPiTask`: one task per pi process; system prompt via `--append-system-prompt` file, first model pi accepts, summed usage, `AbortError` on cancel |
| `pi/prompt.ts` | Specialist prompt (Role / Soul / Context from Supervisor / Result Contract from `agent/result-contract.ts`) and direct-turn prompt (Role / Soul / Core Memory / Context / Recalled notes / Conversation; no Result Contract) |
| `pi/gate.ts` | `extensions/pi/opentalon-gate.mjs` (`--extension`) sends each tool call as an `opentalon:gate` dialog answered by a `GateHandler`. Refuses a pi lacking `opentalon-gate` in `get_commands`. **Fails closed**: no handler blocks every call |
| `pi/version.ts` | `PI_VERSION_RANGE` and `checkPi()`; `pi/startup.ts` warns at boot if enabled but unusable |
| `pi/provider-env.ts` | Provider → pi key env var (google is `GEMINI_API_KEY`); custom `secrets.providers[]` unsupported |

Tests: `test:pi-translate`, `test:pi-session`, `test:pi-task`, `test:pi-gate`, `test:agent-executor`, `test:harness-steps`, `test:harness-chat` (fixtures and `fake-pi.mjs` in `scripts/fixtures/pi/`). Real pi smoke test: `pnpm pi:smoke "<prompt>"`. New pi version: re-record fixtures (`scripts/fixtures/pi/README.md`) and widen `PI_VERSION_RANGE`.

Other tests: `test:talonpress-tools` (pure; TalonPress opt-in and approvals), `test:turn-deliveries` (pure; mid-turn delivery, dispatch order, synthesis), `test:supervisor-await` (pure; slots, supervisor waits), `test:turn-queue`, `test:turn-recovery` and `test:cancellation` (pure), `test:scheduled-resume` (pure fakes), `test:scheduled-quiet` (pure; silent scheduled runs, failure posts), `test:turn-data` (pure), `test:prompt-prefix` (pure; consecutive steps only add to the prompt, checked on real adapters' request bodies), `test:compaction` (pure; history stability across turns, trigger, failures, concurrency), `test:compaction-db` (needs a migrated Postgres, else skips), `test:todo-loop` (state notes and run-scope isolation; run without `DATABASE_URL`), `test:turn-data-db` and `test:run-scope-db` (need a migrated Postgres in `DATABASE_URL`, else skip).

## Configuration

YAML in the workspace dir (`config.yaml`, `secrets.yaml`). Non-obvious keys:

```yaml
llm:
  model: "anthropic/claude-sonnet-4-5"
  fallbacks: [...]
  maxSteps: 10
  synthesisMaxSteps: 10             # step cap of a synthesis turn (background results after the reply)
  supervisorAwaitMaxMs: 600000      # longest one supervisor await_specialists call blocks
  toolResultCompactChars: 32000     # compact old tool results in bulk, once that frees this many chars; 0 = each as it leaves toolResultWindow
  compaction:                       # summarise older messages of a long chat (#110)
    enabled: true
    triggerTokens: 150000           # size of the prompt the next turn would start from
    keepRecentTokens: 12000         # newest turns kept word for word
    modelTriggerTokens: { "provider/model": 90000 }  # optional lower limits; the lowest among an agent's models applies
  maxConcurrentSpecialists: 2       # optional process-wide cap on background specialists; unset = no cap
  pricing:                          # USD per 1M tokens, keyed "provider/model"
    "anthropic/claude-sonnet-4-5": { input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 }
    # reasoning billed as output; cacheRead/cacheWrite default to input rate
tools:
  allowlist: "*"
  dangerousTools: ["run_shell"]     # need approval (MCP tools; pi write/edit as write_file/str_replace_based_edit). Built-in run_shell always asks unless allowlisted
  commandTimeoutMs: 30000           # run_shell foreground kill
  maxWaitMs: 600000                 # max single wait_for
  agentWorkspace: "/workspace"
  skillsDir: "/workspace/skills"
  loopBreaker: { enabled: true, repeats: 3, window: 6, requireIdenticalOutput: true, outputHashChars: 0 }
  browser: { enabled: false }
  talonpress:
    url: ...                        # enables the talonpress_* tools
    enableDangerousTools: false     # true adds delete, deploy, writes, restore, purge, transfer; dangerousTools can then make them ask
  mcpServers: [...]
telegram:
  attachments:                      # inbound files (#97)
    enabled: true                   # save to <agentWorkspace>/inbox/telegram/<chatId>/ and add a note to the user message
    vision: true                    # also pass jpeg/png/gif/webp to the model as image parts (current turn only; turn off for non-vision models)
    maxBytes: 20971520              # default and hard cap: 20 MB (Bot API download limit)
harness:
  pi:
    enabled: false                  # required for executor: pi; startup check is warn-only
    binary: "pi"
    thinking: medium                # off|minimal|low|medium|high|xhigh
    trustProject: false             # true passes --approve (loads the checkout's .pi extensions)
    sessionDir: ...                 # default <agentWorkspace>/.harness/pi/sessions
```

**Secret references**: `config.yaml` is plaintext and dashboard-visible, so put credentials in `secrets.yaml` (user-defined ones under `custom:`) and reference them as `${secrets.custom.mcp.myservice.token}`. Resolved in memory at load; the file keeps the reference. An exact single reference keeps the secret's type; embedded references are stringified; unresolved ones stay verbatim and are logged.

## Built-in tools

| Family | Tools |
|--------|-------|
| Terminal | `run_shell` (returns when the shell exits, so `cmd > log 2>&1 &` doesn't block), `wait_for` (pid exit / file / log match, up to `maxWaitMs`; timeouts don't count toward the loop breaker), `read_file`, `str_replace_based_edit`, `fuzzy_patch` |
| Skills | `skill_list`, `skill_get`, `skill_save`, `skill_add_script`, `skill_delete` |
| Web | `web_search` (Brave), `web_fetch` |
| Memory | `memory_recall`, `memory_read`, `memory_append`, `memory_delete` |
| Scheduling | `schedule_task`, `schedule_once`, `list_scheduled_tasks`, `delete_scheduled_task`, `enable_/disable_scheduled_task`, `execute_scheduled_task_now` |
| Todo | `todo_create`, `todo_add` (strings or `{text}`), `todo_update`, `todo_clear` |
| Other | `request_secret`, `resume_specialist`, `request_guidance` |

## API notes

- `/api/specialist/*`: the Orchestration page prefers stored status over a stale live `running` entry and re-fetches on stream reconnect (#87).
- `/api/turn/cancel`: graceful or force cancel of a chat's running turn.
- `/api/metrics`: counts `conversations` plus `conversation_steps` with phase `specialist` (native and pi); pg-boss background specialists aren't counted yet.

## Design decisions

- Drizzle over Prisma; pg-boss over Redis; YAML config; MCP for tools; SSE over WebSockets.
- `/workspace` is a persistent volume that survives pod restarts.
- **Restart = dead jobs.** Jobs run in-process. At startup `failInterruptedJobs` (`src/lib/db/jobs.ts`) fails any job left `running` (or `pending` but no longer in pg-boss), errors its `specialist_runs` row and lets its batch dispatch. Assumes one worker process per deployment. The leak reaper (`scheduler/leak-reaper.ts`) runs every 10 min and fails any `running` job missing from `cancellationRegistry` on two consecutive sweeps.
