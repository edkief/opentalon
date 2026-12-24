# OpenTalon

A self-hosted AI personal agent framework combining Telegram messaging, a web-based control plane dashboard, multi-agent orchestration, persistent vector memory (RAG), scheduled task automation, and visual workflow editing.

## Features

- **Telegram Bot Interface** — Command handlers, message processing, and rich HTML formatting via grammY v1.x
- **Email Channel** — IMAP/SMTP integration with near-realtime IDLE support, automatic threading, and whitelist filtering
- **Multi-Agent System** — Multiple simultaneous agents, each with their own Soul.md personality and Identity.md config, hot-reloadable without restart
- **Hybrid RAG Memory** — Dense + sparse (BM25) vector search with Reciprocal Rank Fusion retrieval via Qdrant; scoped private/shared memories
- **Visual Workflow Editor** — React Flow canvas with agent, parallel, condition, HITL, and code node types; stateless engine safe across pod restarts
- **Specialist Sub-Agents** — Supervisor spawns transient stateless specialists via pg-boss job queue; specialists can't delegate further unless their agent opts in (hard cap depth 2)
- **MCP Tool Registry** — Model Context Protocol for extensible custom tools alongside 30+ built-in tools
- **Skill Library** — File-based skill definitions (SKILL.md format) with supporting scripts
- **Web Dashboard** — Config editor, log viewer, memory explorer, metrics, soul editor, workflow builder, and more
- **Scheduled Tasks** — pg-boss-backed cron and one-shot job scheduling. Say when a task should stay quiet (e.g. "only message me if the check fails") and those runs post nothing
- **Secure Secrets** — One-time web links for requesting sensitive values from users; secrets.yaml for persistent credentials
- **Real-Time Streaming** — SSE log streaming, specialist event streaming, and workflow execution streaming
- **Multi-Provider LLM** — Anthropic, OpenAI, Mistral, Google, Minimax, and OpenAI-compatible backends via Vercel AI SDK with fallback chains

## Tech Stack

