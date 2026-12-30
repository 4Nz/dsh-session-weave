import { clampInt } from "../../shared/rpc-protocol.js";
import { appendCurationInTx } from "./curation.js";
import type {
  CleanupBatchItemRecord,
  CleanupBatchRecord,
  CleanupBatchSource,
  CleanupDismissalRecord,
  CleanupReviewCacheEntry,
  CleanupSessionFact,
  SqliteStoreRuntime,
} from "./types.js";

/**
 * 会话清理持久化层：
 * - cleanup_batches / cleanup_batch_items（可逆归档批次与单条明细）
 * - cleanup_dismissals（永久保留名单，同步记录到 user_curation_log，重建索引不丢失）
 * - cleanup_review_cache（模型 KEEP 冷却缓存）
 * - collectCleanupSessionFacts（单次只读查询收集全量非归档会话的图谱/摘要/谱系/Conch 事实）
 */

export function dismissCleanupSession(
  rt: SqliteStoreRuntime,
  sessionId: string,
  opts?: { titleHint?: string; reason?: string; recordCuration?: boolean },
): boolean {
  const sid = sessionId.trim();
  if (!sid) return false;
  const now = Date.now();
  const reason = (opts?.reason?.trim() || "user_keep").slice(0, 120);
  const titleHint = (opts?.titleHint?.trim() || "").slice(0, 200);

  rt.withTx((db) => {
    const sum = db
      .prepare("SELECT title FROM session_summaries WHERE session_id = ?")
      .get(sid) as { title?: string } | undefined;
    const effectiveTitle = titleHint || sum?.title || "";

    db.prepare(`
      INSERT INTO cleanup_dismissals (session_id, title_hint, reason, created_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        title_hint = CASE WHEN excluded.title_hint <> '' THEN excluded.title_hint ELSE cleanup_dismissals.title_hint END,
        reason = excluded.reason,
        created_at = excluded.created_at
    `).run(sid, effectiveTitle, reason, now);

    if (opts?.recordCuration !== false) {
      appendCurationInTx(db, {
        opType: "dismiss_cleanup",
        payload: { sessionId: sid, titleHint: effectiveTitle, reason },
        createdAt: now,
      });
    }
  });
  return true;
}

export function undismissCleanupSession(
  rt: SqliteStoreRuntime,
  sessionId: string,
  opts?: { recordCuration?: boolean },
): boolean {
  const sid = sessionId.trim();
  if (!sid) return false;
  let removed = false;
  rt.withTx((db) => {
    const info = db.prepare("DELETE FROM cleanup_dismissals WHERE session_id = ?").run(sid);
    removed = Number(info.changes ?? 0) > 0;
    if (opts?.recordCuration !== false && removed) {
      appendCurationInTx(db, {
        opType: "undismiss_cleanup",
        payload: { sessionId: sid },
        createdAt: Date.now(),
      });
    }
  });
  return removed;
}

export function isCleanupDismissed(rt: SqliteStoreRuntime, sessionId: string): boolean {
  const sid = sessionId.trim();
  if (!sid) return false;
  const row = rt
    .getDb()
    .prepare("SELECT 1 AS ok FROM cleanup_dismissals WHERE session_id = ?")
    .get(sid);
  return Boolean(row);
}

export function listCleanupDismissals(rt: SqliteStoreRuntime): CleanupDismissalRecord[] {
  const rows = rt
    .getDb()
    .prepare(`
      SELECT
        cd.session_id,
        cd.title_hint,
        cd.reason,
        cd.created_at,
        COALESCE(ss.title, '') AS sum_title,
        COALESCE(gs.workspace_id, ss.workspace_id, '') AS workspace_id
      FROM cleanup_dismissals cd
      LEFT JOIN session_summaries ss ON ss.session_id = cd.session_id
      LEFT JOIN graph_sessions gs ON gs.session_id = cd.session_id
      WHERE COALESCE(gs.deleted, 0) = 0
        AND COALESCE(gs.opt_out, 0) = 0
      ORDER BY cd.created_at DESC
    `)
    .all() as Array<Record<string, unknown>>;

  return rows.map((r) => {
    const sid = String(r.session_id);
    const sumTitle = String(r.sum_title ?? "").trim();
    const hint = String(r.title_hint ?? "").trim();
    return {
      sessionId: sid,
      title: sumTitle || hint || sid,
      workspaceId: String(r.workspace_id ?? ""),
      reason: String(r.reason ?? "user_keep"),
      createdAt: Number(r.created_at ?? 0),
    };
  });
}

