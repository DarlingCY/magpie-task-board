import {
  BoardError,
  isTaskPriority,
  isTaskStatus,
  type NewTaskInput,
  type TaskPatch,
} from "./types.ts";

function optionalString(
  value: unknown,
  field: string,
  allowEmpty = false,
): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new BoardError("invalid", `${field} must be a string.`);
  }
  if (!allowEmpty && !value.trim()) {
    throw new BoardError("invalid", `${field} must not be empty.`);
  }
  return value;
}

function optionalTags(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.some((tag) => typeof tag !== "string")) {
    throw new BoardError("invalid", "tags must be an array of strings.");
  }
  return value as string[];
}

export function readNewTaskInput(args: Record<string, unknown>): NewTaskInput {
  const title = optionalString(args.title, "title");
  if (title === undefined) {
    throw new BoardError("invalid", "title is required.");
  }
  const description = optionalString(args.description, "description", true);
  const status = args.status;
  if (status !== undefined && !isTaskStatus(status)) {
    throw new BoardError("invalid", `Unknown status: ${String(status)}`);
  }
  const priority = args.priority;
  if (priority !== undefined && !isTaskPriority(priority)) {
    throw new BoardError("invalid", `Unknown priority: ${String(priority)}`);
  }
  return {
    title,
    description,
    status,
    priority,
    tags: optionalTags(args.tags),
  };
}

export function readTaskPatch(args: Record<string, unknown>): TaskPatch {
  const patch: TaskPatch = {};
  const title = optionalString(args.title, "title");
  if (title !== undefined) patch.title = title;
  const description = optionalString(args.description, "description", true);
  if (description !== undefined) patch.description = description;
  if (args.status !== undefined) {
    if (!isTaskStatus(args.status)) {
      throw new BoardError("invalid", `Unknown status: ${String(args.status)}`);
    }
    patch.status = args.status;
  }
  if (args.priority !== undefined) {
    if (!isTaskPriority(args.priority)) {
      throw new BoardError("invalid", `Unknown priority: ${String(args.priority)}`);
    }
    patch.priority = args.priority;
  }
  const tags = optionalTags(args.tags);
  if (tags !== undefined) patch.tags = tags;
  if (Object.keys(patch).length === 0) {
    throw new BoardError("invalid", "No task fields to update.");
  }
  return patch;
}

export function readProjectReference(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new BoardError("invalid", "project must be a string.");
  }
  return value.trim() || undefined;
}
