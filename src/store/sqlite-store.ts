import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { deterministicEntityId, normalizeAlias } from "../indexer/entity-resolver.js";
import {
  DEFAULT_HUB_POLICY,
  type AgentSummary,
  type AliasRecord,
  type CurationOp,
  type EdgeKey,
  type EntityKind,
  type EntityRecord,
  type EntitySummary,
  type GraphEdge,
  type GraphMutationBatch,
  type GraphReason,
  type GraphSnapshotChunk,
  type GraphStore,
  type KindFamily,
  type Provenance,
  type SessionTopologyNode,
  type SignedGraphSnapshot,
  type StoreStats,
  type SubgraphNodeHit,
  type SubgraphQuery,
  type SubgraphResult,
  type WorkspaceSummary,
} from "./graph-store.js";
import { LATEST_SCHEMA_VERSION, runMigrations } from "./migrations.js";

export interface SessionSummaryRecord {
  sessionId: string;
  workspaceId: string;
  title: string;
  summary: string;
  decision: string;
  tagsText?: string;
  files?: string[];
  capturedThroughSeq?: number;
  updatedAt: number;
  indexedAt?: number;
  summarySource?: "llm" | "rule";
}

export interface LlmSummaryCacheEntry {
  sessionId: string;
  throughSeq: number;
  modelId: string;
  summary: string;
  decision: string;
  summarizedAt: number;
}

export interface LocalTextHit {
  sessionId: string;
  workspaceId: string;
  title: string;
  summary: string;
  decision: string;
  tagsText: string;
  files: string[];
  updatedAt: number;
  matchSource: "like" | "trigram" | "alias";
}

