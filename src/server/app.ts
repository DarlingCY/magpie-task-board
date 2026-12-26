import { timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  CLIPBOARD_IMAGE_LIMIT,
  CLIPBOARD_MAX_FILES,
  CLIPBOARD_REQUEST_LIMIT,
  CLIPBOARD_TOTAL_LIMIT,
  isClipboardAssetSurface,
  type ClipboardAssetInput,
} from "../core/assets.ts";
import type { ProjectImage } from "../core/images.ts";
import { TaskBoardService } from "../core/service.ts";
import { readNewTaskInput, readTaskPatch } from "../core/inputs.ts";
import { isRecord } from "../core/json.ts";
import { migrateWorkspace, type ProjectSeed } from "../core/projects.ts";
import {
  BoardError,
  isTaskStatus,
  type TaskStatus,
} from "../core/types.ts";
import { createMcpHttpHandler } from "../mcp/http.ts";
import { pickDirectory, type DirectoryPicker } from "./picker.ts";

const SECURITY_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-taskboard": "magpie-task-board",
  "content-security-policy":
    "default-src 'self' http://127.0.0.1:* http://localhost:* http://[::1]:*; script-src 'self' http://127.0.0.1:* http://localhost:* http://[::1]:*; style-src 'self' http://127.0.0.1:* http://localhost:* http://[::1]:*; img-src 'self' blob: data: https: http:; connect-src 'self' http://127.0.0.1:* http://localhost:* http://[::1]:*",
};

interface Asset {
  body: string | Uint8Array;
  type: string;
}

export interface BoardServerOptions {
  /** Explicit projects, e.g. a single folder for `taskboard serve <dir>`. */
  projects?: ProjectSeed[];
  /** JSON registry that persists the registered project folders. */
  projectsFile?: string;
  /** Shared task-numbering state; defaults to the user's config file. */
  numberingFile?: string;
  /** Legacy workspace file, migrated once into projectsFile and then removed. */
  workspaceFile?: string;
  port?: number;
  hostname?: string;
  defaultProject?: string;
  /** Shown in the sidebar footer. */
  version?: string;
  /** Enables token/cookie auth, Host checks and CORS for the plugin page. */
  token?: string;
  /** Override for the host OS folder picker (used in tests). */
  pickDirectory?: DirectoryPicker;
}

export interface BoardServer {
  url: string;
  port: number;
  stop(): void;
}

const SESSION_COOKIE = "tb_session";
const TOKEN_HEADER = "x-taskboard-token";


export async function startBoardServer(
  options: BoardServerOptions,
): Promise<BoardServer> {
  await migrateWorkspace({
    workspaceFile: options.workspaceFile,
    projectsFile: options.projectsFile,
  });
  const picker = options.pickDirectory ?? pickDirectory;
  const assets = await loadAssets(options.version ?? "", options.token ?? "");
  const service = new TaskBoardService({
    projectsFile: options.projectsFile,
    projects: options.projects,
    defaultProject: options.defaultProject,
    numberingFile: options.numberingFile,
  });

  await service.migrateLegacyBoards();
  let actualPort = 0;
  const mcpHttp = createMcpHttpHandler({ service });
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
        ? await handleApi(request, url, service, picker)
        : serveAsset(request, url, assets);
      if (
        options.token &&
        (url.pathname === "/" || url.pathname === "/index.html")
      ) {
        response.headers.append(
          "set-cookie",
          `${SESSION_COOKIE}=${options.token}; HttpOnly; SameSite=Strict; Path=/api`,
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
        // A Buffer is a valid BodyInit at runtime but too wide for the DOM type.
        body: body.length > 0 ? (body as unknown as BodyInit) : undefined,
      },
    );
    const result = await handler(request);
    outgoing.statusCode = result.status;
    for (const [key, value] of result.headers) outgoing.setHeader(key, value);
    const payload = Buffer.from(await result.arrayBuffer());
    outgoing.setHeader("content-length", String(payload.byteLength));
    outgoing.end(payload);
  } catch (error) {
    const response = errorResponse(error);
    outgoing.statusCode = response.status;
    for (const [key, value] of response.headers) outgoing.setHeader(key, value);
    outgoing.end(Buffer.from(await response.arrayBuffer()));
  }
}

