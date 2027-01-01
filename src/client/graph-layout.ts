import type {
  OverviewPayloadDto,
  SearchHitDto,
  SubgraphEdgeDto,
  SubgraphEntityDto,
  SubgraphNodeDto,
  SubgraphReasonDto,
  SummaryViewDto,
} from "../shared/rpc-protocol.js";

export interface CanvasNode {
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
  archived?: boolean;
  entityName?: string;
  agentKey?: string;
  agentDisplayName?: string;
  externalSessionId?: string;
  externalCwd?: string;
  hop?: number;
  reasons?: SubgraphReasonDto[];
}

export interface CanvasEdge {
  id: string;
  fromId: string;
  toId: string;
  label: string;
  dashed: boolean;
  tone: "lineage" | "conch" | "service" | "feature" | "concept";
}

export const CANVAS_W = 860;
export const CANVAS_H = 540;
export const CANVAS_PAD = 18;

export interface CanvasViewport {
  w: number;
  h: number;
  maxOverviewHubs: number;
  maxOverviewSessions: number;
  maxEgoDirectEntities: number;
  maxEgoOuterSessions: number;
  queryLimit: number;
}

export function computeCanvasViewport(stageW: number, stageH: number): CanvasViewport {
  const safeW = stageW > 0 ? stageW : CANVAS_W;
  const safeH = stageH > 0 ? stageH : CANVAS_H;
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

export const DEFAULT_VIEWPORT = computeCanvasViewport(CANVAS_W, CANVAS_H);

export const ENTITY_KIND_LABELS: Record<string, string> = {
  all: "全部",
  service: "服务与系统",
  feature: "核心功能",
  concept: "业务概念",
};

export const KIND_ACCENT_COLOR: Record<string, string> = {
  current: "var(--sw-current)",
  center: "var(--sw-body)",
  agent: "var(--sw-agent)",
  agent_hub: "var(--sw-agent)",
  service: "var(--sw-service)",
  feature: "var(--sw-feature)",
  concept: "var(--sw-concept)",
  session: "var(--sw-muted)",
};

export function clampVisualText(text: string, maxUnits: number): string {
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

export function shortWsName(ws: string): string {
  const parts = ws.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] || ws;
}

export function entityKindToNodeType(kind?: string): "service" | "feature" | "concept" {
  if (kind === "service") return "service";
  if (kind === "feature") return "feature";
  return "concept";
}

export function formatEdgeShortLabel(relation: string): string {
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

export function formatRelationBadge(r: SubgraphReasonDto): string {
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

export function routeBezierEdge(a: CanvasNode, b: CanvasNode): {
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

  const midX = 0.125 * p0x + 0.375 * p1x + 0.375 * p2x + 0.125 * p3x;
  const midY = 0.125 * p0y + 0.375 * p1y + 0.375 * p2y + 0.125 * p3y;

  return {
    d: `M ${p0x.toFixed(1)} ${p0y.toFixed(1)} C ${p1x.toFixed(1)} ${p1y.toFixed(1)}, ${p2x.toFixed(1)} ${p2y.toFixed(1)}, ${p3x.toFixed(1)} ${p3y.toFixed(1)}`,
    midX,
    midY,
  };
}

export function buildOverviewCanvas(
  overview: OverviewPayloadDto,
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
    const linkedReasons: SubgraphReasonDto[] = overview.links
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
      archived: Boolean(s.archived),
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

export function buildEgoCanvas(
  centerSessionId: string,
  activeSessionId: string | undefined,
  subNodes: SubgraphNodeDto[],
  subEntities: SubgraphEntityDto[],
  subEdges: SubgraphEdgeDto[],
  summaries: Record<string, SummaryViewDto>,
  hits: SearchHitDto[],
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

  const innerItems: Array<{ kind: "entity" | "agent" | "lineage"; data: SubgraphEntityDto | SubgraphNodeDto }> = [
    ...directEntities.map((ent) => ({
      kind: (ent.kind === "external_session" ? "agent" : "entity") as "agent" | "entity",
      data: ent,
    })),
    ...hop1Lineage.map((n) => ({ kind: "lineage" as const, data: n })),
  ];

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
    archived: Boolean(summaries[centerSessionId]?.archived),
    hop: 0,
  };
  nodes.push(centerNode);
  nodeMap.set(centerNode.id, centerNode);

  innerItems.forEach((item, idx) => {
    const angle = (Math.PI * 2 * idx) / Math.max(innerItems.length, 1) - Math.PI / 2;
    if (item.kind === "lineage") {
      const n = item.data as SubgraphNodeDto;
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
        archived: Boolean(n.archived ?? summaries[n.sessionId]?.archived),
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
      const ent = item.data as SubgraphEntityDto;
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

    const anchorEdge = subEdges.find(
      (e) =>
        e.srcType === "session" &&
        e.srcId === n.sessionId &&
        e.dstType === "entity" &&
        nodeMap.has(`ent:${e.dstId}`),
    );
    const anchorNode = anchorEdge ? nodeMap.get(`ent:${anchorEdge.dstId}`) : undefined;
    const baseAngle = anchorNode
      ? Math.atan2(anchorNode.y - cy, anchorNode.x - cx) + ((idx % 3) - 1) * 0.24
      : (Math.PI * 2 * idx) / Math.max(Math.min(outerSessions.length, maxOuter), 1) - Math.PI / 2;

    const pos = placeWithoutOverlap(nodes, cx, cy, baseAngle, outerRx, outerRy, sz.w, sz.h, cw, ch);
    if (!pos) {
      overflowSessions++;
      return;
    }

    const cn: CanvasNode = {
      id: `sess:${n.sessionId}`,
      nodeType: nType,
      roleText: isCur ? "当前 DSH 会话" : n.hop === 1 ? "直接关联会话" : "关联 DSH 会话",
      title: titleOf(n.sessionId),
      subtitle: wsNameMap?.get(n.workspaceId) ?? shortWsName(n.workspaceId),
      x: pos.x,
      y: pos.y,
      ...sz,
      sessionId: n.sessionId,
      workspaceId: n.workspaceId,
      archived: Boolean(n.archived ?? summaries[n.sessionId]?.archived),
      hop: n.hop,
      reasons: n.reasons,
    };
    nodes.push(cn);
    nodeMap.set(cn.id, cn);

    const fromId = anchorNode ? anchorNode.id : centerNode.id;
    const isConch = n.reasons.some((r) => r.provenance === "conch" || r.relation.startsWith("conch:"));
    const tone: CanvasEdge["tone"] = isConch
      ? "conch"
      : anchorNode?.nodeType === "service"
        ? "service"
        : anchorNode?.nodeType === "feature"
          ? "feature"
          : "concept";
    edges.push({
      id: `ego-s-${n.sessionId}`,
      fromId,
      toId: cn.id,
      label: isConch ? "Conch 协同" : "共享实体",
      dashed: !isConch,
      tone,
    });
  });

  return { nodes, edges, overflowSessions };
}

export function computeSpotlightSet(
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
  if (
    focusNode?.nodeType === "current" ||
    focusNode?.nodeType === "center" ||
    focusNode?.nodeType === "session"
  ) {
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

/**
 * 精准定位连接中心会话 centerSid 与目标邻居 targetSid 的真实边（避免误删 targetSid 自身无关实体边）：
 * 1. 优先返回直连谱系/转发边（session <-> session）
 * 2. 否则仅在双方共享的实体/外部会话中转节点上定位 targetSid 的关联边
 */
export function findCurationEdgeForSession(
  centerSid: string | undefined,
  targetSid: string,
  subEdges: SubgraphEdgeDto[],
): SubgraphEdgeDto | undefined {
  if (!centerSid || !targetSid || centerSid === targetSid) return undefined;
  const direct = subEdges.find(
    (e) =>
      e.srcType === "session" &&
      e.dstType === "session" &&
      ((e.srcId === centerSid && e.dstId === targetSid) ||
        (e.srcId === targetSid && e.dstId === centerSid)),
  );
  if (direct) return direct;

  const centerEntities = new Set(
    subEdges
      .filter((e) => e.srcType === "session" && e.srcId === centerSid && e.dstType === "entity")
      .map((e) => e.dstId),
  );
  if (centerEntities.size === 0) return undefined;

  return subEdges.find(
    (e) =>
      e.srcType === "session" &&
      e.srcId === targetSid &&
      e.dstType === "entity" &&
      centerEntities.has(e.dstId),
  );
}
