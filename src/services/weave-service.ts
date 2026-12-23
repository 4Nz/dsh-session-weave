import type {
  EdgeKey,
  GraphEdge,
  SessionTopologyNode,
  SubgraphQuery,
} from "../store/graph-store.js";
import type { SqliteGraphStore } from "../store/sqlite-store.js";
import { ConchSnapshotAdapter, type ConchSyncResult } from "../indexer/conch-adapter.js";
import { EntityResolver } from "../indexer/entity-resolver.js";
import {
  extractRuleEntities,
  type RuleExtractConfig,
  type SessionExtractInput,
} from "../indexer/rule-extractor.js";
import { hybridSearchSessions, type NativeSearchProvider } from "../indexer/search.js";
import {
  isEphemeralWorkspacePath,
  type BackfillResult,
  type DshSessionIndexer,
  type DshWorkspaceRegistryLike,
} from "../indexer/session-sync.js";
import { formatNativeSessionMention, planMentionInsertion } from "./mention.js";
import {
  buildL1ReferenceContextMessage,
  type StagedRefMode,
  type StagedSessionRef,
} from "./reference-context.js";
import type { LlmSessionSummarizer } from "./llm-summarizer.js";
import { WeaveSettingsStore, type WeaveSettings } from "./settings-store.js";

export const WEAVE_ENDPOINTS = [
  "health",
  "search",
  "subgraph",
  "graph_overview",
  "hover_meta",
  "top_entities",
  "workspaces",
  "sync_conch",
  "curate",
  "plan_mention",
  "settings_get",
  "settings_update",
  "rebuild",
  "export_snapshot",
] as const;

export type WeaveEndpoint = (typeof WEAVE_ENDPOINTS)[number];

export interface WeaveResult<T = unknown> {
  ok: boolean;
  value?: T;
  error?: { code: string; message: string };
}

export interface BackendMeta {
  backendId: string;
  displayName: string;
  isCustomProvider: boolean;
}

export type { StagedRefMode, StagedSessionRef };

export interface WeaveServiceOptions {
  store: SqliteGraphStore;
  conchAdapter?: ConchSnapshotAdapter;
  sessionIndexer?: DshSessionIndexer;
  settingsStore?: WeaveSettingsStore;
  nativeSearch?: NativeSearchProvider;
  workspaceRegistry?: DshWorkspaceRegistryLike;
  llmSummarizer?: LlmSessionSummarizer;
  ruleConfig?: RuleExtractConfig;
  defaultMaxReferences?: number;
  backendMeta?: BackendMeta;
}

export class WeaveService {
  private readonly store: SqliteGraphStore;
  private readonly resolver: EntityResolver;
  private readonly conchAdapter?: ConchSnapshotAdapter;
  private readonly sessionIndexer?: DshSessionIndexer;
  private readonly settingsStore: WeaveSettingsStore;
  private readonly nativeSearch?: NativeSearchProvider;
  private readonly workspaceRegistry?: DshWorkspaceRegistryLike;
  private readonly llmSummarizer?: LlmSessionSummarizer;
  private readonly baseRuleConfig: RuleExtractConfig;
  private readonly defaultMaxReferences: number;
  private readonly backendMeta: BackendMeta;
  private readonly stagedRefs = new Map<string, StagedSessionRef[]>();
  private readonly boundMessageInjections = new Map<
    string,
    {
      l1Message: Record<string, unknown>;
      fullMentionLine: string;
    }
  >();

  constructor(opts: WeaveServiceOptions) {
    this.store = opts.store;
    this.resolver = new EntityResolver(opts.store);
    this.conchAdapter = opts.conchAdapter;
    this.sessionIndexer = opts.sessionIndexer;
    this.settingsStore =
      opts.settingsStore ??
      new WeaveSettingsStore(null, {
        enableL2Identifiers: Boolean(opts.ruleConfig?.enableL2Identifiers),
        customKeywords: opts.ruleConfig?.customKeywords ?? [],
      });
    this.nativeSearch = opts.nativeSearch;
    this.workspaceRegistry = opts.workspaceRegistry;
    this.llmSummarizer = opts.llmSummarizer;
    this.baseRuleConfig = opts.ruleConfig ?? {};
    this.defaultMaxReferences = opts.defaultMaxReferences ?? 3;
    this.backendMeta = opts.backendMeta ?? {
      backendId: "sqlite-v1",
      displayName: "Built-in SQLite (node:sqlite)",
      isCustomProvider: false,
    };
  }

