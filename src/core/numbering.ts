import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isRecord } from "./json.ts";
import { withLock } from "./lock.ts";
import { BoardError } from "./types.ts";

/** China Standard Time has no DST: the Beijing day is always UTC+8. */
const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;
const MAX_DAILY_SERIAL = 9999;
const DEFAULT_LOCK_TIMEOUT_MS = 5_000;

export const NUMBERING_FILE_NAME = "numbering.json";
export const NUMBERING_FILE_ENV = "TASKBOARD_NUMBERING_FILE";

/** The state file shared by every project of this user on this machine. */
export function defaultNumberingFile(): string {
  const configured = process.env[NUMBERING_FILE_ENV]?.trim();
  if (configured) return resolve(configured);
  return join(
    homedir(),
    ".config",
    "magpie",
    "magpie-task-board",
    NUMBERING_FILE_NAME,
  );
}

/**
 * The Beijing calendar day of an ISO instant, as `YYYYMMDD`. Only UTC
 * arithmetic is used, so the host time zone cannot shift the day.
 */
export function beijingDate(now: string): string {
  const time = Date.parse(now);
  if (!Number.isFinite(time)) {
    throw new BoardError("invalid", `Cannot read the clock value ${JSON.stringify(now)}.`);
  }
  const shifted = new Date(time + BEIJING_OFFSET_MS);
  const year = String(shifted.getUTCFullYear()).padStart(4, "0");
  const month = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const day = String(shifted.getUTCDate()).padStart(2, "0");
  return `${year}${month}${day}`;
}

/**
 * A generated task id: the Beijing date plus a four-digit daily serial.
 * Legacy `TASK-n` ids stay valid but are not date ids.
 */
export function isDateTaskId(value: string): boolean {
  if (!/^\d{12}$/.test(value)) return false;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(4, 6));
  const day = Number(value.slice(6, 8));
  if (month < 1 || month > 12 || day < 1) return false;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day > daysInMonth) return false;
  const serial = Number(value.slice(8));
  return serial >= 1 && serial <= MAX_DAILY_SERIAL;
}

interface NumberingState {
  /** Beijing day the serial belongs to, `YYYYMMDD`. */
  date: string;
  /** Highest serial issued that day. */
  last: number;
}

export interface TaskNumberSequenceOptions {
  /** State file; defaults to the `TASKBOARD_NUMBERING_FILE` override or the user's config folder. */
  file?: string;
  /** Clock returning an ISO instant, usually the board's `now`. */
  now: () => string;
  lockTimeoutMs?: number;
}

/**
 * The per-user, per-machine daily task-id sequence. The highest issued serial
 * is persisted outside any board, so deleting tasks, emptying a board or
 * restarting a service never reuses a number. Every project and every entry
 * point (page service, HTTP MCP, stdio MCP, CLI) shares the same file.
 */
export class TaskNumberSequence {
  readonly file: string;
  readonly #now: () => string;
  readonly #lockTimeoutMs: number;

  constructor(options: TaskNumberSequenceOptions) {
    this.file = resolve(options.file ?? defaultNumberingFile());
    this.#now = options.now;
    this.#lockTimeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  }

  /** Allocates the next id for the current Beijing day, e.g. `202612230001`. */
  async next(): Promise<string> {
    try {
      await mkdir(dirname(this.file), { recursive: true });
    } catch (error) {
      throw new BoardError(
        "io",
        `Cannot prepare the task numbering state ${this.file}: ${(error as Error).message}`,
      );
    }
    return withLock(
      `${this.file}.lock`,
      async () => {
        const today = beijingDate(this.#now());
        const state = await this.#read();
        if (state && state.date > today) {
          throw new BoardError(
            "invalid",
            `Task numbering stopped: ${this.file} is at ${state.date}, later than the Beijing date ${today}. The clock moved backwards, so no id was issued and the sequence was not reset.`,
          );
        }
        const last = state?.date === today ? state.last : 0;
        if (last >= MAX_DAILY_SERIAL) {
          throw new BoardError(
            "exhausted",
            `Daily task ids are used up for ${today}: ${MAX_DAILY_SERIAL} of ${MAX_DAILY_SERIAL} issued. No task was created; ids resume on the next Beijing day.`,
          );
        }
        const serial = last + 1;
        await this.#write({ date: today, last: serial });
        return `${today}${String(serial).padStart(4, "0")}`;
      },
      { what: "task numbering", timeoutMs: this.#lockTimeoutMs },
    );
  }

  async #read(): Promise<NumberingState | null> {
    let raw: string;
    try {
      raw = await readFile(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return null;
      throw new BoardError(
        "io",
        `Cannot read the task numbering state ${this.file}: ${(error as Error).message}`,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new BoardError(
        "invalid",
        `Task numbering state ${this.file} is not valid JSON. Refusing to reset to 0001; restore the file or delete it deliberately.`,
      );
    }
    const last = isRecord(parsed) ? parsed.last : undefined;
    if (
      !isRecord(parsed) ||
      typeof parsed.date !== "string" ||
      !/^\d{8}$/.test(parsed.date) ||
      !Number.isInteger(last) ||
      (last as number) < 0 ||
      (last as number) > MAX_DAILY_SERIAL
    ) {
      throw new BoardError(
        "invalid",
        `Task numbering state ${this.file} is damaged (expected {"date":"YYYYMMDD","last":N} with last at most ${MAX_DAILY_SERIAL}). Refusing to reset to 0001; restore the file or delete it deliberately.`,
      );
    }
    return { date: parsed.date, last: last as number };
  }

  async #write(state: NumberingState): Promise<void> {
    const temp = `${this.file}.${process.pid}.${Date.now()}.${Math.random()
      .toString(36)
      .slice(2)}.tmp`;
    await writeFile(temp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    for (let attempt = 0; attempt < 8; attempt += 1) {
      try {
        await rename(temp, this.file);
        return;
      } catch (error) {
        if (attempt === 7) {
          await rm(temp, { force: true }).catch(() => {});
          throw new BoardError(
            "io",
            `Cannot write the task numbering state ${this.file}: ${(error as Error).message}`,
          );
        }
        await sleep(15 * (attempt + 1));
      }
    }
  }
}
