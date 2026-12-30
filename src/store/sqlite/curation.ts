import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { deterministicEntityId, normalizeAlias } from "../../indexer/entity-resolver.js";
import type { CurationOp, EdgeKey, EntityKind, KindFamily } from "../graph-store.js";
import { dismissCleanupSession, undismissCleanupSession } from "./cleanup.js";
import type { SqliteStoreRuntime } from "./types.js";

export function appendCurationInTx(db: DatabaseSync, op: CurationOp): void {
  db.prepare(`
    INSERT INTO user_curation_log (op_type, payload_json, created_at)
    VALUES (?, ?, ?)
  `).run(op.opType, JSON.stringify(op.payload), op.createdAt);
}

export function resolveRedirectInTx(db: DatabaseSync, entityId: string): string {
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

export function syncSessionSummaryTagsInTx(db: DatabaseSync, sessionId: string): void {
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

export async function mergeEntities(
  rt: SqliteStoreRuntime,
  sourceId: string,
  targetId: string,
  opts?: { recordCuration?: boolean },
): Promise<void> {
  rt.withTx((db) => {
    const finalTarget = resolveRedirectInTx(db, targetId);
    const finalSource = resolveRedirectInTx(db, sourceId);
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
      appendCurationInTx(db, {
        opType: "merge",
        payload: { sourceId: finalSource, targetId: finalTarget },
        createdAt: now,
      });
    }
    rt.recomputeEntityWsStatsInTx(db);
  });
}

export async function unmergeEntity(
  rt: SqliteStoreRuntime,
  entityId: string,
  opts?: { recordCuration?: boolean },
): Promise<void> {
  rt.withTx((db) => {
    const now = Date.now();
    const ent = db
      .prepare("SELECT id, kind_family, canonical_name, scope_key FROM entities WHERE id = ?")
      .get(entityId) as
      | { id: string; kind_family: KindFamily; canonical_name: string; scope_key: string }
      | undefined;
    db.prepare(`
      UPDATE entities SET status = 'active', merged_into_id = NULL, updated_at = ?
      WHERE id = ?
    `).run(now, entityId);
    // 恢复该实体自身规范名的别名映射，避免取消合并后永远无法被重新解析
    if (ent) {
      const aliasNorm = normalizeAlias(ent.canonical_name, ent.kind_family);
      if (aliasNorm) {
        db.prepare(`
          INSERT OR REPLACE INTO entity_aliases (scope_key, kind_family, alias_norm, entity_id, raw_alias, created_at)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(ent.scope_key, ent.kind_family, aliasNorm, ent.id, ent.canonical_name, now);
      }
    }
    if (opts?.recordCuration !== false) {
      appendCurationInTx(db, {
        opType: "unmerge",
        payload: { entityId },
        createdAt: now,
      });
    }
    rt.recomputeEntityWsStatsInTx(db);
  });
}

export async function suppressEdge(
  rt: SqliteStoreRuntime,
  edgeKey: EdgeKey,
  opts?: { recordCuration?: boolean },
): Promise<void> {
  rt.withTx((db) => {
    const now = Date.now();
    const updated = db
      .prepare(`
        UPDATE edges SET suppressed = 1, updated_at = ?
        WHERE src_type = ? AND src_id = ? AND relation = ? AND dst_type = ? AND dst_id = ?
      `)
      .run(now, edgeKey.srcType, edgeKey.srcId, edgeKey.relation, edgeKey.dstType, edgeKey.dstId);

    // 若边尚不存在，也写一条墓碑防止后续自动提取重新生成（主键包含完整 5 元组哈希防止碰撞）
    if (updated.changes === 0) {
      const tombstoneHash = createHash("sha256")
        .update(
          `${edgeKey.srcType}\0${edgeKey.srcId}\0${edgeKey.relation}\0${edgeKey.dstType}\0${edgeKey.dstId}`,
        )
        .digest("hex")
        .slice(0, 24);
      db.prepare(`
        INSERT OR IGNORE INTO edges (
          id, src_type, src_id, dst_type, dst_id, relation, provenance,
          confidence, pinned, suppressed, source_gone, metadata_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'manual', 0, 0, 1, 0, '{}', ?)
      `).run(
        `tombstone:${tombstoneHash}`,
        edgeKey.srcType,
        edgeKey.srcId,
        edgeKey.dstType,
        edgeKey.dstId,
        edgeKey.relation,
        now,
      );
    }

    if (opts?.recordCuration !== false) {
      appendCurationInTx(db, {
        opType: "suppress_edge",
        payload: edgeKey as unknown as Record<string, unknown>,
        createdAt: now,
      });
    }
    rt.recomputeEntityWsStatsInTx(db);
  });
}

export async function restoreEdge(
  rt: SqliteStoreRuntime,
  edgeKey: EdgeKey,
  opts?: { recordCuration?: boolean },
): Promise<void> {
  rt.withTx((db) => {
    const now = Date.now();
    db.prepare(`
      UPDATE edges SET suppressed = 0, updated_at = ?
      WHERE src_type = ? AND src_id = ? AND relation = ? AND dst_type = ? AND dst_id = ?
    `).run(now, edgeKey.srcType, edgeKey.srcId, edgeKey.relation, edgeKey.dstType, edgeKey.dstId);

    if (opts?.recordCuration !== false) {
      appendCurationInTx(db, {
        opType: "restore_edge",
        payload: edgeKey as unknown as Record<string, unknown>,
        createdAt: now,
      });
    }
    rt.recomputeEntityWsStatsInTx(db);
  });
}

export async function pinEdge(
  rt: SqliteStoreRuntime,
  edgeKey: EdgeKey,
  pinned: boolean,
  opts?: { recordCuration?: boolean },
): Promise<void> {
  rt.withTx((db) => {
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
      appendCurationInTx(db, {
        opType: pinned ? "pin" : "unpin",
        payload: edgeKey as unknown as Record<string, unknown>,
        createdAt: now,
      });
    }
  });
}

export async function muteEntity(
  rt: SqliteStoreRuntime,
  entityId: string,
  muted: boolean,
  opts?: { recordCuration?: boolean },
): Promise<void> {
  rt.withTx((db) => {
    const now = Date.now();
    db.prepare("UPDATE entities SET status = ?, updated_at = ? WHERE id = ? AND status <> 'merged'").run(
      muted ? "muted" : "active",
      now,
      entityId,
    );
    if (opts?.recordCuration !== false) {
      appendCurationInTx(db, {
        opType: "mute_entity",
        payload: { entityId, muted },
        createdAt: now,
      });
    }
  });
}

export async function listCurationLog(rt: SqliteStoreRuntime): Promise<CurationOp[]> {
  const rows = rt
    .getDb()
    .prepare("SELECT seq, op_type, payload_json, created_at FROM user_curation_log ORDER BY seq ASC")
    .all() as Array<{ seq: number; op_type: CurationOp["opType"]; payload_json: string; created_at: number }>;
  return rows.map((r) => ({
    seq: r.seq,
    opType: r.op_type,
    payload: JSON.parse(r.payload_json),
    createdAt: r.created_at,
  }));
}

export function listSessionTags(
  rt: SqliteStoreRuntime,
  sessionId: string,
): Array<{
  entityId: string;
  name: string;
  kind: EntityKind;
  manual: boolean;
}> {
  const sid = sessionId.trim();
  if (!sid) return [];
  const rows = rt
    .getDb()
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

export async function addManualSessionTag(
  rt: SqliteStoreRuntime,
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

  let resolvedId = await rt.resolveAlias("", "natural", aliasNorm);
  const now = Date.now();
  if (!resolvedId) {
    resolvedId = deterministicEntityId("", "natural", aliasNorm);
  }

  let finalName = cleanName;
  let finalKind: EntityKind = kind;
  let blocked = false;

  rt.withTx((db) => {
    const hasSess = db
      .prepare("SELECT opt_out FROM graph_sessions WHERE session_id = ?")
      .get(sid) as { opt_out: number } | undefined;
    if (hasSess?.opt_out === 1) {
      blocked = true;
      return;
    }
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
      rt.upsertEntitiesInTx(db, [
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

    rt.upsertAliasesInTx(db, [
      {
        scopeKey: "",
        kindFamily: "natural",
        aliasNorm,
        entityId: resolvedId!,
        rawAlias: cleanName,
        createdAt: now,
      },
    ]);

    rt.upsertEdgesInTx(db, [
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

    rt.recomputeEntityWsStatsInTx(db);
    syncSessionSummaryTagsInTx(db, sid);

    if (opts?.recordCuration !== false) {
      appendCurationInTx(db, {
        opType: "add_session_tag",
        payload: { sessionId: sid, tagName: finalName, kind: finalKind },
        createdAt: now,
      });
    }
  });

  if (blocked) return null;
  return { entityId: resolvedId, name: finalName, kind: finalKind };
}

export async function removeSessionTag(
  rt: SqliteStoreRuntime,
  sessionId: string,
  tagNameOrEntityId: string,
  opts?: { recordCuration?: boolean },
): Promise<boolean> {
  const sid = sessionId.trim();
  const target = tagNameOrEntityId.trim();
  if (!sid || !target) return false;
  const norm = normalizeAlias(target, "natural");
  let removed = false;

  rt.withTx((db) => {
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
      rt.recomputeEntityWsStatsInTx(db);
      syncSessionSummaryTagsInTx(db, sid);
    }

    if (opts?.recordCuration !== false && (removed || matched.length > 0)) {
      appendCurationInTx(db, {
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

export async function replayCurationLog(
  rt: SqliteStoreRuntime,
  ops: CurationOp[],
): Promise<void> {
  for (const op of ops) {
    const p = op.payload;
    if (op.opType === "merge") {
      await mergeEntities(rt, String(p.sourceId), String(p.targetId), { recordCuration: false });
    } else if (op.opType === "unmerge") {
      await unmergeEntity(rt, String(p.entityId), { recordCuration: false });
    } else if (op.opType === "suppress_edge") {
      await suppressEdge(rt, p as unknown as EdgeKey, { recordCuration: false });
    } else if (op.opType === "restore_edge") {
      await restoreEdge(rt, p as unknown as EdgeKey, { recordCuration: false });
    } else if (op.opType === "pin" || op.opType === "unpin") {
      await pinEdge(rt, p as unknown as EdgeKey, op.opType === "pin", { recordCuration: false });
    } else if (op.opType === "mute_entity") {
      await muteEntity(rt, String(p.entityId), Boolean(p.muted), { recordCuration: false });
    } else if (op.opType === "add_session_tag") {
      const k = p.kind === "service" || p.kind === "feature" ? p.kind : "concept";
      await addManualSessionTag(rt, String(p.sessionId ?? ""), String(p.tagName ?? ""), k, {
        recordCuration: false,
      });
    } else if (op.opType === "remove_session_tag") {
      await removeSessionTag(rt, String(p.sessionId ?? ""), String(p.tagName ?? ""), {
        recordCuration: false,
      });
    } else if (op.opType === "dismiss_cleanup") {
      dismissCleanupSession(rt, String(p.sessionId ?? ""), {
        titleHint: typeof p.titleHint === "string" ? p.titleHint : undefined,
        reason: typeof p.reason === "string" ? p.reason : undefined,
        recordCuration: false,
      });
    } else if (op.opType === "undismiss_cleanup") {
      undismissCleanupSession(rt, String(p.sessionId ?? ""), {
        recordCuration: false,
      });
    }
  }
}

export function addMergeBlock(
  rt: SqliteStoreRuntime,
  entityA: string,
  entityB: string,
  reason = "dismissed",
): void {
  const [a, b] = entityA < entityB ? [entityA, entityB] : [entityB, entityA];
  rt.getDb()
    .prepare(`
      INSERT OR IGNORE INTO entity_merge_blocks (entity_a, entity_b, reason, created_at)
      VALUES (?, ?, ?, ?)
    `)
    .run(a, b, reason, Date.now());
}

export function isMergeBlocked(
  rt: SqliteStoreRuntime,
  entityA: string,
  entityB: string,
): boolean {
  const [a, b] = entityA < entityB ? [entityA, entityB] : [entityB, entityA];
  const row = rt
    .getDb()
    .prepare("SELECT 1 AS ok FROM entity_merge_blocks WHERE entity_a = ? AND entity_b = ?")
    .get(a, b);
  return Boolean(row);
}
