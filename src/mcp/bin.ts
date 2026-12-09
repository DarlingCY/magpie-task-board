import { resolve } from "node:path";
import { TaskBoardService } from "../core/service.ts";
import { runMcpServer } from "./server.ts";

const HELP = `taskboard-mcp

Runs the Magpie Task Board MCP server on stdio.

Usage:
  taskboard-mcp [project-dir] [--project <id>] [--projects-file <file>]

Defaults:
  project-dir      the current directory, served as one project
  --projects-file  TASKBOARD_PROJECTS_FILE; when set, use the project registry instead
  --project        TASKBOARD_PROJECT or the only registered project
`;

const argv = process.argv.slice(2);
let directory: string | null = null;
let projectsFile = process.env.TASKBOARD_PROJECTS_FILE;
let defaultProject = process.env.TASKBOARD_PROJECT;

for (let index = 0; index < argv.length; index += 1) {
  const arg = argv[index]!;
  if (arg === "--help" || arg === "-h") {
    console.log(HELP);
    process.exit(0);
  }
  if (!arg.startsWith("--")) {
    if (directory === null) directory = arg;
    continue;
  }
  const equals = arg.indexOf("=");
  const flag = equals === -1 ? arg.slice(2) : arg.slice(2, equals);
  const inline = equals === -1 ? undefined : arg.slice(equals + 1);
  const next = inline ?? argv[index + 1];
  if (flag === "projects-file" && next) {
    projectsFile = next;
    if (inline === undefined) index += 1;
  } else if (flag === "project" && next) {
    defaultProject = next;
    if (inline === undefined) index += 1;
  }
}

const service = projectsFile
  ? new TaskBoardService({ projectsFile: resolve(projectsFile), defaultProject })
  : new TaskBoardService({
      projects: [{ directory: resolve(directory ?? process.cwd()) }],
      defaultProject,
    });

await runMcpServer({ service });
