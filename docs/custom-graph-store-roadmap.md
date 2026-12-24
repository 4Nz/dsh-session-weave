# 自定义图数据库接入演进方案（GraphStore + LocalIndexCache 双端口架构）

> 状态：待实施（前置模块边界已在 `src/store/sqlite/` 中按双端口划分完成）

## 1. 背景与目标

当前内置实现 `SqliteGraphStore` 同时承担了两类职责：
1. **图拓扑与关系计算**（节点、实体、别名、边、多跳子图、总览星图、人工整理日志、签名快照）；
2. **本地缓存与检索**（会话摘要缓存、FTS5 trigram 中文小语料检索、LLM 摘要缓存、增量同步游标、`opt_out` 清理）。

为了让后续自定义接入外部图数据库（如 Kuzu、Neo4j、FalkorDB、Memgraph、NebulaGraph 等）成本最低且具备故障隔离能力，采用**双端口分离**架构，而不是让第三方图库实现整个 `SqliteGraphStore`。

## 2. 双端口架构边界

```text
                WeaveService / Indexer / Search
                    /                     \
                   v                       v
         GraphStore (可插拔 SPI)      LocalIndexCache (固定本地 SQLite)
    ┌──────────────────────────┐    ┌────────────────────────────────┐
    │ • 节点/实体/别名/边写入     │    │ • session_summaries 摘要缓存     │
    │ • 1–2 跳子图 & 总览图遍历   │    │ • fts_summary_trigram 中文全文检索│
    │ • merge/pin/suppress 整理  │    │ • llm_summary_cache AI 摘要缓存 │
    │ • 签名快照导入导出          │    │ • sync_state 增量同步游标        │
    └──────────────────────────┘    └────────────────────────────────┘
      默认 Built-in SQLite            始终本地 SQLite（零网络延迟）
      或自定义 Kuzu / Neo4j Provider
```

- **已完成的模块边界铺垫**：
  - `src/store/sqlite/local-cache.ts`：已完整收敛未来 `LocalIndexCache` 端口的全部方法。
  - `src/store/sqlite/graph-queries.ts`、`curation.ts`、`snapshot.ts`：已完整收敛未来 `GraphStore` 端口的纯图能力。
  - 默认场景下，`graphStore` 与 `localCache` 共享同一个 `SqliteGraphStore` 实例，零额外开销。

## 3. 落地实施步骤（接入首个外接图库时执行）

### Step 1：抽出 `LocalIndexCache` 端口并解耦上层依赖
- 在 `src/store/` 中导出 `LocalIndexCache` 接口，令 `SqliteGraphStore` 同时实现 `GraphStore` 与 `LocalIndexCache`。
- 将 `WeaveService`、`DshSessionIndexer`、`ConchSnapshotAdapter`、`LlmSessionSummarizer`、`hybridSearchSessions`、`reference-context.ts` 改为按需注入 `graphStore: GraphStore` 和 `localCache: LocalIndexCache`（保留 `store?: SqliteGraphStore` 向后兼容）。

### Step 2：补齐 `GraphStore` SPI 契约与一致性测试
- 将当前仅存在于 `SqliteGraphStore` 的图方法补入 `src/store/graph-store.ts`：
  - `queryGraphOverview`
  - `listAgents` / `listWorkspaces` / `getStats`
  - `listSessionTags` / `addManualSessionTag` / `removeSessionTag`
  - `resolveAliasesForSearch` / `runBulkUpdate`
  - `syncArchivedSessions` / `markMissingSessionsDeleted` / `clearDerivedCacheForRebuild`
- 在 `src/store/conformance.ts` 中为新增 SPI 方法补充黄金数据集一致性测试，保证任意第三方 Provider 通过 `runGraphStoreConformanceSuite` 即可直接接入。

### Step 3：在 `host-runtime.ts` 中激活 `GraphStoreProvider` 挂载与降级
- 在 `src/host-runtime.ts` 检测到 `ctx.get("sessionGraphStoreProvider")` 时：
  1. 真正调用 `await customProvider.createStore()` 获取外部 `GraphStore` 实例，并执行 `init()` + `healthCheck()`；
  2. 本地 SQLite 仍作为 `LocalIndexCache` 运行；
  3. 若外部图库初始化或健康检查失败，记录明确告警并自动回退至内置 `SqliteGraphStore`，保证列表检索、悬浮摘要与对话主链路不受影响；
  4. 支持通过 `exportSignedSnapshot` / `importSignedSnapshot` 在内置 SQLite 与外接图库间迁移既有图谱与人工整理日志。
