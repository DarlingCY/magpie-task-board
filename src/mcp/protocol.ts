import packageJson from "../../package.json";
import { isRecord } from "../core/json.ts";
import type { ToolDefinition } from "./tools.ts";

export const SERVER_NAME = "magpie-task-board";
export const SERVER_VERSION: string = packageJson.version;
export const LATEST_PROTOCOL_VERSION = "2025-06-18";
const SUPPORTED_PROTOCOL_VERSIONS = [
  LATEST_PROTOCOL_VERSION,
  "2025-03-26",
  "2024-11-05",
];

export interface RpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface RpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: RpcError;
}

class RpcErrorException extends Error {
  readonly code: number;
  readonly data: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

function errorResponse(id: string | number | null, error: RpcError): RpcResponse {
  return { jsonrpc: "2.0", id, error };
}

function toolResult(result: unknown): Record<string, unknown> {
  const text =
    typeof result === "string" ? result : JSON.stringify(result, null, 2);
  return {
    content: [{ type: "text", text }],
  };
}

/**
 * Minimal, dependency-free MCP server core (JSON-RPC 2.0 over stdio).
 * It advertises only tools; board access is delegated to the shared service.
 */
export class McpProtocol {
  readonly #tools: Map<string, ToolDefinition>;

  constructor(tools: ToolDefinition[]) {
    this.#tools = new Map(tools.map((tool) => [tool.name, tool]));
  }

  async handle(message: unknown): Promise<RpcResponse | null> {
    if (!isRecord(message) || message.jsonrpc !== "2.0") {
      return errorResponse(null, {
        code: -32600,
        message: "Invalid JSON-RPC request.",
      });
    }

    const id =
      typeof message.id === "string" || typeof message.id === "number"
        ? message.id
        : null;
    const isNotification = !("id" in message);
    const method = message.method;

    if (typeof method !== "string") {
      return isNotification
        ? null
        : errorResponse(id, { code: -32600, message: "Missing method." });
    }

    if (method.startsWith("notifications/") || isNotification) return null;

    try {
      const result = await this.#dispatch(
        method,
        isRecord(message.params) ? message.params : {},
      );
      return { jsonrpc: "2.0", id, result };
    } catch (error) {
      if (error instanceof RpcErrorException) {
        return errorResponse(id, {
          code: error.code,
          message: error.message,
          data: error.data,
        });
      }
      return errorResponse(id, {
        code: -32603,
        message: error instanceof Error ? error.message : "Internal error.",
      });
    }
  }

  async #dispatch(
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    switch (method) {
      case "initialize": {
        const requested =
          typeof params.protocolVersion === "string" ? params.protocolVersion : "";
        return {
          protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
            ? requested
            : LATEST_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: {
            name: SERVER_NAME,
            title: "Magpie Task Board",
            version: SERVER_VERSION,
          },
          instructions:
            "Task boards live in TaskBoard.md files. Columns: `confirm` (待确认) is a gate for a human decision — only move a task there when you are blocked on a concrete question for the human, and pass `question`; never park finished work there. There is no Done column: when work is delivered, add a completion comment and delete the task with delete_task. `todo` is queued work, `in-progress` is work in flight. Call list_projects, then create_task, update_task, move_task, add_comment or delete_task. Pass `project` to work on a project other than the server default.",
        };
      }
      case "ping":
        return {};
      case "tools/list":
        return {
          tools: [...this.#tools.values()].map(
            ({ handler: _handler, ...definition }) => definition,
          ),
        };
      case "tools/call":
        return this.#callTool(params);
      default:
        throw new RpcErrorException(-32601, `Method not found: ${method}`);
    }
  }

  async #callTool(params: Record<string, unknown>): Promise<unknown> {
    const name = params.name;
    if (typeof name !== "string") {
      throw new RpcErrorException(-32602, "tools/call requires a tool name.");
    }
    const tool = this.#tools.get(name);
    if (!tool) {
      throw new RpcErrorException(-32602, `Unknown tool: ${name}`);
    }
    const args = isRecord(params.arguments) ? params.arguments : {};
    try {
      return toolResult(await tool.handler(args));
    } catch (error) {
      return {
        content: [
          {
            type: "text",
            text: error instanceof Error ? error.message : "Tool call failed.",
          },
        ],
        isError: true,
      };
    }
  }
}
