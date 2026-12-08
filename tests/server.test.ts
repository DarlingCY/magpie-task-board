import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { startBoardServer, type BoardServer } from "../src/server/app.ts";
import type { BoardView, Comment, ProjectInfo, Task } from "../src/core/types.ts";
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
          tags: ["copy"],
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
});
