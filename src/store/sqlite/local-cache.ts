import { normalizeWorkspacePath } from "../../shared/event-text.js";
import { clampInt } from "../../shared/rpc-protocol.js";
import type {
  LlmSummaryCacheEntry,
  LocalTextHit,
  SessionMetaRecord,
  SessionSummaryRecord,
  SessionSyncSnapshotRow,
  SqliteStoreRuntime,
} from "./types.js";

/**
 * 本地索引缓存与中文小语料检索模块（对应未来外接自定义图库时的 LocalIndexCache 端口边界）：
 * 负责会话元数据快照、摘要缓存、FTS5 trigram 检索、LLM 摘要缓存、opt-out 数据清理与同步游标。
 */

export function getSessionMeta(rt: SqliteStoreRuntime, sessionId: string): SessionMetaRecord | null {
  const sid = sessionId.trim();
  if (!sid) return null;
  const row = rt
    .getDb()
    .prepare(
      "SELECT session_id, workspace_id, cwd, origin, archived, deleted, opt_out, updated_at FROM graph_sessions WHERE session_id = ?",
    )
    .get(sid) as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    sessionId: String(row.session_id),
    workspaceId: String(row.workspace_id ?? ""),
    cwd: String(row.cwd ?? ""),
    origin: String(row.origin ?? "root"),
    archived: Number(row.archived) === 1,
    deleted: Number(row.deleted) === 1,
    optOut: Number(row.opt_out) === 1,
    updatedAt: Number(row.updated_at ?? 0),
  };
}

export function getSessionMetaBatch(
  rt: SqliteStoreRuntime,
  sessionIds: string[],
): Record<string, SessionMetaRecord> {
  const out: Record<string, SessionMetaRecord> = {};
  if (sessionIds.length === 0) return out;
  const rows = rt
    .getDb()
    .prepare(`
      SELECT session_id, workspace_id, cwd, origin, archived, deleted, opt_out, updated_at
      FROM graph_sessions
      WHERE session_id IN (SELECT value FROM json_each(?))
    `)
    .all(JSON.stringify(sessionIds)) as Array<Record<string, unknown>>;
  for (const r of rows) {
    const sid = String(r.session_id);
    out[sid] = {
      sessionId: sid,
      workspaceId: String(r.workspace_id ?? ""),
      cwd: String(r.cwd ?? ""),
      origin: String(r.origin ?? "root"),
      archived: Number(r.archived) === 1,
      deleted: Number(r.deleted) === 1,
      optOut: Number(r.opt_out) === 1,
      updatedAt: Number(r.updated_at ?? 0),
    };
  }
  return out;
}

export function getAllSessionSyncSnapshots(
  rt: SqliteStoreRuntime,
): Map<string, SessionSyncSnapshotRow> {
  const rows = rt
    .getDb()
    .prepare(`
      SELECT
        gs.session_id,
        gs.workspace_id,
        gs.archived,
        gs.deleted,
        gs.opt_out,
        gs.updated_at,
        COALESCE(ss.title, '') AS title,
        COALESCE(ss.captured_through_seq, 0) AS captured_through_seq
      FROM graph_sessions gs
      LEFT JOIN session_summaries ss ON ss.session_id = gs.session_id
    `)
    .all() as Array<Record<string, unknown>>;
  const map = new Map<string, SessionSyncSnapshotRow>();
  for (const r of rows) {
    const sid = String(r.session_id);
    map.set(sid, {
      sessionId: sid,
      workspaceId: String(r.workspace_id ?? ""),
      archived: Number(r.archived) === 1,
      deleted: Number(r.deleted) === 1,
      optOut: Number(r.opt_out) === 1,
      updatedAt: Number(r.updated_at ?? 0),
      title: String(r.title ?? ""),
      capturedThroughSeq: Number(r.captured_through_seq ?? 0),
    });
  }
  return map;
}

