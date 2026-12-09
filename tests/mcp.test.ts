import { afterEach, describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createMcpHandler } from "../src/mcp/server.ts";
import { LATEST_PROTOCOL_VERSION } from "../src/mcp/protocol.ts";
import type { RpcResponse } from "../src/mcp/protocol.ts";
import { TaskBoardService } from "../src/core/service.ts";
import type { BoardView, Comment, ProjectInfo, Task } from "../src/core/types.ts";
import { cleanup, tempDir } from "./helpers.ts";

const dirs: string[] = [];
let nextId = 1;

async function makeHandler() {
  const root = await tempDir();
  dirs.push(root);
  const service = new TaskBoardService({ projects: [{ directory: root }] });
  const handler = createMcpHandler({ service });
  return { root, handler };
}

async function callTool(
  handler: (message: unknown) => Promise<RpcResponse | null>,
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

    const list = await handler({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const tools = (list!.result as { tools: Array<{ name: string }> }).tools;
    expect(tools.map((tool) => tool.name)).toEqual([
      "list_projects",
      "get_board",
      "create_project",
      "create_task",
      "update_task",
      "move_task",
      "delete_task",
      "add_comment",
      "delete_comment",
    ]);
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
  });

  test("creates and edits a task through tool calls", async () => {
    const { handler, root } = await makeHandler();
    const created = await callTool(handler, "create_task", {
      title: "Ship the board",
      description: "First pass",
      priority: "high",
    });
    expect(created.isError).toBe(false);
    const task = created.data as Task;
    expect(task.title).toBe("Ship the board");
    expect(task.status).toBe("todo");

    const comment = await callTool(handler, "add_comment", {
      taskId: task.id,
      body: "Looks ready",
    });
    expect((comment.data as Comment).body).toBe("Looks ready");

    const moved = await callTool(handler, "move_task", {
      taskId: task.id,
      status: "confirm",
      position: 0,
      question: "Which launch date should we ship on?",
    });
    expect((moved.data as Task).status).toBe("confirm");

    const updated = await callTool(handler, "update_task", {
      taskId: task.id,
      title: "Ship the board today",
      priority: "medium",
    });
    expect((updated.data as Task).title).toBe("Ship the board today");

    const board = await callTool(handler, "get_board");
    const view = board.data as BoardView;
    expect(view.exists).toBe(true);
    expect(view.columns[0]!.tasks[0]!.comments).toHaveLength(2);
    expect(view.project.counts.confirm).toBe(1);

    const projects = await callTool(handler, "list_projects");
    const listed = projects.data as { projects: ProjectInfo[]; root?: unknown };
    expect(listed.root).toBeUndefined();
    expect(listed.projects).toHaveLength(1);
    expect(view.project.id).toBe(listed.projects[0]!.id);

    await callTool(handler, "delete_comment", {
      taskId: task.id,
      commentId: (await callTool(handler, "get_board")).data.columns[0].tasks[0]
        .comments[0].id,
    });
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

  test("requires a human question before a task enters confirm", async () => {
    const { handler } = await makeHandler();
    const created = await callTool(handler, "create_task", {
      title: "Needs a decision",
    });
    const task = created.data as Task;

    const moved = await callTool(handler, "move_task", {
      taskId: task.id,
      status: "confirm",
    });
    expect(moved.isError).toBe(true);
    expect(moved.text).toContain("human decision");

    const createdConfirm = await callTool(handler, "create_task", {
      title: "Ask first",
      status: "confirm",
    });
    expect(createdConfirm.isError).toBe(true);

    const updated = await callTool(handler, "update_task", {
      taskId: task.id,
      status: "confirm",
    });
    expect(updated.isError).toBe(true);

    const withQuestion = await callTool(handler, "move_task", {
      taskId: task.id,
      status: "confirm",
      question: "Should the button move to the header?",
    });
    expect(withQuestion.isError).toBe(false);
    const view = (await callTool(handler, "get_board")).data as BoardView;
    const stored = view.columns[0]!.tasks[0]!;
    expect(stored.status).toBe("confirm");
    expect(stored.comments.at(-1)!.body).toBe(
      "Should the button move to the header?",
    );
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
