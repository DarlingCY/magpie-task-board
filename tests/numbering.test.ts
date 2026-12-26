import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  beijingDate,
  isDateTaskId,
  TaskNumberSequence,
} from "../src/core/numbering.ts";
import { BoardStore } from "../src/core/store.ts";
import { TaskBoardService } from "../src/core/service.ts";
import { createMcpHandler } from "../src/mcp/server.ts";
import { BoardError, type BoardView, type Task } from "../src/core/types.ts";
import { cleanup, tempDir } from "./helpers.ts";

/** Noon in Beijing on 2026-12-23. */
const CLOCK = "2026-12-23T04:00:00.000Z";
const dirs: string[] = [];

async function makeRoot(): Promise<string> {
  const root = await tempDir("taskboard-numbering-");
  dirs.push(root);
  return root;
}

function makeStore(
  root: string,
  name: string,
  numberingFile: string,
  now: () => string = () => CLOCK,
): BoardStore {
  return new BoardStore(join(root, name), { now, numberingFile });
}

interface ChildResult {
  code: number;
  stdout: string;
  stderr: string;
}

function runChild(
  args: string[],
  env: Record<string, string>,
): Promise<ChildResult> {
  const { promise, resolve, reject } = Promise.withResolvers<ChildResult>();
  const child = spawn(process.execPath, args, {
    env: { ...process.env, ...env },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  child.on("error", reject);
  child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
  return promise;
}

async function writeChildScript(root: string, name: string, body: string): Promise<string> {
  const file = join(root, name);
  const storeUrl = pathToFileURL(
    join(import.meta.dir, "..", "src", "core", "store.ts"),
  ).href;
  await writeFile(
    file,
    `import { BoardStore } from ${JSON.stringify(storeUrl)};\n${body}`,
    "utf8",
  );
  return file;
}

function describeError(error: unknown): BoardError {
  expect(error).toBeInstanceOf(BoardError);
  return error as BoardError;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => cleanup(dir)));
});

