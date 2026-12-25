<p align="center">
  <img src="./assets/icon.png" alt="Session Weave 鲸织" width="160">
</p>

<h1 align="center">Session Weave 鲸织</h1>

<p align="center">给 DeepSeek Harness 加一层本地会话知识图谱、中文混合检索、分层 <code>@session</code> 引用与跨 Agent 工具接口：历史会话不再只是一条条孤岛，而是随时可以织回当前对话的上下文。</p>

<p align="center"><a href="./README.en.md">English</a> | 简体中文</p>

---

## 界面预览

### 1. 全局织网与右侧增强检查器

按 `⌘⇧G`（Windows / Linux `Ctrl+Shift+G`）打开浮窗或点击侧栏「鲸织」主面板，按工作区、协同 Agent、实体分类、热门实体与独立 **自定义标签** 行筛选全局关系网；右侧检查器集中呈现 AI 概括、关键结论、标签管理、**Git 分支与 Worktree**、提及链接/仓库、涉及文件、数据表/API 接口、协同 Agent 与会话谱系。

![全局织网与右侧检查器](./assets/screenshots/graph-overview.png)

### 2. 中文混合检索与多选 `@session` 引用

支持 ≤2 字中文子串兜底与 ≥3 字 FTS5 `trigram` 混合召回；可直接勾选多条历史会话，按宿主 `maxReferences` 配额安全加入当前输入框。

![中文混合检索与多选引用](./assets/screenshots/list-search.png)

### 3. 侧栏实体标签、悬停完整 AI 摘要与输入区引用卡

左侧会话行展示 1–3 个实体与协同 Agent 徽标，悬停卡片完整显示 AI 摘要与高亮结论；输入框左上方以可视化卡片挂载已选历史会话，每张卡片均可一键切换 **摘要（按需读原文）** 或 **全文（原生快照）** 模式。

![侧栏标签、悬停完整摘要与输入区引用卡](./assets/screenshots/sidebar-hover.png)

### 4. 原生设置页与隐私排除

在 **设置 → 鲸织** 一站式查看索引健康度、Conch 同步与 AI 摘要覆盖进度，配置侧栏显示开关、自定义关键词、敏感工作区排除以及带 SHA-256 校验和的 JSON 快照备份。

![原生设置页与隐私排除](./assets/screenshots/settings-panel.png)

---

## 核心功能

- **交互式关系织网与增强检查器**：独立浮窗与侧栏主面板双入口，支持「全局织网」与「单点 1–2 跳」视图、历史前进/后退（含触控板双指左右滑）。右侧检查器按类去重（每类 ≤5 项）展示 AI 概括、高亮结论、标签（支持行内 `+ 管理`）、**Git 分支与 Worktree**（纯文件系统只读探测 `.git` + 历史命令提及）、提及链接与仓库、涉及文件、SQL 数据表 / API 路由 / 单号 / Commit、协同 Agent、原生谱系与相对活跃时间；右键节点支持置顶、屏蔽边、合并实体与静音。
- **独立自定义标签与中文混合检索**：在筛选栏单列「自定义标签」行，优先突出人工标记与配置中的自定义关键词；修改自定义关键词后自动触发规则重提。检索层融合 ≤2 字 `LIKE`、≥3 字 FTS5 `trigram`、别名精确命中与 DSH 原生 `sessionQuery.searchSessions`（不可用时自动降级）。
- **侧栏标签与悬停完整摘要**：零侵入挂载到侧栏会话行下方（最多 3 个标签，点击即按该标签/Agent 筛选织网），悬停展示 Git 分支 / Worktree 徽标、完整 AI 摘要与高亮结论卡；侧栏「工作区」视图选项菜单中提供一键开关，右键会话菜单支持「管理标签」与「AI 概括此会话摘要」。
- **分层 `@session` 上下文引用**：输入框左上方可视化挂载已引用的历史会话，自动统计草稿已有 `@session` 数量并扣减宿主 `maxReferences` 配额（默认 3 个），转义标题中的 `]` / `)`。默认以 **L1 轻量关系摘要**（每条约 150–250 tokens）注入只读导读，模型仅在需要精确代码/报错/原话时按需调用 `read_weave_session`，也可单卡切为 **全文快照**。
- **可选 Conch 跨 Agent 协同关联**：自动探测 `~/.dsh/agent-relay/agent-relay.sqlite`（只读快照 diff，不读取正文列），将 Claude Code、Codex、Antigravity、豆包等跨 Agent 协同路由织入会话图；未安装时静默跳过。
- **原生设置页与可插拔 `GraphStore` SPI**：内置零编译单文件 SQLite 后端（`node:sqlite`），支持一键刷新索引、补全 AI 摘要、导出带 SHA-256 校验和的 JSON 快照；第三方插件可通过 Cordis 服务 `sessionGraphStoreProvider` 接入 Kuzu / Neo4j 等外部图数据库。

