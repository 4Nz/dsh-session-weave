import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import {
  DEFAULT_WEAVE_SETTINGS,
  WeaveSettingsStore,
  normalizeWeaveSettings,
} from "../lib/services/settings-store.js";

function loadClientBundle(sandboxGlobals) {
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
    requestAnimationFrame: (cb) => {
      cb();
      return 1;
    },
    cancelAnimationFrame() {},
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    URL,
  };
  vm.runInNewContext(clientCode, ctx);
  assert.ok(loadedModule && typeof loadedModule.factory === "function");

  const stateSlots = [];
  let hookCursor = 0;
  const resetHooks = () => {
    hookCursor = 0;
  };
  const pendingEffects = [];
  const portals = [];

  const react = {
    Fragment: Symbol.for("react.fragment"),
    createElement: (type, props, ...children) => ({
      type,
      props: props ?? {},
      children: children.flat(),
    }),
    useState(init) {
      const idx = hookCursor++;
      if (!(idx in stateSlots)) {
        stateSlots[idx] = typeof init === "function" ? init() : init;
      }
      const setState = (next) => {
        stateSlots[idx] = typeof next === "function" ? next(stateSlots[idx]) : next;
      };
      return [stateSlots[idx], setState];
    },
    useEffect(fn) {
      pendingEffects.push(fn);
    },
    useLayoutEffect(fn) {
      pendingEffects.push(fn);
    },
    useMemo: (fn) => fn(),
    useRef(init) {
      const idx = hookCursor++;
      if (!(idx in stateSlots)) stateSlots[idx] = { current: init };
      return stateSlots[idx];
    },
    useCallback: (fn) => fn,
    useSyncExternalStore: (_sub, get) => get(),
  };

  const mod = loadedModule.factory((id) => {
    if (id === "react") return react;
    if (id === "react-dom") {
      return {
        createPortal: (node, container, key) => {
          portals.push({ node, container, key });
          return { $$portal: true, node, container, key };
        },
      };
    }
    throw new Error(`Unexpected require: ${id}`);
  });

  return { mod, resetHooks, pendingEffects, portals };
}

function collectText(node) {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(collectText).join("");
  if (node.children) return collectText(node.children);
  return "";
}