describe("task numbering", () => {
  test("issues one Beijing daily sequence across projects without reading the boards", async () => {
    const root = await makeRoot();
    const numberingFile = join(root, "numbering.json");
    const a = makeStore(root, "a", numberingFile);
    const b = makeStore(root, "b", numberingFile);

    await a.readState();
    await b.readState();
    expect((await a.createTask({ title: "A1" })).id).toBe("202612230001");
    expect((await b.createTask({ title: "B1" })).id).toBe("202612230002");
    expect((await a.createTask({ title: "A2" })).id).toBe("202612230003");

    expect(JSON.parse(await readFile(numberingFile, "utf8"))).toEqual({
      date: "20261223",
      last: 3,
    });
  });

  test("shares the sequence between services with different project registries", async () => {
    const root = await makeRoot();
    const numberingFile = join(root, "numbering.json");
    const first = new TaskBoardService({
      projectsFile: join(root, "first.json"),
      now: () => CLOCK,
      numberingFile,
    });
    await first.addProject(join(root, "alpha"));
    const second = new TaskBoardService({
      projectsFile: join(root, "second.json"),
      now: () => CLOCK,
      numberingFile,
    });
    const beta = await second.addProject(join(root, "beta"));

    expect((await first.createTask(undefined, { title: "Alpha" })).id).toBe(
      "202612230001",
    );
    expect((await second.createTask(beta.id, { title: "Beta" })).id).toBe(
      "202612230002",
    );
    expect((await first.createTask(undefined, { title: "Alpha 2" })).id).toBe(
      "202612230003",
    );
  });

  test("never reuses a number after deletion, completion, a wiped board or a restart", async () => {
    const root = await makeRoot();
    const numberingFile = join(root, "numbering.json");
    let store = makeStore(root, "board", numberingFile);
    await store.createTask({ title: "One" });
    const second = await store.createTask({ title: "Two" });
    expect(second.id).toBe("202612230002");
    await store.deleteTask(second.id);
    expect((await store.createTask({ title: "Three" })).id).toBe("202612230003");

    const service = new TaskBoardService({
      projects: [{ directory: store.directory }],
      now: () => CLOCK,
      numberingFile,
    });
    const running = await service.createTask(undefined, { title: "Four" });
    await service.startTask(undefined, running.id);
    const submitted = await service.submitTask(undefined, running.id);
    expect(submitted.status).toBe("acceptance");
    expect((await service.submitTask(undefined, running.id)).status).toBe(
      "acceptance",
    );
    await expect(
      service.completeTask(undefined, running.id),
    ).rejects.toBeInstanceOf(BoardError);
    const completed = await service.completeTask(undefined, running.id, {
      userConfirmed: true,
    });
    expect(completed.id).toBe("202612230004");
    expect(completed.status).toBe("acceptance");
    expect((await service.createTask(undefined, { title: "Five" })).id).toBe(
      "202612230005",
    );

    store = makeStore(root, "board", numberingFile);
    expect((await store.createTask({ title: "Six" })).id).toBe("202612230006");

    await rm(store.filePath, { force: true });
    expect((await store.createTask({ title: "Seven" })).id).toBe("202612230007");
  });

  test("switches to the next Beijing day at 16:00 UTC and ignores the host zone", async () => {
    expect(beijingDate("2026-12-23T15:59:59.000Z")).toBe("20261223");
    expect(beijingDate("2026-12-23T15:59:59.999Z")).toBe("20261223");
    expect(beijingDate("2026-12-23T16:00:00.000Z")).toBe("20261224");

    const root = await makeRoot();
    const numberingFile = join(root, "numbering.json");
    let clock = "2026-12-23T15:59:59.000Z";
    const store = makeStore(root, "board", numberingFile, () => clock);
    expect((await store.createTask({ title: "Late" })).id).toBe("202612230001");
    clock = "2026-12-23T16:00:00.000Z";
    expect((await store.createTask({ title: "Early" })).id).toBe(
      "202612240001",
    );

    const script = await writeChildScript(
      root,
      "tz.ts",
      `const [directory, numbering, now] = process.argv.slice(2);
const child = new BoardStore(directory, { now: () => now, numberingFile: numbering });
const task = await child.createTask({ title: "tz" });
console.log(JSON.stringify({ id: task.id, offset: new Date().getTimezoneOffset() }));
`,
    );
    const instant = "2026-12-23T16:00:00.000Z";
    const utc = await runChild(
      [script, join(root, "utc"), join(root, "utc.json"), instant],
      { TZ: "UTC" },
    );
    const losAngeles = await runChild(
      [script, join(root, "la"), join(root, "la.json"), instant],
      { TZ: "America/Los_Angeles" },
    );
    expect(utc.code).toBe(0);
    expect(losAngeles.code).toBe(0);
    expect(JSON.parse(utc.stdout).id).toBe("202612240001");
    expect(JSON.parse(losAngeles.stdout).id).toBe("202612240001");
    expect(JSON.parse(losAngeles.stdout).offset).not.toBe(
      JSON.parse(utc.stdout).offset,
    );
  }, 60_000);

  test("refuses the 10,000th id of a day without writing a partial task", async () => {
    const root = await makeRoot();
    const numberingFile = join(root, "numbering.json");
    await writeFile(
      numberingFile,
      `${JSON.stringify({ date: "20261223", last: 9999 })}\n`,
      "utf8",
    );
    const store = makeStore(root, "board", numberingFile);
    await store.init("Full");
    const before = await readFile(store.filePath, "utf8");

    const error = describeError(
      await store.createTask({ title: "Blocked" }).catch((value) => value),
    );
    expect(error.code).toBe("exhausted");
    expect(error.message).toContain("9999");
    expect(error.message).toContain("20261223");
    expect(await readFile(store.filePath, "utf8")).toBe(before);
    expect((await store.read()).tasks).toEqual([]);
    expect(JSON.parse(await readFile(numberingFile, "utf8"))).toEqual({
      date: "20261223",
      last: 9999,
    });
  });

  test("fails clearly on a damaged or unwritable counter instead of resetting", async () => {
    const root = await makeRoot();
    const numberingFile = join(root, "numbering.json");
    const store = makeStore(root, "board", numberingFile);
    await store.init("Broken");
    const before = await readFile(store.filePath, "utf8");

    await writeFile(numberingFile, "{not json", "utf8");
    let error = describeError(
      await store.createTask({ title: "Bad" }).catch((value) => value),
    );
    expect(error.code).toBe("invalid");
    expect(error.message).toContain("Refusing to reset");

    await writeFile(
      numberingFile,
      `${JSON.stringify({ date: "20261223", last: 10000 })}\n`,
      "utf8",
    );
    error = describeError(
      await store.createTask({ title: "Bad" }).catch((value) => value),
    );
    expect(error.code).toBe("invalid");
    expect(error.message).toContain("damaged");

    await writeFile(
      numberingFile,
      `${JSON.stringify({ date: "20261225", last: 1 })}\n`,
      "utf8",
    );
    error = describeError(
      await store.createTask({ title: "Bad" }).catch((value) => value),
    );
    expect(error.code).toBe("invalid");
    expect(error.message).toContain("clock moved backwards");

    expect(await readFile(store.filePath, "utf8")).toBe(before);

    await writeFile(join(root, "blocked"), "not a folder", "utf8");
    const unreachable = makeStore(
      root,
      "board",
      join(root, "blocked", "numbering.json"),
    );
    await expect(
      unreachable.createTask({ title: "No counter" }),
    ).rejects.toBeInstanceOf(BoardError);
    expect((await store.read()).tasks).toEqual([]);
  });

  test("keeps ids unique when separate processes create tasks concurrently", async () => {
    const root = await makeRoot();
    const numberingFile = join(root, "numbering.json");
    const script = await writeChildScript(
      root,
      "create-many.ts",
      `const [directory, numbering, now, count] = process.argv.slice(2);
const child = new BoardStore(directory, { now: () => now, numberingFile: numbering });
const ids = [];
for (let index = 0; index < Number(count); index += 1) {
  ids.push((await child.createTask({ title: "Task " + index })).id);
}
console.log(JSON.stringify({ ids }));
`,
    );
    const results = await Promise.all(
      Array.from({ length: 4 }, (_, index) =>
        runChild(
          [script, join(root, `process-${index}`), numberingFile, CLOCK, "10"],
          {},
        ),
      ),
    );
    const ids: string[] = [];
    for (const result of results) {
      expect(result.stderr).toBe("");
      expect(result.code).toBe(0);
      ids.push(...(JSON.parse(result.stdout).ids as string[]));
    }
    expect(ids).toHaveLength(40);
    expect(new Set(ids).size).toBe(40);
    expect([...ids].sort()).toEqual(
      Array.from(
        { length: 40 },
        (_, index) => `20261223${String(index + 1).padStart(4, "0")}`,
      ),
    );
  }, 60_000);

  test("keeps a legacy id valid while new tasks take date ids", async () => {
    const root = await makeRoot();
    const numberingFile = join(root, "numbering.json");
    const store = makeStore(root, "board", numberingFile);
    await store.init("Mixed");
    await writeFile(
      store.filePath,
      "# Mixed\n\n## To Do\n\n### Old\n- id: `TASK-1`\n",
      "utf8",
    );

    const created = await store.createTask({ title: "New" });
    expect(created.id).toBe("202612230001");
    await store.updateTask("TASK-1", { title: "Old edited" });
    await store.addComment("TASK-1", "Still here");
    const board = await store.read();
    expect(board.tasks.map((task) => task.id)).toEqual([
      "TASK-1",
      "202612230001",
    ]);
    const text = await readFile(store.filePath, "utf8");
    expect(text).toContain("- id: `TASK-1`");
    expect(text).toContain("- id: `202612230001`");
  });

  test("reports the same date id on the page view, over MCP and in the file", async () => {
    const root = await makeRoot();
    const numberingFile = join(root, "numbering.json");
    const service = new TaskBoardService({
      projects: [{ directory: join(root, "board") }],
      now: () => CLOCK,
      numberingFile,
    });
    const handler = createMcpHandler({ service });
    const response = await handler({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "create_task", arguments: { title: "Shared" } },
    });
    const result = response!.result as {
      content: Array<{ text: string }>;
      isError?: boolean;
    };
    expect(Boolean(result.isError)).toBe(false);
    const created = JSON.parse(result.content[0]!.text) as Task;
    expect(created.id).toBe("202612230001");

    const view = (await service.getBoard()) as BoardView;
    expect(view.columns.flatMap((column) => column.tasks).map((task) => task.id)).toEqual([
      "202612230001",
    ]);
    const text = await readFile(
      join(root, "board", "TaskBoard.md"),
      "utf8",
    );
    expect(text).toContain("- id: `202612230001`");

    const resolved = await service.resolve();
    const moved = await resolved.store.moveTask(created.id, "in-progress");
    expect(moved.id).toBe("202612230001");
    const comment = await service.addComment(undefined, created.id, "Note");
    expect(comment.id.startsWith("c_")).toBe(true);
    const submitted = await service.submitTask(undefined, created.id);
    expect(submitted.id).toBe("202612230001");
    expect(submitted.status).toBe("acceptance");
    const finalView = await service.getBoard();
    expect(finalView.columns[3]!.tasks).toEqual([submitted]);
    expect(submitted.comments[0]!.id).toBe(comment.id);
  });

  test("recognizes only well-formed date ids", () => {
    expect(isDateTaskId("202612230001")).toBe(true);
    expect(isDateTaskId("202612239999")).toBe(true);
    expect(isDateTaskId("202612230000")).toBe(false);
    expect(isDateTaskId("202613990001")).toBe(false);
    expect(isDateTaskId("202602300001")).toBe(false);
    expect(isDateTaskId("TASK-1")).toBe(false);
    expect(isDateTaskId("20261223001")).toBe(false);
    expect(isDateTaskId("2026122300012")).toBe(false);
  });

  test("keeps the sequence independent of a board's own ids", async () => {
    const root = await makeRoot();
    const numberingFile = join(root, "numbering.json");
    const sequence = new TaskNumberSequence({
      file: numberingFile,
      now: () => CLOCK,
    });
    expect(await sequence.next()).toBe("202612230001");
    expect(await sequence.next()).toBe("202612230002");
    expect(
      await new TaskNumberSequence({ file: numberingFile, now: () => CLOCK }).next(),
    ).toBe("202612230003");
  });
});
