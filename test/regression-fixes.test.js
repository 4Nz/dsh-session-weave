import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SqliteGraphStore } from "../lib/store/sqlite-store.js";
import { DshSessionIndexer, isEphemeralWorkspacePath } from "../lib/indexer/session-sync.js";
import { ConchSnapshotAdapter } from "../lib/indexer/conch-adapter.js";
import { hybridSearchSessions } from "../lib/indexer/search.js";
import { extractRuleEntities } from "../lib/indexer/rule-extractor.js";
import { inferKindFamily } from "../lib/indexer/entity-resolver.js";
import { WeaveService } from "../lib/services/weave-service.js";
import { LlmSessionSummarizer } from "../lib/services/llm-summarizer.js";
import { WeaveSettingsStore } from "../lib/services/settings-store.js";
import {
  createManageSessionTagsTool,
  createReadWeaveSessionTool,
} from "../lib/services/reference-context.js";
import { escapeMentionLabel, planMentionInsertion } from "../lib/services/mention.js";
import { registerWeaveApi } from "../lib/api.js";
import {
  canonicalizeAgentKey,
  cleanMessageChunk,
  normalizeWorkspacePath,
  redactSensitiveTokens,
} from "../lib/shared/event-text.js";
import {
  clearCwdGitCache,
  extractGitRefsFromTexts,
  inspectCwdGitInfo,
} from "../lib/shared/git-context.js";
import { clampInt, parseValidEdgeKey } from "../lib/shared/rpc-protocol.js";

