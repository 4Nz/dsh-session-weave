import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { SqliteGraphStore } from "../lib/store/sqlite-store.js";

describe("SqliteGraphStore v2.1 pure-graph & curation log", () => {
  it("treats native lineage and Conch external_session relay as hop-1, and protects small workspaces from 60% hub cutoff", async () => {
    const store = new SqliteGraphStore(":memory:");
    await store.init();
    const now = Date.now();

    await store.applyMutations({
      sessions: [
        { sessionId: "s_seed", workspaceId: "mem-poc", updatedAt: now },
        { sessionId: "s_fork", workspaceId: "mem-poc", origin: "fork", updatedAt: now - 10 },
        { sessionId: "s_notif", workspaceId: "agent-notif", origin: "conch_notification", updatedAt: now - 20 },
        { sessionId: "s_peer", workspaceId: "mem-poc", updatedAt: now - 30 },
        { sessionId: "s_other_ws", workspaceId: "redbook", updatedAt: now - 40 },
      ],
      entities: [
        {
          id: "ent_ext_1",
          kindFamily: "identifier",
          kind: "external_session",
          canonicalName: "claude:e2919b92",
          scopeKey: "",
          provenance: "conch",
          confidence: 0.95,
          metadata: { agent: "claude" },
          updatedAt: now,
        },
        {
          id: "ent_liveid",
          kindFamily: "natural",
          kind: "concept",
          canonicalName: "liveId",
          scopeKey: "mem-poc",
          provenance: "rule",
          confidence: 0.85,
          updatedAt: now,
        },
      ],
      edges: [
        // 原生谱系边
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
        // Conch external_session 结构中转（两端均连向 ent_ext_1 -> 应归为第 1 跳）
        {
          id: "e2",
          srcType: "session",
          srcId: "s_seed",
          dstType: "entity",
          dstId: "ent_ext_1",
          relation: "conch_route",
          provenance: "conch",
          confidence: 0.8,
          updatedAt: now,
        },
        {
          id: "e3",
          srcType: "session",
          srcId: "s_notif",
          dstType: "entity",
          dstId: "ent_ext_1",
          relation: "conch_notified",
          provenance: "conch",
          confidence: 0.9,
          updatedAt: now,
        },
        // 业务共享实体 liveId（小工作区只有 3 个活跃会话，2/3 > 60%，但因 total < 10 不应被误杀）
        {
          id: "e4",
          srcType: "session",
          srcId: "s_seed",
          dstType: "entity",
          dstId: "ent_liveid",
          relation: "has_entity",
          provenance: "rule",
          confidence: 0.85,
          updatedAt: now,
        },
        {
          id: "e5",
          srcType: "session",
          srcId: "s_peer",
          dstType: "entity",
          dstId: "ent_liveid",
          relation: "has_entity",
          provenance: "rule",
          confidence: 0.85,
          updatedAt: now,
        },
        {
          id: "e6",
          srcType: "session",
          srcId: "s_other_ws",
          dstType: "entity",
          dstId: "ent_liveid",
          relation: "has_entity",
          provenance: "rule",
          confidence: 0.85,
          updatedAt: now,
        },
      ],
    });

    // 默认 crossWorkspace=false：s_fork 与 s_notif 应为 hop 1，s_peer 为 hop 2，s_other_ws 不应出现
    const res = await store.querySubgraph({
      seedSessionIds: ["s_seed"],
      workspaceId: "mem-poc",
      maxHops: 2,
      crossWorkspace: false,
    });

    const byId = new Map(res.nodes.map((n) => [n.sessionId, n]));
    assert.equal(byId.get("s_fork")?.hop, 1);
    assert.equal(byId.get("s_notif")?.hop, 1);
    assert.equal(byId.get("s_notif")?.reasons[0]?.relation, "conch:claude");
    assert.equal(byId.get("s_peer")?.hop, 2);
    assert.equal(byId.has("s_other_ws"), false);

    // 开启 crossWorkspace=true 后 s_other_ws 才进入第 2 跳
    const resCross = await store.querySubgraph({
      seedSessionIds: ["s_seed"],
      workspaceId: "mem-poc",
      maxHops: 2,
      crossWorkspace: true,
    });
    assert.equal(resCross.nodes.some((n) => n.sessionId === "s_other_ws" && n.hop === 2), true);

    await store.close();
  });

  it("blocks supernode fan-out in large workspaces (>60% & >=minSupport) and preserves manual curation across rebuild", async () => {
    const store = new SqliteGraphStore(":memory:");
    await store.init();
    const now = Date.now();

    const sessions = [];
    const edges = [];
    for (let i = 0; i < 12; i++) {
      sessions.push({ sessionId: `s${i}`, workspaceId: "big-ws", updatedAt: now - i });
      if (i < 9) {
        // 9/12 = 75% > 60%, 且 >=5, total >=10 -> 应被识别为泛词不自动二跳
        edges.push({
          id: `hub_${i}`,
          srcType: "session",
          srcId: `s${i}`,
          dstType: "entity",
          dstId: "ent_generic",
          relation: "has_entity",
          provenance: "rule",
          confidence: 0.7,
          updatedAt: now,
        });
      }
    }

    await store.applyMutations({
      sessions,
      entities: [
        {
          id: "ent_generic",
          kindFamily: "natural",
          kind: "topic",
          canonicalName: "通用词",
          scopeKey: "big-ws",
          provenance: "rule",
          confidence: 0.7,
          updatedAt: now,
        },
        {
          id: "ent_rare",
          kindFamily: "natural",
          kind: "feature",
          canonicalName: "稀缺功能",
          scopeKey: "big-ws",
          provenance: "rule",
          confidence: 0.85,
          updatedAt: now,
        },
      ],
      edges: [
        ...edges,
        {
          id: "rare_0",
          srcType: "session",
          srcId: "s0",
          dstType: "entity",
          dstId: "ent_rare",
          relation: "has_entity",
          provenance: "rule",
          confidence: 0.85,
          updatedAt: now,
        },
        {
          id: "rare_1",
          srcType: "session",
          srcId: "s11",
          dstType: "entity",
          dstId: "ent_rare",
          relation: "has_entity",
          provenance: "rule",
          confidence: 0.85,
          updatedAt: now,
        },
      ],
    });

    const sub = await store.querySubgraph({
      seedSessionIds: ["s0"],
      workspaceId: "big-ws",
      maxHops: 2,
    });
    assert.deepEqual(
      sub.nodes.map((n) => n.sessionId),
      ["s11"],
    );

    // 人工 suppress 边后，自动 upsert 不能复活该边，且日志可完整重放
    const key = {
      srcType: "session",
      srcId: "s11",
      relation: "has_entity",
      dstType: "entity",
      dstId: "ent_rare",
    };
    await store.suppressEdge(key);
    await store.applyMutations({
      edges: [
        {
          id: "rare_1_auto_retry",
          ...key,
          provenance: "llm",
          confidence: 0.99,
          updatedAt: now + 1000,
        },
      ],
    });

    const subAfterSuppress = await store.querySubgraph({
      seedSessionIds: ["s0"],
      workspaceId: "big-ws",
      maxHops: 2,
    });
    assert.equal(subAfterSuppress.nodes.length, 0);

    const curationLog = await store.listCurationLog();
    assert.equal(curationLog.length, 1);
    assert.equal(curationLog[0].opType, "suppress_edge");

    // 模拟重建：在新库重新派生再重放 curationLog，suppress 依然生效
    const rebuilt = new SqliteGraphStore(":memory:");
    await rebuilt.init();
    await rebuilt.applyMutations({
      sessions: [sessions[0], sessions[11]],
      entities: [
        {
          id: "ent_rare",
          kindFamily: "natural",
          kind: "feature",
          canonicalName: "稀缺功能",
          scopeKey: "big-ws",
          provenance: "rule",
          confidence: 0.85,
          updatedAt: now,
        },
      ],
      edges: [
        {
          id: "rare_0",
          srcType: "session",
          srcId: "s0",
          dstType: "entity",
          dstId: "ent_rare",
          relation: "has_entity",
          provenance: "rule",
          confidence: 0.85,
          updatedAt: now,
        },
        {
          id: "rare_1",
          ...key,
          provenance: "rule",
          confidence: 0.85,
          updatedAt: now,
        },
      ],
    });
    await rebuilt.replayCurationLog(curationLog);
    const rebuiltSub = await rebuilt.querySubgraph({
      seedSessionIds: ["s0"],
      workspaceId: "big-ws",
      maxHops: 2,
    });
    assert.equal(rebuiltSub.nodes.length, 0);

    await store.close();
    await rebuilt.close();
  });
});
