import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SqliteGraphStore } from "../lib/store/sqlite-store.js";
import { WeaveSettingsStore } from "../lib/services/settings-store.js";
import {
  AUXILIARY_CLEANUP_TASK,
  SessionCleanupService,
  parseCleanupVerdictLines,
} from "../lib/services/session-cleanup.js";
import { WeaveService } from "../lib/services/weave-service.js";
import { registerWeaveApi } from "../lib/api.js";
import { createWeaveHostRuntime } from "../lib/host-runtime.js";
import { DshSessionIndexer } from "../lib/indexer/session-sync.js";
import { formatNativeSessionMention } from "../lib/services/mention.js";

const DAY = 24 * 60 * 60 * 1000;

function createMockLlm(handler) {
  const calls = [];
  return {
    calls,
    async prepareCall(config, _signal, configure) {
      let finalConfig = { ...config };
      if (typeof configure === "function") {
        finalConfig = configure(finalConfig, {
          provider: config.provider,
          id: config.model,
          reasoning: { efforts: [{ id: "low" }, { id: "high" }] },
        });
      }
      return {
        config: finalConfig,
        async *stream(opts) {
          calls.push({ config: finalConfig, opts });
          const res = await handler(opts, finalConfig, calls.length);
          if (res.throwError) throw res.throwError;
          if (res.usage) {
            yield { type: "usage", usage: res.usage };
          }
          if (res.text) {
            yield { type: "text-delta", text: res.text };
          }
          if (res.finishReason) {
            yield { type: "finish", reason: res.finishReason };
          }
        },
      };
    },
  };
}

