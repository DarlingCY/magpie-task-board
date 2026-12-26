import { setTimeout as sleep } from "node:timers/promises";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { assertNoPendingAssetRefs, cleanupClipboardAssets } from "./assets.ts";
import { BOARD_LOCK_NAME, withLock } from "./lock.ts";
import { TaskNumberSequence } from "./numbering.ts";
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
import type { TransitionPlan } from "./workflow.ts";

const LOCK_STALE_MS = 30_000;
const LOCK_TIMEOUT_MS = 5_000;
const DEFAULT_TITLE = "Task Board";

const CONFIRM_TO_TODO_ONLY =
  "待确认任务确认后只能转为待办：请先确认并转为待办，再开始执行。";

const ACCEPTANCE_FROM_IN_PROGRESS_ONLY =
  "只有进行中的任务可以移入待验收（acceptance）：任务需先处于进行中（in-progress）并交付后才能等待验收。";

const CANNOT_CREATE_IN_ACCEPTANCE =
  "任务不能直接创建在待验收（acceptance）列：请先创建到待办或进行中（in-progress），交付后再移入待验收。";

const ACCEPTANCE_REJECT_ONLY =
  "待验收任务只能通过「打回」退回进行中（in-progress），并填写打回评论。";

export interface BoardStoreOptions {
  now?: () => string;
  lockTimeoutMs?: number;
  /** Shared task-numbering state; defaults to the user's config file. */
  numberingFile?: string;
}

export class BoardStore {
  readonly directory: string;
  readonly filePath: string;
  readonly #now: () => string;
  readonly #lockTimeoutMs: number;
  readonly #sequence: TaskNumberSequence;

  constructor(directory: string, options: BoardStoreOptions = {}) {
    this.directory = resolve(directory);
    this.filePath = join(this.directory, BOARD_FILE_NAME);
    this.#now = options.now ?? (() => new Date().toISOString());
    this.#lockTimeoutMs = options.lockTimeoutMs ?? LOCK_TIMEOUT_MS;
    this.#sequence = new TaskNumberSequence({
      file: options.numberingFile,
      now: () => this.#now(),
      lockTimeoutMs: this.#lockTimeoutMs,
    });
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
    if (input.status === "acceptance") {
      throw new BoardError("invalid", CANNOT_CREATE_IN_ACCEPTANCE);
    }
    if (input.priority !== undefined && !isTaskPriority(input.priority)) {
      throw new BoardError("invalid", `Unknown priority: ${String(input.priority)}`);
    }

    return this.#transaction(async (board) => {
      const now = this.#now();
      const id = await this.#nextTaskId(board);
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

    return this.#transaction(
      (board) => {
        const task = findTask(board, taskId);
        if (patch.status !== undefined) {
          assertStatusChangeAllowed(task.status, patch.status);
        }
        if (patch.title !== undefined) task.title = oneLine(patch.title);
        if (patch.description !== undefined) {
          task.description = normalizeBody(patch.description);
        }
        if (patch.status !== undefined) task.status = patch.status;
        if (patch.priority !== undefined) task.priority = patch.priority;
        task.updatedAt = this.#now();
        return task;
      },
      { createIfMissing: false, sweepAssets: patch.description !== undefined },
    );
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
      assertStatusChangeAllowed(task.status, status);
      placeTaskInStatus(board, task, status, position);
      task.updatedAt = this.#now();
      return task;
    }, { createIfMissing: false });
  }

  async deleteTask(taskId: string): Promise<Task> {
    return this.#transaction(
      (board) => {
        const task = findTask(board, taskId);
        board.tasks.splice(board.tasks.indexOf(task), 1);
        return task;
      },
      { createIfMissing: false, sweepAssets: true },
    );
  }

  /**
   * Applies a workflow plan computed from the task's current status inside the
   * board write lock, so concurrent transitions never act on a stale status.
   * An empty plan changes nothing and leaves the file untouched. A deletion
   * plan removes the task and then sweeps managed screenshots whose last
   * reference disappeared.
   */
  async applyTransition(
    taskId: string,
    plan: (status: TaskStatus) => TransitionPlan,
  ): Promise<Task> {
    const result = await this.#transaction(
      (board) => {
        const task = findTask(board, taskId);
        const next = plan(task.status);
        if (next.delete) {
          board.tasks.splice(board.tasks.indexOf(task), 1);
          return { task, changed: true, deleted: true };
        }
        const { status = task.status, comment } = next;
        if (status === task.status && comment === undefined) {
          return { task, changed: false, deleted: false };
        }
        let body: string | undefined;
        if (comment !== undefined) {
          body = normalizeBody(comment);
          if (!body) throw new BoardError("invalid", "Comment body is required.");
        }
        assertStatusChangeAllowed(task.status, status, {
          allowAcceptanceReject: body !== undefined,
        });
        const now = this.#now();
        if (body !== undefined) appendComment(task, body, now);
        if (status !== task.status) placeTaskInStatus(board, task, status);
        task.updatedAt = now;
        return { task, changed: true, deleted: false };
      },
      {
        createIfMissing: false,
        shouldWrite: ({ changed }) => changed,
        sweepAssets: ({ deleted }) => deleted,
      },
    );
    return result.task;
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
      const comment = appendComment(task, text, now);
      task.updatedAt = now;
      return comment;
    }, { createIfMissing: false });
  }

  async deleteComment(taskId: string, commentId: string): Promise<Comment> {
    return this.#transaction(
      (board) => {
        const task = findTask(board, taskId);
        const index = task.comments.findIndex((item) => item.id === commentId);
        const comment = task.comments[index];
        if (!comment) {
          throw new BoardError("not_found", `Comment ${commentId} not found on ${taskId}.`);
        }
        task.comments.splice(index, 1);
        task.updatedAt = this.#now();
        return comment;
      },
      { createIfMissing: false, sweepAssets: true },
    );
  }

  async #transaction<T>(
    mutate: (board: Board) => T | Promise<T>,
    options: {
      createIfMissing?: boolean;
      sweepAssets?: boolean | ((result: T) => boolean);
      shouldWrite?: (result: T) => boolean;
    } = {},
  ): Promise<T> {
    await mkdir(this.directory, { recursive: true });
    return this.#withLock(async () => {
      const text = await this.#readRaw();
      if (text === null && options.createIfMissing === false) {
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
      if (options.shouldWrite && !options.shouldWrite(result)) return result;
      const next = serializeBoard(board);
      if (next !== text) await this.#writeAtomic(next);
      const sweepAssets =
        typeof options.sweepAssets === "function"
          ? options.sweepAssets(result)
          : options.sweepAssets;
      if (sweepAssets && text !== null) {
        // The board is persisted; re-read it so the cleanup pass judges the
        // stored references, and keep it inside the same lock so no write can
        // add a reference between the check and the unlink.
        await this.#sweepClipboardAssets();
      }
      return result;
    });
  }

  async #sweepClipboardAssets(): Promise<void> {
    let boardText: string | null;
    try {
      boardText = await this.#readRaw();
    } catch {
      // A failed read is retried by the next reference-removing write; never
      // let cleanup turn a saved operation into an error.
      return;
    }
    if (boardText === null) return;
    await cleanupClipboardAssets(this.directory, boardText);
  }

  async #withLock<T>(run: () => Promise<T>): Promise<T> {
    return withLock(join(this.directory, BOARD_LOCK_NAME), run, {
      what: "board",
      timeoutMs: this.#lockTimeoutMs,
    });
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

  /**
   * Allocates the next id from the user-wide daily sequence. Ids already on
   * this board are skipped, so a restored or copied board cannot gain a
   * duplicate while every allocation still advances the shared counter.
   */
  async #nextTaskId(board: Board): Promise<string> {
    const used = new Set(board.tasks.map((task) => task.id));
    for (;;) {
      const id = await this.#sequence.next();
      if (!used.has(id)) return id;
    }
  }
}

