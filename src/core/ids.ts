import type { TaskStatus } from "./types.ts";

const HASH_OFFSET = 2166136261;
const HASH_PRIME = 16777619;

/** Stable short hash used for ids of tasks written without an explicit id. */
export function hashId(seed: string): string {
  let hash = HASH_OFFSET;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, HASH_PRIME);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export function newTaskId(): string {
  return `t_${crypto.randomUUID().replaceAll("-", "").slice(0, 10)}`;
}

export function commentIdFor(
  taskId: string,
  index: number,
  createdAt: string,
  body: string,
): string {
  return `c_${hashId(`${taskId}\n${index}\n${createdAt}\n${body}`)}`;
}

export function slugify(value: string): string {
  const slug = value
    .normalize("NFKD")
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase();
  return slug || "project";
}

export function normalizeStatusHeading(heading: string): TaskStatus | null {
  const key = heading
    .trim()
    .toLowerCase()
    .replace(/[^a-z]/g, "");
  if (key === "todo" || key === "todos" || key === "backlog") return "todo";
  if (key === "inprogress" || key === "doing" || key === "wip") {
    return "in-progress";
  }
  if (key === "done" || key === "completed" || key === "complete") return "done";
  return null;
}

export function normalizePriority(
  value: string,
): "none" | "low" | "medium" | "high" {
  const key = value.trim().toLowerCase();
  if (key === "low" || key === "medium" || key === "high") return key;
  return "none";
}

export function oneLine(value: string): string {
  return value.replace(/\s*\r?\n\s*/g, " ").trim();
}

export function stripWrapping(value: string): string {
  let text = value.trim();
  if (text.length >= 2 && text.startsWith("`") && text.endsWith("`")) {
    text = text.slice(1, -1).trim();
  }
  if (text.length >= 4 && text.startsWith("**") && text.endsWith("**")) {
    text = text.slice(2, -2).trim();
  }
  return text;
}
