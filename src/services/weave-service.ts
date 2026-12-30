import type {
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
  resolveRegisteredWorkspacePaths,
  type BackfillResult,
  type DshSessionIndexer,
  type DshSessionQueryLike,
  type DshWorkspaceRegistryLike,
} from "../indexer/session-sync.js";
import { normalizeWorkspacePath, redactSensitiveTokens } from "../shared/event-text.js";
import { inspectCwdGitInfo } from "../shared/git-context.js";
import { clampInt } from "../shared/rpc-protocol.js";
import { planMentionInsertion } from "./mention.js";
import type { StagedRefMode, StagedSessionRef } from "./reference-context.js";
import type { LlmSessionSummarizer } from "./llm-summarizer.js";
import type { SessionCleanupService } from "./session-cleanup.js";
import { WeaveSettingsStore, type WeaveSettings } from "./settings-store.js";
import { handleCurateRpc } from "./curate-handlers.js";
import { StagedRefsManager } from "./staged-refs.js";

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
  "cleanup_status",
  "cleanup_run",
  "cleanup_batches",
  "cleanup_action",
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
  sessionQuery?: DshSessionQueryLike;
  settingsStore?: WeaveSettingsStore;
  nativeSearch?: NativeSearchProvider;
  workspaceRegistry?: DshWorkspaceRegistryLike;
  llmSummarizer?: LlmSessionSummarizer;
  cleanupService?: SessionCleanupService;
  onSettingsUpdated?: (settings: WeaveSettings) => void;
  ruleConfig?: RuleExtractConfig;
  defaultMaxReferences?: number;
  backendMeta?: BackendMeta;
}

export class WeaveService {
  private readonly store: SqliteGraphStore;
  private readonly resolver: EntityResolver;
  private readonly conchAdapter?: ConchSnapshotAdapter;
  private readonly sessionIndexer?: DshSessionIndexer;
  private readonly sessionQuery?: DshSessionQueryLike;
  private readonly settingsStore: WeaveSettingsStore;
  private readonly nativeSearch?: NativeSearchProvider;
  private readonly workspaceRegistry?: DshWorkspaceRegistryLike;
  private readonly llmSummarizer?: LlmSessionSummarizer;
  private readonly cleanupService?: SessionCleanupService;
  private readonly onSettingsUpdated?: (settings: WeaveSettings) => void;
  private readonly baseRuleConfig: RuleExtractConfig;
  private readonly defaultMaxReferences: number;
  private readonly backendMeta: BackendMeta;
  private readonly stagedRefsManager: StagedRefsManager;
  private rebuildInflight: Promise<{
    replayedCurationOps: number;
    sessions?: BackfillResult;
    conch?: ConchSyncResult;
  }> | null = null;

  constructor(opts: WeaveServiceOptions) {
    this.store = opts.store;
    this.resolver = new EntityResolver(opts.store);
    this.conchAdapter = opts.conchAdapter;
    this.sessionIndexer = opts.sessionIndexer;
    this.sessionQuery = opts.sessionQuery;
    this.settingsStore =
      opts.settingsStore ??
      new WeaveSettingsStore(null, {
        enableL2Identifiers: Boolean(opts.ruleConfig?.enableL2Identifiers),
        customKeywords: opts.ruleConfig?.customKeywords ?? [],
      });
    this.nativeSearch = opts.nativeSearch;
    this.workspaceRegistry = opts.workspaceRegistry;
    this.llmSummarizer = opts.llmSummarizer;
    this.cleanupService = opts.cleanupService;
    this.onSettingsUpdated = opts.onSettingsUpdated;
    this.baseRuleConfig = opts.ruleConfig ?? {};
    this.defaultMaxReferences = opts.defaultMaxReferences ?? 3;
    this.backendMeta = opts.backendMeta ?? {
      backendId: "sqlite-v1",
      displayName: "Built-in SQLite (node:sqlite)",
      isCustomProvider: false,
    };
    this.stagedRefsManager = new StagedRefsManager({
      store: this.store,
      getEffectiveMaxReferences: () => this.getEffectiveMaxReferences(),
      isSessionOptOut: (sid) => this.isSessionOptOut(sid),
    });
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
    if (typeof requestOverride === "number" && Number.isFinite(requestOverride) && requestOverride > 0) {
      return clampInt(requestOverride, 1, 20, this.defaultMaxReferences);
    }
    const s = this.settingsStore.get();
    return clampInt(s.maxReferencesOverride ?? this.defaultMaxReferences, 1, 20, 3);
  }

