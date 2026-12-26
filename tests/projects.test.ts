import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BoardStore } from "../src/core/store.ts";
import {
  ProjectRegistry,
  migrateWorkspace,
  projectSlug,
} from "../src/core/projects.ts";
import { cleanup, tempDir } from "./helpers.ts";

const dirs: string[] = [];

async function makeRegistry() {
  const base = await tempDir();
  dirs.push(base);
  const file = join(base, "projects.json");
  return { base, file, registry: new ProjectRegistry({ file }) };
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => cleanup(dir)));
});

describe("ProjectRegistry", () => {
  test("registers a folder and derives its name and counts from TaskBoard.md", async () => {
    const { base, registry } = await makeRegistry();
    const folder = join(base, "Stock Agent");
    await mkdir(folder);
    const store = new BoardStore(folder);
    await store.init("Stock Board");
    await store.createTask({ title: "One" });
    await store.createTask({ title: "Two", status: "confirm" });
    const third = await store.createTask({ title: "Three" });
    await store.moveTask(third.id, "in-progress");
    await store.moveTask(third.id, "acceptance");

    const project = await registry.add(folder);
    expect(project.id).toBe("stock-agent");
    expect(project.name).toBe("Stock Board");
    expect(project.directory).toBe(folder);
    expect(project.boardPath).toBe(join(folder, "TaskBoard.md"));
    expect(project.counts).toEqual({
      confirm: 1,
      todo: 1,
      "in-progress": 0,
      acceptance: 1,
      total: 3,
    });

    const projects = await registry.list();
    expect(projects.map((item) => item.id)).toEqual(["stock-agent"]);
  });

  test("migrates a legacy Done section when adding an existing board", async () => {
    const { base, registry } = await makeRegistry();
    const folder = join(base, "Legacy");
    await mkdir(folder);
    await writeFile(
      join(folder, "TaskBoard.md"),
      "# Legacy\n\nIntro.\n\n## To Do\n\n### Keep\n- id: \`TASK-1\`\n\n## Done\n\n### Drop\n- id: \`TASK-2\`\n",
      "utf8",
    );

    const project = await registry.add(folder);
    expect(project.counts).toEqual({
      confirm: 0,
      todo: 1,
      "in-progress": 0,
      acceptance: 0,
      total: 1,
    });

    const text = await Bun.file(join(folder, "TaskBoard.md")).text();
    expect(text).not.toContain("## Done");
    expect(text).not.toContain("Drop");
    expect(text).toContain("### Keep");
    expect(text).toContain("Intro.");
  });

  test("creates a missing folder and board, and add is idempotent", async () => {
    const { base, registry } = await makeRegistry();
    const folder = join(base, "New Project");

    const project = await registry.add(folder, "Fresh Board");
    expect(project.id).toBe("new-project");
    expect(project.name).toBe("Fresh Board");
    expect(await Bun.file(join(folder, "TaskBoard.md")).text()).toContain(
      "# Fresh Board",
    );

    const again = await registry.add(folder, "Ignored");
    expect(again.id).toBe(project.id);
    expect(await registry.list()).toHaveLength(1);
    expect(await Bun.file(join(folder, "TaskBoard.md")).text()).not.toContain(
      "Ignored",
    );
  });

  test("falls back to the folder name for the board title", async () => {
    const { base, registry } = await makeRegistry();
    const project = await registry.add(join(base, "Plain Folder"));
    expect(project.name).toBe("Plain Folder");
  });

  test("assigns unique slug ids when folders share a basename", async () => {
    const { base, registry } = await makeRegistry();
    const first = await registry.add(join(base, "one", "alpha"));
    const second = await registry.add(join(base, "two", "alpha"));
    expect(first.id).toBe("alpha");
    expect(second.id).toBe("alpha-2");
  });

  test("resolves ids, names, directories and TaskBoard.md paths", async () => {
    const { base, registry } = await makeRegistry();
    const folder = join(base, "Website");
    await mkdir(folder);
    await writeFile(
      join(folder, "TaskBoard.md"),
      "# Marketing Site\n\n## To Do\n",
      "utf8",
    );
    await registry.add(folder);

    expect((await registry.resolve("website")).id).toBe("website");
    expect((await registry.resolve("Marketing Site")).id).toBe("website");
    expect((await registry.resolve("marketing site")).id).toBe("website");
    expect((await registry.resolve(folder)).id).toBe("website");
    expect((await registry.resolve(join(folder, "TaskBoard.md"))).id).toBe(
      "website",
    );

    await expect(registry.resolve("nope")).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(registry.resolve(join(base, "unregistered"))).rejects.toMatchObject(
      { code: "not_found" },
    );
  });

  test("requires an absolute folder path", async () => {
    const { registry } = await makeRegistry();
    await expect(registry.add("relative/folder")).rejects.toThrow("absolute");
    await expect(registry.add("")).rejects.toThrow("required");
  });

  test("persists projects.json and survives a reload", async () => {
    const { base, file, registry } = await makeRegistry();
    const folder = join(base, "Persisted");
    await registry.add(folder);

    const stored = JSON.parse(await Bun.file(file).text()) as {
      projects: Array<{ id: string; directory: string }>;
    };
    expect(stored.projects).toEqual([{ id: "persisted", directory: folder }]);

    const reopened = new ProjectRegistry({ file });
    expect((await reopened.list()).map((project) => project.id)).toEqual([
      "persisted",
    ]);
  });

  test("remove unregisters the project and keeps its board file", async () => {
    const { registry } = await makeRegistry();
    const base = await tempDir();
    dirs.push(base);
    const target = join(base, "Removable");
    const project = await registry.add(target);
    const boardPath = join(target, "TaskBoard.md");
    expect(await Bun.file(boardPath).exists()).toBe(true);

    await registry.remove(project.id);
    expect(await registry.list()).toEqual([]);
    expect(await Bun.file(boardPath).exists()).toBe(true);
    await expect(registry.resolve(project.id)).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(registry.remove("removable")).rejects.toMatchObject({
      code: "not_found",
    });
  });

  test("defaultEntry uses the only project, and asks when ambiguous or empty", async () => {
    const { base, registry } = await makeRegistry();
    await expect(registry.defaultEntry()).rejects.toMatchObject({
      code: "invalid",
    });

    const only = await registry.add(join(base, "Only"));
    expect((await registry.defaultEntry()).id).toBe(only.id);

    await registry.add(join(base, "Second"));
    await expect(registry.defaultEntry()).rejects.toThrow("Project is required");
  });
});