| Component | Technology |
|-----------|------------|
| Runtime | Node.js 22+ |
| Framework | Next.js 16.x (App Router) |
| LLM SDK | Vercel AI SDK (`ai@6.x`) |
| Vector DB | Qdrant |
| Relational DB | PostgreSQL via Drizzle ORM |
| Telegram | grammY v1.x |
| Email | IMAP/SMTP (IDLE capable) |
| Tool Standard | Model Context Protocol (MCP) SDK |
| Task Queue | pg-boss |
| Styling | Tailwind CSS v4 + Shadcn/ui |
| Workflow | React Flow |
| Logging | Pino |
| Embeddings | BAAI/bge-large-en-v1.5 via local FastEmbed service |
| Coding harness | [pi](https://github.com/badlogic/pi-mono/tree/main/packages/coding-agent) `>=1.1 <2`, over its RPC mode (optional) |

## Architecture

### Supervisor-Specialist Pattern

The main agent ("Supervisor") handles user interactions and delegates complex tasks to transient "Specialist" sub-agents. Specialists are strictly stateless: they receive no Core Memory injection, no automatic RAG retrieval, and have no memory tools. All task-relevant context arrives via the supervisor's `context_snapshot` argument — the supervisor is responsible for retrieving relevant memory and pasting excerpts into the snapshot. Specialists cannot spawn further specialists unless their agent opts in with `canSpawnSubAgents` and `allowedSubAgents` (hard cap: depth 2).

### Hybrid RAG

Vector memory uses dense + sparse (BM25) hybrid search with Reciprocal Rank Fusion (RRF) for retrieval. Memories are scoped (`private` for DMs, `shared` for groups) and tagged per agent.

### Event-Driven Design

- `logBus` (EventEmitter) streams step events, specialist events, and workflow events via SSE
- `pg-boss` handles async job queuing and reliable scheduling across processes
- `config.yaml` and `Soul.md` hot-reload without requiring a server restart

## Prerequisites

- Node.js 22+ (use [nvm](https://github.com/nvm-sh/nvm): `nvm use 22`)
- pnpm (`npm install -g pnpm`)
- Docker + Docker Compose

## Quick Start

```bash
# 1. Clone and install
git clone <repo-url>
cd openpincer
pnpm install

# 2. Configure environment
cp .env.example .env
# Edit .env with your values (see Environment Variables below)

# 3. Start infrastructure services
pnpm run deps

# 4. Run database migrations
npx drizzle-kit push

# 5. Start the Next.js dashboard
pnpm run dev

# 6. Start the Telegram bot (separate terminal)
pnpm run dev:bot
```

Open [http://localhost:3000](http://localhost:3000) to access the dashboard.

## Environment Variables

Credentials are preferably managed via `secrets.yaml` in your workspace (editable from the dashboard). The following `.env` variables are required for infrastructure:

| Variable | Description | Required |
|----------|-------------|----------|
| `DATABASE_URL` | PostgreSQL connection string | Yes |
| `QDRANT_URL` | Qdrant REST API URL | Yes |
| `FASTEMBED_URL` | Local embedding service URL | Yes |
| `FASTEMBED_DIM` | Embedding dimensions (must match model) | Yes |
| `AGENT_WORKSPACE` | Path for agent files; defaults to `cwd` | No |
| `DASHBOARD_PASSWORD` | Web dashboard authentication password | Yes |
| `ANTHROPIC_API_KEY` | Fallback if not set in secrets.yaml | No |
| `OPENAI_API_KEY` | Fallback if not set in secrets.yaml | No |
| `TELEGRAM_BOT_TOKEN` | Bot token from @BotFather | Yes (bot) |
| `TELEGRAM_OWNER_ID` | Your Telegram user ID | Yes (bot) |
| `TELEGRAM_USE_LONG_POLLING` | Set `true` for local dev without a public URL | No |
| `BRAVE_API_KEY` | For `web_search` tool | No |

See `.env.example` for the full list.

## Infrastructure Services (Docker Compose)

| Service | Port | Purpose |
|---------|------|---------|
| PostgreSQL 16 | 5432 | Relational data, job queue |
| Qdrant | 6333 (REST), 6334 (gRPC) | Vector memory |
| FastEmbed | 8000 | Local embedding generation |
| Adminer | 8080 | Database GUI (optional) |

```bash
pnpm run deps        # Start all services
pnpm run deps:down   # Stop all services
```

## Dashboard

Access at [http://localhost:3000/dashboard](http://localhost:3000/dashboard) after setting `DASHBOARD_PASSWORD`.

| Page | Purpose |
|------|---------|
| `/dashboard/agents` | Create and manage agents; configure model, tools, RAG, soul |
| `/dashboard/config` | Edit `config.yaml` and `secrets.yaml` via Monaco editor |
| `/dashboard/logs` | Splunk-like real-time log viewer with level/component filters |
| `/dashboard/memory` | Browse, search, and delete vector memories |
| `/dashboard/metrics` | Usage metrics: cached/non-cached token counts, cost estimates, heatmap, charts, job outcomes, and email sync controls |
| `/dashboard/orchestration` | Workflow overview and run monitoring |
| `/dashboard/scheduled-tasks` | View and manage cron/one-shot scheduled jobs |
| `/dashboard/secrets` | Manage credentials via secure one-time links |
| `/dashboard/skills` | Browse the skill library |
| `/dashboard/soul` | Edit Soul.md personality with snapshot support |
| `/dashboard/workflows` | Visual workflow builder, run history, HITL approval |

## Telegram Bot

```bash
# Development (long-polling, no public URL needed)
TELEGRAM_USE_LONG_POLLING=true pnpm run dev:bot

# Production (webhook mode, runs inside Next.js process)
pnpm run start
```

**Bot Commands:**

| Command | Description |
|---------|-------------|
| `/listagents` | List all available agents |
| `/agent <name>` | Switch active agent for this chat |
| `/help` | Show help information |

## Multi-Agent System

Each agent has:
- `agents/<id>/Soul.md` — Personality, response style, and system prompt
- `agents/<id>/Identity.md` — Name, description, and configuration
- Configurable LLM model with fallback chain
- Per-agent tool allowlists
- Per-agent RAG toggle

Agents are managed from the dashboard at `/dashboard/agents`. The active agent per chat is persisted in PostgreSQL.

## Visual Workflow Editor

Build automated pipelines at `/dashboard/workflows` using React Flow.

| Node Type | Description |
|-----------|-------------|
| `agent` | Spawns a specialist with a task template and optional context |
| `parallel` | Fan-out signal — enqueues all downstream nodes simultaneously |
| `condition` | Evaluates a JavaScript boolean expression to route the workflow |
| `hitl` | Pauses execution until a human approves or rejects via the dashboard |
| `code` | Executes arbitrary JavaScript against accumulated run context |

Workflow runs are tracked in PostgreSQL and can be streamed in real-time via SSE.

## Built-in Tools

| Category | Tools |
|----------|-------|
| Shell | `run_shell`, `read_file`, `str_replace_based_edit`, `fuzzy_patch` |
| Skills | `skill_list`, `skill_get`, `skill_save`, `skill_add_script`, `skill_delete` |
| Web | `web_search` (Brave), `web_fetch` |
| Memory | `memory_recall`, `memory_read`, `memory_append`, `memory_delete` |
| Secrets | `request_secret` |
| Scheduling | `schedule_task`, `schedule_once`, `list_scheduled_tasks`, `delete_scheduled_task` (recurring and not-yet-started one-off tasks), `enable_scheduled_task`, `disable_scheduled_task`, `execute_scheduled_task_now` |
| Todo | `todo_create`, `todo_add`, `todo_update`, `todo_clear` |
| Guidance | `request_guidance` |
| Specialist | `resume_specialist` |

Headless browser tools (`browser_navigate`, `browser_click`, `browser_snapshot`, `browser_take_screenshot`, ...) are provided by the Playwright MCP server over stdio — enable it with `tools.browser.enabled: true` in `config.yaml`.

Additional tools can be registered via MCP servers configured in `config.yaml`.

## Skill Library

Skills extend agent capabilities using the SKILL.md format. Each skill lives in `skills/<name>/`:

```
skills/
├── my-skill/
│   ├── SKILL.md     # Skill definition (name, description, tool definitions)
│   └── script.sh   # Supporting scripts
```

Skills can be browsed, created, and edited via the dashboard or the built-in skill tools.

The container also ships immutable system skills from `/app/system-skills`. They are
merged into the library at runtime; a workspace skill with the same name overrides
the built-in copy. The initial set includes safe `config.yaml` editing and live API
discovery via the Swagger-compatible document at `/api/openapi`.

## Configuration

Two YAML files live in `AGENT_WORKSPACE`:

- **`config.yaml`** — LLM model, temperature, memory settings, tool allowlists, MCP servers; safe to commit
- **`secrets.yaml`** — API keys and credentials; gitignored

Both files support hot-reload — changes take effect without restarting the server.

### Referencing secrets from `config.yaml`

Since `config.yaml` is plaintext (and editable from the dashboard), keep credentials
in `secrets.yaml` and reference them from any string in `config.yaml` with
`${secrets.<dot.path>}` interpolation. References are resolved in memory when the
config loads — the file on disk keeps the placeholder, so nothing sensitive lands in
`config.yaml`. Put your own values under the freeform `custom:` section:

```yaml
# secrets.yaml
custom:
  mcp:
    myservice:
      token: s3cr3t

# config.yaml
tools:
  mcpServers:
    - name: myservice
      url: "https://example.com/mcp"
      headers:
        Authorization: "Bearer ${secrets.custom.mcp.myservice.token}"
```

A string that is *exactly* one reference keeps the secret's original type (a numeric
secret stays a number); a reference embedded in a larger string is substituted in
place; an unresolved reference is left as-is and logged. Paths may also target the
built-in secret sections (e.g. `${secrets.git.pat}`), but `custom.*` is the recommended
namespace for your own values.

```yaml
# config.yaml example
llm:
  model: "anthropic/claude-sonnet-4-5"
  fallbacks: ["openai/gpt-4o"]
  temperature: 0.7
  maxSteps: 10
  # Optional cost rate card for dashboard cost estimates. USD per 1M tokens,
  # keyed by "provider/model". Seed it from the metrics page (pulls current
  # rates from OpenRouter), then edit. cacheRead/cacheWrite default to the
  # input rate when omitted.
  pricing:
    "anthropic/claude-sonnet-4-5":
      input: 3.0
      output: 15.0
      cacheRead: 0.3
      cacheWrite: 3.75
memory:
  enabled: true
tools:
  allowlist: "*"
  dangerousTools: ["run_shell"]
```

### Coding harness (pi)

An agent can run in the [pi](https://github.com/badlogic/pi-mono/tree/main/packages/coding-agent)
coding agent instead of OpenTalon's own tool loop (epic [#66](https://github.com/edkief/opentalon/issues/66)).
An agent set to pi always runs in pi:

- **As a specialist.** The supervisor delegates exactly as before, `spawn_specialist(agent_id: "coder")`.
  Background mode, cancel, timeouts and the job record behave as for any specialist.
- **When talked to directly** ([#93](https://github.com/edkief/opentalon/issues/93)): on Telegram, web chat,
  email and embed, and in its scheduled tasks and heartbeats. Each turn hands the message to a fresh pi
  process, with the agent's soul, Core Memory (read-only), the notes recalled for the message, the channel
  context and the conversation so far (the newest 40,000 characters). pi runs its own loop to the end, and
  its final answer is the reply; no OpenTalon model call runs before or after it, and `llm.maxSteps` doesn't
  apply. `/cancel` stops pi at once (there is no step to finish gracefully), and `harnessTimeoutMs` bounds the
  turn. If pi can't run (not enabled, not installed, no model it can use), the turn fails with the reason; it
  never falls back to the native loop.

pi has none of OpenTalon's own tools, so a pi agent can't save to memory, delegate to other agents, schedule
tasks, keep a todo list or load skills. Each turn starts afresh: pi sees earlier turns' messages, not its
own earlier tool calls. The Docker image installs a pinned pi.

Turn the harness on in `config.yaml`, then choose pi for an agent in the dashboard (**Agents → Executor**) or
in its `agents/<id>/agent.yml`:

```yaml
# config.yaml
harness:
  pi:
    enabled: true          # check at startup that pi is installed and supported (warn-only)
    binary: "pi"           # default; npm install -g @earendil-works/pi-coding-agent
    thinking: medium       # optional: off | minimal | low | medium | high | xhigh
    trustProject: false    # default; true passes --approve, which loads the checkout's .pi extensions
    # sessionDir defaults to <tools.agentWorkspace>/.harness/pi/sessions
```

```yaml
# agents/coder/agent.yml
executor: pi                 # default: native
model: anthropic/claude-sonnet-4-5
workdir: checkouts/app       # optional; absolute, or relative to the agent workspace (default: the workspace)
harnessTimeoutMs: 2700000    # optional; replaces llm.specialistTimeoutMs for this agent (min 60000)
harnessTrust: workdir        # optional; gate (default) | workdir | full, see below
```

#### Permission gate

pi has no permission prompt of its own, so OpenTalon loads a small pi extension
(`extensions/pi/opentalon-gate.mjs`) into every pi process. It puts each tool call to OpenTalon before it
runs, and the call runs only on an explicit allow ([#70](https://github.com/edkief/opentalon/issues/70)).
It fails closed: an unreadable request, no answer, a timeout or an error blocks the call, and a pi process
that did not load the extension is refused at startup. A blocked call tells the agent why (denied, timed
out, outside the working directory), and every call shows its decision in the thought stream.

What pi may do unasked is the agent's `harnessTrust`:

| `harnessTrust` | pi `bash` | pi `write` / `edit` | pi `read` / `ls` / `find` / `grep` | other pi tools |
|---|---|---|---|---|
| `gate` (default) | asked, as `run_shell` | run; asked if `dangerousTools` lists `write_file` / `str_replace_based_edit` | run | asked, as `pi:<tool>` |
| `workdir` | run | run inside `workdir`; **blocked** outside it (symlinks followed) | run | run |
| `full` | run | run | run | run |

`gate` treats pi's tools as their OpenTalon counterparts, so no new config is needed: `bash` is
`run_shell`, `write` is `write_file`, `edit` is `str_replace_based_edit`. "Asked" means what the channel
the task came from does for `run_shell`. A tool `tools.allowlist` covers runs at once (with
`allowlist: "*"`, `gate` is unattended too). Otherwise Telegram shows the Approve / Deny keyboard, waiting
`tools.approvalTimeoutMs`, and web chat, email and embed skip the call. Background specialists ask the
chat they were spawned from in the same way, and so does a pi agent talked to directly. Workflow agent
nodes and scheduled tasks and heartbeats approve, as their native tools run unasked.

For unattended runs use `workdir` (bash is not confined, only file writes are) or `full`.


pi gets the agent's model chain (the first model pi accepts runs the task) and each provider's key from
`secrets.yaml`, so nothing needs configuring in pi itself. Supported providers: anthropic, openai, google,
mistral, minimax; custom OpenAI-compatible providers aren't supported by the pi harness yet.

A pi run shows up like a native specialist ([#69](https://github.com/edkief/opentalon/issues/69)): one step per
model call, with reasoning, tool calls and results, on the turn canvas and the Orchestration page, live with
`llm.progressiveSteps` and after a reload. Provider retries, compactions and a pi that fails or exits mid-run
are steps of their own. A **pi** badge marks the specialist and its steps. Token usage counts in `/api/metrics`,
priced by `llm.pricing`. The cost pi reports itself is shown next to that estimate.

To try an installed pi with this config, run `pnpm pi:smoke "<prompt>" [--cwd <dir>] [--model provider/id] [--trust gate|workdir|full]`.
It prints each step, tool call, gate decision and result, token usage and the outcome. `--trust` defaults
to `workdir`; under `gate` it asks for approvals on the terminal. Here pi uses its own
credentials (its environment variables or `~/.pi` auth).

## Database

Key Drizzle ORM tables:

| Table | Purpose |
|-------|---------|
| `conversations` | Chat history per chatId/agentId with token tracking |
| `jobs` | Background specialist and scheduled task jobs |
| `agent_state` | Active agent per chat |
| `workflows` | Workflow definitions (JSONB nodes/edges) |
| `workflow_runs` | Workflow execution runs |
| `workflow_run_nodes` | Per-node execution state |
| `workflow_hitl_requests` | Human-in-the-loop approval requests |
| `secret_requests` | Secure one-time secret request flow |
| `user_inputs` | User guidance request queue |

```bash
npx drizzle-kit generate   # Generate migration files
npx drizzle-kit push       # Apply migrations to database
```

## Development Scripts

```bash
pnpm run dev          # Start Next.js dev server (port 3000)
pnpm run dev:bot      # Start Telegram bot (long-polling)
pnpm run build        # Production build
pnpm run start        # Production server
pnpm run check        # Lint + type check
pnpm pi:smoke "…"     # Run one prompt through the pi coding harness
pnpm run deps         # Start Docker services
pnpm run deps:down    # Stop Docker services
```

## Project Structure

```
openpincer/
├── assets/                    # Static assets (soul snapshots, etc.)
├── drizzle/                   # Database migration files
├── scripts/
│   └── run-bot.ts            # Telegram bot entry point
├── skills/                   # Agent skill definitions (SKILL.md format)
├── specs/                    # Project specification documents
├── src/
│   ├── app/
│   │   ├── api/              # 50+ REST API route handlers
│   │   └── dashboard/        # Web dashboard pages
│   ├── components/           # Shared React components + Shadcn/ui
│   ├── hooks/                # Custom React hooks
│   └── lib/
│       ├── agent/            # LLM executor, specialist, middleware, log-bus
│       ├── config/           # YAML config management + hot-reload
│       ├── db/               # Drizzle ORM schema and queries
│       ├── memory/           # Qdrant hybrid RAG (dense + sparse + RRF)
│       ├── scheduler/        # pg-boss singleton + scheduling API
│       ├── skills/           # Skills manager
│       ├── soul/             # Soul.md + identity management + agent registry
│       ├── tools/            # MCP registry + 30+ built-in tools
│       ├── telegram/         # grammY bot handlers
│       └── workflow/         # Stateless workflow orchestration engine
├── docker-compose.yaml
├── drizzle.config.ts
└── package.json
```

## License

MIT