  private isSessionOptOut(sessionId: string): boolean {
    const sid = sessionId.trim();
    if (!sid) return false;
    const meta = this.store.getSessionMeta(sid);
    if (meta?.optOut) return true;
    const sum = this.store.getSessionSummaries([sid])[sid];
    const wsId = meta?.workspaceId || sum?.workspaceId || "";
    const cwd = meta?.cwd || "";
    return Boolean(
      (wsId && this.settingsStore.isOptOut(wsId, cwd)) ||
        (cwd && this.settingsStore.isOptOut(cwd)),
    );
  }

  /**
   * 暂存某会话输入区左上角已挂载的引用卡片（最多 maxReferences 条，自动去重、排除当前会话与 opt-out 隐私会话）
   */
  setStagedRefs(targetSessionId: string, refs: StagedSessionRef[]): StagedSessionRef[] {
    return this.stagedRefsManager.setStagedRefs(targetSessionId, refs);
  }

  getStagedRefs(targetSessionId: string): StagedSessionRef[] {
    return this.stagedRefsManager.getStagedRefs(targetSessionId);
  }

  getAllStagedReferencedSessionIds(): Set<string> {
    return this.stagedRefsManager.getAllReferencedSessionIds();
  }

  /**
   * 分层按需引用上下文注入（agent/pre-step 内层，委派至 StagedRefsManager）
   */
  applyStagedRefsToStepMessages(
    targetSessionId: string,
    messages: unknown[],
    opts?: { hasReadTool?: boolean },
  ): Promise<unknown[]> {
    return this.stagedRefsManager.applyToStepMessages(targetSessionId, messages, opts);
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

    const safeTitle = redactSensitiveTokens(input.title);
    const fallbackSummary = redactSensitiveTokens(
      input.summary?.trim() ||
        input.texts.find((t) => t.trim().length > 0)?.trim().slice(0, 160) ||
        safeTitle,
    );

    this.store.upsertSessionSummary({
      sessionId: input.sessionId,
      workspaceId: input.workspaceId,
      title: safeTitle,
      summary: fallbackSummary,
      decision: redactSensitiveTokens(input.decision?.trim() || fallbackSummary.slice(0, 100)),
      tagsText: tagNames.join(" "),
      files,
      capturedThroughSeq: input.capturedThroughSeq ?? 0,
      updatedAt: now,
    });
  }

  async syncConch(opts?: { force?: boolean }): Promise<ConchSyncResult> {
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
    return this.conchAdapter.syncOnce(opts);
  }

  async rebuildDerivedIndex(): Promise<{
    replayedCurationOps: number;
    sessions?: BackfillResult;
    conch?: ConchSyncResult;
  }> {
    if (this.rebuildInflight) return this.rebuildInflight;
    const run = (async () => {
      this.store.clearDerivedCacheForRebuild();
      const sessions = this.sessionIndexer
        ? await this.sessionIndexer.syncAllSessions({ forceFull: true })
        : undefined;
      if (sessions && !sessions.ok) {
        throw new Error(`Rebuild session sync failed: ${sessions.detail}`);
      }
      const conch = this.conchAdapter ? await this.syncConch({ force: true }) : undefined;
      // 回放前重新读取最新整理日志，确保重建窗口内并发写入的人工整理不丢失
      const latestOps = await this.store.listCurationLog();
      if (latestOps.length > 0) {
        await this.store.replayCurationLog(latestOps);
      }
      return {
        replayedCurationOps: latestOps.length,
        sessions,
        conch,
      };
    })();
    this.rebuildInflight = run;
    try {
      return await run;
    } finally {
      if (this.rebuildInflight === run) this.rebuildInflight = null;
    }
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
          const llmStatus = this.llmSummarizer
            ? await this.llmSummarizer.getStatusAsync()
            : {
                available: false,
                cachedSummaries: this.store.countLlmSummaries(),
                eligibleSessions: this.store.countEligibleSessionsForLlmSummary(),
                pendingIdleCount: 0,
              };
          return {
            ok: true,
            value: {
              store: storeHealth,
              stats,
              backend: this.backendMeta,
              conch: conchState,
              sessionsSync: sessionSyncState,
              llm: llmStatus,
              defaultMaxReferences: this.getEffectiveMaxReferences(),
              defaultMaxHops: this.settingsStore.get().defaultMaxHops,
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
              limit: clampInt(p.limit, 1, 200, 30),
            },
            this.nativeSearch,
            { isOptOut: (wsId, cwd) => this.settingsStore.isOptOut(wsId, cwd) },
          );
          return { ok: true, value: result };
        }

