import { afterEach, describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createMcpHandler } from "../src/mcp/server.ts";
import { LATEST_PROTOCOL_VERSION } from "../src/mcp/protocol.ts";
import type { RpcResponse } from "../src/mcp/protocol.ts";
import { TaskBoardService } from "../src/core/service.ts";
import {
  readClipboardAssetManifest,
  saveClipboardAssets,
} from "../src/core/assets.ts";
import type { BoardView, Comment, ProjectInfo, Task } from "../src/core/types.ts";
import { cleanup, tempDir } from "./helpers.ts";

const dirs: string[] = [];
let nextId = 1;

type Handler = (message: unknown) => Promise<RpcResponse | null>;

async function makeHandler() {
  const root = await tempDir();
  dirs.push(root);
  const service = new TaskBoardService({ projects: [{ directory: root }] });
  const handler = createMcpHandler({ service });
  return { root, handler };
}

async function callTool(
  handler: Handler,
  name: string,
  args: Record<string, unknown> = {},
) {
  const response = await handler({
    jsonrpc: "2.0",
    id: nextId++,
    method: "tools/call",
    params: { name, arguments: args },
  });
  expect(response).not.toBeNull();
  const result = response!.result as {
    content: Array<{ type: string; text: string }>;
    isError?: boolean;
  };
  const text = result.content[0]!.text;
  return {
    isError: Boolean(result.isError),
    text,
    data: result.isError ? null : JSON.parse(text),
  };
}

async function created(handler: Handler, title: string): Promise<Task> {
  const result = await callTool(handler, "create_task", { title });
  expect(result.isError).toBe(false);
  return result.data as Task;
}

async function boardTask(handler: Handler, taskId: string): Promise<Task> {
  const view = (await callTool(handler, "get_board")).data as BoardView;
  const task = view.columns
    .flatMap((column) => column.tasks)
    .find((item) => item.id === taskId);
  expect(task).toBeDefined();
  return task!;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => cleanup(dir)));
});

