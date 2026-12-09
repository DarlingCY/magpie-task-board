import { setTimeout as sleep } from "node:timers/promises";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import {
  BoardError,
  isTaskPriority,
  isTaskStatus,
  type Board,
  type Comment,
  type NewTaskInput,
  type Task,
  type TaskPatch,

  type TaskStatus,
} from "./types.ts";
import {
  BOARD_FILE_NAME,
  createEmptyBoard,
  hasLegacyDoneSection,
  parseBoard,
  serializeBoard,
} from "./markdown.ts";
import { commentIdFor, oneLine } from "./ids.ts";

const LOCK_NAME = ".taskboard.lock";
const LOCK_STALE_MS = 30_000;
const LOCK_TIMEOUT_MS = 5_000;
const DEFAULT_TITLE = "Task Board";

export interface BoardStoreOptions {
  now?: () => string;
  lockTimeoutMs?: number;
}

export class BoardStore {
  readonly directory: string;
  readonly filePath: string;
  readonly #now: () => string;
  readonly #lockTimeoutMs: number;

  constructor(directory: string, options: BoardStoreOptions = {}) {
    this.directory = resolve(directory);
    this.filePath = join(this.directory, BOARD_FILE_NAME);
    this.#now = options.now ?? (() => new Date().toISOString());
    this.#lockTimeoutMs = options.lockTimeoutMs ?? LOCK_TIMEOUT_MS;
  }

  async exists(): Promise<boolean> {
    try {
      const info = await stat(this.filePath);
      return info.isFile();
    } catch (error) {
      if (isMissing(error)) return false;
      throw error;
    }
  }

