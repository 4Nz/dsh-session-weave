import * as React from "react";
import type { SessionDetailDto, SummaryViewDto } from "../../shared/rpc-protocol.js";
import { KIND_ACCENT_COLOR, formatRelationBadge, type CanvasNode } from "../graph-layout.js";
import { getPlatformShortcuts } from "../platform.js";

const MAX_INSPECTOR_ITEMS = 5;

function formatRelativeTime(ts?: number): string {
  if (!ts || !Number.isFinite(ts) || ts <= 0) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "刚刚";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} 小时前`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 30) return `${diffDay} 天前`;
  const diffMon = Math.floor(diffDay / 30);
  if (diffMon < 12) return `${diffMon} 个月前`;
  return `${Math.floor(diffMon / 12)} 年前`;
}

function formatLineageRelation(rel: string, direction: "parent" | "child"): string {
  if (direction === "parent") {
    if (rel === "forked_from") return "分支自";
    if (rel === "rewound_from") return "回溯自";
    if (rel === "subagent_of") return "父会话";
    if (rel === "side_of") return "主会话";
    return "上游";
  }
  if (rel === "forked_from") return "派生分支";
  if (rel === "rewound_from") return "回溯分支";
  if (rel === "subagent_of") return "子会话";
  if (rel === "side_of") return "旁路会话";
  return "下游";
}

function formatIdentifierKindPrefix(kind: "table" | "api" | "issue" | "commit"): string {
  if (kind === "table") return "表";
  if (kind === "api") return "API";
  if (kind === "issue") return "单号";
  return "Commit";
}

function formatLinkKindBadge(kind: "repo" | "doc" | "url"): string {
  if (kind === "repo") return "仓库";
  if (kind === "doc") return "文档";
  return "链接";
}

export interface OverlayInspectorPanelProps {
  inspectedCanvasNode: CanvasNode | null | undefined;
  inspectedSid?: string;
  inspectedSum?: SummaryViewDto;
  inspectedDetail?: SessionDetailDto | null;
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
  onOpenTagEditor?: (sessionId: string, title: string) => void;
}

export function OverlayInspectorPanel(props: OverlayInspectorPanelProps): React.ReactElement {
  const {
    inspectedCanvasNode,
    inspectedSid,
    inspectedSum,
    inspectedDetail,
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
    onOpenTagEditor,
  } = props;

  const shortcuts = getPlatformShortcuts(isMac);
  const activeDetail =
    inspectedSid && inspectedDetail?.sessionId === inspectedSid ? inspectedDetail : null;
  const effectiveTitle = activeDetail?.title || inspectedSum?.title || inspectedCanvasNode?.title || "";
  const effectiveSummary = activeDetail?.summary || inspectedSum?.summary || "";
  const effectiveDecision = activeDetail?.decision || inspectedSum?.decision || "";
  const effectiveSummarySource = activeDetail?.summarySource ?? inspectedSum?.summarySource;
  const showDecision =
    Boolean(effectiveDecision.trim()) &&
    effectiveDecision.trim() !== effectiveSummary.trim() &&
    !effectiveSummary.includes(effectiveDecision.trim());
  const effectiveFiles = (activeDetail?.files ?? inspectedSum?.files ?? []).slice(0, MAX_INSPECTOR_ITEMS);
  const effectiveTags = (activeDetail?.tags ?? []).slice(0, MAX_INSPECTOR_ITEMS);
  const effectiveLinks = (activeDetail?.links ?? []).slice(0, MAX_INSPECTOR_ITEMS);
  const effectiveIdentifiers = (activeDetail?.identifiers ?? []).slice(0, MAX_INSPECTOR_ITEMS);
  const effectiveAgents = (activeDetail?.agents ?? []).slice(0, MAX_INSPECTOR_ITEMS);
  const effectiveLineage = (activeDetail?.lineage ?? []).slice(0, MAX_INSPECTOR_ITEMS);
  const effectiveGit = activeDetail?.git;
  const effectiveGitBranches = (effectiveGit?.branches ?? []).slice(0, MAX_INSPECTOR_ITEMS);
  const hasGitSection = Boolean(
    effectiveGit && (effectiveGit.worktree || effectiveGitBranches.length > 0 || effectiveGit.branch),
  );
  const relTime = formatRelativeTime(activeDetail?.updatedAt);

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
                { style: { display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 } },
                React.createElement("span", {
                  className: "sw-dot",
                  style: { background: KIND_ACCENT_COLOR[inspectedCanvasNode.nodeType] ?? "var(--sw-muted)" },
                }),
                React.createElement(
                  "span",
                  { style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } },
                  `${inspectedCanvasNode.roleText}${
                    inspectedCanvasNode.workspaceId ? ` · ${wsLabelOf(inspectedCanvasNode.workspaceId)}` : ""
                  }${relTime ? ` · ${relTime}` : ""}`,
                ),
              ),
              inspectedSid && hasOpenSession
                ? (() => {
                    const inspectedArchived = isSessionArchived(
                      inspectedSid,
                      inspectedCanvasNode?.archived ?? activeDetail?.archived,
                    );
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
            React.createElement("div", { className: "sw-inspector-title" }, effectiveTitle),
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
                        inspectedCanvasNode.reasons.slice(0, MAX_INSPECTOR_ITEMS).map((r, i) =>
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
                  // 摘要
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
                        effectiveSummarySource === "llm"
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
                          : effectiveSummarySource === "llm"
                            ? "重新概括"
                            : "AI 概括",
                      ),
                    ),
                    React.createElement(
                      "div",
                      { style: { fontSize: 13, lineHeight: "20px", color: "var(--sw-body)" } },
                      effectiveSummary || "暂无摘要，点击右上角「AI 概括」立即提炼。",
                    ),
                    showDecision
                      ? React.createElement(
                          "div",
                          { className: "sw-inspector-decision" },
                          React.createElement("span", { className: "sw-inspector-decision-k" }, "结论"),
                          React.createElement("span", null, effectiveDecision),
                        )
                      : null,
                  ),
                  // 标签（≤ 5 个，支持点击筛选与快捷编辑）
                  effectiveTags.length > 0 || onOpenTagEditor
                    ? React.createElement(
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
                            "span",
                            { className: "sw-inspector-label" },
                            effectiveTags.length > 0 ? `标签（${effectiveTags.length}）` : "标签",
                          ),
                          onOpenTagEditor
                            ? React.createElement(
                                "button",
                                {
                                  type: "button",
                                  className: "sw-link-btn",
                                  onClick: () => onOpenTagEditor(inspectedSid, effectiveTitle),
                                },
                                "+ 管理",
                              )
                            : null,
                        ),
                        effectiveTags.length > 0
                          ? React.createElement(
                              "div",
                              { className: "sw-tags" },
                              effectiveTags.map((t) =>
                                React.createElement(
                                  "button",
                                  {
                                    key: t.entityId,
                                    type: "button",
                                    className: t.manual ? "sw-tag sw-tag-btn sw-entity-custom" : "sw-tag sw-tag-btn",
                                    title: `${t.manual ? "自定义标签 · " : ""}点击按「#${t.name}」筛选`,
                                    onClick: () => onFilterByEntity(t.name),
                                  },
                                  React.createElement("span", {
                                    className: "sw-dot",
                                    style: { background: KIND_ACCENT_COLOR[t.kind] ?? "var(--sw-concept)" },
                                  }),
                                  t.name,
                                ),
                              ),
                            )
                          : React.createElement(
                              "div",
                              { style: { fontSize: 12, color: "var(--sw-muted)" } },
                              "暂无标签，点右上角「+ 管理」添加。",
                            ),
                      )
                    : null,
                  // Git 分支与 Worktree（工作目录 .git 探测 + 会话历史涉及分支，去重 ≤ 5）
                  hasGitSection && effectiveGit
                    ? React.createElement(
                        "div",
                        { className: "sw-inspector-sec" },
                        React.createElement(
                          "div",
                          { className: "sw-inspector-label" },
                          "Git 与 Worktree",
                        ),
                        React.createElement(
                          "div",
                          { className: "sw-tags" },
                          effectiveGit.worktree
                            ? React.createElement(
                                "span",
                                {
                                  key: `wt:${effectiveGit.worktree}`,
                                  className: "sw-tag sw-mono",
                                  title: effectiveGit.worktreePath
                                    ? `${effectiveGit.isWorktree ? "当前 Worktree" : "提及 Worktree"}：${effectiveGit.worktreePath}`
                                    : `Worktree：${effectiveGit.worktree}`,
                                },
                                React.createElement(
                                  "span",
                                  { className: "sw-chip-k", style: { color: "var(--sw-feature)" } },
                                  "WT",
                                ),
                                React.createElement("span", { className: "sw-chip-v" }, effectiveGit.worktree),
                              )
                            : null,
                          (effectiveGitBranches.length > 0
                            ? effectiveGitBranches
                            : effectiveGit.branch
                              ? [effectiveGit.branch]
                              : []
                          ).map((br) =>
                            React.createElement(
                              "span",
                              {
                                key: `br:${br}`,
                                className: "sw-tag sw-mono",
                                title: `Git 分支：${br}`,
                              },
                              React.createElement(
                                "span",
                                { className: "sw-chip-k", style: { color: "var(--sw-service)" } },
                                "分支",
                              ),
                              React.createElement("span", { className: "sw-chip-v" }, br),
                            ),
                          ),
                        ),
                      )
                    : null,
                  // 提及链接 / 仓库（≤ 5 个，安全 http/https 外链）
                  effectiveLinks.length > 0
                    ? React.createElement(
                        "div",
                        { className: "sw-inspector-sec" },
                        React.createElement(
                          "div",
                          { className: "sw-inspector-label" },
                          `提及链接与仓库（${effectiveLinks.length}）`,
                        ),
                        React.createElement(
                          "div",
                          { className: "sw-tags" },
                          effectiveLinks.map((lnk) =>
                            React.createElement(
                              "a",
                              {
                                key: lnk.url,
                                className: "sw-tag sw-link-chip",
                                href: lnk.url,
                                target: "_blank",
                                rel: "noopener noreferrer",
                                title: lnk.url,
                              },
                              React.createElement(
                                "span",
                                { className: "sw-chip-k" },
                                formatLinkKindBadge(lnk.kind),
                              ),
                              React.createElement("span", { className: "sw-chip-v" }, lnk.label),
                            ),
                          ),
                        ),
                      )
                    : null,
                  // 涉及文件（≤ 5 个）
                  effectiveFiles.length > 0
                    ? React.createElement(
                        "div",
                        { className: "sw-inspector-sec" },
                        React.createElement(
                          "div",
                          { className: "sw-inspector-label" },
                          `涉及文件（${effectiveFiles.length}）`,
                        ),
                        React.createElement(
                          "div",
                          { className: "sw-tags" },
                          effectiveFiles.map((f) =>
                            React.createElement(
                              "span",
                              { key: f, className: "sw-tag sw-mono", title: f },
                              f.split(/[\\/]+/).pop() || f,
                            ),
                          ),
                        ),
                      )
                    : null,
                  // 数据表 / 接口 / 关键标识（≤ 5 个）
                  effectiveIdentifiers.length > 0
                    ? React.createElement(
                        "div",
                        { className: "sw-inspector-sec" },
                        React.createElement(
                          "div",
                          { className: "sw-inspector-label" },
                          `数据表与接口标识（${effectiveIdentifiers.length}）`,
                        ),
                        React.createElement(
                          "div",
                          { className: "sw-tags" },
                          effectiveIdentifiers.map((item) =>
                            React.createElement(
                              "span",
                              {
                                key: `${item.kind}:${item.label}`,
                                className: "sw-tag sw-mono",
                                title: `${formatIdentifierKindPrefix(item.kind)}：${item.label}`,
                              },
                              React.createElement(
                                "span",
                                { className: "sw-chip-k" },
                                formatIdentifierKindPrefix(item.kind),
                              ),
                              React.createElement("span", { className: "sw-chip-v" }, item.label),
                            ),
                          ),
                        ),
                      )
                    : null,
                  // 协同 Agent（≤ 5 个）
                  effectiveAgents.length > 0
                    ? React.createElement(
                        "div",
                        { className: "sw-inspector-sec" },
                        React.createElement(
                          "div",
                          { className: "sw-inspector-label" },
                          `协同 Agent（${effectiveAgents.length}）`,
                        ),
                        React.createElement(
                          "div",
                          { className: "sw-tags" },
                          effectiveAgents.map((a) =>
                            React.createElement(
                              "button",
                              {
                                key: a.entityId,
                                type: "button",
                                className: "sw-tag sw-tag-btn",
                                title: `${a.displayName} · ${a.title}（点击按此 Agent 筛选）`,
                                onClick: () => onFilterByAgent(a.agent),
                              },
                              React.createElement("span", {
                                className: "sw-dot",
                                style: { background: "var(--sw-agent)" },
                              }),
                              React.createElement("span", { className: "sw-chip-k" }, a.displayName),
                              React.createElement("span", { className: "sw-chip-v" }, a.title),
                            ),
                          ),
                        ),
                      )
                    : null,
                  // 会话谱系（≤ 5 个）
                  effectiveLineage.length > 0
                    ? React.createElement(
                        "div",
                        { className: "sw-inspector-sec" },
                        React.createElement(
                          "div",
                          { className: "sw-inspector-label" },
                          `会话谱系（${effectiveLineage.length}）`,
                        ),
                        effectiveLineage.map((lin) =>
                          React.createElement(
                            "button",
                            {
                              key: `${lin.direction}:${lin.sessionId}`,
                              type: "button",
                              className: "sw-lineage-item",
                              title: `点击以此会话为中心：${lin.title}`,
                              onClick: () => onCenterOnSession(lin.sessionId),
                            },
                            React.createElement(
                              "span",
                              { className: "sw-chip-k" },
                              formatLineageRelation(lin.relation, lin.direction),
                            ),
                            React.createElement("span", { className: "sw-chip-v" }, lin.title),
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
