<p align="center">
  <img src="./assets/icon.png" alt="Session Weave" width="160">
</p>

<h1 align="center">Session Weave</h1>

<p align="center">A local session knowledge graph, CJK hybrid search, layered <code>@session</code> references, and cross-agent tool layer for DeepSeek Harness — weaving past sessions back into your active conversation.</p>

<p align="center">English | <a href="./README.md">简体中文</a></p>

---

## Screenshots

### 1. Global Relationship Graph & Enhanced Inspector

Press `⌘⇧G` (`Ctrl+Shift+G` on Windows / Linux) or open the **Session Weave** sidebar panel to explore the interactive graph. Filter by workspace, collaborating agent, entity category, top entities, and a dedicated **Custom Tags** row. The right-hand inspector surfaces AI summary, key decision, inline tag management, **Git branches & worktrees**, referenced links/repos, files, SQL tables/API routes/commits, collaborating agents, and native session lineage.

![Global graph and enhanced inspector](./assets/screenshots/graph-overview.png)

### 2. CJK Hybrid Search & Multi-Select `@session` References

Combines ≤2-char CJK substring fallback with ≥3-char FTS5 `trigram` recall. Check multiple sessions in list view and insert them into the composer while respecting the host `maxReferences` quota.

![CJK hybrid search and multi-select references](./assets/screenshots/list-search.png)

### 3. Sidebar Tags, Full Hover AI Summary & Composer Reference Cards

Sidebar session rows show 1–3 entity/agent chips below each title, and hovering opens the full AI summary with a highlighted decision card. Selected historical sessions mount visually above the composer, with a per-card toggle between **Summary** (lightweight L1 + on-demand transcript read) and **Full** (native snapshot).

![Sidebar tags, hover summary, and composer reference cards](./assets/screenshots/sidebar-hover.png)

### 4. Native Settings & Workspace Opt-Out

Manage index health, Conch sync, AI summary coverage, display switches, custom keywords, per-workspace privacy opt-outs, index refresh, and SHA-256 signed JSON snapshot export in **Settings → Session Weave**.

![Native settings panel and workspace opt-out](./assets/screenshots/settings-panel.png)

---

## Features

- **Interactive Relationship Graph & Enhanced Inspector**: Dual entry via floating overlay and full-page sidebar panel, supporting Global Overview and 1–2 hop Ego views with navigation history (including macOS trackpad swipe). The right inspector displays deduplicated (≤5 per section) AI summary, highlighted decision, tags with inline `+ 管理`, **Git branches & worktrees** (read-only `.git` inspection + session command refs), links/repos, files, SQL tables / API routes / tickets / commits, collaborating agents, lineage, and relative active time; right-click any node to pin, suppress edges, merge entities, or mute.
- **Dedicated Custom Tags Row & CJK Hybrid Search**: Surfaces manual tags and configured custom keywords in a standalone filter row; updating custom keywords automatically re-runs rule extraction. Hybrid search fuses ≤2-char `LIKE`, ≥3-char FTS5 `trigram`, exact alias matches, and native `sessionQuery.searchSessions` (gracefully degraded when unavailable).
- **Sidebar Tags & Full Hover Summaries**: Non-intrusively adds up to 3 clickable tags beneath sidebar session rows and shows Git branch/worktree badges, full AI summary, and highlighted decision cards on hover. Includes quick toggles inside the workspace view-options menu and right-click context actions (`管理标签` / `AI 概括此会话摘要`).
- **Layered `@session` Context Weaving**: Mounts selected session cards above the composer, tracks draft mentions against `maxReferences` (default 3), and escapes `]` / `)` in titles. Defaults to lightweight **L1** graph summaries (~150–250 tokens each) while letting the model fetch verbatim turns on demand via `read_weave_session`, or switch any card to **Full** snapshot mode.
- **Optional Conch Cross-Agent Links**: Detects `~/.dsh/agent-relay/agent-relay.sqlite` (read-only snapshot diff without touching message body columns) to weave Claude Code, Codex, Antigravity, and Doubao collaborations into the graph; stays silent when Conch is not installed.
- **Native Settings & Pluggable `GraphStore` SPI**: Ships a zero-compile single-file SQLite backend (`node:sqlite`) with index refresh, batch AI summarization, and SHA-256 JSON snapshot export; third-party plugins can supply Kuzu / Neo4j backends via `sessionGraphStoreProvider`.

