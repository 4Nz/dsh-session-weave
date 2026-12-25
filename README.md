<p align="center">
  <img src="https://raw.githubusercontent.com/4Nz/dsh-session-weave/main/logo.png" alt="鲸织 · Session Weave" width="200">
</p>

<h1 align="center">鲸织 · Session Weave</h1>

<p align="center">给 DeepSeek Harness 加一层会话知识图谱、中文混合检索与原生 <code>@session</code> 引用：历史会话不再只是一条条孤岛，而是可以织回来的上下文。</p>

<p align="center"><a href="./README.en.md">English</a> | 简体中文</p>

---

## 安装与升级

要求：DeepSeek Harness `>=0.3.0-rc.1 <0.4.0`，Node.js `>=24.0.0`（使用内置 `node:sqlite`，**支持 macOS / Windows / Linux**，无需 C++ 编译环境）。

Web profile 用 CLI 安装 / 升级：

```bash
# 安装
dsh plugin --profile web add @nz_in_dva/dsh-session-weave

# 升级到最新版本
dsh plugin --profile web update @nz_in_dva/dsh-session-weave
```

Desktop 端（macOS / Windows）：侧栏 **插件 → 添加插件**，输入 `@nz_in_dva/dsh-session-weave`，安装或更新完成后重启 DSH。重启后可从 **设置 → 鲸织** 进入插件。

卸载：

```bash
dsh plugin --profile web remove @nz_in_dva/dsh-session-weave
```

