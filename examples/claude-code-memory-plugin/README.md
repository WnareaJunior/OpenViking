# OpenViking Memory Plugin for Claude Code

Long-term semantic memory for Claude Code, powered by [OpenViking](https://github.com/volcengine/OpenViking).

Provide a plugin marketplace repository for one-click installation: [openviking-plugins](https://github.com/Castor6/openviking-plugins)

> Ported from the [OpenClaw context-engine plugin](https://github.com/volcengine/OpenViking/tree/main/examples/openclaw-plugin) and adapted for Claude Code's plugin architecture (MCP + hooks).

## Architecture

```
┌──────────────────────────────────────────────────────────────────┐
│                         Claude Code                              │
└────────┬──────────────────────────────────────┬──────────────────┘
         │                                      │
    UserPromptSubmit                           Stop
    (command hook)                        (command hook)
         │                                      │
  ┌──────▼──────────┐                  ┌────────▼─────────┐
  │  auto-recall.mjs│                  │ auto-capture.mjs │
  │                 │                  │                  │
  │ stdin:          │                  │ stdin:           │
  │  user_prompt    │                  │  transcript_path │
  │                 │                  │                  │
  │ 1. parse query  │                  │ 1. read transcript│
  │ 2. search OV    │                  │ 2. extract turns │
  │ 3. rank & pick  │                  │ 3. capture check │
  │ 4. read content │                  │ 4. session/extract│
  │                 │                  │                  │
  │ stdout:         │                  │ stdout:          │
  │  systemMessage  │                  │  decision:approve│
  │  (memories)     │                  │  (auto-captured) │
  └──────┬──────────┘                  └────────┬─────────┘
         │                                      │
         │         ┌──────────────┐             │
         └────────►│   OpenViking │◄────────────┘
                   │   Server     │
    MCP tools ────►│   (Python)   │
                   └──────────────┘

  ┌──────────────────────────────────────┐
  │  MCP Server (memory-server.ts)       │
  │  Tools for explicit use:             │
  │  • memory_recall (manual search)     │
  │  • memory_store  (manual store)      │
  │  • memory_forget (delete memories)   │
  │  • memory_health (health check)      │
  └──────────────────────────────────────┘
```

On `SessionStart`, the plugin bootstraps its Node runtime into `${CLAUDE_PLUGIN_DATA}/runtime`
when Claude exposes that variable. If not, it falls back to `~/.openviking/claude-code-memory-plugin/runtime`.
That makes the MCP adapter self-healing across marketplace installs without checking `node_modules`
into the plugin source tree.

## How It Works

### Runtime Bootstrap (transparent, on session start)

1. Claude starts a session → `SessionStart` hook fires
2. `bootstrap-runtime.mjs` hashes `package.json`, `package-lock.json`, and `servers/memory-server.js`
3. If the runtime directory is missing or stale, it copies runtime files there
4. Runs `npm ci --omit=dev` in that runtime directory
5. Writes `install-state.json` so later sessions can skip reinstall
6. MCP launcher can also bootstrap on demand if it starts before `SessionStart`
7. Health-checks the OpenViking server and starts it if it is down (see [Server Autostart](#server-autostart))
8. If the directory has no `.ovproject` and `ov.conf` sets no `agentId`, it adds one line of context suggesting `/ov-init`

### Namespace Resolution (every request, on every surface)

Which memory namespace a request uses is decided by
`scripts/project-marker.mjs` (mirrored in the MCP server) and sent as the
`X-OpenViking-Agent` header: `ov.conf` override → nearest `.ovproject` → the
shared `claude-code` default. Recall and capture deliberately share one
resolver — if they disagreed, memories would be written where recall never
looks. See [Per-Project Memory](#per-project-memory).

### Auto-Recall (transparent, every turn)

1. User submits a message → `UserPromptSubmit` hook fires
2. `auto-recall.mjs` reads `user_prompt` and `cwd` from stdin, and resolves the namespace from `cwd`
3. Calls OpenViking `/api/v1/search/find` for both `viking://user/memories` and `viking://agent/memories`
4. Ranks results with query-aware scoring (leaf boost, preference boost, temporal boost, lexical overlap)
5. Reads full content for top-ranked leaf memories
6. Returns via `systemMessage` → Claude sees `<relevant-memories>` context transparently

### Auto-Capture (transparent, on stop)

1. Claude finishes a response → `Stop` hook fires
2. `auto-capture.mjs` reads `transcript_path` and `cwd` from stdin, and resolves the namespace from `cwd` — the same resolver auto-recall used
3. Parses transcript and extracts recent turns, then keeps user turns only by default
4. Runs capture decision logic (semantic mode or keyword triggers) on the selected user turns
5. Creates OpenViking temp session → adds message → extracts memories
6. Memories stored automatically, no Claude tool call needed

### MCP Tools (explicit, on-demand)

The MCP server provides tools for when Claude or the user needs explicit memory operations:
- **memory_recall** — manual semantic search
- **memory_store** — manual memory storage
- **memory_forget** — delete memories by URI or query
- **memory_health** — check server status and report the active memory namespace

## What's Different from the OpenClaw Plugin?

| Aspect | OpenClaw Plugin | Claude Code Plugin |
|--------|----------------|-------------------|
| Auto-recall | `before_prompt_build` hook + `prependContext` | `UserPromptSubmit` command hook + `systemMessage` |
| Auto-capture | `afterTurn` context-engine method | `Stop` command hook + transcript parsing |
| Explicit tools | `api.registerTool()` | MCP server (stdio transport) |
| Transparency | Both fully transparent | Both fully transparent — no extra Claude tool calls |
| Process mgmt | Plugin manages local subprocess | User starts OpenViking separately |
| Config | Plugin config schema with UI hints | Single JSON config file |
| JS runtime deps | Bundled in plugin process | Installed on first `SessionStart` into `${CLAUDE_PLUGIN_DATA}` or `~/.openviking/claude-code-memory-plugin` |

## Quick Start

### The short version

```bash
curl -fsSL https://openviking.ai/install.sh | sh -s -- --profile claude-code
```

One command: installs OpenViking, installs Ollama if missing, picks the
embedding and language models from your machine's RAM, pulls them, writes
`ov.conf`, and registers OpenViking to start at login. It asks nothing, and
prints the two Claude Code commands to install this plugin when it's done.

Then, in Claude Code:

```
/plugin marketplace add Castor6/openviking-plugins
/plugin install claude-code-memory-plugin@openviking-plugin
/ov-init                # in each project you want private memories for
```

Already have OpenViking? `openviking-server init --profile claude-code --yes`.
Want to choose the models yourself? The manual path is below.

### 1. Install OpenViking

```bash
pip install openviking
```

For mac
```bash
brew install pipx
pipx ensurepath
pipx install openviking
```

### 2. Create Config

If you don't already have `~/.openviking/ov.conf`(Can override the default path via the environment variable `OPENVIKING_CONFIG_FILE`), create it:

```bash
mkdir -p ~/.openviking
# Edit ov.conf: set your embedding API key, model, etc.
vim ~/.openviking/ov.conf
```

#### `~/.openviking/ov.conf` (Local Mode)

```json
{
  "server": { "host": "127.0.0.1", "port": 1933 },
  "storage": {
    "workspace": "/home/yourname/.openviking/data",
    "vectordb": { "backend": "local" },
    "agfs": { "backend": "local" }
  },
  "embedding": {
    "dense": {
      "provider": "volcengine",
      "api_key": "<your-ark-api-key>",
      "model": "doubao-embedding-vision-251215",
      "api_base": "https://ark.cn-beijing.volces.com/api/v3",
      "dimension": 1024,
      "input": "multimodal"
    }
  },
  "vlm": {
    "provider": "volcengine",
    "api_key": "<your-ark-api-key>",
    "model": "doubao-seed-2-0-pro-260215",
    "api_base": "https://ark.cn-beijing.volces.com/api/v3"
  }
}
```

> `root_api_key`: Once set, all HTTP requests must carry the `X-API-Key` header. Defaults to `null` in local mode (authentication disabled).  
> For Windows system paths in the workspace, use / instead of \, for example: `D:/.openviking/data`

Optionally add a `claude_code` section for plugin-specific overrides:

```json
{
  "claude_code": {
    "agentId": "claude-code",
    "recallLimit": 6,
    "captureMode": "semantic",
    "captureTimeoutMs": 30000,
    "captureAssistantTurns": false,
    "logRankingDetails": false
  }
}
```

### 3. Run OpenViking in the Background

```bash
openviking-server service install
```

Registers OpenViking to start at login and restart on crash — a launchd user
agent on macOS, a systemd user unit on Linux, neither needing root. On Windows
it prints the Task Scheduler equivalent instead of registering anything.

```bash
openviking-server service status     # registered? running? answering?
openviking-server service restart    # after editing ov.conf
```

If you skip this, the plugin starts the server itself when a session begins and
finds it down — see [Server Autostart](#server-autostart). That works, but the
first session after a reboot waits for startup.

### 4. Install Plugin

```bash
/plugin marketplace add Castor6/openviking-plugins
/plugin install claude-code-memory-plugin@openviking-plugin
```

### 5. Start a New Claude Session

```bash
claude
```

The first session automatically prepares the Node runtime for the MCP adapter. By default it uses
`${CLAUDE_PLUGIN_DATA}/runtime`, and falls back to `~/.openviking/claude-code-memory-plugin/runtime`
if Claude does not inject `CLAUDE_PLUGIN_DATA`. No manual `npm install` is required after marketplace install.

### 6. Give the Project Its Own Memory (optional but recommended)

```
/ov-init
```

Without this, every project on the machine shares one memory namespace, so a
memory captured while working on your side project can surface while you are
working on something else entirely. `/ov-init` confirms the project root with
you, then gives the project a private namespace.

```
/ov-status     # which namespace does this directory use, and why?
```

See [Per-Project Memory](#per-project-memory) below.

## Server Autostart

The plugin needs an OpenViking server. The intended arrangement is one
machine-wide daemon registered with `openviking-server service install` —
started at login, restarted on crash, shared by every project and every agent.

On `SessionStart` the plugin health-checks that server. If it is up (the normal
case) this costs one HTTP request and the plugin says nothing. If it is **down**
— the service was never installed, it crash-looped past its restart limit, or
you're on Windows — the plugin starts it for this session and tells you so,
pointing at `service install` for a permanent fix.

Two things keep that safe:

- **A lockfile** at `~/.openviking/server-start.lock`, so ten sessions opening
  at once start one server rather than ten. Losing the race means waiting for
  the winner's server, not racing it. A lock left by a killed process goes
  stale after 2 minutes.
- **A detached spawn**, so the server outlives the hook that started it.

The autostarted server's output goes to `~/.openviking/logs/server.autostart.log`.

Failures never block a session. If the server can't be started, the plugin says
memory is inactive for this session and the session proceeds without it.

| ov.conf key | Default | Description |
|---|---|---|
| `claude_code.autoStartServer` | `true` | Set `false` to never start the server from a hook — useful if you manage it yourself |
| `claude_code.serverCommand` | `openviking-server` | Executable used for autostart, if it isn't on PATH under that name |

## Per-Project Memory

By default the plugin uses one machine-wide memory namespace (`claude-code`).
Running `/ov-init` in a project switches that project to a private namespace,
so projects cannot see each other's memories. User-scope memories — your
preferences, who you are — still follow you everywhere.

### How a namespace is chosen

Every surface (auto-recall, auto-capture, and the MCP tools) resolves the
namespace the same way, in this order:

| # | Source | Result |
|---|--------|--------|
| 1 | `claude_code.agentId` in `ov.conf` | That exact id, machine-wide. Per-project isolation is off — this is the escape hatch. |
| 2 | Nearest `.ovproject` walking up from the current directory | `cc-<slug>-<projectId>` |
| 3 | Nothing found | `claude-code` — the legacy shared namespace |

**No marker means exactly the previous behavior.** Existing setups are
unaffected until someone runs `/ov-init`.

### The `.ovproject` marker

`/ov-init` writes one small file at the project root:

```json
{ "projectId": "a1b2c3d4e5", "name": "my-app", "createdAt": "2026-01-01T00:00:00.000Z" }
```

It is an opaque ID card and nothing else — no memories, no preferences, no
embeddings, no config. All data stays in `~/.openviking`.

- **Not committed.** The init script adds the marker to `.git/info/exclude`, a
  per-clone ignore file that is itself never committed, so your team's
  `.gitignore` is left alone. A fresh clone, a new machine, or an extra git
  worktree runs `/ov-init` once — memories are per-machine and do not travel
  with the repo.
- **Monorepos:** nested markers are allowed and the nearest one wins. Run
  `/ov-init` inside the package folder you want as the memory boundary.
- **Registry:** each registered project is also recorded in
  `~/.openviking/projects.json` as a convenience index.

### Nothing is ever re-embedded

`/ov-init` is O(1): one file write, one exclude line, one registry append. It
never scans, indexes, or re-embeds anything, on any hardware.

The one visible effect is that the new namespace starts **empty**. Memories
captured in that directory beforehand were stored under the shared namespace,
are still there, and simply stop surfacing in this project. Nothing is deleted.

### Commands

| Command | What it does |
|---------|--------------|
| `/ov-init` | Confirms the project root, then gives the project a private memory namespace |
| `/ov-status` | Reports the namespace this directory resolves to, why, and whether the server is reachable |

Both are also runnable directly, which is handy for scripting or debugging:

```bash
node scripts/project-init.mjs --path . --name "My App"   # --force, --json
node scripts/project-status.mjs --path . --json
```

### Timing

Auto-recall and auto-capture resolve the namespace per invocation, so they use
a new marker on the very next message. The MCP tools re-check on a 5-second
TTL — no Claude Code restart needed after `/ov-init`.

> **Session boundaries.** A Claude Code session belongs to one project. The
> hooks resolve from the directory each turn reports, so `cd`-ing across a
> project boundary mid-session changes which namespace subsequent turns use.

## Configuration

Uses the same `~/.openviking/ov.conf` as the OpenViking server and OpenClaw plugin.

Override the path via environment variable:
```bash
export OPENVIKING_CONFIG_FILE="~/custom/path/ov.conf"
```

**Connection info** is read from ov.conf's `server` section:

| ov.conf field | Used as | Description |
|---------------|---------|-------------|
| `server.host` + `server.port` | `baseUrl` | Derives `http://{host}:{port}` |
| `server.root_api_key` | `apiKey` | API key for authentication |

**Plugin overrides** go in an optional `claude_code` section:

| Field | Default | Description |
|-------|---------|-------------|
| `agentId` | *(unset)* | Machine-wide memory namespace override. When set, it wins over every `.ovproject` marker and turns per-project isolation off. When unset, the namespace comes from the nearest marker, falling back to `claude-code` — see [Per-Project Memory](#per-project-memory) |
| `timeoutMs` | `15000` | HTTP request timeout for recall/general requests (ms) |
| `autoRecall` | `true` | Enable auto-recall on every user prompt |
| `recallLimit` | `6` | Max memories to inject per turn |
| `scoreThreshold` | `0.01` | Min relevance score (0-1) |
| `minQueryLength` | `3` | Skip recall for very short queries |
| `logRankingDetails` | `false` | Emit per-candidate `ranking_detail` logs for recall; otherwise only log a compact ranking summary |
| `autoCapture` | `true` | Enable auto-capture on stop |
| `captureMode` | `semantic` | `semantic` (always capture) or `keyword` (trigger-based) |
| `captureMaxLength` | `24000` | Max text length for capture |
| `captureTimeoutMs` | `30000` | HTTP request timeout for auto-capture requests (ms) |
| `captureAssistantTurns` | `false` | Include assistant turns in auto-capture input; default is user-only capture |
| `autoStartServer` | `true` | Start OpenViking from the SessionStart hook when it is down — see [Server Autostart](#server-autostart) |
| `serverCommand` | `openviking-server` | Executable used for autostart |

## Hook Timeouts

The bundled hooks are intentionally asymmetric:

| Hook | Default timeout | Notes |
|------|-----------------|-------|
| `SessionStart` | `120s` | First session may need time to install runtime dependencies into `${CLAUDE_PLUGIN_DATA}` |
| `UserPromptSubmit` | `8s` | Auto-recall should stay fast so prompt submission is not blocked |
| `Stop` | `45s` | Gives auto-capture enough room to finish and persist incremental state |

Keep `claude_code.captureTimeoutMs` lower than the `Stop` hook timeout so the script can fail gracefully and still update its incremental state.

## Debug Logging

When `claude_code.debug` or `OPENVIKING_DEBUG=1` is enabled, hook logs are written to `~/.openviking/logs/cc-hooks.log`.

- `auto-recall` now logs key stages plus a compact `ranking_summary` by default.
- Set `claude_code.logRankingDetails=true` only when you need per-candidate scoring logs.
- For deep diagnosis, prefer the standalone scripts `scripts/debug-recall.mjs` and `scripts/debug-capture.mjs` instead of leaving verbose hook logging on all the time.

## Runtime Dependency Bootstrap

The plugin keeps its runtime npm dependencies in a dedicated runtime directory:

- Prefers `${CLAUDE_PLUGIN_DATA}/runtime` and falls back to `~/.openviking/claude-code-memory-plugin/runtime`
- `SessionStart` installs or refreshes dependencies with `npm ci --omit=dev`
- `install-state.json` records the active manifest and server hashes
- MCP startup can also perform the same bootstrap itself, so first-run installs do not depend on hook ordering
- If installation fails, Claude Code remains usable; only the explicit MCP tools stay unavailable until the next successful bootstrap

## Plugin Structure

```
claude-code-memory-plugin/
├── .claude-plugin/
│   └── plugin.json              # Plugin manifest
├── commands/
│   ├── ov-init.md               # /ov-init — register this project
│   └── ov-status.md             # /ov-status — show the active namespace
├── hooks/
│   └── hooks.json               # SessionStart + UserPromptSubmit + Stop hooks
├── scripts/
│   ├── config.mjs               # Shared config loader
│   ├── server-lifecycle.mjs     # Health check + locked, detached autostart
│   ├── project-marker.mjs       # Shared namespace resolver (.ovproject)
│   ├── project-init.mjs         # /ov-init implementation
│   ├── project-status.mjs       # /ov-status implementation
│   ├── runtime-common.mjs       # Shared runtime paths + install state helpers
│   ├── bootstrap-runtime.mjs    # SessionStart installer for runtime deps
│   ├── start-memory-server.mjs  # Launches MCP server from plugin data runtime
│   ├── auto-recall.mjs          # Auto-recall hook script
│   └── auto-capture.mjs         # Auto-capture hook script
├── servers/
│   └── memory-server.js         # Compiled MCP server
├── src/
│   └── memory-server.ts         # MCP server source
├── __tests__/                   # node:test suites (npm test)
├── .mcp.json                    # MCP server definition
├── package.json
├── tsconfig.json
└── README.md
```

## Development

```bash
npm install    # runtime + TypeScript
npm run build  # src/memory-server.ts → servers/memory-server.js
npm test       # node:test suites
```

The test suite needs no dependencies and no running OpenViking server — it
stubs the HTTP API and asserts the `X-OpenViking-Agent` header each surface
sends, which is what actually selects a memory namespace. `npm test` works
straight from a clean checkout, before `npm install`.

`servers/memory-server.js` is a build artifact that **is** committed, because
the marketplace install runs it directly. Rebuild it with `npm run build` in
the same commit as any `src/memory-server.ts` change.

The namespace resolver exists twice on purpose — `scripts/project-marker.mjs`
for the hooks, mirrored inside `src/memory-server.ts` for the MCP server, since
the compiled server ships standalone. Both are small; change them together.

## Relationship to Claude Code's Built-in Memory

Claude Code has a built-in auto-memory system using `MEMORY.md` files. This plugin **complements** that system:

| Feature | Built-in Memory | OpenViking Plugin |
|---------|----------------|-------------------|
| Storage | Flat markdown files | Vector DB + structured extraction |
| Search | Loaded into context entirely | Semantic similarity search |
| Scope | Per-project | Cross-session; cross-project by default, per-project after `/ov-init` |
| Capacity | ~200 lines (context limit) | Unlimited (server-side storage) |
| Extraction | Manual rules | AI-powered entity extraction |

## Troubleshooting

| Symptom | Cause | Solution |
|---------|-------|----------|
| No memories recalled | Server not running | `openviking-server service status`, then `openviking-server service install` |
| Memory works, but not after a reboot | The background service was never registered | `openviking-server service install` |
| Every session reports the server had to be started | The plugin is falling back to autostart each time | Register the service so it is already up |
| Sessions hang for ~45s at start | Autostart is waiting on a server that never becomes ready | Check `~/.openviking/logs/server.autostart.log`; run `openviking-server doctor` |
| Auto-capture extracts 0 | Wrong API key / model | Check `ov.conf` embedding config |
| MCP tools not available | First-run runtime install failed | Start a new Claude session to retry bootstrap and inspect SessionStart stderr for the npm failure |
| Repeated auto-capture of old context | `Stop` hook timed out before incremental state was saved | Keep `captureAssistantTurns=false`, raise the `Stop` hook timeout, and keep `captureTimeoutMs` below that hook timeout |
| Hook timeout | Server slow / unreachable | Increase the `Stop` hook timeout in `hooks/hooks.json` and tune `claude_code.captureTimeoutMs` in `ov.conf` |
| Logs too verbose | Detailed recall ranking logs are enabled | Leave `logRankingDetails=false` for normal use and use the debug scripts for one-off inspection |
| Memories from another project keep surfacing | Both projects share the default namespace | Run `/ov-init` in each project; check with `/ov-status` |
| Recall is empty right after `/ov-init` | Expected — the new namespace starts empty | Nothing was deleted. Earlier memories are still under the shared namespace; `--force`-free re-runs never touch them |
| `/ov-init` had no effect | `claude_code.agentId` is set in `ov.conf` and overrides every marker | Run `/ov-status` — it flags a shadowed marker. Remove `agentId` from `ov.conf` |
| Memories are captured but never recalled | Capture and recall resolved different namespaces | Run `/ov-status` from the same directory; if it disagrees with `/ov-init`'s output, file an issue — this invariant is covered by `npm test` |

## License

Apache-2.0 — same as [OpenViking](https://github.com/volcengine/OpenViking).
