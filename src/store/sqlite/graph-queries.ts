import { clampInt } from "../../shared/rpc-protocol.js";
import {
  DEFAULT_HUB_POLICY,
  type EntityKind,
  type EntitySummary,
  type GraphEdge,
  type GraphReason,
  type KindFamily,
  type Provenance,
  type SubgraphNodeHit,
  type SubgraphQuery,
  type SubgraphResult,
} from "../graph-store.js";
import type { SessionMetaRecord, SessionSummaryRecord, SqliteStoreRuntime } from "./types.js";

export async function getSessionEntities(
  rt: SqliteStoreRuntime,
  sessionIds: string[],
  opts?: { limitPerSession?: number },
): Promise<Record<string, EntitySummary[]>> {
  const out: Record<string, EntitySummary[]> = {};
  if (sessionIds.length === 0) return out;
  const db = rt.getDb();
  const limit = clampInt(opts?.limitPerSession, 1, 50, 10);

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
        AND gs.deleted = 0
        AND gs.opt_out = 0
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

  const seenPerSession = new Map<string, Set<string>>();
  for (const r of rows) {
    const list = (out[r.session_id] ??= []);
    if (list.length >= limit) continue;
    let seen = seenPerSession.get(r.session_id);
    if (!seen) {
      seen = new Set<string>();
      seenPerSession.set(r.session_id, seen);
    }
    if (seen.has(r.id)) continue;
    seen.add(r.id);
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

export async function listWorkspaceTopEntities(
  rt: SqliteStoreRuntime,
  workspaceId: string | null,
  limit: number,
  kindFilter?: string,
  opts?: { customKeywords?: string[] },
): Promise<EntitySummary[]> {
  const db = rt.getDb();
  const kf = kindFilter && kindFilter !== "all" ? kindFilter : "";
  const customKwLower = (opts?.customKeywords ?? [])
    .map((k) => k.trim().toLowerCase())
    .filter(Boolean);
  const customKwJson = JSON.stringify(customKwLower);
  const rows = workspaceId
    ? (db
        .prepare(`
          SELECT
            ent.id,
            ent.kind_family,
            ent.kind,
            ent.canonical_name,
            ent.scope_key,
            ent.metadata_json,
            st.session_cnt,
            CASE
              WHEN ent.provenance = 'manual'
                OR json_extract(ent.metadata_json, '$.customKeyword') = 1
                OR LOWER(ent.canonical_name) IN (SELECT value FROM json_each(:customKwJson))
                OR EXISTS (
                  SELECT 1 FROM edges em
                  JOIN graph_sessions gsm ON gsm.session_id = em.src_id
                  WHERE em.dst_type = 'entity' AND em.dst_id = ent.id
                    AND em.src_type = 'session' AND em.provenance = 'manual' AND em.suppressed = 0
                    AND gsm.workspace_id = :wsId AND gsm.deleted = 0 AND gsm.opt_out = 0 AND gsm.archived = 0
                )
              THEN 1 ELSE 0
            END AS is_custom
          FROM entity_ws_stats st
          JOIN entities ent ON ent.id = st.entity_id
          WHERE st.workspace_id = :wsId
            AND ent.status = 'active'
            AND ent.kind <> 'external_session'
            AND (:kf = '' OR ent.kind = :kf)
          ORDER BY is_custom DESC, st.session_cnt DESC, ent.updated_at DESC
          LIMIT :limit
        `)
        .all({ wsId: workspaceId, kf, customKwJson, limit }) as Array<Record<string, unknown>>)
    : (db
        .prepare(`
          SELECT
            MIN(ent.id) AS id,
            MIN(ent.kind_family) AS kind_family,
            MIN(ent.kind) AS kind,
            ent.canonical_name,
            '' AS scope_key,
            MIN(ent.metadata_json) AS metadata_json,
            SUM(st.session_cnt) AS session_cnt,
            MAX(
              CASE
                WHEN ent.provenance = 'manual'
                  OR json_extract(ent.metadata_json, '$.customKeyword') = 1
                  OR LOWER(ent.canonical_name) IN (SELECT value FROM json_each(:customKwJson))
                  OR EXISTS (
                    SELECT 1 FROM edges em
                    JOIN graph_sessions gsm ON gsm.session_id = em.src_id
                    WHERE em.dst_type = 'entity' AND em.dst_id = ent.id
                      AND em.src_type = 'session' AND em.provenance = 'manual' AND em.suppressed = 0
                      AND gsm.deleted = 0 AND gsm.opt_out = 0 AND gsm.archived = 0
                  )
                THEN 1 ELSE 0
              END
            ) AS is_custom
          FROM entity_ws_stats st
          JOIN entities ent ON ent.id = st.entity_id
          WHERE ent.status = 'active'
            AND ent.kind <> 'external_session'
            AND (:kf = '' OR ent.kind = :kf)
          GROUP BY LOWER(ent.canonical_name)
          ORDER BY is_custom DESC, session_cnt DESC, MAX(ent.updated_at) DESC
          LIMIT :limit
        `)
        .all({ kf, customKwJson, limit }) as Array<Record<string, unknown>>);

  return rows.map((r) => ({
    id: String(r.id),
    kindFamily: r.kind_family as KindFamily,
    kind: r.kind as EntityKind,
    canonicalName: String(r.canonical_name),
    scopeKey: String(r.scope_key),
    sessionCount: Number(r.session_cnt),
    manual: Number(r.is_custom) === 1,
    metadata: JSON.parse(String(r.metadata_json ?? "{}")),
  }));
}

export async function querySubgraph(
  rt: SqliteStoreRuntime,
  query: SubgraphQuery,
): Promise<SubgraphResult> {
  const db = rt.getDb();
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
        gs.archived,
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
      GROUP BY h.sid, gs.workspace_id, gs.archived, gs.updated_at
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
    archived: number;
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
      archived: Number(r.archived) === 1,
      hop: r.hop,
      score: r.score,
      updatedAt: r.updated_at,
      reasons: query.includeReasons === false ? [] : parsedReasons,
    };
  });

  const allSessionIds = [...new Set([...query.seedSessionIds, ...nodes.map((n) => n.sessionId)])];
  const entityMap = await getSessionEntities(rt, allSessionIds, { limitPerSession: 10 });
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

