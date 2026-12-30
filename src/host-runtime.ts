import { homedir } from "node:os";
import { join } from "node:path";
import { resolveDshHome } from "@deepseek-ai/dsh-home-paths";
import { ConchSnapshotAdapter } from "./indexer/conch-adapter.js";
import type { NativeSearchProvider } from "./indexer/search.js";
import {
  DshSessionIndexer,
  isInternalBackgroundSession,
  type DshSessionEventLike,
  type DshSessionHeaderLike,
  type DshSessionQueryLike,
  type DshWorkspaceRegistryLike,
} from "./indexer/session-sync.js";
import {
  bindAuxiliaryModelSlot,
  type DshAuxiliaryModelServiceLike,
  type DshAuxiliarySlotLike,
  type DshDefaultModelServiceLike,
  type DshLlmServiceLike,
} from "./services/auxiliary-route.js";
import { LlmSessionSummarizer } from "./services/llm-summarizer.js";
import {
  AUXILIARY_CLEANUP_TASK,
  SessionCleanupService,
  type DshSessionsServiceLike,
} from "./services/session-cleanup.js";
import {
  createManageSessionTagsTool,
  createReadWeaveSessionTool,
  type DshToolsServiceLike,
} from "./services/reference-context.js";
import {
  createGetWeaveRelationsTool,
  createSearchWeaveSessionsTool,
  type WeaveAgentToolDeps,
} from "./services/agent-tools.js";
import { createWeaveMcpServer, type WeaveMcpRuntime } from "./mcp/server.js";
import { WeaveSettingsStore } from "./services/settings-store.js";
import {
  WeaveService,
  type BackendMeta,
  type WeaveEndpoint,
  type WeaveResult,
} from "./services/weave-service.js";
import type { GraphStoreProvider } from "./store/graph-store.js";
import { SqliteGraphStore } from "./store/sqlite-store.js";
import { PLUGIN_VERSION } from "./version.js";
import type { DshConnectionLike } from "./api.js";

export interface WeavePluginConfig {
  dbPath?: string;
  settingsPath?: string;
  conchDbPath?: string;
  enableConchSync?: boolean;
  enableL2Identifiers?: boolean;
  defaultMaxReferences?: number;
  hotReload?: boolean;
  runtimeModulePath?: string;
  enableMcp?: boolean;
  mcpHost?: string;
  mcpPort?: number;
}

export interface DshCommandsServiceLike {
  register?(command: {
    name: string;
    description: string;
    recordInput?: boolean;
    handler: (invocation: {
      rawInput?: string;
      agent?: { session?: { id?: string; header?: { id?: string } } };
    }) =>
      | Promise<{ kind: "success" | "error"; text?: string }>
      | { kind: "success" | "error"; text?: string };
  }): (() => void) | void;
}

export interface DshSessionSearchHitLike {
  sessionId?: string;
  id?: string;
  title?: string;
  cwd?: string;
  workspaceId?: string;
  createdAt?: number;
  updatedAt?: number;
  match?: {
    field?: string;
    seq?: number | null;
    time?: number;
    snippet?: string;
  };
}

export interface DshSessionSearchServiceLike {
  capabilities?(): { enabled?: boolean; maxLimit?: number };
  search?(
    query: { query: string; limit?: number },
    options?: { signal?: AbortSignal; preferContentExcerpt?: boolean },
  ): Promise<{ items?: readonly DshSessionSearchHitLike[] }>;
}

/**
 * 构建宿主原生全文搜索适配器：
 * - DSH 0.4.0+ 优先调用 `ctx.get("sessionSearch").search({ query, limit })`（原生支持 CJK 子串检索）
 * - 当 `sessionSearch` 不可用、`capabilities().enabled === false` 或 `search()` 抛错时，回退调用
 *   `ctx.sessionQuery.searchSessions({ query, limit })`
 * - 按 `@deepseek-ai/dsh-session-query` 真实契约提取 `SessionSearchPage<SessionSearchHit>`
 *   （`{ items: [{ header: { id, cwd, createdAt }, bestMatch: { sessionId, time, snippet } }] }`），
 *   同时兼容数组 / `{ hits }` 及旧字段形态
 */