        case "subgraph": {
          const query: SubgraphQuery = {
            seedSessionIds: Array.isArray(p.seedSessionIds)
              ? p.seedSessionIds
                  .filter((x): x is string => typeof x === "string")
                  .map((s) => s.trim())
                  .filter((sid) => Boolean(sid) && !this.isSessionOptOut(sid))
                  .slice(0, 10)
              : [],
            workspaceId: typeof p.workspaceId === "string" ? p.workspaceId : "",
            maxHops:
              p.maxHops === 1 || p.maxHops === 2
                ? p.maxHops
                : this.settingsStore.get().defaultMaxHops,
            includeArchived: Boolean(p.includeArchived),
            crossWorkspace: Boolean(p.crossWorkspace),
            agentFilter: typeof p.agentFilter === "string" ? p.agentFilter : undefined,
            limit: clampInt(p.limit, 1, 200, 36),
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
            sessionIds: Array.isArray(p.sessionIds)
              ? p.sessionIds
                  .filter((x): x is string => typeof x === "string")
                  .map((s) => s.trim())
                  .filter(Boolean)
                  .slice(0, 40)
              : undefined,
            queryLabel: typeof p.queryLabel === "string" ? p.queryLabel : undefined,
            includeArchived: Boolean(p.includeArchived),
            limit: clampInt(p.limit, 6, 40, 12),
          });
          return { ok: true, value: overview };
        }

        case "hover_meta": {
          const ids = Array.isArray(p.sessionIds)
            ? p.sessionIds
                .filter((x): x is string => typeof x === "string")
                .map((s) => s.trim())
                .filter(Boolean)
                .slice(0, 50)
            : [];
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
              gitBranch?: string;
              gitWorktree?: string;
            }
          > = {};
          const conchEnabled = this.settingsStore.get().enableConchSync;
          for (const id of ids) {
            const sum = Object.hasOwn(summaries, id) ? summaries[id] : undefined;
            const meta = this.store.getSessionMeta(id);
            const gitInfo = inspectCwdGitInfo(meta?.cwd || sum?.workspaceId);
            const ents = Object.hasOwn(entityMap, id) ? entityMap[id] : [];
            const entityEnts = ents.filter((e) => e.kind !== "external_session").slice(0, 3);
            const tags = entityEnts.map((e) => e.canonicalName);
            const tagItems = entityEnts.map((e) => ({ name: e.canonicalName, kind: e.kind }));
            const agentMap = new Map<string, string>();
            if (conchEnabled) {
              for (const e of ents) {
                if (e.kind !== "external_session") continue;
                const agentKey = String(e.metadata?.agent ?? "").trim().toLowerCase();
                const displayName = String(e.metadata?.agentDisplayName ?? e.metadata?.agent ?? "").trim();
                if (displayName && !agentMap.has(agentKey || displayName)) {
                  agentMap.set(agentKey || displayName, displayName);
                }
              }
            }
            const agents = [...agentMap.values()];
            const agentKeys = [...agentMap.entries()].map(([agent, displayName]) => ({ agent, displayName }));
            if (sum || tags.length > 0 || agents.length > 0 || gitInfo?.branch || gitInfo?.worktreeName) {
              items[id] = {
                summary: sum?.summary ?? "",
                decision: sum?.decision || undefined,
                summarySource: sum?.summarySource ?? "rule",
                tags,
                tagItems,
                agents,
                agentKeys,
                file: sum?.files?.[0],
                gitBranch: gitInfo?.branch,
                gitWorktree: gitInfo?.worktreeName,
              };
            }
          }
          return { ok: true, value: { items } };
        }

        case "top_entities": {
          const wsId = typeof p.workspaceId === "string" && p.workspaceId ? p.workspaceId : null;
          const limit = clampInt(p.limit, 1, 100, 50);
          const kindFilter = typeof p.kindFilter === "string" ? p.kindFilter : undefined;
          const entities = await this.store.listWorkspaceTopEntities(wsId, limit, kindFilter, {
            customKeywords: this.settingsStore.get().customKeywords,
          });
          return { ok: true, value: { entities } };
        }

        case "workspaces": {
          const rawWorkspaces = this.store.listWorkspaces();
          const optOutList = this.settingsStore.get().optOutWorkspaces;
          const isWsOptOut = (ws: string) => this.settingsStore.isOptOut(ws);
          const registered = this.workspaceRegistry?.list?.() ?? [];
          const shortName = (ws: string) => {
            const parts = ws.split(/[\\/]+/).filter(Boolean);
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
            // 对齐 DSH 宿主实际注册的工作区表（兼容 v2 reg.path 与 v3 defaultEnvironmentId + environments + sessionIds）
            const titleByNormKey = new Map<string, string>();
            const allowedNormKeys = new Set<string>();
            const ownedSessionTitleBySid = new Map<string, string>();
            const regSessionIds: string[] = [];

            for (const reg of registered) {
              const paths = resolveRegisteredWorkspacePaths(reg, this.workspaceRegistry);
              const id = reg.id?.trim();
              const title = reg.title?.trim() || (paths[0] ? shortName(paths[0]) : id || "");
              for (const dirPath of paths) {
                const np = normalizeWorkspacePath(dirPath);
                if (!np) continue;
                allowedNormKeys.add(np);
                if (title && !titleByNormKey.has(np)) titleByNormKey.set(np, title);
              }
              if (id) {
                const nid = normalizeWorkspacePath(id);
                allowedNormKeys.add(nid);
                if (title && !titleByNormKey.has(nid)) titleByNormKey.set(nid, title);
              }
              if (Array.isArray(reg.sessionIds) && reg.sessionIds.length > 0) {
                for (const rawSid of reg.sessionIds) {
                  const sid = typeof rawSid === "string" ? rawSid.trim() : "";
                  if (!sid || ownedSessionTitleBySid.has(sid)) continue;
                  ownedSessionTitleBySid.set(sid, title);
                  regSessionIds.push(sid);
                }
              }
            }

            // v3 工作区成员归属不再受单目录限制：将已记账会话所在的非临时 workspace_id 一并纳入白名单
            if (regSessionIds.length > 0) {
              const ownedMetas = this.store.getSessionMetaBatch(regSessionIds);
              for (const [sid, meta] of Object.entries(ownedMetas)) {
                const ws = meta?.workspaceId?.trim();
                if (!ws || isEphemeralWorkspacePath(ws)) continue;
                const normWs = normalizeWorkspacePath(ws);
                if (!normWs) continue;
                allowedNormKeys.add(normWs);
                const regTitle = ownedSessionTitleBySid.get(sid);
                if (regTitle && !titleByNormKey.has(normWs)) {
                  titleByNormKey.set(normWs, regTitle);
                }
              }
            } else if (typeof this.workspaceRegistry?.resolveBySession === "function") {
              // 若未暴露 sessionIds 列表但提供 resolveBySession，则抽样查验未命中的本地工作区归属
              const knownSessionIds = this.store.getAllSessionIds();
              if (knownSessionIds.length > 0) {
                const metas = this.store.getSessionMetaBatch(knownSessionIds);
                for (const [sid, meta] of Object.entries(metas)) {
                  const ws = meta?.workspaceId?.trim();
                  if (!ws || isEphemeralWorkspacePath(ws)) continue;
                  const normWs = normalizeWorkspacePath(ws);
                  if (!normWs || allowedNormKeys.has(normWs)) continue;
                  try {
                    const owner = this.workspaceRegistry.resolveBySession(sid);
                    if (owner) {
                      const ownerPaths = resolveRegisteredWorkspacePaths(owner, this.workspaceRegistry);
                      const ownerTitle =
                        owner.title?.trim() || (ownerPaths[0] ? shortName(ownerPaths[0]) : owner.id?.trim() || "");
                      allowedNormKeys.add(normWs);
                      if (ownerTitle && !titleByNormKey.has(normWs)) {
                        titleByNormKey.set(normWs, ownerTitle);
                      }
                    }
                  } catch {
                    // Ignore lookup failure
                  }
                }
              }
            }
            const byNormWsId = new Map(
              rawWorkspaces.map((w) => [normalizeWorkspacePath(w.workspaceId), w]),
            );
            const mergedNormKeys = new Set<string>();
            workspaces = [];
            for (const w of rawWorkspaces) {
              const normId = normalizeWorkspacePath(w.workspaceId);
              const optedOut = w.optOut || isWsOptOut(w.workspaceId);
              if (!allowedNormKeys.has(normId) && !optedOut) continue;
              if (w.sessionCount === 0 && !optedOut) continue;
              mergedNormKeys.add(normId);
              workspaces.push({
                ...w,
                displayName: titleByNormKey.get(normId) ?? shortName(w.workspaceId),
                optOut: optedOut,
              });
            }
            // 已显式 opt-out 的注册工作区（派生库已清空）仍保留在设置页以便取消排除
            for (const optId of optOutList) {
              const normOpt = normalizeWorkspacePath(optId);
              if (!normOpt || mergedNormKeys.has(normOpt)) continue;
              mergedNormKeys.add(normOpt);
              const existing = byNormWsId.get(normOpt);
              workspaces.push({
                workspaceId: existing?.workspaceId ?? optId,
                displayName: titleByNormKey.get(normOpt) ?? shortName(optId),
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
                  (w.sessionCount > 0 || w.optOut || isWsOptOut(w.workspaceId)),
              )
              .map((w) => ({
                ...w,
                displayName: shortName(w.workspaceId),
                optOut: w.optOut || isWsOptOut(w.workspaceId),
              }));
          }

          return {
            ok: true,
            value: {
              workspaces,
              agents: this.settingsStore.get().enableConchSync ? this.store.listAgents() : [],
            },
          };
        }

        case "sync_conch": {
          const res = await this.syncConch();
          return { ok: true, value: res };
        }

        case "curate": {
          return handleCurateRpc(p, {
            store: this.store,
            sessionQuery: this.sessionQuery,
            llmSummarizer: this.llmSummarizer,
            isSessionOptOut: (sid) => this.isSessionOptOut(sid),
            setStagedRefs: (targetSid, refs) => this.setStagedRefs(targetSid, refs),
            getStagedRefs: (targetSid) => this.getStagedRefs(targetSid),
          });
        }

        case "plan_mention": {
          const safeSelected = Array.isArray(p.selected)
            ? p.selected
                .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"))
                .map((x) => ({
                  sessionId: typeof x.sessionId === "string" ? x.sessionId.trim() : "",
                  label: typeof x.label === "string" ? x.label : "",
                }))
                .filter((x) => Boolean(x.sessionId) && !this.isSessionOptOut(x.sessionId))
            : [];
          const plan = planMentionInsertion({
            currentInputText: typeof p.currentInputText === "string" ? p.currentInputText : "",
            currentSessionId: typeof p.currentSessionId === "string" ? p.currentSessionId : "",
            selected: safeSelected,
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
          const prevSettings = this.settingsStore.get();
          const prevOptOut = new Set(prevSettings.optOutWorkspaces);
          const updated = this.settingsStore.update(p as Partial<WeaveSettings>);
          if (prevSettings.enableLlmSummary && !updated.enableLlmSummary) {
            this.llmSummarizer?.cancelPending();
          }
          // 关闭 Conch 协同时立即清理已派生的跨 Agent 实体与边；重新开启时立即同步回来
          if (prevSettings.enableConchSync && !updated.enableConchSync) {
            this.store.purgeConchData();
          } else if (!prevSettings.enableConchSync && updated.enableConchSync) {
            try {
              await this.syncConch({ force: true });
            } catch {
              // 同步失败不影响配置保存返回
            }
          }
          // 敏感工作区开启 opt-out 时立即清除已有派生摘要、LLM 缓存与边，并取消待跑定时任务
          for (const wsId of updated.optOutWorkspaces) {
            if (!prevOptOut.has(wsId)) {
              this.store.purgeWorkspaceData(wsId);
              this.llmSummarizer?.cancelPendingForWorkspace(wsId);
            }
          }
          // 自定义关键词或 L2 实体提取开关变更时，立即对存量会话做一次无损规则重扫（保留 LLM 摘要与人工整理）
          const keywordsChanged =
            JSON.stringify(prevSettings.customKeywords) !== JSON.stringify(updated.customKeywords);
          const l2Changed = prevSettings.enableL2Identifiers !== updated.enableL2Identifiers;
          if ((keywordsChanged || l2Changed) && this.sessionIndexer) {
            try {
              await this.sessionIndexer.syncAllSessions({ forceFull: true });
            } catch {
              // 存量规则补扫失败不影响配置保存返回
            }
          }
          if (l2Changed && !updated.enableL2Identifiers) {
            this.store.purgeOrphanL2Entities();
          }
          this.onSettingsUpdated?.(updated);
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

        case "cleanup_status": {
          if (!this.cleanupService) {
            return {
              ok: false,
              error: { code: "cleanup_unavailable", message: "会话清理服务未启用" },
            };
          }
          const st = await this.cleanupService.getStatusAsync();
          return { ok: true, value: st };
        }

        case "cleanup_run": {
          if (!this.cleanupService) {
            return {
              ok: false,
              error: { code: "cleanup_unavailable", message: "会话清理服务未启用" },
            };
          }
          const dryRun = Boolean(p.dryRun);
          const workspaceId =
            typeof p.workspaceId === "string" && p.workspaceId.trim()
              ? p.workspaceId.trim()
              : undefined;
          const result = await this.cleanupService.runCleanup({
            dryRun,
            source: "manual",
            workspaceId,
          });
          return { ok: true, value: result };
        }

        case "cleanup_batches": {
          const limit = clampInt(p.limit, 1, 100, 30);
          return {
            ok: true,
            value: {
              batches: this.store.listCleanupBatches(limit),
              dismissals: this.store.listCleanupDismissals(),
            },
          };
        }

        case "cleanup_action": {
          if (!this.cleanupService) {
            return {
              ok: false,
              error: { code: "cleanup_unavailable", message: "会话清理服务未启用" },
            };
          }
          const action = typeof p.action === "string" ? p.action.trim() : "";
          const sid = typeof p.sessionId === "string" ? p.sessionId.trim() : "";
          const batchId = typeof p.batchId === "string" ? p.batchId.trim() : "";

          if (action === "apply_preview") {
            const res = await this.cleanupService.applyPreviewSession(sid);
            if (!res.ok) {
              return {
                ok: false,
                error: { code: "archive_failed", message: res.reason ?? "归档失败" },
              };
            }
            return { ok: true, value: res };
          }
          if (action === "restore_item") {
            const res = await this.cleanupService.restoreSession(sid, {
              batchId: batchId || undefined,
              permanentKeep: Boolean(p.permanentKeep),
              titleHint: typeof p.titleHint === "string" ? p.titleHint : undefined,
            });
            if (!res.ok) {
              return {
                ok: false,
                error: { code: "restore_failed", message: res.reason ?? "还原失败" },
              };
            }
            return { ok: true, value: res };
          }
          if (action === "restore_batch") {
            const res = await this.cleanupService.restoreBatch(batchId);
            if (!res.ok) {
              return {
                ok: false,
                error: { code: "restore_failed", message: res.reason ?? "整批还原失败" },
              };
            }
            return { ok: true, value: res };
          }
          if (action === "dismiss") {
            if (!sid) {
              return { ok: false, error: { code: "invalid_session", message: "缺少 sessionId" } };
            }
            const res = this.cleanupService.dismissSession(sid, {
              titleHint: typeof p.titleHint === "string" ? p.titleHint : undefined,
              reason: typeof p.reason === "string" ? p.reason : undefined,
            });
            return { ok: true, value: res };
          }
          if (action === "undismiss") {
            if (!sid) {
              return { ok: false, error: { code: "invalid_session", message: "缺少 sessionId" } };
            }
            const res = this.cleanupService.undismissSession(sid);
            return { ok: true, value: res };
          }
          if (action === "check_dismissed") {
            if (!sid) {
              return { ok: false, error: { code: "invalid_session", message: "缺少 sessionId" } };
            }
            return { ok: true, value: { sessionId: sid, dismissed: this.cleanupService.isDismissed(sid) } };
          }
          return {
            ok: false,
            error: { code: "invalid_action", message: `Unknown cleanup action: ${action}` },
          };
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
