import { isRecord } from "../core/json.ts";
import { TaskBoardService } from "../core/service.ts";
import { createTools } from "./tools.ts";
import { McpProtocol, type RpcResponse } from "./protocol.ts";

export interface McpServerOptions {
  root: string;
  defaultProject?: string;
}

export function createMcpHandler(options: McpServerOptions) {
  const service = new TaskBoardService({
    root: options.root,
    defaultProject: options.defaultProject,
  });
  const protocol = new McpProtocol(createTools(service));
  return (message: unknown): Promise<RpcResponse | null> =>
    protocol.handle(message);
}

interface McpIo {
  input: NodeJS.ReadableStream;
  output: { write(chunk: string): unknown };
}

/**
 * Runs newline-delimited JSON-RPC on stdin/stdout until stdin closes.
 * Nothing except protocol messages is written to stdout.
 */
export async function runMcpServer(
  options: McpServerOptions,
  io: McpIo = { input: process.stdin, output: process.stdout },
): Promise<void> {
  const handle = createMcpHandler(options);
  const finished = Promise.withResolvers<void>();
  const send = (message: RpcResponse) => {
    io.output.write(`${JSON.stringify(message)}\n`);
  };

  let buffer = "";
  let queue: Promise<void> = Promise.resolve();

  const processLine = (line: string) => {
    queue = queue.then(async () => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        send({
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32700,
            message: "Parse error: expected one JSON object per line.",
          },
        });
        return;
      }

      let response: RpcResponse | null;
      try {
        response = await handle(parsed);
      } catch (error) {
        const id =
          isRecord(parsed) &&
          (typeof parsed.id === "string" || typeof parsed.id === "number")
            ? parsed.id
            : null;
        response = {
          jsonrpc: "2.0",
          id,
          error: {
            code: -32603,
            message: error instanceof Error ? error.message : "Internal error.",
          },
        };
      }
      if (response) send(response);
    });
  };

  io.input.setEncoding("utf8");
  io.input.on("data", (chunk: string) => {
    buffer += chunk;
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line) processLine(line);
      newline = buffer.indexOf("\n");
    }
  });
  io.input.on("end", () => finished.resolve());
  io.input.on("error", (error: Error) => finished.reject(error));

  io.input.resume();
  await finished.promise;
  const trailing = buffer.trim();
  if (trailing) processLine(trailing);
  await queue;
}