---

## 提供的工具与 MCP 服务

### DSH 内置 Agent 工具（4 个）

插件自动向 DSH 注册 4 个原生工具，让 Agent 即使在用户未手动 `@session` 引用时，也能主动检索历史、追踪关联、按需深读原文或整理标签。所有工具严格遵守工作区 **Opt-Out** 隐私排除规则。

| 工具名 | 权限 | 说明 | 主要参数 |
| --- | --- | --- | --- |
| `search_weave_sessions` | 只读 | 三路中文 / 实体混合检索历史会话，返回 `sessionId`、标题、摘要、结论、标签与命中来源，适合在读原文前先定位旧会话 | `query` *(string, 必需)*；`workspaceId?` *(string)*；`limit?` *(1–10, 默认 5)*；`sinceDays?` *(integer)* |
| `get_weave_relations` | 只读 | 查询指定会话（缺省为当前会话）的 1–2 跳关联会话，覆盖原生谱系（fork / subagent / side / rewind）、共享实体与 Conch 协同，附带人类可读理由 | `sessionId?` *(string, 缺省取当前会话)*；`maxHops?` *(`1 \| 2`, 默认 1)*；`limit?` *(1–20, 默认 10)* |
| `read_weave_session` | 只读 | 按需读取指定历史会话的干净问答原文（脱敏并包裹 `<untrusted-transcript>` 隔离标签），受轮数与字符预算约束 | `sessionId` *(string, 必需)*；`recentTurns?` *(1–20, 默认 6)*；`query?` *(string, 关键词过滤轮次)*；`maxChars?` *(1000–32000, 默认 12000)* |
| `manage_session_tags` | 读 / 写 | 查看、添加、移除或替换单条会话的实体标签（缺省为当前会话）；改动即时生效并持久化至 `user_curation_log`，重建索引不丢失（仅限单会话级，不做全局屏蔽/合并） | `action` *(`get \| add \| remove \| set`, 必需)*；`sessionId?` *(string, 缺省取当前会话)*；`tags?` *(string[])*；`kind?` *(`concept \| feature \| service`, 默认 `concept`)* |

### 可选本地 MCP 服务（3 个只读工具）

当需要在 DSH 之外的外部 Agent（Claude Code、Codex、Antigravity、Hermes、豆包等）中查询 DSH 历史织网时，可在插件配置中将 `enableMcp` 设为 `true` 并重启 DSH。插件会在本地回环地址启动 Streamable HTTP MCP 服务（默认 `http://127.0.0.1:16800/mcp`）：

- 仅暴露 **3 个只读工具**：`search_weave_sessions`、`get_weave_relations`、`read_weave_session`（与 DSH 原生工具共用核心实现与 Opt-Out 隔离约束，不暴露写入工具）。
- 仅绑定 `127.0.0.1` 回环地址，不对外网开放；关闭开关或卸载插件后即停止监听。

外部 MCP 客户端连接配置示例（需保持 DSH 运行）：

```json
{
  "mcpServers": {
    "dsh-session-weave": {
      "type": "http",
      "url": "http://127.0.0.1:16800/mcp"
    }
  }
}
```

---

## 斜杠命令与快捷键（macOS / Windows & Linux）

在输入框输入 `/` 即可快速触发：

| 命令 | 说明 |
| --- | --- |
| `/weave` | 直接打开鲸织关系网浮窗（客户端即时响应，不发送消息气泡、不消耗 token） |
| `/weave-summary` | 使用当前默认模型立即总结当前会话的 AI 摘要与关键结论，并刷新悬停摘要与检查器 |

快捷键：