function findTask(board: Board, taskId: string): Task {
  const task = board.tasks.find((item) => item.id === taskId);
  if (!task) throw new BoardError("not_found", `Task ${taskId} not found.`);
  return task;
}

/**
 * Human-board status rules: a task in confirm leaves confirm only to todo,
 * acceptance is entered only from in-progress, and leaving acceptance requires
 * the reject workflow (in-progress plus a comment). Staying in the same column
 * is always allowed so tasks can be edited and reordered.
 */
function assertStatusChangeAllowed(
  current: TaskStatus,
  next: TaskStatus,
  options: { allowAcceptanceReject?: boolean } = {},
): void {
  if (current === next) return;
  if (current === "confirm" && next !== "todo") {
    throw new BoardError("invalid", CONFIRM_TO_TODO_ONLY);
  }
  if (
    current === "acceptance" &&
    !(options.allowAcceptanceReject && next === "in-progress")
  ) {
    throw new BoardError("invalid", ACCEPTANCE_REJECT_ONLY);
  }
  if (next === "acceptance" && current !== "in-progress") {
    throw new BoardError("invalid", ACCEPTANCE_FROM_IN_PROGRESS_ONLY);
  }
}

/**
 * Moves a task to its target column, appending it to the end of that group
 * when no position is given, or inserting it at `position`.
 */
function placeTaskInStatus(
  board: Board,
  task: Task,
  status: TaskStatus,
  position?: number,
): void {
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
}

function appendComment(task: Task, body: string, now: string): Comment {
  const usedIds = new Set(task.comments.map((item) => item.id));
  let id = commentIdFor(task.id, task.comments.length, now, body);
  if (usedIds.has(id)) {
    let suffix = 2;
    while (usedIds.has(`${id}-${suffix}`)) suffix += 1;
    id = `${id}-${suffix}`;
  }
  const comment: Comment = { id, createdAt: now, body };
  task.comments.push(comment);
  return comment;
}

function normalizeBody(value: string): string {
  const text = value.replace(/\r\n?/g, "\n").trim();
  assertNoPendingAssetRefs(text);
  return text;
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}