export class SqliteGraphStore implements GraphStore {
  readonly schemaVersion = LATEST_SCHEMA_VERSION;
  private db: DatabaseSync | null = null;
  private readonly dbPath: string;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
  }

  async init(): Promise<void> {
    if (this.db) return;
    if (this.dbPath !== ":memory:") {
      mkdirSync(dirname(this.dbPath), { recursive: true, mode: 0o700 });
    }
    this.db = new DatabaseSync(this.dbPath);
    runMigrations(this.db);
    if (this.dbPath !== ":memory:" && existsSync(this.dbPath)) {
      try {
        chmodSync(this.dbPath, 0o600);
      } catch {
        // Ignore on platforms that do not enforce POSIX file modes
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
      // 只清理同 provenance 且非 manual、非 suppressed 的旧边，保留用户手动整理与墓碑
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
        kind = CASE WHEN entities.provenance = 'manual' THEN entities.kind ELSE excluded.kind END,
        canonical_name = CASE WHEN entities.provenance = 'manual' THEN entities.canonical_name ELSE excluded.canonical_name END,
        provenance = CASE WHEN entities.provenance = 'manual' THEN 'manual' ELSE excluded.provenance END,
        confidence = MAX(entities.confidence, excluded.confidence),
        metadata_json = CASE WHEN excluded.metadata_json <> '{}' THEN excluded.metadata_json ELSE entities.metadata_json END,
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
        e.confidence,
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
    // 保护 manual 边和 suppressed=1 墓碑不被自动提取覆盖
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

  private recomputeEntityWsStatsInTx(db: DatabaseSync): void {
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

  // ============== 人工整理与 Append-Only 整理日志 ==============

  private appendCurationInTx(db: DatabaseSync, op: CurationOp): void {
    db.prepare(`
      INSERT INTO user_curation_log (op_type, payload_json, created_at)
      VALUES (?, ?, ?)
    `).run(op.opType, JSON.stringify(op.payload), op.createdAt);
  }

  private resolveRedirectInTx(db: DatabaseSync, entityId: string): string {
    let cur = entityId;
    const visited = new Set<string>();
    while (!visited.has(cur)) {
      visited.add(cur);
      const row = db
        .prepare("SELECT merged_into_id FROM entities WHERE id = ?")
        .get(cur) as { merged_into_id: string | null } | undefined;
      if (!row?.merged_into_id) break;
      cur = row.merged_into_id;
    }
    return cur;
  }

  async mergeEntities(
    sourceId: string,
    targetId: string,
    opts?: { recordCuration?: boolean },
  ): Promise<void> {
    this.withTx((db) => {
      const finalTarget = this.resolveRedirectInTx(db, targetId);
      const finalSource = this.resolveRedirectInTx(db, sourceId);
      if (finalSource === finalTarget) return;

      // 防成环检查
      let probe: string | null = finalTarget;
      while (probe) {
        if (probe === finalSource) {
          throw new Error(`Cycle detected merging ${sourceId} into ${targetId}`);
        }
        const r = db
          .prepare("SELECT merged_into_id FROM entities WHERE id = ?")
          .get(probe) as { merged_into_id: string | null } | undefined;
        probe = r?.merged_into_id ?? null;
      }

      const now = Date.now();
      // 1. 标记 source 已合并并路径压缩指向 finalTarget
      db.prepare(`
        UPDATE entities SET status = 'merged', merged_into_id = ?, updated_at = ?
        WHERE id = ? OR merged_into_id = ?
      `).run(finalTarget, now, finalSource, finalSource);

      // 2. 迁移别名指向 finalTarget
      db.prepare("UPDATE entity_aliases SET entity_id = ? WHERE entity_id = ?").run(
        finalTarget,
        finalSource,
      );

      // 3. 迁移关联边，冲突时保留 manual 优先级和更高 confidence
      const incomingEdges = db
        .prepare("SELECT * FROM edges WHERE dst_type = 'entity' AND dst_id = ?")
        .all(finalSource) as Array<Record<string, unknown>>;

      for (const row of incomingEdges) {
        const existing = db
          .prepare(`
            SELECT id, provenance, confidence, pinned, suppressed
            FROM edges
            WHERE src_type = ? AND src_id = ? AND relation = ? AND dst_type = 'entity' AND dst_id = ?
          `)
          .get(row.src_type as string, row.src_id as string, row.relation as string, finalTarget) as
          | { id: string; provenance: string; confidence: number; pinned: number; suppressed: number }
          | undefined;

        if (existing) {
          const mergedProv =
            existing.provenance === "manual" || row.provenance === "manual"
              ? "manual"
              : existing.provenance;
          const mergedConf = Math.max(existing.confidence, Number(row.confidence));
          const mergedPin = Math.max(existing.pinned, Number(row.pinned));
          db.prepare(`
            UPDATE edges SET provenance = ?, confidence = ?, pinned = ?, updated_at = ?
            WHERE id = ?
          `).run(mergedProv, mergedConf, mergedPin, now, existing.id);
          db.prepare("DELETE FROM edges WHERE id = ?").run(row.id as string);
        } else {
          db.prepare("UPDATE edges SET dst_id = ?, updated_at = ? WHERE id = ?").run(
            finalTarget,
            now,
            row.id as string,
          );
        }
      }

      if (opts?.recordCuration !== false) {
        this.appendCurationInTx(db, {
          opType: "merge",
          payload: { sourceId: finalSource, targetId: finalTarget },
          createdAt: now,
        });
      }
      this.recomputeEntityWsStatsInTx(db);
    });
  }

  async unmergeEntity(entityId: string, opts?: { recordCuration?: boolean }): Promise<void> {
    this.withTx((db) => {
      const now = Date.now();
      db.prepare(`
        UPDATE entities SET status = 'active', merged_into_id = NULL, updated_at = ?
        WHERE id = ?
      `).run(now, entityId);
      if (opts?.recordCuration !== false) {
        this.appendCurationInTx(db, {
          opType: "unmerge",
          payload: { entityId },
          createdAt: now,
        });
      }
      this.recomputeEntityWsStatsInTx(db);
    });
  }

  async suppressEdge(edgeKey: EdgeKey, opts?: { recordCuration?: boolean }): Promise<void> {
    this.withTx((db) => {
      const now = Date.now();
      const updated = db
        .prepare(`
          UPDATE edges SET suppressed = 1, updated_at = ?
          WHERE src_type = ? AND src_id = ? AND relation = ? AND dst_type = ? AND dst_id = ?
        `)
        .run(now, edgeKey.srcType, edgeKey.srcId, edgeKey.relation, edgeKey.dstType, edgeKey.dstId);

      // 若边尚不存在，也写一条墓碑防止后续自动提取重新生成
      if (updated.changes === 0) {
        db.prepare(`
          INSERT INTO edges (
            id, src_type, src_id, dst_type, dst_id, relation, provenance,
            confidence, pinned, suppressed, source_gone, metadata_json, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, 'manual', 0, 0, 1, 0, '{}', ?)
        `).run(
          `tombstone:${edgeKey.srcId}:${edgeKey.relation}:${edgeKey.dstId}`,
          edgeKey.srcType,
          edgeKey.srcId,
          edgeKey.dstType,
          edgeKey.dstId,
          edgeKey.relation,
          now,
        );
      }

      if (opts?.recordCuration !== false) {
        this.appendCurationInTx(db, {
          opType: "suppress_edge",
          payload: edgeKey as unknown as Record<string, unknown>,
          createdAt: now,
        });
      }
      this.recomputeEntityWsStatsInTx(db);
    });
  }

  async restoreEdge(edgeKey: EdgeKey, opts?: { recordCuration?: boolean }): Promise<void> {
    this.withTx((db) => {
      const now = Date.now();
      db.prepare(`
        UPDATE edges SET suppressed = 0, updated_at = ?
        WHERE src_type = ? AND src_id = ? AND relation = ? AND dst_type = ? AND dst_id = ?
      `).run(now, edgeKey.srcType, edgeKey.srcId, edgeKey.relation, edgeKey.dstType, edgeKey.dstId);

      if (opts?.recordCuration !== false) {
        this.appendCurationInTx(db, {
          opType: "restore_edge",
          payload: edgeKey as unknown as Record<string, unknown>,
          createdAt: now,
        });
      }
      this.recomputeEntityWsStatsInTx(db);
    });
  }

  async pinEdge(
    edgeKey: EdgeKey,
    pinned: boolean,
    opts?: { recordCuration?: boolean },
  ): Promise<void> {
    this.withTx((db) => {
      const now = Date.now();
      db.prepare(`
        UPDATE edges SET pinned = ?, provenance = CASE WHEN ? = 1 THEN 'manual' ELSE provenance END, updated_at = ?
        WHERE src_type = ? AND src_id = ? AND relation = ? AND dst_type = ? AND dst_id = ?
      `).run(
        pinned ? 1 : 0,
        pinned ? 1 : 0,
        now,
        edgeKey.srcType,
        edgeKey.srcId,
        edgeKey.relation,
        edgeKey.dstType,
        edgeKey.dstId,
      );

      if (opts?.recordCuration !== false) {
        this.appendCurationInTx(db, {
          opType: pinned ? "pin" : "unpin",
          payload: edgeKey as unknown as Record<string, unknown>,
          createdAt: now,
        });
      }
    });
  }

  async muteEntity(
    entityId: string,
    muted: boolean,
    opts?: { recordCuration?: boolean },
  ): Promise<void> {
    this.withTx((db) => {
      const now = Date.now();
      db.prepare("UPDATE entities SET status = ?, updated_at = ? WHERE id = ? AND status <> 'merged'").run(
        muted ? "muted" : "active",
        now,
        entityId,
      );
      if (opts?.recordCuration !== false) {
        this.appendCurationInTx(db, {
          opType: "mute_entity",
          payload: { entityId, muted },
          createdAt: now,
        });
      }
    });
  }

  async listCurationLog(): Promise<CurationOp[]> {
    const rows = this.getDb()
      .prepare("SELECT seq, op_type, payload_json, created_at FROM user_curation_log ORDER BY seq ASC")
      .all() as Array<{ seq: number; op_type: CurationOp["opType"]; payload_json: string; created_at: number }>;
    return rows.map((r) => ({
      seq: r.seq,
      opType: r.op_type,
      payload: JSON.parse(r.payload_json),
      createdAt: r.created_at,
    }));
  }

  /**
   * 演示重建派生层后重放人工整理日志：保证 pin / suppress / merge / mute 零丢失
   */
  private syncSessionSummaryTagsInTx(db: DatabaseSync, sessionId: string): void {
    const sum = db
      .prepare("SELECT title, summary, decision FROM session_summaries WHERE session_id = ?")
      .get(sessionId) as { title: string; summary: string; decision: string } | undefined;
    if (!sum) return;

    const rows = db
      .prepare(`
        SELECT DISTINCT ent.canonical_name
        FROM edges e
        JOIN entities ent ON ent.id = e.dst_id
        WHERE e.src_type = 'session'
          AND e.src_id = ?
          AND e.dst_type = 'entity'
          AND e.suppressed = 0
          AND ent.status = 'active'
          AND ent.kind <> 'external_session'
        ORDER BY e.pinned DESC, e.confidence DESC, e.updated_at DESC
        LIMIT 12
      `)
      .all(sessionId) as Array<{ canonical_name: string }>;
    const tagsText = rows.map((r) => r.canonical_name).join(" ");

    db.prepare("UPDATE session_summaries SET tags_text = ? WHERE session_id = ?").run(
      tagsText,
      sessionId,
    );
    db.prepare("DELETE FROM fts_summary_trigram WHERE session_id = ?").run(sessionId);
    db.prepare(`
      INSERT INTO fts_summary_trigram (session_id, title, summary, decision, tags_text)
      VALUES (?, ?, ?, ?, ?)
    `).run(sessionId, sum.title, sum.summary, sum.decision, tagsText);
  }

  listSessionTags(sessionId: string): Array<{
    entityId: string;
    name: string;
    kind: EntityKind;
    manual: boolean;
  }> {
    const sid = sessionId.trim();
    if (!sid) return [];
    const rows = this.getDb()
      .prepare(`
        SELECT ent.id, ent.canonical_name, ent.kind, e.provenance, e.pinned
        FROM edges e
        JOIN entities ent ON ent.id = e.dst_id
        WHERE e.src_type = 'session'
          AND e.src_id = ?
          AND e.dst_type = 'entity'
          AND e.suppressed = 0
          AND ent.status = 'active'
          AND ent.kind <> 'external_session'
        ORDER BY e.pinned DESC, e.confidence DESC, e.updated_at DESC
      `)
      .all(sid) as Array<{
      id: string;
      canonical_name: string;
      kind: EntityKind;
      provenance: string;
      pinned: number;
    }>;
    return rows.map((r) => ({
      entityId: r.id,
      name: r.canonical_name,
      kind: r.kind,
      manual: r.provenance === "manual" || r.pinned === 1,
    }));
  }

  /**
   * 为单条会话新增人工标签（O(1) 局部增量写入，复用全局同名实体，跨重建不丢失）
   */
  async addManualSessionTag(
    sessionId: string,
    rawTag: string,
    kind: "concept" | "feature" | "service" = "concept",
    opts?: { recordCuration?: boolean },
  ): Promise<{ entityId: string; name: string; kind: EntityKind } | null> {
    const sid = sessionId.trim();
    const cleanName = rawTag.replace(/[\r\n\t]+/g, " ").trim().slice(0, 48);
    if (!sid || !cleanName) return null;
    const aliasNorm = normalizeAlias(cleanName, "natural");
    if (!aliasNorm) return null;

    let resolvedId = await this.resolveAlias("", "natural", aliasNorm);
    const now = Date.now();
    if (!resolvedId) {
      resolvedId = deterministicEntityId("", "natural", aliasNorm);
    }

    let finalName = cleanName;
    let finalKind: EntityKind = kind;

    this.withTx((db) => {
      const hasSess = db
        .prepare("SELECT 1 FROM graph_sessions WHERE session_id = ?")
        .get(sid);
      if (!hasSess) {
        db.prepare(`
          INSERT OR IGNORE INTO graph_sessions (
            session_id, workspace_id, cwd, origin, archived, deleted, opt_out, updated_at
          ) VALUES (?, '', '', 'root', 0, 0, 0, ?)
        `).run(sid, now);
      }

      const existingEnt = db
        .prepare("SELECT id, canonical_name, kind, status FROM entities WHERE id = ?")
        .get(resolvedId!) as
        | { id: string; canonical_name: string; kind: EntityKind; status: string }
        | undefined;

      if (existingEnt) {
        finalName = existingEnt.canonical_name;
        finalKind = existingEnt.kind;
        if (existingEnt.status === "muted") {
          db.prepare("UPDATE entities SET status = 'active', updated_at = ? WHERE id = ?").run(
            now,
            existingEnt.id,
          );
        }
      } else {
        this.upsertEntitiesInTx(db, [
          {
            id: resolvedId!,
            kindFamily: "natural",
            kind,
            canonicalName: cleanName,
            scopeKey: "",
            provenance: "manual",
            confidence: 1.0,
            status: "active",
            updatedAt: now,
          },
        ]);
      }

      this.upsertAliasesInTx(db, [
        {
          scopeKey: "",
          kindFamily: "natural",
          aliasNorm,
          entityId: resolvedId!,
          rawAlias: cleanName,
          createdAt: now,
        },
      ]);

      this.upsertEdgesInTx(db, [
        {
          id: `manual:${sid}:${resolvedId}`,
          srcType: "session",
          srcId: sid,
          dstType: "entity",
          dstId: resolvedId!,
          relation: "has_entity",
          provenance: "manual",
          confidence: 1.0,
          pinned: true,
          suppressed: false,
          updatedAt: now,
        },
      ]);

      this.recomputeEntityWsStatsInTx(db);
      this.syncSessionSummaryTagsInTx(db, sid);

      if (opts?.recordCuration !== false) {
        this.appendCurationInTx(db, {
          opType: "add_session_tag",
          payload: { sessionId: sid, tagName: finalName, kind: finalKind },
          createdAt: now,
        });
      }
    });

    return { entityId: resolvedId, name: finalName, kind: finalKind };
  }

  /**
   * 仅从当前会话移除某个实体标签（标记边 suppressed=1 并写整理日志，重建不复活，不影响其他会话）
   */
  async removeSessionTag(
    sessionId: string,
    tagNameOrEntityId: string,
    opts?: { recordCuration?: boolean },
  ): Promise<boolean> {
    const sid = sessionId.trim();
    const target = tagNameOrEntityId.trim();
    if (!sid || !target) return false;
    const norm = normalizeAlias(target, "natural");
    let removed = false;

    this.withTx((db) => {
      const now = Date.now();
      const matched = db
        .prepare(`
          SELECT e.id AS edge_id, e.relation, ent.id AS entity_id, ent.canonical_name
          FROM edges e
          JOIN entities ent ON ent.id = e.dst_id
          WHERE e.src_type = 'session'
            AND e.src_id = ?
            AND e.dst_type = 'entity'
            AND ent.kind <> 'external_session'
            AND (ent.id = ? OR LOWER(ent.canonical_name) = LOWER(?))
        `)
        .all(sid, target, norm || target) as Array<{
        edge_id: string;
        relation: string;
        entity_id: string;
        canonical_name: string;
      }>;

      for (const row of matched) {
        db.prepare(`
          UPDATE edges SET suppressed = 1, pinned = 0, updated_at = ?
          WHERE src_type = 'session' AND src_id = ? AND relation = ? AND dst_type = 'entity' AND dst_id = ?
        `).run(now, sid, row.relation, row.entity_id);
        removed = true;
      }

      if (removed) {
        this.recomputeEntityWsStatsInTx(db);
        this.syncSessionSummaryTagsInTx(db, sid);
      }

      if (opts?.recordCuration !== false && (removed || matched.length > 0)) {
        this.appendCurationInTx(db, {
          opType: "remove_session_tag",
          payload: {
            sessionId: sid,
            tagName: matched[0]?.canonical_name ?? target,
          },
          createdAt: now,
        });
      }
    });

    return removed;
  }

  async replayCurationLog(ops: CurationOp[]): Promise<void> {
    for (const op of ops) {
      const p = op.payload;
      if (op.opType === "merge") {
        await this.mergeEntities(String(p.sourceId), String(p.targetId), { recordCuration: false });
      } else if (op.opType === "unmerge") {
        await this.unmergeEntity(String(p.entityId), { recordCuration: false });
      } else if (op.opType === "suppress_edge") {
        await this.suppressEdge(p as unknown as EdgeKey, { recordCuration: false });
      } else if (op.opType === "restore_edge") {
        await this.restoreEdge(p as unknown as EdgeKey, { recordCuration: false });
      } else if (op.opType === "pin" || op.opType === "unpin") {
        await this.pinEdge(p as unknown as EdgeKey, op.opType === "pin", { recordCuration: false });
      } else if (op.opType === "mute_entity") {
        await this.muteEntity(String(p.entityId), Boolean(p.muted), { recordCuration: false });
      } else if (op.opType === "add_session_tag") {
        const k = p.kind === "service" || p.kind === "feature" ? p.kind : "concept";
        await this.addManualSessionTag(String(p.sessionId ?? ""), String(p.tagName ?? ""), k, {
          recordCuration: false,
        });
      } else if (op.opType === "remove_session_tag") {
        await this.removeSessionTag(String(p.sessionId ?? ""), String(p.tagName ?? ""), {
          recordCuration: false,
        });
      }
    }
  }

  // ============== 禁止合并约束 ==============

  addMergeBlock(entityA: string, entityB: string, reason = "dismissed"): void {
    const [a, b] = entityA < entityB ? [entityA, entityB] : [entityB, entityA];
    this.getDb()
      .prepare(`
        INSERT OR IGNORE INTO entity_merge_blocks (entity_a, entity_b, reason, created_at)
        VALUES (?, ?, ?, ?)
      `)
      .run(a, b, reason, Date.now());
  }

  isMergeBlocked(entityA: string, entityB: string): boolean {
    const [a, b] = entityA < entityB ? [entityA, entityB] : [entityB, entityA];
    const row = this.getDb()
      .prepare("SELECT 1 AS ok FROM entity_merge_blocks WHERE entity_a = ? AND entity_b = ?")
      .get(a, b);
    return Boolean(row);
  }

  // ============== 纯图查询 ==============

  async resolveAlias(
    scopeKey: string,
    kindFamily: KindFamily,
    aliasNorm: string,
  ): Promise<string | null> {
    const db = this.getDb();
    // 优先查当前工作区 scope，再回退全局 scope ("")
    const row = db
      .prepare(`
        SELECT entity_id FROM entity_aliases
        WHERE kind_family = ? AND alias_norm = ? AND scope_key IN (?, '')
        ORDER BY CASE WHEN scope_key = ? THEN 0 ELSE 1 END
        LIMIT 1
      `)
      .get(kindFamily, aliasNorm, scopeKey, scopeKey) as { entity_id: string } | undefined;
    if (!row) return null;
    return this.resolveRedirectInTx(db, row.entity_id);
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
          COUNT(DISTINCT CASE WHEN e.src_type = 'session' AND e.suppressed = 0 THEN e.src_id END) AS dsh_cnt
        FROM entities ent
        LEFT JOIN edges e ON e.dst_type = 'entity' AND e.dst_id = ent.id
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

  markMissingSessionsDeleted(liveSessionIds: Set<string>): number {
    let marked = 0;
    this.withTx((db) => {
      const rows = db
        .prepare("SELECT session_id FROM graph_sessions WHERE deleted = 0")
        .all() as Array<{ session_id: string }>;
      for (const { session_id } of rows) {
        if (!liveSessionIds.has(session_id)) {
          marked++;
          db.prepare("UPDATE graph_sessions SET deleted = 1 WHERE session_id = ?").run(session_id);
          db.prepare("DELETE FROM session_summaries WHERE session_id = ?").run(session_id);
          db.prepare("DELETE FROM fts_summary_trigram WHERE session_id = ?").run(session_id);
          db.prepare(
            "DELETE FROM edges WHERE (src_type = 'session' AND src_id = ?) OR (dst_type = 'session' AND dst_id = ?)",
          ).run(session_id, session_id);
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

  async getSessionEntities(
    sessionIds: string[],
    opts?: { limitPerSession?: number },
  ): Promise<Record<string, EntitySummary[]>> {
    const out: Record<string, EntitySummary[]> = {};
    if (sessionIds.length === 0) return out;
    const db = this.getDb();
    const limit = opts?.limitPerSession ?? 10;

    const rows = db
      .prepare(`
        SELECT
          e.src_id AS session_id,
          ent.id,
          ent.kind_family,
          ent.kind,
          ent.canonical_name,
          ent.scope_key,
          ent.metadata_json,
          e.pinned,
          COALESCE(st.session_cnt, 1) AS session_cnt
        FROM edges e
        JOIN graph_sessions gs ON gs.session_id = e.src_id
        JOIN entities ent ON ent.id = e.dst_id
        LEFT JOIN entity_ws_stats st ON st.entity_id = ent.id AND st.workspace_id = gs.workspace_id
        WHERE e.src_type = 'session'
          AND e.dst_type = 'entity'
          AND e.suppressed = 0
          AND ent.status = 'active'
          AND e.src_id IN (SELECT value FROM json_each(?))
        ORDER BY e.pinned DESC,
                 CASE WHEN ent.kind_family = 'natural' THEN 0 ELSE 1 END ASC,
                 e.confidence DESC,
                 e.updated_at DESC
      `)
      .all(JSON.stringify(sessionIds)) as Array<{
      session_id: string;
      id: string;
      kind_family: KindFamily;
      kind: EntityKind;
      canonical_name: string;
      scope_key: string;
      metadata_json: string;
      pinned: number;
      session_cnt: number;
    }>;

    for (const r of rows) {
      const list = (out[r.session_id] ??= []);
      if (list.length >= limit) continue;
      list.push({
        id: r.id,
        kindFamily: r.kind_family,
        kind: r.kind,
        canonicalName: r.canonical_name,
        scopeKey: r.scope_key,
        sessionCount: r.session_cnt,
        pinned: r.pinned === 1,
        metadata: JSON.parse(r.metadata_json),
      });
    }
    return out;
  }

  async listWorkspaceTopEntities(
    workspaceId: string | null,
    limit: number,
    kindFilter?: string,
  ): Promise<EntitySummary[]> {
    const db = this.getDb();
    const kf = kindFilter && kindFilter !== "all" ? kindFilter : "";
    const rows = workspaceId
      ? (db
          .prepare(`
            SELECT ent.id, ent.kind_family, ent.kind, ent.canonical_name, ent.scope_key,
                   ent.metadata_json, st.session_cnt
            FROM entity_ws_stats st
            JOIN entities ent ON ent.id = st.entity_id
            WHERE st.workspace_id = ?
              AND ent.status = 'active'
              AND ent.kind <> 'external_session'
              AND (? = '' OR ent.kind = ?)
            ORDER BY st.session_cnt DESC, ent.updated_at DESC
            LIMIT ?
          `)
          .all(workspaceId, kf, kf, limit) as Array<Record<string, unknown>>)
      : (db
          .prepare(`
            SELECT
              MIN(ent.id) AS id,
              MIN(ent.kind_family) AS kind_family,
              MIN(ent.kind) AS kind,
              ent.canonical_name,
              '' AS scope_key,
              MIN(ent.metadata_json) AS metadata_json,
              SUM(st.session_cnt) AS session_cnt
            FROM entity_ws_stats st
            JOIN entities ent ON ent.id = st.entity_id
            WHERE ent.status = 'active'
              AND ent.kind <> 'external_session'
              AND (? = '' OR ent.kind = ?)
            GROUP BY LOWER(ent.canonical_name)
            ORDER BY session_cnt DESC, MAX(ent.updated_at) DESC
            LIMIT ?
          `)
          .all(kf, kf, limit) as Array<Record<string, unknown>>);

    return rows.map((r) => ({
      id: String(r.id),
      kindFamily: r.kind_family as KindFamily,
      kind: r.kind as EntityKind,
      canonicalName: String(r.canonical_name),
      scopeKey: String(r.scope_key),
      sessionCount: Number(r.session_cnt),
      metadata: JSON.parse(String(r.metadata_json ?? "{}")),
    }));
  }

  async querySubgraph(query: SubgraphQuery): Promise<SubgraphResult> {
    const db = this.getDb();
    if (query.seedSessionIds.length === 0) {
      return { nodes: [], entities: [], edges: [], truncated: false };
    }

    // 若调用方（如侧栏会话行按钮）未传 workspaceId，则自动从种子会话节点解析所属工作区
    let resolvedWsId = query.workspaceId?.trim() ?? "";
    if (!resolvedWsId) {
      const seedRow = db
        .prepare("SELECT workspace_id FROM graph_sessions WHERE session_id = ?")
        .get(query.seedSessionIds[0]) as { workspace_id: string } | undefined;
      resolvedWsId = seedRow?.workspace_id ?? "";
    }

    const hub: typeof DEFAULT_HUB_POLICY = { ...DEFAULT_HUB_POLICY, ...query.hubPolicy };
    const limit = Math.max(1, Math.min(query.limit ?? 40, 200));
    const seedJson = JSON.stringify(query.seedSessionIds);

    const rows = db
      .prepare(`
        WITH
        seeds(sid) AS (
          SELECT value FROM json_each(:seedJson)
        ),
        ws_total(cnt) AS (
          SELECT COUNT(*) FROM graph_sessions
          WHERE workspace_id = :wsId AND archived = 0 AND deleted = 0 AND opt_out = 0
        ),
        -- 1a) 原生谱系与精确 Conch 发起边（仅因果白名单，不含 same_cwd；拆 UNION ALL 命中索引）
        hop1_out(sid, reason_json, hop, conf, pinned) AS (
          SELECT e.dst_id,
                 json_object('relation', e.relation, 'provenance', e.provenance, 'confidence', e.confidence),
                 1, CASE WHEN e.source_gone = 1 THEN e.confidence * 0.5 ELSE e.confidence END, e.pinned
          FROM edges e
          JOIN seeds s ON e.src_type = 'session' AND e.src_id = s.sid
          WHERE e.dst_type = 'session' AND e.suppressed = 0
            AND e.relation IN ('forked_from', 'subagent_of', 'side_of', 'rewound_from', 'relayed_to')
            AND (:hasRelFilter = 0 OR e.relation IN (SELECT value FROM json_each(:allowedRelsJson)))
        ),
        hop1_in(sid, reason_json, hop, conf, pinned) AS (
          SELECT e.src_id,
                 json_object('relation', e.relation, 'provenance', e.provenance, 'confidence', e.confidence),
                 1, CASE WHEN e.source_gone = 1 THEN e.confidence * 0.5 ELSE e.confidence END, e.pinned
          FROM edges e
          JOIN seeds s ON e.dst_type = 'session' AND e.dst_id = s.sid
          WHERE e.src_type = 'session' AND e.suppressed = 0
            AND e.relation IN ('forked_from', 'subagent_of', 'side_of', 'rewound_from', 'relayed_to')
            AND (:hasRelFilter = 0 OR e.relation IN (SELECT value FROM json_each(:allowedRelsJson)))
        ),
        -- 1b) Conch external_session 结构中转节点 -> 归入第 1 跳（不受泛词 60% 限制，单独限扇出；历史失效边 rank 衰减）
        seed_ext(eid, agent_name) AS (
          SELECT DISTINCT ent.id, COALESCE(json_extract(ent.metadata_json, '$.agent'), 'external')
          FROM edges e
          JOIN seeds s ON e.src_type = 'session' AND e.src_id = s.sid
          JOIN entities ent ON ent.id = e.dst_id AND e.dst_type = 'entity'
          WHERE ent.kind = 'external_session'
            AND ent.status = 'active'
            AND e.suppressed = 0
            AND (:agentFilter = '' OR LOWER(COALESCE(json_extract(ent.metadata_json, '$.agent'), '')) = LOWER(:agentFilter))
        ),
        hop1_conch_ranked AS (
          SELECT e.src_id AS sid,
                 json_object('relation', 'conch:' || se.agent_name, 'viaEntity', se.eid, 'provenance', 'conch', 'confidence', e.confidence) AS reason_json,
                 1 AS hop,
                 CASE WHEN e.source_gone = 1 OR e.valid_to IS NOT NULL THEN e.confidence * 0.5 ELSE e.confidence END AS conf,
                 e.pinned,
                 ROW_NUMBER() OVER (PARTITION BY se.eid ORDER BY e.pinned DESC, (CASE WHEN e.source_gone = 1 THEN e.confidence * 0.5 ELSE e.confidence END) DESC, gs.updated_at DESC, e.src_id ASC) AS rn
          FROM edges e
          JOIN seed_ext se ON e.dst_type = 'entity' AND e.dst_id = se.eid
          JOIN graph_sessions gs ON gs.session_id = e.src_id
          WHERE e.src_type = 'session' AND e.suppressed = 0
            AND (:hasRelFilter = 0 OR e.relation IN (SELECT value FROM json_each(:allowedRelsJson)))
        ),
        hop1_conch(sid, reason_json, hop, conf, pinned) AS (
          SELECT sid, reason_json, hop, conf, pinned
          FROM hop1_conch_ranked
          WHERE rn <= :conchFanout
        ),
        -- 2) 业务共享实体二跳（排除 external_session，小工作区保护 + 每实体扇出上限 + 默认本工作区）
        eligible_entities(eid, ename) AS (
          SELECT DISTINCT ent.id, ent.canonical_name
          FROM edges e
          JOIN seeds s ON e.src_type = 'session' AND e.src_id = s.sid
          JOIN entities ent ON ent.id = e.dst_id AND e.dst_type = 'entity'
          LEFT JOIN entity_ws_stats st ON st.entity_id = ent.id AND st.workspace_id = :wsId
          CROSS JOIN ws_total wt
          WHERE :enableTwoHop = 1
            AND ent.status = 'active'
            AND ent.kind <> 'external_session'
            AND e.suppressed = 0
            AND (:hasKindFilter = 0 OR ent.kind IN (SELECT value FROM json_each(:allowedKindsJson)))
            AND NOT (
              wt.cnt >= :minWsSessions
              AND COALESCE(st.session_cnt, 0) >= :minSupport
              AND COALESCE(st.session_cnt, 0) > wt.cnt * :maxRatio
            )
        ),
        hop2_ranked AS (
          SELECT e.src_id AS sid,
                 json_object('relation', 'shared_entity', 'viaEntity', ee.ename, 'provenance', e.provenance, 'confidence', e.confidence) AS reason_json,
                 2 AS hop, e.confidence AS conf, e.pinned,
                 ROW_NUMBER() OVER (PARTITION BY ee.eid ORDER BY e.pinned DESC, e.confidence DESC, gs.updated_at DESC, e.src_id ASC) AS rn
          FROM edges e
          JOIN eligible_entities ee ON e.dst_type = 'entity' AND e.dst_id = ee.eid
          JOIN graph_sessions gs ON gs.session_id = e.src_id
          WHERE e.src_type = 'session' AND e.suppressed = 0
            AND (:crossWs = 1 OR gs.workspace_id = :wsId)
        ),
        hop2_entities(sid, reason_json, hop, conf, pinned) AS (
          SELECT sid, reason_json, hop, conf, pinned
          FROM hop2_ranked
          WHERE rn <= :entityFanout
        ),
        all_hits AS (
          SELECT * FROM hop1_out
          UNION ALL SELECT * FROM hop1_in
          UNION ALL SELECT * FROM hop1_conch
          UNION ALL SELECT * FROM hop2_entities
        )
        SELECT
          h.sid AS session_id,
          gs.workspace_id,
          MIN(h.hop) AS hop,
          MAX(h.pinned * 2.0 + h.conf) AS score,
          gs.updated_at,
          json_group_array(json(h.reason_json)) AS reasons_json
        FROM all_hits h
        JOIN graph_sessions gs ON gs.session_id = h.sid
        WHERE h.sid NOT IN (SELECT sid FROM seeds)
          AND gs.deleted = 0
          AND gs.opt_out = 0
          AND (:includeArchived = 1 OR gs.archived = 0)
        GROUP BY h.sid, gs.workspace_id, gs.updated_at
        ORDER BY hop ASC, score DESC, gs.updated_at DESC, h.sid ASC
        LIMIT :fetchLimit
      `)
      .all({
        seedJson,
        wsId: resolvedWsId,
        agentFilter: query.agentFilter ?? "",
        hasRelFilter: query.allowedRelations?.length ? 1 : 0,
        allowedRelsJson: JSON.stringify(query.allowedRelations ?? []),
        hasKindFilter: query.allowedEntityKinds?.length ? 1 : 0,
        allowedKindsJson: JSON.stringify(query.allowedEntityKinds ?? []),
        conchFanout: hub.conchFanoutLimit,
        enableTwoHop: query.maxHops >= 2 ? 1 : 0,
        minWsSessions: hub.minWorkspaceSessions,
        minSupport: hub.minSupport,
        maxRatio: hub.maxRatio,
        crossWs: query.crossWorkspace || !resolvedWsId ? 1 : 0,
        entityFanout: hub.entityFanoutLimit,
        includeArchived: query.includeArchived ? 1 : 0,
        fetchLimit: limit + 1,
      }) as Array<{
      session_id: string;
      workspace_id: string;
      hop: number;
      score: number;
      updated_at: number;
      reasons_json: string;
    }>;

    const truncated = rows.length > limit;
    const sliced = rows.slice(0, limit);

    const nodes: SubgraphNodeHit[] = sliced.map((r) => {
      const parsedReasons = (JSON.parse(r.reasons_json) as GraphReason[]).slice(0, 3);
      return {
        sessionId: r.session_id,
        workspaceId: r.workspace_id,
        hop: r.hop,
        score: r.score,
        updatedAt: r.updated_at,
        reasons: query.includeReasons === false ? [] : parsedReasons,
      };
    });

    const allSessionIds = [...new Set([...query.seedSessionIds, ...nodes.map((n) => n.sessionId)])];
    const entityMap = await this.getSessionEntities(allSessionIds, { limitPerSession: 10 });
    const uniqueEntities = new Map<string, EntitySummary>();
    for (const list of Object.values(entityMap)) {
      for (const ent of list) {
        if (!uniqueEntities.has(ent.id)) uniqueEntities.set(ent.id, ent);
      }
    }

    const edgeRows = db
      .prepare(`
        SELECT * FROM edges
        WHERE suppressed = 0
          AND (
            (src_type = 'session' AND src_id IN (SELECT value FROM json_each(?)))
            OR (dst_type = 'session' AND dst_id IN (SELECT value FROM json_each(?)))
          )
      `)
      .all(JSON.stringify(allSessionIds), JSON.stringify(allSessionIds)) as Array<
      Record<string, unknown>
    >;

    const edges: GraphEdge[] = edgeRows.map((r) => ({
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

    return {
      nodes,
      entities: [...uniqueEntities.values()],
      edges,
      truncated,
    };
  }

  async queryGraphOverview(params: {
    workspaceId?: string;
    agentFilter?: string;
    tagFilter?: string;
    kindFilter?: string;
    focusSessionId?: string;
    sessionIds?: string[];
    queryLabel?: string;
    includeArchived?: boolean;
    limit?: number;
  }): Promise<{
    hubs: Array<{
      id: string;
      kind: "entity" | "external_session" | "agent";
      label: string;
      sublabel: string;
      sessionCount: number;
      metadata?: Record<string, unknown>;
    }>;
    sessions: Array<{
      sessionId: string;
      workspaceId: string;
      title: string;
      summary: string;
      decision: string;
      files: string[];
      updatedAt: number;
    }>;
    links: Array<{
      fromId: string;
      toId: string;
      relation: string;
      provenance: string;
      confidence: number;
      pinned: boolean;
    }>;
    totalAvailableSessions?: number;
  }> {
    const db = this.getDb();
    const limit = Math.max(6, Math.min(params.limit ?? 20, 40));
    const maxHubs = Math.max(8, Math.min(12, Math.ceil(limit * 0.55)));
    const perHubLimit = Math.max(4, Math.min(8, Math.ceil(limit / 3)));
    const includeArch = params.includeArchived ? 1 : 0;
    const ws = params.workspaceId ?? "";
    const agent = (params.agentFilter ?? "").trim().toLowerCase();
    const tag = (params.tagFilter ?? "").trim().toLowerCase();
    const kind = (params.kindFilter ?? "").trim().toLowerCase();
    let totalAvailableSessions = 0;

    const hubMap = new Map<
      string,
      {
        id: string;
        kind: "entity" | "external_session" | "agent";
        label: string;
        sublabel: string;
        sessionCount: number;
        metadata?: Record<string, unknown>;
      }
    >();
    const sessionIds = new Set<string>();
    const links: Array<{
      fromId: string;
      toId: string;
      relation: string;
      provenance: string;
      confidence: number;
      pinned: boolean;
    }> = [];
    const seenLinks = new Set<string>();

    const addLink = (
      fromId: string,
      toId: string,
      relation: string,
      provenance: string,
      confidence: number,
      pinned = false,
    ) => {
      const k = `${fromId}|${toId}|${relation}`;
      if (seenLinks.has(k)) return;
      seenLinks.add(k);
      links.push({ fromId, toId, relation, provenance, confidence, pinned });
    };

    if (params.sessionIds && params.sessionIds.length > 0) {
      // 模式 S：搜索命中关系图（展示命中的 DSH 会话及其直接关联的实体、外部 Agent 与谱系边）
      totalAvailableSessions = params.sessionIds.length;
      const matchedIds = params.sessionIds.slice(0, limit);
      const searchHubId = "search:query";
      if (params.queryLabel?.trim()) {
        hubMap.set(searchHubId, {
          id: searchHubId,
          kind: "entity",
          label: `搜索：${params.queryLabel.trim()}`,
          sublabel: "search",
          sessionCount: matchedIds.length,
        });
      }
      for (const sid of matchedIds) {
        sessionIds.add(sid);
      }

      const entRows = db
        .prepare(`
          SELECT
            ent.id AS ent_id,
            ent.kind AS ent_kind,
            ent.canonical_name AS ent_name,
            ent.metadata_json AS ent_meta,
            e.src_id AS session_id,
            e.relation,
            e.provenance,
            e.confidence,
            e.pinned
          FROM edges e
          JOIN entities ent ON ent.id = e.dst_id
          WHERE e.src_type = 'session'
            AND e.dst_type = 'entity'
            AND e.suppressed = 0
            AND ent.status = 'active'
            AND e.src_id IN (SELECT value FROM json_each(?))
          ORDER BY e.pinned DESC, e.confidence DESC, e.updated_at DESC
        `)
        .all(JSON.stringify(matchedIds)) as Array<Record<string, unknown>>;

      const linkedSids = new Set<string>();
      for (const r of entRows) {
        const entId = String(r.ent_id);
        const sid = String(r.session_id);
        const isExt = r.ent_kind === "external_session";
        if (!hubMap.has(entId) && hubMap.size < maxHubs) {
          const meta = JSON.parse(String(r.ent_meta ?? "{}")) as Record<string, unknown>;
          const agentDisplay = String(meta.agentDisplayName ?? meta.agent ?? "外部 Agent");
          hubMap.set(entId, {
            id: entId,
            kind: isExt ? "external_session" : "entity",
            label: isExt ? String(r.ent_name) : `#${String(r.ent_name)}`,
            sublabel: isExt ? agentDisplay : String(r.ent_kind),
            sessionCount: 0,
            metadata: meta,
          });
        }
        const hub = hubMap.get(entId);
        if (hub) {
          hub.sessionCount++;
          addLink(
            entId,
            sid,
            String(r.relation),
            String(r.provenance),
            Number(r.confidence),
            Number(r.pinned) === 1,
          );
          linkedSids.add(sid);
        }
      }

      // 若某些命中会话暂未提取到实体/外部协同，仍连到搜索中心节点，保证每条命中会话都在图上可见
      if (hubMap.has(searchHubId)) {
        for (const sid of matchedIds) {
          if (!linkedSids.has(sid) || hubMap.size === 1) {
            addLink(searchHubId, sid, "search_hit", "rule", 1.0);
          }
        }
        // 如果所有命中会话都已经通过真实实体/外部会话连接，则移除虚拟搜索中心，只保留真实实体关系
        if (linkedSids.size === matchedIds.length && hubMap.size > 1) {
          hubMap.delete(searchHubId);
        }
      }
    } else if (agent && agent !== "all") {
      // 模式 A：按 Conch Agent 聚簇（优先将当前焦点会话及其关联外部会话排在前面，确保星图中一眼可见）
      const focusSid = params.focusSessionId?.trim() ?? "";
      const rows = db
        .prepare(`
          SELECT
            ent.id AS ent_id,
            ent.canonical_name AS ent_name,
            ent.metadata_json AS ent_meta,
            COALESCE(json_extract(ent.metadata_json, '$.agentDisplayName'), json_extract(ent.metadata_json, '$.agent'), :agent) AS agent_display,
            e.src_id AS session_id,
            e.relation,
            e.confidence,
            e.pinned
          FROM entities ent
          JOIN edges e ON e.dst_type = 'entity' AND e.dst_id = ent.id AND e.src_type = 'session'
          JOIN graph_sessions gs ON gs.session_id = e.src_id
          WHERE ent.kind = 'external_session'
            AND ent.status = 'active'
            AND LOWER(COALESCE(json_extract(ent.metadata_json, '$.agent'), '')) = :agent
            AND e.suppressed = 0
            AND gs.deleted = 0
            AND gs.opt_out = 0
            AND (:includeArch = 1 OR gs.archived = 0)
            AND (:ws = '' OR gs.workspace_id = :ws)
          ORDER BY CASE WHEN e.src_id = :focusSid THEN 0 ELSE 1 END, e.pinned DESC, e.updated_at DESC
          LIMIT :rowLimit
        `)
        .all({ agent, focusSid, includeArch, ws, rowLimit: limit * 2 }) as Array<Record<string, unknown>>;

      const agentCntRow = db
        .prepare(`
          SELECT COUNT(DISTINCT e.src_id) AS cnt
          FROM entities ent
          JOIN edges e ON e.dst_type = 'entity' AND e.dst_id = ent.id AND e.src_type = 'session'
          JOIN graph_sessions gs ON gs.session_id = e.src_id
          WHERE ent.kind = 'external_session'
            AND ent.status = 'active'
            AND LOWER(COALESCE(json_extract(ent.metadata_json, '$.agent'), '')) = :agent
            AND e.suppressed = 0
            AND gs.deleted = 0
            AND gs.opt_out = 0
            AND (:includeArch = 1 OR gs.archived = 0)
            AND (:ws = '' OR gs.workspace_id = :ws)
        `)
        .get({ agent, includeArch, ws }) as { cnt: number } | undefined;
      totalAvailableSessions = Number(agentCntRow?.cnt ?? 0);

      const agentDisplay = String(rows[0]?.agent_display ?? agent);
      const agentHubId = `agent:${agent}`;
      if (rows.length > 0) {
        hubMap.set(agentHubId, {
          id: agentHubId,
          kind: "agent",
          label: agentDisplay,
          sublabel: `${agentDisplay} 协同中心`,
          sessionCount: new Set(rows.map((r) => String(r.session_id))).size,
          metadata: { agent, agentDisplayName: agentDisplay },
        });
      }

      for (const r of rows) {
        if (sessionIds.size >= limit) break;
        const sid = String(r.session_id);
        const entId = String(r.ent_id);
        sessionIds.add(sid);
        if (!hubMap.has(entId) && hubMap.size < maxHubs) {
          const meta = JSON.parse(String(r.ent_meta ?? "{}")) as Record<string, unknown>;
          hubMap.set(entId, {
            id: entId,
            kind: "external_session",
            label: String(r.ent_name),
            sublabel: agentDisplay,
            sessionCount: 1,
            metadata: meta,
          });
          addLink(agentHubId, entId, `conch:${agent}`, "conch", 1.0);
        }
        const hubTarget = hubMap.has(entId) ? entId : agentHubId;
        addLink(hubTarget, sid, String(r.relation), "conch", Number(r.confidence), Number(r.pinned) === 1);
      }
    } else if (tag && tag !== "all") {
      // 模式 B：按实体/标签聚簇（例如点「#Redis」「#MCP 协议」）
      const rows = db
        .prepare(`
          SELECT
            ent.id AS ent_id,
            ent.canonical_name AS ent_name,
            ent.kind AS ent_kind,
            e.src_id AS session_id,
            e.relation,
            e.provenance,
            e.confidence,
            e.pinned
          FROM entities ent
          JOIN edges e ON e.dst_type = 'entity' AND e.dst_id = ent.id AND e.src_type = 'session'
          JOIN graph_sessions gs ON gs.session_id = e.src_id
          WHERE ent.status = 'active'
            AND ent.kind <> 'external_session'
            AND LOWER(ent.canonical_name) = :tag
            AND e.suppressed = 0
            AND gs.deleted = 0
            AND gs.opt_out = 0
            AND (:includeArch = 1 OR gs.archived = 0)
            AND (:ws = '' OR gs.workspace_id = :ws)
          ORDER BY e.pinned DESC, gs.updated_at DESC
          LIMIT :limit
        `)
        .all({ tag, includeArch, ws, limit }) as Array<Record<string, unknown>>;

      const tagCntRow = db
        .prepare(`
          SELECT COUNT(DISTINCT e.src_id) AS cnt
          FROM entities ent
          JOIN edges e ON e.dst_type = 'entity' AND e.dst_id = ent.id AND e.src_type = 'session'
          JOIN graph_sessions gs ON gs.session_id = e.src_id
          WHERE ent.status = 'active'
            AND ent.kind <> 'external_session'
            AND LOWER(ent.canonical_name) = :tag
            AND e.suppressed = 0
            AND gs.deleted = 0
            AND gs.opt_out = 0
            AND (:includeArch = 1 OR gs.archived = 0)
            AND (:ws = '' OR gs.workspace_id = :ws)
        `)
        .get({ tag, includeArch, ws }) as { cnt: number } | undefined;
      totalAvailableSessions = Number(tagCntRow?.cnt ?? 0);

      for (const r of rows) {
        const entId = String(r.ent_id);
        const sid = String(r.session_id);
        sessionIds.add(sid);
        if (!hubMap.has(entId)) {
          hubMap.set(entId, {
            id: entId,
            kind: "entity",
            label: `#${String(r.ent_name)}`,
            sublabel: String(r.ent_kind),
            sessionCount: 0,
          });
        }
        hubMap.get(entId)!.sessionCount++;
        addLink(entId, sid, String(r.relation), String(r.provenance), Number(r.confidence), Number(r.pinned) === 1);
      }
    } else {
      // 模式 C：全局 / 工作区关系星图（优先包含焦点会话及其直连枢纽，再补齐热门多会话枢纽）
      const focusSid = params.focusSessionId?.trim() ?? "";
      const focusHubs = focusSid
        ? (db
            .prepare(`
              SELECT
                ent.id AS ent_id,
                ent.kind AS ent_kind,
                ent.canonical_name AS ent_name,
                ent.metadata_json AS ent_meta,
                COALESCE(json_extract(ent.metadata_json, '$.agentDisplayName'), '') AS agent_display,
                COUNT(DISTINCT e2.src_id) AS sess_cnt,
                MAX(gs.updated_at) AS latest_at
              FROM edges ef
              JOIN entities ent ON ent.id = ef.dst_id AND ef.dst_type = 'entity'
              JOIN edges e2 ON e2.dst_type = 'entity' AND e2.dst_id = ent.id AND e2.src_type = 'session'
              JOIN graph_sessions gs ON gs.session_id = e2.src_id
              WHERE ef.src_type = 'session'
                AND ef.src_id = :focusSid
                AND ef.suppressed = 0
                AND ent.status = 'active'
                AND e2.suppressed = 0
                AND gs.deleted = 0
                AND gs.opt_out = 0
                AND (:includeArch = 1 OR gs.archived = 0)
                AND (:ws = '' OR gs.workspace_id = :ws)
                AND (:kind = '' OR :kind = 'all' OR ent.kind = :kind)
              GROUP BY ent.id
              ORDER BY CASE WHEN ent.kind = 'external_session' THEN 0 ELSE 1 END, sess_cnt DESC, latest_at DESC
              LIMIT 3
            `)
            .all({ focusSid, includeArch, ws, kind }) as Array<Record<string, unknown>>)
        : [];

      const globalCntRow = db
        .prepare(`
          SELECT COUNT(DISTINCT e.src_id) AS cnt
          FROM entities ent
          JOIN edges e ON e.dst_type = 'entity' AND e.dst_id = ent.id AND e.src_type = 'session'
          JOIN graph_sessions gs ON gs.session_id = e.src_id
          WHERE ent.status = 'active'
            AND e.suppressed = 0
            AND gs.deleted = 0
            AND gs.opt_out = 0
            AND gs.origin <> 'subagent'
            AND (:includeArch = 1 OR gs.archived = 0)
            AND (:ws = '' OR gs.workspace_id = :ws)
            AND (:kind = '' OR :kind = 'all' OR ent.kind = :kind)
        `)
        .get({ includeArch, ws, kind }) as { cnt: number } | undefined;
      totalAvailableSessions = Number(globalCntRow?.cnt ?? 0);

      const topHubs = db
        .prepare(`
          SELECT
            ent.id AS ent_id,
            ent.kind AS ent_kind,
            ent.canonical_name AS ent_name,
            ent.metadata_json AS ent_meta,
            COALESCE(json_extract(ent.metadata_json, '$.agentDisplayName'), '') AS agent_display,
            COUNT(DISTINCT e.src_id) AS sess_cnt,
            MAX(gs.updated_at) AS latest_at
          FROM entities ent
          JOIN edges e ON e.dst_type = 'entity' AND e.dst_id = ent.id AND e.src_type = 'session'
          JOIN graph_sessions gs ON gs.session_id = e.src_id
          WHERE ent.status = 'active'
            AND e.suppressed = 0
            AND gs.deleted = 0
            AND gs.opt_out = 0
            AND gs.origin <> 'subagent'
            AND (:includeArch = 1 OR gs.archived = 0)
            AND (:ws = '' OR gs.workspace_id = :ws)
            AND (:kind = '' OR :kind = 'all' OR ent.kind = :kind)
          GROUP BY ent.id
          ORDER BY CASE WHEN COUNT(DISTINCT e.src_id) >= 2 THEN 0 ELSE 1 END, sess_cnt DESC, latest_at DESC
          LIMIT :maxHubs
        `)
        .all({ includeArch, ws, kind, maxHubs }) as Array<Record<string, unknown>>;

      const mergedHubs: Array<Record<string, unknown>> = [];
      const seenHubIds = new Set<string>();
      for (const h of [...focusHubs, ...topHubs]) {
        const id = String(h.ent_id);
        if (seenHubIds.has(id)) continue;
        seenHubIds.add(id);
        mergedHubs.push(h);
        if (mergedHubs.length >= maxHubs) break;
      }

      if (focusSid && focusHubs.length > 0) {
        sessionIds.add(focusSid);
      }

      for (const h of mergedHubs) {
        const entId = String(h.ent_id);
        const isExt = h.ent_kind === "external_session";
        const meta = JSON.parse(String(h.ent_meta ?? "{}")) as Record<string, unknown>;
        const label = isExt ? String(h.ent_name) : `#${String(h.ent_name)}`;
        const sublabel = isExt
          ? String(h.agent_display || meta.agentDisplayName || "外部会话")
          : String(h.ent_kind);
        hubMap.set(entId, {
          id: entId,
          kind: isExt ? "external_session" : "entity",
          label,
          sublabel,
          sessionCount: Number(h.sess_cnt),
          metadata: meta,
        });

        const sRows = db
          .prepare(`
            SELECT e.src_id AS session_id, e.relation, e.provenance, e.confidence, e.pinned
            FROM edges e
            JOIN graph_sessions gs ON gs.session_id = e.src_id
            WHERE e.dst_type = 'entity' AND e.dst_id = :entId
              AND e.src_type = 'session' AND e.suppressed = 0
              AND gs.deleted = 0 AND gs.opt_out = 0
              AND gs.origin <> 'subagent'
              AND (:includeArch = 1 OR gs.archived = 0)
              AND (:ws = '' OR gs.workspace_id = :ws)
            ORDER BY CASE WHEN e.src_id = :focusSid THEN 0 ELSE 1 END, e.pinned DESC, gs.updated_at DESC
            LIMIT :perHubLimit
          `)
          .all({ entId, includeArch, ws, focusSid, perHubLimit }) as Array<Record<string, unknown>>;

        for (const sr of sRows) {
          if (sessionIds.size >= limit && !sessionIds.has(String(sr.session_id))) continue;
          const sid = String(sr.session_id);
          sessionIds.add(sid);
          addLink(
            entId,
            sid,
            String(sr.relation),
            String(sr.provenance),
            Number(sr.confidence),
            Number(sr.pinned) === 1,
          );
        }
      }
    }

    const sidList = [...sessionIds];
    const sumMap = this.getSessionSummaries(sidList);

    // 补充命中会话之间的原生谱系边（forked_from / rewound_from）
    if (sidList.length > 1) {
      const linRows = db
        .prepare(`
          SELECT src_id, dst_id, relation, provenance, confidence, pinned
          FROM edges
          WHERE src_type = 'session' AND dst_type = 'session' AND suppressed = 0
            AND src_id IN (SELECT value FROM json_each(?))
            AND dst_id IN (SELECT value FROM json_each(?))
        `)
        .all(JSON.stringify(sidList), JSON.stringify(sidList)) as Array<Record<string, unknown>>;
      for (const lr of linRows) {
        addLink(
          String(lr.src_id),
          String(lr.dst_id),
          String(lr.relation),
          String(lr.provenance),
          Number(lr.confidence),
          Number(lr.pinned) === 1,
        );
      }
    }

    const sessions = sidList.map((sid) => {
      const s = sumMap[sid];
      return {
        sessionId: sid,
        workspaceId: s?.workspaceId ?? "",
        title: s?.title ?? sid,
        summary: s?.summary ?? "",
        decision: s?.decision ?? "",
        summarySource: s?.summarySource ?? "rule",
        files: s?.files ?? [],
        updatedAt: s?.updatedAt ?? 0,
      };
    });

    return {
      hubs: [...hubMap.values()],
      sessions,
      links,
      totalAvailableSessions: Math.max(sessions.length, totalAvailableSessions),
    };
  }

  // ============== 插件私有摘要缓存与中文小语料检索 ==============

  upsertSessionSummary(rec: SessionSummaryRecord): void {
    this.withTx((db) => {
      const now = Date.now();
      const tagsText = rec.tagsText ?? "";
      const filesJson = JSON.stringify(rec.files ?? []);
      const seq = rec.capturedThroughSeq ?? 0;

      // 若该会话已存在同 seq 或更新的 LLM 摘要缓存，重建/回填时自动保留 AI 摘要，避免浪费 Token
      const cachedLlm = db
        .prepare("SELECT through_seq, summary, decision FROM llm_summary_cache WHERE session_id = ?")
        .get(rec.sessionId) as { through_seq: number; summary: string; decision: string } | undefined;
      const useCachedLlm = Boolean(cachedLlm && cachedLlm.summary && cachedLlm.through_seq >= seq);
      const finalSummary = useCachedLlm ? cachedLlm!.summary : rec.summary;
      const finalDecision = useCachedLlm ? cachedLlm!.decision : rec.decision;

      db.prepare(`
        INSERT INTO session_summaries (
          session_id, workspace_id, title, summary, decision, tags_text,
          files_json, captured_through_seq, updated_at, indexed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET
          workspace_id = excluded.workspace_id,
          title = excluded.title,
          summary = excluded.summary,
          decision = excluded.decision,
          tags_text = excluded.tags_text,
          files_json = excluded.files_json,
          captured_through_seq = MAX(session_summaries.captured_through_seq, excluded.captured_through_seq),
          updated_at = MAX(session_summaries.updated_at, excluded.updated_at),
          indexed_at = excluded.indexed_at
      `).run(
        rec.sessionId,
        rec.workspaceId,
        rec.title,
        finalSummary,
        finalDecision,
        tagsText,
        filesJson,
        seq,
        rec.updatedAt,
        rec.indexedAt ?? now,
      );

      // 同步刷新私有 trigram FTS5（删除再插，保证幂等）
      db.prepare("DELETE FROM fts_summary_trigram WHERE session_id = ?").run(rec.sessionId);
      db.prepare(`
        INSERT INTO fts_summary_trigram (session_id, title, summary, decision, tags_text)
        VALUES (?, ?, ?, ?, ?)
      `).run(rec.sessionId, rec.title, finalSummary, finalDecision, tagsText);
    });
  }

  getLlmSummaryCache(sessionIds: string[]): Record<string, LlmSummaryCacheEntry> {
    const out: Record<string, LlmSummaryCacheEntry> = {};
    if (sessionIds.length === 0) return out;
    const rows = this.getDb()
      .prepare(`
        SELECT session_id, through_seq, model_id, summary, decision, summarized_at
        FROM llm_summary_cache
        WHERE session_id IN (SELECT value FROM json_each(?))
      `)
      .all(JSON.stringify(sessionIds)) as Array<Record<string, unknown>>;

    for (const r of rows) {
      out[String(r.session_id)] = {
        sessionId: String(r.session_id),
        throughSeq: Number(r.through_seq ?? 0),
        modelId: String(r.model_id ?? ""),
        summary: String(r.summary ?? ""),
        decision: String(r.decision ?? ""),
        summarizedAt: Number(r.summarized_at ?? 0),
      };
    }
    return out;
  }

  saveLlmSummaryCache(entry: LlmSummaryCacheEntry): void {
    this.withTx((db) => {
      db.prepare(`
        INSERT INTO llm_summary_cache (
          session_id, through_seq, model_id, summary, decision, summarized_at
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET
          through_seq = excluded.through_seq,
          model_id = excluded.model_id,
          summary = excluded.summary,
          decision = excluded.decision,
          summarized_at = excluded.summarized_at
      `).run(
        entry.sessionId,
        entry.throughSeq,
        entry.modelId,
        entry.summary,
        entry.decision,
        entry.summarizedAt,
      );

      const sumRow = db
        .prepare("SELECT title, tags_text FROM session_summaries WHERE session_id = ?")
        .get(entry.sessionId) as { title: string; tags_text: string } | undefined;
      if (sumRow) {
        db.prepare(`
          UPDATE session_summaries
          SET summary = ?, decision = ?, captured_through_seq = MAX(captured_through_seq, ?)
          WHERE session_id = ?
        `).run(entry.summary, entry.decision, entry.throughSeq, entry.sessionId);

        db.prepare("DELETE FROM fts_summary_trigram WHERE session_id = ?").run(entry.sessionId);
        db.prepare(`
          INSERT INTO fts_summary_trigram (session_id, title, summary, decision, tags_text)
          VALUES (?, ?, ?, ?, ?)
        `).run(entry.sessionId, sumRow.title, entry.summary, entry.decision, sumRow.tags_text);
      }
    });
  }

  countLlmSummaries(): number {
    const row = this.getDb()
      .prepare(`
        SELECT COUNT(*) AS c
        FROM llm_summary_cache lc
        JOIN graph_sessions gs ON gs.session_id = lc.session_id
        WHERE lc.summary <> ''
          AND gs.deleted = 0
          AND gs.opt_out = 0
      `)
      .get() as { c: number } | undefined;
    return row?.c ?? 0;
  }

  countEligibleSessionsForLlmSummary(): number {
    const row = this.getDb()
      .prepare(`
        SELECT COUNT(*) AS c
        FROM graph_sessions
        WHERE deleted = 0
          AND archived = 0
          AND opt_out = 0
          AND origin <> 'subagent'
      `)
      .get() as { c: number } | undefined;
    return row?.c ?? 0;
  }

  listRecentSessionIdsForLlmSummary(limit = 15, minIdleMs = 0): string[] {
    const cutoff = minIdleMs > 0 ? Date.now() - minIdleMs : Number.MAX_SAFE_INTEGER;
    const rows = this.getDb()
      .prepare(`
        SELECT gs.session_id
        FROM graph_sessions gs
        LEFT JOIN session_summaries ss ON ss.session_id = gs.session_id
        LEFT JOIN llm_summary_cache lc ON lc.session_id = gs.session_id
        WHERE gs.deleted = 0
          AND gs.archived = 0
          AND gs.opt_out = 0
          AND gs.origin <> 'subagent'
          AND gs.updated_at <= ?
          AND (lc.session_id IS NULL OR lc.summary = '' OR lc.through_seq < COALESCE(ss.captured_through_seq, 0))
        ORDER BY gs.updated_at DESC
        LIMIT ?
      `)
      .all(cutoff, limit) as Array<{ session_id: string }>;
    return rows.map((r) => r.session_id);
  }

  getSessionSummaries(sessionIds: string[]): Record<string, SessionSummaryRecord> {
    const out: Record<string, SessionSummaryRecord> = {};
    if (sessionIds.length === 0) return out;
    const rows = this.getDb()
      .prepare(`
        SELECT ss.*, CASE WHEN lc.session_id IS NOT NULL AND lc.summary <> '' THEN 'llm' ELSE 'rule' END AS summary_source
        FROM session_summaries ss
        LEFT JOIN graph_sessions gs ON gs.session_id = ss.session_id
        LEFT JOIN llm_summary_cache lc ON lc.session_id = ss.session_id
        WHERE ss.session_id IN (SELECT value FROM json_each(?))
          AND COALESCE(gs.deleted, 0) = 0
          AND COALESCE(gs.opt_out, 0) = 0
      `)
      .all(JSON.stringify(sessionIds)) as Array<Record<string, unknown>>;

    for (const r of rows) {
      out[String(r.session_id)] = {
        sessionId: String(r.session_id),
        workspaceId: String(r.workspace_id),
        title: String(r.title),
        summary: String(r.summary),
        decision: String(r.decision),
        tagsText: String(r.tags_text),
        files: JSON.parse(String(r.files_json ?? "[]")),
        capturedThroughSeq: Number(r.captured_through_seq),
        updatedAt: Number(r.updated_at),
        indexedAt: Number(r.indexed_at),
        summarySource: r.summary_source === "llm" ? "llm" : "rule",
      };
    }
    return out;
  }

  /**
   * 私有小语料中文检索：
   * - 查询长度 <= 2：用 instr/LIKE（解决 trigram 对 2 字中文如「缓存」返回 0 的盲区）
   * - 查询长度 >= 3：优先走 trigram FTS5，若无结果再兜底 LIKE
   */
  searchLocalSummaries(params: {
    query: string;
    workspaceId?: string;
    includeArchived?: boolean;
    limit?: number;
  }): LocalTextHit[] {
    const db = this.getDb();
    const q = params.query.trim();
    const limit = params.limit ?? 30;
    const includeArch = params.includeArchived ? 1 : 0;
    const ws = params.workspaceId ?? "";

    if (!q) {
      const recent = db
        .prepare(`
          SELECT ss.*
          FROM session_summaries ss
          JOIN graph_sessions gs ON gs.session_id = ss.session_id
          WHERE gs.deleted = 0 AND gs.opt_out = 0
            AND (:includeArch = 1 OR gs.archived = 0)
            AND (:ws = '' OR gs.workspace_id = :ws)
          ORDER BY gs.updated_at DESC
          LIMIT :limit
        `)
        .all({ includeArch, ws, limit }) as Array<Record<string, unknown>>;
      return recent.map((r) => this.mapSummaryRow(r, "like"));
    }

    const chars = Array.from(q);
    if (chars.length >= 3) {
      const escaped = `"${q.replace(/"/g, '""')}"`;
      try {
        const triRows = db
          .prepare(`
            SELECT ss.*
            FROM fts_summary_trigram f
            JOIN session_summaries ss ON ss.session_id = f.session_id
            JOIN graph_sessions gs ON gs.session_id = ss.session_id
            WHERE fts_summary_trigram MATCH :escaped
              AND gs.deleted = 0 AND gs.opt_out = 0
              AND (:includeArch = 1 OR gs.archived = 0)
              AND (:ws = '' OR gs.workspace_id = :ws)
            ORDER BY bm25(fts_summary_trigram), gs.updated_at DESC
            LIMIT :limit
          `)
          .all({ escaped, includeArch, ws, limit }) as Array<Record<string, unknown>>;
        if (triRows.length > 0) {
          return triRows.map((r) => this.mapSummaryRow(r, "trigram"));
        }
      } catch {
        // Fall through to LIKE if trigram query syntax cannot parse
      }
    }

    const qLower = q.toLowerCase();
    const likeRows = db
      .prepare(`
        SELECT ss.*
        FROM session_summaries ss
        JOIN graph_sessions gs ON gs.session_id = ss.session_id
        WHERE gs.deleted = 0 AND gs.opt_out = 0
          AND (:includeArch = 1 OR gs.archived = 0)
          AND (:ws = '' OR gs.workspace_id = :ws)
          AND (
            instr(lower(ss.title), :q) > 0
            OR instr(lower(ss.summary), :q) > 0
            OR instr(lower(ss.decision), :q) > 0
            OR instr(lower(ss.tags_text), :q) > 0
            OR instr(lower(ss.files_json), :q) > 0
          )
        ORDER BY
          CASE WHEN instr(lower(ss.title), :q) > 0 THEN 0 ELSE 1 END,
          gs.updated_at DESC
        LIMIT :limit
      `)
      .all({ q: qLower, includeArch, ws, limit }) as Array<Record<string, unknown>>;

    return likeRows.map((r) => this.mapSummaryRow(r, "like"));
  }

  private mapSummaryRow(r: Record<string, unknown>, matchSource: LocalTextHit["matchSource"]): LocalTextHit {
    return {
      sessionId: String(r.session_id),
      workspaceId: String(r.workspace_id),
      title: String(r.title),
      summary: String(r.summary),
      decision: String(r.decision),
      tagsText: String(r.tags_text),
      files: JSON.parse(String(r.files_json ?? "[]")),
      updatedAt: Number(r.updated_at),
      matchSource,
    };
  }

  /**
   * 敏感工作区 opt-out 或会话删除清理：确保已删/opt-out 会话不会在派生缓存中复活
   */
  purgeWorkspaceData(workspaceId: string): void {
    this.withTx((db) => {
      db.prepare("UPDATE graph_sessions SET opt_out = 1 WHERE workspace_id = ?").run(workspaceId);
      const ids = db
        .prepare("SELECT session_id FROM graph_sessions WHERE workspace_id = ?")
        .all(workspaceId) as Array<{ session_id: string }>;
      for (const { session_id } of ids) {
        db.prepare("DELETE FROM session_summaries WHERE session_id = ?").run(session_id);
        db.prepare("DELETE FROM fts_summary_trigram WHERE session_id = ?").run(session_id);
        db.prepare("DELETE FROM edges WHERE src_type = 'session' AND src_id = ?").run(session_id);
      }
      this.recomputeEntityWsStatsInTx(db);
    });
  }

  setSyncState(sourceName: string, cursor: Record<string, unknown>, schemaOk: boolean, detail = ""): void {
    this.getDb()
      .prepare(`
        INSERT INTO sync_state (source_name, cursor_json, schema_ok, detail, last_synced_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(source_name) DO UPDATE SET
          cursor_json = excluded.cursor_json,
          schema_ok = excluded.schema_ok,
          detail = excluded.detail,
          last_synced_at = excluded.last_synced_at
      `)
      .run(sourceName, JSON.stringify(cursor), schemaOk ? 1 : 0, detail, Date.now());
  }

  getSyncState(sourceName: string): { cursor: Record<string, unknown>; schemaOk: boolean; detail: string; lastSyncedAt: number } | null {
    const row = this.getDb()
      .prepare("SELECT * FROM sync_state WHERE source_name = ?")
      .get(sourceName) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      cursor: JSON.parse(String(row.cursor_json)),
      schemaOk: Number(row.schema_ok) === 1,
      detail: String(row.detail),
      lastSyncedAt: Number(row.last_synced_at),
    };
  }

  async *exportSnapshot(): AsyncIterable<GraphSnapshotChunk> {
    const db = this.getDb();
    yield { formatVersion: 1, kind: "sessions", items: db.prepare("SELECT * FROM graph_sessions").all() };
    yield { formatVersion: 1, kind: "entities", items: db.prepare("SELECT * FROM entities").all() };
    yield { formatVersion: 1, kind: "aliases", items: db.prepare("SELECT * FROM entity_aliases").all() };
    yield { formatVersion: 1, kind: "edges", items: db.prepare("SELECT * FROM edges").all() };
    yield {
      formatVersion: 1,
      kind: "curation_log",
      items: db.prepare("SELECT * FROM user_curation_log ORDER BY seq ASC").all(),
    };
  }

  async exportSignedSnapshot(): Promise<SignedGraphSnapshot> {
    const chunks: GraphSnapshotChunk[] = [];
    for await (const chunk of this.exportSnapshot()) {
      chunks.push(chunk);
    }
    const payload = JSON.stringify(chunks);
    const checksumSha256 = createHash("sha256").update(payload).digest("hex");
    return {
      formatVersion: 1,
      schemaVersion: this.schemaVersion,
      exportedAt: Date.now(),
      checksumSha256,
      chunks,
    };
  }

  async importSignedSnapshot(snapshot: SignedGraphSnapshot): Promise<void> {
    if (snapshot.formatVersion !== 1) {
      throw new Error(`Unsupported snapshot formatVersion: ${String(snapshot.formatVersion)}`);
    }
    const expected = createHash("sha256").update(JSON.stringify(snapshot.chunks)).digest("hex");
    if (expected !== snapshot.checksumSha256) {
      throw new Error("Snapshot SHA-256 checksum mismatch");
    }
    async function* toStream(chunks: GraphSnapshotChunk[]) {
      for (const c of chunks) yield c;
    }
    await this.importSnapshot(toStream(snapshot.chunks));
  }

  async importSnapshot(stream: AsyncIterable<GraphSnapshotChunk>): Promise<void> {
    const chunks: GraphSnapshotChunk[] = [];
    for await (const chunk of stream) {
      if (chunk.formatVersion !== 1) {
        throw new Error(`Unsupported snapshot chunk formatVersion: ${String(chunk.formatVersion)}`);
      }
      chunks.push(chunk);
    }
    this.withTx((db) => {
      // 按外键依赖顺序导入：sessions -> entities -> aliases -> edges -> curation_log
      const byKind = new Map<GraphSnapshotChunk["kind"], unknown[]>();
      for (const chunk of chunks) {
        const list = byKind.get(chunk.kind) ?? [];
        list.push(...chunk.items);
        byKind.set(chunk.kind, list);
      }

      const sessionRows = (byKind.get("sessions") ?? []) as Array<Record<string, unknown>>;
      if (sessionRows.length > 0) {
        this.upsertSessionsInTx(
          db,
          sessionRows.map((r) => ({
            sessionId: String(r.session_id),
            workspaceId: String(r.workspace_id),
            cwd: String(r.cwd ?? ""),
            origin: r.origin as SessionTopologyNode["origin"],
            archived: Number(r.archived) === 1,
            deleted: Number(r.deleted) === 1,
            optOut: Number(r.opt_out) === 1,
            updatedAt: Number(r.updated_at),
          })),
        );
      }

      const entityRows = (byKind.get("entities") ?? []) as Array<Record<string, unknown>>;
      if (entityRows.length > 0) {
        // 先插入所有实体（merged_into_id 置空避免自引用外键顺序冲突），再回填 merged_into_id
        this.upsertEntitiesInTx(
          db,
          entityRows.map((r) => ({
            id: String(r.id),
            kindFamily: r.kind_family as KindFamily,
            kind: r.kind as EntityKind,
            canonicalName: String(r.canonical_name),
            scopeKey: String(r.scope_key ?? ""),
            provenance: r.provenance as Provenance,
            confidence: Number(r.confidence ?? 0.8),
            status: (r.status as EntityRecord["status"]) ?? "active",
            mergedIntoId: null,
            metadata: JSON.parse(String(r.metadata_json ?? "{}")),
            createdAt: Number(r.created_at ?? r.updated_at ?? Date.now()),
            updatedAt: Number(r.updated_at ?? Date.now()),
          })),
        );
        const updMerge = db.prepare(
          "UPDATE entities SET status = ?, merged_into_id = ? WHERE id = ?",
        );
        for (const r of entityRows) {
          if (r.merged_into_id) {
            updMerge.run(String(r.status ?? "merged"), String(r.merged_into_id), String(r.id));
          }
        }
      }

      const aliasRows = (byKind.get("aliases") ?? []) as Array<Record<string, unknown>>;
      if (aliasRows.length > 0) {
        this.upsertAliasesInTx(
          db,
          aliasRows.map((r) => ({
            scopeKey: String(r.scope_key ?? ""),
            kindFamily: r.kind_family as KindFamily,
            aliasNorm: String(r.alias_norm),
            entityId: String(r.entity_id),
            rawAlias: String(r.raw_alias),
            createdAt: Number(r.created_at ?? Date.now()),
          })),
        );
      }

      const edgeRows = (byKind.get("edges") ?? []) as Array<Record<string, unknown>>;
      if (edgeRows.length > 0) {
        this.upsertEdgesInTx(
          db,
          edgeRows.map((r) => ({
            id: String(r.id),
            srcType: r.src_type as "session" | "entity",
            srcId: String(r.src_id),
            dstType: r.dst_type as "session" | "entity",
            dstId: String(r.dst_id),
            relation: String(r.relation),
            provenance: r.provenance as Provenance,
            confidence: Number(r.confidence ?? 0.8),
            pinned: Number(r.pinned) === 1,
            suppressed: Number(r.suppressed) === 1,
            sourceGone: Number(r.source_gone) === 1,
            validFrom: r.valid_from == null ? null : Number(r.valid_from),
            validTo: r.valid_to == null ? null : Number(r.valid_to),
            metadata: JSON.parse(String(r.metadata_json ?? "{}")),
            updatedAt: Number(r.updated_at ?? Date.now()),
          })),
        );
      }

      const curRows = (byKind.get("curation_log") ?? []) as Array<Record<string, unknown>>;
      if (curRows.length > 0) {
        const stmt = db.prepare(
          "INSERT INTO user_curation_log (op_type, payload_json, created_at) VALUES (?, ?, ?)",
        );
        for (const r of curRows) {
          stmt.run(String(r.op_type), String(r.payload_json ?? "{}"), Number(r.created_at ?? Date.now()));
        }
      }

      this.recomputeEntityWsStatsInTx(db);
    });
  }

  async close(): Promise<void> {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }
}
