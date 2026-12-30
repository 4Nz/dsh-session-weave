import * as React from "react";
import type {
  CleanupBatchDto,
  CleanupDismissalDto,
  CleanupPreviewItemDto,
  CleanupRunResultDto,
  CleanupSettingsDto,
  CleanupStatusPayloadDto,
} from "../shared/rpc-protocol.js";
import { callWeaveRpc, type DshRpcClient } from "./rpc.js";

function shortWs(ws: string): string {
  const parts = ws.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] || ws;
}

function fmtTime(ts: number): string {
  if (!ts) return "";
  try {
    return new Date(ts).toLocaleString([], {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

function ruleLabel(rule: string, isZh: boolean): string {
  const zh: Record<string, string> = {
    emptySession: "空会话",
    shortNoOutput: "极短无产出",
    endedNotification: "已终结通知",
    staleOrphan: "沉睡孤岛",
  };
  const en: Record<string, string> = {
    emptySession: "Empty",
    shortNoOutput: "Short / No Output",
    endedNotification: "Ended Notification",
    staleOrphan: "Stale Orphan",
  };
  return (isZh ? zh[rule] : en[rule]) ?? rule;
}

function sourceLabel(src: CleanupBatchDto["source"], isZh: boolean): string {
  if (src === "auto") return isZh ? "自动巡检" : "Auto";
  if (src === "dry_run_apply") return isZh ? "预览归档" : "From Preview";
  return isZh ? "手动执行" : "Manual";
}

function phaseLabel(phase: CleanupStatusPayloadDto["phase"], isZh: boolean): string {
  if (phase === "scanning") return isZh ? "正在扫描候选会话…" : "Scanning sessions…";
  if (phase === "reviewing") return isZh ? "正在调用辅助模型审核…" : "Reviewing with auxiliary model…";
  if (phase === "archiving") return isZh ? "正在静默归档…" : "Archiving sessions…";
  return isZh ? "空闲" : "Idle";
}

function MiniToggle(props: {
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

export function WeaveCleanupSettingsSection(props: {
  rpc?: DshRpcClient;
  isZh: boolean;
  cleanup: CleanupSettingsDto;
  busy: boolean;
  onUpdateCleanup: (patch: CleanupSettingsDto, successMsg: string) => Promise<boolean>;
  onNotice: (notice: { tone: "info" | "success" | "warning" | "danger"; text: string }) => void;
  onCacheInvalidate?: () => void;
}) {
  const { isZh, cleanup } = props;
  const [status, setStatus] = React.useState<CleanupStatusPayloadDto | null>(null);
  const [batches, setBatches] = React.useState<CleanupBatchDto[]>([]);
  const [dismissals, setDismissals] = React.useState<CleanupDismissalDto[]>([]);
  const [previewRun, setPreviewRun] = React.useState<CleanupRunResultDto | null>(null);
  const [kwDraft, setKwDraft] = React.useState("");
  const [dismissSearch, setDismissSearch] = React.useState("");
  const [localBusy, setLocalBusy] = React.useState<string | null>(null);

  const loadCleanupState = React.useCallback(async () => {
    const [stRes, bRes] = await Promise.all([
      callWeaveRpc<CleanupStatusPayloadDto>(props.rpc, "cleanup_status", {}),
      callWeaveRpc<{ batches: CleanupBatchDto[]; dismissals: CleanupDismissalDto[] }>(
        props.rpc,
        "cleanup_batches",
        { limit: 30 },
      ),
    ]);
    if (stRes.ok && stRes.value) {
      setStatus(stRes.value);
      if (stRes.value.lastRun) {
        setPreviewRun(stRes.value.lastRun);
      }
    }
    if (bRes.ok && bRes.value) {
      setBatches(bRes.value.batches ?? []);
      setDismissals(bRes.value.dismissals ?? []);
    }
  }, [props.rpc]);

  React.useEffect(() => {
    void loadCleanupState();
  }, [loadCleanupState]);

  // 后台运行中时每 900ms 轮询一次状态（离开设置页后再回来自动续显进度）
  React.useEffect(() => {
    if (!status?.running) return;
    const timer = setInterval(() => {
      void loadCleanupState();
    }, 900);
    return () => clearInterval(timer);
  }, [status?.running, loadCleanupState]);

  const anyBusy = props.busy || localBusy !== null || Boolean(status?.running);

  const patchCleanup = (
    mutator: (cur: CleanupSettingsDto) => CleanupSettingsDto,
    msg: string,
  ) => {
    const next = mutator(cleanup);
    void props.onUpdateCleanup(next, msg).then((ok) => {
      if (ok) void loadCleanupState();
    });
  };

  const handleAddKeepKeywords = (raw: string) => {
    const incoming = raw
      .split(/[,，\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (incoming.length === 0) return;
    const merged = [...new Set([...cleanup.keepKeywords, ...incoming])];
    setKwDraft("");
    if (merged.length > cleanup.keepKeywords.length) {
      patchCleanup(
        (cur) => ({ ...cur, keepKeywords: merged }),
        isZh
          ? `已添加 ${merged.length - cleanup.keepKeywords.length} 个保留关键词`
          : `Added ${merged.length - cleanup.keepKeywords.length} keep keyword(s)`,
      );
    }
  };

  const handleRun = async (dryRun: boolean) => {
    if (anyBusy) return;
    setLocalBusy(dryRun ? "dryRun" : "run");
    props.onNotice({
      tone: "info",
      text: dryRun
        ? isZh
          ? "正在执行会话清理试运行预览（不实际归档）…"
          : "Running session cleanup dry-run preview…"
        : isZh
          ? "正在执行一轮会话静默归档…"
          : "Running session cleanup pass…",
    });
    // 启动后立即切为轮询状态以显示进度
    setStatus((prev) =>
      prev
        ? { ...prev, running: true, dryRun, phase: "scanning" }
        : prev,
    );
    try {
      const res = await callWeaveRpc<CleanupRunResultDto>(props.rpc, "cleanup_run", { dryRun });
      if (res.ok && res.value) {
        const r = res.value;
        setPreviewRun(r);
        if (r.failClosedReason) {
          props.onNotice({ tone: "warning", text: r.failClosedReason });
        } else if (dryRun) {
          props.onNotice({
            tone: "success",
            text: isZh
              ? `试运行完成：扫描 ${r.scannedCount} 条，保护 ${r.protectedCount} 条，建议归档 ${r.toArchive.length} 条，保留 ${r.keptByModel.length} 条`
              : `Dry-run done: scanned ${r.scannedCount}, protected ${r.protectedCount}, to archive ${r.toArchive.length}, kept ${r.keptByModel.length}`,
          });
        } else {
          props.onNotice({
            tone: r.failed.length > 0 && r.archivedIds.length === 0 ? "warning" : "success",
            text: isZh
              ? `清理完成：已静默归档 ${r.archivedIds.length} 条${r.failed.length > 0 ? `，跳过/失败 ${r.failed.length} 条` : ""}`
              : `Cleanup done: archived ${r.archivedIds.length}${r.failed.length > 0 ? `, skipped/failed ${r.failed.length}` : ""}`,
          });
          if (r.archivedIds.length > 0) props.onCacheInvalidate?.();
        }
      } else {
        props.onNotice({
          tone: "danger",
          text: res.error?.message ?? (isZh ? "会话清理运行失败" : "Cleanup run failed"),
        });
      }
    } finally {
      setLocalBusy(null);
      await loadCleanupState();
    }
  };

  const handleApplyPreview = async (item: CleanupPreviewItemDto) => {
    if (anyBusy) return;
    setLocalBusy(`apply:${item.sessionId}`);
    try {
      const res = await callWeaveRpc<{ ok: boolean; batchId?: string }>(
        props.rpc,
        "cleanup_action",
        { action: "apply_preview", sessionId: item.sessionId },
      );
      if (res.ok) {
        props.onNotice({
          tone: "success",
          text: isZh ? `已归档会话「${item.title}」` : `Archived "${item.title}"`,
        });
        props.onCacheInvalidate?.();
        await loadCleanupState();
      } else {
        props.onNotice({
          tone: "danger",
          text: res.error?.message ?? (isZh ? "归档失败" : "Archive failed"),
        });
      }
    } finally {
      setLocalBusy(null);
    }
  };

  const handleDismiss = async (sessionId: string, title: string) => {
    if (anyBusy) return;
    setLocalBusy(`dismiss:${sessionId}`);
    try {
      const res = await callWeaveRpc(props.rpc, "cleanup_action", {
        action: "dismiss",
        sessionId,
        titleHint: title,
      });
      if (res.ok) {
        props.onNotice({
          tone: "success",
          text: isZh ? `已将「${title}」加入永久保留白名单` : `Added "${title}" to keep whitelist`,
        });
        await loadCleanupState();
      } else {
        props.onNotice({
          tone: "danger",
          text: res.error?.message ?? (isZh ? "操作失败" : "Action failed"),
        });
      }
    } finally {
      setLocalBusy(null);
    }
  };

  const handleUndismiss = async (d: CleanupDismissalDto) => {
    if (anyBusy) return;
    setLocalBusy(`undismiss:${d.sessionId}`);
    try {
      const res = await callWeaveRpc(props.rpc, "cleanup_action", {
        action: "undismiss",
        sessionId: d.sessionId,
      });
      if (res.ok) {
        props.onNotice({
          tone: "success",
          text: isZh ? `已将「${d.title}」移出永久保留白名单` : `Removed "${d.title}" from keep whitelist`,
        });
        await loadCleanupState();
      }
    } finally {
      setLocalBusy(null);
    }
  };

  const handleRestoreItem = async (
    batchId: string,
    sessionId: string,
    title: string,
    permanentKeep: boolean,
  ) => {
    if (anyBusy) return;
    setLocalBusy(`restore:${sessionId}`);
    try {
      const res = await callWeaveRpc(props.rpc, "cleanup_action", {
        action: "restore_item",
        batchId,
        sessionId,
        permanentKeep,
        titleHint: title,
      });
      if (res.ok) {
        props.onNotice({
          tone: "success",
          text: permanentKeep
            ? isZh
              ? `已还原「${title}」并加入永久保留白名单`
              : `Restored "${title}" and added to keep whitelist`
            : isZh
              ? `已还原会话「${title}」`
              : `Restored "${title}"`,
        });
        props.onCacheInvalidate?.();
        await loadCleanupState();
      } else {
        props.onNotice({
          tone: "danger",
          text: res.error?.message ?? (isZh ? "还原失败" : "Restore failed"),
        });
      }
    } finally {
      setLocalBusy(null);
    }
  };

  const handleRestoreBatch = async (batchId: string) => {
    if (anyBusy) return;
    setLocalBusy(`restoreBatch:${batchId}`);
    try {
      const res = await callWeaveRpc<{ restoredIds: string[]; failed: Array<{ sessionId: string; reason: string }> }>(
        props.rpc,
        "cleanup_action",
        { action: "restore_batch", batchId },
      );
      if (res.ok && res.value) {
        props.onNotice({
          tone: res.value.failed.length > 0 ? "warning" : "success",
          text: isZh
            ? `整批还原完成：已恢复 ${res.value.restoredIds.length} 条${res.value.failed.length > 0 ? `，失败 ${res.value.failed.length} 条` : ""}`
            : `Batch restored: ${res.value.restoredIds.length} session(s)${res.value.failed.length > 0 ? `, ${res.value.failed.length} failed` : ""}`,
        });
        props.onCacheInvalidate?.();
        await loadCleanupState();
      } else {
        props.onNotice({
          tone: "danger",
          text: res.error?.message ?? (isZh ? "整批还原失败" : "Batch restore failed"),
        });
      }
    } finally {
      setLocalBusy(null);
    }
  };

  const filteredDismissals = React.useMemo(() => {
    const q = dismissSearch.trim().toLowerCase();
    if (!q) return dismissals;
    return dismissals.filter(
      (d) =>
        d.title.toLowerCase().includes(q) ||
        d.sessionId.toLowerCase().includes(q) ||
        d.workspaceId.toLowerCase().includes(q),
    );
  }, [dismissals, dismissSearch]);

  const modelStatusLine = status
    ? [
        status.modelAvailable
          ? `${isZh ? "审核模型" : "Review model"}：${status.modelId || (isZh ? "自动辅助模型" : "Auxiliary auto")}`
          : isZh
            ? "审核模型：未检测到宿主模型（仅空会话直归档可用）"
            : "Review model: unavailable",
        status.nextAutoRunAt && cleanup.enabled
          ? `${isZh ? "下次自动巡检" : "Next auto run"}：${fmtTime(status.nextAutoRunAt)}`
          : null,
        !status.canArchive
          ? isZh
            ? "当前宿主不支持归档 API"
            : "Host archive API unavailable"
          : null,
      ]
        .filter(Boolean)
        .join(" · ")
    : "";

  const ruleRows: Array<{
    key: keyof CleanupSettingsDto["rules"];
    title: string;
    desc: string;
    extra?: React.ReactNode;
  }> = [
    {
      key: "emptySession",
      title: isZh ? "空会话 / 无有效回复" : "Empty / no assistant reply",
      desc: isZh
        ? "几乎无事件或无有效助手回复的空对话（受「保护近期天数」兜底）"
        : "Sessions with <=2 events or no assistant reply",
      extra: React.createElement(
        "label",
        { className: "sw-cln-inline-check" },
        React.createElement("input", {
          type: "checkbox",
          checked: cleanup.emptyDirectArchive,
          disabled: anyBusy || !cleanup.rules.emptySession.enabled,
          onChange: (e: React.ChangeEvent<HTMLInputElement>) =>
            patchCleanup(
              (cur) => ({ ...cur, emptyDirectArchive: e.target.checked }),
              e.target.checked
                ? isZh
                  ? "空会话已设为免模型直接静默归档"
                  : "Empty sessions will archive directly without LLM"
                : isZh
                  ? "空会话也将送交辅助模型审核"
                  : "Empty sessions will also go through LLM review",
            ),
        }),
        React.createElement(
          "span",
          null,
          isZh ? "免模型直接归档（省 Token）" : "Direct archive (skip LLM)",
        ),
      ),
    },
    {
      key: "shortNoOutput",
      title: isZh ? "极短无产出对话" : "Short no-output chats",
      desc: isZh
        ? "≤ 2 轮对话、无文件改动、无业务实体 Tag、无摘要结论，送辅助模型审核"
        : "<=2 turns, no files, no tags, no summary decision -> LLM review",
    },
    {
      key: "endedNotification",
      title: isZh ? "已终结通知 / 中继会话" : "Ended notifications / relays",
      desc: isZh
        ? "Conch / 通知模板会话且路由已结束、无人工追问，送辅助模型审核"
        : "Conch/notification sessions whose routes ended with no follow-up -> LLM review",
    },
    {
      key: "staleOrphan",
      title: isZh ? "长期沉睡孤岛" : "Stale orphan sessions",
      desc: isZh
        ? "长期未动、无子分支、无被引用、无人工 Tag、无关键决策结论，送辅助模型审核"
        : "Long-idle isolated sessions with no children, references, or decision -> LLM review",
    },
  ];

  return React.createElement(
    "div",
    { className: "sw-card sw-cln-section" },
    // 标题栏 + 总开关 + 操作按钮
    React.createElement(
      "div",
      { className: "sw-setting-row" },
      React.createElement(
        "div",
        { style: { minWidth: 0, flex: 1 } },
        React.createElement(
          "div",
          { style: { display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" } },
          React.createElement(
            "strong",
            { style: { fontSize: 13.5 } },
            isZh ? "会话清理（自动静默归档）" : "Session Cleanup (Auto Archive)",
          ),
          React.createElement(
            "span",
            { className: "sw-cln-pill" },
            isZh ? "仅归档 · 零物理删除 · 随时可还原" : "Archive only · Reversible",
          ),
        ),
        React.createElement(
          "div",
          { style: { fontSize: 12, color: "var(--sw-muted)", marginTop: 3 } },
          isZh
            ? "三层机制：图谱与关键词白名单保护 → 规则初筛 → 辅助模型审核后静默归档（不删磁盘文件，磁盘临时垃圾请配合 dsh-sweeper）"
            : "3-stage pipeline: graph & keyword whitelist -> rule screening -> auxiliary LLM review -> native archive.",
        ),
      ),
      React.createElement(MiniToggle, {
        label: isZh ? "开启自动静默归档" : "Enable auto silent archive",
        checked: cleanup.enabled,
        disabled: anyBusy,
        onChange: (next) =>
          patchCleanup(
            (cur) => ({ ...cur, enabled: next }),
            next
              ? isZh
                ? "已开启会话自动静默归档"
                : "Auto session archiving enabled"
              : isZh
                ? "已关闭会话自动静默归档（仍可随时试运行或手动执行）"
                : "Auto session archiving disabled",
          ),
      }),
    ),

    // 巡检周期 + 模型状态 + 操作按钮行
    React.createElement(
      "div",
      { className: "sw-cln-toolbar" },
      React.createElement(
        "label",
        { className: "sw-cln-inline-field" },
        React.createElement("span", null, isZh ? "巡检周期" : "Interval"),
        React.createElement(
          "select",
          {
            className: "sw-select",
            "aria-label": isZh ? "自动巡检周期" : "Cleanup interval",
            value: String(cleanup.intervalHours),
            disabled: anyBusy,
            onChange: (e: React.ChangeEvent<HTMLSelectElement>) => {
              const hrs = Number(e.target.value);
              const valid: 6 | 12 | 24 = hrs === 6 ? 6 : hrs === 12 ? 12 : 24;
              patchCleanup(
                (cur) => ({ ...cur, intervalHours: valid }),
                isZh ? `已调整自动巡检周期为每 ${valid} 小时` : `Cleanup interval set to ${valid}h`,
              );
            },
          },
          React.createElement("option", { value: "6" }, isZh ? "每 6 小时" : "Every 6h"),
          React.createElement("option", { value: "12" }, isZh ? "每 12 小时" : "Every 12h"),
          React.createElement("option", { value: "24" }, isZh ? "每 24 小时" : "Every 24h"),
        ),
      ),
      React.createElement(
        "div",
        { style: { display: "flex", gap: 8, marginLeft: "auto", flexWrap: "wrap" } },
        React.createElement(
          "button",
          {
            type: "button",
            className: "sw-btn-cancel",
            disabled: anyBusy,
            onClick: () => void handleRun(true),
          },
          localBusy === "dryRun" || (status?.running && status.dryRun)
            ? isZh
              ? "试运行中…"
              : "Previewing…"
            : isZh
              ? "试运行预览"
              : "Dry-Run Preview",
        ),
        React.createElement(
          "button",
          {
            type: "button",
            className: "sw-btn-primary",
            disabled: anyBusy || status?.canArchive === false,
            onClick: () => void handleRun(false),
          },
          localBusy === "run" || (status?.running && !status.dryRun)
            ? isZh
              ? "执行中…"
              : "Running…"
            : isZh
              ? "立即执行一轮"
              : "Run Now",
        ),
      ),
    ),

    modelStatusLine
      ? React.createElement(
          "div",
          { style: { fontSize: 11.5, color: "var(--sw-muted)" } },
          modelStatusLine,
        )
      : null,

    // 后台进度条（离开页面回来续显）
    status?.running
      ? React.createElement(
          "div",
          { className: "sw-notice", "data-tone": "info" },
          `${phaseLabel(status.phase, isZh)}${status.total > 0 ? ` (${status.done} / ${status.total})` : ""} · ${
            isZh ? "可离开此页面，后台会继续运行" : "Runs in background; safe to leave this page"
          }`,
        )
      : null,

    React.createElement("div", { className: "sw-filter-divider" }),

    // 第一层：受保护白名单配置
    React.createElement(
      "div",
      { className: "sw-cln-block" },
      React.createElement(
        "div",
        { className: "sw-cln-block-title" },
        isZh ? "第一层 · 受保护白名单（一票否决）" : "Stage 1 · Protected Whitelist (Hard Veto)",
      ),
      React.createElement(
        "div",
        { style: { fontSize: 11.5, color: "var(--sw-muted)", lineHeight: 1.5 } },
        isZh
          ? "系统内置自动保护：运行中会话、宿主置顶会话、Opt-Out 隐私工作区、含未归档子分支的父会话、活跃 Conch 路由、被 @session 引用的会话、含人工标签/置顶边的会话。"
          : "Built-in protection: live sessions, pinned sessions, opt-out workspaces, active lineage parents, active Conch routes, @session-referenced sessions, and manually curated sessions.",
      ),
      React.createElement(
        "div",
        { className: "sw-cln-inline-row" },
        React.createElement(
          "label",
          { className: "sw-cln-inline-field" },
          React.createElement("span", null, isZh ? "保护近期更新会话" : "Protect recent sessions"),
          React.createElement("input", {
            type: "number",
            min: 1,
            max: 365,
            className: "sw-cln-num-input",
            "aria-label": isZh ? "保护近期天数" : "Protect recent days",
            value: cleanup.protectRecentDays,
            disabled: anyBusy,
            onChange: (e: React.ChangeEvent<HTMLInputElement>) => {
              const v = Math.max(1, Math.min(365, Math.floor(Number(e.target.value) || 7)));
              patchCleanup(
                (cur) => ({ ...cur, protectRecentDays: v }),
                isZh ? `已更新近期保护窗口为 ${v} 天` : `Recent protection set to ${v} day(s)`,
              );
            },
          }),
          React.createElement("span", null, isZh ? "天内不动" : "days"),
        ),
        React.createElement(
          "label",
          { className: "sw-cln-inline-check" },
          React.createElement("input", {
            type: "checkbox",
            checked: cleanup.matchKeywordsInTitle,
            disabled: anyBusy,
            onChange: (e: React.ChangeEvent<HTMLInputElement>) =>
              patchCleanup(
                (cur) => ({ ...cur, matchKeywordsInTitle: e.target.checked }),
                e.target.checked
                  ? isZh
                    ? "保留关键词将同时匹配标签与会话标题"
                    : "Keep keywords match both tags and titles"
                  : isZh
                    ? "保留关键词已设为仅匹配鲸织标签"
                    : "Keep keywords now match Weave tags only",
              ),
          }),
          React.createElement(
            "span",
            null,
            isZh ? "保留关键词同时匹配会话标题" : "Also match keywords in session title",
          ),
        ),
      ),
      React.createElement(
        "div",
        { style: { display: "flex", flexDirection: "column", gap: 6 } },
        React.createElement(
          "div",
          { style: { fontSize: 12, fontWeight: 500 } },
          isZh
            ? "自定义保留关键词（命中即硬保护，同时作为模型审核主题偏好）"
            : "Custom keep keywords (hard veto + LLM context)",
        ),
        cleanup.keepKeywords.length > 0
          ? React.createElement(
              "div",
              { className: "sw-tags" },
              cleanup.keepKeywords.map((kw) =>
                React.createElement(
                  "span",
                  { key: kw, className: "sw-kw-chip" },
                  React.createElement("span", null, kw),
                  React.createElement(
                    "button",
                    {
                      type: "button",
                      className: "sw-kw-del",
                      disabled: anyBusy,
                      "aria-label": isZh ? `删除保留关键词 ${kw}` : `Remove keep keyword ${kw}`,
                      onClick: () =>
                        patchCleanup(
                          (cur) => ({
                            ...cur,
                            keepKeywords: cur.keepKeywords.filter((x) => x !== kw),
                          }),
                          isZh ? `已移除保留关键词「${kw}」` : `Removed keep keyword "${kw}"`,
                        ),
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
            disabled: anyBusy,
            placeholder: isZh
              ? "输入需永久保护的关键词按回车，逗号可批量添加（如：架构, 复盘, OKR）…"
              : "Add keep keywords (Enter or comma-separated)…",
            onChange: (e: React.ChangeEvent<HTMLInputElement>) => setKwDraft(e.target.value),
            onKeyDown: (e: React.KeyboardEvent<HTMLInputElement>) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing && kwDraft.trim()) {
                e.preventDefault();
                handleAddKeepKeywords(kwDraft);
              }
            },
          }),
          React.createElement(
            "button",
            {
              type: "button",
              className: "sw-btn-sm",
              disabled: anyBusy || !kwDraft.trim(),
              onClick: () => handleAddKeepKeywords(kwDraft),
            },
            isZh ? "添加" : "Add",
          ),
        ),
      ),
    ),

    React.createElement("div", { className: "sw-filter-divider" }),

    // 第二层：4 条独立初筛规则
    React.createElement(
      "div",
      { className: "sw-cln-block" },
      React.createElement(
        "div",
        { className: "sw-cln-block-title" },
        isZh ? "第二层 · 垃圾会话初筛规则" : "Stage 2 · Preliminary Screening Rules",
      ),
      ruleRows.map((row) => {
        const rule = cleanup.rules[row.key];
        return React.createElement(
          "div",
          { key: row.key, className: "sw-cln-rule-row" },
          React.createElement(
            "div",
            { style: { minWidth: 0, flex: 1 } },
            React.createElement("div", { style: { fontSize: 12.5, fontWeight: 500 } }, row.title),
            React.createElement(
              "div",
              { style: { fontSize: 11.5, color: "var(--sw-muted)", marginTop: 2 } },
              row.desc,
            ),
            row.extra ? React.createElement("div", { style: { marginTop: 6 } }, row.extra) : null,
          ),
          React.createElement(
            "div",
            { style: { display: "flex", alignItems: "center", gap: 8, flexShrink: 0 } },
            React.createElement(
              "label",
              { className: "sw-cln-inline-field" },
              React.createElement("span", null, "≥"),
              React.createElement("input", {
                type: "number",
                min: 1,
                max: row.key === "staleOrphan" ? 730 : 365,
                className: "sw-cln-num-input",
                "aria-label": `${row.title} 闲置天数`,
                value: rule.idleDays,
                disabled: anyBusy || !rule.enabled,
                onChange: (e: React.ChangeEvent<HTMLInputElement>) => {
                  const maxD = row.key === "staleOrphan" ? 730 : 365;
                  const v = Math.max(1, Math.min(maxD, Math.floor(Number(e.target.value) || rule.idleDays)));
                  patchCleanup(
                    (cur) => ({
                      ...cur,
                      rules: { ...cur.rules, [row.key]: { ...cur.rules[row.key], idleDays: v } },
                    }),
                    isZh ? `已更新「${row.title}」闲置阈值为 ${v} 天` : `Updated ${row.title} idle threshold to ${v}d`,
                  );
                },
              }),
              React.createElement("span", null, isZh ? "天" : "d"),
            ),
            React.createElement(MiniToggle, {
              label: row.title,
              checked: rule.enabled,
              disabled: anyBusy,
              onChange: (next) =>
                patchCleanup(
                  (cur) => ({
                    ...cur,
                    rules: { ...cur.rules, [row.key]: { ...cur.rules[row.key], enabled: next } },
                  }),
                  next
                    ? isZh
                      ? `已启用规则「${row.title}」`
                      : `Enabled rule: ${row.title}`
                    : isZh
                      ? `已关闭规则「${row.title}」`
                      : `Disabled rule: ${row.title}`,
                ),
            }),
          ),
        );
      }),
    ),

    React.createElement("div", { className: "sw-filter-divider" }),

    // 第三层：辅助模型审核配置
    React.createElement(
      "div",
      { className: "sw-cln-block" },
      React.createElement(
        "div",
        { className: "sw-cln-block-title" },
        isZh ? "第三层 · 辅助模型审核（Fail-Closed）" : "Stage 3 · Auxiliary LLM Review (Fail-Closed)",
      ),
      React.createElement(
        "div",
        { className: "sw-cln-inline-row" },
        React.createElement(
          "label",
          { className: "sw-cln-inline-field" },
          React.createElement("span", null, isZh ? "模型判保留（KEEP）冷却期" : "KEEP review cooldown"),
          React.createElement("input", {
            type: "number",
            min: 1,
            max: 365,
            className: "sw-cln-num-input",
            "aria-label": isZh ? "KEEP 冷却天数" : "KEEP cooldown days",
            value: cleanup.reviewCooldownDays,
            disabled: anyBusy,
            onChange: (e: React.ChangeEvent<HTMLInputElement>) => {
              const v = Math.max(1, Math.min(365, Math.floor(Number(e.target.value) || 14)));
              patchCleanup(
                (cur) => ({ ...cur, reviewCooldownDays: v }),
                isZh ? `已更新 KEEP 冷却期为 ${v} 天` : `KEEP cooldown set to ${v} day(s)`,
              );
            },
          }),
          React.createElement(
            "span",
            null,
            isZh ? "天内会话未更新不重复送审" : "days before re-review if unchanged",
          ),
        ),
      ),
      React.createElement(
        "div",
        { style: { fontSize: 11.5, color: "var(--sw-muted)" } },
        isZh
          ? `仅发送标题、AI 摘要、结论与标签（不发原文长日志），每批 ≤25 条，单轮最多审核 ${cleanup.maxReviewPerRun} 条 / 归档 ${cleanup.maxArchivePerRun} 条；模型异常或不确定时一律保留。`
          : `Sends compact metadata only (no raw transcript), <=25/batch, max ${cleanup.maxReviewPerRun} reviewed / ${cleanup.maxArchivePerRun} archived per run; errors always fail-closed (KEEP).`,
      ),
    ),

    // 试运行预览 / 最近一轮运行结果区
    previewRun
      ? React.createElement(
          "div",
          { className: "sw-cln-preview-box" },
          React.createElement(
            "div",
            { className: "sw-cln-preview-head" },
            React.createElement(
              "strong",
              { style: { fontSize: 12.5 } },
              previewRun.dryRun
                ? isZh
                  ? "试运行预览结果（未实际归档）"
                  : "Dry-Run Preview (No Sessions Archived)"
                : isZh
                  ? "最近一轮清理结果"
                  : "Latest Cleanup Run",
            ),
            React.createElement(
              "span",
              { style: { fontSize: 11.5, color: "var(--sw-muted)" } },
              `${fmtTime(previewRun.finishedAt)} · ${isZh ? "扫描" : "Scanned"} ${previewRun.scannedCount} · ${
                isZh ? "保护" : "Protected"
              } ${previewRun.protectedCount}${
                previewRun.cooldownSkippedCount > 0
                  ? ` · ${isZh ? "冷却跳过" : "Cooldown"} ${previewRun.cooldownSkippedCount}`
                  : ""
              }${
                previewRun.usage.totalTokens > 0
                  ? ` · ${previewRun.usage.totalTokens} tokens${previewRun.modelId ? ` (${previewRun.modelId})` : ""}`
                  : ""
              }`,
            ),
          ),
          previewRun.failClosedReason
            ? React.createElement(
                "div",
                { className: "sw-notice", "data-tone": "warning" },
                previewRun.failClosedReason,
              )
            : null,
          previewRun.error
            ? React.createElement(
                "div",
                { className: "sw-notice", "data-tone": "warning" },
                previewRun.error,
              )
            : null,
          previewRun.toArchive.length === 0 && previewRun.keptByModel.length === 0
            ? React.createElement(
                "div",
                { style: { fontSize: 12, color: "var(--sw-muted)" } },
                isZh
                  ? "当前没有命中初筛规则的待清理会话，会话列表很干净。"
                  : "No sessions matched cleanup rules.",
              )
            : null,
          previewRun.toArchive.length > 0
            ? React.createElement(
                "div",
                { className: "sw-cln-list" },
                React.createElement(
                  "div",
                  { className: "sw-cln-subhead" },
                  isZh
                    ? `拟归档会话（${previewRun.toArchive.length}）`
                    : `Recommended to Archive (${previewRun.toArchive.length})`,
                ),
                previewRun.toArchive.map((item) =>
                  React.createElement(
                    "div",
                    { key: item.sessionId, className: "sw-cln-item" },
                    React.createElement(
                      "div",
                      { style: { minWidth: 0, flex: 1 } },
                      React.createElement(
                        "div",
                        { className: "sw-cln-item-title", title: item.title },
                        item.title,
                      ),
                      React.createElement(
                        "div",
                        { className: "sw-cln-item-meta" },
                        `${shortWs(item.workspaceId)} · ${item.idleDays}${isZh ? " 天未动" : "d idle"} · ${item.matchedRules
                          .map((r) => ruleLabel(r, isZh))
                          .join(" / ")}`,
                      ),
                      React.createElement(
                        "div",
                        { className: "sw-cln-item-reason" },
                        `${item.verdict === "direct" ? (isZh ? "直归档" : "Direct") : "ARCHIVE"}：${item.reason}`,
                      ),
                    ),
                    previewRun.dryRun
                      ? React.createElement(
                          "div",
                          { className: "sw-cln-item-actions" },
                          React.createElement(
                            "button",
                            {
                              type: "button",
                              className: "sw-btn-sm",
                              disabled: anyBusy || status?.canArchive === false,
                              onClick: () => void handleApplyPreview(item),
                            },
                            isZh ? "立即归档" : "Archive Now",
                          ),
                          React.createElement(
                            "button",
                            {
                              type: "button",
                              className: "sw-btn-sm",
                              disabled: anyBusy,
                              onClick: () => void handleDismiss(item.sessionId, item.title),
                            },
                            isZh ? "永久保留" : "Keep Forever",
                          ),
                        )
                      : null,
                  ),
                ),
              )
            : null,
          previewRun.keptByModel.length > 0
            ? React.createElement(
                "details",
                { className: "sw-cln-fold" },
                React.createElement(
                  "summary",
                  null,
                  isZh
                    ? `模型建议保留（${previewRun.keptByModel.length} 条）`
                    : `Kept by Model (${previewRun.keptByModel.length})`,
                ),
                React.createElement(
                  "div",
                  { className: "sw-cln-list", style: { marginTop: 8 } },
                  previewRun.keptByModel.map((item) =>
                    React.createElement(
                      "div",
                      { key: item.sessionId, className: "sw-cln-item" },
                      React.createElement(
                        "div",
                        { style: { minWidth: 0, flex: 1 } },
                        React.createElement(
                          "div",
                          { className: "sw-cln-item-title", title: item.title },
                          item.title,
                        ),
                        React.createElement(
                          "div",
                          { className: "sw-cln-item-meta" },
                          `${shortWs(item.workspaceId)} · ${item.matchedRules
                            .map((r) => ruleLabel(r, isZh))
                            .join(" / ")}${item.fromCooldownCache ? (isZh ? " · 冷却缓存" : " · cached") : ""}`,
                        ),
                        React.createElement(
                          "div",
                          { className: "sw-cln-item-reason" },
                          `KEEP：${item.reason}`,
                        ),
                      ),
                      React.createElement(
                        "div",
                        { className: "sw-cln-item-actions" },
                        React.createElement(
                          "button",
                          {
                            type: "button",
                            className: "sw-btn-sm",
                            disabled: anyBusy,
                            onClick: () => void handleDismiss(item.sessionId, item.title),
                          },
                          isZh ? "永久保留" : "Keep Forever",
                        ),
                      ),
                    ),
                  ),
                ),
              )
            : null,
        )
      : null,

    React.createElement("div", { className: "sw-filter-divider" }),

    // 自动归档记录列表（批次 + 单条还原 / 还原并永久保留 / 整批还原）
    React.createElement(
      "div",
      { className: "sw-cln-block" },
      React.createElement(
        "div",
        { className: "sw-cln-block-title" },
        isZh
          ? `自动归档记录（${batches.length} 批）`
          : `Archive History (${batches.length} batches)`,
      ),
      batches.length === 0
        ? React.createElement(
            "div",
            { style: { fontSize: 12, color: "var(--sw-muted)" } },
            isZh
              ? "暂无归档记录。建议先点「试运行预览」确认规则效果，再开启自动归档。"
              : "No archive history yet. Try Dry-Run Preview first.",
          )
        : React.createElement(
            "div",
            { className: "sw-cln-list" },
            batches.map((batch) => {
              const restorableCount = batch.items.filter((i) => i.status === "applied").length;
              return React.createElement(
                "div",
                { key: batch.id, className: "sw-cln-batch" },
                React.createElement(
                  "div",
                  { className: "sw-cln-batch-head" },
                  React.createElement(
                    "div",
                    { style: { minWidth: 0, flex: 1 } },
                    React.createElement(
                      "span",
                      { style: { fontWeight: 600, fontSize: 12.5 } },
                      `${sourceLabel(batch.source, isZh)} · ${fmtTime(batch.createdAt)}`,
                    ),
                    React.createElement(
                      "span",
                      { style: { marginLeft: 8, fontSize: 11.5, color: "var(--sw-muted)" } },
                      `${isZh ? "已归档" : "Archived"} ${batch.archivedCount}${
                        batch.failedCount > 0
                          ? ` · ${isZh ? "失败" : "Failed"} ${batch.failedCount}`
                          : ""
                      }${
                        batch.totalTokens > 0
                          ? ` · ${batch.totalTokens} tokens${batch.modelId ? ` (${batch.modelId})` : ""}`
                          : ""
                      }`,
                    ),
                  ),
                  restorableCount > 0
                    ? React.createElement(
                        "button",
                        {
                          type: "button",
                          className: "sw-btn-sm",
                          disabled: anyBusy,
                          onClick: () => void handleRestoreBatch(batch.id),
                        },
                        isZh ? `整批还原 (${restorableCount})` : `Restore Batch (${restorableCount})`,
                      )
                    : React.createElement(
                        "span",
                        { className: "sw-cln-status-restored" },
                        isZh ? "已全部还原" : "All Restored",
                      ),
                ),
                React.createElement(
                  "div",
                  { className: "sw-cln-list" },
                  batch.items.map((item) =>
                    React.createElement(
                      "div",
                      { key: `${batch.id}:${item.sessionId}`, className: "sw-cln-item" },
                      React.createElement(
                        "div",
                        { style: { minWidth: 0, flex: 1 } },
                        React.createElement(
                          "div",
                          { className: "sw-cln-item-title", title: item.titleSnapshot },
                          item.titleSnapshot || item.sessionId,
                        ),
                        React.createElement(
                          "div",
                          { className: "sw-cln-item-meta" },
                          `${shortWs(item.workspaceId)}${
                            item.matchedRules.length > 0
                              ? ` · ${item.matchedRules.map((r) => ruleLabel(r, isZh)).join(" / ")}`
                              : ""
                          }`,
                        ),
                        item.modelReason || item.errorDetail
                          ? React.createElement(
                              "div",
                              { className: "sw-cln-item-reason" },
                              item.status === "failed"
                                ? `${isZh ? "跳过" : "Skipped"}：${item.errorDetail}`
                                : item.modelReason,
                            )
                          : null,
                      ),
                      item.status === "applied"
                        ? React.createElement(
                            "div",
                            { className: "sw-cln-item-actions" },
                            React.createElement(
                              "button",
                              {
                                type: "button",
                                className: "sw-btn-sm",
                                disabled: anyBusy,
                                onClick: () =>
                                  void handleRestoreItem(
                                    batch.id,
                                    item.sessionId,
                                    item.titleSnapshot || item.sessionId,
                                    false,
                                  ),
                              },
                              isZh ? "还原" : "Restore",
                            ),
                            React.createElement(
                              "button",
                              {
                                type: "button",
                                className: "sw-btn-sm",
                                disabled: anyBusy,
                                onClick: () =>
                                  void handleRestoreItem(
                                    batch.id,
                                    item.sessionId,
                                    item.titleSnapshot || item.sessionId,
                                    true,
                                  ),
                              },
                              isZh ? "还原并永久保留" : "Restore & Keep",
                            ),
                          )
                        : React.createElement(
                            "span",
                            {
                              className:
                                item.status === "restored"
                                  ? "sw-cln-status-restored"
                                  : "sw-cln-status-failed",
                            },
                            item.status === "restored"
                              ? isZh
                                ? "已还原"
                                : "Restored"
                              : isZh
                                ? "未归档"
                                : "Failed",
                          ),
                    ),
                  ),
                ),
              );
            }),
          ),
    ),

    // 永久保留白名单管理（可折叠 + 搜索）
    React.createElement(
      "details",
      { className: "sw-cln-fold" },
      React.createElement(
        "summary",
        null,
        isZh
          ? `永久保留白名单管理（${dismissals.length} 条）`
          : `Permanent Keep Whitelist (${dismissals.length})`,
      ),
      React.createElement(
        "div",
        { style: { display: "flex", flexDirection: "column", gap: 8, marginTop: 10 } },
        dismissals.length > 0
          ? React.createElement("input", {
              className: "sw-tag-popover-input",
              value: dismissSearch,
              placeholder: isZh ? "搜索白名单会话标题或工作区…" : "Filter whitelisted sessions…",
              onChange: (e: React.ChangeEvent<HTMLInputElement>) => setDismissSearch(e.target.value),
            })
          : null,
        filteredDismissals.length === 0
          ? React.createElement(
              "div",
              { style: { fontSize: 12, color: "var(--sw-muted)" } },
              dismissals.length === 0
                ? isZh
                  ? "暂无手动永久保留会话。可在左侧栏右键会话菜单中一键加入。"
                  : "No whitelisted sessions yet. Right-click any session in the sidebar to add."
                : isZh
                  ? "没有匹配的会话。"
                  : "No matching sessions.",
            )
          : React.createElement(
              "div",
              { className: "sw-cln-list" },
              filteredDismissals.map((d) =>
                React.createElement(
                  "div",
                  { key: d.sessionId, className: "sw-cln-item" },
                  React.createElement(
                    "div",
                    { style: { minWidth: 0, flex: 1 } },
                    React.createElement(
                      "div",
                      { className: "sw-cln-item-title", title: d.title },
                      d.title,
                    ),
                    React.createElement(
                      "div",
                      { className: "sw-cln-item-meta" },
                      `${shortWs(d.workspaceId)}${d.createdAt ? ` · ${fmtTime(d.createdAt)}` : ""}`,
                    ),
                  ),
                  React.createElement(
                    "button",
                    {
                      type: "button",
                      className: "sw-btn-sm",
                      disabled: anyBusy,
                      onClick: () => void handleUndismiss(d),
                    },
                    isZh ? "移除" : "Remove",
                  ),
                ),
              ),
            ),
      ),
    ),
  );
}
