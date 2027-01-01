export type SwThemeMode = "light" | "dark";

const THEME_ATTRS = [
  "data-theme",
  "data-color-scheme",
  "data-color-mode",
  "data-dsw-theme",
  "data-dsh-theme",
] as const;

const LIGHT_CLASS_RE = /^(?:(?:dsw|dsh|theme|color|app)[-_])?light(?:[-_]theme)?$/i;
const DARK_CLASS_RE = /^(?:(?:dsw|dsh|theme|color|app)[-_])?dark(?:[-_]theme)?$/i;

function parseExplicitMode(raw: string | null | undefined): SwThemeMode | null {
  if (!raw) return null;
  const val = raw.trim().toLowerCase();
  if (!val) return null;
  if (/(?:^|[-_\s])light(?:$|[-_\s])/.test(val) && !/(?:^|[-_\s])dark(?:$|[-_\s])/.test(val)) {
    return "light";
  }
  if (/(?:^|[-_\s])dark(?:$|[-_\s])/.test(val) && !/(?:^|[-_\s])light(?:$|[-_\s])/.test(val)) {
    return "dark";
  }
  return null;
}

function detectFromElementAttrsAndClasses(el: Element | null): SwThemeMode | null {
  if (!el) return null;
  for (const attr of THEME_ATTRS) {
    const mode = parseExplicitMode(el.getAttribute(attr));
    if (mode) return mode;
  }
  const cls = typeof el.className === "string" ? el.className : "";
  if (cls) {
    for (const token of cls.split(/\s+/)) {
      if (LIGHT_CLASS_RE.test(token)) return "light";
      if (DARK_CLASS_RE.test(token)) return "dark";
    }
  }
  return null;
}

export function parseColorLuminance(
  color: string | null | undefined,
): { luminance: number; alpha: number } | null {
  if (!color) return null;
  const s = color.trim().toLowerCase();
  if (!s || s === "transparent" || s === "none") return null;

  // rgb(r, g, b) / rgba(r, g, b, a) / rgb(r g b / a)
  const rgbMatch = s.match(
    /^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/,
  );
  if (rgbMatch) {
    const r = Math.min(255, Math.max(0, Number(rgbMatch[1]))) / 255;
    const g = Math.min(255, Math.max(0, Number(rgbMatch[2]))) / 255;
    const b = Math.min(255, Math.max(0, Number(rgbMatch[3]))) / 255;
    let alpha = 1;
    if (rgbMatch[4] !== undefined) {
      alpha = rgbMatch[4].endsWith("%")
        ? Number(rgbMatch[4].slice(0, -1)) / 100
        : Number(rgbMatch[4]);
    }
    if (!Number.isFinite(alpha)) alpha = 1;
    return { luminance: 0.2126 * r + 0.7152 * g + 0.0722 * b, alpha };
  }

  // #rgb / #rrggbb
  const hexMatch = s.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/);
  if (hexMatch) {
    const hex = hexMatch[1];
    const r = parseInt(hex.length === 3 ? hex[0] + hex[0] : hex.slice(0, 2), 16) / 255;
    const g = parseInt(hex.length === 3 ? hex[1] + hex[1] : hex.slice(2, 4), 16) / 255;
    const b = parseInt(hex.length === 3 ? hex[2] + hex[2] : hex.slice(4, 6), 16) / 255;
    return { luminance: 0.2126 * r + 0.7152 * g + 0.0722 * b, alpha: 1 };
  }

  return null;
}

/**
 * 探测宿主界面当前是浅色还是深色主题：
 * 1. 宿主 html / body / #root 上的显式主题属性或类名
 * 2. 宿主 html / body 计算出的 color-scheme
 * 3. 宿主背景色 / 主文字色亮度（兼容通过 CSS 变量直接换肤的宿主）
 * 4. 系统 prefers-color-scheme
 */
