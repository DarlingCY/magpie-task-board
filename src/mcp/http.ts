import { isRecord } from "../core/json.ts";
import { createMcpHandler } from "./server.ts";
import type { RpcResponse } from "./protocol.ts";

export interface McpHttpOptions {
  root: () => string | null;
  defaultProject?: string;
}

const MAX_BODY = 2 * 1024 * 1024;

function rpcError(
  id: string | number | null,
  code: number,
  message: string,
): Response {
  return new Response(
    JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }),
    {
      status: 200,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      },
    },
  );
}

/**
 * MCP Streamable HTTP transport: one JSON-RPC message per POST, answered with
 * JSON. Notifications are acknowledged with 202; no SSE stream is offered.
 * The board service already listens on loopback, so this shares its port.
 */
export function createMcpHttpHandler(options: McpHttpOptions) {
  let cache: {
    root: string;
    handle: (message: unknown) => Promise<RpcResponse | null>;
  } | null = null;

  const handlerFor = (root: string) => {
    if (!cache || cache.root !== root) {
      cache = {
        root,
        handle: createMcpHandler({
          root,
          defaultProject: options.defaultProject,
        }),
      };
    }
    return cache.handle;
  };

  return async (request: Request): Promise<Response> => {
    if (request.method !== "POST") {
      return new Response("Method not allowed", {
        status: 405,
        headers: { allow: "POST" },
      });
    }
    const body = await request.text();
    if (body.length > MAX_BODY) {
      return rpcError(null, -32600, "Request body is too large.");
    }
    let message: unknown;
    try {
      message = JSON.parse(body);
    } catch {
      return rpcError(null, -32700, "Parse error.");
    }

    const batch = Array.isArray(message);
    const messages: unknown[] = Array.isArray(message)
      ? message
      : [message];
    const callsTools = messages.some(
      (item) => isRecord(item) && item.method === "tools/call",
    );
    const root = options.root();
    if (callsTools && !root) {
      return rpcError(null, -32000, "请先选择工作区。");
    }

    const handle = handlerFor(root ?? process.cwd());
    const responses: RpcResponse[] = [];
    for (const item of messages) {
      const response = await handle(item);
      if (response) responses.push(response);
    }
    if (responses.length === 0) {
      return new Response(null, {
        status: 202,
        headers: { "cache-control": "no-store" },
      });
    }
    return new Response(
      JSON.stringify(batch ? responses : responses[0]),
      {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        },
      },
    );
  };
}