---

## Agent Tools & MCP Service

### Native DSH Agent Tools (4)

Session Weave registers 4 native tools in DSH so the active agent can proactively search history, inspect relationships, read transcripts on demand, or curate tags even without manual `@session` mentions. Every tool strictly enforces workspace **opt-out** isolation.

| Tool | Access | Description | Parameters |
| --- | --- | --- | --- |
| `search_weave_sessions` | Read-only | Hybrid CJK / entity search over past sessions returning `sessionId`, title, summary, decision, tags, and match sources. Prefer this before reading full transcripts. | `query` *(string, required)*; `workspaceId?` *(string)*; `limit?` *(1–10, default 5)*; `sinceDays?` *(integer)* |
| `get_weave_relations` | Read-only | Lists 1–2 hop neighbours for a session (defaults to the current session) via native lineage (`fork` / `subagent` / `side` / `rewind`), shared entities, or Conch relay, with human-readable reasons. | `sessionId?` *(string, defaults to current session)*; `maxHops?` *(`1 \| 2`, default 1)*; `limit?` *(1–20, default 10)* |
| `read_weave_session` | Read-only | Reads sanitized verbatim user/assistant turns from a referenced session on demand, wrapped in `<untrusted-transcript>` isolation tags and bounded by turn/character budgets. | `sessionId` *(string, required)*; `recentTurns?` *(1–20, default 6)*; `query?` *(string, keyword filter)*; `maxChars?` *(1000–32000, default 12000)* |
| `manage_session_tags` | Read / Write | Inspect, add, remove, or replace entity tags on a single session (defaults to the current session). Persisted to `user_curation_log` so edits survive index rebuilds (single-session scoped; no global mute/merge). | `action` *(`get \| add \| remove \| set`, required)*; `sessionId?` *(string, defaults to current session)*; `tags?` *(string[])*; `kind?` *(`concept \| feature \| service`, default `concept`)* |

### Optional Local MCP Server (3 Read-Only Tools)

Set `enableMcp: true` in plugin config and restart DSH to expose a Streamable HTTP MCP endpoint on loopback (`http://127.0.0.1:16800/mcp` by default) for external agents (Claude Code, Codex, Antigravity, Hermes, Doubao, etc.):

- Exposes **3 read-only tools**: `search_weave_sessions`, `get_weave_relations`, and `read_weave_session` (backed by the exact same core logic and opt-out boundaries as the native DSH tools; no write tools are exposed).
- Bound strictly to `127.0.0.1` loopback and stops listening when disabled or uninstalled.

Example MCP client configuration (requires DSH running):

```json
{
  "mcpServers": {
    "dsh-session-weave": {
      "type": "http",
      "url": "http://127.0.0.1:16800/mcp"
    }
  }
}
```

---

## Slash Commands & Shortcuts (macOS / Windows & Linux)

Type `/` in the conversation composer to trigger:

| Command | Description |
| --- | --- |
| `/weave` | Open the Session Weave graph overlay immediately on the client (no chat bubble, zero tokens) |
| `/weave-summary` | Summarize the current session's AI summary & key decision on demand and refresh hover/inspector views |

Shortcuts:

| Action | macOS | Windows / Linux |
| --- | --- | --- |
| Toggle Session Weave overlay | `⌘⇧G` | `Ctrl+Shift+G` |
| Quick-open session in graph / list | `⌘+Click` | `Alt+Click` |
| Multi-select nodes for `@session` | `Shift+Click` (or node check badge) | `Ctrl+Click` / `Shift+Click` (or node check badge) |
| Graph history back / forward | `⌘[` / `⌘]` or trackpad swipe | `Alt+←` / `Alt+→` (also `Ctrl+[` / `Ctrl+]`) |
| Refresh client window in dev | `⌘R` | `Ctrl+R` |