export function detectHostTheme(): SwThemeMode {
  if (typeof document === "undefined") return "dark";

  const root = document.documentElement;
  const body = document.body;
  const appRoot =
    document.getElementById("root") ??
    document.getElementById("app") ??
    document.querySelector<HTMLElement>("[data-theme], [data-color-scheme]");

  // 1. 显式属性 / 类名
  for (const el of [root, body, appRoot]) {
    const explicit = detectFromElementAttrsAndClasses(el);
    if (explicit) return explicit;
  }

  // 2. color-scheme 与实际计算色值亮度
  if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
    try {
      for (const el of [root, body]) {
        if (!el) continue;
        const cs = window.getComputedStyle(el).colorScheme?.trim().toLowerCase();
        if (cs === "light") return "light";
        if (cs === "dark") return "dark";
      }

      // 背景色亮度（取第一个非透明宿主容器）
      for (const el of [body, appRoot, root]) {
        if (!el) continue;
        const bg = parseColorLuminance(window.getComputedStyle(el).backgroundColor);
        if (bg && bg.alpha >= 0.1) {
          if (bg.luminance > 0.55) return "light";
          if (bg.luminance < 0.45) return "dark";
        }
      }

      // 主文字色亮度（深字即浅色主题，浅字即深色主题）
      for (const el of [body, root]) {
        if (!el) continue;
        const fg = parseColorLuminance(window.getComputedStyle(el).color);
        if (fg && fg.alpha >= 0.1) {
          if (fg.luminance < 0.4) return "light";
          if (fg.luminance > 0.6) return "dark";
        }
      }
    } catch {
      // Ignore computed style errors in non-DOM environments
    }
  }

  // 3. 系统配色回退
  try {
    if (
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-color-scheme: light)").matches
    ) {
      return "light";
    }
  } catch {
    // Ignore matchMedia errors
  }

  return "dark";
}

export function syncHostTheme(): SwThemeMode {
  const mode = detectHostTheme();
  if (typeof document !== "undefined" && document.documentElement) {
    if (document.documentElement.getAttribute("data-sw-theme") !== mode) {
      document.documentElement.setAttribute("data-sw-theme", mode);
    }
  }
  return mode;
}

/**
 * 监听宿主主题变化并实时同步到 html[data-sw-theme="light" | "dark"]。
 * 返回清理函数，供插件卸载时调用。
 */
export function installHostThemeSync(): () => void {
  syncHostTheme();
  if (typeof document === "undefined" || typeof window === "undefined") {
    return () => {};
  }

  let scheduled = false;
  let rafId: number | null = null;
  let timerId: ReturnType<typeof setTimeout> | null = null;

  const scheduleSync = () => {
    if (scheduled) return;
    scheduled = true;
    const run = () => {
      scheduled = false;
      rafId = null;
      timerId = null;
      syncHostTheme();
    };
    if (typeof window.requestAnimationFrame === "function") {
      rafId = window.requestAnimationFrame(run);
    } else {
      timerId = setTimeout(run, 0);
    }
  };

  const observers: MutationObserver[] = [];
  if (typeof MutationObserver !== "undefined") {
    const attrFilter = ["class", "style", ...THEME_ATTRS];
    const attrObserver = new MutationObserver((records) => {
      for (const r of records) {
        if (r.attributeName && r.attributeName !== "data-sw-theme") {
          scheduleSync();
          return;
        }
      }
    });
    if (document.documentElement) {
      attrObserver.observe(document.documentElement, { attributes: true, attributeFilter: attrFilter });
    }
    if (document.body) {
      attrObserver.observe(document.body, { attributes: true, attributeFilter: attrFilter });
    }
    observers.push(attrObserver);

    if (document.head) {
      const headObserver = new MutationObserver((records) => {
        for (const r of records) {
          for (const node of [...Array.from(r.addedNodes), ...Array.from(r.removedNodes)]) {
            if (node instanceof Element && node.id === "dsh-session-weave-styles") continue;
            scheduleSync();
            return;
          }
        }
      });
      headObserver.observe(document.head, { childList: true });
      observers.push(headObserver);
    }
  }

  const mql =
    typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-color-scheme: light)")
      : null;
  const onMqlChange = () => scheduleSync();
  if (mql) {
    if (typeof mql.addEventListener === "function") {
      mql.addEventListener("change", onMqlChange);
    } else if (typeof mql.addListener === "function") {
      mql.addListener(onMqlChange);
    }
  }

  const onFocusOrVisible = () => {
    if (document.visibilityState !== "hidden") {
      scheduleSync();
    }
  };
  window.addEventListener("focus", onFocusOrVisible);
  document.addEventListener("visibilitychange", onFocusOrVisible);

  return () => {
    for (const obs of observers) obs.disconnect();
    if (mql) {
      if (typeof mql.removeEventListener === "function") {
        mql.removeEventListener("change", onMqlChange);
      } else if (typeof mql.removeListener === "function") {
        mql.removeListener(onMqlChange);
      }
    }
    window.removeEventListener("focus", onFocusOrVisible);
    document.removeEventListener("visibilitychange", onFocusOrVisible);
    if (rafId !== null && typeof window.cancelAnimationFrame === "function") {
      window.cancelAnimationFrame(rafId);
    }
    if (timerId !== null) {
      clearTimeout(timerId);
    }
  };
}
