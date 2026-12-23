import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SqliteGraphStore } from "../lib/store/sqlite-store.js";
import { ConchSnapshotAdapter } from "../lib/indexer/conch-adapter.js";

function createMockConchDb(dbPath, userVersion = 13) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA user_version = ${userVersion};
    CREATE TABLE relay_bridge (
      id TEXT PRIMARY KEY, agent TEXT, external_session_id TEXT, dsh_session_id TEXT, muted INTEGER
    );
    CREATE TABLE relay_subscription (
      id TEXT PRIMARY KEY, agent TEXT, external_session_id TEXT, external_session_title TEXT,
      external_cwd TEXT, dsh_session_id TEXT, status TEXT, topic TEXT, updated_at INTEGER
    );
    CREATE TABLE relay_bridge_batch (
      id TEXT PRIMARY KEY, bridge_id TEXT, dsh_session_id TEXT, state TEXT, created_at INTEGER
    );
    CREATE TABLE relay_targeted_notification (
      request_id TEXT PRIMARY KEY, agent TEXT, external_session_id TEXT, dsh_session_id TEXT, state TEXT, created_at INTEGER
    );
    CREATE TABLE relay_bridge_event (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, bridge_id TEXT, kind TEXT, body TEXT, created_at INTEGER
    );
  `);
  return db;
}

describe("ConchSnapshotAdapter whole-table diff & temporal route tombstones", () => {
  it("syncs external_session_title, marks rebound routes as source_gone with valid_to, and gates old schema versions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "weave-conch-"));
    try {
      const conchPath = join(dir, "agent-relay.sqlite");
      writeFileSync(
        join(dir, "agent-aliases.json"),
        JSON.stringify({
          format: 1,
          agents: {
            claude: { display_name: "Claude", aliases: [] },
            agy: { display_name: "哈基米", aliases: [] },
          },
        }),
      );
      const mock = createMockConchDb(conchPath, 13);
      mock
        .prepare("INSERT INTO relay_bridge VALUES ('b1', 'claude', 'ext-uuid-1', 'dsh-s1', 0)")
        .run();
      mock
        .prepare("INSERT INTO relay_bridge VALUES ('b2', 'claude', '9906506d-412f-4223-8e8b-466da189dcda', 'dsh-s2', 0)")
        .run();
      mock
        .prepare(
          "INSERT INTO relay_subscription VALUES ('sub1', 'claude', 'ext-uuid-1', 'liveId 补丁单测', '/repo/mem-poc', 'dsh-s1', 'active', '修 liveId', 1000)",
        )
        .run();
      mock
        .prepare("INSERT INTO relay_bridge_batch VALUES ('batch1', 'b1', 'dsh-s1', 'delivered', 1005)")
        .run();
      mock.close();

      const store = new SqliteGraphStore(":memory:");
      await store.init();
      await store.upsertSessions([
        { sessionId: "dsh-s1", workspaceId: "demo-ws", updatedAt: 1000 },
        { sessionId: "dsh-s2", workspaceId: "demo-ws", updatedAt: 2000 },
      ]);
      store.upsertSessionSummary({
        sessionId: "dsh-s2",
        workspaceId: "demo-ws",
        title: "Claude-架构评审-通知",
        summary: "架构评审",
        decision: "",
        updatedAt: 2000,
      });

      const adapter = new ConchSnapshotAdapter(conchPath, store);
      const r1 = await adapter.syncOnce();
      assert.equal(r1.ok, true);
      assert.equal(r1.syncedEntities, 2);
      assert.ok(r1.syncedEdges >= 3);
      const agents = store.listAgents();
      assert.equal(agents[0]?.displayName, "Claude");
      const s2Ents = await store.getSessionEntities(["dsh-s2"]);
      assert.equal(
        s2Ents["dsh-s2"]?.[0]?.canonicalName,
        "架构评审",
        "must infer real Claude external session title from linked DSH notification title when subscription is absent",
      );

      // 模拟 bridge 改绑到 dsh-s2：旧 dsh-s1 路由边应被打上 valid_to 与 source_gone=1
      const mock2 = new DatabaseSync(conchPath);
      mock2.prepare("UPDATE relay_bridge SET dsh_session_id = 'dsh-s2' WHERE id = 'b1'").run();
      mock2.close();

      const r2 = await adapter.syncOnce();
      assert.equal(r2.ok, true);
      assert.equal(r2.markedSourceGone, 1);

      // 模拟版本过旧（user_version=10）触发门禁优雅降级
      const oldPath = join(dir, "old.sqlite");
      createMockConchDb(oldPath, 10).close();
      const badAdapter = new ConchSnapshotAdapter(oldPath, store);
      const r3 = await badAdapter.syncOnce();
      assert.equal(r3.ok, false);
      assert.ok(r3.detail.includes("user_version=10"));

      await store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
