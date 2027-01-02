import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { extractRuleEntities } from "../lib/indexer/rule-extractor.js";
import { LlmSessionSummarizer } from "../lib/services/llm-summarizer.js";
import { SqliteGraphStore } from "../lib/store/sqlite-store.js";
import { WeaveSettingsStore } from "../lib/services/settings-store.js";
import { WeaveService } from "../lib/services/weave-service.js";
import { createHoverMetaCache } from "../src/client/rpc.ts";

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function loadClientBundle(sandboxGlobals = {}) {
  const clientCode = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
  let loadedModule = null;
  const mockWindow = {
    addEventListener() {},
    removeEventListener() {},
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
    setInterval,
    clearInterval,
    URL,
  };
  vm.runInNewContext(clientCode, ctx);
  assert.ok(loadedModule && typeof loadedModule.factory === "function");

  const react = {
    Fragment: Symbol.for("react.fragment"),
    createElement: (type, props, ...children) => ({
      type,
      props: props ?? {},
      children: children.flat(),
    }),
    useState: (init) => [typeof init === "function" ? init() : init, () => {}],
    useEffect: () => {},
    useLayoutEffect: () => {},
    useMemo: (fn) => fn(),
    useRef: (init) => ({ current: init }),
    useCallback: (fn) => fn,
    useSyncExternalStore: (_sub, get) => get(),
  };

  const mod = loadedModule.factory((id) => {
    if (id === "react") return react;
    if (id === "react-dom") return { createPortal: (node) => node };
    throw new Error(`Unexpected require: ${id}`);
  });
  return mod;
}

