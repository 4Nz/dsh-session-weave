# Changelog

## 0.3.0

### Added
- **Auto Light/Dark Theme Adaptation** (#3):
  - Automatically detects and tracks DSH host light/dark appearance via host theme attributes, classes, computed background luminance, and `prefers-color-scheme`, switching graph canvas, overlay modal, hover cards, settings panel, and badges seamlessly.
- **Workspace Running-Session Indicator & Hover Overview** (#4):
  - Shows a live running-session count pill on sidebar workspace rows (aggregating active main sessions and running subagents across workspaces and ungrouped sessions).
  - Enriches workspace hover cards with an overview of currently running sessions, and adds a `showWorkspaceRunning` toggle in both the sidebar view-options menu and Settings.
- **LLM Auto-Tagging & Expanded Rule Extractor** (#5):
  - Extracts 1–3 high-signal tags (`service` / `feature` / `concept`) during the existing idle/manual AI summarization call with zero extra requests, preferring existing workspace/global top entity vocabulary while filtering generic stopwords, external agent names, and paths/URLs.
  - Persists LLM tags under `provenance = 'llm'` without overwriting manual/rule tags or resurrecting user-suppressed tags.
  - Expanded zero-cost curated entity rules with strict word boundaries (including Pull Request, WorkBuddy, ComfyUI, DingTalk, Feishu, WeCom, Bilibili, TypeScript, React, Vue, Next.js, Electron, Node.js, Python, Rust, Go, Graph DB, and more).

### Fixed
- **Sidebar Auto-Tag Refresh** (#5):
  - Subscribes to `ctx.sessions.list` so newly created sessions, finished turns (`running: true -> false`), title updates, and idle updates automatically trigger a debounced `hoverCache` refresh instead of keeping empty/`null` cache entries stuck until restart.
  - Added a 60s visible-tab fallback sweep (`refreshStaleMissing`) with a 5x cooldown for already-summarized tagless sessions to surface background LLM tags and Conch updates automatically.
- **Dark HoverCard Contrast** (#4): Improved dark-theme hover card readability and contrast against host surfaces.

## 0.2.0

### Added
- **Session Cleanup (Automatic Silent Archive) v1**:
  - Three-stage safety pipeline: protected whitelist (running sessions, pinned sessions, recently active window, opt-out workspaces, parents with unarchived child branches, active Conch routes, `@session`-referenced sessions, manual curation/pins), four configurable screening rules (`emptySession`, `shortNoOutput`, `endedNotification`, `staleOrphan`), and optional auxiliary-model review on the dedicated `session-weave-cleanup` slot (lowest reasoning effort, sanitized metadata only, explicit `KEEP` cooldown, fail-closed on any model/stream error).
  - Custom keep keywords (matched against tags and optionally titles), single-session permanent keep synced to `user_curation_log`, and sidebar session context-menu toggle for permanent keep / cancel keep.
  - Reversible host-native archive only (`archiveSession` / `unarchiveSession`, no physical deletion): dry-run preview, run now, opt-in scheduled sweeps (off by default), batch history with one-sentence model reason and token usage, restore / restore-and-keep, restore whole batch, and an Open-session jump from the settings panel.
  - New authenticated RPCs (`cleanup_status`, `cleanup_run`, `cleanup_batches`, `cleanup_action`) and Migration v3 tables for cleanup batches, items, dismissals, and review cache.
- **Settings Redesign**: Simplified to a flat two-tab layout (`常规` / `会话清理`) with DSH-native row styling and plain-language copy across both Chinese and English locales.
- **Marketplace Presentation**: Added root `screenshots.json` with a new dark weave logo cover as the first image plus four feature screenshots so marketplace search cards show a default preview.

### Changed
- **DSH 0.4.0 Compatibility**:
  - Workspace registry v3 support (`defaultEnvironmentId`, `environments.mainDirectory/get`, `sessionIds`, `resolveBySession`) with backward compatibility for 0.3.x `Workspace.path`.
  - Relaxed runtime requirement to `engines.dsh: ">=0.3.0-rc.1 <0.5.0-0"` (supports `0.4.0-rc.x` and `0.4.0`), and added `manifestVersion: 1` plus `@deepseek-ai/dsh-client-commands` / `@deepseek-ai/dsh-client-shortcuts` to client manifest metadata.
  - Aligned `dsh-session:` reference URIs to canonical `base64url(JSON.stringify(sessionId))` while still decoding legacy drafts.
  - Host full-text search now prefers `ctx.sessionSearch.search()` with a contract-correct `sessionQuery.searchSessions` fallback (including throw fallback); archive/unarchive/delete events are synced immediately (`workspace/session-unarchiving`, `workspace/session-deleted`).
  - Auxiliary model routing now uses the public `AuxiliaryModel.bindSlot` / `slot.resolve` contract with `prepareCall(..., configure)` reasoning-effort control and safe fallback to `agentDefaultModel` on 0.3.x hosts.
  - Standard `ShortcutCommand` shortcut registration (`Mod+Shift+G`) with legacy keydown fallback.

### Fixed
- **Marketplace Card Preview**: Shipped `screenshots.json` so search-list cards render preview images without opening the detail modal.
- **Non-Conch Environments**: Cleanup notification copy no longer depends on Conch terminology, and cleanup runs cleanly without Conch installed.

## 0.1.1

### Added
- **Settings Header Quick Links**: Added lightweight `Star 收藏` (GitHub repository) and `反馈 Issue` (pre-filled OS & plugin template, zero private data) buttons right under the Settings panel header, with automatic zh/en locale switching.

### Changed
- **Settings Panel**: Temporarily hid the `关联同代码文件与数据表会话` (`enableL2Identifiers`) toggle from the UI to avoid slow full-pass extraction on large session histories (backend compatibility preserved, off by default).

## 0.1.0

### Added
- **Pure-Graph `GraphStore` SPI + Built-in SQLite (`node:sqlite`)**:
  - Single-file `graph.db` (`0o600`), `STRICT` tables, `PRAGMA user_version` migrator, incremental `entity_ws_stats`.
  - Deterministic 1–2 hop CTE traversal: native lineage + Conch `external_session` relay at hop 1 (no `same_cwd` clique explosion), shared entities at hop 2 with small-workspace hub protection (`ratio > 0.6 AND cnt >= 5 AND total >= 10`) and per-entity fanout limits.
  - Append-only `user_curation_log` for lossless `pin` / `suppress_edge` / `merge` / `unmerge` / `mute_entity` replay across cache rebuilds or backend migrations.
  - Signed SHA-256 `exportSignedSnapshot` / `importSignedSnapshot` and reusable `runGraphStoreConformanceSuite` for future custom graph DB backends (Kuzu / Neo4j) via Cordis `sessionGraphStoreProvider`.
- **DSH Live Session Indexer (`DshSessionIndexer`)**:
  - Backfill & reconciliation via `ctx.sessionQuery.listSessions` / `readTitleSnapshots` / `workspaceRegistry.archivedSessionIds`.
  - Native lineage extraction (`forked_from`, `subagent_of`, `side_of`, `rewound_from`), fork-point incremental extraction, subagent skip policy, and exact Conch tool-call `relayed_to` extraction.
  - Sensitive workspace opt-out with immediate derived-data purge and deleted-session tombstone cleanup.
- **3-Way CJK Hybrid Search**:
  - Private small corpus (`<=2` char `LIKE/instr` + `>=3` char FTS5 `trigram`), indexed alias exact hit (`getSessionsByEntityIds`), and native `ctx.sessionQuery.searchSessions` with graceful `SEARCH_DISABLED` fallback.
- **Conch Read-Only Snapshot Diff Adapter (`ConchSnapshotAdapter`)**:
  - `readOnly: true` + `busy_timeout=5000` (no `immutable=1`), `user_version >= 13` & required columns gate, friendly agent names via `agent-aliases.json`, temporal `conch_route` tombstones, zero reads of `content`/`body`.
- **Zero-Intrusion DSH Client UI**:
  - Real `list` slots only: `sidebar.session.row.hover`, `sidebar.workspaces.session.row.action`, `conversation.input.left`, `sidebar.footer.action`, `shell.overlay`, `settings.section`, `settings.section.icon`.
  - `⌘⇧G` (`Mod+Shift+G`) interactive radial SVG relationship graph + right inspector + edge curation + live composer draft bridge for native `@[label](dsh-session:<base64url>)` quota validation and cursor insertion.
  - Native DSH Settings panel with health metrics, Conch sync trigger, L2 toggle, custom keywords, workspace opt-out, index refresh, and JSON snapshot export.
- **DSH bundle packaging**:
  - `locale/en.json` and `locale/zh.json` display metadata, `./locale/*.json` and `./icon` exports, a 384 px icon, and the Apache-2.0 `LICENSE` file.
  - Chinese and English READMEs covering install, usage, data/privacy, configuration, and limits.
  - `hotReload` is now off by default (opt in for local development); `PLUGIN_VERSION` is read from `package.json` at runtime.
- **Agent query tools**:
  - `search_weave_sessions`: CJK/entity hybrid search over past sessions with opt-out filtering, bounded hits, and matched-by source labels.
  - `get_weave_relations`: 1–2 hop neighbours via native lineage, shared entities, and Conch relay, each with a human-readable reason.
  - Both are read-only and registered alongside `read_weave_session` / `manage_session_tags`.
- **Optional MCP service**:
  - A Streamable HTTP MCP server (`@modelcontextprotocol/sdk`) toggled by `config.enableMcp` (off by default), bound to `127.0.0.1:16800` by default.
  - Exposes `search_weave_sessions`, `get_weave_relations`, and `read_weave_session` for Claude Code / Codex / Antigravity / Hermes / Doubao and other MCP clients.
