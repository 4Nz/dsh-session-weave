import * as React from "react";
import type { SearchHitDto } from "../../shared/rpc-protocol.js";
import { KIND_ACCENT_COLOR } from "../graph-layout.js";
import { getPlatformShortcuts, isQuickOpenClickEvent } from "../platform.js";

export interface OverlayListViewProps {
  hits: SearchHitDto[];
  query: string;
  hasSearchQuery: boolean;
  targetSessionId?: string;
  selectionEnabled: boolean;
  draftIds: string[];
  remainingQuota: number;
  isMac: boolean;
  hasOpenSession: boolean;
  isSessionArchived: (sid?: string, nodeArchived?: boolean) => boolean;
  onToggleDraft: (sid: string) => void;
  onOpenSession: (sid: string, archived?: boolean) => boolean;
  onInspectGraph: (hit: SearchHitDto) => void;
}

export function OverlayListView(props: OverlayListViewProps): React.ReactElement {
  const {
    hits,
    query,
    hasSearchQuery,
    targetSessionId,
    selectionEnabled,
    draftIds,
    remainingQuota,
    isMac,
    hasOpenSession,
    isSessionArchived,
    onToggleDraft,
    onOpenSession,
    onInspectGraph,
  } = props;

  const shortcuts = getPlatformShortcuts(isMac);

  return React.createElement(
    "div",
    { className: "sw-list-scroll" },
    hits.length > 0
      ? hits.map((h) => {
          const isSelf = h.sessionId === targetSessionId;
          const checked = draftIds.includes(h.sessionId);
          const rowArchived = isSessionArchived(h.sessionId, h.archived);
          return React.createElement(
            "div",
            {
              key: h.sessionId,
              className: "sw-row",
              onClick: (e: React.MouseEvent) => {
                if (isQuickOpenClickEvent(e, isMac) && hasOpenSession) {
                  e.preventDefault();
                  onOpenSession(h.sessionId, rowArchived);
                  return;
                }
                if (selectionEnabled) {
                  if (!isSelf) onToggleDraft(h.sessionId);
                } else {
                  onOpenSession(h.sessionId, rowArchived);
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
                  onChange: () => onToggleDraft(h.sessionId),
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
                    onInspectGraph(h);
                  },
                },
                "看关系",
              ),
              hasOpenSession
                ? React.createElement(
                    "button",
                    {
                      type: "button",
                      className: "sw-btn-sm",
                      disabled: rowArchived,
                      title: rowArchived
                        ? "已归档会话不支持直接打开"
                        : `打开并跳转到该会话（${shortcuts.quickOpen}）`,
                      onClick: (e: React.MouseEvent) => {
                        e.stopPropagation();
                        if (rowArchived) return;
                        onOpenSession(h.sessionId, rowArchived);
                      },
                    },
                    rowArchived ? "已归档" : "打开",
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
  );
}
