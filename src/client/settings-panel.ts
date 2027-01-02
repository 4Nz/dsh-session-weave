import * as React from "react";
import type {
  HealthPayloadDto,
  SettingsPayloadDto,
  WorkspaceViewDto,
} from "../shared/rpc-protocol.js";
import { WeaveCleanupSettingsSection } from "./cleanup-settings-section.js";
import type { OpenSessionResult } from "./host-dom-adapter.js";
import {
  detectChineseLocale,
  detectMacPlatform,
  getBrandNames,
  getPlatformShortcuts,
  type BrandNames,
} from "./platform.js";
import { callWeaveRpc, type DshRpcClient } from "./rpc.js";

type HealthPayload = HealthPayloadDto;
type SettingsPayload = SettingsPayloadDto;
type WorkspaceRow = WorkspaceViewDto;
type SettingsTab = "general" | "cleanup";
type PendingAction = null | "save" | "rebuild" | "summarize" | "export";

function ToggleSwitch(props: {
  checked: boolean;
  disabled?: boolean;
  label: string;
  onChange: (next: boolean) => void;
}) {
  return React.createElement(
    "button",
    {
      type: "button",
      role: "switch",
      "aria-checked": props.checked,
      "aria-label": props.label,
      disabled: props.disabled,
      className: "sw-toggle",
      onClick: () => props.onChange(!props.checked),
    },
    React.createElement("span", { className: "sw-toggle-knob" }),
  );
}

function shortWorkspaceName(wsPath: string): string {
  const parts = wsPath.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] || wsPath;
}

function shortModelName(model?: string): string {
  if (!model) return "";
  const parts = model.split("/");
  return parts[parts.length - 1] || model;
}

function formatNumber(n: number): string {
  try {
    return n.toLocaleString();
  } catch {
    return String(n);
  }
}

