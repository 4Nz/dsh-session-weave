import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  AgentSummary,
  AliasRecord,
  CurationOp,
  EdgeKey,
  EntityKind,
  EntityRecord,
  EntitySummary,
  GraphEdge,
  GraphMutationBatch,
  GraphSnapshotChunk,
  GraphStore,
  KindFamily,
  Provenance,
  SessionTopologyNode,
  SignedGraphSnapshot,
  StoreStats,
  SubgraphQuery,
  SubgraphResult,
  WorkspaceSummary,
} from "./graph-store.js";
import { LATEST_SCHEMA_VERSION, runMigrations } from "./migrations.js";
import * as cleanup from "./sqlite/cleanup.js";
import * as curation from "./sqlite/curation.js";
import * as graphQueries from "./sqlite/graph-queries.js";
import * as localCache from "./sqlite/local-cache.js";
import * as snapshot from "./sqlite/snapshot.js";
import type {
  CleanupBatchItemRecord,
  CleanupBatchRecord,
  CleanupBatchSource,
  CleanupDismissalRecord,
  CleanupReviewCacheEntry,
  CleanupSessionFact,
  LlmSummaryCacheEntry,
  LocalTextHit,
  SessionMetaRecord,
  SessionSummaryRecord,
  SessionSyncSnapshotRow,
  SqliteStoreRuntime,
} from "./sqlite/types.js";

export type {
  CleanupBatchItemRecord,
  CleanupBatchRecord,
  CleanupBatchSource,
  CleanupDismissalRecord,
  CleanupReviewCacheEntry,
  CleanupSessionFact,
  LlmSummaryCacheEntry,
  LocalTextHit,
  SessionMetaRecord,
  SessionSummaryRecord,
  SessionSyncSnapshotRow,
};

