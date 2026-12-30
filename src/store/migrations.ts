import type { DatabaseSync } from "node:sqlite";

export const LATEST_SCHEMA_VERSION = 3;

interface Migration {
  version: number;
  up(db: DatabaseSync): void;
}

const MIGRATIONS: Migration[] = [
  {
    version: 1,
    up(db) {
      db.exec(`
        -- ============== A. 插件私有表（摘要、中文小语料、向量、人工整理日志） ==============
        CREATE TABLE IF NOT EXISTS session_summaries (
          session_id           TEXT PRIMARY KEY,
          workspace_id         TEXT NOT NULL,
          title                TEXT NOT NULL,
          summary              TEXT NOT NULL DEFAULT '',
          decision             TEXT NOT NULL DEFAULT '',
          tags_text            TEXT NOT NULL DEFAULT '',
          files_json           TEXT NOT NULL DEFAULT '[]',
          captured_through_seq INTEGER NOT NULL DEFAULT 0,
          updated_at           INTEGER NOT NULL,
          indexed_at           INTEGER NOT NULL
        ) STRICT;

        CREATE INDEX IF NOT EXISTS idx_sum_ws_updated
          ON session_summaries(workspace_id, updated_at DESC);

        -- >=3 字中文子串检索（<=2 字在 session_summaries / entity_aliases 上走 instr/LIKE）
        CREATE VIRTUAL TABLE IF NOT EXISTS fts_summary_trigram USING fts5(
          session_id UNINDEXED,
          title,
          summary,
          decision,
          tags_text,
          tokenize = 'trigram'
        );

        -- 私有向量表（带 model_id 与维度防混用）
        CREATE TABLE IF NOT EXISTS entity_embeddings (
          entity_id            TEXT PRIMARY KEY,
          model_id             TEXT NOT NULL,
          dim                  INTEGER NOT NULL,
          vector               BLOB NOT NULL,
          updated_at           INTEGER NOT NULL
        ) STRICT;

        -- Append-only 人工整理日志（第二真相源，重建缓存或切换图库后回放零丢失）
        CREATE TABLE IF NOT EXISTS user_curation_log (
          seq                  INTEGER PRIMARY KEY AUTOINCREMENT,
          op_type              TEXT NOT NULL,
          payload_json         TEXT NOT NULL,
          created_at           INTEGER NOT NULL
        ) STRICT;

        -- 外部同步状态（Conch 整表快照 diff 触发水位与状态记录）
        CREATE TABLE IF NOT EXISTS sync_state (
          source_name          TEXT PRIMARY KEY,
          cursor_json          TEXT NOT NULL DEFAULT '{}',
          schema_ok            INTEGER NOT NULL DEFAULT 1,
          detail               TEXT NOT NULL DEFAULT '',
          last_synced_at       INTEGER NOT NULL
        ) STRICT;

        -- ============== B. 纯图存储表（GraphStore SPI 实现） ==============
        CREATE TABLE IF NOT EXISTS graph_sessions (
          session_id           TEXT PRIMARY KEY,
          workspace_id         TEXT NOT NULL,
          cwd                  TEXT NOT NULL DEFAULT '',
          origin               TEXT NOT NULL DEFAULT 'root',
          archived             INTEGER NOT NULL DEFAULT 0,
          deleted              INTEGER NOT NULL DEFAULT 0,
          opt_out              INTEGER NOT NULL DEFAULT 0,
          updated_at           INTEGER NOT NULL
        ) STRICT;

        CREATE INDEX IF NOT EXISTS idx_gsess_ws_active
          ON graph_sessions(workspace_id, archived, deleted, opt_out, updated_at DESC);

        CREATE TABLE IF NOT EXISTS entities (
          id                   TEXT PRIMARY KEY,
          kind_family          TEXT NOT NULL,
          kind                 TEXT NOT NULL,
          canonical_name       TEXT NOT NULL,
          scope_key            TEXT NOT NULL DEFAULT '',
          provenance           TEXT NOT NULL DEFAULT 'rule',
          confidence           REAL NOT NULL DEFAULT 0.8,
          status               TEXT NOT NULL DEFAULT 'active',
          merged_into_id       TEXT DEFAULT NULL REFERENCES entities(id),
          metadata_json        TEXT NOT NULL DEFAULT '{}',
          created_at           INTEGER NOT NULL,
          updated_at           INTEGER NOT NULL
        ) STRICT;

        CREATE INDEX IF NOT EXISTS idx_ent_scope_status
          ON entities(scope_key, status, kind_family);

        CREATE TABLE IF NOT EXISTS entity_aliases (
          scope_key            TEXT NOT NULL DEFAULT '',
          kind_family          TEXT NOT NULL,
          alias_norm           TEXT NOT NULL,
          entity_id            TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
          raw_alias            TEXT NOT NULL,
          created_at           INTEGER NOT NULL,
          PRIMARY KEY (scope_key, kind_family, alias_norm)
        ) STRICT;

        CREATE INDEX IF NOT EXISTS idx_alias_entity
          ON entity_aliases(entity_id);

        CREATE TABLE IF NOT EXISTS entity_ws_stats (
          entity_id            TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
          workspace_id         TEXT NOT NULL,
          session_cnt          INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (entity_id, workspace_id)
        ) STRICT;

        CREATE TABLE IF NOT EXISTS edges (
          id                   TEXT PRIMARY KEY,
          src_type             TEXT NOT NULL,
          src_id               TEXT NOT NULL,
          dst_type             TEXT NOT NULL,
          dst_id               TEXT NOT NULL,
          relation             TEXT NOT NULL,
          provenance           TEXT NOT NULL,
          confidence           REAL NOT NULL DEFAULT 0.8,
          pinned               INTEGER NOT NULL DEFAULT 0,
          suppressed           INTEGER NOT NULL DEFAULT 0,
          source_gone          INTEGER NOT NULL DEFAULT 0,
          valid_from           INTEGER DEFAULT NULL,
          valid_to             INTEGER DEFAULT NULL,
          metadata_json        TEXT NOT NULL DEFAULT '{}',
          updated_at           INTEGER NOT NULL
        ) STRICT;

        CREATE UNIQUE INDEX IF NOT EXISTS idx_edges_uniq
          ON edges(src_type, src_id, relation, dst_type, dst_id);

        CREATE INDEX IF NOT EXISTS idx_edges_dst
          ON edges(dst_type, dst_id, relation, suppressed);

        CREATE TABLE IF NOT EXISTS entity_merge_suggestions (
          id                   TEXT PRIMARY KEY,
          source_entity_id     TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
          target_entity_id     TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
          dice_score           REAL NOT NULL,
          cosine_score         REAL DEFAULT NULL,
          status               TEXT NOT NULL DEFAULT 'pending',
          created_at           INTEGER NOT NULL
        ) STRICT;

        CREATE TABLE IF NOT EXISTS entity_merge_blocks (
          entity_a             TEXT NOT NULL,
          entity_b             TEXT NOT NULL,
          reason               TEXT NOT NULL DEFAULT 'dismissed',
          created_at           INTEGER NOT NULL,
          PRIMARY KEY (entity_a, entity_b)
        ) STRICT;
      `);
    },
  },
  {
    version: 2,
    up(db) {
      db.exec(`
        -- LLM 摘要持久化缓存（跨重建保留，避免重复消耗 Token）
        CREATE TABLE IF NOT EXISTS llm_summary_cache (
          session_id    TEXT PRIMARY KEY,
          through_seq   INTEGER NOT NULL DEFAULT 0,
          model_id      TEXT NOT NULL DEFAULT '',
          summary       TEXT NOT NULL DEFAULT '',
          decision      TEXT NOT NULL DEFAULT '',
          summarized_at INTEGER NOT NULL
        ) STRICT;
      `);
    },
  },
  {
    version: 3,
    up(db) {
      db.exec(`
        -- 会话活动统计列（-1 表示尚未统计，旧缓存由清理扫描器按需补查）
        ALTER TABLE session_summaries ADD COLUMN user_turns INTEGER NOT NULL DEFAULT -1;
        ALTER TABLE session_summaries ADD COLUMN assistant_turns INTEGER NOT NULL DEFAULT -1;
        ALTER TABLE session_summaries ADD COLUMN event_count INTEGER NOT NULL DEFAULT -1;

        -- 自动/手动归档清理批次账本（可逆，仅记录宿主原生归档）
        CREATE TABLE IF NOT EXISTS cleanup_batches (
          id            TEXT PRIMARY KEY,
          source        TEXT NOT NULL,
          archived_cnt  INTEGER NOT NULL DEFAULT 0,
          failed_cnt    INTEGER NOT NULL DEFAULT 0,
          model_id      TEXT NOT NULL DEFAULT '',
          input_tokens  INTEGER NOT NULL DEFAULT 0,
          output_tokens INTEGER NOT NULL DEFAULT 0,
          total_tokens  INTEGER NOT NULL DEFAULT 0,
          created_at    INTEGER NOT NULL,
          restored_at   INTEGER DEFAULT NULL
        ) STRICT;

        CREATE INDEX IF NOT EXISTS idx_cleanup_batches_created
          ON cleanup_batches(created_at DESC);

        -- 批次内单条会话明细与模型理由快照
        CREATE TABLE IF NOT EXISTS cleanup_batch_items (
          batch_id           TEXT NOT NULL REFERENCES cleanup_batches(id) ON DELETE CASCADE,
          session_id         TEXT NOT NULL,
          workspace_id       TEXT NOT NULL DEFAULT '',
          title_snapshot     TEXT NOT NULL DEFAULT '',
          matched_rules_json TEXT NOT NULL DEFAULT '[]',
          model_verdict      TEXT NOT NULL DEFAULT '',
          model_reason       TEXT NOT NULL DEFAULT '',
          status             TEXT NOT NULL DEFAULT 'applied',
          error_detail       TEXT NOT NULL DEFAULT '',
          updated_at         INTEGER NOT NULL,
          PRIMARY KEY (batch_id, session_id)
        ) STRICT;

        CREATE INDEX IF NOT EXISTS idx_cleanup_batch_items_sid
          ON cleanup_batch_items(session_id, status);

        -- 手动永久保留名单（同步记录到 user_curation_log，重建索引不丢失）
        CREATE TABLE IF NOT EXISTS cleanup_dismissals (
          session_id  TEXT PRIMARY KEY,
          title_hint  TEXT NOT NULL DEFAULT '',
          reason      TEXT NOT NULL DEFAULT 'user_keep',
          created_at  INTEGER NOT NULL
        ) STRICT;

        -- 模型审核 KEEP 冷却缓存（防止定时巡检反复重审未更新的保留会话）
        CREATE TABLE IF NOT EXISTS cleanup_review_cache (
          session_id         TEXT PRIMARY KEY,
          session_updated_at INTEGER NOT NULL DEFAULT 0,
          verdict            TEXT NOT NULL,
          reason             TEXT NOT NULL DEFAULT '',
          model_id           TEXT NOT NULL DEFAULT '',
          reviewed_at        INTEGER NOT NULL,
          expires_at         INTEGER NOT NULL
        ) STRICT;
      `);
    },
  },
];

export function runMigrations(db: DatabaseSync): number {
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 5000;");

  const row = db.prepare("PRAGMA user_version").get() as { user_version: number } | undefined;
  let current = row?.user_version ?? 0;

  if (current > LATEST_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported graph.db schema version ${current} (max supported: ${LATEST_SCHEMA_VERSION})`,
    );
  }

  for (const migration of MIGRATIONS) {
    if (migration.version <= current) continue;
    db.exec("BEGIN IMMEDIATE");
    try {
      migration.up(db);
      db.exec(`PRAGMA user_version = ${migration.version}`);
      db.exec("COMMIT");
      current = migration.version;
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }

  return current;
}
