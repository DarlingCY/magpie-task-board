import { spawn } from "node:child_process";
import { resolve } from "node:path";
import packageJson from "../package.json";
import { BoardStore } from "./core/store.ts";
import { TaskBoardService } from "./core/service.ts";
import { runMcpServer } from "./mcp/server.ts";
import { startBoardServer } from "./server/app.ts";

const HELP = `magpie-task-board ${packageJson.version}

Markdown task boards, one TaskBoard.md per project folder, with a web UI and an MCP server.

Usage:
  taskboard serve [project-dir] [--port 8787] [--host 127.0.0.1] [--project <id>] [--projects-file <file>] [--open]
  taskboard mcp [project-dir] [--project <id>] [--projects-file <file>]
  taskboard init [dir] [--title "Board title"] [--projects-file <file>]
  taskboard list [project-dir] [--projects-file <file>] [--json]
  taskboard add-project <dir> [--name <name>] [--projects-file <file>]
  taskboard remove-project <project> [--projects-file <file>]

A project is a folder registered in projects.json; each keeps its board in TaskBoard.md.
Without --projects-file, serve/mcp/list use the given folder (default: current directory)
as a single in-memory project.

Environment:
  TASKBOARD_PROJECTS_FILE   Registry file used when --projects-file is absent
  TASKBOARD_PROJECT         Default project id when a call omits one
  TASKBOARD_NUMBERING_FILE  Task-id counter shared by every project of this user
                            (default: ~/.config/magpie/magpie-task-board/numbering.json)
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
  if (value === true) throw new Error(`--${name} needs a value.`);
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

function projectsFileFlag(args: ParsedArgs): string | undefined {
  const value = stringFlag(args.flags, "projects-file") ?? process.env.TASKBOARD_PROJECTS_FILE;
  return value ? resolve(value) : undefined;
}

function defaultProjectFlag(args: ParsedArgs): string | undefined {
  return stringFlag(args.flags, "project") ?? process.env.TASKBOARD_PROJECT;
}

function projectDir(args: ParsedArgs, fallback = process.cwd()): string {
  return resolve(args.positional[0] ?? fallback);
}

function serviceFor(args: ParsedArgs): TaskBoardService {
  const projectsFile = projectsFileFlag(args);
  if (projectsFile) {
    return new TaskBoardService({
      projectsFile,
      defaultProject: defaultProjectFlag(args),
    });
  }
  return new TaskBoardService({
    projects: [{ directory: projectDir(args) }],
    defaultProject: defaultProjectFlag(args),
  });
}

function registryService(args: ParsedArgs): TaskBoardService {
  const projectsFile = projectsFileFlag(args);
  if (!projectsFile) {
    throw new Error(
      "Use --projects-file <file> (or TASKBOARD_PROJECTS_FILE) to choose the project registry.",
    );
  }
  return new TaskBoardService({
    projectsFile,
    defaultProject: defaultProjectFlag(args),
  });
}

async function serve(args: ParsedArgs): Promise<void> {
  const projectsFile = projectsFileFlag(args);
  const directory = projectDir(args);
  const instance = await startBoardServer({
    projectsFile,
    projects: projectsFile ? undefined : [{ directory }],
    port: numberFlag(args.flags, "port", 8787),
    hostname: stringFlag(args.flags, "host") ?? "127.0.0.1",
    version: packageJson.version,
    defaultProject: defaultProjectFlag(args),
  });
  console.log(`Task board: ${instance.url}`);
  console.log(`Projects:   ${projectsFile ?? directory}`);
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
  await runMcpServer({ service: serviceFor(args) });
}

async function init(args: ParsedArgs): Promise<void> {
  const directory = projectDir(args);
  const title = stringFlag(args.flags, "title");
  const store = new BoardStore(directory);
  const existed = await store.exists();
  const board = await store.init(title);
  console.log(`${existed ? "Board ready" : "Created board"}: ${store.filePath}`);
  console.log(`Project: ${board.title}`);
  if (projectsFileFlag(args)) {
    const project = await registryService(args).addProject(directory, title);
    console.log(`Registered project: ${project.id}`);
  }
}

async function list(args: ParsedArgs): Promise<void> {
  const projectsFile = projectsFileFlag(args);
  const directory = projectsFile ? null : projectDir(args);
  const projects =
    directory && !(await new BoardStore(directory).exists())
      ? []
      : await serviceFor(args).listProjects();
  if (args.flags.json === true) {
    console.log(JSON.stringify({ projects }, null, 2));
    return;
  }
  if (projects.length === 0) {
    console.log(
      projectsFile
        ? `No projects registered in ${projectsFile}`
        : `No TaskBoard.md in ${directory}`,
    );
    return;
  }
  for (const project of projects) {
    const counts = project.counts;
    console.log(
      `${project.id.padEnd(28)} ${project.name}  ` +
        `[${counts.confirm}/${counts.todo}/${counts["in-progress"]}/${counts.acceptance}]`,
    );
  }
}

async function addProject(args: ParsedArgs): Promise<void> {
  const directory = args.positional[0];
  if (!directory) {
    throw new Error("Usage: taskboard add-project <dir> [--name <name>] [--projects-file <file>]");
  }
  const name = stringFlag(args.flags, "name");
  const project = await registryService(args).addProject(resolve(directory), name);
  console.log(JSON.stringify(project, null, 2));
}

async function removeProject(args: ParsedArgs): Promise<void> {
  const reference = args.positional[0];
  if (!reference) {
    throw new Error("Usage: taskboard remove-project <project> [--projects-file <file>]");
  }
  await registryService(args).removeProject(reference);
  console.log(`Unregistered ${reference}. Its TaskBoard.md was left in place.`);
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
    case "add-project":
      await addProject(args);
      break;
    case "remove-project":
      await removeProject(args);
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