export function WeaveSettingsPanel(props: {
  rpc?: DshRpcClient;
  getBrand?: () => BrandNames;
  /** DSH settings.section owner prop: closes the Settings modal or returns from Plugins detail view. */
  close?: () => void;
  openSession?: (sessionId: string) => OpenSessionResult;
  isSessionArchived?: (sessionId: string) => boolean;
  onCacheInvalidate?: () => void;
  onSidebarTagsChange?: (show: boolean) => void;
  onHoverSummaryChange?: (show: boolean) => void;
  onWorkspaceRunningChange?: (show: boolean) => void;
}) {
  const brand = props.getBrand ? props.getBrand() : getBrandNames(detectChineseLocale());
  const isZh = brand.isZh;
  const [activeTab, setActiveTab] = React.useState<SettingsTab>("general");
  const [health, setHealth] = React.useState<HealthPayload | null>(null);
  const [settings, setSettings] = React.useState<SettingsPayload | null>(null);
  const [workspaces, setWorkspaces] = React.useState<WorkspaceRow[]>([]);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [pendingAction, setPendingAction] = React.useState<PendingAction>(null);
  const [kwDraft, setKwDraft] = React.useState("");
  const [notice, setNotice] = React.useState<{
    tone: "info" | "success" | "warning" | "danger";
    text: string;
  } | null>(null);

  const loadAll = React.useCallback(async () => {
    setLoadError(null);
    const [hRes, sRes, wRes] = await Promise.all([
      callWeaveRpc<HealthPayload>(props.rpc, "health", {}),
      callWeaveRpc<{ settings: SettingsPayload }>(props.rpc, "settings_get", {}),
      callWeaveRpc<{ workspaces: WorkspaceRow[] }>(props.rpc, "workspaces", {}),
    ]);
    if (!hRes.ok && !sRes.ok) {
      setLoadError(
        hRes.error?.message ??
          sRes.error?.message ??
          (isZh ? "暂时无法连接到鲸织服务" : "Unable to connect to Session Weave"),
      );
      return;
    }
    if (hRes.ok && hRes.value) setHealth(hRes.value);
    if (sRes.ok && sRes.value) setSettings(sRes.value.settings);
    if (wRes.ok && wRes.value) setWorkspaces(wRes.value.workspaces);
  }, [props.rpc, isZh]);

  React.useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const busy = pendingAction !== null;

  const handleOpenSession = React.useCallback(
    (sessionId: string) => {
      if (!props.openSession) return;
      const res = props.openSession(sessionId);
      if (res.ok) {
        props.close?.();
        return;
      }
      const msg =
        res.reason === "archived"
          ? isZh
            ? "已归档会话需先还原后才能打开查看"
            : "Restore this archived session before opening it"
          : res.message || (isZh ? "暂时无法打开该会话" : "Unable to open this session");
      setNotice({ tone: "warning", text: msg });
    },
    [props.openSession, props.close, isZh],
  );

  const updateSettings = async (
    patch: Partial<SettingsPayload>,
    successMsg: string,
  ): Promise<boolean> => {
    setPendingAction("save");
    setNotice(null);
    try {
      const res = await callWeaveRpc<{ settings: SettingsPayload }>(
        props.rpc,
        "settings_update",
        patch as Record<string, unknown>,
      );
      if (res.ok && res.value) {
        setSettings(res.value.settings);
        if (typeof patch.showSidebarTags === "boolean") {
          props.onSidebarTagsChange?.(patch.showSidebarTags);
        }
        if (typeof patch.showHoverSummary === "boolean") {
          props.onHoverSummaryChange?.(patch.showHoverSummary);
        }
        if (typeof patch.showWorkspaceRunning === "boolean") {
          props.onWorkspaceRunningChange?.(patch.showWorkspaceRunning);
        }
        props.onCacheInvalidate?.();
        setNotice({ tone: "success", text: successMsg });
        await loadAll();
        return true;
      }
      setNotice({ tone: "danger", text: res.error?.message ?? (isZh ? "保存失败" : "Save failed") });
      return false;
    } finally {
      setPendingAction(null);
    }
  };

  const handleRebuild = async () => {
    if (busy) return;
    setPendingAction("rebuild");
    setNotice({ tone: "info", text: isZh ? "正在更新会话索引…" : "Updating session index…" });
    try {
      const res = await callWeaveRpc<{ replayedCurationOps: number }>(props.rpc, "rebuild", {});
      if (res.ok && res.value) {
        setNotice({
          tone: "success",
          text: isZh ? "索引已更新" : "Session index updated",
        });
        props.onCacheInvalidate?.();
        await loadAll();
      } else {
        setNotice({
          tone: "danger",
          text: res.error?.message ?? (isZh ? "索引更新失败" : "Index update failed"),
        });
      }
    } finally {
      setPendingAction(null);
    }
  };

  const handleSummarizeRecent = async () => {
    if (busy) return;
    setPendingAction("summarize");
    setNotice({
      tone: "info",
      text: isZh ? "正在为最近 15 条会话生成摘要…" : "Generating summaries for recent 15 sessions…",
    });
    try {
      const res = await callWeaveRpc<{
        total: number;
        summarized: number;
        skipped: number;
        failed: number;
        model: string;
        reason?: string;
      }>(props.rpc, "curate", { op: "summarize_recent", limit: 15 });
      if (res.ok && res.value) {
        const v = res.value;
        setNotice({
          tone: v.failed > 0 && v.summarized === 0 ? "warning" : "success",
          text:
            v.total === 0
              ? v.reason ?? (isZh ? "最近会话都已有摘要" : "Recent sessions already have summaries")
              : isZh
                ? `已完成：生成 ${v.summarized} 条${v.failed > 0 ? `，失败 ${v.failed} 条` : ""}`
                : `Done: ${v.summarized} generated${v.failed > 0 ? `, ${v.failed} failed` : ""}`,
        });
        props.onCacheInvalidate?.();
        await loadAll();
      } else {
        setNotice({
          tone: "danger",
          text: res.error?.message ?? (isZh ? "生成摘要失败" : "Summary generation failed"),
        });
      }
    } finally {
      setPendingAction(null);
    }
  };

  const handleExportSnapshot = async () => {
    if (busy) return;
    setPendingAction("export");
    try {
      const res = await callWeaveRpc<Record<string, unknown>>(props.rpc, "export_snapshot", {});
      if (!res.ok || !res.value) {
        setNotice({
          tone: "danger",
          text: res.error?.message ?? (isZh ? "导出失败" : "Export failed"),
        });
        return;
      }
      if (typeof document !== "undefined") {
        const blob = new Blob([JSON.stringify(res.value, null, 2)], { type: "application/json" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `session-weave-backup-${new Date().toISOString().slice(0, 10)}.json`;
        a.click();
        URL.revokeObjectURL(url);
        setNotice({ tone: "success", text: isZh ? "已导出备份文件" : "Backup exported" });
      }
    } catch (err) {
      setNotice({
        tone: "danger",
        text: err instanceof Error ? err.message : isZh ? "导出失败" : "Export failed",
      });
    } finally {
      setPendingAction(null);
    }
  };

  const addCustomKeywords = (raw: string) => {
    if (!settings) return;
    const incoming = raw
      .split(/[,，\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    setKwDraft("");
    if (incoming.length === 0) return;
    const merged = [...new Set([...settings.customKeywords, ...incoming])];
    if (merged.length > settings.customKeywords.length) {
      void updateSettings(
        { customKeywords: merged },
        isZh
          ? `已添加 ${merged.length - settings.customKeywords.length} 个标签词`
          : `Added ${merged.length - settings.customKeywords.length} tag keyword(s)`,
      );
    }
  };

  const shortcuts = getPlatformShortcuts(detectMacPlatform());
  const statusSummaryLine = health
    ? [
        isZh
          ? `已索引 ${formatNumber(health.stats.activeSessions)} 条会话`
          : `${formatNumber(health.stats.activeSessions)} sessions indexed`,
        health.llm?.available && health.llm.model
          ? isZh
            ? `摘要模型：${shortModelName(health.llm.model)}`
            : `Summary model: ${shortModelName(health.llm.model)}`
          : null,
      ]
        .filter(Boolean)
        .join(" · ")
    : "";

  const issueHref = (() => {
    const platformLabel = detectMacPlatform()
      ? "macOS"
      : typeof navigator !== "undefined" && /win/i.test(navigator.userAgent || "")
        ? "Windows"
        : "Linux";
    const body = [
      "### 问题描述 / 功能建议",
      "",
      "<!-- 请简要描述你遇到的问题或希望改进的点 -->",
      "",
      "### 运行环境",
      `- 操作系统：${platformLabel}`,
      "- 插件：@nz_in_dva/dsh-session-weave",
    ].join("\n");
    return `https://github.com/4Nz/dsh-session-weave/issues/new?body=${encodeURIComponent(body)}`;
  })();

  return React.createElement(
    "div",
    { className: "sw-settings" },
    // 简洁页头 + 一行状态
    React.createElement(
      "div",
      { className: "sw-set-header" },
      React.createElement(
        "div",
        { style: { display: "flex", alignItems: "center", gap: 8 } },
        React.createElement("h2", { className: "sw-set-title" }, brand.fullName),
        React.createElement("kbd", { className: "sw-kbd" }, shortcuts.openOverlay),
      ),
      statusSummaryLine
        ? React.createElement("div", { className: "sw-set-status" }, statusSummaryLine)
        : null,
    ),

    // 顶层单层 Tab：常规 | 会话清理
    React.createElement(
      "div",
      { className: "sw-set-tabs", role: "tablist", "aria-label": isZh ? "鲸织设置分类" : "Settings tabs" },
      React.createElement(
        "button",
        {
          type: "button",
          role: "tab",
          "aria-selected": activeTab === "general",
          className: `sw-set-tab ${activeTab === "general" ? "is-active" : ""}`,
          onClick: () => {
            setActiveTab("general");
            setNotice(null);
          },
        },
        isZh ? "常规" : "General",
      ),
      React.createElement(
        "button",
        {
          type: "button",
          role: "tab",
          "aria-selected": activeTab === "cleanup",
          className: `sw-set-tab ${activeTab === "cleanup" ? "is-active" : ""}`,
          onClick: () => {
            setActiveTab("cleanup");
            setNotice(null);
          },
        },
        isZh ? "会话清理" : "Session Cleanup",
      ),
    ),

    loadError
      ? React.createElement(
          "div",
          {
            className: "sw-notice",
            "data-tone": "danger",
            style: { display: "flex", justifyContent: "space-between", alignItems: "center" },
          },
          React.createElement("span", null, loadError),
          React.createElement(
            "button",
            { type: "button", className: "sw-btn-sm", onClick: () => void loadAll() },
            isZh ? "重试" : "Retry",
          ),
        )
      : null,

    notice
      ? React.createElement(
          "div",
          { className: "sw-notice", "data-tone": notice.tone, role: "status", "aria-live": "polite" },
          notice.text,
        )
      : null,

    // ======================== Tab 1: 常规 ========================
    activeTab === "general" && settings
      ? React.createElement(
          "div",
          { className: "sw-set-pane", role: "tabpanel" },
          // 核心设置 Row 分组
          React.createElement(
            "div",
            { className: "sw-set-group" },
            React.createElement(
              "div",
              { className: "sw-set-row" },
              React.createElement(
                "div",
                { className: "sw-set-row-main" },
                React.createElement(
                  "div",
                  { className: "sw-set-row-title" },
                  isZh ? "侧栏显示标签" : "Show sidebar tags",
                ),
                React.createElement(
                  "div",
                  { className: "sw-set-row-sub" },
                  isZh ? "在左侧会话标题下方显示关键词标签" : "Show topic tags under session titles",
                ),
              ),
              React.createElement(
                "div",
                { className: "sw-set-row-ctrl" },
                React.createElement(ToggleSwitch, {
                  label: isZh ? "侧栏显示标签" : "Show sidebar tags",
                  checked: settings.showSidebarTags,
                  disabled: busy,
                  onChange: (next) =>
                    void updateSettings(
                      { showSidebarTags: next },
                      next
                        ? isZh
                          ? "已开启侧栏标签显示"
                          : "Sidebar tags enabled"
                        : isZh
                          ? "已关闭侧栏标签显示"
                          : "Sidebar tags hidden",
                    ),
                }),
              ),
            ),
            React.createElement(
              "div",
              { className: "sw-set-row" },
              React.createElement(
                "div",
                { className: "sw-set-row-main" },
                React.createElement(
                  "div",
                  { className: "sw-set-row-title" },
                  isZh ? "悬停显示摘要" : "Show hover summaries",
                ),
                React.createElement(
                  "div",
                  { className: "sw-set-row-sub" },
                  isZh ? "鼠标移到会话上时预览对话摘要和结论" : "Preview conversation summary on hover",
                ),
              ),
              React.createElement(
                "div",
                { className: "sw-set-row-ctrl" },
                React.createElement(ToggleSwitch, {
                  label: isZh ? "悬停显示摘要" : "Show hover summaries",
                  checked: settings.showHoverSummary ?? true,
                  disabled: busy,
                  onChange: (next) =>
                    void updateSettings(
                      { showHoverSummary: next },
                      next
                        ? isZh
                          ? "已开启悬停摘要显示"
                          : "Hover summaries enabled"
                        : isZh
                          ? "已关闭悬停摘要显示"
                          : "Hover summaries hidden",
                    ),
                }),
              ),
            ),
            React.createElement(
              "div",
              { className: "sw-set-row" },
              React.createElement(
                "div",
                { className: "sw-set-row-main" },
                React.createElement(
                  "div",
                  { className: "sw-set-row-title" },
                  isZh ? "工作区运行状态" : "Show running sessions on workspaces",
                ),
                React.createElement(
                  "div",
                  { className: "sw-set-row-sub" },
                  isZh
                    ? "在工作区列表显示正在运行的会话数量，并在悬停卡中预览运行中会话"
                    : "Show running session count on workspace rows and preview them on hover",
                ),
              ),
              React.createElement(
                "div",
                { className: "sw-set-row-ctrl" },
                React.createElement(ToggleSwitch, {
                  label: isZh ? "工作区运行状态" : "Show running sessions on workspaces",
                  checked: settings.showWorkspaceRunning ?? true,
                  disabled: busy,
                  onChange: (next) =>
                    void updateSettings(
                      { showWorkspaceRunning: next },
                      next
                        ? isZh
                          ? "已开启工作区运行状态显示"
                          : "Workspace running indicator enabled"
                        : isZh
                          ? "已关闭工作区运行状态显示"
                          : "Workspace running indicator hidden",
                    ),
                }),
              ),
            ),
            React.createElement(
              "div",
              { className: "sw-set-row" },
              React.createElement(
                "div",
                { className: "sw-set-row-main" },
                React.createElement(
                  "div",
                  { className: "sw-set-row-title" },
                  isZh ? "空闲时自动生成摘要" : "Auto-summarize when idle",
                ),
                React.createElement(
                  "div",
                  { className: "sw-set-row-sub" },
                  isZh ? "对话暂停后自动总结最近几轮内容" : "Summarize recent turns after a pause",
                ),
              ),
              React.createElement(
                "div",
                { className: "sw-set-row-ctrl" },
                React.createElement(ToggleSwitch, {
                  label: isZh ? "空闲时自动生成摘要" : "Auto-summarize when idle",
                  checked: settings.enableLlmSummary,
                  disabled: busy,
                  onChange: (next) =>
                    void updateSettings(
                      { enableLlmSummary: next },
                      next
                        ? isZh
                          ? "已开启空闲自动摘要"
                          : "Auto-summary enabled"
                        : isZh
                          ? "已关闭空闲自动摘要"
                          : "Auto-summary disabled",
                    ),
                }),
              ),
            ),
            settings.enableLlmSummary
              ? React.createElement(
                  "div",
                  { className: "sw-set-subcontrols" },
                  React.createElement(
                    "label",
                    { className: "sw-set-inline-ctl" },
                    React.createElement("span", null, isZh ? "摘要范围" : "Window"),
                    React.createElement(
                      "select",
                      {
                        className: "sw-select",
                        "aria-label": isZh ? "摘要范围" : "Summary window",
                        value: String(settings.llmSummaryTurns ?? 5),
                        disabled: busy,
                        onChange: (e: React.ChangeEvent<HTMLSelectElement>) => {
                          const turns = Number(e.target.value);
                          void updateSettings(
                            { llmSummaryTurns: turns },
                            isZh ? `摘要范围已改为最近 ${turns} 轮` : `Summary window set to ${turns} turns`,
                          );
                        },
                      },
                      React.createElement("option", { value: "3" }, isZh ? "最近 3 轮" : "Last 3 turns"),
                      React.createElement("option", { value: "5" }, isZh ? "最近 5 轮" : "Last 5 turns"),
                      React.createElement("option", { value: "8" }, isZh ? "最近 8 轮" : "Last 8 turns"),
                    ),
                  ),
                  React.createElement(
                    "label",
                    { className: "sw-set-inline-ctl" },
                    React.createElement("span", null, isZh ? "等待时间" : "Idle delay"),
                    React.createElement(
                      "select",
                      {
                        className: "sw-select",
                        "aria-label": isZh ? "空闲等待时间" : "Idle delay",
                        value: String(settings.llmIdleDelaySec ?? 180),
                        disabled: busy,
                        onChange: (e: React.ChangeEvent<HTMLSelectElement>) => {
                          const sec = Number(e.target.value);
                          void updateSettings(
                            { llmIdleDelaySec: sec },
                            isZh
                              ? `已设为暂停 ${Math.round(sec / 60)} 分钟后生成`
                              : `Delay set to ${Math.round(sec / 60)}m`,
                          );
                        },
                      },
                      React.createElement("option", { value: "60" }, isZh ? "1 分钟" : "1 min"),
                      React.createElement("option", { value: "180" }, isZh ? "3 分钟" : "3 min"),
                      React.createElement("option", { value: "300" }, isZh ? "5 分钟" : "5 min"),
                    ),
                  ),
                  React.createElement(
                    "label",
                    { className: "sw-set-inline-ctl" },
                    React.createElement("span", null, isZh ? "后台补全" : "Background fill"),
                    React.createElement(
                      "select",
                      {
                        className: "sw-select",
                        "aria-label": isZh ? "后台补全频率" : "Background summary interval",
                        value: String(settings.llmSweepIntervalMin ?? 15),
                        disabled: busy,
                        onChange: (e: React.ChangeEvent<HTMLSelectElement>) => {
                          const min = Number(e.target.value);
                          void updateSettings(
                            { llmSweepIntervalMin: min },
                            min === 0
                              ? isZh
                                ? "已关闭后台自动补全"
                                : "Background fill disabled"
                              : isZh
                                ? `已设为每 ${min} 分钟自动补全`
                                : `Background fill every ${min}m`,
                          );
                        },
                      },
                      React.createElement("option", { value: "15" }, isZh ? "每 15 分钟" : "Every 15m"),
                      React.createElement("option", { value: "30" }, isZh ? "每 30 分钟" : "Every 30m"),
                      React.createElement("option", { value: "60" }, isZh ? "每 60 分钟" : "Every 60m"),
                      React.createElement("option", { value: "0" }, isZh ? "关闭" : "Off"),
                    ),
                  ),
                )
              : null,
          ),

          // 更多设置与维护（默认折叠，保留全部低频能力）
          React.createElement(
            "details",
            { className: "sw-set-fold" },
            React.createElement(
              "summary",
              { className: "sw-set-fold-head" },
              React.createElement("span", null, isZh ? "更多设置与维护" : "More settings & maintenance"),
              React.createElement(
                "span",
                { className: "sw-set-fold-meta" },
                React.createElement(
                  "span",
                  null,
                  isZh
                    ? `${settings.customKeywords.length} 个标签词 · ${settings.optOutWorkspaces.length} 个排除目录`
                    : `${settings.customKeywords.length} tags · ${settings.optOutWorkspaces.length} excluded`,
                ),
                React.createElement("span", { className: "sw-caret" }, "▾"),
              ),
            ),
            React.createElement(
              "div",
              { className: "sw-set-fold-body" },
              // 跨工具会话关联（Conch）
              React.createElement(
                "div",
                { className: "sw-set-row" },
                React.createElement(
                  "div",
                  { className: "sw-set-row-main" },
                  React.createElement(
                    "div",
                    { className: "sw-set-row-title" },
                    isZh ? "关联其他 AI 工具的会话（Conch）" : "Link cross-agent sessions (Conch)",
                  ),
                  React.createElement(
                    "div",
                    { className: "sw-set-row-sub" },
                    isZh
                      ? "同步 Claude、Codex、Antigravity、豆包 的关联记录"
                      : "Sync links with Claude, Codex, Antigravity, and Doubao",
                  ),
                ),
                React.createElement(
                  "div",
                  { className: "sw-set-row-ctrl" },
                  React.createElement(ToggleSwitch, {
                    label: isZh ? "关联其他 AI 工具的会话" : "Link cross-agent sessions",
                    checked: settings.enableConchSync,
                    disabled: busy,
                    onChange: (next) =>
                      void updateSettings(
                        { enableConchSync: next },
                        next
                          ? isZh
                            ? "已开启跨工具关联"
                            : "Cross-agent linking enabled"
                          : isZh
                            ? "已关闭跨工具关联"
                            : "Cross-agent linking disabled",
                      ),
                  }),
                ),
              ),

              // 图谱范围与引用上限
              React.createElement(
                "div",
                { className: "sw-set-row" },
                React.createElement(
                  "div",
                  { className: "sw-set-row-main" },
                  React.createElement(
                    "div",
                    { className: "sw-set-row-title" },
                    isZh ? "关系展开范围" : "Relation depth",
                  ),
                  React.createElement(
                    "div",
                    { className: "sw-set-row-sub" },
                    isZh ? "查看单个会话关联时默认展开的层级" : "Default hop depth when viewing a session",
                  ),
                ),
                React.createElement(
                  "div",
                  { className: "sw-set-row-ctrl" },
                  React.createElement(
                    "select",
                    {
                      className: "sw-select",
                      "aria-label": isZh ? "关系展开范围" : "Relation depth",
                      value: String(settings.defaultMaxHops ?? 1),
                      disabled: busy,
                      onChange: (e: React.ChangeEvent<HTMLSelectElement>) => {
                        const hops = Number(e.target.value) === 2 ? 2 : 1;
                        void updateSettings(
                          { defaultMaxHops: hops },
                          isZh ? `关系展开已设为 ${hops} 级` : `Relation depth set to ${hops} hop(s)`,
                        );
                      },
                    },
                    React.createElement("option", { value: "1" }, isZh ? "1 级（更聚焦）" : "1 hop"),
                    React.createElement("option", { value: "2" }, isZh ? "2 级（更广）" : "2 hops"),
                  ),
                ),
              ),

              React.createElement(
                "div",
                { className: "sw-set-row" },
                React.createElement(
                  "div",
                  { className: "sw-set-row-main" },
                  React.createElement(
                    "div",
                    { className: "sw-set-row-title" },
                    isZh ? "单次引用上限" : "Max session references",
                  ),
                  React.createElement(
                    "div",
                    { className: "sw-set-row-sub" },
                    isZh ? "每次对话最多挂载的历史会话数量" : "Maximum past sessions referenced per turn",
                  ),
                ),
                React.createElement(
                  "div",
                  { className: "sw-set-row-ctrl" },
                  React.createElement(
                    "select",
                    {
                      className: "sw-select",
                      "aria-label": isZh ? "单次引用上限" : "Max session references",
                      value:
                        settings.maxReferencesOverride === null
                          ? "auto"
                          : String(settings.maxReferencesOverride),
                      disabled: busy,
                      onChange: (e: React.ChangeEvent<HTMLSelectElement>) => {
                        const raw = e.target.value;
                        const override = raw === "auto" ? null : Number(raw);
                        void updateSettings(
                          { maxReferencesOverride: override },
                          override === null
                            ? isZh
                              ? "已恢复默认引用上限"
                              : "Restored default reference limit"
                            : isZh
                              ? `引用上限已设为 ${override} 条`
                              : `Reference limit set to ${override}`,
                        );
                      },
                    },
                    React.createElement("option", { value: "auto" }, isZh ? "跟随默认（3 条）" : "Default (3)"),
                    React.createElement("option", { value: "3" }, isZh ? "最多 3 条" : "Up to 3"),
                    React.createElement("option", { value: "5" }, isZh ? "最多 5 条" : "Up to 5"),
                    React.createElement("option", { value: "8" }, isZh ? "最多 8 条" : "Up to 8"),
                    React.createElement("option", { value: "10" }, isZh ? "最多 10 条" : "Up to 10"),
                    React.createElement("option", { value: "20" }, isZh ? "最多 20 条" : "Up to 20"),
                  ),
                ),
              ),

              // 自定义标签词
              React.createElement(
                "div",
                { className: "sw-set-block" },
                React.createElement(
                  "div",
                  { className: "sw-set-row-title" },
                  isZh ? "自定义标签词" : "Custom tag keywords",
                ),
                React.createElement(
                  "div",
                  { className: "sw-set-row-sub" },
                  isZh ? "包含这些词的会话会自动打上对应标签" : "Sessions mentioning these terms get tagged automatically",
                ),
                settings.customKeywords.length > 0
                  ? React.createElement(
                      "div",
                      { className: "sw-tags" },
                      settings.customKeywords.map((kw) =>
                        React.createElement(
                          "span",
                          { key: kw, className: "sw-kw-chip" },
                          React.createElement("span", null, kw),
                          React.createElement(
                            "button",
                            {
                              type: "button",
                              className: "sw-kw-del",
                              disabled: busy,
                              "aria-label": isZh ? `删除标签词 ${kw}` : `Remove keyword ${kw}`,
                              onClick: () => {
                                const nextKws = settings.customKeywords.filter((x) => x !== kw);
                                void updateSettings(
                                  { customKeywords: nextKws },
                                  isZh ? `已移除标签词「${kw}」` : `Removed keyword "${kw}"`,
                                );
                              },
                            },
                            "×",
                          ),
                        ),
                      ),
                    )
                  : null,
                React.createElement(
                  "div",
                  { style: { display: "flex", gap: 8 } },
                  React.createElement("input", {
                    className: "sw-tag-popover-input",
                    value: kwDraft,
                    disabled: busy,
                    placeholder: isZh ? "输入关键词，回车添加…" : "Add keyword, press Enter…",
                    onChange: (e: React.ChangeEvent<HTMLInputElement>) => setKwDraft(e.target.value),
                    onKeyDown: (e: React.KeyboardEvent<HTMLInputElement>) => {
                      if (e.key === "Enter" && !e.nativeEvent.isComposing && kwDraft.trim()) {
                        e.preventDefault();
                        addCustomKeywords(kwDraft);
                      }
                    },
                  }),
                  React.createElement(
                    "button",
                    {
                      type: "button",
                      className: "sw-btn-sm",
                      disabled: busy || !kwDraft.trim(),
                      onClick: () => addCustomKeywords(kwDraft),
                    },
                    isZh ? "添加" : "Add",
                  ),
                ),
              ),

              // 不参与整理的工作目录（隐私排除）
              workspaces.length > 0
                ? React.createElement(
                    "div",
                    { className: "sw-set-block" },
                    React.createElement(
                      "div",
                      { className: "sw-set-row-title" },
                      isZh ? "不参与整理的目录" : "Excluded workspaces",
                    ),
                    React.createElement(
                      "div",
                      { className: "sw-set-row-sub" },
                      isZh
                        ? "排除后不会建立索引、不会生成摘要，也不会参与自动整理"
                        : "Excluded folders are skipped by indexing, summaries, and cleanup",
                    ),
                    React.createElement(
                      "div",
                      { className: "sw-set-flat-list" },
                      workspaces.map((w) => {
                        const isExcluded = settings.optOutWorkspaces.includes(w.workspaceId);
                        const name = w.displayName || shortWorkspaceName(w.workspaceId);
                        return React.createElement(
                          "div",
                          { key: w.workspaceId, className: "sw-set-row sw-set-row-compact" },
                          React.createElement(
                            "div",
                            { className: "sw-set-row-main" },
                            React.createElement(
                              "div",
                              { className: "sw-set-row-title" },
                              `${name}（${w.sessionCount}）`,
                            ),
                            React.createElement(
                              "div",
                              { className: "sw-set-row-sub sw-mono", title: w.workspaceId },
                              w.workspaceId,
                            ),
                          ),
                          React.createElement(
                            "div",
                            { className: "sw-set-row-ctrl" },
                            React.createElement(ToggleSwitch, {
                              label: isZh ? `排除目录 ${name}` : `Exclude ${name}`,
                              checked: isExcluded,
                              disabled: busy,
                              onChange: (next) => {
                                if (
                                  next &&
                                  typeof window !== "undefined" &&
                                  typeof window.confirm === "function" &&
                                  !window.confirm(
                                    isZh
                                      ? `确认排除「${name}」？\n将清除此目录的索引与摘要，不会删除原始会话。`
                                      : `Exclude "${name}"?\nIndex and summaries for this folder will be cleared without deleting sessions.`,
                                  )
                                ) {
                                  return;
                                }
                                const updated = next
                                  ? [...settings.optOutWorkspaces, w.workspaceId]
                                  : settings.optOutWorkspaces.filter((x) => x !== w.workspaceId);
                                void updateSettings(
                                  { optOutWorkspaces: updated },
                                  next
                                    ? isZh
                                      ? `已排除目录：${name}`
                                      : `Excluded: ${name}`
                                    : isZh
                                      ? `已恢复目录：${name}`
                                      : `Restored: ${name}`,
                                );
                              },
                            }),
                          ),
                        );
                      }),
                    ),
                  )
                : null,

              // 维护操作行
              React.createElement(
                "div",
                { className: "sw-set-maint-row" },
                React.createElement(
                  "button",
                  {
                    type: "button",
                    className: "sw-btn-sm",
                    disabled: busy,
                    onClick: () => void handleSummarizeRecent(),
                  },
                  pendingAction === "summarize"
                    ? isZh
                      ? "生成中…"
                      : "Generating…"
                    : isZh
                      ? "生成最近 15 条摘要"
                      : "Summarize recent 15",
                ),
                React.createElement(
                  "button",
                  {
                    type: "button",
                    className: "sw-btn-sm",
                    disabled: busy,
                    onClick: () => void handleRebuild(),
                  },
                  pendingAction === "rebuild"
                    ? isZh
                      ? "更新中…"
                      : "Updating…"
                    : isZh
                      ? "更新索引"
                      : "Update index",
                ),
                React.createElement(
                  "button",
                  {
                    type: "button",
                    className: "sw-btn-sm",
                    disabled: busy,
                    onClick: () => void handleExportSnapshot(),
                  },
                  pendingAction === "export"
                    ? isZh
                      ? "导出中…"
                      : "Exporting…"
                    : isZh
                      ? "导出备份"
                      : "Export backup",
                ),
              ),
            ),
          ),
        )
      : null,

    // ======================== Tab 2: 会话清理 ========================
    activeTab === "cleanup" && settings?.cleanup
      ? React.createElement(
          "div",
          { className: "sw-set-pane", role: "tabpanel" },
          React.createElement(WeaveCleanupSettingsSection, {
            rpc: props.rpc,
            isZh,
            cleanup: settings.cleanup,
            busy,
            onOpenSession: props.openSession ? handleOpenSession : undefined,
            isSessionArchived: props.isSessionArchived,
            onUpdateCleanup: (nextCleanup, successMsg) =>
              updateSettings({ cleanup: nextCleanup }, successMsg),
            onNotice: (n) => setNotice(n),
            onCacheInvalidate: props.onCacheInvalidate,
          }),
        )
      : null,

    // 低调页尾链接
    React.createElement(
      "div",
      { className: "sw-set-footer" },
      React.createElement(
        "a",
        {
          className: "sw-footer-link sw-footer-star",
          href: "https://github.com/4Nz/dsh-session-weave",
          target: "_blank",
          rel: "noopener noreferrer",
        },
        React.createElement(
          "svg",
          { width: 12, height: 12, viewBox: "0 0 16 16", fill: "currentColor", "aria-hidden": true },
          React.createElement("path", {
            d: "M8 .25a.75.75 0 0 1 .673.418l1.882 3.815 4.21.612a.75.75 0 0 1 .416 1.279l-3.046 2.97.719 4.192a.751.751 0 0 1-1.088.791L8 12.347l-3.766 1.98a.75.75 0 0 1-1.088-.79l.72-4.194L.818 6.374a.75.75 0 0 1 .416-1.28l4.21-.611L7.327.668A.75.75 0 0 1 8 .25Z",
          }),
        ),
        React.createElement("span", null, isZh ? "Star 支持" : "Star"),
      ),
      React.createElement(
        "a",
        {
          className: "sw-footer-link",
          href: issueHref,
          target: "_blank",
          rel: "noopener noreferrer",
        },
        React.createElement("span", null, isZh ? "反馈问题" : "Feedback"),
      ),
    ),
  );
}
