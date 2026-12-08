import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { TaskBoardService } from "../core/service.ts";
import { readNewTaskInput, readTaskPatch } from "../core/inputs.ts";
import { isRecord } from "../core/json.ts";
import {
  BoardError,
  isTaskStatus,
  type TaskStatus,
} from "../core/types.ts";

const SECURITY_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "content-security-policy":
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'",
};

interface Asset {
  body: string;
  type: string;
}

export interface BoardServerOptions {
  root: string;
  port?: number;
  hostname?: string;
  defaultProject?: string;
}

export interface BoardServer {
  url: string;
  port: number;
  stop(): void;
}

export async function startBoardServer(
  options: BoardServerOptions,
): Promise<BoardServer> {
  const assets = await loadAssets();
  const service = new TaskBoardService({
    root: options.root,
    defaultProject: options.defaultProject,
  });
  const handler = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    try {
      if (url.pathname.startsWith("/api/")) {
        return await handleApi(request, url, service);
      }
      return serveAsset(request, url, assets);
    } catch (error) {
      return errorResponse(error);
    }
  };

  const hostname = options.hostname ?? "127.0.0.1";
  const server = createServer((request, response) => {
    void respond(request, response, handler);
  });
  server.on("clientError", (_error, socket) => {
    socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
  });
  const listening = Promise.withResolvers<void>();
  server.once("error", listening.reject);
  server.listen(options.port ?? 0, hostname, () => {
    server.off("error", listening.reject);
    listening.resolve();
  });
  await listening.promise;

  const address = server.address() as AddressInfo | null;
  const port = address && typeof address === "object" ? address.port : 0;
  const browserHost =
    hostname === "0.0.0.0" || hostname === "::" ? "localhost" : hostname;
  return {
    url: `http://${browserHost}:${port}`,
    port,
    stop() {
      server.closeAllConnections();
      server.close();
    },
  };
}

async function respond(
  incoming: IncomingMessage,
  outgoing: ServerResponse,
  handler: (request: Request) => Promise<Response>,
): Promise<void> {
  try {
    const headers = new Headers();
    for (const [key, value] of Object.entries(incoming.headers)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) {
        for (const item of value) headers.append(key, item);
      } else {
        headers.set(key, value);
      }
    }
    const body = await readBody(incoming);
    const request = new Request(
      `http://${incoming.headers.host ?? "127.0.0.1"}${incoming.url ?? "/"}`,
      {
        method: incoming.method ?? "GET",
        headers,
        body: body.length > 0 ? body : undefined,
      },
    );
    const result = await handler(request);
    outgoing.statusCode = result.status;
    for (const [key, value] of result.headers) outgoing.setHeader(key, value);
    const payload = Buffer.from(await result.arrayBuffer());
    outgoing.setHeader("content-length", String(payload.byteLength));
    outgoing.end(payload);
  } catch (error) {
    console.error("[taskboard] request failed", error);
    if (!outgoing.headersSent) {
      outgoing.statusCode = 500;
      outgoing.setHeader("content-type", "application/json; charset=utf-8");
    }
    outgoing.end(JSON.stringify({ error: "Internal server error." }));
  }
}

async function readBody(incoming: IncomingMessage): Promise<string> {
  if (incoming.method === "GET" || incoming.method === "HEAD") return "";
  const chunks: Buffer[] = [];
  for await (const chunk of incoming) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function loadAssets(): Promise<Map<string, Asset>> {
  const files: Array<[string, string, string]> = [
    ["/", "index.html", "text/html; charset=utf-8"],
    ["/index.html", "index.html", "text/html; charset=utf-8"],
    ["/app.js", "app.js", "text/javascript; charset=utf-8"],
    ["/styles.css", "styles.css", "text/css; charset=utf-8"],
    ["/favicon.svg", "favicon.svg", "image/svg+xml"],
  ];
  const assets = new Map<string, Asset>();
  for (const [route, file, type] of files) {
    const body = await readFile(new URL(`./public/${file}`, import.meta.url), "utf8");
    assets.set(route, { body, type });
  }
  return assets;
}

function serveAsset(
  request: Request,
  url: URL,
  assets: Map<string, Asset>,
): Response {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return json({ error: "Method not allowed." }, 405);
  }
  const asset = assets.get(url.pathname);
  if (!asset) return new Response("Not found", { status: 404 });
  return new Response(request.method === "HEAD" ? null : asset.body, {
    headers: {
      "content-type": asset.type,
      "cache-control": "no-store",
      ...SECURITY_HEADERS,
    },
  });
}

