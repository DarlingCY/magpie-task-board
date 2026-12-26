import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BoardStore } from "../src/core/store.ts";
import { startBoardServer, type BoardServer } from "../src/server/app.ts";
import type { DirectoryPicker } from "../src/server/picker.ts";
import type {
  AllTasksBoardView,
  BoardView,
  Comment,
  ProjectInfo,
  Task,
} from "../src/core/types.ts";
import { cleanup, tempDir } from "./helpers.ts";

const dirs: string[] = [];
const servers: BoardServer[] = [];

async function makeServer(
  options: {
    token?: string;
    version?: string;
    projects?: string[];
    projectsFile?: string;
    workspaceFile?: string;
    pickDirectory?: DirectoryPicker;
  } = {},
) {
  const base = await tempDir();
  dirs.push(base);
  const server = await startBoardServer({
    projectsFile: options.projectsFile ?? join(base, "projects.json"),
    workspaceFile: options.workspaceFile,
    projects: options.projects?.map((directory) => ({ directory })),
    port: 0,
    token: options.token,
    version: options.version,
    pickDirectory: options.pickDirectory,
  });
  servers.push(server);
  return { base, server };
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
    data: (text ? JSON.parse(text) : null) as T,
  };
}

function assetForm(
  files: Array<{ bytes: Uint8Array; name?: string }>,
  surface = "description",
): FormData {
  const form = new FormData();
  form.append("surface", surface);
  for (const file of files) {
    const bytes = new Uint8Array(file.bytes);
    form.append(
      "file",
      new Blob([bytes.buffer], { type: "image/png" }),
      file.name ?? "screenshot.png",
    );
  }
  return form;
}