export class SqliteGraphStore implements GraphStore {
  readonly schemaVersion = LATEST_SCHEMA_VERSION;
  private db: DatabaseSync | null = null;
  private readonly dbPath: string;
  private bulkDepth = 0;
  private statsDirty = false;
  private readonly rt: SqliteStoreRuntime;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    this.rt = {
      schemaVersion: this.schemaVersion,
      getDb: () => this.getDb(),
      withTx: (fn) => this.withTx(fn),
      recomputeEntityWsStatsInTx: (db, force) => this.recomputeEntityWsStatsInTx(db, force),
      upsertSessionsInTx: (db, sessions) => this.upsertSessionsInTx(db, sessions),
      upsertEntitiesInTx: (db, entities) => this.upsertEntitiesInTx(db, entities),
      upsertAliasesInTx: (db, aliases) => this.upsertAliasesInTx(db, aliases),
      upsertEdgesInTx: (db, edges) => this.upsertEdgesInTx(db, edges),
      resolveAlias: (scopeKey, kindFamily, aliasNorm) =>
        this.resolveAlias(scopeKey, kindFamily, aliasNorm),
      enforceFilePermissions: () => this.enforceFilePermissions(),
    };
  }

  private enforceFilePermissions(): void {
    if (this.dbPath === ":memory:") return;
    for (const suffix of ["", "-wal", "-shm"]) {
      const target = `${this.dbPath}${suffix}`;
      if (existsSync(target)) {
        try {
          chmodSync(target, 0o600);
        } catch {
          // Ignore on platforms that do not enforce POSIX file modes
        }
      }
    }
  }

  async init(): Promise<void> {
    if (this.db) return;
    if (this.dbPath !== ":memory:") {
      mkdirSync(dirname(this.dbPath), { recursive: true, mode: 0o700 });
    }
    this.db = new DatabaseSync(this.dbPath);
    runMigrations(this.db);
    this.enforceFilePermissions();
  }

  /**
   * 批量写入作用域：在批量同步期间推迟全表 entity_ws_stats 重算，仅在最外层结束时重算一次
   */
  async runBulkUpdate<T>(fn: () => Promise<T>): Promise<T> {
    this.bulkDepth++;
    try {
      return await fn();
    } finally {
      this.bulkDepth = Math.max(0, this.bulkDepth - 1);
      if (this.bulkDepth === 0 && this.statsDirty && this.db) {
        this.statsDirty = false;
        this.withTx((db) => {
          this.recomputeEntityWsStatsInTx(db, true);
        });
      }
    }
  }

  private getDb(): DatabaseSync {
    if (!this.db) throw new Error("SqliteGraphStore not initialized. Call init() first.");
    return this.db;
  }

  private withTx<T>(fn: (db: DatabaseSync) => T): T {
    const db = this.getDb();
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn(db);
      db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure when already rolled back
      }
      throw error;
    }
  }

  async healthCheck(): Promise<{ ok: boolean; latencyMs: number; detail?: string }> {
    const start = performance.now();
    try {
      const db = this.getDb();
      const row = db.prepare("SELECT COUNT(*) AS c FROM graph_sessions").get() as { c: number };
      return {
        ok: true,
        latencyMs: Math.round((performance.now() - start) * 100) / 100,
        detail: `sqlite(v${this.schemaVersion}), sessions=${row.c}`,
      };
    } catch (error) {
      return {
        ok: false,
        latencyMs: Math.round((performance.now() - start) * 100) / 100,
        detail: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async upsertSessions(sessions: SessionTopologyNode[]): Promise<void> {
    if (sessions.length === 0) return;
    this.withTx((db) => {
      this.upsertSessionsInTx(db, sessions);
      this.recomputeEntityWsStatsInTx(db);
    });
  }

  async applyMutations(batch: GraphMutationBatch): Promise<void> {
    this.withTx((db) => {
      if (batch.sessions?.length) this.upsertSessionsInTx(db, batch.sessions);
      if (batch.entities?.length) this.upsertEntitiesInTx(db, batch.entities);
      if (batch.aliases?.length) this.upsertAliasesInTx(db, batch.aliases);
      if (batch.edges?.length) this.upsertEdgesInTx(db, batch.edges);
      this.recomputeEntityWsStatsInTx(db);
    });
  }

  async replaceSessionEdges(
    sessionId: string,
    provenance: Provenance,
    edges: GraphEdge[],
  ): Promise<void> {
    this.withTx((db) => {
      db.prepare(`
        DELETE FROM edges
        WHERE src_type = 'session'
          AND src_id = ?
          AND provenance = ?
          AND provenance <> 'manual'
          AND suppressed = 0
      `).run(sessionId, provenance);

      if (edges.length > 0) {
        this.upsertEdgesInTx(db, edges);
      }
      this.recomputeEntityWsStatsInTx(db);
    });
  }

  private upsertSessionsInTx(db: DatabaseSync, sessions: SessionTopologyNode[]): void {
    const stmt = db.prepare(`
      INSERT INTO graph_sessions (
        session_id, workspace_id, cwd, origin, archived, deleted, opt_out, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        workspace_id = excluded.workspace_id,
        cwd = CASE WHEN excluded.cwd <> '' THEN excluded.cwd ELSE graph_sessions.cwd END,
        origin = excluded.origin,
        archived = excluded.archived,
        deleted = excluded.deleted,
        opt_out = excluded.opt_out,
        updated_at = MAX(graph_sessions.updated_at, excluded.updated_at)
    `);
    for (const s of sessions) {
      stmt.run(
        s.sessionId,
        s.workspaceId,
        s.cwd ?? "",
        s.origin ?? "root",
        s.archived ? 1 : 0,
        s.deleted ? 1 : 0,
        s.optOut ? 1 : 0,
        s.updatedAt,
      );
    }
  }

  private upsertEntitiesInTx(db: DatabaseSync, entities: EntityRecord[]): void {
    const stmt = db.prepare(`
      INSERT INTO entities (
        id, kind_family, kind, canonical_name, scope_key, provenance,
        confidence, status, merged_into_id, metadata_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        kind = CASE
          WHEN entities.provenance = 'manual' THEN entities.kind
          WHEN excluded.provenance = 'manual' THEN excluded.kind
          ELSE entities.kind
        END,
        canonical_name = CASE
          WHEN entities.provenance = 'manual' THEN entities.canonical_name
          WHEN excluded.provenance = 'manual' THEN excluded.canonical_name
          WHEN entities.kind = 'external_session'
               AND excluded.provenance = 'conch'
               AND excluded.canonical_name <> ''
               AND excluded.canonical_name NOT LIKE '%:%'
            THEN excluded.canonical_name
          ELSE entities.canonical_name
        END,
        provenance = CASE WHEN entities.provenance = 'manual' THEN 'manual' ELSE excluded.provenance END,
        confidence = MAX(entities.confidence, excluded.confidence),
        metadata_json = CASE
          WHEN excluded.metadata_json = '{}' THEN entities.metadata_json
          WHEN entities.metadata_json = '{}' THEN excluded.metadata_json
          ELSE json_patch(entities.metadata_json, excluded.metadata_json)
        END,
        updated_at = MAX(entities.updated_at, excluded.updated_at)
      WHERE entities.status <> 'merged'
    `);
    for (const e of entities) {
      stmt.run(
        e.id,
        e.kindFamily,
        e.kind,
        e.canonicalName,
        e.scopeKey,
        e.provenance,
        Number.isFinite(e.confidence) ? e.confidence : 0.8,
        e.status ?? "active",
        e.mergedIntoId ?? null,
        JSON.stringify(e.metadata ?? {}),
        e.createdAt ?? e.updatedAt,
        e.updatedAt,
      );
    }
  }

  private upsertAliasesInTx(db: DatabaseSync, aliases: AliasRecord[]): void {
    const stmt = db.prepare(`
      INSERT INTO entity_aliases (scope_key, kind_family, alias_norm, entity_id, raw_alias, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(scope_key, kind_family, alias_norm) DO NOTHING
    `);
    const now = Date.now();
    for (const a of aliases) {
      stmt.run(a.scopeKey, a.kindFamily, a.aliasNorm, a.entityId, a.rawAlias, a.createdAt ?? now);
    }
  }

  private upsertEdgesInTx(db: DatabaseSync, edges: GraphEdge[]): void {
    const stmt = db.prepare(`
      INSERT INTO edges (
        id, src_type, src_id, dst_type, dst_id, relation, provenance,
        confidence, pinned, suppressed, source_gone, valid_from, valid_to,
        metadata_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(src_type, src_id, relation, dst_type, dst_id) DO UPDATE SET
        provenance = CASE WHEN excluded.provenance = 'manual' THEN 'manual' ELSE edges.provenance END,
        confidence = MAX(edges.confidence, excluded.confidence),
        pinned = MAX(edges.pinned, excluded.pinned),
        suppressed = CASE WHEN excluded.provenance = 'manual' THEN excluded.suppressed ELSE edges.suppressed END,
        source_gone = excluded.source_gone,
        valid_from = COALESCE(edges.valid_from, excluded.valid_from),
        valid_to = excluded.valid_to,
        metadata_json = CASE WHEN excluded.metadata_json <> '{}' THEN excluded.metadata_json ELSE edges.metadata_json END,
        updated_at = MAX(edges.updated_at, excluded.updated_at)
      WHERE (edges.provenance <> 'manual' OR excluded.provenance = 'manual')
        AND (edges.suppressed = 0 OR excluded.provenance = 'manual')
    `);
    for (const edge of edges) {
      stmt.run(
        edge.id,
        edge.srcType,
        edge.srcId,
        edge.dstType,
        edge.dstId,
        edge.relation,
        edge.provenance,
        edge.confidence,
        edge.pinned ? 1 : 0,
        edge.suppressed ? 1 : 0,
        edge.sourceGone ? 1 : 0,
        edge.validFrom ?? null,
        edge.validTo ?? null,
        JSON.stringify(edge.metadata ?? {}),
        edge.updatedAt,
      );
    }
  }

  private recomputeEntityWsStatsInTx(db: DatabaseSync, force = false): void {
    if (!force && this.bulkDepth > 0) {
      this.statsDirty = true;
      return;
    }
    db.exec("DELETE FROM entity_ws_stats");
    db.exec(`
      INSERT INTO entity_ws_stats (entity_id, workspace_id, session_cnt)
      SELECT e.dst_id AS entity_id, gs.workspace_id, COUNT(DISTINCT e.src_id) AS session_cnt
      FROM edges e
      JOIN graph_sessions gs ON gs.session_id = e.src_id
      WHERE e.src_type = 'session'
        AND e.dst_type = 'entity'
        AND e.suppressed = 0
        AND gs.archived = 0
        AND gs.deleted = 0
        AND gs.opt_out = 0
      GROUP BY e.dst_id, gs.workspace_id
    `);
  }

  // ============== 人工整理与整理日志（委派至 sqlite/curation.ts） ==============

  mergeEntities(sourceId: string, targetId: string, opts?: { recordCuration?: boolean }): Promise<void> {
    return curation.mergeEntities(this.rt, sourceId, targetId, opts);
  }

  unmergeEntity(entityId: string, opts?: { recordCuration?: boolean }): Promise<void> {
    return curation.unmergeEntity(this.rt, entityId, opts);
  }

  suppressEdge(edgeKey: EdgeKey, opts?: { recordCuration?: boolean }): Promise<void> {
    return curation.suppressEdge(this.rt, edgeKey, opts);
  }

  restoreEdge(edgeKey: EdgeKey, opts?: { recordCuration?: boolean }): Promise<void> {
    return curation.restoreEdge(this.rt, edgeKey, opts);
  }

  pinEdge(edgeKey: EdgeKey, pinned: boolean, opts?: { recordCuration?: boolean }): Promise<void> {
    return curation.pinEdge(this.rt, edgeKey, pinned, opts);
  }

  muteEntity(entityId: string, muted: boolean, opts?: { recordCuration?: boolean }): Promise<void> {
    return curation.muteEntity(this.rt, entityId, muted, opts);
  }

  listCurationLog(): Promise<CurationOp[]> {
    return curation.listCurationLog(this.rt);
  }

  syncSessionSummaryTags(sessionId: string): void {
    const sid = sessionId.trim();
    if (!sid) return;
    this.withTx((db) => {
      curation.syncSessionSummaryTagsInTx(db, sid);
    });
  }

  listSessionTags(sessionId: string): Array<{
    entityId: string;
    name: string;
    kind: EntityKind;
    manual: boolean;
  }> {
    return curation.listSessionTags(this.rt, sessionId);
  }

  addManualSessionTag(
    sessionId: string,
    rawTag: string,
    kind: "concept" | "feature" | "service" = "concept",
    opts?: { recordCuration?: boolean },
  ): Promise<{ entityId: string; name: string; kind: EntityKind } | null> {
    return curation.addManualSessionTag(this.rt, sessionId, rawTag, kind, opts);
  }

  removeSessionTag(
    sessionId: string,
    tagNameOrEntityId: string,
    opts?: { recordCuration?: boolean },
  ): Promise<boolean> {
    return curation.removeSessionTag(this.rt, sessionId, tagNameOrEntityId, opts);
  }

  replayCurationLog(ops: CurationOp[]): Promise<void> {
    return curation.replayCurationLog(this.rt, ops);
  }

  addMergeBlock(entityA: string, entityB: string, reason = "dismissed"): void {
    curation.addMergeBlock(this.rt, entityA, entityB, reason);
  }

  isMergeBlocked(entityA: string, entityB: string): boolean {
    return curation.isMergeBlocked(this.rt, entityA, entityB);
  }

  // ============== 纯图拓扑与统计查询 ==============

  async resolveAlias(
    scopeKey: string,
    kindFamily: KindFamily,
    aliasNorm: string,
  ): Promise<string | null> {
    const db = this.getDb();
    const row =
      kindFamily === "identifier"
        ? (db
            .prepare(`
              SELECT entity_id FROM entity_aliases
              WHERE kind_family = 'identifier' AND alias_norm = ? AND scope_key = ?
              LIMIT 1
            `)
            .get(aliasNorm, scopeKey) as { entity_id: string } | undefined)
        : (db
            .prepare(`
              SELECT entity_id FROM entity_aliases
              WHERE kind_family = ? AND alias_norm = ? AND scope_key IN (?, '')
              ORDER BY CASE WHEN scope_key = ? THEN 0 ELSE 1 END
              LIMIT 1
            `)
            .get(kindFamily, aliasNorm, scopeKey, scopeKey) as { entity_id: string } | undefined);
    if (!row) return null;
    return curation.resolveRedirectInTx(db, row.entity_id);
  }

  resolveAliasesForSearch(
    scopeKey: string | null,
    kindFamily: KindFamily,
    aliasNorm: string,
  ): string[] {
    if (!aliasNorm) return [];
    const db = this.getDb();
    const rows =
      scopeKey === null
        ? (db
            .prepare(`
              SELECT DISTINCT entity_id FROM entity_aliases
              WHERE kind_family = ? AND alias_norm = ?
              LIMIT 20
            `)
            .all(kindFamily, aliasNorm) as Array<{ entity_id: string }>)
        : kindFamily === "identifier"
          ? (db
              .prepare(`
                SELECT DISTINCT entity_id FROM entity_aliases
                WHERE kind_family = 'identifier' AND alias_norm = ? AND scope_key IN (?, '')
                LIMIT 20
              `)
              .all(aliasNorm, scopeKey) as Array<{ entity_id: string }>)
          : (db
              .prepare(`
                SELECT DISTINCT entity_id FROM entity_aliases
                WHERE kind_family = ? AND alias_norm = ? AND scope_key IN (?, '')
                LIMIT 20
              `)
              .all(kindFamily, aliasNorm, scopeKey) as Array<{ entity_id: string }>);
    const out = new Set<string>();
    for (const r of rows) {
      out.add(curation.resolveRedirectInTx(db, r.entity_id));
    }
    return [...out];
  }

  async getSessionsByEntityIds(
    entityIds: string[],
    opts?: { workspaceId?: string; includeArchived?: boolean; limit?: number },
  ): Promise<string[]> {
    if (entityIds.length === 0) return [];
    const db = this.getDb();
    const limit = Math.max(1, Math.min(opts?.limit ?? 100, 500));
    const includeArch = opts?.includeArchived ? 1 : 0;
    const ws = opts?.workspaceId ?? "";

    const rows = db
      .prepare(`
        SELECT DISTINCT e.src_id AS session_id, gs.updated_at
        FROM edges e
        JOIN graph_sessions gs ON gs.session_id = e.src_id
        WHERE e.dst_type = 'entity'
          AND e.dst_id IN (SELECT value FROM json_each(:entityIdsJson))
          AND e.src_type = 'session'
          AND e.suppressed = 0
          AND gs.deleted = 0
          AND gs.opt_out = 0
          AND (:includeArch = 1 OR gs.archived = 0)
          AND (:ws = '' OR gs.workspace_id = :ws)
        ORDER BY gs.updated_at DESC
        LIMIT :limit
      `)
      .all({
        entityIdsJson: JSON.stringify(entityIds),
        includeArch,
        ws,
        limit,
      }) as Array<{ session_id: string }>;

    return rows.map((r) => r.session_id);
  }

  listActiveConchRoutes(): GraphEdge[] {
    const rows = this.getDb()
      .prepare(`
        SELECT * FROM edges
        WHERE provenance = 'conch'
          AND relation = 'conch_route'
          AND valid_to IS NULL
          AND source_gone = 0
      `)
      .all() as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      id: String(r.id),
      srcType: r.src_type as "session" | "entity",
      srcId: String(r.src_id),
      dstType: r.dst_type as "session" | "entity",
      dstId: String(r.dst_id),
      relation: String(r.relation),
      provenance: r.provenance as Provenance,
      confidence: Number(r.confidence),
      pinned: Number(r.pinned) === 1,
      suppressed: Number(r.suppressed) === 1,
      sourceGone: Number(r.source_gone) === 1,
      validFrom: r.valid_from == null ? null : Number(r.valid_from),
      validTo: r.valid_to == null ? null : Number(r.valid_to),
      metadata: JSON.parse(String(r.metadata_json ?? "{}")),
      updatedAt: Number(r.updated_at),
    }));
  }

  getStats(): StoreStats {
    const db = this.getDb();
    const s = db
      .prepare(`
        SELECT
          COUNT(*) AS total,
          SUM(CASE WHEN archived = 0 AND deleted = 0 AND opt_out = 0 THEN 1 ELSE 0 END) AS active,
          SUM(CASE WHEN archived = 1 AND deleted = 0 THEN 1 ELSE 0 END) AS archived
        FROM graph_sessions
      `)
      .get() as { total: number; active: number | null; archived: number | null };
    const optWs = db
      .prepare("SELECT COUNT(DISTINCT workspace_id) AS c FROM graph_sessions WHERE opt_out = 1")
      .get() as { c: number };
    const ent = db
      .prepare(`
        SELECT
          SUM(CASE WHEN status = 'active' AND kind <> 'external_session' THEN 1 ELSE 0 END) AS biz,
          SUM(CASE WHEN status = 'active' AND kind = 'external_session' THEN 1 ELSE 0 END) AS ext
        FROM entities
      `)
      .get() as { biz: number | null; ext: number | null };
    const edg = db
      .prepare(`
        SELECT
          COUNT(*) AS total,
          SUM(CASE WHEN pinned = 1 THEN 1 ELSE 0 END) AS pinned,
          SUM(CASE WHEN suppressed = 1 THEN 1 ELSE 0 END) AS suppressed
        FROM edges
      `)
      .get() as { total: number; pinned: number | null; suppressed: number | null };
    const cur = db.prepare("SELECT COUNT(*) AS c FROM user_curation_log").get() as { c: number };

    return {
      sessions: s.total,
      activeSessions: s.active ?? 0,
      archivedSessions: s.archived ?? 0,
      optOutWorkspaces: optWs.c,
      entities: ent.biz ?? 0,
      externalSessions: ent.ext ?? 0,
      edges: edg.total,
      pinnedEdges: edg.pinned ?? 0,
      suppressedEdges: edg.suppressed ?? 0,
      curationOps: cur.c,
    };
  }

  listWorkspaces(): WorkspaceSummary[] {
    const rows = this.getDb()
      .prepare(`
        SELECT
          workspace_id,
          SUM(CASE WHEN archived = 0 AND deleted = 0 THEN 1 ELSE 0 END) AS active_cnt,
          SUM(CASE WHEN archived = 1 AND deleted = 0 THEN 1 ELSE 0 END) AS arch_cnt,
          MAX(opt_out) AS is_opt_out,
          MAX(updated_at) AS last_updated
        FROM graph_sessions
        WHERE deleted = 0 AND workspace_id <> ''
        GROUP BY workspace_id
        ORDER BY last_updated DESC
      `)
      .all() as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      workspaceId: String(r.workspace_id),
      sessionCount: Number(r.active_cnt ?? 0),
      archivedCount: Number(r.arch_cnt ?? 0),
      optOut: Number(r.is_opt_out ?? 0) === 1,
      lastUpdatedAt: Number(r.last_updated ?? 0),
    }));
  }

  listAgents(): AgentSummary[] {
    const rows = this.getDb()
      .prepare(`
        SELECT
          LOWER(COALESCE(json_extract(ent.metadata_json, '$.agent'), 'external')) AS agent,
          MAX(COALESCE(json_extract(ent.metadata_json, '$.agentDisplayName'), '')) AS display_name,
          COUNT(DISTINCT ent.id) AS ext_cnt,
          COUNT(DISTINCT CASE
            WHEN e.src_type = 'session' AND e.suppressed = 0 AND gs.deleted = 0 AND gs.opt_out = 0
            THEN e.src_id
          END) AS dsh_cnt
        FROM entities ent
        JOIN edges e ON e.dst_type = 'entity' AND e.dst_id = ent.id AND e.src_type = 'session' AND e.suppressed = 0
        JOIN graph_sessions gs ON gs.session_id = e.src_id AND gs.deleted = 0 AND gs.opt_out = 0
        WHERE ent.kind = 'external_session' AND ent.status = 'active'
        GROUP BY agent
        ORDER BY dsh_cnt DESC, ext_cnt DESC, agent ASC
      `)
      .all() as Array<Record<string, unknown>>;

    return rows.map((r) => {
      const agent = String(r.agent);
      const display = String(r.display_name || "").trim();
      return {
        agent,
        displayName: display || agent,
        externalSessionCount: Number(r.ext_cnt ?? 0),
        linkedDshSessionCount: Number(r.dsh_cnt ?? 0),
      };
    });
  }

  getAllSessionIds(): string[] {
    const rows = this.getDb()
      .prepare("SELECT session_id FROM graph_sessions WHERE deleted = 0")
      .all() as Array<{ session_id: string }>;
    return rows.map((r) => r.session_id);
  }

  syncArchivedSessions(archivedIds: Set<string>): void {
    this.withTx((db) => {
      const rows = db
        .prepare("SELECT session_id, archived FROM graph_sessions WHERE deleted = 0")
        .all() as Array<{ session_id: string; archived: number }>;
      const upd = db.prepare("UPDATE graph_sessions SET archived = ? WHERE session_id = ?");
      let changed = false;
      for (const r of rows) {
        const next = archivedIds.has(r.session_id) ? 1 : 0;
        if (next !== r.archived) {
          upd.run(next, r.session_id);
          changed = true;
        }
      }
      if (changed) this.recomputeEntityWsStatsInTx(db);
    });
  }

  markSessionsDeleted(sessionIds: Iterable<string>): number {
    const targets = new Set<string>();
    for (const raw of sessionIds) {
      const sid = typeof raw === "string" ? raw.trim() : "";
      if (sid) targets.add(sid);
    }
    if (targets.size === 0) return 0;

    let marked = 0;
    this.withTx((db) => {
      const checkRow = db.prepare("SELECT deleted FROM graph_sessions WHERE session_id = ?");
      const updDel = db.prepare("UPDATE graph_sessions SET deleted = 1 WHERE session_id = ?");
      const delSum = db.prepare("DELETE FROM session_summaries WHERE session_id = ?");
      const delFts = db.prepare("DELETE FROM fts_summary_trigram WHERE session_id = ?");
      const delLlm = db.prepare("DELETE FROM llm_summary_cache WHERE session_id = ?");
      const delReview = db.prepare("DELETE FROM cleanup_review_cache WHERE session_id = ?");
      const delEdges = db.prepare(
        "DELETE FROM edges WHERE (src_type = 'session' AND src_id = ?) OR (dst_type = 'session' AND dst_id = ?)",
      );
      for (const sid of targets) {
        const existing = checkRow.get(sid) as { deleted: number } | undefined;
        if (existing && existing.deleted === 0) {
          marked++;
        }
        updDel.run(sid);
        delSum.run(sid);
        delFts.run(sid);
        delLlm.run(sid);
        delReview.run(sid);
        delEdges.run(sid, sid);
      }
      if (marked > 0) this.recomputeEntityWsStatsInTx(db);
    });
    return marked;
  }

  markMissingSessionsDeleted(liveSessionIds: Set<string>): number {
    let marked = 0;
    this.withTx((db) => {
      const rows = db
        .prepare("SELECT session_id FROM graph_sessions WHERE deleted = 0")
        .all() as Array<{ session_id: string }>;
      const updDel = db.prepare("UPDATE graph_sessions SET deleted = 1 WHERE session_id = ?");
      const delSum = db.prepare("DELETE FROM session_summaries WHERE session_id = ?");
      const delFts = db.prepare("DELETE FROM fts_summary_trigram WHERE session_id = ?");
      const delLlm = db.prepare("DELETE FROM llm_summary_cache WHERE session_id = ?");
      const delReview = db.prepare("DELETE FROM cleanup_review_cache WHERE session_id = ?");
      const delEdges = db.prepare(
        "DELETE FROM edges WHERE (src_type = 'session' AND src_id = ?) OR (dst_type = 'session' AND dst_id = ?)",
      );
      for (const { session_id } of rows) {
        if (!liveSessionIds.has(session_id)) {
          marked++;
          updDel.run(session_id);
          delSum.run(session_id);
          delFts.run(session_id);
          delLlm.run(session_id);
          delReview.run(session_id);
          delEdges.run(session_id, session_id);
        }
      }
      if (marked > 0) this.recomputeEntityWsStatsInTx(db);
    });
    return marked;
  }

  clearDerivedCacheForRebuild(): CurationOp[] {
    return this.withTx((db) => {
      const ops = (
        db
          .prepare("SELECT seq, op_type, payload_json, created_at FROM user_curation_log ORDER BY seq ASC")
          .all() as Array<{
          seq: number;
          op_type: CurationOp["opType"];
          payload_json: string;
          created_at: number;
        }>
      ).map((r) => ({
        seq: r.seq,
        opType: r.op_type,
        payload: JSON.parse(r.payload_json),
        createdAt: r.created_at,
      }));

      db.exec(`
        DELETE FROM fts_summary_trigram;
        DELETE FROM session_summaries;
        DELETE FROM entity_ws_stats;
        DELETE FROM edges;
        DELETE FROM entity_aliases;
        DELETE FROM entity_merge_suggestions;
        DELETE FROM entities;
        DELETE FROM graph_sessions;
      `);
      return ops;
    });
  }

  /**
   * 关闭「关联跨 Agent 协同会话（Conch）」时立即清除 Conch 派生的外部会话实体与边，
   * 不影响任何 DSH 会话、AI 摘要、人工整理标签或非 Conch 实体。
   */
  purgeConchData(): void {
    this.withTx((db) => {
      db.exec(`
        DELETE FROM edges
        WHERE provenance = 'conch'
           OR (src_type = 'entity' AND src_id IN (SELECT id FROM entities WHERE kind = 'external_session'))
           OR (dst_type = 'entity' AND dst_id IN (SELECT id FROM entities WHERE kind = 'external_session'));
        DELETE FROM entity_aliases
        WHERE entity_id IN (SELECT id FROM entities WHERE kind = 'external_session');
        DELETE FROM entities
        WHERE kind = 'external_session';
        DELETE FROM sync_state
        WHERE source_name = 'conch_sqlite';
      `);
      this.recomputeEntityWsStatsInTx(db);
    });
  }

  /**
   * 关闭 L2（代码文件与 SQL 表名）关联后，清理不再被任何边引用的孤立 L2 实体。
   */
  purgeOrphanL2Entities(): void {
    this.withTx((db) => {
      db.exec(`
        DELETE FROM entity_aliases
        WHERE entity_id IN (
          SELECT e.id FROM entities e
          WHERE e.kind IN ('file', 'table')
            AND NOT EXISTS (
              SELECT 1 FROM edges ed
              WHERE (ed.src_type = 'entity' AND ed.src_id = e.id)
                 OR (ed.dst_type = 'entity' AND ed.dst_id = e.id)
            )
        );
        DELETE FROM entities
        WHERE kind IN ('file', 'table')
          AND NOT EXISTS (
            SELECT 1 FROM edges ed
            WHERE (ed.src_type = 'entity' AND ed.src_id = entities.id)
               OR (ed.dst_type = 'entity' AND ed.dst_id = entities.id)
          );
      `);
      this.recomputeEntityWsStatsInTx(db);
    });
  }

  // ============== 图遍历与总览查询（委派至 sqlite/graph-queries.ts） ==============

  getSessionEntities(
    sessionIds: string[],
    opts?: { limitPerSession?: number },
  ): Promise<Record<string, EntitySummary[]>> {
    return graphQueries.getSessionEntities(this.rt, sessionIds, opts);
  }

  listWorkspaceTopEntities(
    workspaceId: string | null,
    limit: number,
    kindFilter?: string,
    opts?: { customKeywords?: string[] },
  ): Promise<EntitySummary[]> {
    return graphQueries.listWorkspaceTopEntities(this.rt, workspaceId, limit, kindFilter, opts);
  }

  querySubgraph(query: SubgraphQuery): Promise<SubgraphResult> {
    return graphQueries.querySubgraph(this.rt, query);
  }

  queryGraphOverview(params: {
    workspaceId?: string;
    agentFilter?: string;
    tagFilter?: string;
    kindFilter?: string;
    focusSessionId?: string;
    sessionIds?: string[];
    queryLabel?: string;
    includeArchived?: boolean;
    limit?: number;
  }): Promise<graphQueries.GraphOverviewResult> {
    return graphQueries.queryGraphOverview(this.rt, params, {
      getSessionSummaries: (ids) => this.getSessionSummaries(ids),
      getSessionMetaBatch: (ids) => this.getSessionMetaBatch(ids),
    });
  }

  getSessionLineage(
    sessionId: string,
    limit = 5,
  ): Array<{
    sessionId: string;
    title: string;
    relation: string;
    direction: "parent" | "child";
    archived: boolean;
  }> {
    return graphQueries.getSessionLineage(this.rt, sessionId, limit);
  }

  // ============== 本地索引缓存与中文小语料检索（委派至 sqlite/local-cache.ts） ==============

  getSessionMeta(sessionId: string): SessionMetaRecord | null {
    return localCache.getSessionMeta(this.rt, sessionId);
  }

  getSessionMetaBatch(sessionIds: string[]): Record<string, SessionMetaRecord> {
    return localCache.getSessionMetaBatch(this.rt, sessionIds);
  }

  getAllSessionSyncSnapshots(): Map<string, SessionSyncSnapshotRow> {
    return localCache.getAllSessionSyncSnapshots(this.rt);
  }

  getExcludedSessionIds(): Set<string> {
    return localCache.getExcludedSessionIds(this.rt);
  }

  upsertSessionSummary(rec: SessionSummaryRecord): void {
    localCache.upsertSessionSummary(this.rt, rec);
  }

  getLlmSummaryCache(sessionIds: string[]): Record<string, LlmSummaryCacheEntry> {
    return localCache.getLlmSummaryCache(this.rt, sessionIds);
  }

  saveLlmSummaryCache(entry: LlmSummaryCacheEntry): void {
    localCache.saveLlmSummaryCache(this.rt, entry);
  }

  countLlmSummaries(): number {
    return localCache.countLlmSummaries(this.rt);
  }

  countEligibleSessionsForLlmSummary(): number {
    return localCache.countEligibleSessionsForLlmSummary(this.rt);
  }

  listRecentSessionIdsForLlmSummary(limit = 15, minIdleMs = 0): string[] {
    return localCache.listRecentSessionIdsForLlmSummary(this.rt, limit, minIdleMs);
  }

  getSessionSummaries(sessionIds: string[]): Record<string, SessionSummaryRecord> {
    return localCache.getSessionSummaries(this.rt, sessionIds);
  }

  searchLocalSummaries(params: {
    query: string;
    workspaceId?: string;
    tagFilter?: string;
    agentFilter?: string;
    includeArchived?: boolean;
    limit?: number;
  }): LocalTextHit[] {
    return localCache.searchLocalSummaries(this.rt, params);
  }

  purgeWorkspaceData(workspaceId: string): void {
    localCache.purgeWorkspaceData(this.rt, workspaceId);
  }

  setSyncState(sourceName: string, cursor: Record<string, unknown>, schemaOk: boolean, detail = ""): void {
    localCache.setSyncState(this.rt, sourceName, cursor, schemaOk, detail);
  }

  getSyncState(sourceName: string): {
    cursor: Record<string, unknown>;
    schemaOk: boolean;
    detail: string;
    lastSyncedAt: number;
  } | null {
    return localCache.getSyncState(this.rt, sourceName);
  }

  // ============== 会话清理账本、白名单与审核缓存（委派至 sqlite/cleanup.ts） ==============

  dismissCleanupSession(
    sessionId: string,
    opts?: { titleHint?: string; reason?: string; recordCuration?: boolean },
  ): boolean {
    return cleanup.dismissCleanupSession(this.rt, sessionId, opts);
  }

  undismissCleanupSession(sessionId: string, opts?: { recordCuration?: boolean }): boolean {
    return cleanup.undismissCleanupSession(this.rt, sessionId, opts);
  }

  isCleanupDismissed(sessionId: string): boolean {
    return cleanup.isCleanupDismissed(this.rt, sessionId);
  }

  listCleanupDismissals(): CleanupDismissalRecord[] {
    return cleanup.listCleanupDismissals(this.rt);
  }

  getCleanupReviewCache(sessionIds: string[]): Record<string, CleanupReviewCacheEntry> {
    return cleanup.getCleanupReviewCache(this.rt, sessionIds);
  }

  upsertCleanupReviewCache(entries: CleanupReviewCacheEntry[]): void {
    cleanup.upsertCleanupReviewCache(this.rt, entries);
  }

  deleteCleanupReviewCache(sessionIds: Iterable<string>): void {
    cleanup.deleteCleanupReviewCache(this.rt, sessionIds);
  }

  createCleanupBatch(
    batch: {
      id: string;
      source: CleanupBatchSource;
      archivedCount: number;
      failedCount: number;
      modelId?: string;
      inputTokens?: number;
      outputTokens?: number;
      totalTokens?: number;
      createdAt?: number;
    },
    items: Array<Omit<CleanupBatchItemRecord, "batchId">>,
  ): CleanupBatchRecord {
    return cleanup.createCleanupBatch(this.rt, batch, items);
  }

  getCleanupBatch(batchId: string): CleanupBatchRecord | null {
    return cleanup.getCleanupBatch(this.rt, batchId);
  }

  listCleanupBatches(limit = 30): CleanupBatchRecord[] {
    return cleanup.listCleanupBatches(this.rt, limit);
  }

  markCleanupItemsRestored(params: { batchId?: string; sessionIds: string[] }): number {
    return cleanup.markCleanupItemsRestored(this.rt, params);
  }

  collectCleanupSessionFacts(opts?: { workspaceId?: string }): CleanupSessionFact[] {
    return cleanup.collectCleanupSessionFacts(this.rt, opts);
  }

  // ============== 快照导入导出（委派至 sqlite/snapshot.ts） ==============

  exportSnapshot(): AsyncIterable<GraphSnapshotChunk> {
    return snapshot.exportSnapshot(this.rt);
  }

  exportSignedSnapshot(): Promise<SignedGraphSnapshot> {
    return snapshot.exportSignedSnapshot(this.rt);
  }

  importSignedSnapshot(snap: SignedGraphSnapshot): Promise<void> {
    return snapshot.importSignedSnapshot(this.rt, snap);
  }

  importSnapshot(stream: AsyncIterable<GraphSnapshotChunk>): Promise<void> {
    return snapshot.importSnapshot(this.rt, stream);
  }

  async close(): Promise<void> {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }
}