export function createNativeSearchProvider(deps: {
  getSessionSearch?: () => DshSessionSearchServiceLike | undefined;
  sessionQuery?: DshSessionQueryLike;
}): NativeSearchProvider {
  return {
    async searchSessions(query, limit) {
      let sessionSearchError: unknown;
      const sessionSearch = deps.getSessionSearch?.();
      if (sessionSearch && typeof sessionSearch.search === "function") {
        try {
          const caps = sessionSearch.capabilities?.();
          if (caps?.enabled !== false) {
            const maxLimit =
              typeof caps?.maxLimit === "number" && Number.isFinite(caps.maxLimit) && caps.maxLimit > 0
                ? Math.floor(caps.maxLimit)
                : limit;
            const res = await sessionSearch.search(
              { query, limit: Math.min(limit, maxLimit) },
              { preferContentExcerpt: true },
            );
            const items = Array.isArray(res?.items) ? res.items : [];
            return items
              .map((item) => ({
                sessionId: String(item.sessionId ?? item.id ?? ""),
                workspaceId:
                  typeof item.workspaceId === "string"
                    ? item.workspaceId
                    : typeof item.cwd === "string"
                      ? item.cwd
                      : undefined,
                title: typeof item.title === "string" ? item.title : undefined,
                snippet: typeof item.match?.snippet === "string" ? item.match.snippet : undefined,
                updatedAt:
                  typeof item.match?.time === "number"
                    ? item.match.time
                    : typeof item.updatedAt === "number"
                      ? item.updatedAt
                      : typeof item.createdAt === "number"
                        ? item.createdAt
                        : undefined,
              }))
              .filter((item) => item.sessionId.length > 0);
          }
        } catch (err) {
          sessionSearchError = err;
        }
      }

      if (deps.sessionQuery?.searchSessions) {
        const raw = await deps.sessionQuery.searchSessions({ query, limit });
        const rows: ReadonlyArray<Record<string, unknown>> = Array.isArray(raw)
          ? raw
          : raw && typeof raw === "object" && "items" in raw && Array.isArray(raw.items)
            ? raw.items
            : raw && typeof raw === "object" && "hits" in raw && Array.isArray(raw.hits)
              ? raw.hits
              : [];
        return rows
          .map((r) => {
            const headerObj =
              r.header && typeof r.header === "object"
                ? (r.header as Record<string, unknown>)
                : r.session && typeof r.session === "object"
                  ? (r.session as Record<string, unknown>)
                  : undefined;
            const matchObj =
              r.bestMatch && typeof r.bestMatch === "object"
                ? (r.bestMatch as Record<string, unknown>)
                : r.match && typeof r.match === "object"
                  ? (r.match as Record<string, unknown>)
                  : undefined;
            const sessionId = String(
              (typeof headerObj?.id === "string" && headerObj.id) ||
                (typeof matchObj?.sessionId === "string" && matchObj.sessionId) ||
                (typeof r.sessionId === "string" && r.sessionId) ||
                (typeof r.id === "string" && r.id) ||
                "",
            );
            const ws =
              typeof r.workspaceId === "string" && r.workspaceId
                ? r.workspaceId
                : typeof headerObj?.workspaceId === "string" && headerObj.workspaceId
                  ? headerObj.workspaceId
                  : typeof headerObj?.cwd === "string" && headerObj.cwd
                    ? headerObj.cwd
                    : typeof r.cwd === "string" && r.cwd
                      ? r.cwd
                      : undefined;
            const snippet =
              typeof matchObj?.snippet === "string"
                ? matchObj.snippet
                : typeof r.snippet === "string"
                  ? r.snippet
                  : undefined;
            const updatedAt =
              typeof matchObj?.time === "number"
                ? matchObj.time
                : typeof r.updatedAt === "number"
                  ? r.updatedAt
                  : typeof headerObj?.updatedAt === "number"
                    ? headerObj.updatedAt
                    : typeof headerObj?.createdAt === "number"
                      ? headerObj.createdAt
                      : undefined;
            return {
              sessionId,
              workspaceId: ws,
              title: typeof r.title === "string" ? r.title : undefined,
              snippet,
              updatedAt,
            };
          })
          .filter((item) => item.sessionId.length > 0);
      }

      if (sessionSearchError !== undefined) {
        throw sessionSearchError;
      }

      return [];
    },
  };
}

export interface HostContextLike {
  connection: DshConnectionLike;
  sessionQuery?: DshSessionQueryLike;
  sessionSearch?: DshSessionSearchServiceLike;
  auxiliaryModel?: DshAuxiliaryModelServiceLike;
  workspaceRegistry?: DshWorkspaceRegistryLike;
  sessionGraphStoreProvider?: GraphStoreProvider;
  commands?: DshCommandsServiceLike;
  logger?: {
    info?(...args: unknown[]): void;
    warn?(...args: unknown[]): void;
  };
  provide?(name: string, value: unknown): void;
  get?(name: string): unknown;
  on?(event: string, listener: (...args: unknown[]) => void): () => void;
  inject?(
    services: string[],
    callback: (scope: HostContextLike) => void,
  ): (() => void) | { dispose?(): void } | void;
  effect?(callback: () => void | (() => void | Promise<void>)): void;
}