Desktop 端在插件页卸载并重启。插件数据目录：
- macOS / Linux：`~/.dsh/plugins/session-weave/`
- Windows：`%USERPROFILE%\.dsh\plugins\session-weave\`（若设置了 `DSH_HOME` 则位于 `%DSH_HOME%\plugins\session-weave\`）

需要彻底清理时手动删除该目录即可（卸载后建议一并删除，下次安装会重新建立派生索引）。

## 快捷键（macOS / Windows）

| 功能 | macOS | Windows / Linux |
| --- | --- | --- |
| 打开 / 关闭鲸织浮窗 | `⌘⇧G` | `Ctrl+Shift+G` |
| 画布 / 列表快速打开会话 | `⌘+单击` | `Alt+单击` |
| 画布多选引用节点 | `Shift+单击`（或点节点右上角勾选） | `Ctrl+单击` / `Shift+单击`（或点节点右上角勾选） |
| 织网历史后退 / 前进 | `⌘[` / `⌘]` 或触控板双指左右滑 | `Alt+←` / `Alt+→`（也兼容 `Ctrl+[` / `Ctrl+]`） |
| 本地开发刷新客户端窗口 | `⌘R` | `Ctrl+R` |

> 鲸织不会覆盖 DSH 宿主原生的 `⌘K` / `Ctrl+K` 搜索快捷键。

## 能做什么

- **侧栏会话标签与悬停摘要**：在会话标题下方显示 2 行结论摘要、最多 3 个实体标签和协同 Agent 徽标；鼠标悬停会话卡片时显示最近一次 AI 摘要。
- **交互式关系图谱（`⌘⇧G` / `Ctrl+Shift+G`）**：独立浮窗里查看会话的 1–2 跳关系，右侧检查器可看结论、决策与涉及文件，支持置顶、屏蔽边、合并实体、静音等整理操作，并把历史会话以原生 `@[标题](dsh-session:...)` 引用插入当前输入框。
- **原生 `@session` 引用**：自动统计当前草稿里已有的 `@session` 数量，按宿主 `maxReferences` 扣减剩余配额（默认最多 3 个），并转义标题里的 `]` / `)`，避免超出上限打断已接受的 turn。
- **中文混合检索**：插件私有小语料走 `LIKE`（≤2 字）与 FTS5 `trigram`（≥3 字），叠加别名精确命中与原生 `ctx.sessionQuery.searchSessions`，后者不可用时自动降级。
- **Conch 协同会话关联（可选）**：如果安装了同作者的 Conch（`~/.dsh/agent-relay/agent-relay.sqlite`），以只读快照 diff 的方式把跨 Agent 的转发/订阅关系织进会话图；未安装时静默跳过，不影响其他功能。
- **Agent 主动查询工具**：注册 `search_weave_sessions`（按中文/实体混合检索历史会话）、`get_weave_relations`（查看某会话的谱系/共享实体/Conch relay 关联）、`read_weave_session`（按需读取一条被引用会话的摘要或全文）与 `manage_session_tags`（整理会话标签）。前两个让 Agent 无需 `@session` 引用即可主动翻旧账。
- **纯图 `GraphStore` SPI**：内置单文件 SQLite 实现；第三方插件可通过 Cordis 服务 `sessionGraphStoreProvider` 提供 Kuzu / Neo4j 等后端，并用内置的 `runGraphStoreConformanceSuite` 做一致性验收。
- **原生设置页**：健康度、索引统计、Conch 同步、L2 实体、自定义关键词、敏感工作区排除、刷新索引、导出带 SHA-256 校验和的 JSON 快照。

## 数据、权限与隐私

- **读取**：通过 DSH 的 `sessionQuery` 读取本机会话列表、标题与摘要，并在开启 AI 摘要时读取最近几轮对话内容用于概括。不会修改 DSH 的会话数据。
- **写入**：只写 `~/.dsh/plugins/session-weave/graph.db`（SQLite，`0o600`）与同目录的 `settings.json`。导出的快照 JSON 由用户自己选择保存位置。
- **Conch（可选）**：只读打开 `~/.dsh/agent-relay/agent-relay.sqlite`，不读取 `content`/`body` 正文列；可通过配置 `conchDbPath` 改路径。
- **LLM 摘要（默认开启，可关闭）**：使用 DSH 当前配置的默认模型（`ctx.get("llm")` + `agentDefaultModel`），把最近 `llmSummaryTurns`（默认 5）轮对话发给该模型做概括。这会把会话内容发送给你选定的模型提供商；不想外发时请到「设置 → 鲸织」关闭「会话空闲自动概括与定时补漏」，或排除敏感工作区。
- **网络**：插件自身不发起外部请求，也不上报遥测。HTTP RPC 路由只挂在 DSH 的 authenticated connection 上（`/api/session-weave/*`）。**可选 MCP 服务**（默认关闭）启用后会在 `127.0.0.1` 监听一个本地端口供其它 Agent 调用，不对外网开放。
- **工作区 Opt-Out**：可在设置页排除指定工作区，排除后其派生数据会立即清理，不再被索引。
- **L2 实体提取**：默认关闭；开启后仅用规则从本地文本补代码文件路径与 SQL 表名（单会话最多 10 个），不额外调用模型。

## 配置

### 设置页（推荐）

打开 **设置 → 鲸织**：

| 项 | 默认 | 说明 |
| --- | --- | --- |
| 侧栏会话下方显示实体标签 | 开 | 关闭后侧栏行不再显示标签 |
| 悬停会话卡片显示 AI 摘要 | 开 | 悬停时显示最近一次摘要 |
| 会话空闲自动概括与定时补漏 | 开 | 调用当前默认模型生成摘要；可调轮数、空闲延迟、补漏间隔 |
| 关联同代码文件与数据表会话 | 关 | L2 实体（代码文件、SQL 表名） |
| 关联跨 Agent 协同会话 | 开 | 读取 Conch 的只读 SQLite |
| 自定义关键词 | 空 | 额外参与规则实体提取 |
| 排除工作区 | 空 | 敏感工作区不建立派生索引 |
| 默认跳数 | 1 | 可选 1 或 2 跳 |
| 引用上限覆盖 | 跟随宿主 | 1–20 之间可覆盖 `maxReferences` |

### 插件 config（`cordis.patch.yml`）

通常不需要改；高级用法可在 profile 的插件行里覆盖：

```yaml
- insert:
    - id: session-weave
      name: '@nz_in_dva/dsh-session-weave'
      config:
        dbPath: ~/.dsh/plugins/session-weave/graph.db
        conchDbPath: ~/.dsh/agent-relay/agent-relay.sqlite
        enableConchSync: true
        enableL2Identifiers: false
        defaultMaxReferences: 3
        # 仅本地开发用：显式打开后监听 lib/host-runtime.js 变更并挂 dev_reload
        hotReload: false
        # 可选 MCP 服务（默认关闭）
        enableMcp: false
        mcpHost: 127.0.0.1
        mcpPort: 16800
```

其余可选字段：`settingsPath`、`runtimeModulePath`。

### MCP 服务（可选，供其它 Agent 调用）

把 `enableMcp` 设为 `true` 并重启 DSH 后，插件会在 `mcpHost:mcpPort`（默认 `127.0.0.1:16800`）启动一个 Streamable HTTP MCP 服务，端点路径为 `/mcp`。它暴露三个只读工具，与 DSH 原生工具共用同一套核心逻辑与 opt-out 约束：

- `search_weave_sessions`：中文/实体混合检索历史会话；
- `get_weave_relations`：查看会话的谱系 / 共享实体 / Conch relay 关联；
- `read_weave_session`：按需读取被引用会话的原文。

Claude Code / Codex / Antigravity / Hermes / 豆包 等 Agent 把 MCP 客户端指向 `http://127.0.0.1:16800/mcp` 即可调用（需 DSH 在运行）。该端口只绑定回环地址，不对外网开放；关闭开关或卸载插件后即停止监听。

## 本地开发

```bash
npm ci
npm run verify:all   # typecheck + build + 全部单元测试 + M0 只读实测
npm pack --dry-run   # 检查将发布哪些文件
```

在已挂载到 profile 的 checkout 开发时，把插件 config 的 `hotReload` 设为 `true`（或设置环境变量 `DSH_WEAVE_DEV_RELOAD=1`），再执行：

```bash
npm run dev:sync     # 构建并原子覆盖已安装目录的 host-runtime.js / client.js
```

Host 会热重载运行时，客户端刷新窗口（macOS `⌘R` / Windows `Ctrl+R`）即可看到新 UI。发布模式默认关闭热重载。

### 目录结构

```text
src/
  index.ts                 # Cordis Host 入口（事件监听、回填、Conch 同步、Cordis SPI）
  api.ts                   # DSH connection.fetch 认证 RPC 桥接（/api/session-weave/*）
  client.ts                # Cordis Client 入口（零侵入 list 槽位 + ⌘⇧G 快捷键）
  store/                   # GraphStore SPI、SQLite 实现、迁移、一致性套件
  indexer/                 # 实体解析、规则提取、Conch 只读适配、会话回填、检索
  services/                # mention 配额、设置、RPC 编排、LLM 摘要、引用上下文
  client/                  # 关系图浮窗、设置页、样式、RPC 桥
docs/design-v2.1.md        # 完整架构与评审定稿
scripts/                   # 构建、开发同步、M0 只读验证
```

## 自定义图数据库（SPI）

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

## 兼容性与限制

- 需要 DSH `0.3.x`（`engines.dsh: >=0.3.0-rc.1 <0.4.0`）与 Node.js 24；低版本宿主未验证。
- 当前内置后端是本地单文件 SQLite（派生索引）；`sessionGraphStoreProvider` 的自定义后端仍以 SQLite 作缓存。
- 检索是词法 / FTS5 trigram 路线，不含向量 embedding。
- 会话图默认 1 跳，可在设置中调为 2 跳；共享实体有扇出上限与小工作区保护，避免 hub 噪音。
- 首次安装或开启大历史回填时，索引需要一些时间；可在设置页点「刷新索引」。
- LLM 摘要依赖 DSH 已配置可用的默认模型；未配置时跳过并保持其他功能可用。
- 未安装 Conch 时，跨 Agent 关联会自动跳过。

架构与评审记录见 [docs/design-v2.1.md](./docs/design-v2.1.md)。

## 许可

[Apache-2.0](./LICENSE)
