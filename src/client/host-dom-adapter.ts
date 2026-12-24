import type { ComposerBridge } from "./rpc.js";

export interface HostSessionsSnapshotLike {
  phase: string;
  byId: Record<string, { retainedBy?: Readonly<Record<string, number | undefined>> }>;
}

export interface HostLayoutPanelLike {
  activePanelId: string | null;
}

export interface HostWorkspacesSnapshotLike {
  archivedSessionIds?: readonly string[];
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
