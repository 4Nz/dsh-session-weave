import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteGraphStore } from "../lib/store/sqlite-store.js";
import { DshSessionIndexer } from "../lib/indexer/session-sync.js";
import { WeaveSettingsStore } from "../lib/services/settings-store.js";

describe("DshSessionIndexer live backfill, lineage, fork-seq, Conch tool relay, and opt-out", () => {
  it("indexes native lineage without same_cwd, skips parent fork prefix, extracts Conch tool relay, and reconciles deleted/archived", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sw-sync-"));
    try {
      const store = new SqliteGraphStore(join(dir, "graph.db"));
      await store.init();
      const settingsStore = new WeaveSettingsStore(join(dir, "settings.json"), {
        enableL2Identifiers: true,
        optOutWorkspaces: ["ws-secret"],
      });

      let liveSessions = [
        {
          header: { id: "root-1", workspaceId: "mem-poc", cwd: "/repo/mem-poc", origin: "root" },
          updatedAt: 5000,
        },
        {
          header: {
            id: "fork-1",
            workspaceId: "mem-poc",
            cwd: "/repo/mem-poc",
            origin: "fork",
            parentSession: "root-1",
            forkSeq: 2,
          },
          updatedAt: 5100,
        },
        {
          header: {
            id: "sub-1",
            workspaceId: "mem-poc",
            cwd: "/repo/mem-poc",
            origin: "subagent",
            parentSession: "root-1",
          },
          updatedAt: 5200,
        },
        {
          header: { id: "sec-1", workspaceId: "ws-secret", cwd: "/repo/secret", origin: "root" },
          updatedAt: 5300,
        },
      ];

      const eventsBySession = {
        "root-1": [
          { seq: 1, type: "user/message", data: { text: "排查缓存服务 traceId 缺失" } },
          {
            seq: 2,
            type: "tool/call",
            data: {
              toolName: "agent_relay_send",
              arguments: { agent: "claude", external_session_id: "claude-ext-99", path: "src/pipeline_summary.py" },
              result: { message_id: "msg-777", request_id: "req-888" },
            },
          },
        ],
        "fork-1": [
          // seq <= forkSeq(2) 必须跳过，避免重复计数父会话实体
          { seq: 1, type: "user/message", data: { text: "父会话前缀 缓存服务 traceId" } },
          { seq: 3, type: "user/message", data: { text: "验证 协作文档 导出逻辑" } },
        ],
      };

      const titles = {
        "root-1": "排查缓存服务 traceId",
        "fork-1": "验证协作文档导出",
        "sub-1": "子代理检查",
        "sec-1": "绝密薪资方案",
      };

      const archived = ["sub-1"];

      const indexer = new DshSessionIndexer({
        store,
        settingsStore,
        sessionQuery: {
          async listSessions() {
            return liveSessions;
          },
          async readTitleSnapshots(ids) {
            return ids.map((id) => ({
              sessionId: id,
              status: "fulfilled",
              value: { title: { title: titles[id] } },
            }));
          },
          async readSession(id) {
            return { events: eventsBySession[id] ?? [] };
          },
        },
        workspaceRegistry: {
          get archivedSessionIds() {
            return archived;
          },
        },
      });

      const res1 = await indexer.syncAllSessions();
      assert.equal(res1.ok, true);
      assert.equal(res1.indexed, 3);
      assert.equal(res1.skippedOptOut, 1);

      // 敏感工作区绝不落摘要
      assert.deepEqual(store.getSessionSummaries(["sec-1"]), {});

      // 原生谱系边命中第 1 跳（包含 fork-1；sub-1 已归档默认排除，开 includeArchived 可见）
      const subDefault = await store.querySubgraph({
        seedSessionIds: ["root-1"],
        workspaceId: "mem-poc",
        maxHops: 1,
      });
      assert.ok(subDefault.nodes.some((n) => n.sessionId === "fork-1" && n.hop === 1));
      assert.ok(!subDefault.nodes.some((n) => n.sessionId === "sub-1"));

      const subWithArch = await store.querySubgraph({
        seedSessionIds: ["root-1"],
        workspaceId: "mem-poc",
        maxHops: 1,
        includeArchived: true,
      });
      assert.ok(subWithArch.nodes.some((n) => n.sessionId === "sub-1" && n.hop === 1));

      // Conch 工具调用从发起会话日志直接生成 external_session 实体（confidence=1.0）
      const rootEnts = await store.getSessionEntities(["root-1"]);
      assert.ok(
        rootEnts["root-1"].some((e) => e.kind === "external_session" && e.metadata?.agent === "claude"),
        "must extract Conch external_session from tool event",
      );

      // 删除 fork-1 后再次对账，确保派生摘要清除且不复活
      liveSessions = liveSessions.filter((s) => s.header.id !== "fork-1");
      const res2 = await indexer.syncAllSessions();
      assert.equal(res2.markedDeleted, 1);
      assert.deepEqual(store.getSessionSummaries(["fork-1"]), {});

      // 验证 settings.json 落盘与持久化重读
      settingsStore.update({ customKeywords: ["构建流水线", "缓存服务"] });
      const reloaded = new WeaveSettingsStore(join(dir, "settings.json"));
      assert.deepEqual(reloaded.get().customKeywords, ["构建流水线", "缓存服务"]);

      indexer.dispose();
      await store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
