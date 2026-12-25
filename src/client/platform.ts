/**
 * 客户端跨平台检测与快捷键适配（macOS / Windows / Linux）：
 * - macOS: ⌘⇧G 打开鲸织、⌘+单击打开会话、Shift+单击多选、⌘[/⌘] 与双指滑后退/前进、⌘K 原生搜索
 * - Windows / Linux: Ctrl+Shift+G 打开鲸织（避开 Win Alt+Shift 切输入法）、Alt+单击打开会话（大拇指位）、Ctrl+单击 / Shift+单击多选、Alt+←/→ 后退/前进、Ctrl+K 原生搜索
 */

export function detectMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const raw = nav.userAgentData?.platform ?? navigator.platform ?? navigator.userAgent ?? "";
  return /mac/i.test(raw);
}

export interface PlatformShortcuts {
  openOverlay: string;
  quickOpen: string;
  multiSelect: string;
  nativeSearch: string;
  historyBackTitle: string;
  historyForwardTitle: string;
  historyNavShort: string;
}

export function getPlatformShortcuts(isMac: boolean): PlatformShortcuts {
  if (isMac) {
    return {
      openOverlay: "⌘⇧G",
      quickOpen: "⌘+单击",
      multiSelect: "Shift+单击",
      nativeSearch: "⌘K",
      historyBackTitle: "后退（触控板双指右滑 / ⌘[）",
      historyForwardTitle: "前进（触控板双指左滑 / ⌘]）",
      historyNavShort: "双指左右滑后退/前进",
    };
  }
  return {
    openOverlay: "Ctrl+Shift+G",
    quickOpen: "Alt+单击",
    multiSelect: "Ctrl+单击",
    nativeSearch: "Ctrl+K",
    historyBackTitle: "后退（Alt+←）",
    historyForwardTitle: "前进（Alt+→）",
    historyNavShort: "Alt+←/→ 后退/前进",
  };
}

export function isQuickOpenClickEvent(
  e: { metaKey?: boolean; ctrlKey?: boolean; altKey?: boolean; shiftKey?: boolean },
  isMac: boolean,
): boolean {
  if (e.shiftKey) return false;
  return isMac
    ? Boolean(e.metaKey && !e.ctrlKey && !e.altKey)
    : Boolean(e.altKey && !e.ctrlKey && !e.metaKey);
}

export function isMultiSelectClickEvent(
  e: { ctrlKey?: boolean; shiftKey?: boolean; altKey?: boolean },
  isMac: boolean,
): boolean {
  if (e.altKey) return false;
  return isMac ? Boolean(e.shiftKey) : Boolean(e.ctrlKey || e.shiftKey);
}

export interface BrandNames {
  isZh: boolean;
  shortName: string;
  fullName: string;
}

/**
 * 识别当前语言环境（优先 DSH 宿主 locale 提示，其次 html[lang]，再次 navigator.language）：
 * - 中文环境（zh / zh-CN / zh-TW / zh-HK 等）→ true（显示「鲸织」/「鲸织 · Session Weave」）
 * - 英文及其他非中文环境 → false（显示「Session Weave」）
 * - 无浏览器/宿主语言信息（如 Node 测试环境）默认回落 true
 */
export function detectChineseLocale(langHint?: string): boolean {
  const hint = typeof langHint === "string" ? langHint.trim() : "";
  if (hint && hint !== "locale.id") {
    return /^zh(?:[-_]|$)/i.test(hint);
  }
  try {
    if (typeof document !== "undefined") {
      const htmlLang = document.documentElement?.lang?.trim();
      if (htmlLang) return /^zh(?:[-_]|$)/i.test(htmlLang);
    }
  } catch {
    // Ignore DOM access errors
  }
  try {
    if (typeof navigator !== "undefined") {
      const navLang =
        (Array.isArray(navigator.languages) && navigator.languages[0]) || navigator.language || "";
      if (navLang.trim()) return /^zh(?:[-_]|$)/i.test(navLang.trim());
    }
  } catch {
    // Ignore navigator errors
  }
  return true;
}

export function getBrandNames(isZh: boolean): BrandNames {
  return isZh
    ? { isZh: true, shortName: "Session Weave 鲸织", fullName: "Session Weave 鲸织" }
    : { isZh: false, shortName: "Session Weave", fullName: "Session Weave" };
}
