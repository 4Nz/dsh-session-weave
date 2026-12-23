# DSH 会话治理与关系图谱插件 · 产品与技术设计文档（v2.1）

- **版本与基线**：`v2.1`（基于 DSH `0.3.0-rc.4` + Conch `0.4.1` 宿主架构与数据边界评审定稿）

### 版本演进核心修订摘要（v1 → v2.0 → v2.1）

| 领域 | 实测暴露的关键问题 | v2.1 最终定稿方案 |
| :--- | :--- | :--- |
| **UI 插槽** | `[🎚️]` 菜单与左栏行下 Tag/过滤条无原生槽；`input.attachments` 被原生占用 | v1 仅挂真实 `list` 槽（`row.hover` / `row.action` / `input.dock` / `input.left` / `footer.action` / `shell.overlay` / `settings.section`）；菜单与行内 Tag 标为**上游新槽提案** |
| **图遍历与防毛线球** | `same_cwd` 进 1 跳会形成 $O(n^2)$ 完全图；Conch `external_session` 实体掉进 2 跳并受泛词过滤；小工作区 60% 规则误杀 | 废弃 `same_cwd` 物化边（改节点属性过滤）；`external_session` 作为**第 1 跳结构中转节点**；泛词改为 `ratio > 0.6 AND cnt >= 5 AND total >= 10` + 扇出上限 + 二跳默认限本工作区 |
| **真相源与人工整理** | 「`graph.db` 可重建」与手动 pin/merge/删边冲突；LLM upsert 会覆盖 manual 边 | 拆分**派生层（可重建）** + **Append-only 人工整理日志（第二真相源）**；实体用确定性 ID；`edges` 加 `suppressed` 墓碑与 `WHERE provenance <> 'manual'` 写保护 |
| **中文检索** | DSH 原生 `sessionQuery` 同样用 `unicode61`，实测搜 2 字「钉钉」返回 0 条且可能禁用/阻塞 | **三路合并检索**：插件私有小语料（≤2 字 `LIKE/instr` + ≥3 字 trigram FTS5）+ 原生 `searchSessions`（兼容 `SEARCH_DISABLED`，防抖 ≥250ms）+ 实体别名直达 |
| **Conch 成链与同步** | `relay_message` 无 `dsh_session_id` 且 98% `subscription_id` 为空；bridge 可改绑；`failed/sent/unknown` 非终态 | **主归属改为从发起会话的 DSH 工具事件提取 message/request id**；纳入 `relay_bridge_batch` 与 `external_session_title/cwd`；小表统一做**整表快照 diff**（`seq`/`-wal`/60s 触发）；`conch_route` 改时态边 |
| **引用注入与配额** | 原生 `maxReferences` 超限会终止已接受的 turn；输入框已有 mention 未计入；label 含 `()` 需转义 | 插入前解析输入框已有 mention 算剩余额度（运行时读上限，不写死 3）；用原生序列化转义 label；M2 优先复用原生 mention；摘要模式草稿放 Host 端原子消费 |
| **SPI 与自定义图库** | `GraphStore` 曾混入 FTS 与私有表依赖；`modulePath` 绕过插件边界 | `GraphStore` 收窄为**纯图接口**，纳入仅含拓扑属性的 `session` 一等节点 + 原子批量/按来源替换/负反馈/多原因返回；自定义后端走 Cordis Provider + `ctx.credentials` + 影子迁移 |

---

## 1. 总体架构

```mermaid
flowchart LR
  subgraph Client["DSH Client UI (Cordis 真实插槽)"]
    Hover["sidebar.session.row.hover\n(2行结论 + ≤3标签)"]
    RowAct["sidebar.workspaces.session.row.action\n(行尾打开关系图)"]
    Entries["conversation.input.left\nsidebar.footer.action"]
    Overlay["shell.overlay (⌘⇧G)\n(关系图 + 列表 + 三路中文检索)"]
    Dock["conversation.input.dock\n(摘要模式本轮引用条, 空则null)"]
    Settings["settings.section / view\n(开关、L2规则、预算、opt-out、后端)"]
  end

  subgraph Host["DSH Host 插件服务 (单写者 Worker + 主线程只读)"]
    Sync["Host->Client 数据同步\n(sessionProjections 或 Remote+失效推送)"]
    Indexer["SessionIndexer\n(监听 turn/end · 增量提取 · fork去重)"]
    Lineage["NativeLineageSync\n(traceSession / Session.header)"]
    Conch["ConchSnapshotAdapter\n(整表快照 diff + 发起工具事件归因)"]
    Curation["CurationLog\n(Append-only 人工整理日志)"]
    Inject["ReferenceController\n(原生 mention 额度校验 / Host原子草稿)"]
  end

  subgraph Store["存储与检索层"]
    NativeQ["DSH 原生 ctx.sessionQuery\n(英文/全文检索 + 会话读取)"]
    LocalText["插件私有小语料检索\n(≤2字 LIKE + ≥3字 trigram FTS5)"]
    SPI["GraphStore SPI (纯图 + Session拓扑节点)\nDefault: SqliteGraphStore\nv2+: Cordis Provider (Kuzu/Neo4j)"]
  end

  Sync --> Hover
  Entries --> Overlay
  RowAct --> Overlay
  Overlay --> Inject --> Dock
  Indexer --> LocalText
  Indexer --> SPI
  Lineage --> SPI
  Conch --> SPI
  Curation --> SPI
  Overlay --> NativeQ
  Overlay --> LocalText
  Overlay --> SPI
```