describe("Session Cleanup: Migration v3, curation replay & settings normalization", () => {
  it("upgrades schema v2 database to v3 and replays dismiss_cleanup / undismiss_cleanup across rebuild", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sw-cln-mig-"));
    const dbPath = join(dir, "graph.db");
    try {
      // 模拟旧版 v2 数据库
      const legacy = new DatabaseSync(dbPath);
      legacy.exec(`
        PRAGMA user_version = 2;
        CREATE TABLE session_summaries (
          session_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, title TEXT NOT NULL,
          summary TEXT NOT NULL DEFAULT '', decision TEXT NOT NULL DEFAULT '',
          tags_text TEXT NOT NULL DEFAULT '', files_json TEXT NOT NULL DEFAULT '[]',
          captured_through_seq INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL, indexed_at INTEGER NOT NULL
        ) STRICT;
        CREATE VIRTUAL TABLE fts_summary_trigram USING fts5(session_id UNINDEXED, title, summary, decision, tags_text, tokenize='trigram');
        CREATE TABLE entity_embeddings (entity_id TEXT PRIMARY KEY, model_id TEXT NOT NULL, dim INTEGER NOT NULL, vector BLOB NOT NULL, updated_at INTEGER NOT NULL) STRICT;
        CREATE TABLE user_curation_log (seq INTEGER PRIMARY KEY AUTOINCREMENT, op_type TEXT NOT NULL, payload_json TEXT NOT NULL, created_at INTEGER NOT NULL) STRICT;
        CREATE TABLE sync_state (source_name TEXT PRIMARY KEY, cursor_json TEXT NOT NULL DEFAULT '{}', schema_ok INTEGER NOT NULL DEFAULT 1, detail TEXT NOT NULL DEFAULT '', last_synced_at INTEGER NOT NULL) STRICT;
        CREATE TABLE graph_sessions (session_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, cwd TEXT NOT NULL DEFAULT '', origin TEXT NOT NULL DEFAULT 'root', archived INTEGER NOT NULL DEFAULT 0, deleted INTEGER NOT NULL DEFAULT 0, opt_out INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL) STRICT;
        CREATE TABLE entities (id TEXT PRIMARY KEY, kind_family TEXT NOT NULL, kind TEXT NOT NULL, canonical_name TEXT NOT NULL, scope_key TEXT NOT NULL DEFAULT '', provenance TEXT NOT NULL DEFAULT 'rule', confidence REAL NOT NULL DEFAULT 0.8, status TEXT NOT NULL DEFAULT 'active', merged_into_id TEXT DEFAULT NULL, metadata_json TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL) STRICT;
        CREATE TABLE entity_aliases (scope_key TEXT NOT NULL DEFAULT '', kind_family TEXT NOT NULL, alias_norm TEXT NOT NULL, entity_id TEXT NOT NULL, raw_alias TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (scope_key, kind_family, alias_norm)) STRICT;
        CREATE TABLE entity_ws_stats (entity_id TEXT NOT NULL, workspace_id TEXT NOT NULL, session_cnt INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (entity_id, workspace_id)) STRICT;
        CREATE TABLE edges (id TEXT PRIMARY KEY, src_type TEXT NOT NULL, src_id TEXT NOT NULL, dst_type TEXT NOT NULL, dst_id TEXT NOT NULL, relation TEXT NOT NULL, provenance TEXT NOT NULL, confidence REAL NOT NULL DEFAULT 0.8, pinned INTEGER NOT NULL DEFAULT 0, suppressed INTEGER NOT NULL DEFAULT 0, source_gone INTEGER NOT NULL DEFAULT 0, valid_from INTEGER DEFAULT NULL, valid_to INTEGER DEFAULT NULL, metadata_json TEXT NOT NULL DEFAULT '{}', updated_at INTEGER NOT NULL) STRICT;
        CREATE UNIQUE INDEX idx_edges_uniq ON edges(src_type, src_id, relation, dst_type, dst_id);
        CREATE TABLE entity_merge_suggestions (id TEXT PRIMARY KEY, source_entity_id TEXT NOT NULL, target_entity_id TEXT NOT NULL, dice_score REAL NOT NULL, cosine_score REAL DEFAULT NULL, status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL) STRICT;
        CREATE TABLE entity_merge_blocks (entity_a TEXT NOT NULL, entity_b TEXT NOT NULL, reason TEXT NOT NULL DEFAULT 'dismissed', created_at INTEGER NOT NULL, PRIMARY KEY (entity_a, entity_b)) STRICT;
        CREATE TABLE llm_summary_cache (session_id TEXT PRIMARY KEY, through_seq INTEGER NOT NULL DEFAULT 0, model_id TEXT NOT NULL DEFAULT '', summary TEXT NOT NULL DEFAULT '', decision TEXT NOT NULL DEFAULT '', summarized_at INTEGER NOT NULL) STRICT;
        INSERT INTO graph_sessions (session_id, workspace_id, updated_at) VALUES ('s-old', 'ws-1', 1000);
        INSERT INTO session_summaries (session_id, workspace_id, title, summary, decision, tags_text, files_json, captured_through_seq, updated_at, indexed_at)
          VALUES ('s-old', 'ws-1', '旧版本会话', '摘要', '', '', '[]', 2, 1000, 1000);
      `);
      legacy.close();

      const store = new SqliteGraphStore(dbPath);
      await store.init();
      assert.equal(store.schemaVersion, 3);

      // 升级后旧行 stats 列默认 -1
      const sum = store.getSessionSummaries(["s-old"])["s-old"];
      assert.equal(sum.userTurns, -1);
      assert.equal(sum.assistantTurns, -1);
      assert.equal(sum.eventCount, -1);

      // 永久保留并撤销，验证 curation log 回放
      store.dismissCleanupSession("s-old", { titleHint: "旧版本会话" });
      store.dismissCleanupSession("s-temp", { titleHint: "临时保留" });
      store.undismissCleanupSession("s-temp");
      assert.equal(store.isCleanupDismissed("s-old"), true);
      assert.equal(store.isCleanupDismissed("s-temp"), false);

      const ops = await store.listCurationLog();
      assert.ok(ops.some((o) => o.opType === "dismiss_cleanup"));
      assert.ok(ops.some((o) => o.opType === "undismiss_cleanup"));

      // 在全新库回放整理日志，确认 s-old 仍处于永久保留、s-temp 已移除
      const fresh = new SqliteGraphStore(":memory:");
      await fresh.init();
      await fresh.replayCurationLog(ops);
      assert.equal(fresh.isCleanupDismissed("s-old"), true);
      assert.equal(fresh.isCleanupDismissed("s-temp"), false);

      await fresh.close();
      await store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("normalizes cleanup settings with safe defaults and bounds", () => {
    const dir = mkdtempSync(join(tmpdir(), "sw-cln-cfg-"));
    try {
      const s = new WeaveSettingsStore(join(dir, "settings.json"));
      const def = s.get().cleanup;
      assert.equal(def.enabled, false);
      assert.equal(def.intervalHours, 24);
      assert.equal(def.protectRecentDays, 7);
      assert.deepEqual(def.keepKeywords, []);
      assert.equal(def.matchKeywordsInTitle, true);
      assert.equal(def.emptyDirectArchive, true);
      assert.equal(def.rules.emptySession.idleDays, 3);
      assert.equal(def.rules.shortNoOutput.idleDays, 7);
      assert.equal(def.rules.endedNotification.idleDays, 7);
      assert.equal(def.rules.staleOrphan.idleDays, 30);
      assert.equal(def.reviewCooldownDays, 14);
      assert.equal(def.maxReviewPerRun, 50);
      assert.equal(def.maxArchivePerRun, 30);

      const updated = s.update({
        cleanup: {
          ...def,
          enabled: true,
          intervalHours: 12,
          protectRecentDays: 5,
          keepKeywords: [" 架构 ", "OKR", "架构"],
          matchKeywordsInTitle: false,
          reviewCooldownDays: 9999, // out of bounds -> fallback
        },
      });
      assert.equal(updated.cleanup.enabled, true);
      assert.equal(updated.cleanup.intervalHours, 12);
      assert.equal(updated.cleanup.protectRecentDays, 5);
      assert.deepEqual(updated.cleanup.keepKeywords, ["架构", "OKR"]);
      assert.equal(updated.cleanup.matchKeywordsInTitle, false);
      assert.equal(updated.cleanup.reviewCooldownDays, 14);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Session Cleanup: 3-stage pipeline, whitelist protection, rules, model review & cooldown", () => {
  it("enforces all Stage 1 protections (live, pinned, recent, opt-out, lineage, conch, @session ref, manual tag, keepKeywords)", async () => {
    const now = Date.UTC(2026, 11, 30, 12, 0, 0);
    const old40d = now - 40 * DAY;
    const recent2d = now - 2 * DAY;

    const store = new SqliteGraphStore(":memory:");
    await store.init();
    const settingsStore = new WeaveSettingsStore(null, {
      optOutWorkspaces: ["/ws/secret"],
    });
    settingsStore.update({
      cleanup: {
        ...settingsStore.get().cleanup,
        protectRecentDays: 7,
        keepKeywords: ["Architecture", "复盘"],
        matchKeywordsInTitle: true,
      },
    });

    await store.applyMutations({
      sessions: [
        { sessionId: "s-live", workspaceId: "/ws/app", updatedAt: old40d },
        { sessionId: "s-pinned", workspaceId: "/ws/app", updatedAt: old40d },
        { sessionId: "s-recent", workspaceId: "/ws/app", updatedAt: recent2d },
        { sessionId: "s-optout", workspaceId: "/ws/secret", updatedAt: old40d },
        { sessionId: "s-parent", workspaceId: "/ws/app", updatedAt: old40d },
        { sessionId: "s-child", workspaceId: "/ws/app", origin: "fork", updatedAt: recent2d },
        { sessionId: "s-conch-active", workspaceId: "/ws/app", updatedAt: old40d },
        { sessionId: "s-referenced", workspaceId: "/ws/app", updatedAt: old40d },
        { sessionId: "s-referrer", workspaceId: "/ws/app", updatedAt: recent2d },
        { sessionId: "s-manual-tag", workspaceId: "/ws/app", updatedAt: old40d },
        { sessionId: "s-kw-tag", workspaceId: "/ws/app", updatedAt: old40d },
        { sessionId: "s-kw-title", workspaceId: "/ws/app", updatedAt: old40d },
        { sessionId: "s-dismissed", workspaceId: "/ws/app", updatedAt: old40d },
        { sessionId: "s-junk", workspaceId: "/ws/app", updatedAt: old40d },
      ],
      entities: [
        {
          id: "ent-ext-1",
          kindFamily: "identifier",
          kind: "external_session",
          canonicalName: "claude:abc",
          scopeKey: "",
          provenance: "conch",
          confidence: 0.9,
          updatedAt: old40d,
        },
        {
          id: "ent-arch",
          kindFamily: "natural",
          kind: "concept",
          canonicalName: "architecture-doc",
          scopeKey: "",
          provenance: "rule",
          confidence: 0.9,
          updatedAt: old40d,
        },
      ],
      edges: [
        {
          id: "e-fork",
          srcType: "session",
          srcId: "s-child",
          dstType: "session",
          dstId: "s-parent",
          relation: "forked_from",
          provenance: "native-lineage",
          confidence: 1,
          updatedAt: recent2d,
        },
        {
          id: "e-conch-open",
          srcType: "session",
          srcId: "s-conch-active",
          dstType: "entity",
          dstId: "ent-ext-1",
          relation: "conch_route",
          provenance: "conch",
          confidence: 1,
          validTo: null,
          updatedAt: old40d,
        },
        {
          id: "e-ref",
          srcType: "session",
          srcId: "s-referrer",
          dstType: "session",
          dstId: "s-referenced",
          relation: "references_session",
          provenance: "native-lineage",
          confidence: 1,
          updatedAt: recent2d,
        },
        {
          id: "e-kw",
          srcType: "session",
          srcId: "s-kw-tag",
          dstType: "entity",
          dstId: "ent-arch",
          relation: "has_entity",
          provenance: "rule",
          confidence: 0.9,
          updatedAt: old40d,
        },
      ],
    });

    for (const sid of [
      "s-live",
      "s-pinned",
      "s-recent",
      "s-optout",
      "s-parent",
      "s-child",
      "s-conch-active",
      "s-referenced",
      "s-referrer",
      "s-manual-tag",
      "s-kw-tag",
      "s-kw-title",
      "s-dismissed",
      "s-junk",
    ]) {
      store.upsertSessionSummary({
        sessionId: sid,
        workspaceId: sid === "s-optout" ? "/ws/secret" : "/ws/app",
        title: sid === "s-kw-title" ? "Q4 核心业务复盘记录" : `会话 ${sid}`,
        summary: "测试内容",
        decision: "",
        userTurns: 1,
        assistantTurns: 0,
        eventCount: 1,
        updatedAt: sid === "s-recent" || sid === "s-child" || sid === "s-referrer" ? recent2d : old40d,
      });
    }

    await store.addManualSessionTag("s-manual-tag", "重要配置");
    store.dismissCleanupSession("s-dismissed");

    const llm = createMockLlm(async () => ({ text: "" }));
    const service = new SessionCleanupService({
      store,
      settingsStore,
      workspaceRegistry: {
        pinnedSessionIds: ["s-pinned"],
        archivedSessionIds: [],
        async archiveSession() {},
      },
      getSessions: () => ({ list: () => [{ id: "s-live" }] }),
      getLlm: () => llm,
      getDefaultModel: () => ({ currentSelection: () => ({ provider: "ds", model: "v4-flash" }) }),
      now: () => now,
    });

    const dry = await service.runCleanup({ dryRun: true });
    assert.deepEqual(
      dry.toArchive.map((i) => i.sessionId),
      ["s-junk"],
      "Only s-junk should bypass all Stage 1 protections",
    );
    assert.equal(dry.protectedBreakdown.running, 1);
    assert.equal(dry.protectedBreakdown.host_pinned, 1);
    assert.equal(dry.protectedBreakdown.opt_out, 1);
    assert.equal(dry.protectedBreakdown.active_lineage_parent, 1);
    assert.equal(dry.protectedBreakdown.active_conch_route, 1);
    assert.equal(dry.protectedBreakdown.referenced_session, 1);
    assert.equal(dry.protectedBreakdown.manual_curation, 1);
    assert.equal(dry.protectedBreakdown.keep_keyword, 2); // s-kw-tag + s-kw-title
    assert.equal(dry.protectedBreakdown.manual_dismissed, 1);

    // 关闭 matchKeywordsInTitle 后，仅靠标题命中的 s-kw-title 不再被关键词保护
    settingsStore.update({
      cleanup: { ...settingsStore.get().cleanup, matchKeywordsInTitle: false },
    });
    const dryTagOnly = await service.runCleanup({ dryRun: true });
    const idsTagOnly = dryTagOnly.toArchive.map((i) => i.sessionId).sort();
    assert.deepEqual(idsTagOnly, ["s-junk", "s-kw-title"]);

    await store.close();
  });

  it("extracts @session mention edges in DshSessionIndexer and protects referenced sessions", async () => {
    const now = Date.UTC(2026, 11, 30, 12, 0, 0);
    const store = new SqliteGraphStore(":memory:");
    await store.init();
    const settingsStore = new WeaveSettingsStore(null);
    const indexer = new DshSessionIndexer({ store, settingsStore });

    await indexer.indexSingleSession({
      header: { id: "s-target", workspaceId: "/ws/app", origin: "root" },
      title: "历史方案",
      updatedAt: now - 40 * DAY,
      events: [{ seq: 1, type: "user/message", data: { text: "hello" } }],
    });
    const mention = formatNativeSessionMention("s-target", "历史方案");
    await indexer.indexSingleSession({
      header: { id: "s-active", workspaceId: "/ws/app", origin: "root" },
      title: "当前会话",
      updatedAt: now - DAY,
      events: [{ seq: 1, type: "user/message", data: { text: `请参考 ${mention}` } }],
    });

    const facts = store.collectCleanupSessionFacts();
    const targetFact = facts.find((f) => f.sessionId === "s-target");
    assert.ok(targetFact);
    assert.equal(targetFact.referencedByActiveSession, true);
    assert.equal(targetFact.userTurns, 1);
    assert.equal(targetFact.assistantTurns, 0);

    await store.close();
  });

  it("applies all 4 Stage 2 rules, auxiliary LLM review with KEEP cooldown, fail-closed errors, archive & restore flows", async () => {
    const now = Date.UTC(2026, 11, 30, 12, 0, 0);
    const store = new SqliteGraphStore(":memory:");
    await store.init();
    const settingsStore = new WeaveSettingsStore(null);
    settingsStore.update({
      cleanup: {
        ...settingsStore.get().cleanup,
        protectRecentDays: 2,
        keepKeywords: ["支付"],
        emptyDirectArchive: true,
        reviewCooldownDays: 14,
      },
    });

    await store.applyMutations({
      sessions: [
        { sessionId: "s-empty", workspaceId: "/ws/app", updatedAt: now - 5 * DAY },
        { sessionId: "s-short", workspaceId: "/ws/app", updatedAt: now - 10 * DAY },
        {
          sessionId: "s-notif",
          workspaceId: "/ws/app",
          origin: "conch_notification",
          updatedAt: now - 10 * DAY,
        },
        { sessionId: "s-orphan", workspaceId: "/ws/app", updatedAt: now - 35 * DAY },
      ],
    });
    store.upsertSessionSummary({
      sessionId: "s-empty",
      workspaceId: "/ws/app",
      title: "空对话",
      summary: "",
      decision: "",
      userTurns: 1,
      assistantTurns: 0,
      eventCount: 1,
      updatedAt: now - 5 * DAY,
    });
    store.upsertSessionSummary({
      sessionId: "s-short",
      workspaceId: "/ws/app",
      title: "随便问句天气",
      summary: "问了一下今天天气",
      decision: "",
      userTurns: 1,
      assistantTurns: 1,
      eventCount: 4,
      updatedAt: now - 10 * DAY,
    });
    store.upsertSessionSummary({
      sessionId: "s-notif",
      workspaceId: "/ws/app",
      title: "Agent 通知 · 任务完成",
      summary: "外部任务已完成通知",
      decision: "",
      userTurns: 0,
      assistantTurns: 1,
      eventCount: 3,
      updatedAt: now - 10 * DAY,
    });
    store.upsertSessionSummary({
      sessionId: "s-orphan",
      workspaceId: "/ws/app",
      title: "老技术调研笔记",
      summary: "调研了某个重要方案的初步想法",
      decision: "",
      files: ["src/pay.ts"],
      userTurns: 6,
      assistantTurns: 6,
      eventCount: 20,
      updatedAt: now - 35 * DAY,
    });

    const archivedInHost = new Set();
    const archiveCallArgs = [];
    const workspaceRegistry = {
      get archivedSessionIds() {
        return [...archivedInHost];
      },
      pinnedSessionIds: [],
      async archiveSession(sid, opts) {
        archiveCallArgs.push({ sid, opts });
        archivedInHost.add(sid);
      },
      async unarchiveSession(sid) {
        archivedInHost.delete(sid);
      },
    };

    let observedPrompt = "";
    const llm = createMockLlm(async (opts) => {
      observedPrompt = opts.messages[0].content[0].text;
      const m = observedPrompt.match(/<untrusted-sessions>\s*([\s\S]*?)\s*<\/untrusted-sessions>/);
      const items = JSON.parse(m[1]);
      const lines = items.map((it) => {
        if (it.title.includes("老技术调研笔记")) {
          return `KEEP ${it.id} 包含技术调研内容建议保留`;
        }
        return `ARCHIVE ${it.id} 一次性低价值会话`;
      });
      return {
        text: lines.join("\n"),
        usage: { inputTokens: 320, outputTokens: 45, totalTokens: 365 },
      };
    });

    const cleanupSlot = {
      async resolve() {
        return {
          route: { provider: "deepseek", model: "deepseek-aux-mini" },
          requestedEffort: "low",
        };
      },
    };

    const service = new SessionCleanupService({
      store,
      settingsStore,
      workspaceRegistry,
      getSessions: () => ({ list: () => [] }),
      getLlm: () => llm,
      getDefaultModel: () => ({ currentSelection: () => ({ provider: "primary", model: "big" }) }),
      getAuxiliarySlot: () => cleanupSlot,
      now: () => now,
    });

    // 1. Dry-run 试运行：不实际归档，也不写冷却缓存
    const dry = await service.runCleanup({ dryRun: true });
    assert.equal(dry.dryRun, true);
    assert.equal(dry.archivedIds.length, 0);
    assert.equal(archivedInHost.size, 0);
    assert.equal(dry.modelId, "deepseek/deepseek-aux-mini");
    assert.equal(dry.usage.totalTokens, 365);
    assert.equal(llm.calls[0].config.reasoningEffort, "low");
    assert.ok(observedPrompt.includes("支付"), "keepKeywords must be injected into review prompt");
    assert.deepEqual(
      dry.toArchive.map((i) => i.sessionId).sort(),
      ["s-empty", "s-notif", "s-short"],
    );
    assert.deepEqual(
      dry.keptByModel.map((i) => i.sessionId),
      ["s-orphan"],
    );
    assert.equal(Object.keys(store.getCleanupReviewCache(["s-orphan"])).length, 0);

    // 2. 实际执行一轮：空会话免模型直归档 + 模型审核后静默归档，绝不传 stopActivity
    const live = await service.runCleanup({ dryRun: false, source: "auto" });
    assert.equal(live.archivedIds.length, 3);
    assert.ok(live.batchId);
    assert.equal(archiveCallArgs.length, 3);
    for (const call of archiveCallArgs) {
      assert.equal(call.opts, undefined, "archiveSession must NEVER pass stopActivity: true");
    }
    // s-orphan 写入 KEEP 冷却缓存
    const cached = store.getCleanupReviewCache(["s-orphan"])["s-orphan"];
    assert.ok(cached);
    assert.equal(cached.verdict, "KEEP");

    // 3. 冷却期内再跑一轮：s-orphan 命中冷却缓存，不再调用 LLM
    const prevCalls = llm.calls.length;
    const secondRun = await service.runCleanup({ dryRun: false, source: "auto" });
    assert.equal(llm.calls.length, prevCalls, "Cooldown KEEP session must NOT trigger LLM call");
    assert.equal(secondRun.cooldownSkippedCount, 1);

    // 4. 还原并永久保留单条（s-short）
    const r1 = await service.restoreSession("s-short", {
      batchId: live.batchId,
      permanentKeep: true,
      titleHint: "随便问句天气",
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.dismissed, true);
    assert.equal(archivedInHost.has("s-short"), false);
    assert.equal(store.isCleanupDismissed("s-short"), true);

    // 5. 整批还原剩余项（s-empty + s-notif）
    const rb = await service.restoreBatch(live.batchId);
    assert.equal(rb.ok, true);
    assert.deepEqual(rb.restoredIds.sort(), ["s-empty", "s-notif"]);
    assert.equal(archivedInHost.size, 0);
    const batchAfter = store.getCleanupBatch(live.batchId);
    assert.ok(batchAfter.restoredAt !== null);

    await store.close();
  });

  it("fails closed when sessions service is unavailable or LLM returns terminal error", async () => {
    const now = Date.UTC(2026, 11, 30, 12, 0, 0);
    const store = new SqliteGraphStore(":memory:");
    await store.init();
    const settingsStore = new WeaveSettingsStore(null);
    settingsStore.update({
      cleanup: { ...settingsStore.get().cleanup, protectRecentDays: 1, emptyDirectArchive: false },
    });

    await store.upsertSessions([{ sessionId: "s-1", workspaceId: "/ws/app", updatedAt: now - 10 * DAY }]);
    store.upsertSessionSummary({
      sessionId: "s-1",
      workspaceId: "/ws/app",
      title: "空测试",
      summary: "",
      decision: "",
      userTurns: 1,
      assistantTurns: 0,
      eventCount: 1,
      updatedAt: now - 10 * DAY,
    });

    let archivedCalled = false;
    const errorLlm = createMockLlm(async () => ({
      text: "ARCHIVE s1 部分输出",
      finishReason: { kind: "error", message: "upstream 502" },
    }));

    // 场景 A: sessions 服务不可用 -> fail-closed 严禁归档
    const noSessionsSvc = new SessionCleanupService({
      store,
      settingsStore,
      workspaceRegistry: {
        archivedSessionIds: [],
        async archiveSession() {
          archivedCalled = true;
        },
      },
      getSessions: () => undefined,
      getLlm: () => errorLlm,
      getDefaultModel: () => ({ currentSelection: () => ({ provider: "ds", model: "v4" }) }),
      now: () => now,
    });

    const resA = await noSessionsSvc.runCleanup({ dryRun: false });
    assert.ok(resA.failClosedReason);
    assert.equal(resA.archivedIds.length, 0);
    assert.equal(archivedCalled, false);

    // 场景 B: sessions 可用，但模型返回 finish error -> fail-closed 保留且不写冷却缓存
    const errModelSvc = new SessionCleanupService({
      store,
      settingsStore,
      workspaceRegistry: {
        archivedSessionIds: [],
        async archiveSession() {
          archivedCalled = true;
        },
      },
      getSessions: () => ({ list: () => [] }),
      getLlm: () => errorLlm,
      getDefaultModel: () => ({ currentSelection: () => ({ provider: "ds", model: "v4" }) }),
      now: () => now,
    });

    const resB = await errModelSvc.runCleanup({ dryRun: false });
    assert.ok(resB.error?.includes("upstream 502"));
    assert.equal(resB.archivedIds.length, 0);
    assert.equal(archivedCalled, false);
    assert.equal(Object.keys(store.getCleanupReviewCache(["s-1"])).length, 0);

    await store.close();
  });

  it("parses strict ARCHIVE/KEEP verdict lines and ignores malformed lines", () => {
    const parsed = parseCleanupVerdictLines(`
      \`\`\`
      - ARCHIVE s1 一次性测试问候
      2. KEEP: s2 包含核心数据库迁移方案
      无关说明文字
      DELETE s3 非法动词
      \`\`\`
    `);
    assert.equal(parsed.entries.length, 2);
    assert.deepEqual(parsed.entries[0], {
      id: "s1",
      verdict: "ARCHIVE",
      reason: "一次性测试问候",
    });
    assert.deepEqual(parsed.entries[1], {
      id: "s2",
      verdict: "KEEP",
      reason: "包含核心数据库迁移方案",
    });
  });
});

describe("Session Cleanup: Host runtime slot binding, RPC endpoints & zero write-tool exposure", () => {
  it("binds session-weave-cleanup auxiliary slot, exposes cleanup RPCs, and registers zero archive/delete agent tools", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sw-cln-host-"));
    try {
      const boundTasks = [];
      const registeredTools = [];
      const routes = new Map();
      const archived = new Set();

      class MockAuxiliaryModel {
        static bindSlot(_ctx, task, page) {
          boundTasks.push({ id: task.id, defaultModel: task.defaultModel, defaultEffort: task.defaultEffort, page });
          return {
            async resolve() {
              return { route: { provider: "ds", model: "aux-fast" }, requestedEffort: "low" };
            },
          };
        }
      }

      const auxInstance = new MockAuxiliaryModel();
      const llm = createMockLlm(async () => ({
        text: "ARCHIVE s1 无产出测试",
        usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
      }));

      const ctx = {
        connection: {
          fetch: {
            register(route) {
              routes.set(route.path, route);
              return () => routes.delete(route.path);
            },
          },
        },
        auxiliaryModel: auxInstance,
        sessionQuery: {
          async listSessions() {
            return [];
          },
        },
        workspaceRegistry: {
          get archivedSessionIds() {
            return [...archived];
          },
          pinnedSessionIds: [],
          async archiveSession(sid) {
            archived.add(sid);
          },
          async unarchiveSession(sid) {
            archived.delete(sid);
          },
        },
        get(name) {
          if (name === "auxiliaryModel") return auxInstance;
          if (name === "llm") return llm;
          if (name === "sessions") return { list: () => [] };
          if (name === "tools") {
            return {
              register(tool) {
                registeredTools.push(tool.name);
                return () => {};
              },
            };
          }
          return undefined;
        },
        on() {
          return () => {};
        },
      };

      const runtime = createWeaveHostRuntime(ctx, {
        dbPath: join(dir, "graph.db"),
        settingsPath: join(dir, "settings.json"),
        enableConchSync: false,
      });
      await runtime.ready;
      const disposeApi = registerWeaveApi(ctx.connection, runtime);

      try {
        // 1. 两个独立辅助模型槽位均通过公开 bindSlot 绑定
        assert.ok(boundTasks.some((t) => t.id === "session-weave-summary" && t.page === "builtin"));
        assert.ok(
          boundTasks.some(
            (t) =>
              t.id === AUXILIARY_CLEANUP_TASK.id &&
              t.defaultModel === "auxiliary" &&
              t.defaultEffort === "lowest" &&
              t.page === "builtin",
          ),
        );

        // 2. 严禁向 Agent 工具暴露任何清理/归档写工具
        assert.equal(
          registeredTools.some((n) => /clean|archive|delete|purge/i.test(n)),
          false,
          `Must never expose cleanup/archive write tools to Agent: ${registeredTools.join(",")}`,
        );

        // 3. 验证全部 cleanup RPC 端点可用
        async function callApi(endpoint, payload = {}) {
          const method = `session-weave/${endpoint}`;
          const route = routes.get(`/api/${method}`);
          assert.ok(route, `Missing route /api/${method}`);
          const resp = await route.fetch(
            new Request(`http://localhost/api/${method}`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ type: "client-request", rpcId: "r1", method, payload }),
            }),
          );
          const env = await resp.json();
          return env.result;
        }

        const st = await callApi("cleanup_status");
        assert.equal(st.ok, true);
        assert.equal(st.value.canArchive, true);
        assert.equal(st.value.modelId, "ds/aux-fast");

        const dm = await callApi("cleanup_action", {
          action: "dismiss",
          sessionId: "s-keep-me",
          titleHint: "手动永久保留会话",
        });
        assert.equal(dm.ok, true);

        const chk = await callApi("cleanup_action", {
          action: "check_dismissed",
          sessionId: "s-keep-me",
        });
        assert.equal(chk.ok, true);
        assert.equal(chk.value.dismissed, true);

        const batches = await callApi("cleanup_batches");
        assert.equal(batches.ok, true);
        assert.equal(batches.value.dismissals.length, 1);
        assert.equal(batches.value.dismissals[0].sessionId, "s-keep-me");

        const un = await callApi("cleanup_action", {
          action: "undismiss",
          sessionId: "s-keep-me",
        });
        assert.equal(un.ok, true);
        assert.equal(un.value.removed, true);

        const dry = await callApi("cleanup_run", { dryRun: true });
        assert.equal(dry.ok, true);
        assert.equal(dry.value.dryRun, true);
      } finally {
        disposeApi();
        await runtime.dispose();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("works cleanly without Conch installed (zero conch edges, no false positives on normal chats, keeps follow-up notices)", async () => {
    const now = Date.UTC(2026, 11, 30, 12, 0, 0);
    const old15d = now - 15 * DAY;
    const store = new SqliteGraphStore(":memory:");
    await store.init();
    const settingsStore = new WeaveSettingsStore(null, { enableConchSync: false });
    settingsStore.update({
      cleanup: {
        ...settingsStore.get().cleanup,
        protectRecentDays: 7,
        rules: {
          emptySession: { enabled: false, idleDays: 3 },
          shortNoOutput: { enabled: false, idleDays: 7 },
          endedNotification: { enabled: true, idleDays: 7 },
          staleOrphan: { enabled: false, idleDays: 30 },
        },
      },
    });

    await store.applyMutations({
      sessions: [
        { sessionId: "s-normal", workspaceId: "/ws/app", origin: "root", updatedAt: old15d },
        { sessionId: "s-generic-notice", workspaceId: "/ws/app", origin: "root", updatedAt: old15d },
        { sessionId: "s-notice-followup", workspaceId: "/ws/app", origin: "root", updatedAt: old15d },
      ],
    });
    store.upsertSessionSummary({
      sessionId: "s-normal",
      workspaceId: "/ws/app",
      title: "修复登录页样式与通知弹窗",
      summary: "调整了登录页弹窗交互",
      decision: "",
      userTurns: 1,
      assistantTurns: 1,
      eventCount: 4,
      updatedAt: old15d,
    });
    store.upsertSessionSummary({
      sessionId: "s-generic-notice",
      workspaceId: "/ws/app",
      title: "[通知] 每日构建已完成",
      summary: "自动构建提醒",
      decision: "",
      userTurns: 0,
      assistantTurns: 1,
      eventCount: 2,
      updatedAt: old15d,
    });
    store.upsertSessionSummary({
      sessionId: "s-notice-followup",
      workspaceId: "/ws/app",
      title: "[通知] 线上告警排查",
      summary: "收到告警后继续人工追问排障",
      decision: "",
      userTurns: 3,
      assistantTurns: 3,
      eventCount: 10,
      updatedAt: old15d,
    });

    const facts = store.collectCleanupSessionFacts();
    assert.equal(facts.length, 3);
    for (const f of facts) {
      assert.equal(f.hasActiveConchRoute, false);
      assert.equal(f.hasAnyConchEdge, false);
      assert.equal(f.allConchEnded, false);
    }

    const llm = createMockLlm(async (opts) => {
      const m = opts.messages[0].content[0].text.match(
        /<untrusted-sessions>\s*([\s\S]*?)\s*<\/untrusted-sessions>/,
      );
      const items = JSON.parse(m[1]);
      return {
        text: items.map((it) => `ARCHIVE ${it.id} 一次性提醒会话`).join("\n"),
        usage: { inputTokens: 60, outputTokens: 15, totalTokens: 75 },
      };
    });

    const service = new SessionCleanupService({
      store,
      settingsStore,
      workspaceRegistry: { archivedSessionIds: [], pinnedSessionIds: [], async archiveSession() {} },
      getSessions: () => ({ list: () => [] }),
      getLlm: () => llm,
      getDefaultModel: () => ({ currentSelection: () => ({ provider: "ds", model: "v4" }) }),
      now: () => now,
    });

    const dry = await service.runCleanup({ dryRun: true });
    assert.equal(dry.error, undefined);
    assert.deepEqual(
      dry.toArchive.map((i) => i.sessionId),
      ["s-generic-notice"],
      "Without Conch, only generic no-followup notification matches; normal and follow-up chats are untouched",
    );

    await store.close();
  });

  it("enforces minimalist 2-tab Settings UI, plain-language copy without dev jargon, and hides internal ops params", () => {
    const settingsSrc = readFileSync(new URL("../src/client/settings-panel.ts", import.meta.url), "utf8");
    const cleanupSrc = readFileSync(new URL("../src/client/cleanup-settings-section.ts", import.meta.url), "utf8");
    const zhLocale = readFileSync(new URL("../locale/zh.json", import.meta.url), "utf8");
    const enLocale = readFileSync(new URL("../locale/en.json", import.meta.url), "utf8");
    const pkgJson = readFileSync(new URL("../package.json", import.meta.url), "utf8");
    const clientBundle = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");

    const allUiText = [settingsSrc, cleanupSrc, zhLocale, enLocale, pkgJson].join("\n");
    const bannedTerms = [
      "第一层",
      "第二层",
      "第三层",
      "三层机制",
      "三层可逆自动静默归档",
      "初筛",
      "槽位",
      "Fail-Closed",
      "fail-closed",
      "Opt-Out",
      "KEEP 冷却期",
      "冷却缓存",
      "精选业务实体",
      "关系连线",
      "定时补漏",
      "沉睡孤岛",
      "一票否决",
      "静默归档",
      "已完成的中继",
    ];
    for (const term of bannedTerms) {
      assert.equal(
        allUiText.includes(term),
        false,
        `UI / locale copy must not contain dev jargon: "${term}"`,
      );
    }

    // 确认顶层单层 Tab、主按钮、4 行整理对象与折叠区均存在于构建产物中
    for (const expected of [
      "常规",
      "会话清理",
      "只归档，不删除；随时可以还原。",
      "查看建议",
      "立即整理",
      "空会话",
      "短且没有内容",
      "长期未使用",
      "已结束的通知会话",
      "自动通知或已完成的提醒会话",
      "始终保留",
      "归档记录",
      "高级选项",
      "打开",
      "还原全部",
      "还原并保留",
      "模型不确定时会保留会话。",
    ]) {
      assert.ok(clientBundle.includes(expected), `Built client bundle must contain "${expected}"`);
    }

    // 确认设置页跳转会话同时调用 openSession 与宿主 settings.section owner prop close()
    assert.ok(settingsSrc.includes("props.close?.()"), "Settings panel must invoke owner close() after opening a session");
    assert.ok(cleanupSrc.includes("onOpenSession"), "Cleanup section must wire Open session button");
    assert.ok(cleanupSrc.includes("sw-btn-open"), "Cleanup section must render compact Open button");

    // 确认不向用户暴露内部运维参数
    for (const hiddenParam of ["maxReviewPerRun", "maxArchivePerRun", "reviewCooldownDays"]) {
      assert.equal(
        cleanupSrc.includes(hiddenParam),
        false,
        `Cleanup UI must not expose internal parameter "${hiddenParam}"`,
      );
    }
  });
});
