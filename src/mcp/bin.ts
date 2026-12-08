import { resolve } from "node:path";
import { runMcpServer } from "./server.ts";

const HELP = `taskboard-mcp

Runs the Magpie Task Board MCP server on stdio.

Usage:
  taskboard-mcp [--root <dir>] [--project <id>]

Defaults:
  --root     TASKBOARD_ROOT or the current directory
  --project  TASKBOARD_PROJECT or "." (the workspace root board)
`;

const argv = process.argv.slice(2);
let root = process.env.TASKBOARD_ROOT ?? process.cwd();
let defaultProject = process.env.TASKBOARD_PROJECT;

for (let index = 0; index < argv.length; index += 1) {
  const arg = argv[index]!;
  if (arg === "--help" || arg === "-h") {
    console.log(HELP);
    process.exit(0);
  }
  const [flag, inline] = arg.split("=", 2);
  const next = inline ?? argv[index + 1];
  if (flag === "--root" && next) {
    root = next;
    if (inline === undefined) index += 1;
  } else if (flag === "--project" && next) {
    defaultProject = next;
    if (inline === undefined) index += 1;
  }
}

await runMcpServer({ root: resolve(root), defaultProject });
