import { spawn } from "node:child_process";
import { resolve } from "node:path";
import packageJson from "../package.json";
import { BoardStore } from "./core/store.ts";
import { TaskBoardWorkspace } from "./core/projects.ts";
import { runMcpServer } from "./mcp/server.ts";
import { startBoardServer } from "./server/app.ts";

const HELP = `magpie-task-board ${packageJson.version}

A project-local Markdown task board with a web UI and an MCP server.

Usage:
  taskboard serve [root] [--port 8787] [--host 127.0.0.1] [--project <id>] [--open]
  taskboard mcp [--root <dir>] [--project <id>]
  taskboard init [dir] [--title "Board title"]
  taskboard list [root] [--json]

Environment:
  TASKBOARD_ROOT      Default workspace root
  TASKBOARD_PROJECT   Default project id for MCP calls (default: .)

Files:
  Each project stores its board in TaskBoard.md at its root.
  The web UI discovers boards up to two folders deep.
`;

interface ParsedArgs {
  positional: string[];
  flags: Record<string, string | boolean>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg.startsWith("--")) {
      const equals = arg.indexOf("=");
      if (equals !== -1) {
        flags[arg.slice(2, equals)] = arg.slice(equals + 1);
        continue;
      }
      const key = arg.slice(2);
      const next = argv[index + 1];
      if (next !== undefined && !next.startsWith("-")) {
        flags[key] = next;
        index += 1;
      } else {
        flags[key] = true;
      }
    } else if (arg === "-h") {
      flags.help = true;
    } else if (arg === "-v") {
      flags.version = true;
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function stringFlag(flags: ParsedArgs["flags"], name: string): string | undefined {
  const value = flags[name];
  return typeof value === "string" ? value : undefined;
}

function numberFlag(flags: ParsedArgs["flags"], name: string, fallback: number): number {
  const value = stringFlag(flags, name);
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new Error(`--${name} must be a port number between 0 and 65535.`);
  }
  return parsed;
}

function rootFor(args: ParsedArgs, fallback: string | undefined): string {
  return resolve(
    args.positional[0] ??
      stringFlag(args.flags, "root") ??
      process.env.TASKBOARD_ROOT ??
      fallback ??
      process.cwd(),
  );
}

async function serve(args: ParsedArgs): Promise<void> {
  const root = rootFor(args, undefined);
  const instance = await startBoardServer({
    root,
    port: numberFlag(args.flags, "port", 8787),
    hostname: stringFlag(args.flags, "host") ?? "127.0.0.1",
    version: packageJson.version,
    defaultProject: stringFlag(args.flags, "project") ?? process.env.TASKBOARD_PROJECT,
  });
  console.log(`Task board: ${instance.url}`);
  console.log(`Workspace:  ${root}`);
  console.log("Press Ctrl+C to stop.");
  if (args.flags.open === true) openBrowser(instance.url);
}

function openBrowser(url: string) {
  const platform = process.platform;
  const [command, ...args] =
    platform === "win32"
      ? ["cmd", "/c", "start", "", url]
      : platform === "darwin"
        ? ["open", url]
        : ["xdg-open", url];
  try {
    const child = spawn(command!, args, { detached: true, stdio: "ignore" });
    child.unref();
  } catch {
    console.error(`Could not open a browser. Open ${url} manually.`);
  }
}

async function mcp(args: ParsedArgs): Promise<void> {
  await runMcpServer({
    root: rootFor(args, undefined),
    defaultProject:
      stringFlag(args.flags, "project") ?? process.env.TASKBOARD_PROJECT,
  });
}

async function init(args: ParsedArgs): Promise<void> {
  const directory = rootFor(args, undefined);
  const title = stringFlag(args.flags, "title");
  const store = new BoardStore(directory);
  const existed = await store.exists();
  const board = await store.init(title);
  console.log(`${existed ? "Board ready" : "Created board"}: ${store.filePath}`);
  console.log(`Project: ${board.title}`);
}

async function list(args: ParsedArgs): Promise<void> {
  const workspace = new TaskBoardWorkspace(rootFor(args, undefined));
  const projects = await workspace.listProjects();
  if (args.flags.json === true) {
    console.log(JSON.stringify({ root: workspace.root, projects }, null, 2));
    return;
  }
  if (projects.length === 0) {
    console.log(`No TaskBoard.md files under ${workspace.root}`);
    return;
  }
  for (const project of projects) {
    const counts = project.counts;
    console.log(
      `${project.id.padEnd(28)} ${project.name}  ` +
        `[${counts.todo}/${counts["in-progress"]}/${counts.done}]`,
    );
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.flags.version === true) {
    console.log(packageJson.version);
    return;
  }

  if (args.flags.help === true) {
    console.log(HELP);
    return;
  }

  const command = args.positional.shift() ?? "help";
  switch (command) {
    case "serve":
      await serve(args);
      break;
    case "mcp":
      await mcp(args);
      break;
    case "init":
      await init(args);
      break;
    case "list":
      await list(args);
      break;
    case "help":
    case "--help":
      console.log(HELP);
      break;
    default:
      console.error(`Unknown command: ${command}\n`);
      console.error(HELP);
      process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
