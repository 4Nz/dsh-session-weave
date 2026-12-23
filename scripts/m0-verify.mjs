import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { SqliteGraphStore } from "../lib/store/sqlite-store.js";
import { runGraphStoreConformanceSuite } from "../lib/store/conformance.js";
import { ConchSnapshotAdapter } from "../lib/indexer/conch-adapter.js";
import { hybridSearchSessions } from "../lib/indexer/search.js";
import { planMentionInsertion } from "../lib/services/mention.js";

/**
 * M0/M1 实机只读验证脚本（全只读，绝不修改本机 DSH 或 Conch 数据）：
 * 1) GraphStore SPI 黄金数据集一致性验证
 * 2) 私有小语料 2 字中文（「钉钉」）与 >=3 字中文（「课堂整理」）检索命中
 * 3) 原生 mention 配额计入输入框已有 mention + 括号标题安全转义
 * 4) 只读扫描本机 ~/.dsh/agent-relay/agent-relay.sqlite 实测 Conch 整表快照 diff 耗时与 Agent 发现
 */
const conf = await runGraphStoreConformanceSuite(async () => new SqliteGraphStore(":memory:"));
const confFailed = conf.filter((c) => !c.passed);
console.log(
  `[M0-0 SPI Conformance] ${conf.length - confFailed.length}/${conf.length} passed`,
  confFailed.length ? confFailed : "",
);
if (confFailed.length > 0) process.exit(1);

const store = new SqliteGraphStore(":memory:");
await store.init();

// 1. 中文 2 字与 >=3 字检索实测
await store.upsertSessions([
  { sessionId: "m1", workspaceId: "mem-poc", updatedAt: Date.now() },
  { sessionId: "m2", workspaceId: "mem-poc", updatedAt: Date.now() - 1000 },
]);
store.upsertSessionSummary({
  sessionId: "m1",
  workspaceId: "demo-ws",
  title: "查看协作文档链接内容 (1)",
  summary: "整理 API 路由表与文档规范",
  decision: "测试环境走 staging_ 前缀",
  tagsText: "协作文档 路由配置",
  updatedAt: Date.now(),
});
store.upsertSessionSummary({
  sessionId: "m2",
  workspaceId: "demo-ws",
  title: "构建流水线是否传递 traceId",
  summary: "定位 pipeline_summary.py 漏映射 trace_id -> traceId",
  decision: "补齐 traceId 透传与单测",
  tagsText: "traceId 缓存服务 构建流水线",
  updatedAt: Date.now() - 1000,
});

const q2 = await hybridSearchSessions(store, { query: "协作" });
const q4 = await hybridSearchSessions(store, { query: "构建流水线" });
console.log("[M0-1 CJK Search] '协作' hits:", q2.hits.length, "| '构建流水线' hits:", q4.hits.length);
if (q2.hits.length === 0 || q4.hits.length === 0) process.exit(1);

// 2. 原生 mention 额度 + 括号标题转义实测
const existingInput = "请结合 @[旧会话](dsh-session:bTE) 帮我看看";
const planOk = planMentionInsertion({
  currentInputText: existingInput,
  currentSessionId: "m_cur",
  selected: [
    { sessionId: "m2", label: "查看协作文档链接内容 (1)" },
    { sessionId: "m3", label: "排查缓存服务" },
  ],
  maxReferences: 3,
});
const planExceeded = planMentionInsertion({
  currentInputText: existingInput,
  currentSessionId: "m_cur",
  selected: [
    { sessionId: "m2", label: "A" },
    { sessionId: "m3", label: "B" },
    { sessionId: "m4", label: "C" },
  ],
  maxReferences: 3,
});
console.log(
  "[M0-2 Mention] ok:",
  !planOk.exceeded,
  "| escaped:",
  planOk.formattedText,
  "| overLimitBlocked:",
  planExceeded.exceeded,
);
if (planOk.exceeded || !planExceeded.exceeded) process.exit(1);

// 3. 本机 Conch SQLite 只读整表快照 diff 实测
const conchDb = join(process.env.DSH_HOME || join(homedir(), ".dsh"), "agent-relay", "agent-relay.sqlite");
if (existsSync(conchDb)) {
  const t0 = performance.now();
  const adapter = new ConchSnapshotAdapter(conchDb, store);
  const res = await adapter.syncOnce();
  const cost = Math.round((performance.now() - t0) * 100) / 100;
  const agents = store.listAgents();
  console.log(`[M0-3 Conch Read-Only Diff] ok=${res.ok} (${cost}ms): ${res.detail}`);
  console.log(
    `[M0-3 Agents Discovered]`,
    agents.map((a) => `${a.displayName}(${a.agent}): ext=${a.externalSessionCount}`).join(" | "),
  );
  if (!res.ok) process.exit(1);
} else {
  console.log("[M0-3 Conch Read-Only Diff] skipped (DB not found)");
}

// 4. SHA-256 快照导出导入完整性实测
const signed = await store.exportSignedSnapshot();
const mirror = new SqliteGraphStore(":memory:");
await mirror.init();
await mirror.importSignedSnapshot(signed);
const mStats = mirror.getStats();
console.log(
  `[M0-4 Signed Snapshot] sha256=${signed.checksumSha256.slice(0, 12)}… | mirrored sessions=${mStats.sessions}, ext=${mStats.externalSessions}, edges=${mStats.edges}`,
);
await mirror.close();
await store.close();