---

## 2. 工程铁律与数据真相原则

1. **零侵入宿主**：绝不替换 `sidebar.workspaces` / `conversation.input.attachments` 等 `single` 槽，绝不劫持原生 `⌘K`，绝不 Hack DOM。
2. **双真相源分层（解决重建与人工整理冲突）**：
   - **真相源 1 · DSH 会话日志**：所有自动派生的摘要、实体与边均属派生缓存，可随时从 `ctx.sessionQuery` 重建，索引失败绝不阻断对话。
   - **真相源 2 · Append-only 人工整理日志（`user_curation_log`）**：专门持久化无法从日志推导的用户动作（`merge / unmerge / pin / suppress_edge / mute_entity / add_alias / dismiss_suggestion`），体积小、独立可导出备份。**重建缓存或切换图数据库 = 重新派生 + 回放人工整理日志**。
3. **单写者并发模型**：`graph.db` 权限设为 `0600`，开启 WAL + `busy_timeout = 5000`；由独立 **Worker 线程作为唯一写入方**批量提交，Host 主线程只做短事务只读查询，杜绝 `DatabaseSync` 阻塞 UI。

---

## 3. UI 与真实 Cordis 插槽挂载规范

### 3.1 v1 零侵入可直接落地的插槽矩阵（DSH `0.3.0-rc.4`）

| 区域 | 真实插槽 / API | 类型 | 行为与约束 |
| :--- | :--- | :--- | :--- |
| **左栏悬停增强** | `sidebar.session.row.hover` | `list` | 在原生悬停卡中追加一节：2 行核心结论 + ≤3 标签（与 `agent-relay.unread` 等共存） |
| **左栏行尾快捷入口** | `sidebar.workspaces.session.row.action` | `list` | 行 hover 时显示极简图谱图标，以该会话为中心打开关系图谱浮窗 |
| **侧栏底栏 & 输入区入口** | `sidebar.footer.action`、`conversation.input.left` | `list` | 打开独立关系图谱浮窗（注：原生 `+` 菜单内无插槽，不占用） |
| **独立浮窗** | `shell.overlay` + `useDocumentPortal()` | `list` | 承载列表（720px）/ 关系图（960px，上限 `92vw × 80vh`，窄屏全屏）、三路中文检索、工作区/标签/Agent 筛选 |
| **本轮引用条（摘要模式）** | `conversation.input.dock` | `list` | 位于输入卡片上方，空则 `return null` 零增高；**严禁占用 `conversation.input.attachments`** |
| **设置页** | `settings.section` + `settings.section.view` | 标准槽 | 开关、L2 自定义提取规则、模型与日预算、敏感工作区 opt-out、Conch 同步状态与降级原因、存储后端选择 |
| **快捷键** | `inject: ['shortcuts']` (`Mod+Shift+G`) | Client Service | M0 实测第三方 bundle 注入可用性，不可用时用 `ctx.effect` document keydown 兜底 |
| **Host → Client 通道** | `sessionProjections` 或 Remote + 失效推送 | 数据通道 | M0 验证 `sessionProjections` 能否由非会话事件（异步标签派生）驱动；若不行则用 DSH 认证内 Remote + 客户端缓存 + 失效通知 |

### 3.2 依赖 DSH 上游新增插槽的规划项（v1 不强做）
- **`[🎚️]` 视图菜单底部追加开关**：当前 `ViewOptionsMenu` 为硬编码数组，需上游开放 `sidebar.workspaces.viewOptions.item`（list 槽）；v1 开关放插件设置页。
- **左栏行下直接显示 1~3 Tag + 顶部标签过滤条**：当前 `sidebar.workspaces` 为 `single` 槽，需上游开放「列表上方过滤条槽」与「行次级内容槽」；v1 通过 `row.hover` 展示标签、在 `⌘⇧G` 浮窗按标签过滤。

### 3.3 浮窗交互与状态一致性
- 按目标 `sessionId` 隔离草稿；浮窗勾选只改草稿，`Esc` / 取消零副作用。
- 图谱点击实体圆点**仅聚焦高亮**其关联会话，绝不自动改选；批量勾选仅作用于当前可见合格会话；若有已选项被筛选隐藏，底栏显式提示「含 N 条已选被当前筛选隐藏」。
- 确认时不代填用户提问、不自动发送，关闭后光标回到输入框。

---

## 4. 实体、谱系与 Conch 协同模型