export function getCleanupReviewCache(
  rt: SqliteStoreRuntime,
  sessionIds: string[],
): Record<string, CleanupReviewCacheEntry> {
  const out: Record<string, CleanupReviewCacheEntry> = {};
  if (sessionIds.length === 0) return out;
  const rows = rt
    .getDb()
    .prepare(`
      SELECT session_id, session_updated_at, verdict, reason, model_id, reviewed_at, expires_at
      FROM cleanup_review_cache
      WHERE session_id IN (SELECT value FROM json_each(?))
    `)
    .all(JSON.stringify(sessionIds)) as Array<Record<string, unknown>>;

  for (const r of rows) {
    const sid = String(r.session_id);
    out[sid] = {
      sessionId: sid,
      sessionUpdatedAt: Number(r.session_updated_at ?? 0),
      verdict: r.verdict === "ARCHIVE" ? "ARCHIVE" : "KEEP",
      reason: String(r.reason ?? ""),
      modelId: String(r.model_id ?? ""),
      reviewedAt: Number(r.reviewed_at ?? 0),
      expiresAt: Number(r.expires_at ?? 0),
    };
  }
  return out;
}

export function upsertCleanupReviewCache(
  rt: SqliteStoreRuntime,
  entries: CleanupReviewCacheEntry[],
): void {
  if (entries.length === 0) return;
  rt.withTx((db) => {
    const stmt = db.prepare(`
      INSERT INTO cleanup_review_cache (
        session_id, session_updated_at, verdict, reason, model_id, reviewed_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        session_updated_at = excluded.session_updated_at,
        verdict = excluded.verdict,
        reason = excluded.reason,
        model_id = excluded.model_id,
        reviewed_at = excluded.reviewed_at,
        expires_at = excluded.expires_at
    `);
    for (const e of entries) {
      stmt.run(
        e.sessionId,
        e.sessionUpdatedAt,
        e.verdict,
        e.reason.slice(0, 240),
        e.modelId.slice(0, 120),
        e.reviewedAt,
        e.expiresAt,
      );
    }
  });
}

export function deleteCleanupReviewCache(
  rt: SqliteStoreRuntime,
  sessionIds: Iterable<string>,
): void {
  const list = [...sessionIds].map((s) => s.trim()).filter(Boolean);
  if (list.length === 0) return;
  rt.withTx((db) => {
    db.prepare(
      "DELETE FROM cleanup_review_cache WHERE session_id IN (SELECT value FROM json_each(?))",
    ).run(JSON.stringify(list));
  });
}