async function readBody(incoming: IncomingMessage): Promise<Uint8Array> {
  if (incoming.method === "GET" || incoming.method === "HEAD") return new Uint8Array();
  const isAttachment = (incoming.url ?? "").startsWith("/api/projects/assets");
  const maxBytes = isAttachment ? CLIPBOARD_REQUEST_LIMIT : 4 * 1024 * 1024;
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of incoming) {
    total += chunk.length;
    if (total > maxBytes) {
      throw new BoardError("invalid", "Request body is too large.");
    }
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
  }
  return Buffer.concat(chunks);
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
  service: TaskBoardService,
  picker: DirectoryPicker,
): Promise<Response> {
  let segments: string[];
  try {
    segments = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  } catch {
    throw new BoardError("invalid", "Malformed URL.");
  }
  const project = url.searchParams.get("project")?.trim() || undefined;
  const method = request.method;

  if (segments[1] === "health" && segments.length === 2 && method === "GET") {
    return json({ ok: true });
  }

  if (segments[1] === "projects") {
    if (segments.length === 2 && method === "GET") {
      return json({ projects: await service.listProjects() });
    }
    if (segments[2] === "image" && segments.length === 3) {
      if (method !== "GET") return methodNotAllowed();
      const path = url.searchParams.get("path") ?? "";
      return imageResponse(await service.readProjectImage(project, path));
    }
    if (segments[2] === "assets" && segments.length === 3) {
      if (method !== "POST") return methodNotAllowed();
      return await storeClipboardAssets(request, project, service);
    }
    if (segments[2] === "add" && segments.length === 3 && method === "POST") {
      const body = await readJsonBody(request);
      const directory = typeof body.directory === "string" ? body.directory.trim() : "";
      if (!directory) {
        throw new BoardError("invalid", "Project folder is required.");
      }
      const name =
        typeof body.name === "string" && body.name.trim() ? body.name : undefined;
      return json({ project: await service.addProject(directory, name) }, 201);
    }
    if (segments[2] === "remove" && segments.length === 3 && method === "POST") {
      const body = await readJsonBody(request);
      const reference = typeof body.project === "string" ? body.project.trim() : "";
      if (!reference) {
        throw new BoardError("invalid", "project is required.");
      }
      await service.removeProject(reference);
      return json({ removed: true });
    }
    if (
      segments[2] === "pick-directory" &&
      segments.length === 3 &&
      method === "POST"
    ) {
      const body = await readJsonBody(request);
      const initialDirectory =
        typeof body.directory === "string" && body.directory.trim()
          ? body.directory.trim()
          : undefined;
      const directory = await picker({
        initialDirectory,
        title: "选择项目文件夹",
      });
      return json({ directory, cancelled: directory === null });
    }
    return methodNotAllowed();
  }

  if (segments[1] === "board" && segments.length === 2 && method === "GET") {
    if (url.searchParams.get("all") === "1") {
      return json(await service.getAllTasksBoard());
    }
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
      segments[3] === "reject" &&
      segments.length === 4 &&
      method === "POST"
    ) {
      const body = await readJsonBody(request);
      const comment = typeof body.comment === "string" ? body.comment : "";
      return json(await service.rejectTask(project, taskId, comment));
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

async function storeClipboardAssets(
  request: Request,
  project: string | undefined,
  service: TaskBoardService,
): Promise<Response> {
  const type = (request.headers.get("content-type") ?? "").toLowerCase();
  if (!type.startsWith("multipart/form-data")) {
    throw new BoardError("invalid", "Content-Type must be multipart/form-data.");
  }
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    throw new BoardError("invalid", "附件请求格式无效。");
  }
  const surfaceValue = form.get("surface");
  if (surfaceValue !== null && !isClipboardAssetSurface(surfaceValue)) {
    throw new BoardError("invalid", "Unknown attachment surface.");
  }
  const surface = isClipboardAssetSurface(surfaceValue)
    ? surfaceValue
    : "description";
  const files = form
    .getAll("file")
    .filter((entry): entry is File => entry instanceof File && entry.size > 0);
  if (files.length === 0) {
    throw new BoardError("invalid", "没有可保存的截图。");
  }
  if (files.length > CLIPBOARD_MAX_FILES) {
    throw new BoardError(
      "invalid",
      `一次最多保存 ${CLIPBOARD_MAX_FILES} 张截图。`,
    );
  }
  let total = 0;
  const inputs: ClipboardAssetInput[] = [];
  for (const file of files) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.byteLength > CLIPBOARD_IMAGE_LIMIT) {
      throw new BoardError("invalid", "单张截图不能超过 10 MB。");
    }
    total += bytes.byteLength;
    if (total > CLIPBOARD_TOTAL_LIMIT) {
      throw new BoardError("invalid", "截图总大小不能超过 20 MB。");
    }
    inputs.push({ bytes });
  }
  const assets = await service.saveClipboardAssets(project, surface, inputs);
  return json({ assets }, 201);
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

function imageResponse(image: ProjectImage): Response {
  return new Response(image.bytes as BodyInit, {
    headers: {
      "content-type": image.type,
      "content-length": String(image.bytes.byteLength),
      "cache-control": "no-store",
      "content-disposition": "inline",
      ...SECURITY_HEADERS,
      "content-security-policy": image.svg
        ? "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox"
        : "default-src 'none'; sandbox",
    },
  });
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
            : error.code === "exhausted"
              ? 429
              : error.code === "io"
                ? 500
                : 400;
    return json({ error: error.message, code: error.code }, status);
  }
  console.error("[taskboard] API request failed", error);
  return json({ error: "Internal server error." }, 500);
}
