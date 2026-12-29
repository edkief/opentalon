import { z } from 'zod';

export const ConfigSchema = z.object({
  timezone: z.string().optional()
    .describe('Timezone for scheduled tasks (e.g. "America/New_York", "Europe/London", "UTC"). Default: UTC.'),
  llm: z
    .object({
      model: z.string().optional().describe('Primary model in "provider/model" format, e.g. "anthropic/claude-sonnet-4-5"'),
      fallbacks: z.array(z.string()).optional().describe('Ordered fallback models in "provider/model" format, e.g. ["openai/gpt-4o", "mistral/mistral-large-latest"]'),
      auxModel: z.string().optional().describe('Cheaper model in "provider/model" format used for auxiliary/control turns (todo-check, max-steps summary, history gist, compaction). Falls back to the primary model when unset. These turns are constrained instruction-following tasks, not full conversational turns, so a smaller/cheaper model is usually sufficient. It is NOT used for the finalise turn, which is a compute turn and runs on the agent\'s main model unless that agent sets its own finaliseModel.'),
      gistStructuredOutput: z.boolean().optional().describe('Whether history-gist generation may use native structured outputs (generateObject / JSON-schema response_format). Default true. Set false when your gist model (usually auxModel) does not support the responseFormat feature — e.g. MiniMax — to skip the structured attempt and go straight to the text+JSON-parse fallback, avoiding a wasted call per turn. On a structured failure the model is auto-marked for the text fallback for the rest of the process regardless of this flag.'),
      temperature: z.number().min(0).max(2).optional().describe('Sampling temperature (0-2, default 0.7). Precedence: per-call executor override -> per-agent soul.yaml temperature -> this global value -> 0.7 default. Auxiliary control turns (max-steps summary, finalise, todo-check) always use a low fixed temperature (0.2) regardless of this setting, since they are instruction-following tasks rather than creative chat.'),
      maxSteps: z.number().int().min(1).max(200).optional().describe('Max tool-use steps per request (default 10)'),
      supervisorAwaitMaxMs: z.number().int().min(10_000).max(3_600_000).optional().describe('Longest a supervisor\'s await_specialists call may block, in milliseconds (default 600000 = 10 minutes). The chat waits meanwhile (later Telegram messages queue behind the turn); a job still running at the limit keeps going and its result arrives later.'),
      synthesisMaxSteps: z.number().int().min(1).max(200).optional().describe('Max tool-use steps of a synthesis turn, the supervisor turn that receives background specialist results after the turn that spawned them has replied (default 10). It relays and reviews the results, and may reply NO_REPLY when the earlier reply already covered them; more work should go to a new specialist.'),
      maxTokens: z.number().int().min(256).max(65536).optional().describe('Max output tokens per LLM request. Leave unset to use provider default. Increase if you see finishReason: length errors.'),
      maxResume: z.number().int().min(1).max(20).optional().describe('Max agent resume to prevent infinite resume loops (default 5)'),
      resumeTurnsOnRestart: z.boolean().optional().describe('Recover in-flight agent turns after a restart. When on, each user-initiated turn is recorded when its message arrives and cleared when it completes; a turn still marked in-flight on startup, running or waiting, is re-driven in order, replaying already-executed steps (from conversation_steps) so it continues rather than restarts. Off by default. Telegram turns only for now.'),
      resumeTurnsMaxAttempts: z.number().int().min(1).max(10).optional().describe('Max times startup recovery will retry a single in-flight turn before abandoning it, so a turn that reliably crashes the process cannot crash-loop (default 3). Only used when resumeTurnsOnRestart is enabled.'),
      resumeTurnsMaxAgeMinutes: z.number().int().min(1).max(1440).optional().describe('Only resume in-flight turns interrupted within this many minutes of startup — a spurious restart recovery is seconds-to-minutes old (default 10). Older rows are swept (cleared, not resumed), so a leaked or stale record can never trigger a surprise replay days later. Only used when resumeTurnsOnRestart is enabled.'),
      resumeTurnsMaxRecovered: z.number().int().min(1).max(200).optional().describe('Global cap on how many turns startup recovery will resume in one boot (default 20). After the recency filter, if more turns still survive than this, only the newest are resumed and the rest are swept — a backstop so a pathological pile-up cannot flood every chat at once. Only used when resumeTurnsOnRestart is enabled.'),
      showThinking: z.boolean().optional().describe('Include <think>...</think> reasoning tokens in responses (default: false). Enable if you want to see the model\'s chain-of-thought.'),
      debugContextSize: z.boolean().optional().describe('Log a ranked per-section token attribution table for every outgoing LLM request (system prompt, message history, RAG context, and per-tool schema sizes incl. MCP). Dev/diagnostic aid for shrinking idle context; off by default. Also enabled by the DEBUG_CONTEXT_SIZE env var; set DEBUG_CONTEXT_EXACT to additionally calibrate against Anthropic\'s count_tokens API.'),
      progressiveSteps: z.boolean().optional().describe('Stream each agent step through thinking → responding → done stages in the thought stream / turn viewer, instead of one bundled event (default: false). Uses streamText under the hood.'),
      toolResultWindow: z.number().int().min(1).max(20).optional().describe('Number of most-recent tool-result messages to keep at full fidelity (default 3). Older results are compressed to toolResultHeadChars, in bulk (see toolResultCompactChars).'),
      toolResultMaxChars: z.number().int().min(256).max(100_000).optional().describe('Max chars for a tool result inside the recency window (default 8000). Oversized results are truncated with a suffix so the agent knows output was cut.'),
      toolResultHeadChars: z.number().int().min(0).max(20_000).optional().describe('Chars to retain from tool results outside the recency window (default 2000). 0 = replace with marker only. Keeps the head of old outputs for signal without filling context.'),
      toolResultCompactChars: z.number().int().min(0).max(1_000_000).optional().describe('How many chars compressing the results outside the recency window must free before it is done, to all of them at once (default 32000). Each compression changes text already sent, so the provider\'s prompt cache is lost from that point on. Lower keeps prompts smaller; 0 compresses each result as soon as it leaves the window.'),
      compaction: z
        .object({
          enabled: z.boolean().optional().describe('Summarise older messages automatically once a conversation reaches triggerTokens (default true). When off, only /compact does, and at most the newest 1200 messages are sent.'),
          triggerTokens: z.number().int().min(10_000).max(2_000_000).optional().describe('Compact when the prompt the next turn would start from (system prompt, tools and history) reaches this many tokens (default 150000). A turn can grow well past it with its own tool output, so leave the model room above it.'),
          keepRecentTokens: z.number().int().min(1_000).max(500_000).optional().describe('About how many tokens of the newest turns stay word for word (default 12000). The newest turn is always kept whole.'),
          modelTriggerTokens: z.record(z.string(), z.number().int().min(10_000).max(2_000_000)).optional().describe('Lower limits for models with a small context, keyed by "provider/model". The lowest limit among an agent\'s model and fallbacks applies.'),
        })
        .optional()
        .describe('Automatic compaction of long conversations. Between compactions history only grows at the end, so the provider can reuse its prompt cache. Not used by embed chats (see embed historyLimit) or agents that run in pi.'),
      toolResultDumpTtlHours: z.number().min(0.5).max(720).optional().describe('How long (hours) to keep offloaded full tool-result dumps in ephemeral temp storage before sweeping them (default 6). Truncated outputs point here via read_file; set high enough to outlast your longest turn.'),
      maxConcurrentSpecialists: z.number().int().min(1).max(20).optional().describe('Process-wide cap on background specialists running at once, across all chats (default: no cap). Specialists over the cap wait, oldest first. Set 1 or 2 when a self-hosted model can only serve that many agents at a time. Inline sub-agents of a specialist run inside their parent\'s slot. Applies to the next job without a restart.'),
      specialistTimeoutMs: z.number().int().min(60_000).optional().describe('Timeout for specialist sub-agents in milliseconds (default 600000 = 10 minutes). Increase for long-running agentic tasks.'),
      specialistResultTruncateChars: z.number().int().min(500).max(50_000).optional().describe('Max chars of a completed specialist\'s result to inline when merging into the parent response (default 3000). A trailing "## Result" section (summary + produced-file paths) is always kept intact even if the body above it is truncated.'),
      pricing: z
        .record(
          z.string(),
          z.object({
            input: z.number().min(0).describe('USD per 1M non-cached input tokens'),
            output: z.number().min(0).describe('USD per 1M output tokens (reasoning tokens are billed at this rate — do not add them separately)'),
            cacheRead: z.number().min(0).optional().describe('USD per 1M cached input tokens read (Anthropic ≈ 0.1× input; defaults to input rate if unset)'),
            cacheWrite: z.number().min(0).optional().describe('USD per 1M cache-creation tokens written (Anthropic ≈ 1.25× input; defaults to input rate if unset)'),
          }),
        )
        .optional()
        .describe('Cost rate card keyed by "provider/model" (e.g. "anthropic/claude-sonnet-4-5"). Rates in USD per 1,000,000 tokens. Used only for dashboard cost estimates. Seed from OpenRouter via the metrics page, then edit as needed.'),
    })
    .optional(),
  memory: z
    .object({
      enabled: z.boolean().optional().describe('Enable long-term vector memory (default true)'),
      coreSoftLimitTokens: z.number().int().min(200).max(20_000).optional().describe('Soft budget (estimated tokens) for Core Memory / MEMORY.md, which is injected into the system prompt on every request (default 1500). Above this, memory_append warns and the dashboard editor flags it, nudging episodic/dated content into the RAG layer instead. Not a hard cap — nothing is truncated.'),
    })
    .optional(),
  telegram: z
    .object({
      useLongPolling: z.boolean().optional().describe('Use long-polling instead of webhook (useful in dev)'),
      ownerId: z
        .union([z.number().int(), z.array(z.number().int())])
        .optional()
        .describe('Restrict bot to these Telegram user ID(s). Accepts a single ID or a list of IDs. Leave unset to allow all.'),
      attachments: z
        .object({
          enabled: z.boolean().optional().describe('Receive photos, documents, voice, audio and video: save them to <agentWorkspace>/inbox/telegram/<chatId>/ and tell the agent (default true)'),
          vision: z.boolean().optional().describe('Also pass received images to the model as image input (default true). Turn off when the configured models or fallbacks lack vision.'),
          maxBytes: z.number().int().positive().optional().describe('Largest file to download, in bytes (default and hard cap: 20 MB, the Telegram Bot API limit)'),
        })
        .optional(),
    })
    .optional(),
  email: z
    .object({
      enabled: z.boolean().optional().describe('Enable the email (IMAP/SMTP) conversation channel (default false).'),
      address: z.string().optional().describe("The agent's own email address. Used as the From address and as a self-loop guard so the agent never replies to its own mail."),
      fromName: z.string().optional().describe('Display name for outgoing mail (e.g. "OpenTalon").'),
      imap: z
        .object({
          host: z.string().describe('IMAP server hostname (e.g. "imap.gmail.com").'),
          port: z.number().int().optional().describe('IMAP port (default 993).'),
          secure: z.boolean().optional().describe('Use TLS on connect (default true for port 993).'),
          mailbox: z.string().optional().describe('Mailbox to watch (default "INBOX").'),
        })
        .optional()
        .describe('Inbound IMAP configuration.'),
      smtp: z
        .object({
          host: z.string().describe('SMTP server hostname (e.g. "smtp.gmail.com").'),
          port: z.number().int().optional().describe('SMTP port (default 465 when secure, else 587).'),
          secure: z.boolean().optional().describe('Use implicit TLS (default true for port 465).'),
        })
        .optional()
        .describe('Outbound SMTP configuration. Credentials default to the IMAP credentials.'),
      whitelist: z
        .array(z.string())
        .optional()
        .describe('Sender addresses the agent will actually reply to. Non-whitelisted senders are stored as passive context only, never replied to.'),
      triggerMode: z
        .enum(['always', 'mention'])
        .optional()
        .describe('"always" replies to every whitelisted mail; "mention" only replies when mentionKeyword appears in the fresh reply text. Default "always".'),
      mentionKeyword: z.string().optional().describe('Keyword that must appear in the fresh text to trigger a reply when triggerMode is "mention".'),
      privacy: z
        .enum(['public', 'private'])
        .optional()
        .describe('"private" only replies when every From/To/Cc participant is whitelisted or the agent itself; "public" replies whenever the sender is whitelisted. Default "public".'),
      pollIntervalSec: z
        .number()
        .int()
        .min(30)
        .optional()
        .describe('Full-sync fallback interval in seconds, used alongside IMAP IDLE since servers can silently drop notifications (default 300).'),
      stripPlusAddressing: z
        .boolean()
        .optional()
        .describe('Strip "+tag" suffixes when comparing addresses for whitelist/self checks (comparison only, never rewrites send addresses). Default true.'),
    })
    .optional()
    .describe('Email (IMAP/SMTP) conversation channel.'),
  embed: z
    .object({
      enabled: z.boolean().optional().describe('Enable the embed channel — an inbound HTTP conversation channel for host applications that embed an agent chat surface in their own pages (e.g. TalonPress). Default false.'),
      historyLimit: z.number().int().min(1).max(100).optional().describe('How many prior messages of the thread are replayed into each turn (default 20).'),
      outboxRetentionHours: z.number().int().min(1).optional().describe('How long delivered outbox rows are kept before the hourly sweep deletes them (default 168 = 7 days). Clients that reconnect after this window lose replay.'),
      maxMessageChars: z.number().int().min(100).optional().describe('Maximum accepted inbound message length in characters (default 8000). Longer messages are rejected with 413.'),
      clients: z
        .array(
          z.object({
            // Constrained charset because the id becomes a literal segment of
            // every chatId this client owns ("embed:<id>:<hex>"); a ':' would
            // make the client id unrecoverable from the chatId.
            id: z.string().min(1).max(64).regex(/^[a-zA-Z0-9_-]+$/, 'Client id may contain only letters, digits, hyphens and underscores').describe('Client identifier. Sent by the host as the X-Embed-Client header and embedded in every chatId this client owns ("embed:<id>:<hex>"). Letters, digits, hyphens and underscores only. Changing it orphans existing conversations.'),
            enabled: z.boolean().optional().describe('Enable this client (default true).'),
            label: z.string().optional().describe('Human-readable name shown in the dashboard.'),
            auth: z
              .object({
                mode: z
                  .enum(['shared-secret', 'jwt'])
                  .optional()
                  .describe('How the caller authenticates. "shared-secret" (default): the host server proxies and presents a Bearer secret, asserting the end user in the request body. "jwt" is declared for a future direct browser-to-OpenTalon topology and is NOT implemented — requests to a jwt-mode client are rejected with 501.'),
              })
              .optional(),
            allowedRoles: z
              .array(z.string())
              .optional()
              .describe('Host-asserted role names permitted to chat. A request whose actor.roles does not intersect this list is rejected with 403. Default ["admin"]. An empty array denies everyone.'),
            allowedOrigins: z
              .array(z.string())
              .optional()
              .describe('Browser origins allowed to call the embed API directly. Empty (default) emits no CORS headers, which is correct for the proxied topology where only the host server calls OpenTalon.'),
            agentId: z.string().optional().describe('Pin conversations from this client to a specific agent. Omit to use the per-chat active agent (getActiveAgent).'),
            toolProfile: z
              .array(z.string())
              .optional()
              .describe('Built-in tool families injected for this client, overriding the agent/global profile. Use it to keep an embedded surface narrower than the same agent gets over Telegram.'),
            memoryScope: z
              .enum(['private', 'shared'])
              .optional()
              .describe('RAG memory scope for this client\'s conversations (default "private", matching the admin-only audience).'),
            dangerousTools: z
              .enum(['deny', 'allowlist'])
              .optional()
              .describe('"deny" (default): a dangerous tool that is not globally allowlisted posts a notice to the chat and is denied — there is no interactive approval UI in an embedded bubble. "allowlist": auto-approve tools in tools.allowlist, deny the rest.'),
            maxContextChars: z
              .number()
              .int()
              .min(200)
              .optional()
              .describe('Cap on the rendered page-context block injected into the system prompt (default 4000). Overflow is truncated with a pointer telling the model to fetch the rest with the host\'s own tools.'),
            rateLimitPerMinute: z
              .number()
              .int()
              .min(1)
              .optional()
              .describe('Maximum inbound messages per minute per conversation (default 20). Enforced in-process.'),
          }),
        )
        .optional()
        .describe('Host applications permitted to open conversations. Each needs a shared secret under secrets.embed.<id>.secret.'),
    })
    .optional()
    .describe('Embed channel — inbound HTTP conversations opened by host applications (chatId prefix "embed:").'),
  tools: z
    .object({
      allowlist: z
        .union([z.literal('*'), z.array(z.string())])
        .optional()
        .describe('"*" to allow all tools, or an array of tool names'),
      defaultProfile: z
        .union([
          z.literal('full'),
          z.literal('lean'),
          z.array(z.enum([
            'terminal', 'code-search', 'notebook', 'lsp', 'skills', 'web', 'memory',
            'workflows', 'todos', 'agents', 'communication', 'files',
            'talonpress', 'scheduling',
          ])),
        ])
        .optional()
        .describe('Which built-in tool families are injected by default: "full" (all, default), "lean" (terminal, files, memory, todos), or an explicit array of family names. Shrinks the always-on tools array. A per-agent toolProfile in the agent config overrides this; an agent\'s explicit tool allowlist further restricts the result.'),
      dangerousTools: z
        .array(z.string())
        .optional()
        .describe('Tools that require explicit user approval before running. For MCP tools, which register under a server-prefixed name (e.g. "talonpress_publish_package"), either the bare name ("publish_package") or the full prefixed name matches. Built-in TalonPress tools match the same way ("manage_database" or "talonpress_manage_database"); their read-only actions never ask.'),
      deferredTools: z
        .boolean()
        .optional()
        .describe('On-demand tool loading (default false). When true, the model receives a compact directory of the available deferred tool families plus a core set and the search_tools/load_tools meta-tools. Full schemas stay withheld until the model loads exact tool names. Also enabled by the DEFERRED_TOOLS env var. Best paired with defaultProfile "full" so every tool is discoverable and loadable.'),
      loopBreaker: z
        .object({
          enabled: z.boolean().optional().describe('Block degenerate repeated tool calls (default true). When a call is blocked it is not executed; the model receives a structured tool error telling it to change approach.'),
          repeats: z.number().int().min(2).max(50).optional().describe('How many identical (tool, input) calls within the window trip the breaker (default 3). The first repeats-1 calls execute normally; the next one is blocked.'),
          window: z.number().int().min(2).max(200).optional().describe('How many recent calls the breaker looks back over (default 6). A sliding window rather than a consecutive run, so alternating A-B-A-B loops are caught too. Values below `repeats` are raised to it, since a shorter window could never trip.'),
          requireIdenticalOutput: z.boolean().optional().describe('Only trip when every prior occurrence also returned the same output (default true). Keeps a legitimate read-edit-read cycle from being blocked, at the cost of never tripping on tools whose output embeds a timestamp or nonce. Set false to match on input alone.'),
          outputHashChars: z.number().int().min(0).max(1_000_000).optional().describe('Hash only the first N characters of tool output when comparing (default 0 = hash the full payload). Set this to ignore a volatile tail, e.g. a trailing timestamp, that would otherwise stop identical calls from being recognised as identical.'),
        })
        .optional()
        .describe('Circuit breaker for degenerate model loops that re-issue the same tool call or repeatedly fail with changing arguments. Scoped per execution context, so a specialist never shares a counter with its supervisor.'),
      shell: z.string().optional().describe('Shell binary for run_shell (default /bin/bash)'),
      commandTimeoutMs: z.number().int().min(1000).max(600_000).optional().describe('Timeout in milliseconds for run_shell before it is killed (default 30000 = 30s). The concrete value is deliberately kept out of the run_shell tool description (it is surfaced in the system prompt and at runtime instead) so the tools array stays byte-stable for prompt caching.'),
      maxWaitMs: z.number().int().min(1000).max(3_600_000).optional().describe('Longest a single wait_for call may wait, in milliseconds (default 600000 = 10 min). Longer requested timeouts are capped to this and the cap is reported to the model.'),
      approvalTimeoutMs: z.number().int().min(5_000).max(600_000).optional().describe('How long a HITL (human-in-the-loop) dangerous-tool approval request waits for a response before auto-denying (default 120000 = 2 minutes). The model is told when a denial was due to timeout vs an explicit user refusal, so it can offer to retry.'),
      agentWorkspace: z.string().optional().describe('Base workspace directory for agent tools'),
      skillsDir: z.string().optional().describe('Directory containing skill definitions'),
      browser: z
        .object({
          enabled: z.boolean().optional().describe('Enable headless browser tools via the Playwright MCP server (@playwright/mcp), launched over stdio. Default: false.'),
          command: z.string().optional().describe('Executable to launch the browser MCP server. Default: "npx".'),
          args: z.array(z.string()).optional().describe('Arguments for `command`. Default: ["-y", "@playwright/mcp@latest", "--browser", "chromium", "--headless", "--isolated", "--output-dir", "<workspace>/browser"]. The bundled Chromium must be installed (`npx playwright install chromium`); override with ["--browser", "chrome"] to use a system Google Chrome instead.'),
          env: z.record(z.string(), z.string()).optional().describe('Extra environment variables for the browser MCP server process.'),
          tools: z.array(z.string()).optional().describe('Allowlist of bare Playwright tool names to register (e.g. "browser_navigate", "browser_click"). Omit to register all (~25 tools).'),
          timeout: z.number().int().min(1000).optional().describe('Default per-call timeout in ms for browser tools. Omit to use the MCP SDK default (60000 = 60s).'),
          toolTimeouts: z.record(z.string(), z.number().int().min(1000)).optional().describe('Per-tool timeout overrides in ms, keyed by bare tool name.'),
        })
        .optional()
        .describe('Headless browser tools backed by the Playwright MCP server. Registered as an internal stdio MCP server named "browser" alongside tools.mcpServers.'),
      languageServers: z
        .record(
          z.string(),
          z.object({
            command: z.string().describe('Language server executable'),
            args: z.array(z.string()).optional().describe('Command arguments'),
          }),
        )
        .optional()
        .describe('Override LSP server commands by language id (e.g. typescript, python). Defaults to typescript-language-server and pyright-langserver.'),
      toolCallMemoryLimit: z
        .number()
        .int()
        .min(0)
        .max(5000)
        .optional()
        .describe(
          'Maximum number of recent agent step events (tool calls/results) to keep in memory for the Thought Stream dashboard. 0 disables history. Default: 500.',
        ),
      mcpServers: z
        .array(
          z.union([
            z.object({
              name: z.string().describe('Unique server name'),
              command: z.string().describe('Executable to launch (stdio transport)'),
              args: z.array(z.string()).optional().describe('Command arguments'),
              env: z.record(z.string(), z.string()).optional().describe('Extra environment variables for the process'),
              tools: z.array(z.string()).optional().describe('Allowlist of bare tool names to register from this server (as the server exposes them, unprefixed). Omit to register all. Use this to keep verbose MCP tools you do not need off every request.'),
              timeout: z.number().int().min(1000).optional().describe('Default per-call timeout in ms for this server\'s tools. Omit to use the MCP SDK default (60000 = 60s). A tool call exceeding this fails with a timeout error the agent can retry.'),
              toolTimeouts: z.record(z.string(), z.number().int().min(1000)).optional().describe('Per-tool timeout overrides in ms, keyed by the bare tool name (as the server exposes it). Overrides `timeout` for those tools — use for one slow tool without raising the timeout for all.'),
              resetTimeoutOnProgress: z.boolean().optional().describe('Reset the timeout each time the server sends a progress notification, so long-running tools that report progress are not killed mid-flight (default false).'),
            }),
            z.object({
              name: z.string().describe('Unique server name'),
              url: z.string().url().describe('HTTP(S) endpoint for SSE or Streamable HTTP transport'),
              transport: z.enum(['sse', 'streamable-http']).optional().describe('Transport type: "sse" for legacy SSE, "streamable-http" for modern Streamable HTTP (default)'),
              headers: z.record(z.string(), z.string()).optional().describe('Additional HTTP headers (e.g. for auth)'),
              tools: z.array(z.string()).optional().describe('Allowlist of bare tool names to register from this server (as the server exposes them, unprefixed). Omit to register all. Use this to keep verbose MCP tools you do not need off every request.'),
              timeout: z.number().int().min(1000).optional().describe('Default per-call timeout in ms for this server\'s tools. Omit to use the MCP SDK default (60000 = 60s). A tool call exceeding this fails with a timeout error the agent can retry.'),
              toolTimeouts: z.record(z.string(), z.number().int().min(1000)).optional().describe('Per-tool timeout overrides in ms, keyed by the bare tool name (as the server exposes it). Overrides `timeout` for those tools — use for one slow tool without raising the timeout for all.'),
              resetTimeoutOnProgress: z.boolean().optional().describe('Reset the timeout each time the server sends a progress notification, so long-running tools that report progress are not killed mid-flight (default false).'),
            }),
          ])
        )
        .optional()
        .describe('Model Context Protocol server configurations'),
      webSearch: z
        .object({
          provider: z
            .enum(['auto', 'ddgs', 'brave'])
            .optional()
            .describe('Which search provider to use: "ddgs" (self-hosted DDGS), "brave" (Brave Search API), or "auto" (DDGS if configured, else Brave). Default: auto.'),
          ddgs: z
            .object({
              url: z.string().optional().describe('Base URL of a self-hosted DDGS API instance (e.g. "http://kamrui.local").'),
            })
            .optional()
            .describe('Self-hosted DDGS (DuckDuckGo Search) configuration'),
        })
        .optional()
        .describe('Web search provider configuration'),
      talonpress: z
        .object({
          url: z
            .string()
            .optional()
            .describe('MCP API root of a TalonPress instance (e.g. "http://localhost:3000/api/mcp"). When set, the talonpress_publish helper, the list/status/visibility/token/listing tools and the read-only actions of the server, storage, database, migration, backup and file tools are enabled.'),
          enableDangerousTools: z
            .boolean()
            .optional()
            .describe('Also enable the TalonPress tools and actions that can destroy or change package data: package delete, server deploy/stop, database writes, migrations, file writes, backups/restore, storage purge and transfer (default false). To be asked before one runs, also list it in tools.dangerousTools.'),
          transport: z
            .enum(['sse', 'streamable-http'])
            .optional()
            .describe('MCP transport type (default: streamable-http).'),
          headers: z
            .record(z.string(), z.string())
            .optional()
            .describe('Extra HTTP headers for the TalonPress MCP endpoint (e.g. for auth).'),
        })
        .optional()
        .describe('TalonPress static web publishing integration'),
    })
    .optional(),
  onboarding: z
    .object({
      complete: z.boolean().optional().describe('Deprecated: onboarding completion is stored in .onboarding-complete'),
    })
    .optional(),
  git: z
    .object({
      userName: z.string().optional().describe('Git commit author name (e.g. "OpenTalon Bot")'),
      userEmail: z.string().optional().describe('Git commit author email (e.g. "bot@example.com")'),
    })
    .optional()
    .describe('Git identity used when the agent runs git commands in the workspace'),
  harness: z
    .object({
      pi: z
        .object({
          enabled: z.boolean().optional().describe('Make the pi coding harness available (default false). When true, OpenTalon checks at startup that pi is installed and in the supported version range (>=1.1.0 <2), and warns if not; it never refuses to start.'),
          binary: z.string().min(1).optional().describe('pi executable (default "pi", looked up on PATH). Install with: npm install -g @earendil-works/pi-coding-agent'),
          thinking: z.enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh']).optional().describe('pi --thinking level. Omit to use pi\'s own default.'),
          trustProject: z.boolean().optional().describe('Pass --approve so pi trusts the project it runs in and loads its .pi extensions and settings (default false: --no-approve). Trusting runs code from the checkout, so leave off unless every checkout pi is pointed at is trusted.'),
          args: z.array(z.string()).optional().describe('Extra command-line arguments for pi, appended after OpenTalon\'s own.'),
          sessionDir: z.string().optional().describe('Directory pi writes its session files to (default <tools.agentWorkspace>/.harness/pi/sessions).'),
        })
        .optional()
        .describe('The pi coding agent (@earendil-works/pi-coding-agent), driven over its RPC mode.'),
    })
    .optional()
    .describe('External coding harnesses that agents can delegate coding work to.'),
}).strict();

