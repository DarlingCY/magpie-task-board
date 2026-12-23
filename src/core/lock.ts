import { mkdir, rm, stat } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { BoardError } from "./types.ts";

/** Lock directory shared by board writes and pasted-attachment writes. */
export const BOARD_LOCK_NAME = ".taskboard.lock";

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_STALE_MS = 30_000;

export interface LockOptions {
  /** How long to wait for the holder before giving up. */
  timeoutMs?: number;
  /** A lock directory older than this is treated as abandoned. */
  staleMs?: number;
  /** Named in the timeout error, e.g. "board". */
  what?: string;
}

function isExists(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "EEXIST";
}

/**
 * Runs `run` while holding an `mkdir` lock directory. The directory is
 * created atomically, so separate processes serialize on it, and it is
 * removed afterwards even when `run` throws.
 */
export async function withLock<T>(
  lockPath: string,
  run: () => Promise<T>,
  options: LockOptions = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const staleMs = options.staleMs ?? DEFAULT_STALE_MS;
  const what = options.what ?? "resource";
  const deadline = Date.now() + timeoutMs;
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
      if (age > staleMs) {
        await rm(lockPath, { recursive: true, force: true });
        continue;
      }
      if (Date.now() > deadline) {
        throw new BoardError(
          "locked",
          `Timed out waiting for the ${what} lock (${lockPath}). Another writer may be stuck.`,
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
