import { timingSafeEqual } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, resolve } from "node:path";
import { TaskBoardService } from "../core/service.ts";
import { readNewTaskInput, readTaskPatch } from "../core/inputs.ts";
import { isRecord } from "../core/json.ts";
import {
  BoardError,
  isTaskStatus,
  type TaskStatus,
} from "../core/types.ts";
import { createMcpHttpHandler } from "../mcp/http.ts";

const SECURITY_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-taskboard": "magpie-task-board",
  "content-security-policy":
    "default-src 'self' http://127.0.0.1:* http://localhost:* http://[::1]:*; script-src 'self' http://127.0.0.1:* http://localhost:* http://[::1]:*; style-src 'self' http://127.0.0.1:* http://localhost:* http://[::1]:*; img-src 'self' http://127.0.0.1:* http://localhost:* http://[::1]:* data:; connect-src 'self' http://127.0.0.1:* http://localhost:* http://[::1]:*",
};

interface Asset {
  body: string | Uint8Array;
  type: string;
}

export interface BoardServerOptions {
  /** Initial workspace root. Omit to start unconfigured and let the page choose one. */
  root?: string;
  port?: number;
  hostname?: string;
  defaultProject?: string;
  /** JSON file that remembers the chosen workspace root across restarts. */
  workspaceFile?: string;
  /** Shown in the sidebar footer. */
  version?: string;
  /** Enables token/cookie auth, Host checks and CORS for the plugin page. */
  token?: string;
}

export interface BoardServer {
  url: string;
  port: number;
  stop(): void;
}

const SESSION_COOKIE = "tb_session";
const TOKEN_HEADER = "x-taskboard-token";

interface BoardContext {
  root(): string | null;
  service(): TaskBoardService;
  setRoot(root: string): Promise<TaskBoardService>;
}

export async function startBoardServer(
  options: BoardServerOptions,
): Promise<BoardServer> {
  const assets = await loadAssets(options.version ?? "", options.token ?? "");
  const saved = options.root ? null : await readSavedRoot(options.workspaceFile);
  const state = { root: options.root ? resolve(options.root) : saved };
  let service = state.root
    ? new TaskBoardService({
        root: state.root,
        defaultProject: options.defaultProject,
      })
    : null;
  const boards: BoardContext = {
    root: () => state.root,
    service: () => {
      if (!service) {
        throw new BoardError("invalid", "Choose a workspace folder first.");
      }
      return service;
    },
    async setRoot(next) {
      state.root = next;
      service = new TaskBoardService({
        root: next,
        defaultProject: options.defaultProject,
      });
      await saveWorkspace(options.workspaceFile, next);
      return service;
    },
  };
  let actualPort = 0;
  const mcpHttp = createMcpHttpHandler({
    root: () => boards.root(),
    defaultProject: options.defaultProject,
  });
  const loopbackHost = (host: string | null) =>
    host === `127.0.0.1:${actualPort}` ||
    host === `localhost:${actualPort}` ||
    host === `[::1]:${actualPort}`;
  const guard = (request: Request, url: URL): Response | null => {
    const host = request.headers.get("host");
    const allowed =
      host === `127.0.0.1:${actualPort}` ||
      host === `localhost:${actualPort}` ||
      host === `[::1]:${actualPort}`;
    if (!allowed) return new Response("Forbidden", { status: 403 });
    const origin = request.headers.get("origin");
    if (origin && !originAllowed(origin, actualPort)) {
      return new Response("Forbidden", { status: 403 });
    }
    if (request.method === "OPTIONS") return preflight(origin);
    if (
      options.token &&
      url.pathname.startsWith("/api/") &&
      !isAuthorized(request, options.token)
    ) {
      return json({ error: "Unauthorized." }, 401);
    }
    return null;
  };
  const handler = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const origin = request.headers.get("origin");
    if (url.pathname === "/mcp") {
      if (!loopbackHost(request.headers.get("host")) || origin) {
        return new Response("Forbidden", { status: 403 });
      }
      return await mcpHttp(request);
    }
    const denial = guard(request, url);
    if (denial) return withCors(denial, origin);
    try {
      const response = url.pathname.startsWith("/api/")
        ? await handleApi(request, url, boards)
        : serveAsset(request, url, assets);
      if (
        options.token &&
        (url.pathname === "/" || url.pathname === "/index.html")
      ) {
        response.headers.append(
          "set-cookie",
          `${SESSION_COOKIE}=${options.token}; HttpOnly; SameSite=Strict; Path=/`,
        );
      }
      return withCors(response, origin);
    } catch (error) {
      return withCors(errorResponse(error), origin);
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
  actualPort = address && typeof address === "object" ? address.port : 0;
  const browserHost =
    hostname === "0.0.0.0" || hostname === "::" ? "localhost" : hostname;
  return {
    url: `http://${browserHost}:${actualPort}`,
    port: actualPort,
    stop() {
      server.closeAllConnections();
      server.close();
    },
  };
}

function originAllowed(origin: string, port: number): boolean {
  return (
    origin === "null" ||
    origin === `http://127.0.0.1:${port}` ||
    origin === `http://localhost:${port}` ||
    origin === `http://[::1]:${port}`
  );
}

function corsHeaders(origin: string | null): Record<string, string> {
  if (!origin) return {};
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-headers": `content-type, ${TOKEN_HEADER}`,
    "access-control-allow-methods": "GET, POST, PATCH, DELETE, OPTIONS",
    vary: "Origin",
  };
}