  private getEffectiveRuleConfig(): RuleExtractConfig {
    const s = this.settingsStore.get();
    return {
      ...this.baseRuleConfig,
      enableL2Identifiers: s.enableL2Identifiers,
      customKeywords: s.customKeywords.length > 0 ? s.customKeywords : this.baseRuleConfig.customKeywords,
    };
  }

  private getEffectiveMaxReferences(requestOverride?: number): number {
    if (typeof requestOverride === "number" && requestOverride > 0) return requestOverride;
    const s = this.settingsStore.get();
    return s.maxReferencesOverride ?? this.defaultMaxReferences;
  }

  /**
   * 暂存某会话输入区左上角已挂载的引用卡片（最多 maxReferences 条，自动去重并排除当前会话）
   */
  setStagedRefs(targetSessionId: string, refs: StagedSessionRef[]): StagedSessionRef[] {
    const sid = targetSessionId.trim();
    if (!sid) return [];
    const cap = this.getEffectiveMaxReferences();
    const seen = new Set<string>();
    const clean: StagedSessionRef[] = [];
    for (const raw of refs) {
      const refId = typeof raw?.sessionId === "string" ? raw.sessionId.trim() : "";
      if (!refId || refId === sid || seen.has(refId)) continue;
      seen.add(refId);
      clean.push({
        sessionId: refId,
        label: (typeof raw.label === "string" && raw.label.trim() ? raw.label.trim() : refId).slice(0, 80),
        workspaceName:
          typeof raw.workspaceName === "string" && raw.workspaceName.trim()
            ? raw.workspaceName.trim().slice(0, 40)
            : undefined,
        mode: raw.mode === "full" ? "full" : "summary",
      });
      if (clean.length >= cap) break;
    }
    if (clean.length === 0) {
      this.stagedRefs.delete(sid);
    } else {
      this.stagedRefs.set(sid, clean);
    }
    return clean;
  }

  getStagedRefs(targetSessionId: string): StagedSessionRef[] {
    return [...(this.stagedRefs.get(targetSessionId.trim()) ?? [])];
  }