export function getExcludedSessionIds(rt: SqliteStoreRuntime): Set<string> {
  const rows = rt
    .getDb()
    .prepare("SELECT session_id FROM graph_sessions WHERE opt_out = 1 OR deleted = 1")
    .all() as Array<{ session_id: string }>;
  return new Set(rows.map((r) => r.session_id));
}

export function upsertSessionSummary(rt: SqliteStoreRuntime, rec: SessionSummaryRecord): void {
  rt.withTx((db) => {
    const now = Date.now();
    const tagsText = rec.tagsText ?? "";
    const filesJson = JSON.stringify(rec.files ?? []);
    const seq = rec.capturedThroughSeq ?? 0;
    const userTurns = typeof rec.userTurns === "number" && Number.isFinite(rec.userTurns) ? Math.floor(rec.userTurns) : -1;
    const assistantTurns =
      typeof rec.assistantTurns === "number" && Number.isFinite(rec.assistantTurns)
        ? Math.floor(rec.assistantTurns)
        : -1;
    const eventCount =
      typeof rec.eventCount === "number" && Number.isFinite(rec.eventCount)
        ? Math.floor(rec.eventCount)
        : -1;

    // 若该会话已存在有效的 LLM 摘要缓存，始终保留 AI 摘要与结论不被新轮次规则片段覆盖（静候空闲 LLM 自动刷新）
    const cachedLlm = db
      .prepare("SELECT through_seq, summary, decision FROM llm_summary_cache WHERE session_id = ?")
      .get(rec.sessionId) as { through_seq: number; summary: string; decision: string } | undefined;
    const useCachedLlm = Boolean(cachedLlm && cachedLlm.summary.trim());
    const finalSummary = useCachedLlm ? cachedLlm!.summary : rec.summary;
    const finalDecision = useCachedLlm ? cachedLlm!.decision : rec.decision;

    db.prepare(`
      INSERT INTO session_summaries (
        session_id, workspace_id, title, summary, decision, tags_text,
        files_json, captured_through_seq, user_turns, assistant_turns, event_count,
        updated_at, indexed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        workspace_id = excluded.workspace_id,
        title = excluded.title,
        summary = excluded.summary,
        decision = excluded.decision,
        tags_text = excluded.tags_text,
        files_json = excluded.files_json,
        captured_through_seq = MAX(session_summaries.captured_through_seq, excluded.captured_through_seq),
        user_turns = CASE WHEN excluded.user_turns >= 0 THEN excluded.user_turns ELSE session_summaries.user_turns END,
        assistant_turns = CASE WHEN excluded.assistant_turns >= 0 THEN excluded.assistant_turns ELSE session_summaries.assistant_turns END,
        event_count = CASE WHEN excluded.event_count >= 0 THEN excluded.event_count ELSE session_summaries.event_count END,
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
      userTurns,
      assistantTurns,
      eventCount,
      rec.updatedAt,
      rec.indexedAt ?? now,
    );

    db.prepare("DELETE FROM fts_summary_trigram WHERE session_id = ?").run(rec.sessionId);
    db.prepare(`
      INSERT INTO fts_summary_trigram (session_id, title, summary, decision, tags_text)
      VALUES (?, ?, ?, ?, ?)
    `).run(rec.sessionId, rec.title, finalSummary, finalDecision, tagsText);
  });
}

export function getLlmSummaryCache(
  rt: SqliteStoreRuntime,
  sessionIds: string[],
): Record<string, LlmSummaryCacheEntry> {
  const out: Record<string, LlmSummaryCacheEntry> = {};
  if (sessionIds.length === 0) return out;
  const rows = rt
    .getDb()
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

export function saveLlmSummaryCache(rt: SqliteStoreRuntime, entry: LlmSummaryCacheEntry): void {
  rt.withTx((db) => {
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

export function countLlmSummaries(rt: SqliteStoreRuntime): number {
  const row = rt
    .getDb()
    .prepare(`
      SELECT COUNT(*) AS c
      FROM llm_summary_cache lc
      JOIN graph_sessions gs ON gs.session_id = lc.session_id
      WHERE lc.summary <> ''
        AND gs.deleted = 0
        AND gs.archived = 0
        AND gs.opt_out = 0
        AND gs.origin <> 'subagent'
    `)
    .get() as { c: number } | undefined;
  return row?.c ?? 0;
}

export function countEligibleSessionsForLlmSummary(rt: SqliteStoreRuntime): number {
  const row = rt
    .getDb()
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

export function listRecentSessionIdsForLlmSummary(
  rt: SqliteStoreRuntime,
  limit = 15,
  minIdleMs = 0,
): string[] {
  const cutoff = minIdleMs > 0 ? Date.now() - minIdleMs : Number.MAX_SAFE_INTEGER;
  const rows = rt
    .getDb()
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

export function getSessionSummaries(
  rt: SqliteStoreRuntime,
  sessionIds: string[],
): Record<string, SessionSummaryRecord> {
  const out: Record<string, SessionSummaryRecord> = {};
  if (sessionIds.length === 0) return out;
  const rows = rt
    .getDb()
    .prepare(`
      SELECT
        ss.*,
        CASE WHEN lc.session_id IS NOT NULL AND lc.summary <> '' THEN lc.summary ELSE ss.summary END AS effective_summary,
        CASE WHEN lc.session_id IS NOT NULL AND lc.summary <> '' THEN lc.decision ELSE ss.decision END AS effective_decision,
        COALESCE(gs.archived, 0) AS archived,
        CASE WHEN lc.session_id IS NOT NULL AND lc.summary <> '' THEN 'llm' ELSE 'rule' END AS summary_source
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
      summary: String(r.effective_summary ?? r.summary),
      decision: String(r.effective_decision ?? r.decision),
      tagsText: String(r.tags_text),
      files: JSON.parse(String(r.files_json ?? "[]")),
      capturedThroughSeq: Number(r.captured_through_seq),
      userTurns: Number(r.user_turns ?? -1),
      assistantTurns: Number(r.assistant_turns ?? -1),
      eventCount: Number(r.event_count ?? -1),
      updatedAt: Number(r.updated_at),
      indexedAt: Number(r.indexed_at),
      summarySource: r.summary_source === "llm" ? "llm" : "rule",
      archived: Number(r.archived) === 1,
    };
  }
  return out;
}

function mapSummaryRow(
  r: Record<string, unknown>,
  matchSource: LocalTextHit["matchSource"],
): LocalTextHit {
  return {
    sessionId: String(r.session_id),
    workspaceId: String(r.workspace_id),
    archived: Number(r.archived) === 1,
    title: String(r.title),
    summary: String(r.summary),
    decision: String(r.decision),
    tagsText: String(r.tags_text),
    files: JSON.parse(String(r.files_json ?? "[]")),
    updatedAt: Number(r.updated_at),
    matchSource,
  };
}

export function searchLocalSummaries(
  rt: SqliteStoreRuntime,
  params: {
    query: string;
    workspaceId?: string;
    tagFilter?: string;
    agentFilter?: string;
    includeArchived?: boolean;
    limit?: number;
  },
): LocalTextHit[] {
  const db = rt.getDb();
  const q = params.query.trim();
  const limit = clampInt(params.limit, 1, 200, 30);
  const includeArch = params.includeArchived ? 1 : 0;
  const ws = params.workspaceId ?? "";
  const tagNorm =
    params.tagFilter && params.tagFilter !== "all" ? params.tagFilter.trim().toLowerCase() : "";
  const agentNorm =
    params.agentFilter && params.agentFilter !== "all" ? params.agentFilter.trim().toLowerCase() : "";

  const extraFilterSql = `
    AND (:tagNorm = '' OR EXISTS (
      SELECT 1 FROM edges et
      JOIN entities ent ON ent.id = et.dst_id
      WHERE et.src_type = 'session' AND et.src_id = gs.session_id
        AND et.dst_type = 'entity' AND et.suppressed = 0
        AND ent.status = 'active' AND ent.kind <> 'external_session'
        AND LOWER(ent.canonical_name) = :tagNorm
    ))
    AND (:agentNorm = '' OR EXISTS (
      SELECT 1 FROM edges ea
      JOIN entities ent ON ent.id = ea.dst_id
      WHERE ea.src_type = 'session' AND ea.src_id = gs.session_id
        AND ea.dst_type = 'entity' AND ea.suppressed = 0
        AND ent.status = 'active' AND ent.kind = 'external_session'
        AND LOWER(COALESCE(json_extract(ent.metadata_json, '$.agent'), '')) = :agentNorm
    ))
  `;

  if (!q) {
    const recent = db
      .prepare(`
        SELECT ss.*, COALESCE(gs.archived, 0) AS archived
        FROM session_summaries ss
        JOIN graph_sessions gs ON gs.session_id = ss.session_id
        WHERE gs.deleted = 0 AND gs.opt_out = 0
          AND (:includeArch = 1 OR gs.archived = 0)
          AND (:ws = '' OR gs.workspace_id = :ws)
          ${extraFilterSql}
        ORDER BY gs.updated_at DESC
        LIMIT :limit
      `)
      .all({ includeArch, ws, tagNorm, agentNorm, limit }) as Array<Record<string, unknown>>;
    return recent.map((r) => mapSummaryRow(r, "like"));
  }

  const tokens = q
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(0, 6);
  const allTokensTrigramEligible =
    tokens.length > 0 && tokens.every((t) => Array.from(t).length >= 3);

  const results: LocalTextHit[] = [];
  const seenIds = new Set<string>();

  if (allTokensTrigramEligible) {
    const ftsExpr = tokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(" AND ");
    try {
      const triRows = db
        .prepare(`
          SELECT ss.*, COALESCE(gs.archived, 0) AS archived
          FROM fts_summary_trigram f
          JOIN session_summaries ss ON ss.session_id = f.session_id
          JOIN graph_sessions gs ON gs.session_id = ss.session_id
          WHERE fts_summary_trigram MATCH :ftsExpr
            AND gs.deleted = 0 AND gs.opt_out = 0
            AND (:includeArch = 1 OR gs.archived = 0)
            AND (:ws = '' OR gs.workspace_id = :ws)
            ${extraFilterSql}
          ORDER BY bm25(fts_summary_trigram), gs.updated_at DESC
          LIMIT :limit
        `)
        .all({ ftsExpr, includeArch, ws, tagNorm, agentNorm, limit }) as Array<
        Record<string, unknown>
      >;
      for (const r of triRows) {
        const hit = mapSummaryRow(r, "trigram");
        if (!seenIds.has(hit.sessionId)) {
          seenIds.add(hit.sessionId);
          results.push(hit);
        }
      }
    } catch {
      // Fall through to instr matching if trigram query syntax cannot parse
    }
  }

  if (results.length < limit) {
    const remaining = limit - results.length;
    const lowerTokens = tokens.map((t) => t.toLowerCase());
    const bindParams: Record<string, string | number> = {
      includeArch,
      ws,
      tagNorm,
      agentNorm,
      limit: remaining,
      q0: lowerTokens[0] ?? q.toLowerCase(),
    };
    const tokenClauses = lowerTokens.map((tok, idx) => {
      const key = `t${idx}`;
      bindParams[key] = tok;
      return `(
        instr(lower(ss.title), :${key}) > 0
        OR instr(lower(ss.summary), :${key}) > 0
        OR instr(lower(ss.decision), :${key}) > 0
        OR instr(lower(ss.tags_text), :${key}) > 0
        OR instr(lower(ss.files_json), :${key}) > 0
      )`;
    });
    const excludeClause =
      seenIds.size > 0
        ? "AND ss.session_id NOT IN (SELECT value FROM json_each(:excludeJson))"
        : "";
    if (seenIds.size > 0) {
      bindParams.excludeJson = JSON.stringify([...seenIds]);
    }

    const likeRows = db
      .prepare(`
        SELECT ss.*, COALESCE(gs.archived, 0) AS archived
        FROM session_summaries ss
        JOIN graph_sessions gs ON gs.session_id = ss.session_id
        WHERE gs.deleted = 0 AND gs.opt_out = 0
          AND (:includeArch = 1 OR gs.archived = 0)
          AND (:ws = '' OR gs.workspace_id = :ws)
          ${extraFilterSql}
          ${excludeClause}
          AND (${tokenClauses.join(" AND ")})
        ORDER BY
          CASE WHEN instr(lower(ss.title), :q0) > 0 THEN 0 ELSE 1 END,
          gs.updated_at DESC
        LIMIT :limit
      `)
      .all(bindParams) as Array<Record<string, unknown>>;

    for (const r of likeRows) {
      const hit = mapSummaryRow(r, "like");
      if (!seenIds.has(hit.sessionId)) {
        seenIds.add(hit.sessionId);
        results.push(hit);
      }
    }
  }

  return results;
}

export function purgeWorkspaceData(rt: SqliteStoreRuntime, workspaceId: string): void {
  const normWs = normalizeWorkspacePath(workspaceId);
  if (!normWs) return;
  const normLower = normWs.toLowerCase();
  const isWinDrive = /^[a-z]:(?:\/|$)/.test(normLower);
  const matchClause = isWinDrive
    ? "LOWER(rtrim(replace(workspace_id, '\\', '/'), '/')) = ? OR (cwd <> '' AND LOWER(rtrim(replace(cwd, '\\', '/'), '/')) = ?)"
    : "rtrim(replace(workspace_id, '\\', '/'), '/') = ? OR (cwd <> '' AND rtrim(replace(cwd, '\\', '/'), '/') = ?)";
  const matchVal = isWinDrive ? normLower : normWs;
  rt.withTx((db) => {
    db.prepare(`
      UPDATE graph_sessions SET opt_out = 1
      WHERE ${matchClause}
    `).run(matchVal, matchVal);
    const ids = db
      .prepare(`
        SELECT session_id FROM graph_sessions
        WHERE ${matchClause}
      `)
      .all(matchVal, matchVal) as Array<{ session_id: string }>;
    const delSum = db.prepare("DELETE FROM session_summaries WHERE session_id = ?");
    const delFts = db.prepare("DELETE FROM fts_summary_trigram WHERE session_id = ?");
    const delLlm = db.prepare("DELETE FROM llm_summary_cache WHERE session_id = ?");
    const delReview = db.prepare("DELETE FROM cleanup_review_cache WHERE session_id = ?");
    const delEdges = db.prepare(
      "DELETE FROM edges WHERE (src_type = 'session' AND src_id = ?) OR (dst_type = 'session' AND dst_id = ?)",
    );
    for (const { session_id } of ids) {
      delSum.run(session_id);
      delFts.run(session_id);
      delLlm.run(session_id);
      delReview.run(session_id);
      delEdges.run(session_id, session_id);
    }
    rt.recomputeEntityWsStatsInTx(db);
  });
}

export function setSyncState(
  rt: SqliteStoreRuntime,
  sourceName: string,
  cursor: Record<string, unknown>,
  schemaOk: boolean,
  detail = "",
): void {
  rt.getDb()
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

export function getSyncState(
  rt: SqliteStoreRuntime,
  sourceName: string,
): {
  cursor: Record<string, unknown>;
  schemaOk: boolean;
  detail: string;
  lastSyncedAt: number;
} | null {
  const row = rt
    .getDb()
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
