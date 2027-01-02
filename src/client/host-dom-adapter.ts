import type { ComposerBridge } from "./rpc.js";

export interface HostSessionSummaryLike {
  id?: string;
  title?: string;
  blank?: boolean;
  running?: boolean;
  updatedAt?: number;
  retainedBy?: Readonly<Record<string, number | undefined>>;
}

export interface HostSessionProjectionLike {
  values?: {
    subagentCatalog?: readonly { id: string }[];
  };
}

export interface HostSessionsSnapshotLike {
  phase: string;
  ids?: readonly string[];
  byId: Record<string, HostSessionSummaryLike>;
  projectionsBySession?: Readonly<Record<string, HostSessionProjectionLike | undefined>>;
}

export interface HostSessionStatusLike {
  running?: boolean;
  pendingInteraction?: { kind?: string };
  completionUnread?: boolean;
  completionFailed?: boolean;
}

export interface HostLayoutPanelLike {
  activePanelId: string | null;
}

export interface HostWorkspaceItemLike {
  workspaceId: string;
  title?: string;
  path?: string;
  sessionIds?: readonly string[];
  createdAt?: string;
}

export interface HostWorkspacesSnapshotLike {
  items?: readonly HostWorkspaceItemLike[];
  archivedSessionIds?: readonly string[];
}

export interface RunningSessionPreview {
  id: string;
  title: string;
  running: boolean;
  runningSubagentCount: number;
  updatedAt: number;
}

export interface WorkspaceRunningSummary {
  workspaceKey: string;
  title: string;
  cwd?: string;
  count: number;
  sessions: RunningSessionPreview[];
}

export interface HostDomContextLike {
  sessions?: {
    list?: { getSnapshot(): HostSessionsSnapshotLike };
  };
  layout?: {
    panelInfo?: { getSnapshot(): HostLayoutPanelLike };
  };
  uiWorkspace?: {
    openSession?(sessionId: string): void;
  };
  workspaces?: {
    list?: { getSnapshot(): HostWorkspacesSnapshotLike };
  };
  get?(name: string): unknown;
}

export interface OpenSessionResult {
  ok: boolean;
  reason?: "archived" | "unavailable" | "error";
  message?: string;
}

/**
 * 集中收敛所有对 DSH 宿主 DOM 与内部布局状态的探测，
 * 宿主升级修改类名或属性时只需修改此适配文件，不影响业务组件。
 */