describe("Auto-tagging: rule expansion, LLM tagging & sidebar cache refresh", () => {
  it("extracts expanded high-signal service/feature/concept tags without false positives on lowercase pr", () => {
    const r1 = extractRuleEntities({
      sessionId: "s-pr",
      workspaceId: "/ws/app",
      title: "检查是否存在PR",
      texts: ["帮我看看 WorkBuddy 和 ComfyUI 的工作流集成"],
    });
    const names1 = r1.candidates.map((c) => c.rawName);
    assert.ok(names1.includes("Pull Request"), `expected Pull Request in ${names1}`);
    assert.ok(names1.includes("WorkBuddy"), `expected WorkBuddy in ${names1}`);
    assert.ok(names1.includes("ComfyUI"), `expected ComfyUI in ${names1}`);

    const r2 = extractRuleEntities(
      {
        sessionId: "s-bili",
        workspaceId: "/ws/app",
        title: "B站插件调研与 TypeScript 重构",
        texts: ["使用 React 与图数据库实现检索"],
      },
      { maxNaturalEntities: 4 },
    );
    const names2 = r2.candidates.map((c) => c.rawName);
    assert.ok(names2.includes("B站"), `expected B站 in ${names2}`);
    assert.ok(names2.includes("TypeScript"), `expected TypeScript in ${names2}`);
    assert.ok(names2.includes("图数据库"), `expected 图数据库 in ${names2}`);
    assert.ok(names2.includes("React"), `expected React in ${names2}`);

    // 小写 pr / print / process 不应误命中 Pull Request
    const r3 = extractRuleEntities({
      sessionId: "s-no-pr",
      workspaceId: "/ws/app",
      title: "improve print prompt",
      texts: ["prepare private profile"],
    });
    const names3 = r3.candidates.map((c) => c.rawName);
    assert.ok(!names3.includes("Pull Request"), `unexpected Pull Request in ${names3}`);
  });

  it("extracts and persists LLM tags during summarization, reuses existing vocab, filters noise, and respects manual curation", async () => {
    const store = new SqliteGraphStore(":memory:");
    await store.init();
    const settingsStore = new WeaveSettingsStore(null);
    const now = Date.now();

    await store.upsertSessions([
      { sessionId: "s-prev", workspaceId: "/ws/demo", updatedAt: now - 1000 },
      { sessionId: "s-cur", workspaceId: "/ws/demo", updatedAt: now },
    ]);
    await store.addManualSessionTag("s-prev", "桌面端通知", "feature");
    await store.addManualSessionTag("s-cur", "重要保留", "feature");
    await store.addManualSessionTag("s-cur", "不想要的词", "concept");
    await store.removeSessionTag("s-cur", "不想要的词");

    store.upsertSessionSummary({
      sessionId: "s-cur",
      workspaceId: "/ws/demo",
      title: "排查桌面端通知推送延迟",
      summary: "待摘要",
      decision: "",
      tagsText: "",
      capturedThroughSeq: 2,
      updatedAt: now,
    });

    let capturedPrompt = "";
    const summarizer = new LlmSessionSummarizer({
      store,
      settingsStore,
      sessionQuery: {
        async readSession() {
          return {
            header: { id: "s-cur", workspaceId: "/ws/demo" },
            events: [
              { seq: 1, type: "user/message", data: { text: "帮我看下桌面端通知为什么延迟了" } },
              { seq: 2, type: "assistant/message", data: { text: "已定位是心跳间隔配置偏长，改成 30s 即可" } },
            ],
          };
        },
      },
      getLlm: () => ({
        async prepareCall(route) {
          return {
            config: { provider: route.provider, model: route.model },
            async *stream(opts) {
              capturedPrompt = String(opts.messages?.[0]?.content?.[0]?.text ?? "");
              yield {
                type: "text-delta",
                text: JSON.stringify({
                  summary: "定位桌面端通知推送延迟由心跳间隔过长引起并给出调整方案。",
                  decision: "将心跳间隔调整为 30 秒",
                  tags: [
                    { name: "代码", kind: "concept" },
                    { name: "Claude", kind: "service" },
                    { name: "src/index.ts", kind: "concept" },
                    { name: "不想要的词", kind: "concept" },
                    { name: "桌面端通知", kind: "feature" },
                    "推送优化",
                  ],
                }),
              };
            },
          };
        },
      }),
      getDefaultModel: () => ({
        currentSelection: () => ({ provider: "test-provider", model: "test-fast" }),
      }),
    });

    const outcome = await summarizer.summarizeSession("s-cur", { force: true });
    assert.equal(outcome.ok, true);
    assert.ok(capturedPrompt.includes("桌面端通知"), "prompt should include existing top tag vocabulary");
    assert.ok(Array.isArray(outcome.tags));
    assert.deepEqual(
      outcome.tags.map((t) => t.name),
      ["不想要的词", "桌面端通知", "推送优化"],
    );

    const service = new WeaveService({ store, settingsStore, llmSummarizer: summarizer });
    const hoverRes = await service.call("hover_meta", { sessionIds: ["s-cur"] });
    assert.equal(hoverRes.ok, true);
    const meta = hoverRes.value.items["s-cur"];
    assert.ok(meta, "hover_meta should contain s-cur");
    assert.equal(meta.summarySource, "llm");
    assert.ok(meta.tags.includes("重要保留"), `manual tag preserved: ${meta.tags}`);
    assert.ok(meta.tags.includes("桌面端通知"), `llm tag persisted: ${meta.tags}`);
    assert.ok(meta.tags.includes("推送优化"), `string llm tag persisted: ${meta.tags}`);
    assert.ok(!meta.tags.includes("不想要的词"), `suppressed tag must not resurrect: ${meta.tags}`);
    assert.ok(!meta.tags.includes("代码"), `stopword filtered: ${meta.tags}`);
    assert.ok(!meta.tags.includes("Claude"), `agent name filtered: ${meta.tags}`);

    await store.close();
  });

  it("auto-refreshes cached null/empty hover_meta via scheduleInvalidate, refreshIfStale, and refreshStaleMissing", async () => {
    let stage = 0;
    const requestedBatches = [];
    const mockRpc = {
      async call(_channel, method, payload) {
        assert.equal(method, "session-weave/hover_meta");
        const ids = payload.sessionIds ?? [];
        requestedBatches.push(ids);
        if (stage === 0) {
          return {
            ok: true,
            value: {
              items: {
                "s-llm-notags": { summary: "已有摘要", summarySource: "llm", tags: [], agents: [] },
                "s-done": { summary: "已完备", summarySource: "llm", tags: ["React"], agents: [] },
              },
            },
          };
        }
        return {
          ok: true,
          value: {
            items: {
              "s-new": { summary: "新索引完成", summarySource: "rule", tags: ["WorkBuddy"], agents: [] },
              "s-llm-notags": { summary: "已有摘要", summarySource: "llm", tags: ["桌面端通知"], agents: [] },
              "s-done": { summary: "已完备", summarySource: "llm", tags: ["React"], agents: [] },
            },
          },
        };
      },
    };

    const cache = createHoverMetaCache(mockRpc);
    cache.ensure("s-new");
    cache.ensure("s-llm-notags");
    cache.ensure("s-done");
    await sleep(20);

    assert.equal(cache.get("s-new"), null);
    assert.equal(cache.has("s-new"), true);
    assert.deepEqual(cache.get("s-llm-notags").tags, []);
    assert.deepEqual(cache.get("s-done").tags, ["React"]);

    stage = 1;
    cache.scheduleInvalidate("s-new", 25);
    cache.scheduleInvalidate("s-new", 25);
    await sleep(60);
    assert.deepEqual(cache.get("s-new")?.tags, ["WorkBuddy"]);

    requestedBatches.length = 0;
    const queued = cache.refreshStaleMissing(0, 20);
    await sleep(20);
    assert.equal(queued, 2);
    const flatRequested = requestedBatches.flat();
    assert.ok(flatRequested.includes("s-llm-notags"));
    assert.ok(!flatRequested.includes("s-done"), "complete llm+tagged session should not be refetched");
    assert.deepEqual(cache.get("s-llm-notags")?.tags, ["桌面端通知"]);

    requestedBatches.length = 0;
    cache.refreshIfStale("s-done", 0);
    await sleep(20);
    assert.equal(requestedBatches.length, 0);

    cache.dispose();
  });

  it("subscribes to ctx.sessions.list in built client bundle and auto-refetches tags when session finishes running", async () => {
    const mod = loadClientBundle();
    const disposers = [];
    let rowTagsInject = null;
    const hoverCalls = [];
    let stage = 0;

    let sessionSnap = {
      phase: "ready",
      byId: {
        "s-live": { id: "s-live", title: "", blank: false, running: true, updatedAt: 1000 },
      },
    };
    const sessionListeners = new Set();

    mod.apply({
      connection: {
        rpc: {
          async call(_ch, method, payload) {
            if (method === "session-weave/settings_get") return { ok: true, value: { settings: {} } };
            if (method === "session-weave/hover_meta") {
              hoverCalls.push(payload.sessionIds ?? []);
              if (stage === 0) return { ok: true, value: { items: {} } };
              return {
                ok: true,
                value: {
                  items: {
                    "s-live": {
                      summary: "已索引",
                      summarySource: "rule",
                      tags: ["ComfyUI"],
                      tagItems: [{ name: "ComfyUI", kind: "service" }],
                      agents: [],
                    },
                  },
                },
              };
            }
            return { ok: true, value: {} };
          },
        },
      },
      sessions: {
        list: {
          getSnapshot: () => sessionSnap,
          subscribe(fn) {
            sessionListeners.add(fn);
            return () => sessionListeners.delete(fn);
          },
        },
      },
      slots: {
        inject(_name, cb) {
          const off = cb();
          if (typeof off === "function") disposers.push(off);
          return () => {};
        },
        register(opts) {
          if (opts.id === "session-weave.row-tags" && typeof opts.inject === "function") {
            rowTagsInject = opts.inject();
          }
          return () => {};
        },
      },
      effect(cb) {
        const off = cb();
        if (typeof off === "function") disposers.push(off);
      },
    });

    assert.ok(rowTagsInject && rowTagsInject.hoverCache);
    // 1. 首次渲染拿到 null（后端尚未索引）
    rowTagsInject.hoverCache.ensure("s-live");
    await sleep(20);
    assert.equal(rowTagsInject.hoverCache.get("s-live"), null);
    assert.equal(hoverCalls.length, 1);

    // 2. 模拟会话结束运行并生成标题（running: true -> false）
    stage = 1;
    sessionSnap = {
      phase: "ready",
      byId: {
        "s-live": { id: "s-live", title: "ComfyUI 调研", blank: false, running: false, updatedAt: 2000 },
      },
    };
    for (const fn of sessionListeners) fn();

    // 等待延迟防抖（2200ms + 缓冲）自动重新拉取
    await sleep(2400);
    assert.deepEqual(rowTagsInject.hoverCache.get("s-live")?.tags, ["ComfyUI"]);
    assert.ok(hoverCalls.length >= 2);

    for (const d of disposers) d();
  });
});
