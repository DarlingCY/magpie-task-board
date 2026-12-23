import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { startBoardServer, VERSION } from "./dist/service.mjs";

const DEFAULT_PORT = 3478;
let instance = null;

async function runningOn(port) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/`, {
      signal: AbortSignal.timeout(1500),
    });
    return (
      response.ok &&
      response.headers.get("x-taskboard") === "magpie-task-board"
    );
  } catch {
    return false;
  }
}

export default {
  id: "magpie-task-board",
  server: async (input, options = {}) => {
    if (!instance) {
      const port = Number(options.port) || DEFAULT_PORT;
      const configDir = input.directory ?? join(homedir(), ".config", "magpie");
      const dataDir = join(configDir, "magpie-task-board");
      await mkdir(dataDir, { recursive: true });
      try {
        instance = await startBoardServer({
          port,
          hostname: "127.0.0.1",
          projectsFile: join(dataDir, "projects.json"),
          workspaceFile: join(dataDir, "workspace.json"),
          numberingFile: join(dataDir, "numbering.json"),
          version: VERSION,
          token: randomUUID(),
        });
      } catch (error) {
        if (error?.code !== "EADDRINUSE" || !(await runningOn(port))) throw error;
        instance = { url: `http://127.0.0.1:${port}`, stop() {} };
      }
      await input.client?.app
        ?.log?.({
          body: {
            service: "task-board",
            level: "info",
            message: `Task Board page on ${instance.url}`,
          },
        })
        .catch(() => {});
    }
    return {};
  },
};
