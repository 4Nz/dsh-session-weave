import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { SqliteGraphStore } from "../lib/store/sqlite-store.js";
import { WeaveSettingsStore } from "../lib/services/settings-store.js";
import { searchWeaveSessions, getWeaveRelations } from "../lib/services/agent-tools.js";

function makeDeps(store) {
  return { store, settingsStore: new WeaveSettingsStore(null) };
}

describe("agent-tools: search_weave_sessions & get_weave_relations", () => {
  it("returns CJK search hits with title/summary/matchedBy", async () => {
    const store = new SqliteGraphStore(":memory:");
    await store.init();
    const now = Date.now();
    await store.upsertSessions([
      { sessionId: "m1", workspaceId: "mem-poc", updatedAt: now },
      { sessionId: "m2", workspaceId: "mem-poc", updatedAt: now - 1000 },
    ]);
    store.upsertSessionSummary({
      sessionId: "m1",
      workspaceId: "mem-poc",
      title: "查看协作文档链接内容",
      summary: "拉取环境变量与路由规则",
      decision: "测试环境走 staging_",
      tagsText: "协作文档 路由配置",
      updatedAt: now,
    });
    store.upsertSessionSummary({
      sessionId: "m2",
      workspaceId: "mem-poc",
      title: "构建流水线是否传递 traceId",
      summary: "定位 pipeline_summary.py 漏映射",
      decision: "补齐映射与单测",
      tagsText: "traceId 构建流水线",
      updatedAt: now - 1000,
    });

    const res = await searchWeaveSessions(makeDeps(store), { query: "协作" });
    assert.equal(res.ok, true);
    assert.ok(res.hits.length >= 1);
    const hit = res.hits.find((h) => h.sessionId === "m1");
    assert.ok(hit);
    assert.equal(hit.title, "查看协作文档链接内容");
    assert.ok(hit.matchedBy.length >= 1);
    assert.ok(hit.summary.length >= 1);

    await store.close();
  });

  it("finds lineage (hop 1) and shared-entity (hop 2) neighbours", async () => {
    const store = new SqliteGraphStore(":memory:");
    await store.init();
    const now = Date.now();
    await store.applyMutations({
      sessions: [
        { sessionId: "s_seed", workspaceId: "mem-poc", updatedAt: now },
        { sessionId: "s_fork", workspaceId: "mem-poc", origin: "fork", updatedAt: now - 10 },
        { sessionId: "s_peer", workspaceId: "mem-poc", updatedAt: now - 20 },
      ],
      entities: [
        {
          id: "ent_shared",
          kindFamily: "natural",
          kind: "concept",
          canonicalName: "traceId",
          scopeKey: "mem-poc",
          provenance: "rule",
          confidence: 0.85,
          updatedAt: now,
        },
      ],
      edges: [
        {
          id: "e1",
          srcType: "session",
          srcId: "s_fork",
          dstType: "session",
          dstId: "s_seed",
          relation: "forked_from",
          provenance: "native-lineage",
          confidence: 1.0,
          updatedAt: now,
        },
        {
          id: "e2",
          srcType: "session",
          srcId: "s_seed",
          dstType: "entity",
          dstId: "ent_shared",
          relation: "has_entity",
          provenance: "rule",
          confidence: 0.85,
          updatedAt: now,
        },
        {
          id: "e3",
          srcType: "session",
          srcId: "s_peer",
          dstType: "entity",
          dstId: "ent_shared",
          relation: "has_entity",
          provenance: "rule",
          confidence: 0.85,
          updatedAt: now,
        },
      ],
    });
    store.upsertSessionSummary({
      sessionId: "s_seed",
      workspaceId: "mem-poc",
      title: "seed",
      summary: "seed summary",
      decision: "",
      tagsText: "",
      updatedAt: now,
    });
    store.upsertSessionSummary({
      sessionId: "s_fork",
      workspaceId: "mem-poc",
      title: "fork",
      summary: "fork summary",
      decision: "",
      tagsText: "",
      updatedAt: now - 10,
    });
    store.upsertSessionSummary({
      sessionId: "s_peer",
      workspaceId: "mem-poc",
      title: "peer",
      summary: "peer summary",
      decision: "",
      tagsText: "",
      updatedAt: now - 20,
    });

    // 从 fork 出发，hop 1 应能通过 forked_from 找到 seed
    const h1 = await getWeaveRelations(makeDeps(store), { sessionId: "s_fork", maxHops: 1 });
    assert.equal(h1.ok, true);
    assert.ok(h1.nodes.some((n) => n.sessionId === "s_seed"), "hop1 should find parent via lineage");

    // 从 seed 出发，hop 2 应能通过共享实体找到 peer
    const h2 = await getWeaveRelations(makeDeps(store), { sessionId: "s_seed", maxHops: 2 });
    assert.equal(h2.ok, true);
    assert.ok(
      h2.nodes.some((n) => n.sessionId === "s_peer"),
      "hop2 should find peer via shared entity",
    );

    await store.close();
  });
});