describe("workspace running indicator settings & UI injection", () => {
  it("defaults showWorkspaceRunning to true and persists updates", () => {
    assert.equal(DEFAULT_WEAVE_SETTINGS.showWorkspaceRunning, true);
    assert.equal(normalizeWeaveSettings({ showWorkspaceRunning: false }).showWorkspaceRunning, false);
    assert.equal(normalizeWeaveSettings({ showWorkspaceRunning: "nope" }).showWorkspaceRunning, true);

    const dir = mkdtempSync(join(tmpdir(), "sw-ws-running-"));
    try {
      const file = join(dir, "settings.json");
      const store = new WeaveSettingsStore(file);
      assert.equal(store.get().showWorkspaceRunning, true);
      store.update({ showWorkspaceRunning: false });
      assert.equal(store.get().showWorkspaceRunning, false);

      const reloaded = new WeaveSettingsStore(file);
      assert.equal(reloaded.get().showWorkspaceRunning, false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("renders workspace running pill with count, hover session overview, and view-options toggle", () => {
    const wsWeaveEl = {
      getAttribute: (k) => (k === "data-row-key" ? "workspace:ws-weave" : null),
      closest: () => wsWeaveEl,
      parentElement: null,
    };
    const wsIdleEl = {
      getAttribute: (k) => (k === "data-row-key" ? "workspace:ws-idle" : null),
      closest: () => wsIdleEl,
      parentElement: null,
    };
    const hoverContentEl = {
      className: "JoiKIa_hoverContent",
      querySelector(sel) {
        if (sel.includes("hoverStatus")) return null;
        if (sel.includes("hoverTitle")) return { textContent: "dsh-session-weave" };
        if (sel.includes("hoverTime")) return { textContent: "创建于 2027年1月1日 23:04" };
        if (sel.includes("hoverPath")) return { textContent: "~/dsh-session-weave" };
        return null;
      },
    };
    const viewOptionsEl = {
      className: "viewOptionsMenu",
      textContent: "分组方式 筛选会话",
      querySelector: () => null,
    };

    const headChildren = [];
    const mockDocument = {
      documentElement: {
        className: "",
        getAttribute: () => null,
        setAttribute() {},
      },
      body: {
        className: "",
        getAttribute: () => null,
      },
      visibilityState: "visible",
      head: { appendChild: (n) => headChildren.push(n) },
      getElementById: (id) => headChildren.find((n) => n.id === id) ?? null,
      createElement: (tag) => ({ tagName: tag.toUpperCase(), id: "", textContent: "" }),
      querySelectorAll(sel) {
        if (sel === '[data-row-key^="workspace:"]') return [wsWeaveEl, wsIdleEl];
        if (sel === '[class*="hoverContent"]') return [hoverContentEl];
        if (sel === '[role="menu"]') return [viewOptionsEl];
        return [];
      },
      querySelector() {
        return null;
      },
      addEventListener() {},
      removeEventListener() {},
    };

    const { mod, resetHooks, pendingEffects, portals } = loadClientBundle({
      document: mockDocument,
      window: {
        localStorage: { getItem: () => null, setItem() {} },
        addEventListener() {},
        removeEventListener() {},
      },
      navigator: { language: "zh-CN", platform: "MacIntel" },
    });

    const sessionsSnapshot = {
      phase: "ready",
      ids: ["s1", "s2", "s3", "s4", "s5", "sub1"],
      byId: {
        s1: { id: "s1", title: "检查是否存在 PR", running: true, updatedAt: 200 },
        s2: { id: "s2", title: "优化侧边栏状态同步", running: false, updatedAt: 300 },
        s3: { id: "s3", title: "已归档但残留 running", running: true, updatedAt: 400 },
        s4: { id: "s4", title: "空闲会话", running: false, updatedAt: 100 },
        s5: { id: "s5", title: "仅子智能体运行中", running: false, updatedAt: 250 },
        sub1: { id: "sub1", title: "child", running: true, updatedAt: 260 },
      },
      projectionsBySession: {
        s5: { values: { subagentCatalog: [{ id: "sub1" }] } },
      },
    };
    const workspacesSnapshot = {
      archivedSessionIds: ["s3"],
      items: [
        {
          workspaceId: "ws-weave",
          title: "dsh-session-weave",
          path: "/Users/dev/dsh-session-weave",
          sessionIds: ["s1", "s2", "s3", "s5"],
        },
        {
          workspaceId: "ws-idle",
          title: "whale-work",
          path: "/Users/dev/whale-work",
          sessionIds: ["s4"],
        },
      ],
    };
    const statusMap = new Map([
      ["s2", { running: true }],
      ["sub1", { running: true }],
    ]);

    const registeredSlots = [];
    const ctx = {
      slots: {
        inject(_name, cb) {
          cb();
          return () => {};
        },
        register(opts, component) {
          registeredSlots.push({ opts, component });
          return () => {};
        },
      },
      sessions: {
        list: {
          getSnapshot: () => sessionsSnapshot,
          subscribe: () => () => {},
        },
      },
      layout: {
        panelInfo: {
          getSnapshot: () => ({ activePanelId: null }),
          subscribe: () => () => {},
        },
      },
      get(name) {
        if (name === "workspaces") {
          return {
            list: {
              getSnapshot: () => workspacesSnapshot,
              subscribe: () => () => {},
            },
          };
        }
        if (name === "uiSession") {
          return {
            sessionStatus: {
              getSnapshot: () => statusMap,
              subscribe: () => () => {},
            },
          };
        }
        return undefined;
      },
      effect() {},
    };

    mod.apply(ctx);

    const overlayReg = registeredSlots.find((r) => r.opts.name === "shell.overlay");
    assert.ok(overlayReg, "shell.overlay slot must be registered");

    const overlayProps = overlayReg.opts.inject();
    const renderTree = (el) => {
      if (!el || typeof el !== "object") return el;
      if (typeof el.type === "function") {
        // Render only view-options injector and workspace running overlay
        if (
          el.type.name === "WeaveViewOptionsMenuInjector" ||
          el.type.name === "WeaveWorkspaceRunningOverlay"
        ) {
          return el.type(el.props);
        }
        return null;
      }
      if (Array.isArray(el.children)) {
        return el.children.map(renderTree);
      }
      return el;
    };

    // Pass 1: mount & run effects to populate DOM refs
    resetHooks();
    const tree1 = overlayReg.component(overlayProps);
    renderTree(tree1);
    while (pendingEffects.length > 0) {
      const fn = pendingEffects.shift();
      fn();
    }

    // Pass 2: re-render with populated workspaceRows, hoverCard, and viewOptions viewport
    portals.length = 0;
    resetHooks();
    const tree2 = overlayReg.component(overlayProps);
    renderTree(tree2);

    const pillPortals = portals.filter((p) => p.key?.startsWith("ws-pill:"));
    assert.equal(pillPortals.length, 1, "Only active workspace ws-weave should receive a pill");
    assert.equal(pillPortals[0].container, wsWeaveEl);
    assert.equal(pillPortals[0].node.props.className, "sw-ws-running-pill");
    assert.equal(collectText(pillPortals[0].node), "3");

    const hoverPortals = portals.filter((p) => p.key?.startsWith("ws-hover:"));
    assert.equal(hoverPortals.length, 1, "Workspace hover card should receive running overview");
    assert.equal(hoverPortals[0].container, hoverContentEl);
    const hoverText = collectText(hoverPortals[0].node);
    assert.ok(hoverText.includes("正在运行 · 3"), `Expected running header, got: ${hoverText}`);
    assert.ok(hoverText.includes("优化侧边栏状态同步"));
    assert.ok(hoverText.includes("仅子智能体运行中"));
    assert.ok(hoverText.includes("检查是否存在 PR"));
    assert.ok(!hoverText.includes("已归档但残留 running"), "Archived session must be excluded");

    const voptPortal = portals.find((p) => p.container === viewOptionsEl);
    assert.ok(voptPortal, "View options menu portal should be rendered");
    const voptText = collectText(voptPortal.node);
    assert.ok(voptText.includes("工作区运行状态"), "View options menu must include 工作区运行状态 toggle");
  });
});