export interface WeaveHostRuntime {
  readonly service: WeaveService;
  readonly ready: Promise<void>;
  call(endpoint: WeaveEndpoint, payload: unknown): Promise<WeaveResult>;
  dispose(): Promise<void>;
}

function extractHeaderFromSessionObj(session: unknown): DshSessionHeaderLike | null {
  if (!session || typeof session !== "object") return null;
  const s = session as Record<string, unknown>;
  const header = (s.header && typeof s.header === "object" ? s.header : s) as Record<string, unknown>;
  const id = typeof header.id === "string" ? header.id : typeof s.id === "string" ? s.id : "";
  if (!id) return null;
  return {
    id,
    cwd: typeof header.cwd === "string" ? header.cwd : undefined,
    workspaceId: typeof header.workspaceId === "string" ? header.workspaceId : undefined,
    parentSession: typeof header.parentSession === "string" ? header.parentSession : null,
    origin: typeof header.origin === "string" ? header.origin : undefined,
    forkSeq: typeof header.forkSeq === "number" ? header.forkSeq : undefined,
    createdAt: typeof header.createdAt === "number" ? header.createdAt : undefined,
    updatedAt: typeof header.updatedAt === "number" ? header.updatedAt : undefined,
  };
}

function expandHomePath(p: string): string {
  const trimmed = p.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return join(homedir(), trimmed.slice(2));
  }
  return trimmed;
}

/**
 * 可热重载的 Host 运行时单元（由 tsdown 打包为单文件 ESM lib/host-runtime.js）。
 * 代理壳 src/index.ts 在文件变更时调用旧实例 dispose() 后动态 import 新版本。
 */