describe("projectSlug", () => {
  test("produces lowercase ids with dashes", () => {
    expect(projectSlug("Stock Agent")).toBe("stock-agent");
    expect(projectSlug("  spaced  name  ")).toBe("spaced-name");
    expect(projectSlug("中文")).toBe("project");
  });
});

describe("workspace.json migration", () => {
  test("registers boards under the old root once, then deletes the old file", async () => {
    const base = await tempDir();
    dirs.push(base);
    const root = join(base, "old-workspace");
    await mkdir(root, { recursive: true });
    await new BoardStore(root).init("Root Board");
    const nested = join(root, "group", "nested");
    await mkdir(nested, { recursive: true });
    await new BoardStore(nested).init("Nested Board");
    const ignored = join(root, "node_modules", "pkg");
    await mkdir(ignored, { recursive: true });
    await new BoardStore(ignored).init("Ignored");

    const workspaceFile = join(base, "workspace.json");
    const projectsFile = join(base, "projects.json");
    await writeFile(
      workspaceFile,
      JSON.stringify({ root }),
      "utf8",
    );

    expect(await migrateWorkspace({ workspaceFile, projectsFile })).toBe(true);
    expect(await Bun.file(workspaceFile).exists()).toBe(false);

    const registry = new ProjectRegistry({ file: projectsFile });
    const projects = await registry.list();
    expect(projects.map((project) => project.id)).toEqual([
      projectSlug("old-workspace"),
      "nested",
    ]);
    expect(projects[1]!.name).toBe("Nested Board");
  });

  test("does not migrate when projects.json already exists", async () => {
    const base = await tempDir();
    dirs.push(base);
    const root = join(base, "old-workspace");
    await mkdir(root, { recursive: true });
    await new BoardStore(root).init("Root Board");
    const workspaceFile = join(base, "workspace.json");
    const projectsFile = join(base, "projects.json");
    await writeFile(workspaceFile, JSON.stringify({ root }), "utf8");
    await writeFile(projectsFile, JSON.stringify({ projects: [] }), "utf8");

    expect(await migrateWorkspace({ workspaceFile, projectsFile })).toBe(false);
    expect(await Bun.file(workspaceFile).exists()).toBe(true);
  });
});
