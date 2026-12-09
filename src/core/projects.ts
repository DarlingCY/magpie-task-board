import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { BOARD_FILE_NAME, parseBoard, parseBoardTitle } from "./markdown.ts";
import {
  BoardError,
  countTasks,
  emptyCounts,
  type Board,
  type ProjectInfo,
} from "./types.ts";
import { BoardStore } from "./store.ts";

const MAX_PARSE_BYTES = 4 * 1024 * 1024;
const MAX_MIGRATED_PROJECTS = 200;
const MIGRATION_DEPTH = 2;
const SKIP_DIRS: Record<string, true> = {
  node_modules: true,
  ".git": true,
  dist: true,
  build: true,
  coverage: true,
  target: true,
  vendor: true,
  out: true,
  ".next": true,
  ".nuxt": true,
  ".turbo": true,
  ".cache": true,
};

export interface RegisteredProject {
  id: string;
  directory: string;
}

export interface ProjectSeed {
  /** Folder that holds the project's TaskBoard.md. */
  directory: string;
}

export interface ProjectRegistryOptions {
  /** JSON file that persists the registered projects. */
  file?: string;
  /** Explicit projects, e.g. a single folder for a CLI session. */
  projects?: ProjectSeed[];
}

/** Lowercase `a-z0-9-` id derived from a folder name. */
export function projectSlug(directory: string): string {
  const id = basename(directory)
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return id || "project";
}

/**
 * The registered projects. A project is a folder that contains a
 * TaskBoard.md; nothing is discovered implicitly after the first migration.
 */
export class ProjectRegistry {
  readonly file: string | null;
  #entries: RegisteredProject[];
  #loaded = false;
  #loading: Promise<void> | null = null;

  constructor(options: ProjectRegistryOptions = {}) {
    this.file = options.file ? resolve(options.file) : null;
    this.#entries = [];
    for (const seed of options.projects ?? []) {
      const directory = resolve(seed.directory);
      this.#entries.push({
        id: uniqueId(projectSlug(directory), this.#entries),
        directory,
      });
    }
  }

  async list(): Promise<ProjectInfo[]> {
    await this.#ensureLoaded();
    const projects: ProjectInfo[] = [];
    for (const entry of this.#entries) {
      projects.push(await describeProject(entry));
    }
    return projects;
  }

  /**
   * Registers a folder as a project. Missing folders and boards are created.
   * Registering an already registered folder is a no-op.
   */
  async add(directory: string, name?: string): Promise<ProjectInfo> {
    await this.#ensureLoaded();
    const value = directory.trim();
    if (!value) throw new BoardError("invalid", "Project folder is required.");
    if (!isAbsolute(value)) {
      throw new BoardError("invalid", "Project folder must be an absolute path.");
    }
    const target = resolve(value);
    const existing = this.#byDirectory(target);
    const store = new BoardStore(existing?.directory ?? target);
    if (await store.exists()) {
      await store.migrateLegacyStatuses();
    } else {
      await store.init(name?.trim() || basename(store.directory));
    }
    if (existing) return describeProject(existing);

    const entry: RegisteredProject = {
      id: uniqueId(projectSlug(target), this.#entries),
      directory: target,
    };
    this.#entries.push(entry);
    await this.#save();
    return describeProject(entry);
  }

  /** Unregisters a project. Its TaskBoard.md is never touched. */
  async remove(reference: string): Promise<void> {
    await this.#ensureLoaded();
    const entry = await this.resolve(reference);
    this.#entries = this.#entries.filter((item) => item !== entry);
    await this.#save();
  }

  /** Resolves an id, a case-insensitive name, or a registered folder path. */
  async resolve(reference: string): Promise<RegisteredProject> {
    await this.#ensureLoaded();
    const value = reference.trim();
    if (!value) throw new BoardError("invalid", "Project is required.");

    const byId =
      this.#entries.find((entry) => entry.id === value) ??
      this.#entries.find((entry) => entry.id.toLowerCase() === value.toLowerCase());
    if (byId) return byId;

    if (isAbsolute(value) || basename(value) === BOARD_FILE_NAME) {
      const target = basename(value) === BOARD_FILE_NAME ? dirname(value) : resolve(value);
      const byPath = this.#byDirectory(target);
      if (byPath) return byPath;
      throw new BoardError("not_found", `Unknown project folder: ${value}`);
    }

    for (const entry of this.#entries) {
      if ((await projectTitle(entry)).toLowerCase() === value.toLowerCase()) {
        return entry;
      }
    }
    throw new BoardError("not_found", `Unknown project: ${value}`);
  }

  /** The only registered project, or an error asking for one. */
  async defaultEntry(): Promise<RegisteredProject> {
    await this.#ensureLoaded();
    if (this.#entries.length === 1) return this.#entries[0]!;
    if (this.#entries.length === 0) {
      throw new BoardError(
        "invalid",
        "No project is registered. Add a project folder first.",
      );
    }
    throw new BoardError(
      "invalid",
      "Project is required. Pass a project id or register a default project.",
    );
  }

  #byDirectory(directory: string): RegisteredProject | undefined {
    const key = pathKey(directory);
    return this.#entries.find((entry) => pathKey(entry.directory) === key);
  }

  async #ensureLoaded(): Promise<void> {
    if (this.#loaded) return;
    if (!this.#loading) {
      this.#loading = this.#load().then(
        () => {
          this.#loaded = true;
        },
        (error: unknown) => {
          this.#loading = null;
          throw error;
        },
      );
    }
    await this.#loading;
  }

  async #load(): Promise<void> {
    if (!this.file) return;
    let raw: string | null;
    try {
      raw = await readFile(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return;
      throw new BoardError(
        "io",
        `Cannot read ${this.file}: ${(error as Error).message}`,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new BoardError("invalid", `${this.file} is not valid JSON.`);
    }
    const list =
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      "projects" in parsed
        ? parsed.projects
        : undefined;
    if (!Array.isArray(list)) {
      throw new BoardError("invalid", `${this.file} has no projects array.`);
    }
    this.#entries = [];
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const record = item as Record<string, unknown>;
      const directory = typeof record.directory === "string" ? record.directory.trim() : "";
      if (!directory) continue;
      const resolved = isAbsolute(directory)
        ? resolve(directory)
        : resolve(dirname(this.file), directory);
      const id = typeof record.id === "string" && record.id.trim()
        ? record.id.trim()
        : projectSlug(resolved);
      this.#entries.push({
        id: uniqueId(id, this.#entries),
        directory: resolved,
      });
    }
  }

  async #save(): Promise<void> {
    if (!this.file) return;
    await mkdir(dirname(this.file), { recursive: true });
    const body = `${JSON.stringify(
      {
        projects: this.#entries.map(({ id, directory }) => ({ id, directory })),
      },
      null,
      2,
    )}\n`;
    await writeFileAtomic(this.file, body);
  }
}

