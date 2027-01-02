import * as React from "react";
import { createPortal } from "react-dom";
import {
  callWeaveRpc,
  createComposerBridge,
  createComposerRefsStore,
  createHoverMetaCache,
  type ComposerBridge,
  type ComposerRefsStore,
  type DshRpcClient,
  type InputActionsLike,
} from "./client/rpc.js";
import {
  computeWorkspaceRunningSessions,
  findClosestComposerCard,
  findClosestSessionRow,
  findClosestWorkspaceRow,
  findSessionRowById,
  findViewOptionsMenuViewport,
  findWorkspaceHoverContent,
  findWorkspaceRows,
  isSessionArchivedInHost,
  openSessionSafely,
  resolveActiveSessionId,
  type HostSessionStatusLike,
  type HostSessionsSnapshotLike,
  type HostWorkspacesSnapshotLike,
  type WorkspaceHoverCardMatch,
  type WorkspaceRowMatch,
  type WorkspaceRunningSummary,
} from "./client/host-dom-adapter.js";
import {
  detectChineseLocale,
  detectMacPlatform,
  getBrandNames,
  getPlatformShortcuts,
  type BrandNames,
} from "./client/platform.js";
import { ensureWeaveStyles } from "./client/styles.js";
import { installHostThemeSync } from "./client/theme.js";
import {
  createOverlayController,
  WeaveOverlayModal,
  type OverlayController,
} from "./client/overlay-modal.js";
import { WeaveSettingsPanel } from "./client/settings-panel.js";

export const inject = ["slots", "connection", "uiWorkspace", "sessions", "layout"];

interface ObservableLike<T> {
  getSnapshot(): T;
  subscribe(listener: () => void): () => void;
}

interface DshLocaleServiceLike {
  register?(namespace: string, dictionaries: Record<string, Record<string, string>>): (() => void) | void;
  bind?(namespace: string): (key: string) => string;
}

interface DshCommandUiServiceLike {
  register?(contribution: {
    name: string;
    label?(): string;
    description?(): string;
    icon?: React.ComponentType<{ size?: number; className?: string }>;
    available(session?: { sessionId?: string }): boolean;
    ui: {
      kind: "action";
      run(session?: { sessionId?: string }): void;
    };
  }): (() => void) | void;
}

interface ClientContextLike {
  slots: {
    inject(slotName: string, callback: () => () => void): () => void;
    register(
      options: {
        name: string;
        id?: string;
        key?: string;
        order?: number;
        label?: (() => string) | string;
        icon?: string;
        locale?: string;
        inject?: (sessionId?: string) => Record<string, unknown>;
      },
      component: React.ComponentType<any>,
    ): () => void;
  };
  connection?: { rpc?: DshRpcClient };
  locale?: DshLocaleServiceLike;
  commandUi?: DshCommandUiServiceLike;
  uiWorkspace?: { openSession?(sessionId: string): void };
  sessions?: {
    list?: ObservableLike<HostSessionsSnapshotLike>;
  };
  layout?: {
    panelInfo?: ObservableLike<{ activePanelId: string | null }>;
  };
  get?(name: string): unknown;
  on?(event: string, listener: (...args: unknown[]) => void): () => void;
  inject?(services: string[], callback: (scope: ClientContextLike) => void): void;
  effect?(cb: () => void | (() => void)): void;
}

function GraphIconSvg(props: { size?: number }) {
  const s = props.size ?? 14;
  return React.createElement(
    "svg",
    {
      viewBox: "0 0 24 24",
      width: s,
      height: s,
      fill: "none",
      "aria-hidden": true,
    },
    // 鲸鱼气孔喷出的扇形蛛网
    React.createElement("path", {
      d: "M9.8 11.2 V2.8 M9.8 11.2 L4.5 4.8 M9.8 11.2 L15.3 4.8",
      stroke: "currentColor",
      strokeWidth: 1.35,
      strokeLinecap: "round",
    }),
    React.createElement("path", {
      d: "M4.5 4.8 Q7.3 5.8 9.8 2.8 Q12.5 5.8 15.3 4.8",
      stroke: "currentColor",
      strokeWidth: 1.35,
      strokeLinecap: "round",
      strokeLinejoin: "round",
    }),
    React.createElement("path", {
      d: "M7 7.8 Q8.5 8.4 9.8 6.8 Q11.2 8.4 12.8 7.8",
      stroke: "currentColor",
      strokeWidth: 1.35,
      strokeLinecap: "round",
    }),
    // 鲸鱼轮廓与眼睛
    React.createElement("path", {
      d: "M3.2 16.8 C3.2 13.2 5.8 11.4 10.2 11.4 C13.8 11.4 15.8 13.2 17 15.8 L20.6 13.8 C21 15.4 20.4 16.7 19.3 17.3 C20.4 17.9 21 19.2 20.6 20.6 L16.8 18.7 C15.5 20 13.4 20.6 10.2 20.6 C5.6 20.6 3.2 19.2 3.2 16.8 Z",
      stroke: "currentColor",
      strokeWidth: 1.85,
      strokeLinecap: "round",
      strokeLinejoin: "round",
    }),
    React.createElement("circle", { cx: 7.2, cy: 15.8, r: 1.05, fill: "currentColor" }),
  );
}

const SIDEBAR_TAGS_STORAGE_KEY = "sw:showSidebarTags";
const HOVER_SUMMARY_STORAGE_KEY = "sw:showHoverSummary";
const WORKSPACE_RUNNING_STORAGE_KEY = "sw:showWorkspaceRunning";

const ROW_TAG_DOT_COLOR: Record<string, string> = {
  service: "var(--sw-service)",
  feature: "var(--sw-feature)",
  concept: "var(--sw-concept)",
  agent: "var(--sw-agent)",
};

interface SidebarPrefsSnapshot {
  showSidebarTags: boolean;
  showHoverSummary: boolean;
  showWorkspaceRunning: boolean;
}

function readStoredBool(key: string, fallback: boolean): boolean {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      const saved = window.localStorage.getItem(key);
      if (saved === "false") return false;
      if (saved === "true") return true;
    }
  } catch {
    // Ignore storage access errors
  }
  return fallback;
}

function writeStoredBool(key: string, val: boolean): void {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.setItem(key, String(val));
    }
  } catch {
    // Ignore storage write errors
  }
}

function createSidebarPrefsStore(rpc?: DshRpcClient) {
  let snapshot: SidebarPrefsSnapshot = {
    showSidebarTags: readStoredBool(SIDEBAR_TAGS_STORAGE_KEY, true),
    showHoverSummary: readStoredBool(HOVER_SUMMARY_STORAGE_KEY, true),
    showWorkspaceRunning: readStoredBool(WORKSPACE_RUNNING_STORAGE_KEY, true),
  };
  const listeners = new Set<() => void>();
  const emit = () => {
    for (const l of listeners) l();
  };
  const applyLocal = (patch: Partial<SidebarPrefsSnapshot>) => {
    const nextTags =
      typeof patch.showSidebarTags === "boolean"
        ? patch.showSidebarTags
        : snapshot.showSidebarTags;
    const nextHover =
      typeof patch.showHoverSummary === "boolean"
        ? patch.showHoverSummary
        : snapshot.showHoverSummary;
    const nextWsRunning =
      typeof patch.showWorkspaceRunning === "boolean"
        ? patch.showWorkspaceRunning
        : snapshot.showWorkspaceRunning;
    if (
      nextTags === snapshot.showSidebarTags &&
      nextHover === snapshot.showHoverSummary &&
      nextWsRunning === snapshot.showWorkspaceRunning
    ) {
      return;
    }
    snapshot = {
      showSidebarTags: nextTags,
      showHoverSummary: nextHover,
      showWorkspaceRunning: nextWsRunning,
    };
    writeStoredBool(SIDEBAR_TAGS_STORAGE_KEY, nextTags);
    writeStoredBool(HOVER_SUMMARY_STORAGE_KEY, nextHover);
    writeStoredBool(WORKSPACE_RUNNING_STORAGE_KEY, nextWsRunning);
    emit();
  };
  return {
    subscribe(fn: () => void) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    getSnapshot: () => snapshot,
    setShowSidebarTags(next: boolean) {
      applyLocal({ showSidebarTags: next });
    },
    setShowHoverSummary(next: boolean) {
      applyLocal({ showHoverSummary: next });
    },
    setShowWorkspaceRunning(next: boolean) {
      applyLocal({ showWorkspaceRunning: next });
    },
    syncFromSettings(s?: {
      showSidebarTags?: boolean;
      showHoverSummary?: boolean;
      showWorkspaceRunning?: boolean;
    }) {
      if (!s) return;
      applyLocal({
        showSidebarTags: s.showSidebarTags,
        showHoverSummary: s.showHoverSummary,
        showWorkspaceRunning: s.showWorkspaceRunning,
      });
    },
    toggleSidebarTags() {
      const next = !snapshot.showSidebarTags;
      applyLocal({ showSidebarTags: next });
      void callWeaveRpc(rpc, "settings_update", { showSidebarTags: next });
    },
    toggleHoverSummary() {
      const next = !snapshot.showHoverSummary;
      applyLocal({ showHoverSummary: next });
      void callWeaveRpc(rpc, "settings_update", { showHoverSummary: next });
    },
    toggleWorkspaceRunning() {
      const next = !snapshot.showWorkspaceRunning;
      applyLocal({ showWorkspaceRunning: next });
      void callWeaveRpc(rpc, "settings_update", { showWorkspaceRunning: next });
    },
  };
}

interface TagEditorState {
  open: boolean;
  sessionId: string;
  title?: string;
}

