import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { SqliteGraphStore } from "../lib/store/sqlite-store.js";
import { WeaveSettingsStore } from "../lib/services/settings-store.js";
import { createWeaveMcpServer } from "../lib/mcp/server.js";

function jsonRpc(id, method, params) {
  return { jsonrpc: "2.0", id, method, params };
}

// MCP streamable HTTP responds as SSE ("event: message\ndata: {...}") when the
// client accepts both JSON and event-stream; extract the JSON payload.
async function readMcpJson(res) {
  const text = await res.text();
  const data = text
    .split("\n")
    .filter((l) => l.startsWith("data:"))
    .map((l) => l.slice(5).trim())
    .join("");
  return data ? JSON.parse(data) : JSON.parse(text);
}

describe("MCP streamable-HTTP server", () => {
  it("serves initialize, tools/list, and tools/call", async () => {
    const store = new SqliteGraphStore(":memory:");
    await store.init();
    const now = Date.now();
    await store.upsertSessions([{ sessionId: "m1", workspaceId: "mem-poc", updatedAt: now }]);
    store.upsertSessionSummary({
      sessionId: "m1",
      workspaceId: "mem-poc",
      title: "查看协作文档链接内容",
      summary: "拉取环境变量与路由规则",
      decision: "",
      tagsText: "协作文档",
      updatedAt: now,
    });

    const mcp = createWeaveMcpServer(
      { store, settingsStore: new WeaveSettingsStore(null) },
      { host: "127.0.0.1", port: 0 },
    );
    const { port } = await mcp.start();
    const base = `http://127.0.0.1:${port}/mcp`;
    const accept = "application/json, text/event-stream";
    const headers = { "Content-Type": "application/json", Accept: accept };

    // initialize
    const initRes = await fetch(base, {
      method: "POST",
      headers,
      body: JSON.stringify(
        jsonRpc(1, "initialize", {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "test", version: "0.0.0" },
        }),
      ),
    });
    assert.equal(initRes.status, 200, "initialize should return 200");
    const sessionId = initRes.headers.get("mcp-session-id");
    assert.ok(sessionId, "initialize should return an Mcp-Session-Id header");
    const initBody = await readMcpJson(initRes);
    assert.equal(initBody.result.serverInfo.name, "dsh-session-weave");

    const sessionHeaders = { ...headers, "Mcp-Session-Id": sessionId };

    // tools/list
    const listRes = await fetch(base, {
      method: "POST",
      headers: sessionHeaders,
      body: JSON.stringify(jsonRpc(2, "tools/list", {})),
    });
    const listBody = await readMcpJson(listRes);
    const names = listBody.result.tools.map((t) => t.name);
    assert.ok(names.includes("search_weave_sessions"));
    assert.ok(names.includes("get_weave_relations"));
    assert.ok(names.includes("read_weave_session"));

    // tools/call search
    const callRes = await fetch(base, {
      method: "POST",
      headers: sessionHeaders,
      body: JSON.stringify(
        jsonRpc(3, "tools/call", {
          name: "search_weave_sessions",
          arguments: { query: "协作" },
        }),
      ),
    });
    const callBody = await readMcpJson(callRes);
    assert.ok(!callBody.result.isError, "tool call should not error");
    const text = callBody.result.content[0].text;
    const parsed = JSON.parse(text);
    assert.equal(parsed.ok, true);
    assert.ok(parsed.hits.length >= 1);

    await mcp.close();
    await store.close();
  });
});