/**
 * One-time migration: when projects.json does not exist and the old
 * workspace.json points at a folder, register every TaskBoard.md up to two
 * levels down, write projects.json, then delete workspace.json. This scan is
 * the only place that still knows about the old workspace layout.
 */
export async function migrateWorkspace(options: {
  workspaceFile?: string;
  projectsFile?: string;
}): Promise<boolean> {
  const { workspaceFile, projectsFile } = options;
  if (!workspaceFile || !projectsFile) return false;
  if (await fileExists(projectsFile)) return false;

  let root: string | null = null;
  try {
    const parsed: unknown = JSON.parse(await readFile(workspaceFile, "utf8"));
    const value =
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      "root" in parsed
        ? parsed.root
        : undefined;
    if (typeof value === "string" && value.trim()) root = resolve(value.trim());
  } catch {
    return false;
  }
  if (!root) return false;

  const directories = await discoverBoards(root);
  const entries: RegisteredProject[] = [];
  for (const directory of directories) {
    entries.push({
      id: uniqueId(projectSlug(directory), entries),
      directory,
    });
  }
  await mkdir(dirname(resolve(projectsFile)), { recursive: true });
  await writeFileAtomic(
    resolve(projectsFile),
    `${JSON.stringify(
      { projects: entries.map(({ id, directory }) => ({ id, directory })) },
      null,
      2,
    )}\n`,
  );
  await rm(workspaceFile, { force: true }).catch(() => {});
  return true;
}

async function discoverBoards(root: string): Promise<string[]> {
  const found: string[] = [];
  const visit = async (directory: string, depth: number): Promise<void> => {
    if (found.length >= MAX_MIGRATED_PROJECTS) return;
    if (await fileExists(join(directory, BOARD_FILE_NAME))) {
      found.push(directory);
    }
    if (depth >= MIGRATION_DEPTH || found.length >= MAX_MIGRATED_PROJECTS) return;
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith(".") || SKIP_DIRS[entry.name.toLowerCase()]) continue;
      await visit(join(directory, entry.name), depth + 1);
      if (found.length >= MAX_MIGRATED_PROJECTS) return;
    }
  };
  await visit(resolve(root), 0);
  return found;
}

export function projectInfoFromBoard(
  id: string,
  directory: string,
  boardPath: string,
  board: Board | null,
  exists: boolean,
  updatedAt: string | null = null,
): ProjectInfo {
  return {
    id,
    name: board?.title || basename(directory) || "Task Board",
    directory,
    boardPath,
    updatedAt: exists ? updatedAt : null,
    counts: board ? countTasks(board.tasks) : emptyCounts(),
  };
}

async function describeProject(entry: RegisteredProject): Promise<ProjectInfo> {
  const store = new BoardStore(entry.directory);
  let title: string | null = null;
  let board: Board | null = null;
  let updatedAt: string | null = null;
  try {
    const info = await stat(store.filePath);
    updatedAt = info.mtime.toISOString();
    if (info.size <= MAX_PARSE_BYTES) {
      const source = await readFile(store.filePath, "utf8");
      board = parseBoard(source);
      title = parseBoardTitle(source);
    }
  } catch {
    // Keep the project listed even when its file cannot be read right now.
  }

  return {
    id: entry.id,
    name: (title ?? board?.title ?? basename(entry.directory)) || "Task Board",
    directory: entry.directory,
    boardPath: store.filePath,
    updatedAt,
    counts: board ? countTasks(board.tasks) : emptyCounts(),
  };
}

async function projectTitle(entry: RegisteredProject): Promise<string> {
  try {
    const info = await stat(join(entry.directory, BOARD_FILE_NAME));
    if (info.size <= MAX_PARSE_BYTES) {
      const title = parseBoardTitle(await readFile(join(entry.directory, BOARD_FILE_NAME), "utf8"));
      if (title) return title;
    }
  } catch {
    // Fall back to the folder name below.
  }
  return basename(entry.directory) || "Task Board";
}

function uniqueId(base: string, entries: RegisteredProject[]): string {
  const taken = new Set(entries.map((entry) => entry.id));
  if (!taken.has(base)) return base;
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${base}-${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
}

function pathKey(path: string): string {
  const normalized = resolve(path);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

async function writeFileAtomic(file: string, body: string): Promise<void> {
  const temp = `${file}.${process.pid}.${Date.now()}.${Math.random()
    .toString(36)
    .slice(2)}.tmp`;
  await writeFile(temp, body, "utf8");
  try {
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    throw new BoardError("io", `Cannot write ${file}: ${(error as Error).message}`);
  }
}

async function fileExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}