| 功能 | macOS | Windows / Linux |
| --- | --- | --- |
| 打开 / 关闭鲸织浮窗 | `⌘⇧G` | `Ctrl+Shift+G` |
| 画布 / 列表快速打开会话 | `⌘+单击` | `Alt+单击` |
| 画布多选引用节点 | `Shift+单击`（或点节点右上角勾选） | `Ctrl+单击` / `Shift+单击`（或点节点右上角勾选） |
| 织网历史后退 / 前进 | `⌘[` / `⌘]` 或触控板双指左右滑 | `Alt+←` / `Alt+→`（也兼容 `Ctrl+[` / `Ctrl+]`） |
| 本地开发刷新客户端窗口 | `⌘R` | `Ctrl+R` |

> 鲸织不会覆盖 DSH 宿主原生的 `⌘K` / `Ctrl+K` 搜索快捷键。

---

## 安装、升级与卸载

要求：DeepSeek Harness `>=0.3.0-rc.1 <0.4.0`，Node.js `>=24.0.0`（使用内置 `node:sqlite`，**支持 macOS / Windows / Linux**，无需 C++ 编译环境）。

Web profile 使用 CLI 安装 / 升级：

```bash
# 安装
dsh plugin --profile web add @nz_in_dva/dsh-session-weave

# 升级到最新版本
dsh plugin --profile web update @nz_in_dva/dsh-session-weave
```

Desktop 端（macOS / Windows）：侧栏 **插件 → 添加插件**，输入 `@nz_in_dva/dsh-session-weave`，安装或更新完成后重启 DSH。重启后可从 **设置 → 鲸织** 或侧栏 **鲸织** 入口使用。

卸载：

```bash
dsh plugin --profile web remove @nz_in_dva/dsh-session-weave
```

Desktop 端在插件页卸载并重启。派生数据目录：
- macOS / Linux：`~/.dsh/plugins/session-weave/`
- Windows：`%USERPROFILE%\.dsh\plugins\session-weave\`（若设置了 `DSH_HOME` 则位于 `%DSH_HOME%\plugins\session-weave\`）

如需彻底清理，卸载后手动删除该目录即可（再次安装会自动重建派生索引）。

---

## 配置说明

### 设置页（推荐）

打开 **设置 → 鲸织**：

| 项 | 默认 | 说明 |
| --- | --- | --- |
| 侧栏会话下方显示实体标签 | 开 | 关闭后侧栏行不再显示标签（也可在侧栏工作区视图菜单快捷开关） |
| 悬停会话卡片显示 AI 摘要 | 开 | 悬停时展示完整 AI 摘要、高亮结论与标签 |
| 会话空闲自动概括与定时补漏 | 开 | 调用当前默认模型生成摘要；可调轮数、空闲延迟与补漏间隔 |
| 关联跨 Agent 协同会话（Conch） | 开 | 只读同步 Conch 的 SQLite 协同路由元数据 |
| 关联同代码文件与数据表会话 | 关 | L2 规则实体（代码文件路径、SQL 表名，不额外调模型） |
| 自定义关键词 | 空 | 参与规则实体提取并展示在独立「自定义标签」行，修改后自动重提 |
| 隐私工作区排除 | 空 | 排除后立即清除该工作区派生索引，不再被索引或工具读取 |
| 默认跳数 | 1 | 可选 1 或 2 跳 |
| 引用上限覆盖 | 跟随宿主 | 1–20 之间可覆盖 `maxReferences` |

### 插件 config（`cordis.patch.yml`）

常规使用无需手动修改；需要启用 MCP 服务或覆盖路径时，可在 profile 的插件行配置：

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
        # 可选本地只读 MCP 服务（默认关闭）
        enableMcp: false
        mcpHost: 127.0.0.1
        mcpPort: 16800
```

其余可选字段：`settingsPath`、`runtimeModulePath`。

---

## 数据、权限与隐私