export function createWeaveHostRuntime(
  ctx: HostContextLike,
  config: WeavePluginConfig = {},
): WeaveHostRuntime {
  const dshHome = resolveDshHome();
  const dataDir = join(dshHome, "plugins", "session-weave");
  const dbPath = config.dbPath ? expandHomePath(config.dbPath) : join(dataDir, "graph.db");
  const settingsPath = config.settingsPath
    ? expandHomePath(config.settingsPath)
    : join(dataDir, "settings.json");
  const conchDbPath = config.conchDbPath
    ? expandHomePath(config.conchDbPath)
    : join(dshHome, "agent-relay", "agent-relay.sqlite");

  const settingsStore = new WeaveSettingsStore(settingsPath, {
    ...(config.enableConchSync !== undefined ? { enableConchSync: config.enableConchSync } : {}),
    ...(config.enableL2Identifiers !== undefined
      ? { enableL2Identifiers: config.enableL2Identifiers }
      : {}),
  });

  // v1 默认使用单文件 SQLite 派生库；后续自定义图库可通过 Cordis Provider 接入 GraphStore SPI
  const store = new SqliteGraphStore(dbPath);
  const customProvider =
    typeof ctx.get === "function"
      ? (ctx.get("sessionGraphStoreProvider") as GraphStoreProvider | undefined)
      : undefined;
  const backendMeta: BackendMeta = customProvider
    ? {
        backendId: customProvider.backendId,
        displayName: `${customProvider.displayName} (SPI Provider detected; SQLite cache active)`,
        isCustomProvider: true,
      }
    : {
        backendId: "sqlite-v1",
        displayName: "Built-in SQLite (node:sqlite)",
        isCustomProvider: false,
      };

  const conchAdapter = new ConchSnapshotAdapter(conchDbPath, store, settingsStore);
  const sessionIndexer = new DshSessionIndexer({
    store,
    settingsStore,
    sessionQuery: ctx.sessionQuery,
    workspaceRegistry: ctx.workspaceRegistry,
  });

  const getSessionSearch = (): DshSessionSearchServiceLike | undefined =>
    ctx.sessionSearch ??
    (typeof ctx.get === "function"
      ? (ctx.get("sessionSearch") as DshSessionSearchServiceLike | undefined)
      : undefined);

  const nativeSearch: NativeSearchProvider | undefined =
    typeof ctx.get === "function" || ctx.sessionSearch || ctx.sessionQuery?.searchSessions
      ? createNativeSearchProvider({
          getSessionSearch,
          sessionQuery: ctx.sessionQuery,
        })
      : undefined;

  const getAuxiliaryModel = (): DshAuxiliaryModelServiceLike | undefined =>
    ctx.auxiliaryModel ??
    (typeof ctx.get === "function"
      ? (ctx.get("auxiliaryModel") as DshAuxiliaryModelServiceLike | undefined)
      : undefined);

  let auxiliarySlot: DshAuxiliarySlotLike | undefined;
  let cleanupAuxiliarySlot: DshAuxiliarySlotLike | undefined;

  const getLlm = (): DshLlmServiceLike | undefined =>
    typeof ctx.get === "function" ? (ctx.get("llm") as DshLlmServiceLike | undefined) : undefined;
  const getDefaultModel = (): DshDefaultModelServiceLike | undefined =>
    typeof ctx.get === "function"
      ? (ctx.get("agentDefaultModel") as DshDefaultModelServiceLike | undefined)
      : undefined;
  const getSessions = (): DshSessionsServiceLike | undefined =>
    typeof ctx.get === "function"
      ? (ctx.get("sessions") as DshSessionsServiceLike | undefined)
      : undefined;

  const llmSummarizer = new LlmSessionSummarizer({
    store,
    settingsStore,
    sessionQuery: ctx.sessionQuery,
    getLlm,
    getDefaultModel,
    getAuxiliarySlot: () => auxiliarySlot,
    getAuxiliaryModel,
    getRecentTurns: () => settingsStore.get().llmSummaryTurns,
  });

  let serviceRef: WeaveService | null = null;
  let nextAutoCleanupAt: number | null = null;

  const cleanupService = new SessionCleanupService({
    store,
    settingsStore,
    sessionQuery: ctx.sessionQuery,
    workspaceRegistry: ctx.workspaceRegistry,
    getSessions,
    getLlm,
    getDefaultModel,
    getAuxiliarySlot: () => cleanupAuxiliarySlot,
    getAuxiliaryModel,
    getStagedReferencedSessionIds: () =>
      serviceRef?.getAllStagedReferencedSessionIds() ?? new Set<string>(),
  });

  const refreshCleanupSchedule = () => {
    const cs = settingsStore.get().cleanup;
    if (!cs.enabled) {
      nextAutoCleanupAt = null;
      cleanupService.setNextAutoRunAt(null);
      return;
    }
    const now = Date.now();
    const intervalMs = cs.intervalHours * 3_600_000;
    if (nextAutoCleanupAt === null || nextAutoCleanupAt - now > intervalMs) {
      nextAutoCleanupAt = now + Math.min(120_000, intervalMs);
    }
    cleanupService.setNextAutoRunAt(nextAutoCleanupAt);
  };

  const service = new WeaveService({
    store,
    conchAdapter,
    sessionIndexer,
    sessionQuery: ctx.sessionQuery,
    settingsStore,
    nativeSearch,
    workspaceRegistry: ctx.workspaceRegistry,
    llmSummarizer,
    cleanupService,
    onSettingsUpdated: () => refreshCleanupSchedule(),
    defaultMaxReferences: config.defaultMaxReferences ?? 3,
    backendMeta,
  });
  serviceRef = service;

  let disposed = false;
  const eventDisposers: Array<() => void> = [];

  // DSH 0.4.0+ 优先通过官方公开静态 API `AuxiliaryModel.bindSlot(scope, task, "builtin")` 绑定辅助模型槽位，
  // 自动继承共享辅助模型 / automatic 候选路由与 lowest 推理档；无 auxiliaryModel 的旧宿主自动静默跳过并回退默认模型
  const AUXILIARY_SUMMARY_TASK = {
    id: "session-weave-summary",
    label: {
      en: "Session Weave summaries",
      zh: "鲸织会话摘要",
    },
    defaultModel: "auxiliary" as const,
    defaultEffort: "lowest" as const,
    notice: "sessionLog" as const,
  };
  const bindAuxiliarySlots = (scope: HostContextLike): void => {
    try {
      const sumSlot = bindAuxiliaryModelSlot(scope, AUXILIARY_SUMMARY_TASK, "builtin");
      if (sumSlot) {
        auxiliarySlot = sumSlot;
        llmSummarizer.invalidateResolvedModel();
      }
    } catch (err) {
      ctx.logger?.warn?.("[session-weave] bind auxiliaryModel summary slot skipped: %s", String(err));
    }
    try {
      const cleanSlot = bindAuxiliaryModelSlot(scope, AUXILIARY_CLEANUP_TASK, "builtin");
      if (cleanSlot) {
        cleanupAuxiliarySlot = cleanSlot;
        cleanupService.invalidateResolvedModel();
      }
    } catch (err) {
      ctx.logger?.warn?.("[session-weave] bind auxiliaryModel cleanup slot skipped: %s", String(err));
    }
  };
  try {
    if (typeof ctx.inject === "function") {
      const fork = ctx.inject(["auxiliaryModel"], (scope) => {
        if (disposed) return;
        bindAuxiliarySlots(scope);
        if (typeof scope.effect === "function") {
          scope.effect(() => () => {
            auxiliarySlot = undefined;
            cleanupAuxiliarySlot = undefined;
            llmSummarizer.invalidateResolvedModel();
            cleanupService.invalidateResolvedModel();
          });
        }
      });
      if (typeof fork === "function") {
        eventDisposers.push(fork);
      } else if (fork && typeof fork.dispose === "function") {
        eventDisposers.push(() => fork.dispose?.());
      }
    } else {
      bindAuxiliarySlots(ctx);
    }
  } catch (err) {
    ctx.logger?.warn?.("[session-weave] auxiliaryModel injection skipped: %s", String(err));
  }

  // 注册 L2 只读按需深读工具 `read_weave_session`（热重载时自动随 eventDisposers 注销释放）
  let readToolRegistered = false;
  try {
    const toolsSvc =
      typeof ctx.get === "function"
        ? (ctx.get("tools") as DshToolsServiceLike | undefined)
        : undefined;
    if (toolsSvc && typeof toolsSvc.register === "function") {
      const disposeReadTool = toolsSvc.register(
        createReadWeaveSessionTool({
          store,
          settingsStore,
          sessionQuery: ctx.sessionQuery,
        }),
      );
      readToolRegistered = true;
      if (typeof disposeReadTool === "function") eventDisposers.push(disposeReadTool);

      const disposeTagsTool = toolsSvc.register(
        createManageSessionTagsTool({
          store,
          settingsStore,
        }),
      );
      if (typeof disposeTagsTool === "function") eventDisposers.push(disposeTagsTool);

      // 主动查询工具：检索历史会话 + 查看关系（只读，供 Agent 在无 @session 引用时也主动翻旧账）
      const agentToolDeps: WeaveAgentToolDeps = { store, settingsStore, nativeSearch };
      const disposeSearchTool = toolsSvc.register(createSearchWeaveSessionsTool(agentToolDeps));
      if (typeof disposeSearchTool === "function") eventDisposers.push(disposeSearchTool);

      const disposeRelationsTool = toolsSvc.register(createGetWeaveRelationsTool(agentToolDeps));
      if (typeof disposeRelationsTool === "function") eventDisposers.push(disposeRelationsTool);
    }
  } catch (err) {
    ctx.logger?.warn?.("[session-weave] register agent tools skipped: %s", String(err));
  }

  // 注册斜杠命令 `/weave-summary`（通过 ctx.inject(["commands"]) 等待 commands 服务就绪后注册，支持热重载释放）
  const registerSummaryCommand = (commandsSvc: DshCommandsServiceLike | undefined): (() => void) | undefined => {
    if (!commandsSvc || typeof commandsSvc.register !== "function") return undefined;
    const disposeSummaryCmd = commandsSvc.register({
      name: "weave-summary",
      description: "使用 AI 总结当前会话摘要与关键结论（Session Weave 鲸织）",
      recordInput: false,
      async handler(invocation) {
        const sid =
          invocation?.agent?.session?.header?.id?.trim() ||
          invocation?.agent?.session?.id?.trim() ||
          "";
        if (!sid) {
          return { kind: "error", text: "无法确定当前会话 ID。" };
        }
        const meta = store.getSessionMeta(sid);
        const wsId = meta?.workspaceId || "";
        const cwd = meta?.cwd || "";
        if (
          meta?.optOut ||
          (wsId && settingsStore.isOptOut(wsId, cwd)) ||
          (cwd && settingsStore.isOptOut(cwd))
        ) {
          return {
            kind: "error",
            text: "当前工作区已在 Session Weave 设置中排除索引，无法生成摘要。",
          };
        }
        const res = await service.call("curate", {
          op: "summarize_session",
          sessionId: sid,
          force: true,
        });
        if (!res.ok) {
          return {
            kind: "error",
            text: res.error?.message ?? "AI 摘要生成失败，请确认当前会话已有对话消息且已配置默认模型。",
          };
        }
        const val = (res.value ?? {}) as { summary?: string; decision?: string };
        const summary = (val.summary ?? "").trim();
        const decision = (val.decision ?? "").trim();
        const lines = ["已更新当前会话的 AI 摘要："];
        if (summary) lines.push(summary);
        if (decision && decision !== summary && !summary.includes(decision)) {
          lines.push(`结论：${decision}`);
        }
        return { kind: "success", text: lines.join("\n") };
      },
    });
    return typeof disposeSummaryCmd === "function" ? disposeSummaryCmd : undefined;
  };

  try {
    if (typeof ctx.inject === "function") {
      const fork = ctx.inject(["commands"], (scope) => {
        if (disposed) return;
        const off = registerSummaryCommand(
          (scope.commands ?? scope.get?.("commands")) as DshCommandsServiceLike | undefined,
        );
        if (off) {
          if (typeof scope.effect === "function") scope.effect(() => off);
          else eventDisposers.push(off);
        }
      });
      if (typeof fork === "function") {
        eventDisposers.push(fork);
      } else if (fork && typeof fork.dispose === "function") {
        eventDisposers.push(() => fork.dispose?.());
      }
    } else {
      const off = registerSummaryCommand(
        (ctx.commands ?? (typeof ctx.get === "function" ? ctx.get("commands") : undefined)) as
          | DshCommandsServiceLike
          | undefined,
      );
      if (off) eventDisposers.push(off);
    }
  } catch (err) {
    ctx.logger?.warn?.("[session-weave] register slash command skipped: %s", String(err));
  }

  // 可选 MCP 服务：config.enableMcp === true 时在 127.0.0.1 暴露只读查询工具给其它 Agent
  let mcpRuntime: WeaveMcpRuntime | null = null;
  if (config.enableMcp === true) {
    try {
      mcpRuntime = createWeaveMcpServer(
        { store, settingsStore, nativeSearch, sessionQuery: ctx.sessionQuery },
        { host: config.mcpHost, port: config.mcpPort },
      );
      void mcpRuntime
        .start()
        .then(({ host, port }) => {
          ctx.logger?.info?.("[session-weave] MCP server listening on http://%s:%d/mcp", host, port);
        })
        .catch((err) => {
          ctx.logger?.warn?.("[session-weave] MCP server failed to start: %s", String(err));
        });
    } catch (err) {
      ctx.logger?.warn?.("[session-weave] MCP server init failed: %s", String(err));
    }
  }

  if (typeof ctx.on === "function") {
    // 监听真实宿主会话事件：
    // - user/message: 标记活跃，立刻取消待触发的空闲概括计时器
    // - turn/end / session/title: 防抖增量索引 + 按 llmIdleDelaySec 空闲后自动 LLM 概括
    const offSessionEvent = ctx.on("session/event", (session, rawEvent) => {
      const ev = rawEvent as DshSessionEventLike | undefined;
      if (!ev) return;
      const header = extractHeaderFromSessionObj(session);
      if (!header) return;

      if (ev.type === "user/message") {
        llmSummarizer.markActive(header.id);
        return;
      }

      if (ev.type !== "turn/end" && ev.type !== "session/title") return;
      const titleHint =
        ev.type === "session/title" && typeof ev.data?.title === "string"
          ? ev.data.title
          : undefined;
      sessionIndexer.scheduleSessionRefresh(header, titleHint, 1500);

      if (ev.type === "turn/end") {
        const curSettings = settingsStore.get();
        const wsId = (header.workspaceId || header.cwd || "").trim();
        const cwd = (header.cwd || "").trim();
        const isOptOut = Boolean(
          (wsId && settingsStore.isOptOut(wsId, cwd)) || (cwd && settingsStore.isOptOut(cwd)),
        );
        if (
          curSettings.enableLlmSummary &&
          !isOptOut &&
          !isInternalBackgroundSession(header.id, titleHint ?? "", wsId)
        ) {
          llmSummarizer.scheduleWhenIdle(header.id, curSettings.llmIdleDelaySec * 1000, wsId, cwd);
        }
      }
    });
    if (typeof offSessionEvent === "function") eventDisposers.push(offSessionEvent);

    const syncArchivedFromHost = (excludeUnarchivingId?: string) => {
      const archivedSet = new Set<string>(ctx.workspaceRegistry?.archivedSessionIds ?? []);
      if (excludeUnarchivingId) archivedSet.delete(excludeUnarchivingId);
      try {
        store.syncArchivedSessions(archivedSet);
      } catch {
        // Ignore if store not ready yet
      }
    };

    const offArchived = ctx.on("workspace/session-archived", () => {
      syncArchivedFromHost();
    });
    if (typeof offArchived === "function") eventDisposers.push(offArchived);

    // DSH 0.4.x 实际派发 `workspace/session-unarchiving`（在写回 archivedSessionIds 之前触发）；
    // 同时保留 `workspace/session-unarchived` 作为旧版本防御性兼容
    const offUnarchiving = ctx.on("workspace/session-unarchiving", (raw) => {
      const req = raw as { sessionId?: string } | undefined;
      const sid = typeof req?.sessionId === "string" ? req.sessionId.trim() : "";
      if (sid) {
        try {
          store.markCleanupItemsRestored({ sessionIds: [sid] });
        } catch {
          // Ignore if store not ready
        }
      }
      syncArchivedFromHost(sid || undefined);
    });
    if (typeof offUnarchiving === "function") eventDisposers.push(offUnarchiving);

    const offUnarchived = ctx.on("workspace/session-unarchived", () => {
      syncArchivedFromHost();
    });
    if (typeof offUnarchived === "function") eventDisposers.push(offUnarchived);

    // 监听辅助模型或模型目录变更事件，及时刷新 getStatus() 展示的模型名称
    for (const modelEvent of ["auxiliary-model/changed", "llm/adapters-updated", "llm/models-updated"]) {
      const offModelEvent = ctx.on(modelEvent, () => {
        llmSummarizer.invalidateResolvedModel();
        cleanupService.invalidateResolvedModel();
      });
      if (typeof offModelEvent === "function") eventDisposers.push(offModelEvent);
    }

    // 永久删除会话时立即清理派生索引与待执行摘要任务，无需等待 5 分钟对账
    const offDeleted = ctx.on("workspace/session-deleted", (raw) => {
      const req = raw as { sessionIds?: readonly string[]; sessionId?: string } | undefined;
      const deletedIds = Array.isArray(req?.sessionIds)
        ? req.sessionIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
        : typeof req?.sessionId === "string" && req.sessionId.trim()
          ? [req.sessionId.trim()]
          : [];
      try {
        if (deletedIds.length > 0) {
          store.markSessionsDeleted(deletedIds);
          llmSummarizer.cancelPending(new Set(deletedIds));
        }
        syncArchivedFromHost();
      } catch {
        // Ignore if store not ready yet
      }
      if (deletedIds.length === 0) {
        void sessionIndexer.syncAllSessions().catch(() => undefined);
      }
    });
    if (typeof offDeleted === "function") eventDisposers.push(offDeleted);

    // 分层按需引用注入：
    // - 默认注入 L1 精简「关系 + AI 摘要 + 涉及文件」，模型需要代码/日志细节时再调用 `read_weave_session`
    // - 若单张卡片切换为「全文」，同时透传规范 dsh-session mention 给外层官方 dsh-session-reference 注入完整对话快照
    const offPreStep = ctx.on("agent/pre-step", async (payload, next) => {
      const nextFn = next as (() => Promise<{ kind?: string; messages?: unknown[] }>) | undefined;
      if (typeof nextFn !== "function") return;
      const decision = await nextFn();
      if (!decision || decision.kind === "reject" || !Array.isArray(decision.messages)) {
        return decision;
      }
      const p = payload as { agent?: { id?: string; session?: { id?: string } } } | undefined;
      const sid = p?.agent?.session?.id ?? p?.agent?.id ?? "";
      if (!sid) return decision;
      try {
        const patched = await service.applyStagedRefsToStepMessages(sid, decision.messages, {
          hasReadTool: readToolRegistered,
        });
        if (patched === decision.messages) return decision;
        return {
          ...decision,
          messages: patched,
        };
      } catch (err) {
        ctx.logger?.warn?.("[session-weave] agent/pre-step injection skipped: %s", String(err));
        return decision;
      }
    });
    if (typeof offPreStep === "function") eventDisposers.push(offPreStep);
  }

  let conchTimer: ReturnType<typeof setInterval> | null = null;
  let reconcileTimer: ReturnType<typeof setInterval> | null = null;
  let llmSweepHeartbeat: ReturnType<typeof setInterval> | null = null;
  let cleanupBootTimer: ReturnType<typeof setTimeout> | null = null;
  let cleanupHeartbeat: ReturnType<typeof setInterval> | null = null;
  let lastSweepAt = Date.now();

  const storeInitPromise = store.init();
  const ready = storeInitPromise
    .then(async () => {
      if (disposed) return;
      // 若旧版派生缓存版本低于 v5，自动无损重建一次以清理临时/后台无用工作区并刷新实体
      const prevSync = store.getSyncState("dsh_sessions");
      const prevVer = Number(prevSync?.cursor?.extractorVersion ?? 0);
      if (prevVer < 5) {
        await service.rebuildDerivedIndex();
      } else {
        // 1. 首次非阻塞会话回填（标题 + 原生谱系 + 规则实体）
        await sessionIndexer.syncAllSessions();
        if (disposed) return;

        // 2. 首次 Conch 只读整表快照 diff（若设置已关闭则启动时自动清理历史残留 Conch 派生数据）
        if (settingsStore.get().enableConchSync) {
          await service.syncConch();
        } else {
          store.purgeConchData();
        }
        if (!settingsStore.get().enableL2Identifiers) {
          store.purgeOrphanL2Entities();
        }
      }
      if (disposed) return;

      conchTimer = setInterval(() => {
        if (!disposed && settingsStore.get().enableConchSync) {
          void service.syncConch().catch(() => undefined);
        }
      }, 60_000);
      conchTimer.unref?.();

      // 定期对账归档与已删除会话（每 5 分钟）
      reconcileTimer = setInterval(() => {
        if (!disposed) void sessionIndexer.syncAllSessions().catch(() => undefined);
      }, 300_000);
      reconcileTimer.unref?.();

      // 定时低频空闲补漏心跳（每 60s 检查一次；若因用户活跃/繁忙跳过则不推迟下轮冷却）
      llmSweepHeartbeat = setInterval(() => {
        if (disposed) return;
        const s = settingsStore.get();
        if (!s.enableLlmSummary || s.llmSweepIntervalMin <= 0) return;
        const intervalMs = s.llmSweepIntervalMin * 60_000;
        if (Date.now() - lastSweepAt < intervalMs) return;
        void llmSummarizer
          .runIdleSweep({
            batchSize: 3,
            minIdleMs: s.llmIdleDelaySec * 1000,
            globalQuietMs: 30_000,
          })
          .then((res) => {
            if (res.skippedReason !== "user_active" && res.skippedReason !== "busy") {
              lastSweepAt = Date.now();
            }
          })
          .catch(() => undefined);
      }, 60_000);
      llmSweepHeartbeat.unref?.();

      // 预热解析当前有效辅助模型（不阻塞启动），确保 getStatus() 在 automatic 模式下立即反映真实选中模型
      void llmSummarizer.refreshResolvedModel().catch(() => undefined);
      void cleanupService.refreshResolvedModel().catch(() => undefined);

      // 自动静默归档调度：启动稳定 2 分钟后首次检查，此后按 intervalHours 定时巡检
      const triggerAutoCleanupIfDue = () => {
        if (disposed) return;
        const cs = settingsStore.get().cleanup;
        if (!cs.enabled) {
          nextAutoCleanupAt = null;
          cleanupService.setNextAutoRunAt(null);
          return;
        }
        const now = Date.now();
        if (nextAutoCleanupAt !== null && now < nextAutoCleanupAt) return;
        const nextTs = now + cs.intervalHours * 3_600_000;
        nextAutoCleanupAt = nextTs;
        cleanupService.setNextAutoRunAt(nextTs);
        void cleanupService
          .runCleanup({ dryRun: false, source: "auto" })
          .catch((err) => {
            ctx.logger?.warn?.("[session-weave] auto cleanup run failed: %s", String(err));
          });
      };

      refreshCleanupSchedule();
      cleanupBootTimer = setTimeout(() => {
        cleanupBootTimer = null;
        triggerAutoCleanupIfDue();
      }, 120_000);
      cleanupBootTimer.unref?.();

      cleanupHeartbeat = setInterval(() => {
        triggerAutoCleanupIfDue();
      }, 300_000);
      cleanupHeartbeat.unref?.();

      // 若已开启自动 LLM 概括，后台温和预热最近 8 条已空闲且未缓存的活跃会话（不阻塞启动）
      if (settingsStore.get().enableLlmSummary) {
        void llmSummarizer.warmupRecent(8).catch(() => undefined);
      }

      ctx.logger?.info?.("[session-weave] ready v%s (%s)", PLUGIN_VERSION, backendMeta.backendId);
    })
    .catch((err) => {
      // 派生索引初始化异常绝不阻断 DSH 宿主启动
      ctx.logger?.warn?.("[session-weave] startup degraded: %s", String(err));
    });

  return {
    service,
    ready,
    async call(endpoint: WeaveEndpoint, payload: unknown): Promise<WeaveResult> {
      try {
        await storeInitPromise;
      } catch (err) {
        return {
          ok: false,
          error: {
            code: "STORE_INIT_FAILED",
            message: err instanceof Error ? err.message : String(err),
          },
        };
      }
      if (disposed) {
        return {
          ok: false,
          error: { code: "RUNTIME_DISPOSED", message: "鲸织运行时已卸载" },
        };
      }
      return service.call(endpoint, payload);
    },
    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      if (conchTimer) {
        clearInterval(conchTimer);
        conchTimer = null;
      }
      if (reconcileTimer) {
        clearInterval(reconcileTimer);
        reconcileTimer = null;
      }
      if (llmSweepHeartbeat) {
        clearInterval(llmSweepHeartbeat);
        llmSweepHeartbeat = null;
      }
      if (cleanupBootTimer) {
        clearTimeout(cleanupBootTimer);
        cleanupBootTimer = null;
      }
      if (cleanupHeartbeat) {
        clearInterval(cleanupHeartbeat);
        cleanupHeartbeat = null;
      }
      cleanupService.dispose();
      llmSummarizer.dispose();
      sessionIndexer.dispose();
      for (const dispose of eventDisposers.reverse()) {
        try {
          dispose();
        } catch {
          // Ignore event cleanup error
        }
      }
      try {
        await Promise.race([
          ready,
          new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 2500);
            t.unref?.();
          }),
        ]);
      } catch {
        // Ignore init error during teardown
      }
      if (mcpRuntime) {
        try {
          await mcpRuntime.close();
        } catch {
          // Ignore MCP teardown error
        }
      }
      await store.close();
    },
  };
}