  async read(): Promise<Board> {
    const text = await this.#readRaw();
    if (text === null) {
      throw new BoardError(
        "not_found",
        `No ${BOARD_FILE_NAME} in ${this.directory}. Create a board first.`,
      );
    }
    return parseBoard(text, { now: this.#now() });
  }

  /** Reads an existing board, or returns an empty unsaved board. */
  async readState(): Promise<{ board: Board; exists: boolean }> {
    const text = await this.#readRaw();
    return text === null
      ? { board: createEmptyBoard(this.#defaultTitle()), exists: false }
      : { board: parseBoard(text, { now: this.#now() }), exists: true };
  }

  /** Creates the board file when missing; returns the board either way. */
  async init(title = this.#defaultTitle()): Promise<Board> {
    await mkdir(this.directory, { recursive: true });
    return this.#withLock(async () => {
      const text = await this.#readRaw();
      if (text !== null) return parseBoard(text, { now: this.#now() });
      const board = createEmptyBoard(title);
      await this.#writeAtomic(serializeBoard(board));
      return board;
    });
  }

  /**
   * Removes the retired Done section and its tasks from an existing board.
   * The file is rewritten atomically only when that legacy section is present,
   * so repeat runs are no-ops.
   */
  async migrateLegacyStatuses(): Promise<boolean> {
    const text = await this.#readRaw();
    if (text === null || !hasLegacyDoneSection(text)) return false;
    return this.#withLock(async () => {
      const current = await this.#readRaw();
      if (current === null || !hasLegacyDoneSection(current)) return false;
      const board = parseBoard(current, { now: this.#now() });
      await this.#writeAtomic(serializeBoard(board));
      return true;
    });
  }

  async createTask(input: NewTaskInput): Promise<Task> {
    const title = oneLine(input.title ?? "");
    if (!title) throw new BoardError("invalid", "Task title is required.");
    if (input.status !== undefined && !isTaskStatus(input.status)) {
      throw new BoardError("invalid", `Unknown status: ${String(input.status)}`);
    }
    if (input.priority !== undefined && !isTaskPriority(input.priority)) {
      throw new BoardError("invalid", `Unknown priority: ${String(input.priority)}`);
    }

    return this.#transaction((board) => {
      const now = this.#now();
      const id = this.#uniqueTaskId(board);
      const task: Task = {
        id,
        title,
        description: normalizeBody(input.description ?? ""),
        status: input.status ?? "todo",
        priority: input.priority ?? "none",
        createdAt: now,
        updatedAt: now,
        comments: [],
        extra: {},
      };
      board.tasks.push(task);
      return task;
    });
  }

  async updateTask(taskId: string, patch: TaskPatch): Promise<Task> {
    const keys = Object.keys(patch).filter(
      (key) => (patch as Record<string, unknown>)[key] !== undefined,
    );
    if (keys.length === 0) {
      throw new BoardError("invalid", "No task fields to update.");
    }
    if (patch.title !== undefined && !oneLine(patch.title)) {
      throw new BoardError("invalid", "Task title cannot be empty.");
    }
    if (patch.status !== undefined && !isTaskStatus(patch.status)) {
      throw new BoardError("invalid", `Unknown status: ${String(patch.status)}`);
    }
    if (patch.priority !== undefined && !isTaskPriority(patch.priority)) {
      throw new BoardError("invalid", `Unknown priority: ${String(patch.priority)}`);
    }

    return this.#transaction((board) => {
      const task = findTask(board, taskId);
      if (patch.title !== undefined) task.title = oneLine(patch.title);
      if (patch.description !== undefined) {
        task.description = normalizeBody(patch.description);
      }
      if (patch.status !== undefined) task.status = patch.status;
      if (patch.priority !== undefined) task.priority = patch.priority;
      task.updatedAt = this.#now();
      return task;
    }, false);
  }

  async moveTask(
    taskId: string,
    status: TaskStatus,
    position?: number,
  ): Promise<Task> {
    if (!isTaskStatus(status)) {
      throw new BoardError("invalid", `Unknown status: ${String(status)}`);
    }

    return this.#transaction((board) => {
      const task = findTask(board, taskId);
      board.tasks.splice(board.tasks.indexOf(task), 1);
      task.status = status;

      const targetGroup = board.tasks.filter((item) => item.status === status);
      const clamped =
        position === undefined || !Number.isFinite(position)
          ? targetGroup.length
          : Math.max(0, Math.min(Math.trunc(position), targetGroup.length));

      if (clamped >= targetGroup.length) {
        const last = targetGroup.at(-1);
        const index = last ? board.tasks.indexOf(last) + 1 : board.tasks.length;
        board.tasks.splice(index, 0, task);
      } else {
        const index = board.tasks.indexOf(targetGroup[clamped]!);
        board.tasks.splice(index, 0, task);
      }

      task.updatedAt = this.#now();
      return task;
    }, false);
  }

  async deleteTask(taskId: string): Promise<Task> {
    return this.#transaction((board) => {
      const task = findTask(board, taskId);
      board.tasks.splice(board.tasks.indexOf(task), 1);
      return task;
    }, false);
  }

  /** Reads one task by id; throws not_found when the board or task is missing. */
  async readTask(taskId: string): Promise<Task> {
    return findTask(await this.read(), taskId);
  }

  async addComment(taskId: string, body: string): Promise<Comment> {
    const text = normalizeBody(body);
    if (!text) throw new BoardError("invalid", "Comment body is required.");

    return this.#transaction((board) => {
      const task = findTask(board, taskId);
      const now = this.#now();
      const usedIds = new Set(task.comments.map((item) => item.id));
      let id = commentIdFor(task.id, task.comments.length, now, text);
      if (usedIds.has(id)) {
        let suffix = 2;
        while (usedIds.has(`${id}-${suffix}`)) suffix += 1;
        id = `${id}-${suffix}`;
      }
      const comment: Comment = { id, createdAt: now, body: text };
      task.comments.push(comment);
      task.updatedAt = now;
      return comment;
    }, false);
  }

  async deleteComment(taskId: string, commentId: string): Promise<Comment> {
    return this.#transaction((board) => {
      const task = findTask(board, taskId);
      const index = task.comments.findIndex((item) => item.id === commentId);
      const comment = task.comments[index];
      if (!comment) {
        throw new BoardError("not_found", `Comment ${commentId} not found on ${taskId}.`);
      }
      task.comments.splice(index, 1);
      task.updatedAt = this.#now();
      return comment;
    }, false);
  }

  async #transaction<T>(
    mutate: (board: Board) => T | Promise<T>,
    createIfMissing = true,
  ): Promise<T> {
    await mkdir(this.directory, { recursive: true });
    return this.#withLock(async () => {
      const text = await this.#readRaw();
      if (text === null && !createIfMissing) {
        throw new BoardError(
          "not_found",
          `No ${BOARD_FILE_NAME} in ${this.directory}.`,
        );
      }
      const board =
        text === null
          ? createEmptyBoard(this.#defaultTitle())
          : parseBoard(text, { now: this.#now() });
      const result = await mutate(board);
      const next = serializeBoard(board);
      if (next !== text) await this.#writeAtomic(next);
      return result;
    });
  }

  async #withLock<T>(run: () => Promise<T>): Promise<T> {
    const lockPath = join(this.directory, LOCK_NAME);
    const deadline = Date.now() + this.#lockTimeoutMs;
    let acquired = false;

    while (!acquired) {
      try {
        await mkdir(lockPath);
        acquired = true;
      } catch (error) {
        if (!isExists(error)) throw error;
        let age = 0;
        try {
          age = Date.now() - (await stat(lockPath)).mtimeMs;
        } catch {
          age = 0;
        }
        if (age > LOCK_STALE_MS) {
          await rm(lockPath, { recursive: true, force: true });
          continue;
        }
        if (Date.now() > deadline) {
          throw new BoardError(
            "locked",
            `Timed out waiting for the board lock (${lockPath}). Another writer may be stuck.`,
          );
        }
        await sleep(10 + Math.random() * 15);
      }
    }

    try {
      return await run();
    } finally {
      await rm(lockPath, { recursive: true, force: true }).catch(() => {});
    }
  }

  async #readRaw(): Promise<string | null> {
    try {
      return await readFile(this.filePath, "utf8");
    } catch (error) {
      if (isMissing(error)) return null;
      throw new BoardError("io", `Cannot read ${this.filePath}: ${(error as Error).message}`);
    }
  }

  async #writeAtomic(content: string): Promise<void> {
    const temp = `${this.filePath}.${process.pid}.${Date.now()}.${Math.random()
      .toString(36)
      .slice(2)}.tmp`;
    await writeFile(temp, content, "utf8");
    for (let attempt = 0; attempt < 8; attempt += 1) {
      try {
        await rename(temp, this.filePath);
        return;
      } catch (error) {
        if (attempt === 7) {
          await rm(temp, { force: true }).catch(() => {});
          throw new BoardError(
            "io",
            `Cannot replace ${this.filePath}: ${(error as Error).message}`,
          );
        }
        await sleep(15 * (attempt + 1));
      }
    }
  }

  #defaultTitle(): string {
    return basename(this.directory) || DEFAULT_TITLE;
  }

  #uniqueTaskId(board: Board): string {
    let max = 0;
    for (const task of board.tasks) {
      const match = /^TASK-(\d+)$/.exec(task.id);
      if (match) max = Math.max(max, Number(match[1]));
    }
    return `TASK-${max + 1}`;
  }
}

function findTask(board: Board, taskId: string): Task {
  const task = board.tasks.find((item) => item.id === taskId);
  if (!task) throw new BoardError("not_found", `Task ${taskId} not found.`);
  return task;
}

function normalizeBody(value: string): string {
  return value.replace(/\r\n?/g, "\n").trim();
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

function isExists(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "EEXIST";
}


