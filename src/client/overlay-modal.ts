import * as React from "react";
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

interface SearchHit {
  sessionId: string;
  workspaceId: string;
  title: string;
  summary: string;
  decision?: string;
  tags: Array<{ id: string; kind?: string; canonicalName: string }>;
  updatedAt: number;
}

interface SubgraphReason {
  relation: string;
  viaEntity?: string;
  provenance?: string;
  confidence?: number;
}

interface SubgraphNode {
  sessionId: string;
  workspaceId: string;
  hop: number;
  score: number;
  updatedAt: number;
  reasons: SubgraphReason[];
}

interface SubgraphEntity {
  id: string;
  kind: string;
  canonicalName: string;
  sessionCount: number;
  metadata?: Record<string, unknown>;
}

interface SubgraphEdge {
  id: string;
  srcType: "session" | "entity";
  srcId: string;
  dstType: "session" | "entity";
  dstId: string;
  relation: string;
  provenance: string;
  confidence: number;
  pinned?: boolean;
}

interface OverviewPayload {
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

interface SummaryView {
  title: string;
  summary: string;
  decision?: string;
  summarySource?: "llm" | "rule";
  files?: string[];
}

interface TopEntityView {
  id: string;
  kind: string;
  canonicalName: string;
  sessionCount: number;
}

interface WorkspaceView {
  workspaceId: string;
  displayName?: string;
  sessionCount: number;
  optOut: boolean;
}

interface AgentView {
  agent: string;
  displayName: string;
  linkedDshSessionCount: number;
}

interface CanvasNode {
  id: string;
  nodeType: "current" | "center" | "session" | "service" | "feature" | "concept" | "agent" | "agent_hub";
  roleText: string;
  title: string;
  subtitle: string;
  x: number;
  y: number;
  w: number;
  h: number;
  rx: number;
  sessionId?: string;
  workspaceId?: string;
  entityName?: string;
  agentKey?: string;
  agentDisplayName?: string;
  externalSessionId?: string;
  externalCwd?: string;
  hop?: number;
  reasons?: SubgraphReason[];
}

interface CanvasEdge {
  id: string;
  fromId: string;
  toId: string;
  label: string;
  dashed: boolean;
  tone: "lineage" | "conch" | "service" | "feature" | "concept";
}

const CANVAS_W = 860;
const CANVAS_H = 540;
const CANVAS_PAD = 18;

interface CanvasViewport {
  w: number;
  h: number;
  maxOverviewHubs: number;
  maxOverviewSessions: number;
  maxEgoDirectEntities: number;
  maxEgoOuterSessions: number;
  queryLimit: number;
}

/**
 * 按当前桌面端绘图区实际尺寸动态计算虚拟画布与节点容量：
 * 弹窗紧凑窗口保持清爽（~10 条），全屏「会话图谱」或大屏自动扩展画布与展示条数（最多 24 条）
 */
function computeCanvasViewport(stageW: number, stageH: number): CanvasViewport {
  const safeW = stageW > 0 ? stageW : CANVAS_W;
  const safeH = stageH > 0 ? stageH : CANVAS_H;
  // 按 60px 量化，避免拖拽窗口时频繁重算与重复请求
  const qW = Math.round(safeW / 60) * 60;
  const qH = Math.round(safeH / 60) * 60;
  const w = Math.max(CANVAS_W, Math.min(1440, qW));
  const h = Math.max(CANVAS_H, Math.min(920, qH));
  const ratio = (w * h) / (CANVAS_W * CANVAS_H);
  const maxOverviewHubs = Math.max(6, Math.min(10, Math.round(6 + (ratio - 1) * 3.0)));
  const maxOverviewSessions = Math.max(10, Math.min(24, Math.round(10 + (ratio - 1) * 9.5)));
  const maxEgoDirectEntities = Math.max(6, Math.min(9, Math.round(6 + (ratio - 1) * 2.2)));
  const maxEgoOuterSessions = Math.max(9, Math.min(20, Math.round(9 + (ratio - 1) * 7.5)));
  const queryLimit = Math.min(28, maxOverviewSessions + 4);
  return {
    w,
    h,
    maxOverviewHubs,
    maxOverviewSessions,
    maxEgoDirectEntities,
    maxEgoOuterSessions,
    queryLimit,
  };
}

const DEFAULT_VIEWPORT = computeCanvasViewport(CANVAS_W, CANVAS_H);

const ENTITY_KIND_LABELS: Record<string, string> = {
  all: "全部",
  service: "服务与系统",
  feature: "核心功能",
  concept: "业务概念",
};

const KIND_ACCENT_COLOR: Record<string, string> = {
  current: "#b6baff",
  center: "#c6c6ce",
  agent: "#6bd6b0",
  agent_hub: "#6bd6b0",
  service: "#7bc9ef",
  feature: "#c4a7ed",
  concept: "#e7bd80",
  session: "#a1a1aa",
};

function clampVisualText(text: string, maxUnits: number): string {
  const clean = text.replace(/[\r\n\t]+/g, " ").trim();
  let units = 0;
  let out = "";
  for (const ch of clean) {
    const u = /[\u2e80-\u9fff\uff00-\uffef]/.test(ch) ? 1.85 : 1;
    if (units + u > maxUnits) return `${out.trimEnd()}…`;
    units += u;
    out += ch;
  }
  return out;
}

function shortWsName(ws: string): string {
  const parts = ws.split("/").filter(Boolean);
  return parts[parts.length - 1] || ws;
}

function countExistingMentions(text: string): number {
  const ids = new Set<string>();
  const re = /@\[[^\]]*\]\(dsh-session:([A-Za-z0-9_-]+)\)/g;
  for (const m of text.matchAll(re)) {
    if (m[1]) ids.add(m[1]);
  }
  return ids.size;
}

function entityKindToNodeType(kind?: string): "service" | "feature" | "concept" {
  if (kind === "service") return "service";
  if (kind === "feature") return "feature";
  return "concept";
}

function formatEdgeShortLabel(relation: string): string {
  if (relation === "forked_from") return "分叉自";
  if (relation === "subagent_of") return "子代理";
  if (relation === "side_of") return "侧栏会话";
  if (relation === "rewound_from") return "回溯自";
  if (relation === "relayed_to" || relation === "conch_relayed_from_log") return "协同发送";
  if (relation.startsWith("conch")) return "Conch 协同";
  if (relation === "shared_entity") return "共享实体";
  if (relation === "has_entity") return "关联实体";
  if (relation === "search_hit") return "搜索命中";
  return relation;
}

function formatRelationBadge(r: SubgraphReason): string {
  if (r.relation === "shared_entity" && r.viaEntity) return `共享实体 · ${r.viaEntity}`;
  if (r.relation.startsWith("conch:")) return `协同 · ${r.relation.slice(6)}`;
  return formatEdgeShortLabel(r.relation);
}

function nodeSize(type: CanvasNode["nodeType"]): { w: number; h: number; rx: number } {
  if (type === "current" || type === "center") return { w: 196, h: 64, rx: 10 };
  if (type === "agent") return { w: 180, h: 60, rx: 10 };
  if (type === "agent_hub") return { w: 152, h: 58, rx: 12 };
  if (type === "session") return { w: 168, h: 56, rx: 9 };
  return { w: 148, h: 42, rx: 8 };
}

function rectsOverlap(
  a: { x: number; y: number; w: number; h: number },
  b: { x: number; y: number; w: number; h: number },
  gap = 12,
): boolean {
  return (
    Math.abs(a.x - b.x) < (a.w + b.w) / 2 + gap &&
    Math.abs(a.y - b.y) < (a.h + b.h) / 2 + gap
  );
}

function clampToCanvas(
  x: number,
  y: number,
  w: number,
  h: number,
  canvasW = CANVAS_W,
  canvasH = CANVAS_H,
): { x: number; y: number } {
  return {
    x: Math.max(CANVAS_PAD + w / 2, Math.min(canvasW - CANVAS_PAD - w / 2, x)),
    y: Math.max(CANVAS_PAD + h / 2, Math.min(canvasH - CANVAS_PAD - h / 2, y)),
  };
}

/**
 * 确定性避碰放置：先放中心/当前会话，其余节点在理想角度 ±8°/±16°/±26° 与径向外推间搜索无遮挡位置
 */
function placeWithoutOverlap(
  placed: CanvasNode[],
  cx: number,
  cy: number,
  angle: number,
  rx: number,
  ry: number,
  w: number,
  h: number,
  canvasW = CANVAS_W,
  canvasH = CANVAS_H,
): { x: number; y: number } | null {
  const angleOffsets = [0, 0.14, -0.14, 0.28, -0.28, 0.45, -0.45, 0.65, -0.65];
  const radialScales = [1, 1.08, 0.92, 1.18, 0.84, 1.28, 0.76];
  for (const sc of radialScales) {
    for (const da of angleOffsets) {
      const a = angle + da;
      const raw = clampToCanvas(
        cx + Math.cos(a) * rx * sc,
        cy + Math.sin(a) * ry * sc,
        w,
        h,
        canvasW,
        canvasH,
      );
      const cand = { x: raw.x, y: raw.y, w, h };
      if (!placed.some((p) => rectsOverlap(p, cand, 10))) {
        return raw;
      }
    }
  }
  return null;
}

/**
 * 三次贝塞尔端口走线：端点落在卡片边缘外 2px，避开圆角，平滑弧线连接
 */