export function createCleanupBatch(
  rt: SqliteStoreRuntime,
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
  const createdAt = batch.createdAt ?? Date.now();
  const modelId = (batch.modelId ?? "").slice(0, 120);
  const inputTokens = Math.max(0, Math.floor(batch.inputTokens ?? 0));
  const outputTokens = Math.max(0, Math.floor(batch.outputTokens ?? 0));
  const totalTokens = Math.max(0, Math.floor(batch.totalTokens ?? inputTokens + outputTokens));

  rt.withTx((db) => {
    db.prepare(`
      INSERT INTO cleanup_batches (
        id, source, archived_cnt, failed_cnt, model_id,
        input_tokens, output_tokens, total_tokens, created_at, restored_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
    `).run(
      batch.id,
      batch.source,
      Math.max(0, Math.floor(batch.archivedCount)),
      Math.max(0, Math.floor(batch.failedCount)),
      modelId,
      inputTokens,
      outputTokens,
      totalTokens,
      createdAt,
    );

    const insItem = db.prepare(`
      INSERT INTO cleanup_batch_items (
        batch_id, session_id, workspace_id, title_snapshot, matched_rules_json,
        model_verdict, model_reason, status, error_detail, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const item of items) {
      insItem.run(
        batch.id,
        item.sessionId,
        item.workspaceId,
        item.titleSnapshot.slice(0, 240),
        JSON.stringify(item.matchedRules ?? []),
        item.modelVerdict.slice(0, 32),
        item.modelReason.slice(0, 240),
        item.status,
        item.errorDetail.slice(0, 240),
        item.updatedAt || createdAt,
      );
    }
  });

  return {
    id: batch.id,
    source: batch.source,
    archivedCount: batch.archivedCount,
    failedCount: batch.failedCount,
    modelId,
    inputTokens,
    outputTokens,
    totalTokens,
    createdAt,
    restoredAt: null,
    items: items.map((i) => ({ ...i, batchId: batch.id })),
  };
}

function mapBatchItems(rows: Array<Record<string, unknown>>): CleanupBatchItemRecord[] {
  return rows.map((r) => {
    let matchedRules: string[] = [];
    try {
      const parsed = JSON.parse(String(r.matched_rules_json ?? "[]"));
      if (Array.isArray(parsed)) matchedRules = parsed.map((x) => String(x));
    } catch {
      matchedRules = [];
    }
    const statusRaw = String(r.status ?? "applied");
    const status: CleanupBatchItemRecord["status"] =
      statusRaw === "restored" ? "restored" : statusRaw === "failed" ? "failed" : "applied";
    return {
      batchId: String(r.batch_id),
      sessionId: String(r.session_id),
      workspaceId: String(r.workspace_id ?? ""),
      titleSnapshot: String(r.title_snapshot ?? ""),
      matchedRules,
      modelVerdict: String(r.model_verdict ?? ""),
      modelReason: String(r.model_reason ?? ""),
      status,
      errorDetail: String(r.error_detail ?? ""),
      updatedAt: Number(r.updated_at ?? 0),
    };
  });
}

export function getCleanupBatch(
  rt: SqliteStoreRuntime,
  batchId: string,
): CleanupBatchRecord | null {
  const id = batchId.trim();
  if (!id) return null;
  const db = rt.getDb();
  const row = db
    .prepare("SELECT * FROM cleanup_batches WHERE id = ?")
    .get(id) as Record<string, unknown> | undefined;
  if (!row) return null;
  const itemRows = db
    .prepare("SELECT * FROM cleanup_batch_items WHERE batch_id = ? ORDER BY updated_at DESC, session_id ASC")
    .all(id) as Array<Record<string, unknown>>;
  const srcRaw = String(row.source ?? "auto");
  const source: CleanupBatchSource =
    srcRaw === "manual" ? "manual" : srcRaw === "dry_run_apply" ? "dry_run_apply" : "auto";
  return {
    id: String(row.id),
    source,
    archivedCount: Number(row.archived_cnt ?? 0),
    failedCount: Number(row.failed_cnt ?? 0),
    modelId: String(row.model_id ?? ""),
    inputTokens: Number(row.input_tokens ?? 0),
    outputTokens: Number(row.output_tokens ?? 0),
    totalTokens: Number(row.total_tokens ?? 0),
    createdAt: Number(row.created_at ?? 0),
    restoredAt: row.restored_at == null ? null : Number(row.restored_at),
    items: mapBatchItems(itemRows),
  };
}

export function listCleanupBatches(
  rt: SqliteStoreRuntime,
  limit = 30,
): CleanupBatchRecord[] {
  const safeLimit = clampInt(limit, 1, 100, 30);
  const db = rt.getDb();
  const batchRows = db
    .prepare("SELECT * FROM cleanup_batches ORDER BY created_at DESC LIMIT ?")
    .all(safeLimit) as Array<Record<string, unknown>>;
  if (batchRows.length === 0) return [];

  const ids = batchRows.map((b) => String(b.id));
  const allItems = db
    .prepare(`
      SELECT * FROM cleanup_batch_items
      WHERE batch_id IN (SELECT value FROM json_each(?))
      ORDER BY updated_at DESC, session_id ASC
    `)
    .all(JSON.stringify(ids)) as Array<Record<string, unknown>>;

  const itemsByBatch = new Map<string, CleanupBatchItemRecord[]>();
  for (const item of mapBatchItems(allItems)) {
    const arr = itemsByBatch.get(item.batchId) ?? [];
    arr.push(item);
    itemsByBatch.set(item.batchId, arr);
  }

  return batchRows.map((row) => {
    const id = String(row.id);
    const srcRaw = String(row.source ?? "auto");
    const source: CleanupBatchSource =
      srcRaw === "manual" ? "manual" : srcRaw === "dry_run_apply" ? "dry_run_apply" : "auto";
    return {
      id,
      source,
      archivedCount: Number(row.archived_cnt ?? 0),
      failedCount: Number(row.failed_cnt ?? 0),
      modelId: String(row.model_id ?? ""),
      inputTokens: Number(row.input_tokens ?? 0),
      outputTokens: Number(row.output_tokens ?? 0),
      totalTokens: Number(row.total_tokens ?? 0),
      createdAt: Number(row.created_at ?? 0),
      restoredAt: row.restored_at == null ? null : Number(row.restored_at),
      items: itemsByBatch.get(id) ?? [],
    };
  });
}

export function markCleanupItemsRestored(
  rt: SqliteStoreRuntime,
  params: { batchId?: string; sessionIds: string[] },
): number {
  const sids = [...new Set(params.sessionIds.map((s) => s.trim()).filter(Boolean))];
  if (sids.length === 0) return 0;
  const now = Date.now();
  let updated = 0;

  rt.withTx((db) => {
    const touchedBatches = new Set<string>();
    if (params.batchId) {
      const bid = params.batchId.trim();
      const info = db
        .prepare(`
          UPDATE cleanup_batch_items
          SET status = 'restored', updated_at = ?
          WHERE batch_id = ?
            AND status = 'applied'
            AND session_id IN (SELECT value FROM json_each(?))
        `)
        .run(now, bid, JSON.stringify(sids));
      updated = Number(info.changes ?? 0);
      if (bid) touchedBatches.add(bid);
    } else {
      const rows = db
        .prepare(`
          SELECT DISTINCT batch_id FROM cleanup_batch_items
          WHERE status = 'applied'
            AND session_id IN (SELECT value FROM json_each(?))
        `)
        .all(JSON.stringify(sids)) as Array<{ batch_id: string }>;
      for (const r of rows) touchedBatches.add(r.batch_id);
      const info = db
        .prepare(`
          UPDATE cleanup_batch_items
          SET status = 'restored', updated_at = ?
          WHERE status = 'applied'
            AND session_id IN (SELECT value FROM json_each(?))
        `)
        .run(now, JSON.stringify(sids));
      updated = Number(info.changes ?? 0);
    }

    const checkRemaining = db.prepare(
      "SELECT COUNT(*) AS c FROM cleanup_batch_items WHERE batch_id = ? AND status = 'applied'",
    );
    const markBatchRestored = db.prepare(
      "UPDATE cleanup_batches SET restored_at = ? WHERE id = ? AND restored_at IS NULL",
    );
    for (const bid of touchedBatches) {
      const rem = checkRemaining.get(bid) as { c: number } | undefined;
      if ((rem?.c ?? 0) === 0) {
        markBatchRestored.run(now, bid);
      }
    }
  });

  return updated;
}

/**
 * 一次性只读聚合全量未归档、未删除、未 Opt-Out 会话的清理判定所需图谱/摘要事实。
 */
export function collectCleanupSessionFacts(
  rt: SqliteStoreRuntime,
  opts?: { workspaceId?: string },
): CleanupSessionFact[] {
  const db = rt.getDb();
  const wsFilter = opts?.workspaceId?.trim() ?? "";

  const sessionRows = db
    .prepare(`
      SELECT
        gs.session_id,
        gs.workspace_id,
        gs.cwd,
        gs.origin,
        gs.updated_at,
        COALESCE(ss.title, gs.session_id) AS title,
        COALESCE(ss.summary, '') AS rule_summary,
        COALESCE(ss.decision, '') AS rule_decision,
        COALESCE(ss.files_json, '[]') AS files_json,
        COALESCE(ss.captured_through_seq, 0) AS captured_through_seq,
        COALESCE(ss.user_turns, -1) AS user_turns,
        COALESCE(ss.assistant_turns, -1) AS assistant_turns,
        COALESCE(ss.event_count, -1) AS event_count,
        COALESCE(lc.summary, '') AS llm_summary,
        COALESCE(lc.decision, '') AS llm_decision,
        CASE WHEN cd.session_id IS NOT NULL THEN 1 ELSE 0 END AS dismissed
      FROM graph_sessions gs
      LEFT JOIN session_summaries ss ON ss.session_id = gs.session_id
      LEFT JOIN llm_summary_cache lc ON lc.session_id = gs.session_id
      LEFT JOIN cleanup_dismissals cd ON cd.session_id = gs.session_id
      WHERE gs.deleted = 0
        AND gs.archived = 0
        AND gs.opt_out = 0
        AND (:ws = '' OR gs.workspace_id = :ws)
      ORDER BY gs.updated_at ASC
    `)
    .all({ ws: wsFilter }) as Array<Record<string, unknown>>;

  if (sessionRows.length === 0) return [];

  // 1. 业务实体 Tag & manual/pinned 标记
  const tagRows = db
    .prepare(`
      SELECT
        e.src_id AS session_id,
        ent.id AS entity_id,
        ent.canonical_name,
        ent.kind,
        e.provenance,
        e.pinned
      FROM edges e
      JOIN entities ent ON ent.id = e.dst_id
      WHERE e.src_type = 'session'
        AND e.dst_type = 'entity'
        AND e.suppressed = 0
        AND ent.status = 'active'
        AND ent.kind <> 'external_session'
    `)
    .all() as Array<Record<string, unknown>>;

  const tagsBySid = new Map<
    string,
    Array<{ entityId: string; name: string; kind: string; manual: boolean; pinned: boolean }>
  >();
  const manualOrPinnedSids = new Set<string>();

  for (const r of tagRows) {
    const sid = String(r.session_id);
    const manual = r.provenance === "manual";
    const pinned = Number(r.pinned) === 1;
    if (manual || pinned) manualOrPinnedSids.add(sid);
    const list = tagsBySid.get(sid) ?? [];
    list.push({
      entityId: String(r.entity_id),
      name: String(r.canonical_name),
      kind: String(r.kind),
      manual,
      pinned,
    });
    tagsBySid.set(sid, list);
  }

  // 也检查任意非实体边上的 manual / pinned（如用户手动置顶的两会话谱系/关系边）
  const extraManualRows = db
    .prepare(`
      SELECT DISTINCT src_id AS sid FROM edges
      WHERE src_type = 'session' AND suppressed = 0 AND (provenance = 'manual' OR pinned = 1)
      UNION
      SELECT DISTINCT dst_id AS sid FROM edges
      WHERE dst_type = 'session' AND suppressed = 0 AND (provenance = 'manual' OR pinned = 1)
    `)
    .all() as Array<{ sid: string }>;
  for (const r of extraManualRows) manualOrPinnedSids.add(r.sid);

  // 2. 存在未归档、未删除子会话（fork / rewind / subagent / side）的父会话集合
  const parentRows = db
    .prepare(`
      SELECT DISTINCT e.dst_id AS parent_id
      FROM edges e
      JOIN graph_sessions child ON child.session_id = e.src_id
      WHERE e.src_type = 'session'
        AND e.dst_type = 'session'
        AND e.suppressed = 0
        AND e.relation IN ('forked_from', 'rewound_from', 'subagent_of', 'side_of')
        AND child.deleted = 0
        AND child.archived = 0
    `)
    .all() as Array<{ parent_id: string }>;
  const activeParentSids = new Set(parentRows.map((r) => r.parent_id));

  // 3. 被其他未归档会话通过 @session 引用的会话集合（relation = 'references_session'）
  const refRows = db
    .prepare(`
      SELECT DISTINCT e.dst_id AS target_id
      FROM edges e
      JOIN graph_sessions referrer ON referrer.session_id = e.src_id
      WHERE e.src_type = 'session'
        AND e.dst_type = 'session'
        AND e.suppressed = 0
        AND e.relation = 'references_session'
        AND referrer.deleted = 0
        AND referrer.archived = 0
        AND referrer.opt_out = 0
        AND e.src_id <> e.dst_id
    `)
    .all() as Array<{ target_id: string }>;
  const referencedSids = new Set(refRows.map((r) => r.target_id));

  // 4. Conch 路由与通知边状态
  const conchRows = db
    .prepare(`
      SELECT
        src_id AS session_id,
        relation,
        valid_to,
        source_gone
      FROM edges
      WHERE src_type = 'session'
        AND suppressed = 0
        AND (provenance = 'conch' OR relation IN ('conch_route', 'conch_subscription', 'conch_notified', 'conch_outbound', 'conch_targeted', 'relayed_to'))
    `)
    .all() as Array<Record<string, unknown>>;

  const activeConchRouteSids = new Set<string>();
  const anyConchSids = new Set<string>();
  const openConchSids = new Set<string>();
  for (const r of conchRows) {
    const sid = String(r.session_id);
    const rel = String(r.relation);
    const validTo = r.valid_to;
    const sourceGone = Number(r.source_gone) === 1;
    anyConchSids.add(sid);
    if (rel === "conch_route" && validTo == null && !sourceGone) {
      activeConchRouteSids.add(sid);
      openConchSids.add(sid);
    } else if (rel === "conch_subscription" && validTo == null && !sourceGone) {
      openConchSids.add(sid);
    }
  }

  return sessionRows.map((r) => {
    const sid = String(r.session_id);
    const llmSummary = String(r.llm_summary ?? "").trim();
    const llmDecision = String(r.llm_decision ?? "").trim();
    const ruleSummary = String(r.rule_summary ?? "").trim();
    const ruleDecision = String(r.rule_decision ?? "").trim();
    let files: string[] = [];
    try {
      const parsed = JSON.parse(String(r.files_json ?? "[]"));
      if (Array.isArray(parsed)) files = parsed.map((x) => String(x)).filter(Boolean);
    } catch {
      files = [];
    }
    const hasAnyConch = anyConchSids.has(sid);
    return {
      sessionId: sid,
      workspaceId: String(r.workspace_id ?? ""),
      cwd: String(r.cwd ?? ""),
      origin: String(r.origin ?? "root"),
      updatedAt: Number(r.updated_at ?? 0),
      title: String(r.title ?? sid),
      summary: llmSummary || ruleSummary,
      decision: llmDecision || ruleDecision,
      hasLlmSummary: llmSummary.length > 0,
      llmDecision,
      files,
      capturedThroughSeq: Number(r.captured_through_seq ?? 0),
      userTurns: Number(r.user_turns ?? -1),
      assistantTurns: Number(r.assistant_turns ?? -1),
      eventCount: Number(r.event_count ?? -1),
      tags: tagsBySid.get(sid) ?? [],
      hasManualOrPinnedCuration: manualOrPinnedSids.has(sid),
      hasActiveLineageChild: activeParentSids.has(sid),
      hasActiveConchRoute: activeConchRouteSids.has(sid),
      hasAnyConchEdge: hasAnyConch,
      allConchEnded: hasAnyConch && !openConchSids.has(sid),
      referencedByActiveSession: referencedSids.has(sid),
      dismissed: Number(r.dismissed) === 1,
    };
  });
}