- **读取**：通过 DSH 的 `sessionQuery` 只读访问本机会话列表、标题与对话事件，绝不修改 DSH 原始会话数据。
- **写入**：仅写入 `~/.dsh/plugins/session-weave/graph.db`（SQLite，`0o600`）与同目录 `settings.json`；导出快照 JSON 由用户指定保存位置。
- **Conch（可选）**：只读打开 `~/.dsh/agent-relay/agent-relay.sqlite`，不读取 `content`/`body` 正文列；可通过 `conchDbPath` 自定义路径。
- **LLM 摘要（默认开启，可关闭）**：使用 DSH 当前配置的默认模型（`ctx.get("llm")` + `agentDefaultModel`），仅发送最近 `llmSummaryTurns`（默认 5）轮对话用于概括。不想外发时请在 **设置 → 鲸织** 关闭「会话空闲自动概括与定时补漏」，或将敏感工作区加入排除列表。
- **网络与隔离**：插件自身不发起遥测或第三方请求；HTTP RPC 仅挂载在 DSH 已认证连接上（`/api/session-weave/*`）；可选 MCP 仅监听本地回环 `127.0.0.1`。所有原文与摘要传递均做常见 Token / 密钥脱敏。
- **工作区 Opt-Out**：在设置页排除敏感工作区后，其派生索引与缓存会立即清除，后续同步、检索、浮窗、Agent 工具与 MCP 均严格隔离。

---

## 自定义图数据库（SPI）

内置默认后端为单文件 SQLite；第三方 DSH 插件可实现纯图 `GraphStoreProvider` 并通过 Cordis 提供（如 Kuzu / Neo4j 等），使用导出的 `runGraphStoreConformanceSuite` 做一致性验收：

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

图数据库选型与演进路线详见 [docs/custom-graph-store-roadmap.md](./docs/custom-graph-store-roadmap.md)。

---

## 本地开发

```bash
npm ci
npm run verify:all   # typecheck + build + 全部单元测试 + M0 只读实测
npm pack --dry-run   # 检查将发布的包文件清单
```

在已挂载到 profile 的本地 checkout 开发时，把插件 config 的 `hotReload` 设为 `true`（或设置环境变量 `DSH_WEAVE_DEV_RELOAD=1`），再执行：

```bash
npm run dev:sync     # 构建并原子覆盖已安装目录的 host-runtime.js / client.js
```

Host 会自动热重载运行时，客户端刷新窗口（macOS `⌘R` / Windows `Ctrl+R`）即可看到新 UI。发布模式默认关闭热重载。

### 目录结构

```text
src/
  index.ts                 # 稳定 Cordis Host 代理壳（路由注册、可选热重载）
  host-runtime.ts          # 可热重载 Host 运行时（事件监听、回填、Conch 同步、Agent 工具、MCP）
  api.ts                   # DSH connection.fetch 认证 RPC 桥接（/api/session-weave/*）
  client.ts                # Cordis Client 入口（零侵入槽位挂载、快捷键、悬浮标签/摘要）
  shared/                  # 跨端共享 RPC DTO、参数校验与文本脱敏工具
  store/                   # GraphStore SPI、一致性套件与 SQLite 模块化后端（sqlite/）
  indexer/                 # 实体解析、规则提取、Conch 只读适配、增量同步、三路混合检索
  services/                # RPC 编排、整理处理、会话详情提取、LLM 摘要、Agent 工具、引用上下文
  mcp/                     # 可选本地只读 Streamable HTTP MCP 服务
  client/                  # 浮窗（overlay/）、图布局、设置页、宿主 DOM 适配、平台快捷键与样式
assets/                    # 插件图标（icon.png）与文档实拍截图（screenshots/）
locale/                    # 插件市场中英文元信息（zh.json / en.json）
docs/                      # 架构定稿（design-v2.1.md）与自定义图库路线图
scripts/                   # 构建、开发同步、M0 只读验证
```

---

## 兼容性与限制

- 需要 DSH `0.3.x`（`engines.dsh: >=0.3.0-rc.1 <0.4.0`）与 Node.js 24；低版本宿主未验证。
- 当前内置后端是本地单文件 SQLite 派生索引；`sessionGraphStoreProvider` 的自定义后端仍以 SQLite 作本地缓存。
- 检索采用词法 + FTS5 `trigram` + 别名加权路线，不含向量 embedding。
- 会话图默认 1 跳（设置中可调 2 跳）；共享实体有扇出上限与小工作区保护，避免高频 hub 噪音。
- 首次安装大历史回填需要少量时间；可在设置页点击「刷新索引」或「AI 概括最近 15 条」。
- LLM 摘要依赖 DSH 已配置可用的默认模型；未配置时自动跳过并保持其他功能可用。
- 未安装 Conch 时，跨 Agent 协同关联会自动静默跳过。

架构设计与评审记录见 [docs/design-v2.1.md](./docs/design-v2.1.md)。

## 许可

[Apache-2.0](./LICENSE)
