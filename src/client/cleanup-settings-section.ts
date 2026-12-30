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

function fmtShortTime(ts: number, isZh: boolean): string {
  if (!ts) return "";
  try {
    const d = new Date(ts);
    const now = new Date();
    const hm = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    if (
      d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate()
    ) {
      return isZh ? `今天 ${hm}` : `Today ${hm}`;
    }
    return d.toLocaleString([], {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

function phaseText(phase: CleanupStatusPayloadDto["phase"], isZh: boolean): string {
  if (phase === "scanning") return isZh ? "正在检查会话" : "Checking sessions";
  if (phase === "reviewing") return isZh ? "正在分析建议" : "Reviewing suggestions";
  if (phase === "archiving") return isZh ? "正在归档会话" : "Archiving sessions";
  return isZh ? "正在整理" : "Working";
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
  onOpenSession?: (sessionId: string) => void;
  isSessionArchived?: (sessionId: string) => boolean;
  onUpdateCleanup: (patch: CleanupSettingsDto, successMsg: string) => Promise<boolean>;
  onNotice: (notice: { tone: "info" | "success" | "warning" | "danger"; text: string }) => void;
  onCacheInvalidate?: () => void;
}) {
  const { isZh, cleanup } = props;
  const [status, setStatus] = React.useState<CleanupStatusPayloadDto | null>(null);
  const [batches, setBatches] = React.useState<CleanupBatchDto[]>([]);
  const [dismissals, setDismissals] = React.useState<CleanupDismissalDto[]>([]);
  const [latestResult, setLatestResult] = React.useState<CleanupRunResultDto | null>(null);
  const [resultExpanded, setResultExpanded] = React.useState(false);
  const [showAllResults, setShowAllResults] = React.useState(false);
  const [showOlderBatches, setShowOlderBatches] = React.useState(false);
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
        setLatestResult(stRes.value.lastRun);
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
    setKwDraft("");
    if (incoming.length === 0) return;
    const merged = [...new Set([...cleanup.keepKeywords, ...incoming])];
    if (merged.length > cleanup.keepKeywords.length) {
      patchCleanup(
        (cur) => ({ ...cur, keepKeywords: merged }),
        isZh
          ? `已添加 ${merged.length - cleanup.keepKeywords.length} 个保留词`
          : `Added ${merged.length - cleanup.keepKeywords.length} keep keyword(s)`,
      );
    }
  };

  const handleRun = async (dryRun: boolean) => {
    if (anyBusy) return;
    setLocalBusy(dryRun ? "dryRun" : "run");
    setShowAllResults(false);
    setStatus((prev) =>
      prev ? { ...prev, running: true, dryRun, phase: "scanning", done: 0, total: 0 } : prev,
    );
    try {
      const res = await callWeaveRpc<CleanupRunResultDto>(props.rpc, "cleanup_run", { dryRun });
      if (res.ok && res.value) {
        const r = res.value;
        setLatestResult(r);
        setResultExpanded(true);
        if (r.failClosedReason) {
          props.onNotice({ tone: "warning", text: r.failClosedReason });
        } else if (dryRun) {
          props.onNotice({
            tone: "success",
            text:
              r.toArchive.length === 0
                ? isZh
                  ? "没有需要整理的会话"
                  : "No sessions need cleanup"
                : isZh
                  ? `建议归档 ${r.toArchive.length} 条，保留 ${r.keptByModel.length} 条`
                  : `${r.toArchive.length} suggested to archive, ${r.keptByModel.length} kept`,
          });
        } else {
          props.onNotice({
            tone: r.failed.length > 0 && r.archivedIds.length === 0 ? "warning" : "success",
            text: isZh
              ? `已归档 ${r.archivedIds.length} 条会话${r.failed.length > 0 ? `，跳过 ${r.failed.length} 条` : ""}`
              : `Archived ${r.archivedIds.length} session(s)${r.failed.length > 0 ? `, skipped ${r.failed.length}` : ""}`,
          });
          if (r.archivedIds.length > 0) props.onCacheInvalidate?.();
        }
      } else {
        props.onNotice({
          tone: "danger",
          text: res.error?.message ?? (isZh ? "整理失败，请稍后重试" : "Cleanup failed"),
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
      const res = await callWeaveRpc<{ ok: boolean }>(props.rpc, "cleanup_action", {
        action: "apply_preview",
        sessionId: item.sessionId,
      });
      if (res.ok) {
        props.onNotice({
          tone: "success",
          text: isZh ? `已归档「${item.title}」` : `Archived "${item.title}"`,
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
          text: isZh ? `已将「${title}」加入始终保留` : `Added "${title}" to Always Keep`,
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
          text: isZh ? `已移出「${d.title}」` : `Removed "${d.title}"`,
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
              ? `已还原「${title}」并始终保留`
              : `Restored "${title}" and kept permanently`
            : isZh
              ? `已还原「${title}」`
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
            ? `已还原 ${res.value.restoredIds.length} 条会话${res.value.failed.length > 0 ? `，失败 ${res.value.failed.length} 条` : ""}`
            : `Restored ${res.value.restoredIds.length} session(s)${res.value.failed.length > 0 ? `, ${res.value.failed.length} failed` : ""}`,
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

  // 一行简洁状态文本
  const singleStatusLine = React.useMemo(() => {
    if (status?.running) {
      const prog = status.total > 0 ? ` ${status.done} / ${status.total}` : "";
      return `${phaseText(status.phase, isZh)}…${prog}`;
    }
    const latestBatch = batches[0];
    if (latestBatch) {
      return isZh
        ? `上次整理：${fmtShortTime(latestBatch.createdAt, true)} · 归档 ${latestBatch.archivedCount} 条`
        : `Last run: ${fmtShortTime(latestBatch.createdAt, false)} · Archived ${latestBatch.archivedCount}`;
    }
    if (latestResult && latestResult.finishedAt > 0) {
      return latestResult.dryRun
        ? isZh
          ? `上次查看建议：${fmtShortTime(latestResult.finishedAt, true)} · 建议归档 ${latestResult.toArchive.length} 条`
          : `Last preview: ${fmtShortTime(latestResult.finishedAt, false)} · ${latestResult.toArchive.length} suggested`
        : isZh
          ? `上次整理：${fmtShortTime(latestResult.finishedAt, true)} · 归档 ${latestResult.archivedIds.length} 条`
          : `Last run: ${fmtShortTime(latestResult.finishedAt, false)} · Archived ${latestResult.archivedIds.length}`;
    }
    return isZh ? "尚未整理" : "Not run yet";
  }, [status, batches, latestResult, isZh]);

  const progressPct =
    status?.running && status.total > 0
      ? Math.max(8, Math.min(100, Math.round((status.done / status.total) * 100)))
      : 30;

  const combinedPreviewItems = React.useMemo(() => {
    if (!latestResult) return [];
    return [
      ...latestResult.toArchive.map((item) => ({ item, suggestedArchive: true })),
      ...latestResult.keptByModel.map((item) => ({ item, suggestedArchive: false })),
    ];
  }, [latestResult]);

  const visiblePreviewItems = showAllResults
    ? combinedPreviewItems
    : combinedPreviewItems.slice(0, 3);

  const visibleBatches = showOlderBatches ? batches : batches.slice(0, 1);

  return React.createElement(
    "div",
    { className: "sw-cln-root" },

    // 1. 页头总控行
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
            { className: "sw-set-row-title sw-cln-head-title" },
            isZh ? "会话清理" : "Session Cleanup",
          ),
          React.createElement(
            "div",
            { className: "sw-set-row-sub" },
            isZh
              ? "只归档，不删除；随时可以还原。"
              : "Archives only, never deletes; restore anytime.",
          ),
        ),
        React.createElement(
          "div",
          { className: "sw-set-row-ctrl" },
          React.createElement(
            "span",
            { className: "sw-cln-auto-lbl" },
            isZh ? "自动整理" : "Auto-clean",
          ),
          React.createElement(MiniToggle, {
            label: isZh ? "自动整理" : "Auto-clean",
            checked: cleanup.enabled,
            disabled: anyBusy,
            onChange: (next) =>
              patchCleanup(
                (cur) => ({ ...cur, enabled: next }),
                next
                  ? isZh
                    ? "已开启自动整理"
                    : "Auto-clean enabled"
                  : isZh
                    ? "已关闭自动整理"
                    : "Auto-clean disabled",
              ),
          }),
        ),
      ),

      // 2. 主操作区 + 一行状态
      React.createElement(
        "div",
        { className: "sw-cln-action-block" },
        React.createElement(
          "div",
          { className: "sw-cln-action-btns" },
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
                ? "检查中…"
                : "Checking…"
              : isZh
                ? "查看建议"
                : "Preview Suggestions",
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
                ? "整理中…"
                : "Cleaning…"
              : isZh
                ? "立即整理"
                : "Clean Now",
          ),
        ),
        status?.running
          ? React.createElement(
              "div",
              { className: "sw-cln-progress-track", role: "progressbar", "aria-valuenow": progressPct },
              React.createElement("div", {
                className: "sw-cln-progress-fill",
                style: { width: `${progressPct}%` },
              }),
            )
          : null,
        React.createElement("div", { className: "sw-cln-status-line" }, singleStatusLine),
      ),
    ),

    // 3. 「整理对象」分组（4 行极简 Row）
    React.createElement(
      "div",
      { className: "sw-set-group" },
      React.createElement(
        "div",
        { className: "sw-set-group-title" },
        isZh ? "整理对象" : "What to clean",
      ),
      React.createElement(
        "div",
        { className: "sw-set-row" },
        React.createElement(
          "div",
          { className: "sw-set-row-main" },
          React.createElement("div", { className: "sw-set-row-title" }, isZh ? "空会话" : "Empty sessions"),
          React.createElement(
            "div",
            { className: "sw-set-row-sub" },
            isZh ? "没有内容的会话" : "Conversations with no replies",
          ),
        ),
        React.createElement(
          "div",
          { className: "sw-set-row-ctrl" },
          React.createElement(MiniToggle, {
            label: isZh ? "空会话" : "Empty sessions",
            checked: cleanup.rules.emptySession.enabled,
            disabled: anyBusy,
            onChange: (next) =>
              patchCleanup(
                (cur) => ({
                  ...cur,
                  rules: { ...cur.rules, emptySession: { ...cur.rules.emptySession, enabled: next } },
                }),
                next
                  ? isZh
                    ? "已开启「空会话」整理"
                    : "Empty sessions enabled"
                  : isZh
                    ? "已关闭「空会话」整理"
                    : "Empty sessions disabled",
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
            isZh ? "短且没有内容" : "Short without output",
          ),
          React.createElement(
            "div",
            { className: "sw-set-row-sub" },
            isZh ? "几句简单对话且无产出" : "Brief chats with no files or takeaways",
          ),
        ),
        React.createElement(
          "div",
          { className: "sw-set-row-ctrl" },
          React.createElement(MiniToggle, {
            label: isZh ? "短且没有内容" : "Short without output",
            checked: cleanup.rules.shortNoOutput.enabled,
            disabled: anyBusy,
            onChange: (next) =>
              patchCleanup(
                (cur) => ({
                  ...cur,
                  rules: { ...cur.rules, shortNoOutput: { ...cur.rules.shortNoOutput, enabled: next } },
                }),
                next
                  ? isZh
                    ? "已开启「短且没有内容」整理"
                    : "Short chats enabled"
                  : isZh
                    ? "已关闭「短且没有内容」整理"
                    : "Short chats disabled",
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
            isZh ? "长期未使用" : "Inactive for long",
          ),
          React.createElement(
            "div",
            { className: "sw-set-row-sub sw-cln-inline-sub" },
            React.createElement("span", null, isZh ? "超过" : "Older than"),
            React.createElement("input", {
              type: "number",
              min: 1,
              max: 730,
              className: "sw-cln-num-input",
              "aria-label": isZh ? "长期未使用天数" : "Inactive days",
              value: cleanup.rules.staleOrphan.idleDays,
              disabled: anyBusy || !cleanup.rules.staleOrphan.enabled,
              onChange: (e: React.ChangeEvent<HTMLInputElement>) => {
                const v = Math.max(1, Math.min(730, Math.floor(Number(e.target.value) || 30)));
                patchCleanup(
                  (cur) => ({
                    ...cur,
                    rules: { ...cur.rules, staleOrphan: { ...cur.rules.staleOrphan, idleDays: v } },
                  }),
                  isZh ? `长期未使用已设为超过 ${v} 天` : `Inactive threshold set to ${v} days`,
                );
              },
            }),
            React.createElement("span", null, isZh ? "天未更新" : "days"),
          ),
        ),
        React.createElement(
          "div",
          { className: "sw-set-row-ctrl" },
          React.createElement(MiniToggle, {
            label: isZh ? "长期未使用" : "Inactive for long",
            checked: cleanup.rules.staleOrphan.enabled,
            disabled: anyBusy,
            onChange: (next) =>
              patchCleanup(
                (cur) => ({
                  ...cur,
                  rules: { ...cur.rules, staleOrphan: { ...cur.rules.staleOrphan, enabled: next } },
                }),
                next
                  ? isZh
                    ? "已开启「长期未使用」整理"
                    : "Inactive sessions enabled"
                  : isZh
                    ? "已关闭「长期未使用」整理"
                    : "Inactive sessions disabled",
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
            isZh ? "已结束的通知会话" : "Ended notification chats",
          ),
          React.createElement(
            "div",
            { className: "sw-set-row-sub" },
            isZh ? "自动通知或已完成的提醒会话" : "Automated notices or finished alerts",
          ),
        ),
        React.createElement(
          "div",
          { className: "sw-set-row-ctrl" },
          React.createElement(MiniToggle, {
            label: isZh ? "已结束的通知会话" : "Ended notification chats",
            checked: cleanup.rules.endedNotification.enabled,
            disabled: anyBusy,
            onChange: (next) =>
              patchCleanup(
                (cur) => ({
                  ...cur,
                  rules: {
                    ...cur.rules,
                    endedNotification: { ...cur.rules.endedNotification, enabled: next },
                  },
                }),
                next
                  ? isZh
                    ? "已开启「已结束的通知会话」整理"
                    : "Ended notifications enabled"
                  : isZh
                    ? "已关闭「已结束的通知会话」整理"
                    : "Ended notifications disabled",
              ),
          }),
        ),
      ),
    ),

    // 4. 「始终保留」折叠区（统一关键词 + 手动保留会话）
    React.createElement(
      "details",
      { className: "sw-set-fold" },
      React.createElement(
        "summary",
        { className: "sw-set-fold-head" },
        React.createElement("span", null, isZh ? "始终保留" : "Always keep"),
        React.createElement(
          "span",
          { className: "sw-set-fold-meta" },
          React.createElement(
            "span",
            null,
            isZh
              ? `${cleanup.keepKeywords.length} 个关键词 · ${dismissals.length} 个会话`
              : `${cleanup.keepKeywords.length} keywords · ${dismissals.length} sessions`,
          ),
          React.createElement("span", { className: "sw-caret" }, "▾"),
        ),
      ),
      React.createElement(
        "div",
        { className: "sw-set-fold-body" },
        React.createElement(
          "div",
          { className: "sw-set-row-sub" },
          isZh
            ? "正在使用、置顶和近期会话会自动保留。"
            : "Active, pinned, and recent sessions are kept automatically.",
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
                      "aria-label": isZh ? `删除保留词 ${kw}` : `Remove keyword ${kw}`,
                      onClick: () =>
                        patchCleanup(
                          (cur) => ({
                            ...cur,
                            keepKeywords: cur.keepKeywords.filter((x) => x !== kw),
                          }),
                          isZh ? `已移出「${kw}」` : `Removed "${kw}"`,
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
            placeholder: isZh ? "输入标签或标题词，回车添加" : "Type a tag or title word, press Enter",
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
        dismissals.length > 0
          ? React.createElement(
              "div",
              { className: "sw-set-block" },
              dismissals.length > 5
                ? React.createElement("input", {
                    className: "sw-tag-popover-input",
                    value: dismissSearch,
                    placeholder: isZh ? "搜索保留的会话…" : "Filter kept sessions…",
                    onChange: (e: React.ChangeEvent<HTMLInputElement>) =>
                      setDismissSearch(e.target.value),
                  })
                : null,
              React.createElement(
                "div",
                { className: "sw-set-flat-list" },
                filteredDismissals.map((d) =>
                  React.createElement(
                    "div",
                    { key: d.sessionId, className: "sw-set-row sw-set-row-compact" },
                    React.createElement(
                      "div",
                      { className: "sw-set-row-main" },
                      React.createElement("div", { className: "sw-set-row-title", title: d.title }, d.title),
                      d.workspaceId
                        ? React.createElement(
                            "div",
                            { className: "sw-set-row-sub" },
                            shortWs(d.workspaceId),
                          )
                        : null,
                    ),
                    React.createElement(
                      "div",
                      { className: "sw-set-row-ctrl" },
                      props.onOpenSession && !props.isSessionArchived?.(d.sessionId)
                        ? React.createElement(
                            "button",
                            {
                              type: "button",
                              className: "sw-btn-sm sw-btn-open",
                              onClick: () => props.onOpenSession?.(d.sessionId),
                            },
                            isZh ? "打开" : "Open",
                          )
                        : null,
                      React.createElement(
                        "button",
                        {
                          type: "button",
                          className: "sw-btn-sm",
                          disabled: anyBusy,
                          onClick: () => void handleUndismiss(d),
                        },
                        isZh ? "移出" : "Remove",
                      ),
                    ),
                  ),
                ),
              ),
            )
          : null,
      ),
    ),

    // 5. 「最近结果」区域（跑完后自动展开，无结果时一行简洁文案）
    latestResult
      ? React.createElement(
          "details",
          {
            className: "sw-set-fold",
            open: resultExpanded,
            onToggle: (e: React.SyntheticEvent<HTMLDetailsElement>) =>
              setResultExpanded(e.currentTarget.open),
          },
          React.createElement(
            "summary",
            { className: "sw-set-fold-head" },
            React.createElement("span", null, isZh ? "最近结果" : "Latest results"),
            React.createElement(
              "span",
              { className: "sw-set-fold-meta" },
              React.createElement(
                "span",
                null,
                combinedPreviewItems.length === 0
                  ? isZh
                    ? "没有需要整理的会话"
                    : "Nothing to clean"
                  : isZh
                    ? `建议归档 ${latestResult.toArchive.length} 条 · 保留 ${latestResult.keptByModel.length} 条`
                    : `Archive ${latestResult.toArchive.length} · Keep ${latestResult.keptByModel.length}`,
              ),
              React.createElement("span", { className: "sw-caret" }, "▾"),
            ),
          ),
          React.createElement(
            "div",
            { className: "sw-set-fold-body" },
            latestResult.failClosedReason
              ? React.createElement(
                  "div",
                  { className: "sw-notice", "data-tone": "warning" },
                  latestResult.failClosedReason,
                )
              : null,
            latestResult.error
              ? React.createElement(
                  "div",
                  { className: "sw-notice", "data-tone": "warning" },
                  latestResult.error,
                )
              : null,
            combinedPreviewItems.length === 0
              ? React.createElement(
                  "div",
                  { className: "sw-set-row-sub" },
                  isZh ? "没有需要整理的会话" : "No sessions need cleanup.",
                )
              : React.createElement(
                  "div",
                  { className: "sw-set-flat-list" },
                  visiblePreviewItems.map(({ item, suggestedArchive }) =>
                    React.createElement(
                      "div",
                      { key: item.sessionId, className: "sw-set-row sw-set-row-compact" },
                      React.createElement(
                        "div",
                        { className: "sw-set-row-main" },
                        React.createElement(
                          "div",
                          { className: "sw-set-row-title", title: item.title },
                          item.title,
                        ),
                        React.createElement(
                          "div",
                          { className: "sw-set-row-sub", title: item.reason },
                          `${shortWs(item.workspaceId)} · ${item.reason}`,
                        ),
                      ),
                      React.createElement(
                        "div",
                        { className: "sw-set-row-ctrl" },
                        props.onOpenSession &&
                        !props.isSessionArchived?.(item.sessionId) &&
                        (latestResult.dryRun || !latestResult.archivedIds.includes(item.sessionId))
                          ? React.createElement(
                              "button",
                              {
                                type: "button",
                                className: "sw-btn-sm sw-btn-open",
                                onClick: () => props.onOpenSession?.(item.sessionId),
                              },
                              isZh ? "打开" : "Open",
                            )
                          : null,
                        suggestedArchive && latestResult.dryRun
                          ? React.createElement(
                              "button",
                              {
                                type: "button",
                                className: "sw-btn-sm",
                                disabled: anyBusy || status?.canArchive === false,
                                onClick: () => void handleApplyPreview(item),
                              },
                              isZh ? "归档" : "Archive",
                            )
                          : null,
                        React.createElement(
                          "button",
                          {
                            type: "button",
                            className: "sw-btn-sm",
                            disabled: anyBusy,
                            onClick: () => void handleDismiss(item.sessionId, item.title),
                          },
                          isZh ? "保留" : "Keep",
                        ),
                      ),
                    ),
                  ),
                ),
            combinedPreviewItems.length > 3
              ? React.createElement(
                  "button",
                  {
                    type: "button",
                    className: "sw-cln-link-btn",
                    onClick: () => setShowAllResults((v) => !v),
                  },
                  showAllResults
                    ? isZh
                      ? "收起列表"
                      : "Show less"
                    : isZh
                      ? `查看全部（共 ${combinedPreviewItems.length} 条）`
                      : `View all (${combinedPreviewItems.length})`,
                )
              : null,
          ),
        )
      : null,

    // 6. 「归档记录」折叠区
    React.createElement(
      "details",
      { className: "sw-set-fold" },
      React.createElement(
        "summary",
        { className: "sw-set-fold-head" },
        React.createElement("span", null, isZh ? "归档记录" : "Archive history"),
        React.createElement(
          "span",
          { className: "sw-set-fold-meta" },
          React.createElement(
            "span",
            null,
            batches.length === 0
              ? isZh
                ? "暂无记录"
                : "No records"
              : isZh
                ? `最近 ${batches.length} 批`
                : `Last ${batches.length}`,
          ),
          React.createElement("span", { className: "sw-caret" }, "▾"),
        ),
      ),
      React.createElement(
        "div",
        { className: "sw-set-fold-body" },
        batches.length === 0
          ? React.createElement(
              "div",
              { className: "sw-set-row-sub" },
              isZh ? "归档过的会话会记录在这里，随时可以还原。" : "Archived sessions appear here for easy restore.",
            )
          : React.createElement(
              "div",
              { className: "sw-cln-batches-wrap" },
              visibleBatches.map((batch) => {
                const restorableCount = batch.items.filter((i) => i.status === "applied").length;
                return React.createElement(
                  "div",
                  { key: batch.id, className: "sw-cln-batch-flat" },
                  React.createElement(
                    "div",
                    { className: "sw-cln-batch-bar" },
                    React.createElement(
                      "span",
                      { className: "sw-set-row-sub" },
                      `${fmtShortTime(batch.createdAt, isZh)} · ${
                        isZh ? `归档 ${batch.archivedCount} 条` : `Archived ${batch.archivedCount}`
                      }`,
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
                          isZh ? "还原全部" : "Restore all",
                        )
                      : React.createElement(
                          "span",
                          { className: "sw-cln-status-restored" },
                          isZh ? "已全部还原" : "Restored",
                        ),
                  ),
                  React.createElement(
                    "div",
                    { className: "sw-set-flat-list" },
                    batch.items.map((item) =>
                      React.createElement(
                        "div",
                        { key: `${batch.id}:${item.sessionId}`, className: "sw-set-row sw-set-row-compact" },
                        React.createElement(
                          "div",
                          { className: "sw-set-row-main" },
                          React.createElement(
                            "div",
                            { className: "sw-set-row-title", title: item.titleSnapshot },
                            item.titleSnapshot || item.sessionId,
                          ),
                          React.createElement(
                            "div",
                            {
                              className: "sw-set-row-sub",
                              title: item.status === "failed" ? item.errorDetail : item.modelReason,
                            },
                            item.status === "failed"
                              ? item.errorDetail || (isZh ? "已跳过" : "Skipped")
                              : item.modelReason || fmtShortTime(item.updatedAt, isZh),
                          ),
                        ),
                        React.createElement(
                          "div",
                          { className: "sw-set-row-ctrl" },
                          item.status === "applied"
                            ? React.createElement(
                                React.Fragment,
                                null,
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
                                  isZh ? "还原并保留" : "Restore & keep",
                                ),
                              )
                            : React.createElement(
                                React.Fragment,
                                null,
                                props.onOpenSession && !props.isSessionArchived?.(item.sessionId)
                                  ? React.createElement(
                                      "button",
                                      {
                                        type: "button",
                                        className: "sw-btn-sm sw-btn-open",
                                        onClick: () => props.onOpenSession?.(item.sessionId),
                                      },
                                      isZh ? "打开" : "Open",
                                    )
                                  : null,
                                React.createElement(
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
                                      : "Skipped",
                                ),
                              ),
                        ),
                      ),
                    ),
                  ),
                );
              }),
              batches.length > 1
                ? React.createElement(
                    "button",
                    {
                      type: "button",
                      className: "sw-cln-link-btn",
                      onClick: () => setShowOlderBatches((v) => !v),
                    },
                    showOlderBatches
                      ? isZh
                        ? "只看最近一批"
                        : "Show latest only"
                      : isZh
                        ? `查看更早记录（${batches.length - 1} 批）`
                        : `View older (${batches.length - 1})`,
                  )
                : null,
            ),
      ),
    ),

    // 7. 「高级选项」折叠区（默认收起，不暴露内部运维参数）
    React.createElement(
      "details",
      { className: "sw-set-fold" },
      React.createElement(
        "summary",
        { className: "sw-set-fold-head" },
        React.createElement("span", null, isZh ? "高级选项" : "Advanced"),
        React.createElement("span", { className: "sw-caret" }, "▾"),
      ),
      React.createElement(
        "div",
        { className: "sw-set-fold-body" },
        React.createElement(
          "div",
          { className: "sw-set-row" },
          React.createElement(
            "div",
            { className: "sw-set-row-main" },
            React.createElement("div", { className: "sw-set-row-title" }, isZh ? "整理频率" : "Schedule"),
          ),
          React.createElement(
            "div",
            { className: "sw-set-row-ctrl" },
            React.createElement(
              "select",
              {
                className: "sw-select",
                "aria-label": isZh ? "整理频率" : "Schedule",
                value: String(cleanup.intervalHours),
                disabled: anyBusy,
                onChange: (e: React.ChangeEvent<HTMLSelectElement>) => {
                  const hrs = Number(e.target.value);
                  const valid: 6 | 12 | 24 = hrs === 6 ? 6 : hrs === 12 ? 12 : 24;
                  patchCleanup(
                    (cur) => ({ ...cur, intervalHours: valid }),
                    isZh
                      ? `整理频率已设为${valid === 24 ? "每天" : `每 ${valid} 小时`}`
                      : `Schedule updated to every ${valid}h`,
                  );
                },
              },
              React.createElement("option", { value: "24" }, isZh ? "每天" : "Daily"),
              React.createElement("option", { value: "12" }, isZh ? "每 12 小时" : "Every 12 hours"),
              React.createElement("option", { value: "6" }, isZh ? "每 6 小时" : "Every 6 hours"),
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
              isZh ? "近期保护天数" : "Protect recent days",
            ),
          ),
          React.createElement(
            "div",
            { className: "sw-set-row-ctrl" },
            React.createElement("input", {
              type: "number",
              min: 1,
              max: 365,
              className: "sw-cln-num-input",
              "aria-label": isZh ? "近期保护天数" : "Protect recent days",
              value: cleanup.protectRecentDays,
              disabled: anyBusy,
              onChange: (e: React.ChangeEvent<HTMLInputElement>) => {
                const v = Math.max(1, Math.min(365, Math.floor(Number(e.target.value) || 7)));
                patchCleanup(
                  (cur) => ({ ...cur, protectRecentDays: v }),
                  isZh ? `近期保护已设为 ${v} 天` : `Recent protection set to ${v} days`,
                );
              },
            }),
            React.createElement("span", { className: "sw-set-row-sub" }, isZh ? "天" : "days"),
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
              isZh ? "关键词同时匹配会话标题" : "Match keywords in session title",
            ),
          ),
          React.createElement(
            "div",
            { className: "sw-set-row-ctrl" },
            React.createElement(MiniToggle, {
              label: isZh ? "关键词同时匹配会话标题" : "Match keywords in session title",
              checked: cleanup.matchKeywordsInTitle,
              disabled: anyBusy,
              onChange: (next) =>
                patchCleanup(
                  (cur) => ({ ...cur, matchKeywordsInTitle: next }),
                  next
                    ? isZh
                      ? "关键词将同时匹配标签与标题"
                      : "Keywords match tags and titles"
                    : isZh
                      ? "关键词仅匹配标签"
                      : "Keywords match tags only",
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
              isZh ? "空会话跳过模型直接归档" : "Archive empty sessions without AI review",
            ),
          ),
          React.createElement(
            "div",
            { className: "sw-set-row-ctrl" },
            React.createElement(MiniToggle, {
              label: isZh ? "空会话跳过模型直接归档" : "Archive empty sessions without AI review",
              checked: cleanup.emptyDirectArchive,
              disabled: anyBusy,
              onChange: (next) =>
                patchCleanup(
                  (cur) => ({ ...cur, emptyDirectArchive: next }),
                  next
                    ? isZh
                      ? "空会话将直接归档"
                      : "Empty sessions archive directly"
                    : isZh
                      ? "空会话也将由模型确认"
                      : "Empty sessions reviewed by AI",
                ),
            }),
          ),
        ),
        React.createElement(
          "div",
          { className: "sw-set-row-sub", style: { paddingTop: 4 } },
          isZh ? "模型不确定时会保留会话。" : "Sessions are kept whenever the model is unsure.",
        ),
      ),
    ),
  );
}
