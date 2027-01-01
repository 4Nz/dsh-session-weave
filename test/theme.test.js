import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

function loadClientModule(sandboxGlobals) {
  const clientCode = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
  let loadedModule = null;
  const mockWindow = {
    ...(sandboxGlobals.window ?? {}),
    __ModuleLoader__: {
      load(mod) {
        loadedModule = mod;
      },
    },
  };
  const ctx = {
    ...sandboxGlobals,
    window: mockWindow,
    console,
    setTimeout,
    clearTimeout,
    URL,
  };
  vm.runInNewContext(clientCode, ctx);
  assert.ok(loadedModule && typeof loadedModule.factory === "function", "client.js should register module");
  return loadedModule.factory((id) => {
    if (id === "react") {
      return {
        Fragment: Symbol.for("react.fragment"),
        createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
        useState: (init) => [typeof init === "function" ? init() : init, () => {}],
        useEffect() {},
        useLayoutEffect() {},
        useMemo: (fn) => fn(),
        useRef: (init) => ({ current: init }),
        useCallback: (fn) => fn,
        useSyncExternalStore: (_sub, get) => get(),
      };
    }
    if (id === "react-dom") return { createPortal: (node) => node };
    throw new Error(`Unexpected require: ${id}`);
  });
}

function makeMockElement(attrs = {}, className = "") {
  const attrMap = new Map(Object.entries(attrs));
  return {
    className,
    getAttribute(k) {
      return attrMap.has(k) ? attrMap.get(k) : null;
    },
    setAttribute(k, v) {
      attrMap.set(k, String(v));
    },
  };
}

function runApplyWithEnv(env) {
  const headChildren = [];
  const docListeners = new Map();
  const winListeners = new Map();
  const rootEl = makeMockElement(env.rootAttrs, env.rootClass);
  const bodyEl = makeMockElement(env.bodyAttrs, env.bodyClass);

  const mockDocument = {
    documentElement: rootEl,
    body: bodyEl,
    visibilityState: "visible",
    head: {
      appendChild(node) {
        headChildren.push(node);
        return node;
      },
    },
    getElementById(id) {
      return headChildren.find((n) => n.id === id) ?? null;
    },
    createElement(tag) {
      return { tagName: tag.toUpperCase(), id: "", textContent: "" };
    },
    querySelector() {
      return null;
    },
    addEventListener(type, fn) {
      docListeners.set(type, fn);
    },
    removeEventListener(type, fn) {
      if (docListeners.get(type) === fn) docListeners.delete(type);
    },
  };

  const mockWindow = {
    getComputedStyle(el) {
      if (el === rootEl) return env.rootStyle ?? { colorScheme: "normal", backgroundColor: "rgba(0, 0, 0, 0)", color: "" };
      if (el === bodyEl) return env.bodyStyle ?? { colorScheme: "normal", backgroundColor: "rgba(0, 0, 0, 0)", color: "" };
      return { colorScheme: "normal", backgroundColor: "rgba(0, 0, 0, 0)", color: "" };
    },
    matchMedia(query) {
      return {
        matches: query.includes("light") ? Boolean(env.prefersLight) : !env.prefersLight,
        addEventListener() {},
        removeEventListener() {},
      };
    },
    addEventListener(type, fn) {
      winListeners.set(type, fn);
    },
    removeEventListener(type, fn) {
      if (winListeners.get(type) === fn) winListeners.delete(type);
    },
  };

  const disposers = [];
  const clientExports = loadClientModule({ document: mockDocument, window: mockWindow });
  clientExports.apply({
    slots: {
      inject(_name, cb) {
        cb();
        return () => {};
      },
      register() {
        return () => {};
      },
    },
    effect(cb) {
      const d = cb();
      if (typeof d === "function") disposers.push(d);
    },
  });

  const styleEl = headChildren.find((n) => n.id === "dsh-session-weave-styles");
  return {
    theme: rootEl.getAttribute("data-sw-theme"),
    css: styleEl?.textContent ?? "",
    disposeAll() {
      for (const d of disposers) d();
    },
    winListeners,
    docListeners,
  };
}

describe("Auto light/dark host theme adaptation", () => {
  it("injects both dark defaults and light theme overrides into WEAVE_CSS", () => {
    const res = runApplyWithEnv({ rootAttrs: { "data-theme": "light" } });
    assert.equal(res.theme, "light");
    assert.match(res.css, /:root\[data-sw-theme="light"\]/);
    assert.match(res.css, /@media \(prefers-color-scheme: light\)/);
    assert.match(res.css, /color-scheme:\s*light;/);
    assert.match(res.css, /--sw-svg-card-top:\s*#ffffff;/);
    res.disposeAll();
    assert.equal(res.winListeners.size, 0);
    assert.equal(res.docListeners.size, 0);
  });

  it("detects light and dark themes from host attributes, classes, computed luminance, and prefers-color-scheme", () => {
    assert.equal(runApplyWithEnv({ rootAttrs: { "data-theme": "light" } }).theme, "light");
    assert.equal(runApplyWithEnv({ rootAttrs: { "data-theme": "dark" }, prefersLight: true }).theme, "dark");
    assert.equal(runApplyWithEnv({ bodyClass: "dsw-light" }).theme, "light");
    assert.equal(runApplyWithEnv({ bodyClass: "theme-dark", prefersLight: true }).theme, "dark");
    assert.equal(
      runApplyWithEnv({
        bodyStyle: { colorScheme: "normal", backgroundColor: "rgb(255, 255, 255)", color: "rgb(24, 24, 27)" },
      }).theme,
      "light",
    );
    assert.equal(
      runApplyWithEnv({
        bodyStyle: { colorScheme: "normal", backgroundColor: "rgb(24, 24, 27)", color: "rgb(244, 244, 245)" },
        prefersLight: true,
      }).theme,
      "dark",
    );
    assert.equal(
      runApplyWithEnv({
        bodyStyle: { colorScheme: "normal", backgroundColor: "rgba(0, 0, 0, 0)", color: "rgb(28, 28, 30)" },
      }).theme,
      "light",
    );
    assert.equal(runApplyWithEnv({ prefersLight: true }).theme, "light");
    assert.equal(runApplyWithEnv({ prefersLight: false }).theme, "dark");
  });
});