export function findSessionRowById(sessionId: string): HTMLElement | null {
  if (typeof document === "undefined" || !sessionId) return null;
  const escaped = typeof CSS !== "undefined" && typeof CSS.escape === "function"
    ? CSS.escape(sessionId)
    : sessionId.replace(/["\\]/g, "\\$&");
  return document.querySelector<HTMLElement>(`[data-row-key="session:${escaped}"]`);
}

export function findClosestSessionRow(el: HTMLElement | null, expectedSessionId: string): HTMLElement | null {
  if (!el || !expectedSessionId) return null;
  const row = el.closest?.('[data-row-key^="session:"]') as HTMLElement | null;
  return row && row.getAttribute?.("data-row-key") === `session:${expectedSessionId}` ? row : null;
}

export function findClosestComposerCard(el: HTMLElement | null): HTMLElement | null {
  if (!el) return null;
  return (el.closest?.("[data-composer-card]") as HTMLElement | null) ?? null;
}

export interface WorkspaceRowMatch {
  key: string;
  el: HTMLElement;
}

export function findWorkspaceRows(): WorkspaceRowMatch[] {
  if (typeof document === "undefined") return [];
  const rows = document.querySelectorAll<HTMLElement>('[data-row-key^="workspace:"]');
  const out: WorkspaceRowMatch[] = [];
  for (const el of rows) {
    const raw = el.getAttribute("data-row-key");
    if (!raw || !raw.startsWith("workspace:")) continue;
    out.push({ key: raw.slice("workspace:".length), el });
  }
  return out;
}

export function findClosestWorkspaceRow(target: EventTarget | null): WorkspaceRowMatch | null {
  const el = target && typeof (target as HTMLElement).closest === "function"
    ? (target as HTMLElement)
    : null;
  if (!el) return null;
  const row = el.closest('[data-row-key^="workspace:"]') as HTMLElement | null;
  if (!row) return null;
  const raw = row.getAttribute("data-row-key");
  if (!raw || !raw.startsWith("workspace:")) return null;
  return { key: raw.slice("workspace:".length), el: row };
}

export interface WorkspaceHoverCardMatch {
  contentEl: HTMLElement;
  titleText: string;
  pathText: string;
}

/**
 * 定位宿主当前可见的 WorkspaceHoverContent 容器（排除会话 HoverCard）。
 */
export function findWorkspaceHoverContent(): WorkspaceHoverCardMatch | null {
  if (typeof document === "undefined") return null;
  const candidates = document.querySelectorAll<HTMLElement>('[class*="hoverContent"]');
  for (const el of candidates) {
    // 会话 HoverCard 包含 hoverStatus 或 Weave 注入的 sw-hover-box
    if (el.querySelector('[class*="hoverStatus"], .sw-hover-box')) continue;
    const titleEl = el.querySelector<HTMLElement>('[class*="hoverTitle"]');
    const timeEl = el.querySelector<HTMLElement>('[class*="hoverTime"]');
    if (!titleEl || !timeEl) continue;
    const pathEl = el.querySelector<HTMLElement>('[class*="hoverPath"]');
    return {
      contentEl: el,
      titleText: (titleEl.textContent ?? "").trim(),
      pathText: (pathEl?.textContent ?? "").trim(),
    };
  }
  return null;
}

function countRunningSubagents(
  list: HostSessionsSnapshotLike,
  parentId: string,
  statuses?: ReadonlyMap<string, HostSessionStatusLike>,
): number {
  const children = list.projectionsBySession?.[parentId]?.values?.subagentCatalog;
  if (!Array.isArray(children) || children.length === 0) return 0;
  let count = 0;
  for (const child of children) {
    const running = statuses?.get(child.id)?.running ?? list.byId[child.id]?.running;
    if (running === true) count += 1;
  }
  return count;
}

/**
 * 按工作区聚合当前运行中（主会话 running 或存在运行中子智能体）且未归档的会话。
 */
export function computeWorkspaceRunningSessions(
  sessionsList?: HostSessionsSnapshotLike,
  workspacesList?: HostWorkspacesSnapshotLike,
  sessionStatuses?: ReadonlyMap<string, HostSessionStatusLike>,
): Map<string, WorkspaceRunningSummary> {
  const result = new Map<string, WorkspaceRunningSummary>();
  if (!sessionsList?.byId) return result;

  const archived = new Set(workspacesList?.archivedSessionIds ?? []);
  const workspaces = workspacesList?.items ?? [];
  const accounted = new Set<string>();

  // 子智能体归属父会话统计，不单独计入未分组工作区
  if (sessionsList.projectionsBySession) {
    for (const proj of Object.values(sessionsList.projectionsBySession)) {
      for (const child of proj?.values?.subagentCatalog ?? []) {
        if (child?.id) accounted.add(child.id);
      }
    }
  }

  const toPreview = (sid: string): RunningSessionPreview | null => {
    if (archived.has(sid)) return null;
    const s = sessionsList.byId[sid];
    if (!s) return null;
    const status = sessionStatuses?.get(sid);
    const primaryRunning = (status?.running ?? s.running) === true;
    const runningSubagentCount = countRunningSubagents(sessionsList, sid, sessionStatuses);
    if (!primaryRunning && runningSubagentCount === 0) return null;
    const title = s.blank ? "" : (s.title?.trim() ?? "");
    return {
      id: sid,
      title,
      running: primaryRunning,
      runningSubagentCount,
      updatedAt: typeof s.updatedAt === "number" ? s.updatedAt : 0,
    };
  };

  for (const ws of workspaces) {
    const runningSessions: RunningSessionPreview[] = [];
    for (const sid of ws.sessionIds ?? []) {
      accounted.add(sid);
      const preview = toPreview(sid);
      if (preview) runningSessions.push(preview);
    }
    if (runningSessions.length > 0) {
      runningSessions.sort((a, b) => b.updatedAt - a.updatedAt);
      result.set(ws.workspaceId, {
        workspaceKey: ws.workspaceId,
        title: ws.title?.trim() || ws.path || ws.workspaceId,
        cwd: ws.path,
        count: runningSessions.length,
        sessions: runningSessions,
      });
    }
  }

  // 未分组会话（对应 DSH 的 data-row-key="workspace:"）
  const allIds = sessionsList.ids ?? Object.keys(sessionsList.byId);
  const ungrouped: RunningSessionPreview[] = [];
  for (const sid of allIds) {
    if (accounted.has(sid)) continue;
    const preview = toPreview(sid);
    if (preview) ungrouped.push(preview);
  }
  if (ungrouped.length > 0) {
    ungrouped.sort((a, b) => b.updatedAt - a.updatedAt);
    result.set("", {
      workspaceKey: "",
      title: "",
      count: ungrouped.length,
      sessions: ungrouped,
    });
  }

  return result;
}

export function findViewOptionsMenuViewport(): HTMLElement | null {
  if (typeof document === "undefined") return null;
  const menus = document.querySelectorAll<HTMLElement>('[role="menu"]');
  for (const menu of menus) {
    const cls = typeof menu.className === "string" ? menu.className : "";
    const text = menu.textContent ?? "";
    const isViewOptions =
      /viewOptionsMenu/i.test(cls) ||
      (text.includes("分组方式") && text.includes("筛选会话")) ||
      (text.includes("Group by") && text.includes("Archived"));
    if (isViewOptions) {
      return menu.querySelector<HTMLElement>('[role="presentation"]') ?? menu;
    }
  }
  return null;
}

export function isSessionArchivedInHost(
  ctx: HostDomContextLike,
  sessionId: string,
): boolean {
  if (!sessionId) return false;
  try {
    const wsSvc =
      ctx.workspaces ??
      (ctx.get?.("workspaces") as { list?: { getSnapshot(): HostWorkspacesSnapshotLike } } | undefined);
    const archivedIds = wsSvc?.list?.getSnapshot()?.archivedSessionIds;
    return Array.isArray(archivedIds) && archivedIds.includes(sessionId);
  } catch {
    return false;
  }
}

export function openSessionSafely(
  ctx: HostDomContextLike,
  sessionId: string,
): OpenSessionResult {
  if (!sessionId) {
    return { ok: false, reason: "unavailable", message: "无效的会话 ID" };
  }
  if (isSessionArchivedInHost(ctx, sessionId)) {
    return { ok: false, reason: "archived", message: "已归档会话不支持直接打开" };
  }
  const openFn = ctx.uiWorkspace?.openSession;
  if (typeof openFn !== "function") {
    return { ok: false, reason: "unavailable", message: "当前宿主暂不支持直接打开会话" };
  }
  try {
    openFn.call(ctx.uiWorkspace, sessionId);
    return { ok: true };
  } catch {
    return { ok: false, reason: "error", message: "无法打开该会话（可能已被删除或已归档）" };
  }
}

export function resolveActiveSessionId(
  ctx: HostDomContextLike,
  composerBridge: ComposerBridge,
): string | undefined {
  try {
    const list = ctx.sessions?.list?.getSnapshot();
    const activePanel = ctx.layout?.panelInfo?.getSnapshot()?.activePanelId ?? null;
    if (list?.phase === "ready" && activePanel === null) {
      const hit = Object.entries(list.byId).find(([, row]) => (row.retainedBy?.mainView ?? 0) > 0);
      if (hit?.[0]) return hit[0];
    }
  } catch {
    // Fallback to composer bridge
  }
  return composerBridge.getLatest()?.sessionId;
}
