import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  CLIPBOARD_ASSET_MANIFEST,
  CLIPBOARD_IMAGE_LIMIT,
  readClipboardAssetManifest,
  saveClipboardAssets,
} from "../src/core/assets.ts";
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

  test("stores pasted screenshots with a manifest record and reuses them", async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );

    const first = await saveClipboardAssets(
      dir,
      [{ bytes: png }],
      { surface: "description", now: () => NOW },
    );
    expect(first).toHaveLength(1);
    const asset = first[0]!;
    expect(asset.path).toMatch(
      /^\.taskboard\/assets\/screenshot-20261208-120000-[0-9a-f]{16}\.png$/,
    );
    expect(asset.createdAt).toBe(NOW);
    expect(asset.type).toBe("image/png");
    expect(asset.bytes).toBe(png.byteLength);
    expect((await readFile(join(dir, asset.path))).equals(png)).toBe(true);

    const manifest = JSON.parse(
      await readFile(join(dir, CLIPBOARD_ASSET_MANIFEST), "utf8"),
    );
    expect(manifest).toEqual({
      version: 1,
      assets: [
        {
          path: asset.path,
          createdAt: NOW,
          sha256: asset.sha256,
          bytes: png.byteLength,
          type: "image/png",
          source: "clipboard-description",
        },
      ],
    });
    expect(await readClipboardAssetManifest(dir)).toEqual([
      {
        path: asset.path,
        createdAt: NOW,
        sha256: asset.sha256,
        bytes: png.byteLength,
        type: "image/png",
        source: "clipboard-description",
      },
    ]);

    const again = await saveClipboardAssets(
      dir,
      [{ bytes: png }],
      { surface: "comment", now: () => "2026-12-09T00:00:00.000Z" },
    );
    expect(again[0]!.path).toBe(asset.path);
    expect(again[0]!.createdAt).toBe(NOW);
    expect(
      JSON.parse(await readFile(join(dir, CLIPBOARD_ASSET_MANIFEST), "utf8"))
        .assets,
    ).toHaveLength(1);
  });

  test("never overwrites a manual file with a matching name", async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7]);
    const sha = createHash("sha256").update(png).digest("hex");
    const manualPath = join(
      dir,
      ".taskboard",
      "assets",
      `screenshot-20261208-120000-${sha.slice(0, 16)}.png`,
    );
    await mkdir(join(dir, ".taskboard", "assets"), { recursive: true });
    await writeFile(manualPath, "manual", "utf8");

    const saved = await saveClipboardAssets(dir, [{ bytes: png }], {
      surface: "description",
      now: () => NOW,
    });
    expect(saved[0]!.path).not.toBe(
      `.taskboard/assets/screenshot-20261208-120000-${sha.slice(0, 16)}.png`,
    );
    expect(saved[0]!.path).toMatch(
      new RegExp(
        `^\\.taskboard/assets/screenshot-20261208-120000-${sha.slice(0, 16)}-1\\.png$`,
      ),
    );
    expect(await readFile(manualPath, "utf8")).toBe("manual");
    expect((await readFile(join(dir, saved[0]!.path))).equals(png)).toBe(true);
  });

  test("rejects fake, oversized and over-total screenshots before writing", async () => {
    const dir = await tempDir();
    dirs.push(dir);
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 3]);

    await expect(
      saveClipboardAssets(dir, [{ bytes: Buffer.from("<html></html>") }], {
        surface: "description",
      }),
    ).rejects.toThrow("PNG");
    await expect(
      saveClipboardAssets(
        dir,
        [{ bytes: Buffer.concat([png, Buffer.alloc(CLIPBOARD_IMAGE_LIMIT)]) }],
        { surface: "description" },
      ),
    ).rejects.toThrow("10 MB");
    const large = Buffer.concat([png, Buffer.alloc(7 * 1024 * 1024)]);
    await expect(
      saveClipboardAssets(
        dir,
        [{ bytes: large }, { bytes: large }, { bytes: large }],
        { surface: "description" },
      ),
    ).rejects.toThrow("20 MB");
    expect(await stat(join(dir, ".taskboard")).catch(() => null)).toBeNull();
  });

  test("refuses an assets directory linked outside the project", async () => {
    const base = await tempDir();
    dirs.push(base);
    const project = join(base, "project");
    const outside = join(base, "outside");
    await mkdir(join(project, ".taskboard"), { recursive: true });
    await mkdir(outside, { recursive: true });
    let linked = false;
    try {
      await symlink(outside, join(project, ".taskboard", "assets"), "junction");
      linked = true;
    } catch {
      // Creating a link can need privileges on some Windows setups.
    }
    if (!linked) return;

    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 4]);
    await expect(
      saveClipboardAssets(project, [{ bytes: png }], { surface: "description" }),
    ).rejects.toThrow("符号链接");
    expect(await stat(join(outside, "manifest.json")).catch(() => null)).toBeNull();
  });

  test("rejects draft screenshot references in descriptions and comments", async () => {
    const store = await makeStore();
    await store.init("Drafts");
    const pending = "![截图 1](.taskboard/assets/pending-abc.png)";
    await expect(
      store.createTask({ title: "New", description: pending }),
    ).rejects.toThrow("尚未写入项目");
    const task = await store.createTask({ title: "Existing" });
    await expect(store.addComment(task.id, pending)).rejects.toThrow(
      "尚未写入项目",
    );
    expect((await store.readTask(task.id)).comments).toHaveLength(0);

    const saved = await store.createTask({
      title: "Saved",
      description: "![截图 1](.taskboard/assets/screenshot-20261208-120000-abcdef0123456789.png)",
    });
    expect(saved.description).toContain(".taskboard/assets/screenshot-");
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
