import { mkdir, readdir, readFile, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { BOARD_FILE_NAME, parseBoard, parseBoardTitle } from "./markdown.ts";
import { slugify } from "./ids.ts";
import {
  BoardError,
  countTasks,
  emptyCounts,
  type Board,
  type ProjectInfo,
} from "./types.ts";
import { BoardStore } from "./store.ts";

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
const MAX_DEPTH = 2;
const MAX_PROJECTS = 200;
const MAX_PARSE_BYTES = 4 * 1024 * 1024;

export function toProjectId(root: string, directory: string): string {
  const rel = relative(root, directory);
  return rel ? rel.split(sep).join("/") : ".";
}

export function isInside(root: string, target: string): boolean {
  const normalizedRoot = resolve(root);
  const normalizedTarget = resolve(target);
  if (normalizedTarget === normalizedRoot) return true;
  const caseFold = process.platform === "win32" ? (value: string) => value.toLowerCase() : (value: string) => value;
  return (
    caseFold(normalizedTarget).startsWith(`${caseFold(normalizedRoot)}${sep}`)
  );
}

export class TaskBoardWorkspace {
  readonly root: string;

  constructor(root: string) {
    this.root = resolve(root);
  }

  /** Finds every TaskBoard.md at the workspace root and up to two levels down. */
  async listProjects(): Promise<ProjectInfo[]> {
    const found: ProjectInfo[] = [];

    const visit = async (directory: string, depth: number): Promise<void> => {
      if (found.length >= MAX_PROJECTS) return;
      const boardPath = join(directory, BOARD_FILE_NAME);
      if (await fileExists(boardPath)) {
        found.push(await describeProject(this.root, directory, boardPath));
      }
      if (depth >= MAX_DEPTH || found.length >= MAX_PROJECTS) return;

      let entries;
      try {
        entries = await readdir(directory, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        if (entry.name.startsWith(".") || SKIP_DIRS[entry.name.toLowerCase()]) {
          continue;
        }
        await visit(join(directory, entry.name), depth + 1);
        if (found.length >= MAX_PROJECTS) return;
      }
    };

    await visit(this.root, 0);
    return found.sort((a, b) =>
      a.id === "." ? -1 : b.id === "." ? 1 : a.name.localeCompare(b.name),
    );
  }

  /** Creates a new project directory containing an empty TaskBoard.md. */
  async createProject(name: string, directory?: string): Promise<ProjectInfo> {
    const title = name.trim();
    if (!title) throw new BoardError("invalid", "Project name is required.");

    const relativeDir = (directory?.trim() || slugify(title)).replace(/\\/g, "/");
    const target = resolve(this.root, relativeDir);
    if (!isInside(this.root, target)) {
      throw new BoardError("invalid", "Project directory must stay inside the workspace.");
    }

    const store = new BoardStore(target);
    if (await store.exists()) {
      throw new BoardError(
        "already_exists",
        `${BOARD_FILE_NAME} already exists in ${target}.`,
      );
    }

    await mkdir(target, { recursive: true });
    const board = await store.init(title);
    return projectInfoFromBoard(this.root, target, store.filePath, board, true);
  }

  /**
   * Resolves a project id, directory, or TaskBoard.md path to a directory.
   * Accepts `.` for the workspace root.
   */
  resolveReference(reference: string): { id: string; directory: string } {
    const cleaned = reference.trim() || ".";
    let candidate: string;
    if (cleaned === ".") {
      candidate = this.root;
    } else if (isAbsolute(cleaned)) {
      candidate = resolve(cleaned);
    } else {
      candidate = resolve(this.root, cleaned);
    }
    if (basename(candidate) === BOARD_FILE_NAME) candidate = dirname(candidate);
    if (!isInside(this.root, candidate)) {
      throw new BoardError(
        "invalid",
        `Project path escapes the workspace: ${reference}`,
      );
    }
    return { id: toProjectId(this.root, candidate), directory: candidate };
  }

  storeFor(reference: string): BoardStore {
    return new BoardStore(this.resolveReference(reference).directory);
  }

  async projectInfo(reference: string, board?: Board): Promise<ProjectInfo> {
    const { id, directory } = this.resolveReference(reference);
    const store = new BoardStore(directory);
    const exists = await store.exists();
    const loaded = board ?? (exists ? await store.read() : null);
    let updatedAt: string | null = null;
    try {
      updatedAt = (await stat(store.filePath)).mtime.toISOString();
    } catch {
      updatedAt = null;
    }
    return projectInfoFromBoard(
      this.root,
      directory,
      store.filePath,
      loaded,
      exists,
      updatedAt,
    );
  }
}

export function projectInfoFromBoard(
  root: string,
  directory: string,
  boardPath: string,
  board: Board | null,
  exists: boolean,
  updatedAt: string | null = null,
): ProjectInfo {
  const fallbackName = basename(directory) || "Workspace";
  return {
    id: toProjectId(root, directory),
    name: board?.title || fallbackName,
    directory,
    boardPath,
    updatedAt: exists ? updatedAt : null,
    counts: board ? countTasks(board.tasks) : emptyCounts(),
  };
}

async function describeProject(
  root: string,
  directory: string,
  boardPath: string,
): Promise<ProjectInfo> {
  let title: string | null = null;
  let board: Board | null = null;
  let updatedAt: string | null = null;
  try {
    const info = await stat(boardPath);
    updatedAt = info.mtime.toISOString();
    if (info.size <= MAX_PARSE_BYTES) {
      const source = await readFile(boardPath, "utf8");
      board = parseBoard(source);
      title = parseBoardTitle(source);
    }
  } catch {
    // Keep the project discoverable even when its file cannot be read right now.
  }

  return {
    id: toProjectId(root, directory),
    name: (title ?? board?.title ?? basename(directory)) || "Workspace",
    directory,
    boardPath,
    updatedAt,
    counts: board ? countTasks(board.tasks) : emptyCounts(),
  };
}

async function fileExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}
