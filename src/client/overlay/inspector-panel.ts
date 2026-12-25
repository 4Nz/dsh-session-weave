import * as React from "react";
import type { SummaryViewDto } from "../../shared/rpc-protocol.js";
import { KIND_ACCENT_COLOR, formatRelationBadge, type CanvasNode } from "../graph-layout.js";
import { getPlatformShortcuts } from "../platform.js";

export interface OverlayInspectorPanelProps {
  inspectedCanvasNode: CanvasNode | null | undefined;
  inspectedSid?: string;
  inspectedSum?: SummaryViewDto;
  centerSessionId?: string;
  isEgo: boolean;
  isMac: boolean;
  hasOpenSession: boolean;
  summarizingSid: string | null;
  wsLabelOf: (wsId?: string) => string;
  isSessionArchived: (sid?: string, nodeArchived?: boolean) => boolean;
  onOpenSession: (sid: string, archived?: boolean) => boolean;
  onSummarizeSession: (sessionId: string, force?: boolean) => void;
  onCenterOnSession: (sid: string, workspaceId?: string) => void;
  onFilterByAgent: (agentKey: string) => void;
  onFilterByEntity: (entityName: string) => void;
}

export function OverlayInspectorPanel(props: OverlayInspectorPanelProps): React.ReactElement {
  const {
    inspectedCanvasNode,
    inspectedSid,
    inspectedSum,
    centerSessionId,
    isEgo,
    isMac,
    hasOpenSession,
    summarizingSid,
    wsLabelOf,
    isSessionArchived,
    onOpenSession,
    onSummarizeSession,
    onCenterOnSession,
    onFilterByAgent,
    onFilterByEntity,
  } = props;

  const shortcuts = getPlatformShortcuts(isMac);

  return React.createElement(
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
              inspectedSid && hasOpenSession
                ? (() => {
                    const inspectedArchived = isSessionArchived(
                      inspectedSid,
                      inspectedCanvasNode?.archived,
                    );
                    const shortcuts = getPlatformShortcuts(isMac);

  return React.createElement(
                      "button",
                      {
                        type: "button",
                        className: "sw-link-btn",
                        disabled: inspectedArchived,
                        title: inspectedArchived
                          ? "已归档会话不支持直接打开"
                          : `打开并跳转到该会话（节点上可 ${shortcuts.quickOpen}）`,
                        onClick: () => {
                          if (inspectedArchived) return;
                          onOpenSession(inspectedSid, inspectedArchived);
                        },
                      },
                      inspectedArchived ? "已归档" : "打开会话",
                    );
                  })()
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
                          onClick: () => onSummarizeSession(inspectedSid, true),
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
                              f.split(/[\\/]+/).pop() || f,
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
                            {
                              className: "sw-mono",
                              style: { fontSize: 11.5, color: "var(--sw-muted)", wordBreak: "break-all" },
                            },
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
                            {
                              className: "sw-mono",
                              style: { fontSize: 11.5, color: "var(--sw-muted)", wordBreak: "break-all" },
                            },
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
          // 固定底部精简操作区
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
                        onClick: () => onCenterOnSession(inspectedSid, inspectedCanvasNode.workspaceId),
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
                        onClick: () => onFilterByAgent(inspectedCanvasNode.agentKey!),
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
                        onClick: () => onFilterByEntity(inspectedCanvasNode.entityName!),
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
  );
}
