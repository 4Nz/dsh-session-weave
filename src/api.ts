import { WEAVE_ENDPOINTS, type WeaveEndpoint, type WeaveResult } from "./services/weave-service.js";

export interface WeaveDispatcherLike {
  call(endpoint: WeaveEndpoint, payload: unknown): Promise<WeaveResult>;
}

export interface DshConnectionLike {
  fetch: {
    register(route: {
      path: string;
      methods: string[];
      requestBody: "buffered";
      fetch(request: Request): Promise<Response>;
    }): () => void;
  };
}

function registerJsonRpcRoute(
  connection: DshConnectionLike,
  method: string,
  handler: (payload: unknown) => Promise<WeaveResult>,
): () => void {
  return connection.fetch.register({
    path: `/api/${method}`,
    methods: ["POST"],
    requestBody: "buffered",
    async fetch(request) {
      const mediaType = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
      if (mediaType !== "application/json") {
        return new Response("需要 application/json", { status: 415 });
      }
      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return new Response("JSON 无效", { status: 400 });
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return new Response("RPC envelope 无效", { status: 400 });
      }
      const env = body as Record<string, unknown>;
      if (
        env.type !== "client-request" ||
        typeof env.rpcId !== "string" ||
        !env.rpcId ||
        env.method !== method ||
        !("payload" in env)
      ) {
        return new Response("RPC envelope 无效", { status: 400 });
      }
      let result: WeaveResult;
      try {
        result = await handler(env.payload);
      } catch (error) {
        result = {
          ok: false,
          error: {
            code: "INTERNAL_ERROR",
            message: error instanceof Error ? error.message : String(error),
          },
        };
      }
      return Response.json({
        type: "server-response",
        rpcId: env.rpcId,
        result,
      });
    },
  });
}

/**
 * 复用 DSH connection.fetch 认证桥接层注册只读/整理 RPC，严禁绕过宿主认证边界
 */
export function registerWeaveApi(
  connection: DshConnectionLike,
  service: WeaveDispatcherLike,
  extraHandlers?: Record<string, (payload: unknown) => Promise<WeaveResult>>,
): () => void {
  const disposers: Array<() => void> = [];
  try {
    for (const endpoint of WEAVE_ENDPOINTS) {
      const method = `session-weave/${endpoint}`;
      disposers.push(
        registerJsonRpcRoute(connection, method, (payload) => service.call(endpoint, payload)),
      );
    }
    if (extraHandlers) {
      for (const [endpoint, handler] of Object.entries(extraHandlers)) {
        disposers.push(
          registerJsonRpcRoute(connection, `session-weave/${endpoint}`, handler),
        );
      }
    }
  } catch (error) {
    for (const dispose of disposers.reverse()) dispose();
    throw error;
  }

  return () => {
    for (const dispose of disposers.reverse()) dispose();
  };
}