export interface GraphOverviewResult {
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
    archived?: boolean;
    title: string;
    summary: string;
    decision: string;
    summarySource?: "llm" | "rule";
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
}

export async function queryGraphOverview(
  rt: SqliteStoreRuntime,
  params: {
    workspaceId?: string;
    agentFilter?: string;
    tagFilter?: string;
    kindFilter?: string;
    focusSessionId?: string;
    sessionIds?: string[];
    queryLabel?: string;
    includeArchived?: boolean;
    limit?: number;
  },
  deps: {
    getSessionSummaries: (sessionIds: string[]) => Record<string, SessionSummaryRecord>;
    getSessionMetaBatch: (sessionIds: string[]) => Record<string, SessionMetaRecord>;
  },
): Promise<GraphOverviewResult> {
  const db = rt.getDb();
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
    // 模式 S：搜索命中关系图（严格过滤 deleted=0 AND opt_out=0，防止通过搜索模式穿透隐私工作区）
    const allowedRows = db
      .prepare(`
        SELECT session_id FROM graph_sessions
        WHERE session_id IN (SELECT value FROM json_each(:idsJson))
          AND deleted = 0
          AND opt_out = 0
          AND (:includeArch = 1 OR archived = 0)
      `)
      .all({ idsJson: JSON.stringify(params.sessionIds), includeArch }) as Array<{ session_id: string }>;
    const allowedSet = new Set(allowedRows.map((r) => r.session_id));
    const filteredInputIds = params.sessionIds.filter((sid) => allowedSet.has(sid));
    totalAvailableSessions = filteredInputIds.length;
    const matchedIds = filteredInputIds.slice(0, limit);
    const searchHubId = "search:query";
    if (matchedIds.length > 0 && params.queryLabel?.trim()) {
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

    const entRows =
      matchedIds.length > 0
        ? (db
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
              JOIN graph_sessions gs ON gs.session_id = e.src_id
              JOIN entities ent ON ent.id = e.dst_id
              WHERE e.src_type = 'session'
                AND e.dst_type = 'entity'
                AND e.suppressed = 0
                AND ent.status = 'active'
                AND gs.deleted = 0
                AND gs.opt_out = 0
                AND e.src_id IN (SELECT value FROM json_each(?))
              ORDER BY e.pinned DESC, e.confidence DESC, e.updated_at DESC
            `)
            .all(JSON.stringify(matchedIds)) as Array<Record<string, unknown>>)
        : [];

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

    if (hubMap.has(searchHubId)) {
      for (const sid of matchedIds) {
        if (!linkedSids.has(sid) || hubMap.size === 1) {
          addLink(searchHubId, sid, "search_hit", "rule", 1.0);
        }
      }
      if (linkedSids.size === matchedIds.length && hubMap.size > 1) {
        hubMap.delete(searchHubId);
      }
    }
  } else if (agent && agent !== "all") {
    // 模式 A：按 Conch Agent 聚簇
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
    // 模式 B：按实体/标签聚簇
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
    // 模式 C：全局 / 工作区关系星图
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
  const sumMap = deps.getSessionSummaries(sidList);
  const metaMap = deps.getSessionMetaBatch(sidList);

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
    const m = metaMap[sid];
    return {
      sessionId: sid,
      workspaceId: s?.workspaceId ?? m?.workspaceId ?? "",
      archived: Boolean(m?.archived ?? s?.archived),
      title: s?.title ?? sid,
      summary: s?.summary ?? "",
      decision: s?.decision ?? "",
      summarySource: s?.summarySource ?? "rule",
      files: s?.files ?? [],
      updatedAt: s?.updatedAt ?? m?.updatedAt ?? 0,
    };
  });

    return {
      hubs: [...hubMap.values()],
      sessions,
      links,
      totalAvailableSessions: Math.max(sessions.length, totalAvailableSessions),
    };
}

export function getSessionLineage(
  rt: SqliteStoreRuntime,
  sessionId: string,
  limit = 5,
): Array<{
  sessionId: string;
  title: string;
  relation: string;
  direction: "parent" | "child";
  archived: boolean;
}> {
  const sid = sessionId.trim();
  if (!sid) return [];
  const db = rt.getDb();
  const safeLimit = clampInt(limit, 1, 10, 5);
  const rows = db
    .prepare(`
      SELECT
        CASE WHEN e.src_id = :sid THEN e.dst_id ELSE e.src_id END AS other_sid,
        e.relation,
        CASE WHEN e.src_id = :sid THEN 'parent' ELSE 'child' END AS direction,
        COALESCE(ss.title, CASE WHEN e.src_id = :sid THEN e.dst_id ELSE e.src_id END) AS title,
        COALESCE(gs.archived, 0) AS archived,
        gs.updated_at
      FROM edges e
      JOIN graph_sessions gs ON gs.session_id = (CASE WHEN e.src_id = :sid THEN e.dst_id ELSE e.src_id END)
      LEFT JOIN session_summaries ss ON ss.session_id = gs.session_id
      WHERE e.src_type = 'session'
        AND e.dst_type = 'session'
        AND e.suppressed = 0
        AND e.relation IN ('forked_from', 'subagent_of', 'side_of', 'rewound_from')
        AND (e.src_id = :sid OR e.dst_id = :sid)
        AND gs.deleted = 0
        AND gs.opt_out = 0
      ORDER BY CASE WHEN e.src_id = :sid THEN 0 ELSE 1 END, gs.updated_at DESC
      LIMIT :limit
    `)
    .all({ sid, limit: safeLimit }) as Array<Record<string, unknown>>;

  const seen = new Set<string>();
  const out: Array<{
    sessionId: string;
    title: string;
    relation: string;
    direction: "parent" | "child";
    archived: boolean;
  }> = [];
  for (const r of rows) {
    const otherSid = String(r.other_sid);
    if (!otherSid || otherSid === sid || seen.has(otherSid)) continue;
    seen.add(otherSid);
    out.push({
      sessionId: otherSid,
      title: String(r.title || otherSid),
      relation: String(r.relation),
      direction: r.direction === "parent" ? "parent" : "child",
      archived: Number(r.archived) === 1,
    });
  }
  return out;
}
