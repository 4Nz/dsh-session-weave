import * as React from "react";
import type {
  AgentViewDto,
  OverviewPayloadDto,
  SearchHitDto,
  SessionDetailDto,
  SubgraphEdgeDto,
  SubgraphEntityDto,
  SubgraphNodeDto,
  SummaryViewDto,
  TopEntityViewDto,
  WorkspaceViewDto,
} from "../shared/rpc-protocol.js";
import {
  buildEgoCanvas,
  buildOverviewCanvas,
  CANVAS_H,
  CANVAS_W,
  clampVisualText,
  computeCanvasViewport,
  computeSpotlightSet,
  DEFAULT_VIEWPORT,
  ENTITY_KIND_LABELS,
  findCurationEdgeForSession,
  KIND_ACCENT_COLOR,
  shortWsName,
  type CanvasNode,
  type CanvasViewport,
} from "./graph-layout.js";
import { OverlayGraphCanvas } from "./overlay/graph-canvas.js";
import { OverlayInspectorPanel } from "./overlay/inspector-panel.js";
import { OverlayListView } from "./overlay/list-view.js";
import { OverlayNodeContextMenu } from "./overlay/node-context-menu.js";
import {
  detectChineseLocale,
  detectMacPlatform,
  getBrandNames,
  type BrandNames,
} from "./platform.js";
import {
  callWeaveRpc,
  type ComposerBridge,
  type ComposerRefsStore,
  type DshRpcClient,
  type InputActionsLike,
} from "./rpc.js";

export type { InputActionsLike };

export interface OverlayState {
  open: boolean;
  view: "list" | "graph";
  focusMode: "ego" | "overview";
  openNonce: number;
  /** 宿主当前活跃（可插入引用的）会话 ID */
  activeSessionId?: string;
  /** 本次打开图谱时的浏览中心会话 ID（可与 activeSessionId 不同） */
  seedSessionId?: string;
  workspaceId?: string;
  inputActions?: InputActionsLike;
  initialTagFilter?: string;
  initialAgentFilter?: string;
}

export interface OverlayController {
  subscribe(fn: () => void): () => void;
  getSnapshot(): OverlayState;
  open(opts?: Partial<Omit<OverlayState, "open" | "openNonce">>): void;
  close(): void;
  setView(view: "list" | "graph"): void;
  setCenter(centerSessionId?: string, workspaceId?: string): void;
}

export function createOverlayController(): OverlayController {
  let state: OverlayState = {
    open: false,
    view: "graph",
    focusMode: "overview",
    openNonce: 0,
  };
  const listeners = new Set<() => void>();
  const emit = () => {
    for (const l of listeners) l();
  };

  return {
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    getSnapshot: () => state,
    open(opts) {
      const seed = opts?.seedSessionId;
      const active = opts?.activeSessionId ?? seed;
      state = {
        open: true,
        openNonce: state.openNonce + 1,
        view: opts?.view ?? "graph",
        focusMode: opts?.focusMode ?? (seed ? "ego" : "overview"),
        activeSessionId: active,
        seedSessionId: seed,
        workspaceId: opts?.workspaceId,
        inputActions: opts?.inputActions,
        initialTagFilter: opts?.initialTagFilter,
        initialAgentFilter: opts?.initialAgentFilter,
      };
      emit();
    },
    close() {
      if (!state.open) return;
      state = { ...state, open: false };
      emit();
    },
    setView(view) {
      state = { ...state, view };
      emit();
    },
    setCenter(centerSessionId, workspaceId) {
      // 仅改变浏览中心，绝不篡改 activeSessionId 与 inputActions（引用插入目标保持不变）
      state = {
        ...state,
        seedSessionId: centerSessionId,
        workspaceId: workspaceId ?? state.workspaceId,
        focusMode: "ego",
      };
      emit();
    },
  };
}

type SearchHit = SearchHitDto;
type SubgraphNode = SubgraphNodeDto;
type SubgraphEntity = SubgraphEntityDto;
type SubgraphEdge = SubgraphEdgeDto;
type OverviewPayload = OverviewPayloadDto;
type SummaryView = SummaryViewDto;
type TopEntityView = TopEntityViewDto;
type WorkspaceView = WorkspaceViewDto;
type AgentView = AgentViewDto;

function countExistingMentions(text: string): number {
  const ids = new Set<string>();
  const re = /@\[[^\]]*\]\(dsh-session:([A-Za-z0-9_-]+)\)/g;
  for (const m of text.matchAll(re)) {
    if (m[1]) ids.add(m[1]);
  }
  return ids.size;
}

interface GraphNavEntry {
  graphScope: "overview" | "ego";
  seedSessionId?: string;
  overviewFocusSessionId?: string;
  wsFilter: string;
  agentFilter: string;
  kindFilter: string;
  tagFilter: string;
  query: string;
  spotlightMode: "auto" | "all" | "node";
  inspectedNodeId: string | null;
}

function navEntriesEqual(a: GraphNavEntry | undefined, b: GraphNavEntry | undefined): boolean {
  if (!a || !b) return false;
  return (
    a.graphScope === b.graphScope &&
    (a.seedSessionId ?? "") === (b.seedSessionId ?? "") &&
    (a.overviewFocusSessionId ?? "") === (b.overviewFocusSessionId ?? "") &&
    a.wsFilter === b.wsFilter &&
    a.agentFilter === b.agentFilter &&
    a.kindFilter === b.kindFilter &&
    a.tagFilter === b.tagFilter &&
    a.query === b.query
  );
}

