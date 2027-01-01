import * as React from "react";
import type { SummaryViewDto } from "../../shared/rpc-protocol.js";
import {
  KIND_ACCENT_COLOR,
  clampVisualText,
  routeBezierEdge,
  type CanvasEdge,
  type CanvasNode,
  type CanvasViewport,
} from "../graph-layout.js";
import {
  getPlatformShortcuts,
  isMultiSelectClickEvent,
  isQuickOpenClickEvent,
} from "../platform.js";

export interface OverlayGraphCanvasProps {
  stageCanvasRef: React.RefObject<HTMLDivElement | null>;
  viewport: CanvasViewport;
  canvas: {
    nodes: CanvasNode[];
    edges: CanvasEdge[];
    overflowSessions: number;
  };
  nodeById: Map<string, CanvasNode>;
  spotlight: { activeNodes: Set<string>; activeEdges: Set<string> } | null;
  spotlightMode: "auto" | "all" | "node";
  isEgo: boolean;
  hasSearchQuery: boolean;
  query: string;
  hitsCount: number;
  centerSessionId?: string;
  targetSessionId?: string;
  summaries: Record<string, SummaryViewDto>;
  subEntitiesCount: number;
  subNodesCount: number;
  navState: { canBack: boolean; canForward: boolean };
  swipeHint: { dir: "back" | "forward"; progress: number; enabled: boolean } | null;
  inspectedNodeId: string | null;
  inspectedCanvasNode: CanvasNode | null | undefined;
  hoveredNodeId: string | null;
  selectionEnabled: boolean;
  draftIds: string[];
  remainingQuota: number;
  isMac: boolean;
  hasOpenSession: boolean;
  hasContextMenu: boolean;
  drawnSessionCount: number;
  hiddenSessionCount: number;
  visibleNodeTypes: Set<CanvasNode["nodeType"]>;
  isSessionArchived: (sid?: string, nodeArchived?: boolean) => boolean;
  onNavigateHistory: (delta: -1 | 1) => void;
  onSwitchToEgo: () => void;
  onSwitchToOverview: () => void;
  onShowAllGraph: () => void;
  onReturnToTargetSession: () => void;
  onClearContextMenu: () => void;
  onSetSpotlightMode: (mode: "auto" | "all" | "node") => void;
  onSetHoveredNodeId: React.Dispatch<React.SetStateAction<string | null>>;
  onSetInspectedNodeId: (id: string | null) => void;
  onOpenSession: (sid: string, archived?: boolean) => boolean;
  onToggleDraft: (sid: string) => void;
  onJumpToStarGraph: (node: CanvasNode) => void;
  onOpenNodeContextMenu: (e: React.MouseEvent, node: CanvasNode) => void;
  onSwitchToList: () => void;
}

