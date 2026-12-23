import type { EntitySummary } from "../store/graph-store.js";
import type { LocalTextHit, SqliteGraphStore } from "../store/sqlite-store.js";
import { normalizeAlias } from "./entity-resolver.js";

export interface NativeSessionSearchHit {
  sessionId: string;
  workspaceId?: string;
  title?: string;
  snippet?: string;
  updatedAt?: number;
}

export interface NativeSearchProvider {
  searchSessions(query: string, limit: number): Promise<NativeSessionSearchHit[]>;
}

export interface HybridSearchParams {
  query: string;
  workspaceId?: string;
  tagFilter?: string;
  agentFilter?: string;
  includeArchived?: boolean;
  limit?: number;
}

export interface HybridSearchHit {
  sessionId: string;
  workspaceId: string;
  title: string;
  summary: string;
  decision: string;
  tags: EntitySummary[];
  updatedAt: number;
  matchSources: Array<"like" | "trigram" | "native" | "alias">;
  snippet: string;
}

/**
 * 三路合并检索（v2.1 规范，解决原生 unicode61 搜 2 字中文如「缓存」返回 0 条的缺陷）：
 * 1) 插件私有小语料：<=2 字走 instr/LIKE，>=3 字走 trigram FTS5
 * 2) 原生 ctx.sessionQuery.searchSessions（兼容 SESSION_QUERY_SEARCH_DISABLED 降级）
 * 3) 实体别名精确命中 -> 直接召回关联会话
 */
export async function hybridSearchSessions(
  store: SqliteGraphStore,
  params: HybridSearchParams,
  nativeProvider?: NativeSearchProvider,
): Promise<{ hits: HybridSearchHit[]; nativeDegraded: boolean }> {
  const limit = params.limit ?? 30;
  const q = params.query.trim();
  const merged = new Map<string, HybridSearchHit>();

  // 路径 1：插件私有小语料（LIKE <=2 字 / trigram >=3 字）
  const localHits: LocalTextHit[] = store.searchLocalSummaries({
    query: q,
    workspaceId: params.workspaceId,
    includeArchived: params.includeArchived,
    limit,
  });

  for (const h of localHits) {
    merged.set(h.sessionId, {
      sessionId: h.sessionId,
      workspaceId: h.workspaceId,
      title: h.title,
      summary: h.summary,
      decision: h.decision,
      tags: [],
      updatedAt: h.updatedAt,
      matchSources: [h.matchSource],
      snippet: h.summary || h.decision || h.title,
    });
  }

  // 路径 2：实体别名精确命中 -> 召回关联会话
  if (q) {
    const scopeKey = params.workspaceId ?? "";
    const natNorm = normalizeAlias(q, "natural");
    const idNorm = normalizeAlias(q, "identifier");
    const matchedEntityIds = new Set<string>();
    const e1 = await store.resolveAlias(scopeKey, "natural", natNorm);
    const e2 = await store.resolveAlias(scopeKey, "identifier", idNorm);
    if (e1) matchedEntityIds.add(e1);
    if (e2) matchedEntityIds.add(e2);

    if (matchedEntityIds.size > 0) {
      const aliasMatchedSessions = await store.getSessionsByEntityIds([...matchedEntityIds], {
        workspaceId: params.workspaceId,
        includeArchived: params.includeArchived,
        limit,
      });
      const summaries = store.getSessionSummaries(aliasMatchedSessions);
      for (const sid of aliasMatchedSessions) {
        const sum = summaries[sid];
        if (!sum) continue;
        const existing = merged.get(sid);
        if (existing) {
          if (!existing.matchSources.includes("alias")) existing.matchSources.push("alias");
        } else {
          merged.set(sid, {
            sessionId: sid,
            workspaceId: sum.workspaceId,
            title: sum.title,
            summary: sum.summary,
            decision: sum.decision,
            tags: [],
            updatedAt: sum.updatedAt,
            matchSources: ["alias"],
            snippet: sum.summary || sum.decision || sum.title,
          });
        }
      }
    }
  }

  // 路径 3：原生 sessionQuery（英文/长 token 与历史正文，优雅降级 SEARCH_DISABLED）
  let nativeDegraded = false;
  if (q && nativeProvider) {
    try {
      const nativeHits = await nativeProvider.searchSessions(q, limit);
      const summaries = store.getSessionSummaries(nativeHits.map((n) => n.sessionId));
      for (const nh of nativeHits) {
        const sum = summaries[nh.sessionId];
        const wsId = nh.workspaceId ?? sum?.workspaceId ?? "";
        if (params.workspaceId && wsId && wsId !== params.workspaceId) continue;
        const existing = merged.get(nh.sessionId);
        if (existing) {
          if (!existing.matchSources.includes("native")) existing.matchSources.push("native");
          if (nh.snippet) existing.snippet = nh.snippet;
        } else {
          merged.set(nh.sessionId, {
            sessionId: nh.sessionId,
            workspaceId: wsId,
            title: nh.title ?? sum?.title ?? nh.sessionId,
            summary: sum?.summary ?? nh.snippet ?? "",
            decision: sum?.decision ?? "",
            tags: [],
            updatedAt: nh.updatedAt ?? sum?.updatedAt ?? 0,
            matchSources: ["native"],
            snippet: nh.snippet ?? sum?.summary ?? "",
          });
        }
      }
    } catch {
      nativeDegraded = true;
    }
  }

  // 回填每个命中会话的 Top 3 实体标签，并应用 tagFilter
  const allIds = [...merged.keys()];
  const entityMap = await store.getSessionEntities(allIds, { limitPerSession: 10 });
  let hits = [...merged.values()].map((h) => ({
    ...h,
    tags: (entityMap[h.sessionId] ?? []).filter((e) => e.kind !== "external_session").slice(0, 3),
  }));

  if (params.tagFilter && params.tagFilter !== "all") {
    const tfLower = params.tagFilter.toLowerCase();
    hits = hits.filter((h) =>
      (entityMap[h.sessionId] ?? []).some((e) => e.canonicalName.toLowerCase() === tfLower),
    );
  }

  if (params.agentFilter && params.agentFilter !== "all") {
    const afLower = params.agentFilter.toLowerCase();
    hits = hits.filter((h) =>
      (entityMap[h.sessionId] ?? []).some(
        (e) =>
          e.kind === "external_session" &&
          String(e.metadata?.agent ?? "").toLowerCase() === afLower,
      ),
    );
  }

  hits.sort((a, b) => {
    const scoreA = a.matchSources.length * 10 + (a.matchSources.includes("alias") ? 5 : 0);
    const scoreB = b.matchSources.length * 10 + (b.matchSources.includes("alias") ? 5 : 0);
    if (scoreA !== scoreB) return scoreB - scoreA;
    return b.updatedAt - a.updatedAt;
  });

  return { hits: hits.slice(0, limit), nativeDegraded };
}
