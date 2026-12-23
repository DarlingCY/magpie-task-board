import { afterEach, describe, expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BoardStore } from "../src/core/store.ts";
import { BoardError } from "../src/core/types.ts";
import { cleanup, tempDir } from "./helpers.ts";

const NOW = "2026-12-08T12:00:00.000Z";
const dirs: string[] = [];

async function makeStore(numberingFile?: string) {
  const dir = await tempDir();
  dirs.push(dir);
  return new BoardStore(dir, {
    now: () => NOW,
    numberingFile: numberingFile ?? join(dir, "numbering.json"),
  });
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => cleanup(dir)));
});

describe("BoardStore", () => {
  test("initializes a board with a title and is idempotent", async () => {
    const store = await makeStore();
    expect(await store.exists()).toBe(false);
    const board = await store.init("Project X");
    expect(board.title).toBe("Project X");
    expect(await readFile(store.filePath, "utf8")).toContain("# Project X");
    const again = await store.init("Ignored");
    expect(again.title).toBe("Project X");
  });

  test("creates, updates, moves and deletes tasks", async () => {
    const store = await makeStore();
    const first = await store.createTask({
      title: "First",
      description: "Line one\nline two",
      priority: "high",
    });
    const second = await store.createTask({ title: "Second" });
    const third = await store.createTask({ title: "Third" });
    expect([first.id, second.id, third.id]).toEqual([
      "202612080001",
      "202612080002",
      "202612080003",
    ]);

    await store.updateTask(second.id, {
      title: "Second edited",
      status: "in-progress",
      description: "Changed",
    });
    await store.moveTask(third.id, "todo", 0);

    let board = await store.read();
    expect(board.tasks.map((task) => task.title)).toEqual([
      "Third",
      "First",
      "Second edited",
    ]);
    expect(board.tasks[2]!.status).toBe("in-progress");

    await store.moveTask(first.id, "confirm", 0);
    await store.deleteTask(third.id);
    board = await store.read();
    expect(board.tasks.map((task) => task.title)).toEqual(["First", "Second edited"]);
    expect(board.tasks[0]!.status).toBe("confirm");

    const raw = await readFile(store.filePath, "utf8");
    expect(raw).toContain("## Awaiting Confirmation");
    expect(raw).not.toContain("## Done");
    expect(raw).not.toContain("Third");
  });

  test("migrates a legacy Done section and is idempotent", async () => {
    const store = await makeStore();
    const legacy = `# Legacy Board

Keep this intro.

## To Do

### Write docs
- id: \`TASK-1\`
- priority: high
- created: 2026-12-01T08:00:00.000Z
- updated: 2026-12-02T09:30:00.000Z
- estimate: 2d

Explain the API.

#### Comments

- **2026-12-01T10:00:00.000Z** — Looks good
  Please add examples.

## In Progress

### Build UI
- id: \`TASK-2\`
- created: 2026-12-02T08:00:00.000Z
- updated: 2026-12-02T08:00:00.000Z

## Done

### Kickoff
- id: \`TASK-3\`
- created: 2026-12-01T07:00:00.000Z
- updated: 2026-12-01T07:00:00.000Z

#### Comments

- **2026-12-01T07:30:00.000Z** — Shipped
`;
    await writeFile(store.filePath, legacy, "utf8");

    expect(await store.migrateLegacyStatuses()).toBe(true);
    const text = await readFile(store.filePath, "utf8");
    expect(text).not.toContain("## Done");
    expect(text).not.toContain("Kickoff");
    expect(text).not.toContain("Shipped");
    expect(text).toContain("# Legacy Board");
    expect(text).toContain("Keep this intro.");
    expect(text).toContain("## To Do");
    expect(text).toContain("## In Progress");
    expect(text).toContain("### Write docs");
    expect(text).toContain("- id: \`TASK-1\`");
    expect(text).toContain("- estimate: 2d");
    expect(text).toContain("Please add examples.");

    const board = await store.read();
    expect(board.tasks.map((task) => [task.id, task.title, task.status])).toEqual([
      ["TASK-1", "Write docs", "todo"],
      ["TASK-2", "Build UI", "in-progress"],
    ]);
    expect(board.tasks[0]!.comments.map((comment) => comment.body)).toEqual([
      "Looks good\nPlease add examples.",
    ]);
    expect(board.tasks[0]!.extra).toEqual({ estimate: "2d" });

    expect(await store.migrateLegacyStatuses()).toBe(false);
    expect(await readFile(store.filePath, "utf8")).toBe(text);
  });

  test("migration leaves current and missing boards alone", async () => {
    const store = await makeStore();
    expect(await store.migrateLegacyStatuses()).toBe(false);
    expect(await store.exists()).toBe(false);

    await store.init("Current");
    await store.createTask({ title: "Keep" });
    const before = await readFile(store.filePath, "utf8");
    expect(await store.migrateLegacyStatuses()).toBe(false);
    expect(await readFile(store.filePath, "utf8")).toBe(before);
  });

  test("issues ids from one shared sequence and migrates legacy ids", async () => {
    const store = await makeStore();
    const numberingFile = join(store.directory, "numbering.json");
    expect((await store.createTask({ title: "First" })).id).toBe(
      "202612080001",
    );
    const other = await makeStore(numberingFile);
    expect((await other.createTask({ title: "Other" })).id).toBe(
      "202612080002",
    );

    await writeFile(
      store.filePath,
      "# Legacy\n\n## To Do\n\n### Old\n- id: t_legacy1\n- created: 2026-12-01T00:00:00.000Z\n- updated: 2026-12-01T00:00:00.000Z\n",
      "utf8",
    );
    const board = await store.read();
    expect(board.tasks[0]!.id).toBe("TASK-1");
    await store.updateTask("TASK-1", { title: "Old edited" });
    const text = await readFile(store.filePath, "utf8");
    expect(text).toContain("- id: `TASK-1`");
    expect(text).not.toContain("t_legacy1");
  });

  test("adds comments with ids that survive a re-read and can be deleted", async () => {
    const store = await makeStore();
    const task = await store.createTask({ title: "Discuss" });
    const comment = await store.addComment(
      task.id,
      "First thought\nwith a second line",
    );

    const board = await store.read();
    expect(board.tasks[0]!.comments[0]!.id).toBe(comment.id);
    expect(board.tasks[0]!.comments[0]!.body).toBe(
      "First thought\nwith a second line",
    );

    await store.deleteComment(task.id, comment.id);
    expect((await store.read()).tasks[0]!.comments).toEqual([]);
  });

  test("serializes concurrent writes without losing tasks", async () => {
    const store = await makeStore();
    await store.init("Concurrent");
    await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        store.createTask({ title: `Task ${index}` }),
      ),
    );
    const board = await store.read();
    expect(board.tasks).toHaveLength(10);
    expect(new Set(board.tasks.map((task) => task.id)).size).toBe(10);
  });

  test("preserves hand-written title, intro and tasks", async () => {
    const store = await makeStore();
    await writeFile(
      store.filePath,
      "# Hand Made\n\nKeep this note.\n\n## To Do\n\n### Existing\n- id: t_existing\n\nBody text.\n",
      "utf8",
    );
    await store.createTask({ title: "Added" });
    const board = await store.read();
    expect(board.title).toBe("Hand Made");
    expect(board.intro).toBe("Keep this note.");
    expect(board.tasks.map((task) => task.title)).toEqual(["Existing", "Added"]);
    expect(board.tasks.map((task) => task.id)).toEqual([
      "TASK-1",
      "202612080001",
    ]);
    expect(board.tasks[0]!.description).toBe("Body text.");
  });

  test("reports validation and lookup failures", async () => {
    const store = await makeStore();
    await store.init("Errors");

    await expect(store.createTask({ title: "   " })).rejects.toBeInstanceOf(BoardError);
    await expect(
      store.createTask({ title: "Bad", status: "nope" as never }),
    ).rejects.toBeInstanceOf(BoardError);
    await expect(store.updateTask("t_missing", { title: "X" })).rejects.toThrow(
      "not found",
    );
    await expect(store.updateTask("t_missing", {})).rejects.toThrow(
      "No task fields",
    );
    await expect(store.deleteComment("t_missing", "c_missing")).rejects.toThrow(
      "not found",
    );

    const task = await store.createTask({ title: "Valid" });
    await expect(
      store.deleteComment(task.id, "c_missing"),
    ).rejects.toThrow("Comment c_missing not found");
  });

  test("does not create a board for an update on a missing file", async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const store = new BoardStore(dir);
    await expect(store.updateTask("t_x", { title: "Nope" })).rejects.toThrow(
      "No TaskBoard.md",
    );
    expect(await store.exists()).toBe(false);
  });
});
