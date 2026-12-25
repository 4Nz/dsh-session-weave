<p align="center">
  <img src="https://raw.githubusercontent.com/4Nz/dsh-session-weave/main/logo.png" alt="Whale Weave · Session Weave" width="200">
</p>

<h1 align="center">Whale Weave · Session Weave</h1>

<p align="center">A session knowledge graph, CJK hybrid search, and native <code>@session</code> context layer for DeepSeek Harness — so past sessions can be woven back into your current conversation.</p>

<p align="center">English | <a href="./README.md">简体中文</a></p>

---

## Install & Upgrade

Requires DeepSeek Harness `>=0.3.0-rc.1 <0.4.0` and Node.js `>=24.0.0` (uses the built-in `node:sqlite`; **supports macOS, Windows, and Linux** with zero native compilation).

For a web profile, install or upgrade from the CLI:

```bash
# Install
dsh plugin --profile web add @nz_in_dva/dsh-session-weave

# Upgrade to latest
dsh plugin --profile web update @nz_in_dva/dsh-session-weave
```

On Desktop (macOS / Windows): open **Plugins → Add plugin**, enter `@nz_in_dva/dsh-session-weave`, then restart DSH after installing or updating. After restarting, open **Settings → 鲸织**.

Uninstall:

```bash
dsh plugin --profile web remove @nz_in_dva/dsh-session-weave
```

