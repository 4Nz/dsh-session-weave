import { randomUUID } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { DshSessionQueryLike } from "../indexer/session-sync.js";
import {
  getWeaveRelations,
  searchWeaveSessions,
  type WeaveAgentToolDeps,
} from "../services/agent-tools.js";
import { readReferencedSessionTranscript } from "../services/reference-context.js";
import type { WeaveSettingsStore } from "../services/settings-store.js";
import { PLUGIN_VERSION } from "../version.js";

/**
 * 可选暴露给其它 Agent（Claude Code / Codex / Antigravity / Hermes / 豆包 等）的 MCP 服务：
 * - 通过 Streamable HTTP 在 127.0.0.1 监听，`config.enableMcp` 为 true 时才启动；
 * - 延迟加载 @modelcontextprotocol/sdk 与 zod，未开启 MCP 时零额外依赖开销；
 * - 只暴露只读查询工具（检索 / 关系 / 原文），与 DSH 原生工具共用同一套核心逻辑与 opt-out 约束。
 */

export interface WeaveMcpDeps extends WeaveAgentToolDeps {
  settingsStore: WeaveSettingsStore;
  sessionQuery?: DshSessionQueryLike;
}

export interface WeaveMcpServerOptions {
  host?: string;
  port?: number;
}

export interface WeaveMcpRuntime {
  start(): Promise<{ host: string; port: number }>;
  close(): Promise<void>;
}

const TEXT_CONTENT = (text: string) => ({ content: [{ type: "text" as const, text }] });

export function createWeaveMcpServer(
  deps: WeaveMcpDeps,
  opts: WeaveMcpServerOptions = {},
): WeaveMcpRuntime {
  const host = opts.host ?? "127.0.0.1";
  const port = opts.port ?? 16800;

  let mcp: { close(): Promise<void> } | null = null;
  let httpServer: ReturnType<typeof createHttpServer> | null = null;

  return {
    async start() {
      const [{ McpServer }, { StreamableHTTPServerTransport }, { z }] = await Promise.all([
        import("@modelcontextprotocol/sdk/server/mcp.js"),
        import("@modelcontextprotocol/sdk/server/streamableHttp.js"),
        import("zod"),
      ]);

      const server = new McpServer({
        name: "dsh-session-weave",
        version: PLUGIN_VERSION,
      });

      server.registerTool(
        "search_weave_sessions",
        {
          description:
            "Search past DSH sessions by CJK / entity hybrid search and return a bounded list of matches.",
          inputSchema: {
            query: z.string().describe("Search phrase; 2-char CJK uses substring, 3+ char uses trigram."),
            workspaceId: z.string().optional().describe("Optional workspace to limit search to."),
            limit: z.number().int().min(1).max(10).optional().describe("Max hits (default 5)."),
            sinceDays: z.number().int().min(0).optional().describe("Only sessions updated within N days."),
          },
        },
        async (args) => {
          const result = await searchWeaveSessions(deps, args);
          return TEXT_CONTENT(JSON.stringify(result));
        },
      );

      server.registerTool(
        "get_weave_relations",
        {
          description:
            "Return sessions related to a seed session through lineage, shared entities, or Conch relay.",
          inputSchema: {
            sessionId: z.string().describe("Seed session id."),
            maxHops: z.union([z.literal(1), z.literal(2)]).optional().describe("Traversal depth (default 1)."),
            limit: z.number().int().min(1).max(20).optional().describe("Max related sessions (default 10)."),
          },
        },
        async (args) => {
          const result = await getWeaveRelations(deps, {
            sessionId: args.sessionId,
            maxHops: args.maxHops ?? 1,
            limit: args.limit,
          });
          return TEXT_CONTENT(JSON.stringify(result));
        },
      );

      server.registerTool(
        "read_weave_session",
        {
          description:
            "Read verbatim user/assistant turns from a referenced DSH session on demand. Read-only and bounded.",
          inputSchema: {
            sessionId: z.string().describe("Target DSH sessionId."),
            recentTurns: z.number().int().min(1).max(20).optional().describe("Turns to return (default 6)."),
            query: z.string().optional().describe("Optional keyword to filter turns."),
            maxChars: z.number().int().min(1000).max(32000).optional().describe("Max char budget (default 12000)."),
          },
        },
        async (args) => {
          const result = await readReferencedSessionTranscript({
            store: deps.store,
            settingsStore: deps.settingsStore,
            sessionQuery: deps.sessionQuery,
            sessionId: args.sessionId,
            recentTurns: args.recentTurns,
            query: args.query,
            maxChars: args.maxChars,
          });
          return TEXT_CONTENT(JSON.stringify(result));
        },
      );

      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
      });

      const requestListener = (req: IncomingMessage, res: ServerResponse): void => {
        void transport.handleRequest(req, res).catch((err) => {
          if (res.headersSent) {
            res.end();
            return;
          }
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
              id: null,
            }),
          );
        });
      };

      mcp = server;
      await server.connect(transport);
      httpServer = createHttpServer(requestListener);
      await new Promise<void>((resolve, reject) => {
        httpServer!.once("error", reject);
        httpServer!.listen(port, host, () => resolve());
      });
      const address = httpServer.address();
      const boundPort = typeof address === "object" && address ? address.port : port;
      return { host, port: boundPort };
    },
    async close() {
      if (mcp) {
        try {
          await mcp.close();
        } catch {
          // Ignore transport teardown errors
        }
        mcp = null;
      }
      if (httpServer) {
        await new Promise<void>((resolve) => {
          httpServer!.close(() => resolve());
        });
        httpServer = null;
      }
    },
  };
}
