import * as React from "react";
import type { SubgraphEdgeDto } from "../../shared/rpc-protocol.js";
import {
  KIND_ACCENT_COLOR,
  findCurationEdgeForSession,
  type CanvasNode,
} from "../graph-layout.js";
import { getPlatformShortcuts } from "../platform.js";

export interface OverlayNodeContextMenuProps {
  contextMenu: { node: CanvasNode; x: number; y: number };
  isEgo: boolean;
  spotlightMode: "auto" | "all" | "node";
  inspectedNodeId: string | null;
  centerSessionId?: string;
  targetSessionId?: string;
  selectionEnabled: boolean;
  draftIds: string[];
  subEdges: SubgraphEdgeDto[];
  summarizingSid: string | null;
  isMac: boolean;
  hasOpenSession: boolean;
  hasOpenTagEditor: boolean;
  isSessionArchived: (sid?: string, nodeArchived?: boolean) => boolean;
  onClose: () => void;
  onOpenSession: (sid: string, archived?: boolean) => boolean;
  onJumpToStarGraph: (node: CanvasNode) => void;
  onSummarizeSession: (sessionId: string, force?: boolean) => void;
  onFocusEgoOnSession: (sessionId: string, workspaceId?: string) => void;
  onOpenTagEditor?: (sessionId: string, title: string) => void;
  onToggleDraft: (sid: string) => void;
  onCurateEdge: (op: "pin_edge" | "suppress_edge", targetSid: string) => void;
  onToggleSpotlight: (isSpotlighted: boolean) => void;
  onCopyText: (text: string, label: string) => void;
  onViewEntityInList: (entityName: string) => void;
  onMuteEntity: (entityId: string, entityName: string) => void;
}

export function OverlayNodeContextMenu(props: OverlayNodeContextMenuProps): React.ReactElement {
  const {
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
    hasOpenSession,
    hasOpenTagEditor,
    isSessionArchived,
    onClose,
    onOpenSession,
    onJumpToStarGraph,
    onSummarizeSession,
    onFocusEgoOnSession,
    onOpenTagEditor,
    onToggleDraft,
    onCurateEdge,
    onToggleSpotlight,
    onCopyText,
    onViewEntityInList,
    onMuteEntity,
  } = props;

  const shortcuts = getPlatformShortcuts(isMac);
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
    cn.sessionId
      ? (() => {
          const cnArchived = isSessionArchived(cn.sessionId, cn.archived);
          return React.createElement(
            React.Fragment,
            null,
            hasOpenSession
              ? React.createElement(
                  "button",
                  {
                    type: "button",
                    role: "menuitem",
                    className: "sw-ctx-item",
                    disabled: cnArchived,
                    title: cnArchived
                      ? "已归档会话不支持直接打开"
                      : `打开并跳转到该 DSH 会话（${shortcuts.quickOpen}）`,
                    onClick: () => {
                      if (cnArchived) return;
                      onOpenSession(cn.sessionId!, cnArchived);
                    },
                  },
                  React.createElement("span", null, "打开会话"),
                  React.createElement(
                    "span",
                    { className: "sw-ctx-hint" },
                    cnArchived ? "已归档" : shortcuts.quickOpen,
                  ),
                )
              : null,
            React.createElement(
              "button",
              {
                type: "button",
                role: "menuitem",
                className: "sw-ctx-item",
                onClick: () => onJumpToStarGraph(cn),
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
                onClick: () => onSummarizeSession(cn.sessionId!, true),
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
                    onClick: () => onFocusEgoOnSession(cn.sessionId!, cn.workspaceId),
                  },
                  React.createElement("span", null, "以此会话为中心"),
                  React.createElement("span", { className: "sw-ctx-hint" }, "1–2 跳"),
                )
              : null,
            hasOpenTagEditor
              ? React.createElement(
                  "button",
                  {
                    type: "button",
                    role: "menuitem",
                    className: "sw-ctx-item",
                    onClick: () => {
                      onClose();
                      onOpenTagEditor?.(cn.sessionId!, cn.title);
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
                        onToggleDraft(cn.sessionId!);
                        onClose();
                      },
                    },
                    React.createElement("span", null, isDrafted ? "取消 @session 引用" : "加入 @session 引用"),
                    React.createElement("span", { className: "sw-ctx-hint" }, isDrafted ? "已选" : "引用"),
                  ),
                )
              : null,
            (() => {
              const curatableEdge =
                isEgo && cn.sessionId && cn.sessionId !== centerSessionId
                  ? findCurationEdgeForSession(centerSessionId, cn.sessionId, subEdges)
                  : undefined;
              if (!curatableEdge) return null;
              return React.createElement(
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
                      onClose();
                      onCurateEdge("pin_edge", cn.sessionId!);
                    },
                  },
                  React.createElement("span", null, curatableEdge.pinned ? "取消置顶此关系" : "置顶此关系"),
                ),
                React.createElement(
                  "button",
                  {
                    type: "button",
                    role: "menuitem",
                    className: "sw-ctx-item sw-ctx-item-danger",
                    onClick: () => {
                      onClose();
                      onCurateEdge("suppress_edge", cn.sessionId!);
                    },
                  },
                  React.createElement("span", null, "屏蔽此关系"),
                ),
              );
            })(),
          );
        })()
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
                onClick: () => onJumpToStarGraph(cn),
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
                      onClose();
                      onToggleSpotlight(isSpotlighted);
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
                    onClick: () => onCopyText(cn.externalSessionId!, "外部会话 ID"),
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
                    onClick: () => onCopyText(cn.externalCwd!, "工作目录路径"),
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
                      onClick: () => onJumpToStarGraph(cn),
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
                        onClose();
                        onViewEntityInList(cn.entityName!);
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
                        onClose();
                        onMuteEntity(entId, cn.entityName!);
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
                      onClose();
                      onToggleSpotlight(isSpotlighted);
                    },
                  },
                  React.createElement("span", null, isSpotlighted ? "取消聚焦（显示全图）" : "聚焦关联连线"),
                )
              : null,
          ),
  );
}
