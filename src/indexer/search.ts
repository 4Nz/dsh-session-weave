import type { EntitySummary } from "../store/graph-store.js";
import type { LocalTextHit, SqliteGraphStore } from "../store/sqlite-store.js";
import { redactSensitiveTokens } from "../shared/event-text.js";
import { clampInt } from "../shared/rpc-protocol.js";
import { normalizeAlias } from "./entity-resolver.js";
import { isInternalBackgroundSession } from "./session-sync.js";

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
  archived?: boolean;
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
  opts?: { isOptOut?: (workspaceId: string, cwd?: string) => boolean },
): Promise<{ hits: HybridSearchHit[]; nativeDegraded: boolean }> {
  const limit = clampInt(params.limit, 1, 200, 30);
  const q = params.query.trim();
  const merged = new Map<string, HybridSearchHit>();
  const localRank = new Map<string, number>();

  // 路径 1：插件私有小语料（tagFilter / agentFilter 下推 SQL，多词 AND + trigram/instr + files_json）
  const localHits: LocalTextHit[] = store.searchLocalSummaries({
    query: q,
    workspaceId: params.workspaceId,
    tagFilter: params.tagFilter,
    agentFilter: params.agentFilter,
    includeArchived: params.includeArchived,
    limit,
  });

  localHits.forEach((h, idx) => {
    localRank.set(h.sessionId, idx);
    merged.set(h.sessionId, {
      sessionId: h.sessionId,
      workspaceId: h.workspaceId,
      archived: Boolean(h.archived),
      title: h.title,
      summary: h.summary,
      decision: h.decision,
      tags: [],
      updatedAt: h.updatedAt,
      matchSources: [h.matchSource],
      snippet: h.summary || h.decision || h.title,
    });
  });

  // 路径 2：实体别名精确命中 -> 召回关联会话（全局搜索支持跨工作区匹配 identifier/natural 别名）
  if (q) {
    const scopeKey = params.workspaceId ? params.workspaceId : null;
    const natNorm = normalizeAlias(q, "natural");
    const idNorm = normalizeAlias(q, "identifier");
    const matchedEntityIds = new Set<string>([
      ...store.resolveAliasesForSearch(scopeKey, "natural", natNorm),
      ...store.resolveAliasesForSearch(scopeKey, "identifier", idNorm),
    ]);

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
            archived: Boolean(sum.archived),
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

  // 路径 3：原生 sessionQuery（严守 opt-out / 归档 / 删除 / 工作区隔离与凭证脱敏）
  let nativeDegraded = false;
  if (q && nativeProvider) {
    try {
      const nativeHits = await nativeProvider.searchSessions(q, limit);
      const validIds = nativeHits.map((n) => n.sessionId.trim()).filter(Boolean);
      const summaries = store.getSessionSummaries(validIds);
      const metas = store.getSessionMetaBatch(validIds);
      for (const nh of nativeHits) {
        const sid = nh.sessionId.trim();
        if (!sid) continue;
        const meta = metas[sid];
        const sum = summaries[sid];
        const wsId = (nh.workspaceId || meta?.workspaceId || sum?.workspaceId || "").trim();
        const cwd = meta?.cwd || "";

        if (meta?.deleted || meta?.optOut) continue;
        if (opts?.isOptOut && ((wsId && opts.isOptOut(wsId, cwd)) || (cwd && opts.isOptOut(cwd)))) {
          continue;
        }
        if (!params.includeArchived && meta?.archived) continue;
        if (params.workspaceId && wsId !== params.workspaceId) continue;

        const cleanTitle = redactSensitiveTokens(nh.title ?? sum?.title ?? sid);
        if (isInternalBackgroundSession(sid, cleanTitle, wsId)) continue;
        const cleanSnippet = nh.snippet ? redactSensitiveTokens(nh.snippet) : undefined;

        const existing = merged.get(sid);
        if (existing) {
          if (!existing.matchSources.includes("native")) existing.matchSources.push("native");
          if (cleanSnippet) existing.snippet = cleanSnippet;
        } else {
          merged.set(sid, {
            sessionId: sid,
            workspaceId: wsId,
            archived: Boolean(meta?.archived ?? sum?.archived),
            title: cleanTitle,
            summary: sum?.summary ?? cleanSnippet ?? "",
            decision: sum?.decision ?? "",
            tags: [],
            updatedAt: nh.updatedAt ?? sum?.updatedAt ?? meta?.updatedAt ?? 0,
            matchSources: ["native"],
            snippet: cleanSnippet ?? sum?.summary ?? "",
          });
        }
      }
    } catch {
      nativeDegraded = true;
    }
  }

  // 回填每个命中会话的 Top 3 实体标签，并对路径 2/3 新增命中补齐 tagFilter/agentFilter 校验
  const allIds = [...merged.keys()];
  const entityMap = await store.getSessionEntities(allIds, { limitPerSession: 24 });
  let hits = [...merged.values()].map((h) => ({
    ...h,
    tags: (entityMap[h.sessionId] ?? []).filter((e) => e.kind !== "external_session").slice(0, 3),
  }));

  if (params.tagFilter && params.tagFilter !== "all") {
    const tfLower = params.tagFilter.toLowerCase();
    hits = hits.filter((h) =>
      (entityMap[h.sessionId] ?? []).some(
        (e) => e.kind !== "external_session" && e.canonicalName.toLowerCase() === tfLower,
      ),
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
    const rankA = localRank.get(a.sessionId) ?? Number.MAX_SAFE_INTEGER;
    const rankB = localRank.get(b.sessionId) ?? Number.MAX_SAFE_INTEGER;
    if (rankA !== rankB) return rankA - rankB;
    return b.updatedAt - a.updatedAt;
  });

  return { hits: hits.slice(0, limit), nativeDegraded };
}
