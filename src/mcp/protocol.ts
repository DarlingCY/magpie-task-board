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
            "Task boards live in TaskBoard.md files. Statuses: `todo` (待办, queued), `in-progress` (进行中, work in flight), `confirm` (待确认, a gate for a human decision — never a done state). You never set a status directly: express intent and the server performs the transition. start_task: todo -> in-progress, an in-progress task is returned unchanged, and it rejects a task in confirm. request_confirmation: todo/in-progress -> confirm; `question` is required and is recorded as a comment — put the concrete question or options the user must answer, and use it only when blocked on that decision. confirm_task: confirm -> todo, only with `userConfirmed: true` after the user actually answered the pending question; the optional comment records their answer. complete_task: in-progress -> the task is deleted (there is no Done column and completed work is not kept); it rejects a todo task (start it first) and a task in confirm (confirm_task first). A task in confirm is NOT locked: read it with get_board, comment on it with add_comment, and edit its fields with update_task; it leaves confirm only through confirm_task. Call list_projects, then create_task, update_task, add_comment, delete_task, start_task, request_confirmation, confirm_task or complete_task. Comments are append-only for you: the user removes them on the board. Pass `project` to work on a project other than the server default.",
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
