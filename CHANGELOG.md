# Changelog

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