export function WeaveOverlayModal(props: {
  controller: OverlayController;
  rpc?: DshRpcClient;
  composerBridge?: ComposerBridge;
  composerRefs?: ComposerRefsStore;
  getActiveSessionId?: () => string | undefined;
  isSessionArchived?: (sessionId: string) => boolean;
  openSession?: (sessionId: string) => void | boolean | { ok: boolean; message?: string };
  isMac?: boolean;
  onHoverInvalidate?: (sessionId?: string) => void;
  onOpenTagEditor?: (sessionId: string, title?: string) => void;
  tagMutationNonce?: number;
  embedded?: boolean;
  getBrand?: () => BrandNames;
}) {
  const snap = React.useSyncExternalStore(
    props.controller.subscribe,
    props.controller.getSnapshot,
  );
  React.useSyncExternalStore(
    props.composerRefs?.subscribe ?? (() => () => {}),
    props.composerRefs?.getVersion ?? (() => 0),
  );
  const isOpen = props.embedded ? true : snap.open;
  const isMac = props.isMac ?? detectMacPlatform();
  const [query, setQuery] = React.useState("");
  const [includeArchived, setIncludeArchived] = React.useState(false);
  const [kindFilter, setKindFilter] = React.useState<string>("all");
  const [tagFilter, setTagFilter] = React.useState<string>("all");
  const [agentFilter, setAgentFilter] = React.useState<string>("all");
  const [wsFilter, setWsFilter] = React.useState<string>("");
  const [graphScope, setGraphScope] = React.useState<"overview" | "ego">("overview");
  const [entitiesExpanded, setEntitiesExpanded] = React.useState(false);
  const [customExpanded, setCustomExpanded] = React.useState(false);

  // 独立状态：spotlightMode = "auto" | "all" | "node"（修复点击“显示全图”后自动回聚种子！）
  const [spotlightMode, setSpotlightMode] = React.useState<"auto" | "all" | "node">("auto");
  const [overviewFocusSessionId, setOverviewFocusSessionId] = React.useState<string | undefined>(undefined);
  const [inspectedNodeId, setInspectedNodeId] = React.useState<string | null>(null);
  const [hoveredNodeId, setHoveredNodeId] = React.useState<string | null>(null);
  const [contextMenu, setContextMenu] = React.useState<{
    x: number;
    y: number;
    node: CanvasNode;
  } | null>(null);
  const modalRef = React.useRef<HTMLDivElement | null>(null);
  const stageCanvasRef = React.useRef<HTMLDivElement | null>(null);
  const [viewport, setViewport] = React.useState<CanvasViewport>(() =>
    props.embedded
      ? computeCanvasViewport(
          typeof window !== "undefined" ? Math.max(CANVAS_W, window.innerWidth - 560) : 1120,
          typeof window !== "undefined" ? Math.max(CANVAS_H, window.innerHeight - 230) : 680,
        )
      : DEFAULT_VIEWPORT,
  );

  // 监听桌面端画布实际尺寸变化，动态调整画布坐标系与节点展示上限
  React.useEffect(() => {
    if (!isOpen || snap.view !== "graph") return;
    const el = stageCanvasRef.current;
    if (!el) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const applySize = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const next = computeCanvasViewport(rect.width, rect.height);
      setViewport((prev) => (prev.w === next.w && prev.h === next.h ? prev : next));
    };
    applySize();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(applySize, 120);
    });
    ro.observe(el);
    return () => {
      if (timer) clearTimeout(timer);
      ro.disconnect();
    };
  }, [isOpen, snap.view]);

  // 图谱浏览历史栈（支持顶部前进/后退按钮、⌘[/⌘]、Mac 触控板双指左右滑）
  const historyRef = React.useRef<{ stack: GraphNavEntry[]; index: number }>({
    stack: [],
    index: -1,
  });
  const restoringNavRef = React.useRef(false);
  const navQueryTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const [navState, setNavState] = React.useState<{ canBack: boolean; canForward: boolean }>({
    canBack: false,
    canForward: false,
  });
  const [swipeHint, setSwipeHint] = React.useState<{
    dir: "back" | "forward";
    progress: number;
    enabled: boolean;
  } | null>(null);

  const [hits, setHits] = React.useState<SearchHit[]>([]);
  const [subNodes, setSubNodes] = React.useState<SubgraphNode[]>([]);
  const [subEntities, setSubEntities] = React.useState<SubgraphEntity[]>([]);
  const [subEdges, setSubEdges] = React.useState<SubgraphEdge[]>([]);
  const [overview, setOverview] = React.useState<OverviewPayload>({ hubs: [], sessions: [], links: [] });
  const [summaries, setSummaries] = React.useState<Record<string, SummaryView>>({});
  const [topEntities, setTopEntities] = React.useState<TopEntityView[]>([]);
  const [workspaces, setWorkspaces] = React.useState<WorkspaceView[]>([]);
  const [agents, setAgents] = React.useState<AgentView[]>([]);
  const [maxRefs, setMaxRefs] = React.useState<number>(3);
  const [defaultMaxHops, setDefaultMaxHops] = React.useState<1 | 2>(1);
  const [draftIds, setDraftIds] = React.useState<string[]>([]);
  const [summarizingSid, setSummarizingSid] = React.useState<string | null>(null);
  const [inspectedDetail, setInspectedDetail] = React.useState<SessionDetailDto | null>(null);
  const [feedback, setFeedback] = React.useState<{ tone: "info" | "success" | "warning" | "danger"; text: string } | null>(null);
  const [refreshNonce, setRefreshNonce] = React.useState(0);
  const reqSeqRef = React.useRef(0);

  React.useEffect(() => {
    if (props.tagMutationNonce && props.tagMutationNonce > 0) {
      setRefreshNonce((n) => n + 1);
    }
  }, [props.tagMutationNonce]);

  // 分离「宿主当前/插入目标会话」与「图谱浏览中心会话」
  const targetSessionId = snap.activeSessionId ?? props.getActiveSessionId?.();
  const centerSessionId = snap.seedSessionId ?? targetSessionId;

  const resetOnClose = React.useCallback(() => {
    setDraftIds([]);
    setFeedback(null);
    setContextMenu(null);
    if (!props.embedded) {
      props.controller.close();
    }
  }, [props.controller, props.embedded]);

  React.useEffect(() => {
    if (!isOpen) return;
    setQuery("");
    const initAgent = snap.initialAgentFilter || "all";
    const initTag = snap.initialTagFilter || "all";
    setAgentFilter(initAgent);
    setTagFilter(initTag);
    setKindFilter("all");
    setWsFilter("");
    setEntitiesExpanded(false);
    setFeedback(null);
    setContextMenu(null);
    const hasPreFilter = initAgent !== "all" || initTag !== "all";
    setSpotlightMode(initTag !== "all" ? "all" : "auto");
    const initialCenter = snap.seedSessionId ?? snap.activeSessionId ?? props.getActiveSessionId?.();
    setOverviewFocusSessionId(initialCenter);
    setInspectedNodeId(initialCenter ? `sess:${initialCenter}` : null);
    setGraphScope(
      !props.embedded && !hasPreFilter && snap.focusMode === "ego" && initialCenter
        ? "ego"
        : "overview",
    );
    historyRef.current = { stack: [], index: -1 };
    restoringNavRef.current = false;
    setNavState({ canBack: false, canForward: false });
    setSwipeHint(null);
  }, [snap.openNonce, isOpen, props.embedded]);

  const navigateHistory = React.useCallback(
    (delta: -1 | 1) => {
      const h = historyRef.current;
      const nextIdx = h.index + delta;
      if (nextIdx < 0 || nextIdx >= h.stack.length) return false;
      const entry = h.stack[nextIdx];
      if (!entry) return false;
      h.index = nextIdx;
      restoringNavRef.current = true;
      setContextMenu(null);
      setGraphScope(entry.graphScope);
      setWsFilter(entry.wsFilter);
      setAgentFilter(entry.agentFilter);
      setKindFilter(entry.kindFilter);
      setTagFilter(entry.tagFilter);
      setQuery(entry.query);
      setOverviewFocusSessionId(entry.overviewFocusSessionId);
      setSpotlightMode(entry.spotlightMode);
      setInspectedNodeId(entry.inspectedNodeId);
      if (entry.seedSessionId !== snap.seedSessionId) {
        props.controller.setCenter(entry.seedSessionId);
      }
      setNavState({
        canBack: nextIdx > 0,
        canForward: nextIdx < h.stack.length - 1,
      });
      return true;
    },
    [props.controller, snap.seedSessionId],
  );

  // 自动记录图谱切换历史（离散切换立即入栈，文本输入 360ms 稳定后入栈）
  React.useEffect(() => {
    if (!isOpen || snap.view !== "graph") return;
    const entry: GraphNavEntry = {
      graphScope,
      seedSessionId: snap.seedSessionId,
      overviewFocusSessionId,
      wsFilter,
      agentFilter,
      kindFilter,
      tagFilter,
      query: query.trim(),
      spotlightMode,
      inspectedNodeId,
    };

    if (navQueryTimerRef.current) {
      clearTimeout(navQueryTimerRef.current);
      navQueryTimerRef.current = null;
    }

    // 导航回放导致的 state 恢复必须立刻同步消费，绝不拖延到 360ms 定时器里吞掉后续用户点击
    if (restoringNavRef.current) {
      restoringNavRef.current = false;
      return;
    }

    const commit = () => {
      const h = historyRef.current;
      const cur = h.index >= 0 ? h.stack[h.index] : undefined;
      if (navEntriesEqual(cur, entry)) return;
      const nextStack = [...h.stack.slice(0, h.index + 1), entry].slice(-30);
      h.stack = nextStack;
      h.index = nextStack.length - 1;
      setNavState({
        canBack: h.index > 0,
        canForward: false,
      });
    };

    const cur = historyRef.current.index >= 0 ? historyRef.current.stack[historyRef.current.index] : undefined;
    const onlyQueryChanged = Boolean(cur && cur.query !== entry.query);
    if (onlyQueryChanged && entry.query.length > 0) {
      navQueryTimerRef.current = setTimeout(commit, 360);
      return () => {
        if (navQueryTimerRef.current) {
          clearTimeout(navQueryTimerRef.current);
          navQueryTimerRef.current = null;
        }
      };
    }
    commit();
  }, [
    isOpen,
    snap.view,
    graphScope,
    snap.seedSessionId,
    overviewFocusSessionId,
    wsFilter,
    agentFilter,
    kindFilter,
    tagFilter,
    query,
  ]);

  // Mac 触控板双指左右滑动（wheel deltaX）触发图谱前进 / 后退，带惯性尾流锁防误连跳
  React.useEffect(() => {
    if (!isOpen || snap.view !== "graph") return;
    const el = stageCanvasRef.current;
    if (!el) return;

    const THRESHOLD = 72;
    let accX = 0;
    let locked = false;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let hintClearTimer: ReturnType<typeof setTimeout> | null = null;

    const clearIdle = () => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };

    const scheduleReset = (unlockDelay: number) => {
      clearIdle();
      idleTimer = setTimeout(() => {
        accX = 0;
        locked = false;
        setSwipeHint(null);
      }, unlockDelay);
    };

    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey) return;
      const absX = Math.abs(e.deltaX);
      const absY = Math.abs(e.deltaY);
      if (absX <= absY * 1.25 || absX < 1) return;

      // 拦截画布内的横向双指滑，避免触发宿主浏览器历史或弹性回弹
      e.preventDefault();

      if (locked) {
        scheduleReset(220);
        return;
      }

      accX += e.deltaX;
      const dir: "back" | "forward" = accX < 0 ? "back" : "forward";
      const h = historyRef.current;
      const enabled = dir === "back" ? h.index > 0 : h.index >= 0 && h.index < h.stack.length - 1;
      const progress = Math.min(1, Math.abs(accX) / THRESHOLD);
      setSwipeHint({ dir, progress, enabled });

      if (Math.abs(accX) >= THRESHOLD) {
        locked = true;
        accX = 0;
        if (enabled) {
          navigateHistory(dir === "back" ? -1 : 1);
        }
        if (hintClearTimer) clearTimeout(hintClearTimer);
        hintClearTimer = setTimeout(() => setSwipeHint(null), 160);
        scheduleReset(240);
        return;
      }

      scheduleReset(180);
    };

    el.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      el.removeEventListener("wheel", onWheel);
      clearIdle();
      if (hintClearTimer) clearTimeout(hintClearTimer);
    };
  }, [isOpen, snap.view, navigateHistory]);

  React.useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      if (e.key === "Escape") {
        if (contextMenu) {
          e.preventDefault();
          setContextMenu(null);
        } else if (draftIds.length > 0) {
          // 多选模式下先退出多选，再关闭浮窗
          e.preventDefault();
          setDraftIds([]);
          setFeedback(null);
        } else if (!props.embedded) {
          e.preventDefault();
          resetOnClose();
        }
        return;
      }
      // ⌘[/⌘] 或 Alt+←/→ 快捷键后退/前进（输入框外生效）
      const target = e.target as HTMLElement | null;
      const inEditable = Boolean(
        target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT"),
      );
      if (inEditable || snap.view !== "graph") return;
      if (((e.metaKey || e.ctrlKey) && e.key === "[") || (e.altKey && e.key === "ArrowLeft")) {
        if (navigateHistory(-1)) e.preventDefault();
      } else if (((e.metaKey || e.ctrlKey) && e.key === "]") || (e.altKey && e.key === "ArrowRight")) {
        if (navigateHistory(1)) e.preventDefault();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isOpen, contextMenu, draftIds.length, resetOnClose, props.embedded, snap.view, navigateHistory]);

  React.useEffect(() => {
    if (!isOpen) return;
    void callWeaveRpc<{ workspaces: WorkspaceView[]; agents: AgentView[] }>(
      props.rpc,
      "workspaces",
      {},
    ).then((res) => {
      if (res.ok && res.value) {
        setWorkspaces(res.value.workspaces.filter((w) => !w.optOut));
        setAgents(res.value.agents);
        if (res.value.agents.length === 0) {
          setAgentFilter((prev) => (prev === "all" ? prev : "all"));
        }
      }
    });
    void callWeaveRpc<{ defaultMaxReferences?: number; defaultMaxHops?: 1 | 2 }>(
      props.rpc,
      "health",
      {},
    ).then((res) => {
      if (res.ok && res.value?.defaultMaxReferences) {
        setMaxRefs(res.value.defaultMaxReferences);
      }
      if (res.ok && (res.value?.defaultMaxHops === 1 || res.value?.defaultMaxHops === 2)) {
        setDefaultMaxHops(res.value.defaultMaxHops);
      }
    });
  }, [isOpen, props.rpc, refreshNonce]);

  // L3 热门实体随工作区与 L2 实体分类独立拉取（带序号防竞态）
  React.useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    void callWeaveRpc<{ entities: TopEntityView[] }>(props.rpc, "top_entities", {
      workspaceId: wsFilter || undefined,
      kindFilter: kindFilter === "all" ? undefined : kindFilter,
      limit: 50,
    }).then((res) => {
      if (!cancelled && res.ok && res.value) setTopEntities(res.value.entities);
    });
    return () => {
      cancelled = true;
    };
  }, [isOpen, wsFilter, kindFilter, props.rpc, refreshNonce]);

  // 检索 + 搜索驱动图谱 + Ego/Overview 拉取（带递增序号丢弃过期响应）
  React.useEffect(() => {
    if (!isOpen) return;
    const seq = ++reqSeqRef.current;
    const trimmedQ = query.trim();
    const delay = trimmedQ ? 180 : 0;

    const timer = setTimeout(() => {
      void (async () => {
        const searchRes = await callWeaveRpc<{ hits: SearchHit[]; nativeDegraded: boolean }>(
          props.rpc,
          "search",
          {
            query: trimmedQ,
            workspaceId: wsFilter || undefined,
            tagFilter: tagFilter === "all" ? undefined : tagFilter,
            agentFilter: agentFilter === "all" ? undefined : agentFilter,
            includeArchived,
            limit: 30,
          },
        );
        if (reqSeqRef.current !== seq) return;
        const matchedHits = searchRes.ok && searchRes.value ? searchRes.value.hits : [];
        setHits(matchedHits);

        if (snap.view !== "graph") return;

        // 当用户输入搜索词时，图谱实时切换到「搜索命中关系图」，让搜索在关系图里立刻生效！
        if (trimmedQ) {
          if (matchedHits.length === 0) {
            setOverview({ hubs: [], sessions: [], links: [] });
          } else {
            const ov = await callWeaveRpc<OverviewPayload>(props.rpc, "graph_overview", {
              workspaceId: wsFilter || undefined,
              sessionIds: matchedHits.slice(0, viewport.queryLimit).map((h) => h.sessionId),
              queryLabel: trimmedQ,
              focusSessionId: targetSessionId,
              includeArchived,
              limit: viewport.queryLimit,
            });
            if (reqSeqRef.current === seq && ov.ok && ov.value) {
              setOverview(ov.value);
            }
          }
          return;
        }

        if (graphScope === "ego" && centerSessionId) {
          const sub = await callWeaveRpc<{
            nodes: SubgraphNode[];
            entities: SubgraphEntity[];
            edges: SubgraphEdge[];
            summaries: Record<string, SummaryView>;
          }>(props.rpc, "subgraph", {
            seedSessionIds: [centerSessionId],
            workspaceId: wsFilter,
            maxHops: defaultMaxHops,
            includeArchived,
            crossWorkspace: wsFilter === "",
            agentFilter: agentFilter === "all" ? undefined : agentFilter,
          });
          if (reqSeqRef.current === seq && sub.ok && sub.value) {
            setSubNodes(sub.value.nodes ?? []);
            setSubEntities(sub.value.entities ?? []);
            setSubEdges(sub.value.edges ?? []);
            setSummaries(sub.value.summaries ?? {});
          }
        } else {
          const ov = await callWeaveRpc<OverviewPayload>(props.rpc, "graph_overview", {
            workspaceId: wsFilter || undefined,
            agentFilter: agentFilter === "all" ? undefined : agentFilter,
            tagFilter: tagFilter === "all" ? undefined : tagFilter,
            kindFilter: kindFilter === "all" ? undefined : kindFilter,
            focusSessionId: overviewFocusSessionId ?? targetSessionId,
            includeArchived,
            limit: viewport.queryLimit,
          });
          if (reqSeqRef.current === seq && ov.ok && ov.value) {
            setOverview(ov.value);
          }
        }
      })();
    }, delay);

    return () => clearTimeout(timer);
  }, [
    isOpen,
    snap.view,
    graphScope,
    centerSessionId,
    targetSessionId,
    overviewFocusSessionId,
    wsFilter,
    query,
    kindFilter,
    viewport.queryLimit,
    tagFilter,
    agentFilter,
    includeArchived,
    defaultMaxHops,
    props.rpc,
    refreshNonce,
  ]);

  const hasSearchQuery = Boolean(query.trim());
  const isEgo = !hasSearchQuery && graphScope === "ego" && Boolean(centerSessionId);
  const wsNameMap = React.useMemo(
    () => new Map(workspaces.map((w) => [w.workspaceId, w.displayName || shortWsName(w.workspaceId)])),
    [workspaces],
  );
  // 缓存画布布局与节点索引，确保鼠标悬停（hoveredNodeId）零碰撞重算
  const canvas = React.useMemo(() => {
    if (!isOpen) return { nodes: [] as CanvasNode[], edges: [], overflowSessions: 0 };
    return isEgo
      ? buildEgoCanvas(
          centerSessionId!,
          targetSessionId,
          subNodes,
          subEntities,
          subEdges,
          summaries,
          hits,
          wsNameMap,
          viewport,
        )
      : buildOverviewCanvas(overview, targetSessionId, wsNameMap, viewport);
  }, [
    isOpen,
    isEgo,
    centerSessionId,
    targetSessionId,
    subNodes,
    subEntities,
    subEdges,
    summaries,
    hits,
    overview,
    wsNameMap,
    viewport,
  ]);
  const nodeById = React.useMemo(
    () => new Map(canvas.nodes.map((n) => [n.id, n])),
    [canvas.nodes],
  );

  const inspectedSidForDetail = React.useMemo(() => {
    if (!isOpen || snap.view !== "graph") return undefined;
    if (inspectedNodeId && nodeById.has(inspectedNodeId)) {
      return nodeById.get(inspectedNodeId)?.sessionId;
    }
    if (isEgo && centerSessionId) {
      return nodeById.get(`sess:${centerSessionId}`)?.sessionId ?? centerSessionId;
    }
    if (!isEgo && spotlightMode !== "all" && targetSessionId && nodeById.has(`sess:${targetSessionId}`)) {
      return targetSessionId;
    }
    return undefined;
  }, [isOpen, snap.view, inspectedNodeId, nodeById, isEgo, centerSessionId, spotlightMode, targetSessionId]);

  React.useEffect(() => {
    if (!inspectedSidForDetail) {
      setInspectedDetail(null);
      return;
    }
    let cancelled = false;
    void callWeaveRpc<SessionDetailDto>(props.rpc, "curate", {
      op: "get_session_detail",
      sessionId: inspectedSidForDetail,
    }).then((res) => {
      if (!cancelled && res.ok && res.value) {
        setInspectedDetail(res.value);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [inspectedSidForDetail, props.rpc, refreshNonce]);

  if (!isOpen) return null;

  const activeComposer = targetSessionId ? props.composerBridge?.get(targetSessionId) : undefined;
  const writeActions =
    snap.inputActions ??
    (activeComposer && activeComposer.sessionId === targetSessionId ? activeComposer.inputActions : undefined);
  const currentDraft = activeComposer?.getDraft() ?? "";
  const stagedForTarget = props.composerRefs?.get(targetSessionId) ?? [];
  const stagedIdSet = new Set(stagedForTarget.map((r) => r.sessionId));
  const existingMentions = countExistingMentions(currentDraft) + stagedForTarget.length;
  const remainingQuota = Math.max(0, maxRefs - existingMentions);
  const overQuota = draftIds.length > remainingQuota;
  const canInsert = Boolean(!props.embedded && targetSessionId && (props.composerRefs || writeActions));
  const selectionEnabled = canInsert;

  const toggleDraft = (sid: string) => {
    if (!selectionEnabled || sid === targetSessionId) return;
    if (stagedIdSet.has(sid)) {
      setFeedback({ tone: "info", text: "该会话已在输入框左上方引用栏中" });
      return;
    }
    if (draftIds.includes(sid)) {
      setFeedback(null);
      setDraftIds((prev) => prev.filter((x) => x !== sid));
      return;
    }
    if (draftIds.length >= remainingQuota) {
      setFeedback({
        tone: "warning",
        text:
          remainingQuota === 0
            ? `已达到最大引用上限（${maxRefs} 条），可先移除输入框左上方的引用卡片`
            : `最多只能选择 ${remainingQuota} 条会话引用${existingMentions > 0 ? `（已挂载 ${existingMentions} 条，上限 ${maxRefs} 条）` : ""}`,
      });
      return;
    }
    setFeedback(null);
    setDraftIds((prev) => (prev.includes(sid) ? prev : [...prev, sid]));
  };

  const clearFilters = () => {
    setWsFilter("");
    setAgentFilter("all");
    setKindFilter("all");
    setTagFilter("all");
    setIncludeArchived(false);
    setSpotlightMode("auto");
  };

  const hasAnyFilter =
    Boolean(wsFilter) || agentFilter !== "all" || kindFilter !== "all" || tagFilter !== "all" || includeArchived;

  const handleSummarizeSession = async (sessionId: string, force = true) => {
    if (!sessionId || summarizingSid) return;
    setContextMenu(null);
    setSummarizingSid(sessionId);
    setFeedback({ tone: "info", text: "正在调用 DSH 默认模型概括会话摘要…" });
    try {
      const res = await callWeaveRpc<{
        summary: string;
        decision: string;
        model: string;
        cached: boolean;
      }>(props.rpc, "curate", {
        op: "summarize_session",
        sessionId,
        force,
      });
      if (res.ok && res.value) {
        const { summary, decision, model } = res.value;
        setSummaries((prev) => ({
          ...prev,
          [sessionId]: {
            ...prev[sessionId],
            title: prev[sessionId]?.title ?? sessionId,
            summary,
            decision,
            summarySource: "llm",
          },
        }));
        setOverview((prev) => ({
          ...prev,
          sessions: prev.sessions.map((s) =>
            s.sessionId === sessionId
              ? { ...s, summary, decision, summarySource: "llm" }
              : s,
          ),
        }));
        setHits((prev) =>
          prev.map((h) => (h.sessionId === sessionId ? { ...h, summary, decision } : h)),
        );
        props.onHoverInvalidate?.(sessionId);
        setFeedback({
          tone: "success",
          text: `AI 摘要已更新${model ? `（${model}）` : ""}`,
        });
      } else {
        setFeedback({ tone: "danger", text: res.error?.message ?? "AI 概括失败" });
      }
    } finally {
      setSummarizingSid(null);
    }
  };

  const handleCurateEdge = async (op: "pin_edge" | "suppress_edge", targetSid: string) => {
    const matchedEdge = findCurationEdgeForSession(centerSessionId, targetSid, subEdges);
    if (!matchedEdge) {
      setFeedback({ tone: "warning", text: "未找到与当前中心会话直接关联的可整理边" });
      return;
    }
    const edgeKey = {
      srcType: matchedEdge.srcType,
      srcId: matchedEdge.srcId,
      relation: matchedEdge.relation,
      dstType: matchedEdge.dstType,
      dstId: matchedEdge.dstId,
    };
    const nextPinned = !matchedEdge.pinned;
    const res = await callWeaveRpc(props.rpc, "curate", {
      op,
      edgeKey,
      pinned: op === "pin_edge" ? nextPinned : undefined,
    });
    if (res.ok) {
      setFeedback({
        tone: "success",
        text:
          op === "pin_edge"
            ? nextPinned
              ? "已置顶此关系（已写入整理日志）"
              : "已取消置顶此关系（已写入整理日志）"
            : "已屏蔽该关系（重建不复活）",
      });
      setRefreshNonce((n) => n + 1);
    } else {
      setFeedback({ tone: "danger", text: res.error?.message ?? "整理操作失败" });
    }
  };

  const handleConfirm = async () => {
    if (draftIds.length === 0) return;
    if (!targetSessionId) {
      setFeedback({ tone: "warning", text: "请先打开一个目标会话后再加入引用" });
      return;
    }
    const selected = draftIds.map((sid) => {
      const hit = hits.find((h) => h.sessionId === sid);
      const ovSess = overview.sessions.find((s) => s.sessionId === sid);
      const sum = summaries[sid];
      const wsId = hit?.workspaceId ?? ovSess?.workspaceId;
      return {
        sessionId: sid,
        label: hit?.title ?? ovSess?.title ?? sum?.title ?? sid,
        workspaceName: wsId ? wsLabelOf(wsId) : undefined,
      };
    });

    // 优先通过输入区左上方引用卡片挂载（不污染输入框文本；发送时由 Host agent/pre-step 透明交给 DSH 原生解析）
    if (props.composerRefs) {
      if (draftIds.length > remainingQuota) {
        setFeedback({
          tone: "warning",
          text: `超出最大引用上限（${maxRefs} 条，当前已挂载 ${existingMentions} 条）`,
        });
        return;
      }
      props.composerRefs.add(targetSessionId, selected, maxRefs);
      resetOnClose();
      if (props.embedded) {
        props.openSession?.(targetSessionId);
      }
      return;
    }

    if (!writeActions) {
      setFeedback({ tone: "warning", text: "当前无可写入的对话输入框，请先打开目标会话" });
      return;
    }
    const planRes = await callWeaveRpc<{
      exceeded: boolean;
      maxReferences: number;
      formattedText: string;
    }>(props.rpc, "plan_mention", {
      currentInputText: currentDraft,
      currentSessionId: targetSessionId,
      selected,
    });

    if (!planRes.ok || !planRes.value) {
      setFeedback({ tone: "danger", text: planRes.error?.message ?? "校验引用额度失败" });
      return;
    }
    if (planRes.value.exceeded) {
      setFeedback({
        tone: "warning",
        text: `超出原生最大引用上限（${planRes.value.maxReferences} 条，含输入框已有引用）`,
      });
      return;
    }

    const mentionText = planRes.value.formattedText;
    let inserted = false;
    if (mentionText) {
      try {
        if (typeof writeActions.captureInsertion === "function" && typeof writeActions.insertText === "function") {
          const span = writeActions.captureInsertion();
          inserted = writeActions.insertText(`${mentionText} `, span) !== false;
          if (inserted) writeActions.persistDraft?.();
        }
      } catch {
        inserted = false;
      }
      if (!inserted && typeof writeActions.setDraft === "function") {
        const next = currentDraft.trim() ? `${currentDraft} ${mentionText} ` : `${mentionText} `;
        writeActions.setDraft(next);
        writeActions.persistDraft?.();
        inserted = true;
      }
    }

    if (!inserted) {
      setFeedback({ tone: "danger", text: "未能写入输入框，已保留你的勾选" });
      return;
    }

    resetOnClose();
    if (props.embedded && targetSessionId) {
      props.openSession?.(targetSessionId);
    }
  };

  const wsLabelOf = (wsId?: string) => (wsId ? wsNameMap.get(wsId) ?? shortWsName(wsId) : "");

  const isSessionArchived = (sid?: string, nodeArchived?: boolean): boolean => {
    if (!sid) return false;
    if (nodeArchived) return true;
    if (props.isSessionArchived?.(sid)) return true;
    if (summaries[sid]?.archived) return true;
    if (overview.sessions.find((s) => s.sessionId === sid)?.archived) return true;
    if (subNodes.find((n) => n.sessionId === sid)?.archived) return true;
    if (hits.find((h) => h.sessionId === sid)?.archived) return true;
    return false;
  };

  const tryOpenSession = (sid: string, archived?: boolean): boolean => {
    if (!sid || !props.openSession) return false;
    if (isSessionArchived(sid, archived)) {
      setContextMenu(null);
      setFeedback({ tone: "warning", text: "已归档会话不支持直接打开" });
      return false;
    }
    try {
      const res = props.openSession(sid);
      if (res === false) {
        setContextMenu(null);
        setFeedback({ tone: "warning", text: "无法打开该会话" });
        return false;
      }
      if (res && typeof res === "object" && res.ok === false) {
        setContextMenu(null);
        setFeedback({ tone: "warning", text: res.message || "无法打开该会话" });
        return false;
      }
      resetOnClose();
      return true;
    } catch {
      setContextMenu(null);
      setFeedback({ tone: "warning", text: "无法打开该会话（可能已被删除或已归档）" });
      return false;
    }
  };

  const jumpToStarGraph = (n: CanvasNode) => {
    setContextMenu(null);
    setQuery("");
    if (n.agentKey) {
      setAgentFilter(n.agentKey);
      setKindFilter("all");
      setTagFilter("all");
      setGraphScope("overview");
      if (n.nodeType === "agent") {
        setInspectedNodeId(n.id);
        setSpotlightMode("node");
      } else {
        setSpotlightMode("auto");
      }
      setFeedback({
        tone: "info",
        text: `已进入「${n.agentDisplayName ?? n.title}」关联织网`,
      });
      return;
    }
    if (n.entityName) {
      setTagFilter(n.entityName);
      setAgentFilter("all");
      setGraphScope("overview");
      setSpotlightMode("all");
      setFeedback({ tone: "info", text: `已进入「#${n.entityName}」关联织网` });
      return;
    }
    if (n.sessionId) {
      setOverviewFocusSessionId(n.sessionId);
      setAgentFilter("all");
      setKindFilter("all");
      setTagFilter("all");
      setGraphScope("overview");
      setInspectedNodeId(`sess:${n.sessionId}`);
      setSpotlightMode("node");
      setFeedback({
        tone: "info",
        text: `已在全局织网中聚焦「${clampVisualText(n.title, 20)}」`,
      });
    }
  };

  const focusEgoOnSession = (sessionId: string, workspaceId?: string) => {
    setContextMenu(null);
    setQuery("");
    setAgentFilter("all");
    setTagFilter("all");
    setKindFilter("all");
    setGraphScope("ego");
    setSpotlightMode("auto");
    setInspectedNodeId(`sess:${sessionId}`);
    props.controller.setCenter(sessionId, workspaceId);
  };

  const openNodeContextMenu = (e: React.MouseEvent, node: CanvasNode) => {
    e.preventDefault();
    e.stopPropagation();
    setInspectedNodeId(node.id);
    const rect = modalRef.current?.getBoundingClientRect();
    const relX = rect ? e.clientX - rect.left : 220;
    const relY = rect ? e.clientY - rect.top : 180;
    const maxW = rect ? rect.width : 980;
    const maxH = rect ? rect.height : 680;
    const x = Math.max(12, Math.min(relX, maxW - 248));
    const y = Math.max(12, Math.min(relY, maxH - 250));
    setContextMenu({ x, y, node });
  };

  const copyText = (text: string, label: string) => {
    setContextMenu(null);
    if (!navigator.clipboard?.writeText) {
      setFeedback({ tone: "warning", text: `当前环境不支持复制${label}` });
      return;
    }
    void navigator.clipboard
      .writeText(text)
      .then(() => setFeedback({ tone: "success", text: `已复制${label}` }))
      .catch(() => setFeedback({ tone: "warning", text: `复制${label}失败` }));
  };

  const drawnSessionCount = isEgo
    ? canvas.nodes.filter((n) => Boolean(n.sessionId && n.sessionId !== centerSessionId)).length
    : canvas.nodes.filter((n) => Boolean(n.sessionId)).length;
  const totalSessionPool = isEgo
    ? subNodes.length
    : hasSearchQuery
      ? hits.length
      : Math.max(overview.sessions.length, overview.totalAvailableSessions ?? 0);
  const hiddenSessionCount = Math.max(
    canvas.overflowSessions,
    Math.max(0, totalSessionPool - drawnSessionCount),
  );

  // 真实可退出的聚光灯逻辑：spotlightMode === "all" 时绝不回退到种子！
  const spotlightFocusId =
    isEgo || spotlightMode === "all"
      ? null
      : spotlightMode === "node"
        ? inspectedNodeId && nodeById.has(inspectedNodeId)
          ? inspectedNodeId
          : null
        : targetSessionId && nodeById.has(`sess:${targetSessionId}`)
          ? `sess:${targetSessionId}`
          : null;

  const spotlight = computeSpotlightSet(spotlightFocusId, canvas.nodes, canvas.edges);

  const inspectedCanvasNode =
    inspectedNodeId && nodeById.has(inspectedNodeId)
      ? nodeById.get(inspectedNodeId)
      : isEgo && centerSessionId
        ? nodeById.get(`sess:${centerSessionId}`)
        : spotlightFocusId
          ? nodeById.get(spotlightFocusId)
          : undefined;

  const inspectedSid = inspectedCanvasNode?.sessionId;
  const inspectedOverviewSess = inspectedSid
    ? overview.sessions.find((s) => s.sessionId === inspectedSid)
    : undefined;
  const inspectedSum: SummaryView | undefined = inspectedSid
    ? summaries[inspectedSid] ??
      (inspectedOverviewSess
        ? {
            title: inspectedOverviewSess.title,
            summary: inspectedOverviewSess.summary,
            decision: inspectedOverviewSess.decision,
            summarySource: inspectedOverviewSess.summarySource,
            files: inspectedOverviewSess.files,
          }
        : undefined)
    : undefined;

  const hotEntities = topEntities.filter((e) => !e.manual);
  const customEntities = topEntities.filter((e) => Boolean(e.manual));
  const defaultHotCount = 6;
  const defaultCustomCount = 8;
  const visibleEntities = entitiesExpanded ? hotEntities : hotEntities.slice(0, defaultHotCount);
  const hiddenEntityCount = Math.max(0, hotEntities.length - defaultHotCount);
  const visibleCustomEntities = customExpanded
    ? customEntities
    : customEntities.slice(0, defaultCustomCount);
  const hiddenCustomCount = Math.max(0, customEntities.length - defaultCustomCount);
  const visibleNodeTypes = new Set(canvas.nodes.map((n) => n.nodeType));
  const targetTitle = targetSessionId ? summaries[targetSessionId]?.title ?? shortWsName(targetSessionId) : "";

  const panelEl = React.createElement(
    "div",
    {
      ref: modalRef,
      className: `sw-modal ${snap.view === "graph" ? "sw-graph-mode" : ""} ${props.embedded ? "sw-modal-embedded" : ""}`,
      role: props.embedded ? "region" : "dialog",
      "aria-modal": props.embedded ? undefined : true,
      "aria-label": (props.getBrand ? props.getBrand() : getBrandNames(detectChineseLocale())).fullName,
      onClick: () => {
        if (contextMenu) setContextMenu(null);
      },
    },
    // 1. 顶栏（52px，中性分段控件，无多余亮紫）
    React.createElement(
      "div",
      { className: "sw-modal-head" },
      React.createElement(
        "div",
        { className: "sw-search-wrap" },
        React.createElement("input", {
          className: "sw-search-input",
          "aria-label": "搜索会话、中文词、实体或文件",
          autoFocus: !props.embedded,
          value: query,
            onChange: (e: React.ChangeEvent<HTMLInputElement>) => setQuery(e.target.value),
            placeholder: "搜索会话标题、2字中文、实体名称或文件路径…",
          }),
          hasSearchQuery
            ? React.createElement(
                "div",
                { className: "sw-search-suffix" },
                React.createElement(
                  "span",
                  { className: "sw-count", "aria-live": "polite" },
                  `${hits.length} 条`,
                ),
                React.createElement(
                  "button",
                  {
                    type: "button",
                    className: "sw-search-clear",
                    "aria-label": "清空搜索",
                    onClick: () => setQuery(""),
                  },
                  "×",
                ),
              )
            : null,
        ),
        React.createElement(
          "div",
          { className: "sw-seg", role: "tablist", "aria-label": "展示视图" },
          React.createElement(
            "button",
            {
              type: "button",
              role: "tab",
              "aria-selected": snap.view === "graph",
              onClick: () => props.controller.setView("graph"),
            },
            "关系网",
          ),
          React.createElement(
            "button",
            {
              type: "button",
              role: "tab",
              "aria-selected": snap.view === "list",
              onClick: () => props.controller.setView("list"),
            },
            hasSearchQuery ? `列表 (${hits.length})` : "列表",
          ),
        ),
      ),
      // 2. 三层独立筛选栈（L1 范围与协同 Agent / L2 实体分类下划线 / L3 热门实体标签）
      React.createElement(
        "div",
        { className: "sw-filter-stack" },
        // L1：工作区 + 协同 Agent + 含归档
        React.createElement(
          "div",
          { className: "sw-filter-level", role: "group", "aria-label": "范围与协同 Agent" },
          React.createElement("span", { className: "sw-filter-lbl" }, "筛选范围"),
          React.createElement(
            "div",
            { className: "sw-filter-items" },
            React.createElement(
              "select",
              {
                className: "sw-select",
                "aria-label": "选择工作区",
                value: wsFilter,
                onChange: (e: React.ChangeEvent<HTMLSelectElement>) => {
                  setWsFilter(e.target.value);
                  setTagFilter("all");
                },
              },
              React.createElement("option", { value: "" }, "全部工作区"),
              workspaces.map((w) =>
                React.createElement(
                  "option",
                  { key: w.workspaceId, value: w.workspaceId },
                  `${clampVisualText(w.displayName || shortWsName(w.workspaceId), 20)} (${w.sessionCount})`,
                ),
              ),
            ),
            agents.length > 0
              ? React.createElement(
                  React.Fragment,
                  null,
                  React.createElement("span", { className: "sw-filter-lbl", style: { marginLeft: 8 } }, "Agent"),
                  React.createElement(
                    "button",
                    {
                      type: "button",
                      className: "sw-agent-option",
                      "aria-pressed": agentFilter === "all",
                      onClick: () => setAgentFilter("all"),
                    },
                    "全部",
                  ),
                  agents.slice(0, 5).map((a) =>
                    React.createElement(
                      "button",
                      {
                        key: a.agent,
                        type: "button",
                        className: "sw-agent-option",
                        "aria-pressed": agentFilter === a.agent,
                        onClick: () => {
                          const next = agentFilter === a.agent ? "all" : a.agent;
                          setAgentFilter(next);
                          if (next !== "all") {
                            setKindFilter("all");
                            setTagFilter("all");
                            setGraphScope("overview");
                            setSpotlightMode("auto");
                          }
                        },
                      },
                      React.createElement("span", {
                        className: "sw-dot",
                        style: { background: "var(--sw-agent)", opacity: agentFilter === a.agent ? 1 : 0.6 },
                      }),
                      React.createElement("span", null, a.displayName),
                      !wsFilter
                        ? React.createElement("span", { className: "sw-count" }, a.linkedDshSessionCount)
                        : null,
                    ),
                  ),
                )
              : null,
          ),
          React.createElement(
            "div",
            { style: { display: "inline-flex", alignItems: "center", gap: 8 } },
            React.createElement(
              "label",
              { style: { display: "inline-flex", alignItems: "center", gap: 5, cursor: "pointer", fontSize: 12, color: "var(--sw-body)" } },
              React.createElement("input", {
                type: "checkbox",
                checked: includeArchived,
                onChange: (e: React.ChangeEvent<HTMLInputElement>) => setIncludeArchived(e.target.checked),
              }),
              "含归档",
            ),
            hasAnyFilter
              ? React.createElement(
                  "button",
                  { type: "button", className: "sw-link-btn", onClick: clearFilters },
                  "清除",
                )
              : null,
          ),
        ),
        React.createElement("div", { className: "sw-filter-divider" }),
        // L2：实体分类（纯文字 + 底部 2px 短线；选中子实体时父类短线依然保留！）
        React.createElement(
          "div",
          { className: "sw-filter-level", role: "group", "aria-label": "实体分类" },
          React.createElement("span", { className: "sw-filter-lbl" }, "实体分类"),
          React.createElement(
            "div",
            { className: "sw-filter-items" },
            (["all", "service", "feature", "concept"] as const).map((k) =>
              React.createElement(
                "button",
                {
                  key: k,
                  type: "button",
                  className: "sw-kind-option",
                  "aria-pressed": agentFilter === "all" && kindFilter === k,
                  onClick: () => {
                    if (kindFilter !== k) setTagFilter("all");
                    setKindFilter(k);
                    setAgentFilter("all");
                    if (k !== "all") {
                      setGraphScope("overview");
                      setSpotlightMode("all");
                    }
                  },
                },
                k !== "all"
                  ? React.createElement("span", {
                      className: "sw-dot",
                      style: { background: KIND_ACCENT_COLOR[k] },
                    })
                  : null,
                ENTITY_KIND_LABELS[k],
              ),
            ),
          ),
          agentFilter !== "all"
            ? React.createElement(
                "span",
                { className: "sw-count", style: { fontSize: 11 } },
                "选实体将切出 Agent 聚类",
              )
            : React.createElement("span", null),
        ),
        // L3：独立一行的热门实体标签（纯高频自动提取实体，默认 6 个 + 紧邻展开/收起按钮）
        hotEntities.length > 0 || (customEntities.length === 0 && kindFilter !== "all")
          ? React.createElement(
              "div",
              { className: "sw-filter-level", role: "group", "aria-label": "热门实体" },
              React.createElement("span", { className: "sw-filter-lbl" }, "热门实体"),
              React.createElement(
                "div",
                { className: "sw-filter-items", "data-expanded": String(entitiesExpanded) },
                visibleEntities.length > 0
                  ? visibleEntities.map((ent) => {
                      const active = tagFilter === ent.canonicalName;
                      return React.createElement(
                        "button",
                        {
                          key: ent.id,
                          type: "button",
                          className: "sw-entity-option",
                          title: `${ENTITY_KIND_LABELS[ent.kind] ?? "实体"}：${ent.canonicalName}（${ent.sessionCount} 条）`,
                          "aria-pressed": active,
                          onClick: () => {
                            const next = active ? "all" : ent.canonicalName;
                            setTagFilter(next);
                            setAgentFilter("all");
                            if (next !== "all") {
                              setGraphScope("overview");
                              setSpotlightMode("all");
                            }
                          },
                        },
                        React.createElement("span", { className: "sw-entity-hash" }, "#"),
                        React.createElement("span", { className: "sw-entity-name" }, ent.canonicalName),
                        React.createElement("span", { className: "sw-count" }, ent.sessionCount),
                      );
                    })
                  : React.createElement(
                      "span",
                      { className: "sw-count" },
                      "该分类暂无实体",
                    ),
                hiddenEntityCount > 0
                  ? React.createElement(
                      "button",
                      {
                        type: "button",
                        className: "sw-link-btn",
                        "aria-expanded": entitiesExpanded,
                        onClick: () => setEntitiesExpanded((v) => !v),
                      },
                      entitiesExpanded ? "收起" : `更多 ${hiddenEntityCount}`,
                    )
                  : null,
              ),
              React.createElement("span", null),
            )
          : null,
        // L4：独立一行的自定义标签（用户手动添加的会话标签与设置里的自定义关键词，独立展示、不被热门实体挤占）
        customEntities.length > 0
          ? React.createElement(
              "div",
              { className: "sw-filter-level", role: "group", "aria-label": "自定义标签" },
              React.createElement("span", { className: "sw-filter-lbl" }, "自定义标签"),
              React.createElement(
                "div",
                { className: "sw-filter-items", "data-expanded": String(customExpanded) },
                visibleCustomEntities.map((ent) => {
                  const active = tagFilter === ent.canonicalName;
                  return React.createElement(
                    "button",
                    {
                      key: ent.id,
                      type: "button",
                      className: "sw-entity-option sw-entity-custom",
                      title: `自定义标签 · ${ENTITY_KIND_LABELS[ent.kind] ?? "实体"}：${ent.canonicalName}（${ent.sessionCount} 条）`,
                      "aria-pressed": active,
                      onClick: () => {
                        const next = active ? "all" : ent.canonicalName;
                        setTagFilter(next);
                        setAgentFilter("all");
                        if (next !== "all") {
                          setGraphScope("overview");
                          setSpotlightMode("all");
                        }
                      },
                    },
                    React.createElement("span", { className: "sw-entity-hash" }, "#"),
                    React.createElement("span", { className: "sw-entity-name" }, ent.canonicalName),
                    React.createElement("span", { className: "sw-count" }, ent.sessionCount),
                  );
                }),
                hiddenCustomCount > 0
                  ? React.createElement(
                      "button",
                      {
                        type: "button",
                        className: "sw-link-btn",
                        "aria-expanded": customExpanded,
                        onClick: () => setCustomExpanded((v) => !v),
                      },
                      customExpanded ? "收起" : `更多 ${hiddenCustomCount}`,
                    )
                  : null,
              ),
              React.createElement("span", null),
            )
          : null,
      ),
      // 3. 主体区
      React.createElement(
        "div",
        { className: "sw-body" },
        snap.view === "list"
          ? React.createElement(OverlayListView, {
              hits,
              query,
              hasSearchQuery,
              targetSessionId,
              selectionEnabled,
              draftIds,
              remainingQuota,
              isMac,
              hasOpenSession: Boolean(props.openSession),
              isSessionArchived,
              onToggleDraft: toggleDraft,
              onOpenSession: tryOpenSession,
              onInspectGraph: (h) => {
                setQuery("");
                setAgentFilter("all");
                setTagFilter("all");
                setKindFilter("all");
                setGraphScope("ego");
                setSpotlightMode("auto");
                setInspectedNodeId(`sess:${h.sessionId}`);
                props.controller.setCenter(h.sessionId, h.workspaceId);
                props.controller.setView("graph");
              },
            })
          : React.createElement(
              "div",
              { className: "sw-graph-split" },
              React.createElement(OverlayGraphCanvas, {
                stageCanvasRef,
                viewport,
                canvas,
                nodeById,
                spotlight,
                spotlightMode,
                isEgo,
                hasSearchQuery,
                query,
                hitsCount: hits.length,
                centerSessionId,
                targetSessionId,
                summaries,
                subEntitiesCount: subEntities.length,
                subNodesCount: subNodes.length,
                navState,
                swipeHint,
                inspectedNodeId,
                inspectedCanvasNode,
                hoveredNodeId,
                selectionEnabled,
                draftIds,
                remainingQuota,
                isMac,
                hasOpenSession: Boolean(props.openSession),
                hasContextMenu: Boolean(contextMenu),
                drawnSessionCount,
                hiddenSessionCount,
                visibleNodeTypes,
                isSessionArchived,
                onNavigateHistory: navigateHistory,
                onSwitchToEgo: () => {
                  setQuery("");
                  setAgentFilter("all");
                  setTagFilter("all");
                  setKindFilter("all");
                  setGraphScope("ego");
                  setSpotlightMode("auto");
                  if (centerSessionId) setInspectedNodeId(`sess:${centerSessionId}`);
                },
                onSwitchToOverview: () => {
                  setContextMenu(null);
                  setOverviewFocusSessionId(targetSessionId);
                  setGraphScope("overview");
                  setSpotlightMode("auto");
                },
                onShowAllGraph: () => setSpotlightMode("all"),
                onReturnToTargetSession: () => {
                  if (!targetSessionId) return;
                  setInspectedNodeId(`sess:${targetSessionId}`);
                  props.controller.setCenter(targetSessionId);
                },
                onClearContextMenu: () => setContextMenu(null),
                onSetSpotlightMode: setSpotlightMode,
                onSetHoveredNodeId: setHoveredNodeId,
                onSetInspectedNodeId: setInspectedNodeId,
                onOpenSession: tryOpenSession,
                onToggleDraft: toggleDraft,
                onJumpToStarGraph: jumpToStarGraph,
                onOpenNodeContextMenu: openNodeContextMenu,
                onSwitchToList: () => props.controller.setView("list"),
              }),
              React.createElement(OverlayInspectorPanel, {
                inspectedCanvasNode,
                inspectedSid,
                inspectedSum,
                inspectedDetail,
                centerSessionId,
                isEgo,
                isMac,
                hasOpenSession: Boolean(props.openSession),
                summarizingSid,
                wsLabelOf,
                isSessionArchived,
                onOpenSession: tryOpenSession,
                onSummarizeSession: (sid, force) => void handleSummarizeSession(sid, force),
                onCenterOnSession: (sid, wsId) => {
                  setQuery("");
                  setAgentFilter("all");
                  setTagFilter("all");
                  setKindFilter("all");
                  setGraphScope("ego");
                  setSpotlightMode("auto");
                  setInspectedNodeId(`sess:${sid}`);
                  props.controller.setCenter(sid, wsId);
                },
                onFilterByAgent: (agentKey) => {
                  setAgentFilter(agentKey);
                  setKindFilter("all");
                  setTagFilter("all");
                  setGraphScope("overview");
                  setSpotlightMode("auto");
                },
                onFilterByEntity: (entityName) => {
                  setTagFilter(entityName);
                  setAgentFilter("all");
                  setGraphScope("overview");
                  setSpotlightMode("all");
                },
                onOpenTagEditor: props.onOpenTagEditor,
              }),
            ),
      ),
      // 4. 底栏：仅在已打开会话可引用时展示多选引用栏；独立全屏浏览页隐藏冗余底栏
      selectionEnabled || !props.embedded || Boolean(feedback)
        ? React.createElement(
            "div",
            { className: "sw-foot" },
            React.createElement(
              "span",
              {
                "aria-live": "polite",
                style: {
                  color:
                    feedback?.tone === "danger"
                      ? "var(--sw-danger)"
                      : feedback?.tone === "warning" || (selectionEnabled && overQuota)
                        ? "var(--sw-warning)"
                        : feedback?.tone === "success"
                          ? "var(--sw-success)"
                          : "var(--sw-muted)",
                },
              },
              feedback?.text ||
                (selectionEnabled
                  ? overQuota
                    ? `超出引用上限（剩余 ${remainingQuota}/${maxRefs}，已挂载 ${existingMentions} 条）`
                    : `已选 ${draftIds.length} · 还可添加 ${Math.max(0, remainingQuota - draftIds.length)}/${maxRefs}${targetTitle ? ` · 引用至「${clampVisualText(targetTitle, 16)}」` : ""}`
                  : "浏览模式 · 打开具体会话后可勾选并加入引用"),
            ),
            React.createElement(
              "div",
              { style: { display: "flex", alignItems: "center", gap: 8 } },
              selectionEnabled && draftIds.length > 0
                ? React.createElement(
                    "button",
                    {
                      type: "button",
                      className: "sw-link-btn",
                      onClick: () => {
                        setDraftIds([]);
                        setFeedback(null);
                      },
                    },
                    "清空已选",
                  )
                : null,
              !props.embedded
                ? React.createElement(
                    "button",
                    {
                      type: "button",
                      className: "sw-btn-cancel",
                      onClick: resetOnClose,
                    },
                    selectionEnabled ? "取消" : "关闭",
                  )
                : feedback
                  ? React.createElement(
                      "button",
                      {
                        type: "button",
                        className: "sw-link-btn",
                        onClick: () => setFeedback(null),
                      },
                      "知道了",
                    )
                  : null,
              selectionEnabled
                ? React.createElement(
                    "button",
                    {
                      type: "button",
                      className: "sw-btn-primary",
                      disabled: draftIds.length === 0 || overQuota,
                      onClick: () => void handleConfirm(),
                    },
                    draftIds.length > 0 ? `加入引用（${draftIds.length}）` : "加入引用",
                  )
                : null,
            ),
          )
        : null,
      // 5. 节点右键上下文菜单（防溢出定位，按节点类型给出精准操作列表）
      contextMenu
        ? React.createElement(OverlayNodeContextMenu, {
            contextMenu,
            isEgo,
            spotlightMode,
            inspectedNodeId,
            centerSessionId,
            targetSessionId,
            selectionEnabled,
            draftIds,
            subEdges,
            summarizingSid,
            isMac,
            hasOpenSession: Boolean(props.openSession),
            hasOpenTagEditor: Boolean(props.onOpenTagEditor),
            isSessionArchived,
            onClose: () => setContextMenu(null),
            onOpenSession: tryOpenSession,
            onJumpToStarGraph: jumpToStarGraph,
            onSummarizeSession: (sid, force) => void handleSummarizeSession(sid, force),
            onFocusEgoOnSession: focusEgoOnSession,
            onOpenTagEditor: props.onOpenTagEditor,
            onToggleDraft: toggleDraft,
            onCurateEdge: (op, targetSid) => void handleCurateEdge(op, targetSid),
            onToggleSpotlight: (isSpotlighted) => setSpotlightMode(isSpotlighted ? "all" : "node"),
            onCopyText: copyText,
            onViewEntityInList: (entityName) => {
              setTagFilter(entityName);
              setAgentFilter("all");
              props.controller.setView("list");
            },
            onMuteEntity: (entId, entName) => {
              void callWeaveRpc(props.rpc, "curate", {
                op: "mute_entity",
                entityId: entId,
                muted: true,
              }).then((res) => {
                if (res.ok) {
                  if (tagFilter === entName) setTagFilter("all");
                  props.onHoverInvalidate?.();
                  setFeedback({
                    tone: "success",
                    text: `已全局隐藏标签「#${entName}」（重建不复活）`,
                  });
                  setRefreshNonce((n) => n + 1);
                } else {
                  setFeedback({
                    tone: "danger",
                    text: res.error?.message ?? "隐藏标签失败",
                  });
                }
              });
            },
          })
        : null,
  );

  if (props.embedded) {
    return React.createElement("div", { className: "sw-page-shell" }, panelEl);
  }
  return React.createElement(
    "div",
    {
      className: "sw-backdrop",
      onClick: (e: React.MouseEvent<HTMLDivElement>) => {
        if (e.target === e.currentTarget) resetOnClose();
      },
    },
    panelEl,
  );
}
