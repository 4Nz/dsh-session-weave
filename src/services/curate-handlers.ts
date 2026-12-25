import type { DshSessionQueryLike } from "../indexer/session-sync.js";
import type { SqliteGraphStore } from "../store/sqlite-store.js";
import { clampInt, parseValidEdgeKey } from "../shared/rpc-protocol.js";
import type { LlmSessionSummarizer } from "./llm-summarizer.js";
import type { StagedSessionRef } from "./reference-context.js";
import { buildSessionDetail } from "./session-detail.js";
import type { WeaveResult } from "./weave-service.js";

export interface CurateHandlerContext {
  store: SqliteGraphStore;
  sessionQuery?: DshSessionQueryLike;
  llmSummarizer?: LlmSessionSummarizer;
  isSessionOptOut: (sessionId: string) => boolean;
  setStagedRefs: (targetSessionId: string, refs: StagedSessionRef[]) => StagedSessionRef[];
  getStagedRefs: (targetSessionId: string) => StagedSessionRef[];
}

type CurateOpHandler = (
  p: Record<string, unknown>,
  ctx: CurateHandlerContext,
) => Promise<WeaveResult>;

const nonEmptyStr = (v: unknown) => (typeof v === "string" ? v.trim() : "");

const CURATE_HANDLERS: Record<string, CurateOpHandler> = {
  async merge(p, ctx) {
    const src = nonEmptyStr(p.sourceId);
    const dst = nonEmptyStr(p.targetId);
    if (!src || !dst) {
      return { ok: false, error: { code: "invalid_params", message: "缺少有效的 sourceId 或 targetId" } };
    }
    await ctx.store.mergeEntities(src, dst);
    return { ok: true, value: { applied: "merge" } };
  },

  async unmerge(p, ctx) {
    const eid = nonEmptyStr(p.entityId);
    if (!eid) {
      return { ok: false, error: { code: "invalid_params", message: "缺少有效的 entityId" } };
    }
    await ctx.store.unmergeEntity(eid);
    return { ok: true, value: { applied: "unmerge" } };
  },

  async suppress_edge(p, ctx) {
    const key = parseValidEdgeKey(p.edgeKey);
    if (!key) {
      return { ok: false, error: { code: "invalid_edge_key", message: "无效的 edgeKey" } };
    }
    await ctx.store.suppressEdge(key);
    return { ok: true, value: { applied: "suppress_edge" } };
  },

  async restore_edge(p, ctx) {
    const key = parseValidEdgeKey(p.edgeKey);
    if (!key) {
      return { ok: false, error: { code: "invalid_edge_key", message: "无效的 edgeKey" } };
    }
    await ctx.store.restoreEdge(key);
    return { ok: true, value: { applied: "restore_edge" } };
  },

  async pin_edge(p, ctx) {
    const key = parseValidEdgeKey(p.edgeKey);
    if (!key) {
      return { ok: false, error: { code: "invalid_edge_key", message: "无效的 edgeKey" } };
    }
    await ctx.store.pinEdge(key, Boolean(p.pinned));
    return { ok: true, value: { applied: "pin_edge" } };
  },

  async mute_entity(p, ctx) {
    const eid = nonEmptyStr(p.entityId);
    if (!eid) {
      return { ok: false, error: { code: "invalid_params", message: "缺少有效的 entityId" } };
    }
    await ctx.store.muteEntity(eid, Boolean(p.muted));
    return { ok: true, value: { applied: "mute_entity" } };
  },

  async dismiss_suggestion(p, ctx) {
    const a = nonEmptyStr(p.entityA);
    const b = nonEmptyStr(p.entityB);
    if (!a || !b) {
      return { ok: false, error: { code: "invalid_params", message: "缺少有效的 entityA 或 entityB" } };
    }
    ctx.store.addMergeBlock(a, b, "dismissed");
    return { ok: true, value: { applied: "dismiss_suggestion" } };
  },

  async stage_refs(p, ctx) {
    const targetSid = nonEmptyStr(p.targetSessionId);
    const rawRefs = Array.isArray(p.refs) ? (p.refs as StagedSessionRef[]) : [];
    const saved = ctx.setStagedRefs(targetSid, rawRefs);
    return { ok: true, value: { targetSessionId: targetSid, refs: saved } };
  },

  async get_staged_refs(p, ctx) {
    const targetSid = nonEmptyStr(p.targetSessionId);
    return { ok: true, value: { targetSessionId: targetSid, refs: ctx.getStagedRefs(targetSid) } };
  },

  async get_session_detail(p, ctx) {
    const sid = nonEmptyStr(p.sessionId);
    if (!sid) {
      return { ok: false, error: { code: "invalid_session", message: "缺少 sessionId" } };
    }
    if (ctx.isSessionOptOut(sid)) {
      return { ok: false, error: { code: "opt_out_workspace", message: "该工作区已排除索引，无法查看详情" } };
    }
    const detail = await buildSessionDetail({
      store: ctx.store,
      sessionQuery: ctx.sessionQuery,
      sessionId: sid,
    });
    if (!detail) {
      return { ok: false, error: { code: "not_found", message: "未找到会话详情" } };
    }
    return { ok: true, value: detail };
  },

  async get_session_tags(p, ctx) {
    const sid = nonEmptyStr(p.sessionId);
    if (!sid) {
      return { ok: false, error: { code: "invalid_session", message: "缺少 sessionId" } };
    }
    if (ctx.isSessionOptOut(sid)) {
      return { ok: false, error: { code: "opt_out_workspace", message: "该工作区已排除索引，无法查看标签" } };
    }
    const sum = ctx.store.getSessionSummaries([sid])[sid];
    const wsId = sum?.workspaceId ?? "";
    const tags = ctx.store.listSessionTags(sid);
    const activeNames = new Set(tags.map((t) => t.name.toLowerCase()));
    const [wsEnts, globalEnts] = await Promise.all([
      wsId ? ctx.store.listWorkspaceTopEntities(wsId, 20) : Promise.resolve([]),
      ctx.store.listWorkspaceTopEntities(null, 40),
    ]);
    const seen = new Set(activeNames);
    const suggestions: Array<{ name: string; kind: string; sessionCount: number }> = [];
    for (const e of [...wsEnts, ...globalEnts]) {
      if (e.kind === "external_session") continue;
      const key = e.canonicalName.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      suggestions.push({
        name: e.canonicalName,
        kind: e.kind,
        sessionCount: e.sessionCount,
      });
      if (suggestions.length >= 24) break;
    }
    return {
      ok: true,
      value: {
        sessionId: sid,
        title: sum?.title ?? sid,
        tags,
        suggestions,
      },
    };
  },

  async add_session_tag(p, ctx) {
    const sid = nonEmptyStr(p.sessionId);
    if (!sid) {
      return { ok: false, error: { code: "invalid_session", message: "缺少 sessionId" } };
    }
    if (ctx.isSessionOptOut(sid)) {
      return { ok: false, error: { code: "opt_out_workspace", message: "该工作区已排除索引，无法编辑标签" } };
    }
    const kind = p.kind === "service" || p.kind === "feature" ? p.kind : "concept";
    const rawList = (
      Array.isArray(p.tags)
        ? p.tags.map((x) => String(x ?? ""))
        : typeof p.tag === "string"
          ? p.tag.split(/[,，\n]+/)
          : []
    ).slice(0, 30);
    const added: string[] = [];
    for (const raw of rawList) {
      const res = await ctx.store.addManualSessionTag(sid, raw, kind);
      if (res) added.push(res.name);
    }
    return {
      ok: true,
      value: {
        sessionId: sid,
        added,
        tags: ctx.store.listSessionTags(sid),
      },
    };
  },

  async remove_session_tag(p, ctx) {
    const sid = nonEmptyStr(p.sessionId);
    if (!sid) {
      return { ok: false, error: { code: "invalid_session", message: "缺少 sessionId" } };
    }
    if (ctx.isSessionOptOut(sid)) {
      return { ok: false, error: { code: "opt_out_workspace", message: "该工作区已排除索引，无法编辑标签" } };
    }
    const rawList = (
      Array.isArray(p.tags)
        ? p.tags.map((x) => String(x ?? ""))
        : typeof p.tag === "string"
          ? [p.tag]
          : []
    ).slice(0, 30);
    const removed: string[] = [];
    for (const raw of rawList) {
      if (await ctx.store.removeSessionTag(sid, raw)) {
        removed.push(raw);
      }
    }
    return {
      ok: true,
      value: {
        sessionId: sid,
        removed,
        tags: ctx.store.listSessionTags(sid),
      },
    };
  },

  async set_session_tags(p, ctx) {
    const sid = nonEmptyStr(p.sessionId);
    if (!sid) {
      return { ok: false, error: { code: "invalid_session", message: "缺少 sessionId" } };
    }
    if (ctx.isSessionOptOut(sid)) {
      return { ok: false, error: { code: "opt_out_workspace", message: "该工作区已排除索引，无法编辑标签" } };
    }
    const kind = p.kind === "service" || p.kind === "feature" ? p.kind : "concept";
    const desiredRaw = Array.isArray(p.tags)
      ? p.tags
          .map((x) => String(x ?? "").trim())
          .filter(Boolean)
          .slice(0, 30)
      : [];
    const desiredLower = new Set(desiredRaw.map((t) => t.toLowerCase()));
    const current = ctx.store.listSessionTags(sid);
    const existingLower = new Set(current.map((c) => c.name.toLowerCase()));
    for (const cur of current) {
      if (!desiredLower.has(cur.name.toLowerCase())) {
        await ctx.store.removeSessionTag(sid, cur.entityId);
      }
    }
    for (const t of desiredRaw) {
      if (!existingLower.has(t.toLowerCase())) {
        await ctx.store.addManualSessionTag(sid, t, kind);
      }
    }
    return {
      ok: true,
      value: {
        sessionId: sid,
        tags: ctx.store.listSessionTags(sid),
      },
    };
  },

  async summarize_session(p, ctx) {
    if (!ctx.llmSummarizer) {
      return { ok: false, error: { code: "llm_unavailable", message: "LLM 摘要服务未启用" } };
    }
    const sid = nonEmptyStr(p.sessionId);
    if (!sid) {
      return { ok: false, error: { code: "invalid_session", message: "缺少 sessionId" } };
    }
    if (ctx.isSessionOptOut(sid)) {
      return { ok: false, error: { code: "opt_out_workspace", message: "该工作区已排除索引，禁止调用外部 LLM 概括" } };
    }
    const outcome = await ctx.llmSummarizer.summarizeSession(sid, {
      force: Boolean(p.force),
    });
    if (!outcome.ok) {
      return {
        ok: false,
        error: { code: "llm_summary_failed", message: outcome.reason ?? "LLM 摘要生成失败" },
      };
    }
    return { ok: true, value: outcome };
  },

  async summarize_recent(p, ctx) {
    if (!ctx.llmSummarizer) {
      return { ok: false, error: { code: "llm_unavailable", message: "LLM 摘要服务未启用" } };
    }
    const limit = clampInt(p.limit, 1, 30, 15);
    const outcome = await ctx.llmSummarizer.summarizeRecent(limit);
    if (!outcome.ok) {
      return {
        ok: false,
        error: { code: "llm_summary_failed", message: outcome.reason ?? "批量 LLM 摘要失败" },
      };
    }
    return { ok: true, value: outcome };
  },
};

export async function handleCurateRpc(
  p: Record<string, unknown>,
  ctx: CurateHandlerContext,
): Promise<WeaveResult> {
  const op = nonEmptyStr(p.op);
  const handler = Object.hasOwn(CURATE_HANDLERS, op) ? CURATE_HANDLERS[op] : undefined;
  if (!handler) {
    return { ok: false, error: { code: "invalid_op", message: `Unknown curation op: ${op}` } };
  }
  return handler(p, ctx);
}
