import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { SqliteGraphStore } from "../lib/store/sqlite-store.js";
import {
  deterministicEntityId,
  EntityResolver,
  normalizeAlias,
} from "../lib/indexer/entity-resolver.js";
import { hybridSearchSessions } from "../lib/indexer/search.js";
import { extractRuleEntities } from "../lib/indexer/rule-extractor.js";

describe("EntityResolver & CJK 3-way hybrid search", () => {
  it("isolates aliases by (scope_key, kind_family, alias_norm) and generates deterministic IDs", async () => {
    const store = new SqliteGraphStore(":memory:");
    await store.init();
    const resolver = new EntityResolver(store);

    const id1 = deterministicEntityId("mem-poc", "identifier", normalizeAlias("Redis", "identifier"));
    const id2 = deterministicEntityId("mem-poc", "natural", normalizeAlias("Redis", "natural"));
    assert.notEqual(id1, id2);

    const r1 = await resolver.resolveCandidate("mem-poc", {
      rawName: "liveId",
      kind: "concept",
      kindFamily: "natural",
      provenance: "rule",
      confidence: 0.85,
    });
    assert.ok(r1);
    await store.applyMutations({ entities: [r1.entity], aliases: [r1.alias] });

    const r2 = await resolver.resolveCandidate("mem-poc", {
      rawName: "liveid",
      kind: "concept",
      kindFamily: "natural",
      provenance: "rule",
      confidence: 0.85,
    });
    assert.ok(r2);
    assert.equal(r2.reused, true);
    assert.equal(r2.entity.id, r1.entity.id);

    await store.close();
  });

  it("matches 2-char CJK ('钉钉'), >=3-char trigram ('课堂整理'), and degrades gracefully when native search fails", async () => {
    const store = new SqliteGraphStore(":memory:");
    await store.init();
    const now = Date.now();

    await store.upsertSessions([
      { sessionId: "m1", workspaceId: "mem-poc", updatedAt: now },
      { sessionId: "m2", workspaceId: "mem-poc", updatedAt: now - 1000 },
    ]);
    store.upsertSessionSummary({
      sessionId: "m1",
      workspaceId: "demo-ws",
      title: "查看协作文档链接内容 (1)",
      summary: "拉取环境变量与路由规则",
      decision: "测试环境走 staging_",
      tagsText: "协作文档 路由配置",
      updatedAt: now,
    });
    store.upsertSessionSummary({
      sessionId: "m2",
      workspaceId: "demo-ws",
      title: "构建流水线是否传递 traceId",
      summary: "定位 pipeline_summary.py 漏映射 trace_id -> traceId",
      decision: "补齐映射与单测",
      tagsText: "traceId 构建流水线 缓存服务",
      updatedAt: now - 1000,
    });

    const failingNative = {
      async searchSessions() {
        throw new Error("SESSION_QUERY_SEARCH_DISABLED");
      },
    };

    // 2 字中文走 LIKE，必须命中 m1
    const r2 = await hybridSearchSessions(store, { query: "协作" }, failingNative);
    assert.equal(r2.nativeDegraded, true);
    assert.equal(r2.hits.length, 1);
    assert.equal(r2.hits[0].sessionId, "m1");
    assert.ok(r2.hits[0].matchSources.includes("like"));

    // >=3 字中文走 trigram，必须命中 m2
    const r4 = await hybridSearchSessions(store, { query: "构建流水线" });
    assert.equal(r4.hits.length, 1);
    assert.equal(r4.hits[0].sessionId, "m2");
    assert.ok(r4.hits[0].matchSources.includes("trigram"));

    await store.close();
  });

  it("strips <system-reminder>, ignores generic userId/nodeId/pageId noise, and extracts clean bilingual entities", () => {
    const r1 = extractRuleEntities({
      sessionId: "s1",
      workspaceId: "ws",
      title: "排查 Redis 超时问题 (1)",
      texts: ["<system-reminder>userId nodeId pageId</system-reminder> 请核对 MCP 协议配置"],
    });
    const names1 = r1.candidates.map((c) => c.rawName);
    assert.ok(names1.includes("Redis"));
    assert.ok(names1.includes("MCP 协议"));
    assert.ok(!names1.includes("userId"));
    assert.ok(!names1.includes("nodeId"));

    const r2 = extractRuleEntities({
      sessionId: "s2",
      workspaceId: "ws",
      title: "全局扫描较大的worktree",
      texts: ["nodeId userId 清理分支和定时任务"],
    });
    const names2 = r2.candidates.map((c) => c.rawName);
    assert.ok(names2.includes("Git Worktree"));
    assert.ok(names2.includes("定时任务"));
    assert.ok(!names2.includes("nodeId"));
  });
});