function routeBezierEdge(a: CanvasNode, b: CanvasNode): {
  d: string;
  midX: number;
  midY: number;
} {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const horizontal = Math.abs(dx) >= Math.abs(dy) * 0.9;

  let p0x: number;
  let p0y: number;
  let p3x: number;
  let p3y: number;
  let nx0 = 0;
  let ny0 = 0;
  let nx3 = 0;
  let ny3 = 0;

  if (horizontal) {
    const dir = dx >= 0 ? 1 : -1;
    p0x = a.x + dir * (a.w / 2 + 2);
    p0y = a.y;
    p3x = b.x - dir * (b.w / 2 + 2);
    p3y = b.y;
    nx0 = dir;
    nx3 = -dir;
  } else {
    const dir = dy >= 0 ? 1 : -1;
    p0x = a.x;
    p0y = a.y + dir * (a.h / 2 + 2);
    p3x = b.x;
    p3y = b.y - dir * (b.h / 2 + 2);
    ny0 = dir;
    ny3 = -dir;
  }

  const dist = Math.hypot(p3x - p0x, p3y - p0y);
  const avail = horizontal ? Math.abs(p3x - p0x) : Math.abs(p3y - p0y);
  const handle = Math.min(avail * 0.55, Math.max(22, Math.min(dist * 0.36, 84)));
  const p1x = p0x + nx0 * handle;
  const p1y = p0y + ny0 * handle;
  const p2x = p3x + nx3 * handle;
  const p2y = p3y + ny3 * handle;

  // t = 0.5 处贝塞尔曲线中点
  const midX = 0.125 * p0x + 0.375 * p1x + 0.375 * p2x + 0.125 * p3x;
  const midY = 0.125 * p0y + 0.375 * p1y + 0.375 * p2y + 0.125 * p3y;

  return {
    d: `M ${p0x.toFixed(1)} ${p0y.toFixed(1)} C ${p1x.toFixed(1)} ${p1y.toFixed(1)}, ${p2x.toFixed(1)} ${p2y.toFixed(1)}, ${p3x.toFixed(1)} ${p3y.toFixed(1)}`,
    midX,
    midY,
  };
}

