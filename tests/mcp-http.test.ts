import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { startBoardServer, type BoardServer } from "../src/server/app.ts";
import { cleanup, tempDir } from "./helpers.ts";

const dirs: string[] = [];
const servers: BoardServer[] = [];

async function makeServer(token?: string) {
  const root = await tempDir();
  dirs.push(root);
  const server = await startBoardServer({
    projects: [{ directory: root }],
    port: 0,
    token,
  });
  servers.push(server);
  return { root, server };
}

function post(server: BoardServer, message: unknown) {
  return fetch(`${server.url}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify(message),
  });
}

afterEach(async () => {
  for (const server of servers.splice(0)) server.stop();
  await Promise.all(dirs.splice(0).map((dir) => cleanup(dir)));
});

describe("MCP over HTTP", () => {
  test("answers initialize, tools/list and tools/call over POST", async () => {
    const { root, server } = await makeServer();

    const init = await post(server, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "http-test", version: "1" },
      },
    });
    expect(init.status).toBe(200);
    expect(init.headers.get("content-type")).toContain("application/json");
    const initBody = (await init.json()) as {
      result: { protocolVersion: string; serverInfo: { name: string } };
    };
    expect(initBody.result.protocolVersion).toBe("2025-06-18");
    expect(initBody.result.serverInfo.name).toBe("magpie-task-board");

    const list = await post(server, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: {},
    });
    const listBody = (await list.json()) as {
      result: { tools: Array<{ name: string }> };
    };
    expect(listBody.result.tools.map((tool) => tool.name)).toContain(
      "create_task",
    );

    const call = await post(server, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "create_task", arguments: { title: "通过 HTTP 创建" } },
    });
    const callBody = (await call.json()) as {
      result: { content: Array<{ text: string }>; isError?: boolean };
    };
    expect(callBody.result.isError).toBeUndefined();
    expect(callBody.result.content[0]!.text).toContain("通过 HTTP 创建");
    expect(await Bun.file(join(root, "TaskBoard.md")).text()).toContain(
      "### 通过 HTTP 创建",
    );
  });

  test("acknowledges notifications and rejects other methods", async () => {
    const { server } = await makeServer();

    const note = await post(server, {
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    expect(note.status).toBe(202);

    const get = await fetch(`${server.url}/mcp`);
    expect(get.status).toBe(405);
  });

  test("works without the page token but rejects browser origins", async () => {
    const { server } = await makeServer("mcp-token-test");

    const init = await post(server, {
      jsonrpc: "2.0",
      id: 1,
      method: "ping",
      params: {},
    });
    expect(init.status).toBe(200);

    const fromBrowser = await fetch(`${server.url}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "null",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
    });
    expect(fromBrowser.status).toBe(403);
  });
});