function createTagEditorController() {
  let state: TagEditorState = { open: false, sessionId: "" };
  let mutationVersion = 0;
  const listeners = new Set<() => void>();
  const emit = () => {
    for (const l of listeners) l();
  };
  return {
    subscribe(fn: () => void) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    getSnapshot: () => state,
    getMutationVersion: () => mutationVersion,
    open(opts: { sessionId: string; title?: string }) {
      if (!opts.sessionId) return;
      state = { open: true, sessionId: opts.sessionId, title: opts.title };
      emit();
    },
    close() {
      if (!state.open) return;
      state = { open: false, sessionId: "" };
      emit();
    },
    notifyMutated() {
      mutationVersion++;
      emit();
    },
  };
}

function WeaveTagEditorPopover(props: {
  rpc?: DshRpcClient;
  tagEditor: ReturnType<typeof createTagEditorController>;
  hoverCache: ReturnType<typeof createHoverMetaCache>;
}) {
  const snap = React.useSyncExternalStore(
    props.tagEditor.subscribe,
    props.tagEditor.getSnapshot,
  );
  const [title, setTitle] = React.useState("");
  const [tags, setTags] = React.useState<
    Array<{ entityId: string; name: string; kind: string; manual: boolean }>
  >([]);
  const [suggestions, setSuggestions] = React.useState<
    Array<{ name: string; kind: string; sessionCount: number }>
  >([]);
  const [draft, setDraft] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [errMsg, setErrMsg] = React.useState<string | null>(null);
  const [showAllSuggestions, setShowAllSuggestions] = React.useState(false);
  const [pos, setPos] = React.useState<{ left: number; top: number }>({ left: 280, top: 120 });

  const loadTags = React.useCallback(
    async (sid: string) => {
      const res = await callWeaveRpc<{
        title?: string;
        tags?: Array<{ entityId: string; name: string; kind: string; manual: boolean }>;
        suggestions?: Array<{ name: string; kind: string; sessionCount: number }>;
      }>(props.rpc, "curate", { op: "get_session_tags", sessionId: sid });
      // 防止慢请求乱序回写到已切换的新会话浮层
      if (props.tagEditor.getSnapshot().sessionId !== sid) return;
      if (res.ok && res.value) {
        if (res.value.title) setTitle(res.value.title);
        setTags(res.value.tags ?? []);
        setSuggestions(res.value.suggestions ?? []);
      }
    },
    [props.rpc, props.tagEditor],
  );

  React.useEffect(() => {
    if (!snap.open || !snap.sessionId) return;
    const targetSid = snap.sessionId;
    setTitle(snap.title || targetSid);
    setTags([]);
    setSuggestions([]);
    setDraft("");
    setErrMsg(null);
    setBusy(false);
    setShowAllSuggestions(false);

    let highlightedRow: HTMLElement | null = null;
    // 锚定在左侧对应会话行旁边并高亮该行；若未找到（如在图谱中唤起）则居中弹出
    if (typeof document !== "undefined" && typeof window !== "undefined") {
      const row = findSessionRowById(targetSid);
      const popW = 312;
      const popH = 280;
      if (row) {
        highlightedRow = row;
        row.classList.add("sw-row-tag-editing");
        const rect = row.getBoundingClientRect();
        const left = Math.min(window.innerWidth - popW - 12, Math.max(12, rect.right + 8));
        const top = Math.min(window.innerHeight - popH - 12, Math.max(12, rect.top));
        setPos({ left, top });
      } else {
        setPos({
          left: Math.max(12, Math.round((window.innerWidth - popW) / 2)),
          top: Math.max(24, Math.round((window.innerHeight - popH) / 2) - 40),
        });
      }
    }

    void loadTags(targetSid);
    return () => {
      highlightedRow?.classList.remove("sw-row-tag-editing");
    };
  }, [snap.open, snap.sessionId, snap.title, loadTags]);

  React.useEffect(() => {
    if (!snap.open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.isComposing) {
        e.preventDefault();
        props.tagEditor.close();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [snap.open, props.tagEditor]);

  if (!snap.open || !snap.sessionId) return null;

  const handleAdd = async (rawInput: string) => {
    const targetSid = props.tagEditor.getSnapshot().sessionId;
    const pieces = rawInput
      .split(/[,，\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (!targetSid || pieces.length === 0 || busy) return;
    setBusy(true);
    setErrMsg(null);
    try {
      const res = await callWeaveRpc<{
        tags?: Array<{ entityId: string; name: string; kind: string; manual: boolean }>;
      }>(props.rpc, "curate", {
        op: "add_session_tag",
        sessionId: targetSid,
        tags: pieces,
      });
      if (res.ok) {
        props.hoverCache.invalidate(targetSid);
        props.tagEditor.notifyMutated();
        if (props.tagEditor.getSnapshot().sessionId === targetSid) {
          setDraft("");
          if (Array.isArray(res.value?.tags)) setTags(res.value.tags);
          await loadTags(targetSid);
        }
      } else if (props.tagEditor.getSnapshot().sessionId === targetSid) {
        setErrMsg(res.error?.message ?? "添加标签失败");
      }
    } finally {
      if (props.tagEditor.getSnapshot().sessionId === targetSid) {
        setBusy(false);
      }
    }
  };

  const handleRemove = async (tagName: string) => {
    const targetSid = props.tagEditor.getSnapshot().sessionId;
    if (!targetSid || busy) return;
    setBusy(true);
    setErrMsg(null);
    try {
      const res = await callWeaveRpc<{
        tags?: Array<{ entityId: string; name: string; kind: string; manual: boolean }>;
      }>(props.rpc, "curate", {
        op: "remove_session_tag",
        sessionId: targetSid,
        tag: tagName,
      });
      if (res.ok) {
        props.hoverCache.invalidate(targetSid);
        props.tagEditor.notifyMutated();
        if (props.tagEditor.getSnapshot().sessionId === targetSid) {
          if (Array.isArray(res.value?.tags)) setTags(res.value.tags);
          await loadTags(targetSid);
        }
      } else if (props.tagEditor.getSnapshot().sessionId === targetSid) {
        setErrMsg(res.error?.message ?? "移除标签失败");
      }
    } finally {
      if (props.tagEditor.getSnapshot().sessionId === targetSid) {
        setBusy(false);
      }
    }
  };

  return React.createElement(
    React.Fragment,
    null,
    React.createElement("div", {
      className: "sw-tag-popover-mask",
      onClick: () => props.tagEditor.close(),
      onContextMenu: (e: React.MouseEvent) => {
        e.preventDefault();
        props.tagEditor.close();
      },
    }),
    React.createElement(
      "div",
      {
        className: "sw-tag-popover",
        role: "dialog",
        "aria-label": "管理会话标签",
        style: { left: pos.left, top: pos.top },
        onClick: (e: React.MouseEvent) => e.stopPropagation(),
      },
      React.createElement(
        "div",
        { className: "sw-tag-popover-head" },
        React.createElement("span", { className: "sw-tag-popover-title" }, "管理会话标签"),
        React.createElement(
          "button",
          {
            type: "button",
            className: "sw-tag-popover-chip-x",
            "aria-label": "关闭",
            onClick: () => props.tagEditor.close(),
          },
          "×",
        ),
      ),
      React.createElement(
        "div",
        { className: "sw-tag-popover-sub", title },
        title,
      ),
      tags.length > 0
        ? React.createElement(
            "div",
            { className: "sw-tags" },
            tags.map((t) =>
              React.createElement(
                "span",
                { key: t.entityId, className: "sw-tag-popover-chip" },
                React.createElement("span", {
                  className: "sw-dot",
                  style: { width: 5, height: 5, background: ROW_TAG_DOT_COLOR[t.kind] ?? ROW_TAG_DOT_COLOR.concept },
                }),
                React.createElement("span", null, t.name),
                React.createElement(
                  "button",
                  {
                    type: "button",
                    className: "sw-tag-popover-chip-x",
                    disabled: busy,
                    title: `从此会话移除「${t.name}」`,
                    "aria-label": `移除 ${t.name}`,
                    onClick: () => void handleRemove(t.name),
                  },
                  "×",
                ),
              ),
            ),
          )
        : React.createElement("div", { className: "sw-tag-popover-sub" }, "当前暂无实体标签"),
      React.createElement(
        "div",
        { className: "sw-tag-popover-form" },
        React.createElement("input", {
          className: "sw-tag-popover-input",
          autoFocus: true,
          value: draft,
          disabled: busy,
          placeholder: "输入标签按回车，逗号可批量…",
          onChange: (e: React.ChangeEvent<HTMLInputElement>) => setDraft(e.target.value),
          onKeyDown: (e: React.KeyboardEvent<HTMLInputElement>) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing && draft.trim()) {
              e.preventDefault();
              e.stopPropagation();
              void handleAdd(draft);
            } else if (e.key === "Escape" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              e.stopPropagation();
              props.tagEditor.close();
            }
          },
        }),
        React.createElement(
          "button",
          {
            type: "button",
            className: "sw-btn-sm",
            disabled: busy || !draft.trim(),
            onClick: () => void handleAdd(draft),
          },
          "添加",
        ),
      ),
      errMsg
        ? React.createElement(
            "div",
            { style: { fontSize: 11, color: "var(--sw-danger)" } },
            errMsg,
          )
        : null,
      suggestions.length > 0
        ? (() => {
            const needle = (draft.split(/[,，\n]+/).pop() ?? "").trim().toLowerCase();
            const filtered = needle
              ? suggestions.filter((s) => s.name.toLowerCase().includes(needle))
              : suggestions;
            if (filtered.length === 0) return null;
            const visible = showAllSuggestions || needle ? filtered : filtered.slice(0, 12);
            const hiddenCount = filtered.length - visible.length;
            return React.createElement(
              "div",
              { style: { display: "flex", flexDirection: "column", gap: 5 } },
              React.createElement(
                "div",
                { className: "sw-tag-popover-suggest-head" },
                React.createElement(
                  "span",
                  { className: "sw-tag-popover-sub" },
                  needle ? `匹配已有标签（${filtered.length}）` : `已有标签（点击快速复用 · ${filtered.length}）`,
                ),
                !needle && filtered.length > 12
                  ? React.createElement(
                      "button",
                      {
                        type: "button",
                        className: "sw-tag-popover-toggle",
                        onClick: () => setShowAllSuggestions((v) => !v),
                      },
                      showAllSuggestions ? "收起" : `更多 +${hiddenCount}`,
                    )
                  : null,
              ),
              React.createElement(
                "div",
                { className: "sw-tags sw-tag-popover-suggest-list" },
                visible.map((s) =>
                  React.createElement(
                    "button",
                    {
                      key: s.name,
                      type: "button",
                      className: "sw-tag-popover-suggest",
                      disabled: busy,
                      onClick: () => void handleAdd(s.name),
                    },
                    React.createElement("span", null, "+"),
                    React.createElement("span", null, s.name),
                  ),
                ),
              ),
            );
          })()
        : null,
    ),
  );
}

function WeaveRowInlineTags(props: {
  sessionId: string;
  rpc?: DshRpcClient;
  hoverCache: ReturnType<typeof createHoverMetaCache>;
  sidebarPrefs: ReturnType<typeof createSidebarPrefsStore>;
  tagEditor: ReturnType<typeof createTagEditorController>;
  controller: OverlayController;
  composerBridge: ComposerBridge;
  getActiveSessionId: () => string | undefined;
}) {
  const prefs = React.useSyncExternalStore(
    props.sidebarPrefs.subscribe,
    props.sidebarPrefs.getSnapshot,
  );
  const showTags = prefs.showSidebarTags;
  const anchorRef = React.useRef<HTMLSpanElement | null>(null);
  const [rowEl, setRowEl] = React.useState<HTMLElement | null>(null);

  const hoverVersion = React.useSyncExternalStore(
    props.hoverCache.subscribe,
    props.hoverCache.getVersion,
  );
  React.useLayoutEffect(() => {
    const matched = findClosestSessionRow(anchorRef.current, props.sessionId);
    setRowEl((prev) => (prev === matched ? prev : matched));
  }, [props.sessionId, showTags, hoverVersion]);
  React.useEffect(() => {
    if (showTags) props.hoverCache.ensure(props.sessionId);
  }, [showTags, props.sessionId, props.hoverCache, hoverVersion]);

  const anchor = React.createElement("span", {
    ref: anchorRef,
    className: "sw-row-anchor",
    "aria-hidden": true,
  });

  if (!showTags || !rowEl) return anchor;
  const meta = props.hoverCache.get(props.sessionId);
  if (!meta) return anchor;

  const chips: Array<{
    key: string;
    label: string;
    dotColor: string;
    removable: boolean;
    onSelect: () => void;
  }> = [];

  const openFiltered = (opts: { tag?: string; agent?: string }) => {
    const activeSid = props.getActiveSessionId();
    const activeComp = activeSid ? props.composerBridge.get(activeSid) : undefined;
    props.controller.open({
      view: "graph",
      focusMode: "overview",
      activeSessionId: activeSid,
      seedSessionId: props.sessionId,
      inputActions: activeComp?.inputActions,
      initialTagFilter: opts.tag,
      initialAgentFilter: opts.agent,
    });
  };

  // 会话下方展示 1~3 个标签：优先 1 个外部协同 Agent + 最多 2 个核心实体，或最多 3 个实体
  const firstAgent = meta.agentKeys?.[0];
  if (firstAgent) {
    chips.push({
      key: `ag:${firstAgent.agent}`,
      label: firstAgent.displayName,
      dotColor: ROW_TAG_DOT_COLOR.agent,
      removable: false,
      onSelect: () => openFiltered({ agent: firstAgent.agent }),
    });
  } else if (meta.agents?.[0]) {
    const ag = meta.agents[0];
    chips.push({
      key: `ag:${ag}`,
      label: ag,
      dotColor: ROW_TAG_DOT_COLOR.agent,
      removable: false,
      onSelect: () => openFiltered({ agent: ag.toLowerCase() }),
    });
  }

  const tagItems =
    meta.tagItems && meta.tagItems.length > 0
      ? meta.tagItems
      : meta.tags.map((name) => ({ name, kind: "concept" }));

  for (const t of tagItems) {
    if (chips.length >= 3) break;
    chips.push({
      key: `tag:${t.name}`,
      label: t.name,
      dotColor: ROW_TAG_DOT_COLOR[t.kind] ?? ROW_TAG_DOT_COLOR.concept,
      removable: true,
      onSelect: () => openFiltered({ tag: t.name }),
    });
  }

  if (chips.length === 0) return anchor;

  const belowRow = React.createElement(
    "div",
    { className: "sw-row-tags-below" },
    chips.map((c) =>
      React.createElement(
        "button",
        {
          key: c.key,
          type: "button",
          className: "sw-row-tag",
          title: `按「${c.label}」筛选全局织网`,
          onClick: (e: React.MouseEvent) => {
            e.stopPropagation();
            c.onSelect();
          },
        },
        React.createElement("span", {
          className: "sw-dot",
          style: { width: 5, height: 5, background: c.dotColor },
        }),
        React.createElement("span", { className: "sw-row-tag-text" }, c.label),
      ),
    ),
  );

  return React.createElement(
    React.Fragment,
    null,
    anchor,
    typeof createPortal === "function" ? createPortal(belowRow, rowEl) : null,
  );
}

function MenuTagIcon() {
  return React.createElement(
    "svg",
    { viewBox: "0 0 16 16", width: 14, height: 14, fill: "none", "aria-hidden": true },
    React.createElement("path", {
      d: "M2.5 3.5A1 1 0 0 1 3.5 2.5h4.1a1 1 0 0 1 .7.3l5.2 5.2a1 1 0 0 1 0 1.4l-4.1 4.1a1 1 0 0 1-1.4 0L2.8 8.3a1 1 0 0 1-.3-.7V3.5Z",
      stroke: "currentColor",
      strokeWidth: 1.35,
      strokeLinejoin: "round",
    }),
    React.createElement("circle", { cx: 5.5, cy: 5.5, r: 1, fill: "currentColor" }),
  );
}

function MenuSummaryIcon() {
  return React.createElement(
    "svg",
    { viewBox: "0 0 16 16", width: 14, height: 14, fill: "none", "aria-hidden": true },
    React.createElement("path", {
      d: "M3 4.5h10M3 8h7.5M3 11.5h5",
      stroke: "currentColor",
      strokeWidth: 1.35,
      strokeLinecap: "round",
    }),
    React.createElement("path", {
      d: "M12.2 9.5l.5 1.3 1.3.5-1.3.5-.5 1.3-.5-1.3-1.3-.5 1.3-.5.5-1.3Z",
      fill: "currentColor",
    }),
  );
}

function MenuWorkspaceRunningIcon() {
  return React.createElement(
    "svg",
    { viewBox: "0 0 16 16", width: 14, height: 14, fill: "none", "aria-hidden": true },
    React.createElement("circle", {
      cx: 8,
      cy: 8,
      r: 5.5,
      stroke: "currentColor",
      strokeOpacity: 0.28,
      strokeWidth: 1.5,
    }),
    React.createElement("path", {
      d: "M8 2.5A5.5 5.5 0 0 1 13.5 8",
      stroke: "currentColor",
      strokeWidth: 1.5,
      strokeLinecap: "round",
    }),
  );
}

function WorkspaceSpinnerSvg(props: { size?: number }) {
  const s = props.size ?? 11;
  return React.createElement(
    "svg",
    {
      className: "sw-ws-spinner",
      viewBox: "0 0 16 16",
      width: s,
      height: s,
      fill: "none",
      "aria-hidden": true,
    },
    React.createElement("circle", {
      cx: 8,
      cy: 8,
      r: 5.8,
      stroke: "currentColor",
      strokeOpacity: 0.24,
      strokeWidth: 1.9,
    }),
    React.createElement("path", {
      d: "M8 2.2A5.8 5.8 0 0 1 13.8 8",
      stroke: "currentColor",
      strokeWidth: 1.9,
      strokeLinecap: "round",
    }),
  );
}

function MenuCheckIcon() {
  return React.createElement(
    "svg",
    { viewBox: "0 0 16 16", width: 14, height: 14, fill: "none", "aria-hidden": true },
    React.createElement("path", {
      d: "M3.5 8.5 6.5 11.5 12.5 4.5",
      stroke: "currentColor",
      strokeWidth: 1.5,
      strokeLinecap: "round",
      strokeLinejoin: "round",
    }),
  );
}

/**
 * 零侵入挂载到侧栏「工作区」视图选项下拉菜单底部，提供会话属性增强开关（显示会话标签 / 悬停显示 AI 摘要）
 */
function WeaveViewOptionsMenuInjector(props: {
  sidebarPrefs: ReturnType<typeof createSidebarPrefsStore>;
  getBrand: () => BrandNames;
}) {
  const prefs = React.useSyncExternalStore(
    props.sidebarPrefs.subscribe,
    props.sidebarPrefs.getSnapshot,
  );
  const [viewportEl, setViewportEl] = React.useState<HTMLElement | null>(null);

  React.useEffect(() => {
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") return;
    const sync = () => {
      const next = findViewOptionsMenuViewport();
      setViewportEl((prev) => (prev === next ? prev : next));
    };
    sync();
    const obs = new MutationObserver(sync);
    obs.observe(document.body, { childList: true, subtree: false });
    let rafId = 0;
    const onDocClick = () => {
      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(sync);
    };
    document.addEventListener("click", onDocClick, true);
    return () => {
      obs.disconnect();
      document.removeEventListener("click", onDocClick, true);
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, []);

  if (!viewportEl || typeof createPortal !== "function") return null;

  return createPortal(
    React.createElement(
      "div",
      { className: "sw-vopt-group", role: "presentation" },
      React.createElement("div", { className: "sw-vopt-sep", role: "separator" }),
      React.createElement(
        "div",
        { className: "sw-vopt-label" },
        React.createElement("span", null, "显示增强"),
        React.createElement("span", { className: "sw-vopt-badge" }, props.getBrand().shortName),
      ),
      React.createElement(
        "button",
        {
          type: "button",
          role: "menuitemcheckbox",
          "aria-checked": prefs.showSidebarTags,
          className: "sw-vopt-item",
          onClick: (e: React.MouseEvent) => {
            e.stopPropagation();
            props.sidebarPrefs.toggleSidebarTags();
          },
        },
        React.createElement("span", { className: "sw-vopt-icon" }, React.createElement(MenuTagIcon)),
        React.createElement("span", { className: "sw-vopt-text" }, "显示会话标签"),
        React.createElement(
          "span",
          { className: "sw-vopt-check" },
          prefs.showSidebarTags ? React.createElement(MenuCheckIcon) : null,
        ),
      ),
      React.createElement(
        "button",
        {
          type: "button",
          role: "menuitemcheckbox",
          "aria-checked": prefs.showHoverSummary,
          className: "sw-vopt-item",
          onClick: (e: React.MouseEvent) => {
            e.stopPropagation();
            props.sidebarPrefs.toggleHoverSummary();
          },
        },
        React.createElement("span", { className: "sw-vopt-icon" }, React.createElement(MenuSummaryIcon)),
        React.createElement("span", { className: "sw-vopt-text" }, "悬停显示 AI 摘要"),
        React.createElement(
          "span",
          { className: "sw-vopt-check" },
          prefs.showHoverSummary ? React.createElement(MenuCheckIcon) : null,
        ),
      ),
      React.createElement(
        "button",
        {
          type: "button",
          role: "menuitemcheckbox",
          "aria-checked": prefs.showWorkspaceRunning,
          className: "sw-vopt-item",
          onClick: (e: React.MouseEvent) => {
            e.stopPropagation();
            props.sidebarPrefs.toggleWorkspaceRunning();
          },
        },
        React.createElement(
          "span",
          { className: "sw-vopt-icon" },
          React.createElement(MenuWorkspaceRunningIcon),
        ),
        React.createElement("span", { className: "sw-vopt-text" }, "工作区运行状态"),
        React.createElement(
          "span",
          { className: "sw-vopt-check" },
          prefs.showWorkspaceRunning ? React.createElement(MenuCheckIcon) : null,
        ),
      ),
    ),
    viewportEl,
  );
}

function useOptionalObservable<T>(obs?: ObservableLike<T>): T | undefined {
  const subscribe = React.useCallback(
    (onStoreChange: () => void) => {
      if (!obs || typeof obs.subscribe !== "function") return () => {};
      return obs.subscribe(onStoreChange);
    },
    [obs],
  );
  const getSnapshot = React.useCallback(
    () => (obs && typeof obs.getSnapshot === "function" ? obs.getSnapshot() : undefined),
    [obs],
  );
  return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

function resolveHoverSummary(
  hoverCard: WorkspaceHoverCardMatch,
  hoveredKey: string | null,
  runningMap: Map<string, WorkspaceRunningSummary>,
): WorkspaceRunningSummary | null {
  if (hoveredKey !== null) {
    const direct = runningMap.get(hoveredKey);
    if (direct) {
      if (!hoverCard.titleText || !direct.title || direct.title === hoverCard.titleText) {
        return direct;
      }
    }
  }
  const normalizedPath = hoverCard.pathText.replace(/^~/, "");
  for (const summary of runningMap.values()) {
    if (hoverCard.titleText && summary.title === hoverCard.titleText) {
      if (!normalizedPath || !summary.cwd || summary.cwd.endsWith(normalizedPath)) {
        return summary;
      }
    }
  }
  return null;
}

/**
 * 零侵入工作区运行态增强：
 * 1) 在有运行中会话的工作区行尾注入紧凑胶囊（旋转微圆环 + 运行数量，Hover 时自动让位给原生操作按钮）
 * 2) 在工作区右侧 HoverCard 中追加正在运行的会话概览
 */
function WeaveWorkspaceRunningOverlay(props: {
  ctx: ClientContextLike;
  sidebarPrefs: ReturnType<typeof createSidebarPrefsStore>;
  getBrand: () => BrandNames;
}) {
  const prefs = React.useSyncExternalStore(
    props.sidebarPrefs.subscribe,
    props.sidebarPrefs.getSnapshot,
  );
  const enabled = prefs.showWorkspaceRunning;

  const workspacesObs = React.useMemo(() => {
    try {
      const ws = props.ctx.get?.("workspaces") as
        | { list?: ObservableLike<HostWorkspacesSnapshotLike> }
        | undefined;
      return ws?.list;
    } catch {
      return undefined;
    }
  }, [props.ctx]);

  const sessionStatusObs = React.useMemo(() => {
    try {
      const uiSession = props.ctx.get?.("uiSession") as
        | { sessionStatus?: ObservableLike<ReadonlyMap<string, HostSessionStatusLike>> }
        | undefined;
      return uiSession?.sessionStatus;
    } catch {
      return undefined;
    }
  }, [props.ctx]);

  const sessionsList = useOptionalObservable(props.ctx.sessions?.list);
  const workspacesList = useOptionalObservable(workspacesObs);
  const sessionStatuses = useOptionalObservable(sessionStatusObs);

  const runningMap = React.useMemo(
    () =>
      enabled
        ? computeWorkspaceRunningSessions(sessionsList, workspacesList, sessionStatuses)
        : new Map<string, WorkspaceRunningSummary>(),
    [enabled, sessionsList, workspacesList, sessionStatuses],
  );

  const hasRunning = runningMap.size > 0;
  const [workspaceRows, setWorkspaceRows] = React.useState<WorkspaceRowMatch[]>([]);
  const [hoverCard, setHoverCard] = React.useState<WorkspaceHoverCardMatch | null>(null);
  const hoveredKeyRef = React.useRef<string | null>(null);

  React.useEffect(() => {
    if (!enabled || !hasRunning || typeof document === "undefined") {
      setWorkspaceRows([]);
      setHoverCard(null);
      return;
    }

    let rafId = 0;
    let throttleTimer: ReturnType<typeof setTimeout> | null = null;
    const syncDom = () => {
      rafId = 0;
      const nextRows = findWorkspaceRows();
      setWorkspaceRows((prev) => {
        if (
          prev.length === nextRows.length &&
          prev.every((p, i) => p.key === nextRows[i]!.key && p.el === nextRows[i]!.el)
        ) {
          return prev;
        }
        return nextRows;
      });
      const nextHover = findWorkspaceHoverContent();
      setHoverCard((prev) => {
        if (
          prev?.contentEl === nextHover?.contentEl &&
          prev?.titleText === nextHover?.titleText &&
          prev?.pathText === nextHover?.pathText
        ) {
          return prev;
        }
        return nextHover;
      });
    };

    const scheduleImmediate = () => {
      if (rafId) return;
      rafId = requestAnimationFrame(syncDom);
    };

    const scheduleThrottled = () => {
      if (throttleTimer) return;
      throttleTimer = setTimeout(() => {
        throttleTimer = null;
        scheduleImmediate();
      }, 180);
    };

    syncDom();

    const onMouseOver = (e: MouseEvent) => {
      const hit = findClosestWorkspaceRow(e.target);
      if (hit) {
        hoveredKeyRef.current = hit.key;
      }
    };
    document.addEventListener("mouseover", onMouseOver, true);

    const bodyObs =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver(scheduleImmediate)
        : null;
    bodyObs?.observe(document.body, { childList: true, subtree: false });

    const sidebarTree =
      document.querySelector('[role="tree"]') ??
      document.querySelector('[data-row-key^="workspace:"]')?.parentElement ??
      null;
    const treeObs =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver(scheduleThrottled)
        : null;
    treeObs?.observe(sidebarTree ?? document.body, { childList: true, subtree: true });

    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      if (throttleTimer) clearTimeout(throttleTimer);
      document.removeEventListener("mouseover", onMouseOver, true);
      bodyObs?.disconnect();
      treeObs?.disconnect();
    };
  }, [enabled, hasRunning]);

  if (!enabled || !hasRunning || typeof createPortal !== "function") return null;

  const isZh = props.getBrand().isZh;
  const portals: React.ReactNode[] = [];

  for (const row of workspaceRows) {
    const summary = runningMap.get(row.key);
    if (!summary || summary.count <= 0) continue;
    const pillTitle = isZh
      ? `${summary.count} 个会话正在运行`
      : `${summary.count} running ${summary.count === 1 ? "session" : "sessions"}`;
    portals.push(
      createPortal(
        React.createElement(
          "span",
          {
            className: "sw-ws-running-pill",
            title: pillTitle,
            "aria-label": pillTitle,
          },
          React.createElement(WorkspaceSpinnerSvg, { size: 11 }),
          React.createElement("span", null, summary.count),
        ),
        row.el,
        `ws-pill:${row.key}`,
      ),
    );
  }

  if (hoverCard) {
    const hoverSummary = resolveHoverSummary(hoverCard, hoveredKeyRef.current, runningMap);
    if (hoverSummary && hoverSummary.sessions.length > 0) {
      const maxVisible = 4;
      const visible = hoverSummary.sessions.slice(0, maxVisible);
      const hiddenCount = hoverSummary.sessions.length - visible.length;
      portals.push(
        createPortal(
          React.createElement(
            "div",
            { className: "sw-ws-hover-running" },
            React.createElement(
              "div",
              { className: "sw-ws-hover-head" },
              React.createElement(WorkspaceSpinnerSvg, { size: 12 }),
              React.createElement(
                "span",
                null,
                isZh
                  ? `正在运行 · ${hoverSummary.count}`
                  : `Running · ${hoverSummary.count}`,
              ),
            ),
            React.createElement(
              "div",
              { className: "sw-ws-hover-list" },
              visible.map((s) => {
                const label =
                  s.title || (isZh ? "未命名会话" : "Untitled session");
                const subText =
                  s.runningSubagentCount > 0
                    ? isZh
                      ? `${s.runningSubagentCount} 子智能体`
                      : `${s.runningSubagentCount} sub`
                    : null;
                return React.createElement(
                  "div",
                  { key: s.id, className: "sw-ws-hover-item" },
                  React.createElement("span", { className: "sw-ws-hover-dot" }),
                  React.createElement("span", { className: "sw-ws-hover-title" }, label),
                  subText
                    ? React.createElement("span", { className: "sw-ws-hover-sub" }, subText)
                    : null,
                );
              }),
            ),
            hiddenCount > 0
              ? React.createElement(
                  "div",
                  { className: "sw-ws-hover-more" },
                  isZh
                    ? `还有 ${hiddenCount} 个运行中会话…`
                    : `+${hiddenCount} more running…`,
                )
              : null,
          ),
          hoverCard.contentEl,
          `ws-hover:${hoverSummary.workspaceKey}`,
        ),
      );
    }
  }

  return React.createElement(React.Fragment, null, portals);
}

function MenuShieldIcon() {
  return React.createElement(
    "svg",
    { viewBox: "0 0 16 16", width: 14, height: 14, fill: "none", "aria-hidden": true },
    React.createElement("path", {
      d: "M8 2.2 13 4.2v3.6c0 2.9-2 4.9-5 6-3-1.1-5-3.1-5-6V4.2L8 2.2Z",
      stroke: "currentColor",
      strokeWidth: 1.35,
      strokeLinejoin: "round",
    }),
    React.createElement("path", {
      d: "M5.8 8.1 7.3 9.6 10.4 6.5",
      stroke: "currentColor",
      strokeWidth: 1.35,
      strokeLinecap: "round",
      strokeLinejoin: "round",
    }),
  );
}

const sessionDismissedCache = new Map<string, boolean>();

/**
 * 会话右键菜单独立扩展分区（挂载在 DSH 原生 `sidebar.workspaces.session.menu.item` 槽位）：
 * 样式与工作区视图选项里的「显示增强 [Weave]」保持一致，独立分隔，提供「管理标签」、「AI 概括此会话摘要」与「永久保留（不自动归档）」。
 */
function WeaveSessionContextMenuSection(props: {
  sessionId?: string;
  displayTitle?: string;
  useMenuOpenState?: () => [boolean, (open: boolean) => void];
  rpc?: DshRpcClient;
  tagEditor: ReturnType<typeof createTagEditorController>;
  hoverCache: ReturnType<typeof createHoverMetaCache>;
  getBrand: () => BrandNames;
  closeContextMenu?: () => void;
  notifyContextMenu?: (text: string, success?: boolean) => void;
}) {
  const menuState = props.useMenuOpenState?.();
  const dismissMenu = () => {
    menuState?.[1]?.(false);
    props.closeContextMenu?.();
  };

  const sid = props.sessionId?.trim() ?? "";
  const [dismissed, setDismissed] = React.useState<boolean>(() =>
    sid ? Boolean(sessionDismissedCache.get(sid)) : false,
  );

  React.useEffect(() => {
    if (!sid || !props.rpc) return;
    let alive = true;
    setDismissed(Boolean(sessionDismissedCache.get(sid)));
    void callWeaveRpc<{ sessionId: string; dismissed: boolean }>(props.rpc, "cleanup_action", {
      action: "check_dismissed",
      sessionId: sid,
    }).then((res) => {
      if (!alive || !res.ok || !res.value) return;
      const val = Boolean(res.value.dismissed);
      sessionDismissedCache.set(sid, val);
      setDismissed(val);
    });
    return () => {
      alive = false;
    };
  }, [sid, props.rpc]);

  if (!sid) return null;

  const brand = props.getBrand();

  const handleManageTags = (e: React.MouseEvent) => {
    e.stopPropagation();
    dismissMenu();
    props.tagEditor.open({ sessionId: sid, title: props.displayTitle });
  };

  const handleSummarize = (e: React.MouseEvent) => {
    e.stopPropagation();
    dismissMenu();
    props.notifyContextMenu?.("正在 AI 概括此会话摘要…", false);
    void callWeaveRpc<{ summary?: string }>(props.rpc, "curate", {
      op: "summarize_session",
      sessionId: sid,
      force: true,
    }).then((res) => {
      if (res.ok) {
        props.hoverCache.invalidate(sid);
        props.tagEditor.notifyMutated();
        props.notifyContextMenu?.("已更新该会话的 AI 摘要", true);
      } else {
        props.notifyContextMenu?.(res.error?.message ?? "AI 摘要生成失败", false);
      }
    });
  };

  const handleTogglePermanentKeep = (e: React.MouseEvent) => {
    e.stopPropagation();
    dismissMenu();
    const nextDismissed = !dismissed;
    sessionDismissedCache.set(sid, nextDismissed);
    setDismissed(nextDismissed);
    void callWeaveRpc(props.rpc, "cleanup_action", {
      action: nextDismissed ? "dismiss" : "undismiss",
      sessionId: sid,
      titleHint: props.displayTitle,
    }).then((res) => {
      if (res.ok) {
        props.tagEditor.notifyMutated();
        props.notifyContextMenu?.(
          nextDismissed
            ? brand.isZh
              ? "已设为始终保留，不会被自动整理"
              : "Added to Always Keep (skipped during cleanup)"
            : brand.isZh
              ? "已取消始终保留"
              : "Removed from Always Keep",
          true,
        );
      } else {
        sessionDismissedCache.set(sid, !nextDismissed);
        setDismissed(!nextDismissed);
        props.notifyContextMenu?.(res.error?.message ?? "操作失败", false);
      }
    });
  };

  return React.createElement(
    "div",
    { className: "sw-ctx-weave-section", role: "presentation" },
    React.createElement("div", { className: "sw-vopt-sep", role: "separator" }),
    React.createElement(
      "div",
      { className: "sw-vopt-label" },
      React.createElement("span", null, brand.isZh ? "会话增强" : "Session Weave"),
      React.createElement("span", { className: "sw-vopt-badge" }, brand.shortName),
    ),
    React.createElement(
      "button",
      {
        type: "button",
        role: "menuitem",
        className: "sw-vopt-item",
        onClick: handleManageTags,
      },
      React.createElement("span", { className: "sw-vopt-icon" }, React.createElement(MenuTagIcon)),
      React.createElement("span", { className: "sw-vopt-text" }, brand.isZh ? "管理标签" : "Manage Tags"),
    ),
    React.createElement(
      "button",
      {
        type: "button",
        role: "menuitem",
        className: "sw-vopt-item",
        onClick: handleSummarize,
      },
      React.createElement("span", { className: "sw-vopt-icon" }, React.createElement(MenuSummaryIcon)),
      React.createElement(
        "span",
        { className: "sw-vopt-text" },
        brand.isZh ? "AI 概括此会话摘要" : "Summarize with AI",
      ),
    ),
    React.createElement(
      "button",
      {
        type: "button",
        role: "menuitem",
        className: "sw-vopt-item",
        onClick: handleTogglePermanentKeep,
      },
      React.createElement("span", { className: "sw-vopt-icon" }, React.createElement(MenuShieldIcon)),
      React.createElement(
        "span",
        { className: "sw-vopt-text" },
        dismissed
          ? brand.isZh
            ? "取消始终保留"
            : "Remove Always Keep"
          : brand.isZh
            ? "始终保留（不自动整理）"
            : "Always Keep (Skip Cleanup)",
      ),
    ),
  );
}

function WeaveHoverSection(props: {
  sessionId: string;
  hoverCache: ReturnType<typeof createHoverMetaCache>;
  sidebarPrefs: ReturnType<typeof createSidebarPrefsStore>;
}) {
  const prefs = React.useSyncExternalStore(
    props.sidebarPrefs.subscribe,
    props.sidebarPrefs.getSnapshot,
  );
  const hoverVersion = React.useSyncExternalStore(
    props.hoverCache.subscribe,
    props.hoverCache.getVersion,
  );
  React.useEffect(() => {
    if (prefs.showHoverSummary) props.hoverCache.ensure(props.sessionId);
  }, [prefs.showHoverSummary, props.sessionId, props.hoverCache, hoverVersion]);
  React.useEffect(() => {
    if (prefs.showHoverSummary) props.hoverCache.refreshIfStale(props.sessionId);
  }, [prefs.showHoverSummary, props.sessionId, props.hoverCache]);

  if (!prefs.showHoverSummary) return null;
  const meta = props.hoverCache.get(props.sessionId);
  if (
    !meta ||
    (!meta.summary &&
      meta.tags.length === 0 &&
      !(meta.agents?.length) &&
      !meta.gitBranch &&
      !meta.gitWorktree)
  ) {
    return null;
  }

  const showHoverDecision =
    Boolean(meta.decision?.trim()) &&
    meta.decision!.trim() !== (meta.summary ?? "").trim() &&
    !(meta.summary ?? "").includes(meta.decision!.trim());

  return React.createElement(
    "div",
    { className: "sw-hover-box" },
    meta.gitWorktree || meta.gitBranch
      ? React.createElement(
          "div",
          { className: "sw-tags" },
          meta.gitWorktree
            ? React.createElement(
                "span",
                { className: "sw-tag sw-mono", title: `Worktree：${meta.gitWorktree}` },
                React.createElement(
                  "span",
                  { className: "sw-chip-k", style: { color: "var(--sw-feature)" } },
                  "WT",
                ),
                React.createElement("span", { className: "sw-chip-v" }, meta.gitWorktree),
              )
            : null,
          meta.gitBranch
            ? React.createElement(
                "span",
                { className: "sw-tag sw-mono", title: `Git 分支：${meta.gitBranch}` },
                React.createElement(
                  "span",
                  { className: "sw-chip-k", style: { color: "var(--sw-service)" } },
                  "分支",
                ),
                React.createElement("span", { className: "sw-chip-v" }, meta.gitBranch),
              )
            : null,
        )
      : null,
    meta.summary
      ? React.createElement(
          "div",
          { className: "sw-hover-summary" },
          meta.summarySource === "llm"
            ? React.createElement(
                "span",
                { className: "sw-ai-badge", style: { marginRight: 6, verticalAlign: "1px" } },
                "AI",
              )
            : null,
          meta.summary,
        )
      : null,
    showHoverDecision
      ? React.createElement(
          "div",
          { className: "sw-hover-decision" },
          React.createElement("span", { className: "sw-hover-decision-k" }, "结论"),
          React.createElement("span", null, meta.decision),
        )
      : null,
    meta.tags.length > 0 || (meta.agents && meta.agents.length > 0)
      ? React.createElement(
          "div",
          { className: "sw-tags" },
          (meta.agents ?? []).slice(0, 2).map((a) =>
            React.createElement(
              "span",
              { key: `agent:${a}`, className: "sw-tag" },
              React.createElement("span", { className: "sw-dot", style: { background: "var(--sw-agent)" } }),
              a,
            ),
          ),
          (meta.tagItems && meta.tagItems.length > 0
            ? meta.tagItems.slice(0, 3)
            : meta.tags.slice(0, 3).map((name) => ({ name, kind: "concept" }))
          ).map((t) =>
            React.createElement(
              "span",
              { key: t.name, className: "sw-tag" },
              React.createElement("span", {
                className: "sw-dot",
                style: { background: ROW_TAG_DOT_COLOR[t.kind] ?? ROW_TAG_DOT_COLOR.concept },
              }),
              t.name,
            ),
          ),
        )
      : null,
  );
}

function WeaveRowActionButton(props: {
  sessionId: string;
  workspaceId?: string;
  controller: OverlayController;
  composerBridge: ComposerBridge;
  getBrand: () => BrandNames;
  getActiveSessionId: () => string | undefined;
}) {
  const openShortcut = getPlatformShortcuts(detectMacPlatform()).openOverlay;
  const brand = props.getBrand();
  return React.createElement(
    "button",
    {
      type: "button",
      className: "sw-row-action-btn",
      title: brand.isZh
        ? `在${brand.shortName}中查看关联 (${openShortcut})`
        : `Inspect relations in ${brand.shortName} (${openShortcut})`,
      "aria-label": brand.isZh ? `在${brand.shortName}中查看关联` : `Inspect relations in ${brand.shortName}`,
      onClick: (e: React.MouseEvent) => {
        e.stopPropagation();
        const activeSid = props.getActiveSessionId();
        const activeComp = activeSid ? props.composerBridge.get(activeSid) : undefined;
        props.controller.open({
          view: "graph",
          focusMode: "ego",
          activeSessionId: activeSid,
          seedSessionId: props.sessionId,
          workspaceId: props.workspaceId,
          inputActions: activeComp?.inputActions,
        });
      },
    },
    React.createElement(GraphIconSvg, { size: 14 }),
  );
}

function RefCloseIcon() {
  return React.createElement(
    "svg",
    { viewBox: "0 0 12 12", width: 10, height: 10, fill: "none", "aria-hidden": true },
    React.createElement("path", {
      d: "M2.5 2.5 9.5 9.5M9.5 2.5 2.5 9.5",
      stroke: "currentColor",
      strokeWidth: 1.5,
      strokeLinecap: "round",
    }),
  );
}

function WeaveInputLeftButton(props: {
  sessionId?: string;
  session?: { sessionId?: string };
  workspaceId?: string;
  inputActions?: InputActionsLike;
  useInput?: <T>(selector: (state: { draft?: string; text?: string; phase?: string }) => T) => T;
  controller: OverlayController;
  composerBridge: ComposerBridge;
  composerRefs: ComposerRefsStore;
  getBrand: () => BrandNames;
}) {
  const sid = props.sessionId ?? props.session?.sessionId ?? "";
  const btnRef = React.useRef<HTMLButtonElement | null>(null);
  const [cardEl, setCardEl] = React.useState<HTMLElement | null>(null);

  const liveDraft =
    typeof props.useInput === "function"
      ? props.useInput((s) => (typeof s?.draft === "string" ? s.draft : typeof s?.text === "string" ? s.text : ""))
      : "";
  const livePhase =
    typeof props.useInput === "function"
      ? props.useInput((s) => (typeof s?.phase === "string" ? s.phase : "plain"))
      : "plain";

  const draftRef = React.useRef(liveDraft);
  draftRef.current = liveDraft;
  const prevPhaseRef = React.useRef(livePhase);

  React.useSyncExternalStore(props.composerRefs.subscribe, props.composerRefs.getVersion);
  const stagedRefs = props.composerRefs.get(sid);

  React.useLayoutEffect(() => {
    const card = findClosestComposerCard(btnRef.current);
    setCardEl((prev) => (prev === card ? prev : card));
  }, [sid, stagedRefs.length]);

  React.useEffect(() => {
    if (!sid) return;
    props.composerRefs.hydrate(sid);
    return props.composerBridge.register(sid, {
      sessionId: sid,
      workspaceId: props.workspaceId,
      inputActions: props.inputActions,
      getDraft: () => draftRef.current,
    });
  }, [sid, props.workspaceId, props.inputActions, props.composerBridge, props.composerRefs]);

  // 监测输入提交：进入 sending 阶段时立即清空左上角视觉卡片（后端 agent/pre-step 已接管并原生注入上下文）
  React.useEffect(() => {
    const prev = prevPhaseRef.current;
    prevPhaseRef.current = livePhase;
    if (sid && prev !== "sending" && livePhase === "sending" && stagedRefs.length > 0) {
      props.composerRefs.clearLocal(sid);
    }
  }, [sid, livePhase, stagedRefs.length, props.composerRefs]);

  const refRail =
    stagedRefs.length > 0 && cardEl && typeof createPortal === "function"
      ? createPortal(
          React.createElement(
            "div",
            { className: "sw-composer-refs", "aria-label": "已引用历史会话" },
            stagedRefs.map((ref) =>
              React.createElement(
                "div",
                {
                  key: ref.sessionId,
                  className: "sw-ref-card",
                  title: `${ref.label}${ref.workspaceName ? ` · ${ref.workspaceName}` : ""}（点击在${props.getBrand().shortName}中查看）`,
                  onClick: (e: React.MouseEvent) => {
                    e.stopPropagation();
                    props.controller.open({
                      view: "graph",
                      focusMode: "ego",
                      activeSessionId: sid || undefined,
                      seedSessionId: ref.sessionId,
                      workspaceId: props.workspaceId,
                      inputActions: props.inputActions,
                    });
                  },
                },
                React.createElement(
                  "div",
                  { className: "sw-ref-card-inner" },
                  React.createElement(
                    "div",
                    { className: "sw-ref-card-head" },
                    React.createElement(GraphIconSvg, { size: 10 }),
                    React.createElement(
                      "span",
                      { className: "sw-ref-card-head-text" },
                      ref.workspaceName || "会话引用",
                    ),
                    React.createElement(
                      "button",
                      {
                        type: "button",
                        className: `sw-ref-card-mode ${ref.mode === "full" ? "sw-ref-card-mode-full" : ""}`,
                        title:
                          ref.mode === "full"
                            ? "当前：全文模式（直接注入原生对话快照 + 关系导读），点击切回「摘要」"
                            : "当前：轻量模式（注入关系与 AI 摘要，模型可按需调用工具读原文），点击切换为「全文」",
                        onClick: (e: React.MouseEvent) => {
                          e.stopPropagation();
                          props.composerRefs.toggleMode(sid, ref.sessionId);
                        },
                      },
                      ref.mode === "full" ? "全文" : "摘要",
                    ),
                  ),
                  React.createElement("div", { className: "sw-ref-card-body" }, ref.label),
                ),
                React.createElement(
                  "button",
                  {
                    type: "button",
                    className: "sw-ref-card-x",
                    title: `移除引用「${ref.label}」`,
                    "aria-label": `移除引用 ${ref.label}`,
                    onClick: (e: React.MouseEvent) => {
                      e.stopPropagation();
                      props.composerRefs.remove(sid, ref.sessionId);
                    },
                  },
                  React.createElement(RefCloseIcon),
                ),
              ),
            ),
          ),
          cardEl,
        )
      : null;

  const openShortcut = getPlatformShortcuts(detectMacPlatform()).openOverlay;
  const brand = props.getBrand();
  return React.createElement(
    React.Fragment,
    null,
    React.createElement(
      "button",
      {
        ref: btnRef,
        type: "button",
        className: "sw-icon-btn",
        title: brand.isZh
          ? `打开${brand.fullName} 关联并引用历史会话 (${openShortcut})`
          : `Open ${brand.fullName} to browse & reference past sessions (${openShortcut})`,
        "aria-label": brand.isZh ? `打开${brand.fullName}` : `Open ${brand.fullName}`,
        onClick: () =>
          props.controller.open({
            view: "graph",
            focusMode: sid ? "ego" : "overview",
            activeSessionId: sid || undefined,
            seedSessionId: sid || undefined,
            workspaceId: props.workspaceId,
            inputActions: props.inputActions,
          }),
      },
      React.createElement(GraphIconSvg, { size: 16 }),
    ),
    refRail,
  );
}

function WeavePanelNavIcon(props: { size?: number }) {
  return React.createElement(GraphIconSvg, { size: props.size ?? 16 });
}

function safeSlotInject(
  ctx: ClientContextLike,
  slotName: string,
  registerFn: () => () => void,
): void {
  try {
    ctx.slots.inject(slotName, () => {
      try {
        return registerFn();
      } catch {
        return () => {};
      }
    });
  } catch {
    // 单个槽位不可用绝不影响其余槽位
  }
}

export function apply(ctx: ClientContextLike): void {
  ensureWeaveStyles();
  const disposeThemeSync = installHostThemeSync();
  ctx.effect?.(() => disposeThemeSync);
  const rpc = ctx.connection?.rpc;
  const hoverCache = createHoverMetaCache(rpc);
  ctx.effect?.(() => () => hoverCache.dispose());
  const sidebarPrefs = createSidebarPrefsStore(rpc);
  const controller = createOverlayController();
  const pageController = createOverlayController();
  const tagEditor = createTagEditorController();
  const composerBridge = createComposerBridge();
  const composerRefs = createComposerRefsStore(rpc);

  // 监听宿主会话列表变化：新会话落库、轮次结束(running:true->false)、标题生成/变更后延迟刷新侧栏标签缓存
  const sessionsListObs = ctx.sessions?.list;
  if (sessionsListObs && typeof sessionsListObs.subscribe === "function") {
    type SessionSignal = { running: boolean; title: string; updatedAt: number; blank: boolean };
    const prevSignals = new Map<string, SessionSignal>();
    const captureSignals = (snap: HostSessionsSnapshotLike | undefined, notifyChanges: boolean) => {
      const byId = snap?.byId;
      if (!byId || typeof byId !== "object") return;
      const liveIds = new Set<string>();
      for (const [sid, raw] of Object.entries(byId)) {
        if (!sid || !raw) continue;
        liveIds.add(sid);
        const cur: SessionSignal = {
          running: raw.running === true,
          title: typeof raw.title === "string" ? raw.title.trim() : "",
          updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : 0,
          blank: raw.blank === true,
        };
        const prev = prevSignals.get(sid);
        prevSignals.set(sid, cur);
        if (!notifyChanges || !hoverCache.has(sid)) continue;
        const becameNonBlank = Boolean(prev?.blank && !cur.blank);
        const finishedRunning = Boolean(prev?.running && !cur.running);
        const titleChanged = Boolean(cur.title && prev && cur.title !== prev.title);
        const updatedWhileIdle = Boolean(prev && cur.updatedAt > prev.updatedAt && !cur.running);
        const newlyObserved = !prev && !cur.blank;
        if (becameNonBlank || finishedRunning || titleChanged || updatedWhileIdle || newlyObserved) {
          hoverCache.scheduleInvalidate(sid, 2200);
        }
      }
      for (const oldSid of prevSignals.keys()) {
        if (!liveIds.has(oldSid)) prevSignals.delete(oldSid);
      }
    };
    try {
      captureSignals(sessionsListObs.getSnapshot?.(), false);
    } catch {
      // Ignore initial snapshot read error
    }
    const offSessionsList = sessionsListObs.subscribe(() => {
      try {
        captureSignals(sessionsListObs.getSnapshot?.(), true);
      } catch {
        // Ignore snapshot diff error
      }
    });
    if (typeof offSessionsList === "function") {
      ctx.effect?.(() => offSessionsList);
    }
  }

  // 低频兜底刷新：后台空闲 AI 摘要/标签与 Conch 同步完成后，自动补齐侧栏已渲染但尚缺标签的会话
  if (typeof setInterval === "function") {
    const missingTagsTimer = setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      const prefs = sidebarPrefs.getSnapshot();
      if (!prefs.showSidebarTags && !prefs.showHoverSummary) return;
      hoverCache.refreshStaleMissing(60_000, 20);
    }, 60_000);
    (missingTagsTimer as { unref?: () => void } | null)?.unref?.();
    ctx.effect?.(() => () => clearInterval(missingTagsTimer));
  }

  // 接入 DSH 宿主 locale 服务（可选，不存在时自动回落 html[lang] / navigator.language）
  const LOCALE_NS = "session-weave";
  let translateLocale: ((key: string) => string) | undefined;
  try {
    const localeSvc = (ctx.locale ?? ctx.get?.("locale")) as DshLocaleServiceLike | undefined;
    if (localeSvc && typeof localeSvc.register === "function" && typeof localeSvc.bind === "function") {
      const disposeLocale = localeSvc.register(LOCALE_NS, {
        zh: { "locale.id": "zh", brand: "鲸织", fullBrand: "鲸织 · Session Weave" },
        en: { "locale.id": "en", brand: "Session Weave", fullBrand: "Session Weave" },
      });
      if (typeof disposeLocale === "function") {
        ctx.effect?.(() => disposeLocale);
      }
      translateLocale = localeSvc.bind(LOCALE_NS);
    }
  } catch {
    translateLocale = undefined;
  }

  const getBrand = (): BrandNames => {
    let hint: string | undefined;
    try {
      const resolved = translateLocale?.("locale.id");
      if (resolved && resolved !== "locale.id") hint = resolved;
    } catch {
      hint = undefined;
    }
    return getBrandNames(detectChineseLocale(hint));
  };

  // 启动时从后端设置同步侧栏增强开关（会话标签 / 悬停 AI 摘要 / 工作区运行状态）
  void callWeaveRpc<{
    settings?: {
      showSidebarTags?: boolean;
      showHoverSummary?: boolean;
      showWorkspaceRunning?: boolean;
    };
  }>(
    rpc,
    "settings_get",
    {},
  ).then((res) => {
    if (res.ok && res.value?.settings) {
      sidebarPrefs.syncFromSettings(res.value.settings);
    }
  });

  // 1a. 左侧会话列表行内紧凑标签（DSH 原生 root list 槽 sidebar.session.row.trailing）
  safeSlotInject(ctx, "sidebar.session.row.trailing", () =>
    ctx.slots.register(
      {
        name: "sidebar.session.row.trailing",
        id: "session-weave.row-tags",
        order: 20,
        inject: () => ({
          rpc,
          hoverCache,
          sidebarPrefs,
          tagEditor,
          controller,
          composerBridge,
          getActiveSessionId: () => resolveActiveSessionId(ctx, composerBridge),
        }),
      },
      WeaveRowInlineTags,
    ),
  );

  // 1b. 悬停卡（AI 概括正文 + ≤3 标签，受「悬停显示 AI 摘要」开关控制）
  safeSlotInject(ctx, "sidebar.session.row.hover", () =>
    ctx.slots.register(
      {
        name: "sidebar.session.row.hover",
        id: "session-weave.hover",
        order: 25,
        inject: () => ({ hoverCache, sidebarPrefs }),
      },
      WeaveHoverSection,
    ),
  );

  // 2. 行尾 hover 按钮：以当前点击会话为浏览中心，同时保留宿主当前活跃会话作为引用插入目标
  safeSlotInject(ctx, "sidebar.workspaces.session.row.action", () =>
    ctx.slots.register(
      {
        name: "sidebar.workspaces.session.row.action",
        id: "session-weave.row-action",
        order: 30,
        inject: () => ({
          controller,
          composerBridge,
          getBrand,
          getActiveSessionId: () => resolveActiveSessionId(ctx, composerBridge),
        }),
      },
      WeaveRowActionButton,
    ),
  );

  // 3. 输入区左侧按钮（接入 useInput + inputActions 原生 @session 插入）
  safeSlotInject(ctx, "conversation.input.left", () =>
    ctx.slots.register(
      {
        name: "conversation.input.left",
        id: "session-weave.input-left",
        order: 40,
        inject: (sessionId) => ({
          sessionId,
          controller,
          composerBridge,
          composerRefs,
          getBrand,
        }),
      },
      WeaveInputLeftButton,
    ),
  );

  // 4. 侧栏顶部主导航入口（位于「更多」上方，与记忆系统 / Swarm / 任务跟踪并列）+ 主内容全屏面板
  const PANEL_ID = "session-weave";
  safeSlotInject(ctx, "main", () =>
    ctx.slots.register(
      {
        name: "main",
        key: PANEL_ID,
        inject: () => ({
          controller: pageController,
          rpc,
          composerBridge,
          composerRefs,
          tagEditor,
          embedded: true,
          getBrand,
          getActiveSessionId: () => resolveActiveSessionId(ctx, composerBridge),
          isSessionArchived: (id: string) => isSessionArchivedInHost(ctx, id),
          openSession: (id: string) => openSessionSafely(ctx, id),
          onHoverInvalidate: (sid?: string) =>
            sid ? hoverCache.invalidate(sid) : hoverCache.invalidateAll(),
          onOpenTagEditor: (sessionId: string, title?: string) =>
            tagEditor.open({ sessionId, title }),
        }),
      },
      (pageProps: React.ComponentProps<typeof WeaveOverlayModal> & {
        tagEditor: ReturnType<typeof createTagEditorController>;
      }) => {
        const tagVersion = React.useSyncExternalStore(
          pageProps.tagEditor.subscribe,
          pageProps.tagEditor.getMutationVersion,
        );
        return React.createElement(WeaveOverlayModal, {
          ...pageProps,
          tagMutationNonce: tagVersion,
        });
      },
    ),
  );
  safeSlotInject(ctx, "sidebar.panellist", () =>
    ctx.slots.register(
      {
        name: "sidebar.panellist",
        id: PANEL_ID,
        order: 65,
        label: () => getBrand().shortName,
      },
      WeavePanelNavIcon,
    ),
  );

  // 4b. 原生会话右键菜单独立「Weave」分区（位于原生主菜单项与底部归档之间）
  const contextMenusSvc = (() => {
    try {
      return ctx.get?.("contextMenus") as
        | {
            close?(): void;
            notify?(text: string, success?: boolean): void;
          }
        | undefined;
    } catch {
      return undefined;
    }
  })();
  safeSlotInject(ctx, "sidebar.workspaces.session.menu.item", () =>
    ctx.slots.register(
      {
        name: "sidebar.workspaces.session.menu.item",
        id: "session-weave.session-menu",
        order: 200,
        inject: () => ({
          rpc,
          tagEditor,
          hoverCache,
          getBrand,
          closeContextMenu: () => contextMenusSvc?.close?.(),
          notifyContextMenu: (text: string, success?: boolean) =>
            contextMenusSvc?.notify?.(text, success),
        }),
      },
      WeaveSessionContextMenuSection,
    ),
  );

  // 5. 全框独立浮窗（shell.overlay）+ 工作区视图菜单「显示增强」+ 会话标签管理浮层
  safeSlotInject(ctx, "shell.overlay", () =>
    ctx.slots.register(
      {
        name: "shell.overlay",
        id: "session-weave.overlay",
        order: 50,
        inject: () => ({
          controller,
          rpc,
          composerBridge,
          composerRefs,
          sidebarPrefs,
          tagEditor,
          hoverCache,
          getBrand,
          getActiveSessionId: () => resolveActiveSessionId(ctx, composerBridge),
          isSessionArchived: (id: string) => isSessionArchivedInHost(ctx, id),
          openSession: (id: string) => openSessionSafely(ctx, id),
          onHoverInvalidate: (sid?: string) =>
            sid ? hoverCache.invalidate(sid) : hoverCache.invalidateAll(),
          onOpenTagEditor: (sessionId: string, title?: string) =>
            tagEditor.open({ sessionId, title }),
        }),
      },
      (overlayProps: React.ComponentProps<typeof WeaveOverlayModal> & {
        sidebarPrefs: ReturnType<typeof createSidebarPrefsStore>;
        tagEditor: ReturnType<typeof createTagEditorController>;
        hoverCache: ReturnType<typeof createHoverMetaCache>;
      }) => {
        const tagVersion = React.useSyncExternalStore(
          overlayProps.tagEditor.subscribe,
          overlayProps.tagEditor.getMutationVersion,
        );
        return React.createElement(
          React.Fragment,
          null,
          React.createElement(WeaveOverlayModal, {
            ...overlayProps,
            tagMutationNonce: tagVersion,
          }),
          React.createElement(WeaveViewOptionsMenuInjector, {
            sidebarPrefs: overlayProps.sidebarPrefs,
            getBrand,
          }),
          React.createElement(WeaveWorkspaceRunningOverlay, {
            ctx,
            sidebarPrefs: overlayProps.sidebarPrefs,
            getBrand,
          }),
          React.createElement(WeaveTagEditorPopover, {
            rpc: overlayProps.rpc,
            tagEditor: overlayProps.tagEditor,
            hoverCache: overlayProps.hoverCache,
          }),
        );
      },
    ),
  );

  // 6. 原生设置页（settings.section + settings.section.icon）
  safeSlotInject(ctx, "settings.section.icon", () =>
    ctx.slots.register(
      {
        name: "settings.section.icon",
        id: "session-weave",
      },
      () => React.createElement(GraphIconSvg, { size: 15 }),
    ),
  );
  safeSlotInject(ctx, "settings.section", () =>
    ctx.slots.register(
      {
        name: "settings.section",
        id: "session-weave",
        order: 45,
        label: () => getBrand().shortName,
        inject: () => ({
          rpc,
          getBrand,
          isSessionArchived: (id: string) => isSessionArchivedInHost(ctx, id),
          openSession: (id: string) => openSessionSafely(ctx, id),
          onCacheInvalidate: () => {
            hoverCache.invalidateAll();
            tagEditor.notifyMutated();
          },
          onSidebarTagsChange: (show: boolean) => sidebarPrefs.setShowSidebarTags(show),
          onHoverSummaryChange: (show: boolean) => sidebarPrefs.setShowHoverSummary(show),
          onWorkspaceRunningChange: (show: boolean) => sidebarPrefs.setShowWorkspaceRunning(show),
        }),
      },
      WeaveSettingsPanel,
    ),
  );

  // 7. 快捷键 Mod+Shift+G（避让 DSH 原生 Mod+K；优先用宿主 shortcuts 服务，无则 window keydown 兜底）
  const toggleOverlay = () => {
    if (controller.getSnapshot().open) {
      controller.close();
    } else {
      const sid = resolveActiveSessionId(ctx, composerBridge);
      const active = composerBridge.get(sid);
      controller.open({
        view: "graph",
        focusMode: sid ? "ego" : "overview",
        activeSessionId: sid,
        seedSessionId: sid,
        workspaceId: active?.workspaceId,
        inputActions: active?.inputActions,
      });
    }
  };

  let shortcutDisposer: (() => void) | undefined;
  try {
    const shortcuts = ctx.get?.("shortcuts") as
      | {
          register?(command: {
            readonly id: string;
            readonly label: () => string;
            readonly aliases: readonly string[];
            readonly defaults: Readonly<
              Partial<
                Record<
                  "desktop:macos" | "desktop:windows" | "desktop:linux" | "web:macos" | "web:windows",
                  {
                    readonly code: string;
                    readonly modifiers: readonly ("primary" | "control" | "alt" | "shift" | "meta")[];
                  }
                >
              >
            >;
            readonly regions: readonly ("page" | "editable" | "terminal")[];
            readonly modals: readonly string[];
            resolve(context: { region?: string; modal?: string | null }):
              | { status: "handled"; run(): void }
              | { status: "blocked"; reason: string }
              | { status: "pass" };
          }): () => void;
        }
      | undefined;
    if (shortcuts && typeof shortcuts.register === "function") {
      const binding = { code: "KeyG", modifiers: ["primary", "shift"] as const };
      shortcutDisposer = shortcuts.register({
        id: "session-weave.toggle-overlay",
        label: () => {
          const b = getBrand();
          return b.isZh ? `打开${b.shortName}` : `Open ${b.shortName}`;
        },
        aliases: ["session weave", "weave", "graph", "session graph", "鲸织"],
        defaults: {
          "desktop:macos": binding,
          "desktop:windows": binding,
          "desktop:linux": binding,
          "web:macos": binding,
          "web:windows": binding,
        },
        regions: ["page", "editable"],
        modals: ["sidebar"],
        resolve: () => ({ status: "handled", run: toggleOverlay }),
      });
    }
  } catch {
    shortcutDisposer = undefined;
  }

  if (!shortcutDisposer && typeof window !== "undefined") {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "g") {
        e.preventDefault();
        toggleOverlay();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    shortcutDisposer = () => window.removeEventListener("keydown", onKeyDown);
  }

  if (shortcutDisposer) {
    const dispose = shortcutDisposer;
    ctx.effect?.(() => dispose);
  }

  // 8. 注册斜杠命令 `/weave`（客户端 Action：打开鲸织浮窗，不发气泡、不耗 token，草稿含附件也可触发）
  const registerWeaveSlashAction = (cmdUi: DshCommandUiServiceLike | undefined): (() => void) | undefined => {
    if (!cmdUi || typeof cmdUi.register !== "function") return undefined;
    try {
      const dispose = cmdUi.register({
        name: "weave",
        label: () => getBrand().shortName,
        description: () =>
          getBrand().isZh
            ? "打开鲸织关系网，检索并引用历史会话"
            : "Open Session Weave graph to search & reference past sessions",
        icon: (iconProps: { size?: number; className?: string }) =>
          React.createElement(GraphIconSvg, { size: iconProps?.size ?? 16 }),
        available: () => true,
        ui: {
          kind: "action",
          run(session?: { sessionId?: string }) {
            const sid = session?.sessionId?.trim() || resolveActiveSessionId(ctx, composerBridge);
            const active = composerBridge.get(sid);
            controller.open({
              view: "graph",
              focusMode: sid ? "ego" : "overview",
              activeSessionId: sid,
              seedSessionId: sid,
              workspaceId: active?.workspaceId,
              inputActions: active?.inputActions,
            });
          },
        },
      });
      return typeof dispose === "function" ? dispose : undefined;
    } catch {
      return undefined;
    }
  };

  try {
    if (typeof ctx.inject === "function") {
      ctx.inject(["commandUi"], (scope) => {
        const off = registerWeaveSlashAction(
          (scope.commandUi ?? scope.get?.("commandUi")) as DshCommandUiServiceLike | undefined,
        );
        if (off) scope.effect?.(() => off);
      });
    } else {
      const off = registerWeaveSlashAction(
        (ctx.commandUi ?? ctx.get?.("commandUi")) as DshCommandUiServiceLike | undefined,
      );
      if (off) ctx.effect?.(() => off);
    }
  } catch {
    // commandUi 不可用时不影响其余入口
  }

  // 监听宿主的 `/weave-summary` 执行完成事件，即时刷新侧栏悬停摘要与检查器
  try {
    if (typeof ctx.on === "function") {
      const offExec = ctx.on("command/executed", (sessionId, cmdName) => {
        if (cmdName === "weave-summary") {
          const sid = typeof sessionId === "string" ? sessionId.trim() : "";
          if (sid) hoverCache.invalidate(sid);
          else hoverCache.invalidateAll();
          tagEditor.notifyMutated();
        }
      });
      if (typeof offExec === "function") ctx.effect?.(() => offExec);
    }
  } catch {
    // Ignore if command/executed event is unavailable
  }
}

export { WeaveOverlayModal, WeaveSettingsPanel };