### 4.1 正交属性与确定性实体 ID
- **四条正交轴**：
  - `kind_family`（参与实体身份）：`identifier`（代码/服务/文件/表/文档 ID）| `natural`（概念/主题/**功能 `feature`**）
  - `kind`（软分类标签，允许重分类不改 ID）：`concept | service | feature | topic | file | table | doc | external_session`
  - `scope_key`：`workspace_id`（规范工作区 ID，非易漂移的显示名；团队远端图库前需叠设备/用户命名空间）或 `''`（global）
  - `provenance`：`native-lineage | conch | rule | llm | manual` + `confidence (0..1)`；展示与二跳排序使用动态计算的 **`rank`**（随 recency / status / pinned 衰减），不直接拿 `confidence` 排序。
- **确定性实体 ID**：派生实体使用 `hash(scope_key, kind_family, alias_norm)`，确保重建或迁移后端后，人工整理日志中的实体引用依然有效。
- **数量上限口径（明确化）**：单会话默认提取 `natural` 核心实体（含**功能**）**1~3 个**；开启自定义 `identifier` 细粒度提取（文件/表/文档）后单会话最多 **7 个**；**单会话业务实体合计上限 10 个**。

### 4.2 关系边与防“毛线球”规则
1. **原生谱系第一等边（零成本、白名单第 1 跳）**：
   - 仅物化真实父子/分支因果边：`forked_from`、`subagent_of`、`side_of`、`rewound_from`（来自 `Session.header` 与 `ctx.sessionQuery.traceSession()`）。
   - **严禁物化 `same_cwd` 边**（避免 $O(n^2)$ 完全图爆炸），`workspace_id / cwd` 仅作为 `session` 图节点的拓扑属性用于过滤。
2. **Conch 跨 Agent 关系（第 1 跳结构中转，不受 60% 泛词过滤）**：
   - 将 `external_session` 定义为**结构型中转节点**（支持 `external_session_title` 与 `external_cwd` 展示，直接解决 `Agent 通知` UUID 难读痛点）：`dsh_session → external_session → dsh_session` 记为 **第 1 跳（`conch:<agent>`）**，单独设置扇出上限（如 15）；
   - **`conch_route` 改为时态边**（`valid_from / valid_to`，路由改绑时打结束时间不硬删，旧路由随时间降低 `rank`）；
   - **发起归属主来源**：从发起会话的 DSH 工具事件中解析 Conch 发送工具参数与返回（`message_id / request_id`），建立精确 `relayed_to` 边（`confidence = 1.0`），弥补 `relay_message` 无 `dsh_session_id`（实测 98% `subscription_id` 为空）的缺口；同时向上游提案给 `relay_message` 增加 `origin_dsh_session_id`。
   - Agent 显示名优先读取 `agent-aliases.json`（如 `agy ↔ 哈基米`），`agent` 字符串从数据动态发现不写死枚举，仅做筛选与徽标，不按 Agent 类型自动二跳。
3. **业务共享实体与防毛线球二跳护栏**：
   - **小工作区保护**：泛词判定须同时满足 **`ratio > 0.6 AND cnt >= minSupport(5) AND total >= 10`**（由增量表 `entity_ws_stats` 提供，避免 3 会话小工作区误杀全部实体）；
   - **扇出上限 + 作用域默认收敛**：二跳对每个实体按 `rank` 仅取 Top `k`（如 `k = 8`）个关联会话；二跳**默认限定在当前工作区**，跨工作区扩展需在浮窗显式开启。

---

## 5. 提取、保守对齐与成本/隐私治理

### 5.1 增量提取与防重复计数
- **事件与增量边界**：订阅 `session/event` 的 `turn/end`（防抖计时器挂 `ctx.effect`），归档监听 `workspace/session-archived / -unarchiving`，删除定期对账清理（防止已删会话在派生库“复活”）。
- **fork / subagent 防膨胀**：
  - `fork / rewind` 会话的 `captured_through_seq` **从分叉点 seq 开始**，只提取增量事件，父会话实体通过谱系边继承（避免父会话实体重复计数抬高覆盖率）；
  - `subagent / side` 会话默认不调 LLM，结果汇总到父会话；
  - 长会话采用滚动增量摘要（上次摘要 + 新增轮次），避免 $O(n^2)$ 重复总结。
- **冷启动两遍策略**：
  1. **零 LLM 规则种子**：先从工作区、模块名、工具事件文件路径（`files_json`）、SQL 表名、Conch `external_session_title` 免费建图；
  2. **两遍回填**：最近 30 条活跃会话先不带词表提炼，批量聚类并经用户确认规范名后再做归一化；后续日常提炼再喂入稳定前缀的 Top 30~50 词表（按工作区覆盖率 × 近期活跃度每日刷新以命中 Prompt Cache），并要求 LLM 输出 `reuse:<id> | new` + **原文证据片段**（未在原文出现则拒绝硬套 reuse，防提取侧 Prompt Injection）。

### 5.2 按信号与 `kind_family` 分离的保守对齐
- **别名唯一键**：`PRIMARY KEY (scope_key, kind_family, alias_norm)`，解决 `redis` 作为 `service` 与作为 `topic` 撞键问题；写入经单一 Worker 队列事务 `INSERT alias ON CONFLICT` 后重读，彻底消除并发建重复实体竞态。
- **标识符类（`identifier`）**：**永不使用 Embedding**；规范键仅取结构化值（仓内相对路径、`schema.table`、包名、camelCase/kebab 拆分后的等价 token 集合）。
- **自然语言类（`natural`）**：必须满足 **`Dice(字 bigram) >= a AND cosine >= b`**（或具备强共现证据，阈值用约 200 对本机标注样本校准，目标 precision ≥ 95%）；**永不自动静默合并**，仅生成待确认建议；已驳回的对和同会话并发抽出的不同实体持久化为**禁止合并约束**，不再重复提示。
- **合并与撤销**：`mergeEntities` 防成环并做路径压缩，支持 `unmerge`（基于 `user_curation_log` 回放），冲突边合并 `provenance`（保留 `manual` 优先级）。
- **隐私与 opt-out**：敏感工作区开启 opt-out 时立即清除其摘要、实体与向量，不在其他工作区浮窗/悬停卡中出现，并禁止跨工作区引用；所有 LLM 产出的实体名与摘要在 UI 渲染时严格转义并限制长度。

---

## 6. 三路中文检索、上下文注入与回查工具

### 6.1 浮窗三路合并检索（解决 `unicode61` 中文失灵）
实测 DSH 内置 `dsh-session-query-sqlite` 同样使用 `unicode61`（搜「钉钉」无法命中 `查看钉钉文档链接内容`），且同步阻塞、不做调用方鉴权、可能返回 `SESSION_QUERY_SEARCH_DISABLED`。浮窗检索采用**三路合并**（输入防抖 ≥250ms）：
1. **插件私有小语料（核心保障中文）**：仅存标题、摘要、决策、实体与别名（千行级）：**查询 ≤2 字走 `instr/LIKE`**，**≥3 字走 trigram FTS5**；
2. **原生 `ctx.sessionQuery.searchSessions`**：覆盖英文/长 token 与历史正文，自动兼容 `SEARCH_DISABLED` 降级，并由插件自施 opt-out 与工作区权限过滤；
3. **实体别名精确命中**：直接触发对应实体节点与 1 跳关联召回。

### 6.2 引用注入策略（对齐原生 `maxReferences` 与 Host 原子草稿）
- **M2 首选 · 插入原生 `@session` Mention**：
  - 确认插入前，先用原生正则（`dsh-session:[A-Za-z0-9_-]+`）统计**输入框中已存在的不同会话 mention 数**；
  - 运行时读取宿主生效的 `maxReferences`（M0 核实 `3` vs `8` 实际生效常量），计算 `剩余额度 = maxReferences - existingCount`，超额时在浮窗禁用确认按钮（防止在 prompt 已接受后触发终止报错）；
  - 通过原生序列化函数生成 mention 并正确转义 label 中的 `]`、`)`、换行（如 `查看钉钉文档链接内容 (1)`），经 `inputActions.captureInsertion() + insertText(...)` 插入；Token 预估按宿主真实 `maxReferenceBytes / referenceContextFraction` 计算。
- **可选进阶 · 极简摘要型注入（Host 端原子消费）**：
  - 草稿持久化在 Host 端（键为 `(sessionId, draftVersion)`），发送时携带 `draftVersion`，在 `agent/pre-step` 中按用户消息 ID **原子比对并删除**（解决多窗口/远程竞态）；
  - **代码级互斥**：若用户消息正文已包含 `dsh-session:` mention，插件 `pre-step` 直接跳过；
  - 仅以 extra `UserMessage` 追加并写入会话日志（禁止 `systemPrompt` / `agent.inject`），带不可信背景警告、`<` → `\u003c` 转义与「自动摘要可回源核实」说明；M0 核实 `sessionReferenceResolver.prepare` 公开性并包一层适配器。

### 6.3 历史原文明细回查工具
- 优先评估直接启用内置 `dsh-tool-session-query`；
- 若自建跨工作区受限回查工具：
  - **静态注册**（不动态增删工具以免破坏 Prompt Cache），未授权目标返回统一错误；
  - 采用 DSH 契约 `{ name, description, parameters, output, execute }`；
  - **无状态 Allowlist**：从当前会话日志中的 mention 与 `## Referenced sessions` 快照无状态推导出允许读取的 `session_id` 集合，再与 opt-out 策略取交集（保证 replay 一致且防 Prompt Injection 越权）；
  - 强制 `query` 或 `turn_range` 二选一，硬截断 `max_chars ≤ 4000`、每轮调用 ≤ 3 次 + 总字节上限、接入 DSH spill policy，跳过 tool/reasoning 块并转义 `<`。

---

## 7. 存储设计：纯图 SQLite + Conch 整表快照 Diff

### 7.1 `graph.db` 表结构（路径：`join(resolveDshHome(), 'plugins', 'session-graph', 'graph.db')`）

> 迁移版本号由迁移器管理（**不在幂等建表脚本里硬写 `PRAGMA user_version = 1`** 避免升级后降级）。Embedding 向量单独放插件私有向量表并记录 `model_id / dim`，保持纯图 SPI 干净。

```sql
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

-- ============== A. 插件私有表（摘要、中文小语料、向量、整理日志） ==============
CREATE TABLE IF NOT EXISTS session_summaries (
  session_id           TEXT PRIMARY KEY,
  workspace_id         TEXT NOT NULL,
  title                TEXT NOT NULL,
  summary              TEXT NOT NULL DEFAULT '',
  decision             TEXT NOT NULL DEFAULT '',
  tags_text            TEXT NOT NULL DEFAULT '',
  files_json           TEXT NOT NULL DEFAULT '[]',
  captured_through_seq INTEGER NOT NULL DEFAULT 0,
  updated_at           INTEGER NOT NULL,
  indexed_at           INTEGER NOT NULL
) STRICT;

-- ≥3 字中文子串检索（≤2 字走 session_summaries / entity_aliases 的 instr/LIKE）
CREATE VIRTUAL TABLE IF NOT EXISTS fts_summary_trigram USING fts5(
  session_id UNINDEXED,
  title,
  summary,
  decision,
  tags_text,
  tokenize = 'trigram'
);

-- 私有向量表（与纯图 SPI 解耦，记录 model_id 与维度防混用）
CREATE TABLE IF NOT EXISTS entity_embeddings (
  entity_id            TEXT PRIMARY KEY,
  model_id             TEXT NOT NULL,
  dim                  INTEGER NOT NULL,
  vector               BLOB NOT NULL,
  updated_at           INTEGER NOT NULL
) STRICT;

-- Append-only 人工整理日志（第二真相源，可独立备份/重放）
CREATE TABLE IF NOT EXISTS user_curation_log (
  seq                  INTEGER PRIMARY KEY AUTOINCREMENT,
  op_type              TEXT NOT NULL, -- merge|unmerge|pin|unpin|suppress_edge|restore_edge|mute_entity|add_alias|dismiss_suggestion
  payload_json         TEXT NOT NULL,
  created_at           INTEGER NOT NULL
) STRICT;

-- ============== B. 纯图存储表（SqliteGraphStore 实现 GraphStore SPI） ==============
-- Session 作为一等图节点（仅拓扑属性，不含文本正文，消除 SPI 对私有摘要表的依赖）
CREATE TABLE IF NOT EXISTS graph_sessions (
  session_id           TEXT PRIMARY KEY,
  workspace_id         TEXT NOT NULL,
  cwd                  TEXT NOT NULL DEFAULT '',
  origin               TEXT NOT NULL DEFAULT 'root', -- root|fork|subagent|side|rewind|conch_notification
  archived             INTEGER NOT NULL DEFAULT 0,
  deleted              INTEGER NOT NULL DEFAULT 0,
  opt_out              INTEGER NOT NULL DEFAULT 0,
  updated_at           INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_gsess_ws_active ON graph_sessions(workspace_id, archived, deleted, opt_out, updated_at DESC);

CREATE TABLE IF NOT EXISTS entities (
  id                   TEXT PRIMARY KEY,              -- 确定性 ID: hash(scope_key, kind_family, alias_norm)
  kind_family          TEXT NOT NULL,                 -- 'identifier' | 'natural'
  kind                 TEXT NOT NULL,                 -- concept|service|feature|topic|file|table|doc|external_session
  canonical_name       TEXT NOT NULL,
  scope_key            TEXT NOT NULL DEFAULT '',      -- ''=global, 否则 workspace_id
  provenance           TEXT NOT NULL DEFAULT 'llm',   -- native-lineage|conch|rule|llm|manual
  confidence           REAL NOT NULL DEFAULT 0.8,
  status               TEXT NOT NULL DEFAULT 'active',-- active|merged|muted
  merged_into_id       TEXT DEFAULT NULL REFERENCES entities(id),
  metadata_json        TEXT NOT NULL DEFAULT '{}',    -- external_session 存 agent/external_session_title/external_cwd
  created_at           INTEGER NOT NULL,
  updated_at           INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_ent_scope_status ON entities(scope_key, status, kind_family);

CREATE TABLE IF NOT EXISTS entity_aliases (
  scope_key            TEXT NOT NULL DEFAULT '',
  kind_family          TEXT NOT NULL,
  alias_norm           TEXT NOT NULL,
  entity_id            TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  raw_alias            TEXT NOT NULL,
  created_at           INTEGER NOT NULL,
  PRIMARY KEY (scope_key, kind_family, alias_norm)
) STRICT;
CREATE INDEX IF NOT EXISTS idx_alias_entity ON entity_aliases(entity_id);

-- 增量工作区实体计数表（替代查询时昂贵的关联子查询）
CREATE TABLE IF NOT EXISTS entity_ws_stats (
  entity_id            TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  workspace_id         TEXT NOT NULL,
  session_cnt          INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (entity_id, workspace_id)
) STRICT;

-- 唯一键按 (src_type, src_id, relation, dst_type, dst_id) 排布，直接覆盖出边前缀查询
-- 增加 suppressed 墓碑与 valid_from/valid_to 时态字段（用于 Conch 路由改绑）
CREATE TABLE IF NOT EXISTS edges (
  id                   TEXT PRIMARY KEY,
  src_type             TEXT NOT NULL,                 -- 'session' | 'entity'
  src_id               TEXT NOT NULL,
  dst_type             TEXT NOT NULL,                 -- 'session' | 'entity'
  dst_id               TEXT NOT NULL,
  relation             TEXT NOT NULL,                 -- has_entity|forked_from|subagent_of|side_of|rewound_from|relayed_to|conch_route|conch_subscription|conch_notified|conch_outbound|conch_targeted
  provenance           TEXT NOT NULL,                 -- native-lineage|conch|rule|llm|manual
  confidence           REAL NOT NULL DEFAULT 0.8,
  pinned               INTEGER NOT NULL DEFAULT 0,
  suppressed           INTEGER NOT NULL DEFAULT 0,    -- 1=用户显式删除，阻止自动提取写回
  source_gone          INTEGER NOT NULL DEFAULT 0,    -- 1=Conch 源清理，保留历史事实
  valid_from           INTEGER DEFAULT NULL,
  valid_to             INTEGER DEFAULT NULL,
  metadata_json        TEXT NOT NULL DEFAULT '{}',
  updated_at           INTEGER NOT NULL
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_edges_uniq ON edges(src_type, src_id, relation, dst_type, dst_id);
CREATE INDEX IF NOT EXISTS idx_edges_dst ON edges(dst_type, dst_id, relation, suppressed);

CREATE TABLE IF NOT EXISTS entity_merge_suggestions (
  id                   TEXT PRIMARY KEY,
  source_entity_id     TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  target_entity_id     TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  dice_score           REAL NOT NULL,
  cosine_score         REAL DEFAULT NULL,
  status               TEXT NOT NULL DEFAULT 'pending', -- pending|accepted|dismissed
  created_at           INTEGER NOT NULL
) STRICT;
```

### 7.2 修正后的 1~2 跳子图查询（确定性排序 + 多原因 + 索引友好）

```sql
WITH
seeds(sid) AS (
  SELECT value FROM json_each(:seed_session_ids_json)
),
ws_total(cnt) AS (
  SELECT MAX(COUNT(*), 1) FROM graph_sessions
  WHERE workspace_id = :workspace_id AND archived = 0 AND deleted = 0 AND opt_out = 0
),
-- 1a) 原生谱系 + 精确 Conch 会话直连边（拆成两个 UNION ALL 分支以命中索引，显式关系白名单，不含 same_cwd）
hop1_lineage_out(sid, reason_json, hop, conf, pinned) AS (
  SELECT e.dst_id,
         json_object('relation', e.relation, 'provenance', e.provenance, 'confidence', e.confidence),
         1, e.confidence, e.pinned
  FROM edges e JOIN seeds s ON e.src_type = 'session' AND e.src_id = s.sid
  WHERE e.dst_type = 'session' AND e.suppressed = 0
    AND e.relation IN ('forked_from', 'subagent_of', 'side_of', 'rewound_from', 'relayed_to')
),
hop1_lineage_in(sid, reason_json, hop, conf, pinned) AS (
  SELECT e.src_id,
         json_object('relation', e.relation, 'provenance', e.provenance, 'confidence', e.confidence),
         1, e.confidence, e.pinned
  FROM edges e JOIN seeds s ON e.dst_type = 'session' AND e.dst_id = s.sid
  WHERE e.src_type = 'session' AND e.suppressed = 0
    AND e.relation IN ('forked_from', 'subagent_of', 'side_of', 'rewound_from', 'relayed_to')
),
-- 1b) Conch external_session 结构中转节点 -> 算第 1 跳（不受 60% 泛词过滤，单独限扇出）
seed_ext_nodes(eid, agent_name) AS (
  SELECT DISTINCT ent.id, COALESCE(json_extract(ent.metadata_json, '$.agent'), 'external')
  FROM edges e JOIN seeds s ON e.src_type = 'session' AND e.src_id = s.sid
  JOIN entities ent ON ent.id = e.dst_id AND e.dst_type = 'entity'
  WHERE ent.kind = 'external_session' AND e.suppressed = 0
),
hop1_conch_ranked AS (
  SELECT e.src_id AS sid,
         json_object('relation', 'conch:' || se.agent_name, 'via_entity', se.eid, 'provenance', 'conch', 'confidence', e.confidence) AS reason_json,
         1 AS hop, e.confidence AS conf, e.pinned,
         ROW_NUMBER() OVER (PARTITION BY se.eid ORDER BY e.pinned DESC, e.confidence DESC, gs.updated_at DESC, e.src_id) AS rn
  FROM edges e
  JOIN seed_ext_nodes se ON e.dst_type = 'entity' AND e.dst_id = se.eid
  JOIN graph_sessions gs ON gs.session_id = e.src_id
  WHERE e.src_type = 'session' AND e.suppressed = 0
),
hop1_conch(sid, reason_json, hop, conf, pinned) AS (
  SELECT sid, reason_json, hop, conf, pinned FROM hop1_conch_ranked WHERE rn <= :conch_fanout_limit
),
-- 2) 共享业务实体二跳（排除 external_session，按工作区动态泛词 + minSupport + 每实体扇出上限）
eligible_entities(eid, ename) AS (
  SELECT DISTINCT ent.id, ent.canonical_name
  FROM edges e JOIN seeds s ON e.src_type = 'session' AND e.src_id = s.sid
  JOIN entities ent ON ent.id = e.dst_id AND e.dst_type = 'entity'
  LEFT JOIN entity_ws_stats st ON st.entity_id = ent.id AND st.workspace_id = :workspace_id
  CROSS JOIN ws_total wt
  WHERE :enable_two_hop = 1
    AND ent.status = 'active'
    AND ent.kind <> 'external_session'
    AND e.suppressed = 0
    AND NOT (wt.cnt >= 10 AND COALESCE(st.session_cnt, 0) >= 5 AND COALESCE(st.session_cnt, 0) > wt.cnt * 0.6)
),
hop2_ranked AS (
  SELECT e.src_id AS sid,
         json_object('relation', 'shared_entity', 'via_entity', ee.ename, 'provenance', e.provenance, 'confidence', e.confidence) AS reason_json,
         2 AS hop, e.confidence AS conf, e.pinned,
         ROW_NUMBER() OVER (PARTITION BY ee.eid ORDER BY e.pinned DESC, e.confidence DESC, gs.updated_at DESC, e.src_id) AS rn
  FROM edges e
  JOIN eligible_entities ee ON e.dst_type = 'entity' AND e.dst_id = ee.eid
  JOIN graph_sessions gs ON gs.session_id = e.src_id
  WHERE e.src_type = 'session' AND e.suppressed = 0
    AND (:cross_workspace = 1 OR gs.workspace_id = :workspace_id)
),
hop2_entities(sid, reason_json, hop, conf, pinned) AS (
  SELECT sid, reason_json, hop, conf, pinned FROM hop2_ranked WHERE rn <= :entity_fanout_limit
),
all_hits AS (
  SELECT * FROM hop1_lineage_out
  UNION ALL SELECT * FROM hop1_lineage_in
  UNION ALL SELECT * FROM hop1_conch
  UNION ALL SELECT * FROM hop2_entities
)
SELECT
  h.sid,
  MIN(h.hop) AS hop,
  MAX(h.pinned * 2.0 + h.conf) AS score,
  gs.updated_at,
  json_group_array(json(h.reason_json)) AS reasons_json
FROM all_hits h
JOIN graph_sessions gs ON gs.session_id = h.sid
WHERE h.sid NOT IN (SELECT sid FROM seeds)
  AND gs.deleted = 0
  AND gs.opt_out = 0
  AND (:include_archived = 1 OR gs.archived = 0)
GROUP BY h.sid
ORDER BY hop ASC, score DESC, gs.updated_at DESC, h.sid ASC
LIMIT :max_nodes;
```

### 7.3 Conch 只读同步方案（整表快照 Diff + 发起会话工具归因）
- **为何改用整表快照 Diff**：实测 Conch 表规模很小（几十到几百行），且 `relay_notification.failed`（attempts<3 会重试）、`relay_message.sent`（后续补 `acked_at`）与 `unknown` 都不是终态；整表白名单快照 diff 仅耗时数毫秒，同时天然规避时钟回拨、无索引列扫描，并能检测源记录被 `notification_cleanup` 清理后标记 `source_gone = 1`。
- **触发时机**：`relay_bridge_event.seq` 前进、`-wal` 文件 mtime 变化（防抖 2s）或 60s 低频兜底；只读连接遵循 `mode=ro` + `busy_timeout = 5000` + **禁 `immutable=1`** + 短事务立刻释放。
- **版本门禁**：由死卡 `user_version == 13` 放宽为 **`user_version >= 13` + 必需列检查 + 已知破坏性版本清单**；若降级，在设置页明示原因，不静默黑盒。
- **纳入白名单的表与字段（严禁读取 `relay_message.content` 与 `relay_bridge_event.body`）**：
  - `relay_bridge(id, agent, external_session_id, dsh_session_id, muted)` → 时态 `conch_route` 边；
  - `relay_subscription(id, agent, external_session_id, dsh_session_id, type, status, end_reason, topic, external_session_title, external_cwd, updated_at, created_at)` → 补齐外部可读标题与目录；
  - `relay_bridge_batch(id, bridge_id, dsh_session_id, state, created_at)` → 历史投递归属证据；
  - `relay_notification` / `relay_message`（不含 `content`）/ `relay_targeted_notification` / `relay_bridge_event`（含 `subscription_id`、`seq`，不含 `body`）；
  - 可选评估 v13 的 `relay_team_run / task / dependency / result` 作为多 Agent 任务依赖链来源。

---

## 8. 后续版本扩展：纯图 `GraphStore` SPI（Cordis Provider）

> [!NOTE]
> v1 仅内置单文件 SQLite。后续版本通过标准 Cordis Provider 机制开放自定义图数据库（Kuzu / Neo4j / 团队图谱服务）接入，主插件业务层与 UI 零改动。

### 8.1 完整 `GraphStore` 抽象接口

```typescript
export interface GraphStoreProvider {
  readonly apiVersion: 1;
  readonly backendId: string; // 'sqlite' | 'kuzu' | 'neo4j' | 'custom-*'
  readonly displayName: string;
  readonly capabilities: { maxHops: number; atomicBatch: boolean; vectorSearch: boolean };
  createStore(ctx: PluginContext, options: Record<string, unknown>): Promise<GraphStore>;
}

export interface SubgraphQuery {
  seedSessionIds: string[];
  workspaceId: string;
  maxHops: 1 | 2;
  includeArchived: boolean;
  crossWorkspace: boolean;
  allowedRelations?: string[];
  allowedEntityKinds?: string[];
  agentFilter?: string;
  hubPolicy: { maxRatio: number; minSupport: number; minWorkspaceSessions: number; entityFanoutLimit: number; conchFanoutLimit: number };
  limit: number;
  cursor?: string;
  includeReasons: boolean;
}

export interface SubgraphResult {
  nodes: Array<{ sessionId: string; hop: number; score: number; updatedAt: number; reasons: GraphReason[] }>;
  entities: EntitySummary[];
  edges: GraphEdge[];
  truncated: boolean;
  nextCursor?: string;
}

export interface GraphStore {
  readonly schemaVersion: number;
  init(): Promise<void>;
  healthCheck(): Promise<{ ok: boolean; latencyMs: number; detail?: string }>;

  // 原子批量写与按来源安全替换（不误删 manual 与谱系边）
  applyMutations(batch: GraphMutationBatch, opts?: { idempotencyKey?: string }): Promise<void>;
  upsertSessions(sessions: SessionTopologyNode[]): Promise<void>;
  replaceSessionEdges(sessionId: string, provenance: Provenance, edges: GraphEdge[]): Promise<void>;

  // 人工整理与负反馈（对应 user_curation_log 重放）
  mergeEntities(sourceId: string, targetId: string): Promise<void>;
  unmergeEntity(entityId: string): Promise<void>;
  suppressEdge(edgeKey: EdgeKey): Promise<void>;
  muteEntity(entityId: string, muted: boolean): Promise<void>;

  // 纯图读取
  resolveAlias(scopeKey: string, kindFamily: 'identifier' | 'natural', aliasNorm: string): Promise<string | null>;
  getSessionEntities(sessionIds: string[]): Promise<Record<string, EntityWithRank[]>>;
  listWorkspaceTopEntities(workspaceId: string | null, limit: number): Promise<EntitySummary[]>;
  querySubgraph(query: SubgraphQuery): Promise<SubgraphResult>;

  // 带校验和的快照迁移
  exportSnapshot(): AsyncIterable<GraphSnapshotChunk>;
  importSnapshot(stream: AsyncIterable<GraphSnapshotChunk>): Promise<void>;
  close(): Promise<void>;
}
```

### 8.2 接入、迁移与一致性规则
1. **Cordis Provider 注册**：自定义后端作为独立 DSH 插件发布，调用 `ctx.provide('sessionGraphStoreProvider', provider)`，凭据统一走 `ctx.credentials`（`CredentialRef`），禁止 `modulePath` 动态 import。
2. **严禁静默离线双写**：远端后端不可用时显式降级为图谱离线提示，不自动写回 SQLite 造成分叉。
3. **平滑迁移与影子校验**：后端切换流程 = 重新派生 + 回放 `user_curation_log` + 重置同步水位；Conformance Tests 附带黄金数据集，支持**影子模式（Shadow Read）**对比 SQLite 与新后端的查询结果集一致性后再正式切流。

---

## 9. 分期里程碑（含 M0 增补实机验证）

| 阶段 | 目标与交付 | 核心验收点 |
| :--- | :--- | :--- |
| **M0 · 半天实机验证（Spike）** | ① 最小 bundle 验证 `input.dock` / `input.left` / `shell.overlay` / `ctx.shortcuts(Mod+Shift+G)`；<br>② 实测 `searchSessions` 搜 2 字中文（「钉钉」）实际召回；<br>③ 核实运行时 `maxReferences` 实际生效值（3 vs 8）及输入框已有 1 mention 再插超限行为；<br>④ 核实发起会话工具事件能否取到 Conch `message_id / request_id`；<br>⑤ 核实 `sessionProjections` 能否由非会话事件驱动及 `sessionReferenceResolver.prepare` 公开性 | 输出 M0 实测记录，锁死 M1~M3 的具体适配分支 |
| **M1 · 纯图底座 + 三路检索 + 悬停/浮窗** | `SqliteGraphStore`（Worker 单写者）+ `user_curation_log` + 原生谱系一等边 + 规则种子/两遍回填 + 三路中文检索 + `row.hover` & `shell.overlay` + 设置页（含 opt-out） | 2 字中文「钉钉」秒级命中；小工作区二跳不误杀；重建缓存后人工整理零丢失；关闭增强零视觉残留 |
| **M2 · 原生 Mention 引用与安全回查** | 浮窗圈选 → 统计输入框已有 mention 剩余额度 + 原生转义 `insertText`；可选 Host 原子草稿摘要注入（与 mention 代码级互斥）；集成 `dsh-tool-session-query` 或静态注册 allowlist 回查工具 | 超限前即拦截不终止 turn；取消浮窗零副作用；跨会话不串草稿；opt-out 会话无法被跨工作区检索或回查 |
| **M3 · Conch 协同层与自定义 L2** | `ConchSnapshotAdapter` 整表快照 diff + 工具事件发起归因 + 时态 `conch_route` + `external_session_title/cwd` 补全 + 项目级自定义 L2（文件/表/文档）规则 | Conch `external_session` 稳定归入第 1 跳；不锁 Conch 库；`Agent 通知` UUID 可读成链 |
| **M4 · 自定义图库 Provider & 上游插槽提案** | 开放 `sessionGraphStoreProvider` SPI + 黄金数据集 Conformance Tests + 影子校验迁移；向上游提交 `viewOptions.item`、行下 Tag 槽及 `relay_message.origin_dsh_session_id` 提案 | 切换后端零业务改动；影子对比一致后无痛切流 |