async function handleApi(
  request: Request,
  url: URL,
  service: TaskBoardService,
): Promise<Response> {
  let segments: string[];
  try {
    segments = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  } catch {
    throw new BoardError("invalid", "Malformed URL.");
  }
  const project = url.searchParams.get("project")?.trim() || undefined;
  const method = request.method;

  if (segments[1] === "health" && method === "GET") {
    return json({ ok: true, root: service.root });
  }

  if (segments[1] === "projects") {
    if (method === "GET") {
      return json({ root: service.root, projects: await service.listProjects() });
    }
    if (method === "POST") {
      const body = await readJsonBody(request);
      const name = body.name;
      if (typeof name !== "string" || !name.trim()) {
        throw new BoardError("invalid", "Project name is required.");
      }
      const directory =
        typeof body.directory === "string" ? body.directory : undefined;
      return json(await service.createProject(name, directory), 201);
    }
    return methodNotAllowed();
  }

  if (segments[1] === "board" && segments.length === 2 && method === "GET") {
    return json(await service.getBoard(project));
  }

  if (segments[1] === "tasks") {
    if (segments.length === 2 && method === "POST") {
      const input = readNewTaskInput(await readJsonBody(request));
      return json(await service.createTask(project, input), 201);
    }

    const taskId = segments[2];
    if (taskId && segments.length === 3) {
      if (method === "PATCH") {
        const patch = readTaskPatch(await readJsonBody(request));
        return json(await service.updateTask(project, taskId, patch));
      }
      if (method === "DELETE") {
        const task = await service.deleteTask(project, taskId);
        return json({ deleted: true, task });
      }
    }

    if (taskId && segments[3] === "move" && segments.length === 4 && method === "POST") {
      const body = await readJsonBody(request);
      if (!isTaskStatus(body.status)) {
        throw new BoardError("invalid", `Unknown status: ${String(body.status)}`);
      }
      const status: TaskStatus = body.status;
      const position =
        typeof body.position === "number" && Number.isFinite(body.position)
          ? body.position
          : undefined;
      return json(await service.moveTask(project, taskId, status, position));
    }

    if (
      taskId &&
      segments[3] === "comments" &&
      segments.length === 4 &&
      method === "POST"
    ) {
      const body = await readJsonBody(request);
      if (typeof body.body !== "string" || !body.body.trim()) {
        throw new BoardError("invalid", "Comment body is required.");
      }
      return json(await service.addComment(project, taskId, body.body), 201);
    }

    const commentId = segments[4];
    if (
      taskId &&
      commentId &&
      segments[3] === "comments" &&
      segments.length === 5 &&
      method === "DELETE"
    ) {
      const comment = await service.deleteComment(project, taskId, commentId);
      return json({ deleted: true, comment });
    }
  }

  return json({ error: "Not found." }, 404);
}

async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (text.length > 512 * 1024) {
    throw new BoardError("invalid", "Request body is too large.");
  }
  if (!text.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new BoardError("invalid", "Request body must be valid JSON.");
  }
  if (!isRecord(parsed)) {
    throw new BoardError("invalid", "Request body must be a JSON object.");
  }
  return parsed;
}

function methodNotAllowed(): Response {
  return json({ error: "Method not allowed." }, 405);
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...SECURITY_HEADERS,
    },
  });
}

function errorResponse(error: unknown): Response {
  if (error instanceof BoardError) {
    const status =
      error.code === "not_found"
        ? 404
        : error.code === "already_exists"
          ? 409
          : error.code === "locked"
            ? 423
            : error.code === "io"
              ? 500
              : 400;
    return json({ error: error.message, code: error.code }, status);
  }
  console.error("[taskboard] API request failed", error);
  return json({ error: "Internal server error." }, 500);
}