function withCors(response: Response, origin: string | null): Response {
  for (const [key, value] of Object.entries(corsHeaders(origin))) {
    response.headers.set(key, value);
  }
  return response;
}

function preflight(origin: string | null): Response {
  return new Response(null, { status: 204, headers: corsHeaders(origin) });
}

function isAuthorized(request: Request, token: string): boolean {
  const provided = request.headers.get(TOKEN_HEADER);
  if (provided && safeEqual(provided, token)) return true;
  return hasSession(request, token);
}

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function hasSession(request: Request, token: string): boolean {
  const cookie = request.headers.get("cookie") ?? "";
  return cookie
    .split(";")
    .some((part) => part.trim() === `${SESSION_COOKIE}=${token}`);
}

async function readSavedRoot(file: string | undefined): Promise<string | null> {
  if (!file) return null;
  try {
    const parsed: unknown = JSON.parse(await readFile(file, "utf8"));
    const value = isRecord(parsed) ? parsed.root : undefined;
    return typeof value === "string" && value.trim()
      ? resolve(value.trim())
      : null;
  } catch {
    return null;
  }
}

async function saveWorkspace(
  file: string | undefined,
  root: string,
): Promise<void> {
  if (!file) return;
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify({ root }, null, 2)}\n`, "utf8");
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

async function loadAssets(
  version: string,
  token: string,
): Promise<Map<string, Asset>> {
  const files: Array<[string, string, string]> = [
    ["/", "index.html", "text/html; charset=utf-8"],
    ["/index.html", "index.html", "text/html; charset=utf-8"],
    ["/app.js", "app.js", "text/javascript; charset=utf-8"],
    ["/theme.js", "theme.js", "text/javascript; charset=utf-8"],
    ["/styles.css", "styles.css", "text/css; charset=utf-8"],
    ["/favicon.svg", "favicon.svg", "image/svg+xml"],
  ];
  const assets = new Map<string, Asset>();
  for (const [route, file, type] of files) {
    let body = await readFile(new URL(`./public/${file}`, import.meta.url), "utf8");
    if (file === "index.html") {
      body = body
        .replaceAll("__TASKBOARD_VERSION__", version)
        .replaceAll("__TASKBOARD_TOKEN__", token);
    }
    assets.set(route, { body, type });
  }
  const binary: Array<[string, string, string]> = [
    ["/fonts/InterVariable.woff2", "fonts/InterVariable.woff2", "font/woff2"],
    ["/fonts/NotoSansSC-GBK.woff2", "fonts/NotoSansSC-GBK.woff2", "font/woff2"],
  ];
  for (const [route, file, type] of binary) {
    assets.set(route, {
      body: await readFile(new URL(`./public/${file}`, import.meta.url)),
      type,
    });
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
  // readFile returns a Buffer; it is a valid BodyInit at runtime, but Uint8Array<ArrayBufferLike> is too wide for TS.
  const body = request.method === "HEAD" ? null : (asset.body as BodyInit);
  return new Response(body, {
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
  boards: BoardContext,
): Promise<Response> {
  let segments: string[];
  try {
    segments = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  } catch {
    throw new BoardError("invalid", "Malformed URL.");
  }
  const project = url.searchParams.get("project")?.trim() || undefined;
  const method = request.method;

  if (segments[1] === "workspace") {
    if (method === "GET") {
      const root = boards.root();
      return json({ root, configured: root !== null });
    }
    if (method === "POST") {
      const body = await readJsonBody(request);
      const value = typeof body.root === "string" ? body.root.trim() : "";
      if (!value) {
        throw new BoardError("invalid", "Workspace folder is required.");
      }
      const target = resolve(value);
      const info = await stat(target).catch(() => null);
      if (!info?.isDirectory()) {
        throw new BoardError("invalid", `Not a folder: ${target}`);
      }
      const service = await boards.setRoot(target);
      return json({
        root: target,
        configured: true,
        projects: await service.listProjects(),
      });
    }
    return methodNotAllowed();
  }

  if (segments[1] === "health" && method === "GET") {
    return json({ ok: true, root: boards.root() });
  }

  if (segments[1] === "projects") {
    if (method === "GET") {
      const root = boards.root();
      if (!root) return json({ root: null, projects: [] });
      return json({ root, projects: await boards.service().listProjects() });
    }
    if (method === "POST") {
      const body = await readJsonBody(request);
      const name = body.name;
      if (typeof name !== "string" || !name.trim()) {
        throw new BoardError("invalid", "Project name is required.");
      }
      const directory =
        typeof body.directory === "string" ? body.directory : undefined;
      return json(await boards.service().createProject(name, directory), 201);
    }
    return methodNotAllowed();
  }

  if (segments[1] === "board" && segments.length === 2 && method === "GET") {
    if (url.searchParams.get("all") === "1") {
      return json(await boards.service().getAllTasksBoard());
    }
    return json(await boards.service().getBoard(project));
  }

  if (segments[1] === "tasks") {
    const service = boards.service();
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
  const type = request.headers.get("content-type") ?? "";
  if (!type.toLowerCase().startsWith("application/json")) {
    throw new BoardError("invalid", "Content-Type must be application/json.");
  }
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
