import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { SqliteGraphStore } from "../lib/store/sqlite-store.js";
import { WeaveService } from "../lib/services/weave-service.js";
import { hybridSearchSessions } from "../lib/indexer/search.js";

describe("Graph node open-session: Mac Cmd+click, Win Alt+click & archived session guard", () => {
  it("propagates archived flag across summaries, search, subgraph, and overview", async () => {
    const store = new SqliteGraphStore(":memory:");
    await store.init();
    try {
      const service = new WeaveService({ store });
      await service.indexSessionRuleBased({
        sessionId: "s-active",
        workspaceId: "ws-1",
        title: "活跃 Redis 会话",
        texts: ["排查 Redis 超时"],
        updatedAt: 2000,
      });
      await service.indexSessionRuleBased({
        sessionId: "s-archived",
        workspaceId: "ws-1",
        title: "归档 Redis 会话",
        texts: ["历史 Redis 排查"],
        parentSessionId: "s-active",
        lineageRelation: "forked_from",
        updatedAt: 1500,
      });
      store.syncArchivedSessions(new Set(["s-archived"]));

      const sums = store.getSessionSummaries(["s-active", "s-archived"]);
      assert.equal(sums["s-active"]?.archived, false);
      assert.equal(sums["s-archived"]?.archived, true);

      const searchRes = await hybridSearchSessions(store, {
        query: "Redis",
        includeArchived: true,
        limit: 10,
      });
      assert.equal(searchRes.hits.find((h) => h.sessionId === "s-active")?.archived, false);
      assert.equal(searchRes.hits.find((h) => h.sessionId === "s-archived")?.archived, true);

      const sub = await store.querySubgraph({
        seedSessionIds: ["s-active"],
        workspaceId: "ws-1",
        maxHops: 1,
        includeArchived: true,
      });
      assert.equal(sub.nodes.find((n) => n.sessionId === "s-archived")?.archived, true);

      const ov = await store.queryGraphOverview({ includeArchived: true, limit: 10 });
      assert.equal(ov.sessions.find((s) => s.sessionId === "s-active")?.archived, false);
      assert.equal(ov.sessions.find((s) => s.sessionId === "s-archived")?.archived, true);
    } finally {
      await store.close();
    }
  });

  it("supports Mac Cmd+click and Windows Alt+click to open active sessions, shows platform hints, and disables opening archived sessions", () => {
    const bundleCode = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
    let loadedModule = null;
    vm.runInNewContext(bundleCode, {
      window: {
        __ModuleLoader__: {
          load(entry) {
            loadedModule = entry;
          },
        },
        addEventListener() {},
        removeEventListener() {},
      },
      console,
      setTimeout,
      clearTimeout,
    });
    assert.ok(loadedModule);

    let hookValues = [];
    let hookIdx = 0;
    const reactStub = {
      Fragment: Symbol("Fragment"),
      createElement(type, props, ...children) {
        return {
          type,
          props: props ?? {},
          children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
        };
      },
      useState(init) {
        const i = hookIdx++;
        if (!(i in hookValues)) {
          hookValues[i] = typeof init === "function" ? init() : init;
        }
        return [
          hookValues[i],
          (next) => {
            hookValues[i] = typeof next === "function" ? next(hookValues[i]) : next;
          },
        ];
      },
      useEffect() {},
      useLayoutEffect() {},
      useMemo(fn) {
        return fn();
      },
      useRef(init) {
        const i = hookIdx++;
        if (!(i in hookValues)) hookValues[i] = { current: init };
        return hookValues[i];
      },
      useCallback(fn) {
        return fn;
      },
      useSyncExternalStore(_sub, get) {
        return get();
      },
    };

    const clientExports = loadedModule.factory((id) => {
      if (id === "react") return reactStub;
      if (id === "react-dom") return { createPortal: (node) => node };
      throw new Error(`Unexpected require: ${id}`);
    });

    // 1. Host guard blocks archived sessions & catches thrown errors safely
    const slots = [];
    const openedHostIds = [];
    clientExports.apply({
      slots: {
        inject(_name, cb) {
          cb();
          return () => {};
        },
        register(opts, comp) {
          slots.push({ opts, comp });
          return () => {};
        },
      },
      get(name) {
        if (name === "workspaces") {
          return { list: { getSnapshot: () => ({ archivedSessionIds: ["s-arch"] }) } };
        }
        return undefined;
      },
      uiWorkspace: {
        openSession(sid) {
          if (sid === "s-boom") throw new Error("sessions.retain: unknown session s-boom");
          openedHostIds.push(sid);
        },
      },
    });

    const overlayInjected = slots.find((s) => s.opts.name === "shell.overlay").opts.inject();
    assert.equal(overlayInjected.isSessionArchived("s-arch"), true);
    assert.equal(overlayInjected.isSessionArchived("s-ok"), false);
    assert.equal(overlayInjected.openSession("s-arch").ok, false);
    assert.equal(overlayInjected.openSession("s-boom").ok, false);
    assert.equal(overlayInjected.openSession("s-ok").ok, true);
    assert.deepEqual(openedHostIds, ["s-ok"]);

    // 2. Render WeaveOverlayModal on Mac with one active and one archived DSH session node
    const modalOpened = [];
    const controller = {
      subscribe: () => () => {},
      getSnapshot: () => ({ open: true, view: "graph", focusMode: "overview", openNonce: 1 }),
      open() {},
      close() {},
      setView() {},
      setCenter() {},
    };
    const renderModal = (isMac = true) => {
      hookIdx = 0;
      return clientExports.WeaveOverlayModal({
        controller,
        embedded: true,
        isMac,
        isSessionArchived: (sid) => sid === "s-arch",
        openSession: (sid) => {
          modalOpened.push(sid);
          return { ok: true };
        },
      });
    };

    renderModal(true);
    const overviewHookIdx = hookValues.findIndex(
      (v) => v && typeof v === "object" && Array.isArray(v.hubs) && Array.isArray(v.sessions) && Array.isArray(v.links),
    );
    assert.ok(overviewHookIdx >= 0, "overview state hook must be present");
    hookValues[overviewHookIdx] = {
      hubs: [{ id: "ent:redis", kind: "entity", label: "#Redis", sublabel: "service", sessionCount: 2 }],
      sessions: [
        { sessionId: "s-ok", workspaceId: "ws-1", archived: false, title: "活跃会话", summary: "", decision: "", files: [], updatedAt: 2000 },
        { sessionId: "s-arch", workspaceId: "ws-1", archived: true, title: "归档会话", summary: "", decision: "", files: [], updatedAt: 1000 },
      ],
      links: [
        { fromId: "ent:redis", toId: "s-ok", relation: "has_entity", provenance: "rule", confidence: 0.9, pinned: false },
        { fromId: "ent:redis", toId: "s-arch", relation: "has_entity", provenance: "rule", confidence: 0.9, pinned: false },
      ],
    };

    const collect = (node, pred, out = []) => {
      if (!node || typeof node !== "object") return out;
      if (typeof node.type === "function") {
        return collect(node.type(node.props ?? {}), pred, out);
      }
      if (pred(node)) out.push(node);
      if (Array.isArray(node.children)) {
        for (const c of node.children) collect(c, pred, out);
      }
      return out;
    };

    const tree1 = renderModal(true);
    const nodeGroups = collect(tree1, (n) => n.type === "g" && typeof n.props?.onContextMenu === "function");
    const activeGroup = nodeGroups.find((g) => g.props.key === "sess:s-ok");
    const archivedGroup = nodeGroups.find((g) => g.props.key === "sess:s-arch");
    assert.ok(activeGroup && archivedGroup, "both active and archived session nodes must render");

    // Mac Cmd+click on active node opens the session
    activeGroup.props.onClick({ metaKey: true, ctrlKey: false, shiftKey: false, preventDefault() {}, stopPropagation() {} });
    assert.deepEqual(modalOpened, ["s-ok"]);

    // Mac Cmd+click on archived node does NOT open the session
    archivedGroup.props.onClick({ metaKey: true, ctrlKey: false, shiftKey: false, preventDefault() {}, stopPropagation() {} });
    assert.deepEqual(modalOpened, ["s-ok"], "archived session must not open on Cmd+click");

    // Right-click on active node -> menu item "打开会话" enabled with "⌘+单击" hint on Mac
    activeGroup.props.onContextMenu({ clientX: 200, clientY: 200, preventDefault() {}, stopPropagation() {} });
    const treeActiveMenuMac = renderModal(true);
    const activeOpenItemMac = collect(
      treeActiveMenuMac,
      (n) => n.type === "button" && n.props?.role === "menuitem" && n.children?.[0]?.children?.[0] === "打开会话",
    )[0];
    assert.ok(activeOpenItemMac, "active session context menu must include 打开会话");
    assert.equal(activeOpenItemMac.props.disabled, false);
    assert.equal(activeOpenItemMac.children[1].children[0], "⌘+单击");

    // Non-Mac (Windows/Linux) Alt+click opens active session, blocks archived session, and shows "Alt+单击" hint
    const treeWin = renderModal(false);
    const winNodeGroups = collect(treeWin, (n) => n.type === "g" && typeof n.props?.onContextMenu === "function");
    const winActiveGroup = winNodeGroups.find((g) => g.props.key === "sess:s-ok");
    const winArchivedGroup = winNodeGroups.find((g) => g.props.key === "sess:s-arch");
    winActiveGroup.props.onClick({ metaKey: false, ctrlKey: false, altKey: true, shiftKey: false, preventDefault() {}, stopPropagation() {} });
    assert.deepEqual(modalOpened, ["s-ok", "s-ok"], "Windows Alt+click must open active session");
    winArchivedGroup.props.onClick({ metaKey: false, ctrlKey: false, altKey: true, shiftKey: false, preventDefault() {}, stopPropagation() {} });
    assert.deepEqual(modalOpened, ["s-ok", "s-ok"], "Windows Alt+click must NOT open archived session");

    winActiveGroup.props.onContextMenu({ clientX: 200, clientY: 200, preventDefault() {}, stopPropagation() {} });
    const treeActiveMenuNonMac = renderModal(false);
    const activeOpenItemNonMac = collect(
      treeActiveMenuNonMac,
      (n) => n.type === "button" && n.props?.role === "menuitem" && n.children?.[0]?.children?.[0] === "打开会话",
    )[0];
    assert.equal(activeOpenItemNonMac.children[1].children[0], "Alt+单击");

    // Right-click on archived node -> menu item "打开会话" disabled with "已归档" hint
    archivedGroup.props.onContextMenu({ clientX: 200, clientY: 200, preventDefault() {}, stopPropagation() {} });
    const treeArchivedMenu = renderModal(true);
    const archivedOpenItem = collect(
      treeArchivedMenu,
      (n) => n.type === "button" && n.props?.role === "menuitem" && n.children?.[0]?.children?.[0] === "打开会话",
    )[0];
    assert.ok(archivedOpenItem, "archived session context menu must include disabled 打开会话");
    assert.equal(archivedOpenItem.props.disabled, true);
    assert.equal(archivedOpenItem.children[1].children[0], "已归档");
    archivedOpenItem.props.onClick();
    assert.deepEqual(modalOpened, ["s-ok", "s-ok"], "clicking disabled archived menu item must not open session");

    // Inspector header also disables open button for archived session
    const inspectorBtns = collect(
      treeArchivedMenu,
      (n) => n.type === "button" && n.props?.className === "sw-link-btn" && n.children?.[0] === "已归档",
    );
    assert.equal(inspectorBtns.length, 1);
    assert.equal(inspectorBtns[0].props.disabled, true);
  });
});