describe("MCP protocol", () => {
  test("initializes and lists the board tools", async () => {
    const { handler } = await makeHandler();
    const init = await handler({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "1.0.0" },
      },
    });
    const result = init!.result as Record<string, unknown>;
    expect(result.protocolVersion).toBe("2025-06-18");
    expect((result.serverInfo as Record<string, unknown>).name).toBe(
      "magpie-task-board",
    );
    expect(String(result.instructions)).toContain("start_task");
    expect(String(result.instructions)).toContain("request_confirmation");
    expect(String(result.instructions)).toContain("confirm_task");
    expect(String(result.instructions)).toContain("submit_task");
    expect(String(result.instructions)).toContain("reject_task");
    expect(String(result.instructions)).toContain("complete_task");
    expect(String(result.instructions)).toContain("userConfirmed");
    expect(String(result.instructions)).toContain("acceptance");

    const list = await handler({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const tools = (
      list!.result as {
        tools: Array<{
          name: string;
          annotations?: {
            destructiveHint?: boolean;
            idempotentHint?: boolean;
            openWorldHint?: boolean;
          };
        }>;
      }
    ).tools;
    expect(tools.map((tool) => tool.name)).toEqual([
      "list_projects",
      "get_board",
      "create_project",
      "create_task",
      "update_task",
      "delete_task",
      "add_comment",
      "start_task",
      "request_confirmation",
      "confirm_task",
      "submit_task",
      "reject_task",
      "complete_task",
    ]);

    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    expect(byName.get("submit_task")!.annotations).toEqual({
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(byName.get("reject_task")!.annotations).toEqual({
      destructiveHint: false,
      openWorldHint: false,
    });
    expect(byName.get("complete_task")!.annotations).toEqual({
      destructiveHint: true,
      openWorldHint: false,
    });
  });

  test("ignores notifications and rejects unknown tools", async () => {
    const { handler } = await makeHandler();
    expect(
      await handler({ jsonrpc: "2.0", method: "notifications/initialized" }),
    ).toBeNull();

    const unknown = await handler({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "nope", arguments: {} },
    });
    expect(unknown!.error?.code).toBe(-32602);

    const removed = await handler({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: {
        name: "move_task",
        arguments: { taskId: "TASK-1", status: "todo" },
      },
    });
    expect(removed!.error?.code).toBe(-32602);
  });

  test("creates and edits a task through tool calls", async () => {
    const { handler, root } = await makeHandler();
    const task = await created(handler, "Ship the board");
    expect(task.title).toBe("Ship the board");
    expect(task.status).toBe("todo");

    const comment = await callTool(handler, "add_comment", {
      taskId: task.id,
      body: "Looks ready",
    });
    const added = comment.data as Comment;
    expect(added.body).toBe("Looks ready");

    const updated = await callTool(handler, "update_task", {
      taskId: task.id,
      title: "Ship the board today",
      priority: "medium",
    });
    const edited = updated.data as Task;
    expect(edited.title).toBe("Ship the board today");

    const board = await callTool(handler, "get_board");
    const view = board.data as BoardView;
    expect(view.exists).toBe(true);
    expect(view.columns[1]!.tasks[0]!.comments).toHaveLength(1);
    expect(view.project.counts.todo).toBe(1);

    const projects = await callTool(handler, "list_projects");
    const listed = projects.data as { projects: ProjectInfo[]; root?: unknown };
    expect(listed.root).toBeUndefined();
    expect(listed.projects).toHaveLength(1);
    expect(view.project.id).toBe(listed.projects[0]!.id);

    const removedComment = await handler({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "delete_comment",
        arguments: {
          taskId: task.id,
          commentId: (await boardTask(handler, task.id)).comments[0]!.id,
        },
      },
    });
    expect(removedComment!.error?.code).toBe(-32602);
    const deleted = await callTool(handler, "delete_task", { taskId: task.id });
    expect(deleted.isError).toBe(false);

    const empty = await handler({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "get_board", arguments: {} },
    });
    expect(
      (empty!.result as { structuredContent?: unknown }).structuredContent,
    ).toBeUndefined();
    expect(await Bun.file(join(root, "TaskBoard.md")).text()).toContain("# ");
  });

  test("returns tool errors as content, not protocol errors", async () => {
    const { handler } = await makeHandler();
    const invalid = await callTool(handler, "create_task", {});
    expect(invalid.isError).toBe(true);
    expect(invalid.text).toContain("title");

    await callTool(handler, "create_task", { title: "Present" });
    const missing = await callTool(handler, "update_task", {
      taskId: "t_missing",
      title: "Nope",
    });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain("not found");

    const unknownProject = await callTool(handler, "get_board", {
      project: "nope",
    });
    expect(unknownProject.isError).toBe(true);
    expect(unknownProject.text).toContain("Unknown project");
  });

  test("registers and resolves multiple projects", async () => {
    const { handler, root } = await makeHandler();
    const project = await callTool(handler, "create_project", {
      directory: join(root, "alpha"),
      name: "Alpha",
    });
    const registered = project.data as ProjectInfo;
    expect(registered.id).toBe("alpha");
    expect(registered.name).toBe("Alpha");

    const task = await callTool(handler, "create_task", {
      project: "alpha",
      title: "Alpha task",
    });
    expect(task.isError).toBe(false);

    const byName = await callTool(handler, "get_board", { project: "Alpha" });
    const alpha = byName.data as BoardView;
    expect(alpha.project.id).toBe("alpha");
    expect(alpha.columns[1]!.tasks).toHaveLength(1);

    const missing = await callTool(handler, "create_project", { name: "No dir" });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain("directory");
  });
});

