import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BoardStore } from "../src/core/store.ts";
import { TaskBoardWorkspace } from "../src/core/projects.ts";
import { cleanup, tempDir } from "./helpers.ts";

const dirs: string[] = [];

async function makeWorkspace() {
  const dir = await tempDir();
  dirs.push(dir);
  return new TaskBoardWorkspace(dir);
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => cleanup(dir)));
});

describe("workspace project discovery", () => {
  test("discovers root and nested boards and skips dependency folders", async () => {
    const workspace = await makeWorkspace();
    const rootStore = new BoardStore(workspace.root);
    await rootStore.init("Root Board");
    await rootStore.createTask({ title: "Root task" });

    const nested = await workspace.createProject("Nested", "group/nested");
    const nestedStore = new BoardStore(join(workspace.root, "group/nested"));
    await nestedStore.createTask({ title: "Nested task", status: "done" });

    const ignored = join(workspace.root, "node_modules", "pkg");
    await mkdir(ignored, { recursive: true });
    await new BoardStore(ignored).init("Ignored");

    const projects = await workspace.listProjects();
    expect(projects.map((project) => project.id)).toEqual([".", "group/nested"]);
    expect(projects[0]!.name).toBe("Root Board");
    expect(projects[0]!.counts.total).toBe(1);
    expect(projects[1]!.id).toBe(nested.id);
    expect(projects[1]!.counts.done).toBe(1);
  });

  test("creates a project directory and board, rejecting duplicates and escapes", async () => {
    const workspace = await makeWorkspace();
    const project = await workspace.createProject("My Project");
    expect(project.id).toBe("my-project");
    expect(project.boardPath).toBe(join(workspace.root, "my-project", "TaskBoard.md"));
    expect(project.counts.total).toBe(0);

    await expect(workspace.createProject("Again", "my-project")).rejects.toThrow(
      "already exists",
    );
    await expect(workspace.createProject("Escape", "../outside")).rejects.toThrow(
      "inside the workspace",
    );
  });

  test("resolves board ids, directories and TaskBoard.md paths", async () => {
    const workspace = await makeWorkspace();
    await workspace.createProject("Resolved");

    expect(workspace.resolveReference("resolved").id).toBe("resolved");
    expect(workspace.resolveReference("resolved/TaskBoard.md").id).toBe("resolved");
    expect(workspace.resolveReference(".").id).toBe(".");
    expect(
      workspace.resolveReference(join(workspace.root, "resolved", "TaskBoard.md")).id,
    ).toBe("resolved");
    expect(() => workspace.resolveReference("..")).toThrow("escapes the workspace");
  });

  test("includes projects whose files were written by hand", async () => {
    const workspace = await makeWorkspace();
    await mkdir(join(workspace.root, "manual"), { recursive: true });
    await writeFile(
      join(workspace.root, "manual", "TaskBoard.md"),
      "# Manual Board\n\n## To Do\n\n### Hand task\n",
      "utf8",
    );
    const projects = await workspace.listProjects();
    expect(projects).toHaveLength(1);
    expect(projects[0]!.id).toBe("manual");
    expect(projects[0]!.name).toBe("Manual Board");
    expect(projects[0]!.counts.todo).toBe(1);
  });
});