> Session Weave never overrides DSH's native `⌘K` / `Ctrl+K` search shortcut.

---

## Install, Upgrade & Uninstall

Requires DeepSeek Harness `>=0.3.0-rc.1 <0.4.0` and Node.js `>=24.0.0` (uses built-in `node:sqlite`; **supports macOS, Windows, and Linux** with zero native compilation).

For a web profile, install or upgrade via CLI:

```bash
# Install
dsh plugin --profile web add @nz_in_dva/dsh-session-weave

# Upgrade to latest
dsh plugin --profile web update @nz_in_dva/dsh-session-weave
```

On Desktop (macOS / Windows): open **Plugins → Add plugin**, enter `@nz_in_dva/dsh-session-weave`, and restart DSH after installing or updating. Then open **Settings → Session Weave** or click **Session Weave** in the sidebar.

Uninstall:

```bash
dsh plugin --profile web remove @nz_in_dva/dsh-session-weave
```

On Desktop, remove it from the Plugins page and restart. Derived data directory:
- macOS / Linux: `~/.dsh/plugins/session-weave/`
- Windows: `%USERPROFILE%\.dsh\plugins\session-weave\` (or `%DSH_HOME%\plugins\session-weave\` when `DSH_HOME` is set)

Delete that folder for a clean removal (the derived index rebuilds on next install).

---

## Configuration

### Settings Section (Recommended)

Open **Settings → Session Weave**:

| Setting | Default | Description |
| --- | --- | --- |
| 侧栏会话下方显示实体标签 | On | Show 1–3 entity/agent tags beneath sidebar rows (also toggleable in workspace view options) |
| 悬停会话卡片显示 AI 摘要 | On | Show full AI summary, highlighted decision, and tags on hover |
| 会话空闲自动概括与定时补漏 | On | Summarize via the configured default model; tune turns, idle delay, and sweep interval |
| 关联跨 Agent 协同会话（Conch） | On | Read-only sync of Conch cross-agent routing metadata |
| 关联同代码文件与数据表会话 | Off | L2 rule entities (code file paths, SQL table names; no extra model calls) |
| 自定义关键词 | Empty | Extra rule keywords surfaced in the dedicated Custom Tags row; auto re-extracts on edit |
| 隐私工作区排除 | Empty | Immediately purges derived data and excludes workspaces from indexing and tools |
| 默认跳数 | 1 | 1 or 2 hops |
| 引用上限覆盖 | Follow host | Override `maxReferences` between 1 and 20 |

### Plugin Config (`cordis.patch.yml`)

Usually unnecessary; override paths or enable the optional MCP server on the plugin row in your profile:

```yaml
- insert:
    - id: session-weave
      name: '@nz_in_dva/dsh-session-weave'
      config:
        dbPath: ~/.dsh/plugins/session-weave/graph.db
        conchDbPath: ~/.dsh/agent-relay/agent-relay.sqlite
        enableConchSync: true
        enableL2Identifiers: false
        defaultMaxReferences: 3
        # Local development only: watch lib/host-runtime.js and expose dev_reload
        hotReload: false
        # Optional local read-only MCP service (off by default)
        enableMcp: false
        mcpHost: 127.0.0.1
        mcpPort: 16800