export const SecretsSchema = z.object({
  auth: z.record(z.string(), z.string()).optional()
    .describe('API keys keyed by provider name, e.g. { anthropic: "sk-ant-...", openai: "sk-..." }'),
  providers: z.array(z.object({
    name: z.string().describe('Provider prefix used in "name/model" strings, e.g. "groq"'),
    type: z.enum(['openai']).describe('Protocol type for this provider'),
    baseURL: z.string().describe('API base URL'),
    apiKey: z.string().optional().describe('API key for this provider (can also be set in auth.<name>)'),
  })).optional().describe('Custom provider backends (Groq, Together, Ollama, etc.)'),
  telegram: z.object({
    botToken: z.string().optional().describe('Bot token from @BotFather'),
  }).optional(),
  email: z.object({
    user: z.string().optional().describe('IMAP username (usually the full email address). Falls back to env EMAIL_USER.'),
    password: z.string().optional().describe('IMAP password or app-password. Falls back to env EMAIL_PASSWORD.'),
    smtpUser: z.string().optional().describe('SMTP username. Defaults to the IMAP user; falls back to env EMAIL_SMTP_USER.'),
    smtpPassword: z.string().optional().describe('SMTP password. Defaults to the IMAP password; falls back to env EMAIL_SMTP_PASSWORD.'),
  }).optional(),
  embed: z.record(
    z.string(),
    z.object({
      secret: z.string().optional().describe('Shared secret the host server presents as "Authorization: Bearer <secret>". Falls back to env EMBED_SECRET_<ID> (id upper-cased, non-alphanumerics as underscores).'),
    }),
  ).optional().describe('Embed-channel client secrets, keyed by the client id declared in config.yaml embed.clients[].id.'),
  tools: z.object({
    braveApiKey: z.string().optional().describe('Brave Search API key for the web_search tool'),
  }).optional(),
  git: z.object({
    pat: z.string().optional().describe('Fine-grained Personal Access Token for git HTTPS authentication (written to .git-credentials). Preferred default — scope it to the repos the agent needs.'),
    classicPat: z.string().optional().describe('Classic Personal Access Token (ghp_…) for GitHub API features that require one, e.g. Projects v2 GraphQL. Exposed to run_shell as GH_TOKEN/GITHUB_TOKEN. Classic tokens are coarse-grained; only set this when needed.'),
    patHost: z.string().optional().describe('Hostname the PAT applies to (default: github.com)'),
  }).optional(),
  dashboard: z.object({
    password: z.string().optional().describe('Bearer token protecting the dashboard (leave unset for open access)'),
  }).optional(),
  custom: z.record(z.string(), z.unknown()).optional()
    .describe('Freeform user-defined secrets, nested arbitrarily. Reference them from config.yaml with ${secrets.custom.<dot.path>} interpolation, e.g. custom.mcp.myservice.token → ${secrets.custom.mcp.myservice.token}. Keeps credentials out of the plaintext (and dashboard-visible) config.yaml while letting you wire them into any config string, such as MCP headers/env or provider URLs.'),
});

export type AppConfig = z.infer<typeof ConfigSchema>;
export type AppSecrets = z.infer<typeof SecretsSchema>;

function namedJsonSchema(schema: z.ZodType, name: string) {
  const { $schema, ...definition } = z.toJSONSchema(schema, { target: 'draft-7' });
  return {
    $ref: `#/definitions/${name}`,
    definitions: { [name]: definition },
    $schema,
  };
}

export const configJsonSchema = namedJsonSchema(ConfigSchema, 'OpenTalonConfig');

export const secretsJsonSchema = namedJsonSchema(SecretsSchema, 'OpenTalonSecrets');
