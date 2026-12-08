import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { startBoardServer, type BoardServer } from "../src/server/app.ts";
import type { AllTasksBoardView, BoardView, Comment, ProjectInfo, Task } from "../src/core/types.ts";
import { cleanup, tempDir } from "./helpers.ts";

const dirs: string[] = [];
const servers: BoardServer[] = [];

async function makeServer() {
  const root = await tempDir();
  dirs.push(root);
  const server = await startBoardServer({ root, port: 0 });
  servers.push(server);
  return { root, server };
}

async function request<T>(
  server: BoardServer,
  path: string,
  options: { method?: string; body?: unknown } = {},
): Promise<{ status: number; data: T }> {
  const init: RequestInit = { method: options.method ?? "GET", headers: {} };
  if (options.body !== undefined) {
    init.headers = { "content-type": "application/json" };
    init.body = JSON.stringify(options.body);
  }
  const response = await fetch(`${server.url}${path}`, init);
  const text = await response.text();
  return {
    status: response.status,
    data: text ? (JSON.parse(text) as T) : (null as T),
  };
}

afterEach(async () => {
  for (const server of servers.splice(0)) server.stop();
  await Promise.all(dirs.splice(0).map((dir) => cleanup(dir)));
});

describe("HTTP board UI server", () => {
  test("serves the board app and its assets", async () => {
    const { server } = await makeServer();
    const page = await fetch(server.url);
    const html = await page.text();
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toContain("text/html");
    expect(page.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect(html).toContain('id="board"');
    expect(html).toContain('src="/app.js"');

    const script = await fetch(`${server.url}/app.js`);
    expect(script.status).toBe(200);
    expect(await script.text()).toContain("openTaskDialog");
    const theme = await fetch(`${server.url}/theme.js`);
    expect(theme.status).toBe(200);
    expect(await theme.text()).toContain("dataset.theme");
    for (const font of ["InterVariable.woff2", "NotoSansSC-GBK.woff2"]) {
      const response = await fetch(`${server.url}/fonts/${font}`, {
        method: "HEAD",
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("font/woff2");
    }
    expect((await fetch(`${server.url}/nope`)).status).toBe(404);
  });

  test("supports the full project and task workflow", async () => {
    const { root, server } = await makeServer();

    const empty = await request<{ projects: ProjectInfo[] }>(server, "/api/projects");
    expect(empty.status).toBe(200);
    expect(empty.data.projects).toEqual([]);

    const createdProject = await request<ProjectInfo>(server, "/api/projects", {
      method: "POST",
      body: { name: "Website", directory: "website" },
    });
    expect(createdProject.status).toBe(201);
    expect(createdProject.data.id).toBe("website");

    const createdTask = await request<Task>(
      server,
      "/api/tasks?project=website",
      {
        method: "POST",
        body: {
          title: "Draft copy",
          status: "in-progress",
          priority: "medium",
        },
      },
    );
    expect(createdTask.status).toBe(201);
    const task = createdTask.data;
    expect(task.status).toBe("in-progress");

    const patched = await request<Task>(
      server,
      `/api/tasks/${task.id}?project=website`,
      { method: "PATCH", body: { description: "Write the landing page." } },
    );
    expect(patched.data.description).toBe("Write the landing page.");

    const moved = await request<Task>(
      server,
      `/api/tasks/${task.id}/move?project=website`,
      { method: "POST", body: { status: "done", position: 0 } },
    );
    expect(moved.data.status).toBe("done");

    const comment = await request<Comment>(
      server,
      `/api/tasks/${task.id}/comments?project=website`,
      { method: "POST", body: { body: "Ready for review" } },
    );
    expect(comment.status).toBe(201);

    const board = await request<BoardView>(
      server,
      "/api/board?project=website",
    );
    expect(board.data.exists).toBe(true);
    expect(board.data.columns[2]!.tasks[0]!.comments).toHaveLength(1);
    expect(board.data.project.counts.done).toBe(1);
    expect(
      await Bun.file(join(root, "website", "TaskBoard.md")).text(),
    ).toContain("Ready for review");

    const removedComment = await request<{ deleted: boolean }>(
      server,
      `/api/tasks/${task.id}/comments/${comment.data.id}?project=website`,
      { method: "DELETE" },
    );
    expect(removedComment.data.deleted).toBe(true);

    const removedTask = await request<{ deleted: boolean }>(
      server,
      `/api/tasks/${task.id}?project=website`,
      { method: "DELETE" },
    );
    expect(removedTask.data.deleted).toBe(true);

    const after = await request<BoardView>(server, "/api/board?project=website");
    expect(after.data.columns[2]!.tasks).toEqual([]);
  });

  test("returns a virtual empty board at the workspace root", async () => {
    const { server } = await makeServer();
    const board = await request<BoardView>(server, "/api/board?project=.");
    expect(board.status).toBe(200);
    expect(board.data.exists).toBe(false);
    expect(board.data.columns).toHaveLength(3);
  });
  test("creates the workspace root board on demand", async () => {
    const { root, server } = await makeServer();
    const project = await request<ProjectInfo>(server, "/api/projects", {
      method: "POST",
      body: { name: "Workspace", directory: "." },
    });
    expect(project.status).toBe(201);
    expect(project.data.id).toBe(".");

    const task = await request<Task>(server, "/api/tasks?project=.", {
      method: "POST",
      body: { title: "Root task" },
    });
    expect(task.status).toBe(201);
    expect(await Bun.file(join(root, "TaskBoard.md")).text()).toContain(
      "### Root task",
    );
  });

  test("merges every board into an all-tasks view", async () => {
    const { server } = await makeServer();

    const empty = await request<AllTasksBoardView>(server, "/api/board?all=1");
    expect(empty.status).toBe(200);
    expect(empty.data.exists).toBe(false);

    await request(server, "/api/projects", {
      method: "POST",
      body: { name: "Root", directory: "." },
    });
    await request(server, "/api/projects", {
      method: "POST",
      body: { name: "Site", directory: "site" },
    });
    await request(server, "/api/tasks?project=.", {
      method: "POST",
      body: { title: "Root task" },
    });
    await request(server, "/api/tasks?project=site", {
      method: "POST",
      body: { title: "Site task", status: "done" },
    });

    const all = await request<AllTasksBoardView>(server, "/api/board?all=1");
    expect(all.status).toBe(200);
    expect(all.data.title).toBe("所有任务");
    expect(all.data.exists).toBe(true);
    expect(all.data.columns.map((column) => column.status)).toEqual([
      "todo",
      "in-progress",
      "done",
    ]);
    expect(
      all.data.columns.flatMap((column) =>
        column.tasks.map((task) => [task.title, task.projectId, task.projectName]),
      ),
    ).toEqual([
      ["Root task", ".", "Root"],
      ["Site task", "site", "Site"],
    ]);
  });

  test("reports validation, missing projects and path escapes", async () => {
    const { server } = await makeServer();

    const badTask = await request<{ error: string }>(server, "/api/tasks", {
      method: "POST",
      body: { title: "" },
    });
    expect(badTask.status).toBe(400);

    const missingProject = await request<{ error: string }>(
      server,
      "/api/board?project=unknown",
    );
    expect(missingProject.status).toBe(404);

    const escape = await request<{ error: string }>(server, "/api/projects", {
      method: "POST",
      body: { name: "Escape", directory: "../outside" },
    });
    expect(escape.status).toBe(400);
    expect(escape.data.error).toContain("inside the workspace");

    const malformed = await fetch(`${server.url}/api/projects`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{",
    });
    expect(malformed.status).toBe(400);
  });

  test("switches the workspace folder", async () => {
    const first = await tempDir();
    const second = await tempDir();
    dirs.push(first, second);
    const server = await startBoardServer({ root: first, port: 0 });
    servers.push(server);

    const before = await request<{ root: string; configured: boolean }>(
      server,
      "/api/workspace",
    );
    expect(before.data).toEqual({ root: first, configured: true });

    const switched = await request<{ root: string; projects: ProjectInfo[] }>(
      server,
      "/api/workspace",
      { method: "POST", body: { root: second } },
    );
    expect(switched.status).toBe(200);
    expect(switched.data.root).toBe(second);
    expect(switched.data.projects).toEqual([]);

    const missing = await request<{ error: string }>(server, "/api/workspace", {
      method: "POST",
      body: { root: join(second, "nope") },
    });
    expect(missing.status).toBe(400);
  });

  test("starts unconfigured and remembers a chosen workspace", async () => {
    const base = await tempDir();
    const workspace = await tempDir();
    dirs.push(base, workspace);
    const file = join(base, "workspace.json");
    const server = await startBoardServer({ port: 0, workspaceFile: file });
    servers.push(server);

    const empty = await request<{ root: null; configured: boolean }>(
      server,
      "/api/workspace",
    );
    expect(empty.data).toEqual({ root: null, configured: false });
    expect((await request(server, "/api/projects")).data).toEqual({
      root: null,
      projects: [],
    });

    const chosen = await request<{ root: string }>(server, "/api/workspace", {
      method: "POST",
      body: { root: workspace },
    });
    expect(chosen.status).toBe(200);
    expect(JSON.parse(await Bun.file(file).text()).root).toBe(workspace);

    server.stop();
    servers.splice(servers.indexOf(server), 1);
    const restarted = await startBoardServer({ port: 0, workspaceFile: file });
    servers.push(restarted);
    expect(
      (await request<{ root: string; configured: boolean }>(restarted, "/api/workspace"))
        .data,
    ).toEqual({ root: workspace, configured: true });
  });

  test("accepts the page token and answers CORS preflights", async () => {
    const root = await tempDir();
    dirs.push(root);
    const token = "test-token-123";
    const server = await startBoardServer({
      root,
      port: 0,
      token,
      version: "9.9.9",
    });
    servers.push(server);

    expect((await fetch(`${server.url}/api/projects`)).status).toBe(401);
    const page = await fetch(server.url);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain(`content="${token}"`);
    expect(html).toContain("9.9.9");
    expect(page.headers.get("set-cookie")).toContain(`tb_session=${token}`);

    const byCookie = await fetch(`${server.url}/api/projects`, {
      headers: { cookie: `tb_session=${token}` },
    });
    expect(byCookie.status).toBe(200);

    const byToken = await fetch(`${server.url}/api/projects`, {
      headers: { "x-taskboard-token": token },
    });
    expect(byToken.status).toBe(200);

    expect(
      (
        await fetch(`${server.url}/api/projects`, {
          headers: { "x-taskboard-token": "wrong" },
        })
      ).status,
    ).toBe(401);
  });

  test("allows the sandboxed page origin and rejects other origins", async () => {
    const root = await tempDir();
    dirs.push(root);
    const token = "test-token-456";
    const server = await startBoardServer({ root, port: 0, token });
    servers.push(server);

    const preflight = await fetch(`${server.url}/api/projects`, {
      method: "OPTIONS",
      headers: {
        origin: "null",
        "access-control-request-method": "GET",
        "access-control-request-headers": "x-taskboard-token",
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("null");
    expect(preflight.headers.get("access-control-allow-headers")).toContain(
      "x-taskboard-token",
    );

    const crossOrigin = await fetch(`${server.url}/api/projects`, {
      headers: { origin: "null", "x-taskboard-token": token },
    });
    expect(crossOrigin.status).toBe(200);
    expect(crossOrigin.headers.get("access-control-allow-origin")).toBe("null");

    const foreign = await fetch(`${server.url}/api/projects`, {
      headers: { origin: "https://evil.example", "x-taskboard-token": token },
    });
    expect(foreign.status).toBe(403);
  });

  test("answers preflights on a server without a page token", async () => {
    const { server } = await makeServer();
    const preflight = await fetch(`${server.url}/api/tasks/TASK-1?project=.`, {
      method: "OPTIONS",
      headers: {
        origin: "null",
        "access-control-request-method": "PATCH",
        "access-control-request-headers": "content-type",
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("null");
    expect(preflight.headers.get("access-control-allow-methods")).toContain("PATCH");
  });
});
