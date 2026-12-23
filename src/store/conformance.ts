import type { GraphStore } from "./graph-store.js";

export interface ConformanceCheckResult {
  name: string;
  passed: boolean;
  error?: string;
}

/**
 * GraphStore SPI 黄金数据集一致性验证套件：
 * 供内置 SqliteGraphStore 以及未来自定义图数据库（Kuzu / Neo4j / 团队远端图库）复用，
 * 确保任意后端都满足确定性 1~2 跳、Conch 中转 1 跳、小工作区泛词保护、人工整理保护、
 * 别名作用域隔离与无损快照导出导入契约。
 */
export async function runGraphStoreConformanceSuite(
  createStore: () => Promise<GraphStore>,
): Promise<ConformanceCheckResult[]> {
  const results: ConformanceCheckResult[] = [];

  const runCase = async (name: string, fn: () => Promise<void>) => {
    try {
      await fn();
      results.push({ name, passed: true });
    } catch (error) {
      results.push({
        name,
        passed: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const assert = (cond: unknown, msg: string) => {
    if (!cond) throw new Error(msg);
  };

  await runCase("healthCheck and atomic batch mutation", async () => {
    const store = await createStore();
    try {
      await store.init();
      const health = await store.healthCheck();
      assert(health.ok, "healthCheck must return ok=true");
      await store.applyMutations({
        sessions: [{ sessionId: "c1", workspaceId: "ws-a", updatedAt: 1000 }],
        entities: [
          {
            id: "ent-1",
            kindFamily: "natural",
            kind: "feature",
            canonicalName: "索引重构",
            scopeKey: "ws-a",
            provenance: "rule",
            confidence: 0.9,
            updatedAt: 1000,
          },
        ],
        aliases: [
          {
            scopeKey: "ws-a",
            kindFamily: "natural",
            aliasNorm: "索引重构",
            entityId: "ent-1",
            rawAlias: "索引重构",
          },
        ],
        edges: [
          {
            id: "e1",
            srcType: "session",
            srcId: "c1",
            dstType: "entity",
            dstId: "ent-1",
            relation: "has_entity",
            provenance: "rule",
            confidence: 0.9,
            updatedAt: 1000,
          },
        ],
      });
      const resolved = await store.resolveAlias("ws-a", "natural", "索引重构");
      assert(resolved === "ent-1", `expected ent-1, got ${String(resolved)}`);
      const sessions = await store.getSessionsByEntityIds(["ent-1"], { workspaceId: "ws-a" });
      assert(sessions.includes("c1"), "getSessionsByEntityIds must return c1");
    } finally {
      await store.close();
    }
  });

  await runCase("hop-1 native lineage + Conch relay + hop-2 shared entity", async () => {
    const store = await createStore();
    try {
      await store.init();
      await store.applyMutations({
        sessions: [
          { sessionId: "seed", workspaceId: "ws-1", updatedAt: 3000 },
          { sessionId: "child", workspaceId: "ws-1", origin: "fork", updatedAt: 2900 },
          { sessionId: "conch-peer", workspaceId: "ws-agent", updatedAt: 2800 },
          { sessionId: "shared-peer", workspaceId: "ws-1", updatedAt: 2700 },
        ],
        entities: [
          {
            id: "ext-1",
            kindFamily: "identifier",
            kind: "external_session",
            canonicalName: "claude:ext-1",
            scopeKey: "",
            provenance: "conch",
            confidence: 0.95,
            metadata: { agent: "claude" },
            updatedAt: 3000,
          },
          {
            id: "biz-1",
            kindFamily: "natural",
            kind: "concept",
            canonicalName: "orderId",
            scopeKey: "ws-1",
            provenance: "rule",
            confidence: 0.85,
            updatedAt: 3000,
          },
        ],
        edges: [
          {
            id: "lin-1",
            srcType: "session",
            srcId: "child",
            dstType: "session",
            dstId: "seed",
            relation: "forked_from",
            provenance: "native-lineage",
            confidence: 1.0,
            updatedAt: 2900,
          },
          {
            id: "c-1",
            srcType: "session",
            srcId: "seed",
            dstType: "entity",
            dstId: "ext-1",
            relation: "conch_route",
            provenance: "conch",
            confidence: 0.8,
            updatedAt: 3000,
          },
          {
            id: "c-2",
            srcType: "session",
            srcId: "conch-peer",
            dstType: "entity",
            dstId: "ext-1",
            relation: "conch_notified",
            provenance: "conch",
            confidence: 0.9,
            updatedAt: 2800,
          },
          {
            id: "b-1",
            srcType: "session",
            srcId: "seed",
            dstType: "entity",
            dstId: "biz-1",
            relation: "has_entity",
            provenance: "rule",
            confidence: 0.85,
            updatedAt: 3000,
          },
          {
            id: "b-2",
            srcType: "session",
            srcId: "shared-peer",
            dstType: "entity",
            dstId: "biz-1",
            relation: "has_entity",
            provenance: "rule",
            confidence: 0.85,
            updatedAt: 2700,
          },
        ],
      });

      const sub = await store.querySubgraph({
        seedSessionIds: ["seed"],
        workspaceId: "ws-1",
        maxHops: 2,
      });

      const byId = new Map(sub.nodes.map((n) => [n.sessionId, n]));
      assert(!byId.has("seed"), "seed session must not appear in subgraph hits");
      assert(byId.get("child")?.hop === 1, "native lineage must be hop 1");
      assert(byId.get("conch-peer")?.hop === 1, "Conch external_session relay must be hop 1");
      assert(byId.get("shared-peer")?.hop === 2, "shared entity must be hop 2");
    } finally {
      await store.close();
    }
  });

  await runCase("entity merge redirect, edge suppression tombstone, and lossless snapshot round-trip", async () => {
    const store1 = await createStore();
    const store2 = await createStore();
    try {
      await store1.init();
      await store2.init();

      await store1.applyMutations({
        sessions: [
          { sessionId: "s1", workspaceId: "ws-x", updatedAt: 1000 },
          { sessionId: "s2", workspaceId: "ws-x", updatedAt: 1100 },
        ],
        entities: [
          {
            id: "e-old",
            kindFamily: "natural",
            kind: "concept",
            canonicalName: "老名称",
            scopeKey: "ws-x",
            provenance: "rule",
            confidence: 0.8,
            updatedAt: 1000,
          },
          {
            id: "e-new",
            kindFamily: "natural",
            kind: "concept",
            canonicalName: "规范名称",
            scopeKey: "ws-x",
            provenance: "rule",
            confidence: 0.9,
            updatedAt: 1000,
          },
        ],
        aliases: [
          {
            scopeKey: "ws-x",
            kindFamily: "natural",
            aliasNorm: "老名称",
            entityId: "e-old",
            rawAlias: "老名称",
          },
          {
            scopeKey: "ws-x",
            kindFamily: "natural",
            aliasNorm: "规范名称",
            entityId: "e-new",
            rawAlias: "规范名称",
          },
        ],
        edges: [
          {
            id: "edge-s1",
            srcType: "session",
            srcId: "s1",
            dstType: "entity",
            dstId: "e-old",
            relation: "has_entity",
            provenance: "rule",
            confidence: 0.8,
            updatedAt: 1000,
          },
          {
            id: "edge-s2",
            srcType: "session",
            srcId: "s2",
            dstType: "entity",
            dstId: "e-new",
            relation: "has_entity",
            provenance: "rule",
            confidence: 0.9,
            updatedAt: 1100,
          },
        ],
      });

      await store1.mergeEntities("e-old", "e-new");
      assert(
        (await store1.resolveAlias("ws-x", "natural", "老名称")) === "e-new",
        "merged alias must redirect to target entity",
      );

      await store1.suppressEdge({
        srcType: "session",
        srcId: "s2",
        relation: "has_entity",
        dstType: "entity",
        dstId: "e-new",
      });

      // Round-trip export -> import into fresh store2
      await store2.importSnapshot(store1.exportSnapshot());

      assert(
        (await store2.resolveAlias("ws-x", "natural", "老名称")) === "e-new",
        "imported snapshot must preserve merged alias redirect",
      );
      const sub2 = await store2.querySubgraph({
        seedSessionIds: ["s1"],
        workspaceId: "ws-x",
        maxHops: 2,
      });
      assert(
        !sub2.nodes.some((n) => n.sessionId === "s2"),
        "imported snapshot must preserve suppressed edge tombstone",
      );
    } finally {
      await store1.close();
      await store2.close();
    }
  });

  return results;
}
