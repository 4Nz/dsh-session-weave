import * as React from "react";
import type {
  HealthPayloadDto,
  SettingsPayloadDto,
  WorkspaceViewDto,
} from "../shared/rpc-protocol.js";
import {
  detectChineseLocale,
  detectMacPlatform,
  getBrandNames,
  getPlatformShortcuts,
  type BrandNames,
} from "./platform.js";
import { WeaveCleanupSettingsSection } from "./cleanup-settings-section.js";
import { callWeaveRpc, type DshRpcClient } from "./rpc.js";

type HealthPayload = HealthPayloadDto;
type SettingsPayload = SettingsPayloadDto;
type WorkspaceRow = WorkspaceViewDto;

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

function formatSyncTime(ts: number): string {
  if (!ts) return "";
  try {
    return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  } catch {
    return "";
  }
}

export function WeaveSettingsPanel(props: {
  rpc?: DshRpcClient;
  getBrand?: () => BrandNames;
  onCacheInvalidate?: () => void;
  onSidebarTagsChange?: (show: boolean) => void;
  onHoverSummaryChange?: (show: boolean) => void;
}) {
  const brand = props.getBrand ? props.getBrand() : getBrandNames(detectChineseLocale());
  const [health, setHealth] = React.useState<HealthPayload | null>(null);
  const [settings, setSettings] = React.useState<SettingsPayload | null>(null);
  const [workspaces, setWorkspaces] = React.useState<WorkspaceRow[]>([]);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [pendingAction, setPendingAction] = React.useState<PendingAction>(null);
  const [needsRefreshHint, setNeedsRefreshHint] = React.useState(false);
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
      setLoadError(hRes.error?.message ?? sRes.error?.message ?? "无法连接鲸织（Session Weave）后端服务");
      return;
    }
    if (hRes.ok && hRes.value) setHealth(hRes.value);
    if (sRes.ok && sRes.value) setSettings(sRes.value.settings);
    if (wRes.ok && wRes.value) setWorkspaces(wRes.value.workspaces);
  }, [props.rpc]);

  React.useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const busy = pendingAction !== null;

  const updateSettings = async (
    patch: Partial<SettingsPayload>,
    successMsg: string,
    markRefresh = false,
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
        if (markRefresh) setNeedsRefreshHint(true);
        props.onCacheInvalidate?.();
        setNotice({ tone: "success", text: successMsg });
        await loadAll();
        return true;
      }
      setNotice({ tone: "danger", text: res.error?.message ?? "保存失败" });
      return false;
    } finally {
      setPendingAction(null);
    }
  };

  const handleRebuild = async () => {
    if (busy) return;
    setPendingAction("rebuild");
    setNotice({ tone: "info", text: "正在整理会话索引并同步 Conch 关系…" });
    try {
      const res = await callWeaveRpc<{ replayedCurationOps: number }>(props.rpc, "rebuild", {});
      if (res.ok && res.value) {
        setNeedsRefreshHint(false);
        setNotice({
          tone: "success",
          text:
            res.value.replayedCurationOps > 0
              ? `刷新完成，已保留 ${res.value.replayedCurationOps} 条人工整理记录`
              : "索引刷新完成",
        });
        props.onCacheInvalidate?.();
        await loadAll();
      } else {
        setNotice({ tone: "danger", text: res.error?.message ?? "索引刷新失败" });
      }
    } finally {
      setPendingAction(null);
    }
  };

  const handleSummarizeRecent = async () => {
    if (busy) return;
    setPendingAction("summarize");
    setNotice({ tone: "info", text: "正在调用 DSH 默认模型批量概括最近 15 条会话，请稍候…" });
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
              ? v.reason ?? "最近活跃会话均已有最新 AI 摘要"
              : `AI 概括完成：新增 ${v.summarized} 条${v.skipped > 0 ? `，跳过已缓存 ${v.skipped} 条` : ""}${v.failed > 0 ? `，失败 ${v.failed} 条` : ""}${v.model ? `（${v.model}）` : ""}`,
        });
        props.onCacheInvalidate?.();
        await loadAll();
      } else {
        setNotice({ tone: "danger", text: res.error?.message ?? "批量 AI 概括失败" });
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
        setNotice({ tone: "danger", text: res.error?.message ?? "导出失败" });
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
        setNotice({ tone: "success", text: "已导出带 SHA-256 校验和的鲸织备份 JSON" });
      }
    } catch (err) {
      setNotice({ tone: "danger", text: err instanceof Error ? err.message : "导出失败" });
    } finally {
      setPendingAction(null);
    }
  };

  const conchNotInstalled = Boolean(
    health && (!health.conch || (!health.conch.schemaOk && /not found/i.test(health.conch.detail ?? ""))),
  );
  const conchStatusText = !settings?.enableConchSync
    ? "Conch 协同：已关闭"
    : conchNotInstalled
      ? "Conch 协同：未安装（可选）"
      : !health?.conch
        ? "Conch 协同：尚未同步"
        : health.conch.schemaOk
          ? `Conch 协同：上次同步 ${formatSyncTime(health.conch.lastSyncedAt)}`
          : `Conch 协同：仅本地模式（${health.conch.detail}）`;

  const llmProgress =
    health?.llm?.eligibleSessions && health.llm.eligibleSessions > 0
      ? `${health.llm.cachedSummaries}/${health.llm.eligibleSessions} 条`
      : `${health?.llm?.cachedSummaries ?? 0} 条`;
  const llmStatusText = health?.llm?.available
    ? `AI 摘要：可用${health.llm.model ? `（${health.llm.model}）` : ""} · 已梳理 ${llmProgress}`
    : `AI 摘要：未检测到宿主模型 · 已梳理 ${llmProgress}`;

  const shortcuts = getPlatformShortcuts(detectMacPlatform());
  const shortcutLabel = shortcuts.openOverlay;

  return React.createElement(
    "div",
    { className: "sw-settings" },
    // 页头
    React.createElement(
      "div",
      { className: "sw-setting-row" },
      React.createElement(
        "div",
        null,
        React.createElement(
          "div",
          { style: { display: "flex", alignItems: "center", gap: 8 } },
          React.createElement("h2", { style: { margin: 0, fontSize: 18, lineHeight: "26px" } }, brand.fullName),
          React.createElement("kbd", { className: "sw-kbd" }, shortcutLabel),
        ),
        React.createElement(
          "p",
          { style: { margin: "4px 0 0", color: "var(--sw-muted)", fontSize: 12.5 } },
          `跨会话脉络编织与上下文引用（不覆盖原生 ${shortcuts.nativeSearch}）`,
        ),
        React.createElement(
          "div",
          { className: "sw-footer-actions", style: { marginTop: 8 } },
          React.createElement(
            "a",
            {
              className: "sw-footer-link sw-footer-star",
              href: "https://github.com/4Nz/dsh-session-weave",
              target: "_blank",
              rel: "noopener noreferrer",
              title: brand.isZh ? "在 GitHub 上为项目点 Star 支持" : "Star this project on GitHub",
            },
            React.createElement(
              "svg",
              {
                width: 12,
                height: 12,
                viewBox: "0 0 16 16",
                fill: "currentColor",
                "aria-hidden": "true",
              },
              React.createElement("path", {
                d: "M8 .25a.75.75 0 0 1 .673.418l1.882 3.815 4.21.612a.75.75 0 0 1 .416 1.279l-3.046 2.97.719 4.192a.751.751 0 0 1-1.088.791L8 12.347l-3.766 1.98a.75.75 0 0 1-1.088-.79l.72-4.194L.818 6.374a.75.75 0 0 1 .416-1.28l4.21-.611L7.327.668A.75.75 0 0 1 8 .25Z",
              }),
            ),
            React.createElement("span", null, brand.isZh ? "Star 收藏" : "Star"),
          ),
          React.createElement(
            "a",
            {
              className: "sw-footer-link",
              href: (() => {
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
              })(),
              target: "_blank",
              rel: "noopener noreferrer",
              title: brand.isZh ? "前往 GitHub 提交 Bug 反馈或功能建议" : "Open a GitHub issue for bugs or feature requests",
            },
            React.createElement(
              "svg",
              {
                width: 12,
                height: 12,
                viewBox: "0 0 16 16",
                fill: "currentColor",
                "aria-hidden": "true",
              },
              React.createElement("path", {
                d: "M8 9.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Z",
              }),
              React.createElement("path", {
                d: "M8 0a8 8 0 1 1 0 16A8 8 0 0 1 8 0ZM1.5 8a6.5 6.5 0 1 0 13 0 6.5 6.5 0 0 0-13 0Z",
              }),
            ),
            React.createElement("span", null, brand.isZh ? "反馈 Issue" : "Report Issue"),
          ),
        ),
      ),
      React.createElement(
        "div",
        { style: { display: "flex", gap: 8, flexShrink: 0 } },
        React.createElement(
          "button",
          {
            type: "button",
            className: "sw-btn-cancel",
            disabled: busy,
            onClick: () => void handleSummarizeRecent(),
          },
          pendingAction === "summarize" ? "AI 概括中…" : "AI 概括最近 15 条",
        ),
        React.createElement(
          "button",
          {
            type: "button",
            className: "sw-btn-cancel",
            disabled: busy,
            onClick: () => void handleRebuild(),
          },
          pendingAction === "rebuild" ? "刷新中…" : needsRefreshHint ? "刷新索引（待生效）" : "刷新索引",
        ),
      ),
    ),
    loadError
      ? React.createElement(
          "div",
          { className: "sw-notice", "data-tone": "danger", style: { display: "flex", justifyContent: "space-between", alignItems: "center" } },
          React.createElement("span", null, loadError),
          React.createElement(
            "button",
            { type: "button", className: "sw-btn-sm", onClick: () => void loadAll() },
            "重试",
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
    // 1. 索引概览（中性等宽数字，无杂色竞争）
    health
      ? React.createElement(
          "div",
          { className: "sw-card" },
          React.createElement(
            "div",
            { className: "sw-stats-row" },
            React.createElement(
              "div",
              null,
              React.createElement("div", { className: "sw-stat-val" }, health.stats.activeSessions),
              React.createElement("div", { className: "sw-stat-lbl" }, "已索引会话"),
            ),
            React.createElement(
              "div",
              null,
              React.createElement("div", { className: "sw-stat-val" }, health.stats.entities),
              React.createElement("div", { className: "sw-stat-lbl" }, "精选业务实体"),
            ),
            React.createElement(
              "div",
              null,
              React.createElement("div", { className: "sw-stat-val" }, health.stats.externalSessions),
              React.createElement("div", { className: "sw-stat-lbl" }, "跨 Agent 协同"),
            ),
            React.createElement(
              "div",
              null,
              React.createElement("div", { className: "sw-stat-val" }, health.stats.edges),
              React.createElement("div", { className: "sw-stat-lbl" }, "关系连线"),
            ),
          ),
          React.createElement(
            "div",
            { style: { fontSize: 12, color: "var(--sw-muted)", paddingTop: 4, borderTop: "1px solid var(--sw-line)" } },
            `${conchStatusText} · ${llmStatusText}`,
          ),
        )
      : null,
    // 2. 常用设置
    settings
      ? React.createElement(
          "div",
          { className: "sw-card" },
          React.createElement("strong", { style: { fontSize: 13 } }, "常用设置"),
          React.createElement(
            "div",
            { className: "sw-setting-row" },
            React.createElement(
              "div",
              null,
              React.createElement("div", { style: { fontWeight: 500 } }, "侧栏会话下方显示实体标签（1–3 个）"),
              React.createElement(
                "div",
                { style: { fontSize: 12, color: "var(--sw-muted)", marginTop: 2 } },
                "在左侧会话标题下方展示核心标签与协同 Agent，点击可快速筛选全局织网（也可在侧栏「工作区」视图选项中快速开关）",
              ),
            ),
            React.createElement(ToggleSwitch, {
              label: "侧栏会话下方显示实体标签",
              checked: settings.showSidebarTags,
              disabled: busy,
              onChange: (next) =>
                void updateSettings(
                  { showSidebarTags: next },
                  next ? "已开启侧栏会话标签显示" : "已隐藏侧栏会话标签",
                  false,
                ),
            }),
          ),
          React.createElement("div", { className: "sw-filter-divider" }),
          React.createElement(
            "div",
            { className: "sw-setting-row" },
            React.createElement(
              "div",
              null,
              React.createElement("div", { style: { fontWeight: 500 } }, "悬停会话卡片显示 AI 摘要"),
              React.createElement(
                "div",
                { style: { fontSize: 12, color: "var(--sw-muted)", marginTop: 2 } },
                "鼠标悬停左侧会话时展示最近几轮 AI 概括与关联标签（也可在侧栏「工作区」视图选项中快速开关）",
              ),
            ),
            React.createElement(ToggleSwitch, {
              label: "悬停会话卡片显示 AI 摘要",
              checked: settings.showHoverSummary ?? true,
              disabled: busy,
              onChange: (next) =>
                void updateSettings(
                  { showHoverSummary: next },
                  next ? "已开启悬停 AI 摘要显示" : "已隐藏悬停 AI 摘要",
                  false,
                ),
            }),
          ),
          React.createElement("div", { className: "sw-filter-divider" }),
          React.createElement(
            "div",
            { style: { display: "flex", flexDirection: "column", gap: 10 } },
            React.createElement(
              "div",
              { className: "sw-setting-row" },
              React.createElement(
                "div",
                null,
                React.createElement("div", { style: { fontWeight: 500 } }, "会话空闲自动概括 & 定时补漏（LLM）"),
                React.createElement(
                  "div",
                  { style: { fontSize: 12, color: "var(--sw-muted)", marginTop: 2 } },
                  "会话聊完安静后自动概括最近几轮问答，并在全局空闲时按周期温和补齐历史未梳理会话",
                ),
              ),
              React.createElement(ToggleSwitch, {
                label: "会话空闲自动概括与定时补漏",
                checked: settings.enableLlmSummary,
                disabled: busy,
                onChange: (next) =>
                  void updateSettings(
                    { enableLlmSummary: next },
                    next ? "已开启空闲自动概括与定时补漏" : "已关闭自动概括（仍可手动点击 AI 概括）",
                    false,
                  ),
              }),
            ),
            React.createElement(
              "div",
              {
                style: {
                  display: "flex",
                  flexWrap: "wrap",
                  alignItems: "center",
                  gap: 8,
                  opacity: settings.enableLlmSummary ? 1 : 0.55,
                },
              },
              React.createElement(
                "label",
                { style: { display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, color: "var(--sw-muted)" } },
                "概括范围",
                React.createElement(
                  "select",
                  {
                    className: "sw-select",
                    "aria-label": "概括最近对话轮数",
                    value: String(settings.llmSummaryTurns ?? 5),
                    disabled: busy,
                    onChange: (e: React.ChangeEvent<HTMLSelectElement>) => {
                      const turns = Number(e.target.value);
                      void updateSettings(
                        { llmSummaryTurns: turns },
                        `已调整 LLM 摘要窗口为最近 ${turns} 轮完整问答`,
                        false,
                      );
                    },
                  },
                  React.createElement("option", { value: "3" }, "最近 3 轮"),
                  React.createElement("option", { value: "5" }, "最近 5 轮"),
                  React.createElement("option", { value: "8" }, "最近 8 轮"),
                ),
              ),
              React.createElement(
                "label",
                { style: { display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, color: "var(--sw-muted)" } },
                "空闲触发",
                React.createElement(
                  "select",
                  {
                    className: "sw-select",
                    "aria-label": "会话空闲多久后触发概括",
                    value: String(settings.llmIdleDelaySec ?? 180),
                    disabled: busy || !settings.enableLlmSummary,
                    onChange: (e: React.ChangeEvent<HTMLSelectElement>) => {
                      const sec = Number(e.target.value);
                      void updateSettings(
                        { llmIdleDelaySec: sec },
                        `已设置会话空闲 ${Math.round(sec / 60)} 分钟后自动概括`,
                        false,
                      );
                    },
                  },
                  React.createElement("option", { value: "60" }, "空闲 1 分钟"),
                  React.createElement("option", { value: "180" }, "空闲 3 分钟"),
                  React.createElement("option", { value: "300" }, "空闲 5 分钟"),
                ),
              ),
              React.createElement(
                "label",
                { style: { display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, color: "var(--sw-muted)" } },
                "定时补漏",
                React.createElement(
                  "select",
                  {
                    className: "sw-select",
                    "aria-label": "后台定时补漏间隔",
                    value: String(settings.llmSweepIntervalMin ?? 15),
                    disabled: busy || !settings.enableLlmSummary,
                    onChange: (e: React.ChangeEvent<HTMLSelectElement>) => {
                      const min = Number(e.target.value);
                      void updateSettings(
                        { llmSweepIntervalMin: min },
                        min === 0 ? "已关闭后台定时补漏（仅空闲触发或手动概括）" : `已设置每 ${min} 分钟空闲补漏 3 条历史会话`,
                        false,
                      );
                    },
                  },
                  React.createElement("option", { value: "15" }, "每 15 分钟 (3条)"),
                  React.createElement("option", { value: "30" }, "每 30 分钟 (3条)"),
                  React.createElement("option", { value: "60" }, "每 60 分钟 (3条)"),
                  React.createElement("option", { value: "0" }, "关闭定时补漏"),
                ),
              ),
            ),
          ),
          React.createElement("div", { className: "sw-filter-divider" }),
          React.createElement(
            "div",
            { className: "sw-setting-row" },
            React.createElement(
              "div",
              null,
              React.createElement("div", { style: { fontWeight: 500 } }, "关联跨 Agent 协同会话（Conch）"),
              React.createElement(
                "div",
                { style: { fontSize: 12, color: "var(--sw-muted)", marginTop: 2 } },
                conchNotInstalled
                  ? "未检测到 Conch 插件，不影响其他功能；如需关联 Claude、Codex、Antigravity、豆包，可在插件页搜索安装 @nz_in_dva/dsh-conch"
                  : "只读同步 Claude、Codex、Antigravity、豆包 的协同路由元数据",
              ),
            ),
            React.createElement(ToggleSwitch, {
              label: "关联跨 Agent 协同会话",
              checked: settings.enableConchSync,
              disabled: busy,
              onChange: (next) =>
                void updateSettings(
                  { enableConchSync: next },
                  next ? "已开启跨 Agent 协同关联并完成同步" : "已关闭跨 Agent 协同关联并清理展示",
                  false,
                ),
            }),
          ),
        )
      : null,
    // 2b. 会话清理（自动静默归档）
    settings?.cleanup
      ? React.createElement(WeaveCleanupSettingsSection, {
          rpc: props.rpc,
          isZh: brand.isZh,
          cleanup: settings.cleanup,
          busy,
          onUpdateCleanup: (nextCleanup, successMsg) =>
            updateSettings({ cleanup: nextCleanup }, successMsg, false),
          onNotice: (n) => setNotice(n),
          onCacheInvalidate: props.onCacheInvalidate,
        })
      : null,
    // 3. 高级设置（默认折叠）
    settings
      ? React.createElement(
          "details",
          { className: "sw-details" },
          React.createElement(
            "summary",
            null,
            React.createElement(
              "span",
              null,
              `高级设置（自定义关键词${settings.customKeywords.length > 0 ? ` ${settings.customKeywords.length}` : ""} · 跳数与引用 · 隐私排除${settings.optOutWorkspaces.length > 0 ? ` ${settings.optOutWorkspaces.length}` : ""} · 备份导出）`,
            ),
            React.createElement("span", { className: "sw-caret" }, "▾"),
          ),
          React.createElement(
            "div",
            { style: { display: "flex", flexDirection: "column", gap: 16, marginTop: 14 } },
            // 3a. 自定义关键词
            React.createElement(
              "div",
              { style: { display: "flex", flexDirection: "column", gap: 8 } },
              React.createElement("div", { style: { fontWeight: 500, fontSize: 12.5 } }, "自定义关键词（立即生效）"),
              React.createElement(
                "div",
                { style: { fontSize: 12, color: "var(--sw-muted)" } },
                "命中关键词的会话会自动打标，并固定展示在织网筛选栏的「自定义标签」行中。",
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
                            title: `删除关键词「${kw}」`,
                            "aria-label": `删除关键词 ${kw}`,
                            onClick: () => {
                              const nextKws = settings.customKeywords.filter((x) => x !== kw);
                              void updateSettings(
                                { customKeywords: nextKws },
                                `已移除自定义关键词「${kw}」并更新索引`,
                                false,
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
                  placeholder: "输入业务关键词按回车，逗号可批量添加…",
                  onChange: (e: React.ChangeEvent<HTMLInputElement>) => setKwDraft(e.target.value),
                  onKeyDown: (e: React.KeyboardEvent<HTMLInputElement>) => {
                    if (e.key === "Enter" && !e.nativeEvent.isComposing && kwDraft.trim()) {
                      e.preventDefault();
                      const incoming = kwDraft
                        .split(/[,，\n]+/)
                        .map((s) => s.trim())
                        .filter(Boolean);
                      const merged = [...new Set([...settings.customKeywords, ...incoming])];
                      if (merged.length > settings.customKeywords.length) {
                        setKwDraft("");
                        void updateSettings(
                          { customKeywords: merged },
                          `已添加 ${merged.length - settings.customKeywords.length} 个自定义关键词并自动重提`,
                          false,
                        );
                      } else {
                        setKwDraft("");
                      }
                    }
                  },
                }),
                React.createElement(
                  "button",
                  {
                    type: "button",
                    className: "sw-btn-sm",
                    disabled: busy || !kwDraft.trim(),
                    onClick: () => {
                      const incoming = kwDraft
                        .split(/[,，\n]+/)
                        .map((s) => s.trim())
                        .filter(Boolean);
                      const merged = [...new Set([...settings.customKeywords, ...incoming])];
                      setKwDraft("");
                      if (merged.length > settings.customKeywords.length) {
                        void updateSettings(
                          { customKeywords: merged },
                          `已添加 ${merged.length - settings.customKeywords.length} 个自定义关键词并自动重提`,
                          false,
                        );
                      }
                    },
                  },
                  "添加",
                ),
              ),
            ),
            React.createElement("div", { className: "sw-filter-divider" }),
            // 3b. 默认跳数与引用上限覆盖
            React.createElement(
              "div",
              { style: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: 14 } },
              React.createElement(
                "label",
                { style: { display: "inline-flex", alignItems: "center", gap: 8, fontSize: 12.5 } },
                React.createElement("span", { style: { fontWeight: 500 } }, "单点图谱默认跳数"),
                React.createElement(
                  "select",
                  {
                    className: "sw-select",
                    "aria-label": "单点图谱默认跳数",
                    value: String(settings.defaultMaxHops ?? 1),
                    disabled: busy,
                    onChange: (e: React.ChangeEvent<HTMLSelectElement>) => {
                      const hops = Number(e.target.value) === 2 ? 2 : 1;
                      void updateSettings(
                        { defaultMaxHops: hops },
                        `已设置单点图谱默认展开 ${hops} 跳关系`,
                        false,
                      );
                    },
                  },
                  React.createElement("option", { value: "1" }, "1 跳（更聚焦）"),
                  React.createElement("option", { value: "2" }, "2 跳（更广）"),
                ),
              ),
              React.createElement(
                "label",
                { style: { display: "inline-flex", alignItems: "center", gap: 8, fontSize: 12.5 } },
                React.createElement("span", { style: { fontWeight: 500 } }, "@session 引用上限"),
                React.createElement(
                  "select",
                  {
                    className: "sw-select",
                    "aria-label": "引用上限覆盖",
                    value: settings.maxReferencesOverride === null ? "auto" : String(settings.maxReferencesOverride),
                    disabled: busy,
                    onChange: (e: React.ChangeEvent<HTMLSelectElement>) => {
                      const raw = e.target.value;
                      const override = raw === "auto" ? null : Number(raw);
                      void updateSettings(
                        { maxReferencesOverride: override },
                        override === null
                          ? "已恢复跟随宿主默认引用上限"
                          : `已覆盖单轮 @session 引用上限为 ${override} 条`,
                        false,
                      );
                    },
                  },
                  React.createElement("option", { value: "auto" }, "跟随宿主（默认 3 条）"),
                  React.createElement("option", { value: "3" }, "最多 3 条"),
                  React.createElement("option", { value: "5" }, "最多 5 条"),
                  React.createElement("option", { value: "8" }, "最多 8 条"),
                  React.createElement("option", { value: "10" }, "最多 10 条"),
                  React.createElement("option", { value: "20" }, "最多 20 条"),
                ),
              ),
            ),
            React.createElement("div", { className: "sw-filter-divider" }),
            workspaces.length > 0
              ? React.createElement(
                  "div",
                  { style: { display: "flex", flexDirection: "column", gap: 8 } },
                  React.createElement("div", { style: { fontWeight: 500, fontSize: 12.5 } }, "隐私工作区排除"),
                  React.createElement(
                    "div",
                    { style: { fontSize: 12, color: "var(--sw-muted)" } },
                    "开启排除将立即清除该工作区的派生索引，不删除 DSH 原始会话；取消排除后需点击「刷新索引」重新回填。",
                  ),
                  workspaces.map((w) => {
                    const isOptOut = settings.optOutWorkspaces.includes(w.workspaceId);
                    return React.createElement(
                      "div",
                      {
                        key: w.workspaceId,
                        className: "sw-setting-row",
                        style: {
                          padding: "6px 10px",
                          borderRadius: 6,
                          background: "var(--sw-raised)",
                          minHeight: 38,
                        },
                      },
                      React.createElement(
                        "div",
                        { style: { minWidth: 0, flex: 1 } },
                        React.createElement(
                          "div",
                          { style: { fontSize: 12.5, fontWeight: 500 } },
                          `${w.displayName || shortWorkspaceName(w.workspaceId)}（${w.sessionCount}）`,
                        ),
                        React.createElement(
                          "div",
                          {
                            className: "sw-mono",
                            style: {
                              fontSize: 11,
                              color: "var(--sw-muted)",
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap",
                            },
                            title: w.workspaceId,
                          },
                          w.workspaceId,
                        ),
                      ),
                      React.createElement(ToggleSwitch, {
                        label: `排除工作区 ${w.displayName || shortWorkspaceName(w.workspaceId)}`,
                        checked: isOptOut,
                        disabled: busy,
                        onChange: (next) => {
                          if (
                            next &&
                            typeof window !== "undefined" &&
                            typeof window.confirm === "function" &&
                            !window.confirm(
                              `确认排除工作区「${shortWorkspaceName(w.workspaceId)}」？\n将立即清理此工作区的派生索引，不会删除 DSH 原始会话。`,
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
                              ? `已排除并清理工作区：${shortWorkspaceName(w.workspaceId)}`
                              : `已恢复工作区：${shortWorkspaceName(w.workspaceId)}（点击「刷新索引」重新索引）`,
                            !next,
                          );
                        },
                      }),
                    );
                  }),
                )
              : null,
            React.createElement(
              "div",
              { style: { display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 } },
              React.createElement(
                "span",
                { style: { fontSize: 11.5, color: "var(--sw-muted)" } },
                health ? `引擎：${health.backend.displayName} · 整理日志 ${health.stats.curationOps} 条` : "",
              ),
              React.createElement(
                "button",
                {
                  type: "button",
                  className: "sw-btn-cancel",
                  disabled: busy,
                  onClick: () => void handleExportSnapshot(),
                },
                pendingAction === "export" ? "导出中…" : "导出鲸织备份 JSON",
              ),
            ),
          ),
        )
      : null,
  );
}
