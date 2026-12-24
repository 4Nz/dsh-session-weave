import { hybridSearchSessions, type NativeSearchProvider } from "../indexer/search.js";
import { clampInt } from "../shared/rpc-protocol.js";
import type { SqliteGraphStore } from "../store/sqlite-store.js";
import type { DshToolRegistrationLike } from "./reference-context.js";
import type { WeaveSettingsStore } from "./settings-store.js";

/** 供 Agent 主动查询工具共享的最小依赖集（搜索 / 关系遍历都不需要 LLM 或 Conch 适配器）。 */
export interface WeaveAgentToolDeps {
  store: SqliteGraphStore;
  settingsStore: WeaveSettingsStore;
  nativeSearch?: NativeSearchProvider;
}

export interface SearchHitDto {
  sessionId: string;
  workspaceId: string;
  title: string;
  summary: string;
  decision?: string;
  tags: string[];
  matchedBy: string[];
  updatedAt: number;
}

export interface SearchWeaveSessionsResult {
  ok: boolean;
  hits: SearchHitDto[];
  nativeDegraded: boolean;
}

function shortWorkspaceName(workspaceId: string): string {
  const parts = workspaceId.split("/").filter(Boolean);
  return parts[parts.length - 1] || workspaceId;
}

/**
 * 三路中文混合检索历史会话（复用浮窗同款检索，供 Agent 主动查询而非被动等引用注入）。
 * 严守 opt-out / 归档过滤；结果按匹配来源数 + 更新时间排序后截断。
 */
export async function searchWeaveSessions(
  deps: WeaveAgentToolDeps,
  args: { query: string; workspaceId?: string; limit?: number; sinceDays?: number },
): Promise<SearchWeaveSessionsResult> {
  const query = args.query.trim();
  if (!query) {
    return { ok: true, hits: [], nativeDegraded: false };
  }
  const limit = clampInt(args.limit, 1, 10, 5);
  const sinceDays = clampInt(args.sinceDays, 0, 3650, 0);
  const sinceMs = sinceDays > 0 ? Date.now() - sinceDays * 86_400_000 : 0;

  const { hits, nativeDegraded } = await hybridSearchSessions(
    deps.store,
    {
      query,
      workspaceId: args.workspaceId?.trim() || undefined,
      limit: Math.max(limit, 10),
    },
    deps.nativeSearch,
    { isOptOut: (wsId, cwd) => deps.settingsStore.isOptOut(wsId, cwd) },
  );

  const mapped: SearchHitDto[] = hits
    .filter((h) => (sinceMs ? h.updatedAt >= sinceMs : true))
    .slice(0, limit)
    .map((h) => ({
      sessionId: h.sessionId,
      workspaceId: h.workspaceId,
      title: h.title,
      summary: h.summary,
      decision: h.decision || undefined,
      tags: h.tags.map((t) => t.canonicalName),
      matchedBy: h.matchSources.slice(),
      updatedAt: h.updatedAt,
    }));

  return { ok: true, hits: mapped, nativeDegraded };
}

export interface RelationNodeDto {
  sessionId: string;
  workspaceId: string;
  hop: number;
  reasons: string[];
  title: string;
  summary: string;
  updatedAt: number;
}

export interface GetWeaveRelationsResult {
  ok: boolean;
  sessionId: string;
  title: string;
  nodes: RelationNodeDto[];
  truncated: boolean;
}

/**
 * 取某会话的 1–2 跳关系（原生谱系 / 共享实体 / Conch relay），返回带理由的邻近会话清单。
 */
export async function getWeaveRelations(
  deps: WeaveAgentToolDeps,
  args: { sessionId: string; maxHops?: 1 | 2; limit?: number },
): Promise<GetWeaveRelationsResult> {
  const sessionId = args.sessionId.trim();
  if (!sessionId) {
    return { ok: false, sessionId: "", title: "", nodes: [], truncated: false };
  }

  const isOptOut = (sid: string): boolean => {
    const meta = deps.store.getSessionMeta(sid);
    if (meta?.optOut) return true;
    const sum = deps.store.getSessionSummaries([sid])[sid];
    const wsId = meta?.workspaceId || sum?.workspaceId || "";
    const cwd = meta?.cwd || "";
    return Boolean(
      (wsId && deps.settingsStore.isOptOut(wsId, cwd)) ||
        (cwd && deps.settingsStore.isOptOut(cwd)),
    );
  };
  if (isOptOut(sessionId)) {
    return { ok: false, sessionId, title: sessionId, nodes: [], truncated: false };
  }

  const limit = clampInt(args.limit, 1, 20, 10);
  const sub = await deps.store.querySubgraph({
    seedSessionIds: [sessionId],
    workspaceId: "",
    maxHops: args.maxHops === 2 ? 2 : 1,
    includeArchived: false,
    crossWorkspace: true,
    includeReasons: true,
    limit,
  });

  const nodeIds = [...new Set([sessionId, ...sub.nodes.map((n) => n.sessionId)])];
  const summaries = deps.store.getSessionSummaries(nodeIds);

  const nodes: RelationNodeDto[] = sub.nodes
    .filter((n) => n.sessionId !== sessionId && !isOptOut(n.sessionId))
    .map((n) => {
      const sum = summaries[n.sessionId];
      return {
        sessionId: n.sessionId,
        workspaceId: n.workspaceId,
        hop: n.hop,
        reasons: n.reasons.map((r) =>
          [r.relation, r.viaEntity ? `via ${r.viaEntity}` : undefined, r.provenance]
            .filter(Boolean)
            .join(" · "),
        ),
        title: sum?.title ?? n.sessionId,
        summary: sum?.summary ?? "",
        updatedAt: n.updatedAt,
      };
    });

  const self = summaries[sessionId];
  return {
    ok: true,
    sessionId,
    title: self?.title ?? sessionId,
    nodes,
    truncated: sub.truncated,
  };
}

