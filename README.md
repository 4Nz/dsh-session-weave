# @nz_in_dva/dsh-session-weave

Zero-intrusion session governance, CJK hybrid search, and interactive knowledge graph context weaving plugin for **DeepSeek Harness (DSH)**.

## 核心特性

1. **零侵入 DSH 集成**
   - 绝不劫持原生 `⌘K` 检索，不替换 `sidebar.workspaces`、`conversation.input.attachments` 等 `single` 槽。
   - 仅挂载 DSH 真实 `list` 插槽：
     - `sidebar.session.row.hover`：2 行结论摘要 + ≤3 标签 + Conch Agent 徽标
     - `sidebar.workspaces.session.row.action`：行尾 hover 图谱入口按钮
     - `conversation.input.left`：输入框左侧入口 + 实时草稿桥接（自动统计输入框已有 `@session` 配额）
     - `sidebar.footer.action`：侧栏底部快速入口
     - `shell.overlay`：`⌘⇧G`（`Mod+Shift+G`）独立交互式 SVG 关系图谱与列表双模浮窗
     - `settings.section` / `settings.section.icon`：原生设置页（健康度、Conch 状态、L2 开关、敏感工作区 Opt-Out、一键重建与导出）

2. **纯图 `GraphStore` SPI + 单文件 SQLite（v1）**
   - 基于 Node 24 内置 `node:sqlite`（`0o600` 权限、`STRICT` 表、`PRAGMA user_version` 迁移）。
   - **1–2 跳确定性图遍历**：
     - 第 1 跳：DSH 原生谱系边（`forked_from` / `subagent_of` / `side_of` / `rewound_from`，不物化 `same_cwd`）+ Conch `external_session` 结构中转直达。
     - 第 2 跳：共享业务实体（自动启用小工作区防误杀保护 `ratio > 0.6 AND cnt >= 5 AND total >= 10` 与单实体扇出上限）。
   - **Append-only 人工整理日志（`user_curation_log`）**：所有置顶、屏蔽、合并、静音操作持久化记录，重建派生索引或切换外部图库后无损回放。
   - **自定义图数据库扩展（v2+）**：通过 Cordis 服务 `ctx.provide("sessionGraphStoreProvider", provider)` 接入 Kuzu / Neo4j 等后端，并使用内置 `runGraphStoreConformanceSuite` 黄金数据集自检。

3. **三路中文合并检索**
   - 插件私有小语料（≤2 字走 `instr/LIKE` 解决 `trigram`/`unicode61` 漏召回，≥3 字走 FTS5 `trigram`）
   - 索引级实体别名精确召回（`getSessionsByEntityIds`）
   - 原生 `ctx.sessionQuery.searchSessions`（兼容 `SEARCH_DISABLED` 优雅降级）

4. **Conch 只读整表快照 Diff**
   - `readOnly: true` + `busy_timeout=5000`（禁 `immutable=1`，兼容 WAL），`user_version >= 13` 与必需列门禁。
   - 自动读取 `agent-aliases.json` 展示友好 Agent 昵称，路由重绑自动打 `source_gone` + `valid_to` 时态墓碑，绝不读取 `content`/`body` 正文列。

5. **原生 `@session` 引用优先**
   - 插入前自动扫描当前输入框草稿中已有的 `@[...](dsh-session:...)` 数量，严格按运行时 `maxReferences` 扣减剩余配额并转义 `]` / `)` 括号字符，防止超限中断已接受的 turn。

---

## 目录结构

```text
src/
  index.ts                 # Cordis Host 入口（事件监听、回填、Conch 同步、Cordis SPI）
  api.ts                   # DSH connection.fetch 认证 RPC 桥接（/api/session-weave/*）
  client.ts                # Cordis Client 入口（零侵入 list 槽位 + ⌘⇧G 快捷键）
  store/
    graph-store.ts         # 纯图 GraphStore SPI 与 GraphStoreProvider 契约
    migrations.ts          # PRAGMA user_version 迁移与 STRICT DDL
    sqlite-store.ts        # node:sqlite 实现（CTE 子图、小语料检索、SHA-256 快照）
    conformance.ts         # 可复用的 GraphStore SPI 一致性验证套件
  indexer/
    entity-resolver.ts     # 确定性 SHA-256 实体 ID、kind_family 别名隔离、Dice 合并建议
    rule-extractor.ts      # 零 LLM 规则种子提取（默认 1–3 自然实体 + 可选 L2 上限 10）
    conch-adapter.ts       # Conch agent-relay.sqlite 只读整表快照 diff 适配器
    session-sync.ts        # DSH 实时会话回填、谱系提取、分叉增量与日志 relayed_to 提取
    search.ts              # 三路中文合并检索
  services/
    mention.ts             # 原生 @session mention 编码、转义与配额规划
    settings-store.ts      # 本地持久化设置（0o600 原子写 + Opt-Out 隔离）
    weave-service.ts       # 13 个 Host RPC 端点编排
  client/
    rpc.ts                 # DSH 3 参 RPC 桥接（rpc.call("/api", ...)）与 ComposerBridge
    styles.ts              # 复用 DSH --dsw-alias-* 令牌样式表
    overlay-modal.ts       # 交互式 SVG 关系图谱 + 检查器 + 边整理 + 配额注入底栏
    settings-panel.ts      # DSH 原生设置页 UI
docs/
  design-v2.1.md           # 完整架构与评审定稿文档
scripts/
  build.mjs                # Host tsc + Client tsdown (window.__ModuleLoader__.load) 构建
  m0-verify.mjs            # 全只读本机实测验证脚本
```

---

## 本地开发与验证

```bash
npm install
npm run verify:all   # 等价于 typecheck + build + 全部单元测试 + M0 实机只读验证
```

打包检查（干跑，不发布）：

```bash
npm pack --dry-run
```

## 自定义图数据库扩展示例（SPI）

第三方 DSH 插件可实现 `GraphStoreProvider` 并通过 Cordis 提供：

```ts
import { runGraphStoreConformanceSuite, type GraphStoreProvider } from "@nz_in_dva/dsh-session-weave/store";

export function apply(ctx) {
  const provider: GraphStoreProvider = {
    apiVersion: 1,
    backendId: "kuzu-local",
    displayName: "Kuzu Embedded Graph",
    capabilities: { maxHops: 2, atomicBatch: true, vectorSearch: false },
    async createStore(options) {
      // 返回实现 GraphStore 接口的实例
    },
  };
  ctx.provide("sessionGraphStoreProvider", provider);
}
```

## 最后一步：本地挂载到 DSH Desktop / 发布（按需执行）

```bash
# 本地挂载至 DSH desktop profile 测试
dsh plugin --profile desktop add /path/to/dsh-session-weave

# 发布到 npm（需先完成 npm login 与版本号确认）
npm publish --access public
```

详细产品与技术方案见 [docs/design-v2.1.md](./docs/design-v2.1.md)。