export function OverlayGraphCanvas(props: OverlayGraphCanvasProps): React.ReactElement {
  const {
    stageCanvasRef,
    viewport,
    canvas,
    nodeById,
    spotlight,
    spotlightMode,
    isEgo,
    hasSearchQuery,
    query,
    hitsCount,
    centerSessionId,
    targetSessionId,
    summaries,
    subEntitiesCount,
    subNodesCount,
    navState,
    swipeHint,
    inspectedNodeId,
    inspectedCanvasNode,
    hoveredNodeId,
    selectionEnabled,
    draftIds,
    remainingQuota,
    isMac,
    hasOpenSession,
    hasContextMenu,
    drawnSessionCount,
    hiddenSessionCount,
    visibleNodeTypes,
    isSessionArchived,
    onNavigateHistory,
    onSwitchToEgo,
    onSwitchToOverview,
    onShowAllGraph,
    onReturnToTargetSession,
    onClearContextMenu,
    onSetSpotlightMode,
    onSetHoveredNodeId,
    onSetInspectedNodeId,
    onOpenSession,
    onToggleDraft,
    onJumpToStarGraph,
    onOpenNodeContextMenu,
    onSwitchToList,
  } = props;

  const shortcuts = getPlatformShortcuts(isMac);

  return React.createElement(
    "div",
    { className: "sw-graph-stage" },
    // 顶状态条（紧贴画布顶部：前进/后退 + 「当前会话 / 全局织网」切换 + 摘要与快捷复位）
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
              title: shortcuts.historyBackTitle,
              onClick: () => onNavigateHistory(-1),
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
              title: shortcuts.historyForwardTitle,
              onClick: () => onNavigateHistory(1),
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
              onClick: onSwitchToEgo,
            },
            "当前会话",
          ),
          React.createElement(
            "button",
            {
              type: "button",
              "aria-pressed": !isEgo,
              onClick: onSwitchToOverview,
            },
            "全局织网",
          ),
        ),
        React.createElement(
          "span",
          { className: "sw-stage-title" },
          hasSearchQuery
            ? `搜索「${query.trim()}」· 命中 ${hitsCount} 条会话${canvas.overflowSessions > 0 ? `（画布展示前 ${canvas.nodes.filter((n) => n.sessionId).length} 条）` : ""}`
            : isEgo
              ? `中心：${clampVisualText(summaries[centerSessionId!]?.title ?? centerSessionId!, 28)} · ${subEntitiesCount} 个实体/外部会话 · ${subNodesCount} 条关联 DSH 会话`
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
                onClick: onShowAllGraph,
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
                onClick: onReturnToTargetSession,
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
                if (hasContextMenu) onClearContextMenu();
                if (e.target === e.currentTarget && !isEgo) {
                  onSetSpotlightMode("all");
                }
              },
              onContextMenu: (e: React.MouseEvent<SVGSVGElement>) => {
                if (e.target === e.currentTarget) {
                  e.preventDefault();
                  onClearContextMenu();
                }
              },
            },
            React.createElement(
              "defs",
              null,
              React.createElement(
                "linearGradient",
                { id: "sw-card-grad", x1: "0%", y1: "0%", x2: "0%", y2: "100%" },
                React.createElement("stop", {
                  offset: "0%",
                  style: { stopColor: "var(--sw-svg-card-top)" },
                }),
                React.createElement("stop", {
                  offset: "100%",
                  style: { stopColor: "var(--sw-svg-card-bottom)" },
                }),
              ),
              React.createElement(
                "filter",
                { id: "sw-lift-shadow", x: "-20%", y: "-20%", width: "140%", height: "140%" },
                React.createElement("feDropShadow", {
                  dx: 0,
                  dy: 3,
                  stdDeviation: 4,
                  style: {
                    floodColor: "var(--sw-svg-shadow-color)",
                    floodOpacity: "var(--sw-svg-shadow-opacity)",
                  },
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
              const showLabel = canvas.edges.length <= 2 || isSpotlightEdge || isHoverEdge;
              const stroke =
                isSpotlightEdge || isHoverEdge
                  ? e.tone === "conch"
                    ? "var(--sw-agent)"
                    : e.tone === "service"
                      ? "var(--sw-service)"
                      : e.tone === "feature"
                        ? "var(--sw-feature)"
                        : e.tone === "concept"
                          ? "var(--sw-concept)"
                          : "var(--sw-current)"
                  : e.tone === "conch"
                    ? "var(--sw-svg-edge-conch)"
                    : "var(--sw-svg-edge)";
              const lblW = Math.max(48, e.label.length * 10 + 14);
              const shortcuts = getPlatformShortcuts(isMac);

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
                        fill: "var(--sw-canvas)",
                      }),
                      React.createElement(
                        "text",
                        {
                          x: 0,
                          y: 3.5,
                          textAnchor: "middle",
                          fill: "var(--sw-body)",
                          fontSize: 10.5,
                        },
                        e.label,
                      ),
                    )
                  : null,
              );
            }),
            // 2. 节点卡片
            canvas.nodes.map((n) => {
              const isCurrent = n.nodeType === "current";
              const isCenter = n.nodeType === "center";
              const isExt = n.nodeType === "agent" || n.nodeType === "agent_hub";
              const isEntity =
                n.nodeType === "service" || n.nodeType === "feature" || n.nodeType === "concept";
              const isNodeArchived = isSessionArchived(n.sessionId, n.archived);
              const canQuickOpen = Boolean(n.sessionId && hasOpenSession && !isNodeArchived);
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
              const accent = KIND_ACCENT_COLOR[n.nodeType] ?? "var(--sw-muted)";
              const stroke = isPicked
                ? "var(--sw-current)"
                : isSelected
                  ? "var(--sw-text)"
                  : isCurrent
                    ? "var(--sw-svg-node-border-current)"
                    : isExt
                      ? "var(--sw-svg-node-border-ext)"
                      : "var(--sw-svg-node-border)";

              const shortcuts = getPlatformShortcuts(isMac);

  return React.createElement(
                "g",
                {
                  key: n.id,
                  transform: `translate(${n.x.toFixed(1)}, ${n.y.toFixed(1)})`,
                  opacity: dimmed ? 0.42 : 1,
                  filter: isSelected || isCurrent || isPicked ? "url(#sw-lift-shadow)" : undefined,
                  style: { cursor: "pointer" },
                  onMouseEnter: () => onSetHoveredNodeId(n.id),
                  onMouseLeave: () => onSetHoveredNodeId((cur) => (cur === n.id ? null : cur)),
                  onClick: (e: React.MouseEvent) => {
                    e.stopPropagation();
                    onClearContextMenu();
                    // 1) Mac ⌘+单击 / Win Alt+单击：直接打开并跳转到选中的 DSH 会话（已归档会话不允许点开）
                    if (isQuickOpenClickEvent(e, isMac) && n.sessionId && hasOpenSession) {
                      e.preventDefault();
                      onSetInspectedNodeId(n.id);
                      onOpenSession(n.sessionId, isNodeArchived);
                      return;
                    }
                    // 2) 多选：Mac Shift+单击 / Win Ctrl+单击或 Shift+单击
                    if (isMultiSelectClickEvent(e, isMac) && isCheckable && n.sessionId) {
                      onSetInspectedNodeId(n.id);
                      onToggleDraft(n.sessionId);
                      return;
                    }
                    if (isMultiSelectMode && isCheckable && n.sessionId) {
                      onSetInspectedNodeId(n.id);
                      onToggleDraft(n.sessionId);
                      return;
                    }
                    if (!isEgo && spotlightMode === "node" && inspectedNodeId === n.id) {
                      onSetSpotlightMode("all");
                    } else {
                      onSetInspectedNodeId(n.id);
                      if (!isEgo) onSetSpotlightMode("node");
                    }
                  },
                  onDoubleClick: (e: React.MouseEvent) => {
                    e.stopPropagation();
                    onJumpToStarGraph(n);
                  },
                  onContextMenu: (e: React.MouseEvent) => onOpenNodeContextMenu(e, n),
                },
                React.createElement(
                  "title",
                  null,
                  isNodeArchived
                    ? `${n.roleText}（已归档） · ${n.title}（已归档会话不支持直接打开 · 右键更多操作）`
                    : canQuickOpen
                      ? isCheckable
                        ? `${n.roleText} · ${n.title}（${shortcuts.quickOpen}打开会话 · 点右上角勾选或 ${shortcuts.multiSelect}多选 · 双击进全局织网）`
                        : `${n.roleText} · ${n.title}（${shortcuts.quickOpen}打开会话 · 双击进全局织网 · 右键更多操作）`
                      : isCheckable
                        ? `${n.roleText} · ${n.title}（点右上角勾选或 ${shortcuts.multiSelect}多选 · 双击进全局织网）`
                        : `${n.roleText} · ${n.title}（双击进全局织网 · 右键更多操作）`,
                ),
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
                React.createElement("line", {
                  x1: -n.w / 2 + n.rx,
                  y1: -n.h / 2 + 0.75,
                  x2: n.w / 2 - n.rx,
                  y2: -n.h / 2 + 0.75,
                  stroke: "var(--sw-svg-card-highlight)",
                  strokeWidth: 1,
                }),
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
                          fill: "var(--sw-text)",
                          fontSize: 12,
                          fontWeight: 500,
                        },
                        clampVisualText(n.title, 15),
                      ),
                    )
                  : React.createElement(
                      React.Fragment,
                      null,
                      React.createElement(
                        "text",
                        {
                          x: -n.w / 2 + 12,
                          y: -n.h / 2 + 17,
                          fill: isCurrent || isExt ? accent : "var(--sw-muted)",
                          fontSize: 10.5,
                          fontWeight: isCurrent || isExt ? 600 : 500,
                        },
                        isCurrent ? `★ ${n.roleText}` : n.roleText,
                      ),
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
                                onClearContextMenu();
                                onSetInspectedNodeId(n.id);
                                onToggleDraft(n.sessionId!);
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
                                fill: isPicked ? "var(--sw-action)" : "var(--sw-svg-check-bg)",
                                stroke: isPicked
                                  ? "var(--sw-current)"
                                  : isSelected || isHovered
                                    ? "var(--sw-current)"
                                    : "var(--sw-svg-check-border)",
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
                                    stroke: "var(--sw-current)",
                                    strokeWidth: 1.5,
                                    strokeLinecap: "round",
                                    strokeLinejoin: "round",
                                  }),
                            ),
                          )
                        : null,
                      React.createElement(
                        "text",
                        {
                          x: -n.w / 2 + 12,
                          y: -n.h / 2 + 36,
                          fill: "var(--sw-text)",
                          fontSize: isCurrent ? 13 : 12.2,
                          fontWeight: 600,
                        },
                        clampVisualText(n.title, Math.floor((n.w - 24) / 7.5)),
                      ),
                      React.createElement(
                        "text",
                        {
                          x: -n.w / 2 + 12,
                          y: -n.h / 2 + 51,
                          fill: "var(--sw-muted)",
                          fontSize: 10.5,
                        },
                        clampVisualText(n.subtitle, Math.floor((n.w - 36) / 6.5)),
                      ),
                    ),
                isHovered || isSelected
                  ? React.createElement(
                      "g",
                      {
                        transform: `translate(${n.w / 2 - 14}, ${isEntity ? 0 : n.h / 2 - 12})`,
                        style: { cursor: "pointer" },
                        onClick: (e: React.MouseEvent) => onOpenNodeContextMenu(e, n),
                        onDoubleClick: (e: React.MouseEvent) => e.stopPropagation(),
                      },
                      React.createElement("rect", {
                        x: -10,
                        y: -8,
                        width: 20,
                        height: 16,
                        rx: 4,
                        fill: "var(--sw-svg-more-bg)",
                      }),
                      React.createElement(
                        "text",
                        {
                          x: 0,
                          y: 3.5,
                          textAnchor: "middle",
                          fill: "var(--sw-svg-more-text)",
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
    // 溢出提示条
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
              onClick: onSwitchToList,
            },
            "切至列表查看全部",
          ),
          React.createElement("span", null, "）"),
        )
      : null,
    // 底图例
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
            : hasOpenSession
              ? `${shortcuts.quickOpen}打开会话 · 点右上角勾选或 ${shortcuts.multiSelect}多选 · 双击进全局织网 · ${shortcuts.historyNavShort}`
              : `点右上角勾选或 ${shortcuts.multiSelect}多选 · 双击进全局织网 · ${shortcuts.historyNavShort}`
          : hasOpenSession
            ? `${shortcuts.quickOpen}打开会话 · 单击聚焦/取消 · 双击进全局织网 · ${shortcuts.historyNavShort}`
            : `单击聚焦/取消 · 双击进全局织网 · 右键更多操作 · ${shortcuts.historyNavShort}`,
      ),
    ),
  );
}
