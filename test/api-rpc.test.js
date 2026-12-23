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
});