describe("MCP task workflow", () => {
  test("start_task moves todo to in-progress and is a no-op when already there", async () => {
    const { handler } = await makeHandler();
    const task = await created(handler, "Ship it");

    const started = await callTool(handler, "start_task", { taskId: task.id });
    expect(started.isError).toBe(false);
    const working = started.data as Task;
    expect(working.status).toBe("in-progress");

    const again = await callTool(handler, "start_task", { taskId: task.id });
    expect(again.isError).toBe(false);
    const unchanged = again.data as Task;
    expect(unchanged.status).toBe("in-progress");

    const view = (await callTool(handler, "get_board")).data as BoardView;
    expect(view.columns[0]!.tasks).toHaveLength(0);
    expect(view.columns[1]!.tasks).toHaveLength(0);
    expect(view.columns[2]!.tasks).toHaveLength(1);
  });

  test("confirm_task moves a confirm task to todo after the user answers", async () => {
    const { handler } = await makeHandler();
    const task = await created(handler, "Ask first");
    const asked = await callTool(handler, "request_confirmation", {
      taskId: task.id,
      question: "Should the button move to the header?",
    });
    const waiting = asked.data as Task;
    expect(waiting.status).toBe("confirm");

    const blocked = await callTool(handler, "start_task", { taskId: task.id });
    expect(blocked.isError).toBe(true);
    expect(blocked.text).toContain("confirm_task");
    expect((await boardTask(handler, task.id)).status).toBe("confirm");

    const legacy = await callTool(handler, "start_task", {
      taskId: task.id,
      userConfirmed: true,
    });
    expect(legacy.isError).toBe(true);
    expect(legacy.text).toContain("confirm_task");
    expect((await boardTask(handler, task.id)).status).toBe("confirm");

    const missing = await callTool(handler, "confirm_task", {
      taskId: task.id,
    });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain("userConfirmed");
    expect((await boardTask(handler, task.id)).status).toBe("confirm");

    const confirmed = await callTool(handler, "confirm_task", {
      taskId: task.id,
      userConfirmed: true,
      comment: "继续",
    });
    expect(confirmed.isError).toBe(false);
    const moved = confirmed.data as Task;
    expect(moved.status).toBe("todo");
    expect(moved.comments.at(-1)!.body).toBe("继续");

    const started = await callTool(handler, "start_task", { taskId: task.id });
    expect(started.isError).toBe(false);
    expect((started.data as Task).status).toBe("in-progress");
  });

  test("confirm_task rejects todo and in-progress tasks", async () => {
    const { handler } = await makeHandler();
    const task = await created(handler, "Not waiting");

    const fromTodo = await callTool(handler, "confirm_task", {
      taskId: task.id,
      userConfirmed: true,
    });
    expect(fromTodo.isError).toBe(true);
    expect(fromTodo.text).toContain("confirm");
    expect((await boardTask(handler, task.id)).status).toBe("todo");

    await callTool(handler, "start_task", { taskId: task.id });
    const fromProgress = await callTool(handler, "confirm_task", {
      taskId: task.id,
      userConfirmed: true,
    });
    expect(fromProgress.isError).toBe(true);
    expect((await boardTask(handler, task.id)).status).toBe("in-progress");
  });

  test("request_confirmation requires a question and records it", async () => {
    const { handler } = await makeHandler();
    const task = await created(handler, "Needs a decision");

    const missing = await callTool(handler, "request_confirmation", {
      taskId: task.id,
    });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain("question");

    const blank = await callTool(handler, "request_confirmation", {
      taskId: task.id,
      question: "   ",
    });
    expect(blank.isError).toBe(true);
    expect((await boardTask(handler, task.id)).status).toBe("todo");

    const asked = await callTool(handler, "request_confirmation", {
      taskId: task.id,
      question: "Should the button move to the header?",
    });
    expect(asked.isError).toBe(false);
    const stored = await boardTask(handler, task.id);
    expect(stored.status).toBe("confirm");
    expect(stored.comments.at(-1)!.body).toBe(
      "Should the button move to the header?",
    );
  });

  test("request_confirmation works from todo and in-progress, and repeats on confirm", async () => {
    const { handler } = await makeHandler();
    const fromTodo = await created(handler, "Todo decision");

    const asked = await callTool(handler, "request_confirmation", {
      taskId: fromTodo.id,
      question: "Ship on Friday?",
    });
    const parked = asked.data as Task;
    expect(parked.status).toBe("confirm");

    const kept = await callTool(handler, "request_confirmation", {
      taskId: fromTodo.id,
      question: "Or Saturday?",
    });
    expect(kept.isError).toBe(false);
    const stillParked = kept.data as Task;
    expect(stillParked.status).toBe("confirm");
    const stored = await boardTask(handler, fromTodo.id);
    expect(stored.comments.map((comment) => comment.body)).toEqual([
      "Ship on Friday?",
      "Or Saturday?",
    ]);

    const fromProgress = await created(handler, "In-flight decision");
    await callTool(handler, "start_task", { taskId: fromProgress.id });
    const askedAgain = await callTool(handler, "request_confirmation", {
      taskId: fromProgress.id,
      question: "Cut the release today?",
    });
    expect(askedAgain.isError).toBe(false);
    const waiting = askedAgain.data as Task;
    expect(waiting.status).toBe("confirm");
  });

  test("submit_task moves an in-progress task to acceptance and echoes the summary", async () => {
    const { handler, root } = await makeHandler();
    const task = await created(handler, "Deliver it");
    await callTool(handler, "start_task", { taskId: task.id });
    const commented = await callTool(handler, "add_comment", {
      taskId: task.id,
      body: "Ready for review",
    });
    expect(commented.isError).toBe(false);

    const done = await callTool(handler, "submit_task", {
      taskId: task.id,
      summary: "Shipped in 0.2.0",
    });
    expect(done.isError).toBe(false);
    const result = done.data as {
      deleted: boolean;
      task: Task;
      summary: string;
    };
    expect(result.deleted).toBe(false);
    expect(result.task.id).toBe(task.id);
    expect(result.task.status).toBe("acceptance");
    expect(result.summary).toBe("Shipped in 0.2.0");
    expect(result.task.comments.at(-1)!.body).toBe("Ready for review");
    expect(await Bun.file(join(root, "TaskBoard.md")).text()).not.toContain(
      "Shipped in 0.2.0",
    );

    const view = (await callTool(handler, "get_board")).data as BoardView;
    expect(view.columns[2]!.tasks).toHaveLength(0);
    expect(view.columns[3]!.status).toBe("acceptance");
    expect(view.columns[3]!.tasks).toHaveLength(1);
    expect(view.columns[3]!.tasks[0]!.status).toBe("acceptance");
    expect(view.columns[3]!.tasks[0]!.comments.at(-1)!.body).toBe(
      "Ready for review",
    );
    expect(view.project.counts.acceptance).toBe(1);

    const again = await callTool(handler, "submit_task", {
      taskId: task.id,
      summary: "Repeated",
    });
    expect(again.isError).toBe(false);
    const repeated = again.data as {
      deleted: boolean;
      task: Task;
      summary: string;
    };
    expect(repeated.deleted).toBe(false);
    expect(repeated.task.status).toBe("acceptance");
    expect(repeated.summary).toBe("Repeated");
    expect(repeated.task.comments).toHaveLength(result.task.comments.length);
    expect(repeated.task.updatedAt).toBe(result.task.updatedAt);
    expect((await boardTask(handler, task.id)).status).toBe("acceptance");

    const withoutSummary = await created(handler, "No summary");
    await callTool(handler, "start_task", { taskId: withoutSummary.id });
    const plain = await callTool(handler, "submit_task", {
      taskId: withoutSummary.id,
    });
    expect(plain.isError).toBe(false);
    const plainResult = plain.data as {
      deleted: boolean;
      task: Task;
      summary?: string;
    };
    expect(plainResult.deleted).toBe(false);
    expect(plainResult.task.status).toBe("acceptance");
    expect(plainResult.summary).toBeUndefined();
  });

  test("submit_task rejects todo and confirm tasks", async () => {
    const { handler } = await makeHandler();
    const todo = await created(handler, "Never started");
    const blockedTodo = await callTool(handler, "submit_task", {
      taskId: todo.id,
    });
    expect(blockedTodo.isError).toBe(true);
    expect(blockedTodo.text).toContain("start_task");
    expect((await boardTask(handler, todo.id)).status).toBe("todo");

    const waiting = await created(handler, "Waiting");
    await callTool(handler, "request_confirmation", {
      taskId: waiting.id,
      question: "Which date?",
    });
    const blockedConfirm = await callTool(handler, "submit_task", {
      taskId: waiting.id,
    });
    expect(blockedConfirm.isError).toBe(true);
    expect(blockedConfirm.text).toContain("confirm_task");
    expect((await boardTask(handler, waiting.id)).status).toBe("confirm");
  });

  test("reject_task sends an acceptance task back to in-progress with a required comment", async () => {
    const { handler } = await makeHandler();
    const task = await created(handler, "Needs rework");
    await callTool(handler, "start_task", { taskId: task.id });
    await callTool(handler, "add_comment", {
      taskId: task.id,
      body: "First pass",
    });
    expect(
      (await callTool(handler, "submit_task", { taskId: task.id })).isError,
    ).toBe(false);

    const missing = await callTool(handler, "reject_task", {
      taskId: task.id,
    });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain("comment");
    expect((await boardTask(handler, task.id)).status).toBe("acceptance");

    for (const comment of ["", "   ", 42]) {
      const invalid = await callTool(handler, "reject_task", {
        taskId: task.id,
        comment,
      });
      expect(invalid.isError).toBe(true);
      expect(invalid.text).toContain("comment");
    }
    const unchanged = await boardTask(handler, task.id);
    expect(unchanged.status).toBe("acceptance");
    expect(unchanged.comments.map((comment) => comment.body)).toEqual([
      "First pass",
    ]);

    const rejected = await callTool(handler, "reject_task", {
      taskId: task.id,
      comment: "  Fix the header and add tests  ",
    });
    expect(rejected.isError).toBe(false);
    const returned = rejected.data as Task;
    expect(returned.id).toBe(task.id);
    expect(returned.status).toBe("in-progress");
    expect(returned.comments.map((comment) => comment.body)).toEqual([
      "First pass",
      "Fix the header and add tests",
    ]);

    const view = (await callTool(handler, "get_board")).data as BoardView;
    expect(view.columns[2]!.tasks.map((item) => item.id)).toEqual([task.id]);
    expect(view.columns[3]!.tasks).toHaveLength(0);
    expect(view.project.counts["in-progress"]).toBe(1);
    expect(view.project.counts.acceptance).toBe(0);

    const again = await callTool(handler, "reject_task", {
      taskId: task.id,
      comment: "Again",
    });
    expect(again.isError).toBe(true);
    expect(again.text).toContain("acceptance");
    const kept = await boardTask(handler, task.id);
    expect(kept.status).toBe("in-progress");
    expect(kept.comments).toHaveLength(2);

    const resubmitted = await callTool(handler, "submit_task", {
      taskId: task.id,
    });
    expect(resubmitted.isError).toBe(false);
    expect((resubmitted.data as { task: Task }).task.status).toBe("acceptance");
  });

  test("reject_task rejects todo, confirm and in-progress tasks", async () => {
    const { handler } = await makeHandler();
    const todo = await created(handler, "Not delivered");
    const fromTodo = await callTool(handler, "reject_task", {
      taskId: todo.id,
      comment: "Nope",
    });
    expect(fromTodo.isError).toBe(true);
    expect(fromTodo.text).toContain("acceptance");
    expect((await boardTask(handler, todo.id)).status).toBe("todo");

    const waiting = await created(handler, "Waiting");
    await callTool(handler, "request_confirmation", {
      taskId: waiting.id,
      question: "Which date?",
    });
    const fromConfirm = await callTool(handler, "reject_task", {
      taskId: waiting.id,
      comment: "Nope",
    });
    expect(fromConfirm.isError).toBe(true);
    expect((await boardTask(handler, waiting.id)).status).toBe("confirm");

    const running = await created(handler, "Running");
    await callTool(handler, "start_task", { taskId: running.id });
    const fromProgress = await callTool(handler, "reject_task", {
      taskId: running.id,
      comment: "Nope",
    });
    expect(fromProgress.isError).toBe(true);
    expect((await boardTask(handler, running.id)).status).toBe("in-progress");
  });

  test("complete_task deletes an acceptance task only with userConfirmed: true", async () => {
    const { handler } = await makeHandler();
    const task = await created(handler, "Accepted work");
    await callTool(handler, "start_task", { taskId: task.id });
    await callTool(handler, "add_comment", {
      taskId: task.id,
      body: "Ready",
    });
    expect(
      (await callTool(handler, "submit_task", { taskId: task.id })).isError,
    ).toBe(false);

    const missing = await callTool(handler, "complete_task", {
      taskId: task.id,
    });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain("userConfirmed");
    expect((await boardTask(handler, task.id)).status).toBe("acceptance");

    const nonBoolean = await callTool(handler, "complete_task", {
      taskId: task.id,
      userConfirmed: "yes",
    });
    expect(nonBoolean.isError).toBe(true);
    expect(nonBoolean.text).toContain("boolean");

    const declined = await callTool(handler, "complete_task", {
      taskId: task.id,
      userConfirmed: false,
    });
    expect(declined.isError).toBe(true);
    expect(declined.text).toContain("userConfirmed");
    const kept = await boardTask(handler, task.id);
    expect(kept.status).toBe("acceptance");
    expect(kept.comments).toHaveLength(1);

    const completed = await callTool(handler, "complete_task", {
      taskId: task.id,
      userConfirmed: true,
    });
    expect(completed.isError).toBe(false);
    const result = completed.data as { deleted: boolean; task: Task };
    expect(result.deleted).toBe(true);
    expect(result.task.id).toBe(task.id);
    expect(result.task.status).toBe("acceptance");
    expect(result.task.comments.at(-1)!.body).toBe("Ready");

    const view = (await callTool(handler, "get_board")).data as BoardView;
    expect(view.columns.flatMap((column) => column.tasks)).toHaveLength(0);

    const again = await callTool(handler, "complete_task", {
      taskId: task.id,
      userConfirmed: true,
    });
    expect(again.isError).toBe(true);
    expect(again.text).toContain("not found");
  });

  test("complete_task rejects todo, confirm and in-progress tasks", async () => {
    const { handler } = await makeHandler();
    const todo = await created(handler, "Not started");
    const fromTodo = await callTool(handler, "complete_task", {
      taskId: todo.id,
      userConfirmed: true,
    });
    expect(fromTodo.isError).toBe(true);
    expect((await boardTask(handler, todo.id)).status).toBe("todo");

    const waiting = await created(handler, "Waiting");
    await callTool(handler, "request_confirmation", {
      taskId: waiting.id,
      question: "Which date?",
    });
    const fromConfirm = await callTool(handler, "complete_task", {
      taskId: waiting.id,
      userConfirmed: true,
    });
    expect(fromConfirm.isError).toBe(true);
    expect((await boardTask(handler, waiting.id)).status).toBe("confirm");

    const running = await created(handler, "Running");
    await callTool(handler, "start_task", { taskId: running.id });
    const fromProgress = await callTool(handler, "complete_task", {
      taskId: running.id,
      userConfirmed: true,
    });
    expect(fromProgress.isError).toBe(true);
    expect((await boardTask(handler, running.id)).status).toBe("in-progress");

    const view = (await callTool(handler, "get_board")).data as BoardView;
    expect(view.project.counts.todo).toBe(1);
    expect(view.project.counts.confirm).toBe(1);
    expect(view.project.counts["in-progress"]).toBe(1);
    expect(view.project.counts.acceptance).toBe(0);
  });

  test("acceptance rejects start_task, request_confirmation and confirm_task", async () => {
    const { handler } = await makeHandler();
    const task = await created(handler, "Delivered");
    await callTool(handler, "start_task", { taskId: task.id });
    expect(
      (await callTool(handler, "submit_task", { taskId: task.id })).isError,
    ).toBe(false);

    const start = await callTool(handler, "start_task", { taskId: task.id });
    expect(start.isError).toBe(true);
    const ask = await callTool(handler, "request_confirmation", {
      taskId: task.id,
      question: "More work?",
    });
    expect(ask.isError).toBe(true);
    const confirm = await callTool(handler, "confirm_task", {
      taskId: task.id,
      userConfirmed: true,
    });
    expect(confirm.isError).toBe(true);
    const stored = await boardTask(handler, task.id);
    expect(stored.status).toBe("acceptance");
    expect(stored.comments).toHaveLength(0);

    const rejectedCreate = await callTool(handler, "create_task", {
      title: "Not allowed",
      status: "acceptance",
    });
    expect(rejectedCreate.isError).toBe(true);
  });

  test("update_task edits fields without a status", async () => {
    const { handler } = await makeHandler();
    const task = await created(handler, "Refine me");

    const updated = await callTool(handler, "update_task", {
      taskId: task.id,
      title: "Refined",
      description: "Now with details",
      priority: "high",
    });
    expect(updated.isError).toBe(false);
    const patch = updated.data as Task;
    expect(patch.title).toBe("Refined");
    expect(patch.description).toBe("Now with details");
    expect(patch.priority).toBe("high");
    expect(patch.status).toBe("todo");

    const direct = await callTool(handler, "update_task", {
      taskId: task.id,
      status: "confirm",
    });
    expect(direct.isError).toBe(true);
    expect(direct.text).toContain("status");
    expect((await boardTask(handler, task.id)).status).toBe("todo");
  });

  test("delete_task still removes any task, including one in confirm or acceptance", async () => {
    const { handler } = await makeHandler();
    const open = await created(handler, "Remove me");
    const removed = await callTool(handler, "delete_task", { taskId: open.id });
    expect(removed.isError).toBe(false);
    const removal = removed.data as { deleted: boolean };
    expect(removal.deleted).toBe(true);

    const waiting = await created(handler, "Waiting to remove");
    await callTool(handler, "request_confirmation", {
      taskId: waiting.id,
      question: "Still needed?",
    });
    const deleted = await callTool(handler, "delete_task", {
      taskId: waiting.id,
    });
    expect(deleted.isError).toBe(false);

    const delivered = await created(handler, "Delivered to remove");
    await callTool(handler, "start_task", { taskId: delivered.id });
    expect(
      (await callTool(handler, "submit_task", { taskId: delivered.id })).isError,
    ).toBe(false);
    const deletedDelivered = await callTool(handler, "delete_task", {
      taskId: delivered.id,
    });
    expect(deletedDelivered.isError).toBe(false);

    const view = (await callTool(handler, "get_board")).data as BoardView;
    expect(view.columns.flatMap((column) => column.tasks)).toHaveLength(0);
  });

  test("removes managed screenshots when MCP drops their last reference", async () => {
    const { handler, root } = await makeHandler();
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    const [asset] = await saveClipboardAssets(root, [{ bytes: png }], {
      surface: "description",
    });
    const task = await created(handler, "Shot");
    const added = await callTool(handler, "update_task", {
      taskId: task.id,
      description: `![shot](${asset!.path})`,
    });
    expect(added.isError).toBe(false);
    expect(await Bun.file(join(root, asset!.path)).exists()).toBe(true);

    const removed = await callTool(handler, "update_task", {
      taskId: task.id,
      description: "shot removed",
    });
    expect(removed.isError).toBe(false);
    expect(await Bun.file(join(root, asset!.path)).exists()).toBe(false);
    expect(await readClipboardAssetManifest(root)).toEqual([]);

    const [second] = await saveClipboardAssets(root, [{ bytes: png }], {
      surface: "comment",
    });
    const todo = await created(handler, "Shot 2");
    expect(
      (
        await callTool(handler, "update_task", {
          taskId: todo.id,
          description: `![shot](${second!.path})`,
        })
      ).isError,
    ).toBe(false);
    expect(
      (await callTool(handler, "start_task", { taskId: todo.id })).isError,
    ).toBe(false);
    const done = await callTool(handler, "submit_task", { taskId: todo.id });
    expect(done.isError).toBe(false);
    expect(await Bun.file(join(root, second!.path)).exists()).toBe(true);
    expect((await readClipboardAssetManifest(root)).length).toBe(1);

    const unconfirmed = await callTool(handler, "complete_task", {
      taskId: todo.id,
    });
    expect(unconfirmed.isError).toBe(true);
    expect(await Bun.file(join(root, second!.path)).exists()).toBe(true);

    const deletedDelivered = await callTool(handler, "complete_task", {
      taskId: todo.id,
      userConfirmed: true,
    });
    expect(deletedDelivered.isError).toBe(false);
    const removal = deletedDelivered.data as { deleted: boolean };
    expect(removal.deleted).toBe(true);
    expect(await Bun.file(join(root, second!.path)).exists()).toBe(false);
    expect(await readClipboardAssetManifest(root)).toEqual([]);

    const [third] = await saveClipboardAssets(root, [{ bytes: png }], {
      surface: "description",
    });
    const doomed = await created(handler, "Shot 3");
    expect(
      (
        await callTool(handler, "update_task", {
          taskId: doomed.id,
          description: `![shot](${third!.path})`,
        })
      ).isError,
    ).toBe(false);
    const deleted = await callTool(handler, "delete_task", { taskId: doomed.id });
    expect(deleted.isError).toBe(false);
    expect(await Bun.file(join(root, third!.path)).exists()).toBe(false);
    expect(await readClipboardAssetManifest(root)).toEqual([]);
  });
});