/** 供 DSH 原生工具与 MCP 工具复用的默认工作区展示名。 */
export function defaultWorkspaceDisplay(workspaceId: string): string {
  return shortWorkspaceName(workspaceId);
}

const SEARCH_DESCRIPTION =
  "Search past DSH sessions by CJK / entity hybrid search and return a bounded list of matches " +
  "(sessionId, title, summary, tags, matched-by, updatedAt). Prefer this before reading full transcripts.";

const RELATIONS_DESCRIPTION =
  "Return sessions related to a given session through native lineage (fork/subagent/side/rewind), " +
  "shared entities, or Conch relay, each with a human-readable reason. Use 2 hops only when 1 hop is too sparse.";

export function createSearchWeaveSessionsTool(deps: WeaveAgentToolDeps): DshToolRegistrationLike {
  return {
    name: "search_weave_sessions",
    description: SEARCH_DESCRIPTION,
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        query: {
          type: "string",
          description: "Search phrase; CJK 2-char uses substring, 3+ char uses FTS5 trigram.",
        },
        workspaceId: {
          type: "string",
          description: "Optional workspace to limit the search to; omit to search all non-opt-out workspaces.",
        },
        limit: {
          type: "integer",
          description: "Maximum hits to return (1-10, default 5).",
        },
        sinceDays: {
          type: "integer",
          description: "Optional: only return sessions updated within the last N days.",
        },
      },
      required: ["query"],
    },
    output: {
      schema: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          hits: {
            type: "array",
            items: {
              type: "object",
              properties: {
                sessionId: { type: "string" },
                workspaceId: { type: "string" },
                title: { type: "string" },
                summary: { type: "string" },
                decision: { type: "string" },
                tags: { type: "array", items: { type: "string" } },
                matchedBy: { type: "array", items: { type: "string" } },
                updatedAt: { type: "number" },
              },
              required: ["sessionId", "workspaceId", "title", "summary", "matchedBy", "updatedAt"],
            },
          },
          nativeDegraded: { type: "boolean" },
        },
        required: ["ok", "hits", "nativeDegraded"],
      },
      render: (_args, value) => [
        {
          type: "text",
          text: JSON.stringify(value),
        },
      ],
    },
    isConcurrencySafe: () => true,
    presentCall: (args) => ({
      card: "generic",
      title: `检索历史会话：${String(args.query ?? "").slice(0, 24)}`,
      kind: "read",
      rawInput: JSON.stringify(args),
    }),
    async execute(args) {
      try {
        return (await searchWeaveSessions(deps, {
          query: typeof args.query === "string" ? args.query : "",
          workspaceId: typeof args.workspaceId === "string" ? args.workspaceId : undefined,
          limit: typeof args.limit === "number" ? args.limit : undefined,
          sinceDays: typeof args.sinceDays === "number" ? args.sinceDays : undefined,
        })) as unknown as Record<string, unknown>;
      } catch (error) {
        return {
          ok: false,
          hits: [],
          nativeDegraded: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  };
}

export function createGetWeaveRelationsTool(deps: WeaveAgentToolDeps): DshToolRegistrationLike {
  return {
    name: "get_weave_relations",
    description: RELATIONS_DESCRIPTION,
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        sessionId: {
          type: "string",
          description: "Seed session id; omit to use the current conversation's session.",
        },
        maxHops: {
          type: "integer",
          enum: [1, 2],
          description: "Traversal depth (1 or 2, default 1).",
        },
        limit: {
          type: "integer",
          description: "Maximum related sessions to return (1-20, default 10).",
        },
      },
    },
    output: {
      schema: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          sessionId: { type: "string" },
          title: { type: "string" },
          nodes: {
            type: "array",
            items: {
              type: "object",
              properties: {
                sessionId: { type: "string" },
                workspaceId: { type: "string" },
                hop: { type: "integer" },
                reasons: { type: "array", items: { type: "string" } },
                title: { type: "string" },
                summary: { type: "string" },
                updatedAt: { type: "number" },
              },
              required: ["sessionId", "hop", "reasons", "title", "updatedAt"],
            },
          },
          truncated: { type: "boolean" },
        },
        required: ["ok", "sessionId", "title", "nodes", "truncated"],
      },
      render: (_args, value) => [
        {
          type: "text",
          text: JSON.stringify(value),
        },
      ],
    },
    isConcurrencySafe: () => true,
    presentCall: (args) => ({
      card: "generic",
      title: `查看关联会话：${String(args.sessionId ?? "(当前)").slice(0, 24)}`,
      kind: "read",
      rawInput: JSON.stringify(args),
    }),
    async execute(args, exec) {
      const sid =
        typeof args.sessionId === "string" && args.sessionId.trim()
          ? args.sessionId.trim()
          : exec?.agent?.session?.id ?? "";
      try {
        return (await getWeaveRelations(deps, {
          sessionId: sid,
          maxHops: args.maxHops === 2 ? 2 : 1,
          limit: typeof args.limit === "number" ? args.limit : undefined,
        })) as unknown as Record<string, unknown>;
      } catch (error) {
        return {
          ok: false,
          sessionId: sid,
          title: "",
          nodes: [],
          truncated: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  };
}