```

Other optional fields: `settingsPath`, `runtimeModulePath`.

---

## Data, Permissions & Privacy

- **Reads**: local session lists, titles, and events via DSH `sessionQuery` read-only. Never modifies DSH session data.
- **Writes**: only `~/.dsh/plugins/session-weave/graph.db` (SQLite, `0o600`) and `settings.json` beside it. Exported snapshot JSON is saved where you choose.
- **Conch (optional)**: opens `~/.dsh/agent-relay/agent-relay.sqlite` read-only and never reads `content`/`body` columns. Override with `conchDbPath`.
- **LLM summaries (on by default, can be disabled)**: uses DSH's configured default model (`ctx.get("llm")` + `agentDefaultModel`) and sends only the latest `llmSummaryTurns` (default 5) turns. Disable **会话空闲自动概括与定时补漏** in **Settings → Session Weave** or opt out sensitive workspaces if you prefer not to send turns to your model provider.
- **Network & redaction**: no telemetry or third-party outbound calls; HTTP RPC routes live solely on DSH's authenticated connection (`/api/session-weave/*`); optional MCP binds only to `127.0.0.1`. Common tokens/secrets are redacted before injection.
- **Workspace opt-out**: excluded workspaces are purged immediately and blocked across sync, search, overlay UI, native Agent tools, and MCP.

---

## Custom Graph Backends (SPI)

The built-in backend is single-file SQLite; third-party DSH plugins can register a `GraphStoreProvider` through Cordis (e.g., Kuzu or Neo4j) and validate it with `runGraphStoreConformanceSuite`:

```ts
import { runGraphStoreConformanceSuite, type GraphStoreProvider } from "@nz_in_dva/dsh-session-weave/store";

export function apply(ctx) {
  const provider: GraphStoreProvider = {
    apiVersion: 1,
    backendId: "kuzu-local",
    displayName: "Kuzu Embedded Graph",
    capabilities: { maxHops: 2, atomicBatch: true, vectorSearch: false },
    async createStore(options) {
      // return a GraphStore implementation
    },
  };
  ctx.provide("sessionGraphStoreProvider", provider);
}
```

See [docs/custom-graph-store-roadmap.md](./docs/custom-graph-store-roadmap.md) for backend selection and roadmap details.

---

## Local Development

```bash
npm ci
npm run verify:all   # typecheck + build + unit tests + read-only M0 checks
npm pack --dry-run   # inspect files included in the published tarball
```

When developing against a linked checkout, set `hotReload: true` in plugin config (or `DSH_WEAVE_DEV_RELOAD=1`), then run:

```bash
npm run dev:sync     # build and atomically replace host-runtime.js / client.js in the installed folder
```

The host hot-swaps its runtime; refresh the client window (`⌘R` on macOS / `Ctrl+R` on Windows) to see UI updates. Release builds keep hot reload off by default.

### Layout

```text
src/
  index.ts                 # Stable Cordis host proxy (route registration, optional hot reload)
  host-runtime.ts          # Hot-reloadable host runtime (events, backfill, Conch, Agent tools, MCP)
  api.ts                   # DSH connection.fetch RPC bridge (/api/session-weave/*)
  client.ts                # Cordis client entry (non-intrusive slots, shortcuts, hover & tags)
  shared/                  # Shared RPC DTOs, input guards, and token redaction helpers
  store/                   # GraphStore SPI, conformance suite, and modular SQLite store (sqlite/)
  indexer/                 # Entity resolver, rule extractor, Conch adapter, sync, hybrid search
  services/                # RPC orchestration, curation, session detail, LLM summaries, Agent tools
  mcp/                     # Optional local read-only Streamable HTTP MCP server
  client/                  # Overlay modal (overlay/), layout, settings, host DOM adapter, platform & CSS
assets/                    # Plugin icon (icon.png) and UI screenshots (screenshots/)
locale/                    # Plugin marketplace metadata (zh.json / en.json)
docs/                      # Architecture spec (design-v2.1.md) and custom graph store roadmap
scripts/                   # Build, dev sync, and read-only M0 verification
```

---

## Compatibility & Limits

- Requires DSH `0.3.x` (`engines.dsh: >=0.3.0-rc.1 <0.4.0`) and Node.js 24; older hosts are untested.
- The built-in backend is a local single-file SQLite derived index; custom `sessionGraphStoreProvider` backends still use SQLite for local caching.
- Search uses lexical + FTS5 `trigram` + alias weighting — no vector embeddings.
- Graphs default to 1 hop (configurable to 2); shared-entity edges enforce fan-out caps and small-workspace guards to avoid hub noise.
- Initial backfill over a large history takes a brief moment; use **Refresh index** or **AI 概括最近 15 条** in settings as needed.
- LLM summaries require a configured default model in DSH; when absent, summarization is skipped while all other features continue working.
- Without Conch installed, cross-agent links are silently skipped.

Architecture & review notes: [docs/design-v2.1.md](./docs/design-v2.1.md).

## License

[Apache-2.0](./LICENSE)