function buildOverviewCanvas(
  overview: OverviewPayload,
  activeSessionId?: string,
  wsNameMap?: Map<string, string>,
  viewport: CanvasViewport = DEFAULT_VIEWPORT,
): { nodes: CanvasNode[]; edges: CanvasEdge[]; overflowSessions: number } {
  const cw = viewport.w;
  const ch = viewport.h;
  const cx = cw / 2;
  const cy = ch / 2;
  const nodes: CanvasNode[] = [];
  const nodeMap = new Map<string, CanvasNode>();

  const hubs = overview.hubs.slice(0, viewport.maxOverviewHubs + 1);
  const agentHub = hubs.find((h) => h.kind === "agent");
  const ringHubs = (agentHub ? hubs.filter((h) => h.id !== agentHub.id) : hubs).slice(
    0,
    viewport.maxOverviewHubs,
  );

  if (agentHub) {
    const sz = nodeSize("agent_hub");
    const n: CanvasNode = {
      id: agentHub.id,
      nodeType: "agent_hub",
      roleText: `${agentHub.label} · 协同中心`,
      title: agentHub.label,
      subtitle: `${agentHub.sessionCount} 条关联 DSH 会话`,
      x: cx,
      y: cy,
      ...sz,
      agentKey: agentHub.id.replace(/^agent:/, ""),
      agentDisplayName: agentHub.label,
    };
    nodes.push(n);
    nodeMap.set(n.id, n);
  }

  const singleCenterHub = !agentHub && ringHubs.length === 1;
  const maxSafeRx = Math.max(260, cx - 108);
  const maxSafeRy = Math.max(175, cy - 52);
  const hubRx = singleCenterHub ? 0 : Math.min(maxSafeRx * 0.56, agentHub ? cw * 0.25 : cw * 0.21);
  const hubRy = singleCenterHub ? 0 : Math.min(maxSafeRy * 0.58, agentHub ? ch * 0.25 : ch * 0.21);
  const hubAngle = new Map<string, number>();

  ringHubs.forEach((h, i) => {
    const angle = (Math.PI * 2 * i) / Math.max(ringHubs.length, 1) - Math.PI / 2;
    const isExt = h.kind === "external_session";
    const meta = h.metadata ?? {};
    const agentDisplay = String(meta.agentDisplayName ?? h.sublabel ?? "外部 Agent");
    const shortId = String(meta.shortExternalId ?? "");
    const nodeType: CanvasNode["nodeType"] = isExt
      ? "agent"
      : h.sublabel === "search"
        ? "concept"
        : entityKindToNodeType(h.sublabel);
    const sz = nodeSize(nodeType);
    const pos = singleCenterHub
      ? { x: cx, y: cy }
      : placeWithoutOverlap(nodes, cx, cy, angle, hubRx, hubRy, sz.w, sz.h, cw, ch);
    if (!pos) return;
    hubAngle.set(h.id, angle);
    const kindLabel = h.sublabel === "search" ? "搜索命中" : ENTITY_KIND_LABELS[h.sublabel] ?? "业务概念";
    const n: CanvasNode = {
      id: h.id,
      nodeType,
      roleText: isExt ? `${agentDisplay} · 外部会话` : kindLabel,
      title: h.label,
      subtitle: isExt ? (shortId ? `ID ${shortId}` : agentDisplay) : `${h.sessionCount} 条会话`,
      x: pos.x,
      y: pos.y,
      ...sz,
      entityName: !isExt && h.sublabel !== "search" ? h.label.replace(/^#/, "") : undefined,
      agentKey: isExt ? String(meta.agent ?? "") : undefined,
      agentDisplayName: isExt ? agentDisplay : undefined,
      externalSessionId: isExt ? String(meta.externalSessionId ?? "") : undefined,
      externalCwd: isExt && typeof meta.externalCwd === "string" ? meta.externalCwd : undefined,
    };
    nodes.push(n);
    nodeMap.set(n.id, n);
  });

  // 优先放置当前 DSH 会话，其余按连接枢纽角度排序排布外环，带避碰保护
  const orderedSessions = [...overview.sessions].sort((a, b) => {
    if (activeSessionId && a.sessionId === activeSessionId) return -1;
    if (activeSessionId && b.sessionId === activeSessionId) return 1;
    const linkA = overview.links.find((l) => l.toId === a.sessionId || l.fromId === a.sessionId);
    const linkB = overview.links.find((l) => l.toId === b.sessionId || l.fromId === b.sessionId);
    const angA = linkA ? hubAngle.get(linkA.fromId) ?? 0 : 0;
    const angB = linkB ? hubAngle.get(linkB.fromId) ?? 0 : 0;
    return angA - angB;
  });

  let overflowSessions = 0;
  const maxOuter = viewport.maxOverviewSessions;
  const outerRx = orderedSessions.length > 5 ? maxSafeRx * 0.96 : maxSafeRx * 0.78;
  const outerRy = orderedSessions.length > 5 ? maxSafeRy * 0.96 : maxSafeRy * 0.8;

  orderedSessions.forEach((s, i) => {
    if (i >= maxOuter) {
      overflowSessions++;
      return;
    }
    const isCurrent = Boolean(activeSessionId && s.sessionId === activeSessionId);
    const nType: CanvasNode["nodeType"] = isCurrent ? "current" : "session";
    const sz = nodeSize(nType);
    const angle = (Math.PI * 2 * i) / Math.max(Math.min(orderedSessions.length, maxOuter), 1) - Math.PI / 2;
    const pos = placeWithoutOverlap(nodes, cx, cy, angle, outerRx, outerRy, sz.w, sz.h, cw, ch);
    if (!pos) {
      overflowSessions++;
      return;
    }
    const linkedReasons: SubgraphReason[] = overview.links
      .filter((l) => l.toId === s.sessionId || l.fromId === s.sessionId)
      .slice(0, 3)
      .map((l) => {
        const peerId = l.toId === s.sessionId ? l.fromId : l.toId;
        const peerHub = nodeMap.get(peerId);
        return {
          relation: l.relation,
          viaEntity: peerHub?.title,
          provenance: l.provenance,
          confidence: l.confidence,
        };
      });
    const n: CanvasNode = {
      id: `sess:${s.sessionId}`,
      nodeType: nType,
      roleText: isCurrent ? "当前 DSH 会话" : "历史 DSH 会话",
      title: s.title,
      subtitle: wsNameMap?.get(s.workspaceId) ?? shortWsName(s.workspaceId),
      x: pos.x,
      y: pos.y,
      ...sz,
      sessionId: s.sessionId,
      workspaceId: s.workspaceId,
      hop: isCurrent ? 0 : 1,
      reasons: linkedReasons,
    };
    nodes.push(n);
    nodeMap.set(n.id, n);
  });

  const edges: CanvasEdge[] = [];
  for (let i = 0; i < overview.links.length; i++) {
    const l = overview.links[i];
    const fromId = nodeMap.has(l.fromId) ? l.fromId : `sess:${l.fromId}`;
    const toId = nodeMap.has(l.toId) ? l.toId : `sess:${l.toId}`;
    if (!nodeMap.has(fromId) || !nodeMap.has(toId)) continue;
    const isConch = l.provenance === "conch" || l.relation.startsWith("conch");
    const isLineage = l.provenance === "native-lineage";
    const srcNode = nodeMap.get(fromId);
    const tone: CanvasEdge["tone"] = isConch
      ? "conch"
      : isLineage
        ? "lineage"
        : srcNode?.nodeType === "service"
          ? "service"
          : srcNode?.nodeType === "feature"
            ? "feature"
            : "concept";
    edges.push({
      id: `ov-e-${i}`,
      fromId,
      toId,
      label: formatEdgeShortLabel(l.relation),
      dashed: !isConch && !isLineage,
      tone,
    });
  }

  return { nodes, edges, overflowSessions };
}

function buildEgoCanvas(
  centerSessionId: string,
  activeSessionId: string | undefined,
  subNodes: SubgraphNode[],
  subEntities: SubgraphEntity[],
  subEdges: SubgraphEdge[],
  summaries: Record<string, SummaryView>,
  hits: SearchHit[],
  wsNameMap?: Map<string, string>,
  viewport: CanvasViewport = DEFAULT_VIEWPORT,
): { nodes: CanvasNode[]; edges: CanvasEdge[]; overflowSessions: number } {
  const cw = viewport.w;
  const ch = viewport.h;
  const cx = cw / 2;
  const cy = ch / 2;
  const maxSafeRx = Math.max(260, cx - 108);
  const maxSafeRy = Math.max(175, cy - 52);
  const innerRx = Math.min(maxSafeRx * 0.64, cw * 0.255);
  const innerRy = Math.min(maxSafeRy * 0.66, ch * 0.27);
  const outerRx = maxSafeRx * 0.96;
  const outerRy = maxSafeRy * 0.96;
  const titleOf = (sid: string) =>
    summaries[sid]?.title || hits.find((h) => h.sessionId === sid)?.title || sid;

  const nodes: CanvasNode[] = [];
  const nodeMap = new Map<string, CanvasNode>();
  const edges: CanvasEdge[] = [];

  const seedEntityIds = new Set(
    subEdges
      .filter((e) => e.srcType === "session" && e.srcId === centerSessionId && e.dstType === "entity")
      .map((e) => e.dstId),
  );
  const directEntities = subEntities
    .filter((ent) => seedEntityIds.has(ent.id))
    .slice(0, viewport.maxEgoDirectEntities);
  const hop1Lineage = subNodes
    .filter((n) => n.hop === 1 && n.reasons.some((r) => r.provenance === "native-lineage"))
    .slice(0, 4);

  const innerItems: Array<{ kind: "entity" | "agent" | "lineage"; data: any }> = [
    ...directEntities.map((ent) => ({
      kind: (ent.kind === "external_session" ? "agent" : "entity") as "agent" | "entity",
      data: ent,
    })),
    ...hop1Lineage.map((n) => ({ kind: "lineage" as const, data: n })),
  ];

  // 稀疏图：仅 1 个可见邻居时采用左右对读，中间留 120px 给关系标签
  const isSinglePair = innerItems.length === 1 && subNodes.length <= (hop1Lineage.length === 1 ? 1 : 0);
  const isCenterActive = !activeSessionId || centerSessionId === activeSessionId;
  const centerType: CanvasNode["nodeType"] = isCenterActive ? "current" : "center";
  const cSz = nodeSize(centerType);

  const centerNode: CanvasNode = {
    id: `sess:${centerSessionId}`,
    nodeType: centerType,
    roleText: isCenterActive ? "当前 DSH 会话" : "当前浏览中心",
    title: titleOf(centerSessionId),
    subtitle: isCenterActive ? "当前所在对话" : "点击可切换或引用",
    x: isSinglePair ? cx - 165 : cx,
    y: cy,
    ...cSz,
    sessionId: centerSessionId,
    hop: 0,
  };
  nodes.push(centerNode);
  nodeMap.set(centerNode.id, centerNode);

  innerItems.forEach((item, idx) => {
    const angle = (Math.PI * 2 * idx) / Math.max(innerItems.length, 1) - Math.PI / 2;
    if (item.kind === "lineage") {
      const n = item.data as SubgraphNode;
      const isCur = Boolean(activeSessionId && n.sessionId === activeSessionId);
      const nType: CanvasNode["nodeType"] = isCur ? "current" : "session";
      const sz = nodeSize(nType);
      const pos = isSinglePair
        ? { x: cx + 165, y: cy }
        : placeWithoutOverlap(nodes, cx, cy, angle, innerRx, innerRy, sz.w, sz.h, cw, ch);
      if (!pos) return;
      const rel = n.reasons[0]?.relation ?? "forked_from";
      const cn: CanvasNode = {
        id: `sess:${n.sessionId}`,
        nodeType: nType,
        roleText: isCur ? "当前 DSH 会话" : "谱系 DSH 会话",
        title: titleOf(n.sessionId),
        subtitle: wsNameMap?.get(n.workspaceId) ?? shortWsName(n.workspaceId),
        x: pos.x,
        y: pos.y,
        ...sz,
        sessionId: n.sessionId,
        workspaceId: n.workspaceId,
        hop: 1,
        reasons: n.reasons,
      };
      nodes.push(cn);
      nodeMap.set(cn.id, cn);
      edges.push({
        id: `ego-lin-${n.sessionId}`,
        fromId: centerNode.id,
        toId: cn.id,
        label: formatEdgeShortLabel(rel),
        dashed: false,
        tone: "lineage",
      });
    } else {
      const ent = item.data as SubgraphEntity;
      const isExt = ent.kind === "external_session";
      const agentDisplay = String(ent.metadata?.agentDisplayName ?? ent.metadata?.agent ?? "外部 Agent");
      const shortId = String(ent.metadata?.shortExternalId ?? "");
      const nodeType: CanvasNode["nodeType"] = isExt ? "agent" : entityKindToNodeType(ent.kind);
      const sz = nodeSize(nodeType);
      const pos = isSinglePair
        ? { x: cx + 165, y: cy }
        : placeWithoutOverlap(nodes, cx, cy, angle, innerRx, innerRy, sz.w, sz.h, cw, ch);
      if (!pos) return;
      const kindLabel = ENTITY_KIND_LABELS[ent.kind] ?? "业务概念";
      const cn: CanvasNode = {
        id: `ent:${ent.id}`,
        nodeType,
        roleText: isExt ? `${agentDisplay} · 外部会话` : kindLabel,
        title: isExt ? ent.canonicalName : `#${ent.canonicalName}`,
        subtitle: isExt ? (shortId ? `ID ${shortId}` : agentDisplay) : `${ent.sessionCount} 条会话`,
        x: pos.x,
        y: pos.y,
        ...sz,
        entityName: !isExt ? ent.canonicalName : undefined,
        agentKey: isExt ? String(ent.metadata?.agent ?? "") : undefined,
        agentDisplayName: isExt ? agentDisplay : undefined,
        externalSessionId: isExt ? String(ent.metadata?.externalSessionId ?? "") : undefined,
        externalCwd: isExt && typeof ent.metadata?.externalCwd === "string" ? ent.metadata.externalCwd : undefined,
      };
      nodes.push(cn);
      nodeMap.set(cn.id, cn);
      edges.push({
        id: `ego-ent-${ent.id}`,
        fromId: centerNode.id,
        toId: cn.id,
        label: isExt ? "Conch 协同" : kindLabel,
        dashed: !isExt,
        tone: isExt ? "conch" : entityKindToNodeType(ent.kind),
      });
    }
  });

  const outerSessions = subNodes.filter((n) => !nodeMap.has(`sess:${n.sessionId}`));
  let overflowSessions = 0;
  const maxOuter = viewport.maxEgoOuterSessions;
  outerSessions.forEach((n, idx) => {
    if (idx >= maxOuter) {
      overflowSessions++;
      return;
    }
    const isCur = Boolean(activeSessionId && n.sessionId === activeSessionId);
    const nType: CanvasNode["nodeType"] = isCur ? "current" : "session";
    const sz = nodeSize(nType);
    const angle = (Math.PI * 2 * idx) / Math.max(Math.min(outerSessions.length, maxOuter), 1) - Math.PI / 3;
    const pos = placeWithoutOverlap(nodes, cx, cy, angle, outerRx, outerRy, sz.w, sz.h, cw, ch);
    if (!pos) {
      overflowSessions++;
      return;
    }
    const cn: CanvasNode = {
      id: `sess:${n.sessionId}`,
      nodeType: nType,
      roleText: isCur ? "当前 DSH 会话" : "历史 DSH 会话",
      title: titleOf(n.sessionId),
      subtitle: wsNameMap?.get(n.workspaceId) ?? shortWsName(n.workspaceId),
      x: pos.x,
      y: pos.y,
      ...sz,
      sessionId: n.sessionId,
      workspaceId: n.workspaceId,
      hop: n.hop,
      reasons: n.reasons,
    };
    nodes.push(cn);
    nodeMap.set(cn.id, cn);

    const bridgeEdge = subEdges.find(
      (e) => e.srcType === "session" && e.srcId === n.sessionId && e.dstType === "entity" && nodeMap.has(`ent:${e.dstId}`),
    );
    const fromId = bridgeEdge ? `ent:${bridgeEdge.dstId}` : centerNode.id;
    const isConch = n.reasons.some((r) => r.provenance === "conch" || r.relation.startsWith("conch:"));
    const bridgeNode = nodeMap.get(fromId);
    const tone: CanvasEdge["tone"] = isConch
      ? "conch"
      : bridgeNode?.nodeType === "service"
        ? "service"
        : bridgeNode?.nodeType === "feature"
          ? "feature"
          : "concept";
    edges.push({
      id: `ego-out-${n.sessionId}`,
      fromId,
      toId: cn.id,
      label: isConch ? "Conch 协同" : "共享实体",
      dashed: !isConch,
      tone,
    });
  });

  return { nodes, edges, overflowSessions };
}

function computeSpotlightSet(
  focusNodeId: string | null,
  nodes: CanvasNode[],
  edges: CanvasEdge[],
): { activeNodes: Set<string>; activeEdges: Set<string> } | null {
  if (!focusNodeId || !nodes.some((n) => n.id === focusNodeId)) return null;
  const activeNodes = new Set<string>([focusNodeId]);
  const activeEdges = new Set<string>();
  const hop1 = new Set<string>();

  for (const e of edges) {
    if (e.fromId === focusNodeId) {
      activeNodes.add(e.toId);
      hop1.add(e.toId);
      activeEdges.add(e.id);
    } else if (e.toId === focusNodeId) {
      activeNodes.add(e.fromId);
      hop1.add(e.fromId);
      activeEdges.add(e.id);
    }
  }

  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const focusNode = nodeById.get(focusNodeId);
  if (focusNode?.nodeType === "current" || focusNode?.nodeType === "center" || focusNode?.nodeType === "session") {
    for (const midId of hop1) {
      if (nodeById.get(midId)?.nodeType !== "agent") continue;
      for (const e of edges) {
        if (e.fromId === midId && nodeById.get(e.toId)?.nodeType === "agent_hub") {
          activeNodes.add(e.toId);
          activeEdges.add(e.id);
        } else if (e.toId === midId && nodeById.get(e.fromId)?.nodeType === "agent_hub") {
          activeNodes.add(e.fromId);
          activeEdges.add(e.id);
        }
      }
    }
  }

  return { activeNodes, activeEdges };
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
  openSession?: (sessionId: string) => void;
  onHoverInvalidate?: (sessionId?: string) => void;
  onOpenTagEditor?: (sessionId: string, title?: string) => void;
  tagMutationNonce?: number;
  embedded?: boolean;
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
  const [query, setQuery] = React.useState("");
  const [includeArchived, setIncludeArchived] = React.useState(false);
  const [kindFilter, setKindFilter] = React.useState<string>("all");
  const [tagFilter, setTagFilter] = React.useState<string>("all");
  const [agentFilter, setAgentFilter] = React.useState<string>("all");
  const [wsFilter, setWsFilter] = React.useState<string>("");
  const [graphScope, setGraphScope] = React.useState<"overview" | "ego">("overview");
  const [entitiesExpanded, setEntitiesExpanded] = React.useState(false);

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
  const [draftIds, setDraftIds] = React.useState<string[]>([]);
  const [summarizingSid, setSummarizingSid] = React.useState<string | null>(null);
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

    const commit = () => {
      if (restoringNavRef.current) {
        restoringNavRef.current = false;
        return;
      }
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
      }
    });
    void callWeaveRpc<{ defaultMaxReferences?: number }>(props.rpc, "health", {}).then((res) => {
      if (res.ok && res.value?.defaultMaxReferences) {
        setMaxRefs(res.value.defaultMaxReferences);
      }
    });
  }, [isOpen, props.rpc]);

  // L3 热门实体随工作区与 L2 实体分类独立拉取（带序号防竞态）
  React.useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    void callWeaveRpc<{ entities: TopEntityView[] }>(props.rpc, "top_entities", {
      workspaceId: wsFilter || undefined,
      kindFilter: kindFilter === "all" ? undefined : kindFilter,
      limit: 12,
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
            maxHops: 2,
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
    props.rpc,
    refreshNonce,
  ]);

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
    const matchedEdge = subEdges.find(
      (e) =>
        (e.srcType === "session" && e.srcId === targetSid) ||
        (e.dstType === "session" && e.dstId === targetSid),
    );
    if (!matchedEdge) {
      setFeedback({ tone: "warning", text: "请先进入该会话中心视图后再整理单条关系" });
      return;
    }
    const edgeKey = {
      srcType: matchedEdge.srcType,
      srcId: matchedEdge.srcId,
      relation: matchedEdge.relation,
      dstType: matchedEdge.dstType,
      dstId: matchedEdge.dstId,
    };
    const res = await callWeaveRpc(props.rpc, "curate", {
      op,
      edgeKey,
      pinned: op === "pin_edge" ? !matchedEdge.pinned : undefined,
    });
    if (res.ok) {
      setFeedback({
        tone: "success",
        text: op === "pin_edge" ? "已更新置顶状态（已写入整理日志）" : "已屏蔽该关系（重建不复活）",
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

  const hasSearchQuery = Boolean(query.trim());
  const isEgo = !hasSearchQuery && graphScope === "ego" && Boolean(centerSessionId);
  const wsNameMap = new Map(
    workspaces.map((w) => [w.workspaceId, w.displayName || shortWsName(w.workspaceId)]),
  );
  const wsLabelOf = (wsId?: string) => (wsId ? wsNameMap.get(wsId) ?? shortWsName(wsId) : "");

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
    try {
      void navigator.clipboard?.writeText(text);
      setFeedback({ tone: "success", text: `已复制${label}` });
    } catch {
      setFeedback({ tone: "warning", text: `复制${label}失败` });
    }
  };

  const canvas = isEgo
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
  const nodeById = new Map(canvas.nodes.map((n) => [n.id, n]));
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

  const visibleEntities = entitiesExpanded ? topEntities : topEntities.slice(0, 6);
  const hiddenEntityCount = Math.max(0, topEntities.length - 6);
  const visibleNodeTypes = new Set(canvas.nodes.map((n) => n.nodeType));
  const targetTitle = targetSessionId ? summaries[targetSessionId]?.title ?? shortWsName(targetSessionId) : "";

  const panelEl = React.createElement(
    "div",
    {
      ref: modalRef,
      className: `sw-modal ${snap.view === "graph" ? "sw-graph-mode" : ""} ${props.embedded ? "sw-modal-embedded" : ""}`,
      role: props.embedded ? "region" : "dialog",
      "aria-modal": props.embedded ? undefined : true,
      "aria-label": "鲸织 · Session Weave",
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
        // L3：独立一行的热门实体标签（默认 6 个 + 可展开/收起）
        topEntities.length > 0 || kindFilter !== "all"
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
                : React.createElement("span", null),
            )
          : null,
      ),
      // 3. 主体区
      React.createElement(
        "div",
        { className: "sw-body" },
        snap.view === "list"
          ? React.createElement(
              "div",
              { className: "sw-list-scroll" },
              hits.length > 0
                ? hits.map((h) => {
                    const isSelf = h.sessionId === targetSessionId;
                    const checked = draftIds.includes(h.sessionId);
                    return React.createElement(
                      "div",
                      {
                        key: h.sessionId,
                        className: "sw-row",
                        onClick: () => {
                          if (selectionEnabled) {
                            if (!isSelf) toggleDraft(h.sessionId);
                          } else {
                            resetOnClose();
                            props.openSession?.(h.sessionId);
                          }
                        },
                      },
                      selectionEnabled
                        ? React.createElement("input", {
                            type: "checkbox",
                            checked,
                            disabled: isSelf || (!checked && draftIds.length >= remainingQuota),
                            "aria-label": `引用会话 ${h.title}`,
                            onClick: (e: React.MouseEvent) => e.stopPropagation(),
                            onChange: () => toggleDraft(h.sessionId),
                          })
                        : null,
                      React.createElement(
                        "div",
                        { style: { flex: 1, minWidth: 0 } },
                        React.createElement(
                          "div",
                          { style: { display: "flex", alignItems: "center", gap: 6 } },
                          React.createElement("span", { style: { fontWeight: 500, fontSize: 13 } }, h.title),
                          isSelf
                            ? React.createElement(
                                "span",
                                { className: "sw-tag", style: { color: "var(--sw-current)" } },
                                "当前会话",
                              )
                            : null,
                        ),
                        React.createElement("div", { className: "sw-hover-summary" }, h.summary),
                        h.tags.length > 0
                          ? React.createElement(
                              "div",
                              { className: "sw-tags", style: { marginTop: 5 } },
                              h.tags.map((t) =>
                                React.createElement(
                                  "span",
                                  { key: t.id, className: "sw-tag" },
                                  React.createElement("span", {
                                    className: "sw-dot",
                                    style: { background: KIND_ACCENT_COLOR[t.kind ?? "concept"] ?? "var(--sw-concept)" },
                                  }),
                                  t.canonicalName,
                                ),
                              ),
                            )
                          : null,
                      ),
                      React.createElement(
                        "div",
                        { style: { display: "flex", gap: 6, flexShrink: 0 } },
                        React.createElement(
                          "button",
                          {
                            type: "button",
                            className: "sw-btn-sm",
                            onClick: (e: React.MouseEvent) => {
                              e.stopPropagation();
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
                          },
                          "看关系",
                        ),
                        props.openSession
                          ? React.createElement(
                              "button",
                              {
                                type: "button",
                                className: "sw-btn-sm",
                                onClick: (e: React.MouseEvent) => {
                                  e.stopPropagation();
                                  resetOnClose();
                                  props.openSession?.(h.sessionId);
                                },
                              },
                              "打开",
                            )
                          : null,
                      ),
                    );
                  })
                : React.createElement(
                    "div",
                    { style: { padding: 48, textAlign: "center", color: "var(--sw-muted)" } },
                    hasSearchQuery ? `未找到包含「${query.trim()}」的会话` : "暂无匹配会话",
                  ),
            )
          : React.createElement(
              "div",
              { className: "sw-graph-split" },
              // 左侧三行画布（状态条 / SVG / 图例）
              React.createElement(
                "div",
                { className: "sw-graph-stage" },
                // 顶状态条（紧贴画布顶部：前进/后退 + 「当前会话 / 协同星图」切换 + 摘要与快捷复位）
                React.createElement(
                  "div",
                  { className: "sw-stage-bar" },
                  React.createElement(
                    "div",
                    { className: "sw-stage-left" },
                    React.createElement(
                      "div",
                      { className: "sw-nav-group", role: "group", "aria-label": "织网历史导航" },
                      React.createElement(
                        "button",
                        {
                          type: "button",
                          className: "sw-nav-btn",
                          disabled: !navState.canBack,
                          "aria-label": "后退",
                          title: "后退（触控板双指右滑 / ⌘[）",
                          onClick: () => navigateHistory(-1),
                        },
                        "‹",
                      ),
                      React.createElement(
                        "button",
                        {
                          type: "button",
                          className: "sw-nav-btn",
                          disabled: !navState.canForward,
                          "aria-label": "前进",
                          title: "前进（触控板双指左滑 / ⌘]）",
                          onClick: () => navigateHistory(1),
                        },
                        "›",
                      ),
                    ),
                    React.createElement(
                      "div",
                      { className: "sw-seg sw-seg-sm", role: "group", "aria-label": "织网范围" },
                      React.createElement(
                        "button",
                        {
                          type: "button",
                          "aria-pressed": isEgo,
                          disabled: !centerSessionId,
                          title: centerSessionId ? "查看当前会话的直接关联" : "当前未打开会话",
                          onClick: () => {
                            setQuery("");
                            setAgentFilter("all");
                            setTagFilter("all");
                            setKindFilter("all");
                            setGraphScope("ego");
                            setSpotlightMode("auto");
                            if (centerSessionId) setInspectedNodeId(`sess:${centerSessionId}`);
                          },
                        },
                        "当前会话",
                      ),
                      React.createElement(
                        "button",
                        {
                          type: "button",
                          "aria-pressed": !isEgo,
                          onClick: () => {
                            setContextMenu(null);
                            setOverviewFocusSessionId(targetSessionId);
                            setGraphScope("overview");
                            setSpotlightMode("auto");
                          },
                        },
                        "全局织网",
                      ),
                    ),
                    React.createElement(
                      "span",
                      { className: "sw-stage-title" },
                      hasSearchQuery
                        ? `搜索「${query.trim()}」· 命中 ${hits.length} 条会话${canvas.overflowSessions > 0 ? `（画布展示前 ${canvas.nodes.filter((n) => n.sessionId).length} 条）` : ""}`
                        : isEgo
                          ? `中心：${clampVisualText(summaries[centerSessionId!]?.title ?? centerSessionId!, 28)} · ${subEntities.length} 个实体/外部会话 · ${subNodes.length} 条关联 DSH 会话`
                          : `已显示 ${canvas.nodes.filter((n) => !n.sessionId).length} 个枢纽 · ${canvas.nodes.filter((n) => Boolean(n.sessionId)).length} 条会话${canvas.overflowSessions > 0 ? ` · 另 ${canvas.overflowSessions} 条` : ""}`,
                    ),
                  ),
                  React.createElement(
                    "div",
                    { style: { display: "inline-flex", gap: 6, flexShrink: 0 } },
                    !isEgo && spotlight
                      ? React.createElement(
                          "button",
                          {
                            type: "button",
                            className: "sw-link-btn",
                            onClick: () => setSpotlightMode("all"),
                          },
                          "显示全图",
                        )
                      : null,
                    isEgo && targetSessionId && centerSessionId !== targetSessionId
                      ? React.createElement(
                          "button",
                          {
                            type: "button",
                            className: "sw-link-btn",
                            onClick: () => {
                              setInspectedNodeId(`sess:${targetSessionId}`);
                              props.controller.setCenter(targetSessionId);
                            },
                          },
                          "返回当前会话",
                        )
                      : null,
                  ),
                ),
                // 中间 SVG 绘图区（绑定双指横向滑前进/后退）
                React.createElement(
                  "div",
                  { ref: stageCanvasRef, className: "sw-stage-canvas" },
                  swipeHint
                    ? React.createElement(
                        "div",
                        {
                          className: `sw-swipe-hint ${swipeHint.dir === "back" ? "sw-swipe-left" : "sw-swipe-right"}`,
                          style: {
                            opacity: swipeHint.enabled
                              ? Math.min(1, 0.25 + swipeHint.progress * 0.75)
                              : Math.min(0.42, 0.15 + swipeHint.progress * 0.27),
                            transform: `translateY(-50%) translateX(${
                              swipeHint.dir === "back"
                                ? `${Math.round((swipeHint.progress - 1) * 14)}px`
                                : `${Math.round((1 - swipeHint.progress) * 14)}px`
                            })`,
                          },
                        },
                        swipeHint.dir === "back"
                          ? swipeHint.enabled
                            ? "‹ 后退"
                            : "已是最前"
                          : swipeHint.enabled
                            ? "前进 ›"
                            : "已是最新",
                      )
                    : null,
                  canvas.nodes.length > 0
                    ? React.createElement(
                        "svg",
                        {
                          className: "sw-graph-svg",
                          viewBox: `0 0 ${viewport.w} ${viewport.h}`,
                          onClick: (e: React.MouseEvent<SVGSVGElement>) => {
                            if (contextMenu) setContextMenu(null);
                            if (e.target === e.currentTarget && !isEgo) {
                              setSpotlightMode("all");
                            }
                          },
                          onContextMenu: (e: React.MouseEvent<SVGSVGElement>) => {
                            if (e.target === e.currentTarget) {
                              e.preventDefault();
                              setContextMenu(null);
                            }
                          },
                        },
                        React.createElement(
                          "defs",
                          null,
                          React.createElement(
                            "linearGradient",
                            { id: "sw-card-grad", x1: "0%", y1: "0%", x2: "0%", y2: "100%" },
                            React.createElement("stop", { offset: "0%", stopColor: "#303037" }),
                            React.createElement("stop", { offset: "100%", stopColor: "#24242a" }),
                          ),
                          React.createElement(
                            "filter",
                            { id: "sw-lift-shadow", x: "-20%", y: "-20%", width: "140%", height: "140%" },
                            React.createElement("feDropShadow", {
                              dx: 0,
                              dy: 3,
                              stdDeviation: 4,
                              floodColor: "#000000",
                              floodOpacity: 0.32,
                            }),
                          ),
                        ),
                        // 1. 底层曲线边
                        canvas.edges.map((e) => {
                          const a = nodeById.get(e.fromId);
                          const b = nodeById.get(e.toId);
                          if (!a || !b) return null;
                          const isSpotlightEdge = spotlight ? spotlight.activeEdges.has(e.id) : false;
                          const isHoverEdge = hoveredNodeId === e.fromId || hoveredNodeId === e.toId;
                          const dimmed = Boolean(spotlight && !isSpotlightEdge && !isHoverEdge);
                          const { d, midX, midY } = routeBezierEdge(a, b);
                          const showLabel =
                            canvas.edges.length <= 2 || isSpotlightEdge || isHoverEdge;
                          const stroke =
                            isSpotlightEdge || isHoverEdge
                              ? e.tone === "conch"
                                ? "#6bd6b0"
                                : e.tone === "service"
                                  ? "#7bc9ef"
                                  : e.tone === "feature"
                                    ? "#c4a7ed"
                                    : e.tone === "concept"
                                      ? "#e7bd80"
                                      : "#b6baff"
                              : e.tone === "conch"
                                ? "rgb(107 214 176 / 45%)"
                                : "rgb(255 255 255 / 22%)";
                          const lblW = Math.max(48, e.label.length * 10 + 14);
                          return React.createElement(
                            "g",
                            { key: e.id, opacity: dimmed ? 0.16 : 1, style: { pointerEvents: "none" } },
                            React.createElement("path", {
                              d,
                              fill: "none",
                              stroke,
                              strokeWidth: isSpotlightEdge || isHoverEdge ? 1.85 : 1.15,
                              strokeLinecap: "round",
                              strokeDasharray: e.dashed ? "4 4" : undefined,
                            }),
                            showLabel
                              ? React.createElement(
                                  "g",
                                  { transform: `translate(${midX.toFixed(1)}, ${midY.toFixed(1)})` },
                                  React.createElement("rect", {
                                    x: -lblW / 2,
                                    y: -9,
                                    width: lblW,
                                    height: 18,
                                    rx: 4,
                                    fill: "#18181b",
                                  }),
                                  React.createElement(
                                    "text",
                                    {
                                      x: 0,
                                      y: 3.5,
                                      textAnchor: "middle",
                                      fill: "#c6c6ce",
                                      fontSize: 10.5,
                                    },
                                    e.label,
                                  ),
                                )
                              : null,
                          );
                        }),
                        // 2. 节点卡片（支持 ⌘/Ctrl+单击多选 + 选中/悬停右上角弹出勾选按钮进入多选模式）
                        canvas.nodes.map((n) => {
                          const isCurrent = n.nodeType === "current";
                          const isCenter = n.nodeType === "center";
                          const isExt = n.nodeType === "agent" || n.nodeType === "agent_hub";
                          const isEntity =
                            n.nodeType === "service" || n.nodeType === "feature" || n.nodeType === "concept";
                          const isCheckable =
                            selectionEnabled && Boolean(n.sessionId && n.sessionId !== targetSessionId);
                          const isMultiSelectMode = selectionEnabled && draftIds.length > 0;
                          const isPicked = Boolean(n.sessionId && draftIds.includes(n.sessionId));
                          const isSelected = inspectedCanvasNode?.id === n.id;
                          const isHovered = hoveredNodeId === n.id;
                          const showCheckBadge =
                            isCheckable && (isPicked || isSelected || isHovered || isMultiSelectMode);
                          const quotaFullForNode = !isPicked && draftIds.length >= remainingQuota;
                          const dimmed = Boolean(
                            !isMultiSelectMode && spotlight && !spotlight.activeNodes.has(n.id) && !isHovered,
                          );
                          const accent = KIND_ACCENT_COLOR[n.nodeType] ?? "#a1a1aa";
                          const stroke = isPicked
                            ? "#b6baff"
                            : isSelected
                              ? "#f4f4f5"
                              : isCurrent
                                ? "rgb(182 186 255 / 60%)"
                                : isExt
                                  ? "rgb(107 214 176 / 45%)"
                                  : "rgb(255 255 255 / 14%)";

                          return React.createElement(
                            "g",
                            {
                              key: n.id,
                              transform: `translate(${n.x.toFixed(1)}, ${n.y.toFixed(1)})`,
                              opacity: dimmed ? 0.42 : 1,
                              filter: isSelected || isCurrent || isPicked ? "url(#sw-lift-shadow)" : undefined,
                              style: { cursor: "pointer" },
                              onMouseEnter: () => setHoveredNodeId(n.id),
                              onMouseLeave: () => setHoveredNodeId((cur) => (cur === n.id ? null : cur)),
                              onClick: (e: React.MouseEvent) => {
                                e.stopPropagation();
                                setContextMenu(null);
                                // 1) ⌘/Ctrl + 单击：直接切换勾选（跨平台多选快捷键）
                                if ((e.metaKey || e.ctrlKey) && isCheckable && n.sessionId) {
                                  setInspectedNodeId(n.id);
                                  toggleDraft(n.sessionId);
                                  return;
                                }
                                // 2) 已进入多选模式（已通过右上角勾选按钮或 ⌘/Ctrl 勾选至少 1 个节点）：单击其他节点直接继续勾选
                                if (isMultiSelectMode && isCheckable && n.sessionId) {
                                  setInspectedNodeId(n.id);
                                  toggleDraft(n.sessionId);
                                  return;
                                }
                                // 3) 普通单节点浏览模式：聚焦/取消聚焦 + 弹出右上角勾选按钮
                                if (!isEgo && spotlightMode === "node" && inspectedNodeId === n.id) {
                                  setSpotlightMode("all");
                                } else {
                                  setInspectedNodeId(n.id);
                                  if (!isEgo) setSpotlightMode("node");
                                }
                              },
                              onDoubleClick: (e: React.MouseEvent) => {
                                e.stopPropagation();
                                jumpToStarGraph(n);
                              },
                              onContextMenu: (e: React.MouseEvent) => openNodeContextMenu(e, n),
                            },
                            React.createElement(
                              "title",
                              null,
                              isCheckable
                                ? `${n.roleText} · ${n.title}（点右上角勾选或 ⌘/Ctrl+单击多选 · 双击进全局织网）`
                                : `${n.roleText} · ${n.title}（双击进全局织网 · 右键更多操作）`,
                            ),
                            // 卡片主体（中性深灰微渐变）
                            React.createElement("rect", {
                              x: -n.w / 2,
                              y: -n.h / 2,
                              width: n.w,
                              height: n.h,
                              rx: n.rx,
                              fill: "url(#sw-card-grad)",
                              stroke,
                              strokeWidth: isPicked || isSelected ? 1.65 : 1,
                            }),
                            // 顶边微光
                            React.createElement("line", {
                              x1: -n.w / 2 + n.rx,
                              y1: -n.h / 2 + 0.75,
                              x2: n.w / 2 - n.rx,
                              y2: -n.h / 2 + 0.75,
                              stroke: "rgb(255 255 255 / 9%)",
                              strokeWidth: 1,
                            }),
                            // 左侧 3px 语义身份短线（仅当前 DSH 会话 & 外部 Agent 会话使用）
                            isCurrent || isExt || isCenter
                              ? React.createElement("rect", {
                                  x: -n.w / 2 + 1,
                                  y: -n.h / 2 + 10,
                                  width: 3,
                                  height: n.h - 20,
                                  rx: 1.5,
                                  fill: accent,
                                })
                              : null,
                            // 实体卡：单行紧凑排布（彩色小圆点 + #名称 + 右侧计数）
                            isEntity
                              ? React.createElement(
                                  React.Fragment,
                                  null,
                                  React.createElement("circle", {
                                    cx: -n.w / 2 + 14,
                                    cy: 0,
                                    r: 3.5,
                                    fill: accent,
                                  }),
                                  React.createElement(
                                    "text",
                                    {
                                      x: -n.w / 2 + 24,
                                      y: 4,
                                      fill: "#f4f4f5",
                                      fontSize: 12,
                                      fontWeight: 500,
                                    },
                                    clampVisualText(n.title, 15),
                                  ),
                                )
                              : React.createElement(
                                  React.Fragment,
                                  null,
                                  // 第 1 行：卡内角色标签（清晰左对齐）
                                  React.createElement(
                                    "text",
                                    {
                                      x: -n.w / 2 + 12,
                                      y: -n.h / 2 + 17,
                                      fill: isCurrent || isExt ? accent : "#a1a1aa",
                                      fontSize: 10.5,
                                      fontWeight: isCurrent || isExt ? 600 : 500,
                                    },
                                    isCurrent ? `★ ${n.roleText}` : n.roleText,
                                  ),
                                  // 右上角交互式勾选按钮（选中/悬停时弹性弹出；点击后即进入多选模式，允许继续勾选更多节点）
                                  showCheckBadge && n.sessionId
                                    ? React.createElement(
                                        "g",
                                        {
                                          className: "sw-node-check-btn",
                                          transform: `translate(${n.w / 2 - 14}, ${-n.h / 2 + 14})`,
                                          opacity: quotaFullForNode ? 0.35 : 1,
                                          style: { cursor: "pointer" },
                                          onClick: (e: React.MouseEvent) => {
                                            e.stopPropagation();
                                            setContextMenu(null);
                                            setInspectedNodeId(n.id);
                                            toggleDraft(n.sessionId!);
                                          },
                                          onDoubleClick: (e: React.MouseEvent) => e.stopPropagation(),
                                        },
                                        React.createElement(
                                          "title",
                                          null,
                                          isPicked
                                            ? "取消勾选此会话"
                                            : quotaFullForNode
                                              ? `已达引用上限（${remainingQuota} 条）`
                                              : isMultiSelectMode
                                                ? "点击加入多选引用"
                                                : "点击勾选并开启多选模式",
                                        ),
                                        // 扩大点击热区（22×22）
                                        React.createElement("rect", {
                                          x: -11,
                                          y: -11,
                                          width: 22,
                                          height: 22,
                                          fill: "transparent",
                                        }),
                                        React.createElement(
                                          "g",
                                          { className: "sw-node-check-inner" },
                                          React.createElement("rect", {
                                            className: "sw-node-check-box",
                                            x: -8,
                                            y: -8,
                                            width: 16,
                                            height: 16,
                                            rx: 4.5,
                                            fill: isPicked ? "#5757c9" : "rgb(24 24 27 / 88%)",
                                            stroke: isPicked
                                              ? "#b6baff"
                                              : isSelected || isHovered
                                                ? "#b6baff"
                                                : "rgb(182 186 255 / 45%)",
                                            strokeWidth: isPicked ? 1.2 : 1.3,
                                          }),
                                          isPicked
                                            ? React.createElement("path", {
                                                d: "M-3.6 0.2 L-1 2.9 L3.8 -2.7",
                                                fill: "none",
                                                stroke: "#ffffff",
                                                strokeWidth: 1.8,
                                                strokeLinecap: "round",
                                                strokeLinejoin: "round",
                                              })
                                            : React.createElement("path", {
                                                className: "sw-node-check-ghost",
                                                d: "M-3.4 0.2 L-1 2.7 L3.6 -2.5",
                                                fill: "none",
                                                stroke: "#b6baff",
                                                strokeWidth: 1.5,
                                                strokeLinecap: "round",
                                                strokeLinejoin: "round",
                                              }),
                                        ),
                                      )
                                    : null,
                                  // 第 2 行：主标题
                                  React.createElement(
                                    "text",
                                    {
                                      x: -n.w / 2 + 12,
                                      y: -n.h / 2 + 36,
                                      fill: "#f4f4f5",
                                      fontSize: isCurrent ? 13 : 12.2,
                                      fontWeight: 600,
                                    },
                                    clampVisualText(n.title, Math.floor((n.w - 24) / 7.5)),
                                  ),
                                  // 第 3 行：次要信息（短 ID / 工作区）
                                  React.createElement(
                                    "text",
                                    {
                                      x: -n.w / 2 + 12,
                                      y: -n.h / 2 + 51,
                                      fill: "#a1a1aa",
                                      fontSize: 10.5,
                                    },
                                    clampVisualText(n.subtitle, Math.floor((n.w - 36) / 6.5)),
                                  ),
                                ),
                            // 节点悬停/选中时右下角显示轻量「⋯」快捷菜单入口（触控板左键同样呼出右键菜单）
                            isHovered || isSelected
                              ? React.createElement(
                                  "g",
                                  {
                                    transform: `translate(${n.w / 2 - 14}, ${isEntity ? 0 : n.h / 2 - 12})`,
                                    style: { cursor: "pointer" },
                                    onClick: (e: React.MouseEvent) => openNodeContextMenu(e, n),
                                    onDoubleClick: (e: React.MouseEvent) => e.stopPropagation(),
                                  },
                                  React.createElement("rect", {
                                    x: -10,
                                    y: -8,
                                    width: 20,
                                    height: 16,
                                    rx: 4,
                                    fill: "rgb(255 255 255 / 10%)",
                                  }),
                                  React.createElement(
                                    "text",
                                    {
                                      x: 0,
                                      y: 3.5,
                                      textAnchor: "middle",
                                      fill: "#e4e4e7",
                                      fontSize: 11,
                                      fontWeight: 600,
                                    },
                                    "⋯",
                                  ),
                                )
                              : null,
                          );
                        }),
                      )
                    : React.createElement(
                        "div",
                        { style: { padding: 64, textAlign: "center", color: "var(--sw-muted)", fontSize: 13 } },
                        hasSearchQuery
                          ? `未找到包含「${query.trim()}」的相关会话`
                          : "当前筛选条件下暂无关联节点",
                      ),
                ),
                // 溢出提示条（仅当存在超出当前窗口容量的隐藏会话时单行提示）
                hiddenSessionCount > 0
                  ? React.createElement(
                      "div",
                      { className: "sw-stage-overflow" },
                      React.createElement(
                        "span",
                        null,
                        `当前窗口已展示 ${drawnSessionCount} 条${isEgo ? "关联" : ""}会话，另有 ${hiddenSessionCount} 条未在画布展开（可放大窗口、筛选实体或`,
                      ),
                      React.createElement(
                        "button",
                        {
                          type: "button",
                          className: "sw-stage-overflow-link",
                          onClick: () => props.controller.setView("list"),
                        },
                        "切至列表查看全部",
                      ),
                      React.createElement("span", null, "）"),
                    )
                  : null,
                // 底图例（仅展示图中实际出现的节点类型）
                React.createElement(
                  "div",
                  { className: "sw-stage-legend" },
                  React.createElement(
                    "div",
                    { className: "sw-legend-items" },
                    visibleNodeTypes.has("current")
                      ? React.createElement(
                          "span",
                          { className: "sw-legend-item" },
                          React.createElement("span", { className: "sw-dot", style: { background: "var(--sw-current)" } }),
                          "当前 DSH 会话",
                        )
                      : null,
                    visibleNodeTypes.has("agent") || visibleNodeTypes.has("agent_hub")
                      ? React.createElement(
                          "span",
                          { className: "sw-legend-item" },
                          React.createElement("span", { className: "sw-dot", style: { background: "var(--sw-agent)" } }),
                          "外部 Agent",
                        )
                      : null,
                    visibleNodeTypes.has("session")
                      ? React.createElement(
                          "span",
                          { className: "sw-legend-item" },
                          React.createElement("span", { className: "sw-dot", style: { background: "var(--sw-muted)" } }),
                          "历史 DSH 会话",
                        )
                      : null,
                    visibleNodeTypes.has("service")
                      ? React.createElement(
                          "span",
                          { className: "sw-legend-item" },
                          React.createElement("span", { className: "sw-dot", style: { background: "var(--sw-service)" } }),
                          "服务",
                        )
                      : null,
                    visibleNodeTypes.has("feature")
                      ? React.createElement(
                          "span",
                          { className: "sw-legend-item" },
                          React.createElement("span", { className: "sw-dot", style: { background: "var(--sw-feature)" } }),
                          "功能",
                        )
                      : null,
                    visibleNodeTypes.has("concept")
                      ? React.createElement(
                          "span",
                          { className: "sw-legend-item" },
                          React.createElement("span", { className: "sw-dot", style: { background: "var(--sw-concept)" } }),
                          "概念",
                        )
                      : null,
                  ),
                  React.createElement(
                    "span",
                    {
                      style:
                        draftIds.length > 0
                          ? { color: "var(--sw-current)", fontWeight: 500 }
                          : undefined,
                    },
                    selectionEnabled
                      ? draftIds.length > 0
                        ? `多选模式（已选 ${draftIds.length}/${remainingQuota}）· ${draftIds.length >= remainingQuota ? "已达上限 · 点已选节点可取消" : "点击其他节点继续勾选"} · Esc 退出`
                        : "点右上角勾选或 ⌘/Ctrl+单击多选 · 双击进全局织网 · 双指左右滑后退/前进"
                      : "单击聚焦/取消 · 双击进全局织网 · 右键更多操作 · 双指左右滑后退/前进",
                  ),
                ),
              ),
              // 右侧 Inspector（固定头 / 滚动正文 / 固定次要操作区；无第二个实色主按钮）
              React.createElement(
                "div",
                { className: "sw-inspector" },
                inspectedCanvasNode
                  ? React.createElement(
                      React.Fragment,
                      null,
                      // 固定头部
                      React.createElement(
                        "div",
                        { className: "sw-inspector-head" },
                        React.createElement(
                          "div",
                          { className: "sw-inspector-meta" },
                          React.createElement(
                            "span",
                            { style: { display: "inline-flex", alignItems: "center", gap: 6 } },
                            React.createElement("span", {
                              className: "sw-dot",
                              style: { background: KIND_ACCENT_COLOR[inspectedCanvasNode.nodeType] ?? "var(--sw-muted)" },
                            }),
                            inspectedCanvasNode.roleText,
                            inspectedCanvasNode.workspaceId ? ` · ${wsLabelOf(inspectedCanvasNode.workspaceId)}` : "",
                          ),
                          inspectedSid && props.openSession
                            ? React.createElement(
                                "button",
                                {
                                  type: "button",
                                  className: "sw-link-btn",
                                  onClick: () => {
                                    resetOnClose();
                                    props.openSession?.(inspectedSid);
                                  },
                                },
                                "打开会话",
                              )
                            : null,
                        ),
                        React.createElement(
                          "div",
                          { className: "sw-inspector-title" },
                          inspectedSum?.title ?? inspectedCanvasNode.title,
                        ),
                      ),
                      // 滚动正文
                      React.createElement(
                        "div",
                        { className: "sw-inspector-body" },
                        inspectedSid
                          ? React.createElement(
                              React.Fragment,
                              null,
                              inspectedCanvasNode.reasons && inspectedCanvasNode.reasons.length > 0
                                ? React.createElement(
                                    "div",
                                    { className: "sw-inspector-sec" },
                                    React.createElement("div", { className: "sw-inspector-label" }, "关联依据"),
                                    inspectedCanvasNode.reasons.map((r, i) =>
                                      React.createElement(
                                        "div",
                                        { key: i, className: "sw-reason-item" },
                                        React.createElement("span", null, formatRelationBadge(r)),
                                        r.confidence !== undefined
                                          ? React.createElement(
                                              "span",
                                              { className: "sw-count" },
                                              `置信度 ${Math.round(r.confidence * 100)}%`,
                                            )
                                          : null,
                                      ),
                                    ),
                                  )
                                : null,
                              React.createElement(
                                "div",
                                { className: "sw-inspector-sec" },
                                React.createElement(
                                  "div",
                                  {
                                    style: {
                                      display: "flex",
                                      alignItems: "center",
                                      justifyContent: "space-between",
                                      gap: 6,
                                    },
                                  },
                                  React.createElement(
                                    "div",
                                    { style: { display: "inline-flex", alignItems: "center", gap: 6 } },
                                    React.createElement("span", { className: "sw-inspector-label" }, "摘要"),
                                    inspectedSum?.summarySource === "llm"
                                      ? React.createElement("span", { className: "sw-ai-badge" }, "AI 概括")
                                      : null,
                                  ),
                                  React.createElement(
                                    "button",
                                    {
                                      type: "button",
                                      className: "sw-link-btn",
                                      disabled: summarizingSid === inspectedSid,
                                      onClick: () => void handleSummarizeSession(inspectedSid, true),
                                    },
                                    summarizingSid === inspectedSid
                                      ? "概括中…"
                                      : inspectedSum?.summarySource === "llm"
                                        ? "重新概括"
                                        : "AI 概括",
                                  ),
                                ),
                                React.createElement(
                                  "div",
                                  { style: { fontSize: 13, lineHeight: "20px", color: "var(--sw-body)" } },
                                  inspectedSum?.summary || "暂无摘要，点击右上角「AI 概括」立即提炼。",
                                ),
                              ),
                              inspectedSum?.files && inspectedSum.files.length > 0
                                ? React.createElement(
                                    "div",
                                    { className: "sw-inspector-sec" },
                                    React.createElement(
                                      "div",
                                      { className: "sw-inspector-label" },
                                      `涉及文件（${inspectedSum.files.length}）`,
                                    ),
                                    React.createElement(
                                      "div",
                                      { className: "sw-tags" },
                                      inspectedSum.files.slice(0, 4).map((f) =>
                                        React.createElement(
                                          "span",
                                          { key: f, className: "sw-tag sw-mono", title: f },
                                          f.split("/").pop() || f,
                                        ),
                                      ),
                                    ),
                                  )
                                : null,
                            )
                          : inspectedCanvasNode.nodeType === "agent"
                            ? React.createElement(
                                React.Fragment,
                                null,
                                React.createElement(
                                  "div",
                                  { style: { fontSize: 13, lineHeight: "20px", color: "var(--sw-body)" } },
                                  `通过 Conch 与 DSH 协同的 ${inspectedCanvasNode.agentDisplayName ?? "外部 Agent"} 会话。`,
                                ),
                                inspectedCanvasNode.externalSessionId
                                  ? React.createElement(
                                      "div",
                                      { className: "sw-inspector-sec" },
                                      React.createElement("div", { className: "sw-inspector-label" }, "外部会话 ID"),
                                      React.createElement(
                                        "div",
                                        { className: "sw-mono", style: { fontSize: 11.5, color: "var(--sw-muted)", wordBreak: "break-all" } },
                                        inspectedCanvasNode.externalSessionId,
                                      ),
                                    )
                                  : null,
                                inspectedCanvasNode.externalCwd
                                  ? React.createElement(
                                      "div",
                                      { className: "sw-inspector-sec" },
                                      React.createElement("div", { className: "sw-inspector-label" }, "工作目录"),
                                      React.createElement(
                                        "div",
                                        { className: "sw-mono", style: { fontSize: 11.5, color: "var(--sw-muted)", wordBreak: "break-all" } },
                                        inspectedCanvasNode.externalCwd,
                                      ),
                                    )
                                  : null,
                              )
                            : inspectedCanvasNode.nodeType === "agent_hub"
                              ? React.createElement(
                                  "div",
                                  { style: { fontSize: 13, lineHeight: "20px", color: "var(--sw-body)" } },
                                  `${inspectedCanvasNode.agentDisplayName ?? inspectedCanvasNode.title} 协同中心，当前展示 ${inspectedCanvasNode.subtitle}。`,
                                )
                              : React.createElement(
                                  "div",
                                  { style: { fontSize: 13, lineHeight: "20px", color: "var(--sw-body)" } },
                                  `${inspectedCanvasNode.roleText}「${inspectedCanvasNode.title}」，${inspectedCanvasNode.subtitle}。`,
                                ),
                      ),
                      // 固定底部精简操作区（去除与节点勾选/顶条切换/右键菜单重复的按钮，仅保留 1 项核心跳转）
                      (inspectedSid && (inspectedSid !== centerSessionId || !isEgo)) ||
                      (!inspectedSid && (inspectedCanvasNode.agentKey || inspectedCanvasNode.entityName))
                        ? React.createElement(
                            "div",
                            { className: "sw-inspector-actions" },
                            inspectedSid && (inspectedSid !== centerSessionId || !isEgo)
                              ? React.createElement(
                                  "button",
                                  {
                                    type: "button",
                                    className: "sw-btn-sm",
                                    onClick: () => {
                                      setQuery("");
                                      setAgentFilter("all");
                                      setTagFilter("all");
                                      setKindFilter("all");
                                      setGraphScope("ego");
                                      setSpotlightMode("auto");
                                      setInspectedNodeId(`sess:${inspectedSid}`);
                                      props.controller.setCenter(inspectedSid, inspectedCanvasNode.workspaceId);
                                    },
                                  },
                                  "以此为中心",
                                )
                              : null,
                            !inspectedSid && inspectedCanvasNode.agentKey
                              ? React.createElement(
                                  "button",
                                  {
                                    type: "button",
                                    className: "sw-btn-sm",
                                    onClick: () => {
                                      setAgentFilter(inspectedCanvasNode.agentKey!);
                                      setKindFilter("all");
                                      setTagFilter("all");
                                      setGraphScope("overview");
                                      setSpotlightMode("auto");
                                    },
                                  },
                                  "按此 Agent 筛选",
                                )
                              : null,
                            !inspectedSid && inspectedCanvasNode.entityName
                              ? React.createElement(
                                  "button",
                                  {
                                    type: "button",
                                    className: "sw-btn-sm",
                                    onClick: () => {
                                      setTagFilter(inspectedCanvasNode.entityName!);
                                      setAgentFilter("all");
                                      setGraphScope("overview");
                                      setSpotlightMode("all");
                                    },
                                  },
                                  "按此实体筛选",
                                )
                              : null,
                            React.createElement(
                              "span",
                              { className: "sw-count", style: { marginLeft: "auto", fontSize: 11 } },
                              "更多操作请右键节点",
                            ),
                          )
                        : null,
                    )
                  : React.createElement(
                      "div",
                      { className: "sw-inspector-body", style: { color: "var(--sw-muted)", fontSize: 12.5 } },
                      "点击左侧任意节点查看摘要、关联依据与操作。",
                    ),
              ),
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
        ? (() => {
            const cn = contextMenu.node;
            const isDrafted = Boolean(cn.sessionId && draftIds.includes(cn.sessionId));
            const isSpotlighted = Boolean(!isEgo && spotlightMode === "node" && inspectedNodeId === cn.id);
            return React.createElement(
              "div",
              {
                className: "sw-ctx-menu",
                role: "menu",
                style: { left: contextMenu.x, top: contextMenu.y },
                onClick: (e: React.MouseEvent) => e.stopPropagation(),
                onContextMenu: (e: React.MouseEvent) => e.preventDefault(),
              },
              React.createElement(
                "div",
                { className: "sw-ctx-head" },
                React.createElement(
                  "span",
                  { className: "sw-ctx-role" },
                  React.createElement("span", {
                    className: "sw-dot",
                    style: { background: KIND_ACCENT_COLOR[cn.nodeType] ?? "var(--sw-muted)" },
                  }),
                  cn.roleText,
                ),
                React.createElement("span", { className: "sw-ctx-title" }, cn.title),
              ),
              // 会话节点菜单项
              cn.sessionId
                ? React.createElement(
                    React.Fragment,
                    null,
                    props.openSession
                      ? React.createElement(
                          "button",
                          {
                            type: "button",
                            role: "menuitem",
                            className: "sw-ctx-item",
                            onClick: () => {
                              const sid = cn.sessionId!;
                              resetOnClose();
                              props.openSession?.(sid);
                            },
                          },
                          React.createElement("span", null, "打开该会话"),
                          React.createElement("span", { className: "sw-ctx-hint" }, "跳转"),
                        )
                      : null,
                    React.createElement(
                      "button",
                      {
                        type: "button",
                        role: "menuitem",
                        className: "sw-ctx-item",
                        onClick: () => jumpToStarGraph(cn),
                      },
                      React.createElement("span", null, "跳转到全局织网"),
                      React.createElement("span", { className: "sw-ctx-hint" }, "双击"),
                    ),
                    React.createElement(
                      "button",
                      {
                        type: "button",
                        role: "menuitem",
                        className: "sw-ctx-item",
                        disabled: summarizingSid === cn.sessionId,
                        onClick: () => void handleSummarizeSession(cn.sessionId!, true),
                      },
                      React.createElement("span", null, "AI 概括此会话摘要"),
                      React.createElement("span", { className: "sw-ctx-hint" }, "LLM"),
                    ),
                    !isEgo || cn.sessionId !== centerSessionId
                      ? React.createElement(
                          "button",
                          {
                            type: "button",
                            role: "menuitem",
                            className: "sw-ctx-item",
                            onClick: () => focusEgoOnSession(cn.sessionId!, cn.workspaceId),
                          },
                          React.createElement("span", null, "以此会话为中心"),
                          React.createElement("span", { className: "sw-ctx-hint" }, "1–2 跳"),
                        )
                      : null,
                    props.onOpenTagEditor
                      ? React.createElement(
                          "button",
                          {
                            type: "button",
                            role: "menuitem",
                            className: "sw-ctx-item",
                            onClick: () => {
                              setContextMenu(null);
                              props.onOpenTagEditor?.(cn.sessionId!, cn.title);
                            },
                          },
                          React.createElement("span", null, "管理标签"),
                          React.createElement("span", { className: "sw-ctx-hint" }, "增/删"),
                        )
                      : null,
                    selectionEnabled && cn.sessionId !== targetSessionId
                      ? React.createElement(
                          React.Fragment,
                          null,
                          React.createElement("div", { className: "sw-ctx-sep" }),
                          React.createElement(
                            "button",
                            {
                              type: "button",
                              role: "menuitem",
                              className: "sw-ctx-item",
                              onClick: () => {
                                toggleDraft(cn.sessionId!);
                                setContextMenu(null);
                              },
                            },
                            React.createElement("span", null, isDrafted ? "取消 @session 引用" : "加入 @session 引用"),
                            React.createElement("span", { className: "sw-ctx-hint" }, isDrafted ? "已选" : "引用"),
                          ),
                        )
                      : null,
                    isEgo && cn.sessionId !== centerSessionId
                      ? React.createElement(
                          React.Fragment,
                          null,
                          React.createElement("div", { className: "sw-ctx-sep" }),
                          React.createElement(
                            "button",
                            {
                              type: "button",
                              role: "menuitem",
                              className: "sw-ctx-item",
                              onClick: () => {
                                setContextMenu(null);
                                void handleCurateEdge("pin_edge", cn.sessionId!);
                              },
                            },
                            React.createElement("span", null, "置顶此关系"),
                          ),
                          React.createElement(
                            "button",
                            {
                              type: "button",
                              role: "menuitem",
                              className: "sw-ctx-item sw-ctx-item-danger",
                              onClick: () => {
                                setContextMenu(null);
                                void handleCurateEdge("suppress_edge", cn.sessionId!);
                              },
                            },
                            React.createElement("span", null, "屏蔽此关系"),
                          ),
                        )
                      : null,
                  )
                : cn.agentKey
                  ? React.createElement(
                      React.Fragment,
                      null,
                      React.createElement(
                        "button",
                        {
                          type: "button",
                          role: "menuitem",
                          className: "sw-ctx-item",
                          onClick: () => jumpToStarGraph(cn),
                        },
                        React.createElement("span", null, `进入 ${cn.agentDisplayName ?? cn.title} 关联织网`),
                        React.createElement("span", { className: "sw-ctx-hint" }, "双击"),
                      ),
                      !isEgo
                        ? React.createElement(
                            "button",
                            {
                              type: "button",
                              role: "menuitem",
                              className: "sw-ctx-item",
                              onClick: () => {
                                setContextMenu(null);
                                setSpotlightMode(isSpotlighted ? "all" : "node");
                              },
                            },
                            React.createElement("span", null, isSpotlighted ? "取消聚焦（显示全图）" : "聚焦关联连线"),
                          )
                        : null,
                      cn.externalSessionId || cn.externalCwd
                        ? React.createElement("div", { className: "sw-ctx-sep" })
                        : null,
                      cn.externalSessionId
                        ? React.createElement(
                            "button",
                            {
                              type: "button",
                              role: "menuitem",
                              className: "sw-ctx-item",
                              onClick: () => copyText(cn.externalSessionId!, "外部会话 ID"),
                            },
                            React.createElement("span", null, "复制外部会话 ID"),
                          )
                        : null,
                      cn.externalCwd
                        ? React.createElement(
                            "button",
                            {
                              type: "button",
                              role: "menuitem",
                              className: "sw-ctx-item",
                              onClick: () => copyText(cn.externalCwd!, "工作目录路径"),
                            },
                            React.createElement("span", null, "复制工作目录路径"),
                          )
                        : null,
                    )
                  : React.createElement(
                      React.Fragment,
                      null,
                      cn.entityName
                        ? React.createElement(
                            React.Fragment,
                            null,
                            React.createElement(
                              "button",
                              {
                                type: "button",
                                role: "menuitem",
                                className: "sw-ctx-item",
                                onClick: () => jumpToStarGraph(cn),
                              },
                              React.createElement("span", null, "进入该实体关联织网"),
                              React.createElement("span", { className: "sw-ctx-hint" }, "双击"),
                            ),
                            React.createElement(
                              "button",
                              {
                                type: "button",
                                role: "menuitem",
                                className: "sw-ctx-item",
                                onClick: () => {
                                  setContextMenu(null);
                                  setTagFilter(cn.entityName!);
                                  setAgentFilter("all");
                                  props.controller.setView("list");
                                },
                              },
                              React.createElement("span", null, "在列表中查看相关会话"),
                            ),
                            React.createElement("div", { className: "sw-ctx-sep" }),
                            React.createElement(
                              "button",
                              {
                                type: "button",
                                role: "menuitem",
                                className: "sw-ctx-item sw-ctx-item-danger",
                                onClick: () => {
                                  const entId = cn.id.replace(/^ent:/, "");
                                  const entName = cn.entityName!;
                                  setContextMenu(null);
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
                              },
                              React.createElement("span", null, "全局隐藏此标签"),
                            ),
                          )
                        : null,
                      !isEgo
                        ? React.createElement(
                            "button",
                            {
                              type: "button",
                              role: "menuitem",
                              className: "sw-ctx-item",
                              onClick: () => {
                                setContextMenu(null);
                                setSpotlightMode(isSpotlighted ? "all" : "node");
                              },
                            },
                            React.createElement("span", null, isSpotlighted ? "取消聚焦（显示全图）" : "聚焦关联连线"),
                          )
                        : null,
                    ),
            );
          })()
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
