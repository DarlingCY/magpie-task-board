#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { cp, mkdir, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const args = process.argv.slice(2);

function flag(name, fallback) {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
}

function findMagpie() {
  if (process.env.MAGPIE_BIN) return process.env.MAGPIE_BIN;
  const localAppData = process.env.LOCALAPPDATA ?? "";
  const candidates =
    process.platform === "win32"
      ? [
          resolve(localAppData, "Programs", "magpie", "magpie.exe"),
          resolve(localAppData, "magpie", "magpie.exe"),
        ]
      : process.platform === "darwin"
        ? [
            "/Applications/magpie.app/Contents/MacOS/magpie",
            resolve(process.env.HOME ?? "", ".local/bin/magpie"),
          ]
        : [
            resolve(process.env.HOME ?? "", ".local/bin/magpie"),
            "/usr/local/bin/magpie",
            "/usr/bin/magpie",
          ];
  return candidates.find((candidate) => candidate && existsSync(candidate)) ?? "magpie";
}

const action = args.includes("--remove")
  ? "remove"
  : args.includes("--update")
    ? "update"
    : "import";
const source = resolve(flag("--source", root));
const agents = flag("--agents", "omp");
const stage = join(source, ".magpie", "plugin");

if (action !== "remove") {
  if (!existsSync(join(source, "dist", "mcp.mjs"))) {
    console.error("dist/mcp.mjs is missing. Run `bun run build` first.");
    process.exit(1);
  }
  await rm(stage, { recursive: true, force: true });
  await mkdir(stage, { recursive: true });
  for (const item of [
    "dist",
    ".claude-plugin",
    ".mcp.json",
    "index.mjs",
    "page",
    "skills",
    "package.json",
    "README.md",
    "LICENSE",
  ]) {
    await cp(join(source, item), join(stage, item), { recursive: true });
  }
  console.log(`Staged runtime files in ${stage}`);
}

const magpie = findMagpie();
const pageSource = flag("--page-source", source);
const withPage = action !== "remove" && !args.includes("--no-page");

function run(command, { optional = false } = {}) {
  console.log(`> ${magpie} ${command.join(" ")}`);
  const result = spawnSync(magpie, command, { stdio: "inherit" });
  if (result.error) {
    console.error(
      `Could not run Magpie (${result.error.message}). Set MAGPIE_BIN to the magpie executable.`,
    );
    process.exit(1);
  }
  if (result.status !== 0 && !optional) process.exit(result.status ?? 1);
}

if (action === "remove") {
  run(["library", "plugin", "rm", "magpie-task-board"], { optional: true });
  run(["plugin", "rm", "magpie-task-board"], { optional: true });
  process.exit(0);
}

if (withPage) {
  run(["plugin", "add", pageSource]);
}
run(["library", "plugin", "import", stage, `agents=${agents}`]);

console.log(`
The sidebar page and the MCP server are installed. Restart or reload the
agents to pick up the MCP server; the page appears under Plugins in the
sidebar after Magpie reloads the plugin.

  magpie plugin list --json
  magpie library mcp show taskboard
  magpie library plugin list --json`);