describe("MCP stdio transport", () => {
  test("serves newline-delimited JSON-RPC and closes cleanly", async () => {
    const root = await tempDir();
    dirs.push(root);
    const script = join(import.meta.dir, "..", "src", "mcp", "bin.ts");
    const child = Bun.spawn(["bun", script, root], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    const requests = [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "stdio-test", version: "1.0.0" },
        },
      },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "create_task", arguments: { title: "Over stdio" } },
      },
    ];
    child.stdin.write(`${requests.map((item) => JSON.stringify(item)).join("\n")}\n`);
    child.stdin.end();

    const output = await new Response(child.stdout).text();
    const stderr = await new Response(child.stderr).text();
    expect(await child.exited).toBe(0);
    expect(stderr).toBe("");

    const messages = output
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as RpcResponse);
    expect(messages).toHaveLength(2);
    expect((messages[0]!.result as { protocolVersion: string }).protocolVersion).toBe(
      "2024-11-05",
    );
    expect(messages[1]!.id).toBe(2);
    expect(
      (messages[1]!.result as { content: Array<{ text: string }> }).content[0]!.text,
    ).toContain("Over stdio");
    expect(await Bun.file(join(root, "TaskBoard.md")).text()).toContain(
      "### Over stdio",
    );
  }, 15_000);

  test("drops a legacy Done section before serving", async () => {
    const root = await tempDir();
    dirs.push(root);
    await writeFile(
      join(root, "TaskBoard.md"),
      "# Legacy\n\n## To Do\n\n### Keep\n\n## Done\n\n### Gone\n",
      "utf8",
    );
    const script = join(import.meta.dir, "..", "src", "mcp", "bin.ts");
    const child = Bun.spawn(["bun", script, root], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    child.stdin.end();
    expect(await new Response(child.stderr).text()).toBe("");
    expect(await child.exited).toBe(0);
    await new Response(child.stdout).text();

    const text = await Bun.file(join(root, "TaskBoard.md")).text();
    expect(text).not.toContain("## Done");
    expect(text).not.toContain("Gone");
    expect(text).toContain("### Keep");
  }, 15_000);

  test("answers unknown protocol versions with the latest", async () => {
    const { handler } = await makeHandler();
    const response = await handler({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "1999-01-01" },
    });
    expect((response!.result as { protocolVersion: string }).protocolVersion).toBe(
      LATEST_PROTOCOL_VERSION,
    );
  });
});