  /**
   * 分层按需引用上下文注入（agent/pre-step 内层）：
   * - 默认（mode="summary"）：独立附加 L1 精简 `<session-weave-references>`（标题 + 工作区 + AI 概括 + 涉及文件 + 关联脉络），
   *   不向用户消息塞入 base64 mention（避免原生 64KB 全文灌水），模型需要具体代码/报错时按需调用只读工具 `read_weave_session`。
   * - 可选（mode="full"）：除 L1 关系导读外，同时为该条追加规范 `dsh-session` mention 交由外层官方 dsh-session-reference 注入完整对话快照。
   */
  async applyStagedRefsToStepMessages(
    targetSessionId: string,
    messages: unknown[],
    opts?: { hasReadTool?: boolean },
  ): Promise<unknown[]> {
    const sid = targetSessionId.trim();
    if (!sid || !Array.isArray(messages) || messages.length === 0) return messages;

    let userIdx = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i] as Record<string, unknown> | undefined;
      const src = m?.source as Record<string, unknown> | undefined;
      if (src?.kind === "user" && Array.isArray(m?.content)) {
        userIdx = i;
        break;
      }
    }
    if (userIdx < 0) return messages;

    const userMsg = messages[userIdx] as Record<string, unknown>;
    const msgId = typeof userMsg.id === "string" && userMsg.id ? `${sid}:${userMsg.id}` : "";

    let binding = msgId ? this.boundMessageInjections.get(msgId) : undefined;
    if (!binding) {
      const pending = this.stagedRefs.get(sid);
      if (!pending || pending.length === 0) return messages;

      const l1Message = await buildL1ReferenceContextMessage({
        store: this.store,
        targetSessionId: sid,
        refs: pending,
        hasReadTool: opts?.hasReadTool !== false,
      });
      const fullMentionLine = pending
        .filter((r) => r.mode === "full")
        .map((r) => formatNativeSessionMention(r.sessionId, r.label))
        .join(" ");

      this.stagedRefs.delete(sid);
      binding = { l1Message, fullMentionLine };
      if (msgId) {
        this.boundMessageInjections.set(msgId, binding);
        if (this.boundMessageInjections.size > 60) {
          const oldest = this.boundMessageInjections.keys().next().value;
          if (oldest) this.boundMessageInjections.delete(oldest);
        }
      }
    }

    const nextMessages = [...messages];

    // 1. 若有显式切为「全文」模式的卡片，追加规范 mention 给外层官方 dsh-session-reference 解析
    if (binding.fullMentionLine) {
      const content = [...(userMsg.content as Array<Record<string, unknown>>)];
      const existingText = content
        .filter((b) => b?.type === "text" && typeof b.text === "string")
        .map((b) => String(b.text))
        .join("\n");
      if (!existingText.includes(binding.fullMentionLine)) {
        let lastTextIdx = -1;
        for (let i = content.length - 1; i >= 0; i--) {
          if (content[i]?.type === "text" && typeof content[i]?.text === "string") {
            lastTextIdx = i;
            break;
          }
        }
        if (lastTextIdx >= 0) {
          const prevText = String(content[lastTextIdx].text ?? "");
          content[lastTextIdx] = {
            ...content[lastTextIdx],
            text: prevText.trim()
              ? `${prevText}\n${binding.fullMentionLine}`
              : binding.fullMentionLine,
          };
        } else {
          content.push({ type: "text", text: binding.fullMentionLine });
        }
        nextMessages[userIdx] = {
          ...userMsg,
          content,
        };
      }
    }

    // 2. 紧跟在用户消息之后插入 L1 关系与摘要索引消息（不重复插入）
    const alreadyInjected = nextMessages.some((m) => {
      const rec = m as Record<string, unknown> | undefined;
      return rec?.id === binding!.l1Message.id;
    });
    if (!alreadyInjected) {
      nextMessages.splice(userIdx + 1, 0, binding.l1Message);
    }

    return nextMessages;
  }

  /**
   * 对单条会话执行零成本规则提取 + 摘要缓存写入 + 原生谱系边记录
   */
  async indexSessionRuleBased(
    input: SessionExtractInput & {
      summary?: string;
      decision?: string;
      updatedAt?: number;
      parentSessionId?: string | null;
      lineageRelation?: "forked_from" | "subagent_of" | "side_of" | "rewound_from";
      capturedThroughSeq?: number;
    },
  ): Promise<void> {
    if (this.settingsStore.isOptOut(input.workspaceId)) {
      this.store.purgeWorkspaceData(input.workspaceId);
      return;
    }

    const now = input.updatedAt ?? Date.now();
    const { candidates, files } = extractRuleEntities(input, this.getEffectiveRuleConfig());

    const entities = [];
    const aliases = [];
    const edges: GraphEdge[] = [];
    const tagNames: string[] = [];

    for (const cand of candidates) {
      const scopeKey = cand.kindFamily === "identifier" ? input.workspaceId : "";
      const resolved = await this.resolver.resolveCandidate(scopeKey, cand, now);
      if (!resolved) continue;
      entities.push(resolved.entity);
      aliases.push(resolved.alias);
      if (resolved.entity.kindFamily === "natural") {
        tagNames.push(resolved.entity.canonicalName);
      }
      edges.push({
        id: `rule:${input.sessionId}:${resolved.entity.id}`,
        srcType: "session",
        srcId: input.sessionId,
        dstType: "entity",
        dstId: resolved.entity.id,
        relation: "has_entity",
        provenance: "rule",
        confidence: cand.confidence,
        updatedAt: now,
      });
    }

    const sessionNode: SessionTopologyNode = {
      sessionId: input.sessionId,
      workspaceId: input.workspaceId,
      origin: (input.origin as SessionTopologyNode["origin"]) ?? "root",
      updatedAt: now,
    };

    await this.store.applyMutations({ sessions: [sessionNode], entities, aliases });
    await this.store.replaceSessionEdges(input.sessionId, "rule", edges);

    if (input.parentSessionId && input.lineageRelation) {
      await this.store.applyMutations({
        edges: [
          {
            id: `lineage:${input.sessionId}:${input.lineageRelation}:${input.parentSessionId}`,
            srcType: "session",
            srcId: input.sessionId,
            dstType: "session",
            dstId: input.parentSessionId,
            relation: input.lineageRelation,
            provenance: "native-lineage",
            confidence: 1.0,
            updatedAt: now,
          },
        ],
      });
    }

    const fallbackSummary =
      input.summary?.trim() ||
      input.texts.find((t) => t.trim().length > 0)?.trim().slice(0, 160) ||
      input.title;

    this.store.upsertSessionSummary({
      sessionId: input.sessionId,
      workspaceId: input.workspaceId,
      title: input.title,
      summary: fallbackSummary,
      decision: input.decision?.trim() || fallbackSummary.slice(0, 100),
      tagsText: tagNames.join(" "),
      files,
      capturedThroughSeq: input.capturedThroughSeq ?? 0,
      updatedAt: now,
    });
  }

  async syncConch(): Promise<ConchSyncResult> {
    if (!this.settingsStore.get().enableConchSync) {
      return {
        ok: true,
        skipped: true,
        syncedEntities: 0,
        syncedEdges: 0,
        markedSourceGone: 0,
        detail: "Conch sync disabled in settings",
      };
    }
    if (!this.conchAdapter) {
      return {
        ok: false,
        skipped: true,
        syncedEntities: 0,
        syncedEdges: 0,
        markedSourceGone: 0,
        detail: "Conch adapter not configured",
      };
    }
    return this.conchAdapter.syncOnce();
  }

  async rebuildDerivedIndex(): Promise<{
    replayedCurationOps: number;
    sessions?: BackfillResult;
    conch?: ConchSyncResult;
  }> {
    const ops = this.store.clearDerivedCacheForRebuild();
    const sessions = this.sessionIndexer ? await this.sessionIndexer.syncAllSessions() : undefined;
    const conch = this.conchAdapter ? await this.syncConch() : undefined;
    if (ops.length > 0) {
      await this.store.replayCurationLog(ops);
    }
    return {
      replayedCurationOps: ops.length,
      sessions,
      conch,
    };
  }

  async call(endpoint: WeaveEndpoint, rawPayload: unknown): Promise<WeaveResult> {
    const p = (rawPayload && typeof rawPayload === "object" ? rawPayload : {}) as Record<
      string,
      unknown
    >;

    try {
      switch (endpoint) {
        case "health": {
          const storeHealth = await this.store.healthCheck();
          const stats = this.store.getStats();
          const conchState = this.store.getSyncState("conch_sqlite");
          const sessionSyncState = this.store.getSyncState("dsh_sessions");
          return {
            ok: true,
            value: {
              store: storeHealth,
              stats,
              backend: this.backendMeta,
              conch: conchState,
              sessionsSync: sessionSyncState,
              llm: this.llmSummarizer?.getStatus() ?? {
                available: false,
                cachedSummaries: this.store.countLlmSummaries(),
                eligibleSessions: this.store.countEligibleSessionsForLlmSummary(),
                pendingIdleCount: 0,
              },
              defaultMaxReferences: this.getEffectiveMaxReferences(),
            },
          };
        }

        case "search": {
          const result = await hybridSearchSessions(
            this.store,
            {
              query: typeof p.query === "string" ? p.query : "",
              workspaceId: typeof p.workspaceId === "string" && p.workspaceId ? p.workspaceId : undefined,
              tagFilter: typeof p.tagFilter === "string" ? p.tagFilter : undefined,
              agentFilter: typeof p.agentFilter === "string" ? p.agentFilter : undefined,
              includeArchived: Boolean(p.includeArchived),
              limit: typeof p.limit === "number" ? p.limit : 30,
            },
            this.nativeSearch,
          );
          return { ok: true, value: result };
        }

        case "subgraph": {
          const query: SubgraphQuery = {
            seedSessionIds: Array.isArray(p.seedSessionIds)
              ? p.seedSessionIds.map(String).filter(Boolean)
              : [],
            workspaceId: typeof p.workspaceId === "string" ? p.workspaceId : "",
            maxHops: p.maxHops === 2 ? 2 : 1,
            includeArchived: Boolean(p.includeArchived),
            crossWorkspace: Boolean(p.crossWorkspace),
            agentFilter: typeof p.agentFilter === "string" ? p.agentFilter : undefined,
            limit: typeof p.limit === "number" ? p.limit : 36,
          };
          const sub = await this.store.querySubgraph(query);
          const sessionIds = [
            ...new Set([...query.seedSessionIds, ...sub.nodes.map((n) => n.sessionId)]),
          ];
          const summaries = this.store.getSessionSummaries(sessionIds);
          return { ok: true, value: { ...sub, summaries } };
        }

        case "graph_overview": {
          const overview = await this.store.queryGraphOverview({
            workspaceId: typeof p.workspaceId === "string" && p.workspaceId ? p.workspaceId : undefined,
            agentFilter: typeof p.agentFilter === "string" ? p.agentFilter : undefined,
            tagFilter: typeof p.tagFilter === "string" ? p.tagFilter : undefined,
            kindFilter: typeof p.kindFilter === "string" ? p.kindFilter : undefined,
            focusSessionId: typeof p.focusSessionId === "string" ? p.focusSessionId : undefined,
            sessionIds: Array.isArray(p.sessionIds) ? p.sessionIds.map(String).filter(Boolean) : undefined,
            queryLabel: typeof p.queryLabel === "string" ? p.queryLabel : undefined,
            includeArchived: Boolean(p.includeArchived),
            limit: typeof p.limit === "number" ? p.limit : 12,
          });
          return { ok: true, value: overview };
        }

        case "hover_meta": {
          const ids = Array.isArray(p.sessionIds) ? p.sessionIds.map(String).slice(0, 50) : [];
          const [summaries, entityMap] = await Promise.all([
            Promise.resolve(this.store.getSessionSummaries(ids)),
            this.store.getSessionEntities(ids, { limitPerSession: 6 }),
          ]);
          const items: Record<
            string,
            {
              summary: string;
              decision?: string;
              summarySource?: "llm" | "rule";
              tags: string[];
              tagItems?: Array<{ name: string; kind: string }>;
              agents: string[];
              agentKeys?: Array<{ agent: string; displayName: string }>;
              file?: string;
            }
          > = {};
          for (const id of ids) {
            const sum = summaries[id];
            const ents = entityMap[id] ?? [];
            const entityEnts = ents.filter((e) => e.kind !== "external_session").slice(0, 3);
            const tags = entityEnts.map((e) => e.canonicalName);
            const tagItems = entityEnts.map((e) => ({ name: e.canonicalName, kind: e.kind }));
            const agentMap = new Map<string, string>();
            for (const e of ents) {
              if (e.kind !== "external_session") continue;
              const agentKey = String(e.metadata?.agent ?? "").trim().toLowerCase();
              const displayName = String(e.metadata?.agentDisplayName ?? e.metadata?.agent ?? "").trim();
              if (displayName && !agentMap.has(agentKey || displayName)) {
                agentMap.set(agentKey || displayName, displayName);
              }
            }
            const agents = [...agentMap.values()];
            const agentKeys = [...agentMap.entries()].map(([agent, displayName]) => ({ agent, displayName }));
            if (sum || tags.length > 0 || agents.length > 0) {
              items[id] = {
                summary: sum?.summary ?? "",
                decision: sum?.decision || undefined,
                summarySource: sum?.summarySource ?? "rule",
                tags,
                tagItems,
                agents,
                agentKeys,
                file: sum?.files?.[0],
              };
            }
          }
          return { ok: true, value: { items } };
        }

        case "top_entities": {
          const wsId = typeof p.workspaceId === "string" && p.workspaceId ? p.workspaceId : null;
          const limit = typeof p.limit === "number" ? p.limit : 20;
          const kindFilter = typeof p.kindFilter === "string" ? p.kindFilter : undefined;
          const entities = await this.store.listWorkspaceTopEntities(wsId, limit, kindFilter);
          return { ok: true, value: { entities } };
        }

        case "workspaces": {
          const rawWorkspaces = this.store.listWorkspaces();
          const optOutSet = new Set(this.settingsStore.get().optOutWorkspaces);
          const registered = this.workspaceRegistry?.list?.() ?? [];
          const shortName = (ws: string) => {
            const parts = ws.split("/").filter(Boolean);
            return parts[parts.length - 1] || ws;
          };

          let workspaces: Array<{
            workspaceId: string;
            displayName: string;
            sessionCount: number;
            archivedCount: number;
            optOut: boolean;
            lastUpdatedAt: number;
          }>;

          if (registered.length > 0) {
            // 对齐 DSH 宿主实际注册的工作区表，过滤临时目录、后台测试与孤立空目录
            const titleByKey = new Map<string, string>();
            const allowedKeys = new Set<string>();
            for (const reg of registered) {
              const p = reg.path?.trim();
              const id = reg.id?.trim();
              const title = reg.title?.trim() || (p ? shortName(p) : id || "");
              if (p) {
                allowedKeys.add(p);
                if (title) titleByKey.set(p, title);
              }
              if (id) {
                allowedKeys.add(id);
                if (title) titleByKey.set(id, title);
              }
            }
            const byWsId = new Map(rawWorkspaces.map((w) => [w.workspaceId, w]));
            const mergedKeys = new Set<string>();
            workspaces = [];
            for (const w of rawWorkspaces) {
              if (!allowedKeys.has(w.workspaceId) && !optOutSet.has(w.workspaceId)) continue;
              if (w.sessionCount === 0 && !optOutSet.has(w.workspaceId)) continue;
              mergedKeys.add(w.workspaceId);
              workspaces.push({
                ...w,
                displayName: titleByKey.get(w.workspaceId) ?? shortName(w.workspaceId),
                optOut: w.optOut || optOutSet.has(w.workspaceId),
              });
            }
            // 已显式 opt-out 的注册工作区（派生库已清空）仍保留在设置页以便取消排除
            for (const optId of optOutSet) {
              if (mergedKeys.has(optId)) continue;
              const existing = byWsId.get(optId);
              workspaces.push({
                workspaceId: optId,
                displayName: titleByKey.get(optId) ?? shortName(optId),
                sessionCount: existing?.sessionCount ?? 0,
                archivedCount: existing?.archivedCount ?? 0,
                optOut: true,
                lastUpdatedAt: existing?.lastUpdatedAt ?? 0,
              });
            }
            workspaces.sort((a, b) => b.sessionCount - a.sessionCount || b.lastUpdatedAt - a.lastUpdatedAt);
          } else {
            workspaces = rawWorkspaces
              .filter(
                (w) =>
                  !isEphemeralWorkspacePath(w.workspaceId) &&
                  (w.sessionCount > 0 || w.optOut || optOutSet.has(w.workspaceId)),
              )
              .map((w) => ({
                ...w,
                displayName: shortName(w.workspaceId),
                optOut: w.optOut || optOutSet.has(w.workspaceId),
              }));
          }

          return {
            ok: true,
            value: {
              workspaces,
              agents: this.store.listAgents(),
            },
          };
        }

        case "sync_conch": {
          const res = await this.syncConch();
          return { ok: true, value: res };
        }

        case "curate": {
          const op = String(p.op ?? "");
          if (op === "merge") {
            await this.store.mergeEntities(String(p.sourceId), String(p.targetId));
          } else if (op === "unmerge") {
            await this.store.unmergeEntity(String(p.entityId));
          } else if (op === "suppress_edge") {
            await this.store.suppressEdge(p.edgeKey as EdgeKey);
          } else if (op === "restore_edge") {
            await this.store.restoreEdge(p.edgeKey as EdgeKey);
          } else if (op === "pin_edge") {
            await this.store.pinEdge(p.edgeKey as EdgeKey, Boolean(p.pinned));
          } else if (op === "mute_entity") {
            await this.store.muteEntity(String(p.entityId), Boolean(p.muted));
          } else if (op === "dismiss_suggestion") {
            this.store.addMergeBlock(String(p.entityA), String(p.entityB), "dismissed");
          } else if (op === "stage_refs") {
            const targetSid = String(p.targetSessionId ?? "").trim();
            const rawRefs = Array.isArray(p.refs) ? (p.refs as StagedSessionRef[]) : [];
            const saved = this.setStagedRefs(targetSid, rawRefs);
            return { ok: true, value: { targetSessionId: targetSid, refs: saved } };
          } else if (op === "get_staged_refs") {
            const targetSid = String(p.targetSessionId ?? "").trim();
            return { ok: true, value: { targetSessionId: targetSid, refs: this.getStagedRefs(targetSid) } };
          } else if (op === "get_session_tags") {
            const sid = String(p.sessionId ?? "").trim();
            if (!sid) {
              return { ok: false, error: { code: "invalid_session", message: "缺少 sessionId" } };
            }
            const sum = this.store.getSessionSummaries([sid])[sid];
            const wsId = sum?.workspaceId ?? "";
            const tags = this.store.listSessionTags(sid);
            const activeNames = new Set(tags.map((t) => t.name.toLowerCase()));
            // 优先展示同工作区已有标签，再用全局热门标签补齐（去重，最多返回 24 个）
            const [wsEnts, globalEnts] = await Promise.all([
              wsId ? this.store.listWorkspaceTopEntities(wsId, 20) : Promise.resolve([]),
              this.store.listWorkspaceTopEntities(null, 40),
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
          } else if (op === "add_session_tag") {
            const sid = String(p.sessionId ?? "").trim();
            if (!sid) {
              return { ok: false, error: { code: "invalid_session", message: "缺少 sessionId" } };
            }
            const sum = this.store.getSessionSummaries([sid])[sid];
            if (sum?.workspaceId && this.settingsStore.isOptOut(sum.workspaceId)) {
              return { ok: false, error: { code: "opt_out_workspace", message: "该工作区已排除索引，无法编辑标签" } };
            }
            const kind = p.kind === "service" || p.kind === "feature" ? p.kind : "concept";
            const rawList = Array.isArray(p.tags)
              ? p.tags.map((x) => String(x ?? ""))
              : typeof p.tag === "string"
                ? p.tag.split(/[,，\n]+/)
                : [];
            const added: string[] = [];
            for (const raw of rawList) {
              const res = await this.store.addManualSessionTag(sid, raw, kind);
              if (res) added.push(res.name);
            }
            return {
              ok: true,
              value: {
                sessionId: sid,
                added,
                tags: this.store.listSessionTags(sid),
              },
            };
          } else if (op === "remove_session_tag") {
            const sid = String(p.sessionId ?? "").trim();
            if (!sid) {
              return { ok: false, error: { code: "invalid_session", message: "缺少 sessionId" } };
            }
            const sum = this.store.getSessionSummaries([sid])[sid];
            if (sum?.workspaceId && this.settingsStore.isOptOut(sum.workspaceId)) {
              return { ok: false, error: { code: "opt_out_workspace", message: "该工作区已排除索引，无法编辑标签" } };
            }
            const rawList = Array.isArray(p.tags)
              ? p.tags.map((x) => String(x ?? ""))
              : typeof p.tag === "string"
                ? [p.tag]
                : [];
            const removed: string[] = [];
            for (const raw of rawList) {
              if (await this.store.removeSessionTag(sid, raw)) {
                removed.push(raw);
              }
            }
            return {
              ok: true,
              value: {
                sessionId: sid,
                removed,
                tags: this.store.listSessionTags(sid),
              },
            };
          } else if (op === "set_session_tags") {
            const sid = String(p.sessionId ?? "").trim();
            if (!sid) {
              return { ok: false, error: { code: "invalid_session", message: "缺少 sessionId" } };
            }
            const sum = this.store.getSessionSummaries([sid])[sid];
            if (sum?.workspaceId && this.settingsStore.isOptOut(sum.workspaceId)) {
              return { ok: false, error: { code: "opt_out_workspace", message: "该工作区已排除索引，无法编辑标签" } };
            }
            const kind = p.kind === "service" || p.kind === "feature" ? p.kind : "concept";
            const desiredRaw = Array.isArray(p.tags) ? p.tags.map((x) => String(x ?? "").trim()).filter(Boolean) : [];
            const desiredLower = new Set(desiredRaw.map((t) => t.toLowerCase()));
            const current = this.store.listSessionTags(sid);
            for (const cur of current) {
              if (!desiredLower.has(cur.name.toLowerCase())) {
                await this.store.removeSessionTag(sid, cur.entityId);
              }
            }
            for (const t of desiredRaw) {
              await this.store.addManualSessionTag(sid, t, kind);
            }
            return {
              ok: true,
              value: {
                sessionId: sid,
                tags: this.store.listSessionTags(sid),
              },
            };
          } else if (op === "summarize_session") {
            if (!this.llmSummarizer) {
              return { ok: false, error: { code: "llm_unavailable", message: "LLM 摘要服务未启用" } };
            }
            const sid = String(p.sessionId ?? "").trim();
            const outcome = await this.llmSummarizer.summarizeSession(sid, {
              force: Boolean(p.force),
            });
            if (!outcome.ok) {
              return {
                ok: false,
                error: { code: "llm_summary_failed", message: outcome.reason ?? "LLM 摘要生成失败" },
              };
            }
            return { ok: true, value: outcome };
          } else if (op === "summarize_recent") {
            if (!this.llmSummarizer) {
              return { ok: false, error: { code: "llm_unavailable", message: "LLM 摘要服务未启用" } };
            }
            const limit = typeof p.limit === "number" ? p.limit : 15;
            const outcome = await this.llmSummarizer.summarizeRecent(limit);
            if (!outcome.ok) {
              return {
                ok: false,
                error: { code: "llm_summary_failed", message: outcome.reason ?? "批量 LLM 摘要失败" },
              };
            }
            return { ok: true, value: outcome };
          } else {
            return { ok: false, error: { code: "invalid_op", message: `Unknown curation op: ${op}` } };
          }
          return { ok: true, value: { applied: op } };
        }

        case "plan_mention": {
          const plan = planMentionInsertion({
            currentInputText: typeof p.currentInputText === "string" ? p.currentInputText : "",
            currentSessionId: typeof p.currentSessionId === "string" ? p.currentSessionId : "",
            selected: Array.isArray(p.selected)
              ? (p.selected as Array<{ sessionId: string; label: string }>)
              : [],
            maxReferences: this.getEffectiveMaxReferences(
              typeof p.maxReferences === "number" ? p.maxReferences : undefined,
            ),
          });
          return { ok: true, value: plan };
        }

        case "settings_get": {
          return {
            ok: true,
            value: {
              settings: this.settingsStore.get(),
              backend: this.backendMeta,
            },
          };
        }

        case "settings_update": {
          const prevOptOut = new Set(this.settingsStore.get().optOutWorkspaces);
          const updated = this.settingsStore.update(p as Partial<WeaveSettings>);
          // 敏感工作区开启 opt-out 时立即清除已有派生摘要与边（零残留）
          for (const wsId of updated.optOutWorkspaces) {
            if (!prevOptOut.has(wsId)) {
              this.store.purgeWorkspaceData(wsId);
            }
          }
          return { ok: true, value: { settings: updated } };
        }

        case "rebuild": {
          const res = await this.rebuildDerivedIndex();
          return { ok: true, value: res };
        }

        case "export_snapshot": {
          const snapshot = await this.store.exportSignedSnapshot();
          return { ok: true, value: snapshot };
        }

        default:
          return { ok: false, error: { code: "unknown_endpoint", message: `Unknown endpoint: ${endpoint}` } };
      }
    } catch (error) {
      return {
        ok: false,
        error: {
          code: "internal_error",
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  }
}
