import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import { Context } from "@deepseek-ai/cordis";
import * as weavePlugin from "../lib/index.js";
import { SqliteGraphStore } from "../lib/store/sqlite-store.js";
import { WeaveService } from "../lib/services/weave-service.js";
import { LlmSessionSummarizer } from "../lib/services/llm-summarizer.js";
import { createManageSessionTagsTool, createReadWeaveSessionTool } from "../lib/services/reference-context.js";
import { WeaveSettingsStore } from "../lib/services/settings-store.js";
import { registerWeaveApi } from "../lib/api.js";
import { createNativeSearchProvider, createWeaveHostRuntime } from "../lib/host-runtime.js";

describe("Host /api/session-weave/* routes, client bundle loader, settings opt-out & rebuild", () => {
  it("routes all 13 endpoints over connection.fetch, validates envelopes, purges opt-out workspaces, and preserves curation across rebuild", async () => {
    const store = new SqliteGraphStore(":memory:");
    await store.init();

    const service = new WeaveService({ store, defaultMaxReferences: 3 });
    await service.indexSessionRuleBased({
      sessionId: "s-a",
      workspaceId: "ws-main",
      title: "排查 Redis 测试环境连接问题",
      texts: ["确认 Redis 连接池在 测试环境 与 构建流水线 中正常释放"],
      updatedAt: 2000,
    });
    await service.indexSessionRuleBased({
      sessionId: "s-b",
      workspaceId: "ws-main",
      title: "构建流水线 Redis 回归验证",
      texts: ["回归 测试环境 Redis 连接与 构建流水线"],
      parentSessionId: "s-a",
      lineageRelation: "forked_from",
      updatedAt: 2100,
    });
    await service.indexSessionRuleBased({
      sessionId: "s-priv",
      workspaceId: "ws-private",
      title: "私密财务核对",
      texts: ["不应在 opt-out 后出现"],
      updatedAt: 2200,
    });

    const routes = new Map();
    const disposeApi = registerWeaveApi(
      {
        fetch: {
          register(route) {
            routes.set(route.path, route);
            return () => routes.delete(route.path);
          },
        },
      },
      service,
    );

    async function callApi(endpoint, payload = {}) {
      const method = `session-weave/${endpoint}`;
      const route = routes.get(`/api/${method}`);
      assert.ok(route, `Route /api/${method} must be registered`);
      const req = new Request(`http://localhost/api/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "client-request",
          rpcId: "rpc-test-1",
          method,
          payload,
        }),
      });
      const resp = await route.fetch(req);
      assert.equal(resp.status, 200);
      const env = await resp.json();
      assert.equal(env.type, "server-response");
      return env.result;
    }

    // 1. Health, Workspaces, Ego Subgraph (without workspaceId), & Graph Overview
    const h = await callApi("health");
    assert.equal(h.ok, true);
    assert.equal(h.value.stats.activeSessions, 3);

    const egoNoWs = await callApi("subgraph", {
      seedSessionIds: ["s-a"],
      workspaceId: "",
      maxHops: 2,
    });
    assert.equal(egoNoWs.ok, true);
    assert.ok(
      egoNoWs.value.nodes.some((n) => n.sessionId === "s-b"),
      "subgraph with empty workspaceId must auto-infer seed workspace and return related sessions",
    );

    const ov = await callApi("graph_overview", {});
    assert.equal(ov.ok, true);
    assert.ok(ov.value.hubs.length >= 1, "graph_overview must return entity hubs");
    assert.ok(ov.value.sessions.length >= 2, "graph_overview must return connected sessions");
    assert.ok(ov.value.links.length >= 2, "graph_overview must return hub-to-session links");

    // Search-driven graph overview (sessionIds + queryLabel)
    const searchOv = await callApi("graph_overview", {
      sessionIds: ["s-a", "s-b"],
      queryLabel: "构建流水线",
    });
    assert.equal(searchOv.ok, true);
    assert.equal(searchOv.value.sessions.length, 2);
    assert.ok(searchOv.value.links.length >= 2);

    const ws = await callApi("workspaces");
    assert.equal(ws.ok, true);
    assert.equal(ws.value.workspaces.length, 2);

    // 2. Hover meta
    const hv = await callApi("hover_meta", { sessionIds: ["s-a"] });
    assert.equal(hv.ok, true);
    assert.ok(hv.value.items["s-a"].tags.length >= 1);

    // 3. Curate: pin lineage edge
    const pin = await callApi("curate", {
      op: "pin_edge",
      edgeKey: {
        srcType: "session",
        srcId: "s-b",
        relation: "forked_from",
        dstType: "session",
        dstId: "s-a",
      },
      pinned: true,
    });
    assert.equal(pin.ok, true);

    // 4. Opt-out ws-private -> immediately purges its summaries
    const upd = await callApi("settings_update", {
      optOutWorkspaces: ["ws-private"],
    });
    assert.equal(upd.ok, true);
    const searchPriv = await callApi("search", { query: "财务" });
    assert.equal(searchPriv.ok, true);
    assert.equal(searchPriv.value.hits.length, 0);

    // 5. Export signed snapshot
    const exp = await callApi("export_snapshot");
    assert.equal(exp.ok, true);
    assert.equal(exp.value.formatVersion, 1);
    assert.equal(exp.value.checksumSha256.length, 64);

    // 6. Rebuild replays curation log cleanly
    const reb = await callApi("rebuild");
    assert.equal(reb.ok, true);
    assert.equal(reb.value.replayedCurationOps, 1);

    // 7. Reject malformed HTTP requests (415 & 400)
    const healthRoute = routes.get("/api/session-weave/health");
    const badCt = await healthRoute.fetch(
      new Request("http://localhost/api/session-weave/health", { method: "POST", body: "{}" }),
    );
    assert.equal(badCt.status, 415);

    const badEnv = await healthRoute.fetch(
      new Request("http://localhost/api/session-weave/health", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "wrong" }),
      }),
    );
    assert.equal(badEnv.status, 400);

    disposeApi();
    assert.equal(routes.size, 0);
    await store.close();
  });

  it("loads built lib/client.js via window.__ModuleLoader__, registers all real DSH list slots, and uses 3-arg rpc.call('/api', ...)", async () => {
    const bundleCode = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
    let loadedModule = null;

    const sandbox = {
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
    };

    vm.runInNewContext(bundleCode, sandbox);
    assert.ok(loadedModule, "client bundle must call window.__ModuleLoader__.load");
    assert.equal(loadedModule.id, "@nz_in_dva/dsh-session-weave");

    const reactStub = {
      Fragment: Symbol("Fragment"),
      createElement: (...args) => ({ args }),
      useState: (v) => [v, () => {}],
      useEffect: () => {},
      useLayoutEffect: () => {},
      useRef: (v) => ({ current: v }),
      useCallback: (fn) => fn,
      useSyncExternalStore: (_sub, get) => get(),
    };

    const clientExports = loadedModule.factory((id) => {
      if (id === "react") return reactStub;
      if (id === "react-dom") return { createPortal: (node) => node };
      throw new Error(`Unexpected runtime require in client bundle: ${id}`);
    });

    assert.equal(typeof clientExports.apply, "function");
    assert.ok(Array.isArray(clientExports.inject));
    assert.ok(clientExports.inject.includes("slots"));
    assert.ok(clientExports.inject.includes("connection"));

    const registeredSlots = [];
    const rpcCalls = [];
    const registeredShortcuts = [];
    clientExports.apply({
      slots: {
        inject(_slotName, cb) {
          cb();
          return () => {};
        },
        register(opts, comp) {
          registeredSlots.push({ opts, comp });
          return () => {};
        },
      },
      get(name) {
        if (name === "shortcuts") {
          return {
            register(cmd) {
              registeredShortcuts.push(cmd);
              return () => {};
            },
          };
        }
        return undefined;
      },
      connection: {
        rpc: {
          async call(channel, method, payload) {
            rpcCalls.push({ channel, method, payload });
            return { ok: true, value: { items: {} } };
          },
        },
      },
      uiWorkspace: { openSession() {} },
    });

    // Verify DSH 0.4.0 standard ShortcutCommand registration (normalize VM realm prototypes via JSON)
    assert.equal(registeredShortcuts.length, 1);
    const weaveShortcut = registeredShortcuts[0];
    assert.equal(weaveShortcut.id, "session-weave.toggle-overlay");
    assert.equal(typeof weaveShortcut.label, "function");
    assert.ok(Array.isArray(weaveShortcut.aliases) && weaveShortcut.aliases.length > 0);
    assert.deepEqual(Object.keys(weaveShortcut.defaults).sort(), [
      "desktop:linux",
      "desktop:macos",
      "desktop:windows",
      "web:macos",
      "web:windows",
    ]);
    assert.deepEqual(JSON.parse(JSON.stringify(weaveShortcut.defaults["desktop:macos"])), {
      code: "KeyG",
      modifiers: ["primary", "shift"],
    });
    assert.deepEqual([...weaveShortcut.regions], ["page", "editable"]);
    assert.deepEqual([...weaveShortcut.modals], ["sidebar"]);
    const shortcutRes = weaveShortcut.resolve({ region: "page", modal: null });
    assert.equal(shortcutRes.status, "handled");
    assert.equal(typeof shortcutRes.run, "function");

    const names = registeredSlots.map((r) => r.opts.name);
    for (const expected of [
      "sidebar.session.row.trailing",
      "sidebar.session.row.hover",
      "sidebar.workspaces.session.row.action",
      "sidebar.workspaces.session.menu.item",
      "conversation.input.left",
      "sidebar.panellist",
      "main",
      "shell.overlay",
      "settings.section",
      "settings.section.icon",
    ]) {
      assert.ok(names.includes(expected), `Client must register real list slot: ${expected}`);
    }

    // Verify hover cache microtask-batches multiple ensure() calls into ONE 3-arg rpc.call("/api", "session-weave/hover_meta", ...)
    const hoverReg = registeredSlots.find((r) => r.opts.name === "sidebar.session.row.hover");
    const injected = hoverReg.opts.inject();
    rpcCalls.length = 0;
    injected.hoverCache.ensure("sess-1");
    injected.hoverCache.ensure("sess-2");
    await new Promise((r) => setTimeout(r, 10));
    const hoverCalls = rpcCalls.filter((c) => c.method === "session-weave/hover_meta");
    assert.equal(hoverCalls.length, 1);
    assert.equal(hoverCalls[0].channel, "/api");
    assert.deepEqual([...hoverCalls[0].payload.sessionIds], ["sess-1", "sess-2"]);

    // Verify independent Weave session context-menu section (`sidebar.workspaces.session.menu.item`) + hoverCache.invalidate() refresh
    const liveTags = { "sess-2": ["测试环境"] };
    const summarizeCalls = [];
    const notices = [];
    let menuDismissed = 0;
    const secondSlots = [];
    clientExports.apply({
      slots: {
        inject(_name, cb) {
          cb();
          return () => {};
        },
        register(opts, comp) {
          secondSlots.push({ opts, comp });
          return () => {};
        },
      },
      get(name) {
        if (name === "contextMenus") {
          return {
            close() {
              menuDismissed++;
            },
            notify(text, success) {
              notices.push({ text, success });
            },
          };
        }
        return undefined;
      },
      connection: {
        rpc: {
          async call(_channel, method, payload) {
            if (method === "session-weave/hover_meta") {
              const items = {};
              for (const sid of payload.sessionIds ?? []) {
                items[sid] = {
                  summary: "",
                  tags: [...(liveTags[sid] ?? [])],
                  tagItems: (liveTags[sid] ?? []).map((n) => ({ name: n, kind: "concept" })),
                };
              }
              return { ok: true, value: { items } };
            }
            if (method === "session-weave/curate" && payload?.op === "summarize_session") {
              summarizeCalls.push(payload);
              return { ok: true, value: { summary: "AI 概括完成" } };
            }
            return { ok: true, value: {} };
          },
        },
      },
      uiWorkspace: { openSession() {} },
    });

    const menuSlot = secondSlots.find((r) => r.opts.name === "sidebar.workspaces.session.menu.item");
    assert.ok(menuSlot, "Must register independent Weave section on sidebar.workspaces.session.menu.item");
    const menuInjected = menuSlot.opts.inject();
    const overlayInjected = secondSlots.find((r) => r.opts.name === "shell.overlay").opts.inject();
    const renderedMenu = menuSlot.comp({
      ...menuInjected,
      sessionId: "sess-2",
      displayTitle: "会话2",
      useMenuOpenState: () => [true, () => {}],
    });
    // Children: [sep, label(会话增强 + Weave), btn(管理标签), btn(AI 概括此会话摘要)]
    const menuChildren = renderedMenu.args.slice(2);
    const manageBtn = menuChildren.find((c) => c?.args?.[1]?.role === "menuitem" && c?.args?.[3]?.args?.[2] === "管理标签");
    const summarizeBtn = menuChildren.find((c) => c?.args?.[1]?.role === "menuitem" && c?.args?.[3]?.args?.[2] === "AI 概括此会话摘要");
    assert.ok(manageBtn, "Weave context-menu section must include 管理标签");
    assert.ok(summarizeBtn, "Weave context-menu section must include AI 概括此会话摘要");

    manageBtn.args[1].onClick({ stopPropagation() {} });
    assert.equal(overlayInjected.tagEditor.getSnapshot().sessionId, "sess-2");
    assert.equal(overlayInjected.tagEditor.getSnapshot().title, "会话2");

    summarizeBtn.args[1].onClick({ stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(summarizeCalls.length, 1);
    assert.equal(summarizeCalls[0].sessionId, "sess-2");
    assert.equal(summarizeCalls[0].force, true);
    assert.ok(menuDismissed >= 2);
    assert.ok(notices.some((n) => n.success === true));

    // hoverCache.invalidate("sess-2") must keep previous tags during background fetch (zero collapse) then update automatically
    const hc = overlayInjected.hoverCache;
    hc.ensure("sess-2");
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(hc.get("sess-2")?.tags, ["测试环境"]);
    liveTags["sess-2"] = ["测试环境", "新标签"];
    hc.invalidate("sess-2");
    assert.deepEqual(hc.get("sess-2")?.tags, ["测试环境"]);
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(hc.get("sess-2")?.tags, ["测试环境", "新标签"]);
  });

  it("mounts host plugin inside a real @deepseek-ai/cordis Context and registers /api/session-weave/rebuild", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sw-cordis-"));
    try {
      const ctx = new Context();
      const routes = new Map();
      ctx.provide("connection", {
        fetch: {
          register(route) {
            routes.set(route.path, route);
            return () => routes.delete(route.path);
          },
        },
      });
      ctx.provide("sessionQuery", {
        async listSessions() {
          return [];
        },
        async readTitleSnapshots() {
          return [];
        },
      });
      ctx.provide("workspaceRegistry", { archivedSessionIds: [] });

      const fiber = ctx.plugin(weavePlugin, {
        dbPath: join(dir, "graph.db"),
        settingsPath: join(dir, "settings.json"),
        conchDbPath: join(dir, "missing-conch.sqlite"),
        enableConchSync: false,
      });
      await fiber;

      assert.ok(routes.has("/api/session-weave/health"), "Cordis must mount host plugin and register health route");
      assert.ok(routes.has("/api/session-weave/rebuild"), "Cordis must mount host plugin and register rebuild route");

      // Wait briefly for async store.init() to finish, then hit /api/session-weave/health
      await new Promise((r) => setTimeout(r, 30));
      const req = new Request("http://localhost/api/session-weave/health", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "client-request",
          rpcId: "cordis-test-1",
          method: "session-weave/health",
          payload: {},
        }),
      });
      const resp = await routes.get("/api/session-weave/health").fetch(req);
      assert.equal(resp.status, 200);
      const env = await resp.json();
      assert.equal(env.result.ok, true);

      await fiber.dispose();
      assert.equal(routes.size, 0, "Disposing Cordis fiber must clean up all routes");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("bundles lib/host-runtime.js as self-contained ESM and hot-reloads on atomic file swap & dev_reload without restarting Cordis", async () => {
    const runtimeCode = readFileSync(new URL("../lib/host-runtime.js", import.meta.url), "utf8");
    const relativeImportMatches = runtimeCode.match(/from\s+["']\.\.?\//g);
    assert.equal(
      relativeImportMatches,
      null,
      `lib/host-runtime.js must bundle all local modules with zero relative imports, found: ${relativeImportMatches}`,
    );

    const dir = mkdtempSync(join(tmpdir(), "sw-hotreload-"));
    const runtimeFile = join(dir, "host-runtime.js");
    const makeStubRuntime = (marker) => `
      export function createWeaveHostRuntime() {
        let disposed = false;
        return {
          service: {},
          ready: Promise.resolve(),
          async call(endpoint) {
            return { ok: true, value: { marker: ${JSON.stringify(marker)}, endpoint, disposed } };
          },
          async dispose() {
            disposed = true;
          },
        };
      }
    `;

    try {
      writeFileSync(runtimeFile, makeStubRuntime("v1"), "utf8");

      const ctx = new Context();
      const routes = new Map();
      ctx.provide("connection", {
        fetch: {
          register(route) {
            routes.set(route.path, route);
            return () => routes.delete(route.path);
          },
        },
      });
      ctx.provide("sessionQuery", {
        async listSessions() {
          return [];
        },
        async readTitleSnapshots() {
          return [];
        },
      });
      ctx.provide("workspaceRegistry", { archivedSessionIds: [] });

      const fiber = ctx.plugin(weavePlugin, {
        runtimeModulePath: runtimeFile,
        hotReload: true,
      });
      await fiber;

      const postRpc = async (endpoint) => {
        const method = `session-weave/${endpoint}`;
        const resp = await routes.get(`/api/${method}`).fetch(
          new Request(`http://localhost/api/${method}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              type: "client-request",
              rpcId: `hr-${Date.now()}`,
              method,
              payload: {},
            }),
          }),
        );
        assert.equal(resp.status, 200);
        return (await resp.json()).result;
      };

      // 1. Initial load serves v1
      const r1 = await postRpc("health");
      assert.equal(r1.ok, true);
      assert.equal(r1.value.marker, "v1");

      // 2. Atomic renameSync swap (simulating scripts/dev-sync.mjs on macOS) auto-reloads v2
      const tmpV2 = join(dir, ".host-runtime.js.tmp");
      writeFileSync(tmpV2, makeStubRuntime("v2"), "utf8");
      renameSync(tmpV2, runtimeFile);

      let marker = "v1";
      for (let i = 0; i < 20; i++) {
        await new Promise((r) => setTimeout(r, 40));
        const res = await postRpc("health");
        if (res.ok && res.value.marker === "v2") {
          marker = res.value.marker;
          break;
        }
      }
      assert.equal(marker, "v2", "Watcher must detect atomic renameSync and hot-swap to v2");

      // 3. Broken syntax on disk keeps previous v2 runtime alive (zero downtime)
      const tmpBad = join(dir, ".host-runtime.js.bad");
      writeFileSync(tmpBad, "export function broken( {", "utf8");
      renameSync(tmpBad, runtimeFile);
      const reloadBad = await postRpc("dev_reload");
      assert.equal(reloadBad.ok, true);
      assert.equal(reloadBad.value.swapped, false);
      const rStillV2 = await postRpc("health");
      assert.equal(rStillV2.ok, true);
      assert.equal(rStillV2.value.marker, "v2", "Failed reload must keep previous runtime active");

      // 4. Explicit dev_reload recovers cleanly to v3
      const tmpV3 = join(dir, ".host-runtime.js.v3");
      writeFileSync(tmpV3, makeStubRuntime("v3"), "utf8");
      renameSync(tmpV3, runtimeFile);
      const reloadV3 = await postRpc("dev_reload");
      assert.equal(reloadV3.ok, true);
      assert.equal(reloadV3.value.swapped, true);
      const r3 = await postRpc("health");
      assert.equal(r3.ok, true);
      assert.equal(r3.value.marker, "v3");

      await fiber.dispose();
      assert.equal(routes.size, 0, "Disposing Cordis fiber must unregister all routes including dev_reload");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("filters ephemeral/archived-empty workspaces and aligns displayName with workspaceRegistry.list()", async () => {
    const store = new SqliteGraphStore(":memory:");
    await store.init();

    const service = new WeaveService({
      store,
      workspaceRegistry: {
        list: () => [
          { id: "ws-relay", title: "Agent 通知", path: "/Users/demo/.dsh/agent-relay/conversations" },
          { id: "ws-proj", title: "mem-poc", path: "/Users/demo/code/mem-poc" },
        ],
      },
    });

    await service.indexSessionRuleBased({
      sessionId: "s-relay",
      workspaceId: "/Users/demo/.dsh/agent-relay/conversations",
      title: "Claude-架构评审-通知",
      texts: ["测试通知"],
      updatedAt: 3000,
    });
    await service.indexSessionRuleBased({
      sessionId: "s-tmp",
      workspaceId: "/var/folders/vx/r3ygkr1s63ngh8rrmm360fdm0000gn/T/omb-acp-memory-123",
      title: "临时测试会话",
      texts: ["临时数据"],
      updatedAt: 3100,
    });
    await service.indexSessionRuleBased({
      sessionId: "s-unregistered",
      workspaceId: "/Users/demo/.openmausbot/workspaces/abc",
      title: "后台机器人",
      texts: ["不应出现在注册工作区中"],
      updatedAt: 3200,
    });

    const res = await service.call("workspaces", {});
    assert.equal(res.ok, true);
    const list = res.value.workspaces;
    assert.equal(list.length, 1);
    assert.equal(list[0].workspaceId, "/Users/demo/.dsh/agent-relay/conversations");
    assert.equal(list[0].displayName, "Agent 通知");

    await store.close();
  });

  it("summarizes sessions via host ctx.llm prepareCall/stream, persists across rebuild, and serves summarySource='llm'", async () => {
    const store = new SqliteGraphStore(":memory:");
    await store.init();

    let llmCalls = 0;
    let capturedPrompt = "";
    const llmStub = {
      async prepareCall(cfg) {
        llmCalls++;
        return {
          config: cfg,
          async *stream(opts) {
            capturedPrompt = opts.messages?.[0]?.content?.[0]?.text ?? "";
            yield {
              type: "text-delta",
              text: JSON.stringify({
                summary: "排查课堂整理接口未传递 liveId 字段并补充回归测试",
                decision: "已在入库层透传 liveId 并验证通过",
              }),
            };
            yield { type: "finish" };
          },
        };
      },
    };
    const defaultModelStub = {
      currentSelection: () => ({ provider: "deepseek-official", model: "deepseek-chat" }),
    };
    const sessionQueryStub = {
      async readSession(id) {
        return {
          header: { id, workspaceId: "ws-main" },
          events: [
            { seq: 1, type: "user/message", data: { source: { kind: "user" }, content: [{ type: "text", text: "第1轮：帮我查下课堂整理 liveId，token cb2e1610687a1e680912930d5c012345" }] } },
            { seq: 2, type: "assistant/message", data: { message: { role: "assistant", content: [{ type: "text", text: "第1轮助手：确认接口缺少 liveId 透传。" }] } } },
            { seq: 3, type: "user/message", data: { source: { kind: "user" }, content: [{ type: "text", text: "第2轮：那你帮我改完并跑回归吧" }] } },
            { seq: 4, type: "assistant/message", data: { message: { role: "assistant", content: [{ type: "text", text: "第2轮助手：已修改入库层透传 liveId 并通过回归验证。" }] } } },
          ],
        };
      },
    };

    const llmSummarizer = new LlmSessionSummarizer({
      store,
      sessionQuery: sessionQueryStub,
      getLlm: () => llmStub,
      getDefaultModel: () => defaultModelStub,
    });
    const service = new WeaveService({ store, llmSummarizer });

    await service.indexSessionRuleBased({
      sessionId: "s-llm-1",
      workspaceId: "ws-main",
      title: "课堂整理是否传递 liveId",
      texts: ["帮我查下课堂整理是不是没传 liveId"],
      updatedAt: 5000,
    });

    const first = await service.call("curate", { op: "summarize_session", sessionId: "s-llm-1" });
    assert.equal(first.ok, true);
    assert.equal(llmCalls, 1);
    assert.equal(first.value.cached, false);
    assert.equal(first.value.turnsUsed, 2);
    assert.match(first.value.summary, /liveId/);
    assert.match(capturedPrompt, /第2轮助手：已修改入库层透传 liveId/, "Must unwrap real DSH assistant/message data.message.content");
    assert.doesNotMatch(capturedPrompt, /cb2e1610687a1e680912930d5c012345/, "Must redact long hex tokens before sending to LLM");

    // Second call without force uses cache (0 extra LLM calls)
    const second = await service.call("curate", { op: "summarize_session", sessionId: "s-llm-1" });
    assert.equal(second.ok, true);
    assert.equal(second.value.cached, true);
    assert.equal(llmCalls, 1);

    // hover_meta exposes summarySource='llm' & decision
    const hover = await service.call("hover_meta", { sessionIds: ["s-llm-1"] });
    assert.equal(hover.ok, true);
    assert.equal(hover.value.items["s-llm-1"].summarySource, "llm");
    assert.match(hover.value.items["s-llm-1"].decision, /验证通过/);

    // Idle sweep yields while user is active, and runs cleanly when quiet on an idle session
    await service.indexSessionRuleBased({
      sessionId: "s-llm-idle",
      workspaceId: "ws-main",
      title: "历史空闲会话",
      texts: ["等待定时补漏"],
      updatedAt: Date.now() - 600_000,
    });
    llmSummarizer.scheduleWhenIdle("s-llm-idle", 5000);
    llmSummarizer.markActive("s-llm-idle");
    assert.equal(llmSummarizer.getStatus().pendingIdleCount, 0, "markActive must cancel pending idle timer");

    const skippedWhileActive = await llmSummarizer.runIdleSweep({
      batchSize: 3,
      minIdleMs: 60_000,
      globalQuietMs: 60_000,
    });
    assert.equal(skippedWhileActive.skippedReason, "user_active");

    const sweptWhenQuiet = await llmSummarizer.runIdleSweep({
      batchSize: 3,
      minIdleMs: 60_000,
      globalQuietMs: 0,
    });
    assert.equal(sweptWhenQuiet.summarized, 1);
    assert.equal(llmCalls, 2);

    llmSummarizer.dispose();
    await store.close();
  });

  it("stages composer top-left refs (capped at 3), injects L1 graph+summary index by default, supports full-mode override, and serves L2 read_weave_session tool", async () => {
    const store = new SqliteGraphStore(":memory:");
    await store.init();
    const settingsStore = new WeaveSettingsStore(null, { optOutWorkspaces: ["ws-private"] });
    const service = new WeaveService({ store, settingsStore, defaultMaxReferences: 3 });

    await service.indexSessionRuleBased({
      sessionId: "s-target",
      workspaceId: "ws-asr",
      title: "网关联调当前会话",
      texts: ["继续处理 API 网关 配置问题"],
      updatedAt: 3000,
    });
    await service.indexSessionRuleBased({
      sessionId: "s-ref-1",
      workspaceId: "ws-gateway",
      title: "查找网关配置中心位置",
      texts: ["定位 API 网关 的 config/apollo.yaml 配置项"],
      summary: "已定位 API 网关在 config/apollo.yaml 中的配置入口",
      updatedAt: 2500,
    });
    await service.indexSessionRuleBased({
      sessionId: "s-ref-2",
      workspaceId: "ws-gateway",
      title: "网关与缓存接口对接",
      texts: ["打通 API 网关 与缓存服务接口"],
      summary: "已完成网关与缓存批次投递接口联调",
      updatedAt: 2400,
    });
    await service.indexSessionRuleBased({
      sessionId: "s-ref-3",
      workspaceId: "ws-core",
      title: "查看 worktree 占用最大的 10 个",
      texts: ["清理 Git Worktree 残留目录"],
      summary: "盘点并清理了 3 个残留 Git Worktree 分支",
      updatedAt: 2300,
    });
    await service.indexSessionRuleBased({
      sessionId: "s-private",
      workspaceId: "ws-private",
      title: "私有工作区会话",
      texts: ["不应被读取"],
      updatedAt: 2200,
    });
    // Force summary entry for private workspace to test opt-out guard on read_weave_session
    store.upsertSessionSummary({
      sessionId: "s-private",
      workspaceId: "ws-private",
      title: "私有工作区会话",
      summary: "机密",
      decision: "",
      files: [],
      tags: [],
      updatedAt: 2200,
    });

    const staged = await service.call("curate", {
      op: "stage_refs",
      targetSessionId: "s-target",
      refs: [
        { sessionId: "s-target", label: "Self Ignored" },
        { sessionId: "s-ref-1", label: "查找网关配置中心位置", workspaceName: "gateway", mode: "summary" },
        { sessionId: "s-ref-1", label: "Duplicate Ignored" },
        { sessionId: "s-ref-2", label: "网关与缓存接口对接", workspaceName: "gateway", mode: "full" },
        { sessionId: "s-ref-3", label: "查看 worktree 占用最大的 10 个", workspaceName: "core" },
        { sessionId: "s-ref-4", label: "Fourth Over Cap" },
      ],
    });
    assert.equal(staged.ok, true);
    assert.equal(staged.value.refs.length, 3, "Must exclude self, deduplicate, and cap at 3");
    assert.deepEqual(
      staged.value.refs.map((r) => [r.sessionId, r.mode]),
      [
        ["s-ref-1", "summary"],
        ["s-ref-2", "full"],
        ["s-ref-3", "summary"],
      ],
    );

    const userMsg = {
      id: "msg-1",
      source: { kind: "user" },
      content: [{ type: "text", text: "帮我对比这三个会话" }],
    };
    const step1 = await service.applyStagedRefsToStepMessages("s-target", [userMsg], {
      hasReadTool: true,
    });
    assert.equal(step1.length, 2, "Must inject L1 <session-weave-references> recall message right after user message");

    // Only the 'full' mode card (s-ref-2) appends native dsh-session mention; 'summary' cards stay lightweight!
    const patchedUserText = step1[0].content[0].text;
    assert.match(patchedUserText, /@\[网关与缓存接口对接\]\(dsh-session:/);
    assert.doesNotMatch(patchedUserText, /查找网关配置中心位置/);
    assert.doesNotMatch(patchedUserText, /查看 worktree/);

    // L1 recall message contains graph summaries, relations, files, and read_weave_session guidance
    const l1Msg = step1[1];
    assert.equal(l1Msg.source.kind, "session-weave-references");
    const l1Text = l1Msg.content[0].text;
    assert.match(l1Text, /<session-weave-references>/);
    assert.match(l1Text, /查找网关配置中心位置/);
    assert.match(l1Text, /已定位 API 网关/);
    assert.match(l1Text, /read_weave_session/);

    // Pending staging queue is consumed after step 1
    const afterConsume = await service.call("curate", {
      op: "get_staged_refs",
      targetSessionId: "s-target",
    });
    assert.equal(afterConsume.value.refs.length, 0);

    // Replaying same message.id on step 2 keeps exact binding without duplicating
    const step2 = await service.applyStagedRefsToStepMessages("s-target", [userMsg], {
      hasReadTool: true,
    });
    assert.equal(step2.length, 2);
    assert.equal(step2[1].id, l1Msg.id);

    // Turn 2 user message has no staged refs
    const turn2Msg = {
      id: "msg-2",
      source: { kind: "user" },
      content: [{ type: "text", text: "继续下一个问题" }],
    };
    const turn2Step = await service.applyStagedRefsToStepMessages("s-target", [turn2Msg]);
    assert.equal(turn2Step.length, 1);
    assert.equal(turn2Step[0].content[0].text, "继续下一个问题");

    // Verify L2 read_weave_session tool (real DSH assistant/message unwrapping, query filter, token redaction, opt-out guard)
    const readTool = createReadWeaveSessionTool({
      store,
      settingsStore,
      sessionQuery: {
        async listSessions() {
          return [];
        },
        async readSurface(sid) {
          if (sid !== "s-ref-1") return { events: [] };
          return {
            events: [
              { seq: 1, type: "user/message", data: { text: "帮我查 Apollo 配置和 token=cb2e1610687a1e680912930d5c012345" } },
              {
                seq: 2,
                type: "assistant/message",
                data: { message: { role: "assistant", content: [{ type: "text", text: "配置位于 config/apollo.yaml 第 42 行" }] } },
              },
              { seq: 3, type: "user/message", data: { text: "另外查一下端口" } },
              {
                seq: 4,
                type: "assistant/message",
                data: { message: { role: "assistant", content: [{ type: "text", text: "监听端口为 8089" }] } },
              },
            ],
          };
        },
      },
    });

    const toolRes = await readTool.execute({ sessionId: "s-ref-1", query: "apollo" });
    assert.equal(toolRes.ok, true);
    assert.equal(toolRes.totalTurns, 2);
    assert.match(String(toolRes.text), /config\/apollo\.yaml 第 42 行/);
    assert.doesNotMatch(String(toolRes.text), /cb2e1610687a1e680912930d5c012345/, "Tool must redact long hex secrets");

    const blockedRes = await readTool.execute({ sessionId: "s-private" });
    assert.equal(blockedRes.ok, false);
    assert.match(String(blockedRes.text), /排除索引/);

    await store.close();
  });

  it("supports per-session tag add/remove/set via curate RPC & manage_session_tags tool, isolates siblings, and survives rebuild", async () => {
    const store = new SqliteGraphStore(":memory:");
    await store.init();
    const settingsStore = new WeaveSettingsStore(null, { optOutWorkspaces: ["ws-private"] });
    const service = new WeaveService({ store, settingsStore });

    await service.indexSessionRuleBased({
      sessionId: "s-tag-1",
      workspaceId: "ws-main",
      title: "排查 Redis 连接超时",
      texts: ["Redis 连接池耗尽"],
      updatedAt: 2000,
    });
    await service.indexSessionRuleBased({
      sessionId: "s-tag-2",
      workspaceId: "ws-main",
      title: "优化 Redis 缓存策略",
      texts: ["Redis 缓存击穿处理"],
      updatedAt: 2100,
    });

    // 1) Add manual tag via curate RPC
    const added = await service.call("curate", {
      op: "add_session_tag",
      sessionId: "s-tag-1",
      tags: ["发布清单", "架构评审"],
    });
    assert.equal(added.ok, true);
    assert.ok(added.value.tags.some((t) => t.name === "发布清单" && t.manual));
    assert.ok(added.value.tags.some((t) => t.name === "Redis"));

    // 2) Remove auto-extracted 'Redis' from s-tag-1 ONLY — s-tag-2 must keep 'Redis'!
    const removed = await service.call("curate", {
      op: "remove_session_tag",
      sessionId: "s-tag-1",
      tag: "Redis",
    });
    assert.equal(removed.ok, true);
    assert.ok(!removed.value.tags.some((t) => t.name === "Redis"));
    assert.ok(store.listSessionTags("s-tag-2").some((t) => t.name === "Redis"), "Other session's tag must remain untouched");

    // 3) Agent Tool `manage_session_tags` defaults to current session (exec.agent.id) and supports add/remove/set/get
    const tagTool = createManageSessionTagsTool({ store, settingsStore });
    const toolAdd = await tagTool.execute(
      { action: "add", tags: ["高优故障"] },
      { agent: { id: "s-tag-1" } },
    );
    assert.equal(toolAdd.ok, true);
    assert.ok(toolAdd.tags.includes("高优故障"));

    const toolGet = await tagTool.execute({ action: "get" }, { agent: { id: "s-tag-1" } });
    assert.equal(toolGet.ok, true);
    assert.ok(toolGet.tags.includes("发布清单"));
    assert.ok(toolGet.tags.includes("高优故障"));
    assert.ok(!toolGet.tags.includes("Redis"));

    // 4) Rebuild replay preserves manual tags AND keeps suppressed 'Redis' dead!
    const ops = store.clearDerivedCacheForRebuild();
    await service.indexSessionRuleBased({
      sessionId: "s-tag-1",
      workspaceId: "ws-main",
      title: "排查 Redis 连接超时",
      texts: ["Redis 连接池耗尽"],
      updatedAt: 2000,
    });
    await store.replayCurationLog(ops);

    const afterRebuild = store.listSessionTags("s-tag-1").map((t) => t.name);
    assert.ok(afterRebuild.includes("发布清单"), "Manual tag must survive rebuild");
    assert.ok(afterRebuild.includes("高优故障"), "Tool-added tag must survive rebuild");
    assert.ok(!afterRebuild.includes("Redis"), "Removed rule tag must NOT resurrect after rebuild");

    await store.close();
  });

  it("supports DSH 0.4.0 workspace v3 (environments + multi-dir + sessionIds/resolveBySession) without Workspace.path", async () => {
    const store = new SqliteGraphStore(":memory:");
    await store.init();

    const environments = new Map([
      [
        "env-1",
        {
          id: "env-1",
          resources: [
            { kind: "dir", path: "/Users/demo/code/ai-rag" },
            { kind: "dir", path: "/Users/demo/code/ai-rag-docs" },
          ],
        },
      ],
      [
        "env-2",
        {
          id: "env-2",
          resources: [{ kind: "dir", path: "/Users/demo/Documents/default-workspace" }],
        },
      ],
    ]);

    const service = new WeaveService({
      store,
      workspaceRegistry: {
        environments: {
          mainDirectory(envId) {
            const env = environments.get(envId);
            if (!env) throw new Error(`Unknown env: ${envId}`);
            return env.resources[0].path;
          },
          get(envId) {
            return environments.get(envId);
          },
        },
        list: () => [
          {
            id: "ws-uuid-1",
            title: "AI RAG 项目",
            defaultEnvironmentId: "env-1",
            sessionIds: ["s-rag-main", "s-rag-extra", "s-rag-attached"],
          },
          {
            id: "ws-uuid-2",
            title: "默认工作区",
            defaultEnvironmentId: "env-2",
            sessionIds: ["s-def-1"],
          },
        ],
      },
    });

    await service.indexSessionRuleBased({
      sessionId: "s-rag-main",
      workspaceId: "/Users/demo/code/ai-rag",
      title: "排查 RAG 检索引擎",
      texts: ["ai-rag 检索引擎"],
      updatedAt: 4000,
    });
    await service.indexSessionRuleBased({
      sessionId: "s-rag-extra",
      workspaceId: "/Users/demo/code/ai-rag-docs",
      title: "补充多目录文档",
      texts: ["ai-rag-docs 文档目录"],
      updatedAt: 4100,
    });
    await service.indexSessionRuleBased({
      sessionId: "s-rag-attached",
      workspaceId: "/Users/demo/code/attached-other-dir",
      title: "跨目录挂入工作区的会话",
      texts: ["跨目录会话"],
      updatedAt: 4150,
    });
    await service.indexSessionRuleBased({
      sessionId: "s-def-1",
      workspaceId: "/Users/demo/Documents/default-workspace",
      title: "日常笔记",
      texts: ["默认工作区笔记"],
      updatedAt: 4200,
    });
    await service.indexSessionRuleBased({
      sessionId: "s-unreg",
      workspaceId: "/Users/demo/code/unregistered-orphan",
      title: "未注册目录",
      texts: ["不应出现在工作区列表"],
      updatedAt: 4300,
    });

    const res = await service.call("workspaces", {});
    assert.equal(res.ok, true);
    const byId = new Map(res.value.workspaces.map((w) => [w.workspaceId, w]));
    assert.equal(byId.get("/Users/demo/code/ai-rag")?.displayName, "AI RAG 项目");
    assert.equal(byId.get("/Users/demo/code/ai-rag-docs")?.displayName, "AI RAG 项目");
    assert.equal(byId.get("/Users/demo/code/attached-other-dir")?.displayName, "AI RAG 项目");
    assert.equal(byId.get("/Users/demo/Documents/default-workspace")?.displayName, "默认工作区");
    assert.equal(byId.has("/Users/demo/code/unregistered-orphan"), false);

    // Also verify resolveBySession fallback when sessionIds is omitted on Workspace
    const serviceResolve = new WeaveService({
      store,
      workspaceRegistry: {
        environments: {
          mainDirectory: (envId) => environments.get(envId).resources[0].path,
        },
        list: () => [{ id: "ws-uuid-1", title: "AI RAG 项目", defaultEnvironmentId: "env-1" }],
        resolveBySession: (sid) =>
          sid === "s-rag-attached"
            ? { id: "ws-uuid-1", title: "AI RAG 项目", defaultEnvironmentId: "env-1" }
            : undefined,
      },
    });
    const resResolve = await serviceResolve.call("workspaces", {});
    assert.equal(resResolve.ok, true);
    assert.ok(resResolve.value.workspaces.some((w) => w.workspaceId === "/Users/demo/code/attached-other-dir"));

    await store.close();
  });

  it("prefers ctx.sessionSearch over sessionQuery.searchSessions, falls back on disabled or throw with real SessionSearchPage<SessionSearchHit>, and handles workspace/session-unarchiving & session-deleted events", async () => {
    // 1. ctx.sessionSearch priority
    let sessionSearchArgs = null;
    let queryFallbackCalls = 0;
    const providerWithNew = createNativeSearchProvider({
      getSessionSearch: () => ({
        capabilities: () => ({ enabled: true, maxLimit: 10 }),
        async search(query, opts) {
          sessionSearchArgs = { query, opts };
          return {
            items: [
              {
                sessionId: "s-hit-1",
                title: "检索命中标题",
                cwd: "/repo/app",
                createdAt: 1000,
                match: { field: "response", seq: 4, time: 2500, snippet: "命中正文摘要" },
              },
            ],
          };
        },
      }),
      sessionQuery: {
        async searchSessions() {
          queryFallbackCalls++;
          return { items: [] };
        },
      },
    });

    const newHits = await providerWithNew.searchSessions("缓存", 25);
    assert.equal(queryFallbackCalls, 0, "Must not call sessionQuery.searchSessions when sessionSearch is enabled");
    assert.equal(sessionSearchArgs.query.query, "缓存");
    assert.equal(sessionSearchArgs.query.limit, 10, "Must respect capabilities().maxLimit");
    assert.deepEqual(newHits, [
      {
        sessionId: "s-hit-1",
        workspaceId: "/repo/app",
        title: "检索命中标题",
        snippet: "命中正文摘要",
        updatedAt: 2500,
      },
    ]);

    // 2. Fallback to sessionQuery.searchSessions({ query, limit }) when capabilities().enabled === false,
    //    unpacking the real @deepseek-ai/dsh-session-query SessionSearchPage<SessionSearchHit> contract:
    //    { items: [{ header: { id, cwd, createdAt }, live, persisted, bestMatch: { sessionId, seq, type, time, surface, snippet } }] }
    let receivedRequest = null;
    const providerFallback = createNativeSearchProvider({
      getSessionSearch: () => ({ capabilities: () => ({ enabled: false }) }),
      sessionQuery: {
        async searchSessions(request) {
          receivedRequest = request;
          return {
            items: [
              {
                header: { id: "s-query-1", cwd: "/repo/real-query", createdAt: 1200 },
                live: true,
                persisted: true,
                bestMatch: {
                  sessionId: "s-query-1",
                  seq: 7,
                  type: "assistant/message",
                  time: 2600,
                  surface: "current",
                  snippet: "真实 SessionSearchHit 命中片段",
                },
              },
              {
                header: { id: "s-query-2", cwd: "/repo/real-query-2", createdAt: 1500 },
                live: false,
                persisted: true,
                bestMatch: {
                  sessionId: "s-query-2",
                  seq: 3,
                  type: "user/message",
                  surface: "current",
                  snippet: "无 time 字段回退 header.createdAt",
                },
              },
            ],
          };
        },
      },
    });
    const queryHits = await providerFallback.searchSessions("真实契约", 5);
    assert.deepEqual(receivedRequest, { query: "真实契约", limit: 5 });
    assert.deepEqual(queryHits, [
      {
        sessionId: "s-query-1",
        workspaceId: "/repo/real-query",
        title: undefined,
        snippet: "真实 SessionSearchHit 命中片段",
        updatedAt: 2600,
      },
      {
        sessionId: "s-query-2",
        workspaceId: "/repo/real-query-2",
        title: undefined,
        snippet: "无 time 字段回退 header.createdAt",
        updatedAt: 1500,
      },
    ]);

    // 2b. Fallback to sessionQuery.searchSessions when sessionSearch.search() throws
    let fallbackAfterThrowCalls = 0;
    const providerThrowFallback = createNativeSearchProvider({
      getSessionSearch: () => ({
        capabilities: () => ({ enabled: true, maxLimit: 20 }),
        async search() {
          throw new Error("SESSION_SEARCH_INDEX_FAILED");
        },
      }),
      sessionQuery: {
        async searchSessions(request) {
          fallbackAfterThrowCalls++;
          return {
            items: [
              {
                header: { id: "s-recover-1", cwd: "/repo/recovered", createdAt: 1800 },
                live: true,
                persisted: true,
                bestMatch: {
                  sessionId: "s-recover-1",
                  seq: 2,
                  type: "user/message",
                  time: 3100,
                  surface: "current",
                  snippet: `回退命中:${request.query}`,
                },
              },
            ],
          };
        },
      },
    });
    const recoveredHits = await providerThrowFallback.searchSessions("故障恢复", 8);
    assert.equal(fallbackAfterThrowCalls, 1);
    assert.deepEqual(recoveredHits, [
      {
        sessionId: "s-recover-1",
        workspaceId: "/repo/recovered",
        title: undefined,
        snippet: "回退命中:故障恢复",
        updatedAt: 3100,
      },
    ]);

    // 2c. When sessionSearch.search() throws and sessionQuery.searchSessions is absent, rethrow so caller marks nativeDegraded
    const providerNoFallback = createNativeSearchProvider({
      getSessionSearch: () => ({
        capabilities: () => ({ enabled: true, maxLimit: 20 }),
        async search() {
          throw new Error("SESSION_SEARCH_SOURCE_UNAVAILABLE");
        },
      }),
    });
    await assert.rejects(
      () => providerNoFallback.searchSessions("无回退", 5),
      /SESSION_SEARCH_SOURCE_UNAVAILABLE/,
    );

    // 2d. Also retain compatibility with legacy { hits } page shape
    const providerLegacyHits = createNativeSearchProvider({
      sessionQuery: {
        async searchSessions() {
          return {
            hits: [
              {
                header: { id: "s-legacy-hit", cwd: "/repo/legacy-hits", createdAt: 1100 },
                bestMatch: { snippet: "legacy hits 兼容", time: 1900 },
              },
            ],
          };
        },
      },
    });
    const legacyHits = await providerLegacyHits.searchSessions("legacy", 5);
    assert.deepEqual(legacyHits, [
      {
        sessionId: "s-legacy-hit",
        workspaceId: "/repo/legacy-hits",
        title: undefined,
        snippet: "legacy hits 兼容",
        updatedAt: 1900,
      },
    ]);

    // 3. workspace/session-unarchiving (fired before archivedSessionIds mutates) & workspace/session-deleted
    const dir = mkdtempSync(join(tmpdir(), "sw-ws-events-"));
    try {
      const listeners = new Map();
      let archivedList = ["s-live-1", "s-del-1"];
      const runtime = createWeaveHostRuntime(
        {
          connection: { fetch: { register: () => () => {} } },
          sessionQuery: {
            async listSessions() {
              return [
                { header: { id: "s-live-1", cwd: "/repo/app" }, updatedAt: 5000 },
                { header: { id: "s-del-1", cwd: "/repo/app" }, updatedAt: 5100 },
              ];
            },
            async readTitleSnapshots(ids) {
              return ids.map((id) => ({
                sessionId: id,
                status: "fulfilled",
                value: { title: { title: `Title ${id}` } },
              }));
            },
            async readSession() {
              return { events: [{ seq: 1, type: "user/message", data: { text: "测试消息内容" } }] };
            },
          },
          workspaceRegistry: {
            get archivedSessionIds() {
              return archivedList;
            },
          },
          on(event, fn) {
            const arr = listeners.get(event) ?? [];
            arr.push(fn);
            listeners.set(event, arr);
            return () => {};
          },
        },
        {
          dbPath: join(dir, "graph.db"),
          settingsPath: join(dir, "settings.json"),
          enableConchSync: false,
        },
      );
      await runtime.ready;

      const beforeHealth = await runtime.call("health", {});
      assert.equal(beforeHealth.value.stats.archivedSessions, 2);

      // Fire workspace/session-unarchiving BEFORE archivedList removes s-live-1 (real DSH 0.4.0 order)
      for (const fn of listeners.get("workspace/session-unarchiving") ?? []) {
        fn({ sessionId: "s-live-1" });
      }
      archivedList = ["s-del-1"];
      const afterUnarchive = await runtime.call("health", {});
      assert.equal(afterUnarchive.value.stats.archivedSessions, 1);
      assert.equal(afterUnarchive.value.stats.activeSessions, 1);

      // Fire workspace/session-deleted with { sessionIds: ["s-del-1"] }
      archivedList = [];
      for (const fn of listeners.get("workspace/session-deleted") ?? []) {
        fn({ sessionIds: ["s-del-1"] });
      }
      const afterDelete = await runtime.call("health", {});
      assert.equal(afterDelete.value.stats.archivedSessions, 0);
      assert.equal(afterDelete.value.stats.activeSessions, 1);

      await runtime.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("integrates real @deepseek-ai/dsh-auxiliary-model public contract (bindSlot, previewAutomatic, configure/requestedEffort, automatic getStatus) and prevents deleted-session cache race", async () => {
    const store = new SqliteGraphStore(":memory:");
    await store.init();
    const service = new WeaveService({ store });
    await service.indexSessionRuleBased({
      sessionId: "s-aux-1",
      workspaceId: "ws-main",
      title: "验证辅助模型路由",
      texts: ["测试 auxiliaryModel 路由"],
      updatedAt: 6000,
    });

    const preparedCalls = [];
    const modelCatalog = {
      "deepseek-account": [{ id: "deepseek-flash" }, { id: "deepseek-v4-pro" }],
      "office-dsh": [{ id: "deepseek-flash" }],
    };
    const modelEfforts = {
      "deepseek-account/deepseek-flash": [{ id: "off" }, { id: "low" }, { id: "high" }],
      "office-dsh/deepseek-flash": [{ id: "off" }, { id: "low" }, { id: "medium" }],
      "deepseek-account/deepseek-v4-pro": [{ id: "low" }, { id: "high" }],
    };
    const llmStub = {
      listProviders: () => Object.keys(modelCatalog).map((id) => ({ id })),
      async listModels(provider) {
        return modelCatalog[provider] ?? [];
      },
      async isModelInCatalog(provider, model) {
        return Boolean((modelCatalog[provider] ?? []).some((m) => m.id === model));
      },
      async prepareCall(cfg, _signal, configure) {
        const key = `${cfg.provider}/${cfg.model}`;
        const modelInfo = {
          provider: cfg.provider,
          id: cfg.model,
          reasoning: { efforts: modelEfforts[key] ?? [] },
        };
        const { provider, model, ...controls } = cfg;
        const nextControls = typeof configure === "function" ? configure(controls, modelInfo) : controls;
        const resolvedConfig = { ...nextControls, provider, model };
        preparedCalls.push({
          model: key,
          hadConfigure: typeof configure === "function",
          reasoningEffort: resolvedConfig.reasoningEffort,
        });
        return {
          config: resolvedConfig,
          async *stream() {
            yield {
              type: "text-delta",
              text: JSON.stringify({ summary: "辅助模型概括完成", decision: "已验证真实契约" }),
            };
          },
        };
      },
    };
    const defaultModelStub = {
      currentSelection: () => ({ provider: "deepseek-account", model: "deepseek-v4-pro" }),
    };
    const sessionQueryStub = {
      async readSession(id) {
        return {
          header: { id, workspaceId: "ws-main" },
          events: [
            { seq: 1, type: "user/message", data: { source: { kind: "user" }, content: [{ type: "text", text: "请测试辅助模型" }] } },
            { seq: 2, type: "assistant/message", data: { message: { role: "assistant", content: [{ type: "text", text: "好的，已验证辅助模型优先路由。" }] } } },
          ],
        };
      },
    };

    // Realistic mock matching @deepseek-ai/dsh-auxiliary-model public surface ONLY
    // (uses private JS fields #model / #candidates so any accidental access to aux.config fails)
    class MockAuxiliaryModel {
      #model;
      #candidates;
      #tasks = new Map();
      #preferences = new Map();

      constructor(model, candidates) {
        this.#model = model;
        this.#candidates = candidates;
      }

      list() {
        return [...this.#tasks.values()];
      }

      previewAutomatic(catalog) {
        for (const { provider, model } of this.#candidates) {
          const listing = catalog.get(provider);
          if (listing === null) return null;
          if (listing?.some((item) => item.id === model)) return { provider, model };
        }
        return "primary";
      }

      registerPreference(task, read) {
        this.#preferences.set(task, read);
        return () => {
          this.#preferences.delete(task);
        };
      }

      static bindSlot(ctx, task) {
        const descriptor = { ...task, settingsNs: `auxiliary-model-${task.id}` };
        const service = ctx.get("auxiliaryModel");
        service.#tasks.set(task.id, descriptor);
        return {
          async resolve(primary) {
            const override = service.#preferences.get(task.id)?.();
            const source = override?.model ?? task.defaultModel;
            const selection = source === "auxiliary" ? service.#model : source;
            const effort = override?.reasoningEffort;
            let target;
            if (selection && typeof selection === "object") {
              target = selection;
            } else if (selection === "automatic") {
              for (const cand of service.#candidates) {
                if (await llmStub.isModelInCatalog(cand.provider, cand.model)) {
                  target = cand;
                  break;
                }
              }
            }
            if (!target) {
              target = typeof primary === "function" ? await primary() : primary;
            }
            return {
              route: { provider: target.provider, model: target.model },
              ...(effort === undefined ? {} : { requestedEffort: effort }),
              configure(controls, info) {
                const levels = info.reasoning?.efforts;
                if (effort !== undefined) {
                  const supported = levels?.find((item) => item.id === effort);
                  if (supported) return { ...controls, reasoningEffort: supported.id };
                }
                const lowest = task.defaultEffort === "lowest" ? levels?.[0] : undefined;
                return lowest ? { ...controls, reasoningEffort: lowest.id } : controls;
              },
            };
          },
        };
      }
    }

    // Case A: End-to-end host-runtime with real bindSlot contract in automatic mode
    const dir = mkdtempSync(join(tmpdir(), "sw-aux-slot-"));
    try {
      const listeners = new Map();
      const auxInstance = new MockAuxiliaryModel("automatic", [
        { provider: "missing-provider", model: "missing-model" },
        { provider: "deepseek-account", model: "deepseek-flash" },
      ]);
      const hostCtx = {
        connection: { fetch: { register: () => () => {} } },
        sessionQuery: {
          async listSessions() {
            return [{ header: { id: "s-aux-rt", cwd: "/repo/app" }, updatedAt: 6100 }];
          },
          async readTitleSnapshots() {
            return [{ sessionId: "s-aux-rt", status: "fulfilled", value: { title: { title: "真实槽位测试" } } }];
          },
          readSession: sessionQueryStub.readSession,
        },
        get(name) {
          if (name === "llm") return llmStub;
          if (name === "agentDefaultModel") return defaultModelStub;
          if (name === "auxiliaryModel") return auxInstance;
          return undefined;
        },
        inject(services, cb) {
          if (services.includes("auxiliaryModel")) {
            cb(hostCtx);
          }
          return () => {};
        },
        on(event, fn) {
          const arr = listeners.get(event) ?? [];
          arr.push(fn);
          listeners.set(event, arr);
          return () => {};
        },
      };

      const runtime = createWeaveHostRuntime(hostCtx, {
        dbPath: join(dir, "graph.db"),
        settingsPath: join(dir, "settings.json"),
        enableConchSync: false,
      });
      await runtime.ready;

      // Verify both auxiliary slots (summary + cleanup) were declared via AuxiliaryModel.bindSlot with defaultEffort: 'lowest'
      const declaredSlots = auxInstance.list();
      assert.equal(declaredSlots.length, 2);
      assert.deepEqual(
        declaredSlots.map((s) => s.id),
        ["session-weave-summary", "session-weave-cleanup"],
      );
      for (const slot of declaredSlots) {
        assert.equal(slot.defaultModel, "auxiliary");
        assert.equal(slot.defaultEffort, "lowest");
      }

      // Automatic mode: health (getStatusAsync) must show actual selected auxiliary model, NOT agentDefaultModel
      const healthAuto = await runtime.call("health", {});
      assert.equal(healthAuto.ok, true);
      assert.equal(healthAuto.value.llm.model, "deepseek-account/deepseek-flash");

      // Summarize via runtime applies lowest reasoning effort ("off") via prepareCall(..., configure)
      const sumAuto = await runtime.call("curate", {
        op: "summarize_session",
        sessionId: "s-aux-rt",
        force: true,
      });
      assert.equal(sumAuto.ok, true);
      assert.equal(sumAuto.value.model, "deepseek-account/deepseek-flash");
      assert.deepEqual(preparedCalls.at(-1), {
        model: "deepseek-account/deepseek-flash",
        hadConfigure: true,
        reasoningEffort: "off",
      });

      // Case B: registerPreference overrides model & requestedEffort, auxiliary-model/changed invalidates status cache
      const disposePref = auxInstance.registerPreference("session-weave-summary", () => ({
        model: { provider: "office-dsh", model: "deepseek-flash" },
        reasoningEffort: "low",
      }));
      for (const fn of listeners.get("auxiliary-model/changed") ?? []) fn();

      const healthOverride = await runtime.call("health", {});
      assert.equal(healthOverride.value.llm.model, "office-dsh/deepseek-flash");

      const sumOverride = await runtime.call("curate", {
        op: "summarize_session",
        sessionId: "s-aux-rt",
        force: true,
      });
      assert.equal(sumOverride.ok, true);
      assert.equal(sumOverride.value.model, "office-dsh/deepseek-flash");
      assert.deepEqual(preparedCalls.at(-1), {
        model: "office-dsh/deepseek-flash",
        hadConfigure: true,
        reasoningEffort: "low",
      });
      disposePref();

      await runtime.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // Case C: Public previewAutomatic(catalog) fallback when no bindSlot is bound (no private config access)
    const auxPublicOnly = new MockAuxiliaryModel("automatic", [
      { provider: "missing-provider", model: "missing-model" },
      { provider: "deepseek-account", model: "deepseek-flash" },
    ]);
    const summarizerPreview = new LlmSessionSummarizer({
      store,
      sessionQuery: sessionQueryStub,
      getLlm: () => llmStub,
      getDefaultModel: () => defaultModelStub,
      getAuxiliaryModel: () => auxPublicOnly,
    });
    const statusPreview = await summarizerPreview.getStatusAsync();
    assert.equal(statusPreview.model, "deepseek-account/deepseek-flash");
    assert.equal(summarizerPreview.getStatus().model, "deepseek-account/deepseek-flash");
    const resPreview = await summarizerPreview.summarizeSession("s-aux-1", { force: true });
    assert.equal(resPreview.ok, true);
    assert.equal(resPreview.model, "deepseek-account/deepseek-flash");
    assert.deepEqual(preparedCalls.at(-1), {
      model: "deepseek-account/deepseek-flash",
      hadConfigure: true,
      reasoningEffort: "off",
    });

    // Case D: AuxiliarySlot returning requestedEffort without configure still applies requestedEffort
    const summarizerReqEffort = new LlmSessionSummarizer({
      store,
      sessionQuery: sessionQueryStub,
      getLlm: () => llmStub,
      getDefaultModel: () => defaultModelStub,
      getAuxiliarySlot: () => ({
        async resolve() {
          return {
            route: { provider: "office-dsh", model: "deepseek-flash" },
            requestedEffort: "medium",
          };
        },
      }),
    });
    const resReqEffort = await summarizerReqEffort.summarizeSession("s-aux-1", { force: true });
    assert.equal(resReqEffort.ok, true);
    assert.deepEqual(preparedCalls.at(-1), {
      model: "office-dsh/deepseek-flash",
      hadConfigure: true,
      reasoningEffort: "medium",
    });

    // Case E: Absent auxiliaryModel falls back cleanly to agentDefaultModel (DSH 0.3.x compat)
    const summarizerFallback = new LlmSessionSummarizer({
      store,
      sessionQuery: sessionQueryStub,
      getLlm: () => llmStub,
      getDefaultModel: () => defaultModelStub,
      getAuxiliaryModel: () => undefined,
    });
    assert.equal(summarizerFallback.getStatus().model, "deepseek-account/deepseek-v4-pro");
    const resFallback = await summarizerFallback.summarizeSession("s-aux-1", { force: true });
    assert.equal(resFallback.ok, true);
    assert.equal(resFallback.model, "deepseek-account/deepseek-v4-pro");
    assert.deepEqual(preparedCalls.at(-1), {
      model: "deepseek-account/deepseek-v4-pro",
      hadConfigure: false,
      reasoningEffort: undefined,
    });

    // Case F: Race condition fix — deleting a session while doSummarizeSession is streaming must NOT write dirty cache
    await service.indexSessionRuleBased({
      sessionId: "s-race-del",
      workspaceId: "ws-main",
      title: "将被删除的竞态会话",
      texts: ["测试删除竞态"],
      updatedAt: 6200,
    });
    let releaseStream;
    let streamStarted;
    const streamStartedReady = new Promise((resolve) => {
      streamStarted = resolve;
    });
    const streamGate = new Promise((resolve) => {
      releaseStream = resolve;
    });
    const summarizerRace = new LlmSessionSummarizer({
      store,
      sessionQuery: sessionQueryStub,
      getLlm: () => ({
        async prepareCall(cfg) {
          return {
            config: cfg,
            async *stream() {
              streamStarted();
              await streamGate;
              yield {
                type: "text-delta",
                text: JSON.stringify({ summary: "不应写入的脏摘要", decision: "脏结论" }),
              };
            },
          };
        },
      }),
      getDefaultModel: () => defaultModelStub,
    });

    const racePromise = summarizerRace.summarizeSession("s-race-del", { force: true });
    await streamStartedReady;
    // Simulate workspace/session-deleted occurring mid-stream
    store.markSessionsDeleted(["s-race-del"]);
    releaseStream();
    const raceOutcome = await racePromise;
    assert.equal(raceOutcome.ok, false);
    assert.equal(
      store.getLlmSummaryCache(["s-race-del"])["s-race-del"],
      undefined,
      "Deleted session must not have dirty LLM summary cache written back after stream finishes",
    );

    // Verify package.json 0.4.x manifest metadata
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    assert.equal(pkg.engines.dsh, ">=0.3.0-rc.1 <0.5.0-0");
    assert.equal(pkg.dsh.manifestVersion, 1);
    assert.ok(pkg.dsh.client.inject.includes("@deepseek-ai/dsh-client-commands"));
    assert.ok(pkg.dsh.client.inject.includes("@deepseek-ai/dsh-client-shortcuts"));

    summarizerPreview.dispose();
    summarizerReqEffort.dispose();
    summarizerFallback.dispose();
    summarizerRace.dispose();
    await store.close();
  });
});