On Desktop, remove it from the Plugins page and restart. Plugin data lives in:
- macOS / Linux: `~/.dsh/plugins/session-weave/`
- Windows: `%USERPROFILE%\.dsh\plugins\session-weave\` (or `%DSH_HOME%\plugins\session-weave\` when `DSH_HOME` is set)

Delete that folder for a clean removal (the derived index is rebuilt on the next install).

## Shortcuts (macOS / Windows)

| Action | macOS | Windows / Linux |
| --- | --- | --- |
| Toggle Session Weave overlay | `⌘⇧G` | `Ctrl+Shift+G` |
| Quick-open session in graph / list | `⌘+Click` | `Alt+Click` |
| Multi-select nodes for `@session` | `Shift+Click` (or node check badge) | `Ctrl+Click` / `Shift+Click` (or node check badge) |
| Graph history back / forward | `⌘[` / `⌘]` or trackpad swipe | `Alt+←` / `Alt+→` (also `Ctrl+[` / `Ctrl+]`) |
| Refresh client window in dev | `⌘R` | `Ctrl+R` |

> Session Weave never overrides DSH's native `⌘K` / `Ctrl+K` search shortcut.

## What it does

- **Sidebar session tags and hover summaries**: two lines of conclusion, up to three entity tags, and a collaborating-agent badge under the session title; hovering a session card shows its latest AI summary.
- **Interactive relationship graph (`⌘⇧G` / `Ctrl+Shift+G`)**: a standalone overlay with 1–2 hop relationships, a right-hand inspector for conclusions, decisions and files, plus curation (pin, suppress edge, merge entity, mute) and native `@[title](dsh-session:...)` reference insertion into the composer.
- **Native `@session` references**: counts existing mentions in the draft, honours the host `maxReferences` quota (3 by default), and escapes `]` / `)` in titles so an oversized reference never breaks an accepted turn.
- **CJK hybrid search**: the plugin's private small corpus uses `LIKE` for ≤2-character queries and FTS5 `trigram` for ≥3 characters, layered with exact alias hits and native `ctx.sessionQuery.searchSessions` (gracefully skipped when unavailable).
- **Optional Conch collaboration links**: when the same author's Conch plugin is installed (`~/.dsh/agent-relay/agent-relay.sqlite`), a read-only snapshot diff adds cross-agent relay/subscription relationships to the graph. Without Conch it stays quiet and everything else still works.
- **Agent query tools**: registers `search_weave_sessions` (CJK/entity hybrid search over past sessions), `get_weave_relations` (lineage / shared-entity / Conch-relay neighbours), `read_weave_session` (read a referenced session's summary or full text on demand), and `manage_session_tags`. The first two let the agent dig up past sessions without an `@session` reference.
- **Pure-graph `GraphStore` SPI**: ships a single-file SQLite backend; third-party plugins can provide Kuzu / Neo4j and other backends through the Cordis `sessionGraphStoreProvider` service and verify them with `runGraphStoreConformanceSuite`.
- **Native settings section**: health, index stats, Conch sync, L2 entities, custom keywords, workspace opt-out, index refresh, and signed JSON snapshot export.

## Data, permissions, and privacy

- **Reads**: local session lists, titles, and summaries via DSH `sessionQuery`; with AI summaries enabled it also reads the latest few turns to summarize. DSH session data is never modified.
- **Writes**: only `~/.dsh/plugins/session-weave/graph.db` (SQLite, `0o600`) and `settings.json` beside it. Exported snapshot JSON is written where you choose.
- **Conch (optional)**: opens `~/.dsh/agent-relay/agent-relay.sqlite` read-only and never reads `content`/`body` columns. Override the path with `conchDbPath`.
- **LLM summaries (on by default, can be disabled)**: uses DSH's configured default model (`ctx.get("llm")` + `agentDefaultModel`) and sends the latest `llmSummaryTurns` (5 by default) turns to that model. This sends session content to your model provider; disable **会话空闲自动概括与定时补漏** in **Settings → 鲸织** or opt out sensitive workspaces if you do not want that.
- **Network**: the plugin makes no outbound requests and has no telemetry. Its HTTP RPC routes live only on DSH's authenticated connection (`/api/session-weave/*`). The **optional MCP service** (off by default) listens on a loopback port for other agents and is never exposed to the internet.
- **Workspace opt-out**: excluded workspaces are purged immediately and are not indexed again.
- **L2 entity extraction**: off by default; when enabled it only runs local rules to add code file paths and SQL table names (up to 10 per session) and makes no extra model calls.

## Configuration

### Settings section (recommended)

Open **Settings → 鲸织**:

| Setting | Default | Description |
| --- | --- | --- |
| 侧栏会话下方显示实体标签 | On | Entity tags under sidebar session rows |
| 悬停会话卡片显示 AI 摘要 | On | Show the latest summary on hover |
| 会话空闲自动概括与定时补漏 | On | Summaries via the configured default model; tune turns, idle delay, sweep interval |
| 关联同代码文件与数据表会话 | Off | L2 entities (code files, SQL table names) |
| 关联跨 Agent 协同会话 | On | Read Conch's SQLite database read-only |
| 自定义关键词 | Empty | Extra keywords for rule-based entity extraction |
| 排除工作区 | Empty | Workspaces excluded from derived indexing |
| 默认跳数 | 1 | 1 or 2 hops |
| 引用上限覆盖 | Follow host | Override `maxReferences` between 1 and 20 |

### Plugin config (`cordis.patch.yml`)

Usually unnecessary; advanced overrides go on the plugin row in the profile:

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
        # Optional MCP service (off by default)
        enableMcp: false
        mcpHost: 127.0.0.1
        mcpPort: 16800
```

Other optional fields: `settingsPath`, `runtimeModulePath`.

### MCP service (optional, for other agents)

Set `enableMcp` to `true` and restart DSH; the plugin then starts a Streamable HTTP MCP server on `mcpHost:mcpPort` (default `127.0.0.1:16800`) at the `/mcp` path. It exposes three read-only tools backed by the same core logic and opt-out constraints as the DSH-native tools:

- `search_weave_sessions`: CJK/entity hybrid search over past sessions;
- `get_weave_relations`: lineage / shared-entity / Conch-relay neighbours;
- `read_weave_session`: read a referenced session's transcript on demand.

Claude Code, Codex, Antigravity, Hermes, Doubao, and other agents can point their MCP client at `http://127.0.0.1:16800/mcp` (DSH must be running). The port is bound to loopback only; it stops listening when the switch is off or the plugin is removed.

## Local development

```bash
npm ci
npm run verify:all   # typecheck + build + unit tests + read-only M0 checks
npm pack --dry-run   # inspect the files that would be published
```

When working against a checkout linked into a profile, set `hotReload: true` in the plugin config (or `DSH_WEAVE_DEV_RELOAD=1`), then:

```bash
npm run dev:sync     # build and atomically replace host-runtime.js / client.js in the installed folder
```

The host hot-swaps its runtime; refresh the client window (`⌘R` on macOS / `Ctrl+R` on Windows) to pick up new UI. Release builds leave hot reload off by default.

### Layout

```text
src/
  index.ts                 # Cordis host entry (events, backfill, Conch sync, Cordis SPI)
  api.ts                   # DSH connection.fetch RPC bridge (/api/session-weave/*)
  client.ts                # Cordis client entry (non-intrusive list slots + ⌘⇧G shortcut)
  store/                   # GraphStore SPI, SQLite backend, migrations, conformance suite
  indexer/                 # entity resolver, rule extractor, Conch adapter, session sync, search
  services/                # mention quota, settings, RPC orchestration, LLM summaries, references
  client/                  # graph overlay, settings panel, styles, RPC bridge
docs/design-v2.1.md        # full architecture and review notes
scripts/                   # build, dev sync, read-only M0 verification
```

## Custom graph backends (SPI)

A third-party DSH plugin can provide a `GraphStoreProvider` through Cordis:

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

## Compatibility and limits

- Requires DSH `0.3.x` (`engines.dsh: >=0.3.0-rc.1 <0.4.0`) and Node.js 24; older hosts are untested.
- The built-in backend is a local single-file SQLite derived index; custom `sessionGraphStoreProvider` backends still keep SQLite as cache.
- Search is lexical / FTS5 trigram — no vector embeddings.
- The graph defaults to 1 hop and can be set to 2; shared-entity links have a fan-out cap and a small-workspace guard to avoid hub noise.
- The first backfill over a large history takes a little time; use **Refresh index** in settings if needed.
- LLM summaries need a working default model in DSH; without one they are skipped and the rest keeps working.
- Without Conch installed, cross-agent links are skipped automatically.

Architecture and review notes: [docs/design-v2.1.md](./docs/design-v2.1.md).

## License

[Apache-2.0](./LICENSE)