async function addProject(
  server: BoardServer,
  directory: string,
  name?: string,
): Promise<{ status: number; data: { project: ProjectInfo } }> {
  return request(server, "/api/projects/add", {
    method: "POST",
    body: { directory, name },
  });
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
    const csp = page.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("img-src 'self' blob: data: https: http:;");
    expect(csp).toContain(
      "script-src 'self' http://127.0.0.1:* http://localhost:* http://[::1]:*;",
    );
    expect(html).toContain('id="board"');
    expect(html).toContain('id="project-menu"');
    expect(html).toContain('id="project-menu-delete"');
    expect(html).toContain('id="browse-project"');
    expect(html).toContain('id="reject-dialog"');
    expect(html).toContain('src="/app.js"');

    const script = await fetch(`${server.url}/app.js`);
    expect(script.status).toBe(200);
    const scriptText = await script.text();
    expect(scriptText).toContain("openTaskDialog");
    expect(scriptText).toContain("openProjectMenu");
    expect(scriptText).toContain("openRejectDialog");
    expect(scriptText).toContain("/api/projects/pick-directory");
    expect(scriptText).not.toContain("project-remove");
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

  test("serves project images behind auth with type and path guards", async () => {
    const token = "{{SECRET_img1tok}}";
    const base = await tempDir();
    dirs.push(base);
    const directory = join(base, "pics");
    await mkdir(join(directory, "images"), { recursive: true });
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    await writeFile(join(directory, "images", "猫 图.png"), png);
    await writeFile(join(directory, "images", "note.txt"), "not an image");
    await writeFile(
      join(directory, "logo.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect width="4" height="4" /></svg>',
    );
    await writeFile(
      join(directory, "evil.png"),
      "<html><script>alert(1)</script></html>",
    );
    await writeFile(
      join(directory, "large.png"),
      Buffer.concat([png, Buffer.alloc(21 * 1024 * 1024)]),
    );
    await writeFile(join(base, "outside.png"), png);
    let linked = false;
    try {
      await symlink(base, join(directory, "linked"), "junction");
      linked = true;
    } catch {
      // Creating a link can need privileges on some Windows setups.
    }
    const { server } = await makeServer({
      token,
      projects: [directory],
    });
    const imagePath = (path: string, project = "pics") =>
      `${server.url}/api/projects/image?project=${encodeURIComponent(project)}&path=${encodeURIComponent(path)}`;

    expect((await fetch(imagePath("images/猫 图.png"))).status).toBe(401);

    const image = await fetch(imagePath("images/猫 图.png"), {
      headers: { "x-taskboard-token": token },
    });
    expect(image.status).toBe(200);
    expect(image.headers.get("content-type")).toBe("image/png");
    expect(image.headers.get("cache-control")).toBe("no-store");
    expect(
      Buffer.from(await image.arrayBuffer()).equals(png),
    ).toBe(true);

    const svg = await fetch(imagePath("logo.svg"), {
      headers: { "x-taskboard-token": token },
    });
    expect(svg.status).toBe(200);
    expect(svg.headers.get("content-type")).toBe("image/svg+xml");
    expect(svg.headers.get("content-security-policy")).toContain(
      "default-src 'none'",
    );
    expect(svg.headers.get("content-security-policy")).toContain("sandbox");

    for (const path of [
      "../outside.png",
      "images/../../outside.png",
      "%2e%2e%2foutside.png",
      "C:/Windows/win.ini",
      "/etc/passwd",
      "file:///etc/passwd",
      "javascript:alert(1)",
    ]) {
      const response = await fetch(imagePath(path), {
        headers: { "x-taskboard-token": token },
      });
      expect({ path, status: response.status }).toEqual({ path, status: 400 });
    }
    if (linked) {
      const escape = await fetch(imagePath("linked/outside.png"), {
        headers: { "x-taskboard-token": token },
      });
      expect(escape.status).toBe(400);
    }

    for (const path of ["images/note.txt", "evil.png", "large.png"]) {
      const response = await fetch(imagePath(path), {
        headers: { "x-taskboard-token": token },
      });
      expect({ path, status: response.status }).toEqual({ path, status: 400 });
    }

    const missing = await fetch(imagePath("images/missing.png"), {
      headers: { "x-taskboard-token": token },
    });
    expect(missing.status).toBe(404);
  });

  test("stores pasted screenshots through the authenticated attachment channel", async () => {
    const token = "{{SECRET_tbtok1}}";
    const base = await tempDir();
    dirs.push(base);
    const directory = join(base, "pasted");
    await mkdir(directory, { recursive: true });
    const { server } = await makeServer({ token, projects: [directory] });
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    const url = `${server.url}/api/projects/assets?project=pasted`;

    const unauth = await fetch(url, {
      method: "POST",
      body: assetForm([{ bytes: png }]),
    });
    expect(unauth.status).toBe(401);

    const response = await fetch(url, {
      method: "POST",
      headers: { "x-taskboard-token": token },
      body: assetForm([{ bytes: png, name: "shot.png" }]),
    });
    expect(response.status).toBe(201);
    const { assets } = (await response.json()) as {
      assets: Array<{
        path: string;
        createdAt: string;
        sha256: string;
        bytes: number;
        type: string;
      }>;
    };
    expect(assets).toHaveLength(1);
    const asset = assets[0]!;
    expect(asset.path).toMatch(
      /^\.taskboard\/assets\/screenshot-\d{8}-\d{6}-[0-9a-f]{16}\.png$/,
    );
    expect(asset.type).toBe("image/png");
    expect(asset.bytes).toBe(png.byteLength);
    expect(new Date(asset.createdAt).toString()).not.toBe("Invalid Date");
    expect(
      (await Bun.file(join(directory, asset.path)).arrayBuffer()).byteLength,
    ).toBe(png.byteLength);

    const manifest = JSON.parse(
      await Bun.file(
        join(directory, ".taskboard", "assets", "manifest.json"),
      ).text(),
    );
    expect(manifest.version).toBe(1);
    expect(manifest.assets).toEqual([
      {
        path: asset.path,
        createdAt: asset.createdAt,
        sha256: asset.sha256,
        bytes: png.byteLength,
        type: "image/png",
        source: "clipboard-description",
      },
    ]);

    const image = await fetch(
      `${server.url}/api/projects/image?project=pasted&path=${encodeURIComponent(asset.path)}`,
      { headers: { "x-taskboard-token": token } },
    );
    expect(image.status).toBe(200);
    expect(Buffer.from(await image.arrayBuffer()).equals(png)).toBe(true);

    const again = await fetch(url, {
      method: "POST",
      headers: { "x-taskboard-token": token },
      body: assetForm([{ bytes: png }], "comment"),
    });
    expect(again.status).toBe(201);
    const second = (await again.json()) as { assets: Array<{ path: string }> };
    expect(second.assets[0]!.path).toBe(asset.path);
    const manifestAgain = JSON.parse(
      await Bun.file(
        join(directory, ".taskboard", "assets", "manifest.json"),
      ).text(),
    );
    expect(manifestAgain.assets).toHaveLength(1);
    expect(manifestAgain.assets[0]!.source).toBe("clipboard-description");
  });

  test("rejects forged, oversized, over-total and linked screenshot writes", async () => {
    const token = "{{SECRET_tbtok2}}";
    const base = await tempDir();
    dirs.push(base);
    const broken = join(base, "broken");
    const linked = join(base, "linked");
    const outside = join(base, "outside");
    await mkdir(broken, { recursive: true });
    await mkdir(join(linked, ".taskboard"), { recursive: true });
    await mkdir(outside, { recursive: true });
    let junction = false;
    try {
      await symlink(outside, join(linked, ".taskboard", "assets"), "junction");
      junction = true;
    } catch {
      // Creating a link can need privileges on some Windows setups.
    }
    const { server } = await makeServer({
      token,
      projects: junction ? [broken, linked] : [broken],
    });
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    const upload = async (project: string, form: FormData) => {
      const response = await fetch(
        `${server.url}/api/projects/assets?project=${project}`,
        {
          method: "POST",
          headers: { "x-taskboard-token": token },
          body: form,
        },
      );
      return {
        status: response.status,
        data: (await response.json()) as { error?: string; assets?: unknown[] },
      };
    };

    const forged = await upload(
      "broken",
      assetForm([{ bytes: Buffer.from("<html>not an image</html>") }]),
    );
    expect(forged.status).toBe(400);
    expect(forged.data.error).toContain("PNG");

    const oversized = await upload(
      "broken",
      assetForm([
        { bytes: Buffer.concat([png, Buffer.alloc(10 * 1024 * 1024)]) },
      ]),
    );
    expect(oversized.status).toBe(400);
    expect(oversized.data.error).toContain("10 MB");

    const large = Buffer.concat([png, Buffer.alloc(7 * 1024 * 1024)]);
    const overTotal = await upload(
      "broken",
      assetForm([{ bytes: large }, { bytes: large }, { bytes: large }]),
    );
    expect(overTotal.status).toBe(400);
    expect(overTotal.data.error).toContain("20 MB");

    const tooMany = await upload(
      "broken",
      assetForm(Array.from({ length: 9 }, () => ({ bytes: png }))),
    );
    expect(tooMany.status).toBe(400);
    expect(tooMany.data.error).toContain("8");

    const empty = await upload("broken", assetForm([]));
    expect(empty.status).toBe(400);
    expect(empty.data.error).toContain("没有可保存的截图");

    const wrongType = await fetch(
      `${server.url}/api/projects/assets?project=broken`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-taskboard-token": token,
        },
        body: "{}",
      },
    );
    expect(wrongType.status).toBe(400);

    expect(await stat(join(broken, ".taskboard")).catch(() => null)).toBeNull();

    if (junction) {
      const escape = await upload("linked", assetForm([{ bytes: png }]));
      expect(escape.status).toBe(400);
      expect(escape.data.error).toContain("符号链接");
      expect(
        await stat(join(outside, "manifest.json")).catch(() => null),
      ).toBeNull();
    }
  });

  test("keeps same-named images inside their own project", async () => {
    const base = await tempDir();
    dirs.push(base);
    const red = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1,
    ]);
    const blue = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 2,
    ]);
    for (const [name, bytes] of [["red", red], ["blue", blue]] as const) {
      const directory = join(base, name);
      await mkdir(join(directory, "images"), { recursive: true });
      await writeFile(join(directory, "images", "same.png"), bytes);
    }
    const { server } = await makeServer({
      projects: [join(base, "red"), join(base, "blue")],
    });
    const read = async (project: string) =>
      Buffer.from(
        await (
          await fetch(
            `${server.url}/api/projects/image?project=${project}&path=${encodeURIComponent("images/same.png")}`,
          )
        ).arrayBuffer(),
      );
    expect((await read("red")).equals(red)).toBe(true);
    expect((await read("blue")).equals(blue)).toBe(true);
  });

  test("starts with no projects and reports health", async () => {
    const { server } = await makeServer();
    const health = await request<{ ok: boolean }>(server, "/api/health");
    expect(health.status).toBe(200);
    expect(health.data).toEqual({ ok: true });

    const empty = await request<{ projects: ProjectInfo[] }>(server, "/api/projects");
    expect(empty.status).toBe(200);
    expect(empty.data).toEqual({ projects: [] });
  });

  test("supports the full project and task workflow", async () => {
    const { base, server } = await makeServer();
    const website = join(base, "website");

    const createdProject = await addProject(server, website, "Website");
    expect(createdProject.status).toBe(201);
    expect(createdProject.data.project.id).toBe("website");
    expect(createdProject.data.project.name).toBe("Website");
    expect(await Bun.file(join(website, "TaskBoard.md")).text()).toContain(
      "# Website",
    );

    const again = await addProject(server, website);
    expect(again.status).toBe(201);
    expect(again.data.project.id).toBe("website");
    expect(
      (await request<{ projects: ProjectInfo[] }>(server, "/api/projects")).data
        .projects,
    ).toHaveLength(1);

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
      { method: "POST", body: { status: "confirm", position: 0 } },
    );
    expect(moved.data.status).toBe("confirm");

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
    expect(board.data.columns[0]!.tasks[0]!.comments).toHaveLength(1);
    expect(board.data.columns.map((column) => column.status)).toEqual([
      "confirm",
      "todo",
      "in-progress",
      "acceptance",
    ]);
    expect(board.data.columns.map((column) => column.label)).toEqual([
      "Awaiting Confirmation",
      "To Do",
      "In Progress",
      "Awaiting Acceptance",
    ]);
    expect(board.data.project.counts.confirm).toBe(1);
    expect(board.data.project.counts.acceptance).toBe(0);
    expect(
      await Bun.file(join(website, "TaskBoard.md")).text(),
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
    expect(after.data.columns[0]!.tasks).toEqual([]);

    const removed = await request<{ removed: boolean }>(
      server,
      "/api/projects/remove",
      { method: "POST", body: { project: "website" } },
    );
    expect(removed.status).toBe(200);
    expect(removed.data).toEqual({ removed: true });
    expect(await Bun.file(join(website, "TaskBoard.md")).exists()).toBe(true);
    expect(
      (await request<{ projects: ProjectInfo[] }>(server, "/api/projects")).data,
    ).toEqual({ projects: [] });
    expect(
      (await request<{ error: string }>(server, "/api/board?project=website")).status,
    ).toBe(404);
  });

  test("a confirm task leaves confirm only to todo", async () => {
    const { base, server } = await makeServer();
    const website = join(base, "website");

    const createdProject = await addProject(server, website, "Website");
    expect(createdProject.status).toBe(201);

    const createdTask = await request<Task>(
      server,
      "/api/tasks?project=website",
      {
        method: "POST",
        body: { title: "Needs confirmation", status: "in-progress" },
      },
    );
    expect(createdTask.status).toBe(201);
    const task = createdTask.data;

    const toConfirm = await request<Task>(
      server,
      `/api/tasks/${task.id}/move?project=website`,
      { method: "POST", body: { status: "confirm" } },
    );
    expect(toConfirm.status).toBe(200);
    expect(toConfirm.data.status).toBe("confirm");

    for (const status of ["in-progress", "acceptance"] as const) {
      const moveRejected = await request<{ error: string }>(
        server,
        `/api/tasks/${task.id}/move?project=website`,
        { method: "POST", body: { status } },
      );
      expect(moveRejected.status).toBe(400);
      expect(moveRejected.data.error).toContain("只能转为待办");
    }

    const moveToTodo = await request<Task>(
      server,
      `/api/tasks/${task.id}/move?project=website`,
      { method: "POST", body: { status: "todo" } },
    );
    expect(moveToTodo.status).toBe(200);
    expect(moveToTodo.data.status).toBe("todo");

    const backToConfirm = await request<Task>(
      server,
      `/api/tasks/${task.id}/move?project=website`,
      { method: "POST", body: { status: "confirm" } },
    );
    expect(backToConfirm.status).toBe(200);
    expect(backToConfirm.data.status).toBe("confirm");

    for (const status of ["in-progress", "acceptance"] as const) {
      const patchRejected = await request<{ error: string }>(
        server,
        `/api/tasks/${task.id}?project=website`,
        { method: "PATCH", body: { status } },
      );
      expect(patchRejected.status).toBe(400);
      expect(patchRejected.data.error).toContain("只能转为待办");
    }

    const patchToTodo = await request<Task>(
      server,
      `/api/tasks/${task.id}?project=website`,
      { method: "PATCH", body: { status: "todo" } },
    );
    expect(patchToTodo.status).toBe(200);
    expect(patchToTodo.data.status).toBe("todo");
  });

  test("enforces the acceptance flow over HTTP", async () => {
    const { base, server } = await makeServer();
    const website = join(base, "website");
    await addProject(server, website, "Website");
    const taskUrl = "/api/tasks?project=website";
    const taskPath = (id: string) => `/api/tasks/${id}?project=website`;
    const movePath = (id: string) => `/api/tasks/${id}/move?project=website`;
    const rejectPath = (id: string) =>
      `/api/tasks/${id}/reject?project=website`;
    const call = (method: string, path: string, body?: Record<string, unknown>) =>
      request<Task>(server, path, { method, body });
    const inProgress = async (title: string) =>
      (await call("POST", taskUrl, { title, status: "in-progress" })).data;

    const direct = await call("POST", taskUrl, {
      title: "Direct",
      status: "acceptance",
    });
    expect(direct.status).toBe(400);

    const todo = (await call("POST", taskUrl, { title: "Todo" })).data;
    const acceptance = { status: "acceptance" };
    expect((await call("POST", movePath(todo.id), acceptance)).status).toBe(400);
    expect((await call("PATCH", taskPath(todo.id), acceptance)).status).toBe(400);

    const doing = await inProgress("Doing");
    const moved = await call("POST", movePath(doing.id), { status: "acceptance" });
    expect(moved.status).toBe(200);
    expect(moved.data.status).toBe("acceptance");

    const second = await inProgress("Second");
    const edited = await call("PATCH", taskPath(second.id), {
      title: "Second edited",
      status: "acceptance",
    });
    expect(edited.status).toBe(200);
    expect(edited.data.status).toBe("acceptance");

    const reordered = await call("POST", movePath(second.id), {
      status: "acceptance",
      position: 0,
    });
    expect(reordered.status).toBe(200);
    const board = await request<BoardView>(server, "/api/board?project=website");
    expect(board.data.columns[3]!.tasks.map((task) => task.id)).toEqual([
      second.id,
      doing.id,
    ]);

    const kept = await call("PATCH", taskPath(second.id), {
      status: "acceptance",
      priority: "high",
    });
    expect(kept.status).toBe(200);
    expect(kept.data.status).toBe("acceptance");
    expect(kept.data.priority).toBe("high");

    for (const status of ["todo", "confirm", "in-progress"] as const) {
      const moveRejected = await request<{ error: string }>(
        server,
        movePath(second.id),
        { method: "POST", body: { status } },
      );
      expect(moveRejected.status).toBe(400);
      expect(moveRejected.data.error).toContain("打回");

      const patchRejected = await request<{ error: string }>(
        server,
        taskPath(second.id),
        { method: "PATCH", body: { status } },
      );
      expect(patchRejected.status).toBe(400);
      expect(patchRejected.data.error).toContain("打回");
    }

    const missingReject = await request<{ error: string }>(
      server,
      rejectPath(second.id),
      { method: "POST", body: {} },
    );
    expect(missingReject.status).toBe(400);
    expect(missingReject.data.error).toContain("comment");

    const blankReject = await request<{ error: string }>(
      server,
      rejectPath(second.id),
      { method: "POST", body: { comment: "   " } },
    );
    expect(blankReject.status).toBe(400);
    expect(blankReject.data.error).toContain("comment");

    const stillWaiting = await request<BoardView>(
      server,
      "/api/board?project=website",
    );
    const waitingTask = stillWaiting.data.columns[3]!.tasks.find(
      (task) => task.id === second.id,
    );
    expect(waitingTask?.status).toBe("acceptance");
    expect(waitingTask?.comments).toEqual([]);

    const rejected = await call("POST", rejectPath(second.id), {
      comment: "  Fix the header and add tests  ",
    });
    expect(rejected.status).toBe(200);
    expect(rejected.data.status).toBe("in-progress");
    expect(rejected.data.comments.map((comment) => comment.body)).toEqual([
      "Fix the header and add tests",
    ]);

    const afterReject = await request<BoardView>(
      server,
      "/api/board?project=website",
    );
    expect(afterReject.data.columns[2]!.tasks.map((task) => task.id)).toEqual([
      second.id,
    ]);
    expect(afterReject.data.columns[3]!.tasks.map((task) => task.id)).toEqual([
      doing.id,
    ]);

    const wrongStatus = await request<{ error: string }>(
      server,
      rejectPath(second.id),
      { method: "POST", body: { comment: "Again" } },
    );
    expect(wrongStatus.status).toBe(400);
    expect((await call("POST", movePath(second.id), acceptance)).data.status).toBe(
      "acceptance",
    );
  });

  test("uses the only project when a request omits the project", async () => {
    const folder = await tempDir();
    dirs.push(folder);
    const { server } = await makeServer({ projects: [folder] });

    const board = await request<BoardView>(server, "/api/board");
    expect(board.status).toBe(200);
    expect(board.data.exists).toBe(false);
    expect(board.data.columns).toHaveLength(4);

    const task = await request<Task>(server, "/api/tasks", {
      method: "POST",
      body: { title: "Default project task" },
    });
    expect(task.status).toBe(201);
    expect(await Bun.file(join(folder, "TaskBoard.md")).text()).toContain(
      "### Default project task",
    );
  });

  test("asks for a project when several are registered", async () => {
    const { base, server } = await makeServer();
    await addProject(server, join(base, "one"));
    await addProject(server, join(base, "two"));

    const missing = await request<{ error: string }>(server, "/api/board");
    expect(missing.status).toBe(400);
    expect(missing.data.error).toContain("Project is required");

    const board = await request<BoardView>(server, "/api/board?project=two");
    expect(board.status).toBe(200);
    expect(board.data.project.id).toBe("two");
  });

  test("merges every board into an all-tasks view", async () => {
    const { base, server } = await makeServer();

    const empty = await request<AllTasksBoardView>(server, "/api/board?all=1");
    expect(empty.status).toBe(200);
    expect(empty.data.exists).toBe(false);

    const rootDir = join(base, "Root");
    const siteDir = join(base, "Site");
    await addProject(server, rootDir, "Root Board");
    await addProject(server, siteDir, "Site Board");
    await request(server, "/api/tasks?project=root", {
      method: "POST",
      body: { title: "Root task" },
    });
    await request(server, "/api/tasks?project=site", {
      method: "POST",
      body: { title: "Site task", status: "confirm" },
    });

    const all = await request<AllTasksBoardView>(server, "/api/board?all=1");
    expect(all.status).toBe(200);
    expect(all.data.title).toBe("所有任务");
    expect(all.data.exists).toBe(true);
    expect(all.data.columns.map((column) => column.status)).toEqual([
      "confirm",
      "todo",
      "in-progress",
      "acceptance",
    ]);
    expect(
      all.data.columns.flatMap((column) =>
        column.tasks.map((task) => [task.title, task.projectId, task.projectName]),
      ),
    ).toEqual([
      ["Site task", "site", "Site Board"],
      ["Root task", "root", "Root Board"],
    ]);
  });

  test("drops a legacy Done section when the server starts", async () => {
    const base = await tempDir();
    dirs.push(base);
    const folder = join(base, "legacy");
    await mkdir(folder, { recursive: true });
    await writeFile(
      join(folder, "TaskBoard.md"),
      "# Legacy\n\nIntro stays.\n\n## To Do\n\n### Keep\n- id: \`TASK-1\`\n\n## Done\n\n### Gone\n- id: \`TASK-2\`\n",
      "utf8",
    );
    const projectsFile = join(base, "projects.json");
    await writeFile(
      projectsFile,
      JSON.stringify({ projects: [{ id: "legacy", directory: folder }] }),
      "utf8",
    );

    const server = await startBoardServer({ projectsFile, port: 0 });
    servers.push(server);

    const text = await Bun.file(join(folder, "TaskBoard.md")).text();
    expect(text).not.toContain("## Done");
    expect(text).not.toContain("Gone");
    expect(text).toContain("Intro stays.");

    const board = await request<BoardView>(server, "/api/board?project=legacy");
    expect(board.data.columns.map((column) => column.status)).toEqual([
      "confirm",
      "todo",
      "in-progress",
      "acceptance",
    ]);
    expect(board.data.columns[1]!.tasks.map((task) => task.id)).toEqual(["TASK-1"]);
  });

  test("reports validation, unknown projects and malformed requests", async () => {
    const { base, server } = await makeServer();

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

    const relative = await request<{ error: string }>(
      server,
      "/api/projects/add",
      { method: "POST", body: { directory: "relative/folder" } },
    );
    expect(relative.status).toBe(400);
    expect(relative.data.error).toContain("absolute");

    const noDirectory = await request<{ error: string }>(
      server,
      "/api/projects/add",
      { method: "POST", body: {} },
    );
    expect(noDirectory.status).toBe(400);

    const missingRemove = await request<{ error: string }>(
      server,
      "/api/projects/remove",
      { method: "POST", body: { project: "nope" } },
    );
    expect(missingRemove.status).toBe(404);

    const created = await addProject(server, join(base, "kept"));
    expect(created.status).toBe(201);
    const noProject = await request<{ error: string }>(
      server,
      "/api/projects/remove",
      { method: "POST", body: {} },
    );
    expect(noProject.status).toBe(400);

    const malformed = await fetch(`${server.url}/api/projects/add`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{",
    });
    expect(malformed.status).toBe(400);

    expect((await fetch(`${server.url}/api/workspace`)).status).toBe(404);
  });

  test("migrates an old workspace file once", async () => {
    const base = await tempDir();
    dirs.push(base);
    const root = join(base, "legacy");
    await mkdir(root, { recursive: true });
    await new BoardStore(root).init("Legacy Board");
    const nested = join(root, "nested");
    await mkdir(nested, { recursive: true });
    await new BoardStore(nested).init("Nested Board");
    const workspaceFile = join(base, "workspace.json");
    await writeFile(workspaceFile, JSON.stringify({ root }), "utf8");
    const projectsFile = join(base, "projects.json");

    const server = await startBoardServer({ projectsFile, workspaceFile, port: 0 });
    servers.push(server);

    const list = await request<{ projects: ProjectInfo[] }>(server, "/api/projects");
    expect(list.data.projects.map((project) => project.id)).toEqual([
      "legacy",
      "nested",
    ]);
    expect(await Bun.file(workspaceFile).exists()).toBe(false);
    expect(JSON.parse(await Bun.file(projectsFile).text()).projects).toHaveLength(2);
  });

  test("accepts the page token and answers CORS preflights", async () => {
    const token = "test-token-123";
    const { server } = await makeServer({ token, version: "9.9.9" });

    expect((await fetch(`${server.url}/api/projects`)).status).toBe(401);
    const page = await fetch(server.url);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain(`content="${token}"`);
    expect(html).toContain("9.9.9");
    expect(page.headers.get("set-cookie")).toContain(`tb_session=${token}`);
    expect(page.headers.get("set-cookie")).toContain("Path=/api");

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
    const token = "test-token-456";
    const { server } = await makeServer({ token });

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
    const preflight = await fetch(`${server.url}/api/tasks/TASK-1`, {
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

  test("picks a project directory through the configured picker", async () => {
    const calls: Array<{ initialDirectory?: string; title?: string }> = [];
    let nextResult: string | null = "C:\\Users\\demo\\project";
    const { server } = await makeServer({
      pickDirectory: async (options) => {
        calls.push(options ?? {});
        return nextResult;
      },
    });

    const picked = await request<{ directory: string | null; cancelled: boolean }>(
      server,
      "/api/projects/pick-directory",
      { method: "POST", body: { directory: "C:\\initial" } },
    );
    expect(picked.status).toBe(200);
    expect(picked.data).toEqual({
      directory: "C:\\Users\\demo\\project",
      cancelled: false,
    });
    expect(calls).toEqual([
      { initialDirectory: "C:\\initial", title: "选择项目文件夹" },
    ]);

    nextResult = null;
    const cancelled = await request<{ directory: string | null; cancelled: boolean }>(
      server,
      "/api/projects/pick-directory",
      { method: "POST", body: {} },
    );
    expect(cancelled.status).toBe(200);
    expect(cancelled.data).toEqual({ directory: null, cancelled: true });

    const wrongMethod = await fetch(`${server.url}/api/projects/pick-directory`);
    expect(wrongMethod.status).toBe(405);

    const tokenServer = await makeServer({
      token: "secret-picker-token",
      pickDirectory: async () => "C:\\picked",
    });
    const unauth = await fetch(`${tokenServer.server.url}/api/projects/pick-directory`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(unauth.status).toBe(401);
  });

  test("cleans pasted screenshots when the page drops their last reference", async () => {
    const token = "{{SECRET_tbtok3}}";
    const base = await tempDir();
    dirs.push(base);
    const directory = join(base, "page-cleanup");
    await mkdir(directory, { recursive: true });
    const { server } = await makeServer({ token, projects: [directory] });
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    const upload = await fetch(
      `${server.url}/api/projects/assets?project=page-cleanup`,
      {
        method: "POST",
        headers: { "x-taskboard-token": token },
        body: assetForm([{ bytes: png }]),
      },
    );
    expect(upload.status).toBe(201);
    const { assets } = (await upload.json()) as {
      assets: Array<{ path: string }>;
    };
    const asset = assets[0]!;

    const call = async <T>(
      path: string,
      body: unknown,
      method = "POST",
    ): Promise<{ status: number; data: T }> => {
      const response = await fetch(`${server.url}${path}`, {
        method,
        headers: {
          "content-type": "application/json",
          "x-taskboard-token": token,
        },
        body: JSON.stringify(body),
      });
      const text = await response.text();
      return {
        status: response.status,
        data: (text ? JSON.parse(text) : null) as T,
      };
    };

    const created = await call<Task>("/api/tasks?project=page-cleanup", {
      title: "Shot",
      description: `![shot](${asset.path})`,
    });
    expect(created.status).toBe(201);
    const comment = await call<Comment>(
      `/api/tasks/${created.data.id}/comments?project=page-cleanup`,
      { body: `![shot](${asset.path})` },
    );
    expect(comment.status).toBe(201);

    const patched = await call<Task>(
      `/api/tasks/${created.data.id}?project=page-cleanup`,
      { description: "shot removed" },
      "PATCH",
    );
    expect(patched.status).toBe(200);
    expect(await Bun.file(join(directory, asset.path)).exists()).toBe(true);
    const preview = await fetch(
      `${server.url}/api/projects/image?project=page-cleanup&path=${encodeURIComponent(asset.path)}`,
      { headers: { "x-taskboard-token": token } },
    );
    expect(preview.status).toBe(200);
    expect(new Uint8Array(await preview.arrayBuffer())).toEqual(
      new Uint8Array(png),
    );

    const deleted = await call(
      `/api/tasks/${created.data.id}/comments/${comment.data.id}?project=page-cleanup`,
      {},
      "DELETE",
    );
    expect(deleted.status).toBe(200);
    expect(await Bun.file(join(directory, asset.path)).exists()).toBe(false);

    const image = await fetch(
      `${server.url}/api/projects/image?project=page-cleanup&path=${encodeURIComponent(asset.path)}`,
      { headers: { "x-taskboard-token": token } },
    );
    expect(image.status).toBe(404);

    const again = await fetch(
      `${server.url}/api/projects/assets?project=page-cleanup`,
      {
        method: "POST",
        headers: { "x-taskboard-token": token },
        body: assetForm([{ bytes: png }]),
      },
    );
    expect(again.status).toBe(201);
    const rerecorded = (await again.json()) as { assets: Array<{ path: string }> };
    const path = rerecorded.assets[0]!.path;
    const doomed = await call<Task>("/api/tasks?project=page-cleanup", {
      title: "Delete me",
      description: `![shot](${path})`,
    });
    expect(doomed.status).toBe(201);
    const removed = await call(
      `/api/tasks/${doomed.data.id}?project=page-cleanup`,
      {},
      "DELETE",
    );
    expect(removed.status).toBe(200);
    expect(await Bun.file(join(directory, path)).exists()).toBe(false);
  });
});