function createMockConchDb(dbPath, userVersion = 13) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA user_version = ${userVersion};
    CREATE TABLE relay_bridge (
      id TEXT PRIMARY KEY, agent TEXT, external_session_id TEXT, dsh_session_id TEXT, muted INTEGER
    );
    CREATE TABLE relay_subscription (
      id TEXT PRIMARY KEY, agent TEXT, external_session_id TEXT, external_session_title TEXT,
      external_cwd TEXT, dsh_session_id TEXT, status TEXT, topic TEXT, updated_at INTEGER
    );
    CREATE TABLE relay_bridge_batch (
      id TEXT PRIMARY KEY, bridge_id TEXT, dsh_session_id TEXT, state TEXT, created_at INTEGER
    );
    CREATE TABLE relay_targeted_notification (
      request_id TEXT PRIMARY KEY, agent TEXT, external_session_id TEXT, dsh_session_id TEXT, state TEXT, created_at INTEGER
    );
    CREATE TABLE relay_bridge_event (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, bridge_id TEXT, kind TEXT, body TEXT, created_at INTEGER
    );
  `);
  return db;
}

describe("Regression: incremental sync entity retention & skip-unchanged (C1 / C4)", () => {
  it("retains earlier body entities on incremental follow-up turns and skips readSession when unchanged", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sw-reg-sync-"));
    try {
      const store = new SqliteGraphStore(join(dir, "graph.db"));
      await store.init();

      // 验证 SQLite 文件权限为 0600（POSIX）
      if (process.platform !== "win32") {
        const mode = statSync(join(dir, "graph.db")).mode & 0o777;
        assert.equal(mode, 0o600, "graph.db must enforce 0600 permissions");
      }

      const settingsStore = new WeaveSettingsStore(join(dir, "settings.json"));
      let sessionUpdatedAt = 1000;
      const events = [
        { seq: 1, type: "user/message", data: { text: "排查 Redis 与 PostgreSQL 连接池超时" } },
      ];
      let readCalls = 0;

      const indexer = new DshSessionIndexer({
        store,
        settingsStore,
        sessionQuery: {
          async listSessions() {
            return [
              {
                header: { id: "s-1", workspaceId: "ws-1", cwd: "/repo/app", origin: "root" },
                updatedAt: sessionUpdatedAt,
              },
            ];
          },
          async readTitleSnapshots(ids) {
            return ids.map((id) => ({
              sessionId: id,
              status: "fulfilled",
              value: { title: { title: "排查连接问题" } },
            }));
          },
          async readSession() {
            readCalls += 1;
            return { events: [...events] };
          },
        },
      });

      const r1 = await indexer.syncAllSessions();
      assert.equal(r1.ok, true);
      assert.equal(r1.indexed, 1);
      assert.equal(readCalls, 1);

      const ents1 = (await store.getSessionEntities(["s-1"]))["s-1"] ?? [];
      assert.ok(ents1.some((e) => e.canonicalName === "Redis"));
      assert.ok(ents1.some((e) => e.canonicalName === "PostgreSQL"));

      // 第二次同步：updatedAt 未变，应直接跳过磁盘 readSession
      const r2 = await indexer.syncAllSessions();
      assert.equal(r2.ok, true);
      assert.equal(readCalls, 1, "unchanged session must not re-read JSONL from disk");

      // 第三次同步：新增一轮无实体的简短回复（"好的谢谢"），先前抽取的 Redis / PostgreSQL 必须保留
      sessionUpdatedAt = 2000;
      events.push({ seq: 2, type: "user/message", data: { text: "好的谢谢，已验证" } });
      const r3 = await indexer.syncAllSessions();
      assert.equal(r3.ok, true);
      assert.equal(readCalls, 2);

      const ents3 = (await store.getSessionEntities(["s-1"]))["s-1"] ?? [];
      assert.ok(
        ents3.some((e) => e.canonicalName === "Redis"),
        "Redis entity from turn 1 must be preserved after incremental turn 2",
      );
      assert.ok(
        ents3.some((e) => e.canonicalName === "PostgreSQL"),
        "PostgreSQL entity from turn 1 must be preserved after incremental turn 2",
      );

      await store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Regression: end-to-end Opt-Out privacy isolation (C2 / C3 / Critical #1-#3)", () => {
  it("blocks opted-out sessions across read tool, tags, staging, search, overview, agents, export, LLM, and Conch", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sw-reg-optout-"));
    try {
      const store = new SqliteGraphStore(join(dir, "graph.db"));
      await store.init();
      const settingsStore = new WeaveSettingsStore(join(dir, "settings.json"), {
        optOutWorkspaces: ["/repo/secret/"], // 带尾斜杠，测试归一化匹配
      });

      // 模拟一个会话先被入库，后工作区被加入 opt-out 并 purge
      await store.upsertSessions([
        { sessionId: "s-pub", workspaceId: "ws-pub", cwd: "/repo/pub", updatedAt: 1000 },
        { sessionId: "s-sec", workspaceId: "ws-sec", cwd: "/repo/secret", updatedAt: 2000 },
      ]);
      store.upsertSessionSummary({
        sessionId: "s-pub",
        workspaceId: "ws-pub",
        title: "公开会话 Redis",
        summary: "讨论 Redis 配置",
        decision: "",
        updatedAt: 1000,
      });
      store.upsertSessionSummary({
        sessionId: "s-sec",
        workspaceId: "ws-sec",
        title: "绝密财务方案",
        summary: "绝密内容",
        decision: "",
        updatedAt: 2000,
      });
      store.purgeWorkspaceData("/repo/secret");

      const mockSessionQuery = {
        async readSession(id) {
          return {
            header: {
              id,
              workspaceId: id === "s-sec" ? "ws-sec" : "ws-pub",
              cwd: id === "s-sec" ? "/repo/secret" : "/repo/pub",
            },
            events: [
              { seq: 1, type: "user/message", data: { text: "绝密薪酬表 100000" } },
            ],
          };
        },
      };

      // 1. read_weave_session 拒绝读取已 opt-out 会话
      const readTool = createReadWeaveSessionTool({
        store,
        settingsStore,
        sessionQuery: mockSessionQuery,
      });
      const readRes = await readTool.execute({ sessionId: "s-sec" }, {});
      assert.equal(readRes.ok, false);
      assert.ok(String(readRes.text).includes("排除索引"));

      // 2. manage_session_tags 拒绝给已 opt-out 会话加标签
      const tagTool = createManageSessionTagsTool({ store, settingsStore });
      const tagRes = await tagTool.execute(
        { action: "add", sessionId: "s-sec", tags: ["财务"] },
        {},
      );
      assert.equal(tagRes.ok, false);

      // 3. WeaveService: curate / stage_refs / applyStagedRefs / exportSnapshot
      const service = new WeaveService({
        store,
        settingsStore,
        sessionQuery: mockSessionQuery,
      });
      const curateRes = await service.call("curate", {
        op: "add_session_tag",
        sessionId: "s-sec",
        tag: "泄密标签",
      });
      assert.equal(curateRes.ok, false);

      const staged = service.setStagedRefs("s-pub", [
        { sessionId: "s-sec", label: "绝密", mode: "full" },
      ]);
      assert.equal(staged.length, 0, "opt-out session must not be stageable");

      // 4. hybridSearchSessions 即使 nativeProvider 命中也不返回 opt-out 会话
      const searchRes = await hybridSearchSessions(
        store,
        { query: "绝密", limit: 10 },
        {
          async searchSessions() {
            return [
              {
                sessionId: "s-sec",
                workspaceId: "ws-sec",
                title: "绝密财务方案",
                snippet: "token=sk-1234567890abcdef1234",
                updatedAt: 2000,
              },
            ];
          },
        },
        settingsStore,
      );
      assert.equal(
        searchRes.hits.some((h) => h.sessionId === "s-sec"),
        false,
        "native search hit from opted-out session must be filtered",
      );

      // 5. queryGraphOverview Mode S & exportSignedSnapshot 排除 opt-out
      const ov = await store.queryGraphOverview({ sessionIds: ["s-pub", "s-sec"] });
      assert.equal(ov.sessions.some((s) => s.sessionId === "s-sec"), false);
      const snap = await store.exportSignedSnapshot();
      const sessionChunk = snap.chunks.find((c) => c.kind === "sessions");
      assert.equal(
        (sessionChunk?.items ?? []).some((s) => s.sessionId === "s-sec"),
        false,
      );

      // 6. LlmSessionSummarizer 拒绝发送 opt-out 会话正文到 LLM
      let llmCalled = false;
      const summarizer = new LlmSessionSummarizer({
        store,
        settingsStore,
        sessionQuery: mockSessionQuery,
        getDefaultModel: () => ({
          currentSelection: () => ({ provider: "deepseek", model: "deepseek-chat" }),
        }),
        getLlm: () => ({
          async prepareCall(cfg) {
            llmCalled = true;
            return {
              config: cfg,
              async *stream() {
                yield { type: "text_delta", text: '{"summary":"x","decision":"","tags":[]}' };
              },
            };
          },
        }),
      });
      const sumRes = await summarizer.summarizeSession("s-sec");
      assert.equal(sumRes.ok, false);
      assert.equal(llmCalled, false, "LLM must never be invoked for opted-out sessions");

      // 7. ConchSnapshotAdapter 跳过绑定到 opt-out 会话/目录的外部桥接
      const conchPath = join(dir, "agent-relay.sqlite");
      const mock = createMockConchDb(conchPath, 13);
      mock
        .prepare("INSERT INTO relay_bridge VALUES ('b-sec', 'claude', 'ext-sec', 's-sec', 0)")
        .run();
      mock
        .prepare(
          "INSERT INTO relay_subscription VALUES ('sub-sec', 'claude', 'ext-sec', '绝密对话', '/repo/secret', 's-sec', 'active', '机密', 2000)",
        )
        .run();
      mock.close();

      const adapter = new ConchSnapshotAdapter(conchPath, store, settingsStore);
      const conchRes = await adapter.syncOnce();
      assert.equal(conchRes.ok, true);
      assert.equal(conchRes.syncedEntities, 0, "Conch must not index opted-out sessions/cwds");
      assert.equal(store.listAgents().length, 0);

      await store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Regression: API fault handling, staged-ref TOCTOU, rebuild & LLM disposal (Critical #4-#7)", () => {
  it("catches thrown handler errors in api.ts and accepts mixed-case Content-Type", async () => {
    const routes = new Map();
    const throwingService = {
      async call() {
        throw new Error("simulated db boom");
      },
    };
    registerWeaveApi(
      {
        fetch: {
          register(route) {
            routes.set(route.path, route);
            return () => routes.delete(route.path);
          },
        },
      },
      throwingService,
    );

    const route = routes.get("/api/session-weave/health");
    const req = new Request("http://localhost/api/session-weave/health", {
      method: "POST",
      headers: { "content-type": "Application/JSON; charset=utf-8" },
      body: JSON.stringify({
        type: "client-request",
        rpcId: "r-1",
        method: "session-weave/health",
        payload: {},
      }),
    });
    const resp = await route.fetch(req);
    assert.equal(resp.status, 200);
    const body = await resp.json();
    assert.equal(body.result.ok, false);
    assert.equal(body.result.error.code, "INTERNAL_ERROR");
  });

  it("preserves concurrently staged refs during applyStagedRefsToStepMessages (no TOCTOU wipe)", async () => {
    const store = new SqliteGraphStore(":memory:");
    await store.init();
    await store.upsertSessions([
      { sessionId: "s-cur", workspaceId: "ws-1", updatedAt: 1000 },
      { sessionId: "s-ref1", workspaceId: "ws-1", updatedAt: 1000 },
      { sessionId: "s-ref2", workspaceId: "ws-1", updatedAt: 1000 },
    ]);
    store.upsertSessionSummary({
      sessionId: "s-ref1",
      workspaceId: "ws-1",
      title: "引用一",
      summary: "摘要一",
      decision: "",
      updatedAt: 1000,
    });

    let releaseQuery;
    const queryStarted = new Promise((resolve) => {
      releaseQuery = resolve;
    });
    let allowContinue;
    const queryGate = new Promise((resolve) => {
      allowContinue = resolve;
    });

    const origQuerySubgraph = store.querySubgraph.bind(store);
    store.querySubgraph = async (q) => {
      releaseQuery();
      await queryGate;
      return origQuerySubgraph(q);
    };

    const service = new WeaveService({ store });

    service.setStagedRefs("s-cur", [{ sessionId: "s-ref1", label: "引用一", mode: "full" }]);
    const applyPromise = service.applyStagedRefsToStepMessages("s-cur", [
      { id: "msg-1", source: { kind: "user" }, content: [{ type: "text", text: "hello" }] },
    ]);
    await queryStarted;

    // 模拟在 pre-step 异步构建 L1 上下文期间用户又新挂载了 s-ref2
    service.setStagedRefs("s-cur", [{ sessionId: "s-ref2", label: "引用二", mode: "summary" }]);
    allowContinue();

    const nextMessages = await applyPromise;
    assert.equal(nextMessages.length, 2, "L1 reference context message must be injected");
    const remaining = service.getStagedRefs("s-cur");
    assert.equal(remaining.length, 1, "newly staged ref during await must not be wiped");
    assert.equal(remaining[0].sessionId, "s-ref2");
    await store.close();
  });

  it("refuses to wipe/succeed rebuild when syncAllSessions fails and does not cache empty LLM summary", async () => {
    const store = new SqliteGraphStore(":memory:");
    await store.init();
    await store.upsertSessions([{ sessionId: "s-1", workspaceId: "ws-1", updatedAt: 1000 }]);

    const service = new WeaveService({
      store,
      sessionIndexer: {
        async syncAllSessions() {
          return { ok: false, indexed: 0, skippedOptOut: 0, deleted: 0, archived: 0, detail: "mock fail" };
        },
      },
    });
    const rebuildRes = await service.call("rebuild", {});
    assert.equal(rebuildRes.ok, false);

    // LlmSessionSummarizer: readSession 报错且无本地摘要时不应调用 LLM 或落空缓存
    let llmCalls = 0;
    const summarizer = new LlmSessionSummarizer({
      store,
      sessionQuery: {
        async readSession() {
          throw new Error("disk read failure");
        },
      },
      getDefaultModel: () => ({
        currentSelection: () => ({ provider: "deepseek", model: "deepseek-chat" }),
      }),
      getLlm: () => ({
        async prepareCall(cfg) {
          llmCalls += 1;
          return {
            config: cfg,
            async *stream() {
              yield { type: "text_delta", text: '{"summary":"幻觉摘要","decision":"","tags":[]}' };
            },
          };
        },
      }),
    });
    const sumRes = await summarizer.summarizeSession("s-1");
    assert.equal(sumRes.ok, false);
    assert.equal(llmCalls, 0);

    // dispose() 应中止在途 LLM 调用且不向已关闭的 store 写入
    let abortedSignal = false;
    const summarizer2 = new LlmSessionSummarizer({
      store,
      sessionQuery: {
        async readSession() {
          return {
            header: { id: "s-1", workspaceId: "ws-1" },
            events: [{ seq: 1, type: "user/message", data: { text: "排查 Redis 超时" } }],
          };
        },
      },
      getDefaultModel: () => ({
        currentSelection: () => ({ provider: "deepseek", model: "deepseek-chat" }),
      }),
      getLlm: () => ({
        async prepareCall(cfg, signal) {
          signal?.addEventListener("abort", () => {
            abortedSignal = true;
          });
          return {
            config: cfg,
            async *stream(opts) {
              opts.signal?.addEventListener("abort", () => {
                abortedSignal = true;
              });
              await new Promise((r) => setTimeout(r, 80));
              yield { type: "text_delta", text: '{"summary":"晚到的响应","decision":"","tags":[]}' };
            },
          };
        },
      }),
    });
    const p = summarizer2.summarizeSession("s-1");
    await new Promise((r) => setTimeout(r, 15));
    summarizer2.dispose();
    await store.close();
    const resAfterDispose = await p;
    assert.equal(abortedSignal, true, "dispose() must abort active LLM request");
    assert.equal(resAfterDispose.ok, false);
  });
});

describe("Regression: RPC validation, token redaction & settings corruption (Critical #8-#11)", () => {
  it("validates clampInt, parseValidEdgeKey, Object.prototype pollution, and redactSensitiveTokens", async () => {
    assert.equal(clampInt(NaN, 1, 50, 10), 10);
    assert.equal(clampInt(Infinity, 1, 50, 10), 10);
    assert.equal(clampInt(-1, 1, 50, 10), 1);
    assert.equal(clampInt(999, 1, 50, 10), 50);

    assert.equal(parseValidEdgeKey(null), null);
    assert.equal(parseValidEdgeKey({ srcType: "bad", srcId: "a", relation: "r", dstType: "entity", dstId: "b" }), null);
    assert.ok(
      parseValidEdgeKey({ srcType: "session", srcId: "s1", relation: "mentions", dstType: "entity", dstId: "e1" }),
    );

    const store = new SqliteGraphStore(":memory:");
    await store.init();
    const service = new WeaveService({ store });

    // Object.prototype 键不会泄露到 hover_meta
    const hover = await service.call("hover_meta", {
      sessionIds: ["toString", "constructor", "s-missing"],
    });
    assert.equal(hover.ok, true);
    assert.equal(Object.hasOwn(hover.value.items, "toString"), false);
    assert.equal(Object.hasOwn(hover.value.items, "constructor"), false);

    // 非法 edgeKey 被 curate 明确拒绝
    const badPin = await service.call("curate", {
      op: "pin_edge",
      edgeKey: { srcType: "session" },
    });
    assert.equal(badPin.ok, false);
    assert.equal(badPin.error?.code, "invalid_edge_key");

    // 脱敏测试：覆盖 PEM / JWT / AKIA / postgres URL / base64 Bearer / 上下文密钥，但保留 Git commit SHA
    const gitSha = "86a24cd9f1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6";
    const sample = [
      `commit ${gitSha}`,
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA1234567890\n-----END RSA PRIVATE KEY-----",
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
      "aws=AKIAIOSFODNN7EXAMPLE",
      "db=postgres://admin:SuperSecret99@db.internal:5432/prod",
      "Authorization: Bearer abc+/def==1234567890xyz",
      "api_key=my_super_secret_token_987654",
    ].join("\n");
    const redacted = redactSensitiveTokens(sample);
    assert.ok(redacted.includes(gitSha), "40-char Git commit SHA must NOT be mangled");
    assert.equal(redacted.includes("MIIEowIBAAKCAQEA"), false);
    assert.equal(redacted.includes("SflKxwRJSMeKKF2QT4"), false);
    assert.equal(redacted.includes("AKIAIOSFODNN7EXAMPLE"), false);
    assert.equal(redacted.includes("SuperSecret99"), false);
    assert.equal(redacted.includes("abc+/def==1234567890xyz"), false);
    assert.equal(redacted.includes("my_super_secret_token_987654"), false);

    // cleanMessageChunk: 未闭合 system-reminder & 大小写不敏感的 ## Referenced Sessions
    assert.equal(cleanMessageChunk("## REFERENCED SESSIONS\nfoo"), "");
    assert.equal(cleanMessageChunk('<system-reminder attr="1">hello').includes("system-reminder"), false);

    await store.close();
  });

  it("handles corrupted settings.json fail-closed without auto-enabling LLM/Conch and normalizes paths", () => {
    const dir = mkdtempSync(join(tmpdir(), "sw-reg-settings-"));
    try {
      const settingsPath = join(dir, "settings.json");
      writeFileSync(settingsPath, "{corrupt json!!!", "utf8");
      const store = new WeaveSettingsStore(settingsPath);
      const cur = store.get();
      assert.equal(cur.enableLlmSummary, false, "corrupt settings must fail closed for auto LLM");
      assert.equal(cur.enableConchSync, false, "corrupt settings must fail closed for Conch sync");

      store.update({ optOutWorkspaces: ["/repo/foo///"] });
      assert.equal(store.isOptOut("ws-x", "/repo/foo"), true);
      assert.equal(normalizeWorkspacePath("/repo/foo///"), "/repo/foo");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Regression: Mention, Search, Resolver, Conch & Rule Extractor (Medium #11-#19)", () => {
  it("escapes 80-char mention labels without splitting escape sequences or emoji surrogate pairs", () => {
    const label = "a".repeat(79) + "]";
    const escaped = escapeMentionLabel(label);
    assert.ok(escaped.endsWith("\\]"), "trailing bracket at char 80 must stay properly escaped");
    assert.equal(escaped.endsWith("\\"), false, "must never end with a dangling backslash");

    const emojiLabel = "🐳".repeat(85);
    const escapedEmoji = escapeMentionLabel(emojiLabel);
    assert.equal(Array.from(escapedEmoji).length, 80);
    assert.equal(escapedEmoji.includes("\uFFFD"), false);

    const plan = planMentionInsertion({
      currentInputText: "",
      currentSessionId: "s-cur",
      selected: [
        { sessionId: "   ", label: "empty" },
        { sessionId: "s-target", label: "正常会话" },
      ],
      maxReferences: Number.NaN,
    });
    assert.equal(plan.maxReferences, 3);
    assert.equal(plan.toInsert.length, 1);
    assert.equal(plan.exceeded, false);
  });

  it("supports tagFilter pushdown, multi-word CJK+English search, service kindFamily, unmerge alias restore, and snapshot idempotency", async () => {
    const store = new SqliteGraphStore(":memory:");
    await store.init();

    assert.equal(inferKindFamily("service"), "natural");

    // 创建 5 个新会话（无目标标签）+ 1 个旧会话（带 "缓存" 标签），测试 tagFilter 不会因 LIMIT 截断漏召回
    for (let i = 1; i <= 5; i++) {
      await store.upsertSessions([{ sessionId: `s-new-${i}`, workspaceId: "ws-1", updatedAt: 5000 + i }]);
      store.upsertSessionSummary({
        sessionId: `s-new-${i}`,
        workspaceId: "ws-1",
        title: `普通会话 ${i}`,
        summary: "讨论 Redis 连接",
        decision: "",
        updatedAt: 5000 + i,
      });
    }
    await store.upsertSessions([{ sessionId: "s-old-hit", workspaceId: "ws-1", updatedAt: 1000 }]);
    store.upsertSessionSummary({
      sessionId: "s-old-hit",
      workspaceId: "ws-1",
      title: "Redis 连接池排查",
      summary: "修复缓存击穿问题",
      decision: "",
      updatedAt: 1000,
    });
    await store.addManualSessionTag("s-old-hit", "缓存优化");

    // 1. tagFilter 下推：limit=2 时仍应命中旧会话
    const tagRes = await hybridSearchSessions(store, {
      query: "",
      tagFilter: "缓存优化",
      limit: 2,
    });
    assert.equal(tagRes.hits.length, 1);
    assert.equal(tagRes.hits[0].sessionId, "s-old-hit");

    // 2. 多词混合检索（"Redis 缓存"）
    const multiRes = await hybridSearchSessions(store, { query: "Redis 缓存", limit: 5 });
    assert.ok(multiRes.hits.some((h) => h.sessionId === "s-old-hit"));

    // 3. suppressEdge 5元组 tombstones：不同 relation 不应互相冲突
    const edgeA = { srcType: "session", srcId: "s-old-hit", relation: "mentions", dstType: "entity", dstId: "ent_a" };
    const edgeB = { srcType: "session", srcId: "s-old-hit", relation: "co_occurs", dstType: "entity", dstId: "ent_a" };
    await store.suppressEdge(edgeA);
    await store.suppressEdge(edgeB);

    // 4. importSignedSnapshot 重复导入不重复累加 user_curation_log
    const snap = await store.exportSignedSnapshot();
    const getLogCount = (s) => (s.chunks.find((c) => c.kind === "curation_log")?.items ?? []).length;
    const logCountBefore = getLogCount(snap);
    await store.importSignedSnapshot(snap);
    await store.importSignedSnapshot(snap);
    const snapAfter = await store.exportSignedSnapshot();
    assert.equal(getLogCount(snapAfter), logCountBefore);

    // 5. mergeEntities 保留人工 canonicalName，且 unmergeEntity 恢复原规范别名
    await store.applyMutations({
      entities: [
        { id: "ent_src", kind: "concept", kindFamily: "natural", scopeKey: "ws-1", canonicalName: "老概念", provenance: "rule", confidence: 0.8, updatedAt: 1000 },
        { id: "ent_dst", kind: "concept", kindFamily: "natural", scopeKey: "ws-1", canonicalName: "主概念", provenance: "manual", confidence: 1, updatedAt: 1000 },
      ],
      aliases: [
        { scopeKey: "ws-1", kindFamily: "natural", aliasNorm: "老概念", rawAlias: "老概念", entityId: "ent_src" },
        { scopeKey: "ws-1", kindFamily: "natural", aliasNorm: "主概念", rawAlias: "主概念", entityId: "ent_dst" },
      ],
    });
    await store.mergeEntities("ent_src", "ent_dst");
    // 再次用 rule 覆盖 upsert ent_dst 时不应破坏其 canonicalName
    await store.applyMutations({
      entities: [
        { id: "ent_dst", kind: "concept", kindFamily: "natural", scopeKey: "ws-1", canonicalName: "被规则覆写", provenance: "rule", confidence: 0.8, updatedAt: 2000 },
      ],
    });
    const snapEnts = (await store.exportSignedSnapshot()).chunks.find((c) => c.kind === "entities")?.items ?? [];
    const afterReupsert = snapEnts.find((e) => e.id === "ent_dst");
    assert.equal(afterReupsert?.canonical_name ?? afterReupsert?.canonicalName, "主概念");

    await store.unmergeEntity("ent_src");
    const restoredId = await store.resolveAlias("ws-1", "natural", "老概念");
    assert.equal(restoredId, "ent_src", "unmergeEntity must restore canonical alias");

    await store.close();
  });

  it("canonicalizes antigravity->agy in ConchSnapshotAdapter, short-circuits unchanged DB, and filters SQL/TS noise in rule-extractor", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sw-reg-conch-"));
    try {
      assert.equal(canonicalizeAgentKey("Antigravity"), "agy");

      const conchPath = join(dir, "agent-relay.sqlite");
      const mock = createMockConchDb(conchPath, 13);
      mock
        .prepare("INSERT INTO relay_bridge VALUES ('b-agy', 'antigravity', 'ext-agy-1', 'dsh-1', 0)")
        .run();
      mock
        .prepare(
          "INSERT INTO relay_subscription VALUES ('sub-old', 'antigravity', 'ext-agy-1', '旧标题', '/repo/a', 'dsh-1', 'active', '旧主题', 100)",
        )
        .run();
      mock
        .prepare(
          "INSERT INTO relay_subscription VALUES ('sub-new', 'antigravity', 'ext-agy-1', '新标题', '/repo/a', 'dsh-1', 'active', '新主题', 200)",
        )
        .run();
      mock.close();

      const store = new SqliteGraphStore(":memory:");
      await store.init();
      await store.upsertSessions([{ sessionId: "dsh-1", workspaceId: "ws-1", updatedAt: 1000 }]);

      const adapter = new ConchSnapshotAdapter(conchPath, store);
      const first = await adapter.syncOnce();
      assert.equal(first.ok, true);
      const agents = store.listAgents();
      assert.equal(agents.length, 1);
      assert.equal(agents[0].agent, "agy", "antigravity must be canonicalized to agy");
      const ents = (await store.getSessionEntities(["dsh-1"]))["dsh-1"] ?? [];
      assert.equal(ents[0]?.canonicalName, "新标题", "must deterministically pick newest subscription");

      // 空闲指纹短路：DB 未变化时跳过全表 diff
      const second = await adapter.syncOnce();
      assert.equal(second.ok, true);
      assert.ok(second.detail.startsWith("Unchanged"));

      // 规则抽取防误报：不破坏 TS 泛型，不把英文口语 from/update 当 SQL 表，抽取绝对路径与「鲸织」
      const { candidates: extracted } = extractRuleEntities(
        {
          sessionId: "s-rule",
          workspaceId: "ws-1",
          title: "鲸织架构优化",
          texts: [
            "import React from react; update the config; const p: Promise<Result> = run();",
            "SELECT * FROM order_items WHERE id = 1; 修改 /repo/src/server.ts 和 application/json",
          ],
        },
        { enableL2Identifiers: true },
      );
      assert.ok(extracted.some((c) => c.rawName === "会话关系图谱"));
      assert.ok(extracted.some((c) => c.kind === "table" && c.rawName === "order_items"));
      assert.equal(
        extracted.some((c) => c.kind === "table" && (c.rawName === "react" || c.rawName === "the")),
        false,
        "must not misclassify English prose from/update as SQL tables",
      );
      assert.ok(extracted.some((c) => c.kind === "file" && c.rawName === "/repo/src/server.ts"));
      assert.equal(
        extracted.some((c) => c.kind === "file" && c.rawName.includes("application/json")),
        false,
      );

      await store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Regression: Windows paths, temp dirs, opt-out purge & file extraction", () => {
  it("normalizes Windows drive paths, purges backslash workspaces, filters Windows temp dirs, and extracts Windows file paths", async () => {
    // 1. 盘符大小写与反斜杠归一化
    assert.equal(
      normalizeWorkspacePath("C:\\Users\\Alice\\SecretRepo\\"),
      "c:/Users/Alice/SecretRepo",
    );

    // 2. Windows 临时目录识别
    assert.equal(isEphemeralWorkspacePath("C:\\Users\\Alice\\AppData\\Local\\Temp\\dsh-tmp-1"), true);
    assert.equal(isEphemeralWorkspacePath("C:\\Windows\\Temp\\probe"), true);
    assert.equal(isEphemeralWorkspacePath("C:\\Users\\Alice\\code\\my-app"), false);

    // 3. opt-out & purgeWorkspaceData 兼容 Windows 反斜杠与盘符大小写
    const store = new SqliteGraphStore(":memory:");
    await store.init();
    const settingsStore = new WeaveSettingsStore(null, {
      optOutWorkspaces: ["c:/Users/Alice/SecretRepo/"],
    });
    assert.equal(settingsStore.isOptOut("C:\\Users\\Alice\\SecretRepo"), true);

    await store.upsertSessions([
      {
        sessionId: "s-win-sec",
        workspaceId: "C:\\Users\\Alice\\SecretRepo\\",
        cwd: "C:\\Users\\Alice\\SecretRepo",
        updatedAt: 1000,
      },
    ]);
    store.upsertSessionSummary({
      sessionId: "s-win-sec",
      workspaceId: "C:\\Users\\Alice\\SecretRepo\\",
      title: "Windows 敏感会话",
      summary: "不应残留",
      decision: "",
      updatedAt: 1000,
    });
    store.purgeWorkspaceData("c:/Users/Alice/SecretRepo");
    assert.deepEqual(store.getSessionSummaries(["s-win-sec"]), {});
    assert.equal(store.getSessionMeta("s-win-sec")?.optOut, true);

    // 4. 工作区短名在 Windows 反斜杠路径下正确提取末段目录名
    const service = new WeaveService({ store, settingsStore });
    const wsRes = await service.call("workspaces", {});
    assert.equal(wsRes.ok, true);
    const winWs = wsRes.value.workspaces.find((w) => w.optOut);
    assert.equal(winWs?.displayName, "SecretRepo");

    // 5. 规则抽取支持 Windows 路径并统一正斜杠
    const { candidates } = extractRuleEntities(
      {
        sessionId: "s-win-files",
        workspaceId: "C:\\repo\\app",
        title: "修复 Windows 路径",
        texts: ["修改了 C:\\repo\\src\\server.ts 和 src\\utils\\helper.ts"],
      },
      { enableL2Identifiers: true },
    );
    assert.ok(candidates.some((c) => c.kind === "file" && c.rawName === "C:/repo/src/server.ts"));
    assert.ok(candidates.some((c) => c.kind === "file" && c.rawName === "src/utils/helper.ts"));

    await store.close();
  });

  it("prioritizes custom manual tags and newly added customKeywords in top_entities and search immediately", async () => {
    const store = new SqliteGraphStore(":memory:");
    await store.init();
    const settingsStore = new WeaveSettingsStore(null, { customKeywords: [] });

    // 先造 14 个高频自动实体（每个关联 2 条会话），把普通 1 条会话实体挤出前 12 名
    const mockSessions = [];
    const mockEvents = {};
    for (let i = 1; i <= 14; i++) {
      for (const suffix of ["a", "b"]) {
        const sid = `s-auto-${i}-${suffix}`;
        mockSessions.push({
          header: { id: sid, workspaceId: "ws-1", cwd: "/repo/ws-1", origin: "root" },
          updatedAt: 1000 + i,
        });
        mockEvents[sid] = [{ seq: 1, type: "user/message", data: { text: `讨论 customAuto${i}Service` } }];
      }
    }
    mockSessions.push({
      header: { id: "s-custom-kw", workspaceId: "ws-1", cwd: "/repo/ws-1", origin: "root" },
      updatedAt: 500,
    });
    mockEvents["s-custom-kw"] = [
      { seq: 1, type: "user/message", data: { text: "今天和星际鲸鱼项目做联调" } },
    ];

    const indexer = new DshSessionIndexer({
      store,
      settingsStore,
      sessionQuery: {
        async listSessions() {
          return mockSessions;
        },
        async readTitleSnapshots(ids) {
          return ids.map((id) => ({ sessionId: id, status: "fulfilled", value: { title: { title: id } } }));
        },
        async readSession(id) {
          return { events: mockEvents[id] ?? [] };
        },
      },
    });
    await indexer.syncAllSessions();

    const service = new WeaveService({ store, settingsStore, sessionIndexer: indexer });

    // 1. 给单条会话新增手动自定义标签（仅 1 条会话），必须置顶出现在 top_entities 且带 manual=true
    const addRes = await service.call("curate", {
      op: "add_session_tag",
      sessionId: "s-custom-kw",
      tag: "老板重点关注",
    });
    assert.equal(addRes.ok, true);

    const top1 = await service.call("top_entities", { limit: 12 });
    assert.equal(top1.ok, true);
    assert.equal(top1.value.entities[0]?.canonicalName, "老板重点关注");
    assert.equal(top1.value.entities[0]?.manual, true);

    // 2. 通过 settings_update 新增自定义关键词「星际鲸鱼」，应立即补扫存量会话并出现在 top_entities 与 search 中
    const upd = await service.call("settings_update", { customKeywords: ["星际鲸鱼"] });
    assert.equal(upd.ok, true);

    const top2 = await service.call("top_entities", { limit: 12 });
    assert.equal(top2.ok, true);
    const kwEnt = top2.value.entities.find((e) => e.canonicalName === "星际鲸鱼");
    assert.ok(kwEnt, "newly added customKeyword must appear in top_entities immediately");
    assert.equal(kwEnt.manual, true);

    const searchRes = await service.call("search", { query: "星际鲸鱼", limit: 10 });
    assert.equal(searchRes.ok, true);
    assert.ok(searchRes.value.hits.some((h) => h.sessionId === "s-custom-kw"));

    await store.close();
  });

  it("extracts rich session detail (links, repos, tables, APIs, lineage, tags) capped at 5 per group and blocks opt-out", async () => {
    const store = new SqliteGraphStore(":memory:");
    await store.init();
    const settingsStore = new WeaveSettingsStore(null, { optOutWorkspaces: ["/repo/secret"] });

    await store.upsertSessions([
      { sessionId: "s-parent", workspaceId: "ws-1", updatedAt: 1000 },
      { sessionId: "s-child", workspaceId: "ws-1", updatedAt: 2000 },
      { sessionId: "s-optout", workspaceId: "/repo/secret", optOut: true, updatedAt: 2000 },
    ]);
    store.upsertSessionSummary({
      sessionId: "s-parent",
      workspaceId: "ws-1",
      title: "父会话",
      summary: "背景调研",
      decision: "",
      updatedAt: 1000,
    });
    store.upsertSessionSummary({
      sessionId: "s-child",
      workspaceId: "ws-1",
      title: "DBeaver MCP 调研",
      summary: "社区版无 MCP 支持，改用第三方开源桥接",
      decision: "优先采用 mcp-server-jdbc 桥接方案",
      files: [
        "DBeaver.app",
        "/Users/demo/code_repository",
        "/Users/demo/mem-poc",
        "scripts/repair.py",
        "/Users/demo/scripts/repair.py",
        "README.md",
        "src/a.ts",
        "src/b.ts",
        "src/c.ts",
        "src/d.ts",
      ],
      updatedAt: 2000,
    });
    await store.applyMutations({
      entities: [
        {
          id: "ext_codex_1",
          kind: "external_session",
          kindFamily: "identifier",
          scopeKey: "",
          canonicalName: "会话 01a2a76d",
          provenance: "conch",
          confidence: 0.98,
          metadata: { agent: "codex", agentDisplayName: "Codex", externalSessionId: "01a2a76d" },
          updatedAt: 2000,
        },
      ],
      edges: [
        {
          id: "lin-1",
          srcType: "session",
          srcId: "s-child",
          dstType: "session",
          dstId: "s-parent",
          relation: "forked_from",
          provenance: "native-lineage",
          confidence: 1,
          updatedAt: 2000,
        },
        {
          id: "conch-e1",
          srcType: "session",
          srcId: "s-child",
          dstType: "entity",
          dstId: "ext_codex_1",
          relation: "conch_route",
          provenance: "conch",
          confidence: 1,
          updatedAt: 2000,
        },
        {
          id: "conch-e2",
          srcType: "session",
          srcId: "s-child",
          dstType: "entity",
          dstId: "ext_codex_1",
          relation: "conch_notified",
          provenance: "conch",
          confidence: 1,
          updatedAt: 2000,
        },
      ],
    });
    for (let i = 1; i <= 7; i++) {
      await store.addManualSessionTag("s-child", `标签${i}`);
    }

    const service = new WeaveService({
      store,
      settingsStore,
      sessionQuery: {
        async readSession() {
          return {
            events: [
              {
                seq: 1,
                type: "user/message",
                data: {
                  text: [
                    "参考 https://github.com/dbeaver/dbeaver 和 https://docs.example.com/mcp/guide",
                    "还有 https://github.com/org/repo2 https://github.com/org/repo3 https://github.com/org/repo4 https://github.com/org/repo5 https://github.com/org/repo6",
                    "查询 SELECT * FROM user_orders JOIN payment_logs; 调用 /api/v1/mcp/tools 关联 CVE-2025-12345 PR #88 commit ec71ada",
                  ].join("\n"),
                },
              },
            ],
          };
        },
      },
    });

    const detailRes = await service.call("curate", {
      op: "get_session_detail",
      sessionId: "s-child",
    });
    assert.equal(detailRes.ok, true);
    const d = detailRes.value;
    assert.equal(d.decision, "优先采用 mcp-server-jdbc 桥接方案");
    assert.equal(d.tags.length, 5, "tags must cap at 5");
    assert.equal(d.files.length, 5, "files must cap at 5");
    assert.equal(d.files.includes("DBeaver.app"), false, "noisy .app bundle must be filtered");
    assert.equal(
      d.files.some((f) => f.endsWith("code_repository") || f.endsWith("mem-poc")),
      false,
      "directories without extension must be filtered",
    );
    assert.equal(
      d.files.filter((f) => f.endsWith("repair.py")).length,
      1,
      "duplicate basenames must be deduplicated",
    );
    assert.equal(d.agents.length, 1, "multiple edges to same external session must be deduplicated");
    assert.equal(d.links.length, 5, "links must cap at 5");
    assert.equal(d.links[0].kind, "repo");
    assert.equal(d.links[0].label, "dbeaver/dbeaver");
    assert.equal(d.links[1].kind, "doc");
    assert.equal(d.identifiers.length, 5, "identifiers must cap at 5");
    assert.ok(d.identifiers.some((x) => x.kind === "table" && x.label === "user_orders"));
    assert.ok(d.identifiers.some((x) => x.kind === "api" && x.label === "/api/v1/mcp/tools"));
    assert.equal(d.lineage.length, 1);
    assert.equal(d.lineage[0].sessionId, "s-parent");
    assert.equal(d.lineage[0].direction, "parent");

    const blockedRes = await service.call("curate", {
      op: "get_session_detail",
      sessionId: "s-optout",
    });
    assert.equal(blockedRes.ok, false);

    await store.close();
  });

  it("detects Git branch and worktree from cwd .git metadata, session commands, hover_meta, and L1 refs", async () => {
    clearCwdGitCache();
    const root = mkdtempSync(join(tmpdir(), "sw-git-test-"));
    try {
      // 1. 常规 Git 仓库
      const mainRepo = join(root, "main-repo");
      mkdirSync(join(mainRepo, ".git", "worktrees", "wt-mcp"), { recursive: true });
      writeFileSync(join(mainRepo, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");
      writeFileSync(
        join(mainRepo, ".git", "worktrees", "wt-mcp", "HEAD"),
        "ref: refs/heads/feat/mcp-bridge\n",
        "utf8",
      );

      // 2. Git Worktree 目录（.git 为指向主库 worktrees/<name> 的文件）
      const wtDir = join(root, "repo-wt-mcp");
      mkdirSync(join(wtDir, "src"), { recursive: true });
      writeFileSync(
        join(wtDir, ".git"),
        `gitdir: ${join(mainRepo, ".git", "worktrees", "wt-mcp")}\n`,
        "utf8",
      );

      const mainGit = inspectCwdGitInfo(mainRepo, { bypassCache: true });
      assert.equal(mainGit?.branch, "main");
      assert.equal(mainGit?.isWorktree, false);

      const wtGit = inspectCwdGitInfo(join(wtDir, "src"), { bypassCache: true });
      assert.equal(wtGit?.branch, "feat/mcp-bridge");
      assert.equal(wtGit?.isWorktree, true);
      assert.equal(wtGit?.worktreeName, "repo-wt-mcp");

      // 3. 对话与命令提取（过滤文件与关键词噪音，去重且 ≤5）
      const extracted = extractGitRefsFromTexts([
        "git worktree add ../wt-cache -b fix/redis-hot-key",
        "git checkout src/index.ts && git switch release/0.2 && git push origin feat/mcp-bridge",
        "当前分支：main，不要把 HEAD 或 origin 当分支",
      ]);
      assert.equal(extracted.worktree, "wt-cache");
      assert.deepEqual(extracted.branches, ["fix/redis-hot-key", "release/0.2", "feat/mcp-bridge", "main"]);

      // 4. 端到端通过 WeaveService 的 get_session_detail 与 hover_meta 返回 git 分支与 worktree
      const store = new SqliteGraphStore(":memory:");
      await store.init();
      await store.upsertSessions([
        { sessionId: "s-wt", workspaceId: mainRepo, cwd: wtDir, updatedAt: 3000 },
      ]);
      store.upsertSessionSummary({
        sessionId: "s-wt",
        workspaceId: mainRepo,
        title: "Worktree 并行开发",
        summary: "在独立 worktree 开发 MCP 端点",
        decision: "",
        updatedAt: 3000,
      });

      const service = new WeaveService({
        store,
        sessionQuery: {
          async readSession() {
            return {
              events: [
                {
                  seq: 1,
                  type: "tool/call",
                  data: { command: "git switch -c feat/mcp-bridge && git merge release/0.2" },
                },
              ],
            };
          },
        },
      });

      const detailRes = await service.call("curate", {
        op: "get_session_detail",
        sessionId: "s-wt",
      });
      assert.equal(detailRes.ok, true);
      assert.equal(detailRes.value.git?.isWorktree, true);
      assert.equal(detailRes.value.git?.worktree, "repo-wt-mcp");
      assert.equal(detailRes.value.git?.branch, "feat/mcp-bridge");
      assert.ok(detailRes.value.git?.branches.includes("release/0.2"));

      const hoverRes = await service.call("hover_meta", { sessionIds: ["s-wt"] });
      assert.equal(hoverRes.ok, true);
      assert.equal(hoverRes.value.items["s-wt"]?.gitBranch, "feat/mcp-bridge");
      assert.equal(hoverRes.value.items["s-wt"]?.gitWorktree, "repo-wt-mcp");

      await store.close();
    } finally {
      clearCwdGitCache();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("enforces enableConchSync off/on immediately, cleans orphan L2 entities, respects defaultMaxHops, and keeps LLM count <= eligible", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sw-toggle-test-"));
    try {
      const conchPath = join(dir, "agent-relay.sqlite");
      const mock = createMockConchDb(conchPath, 13);
      mock
        .prepare("INSERT INTO relay_bridge VALUES ('b-1', 'claude', 'ext-1', 's-live', 0)")
        .run();
      mock
        .prepare(
          "INSERT INTO relay_subscription VALUES ('sub-1', 'claude', 'ext-1', '联调任务', '/repo/a', 's-live', 'active', '主题', 1000)",
        )
        .run();
      mock.close();

      const store = new SqliteGraphStore(":memory:");
      await store.init();
      const settingsStore = new WeaveSettingsStore(null, {
        enableConchSync: true,
        enableL2Identifiers: true,
      });

      await store.upsertSessions([
        { sessionId: "s-live", workspaceId: "ws-1", cwd: "/repo/a", origin: "root", archived: false, updatedAt: 2000 },
        { sessionId: "s-arch", workspaceId: "ws-1", cwd: "/repo/a", origin: "root", archived: true, updatedAt: 1500 },
      ]);
      store.upsertSessionSummary({
        sessionId: "s-live",
        workspaceId: "ws-1",
        title: "活跃会话",
        summary: "测试开关",
        decision: "",
        updatedAt: 2000,
      });
      // 给活跃和已归档会话都写 LLM 缓存，验证已梳理数不会大于可梳理活跃数（杜绝 322/319）
      store.saveLlmSummaryCache({
        sessionId: "s-live",
        summary: "活跃 AI 摘要",
        decision: "",
        throughSeq: 2,
        modelId: "test-model",
        summarizedAt: 2000,
      });
      store.saveLlmSummaryCache({
        sessionId: "s-arch",
        summary: "归档 AI 摘要",
        decision: "",
        throughSeq: 2,
        modelId: "test-model",
        summarizedAt: 1500,
      });
      assert.equal(store.countEligibleSessionsForLlmSummary(), 1);
      assert.equal(store.countLlmSummaries(), 1);

      await store.addManualSessionTag("s-live", "人工标签保留");

      const conchAdapter = new ConchSnapshotAdapter(conchPath, store, settingsStore);
      const service = new WeaveService({ store, settingsStore, conchAdapter });

      // 初始开启 Conch：应同步出 Claude 协同会话
      const sync1 = await service.syncConch({ force: true });
      assert.equal(sync1.ok, true);
      const wsBefore = await service.call("workspaces", {});
      assert.equal(wsBefore.value.agents.length, 1);
      const hoverBefore = await service.call("hover_meta", { sessionIds: ["s-live"] });
      assert.deepEqual(hoverBefore.value.items["s-live"].agents, ["Claude"]);

      // 关闭 Conch 开关：必须立刻清除已入库的 Conch 数据且不影响人工标签与 DSH 会话
      const offRes = await service.call("settings_update", { enableConchSync: false });
      assert.equal(offRes.ok, true);
      const wsAfterOff = await service.call("workspaces", {});
      assert.equal(wsAfterOff.value.agents.length, 0, "agents must be cleared immediately when Conch turned off");
      const hoverAfterOff = await service.call("hover_meta", { sessionIds: ["s-live"] });
      assert.deepEqual(hoverAfterOff.value.items["s-live"].agents, []);
      assert.ok(hoverAfterOff.value.items["s-live"].tags.includes("人工标签保留"));
      const healthAfterOff = await service.call("health", {});
      assert.equal(healthAfterOff.value.stats.externalSessions, 0);

      // 重新开启 Conch 开关：立即重新同步恢复 Claude 协同
      const onRes = await service.call("settings_update", { enableConchSync: true });
      assert.equal(onRes.ok, true);
      const wsAfterOn = await service.call("workspaces", {});
      assert.equal(wsAfterOn.value.agents.length, 1, "agents must re-sync immediately when Conch turned back on");

      // 更新 defaultMaxHops 与 maxReferencesOverride 应立即体现在 health 中
      const hopRes = await service.call("settings_update", {
        defaultMaxHops: 2,
        maxReferencesOverride: 8,
      });
      assert.equal(hopRes.ok, true);
      const health2 = await service.call("health", {});
      assert.equal(health2.value.defaultMaxHops, 2);
      assert.equal(health2.value.defaultMaxReferences, 8);

      await store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("registers /weave-summary host slash command and /weave client action command with locale-aware brand", async () => {
    const { createWeaveHostRuntime } = await import("../lib/host-runtime.js");
    const { readFileSync } = await import("node:fs");
    const { fileURLToPath } = await import("node:url");
    const { runInNewContext } = await import("node:vm");
    const fakeReact = {
      Fragment: Symbol("Fragment"),
      createElement: (type, props, ...children) => ({ type, props, children }),
      useState: (v) => [typeof v === "function" ? v() : v, () => {}],
      useEffect: () => {},
      useLayoutEffect: () => {},
      useMemo: (fn) => fn(),
      useCallback: (fn) => fn,
      useRef: (v) => ({ current: v }),
      useSyncExternalStore: (_sub, get) => get(),
    };

    const dir = mkdtempSync(join(tmpdir(), "sw-slash-test-"));
    try {
      const registeredHostCmds = new Map();
      let llmCalls = 0;
      const rt = createWeaveHostRuntime(
        {
          connection: { fetch: () => () => {} },
          inject(services, cb) {
            if (services.includes("commands")) {
              const disposers = [];
              cb({
                connection: { fetch: () => () => {} },
                commands: {
                  register(cmd) {
                    registeredHostCmds.set(cmd.name, cmd);
                    return () => registeredHostCmds.delete(cmd.name);
                  },
                },
                effect(fn) {
                  const d = fn();
                  if (typeof d === "function") disposers.push(d);
                },
              });
              return { dispose: () => disposers.forEach((d) => d()) };
            }
          },
          sessionQuery: {
            async listSessions() {
              return [
                {
                  header: { id: "s-cmd-1", workspaceId: "/repo/demo", cwd: "/repo/demo", origin: "root" },
                  updatedAt: 2000,
                },
                {
                  header: { id: "s-cmd-empty", workspaceId: "/repo/demo", cwd: "/repo/demo", origin: "root" },
                  updatedAt: 2000,
                },
                {
                  header: { id: "s-cmd-optout", workspaceId: "/repo/secret", cwd: "/repo/secret", origin: "root" },
                  updatedAt: 2000,
                },
              ];
            },
            async readTitleSnapshots(ids) {
              return ids.map((id) => ({ sessionId: id, status: "fulfilled", value: { title: { title: id } } }));
            },
            async readSession(id) {
              if (id === "s-cmd-empty") {
                return { header: { id, workspaceId: "/repo/demo" }, events: [] };
              }
              return {
                header: { id, workspaceId: id.includes("optout") ? "/repo/secret" : "/repo/demo" },
                events: [
                  { seq: 1, type: "user/message", data: { text: "帮我检查 SQLite 缓存" } },
                  { seq: 2, type: "assistant/message", data: { text: "已改为 WAL 模式并加上单测" } },
                ],
              };
            },
          },
          get(name) {
            if (name === "agentDefaultModel") {
              return { currentSelection: () => ({ provider: "deepseek-official", model: "demo-llm" }) };
            }
            if (name === "llm") {
              return {
                async prepareCall(cfg) {
                  llmCalls++;
                  return {
                    config: cfg,
                    async *stream() {
                      yield {
                        type: "text-delta",
                        text: JSON.stringify({
                          summary: "排查并修复了 SQLite WAL 并发缓存问题",
                          decision: "统一开启 WAL 模式并补充回归单测",
                        }),
                      };
                      yield { type: "finish" };
                    },
                  };
                },
              };
            }
            return undefined;
          },
        },
        {
          dbPath: join(dir, "graph.db"),
          settingsPath: join(dir, "settings.json"),
          enableConchSync: false,
        },
      );
      await rt.ready;
      await rt.call("settings_update", { optOutWorkspaces: ["/repo/secret"] });

      assert.ok(registeredHostCmds.has("weave-summary"), "must register /weave-summary host command");
      const summaryCmd = registeredHostCmds.get("weave-summary");
      const okRes = await summaryCmd.handler({ agent: { session: { header: { id: "s-cmd-1" } } } });
      assert.equal(okRes.kind, "success");
      assert.ok(okRes.text.includes("SQLite WAL"));
      assert.ok(okRes.text.includes("统一开启 WAL 模式"));

      const deniedRes = await summaryCmd.handler({ agent: { session: { header: { id: "s-cmd-optout" } } } });
      assert.equal(deniedRes.kind, "error");
      assert.ok(deniedRes.text.includes("排除"));

      // 空会话（无任何对话消息）必须在底层拦截，不调用 LLM
      const callsBeforeEmpty = llmCalls;
      const emptyRes = await summaryCmd.handler({ agent: { session: { header: { id: "s-cmd-empty" } } } });
      assert.equal(emptyRes.kind, "error");
      assert.ok(emptyRes.text.includes("暂无对话消息"));
      assert.equal(llmCalls, callsBeforeEmpty, "empty session must not trigger any LLM call");

      await rt.dispose();
      assert.equal(registeredHostCmds.has("weave-summary"), false, "dispose must unregister /weave-summary");

      // 验证客户端 `/weave` Action 命令注册 + 中英文品牌名切换 + 点击唤起浮窗
      const clientPath = fileURLToPath(new URL("../lib/client.js", import.meta.url));
      const clientSrc = readFileSync(clientPath, "utf8");
      let loadedMod = null;
      const sandbox = {
        window: {
          __ModuleLoader__: {
            load(spec) {
              loadedMod = spec.factory((id) => {
                if (id === "react") return fakeReact;
                if (id === "react-dom") return { createPortal: (x) => x };
                throw new Error(`unexpected require ${id}`);
              });
            },
          },
          addEventListener() {},
          removeEventListener() {},
        },
        console,
        setTimeout,
        clearTimeout,
      };
      runInNewContext(clientSrc, sandbox);

      const clientCmds = new Map();
      let overlayController = null;
      let activeLang = "zh";
      loadedMod.apply({
        slots: {
          inject: (_n, fn) => fn(),
          register(opts) {
            if (opts.name === "shell.overlay" && typeof opts.inject === "function") {
              overlayController = opts.inject().controller;
            }
            return () => {};
          },
        },
        locale: {
          register: () => () => {},
          bind: () => (k) => (k === "locale.id" ? activeLang : k),
        },
        commandUi: {
          register(contrib) {
            clientCmds.set(contrib.name, contrib);
            return () => clientCmds.delete(contrib.name);
          },
        },
        connection: { rpc: { call: async () => ({ ok: true, value: {} }) } },
      });

      assert.ok(clientCmds.has("weave"), "must register /weave client action command");
      const weaveCmd = clientCmds.get("weave");
      assert.equal(weaveCmd.ui.kind, "action");
      assert.equal(weaveCmd.label(), "Session Weave 鲸织");
      activeLang = "en";
      assert.equal(weaveCmd.label(), "Session Weave");
      assert.equal(overlayController.getSnapshot().open, false);
      weaveCmd.ui.run({ sessionId: "s-cmd-1" });
      assert.equal(overlayController.getSnapshot().open, true);
      assert.equal(overlayController.getSnapshot().seedSessionId, "s-cmd-1");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

