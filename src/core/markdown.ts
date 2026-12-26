import {
  commentIdFor,
  isLegacyDoneHeading,
  normalizePriority,
  normalizeStatusHeading,
  oneLine,
  stripWrapping,
} from "./ids.ts";
import { isDateTaskId } from "./numbering.ts";
import {
  STATUS_LABELS,
  TASK_STATUSES,
  type Board,
  type Comment,
  type Task,
  type TaskPriority,
  type TaskStatus,
} from "./types.ts";

export const BOARD_FILE_NAME = "TaskBoard.md";
const DEFAULT_TITLE = "Task Board";
const META_LINE = /^[-*]\s+(?:\*\*)?([A-Za-z][A-Za-z0-9 _-]*?)(?:\*\*)?\s*:\s*(.*)$/;
const COMMENT_BOLD = /^\*\*(\d{4}-\d{2}-\d{2}T[^*]*)\*\*\s*(?:—|–|--|-)?\s*(.*)$/;
const COMMENT_PLAIN = /^(\d{4}-\d{2}-\d{2}T[^\s—–]+)\s*(?:—|–|--|-)\s*(.*)$/;

interface RawComment {
  createdAt: string | null;
  lines: string[];
}

interface RawTask {
  title: string;
  meta: Map<string, string>;
  extra: Map<string, string>;
  body: string[];
  comments: RawComment[];
  phase: "header" | "body" | "comments";
}

export interface ParseOptions {
  /** Timestamp used when hand-written tasks/comments have none. */
  now?: string;
}

export function createEmptyBoard(title = DEFAULT_TITLE): Board {
  return {
    title: oneLine(title) || DEFAULT_TITLE,
    intro: "",
    tasks: [],
  };
}

/** Fast title read for project discovery without parsing the whole board. */
export function parseBoardTitle(source: string): string | null {
  for (const line of source.split(/\r?\n/)) {
    const match = /^#\s+(.+?)\s*$/.exec(line);
    if (match?.[1]) return match[1].trim();
  }
  return null;
}

/** True when the file still has a retired Done section. */
export function hasLegacyDoneSection(source: string): boolean {
  for (const line of source.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n")) {
    const match = /^##\s+(.+?)\s*$/.exec(line);
    if (match?.[1] && isLegacyDoneHeading(match[1])) return true;
  }
  return false;
}

export function parseBoard(source: string, options: ParseOptions = {}): Board {
  const now = options.now ?? new Date().toISOString();
  const lines = source.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");

  let title: string | null = null;
  const intro: string[] = [];
  const rawTasks: Array<{ raw: RawTask; status: TaskStatus }> = [];
  let column: TaskStatus | null = null;
  let current: RawTask | null = null;
  let sawColumn = false;
  let skipping = false;

  const finishTask = () => {
    if (!current) return;
    rawTasks.push({ raw: current, status: column ?? "todo" });
    current = null;
  };

  for (const line of lines) {
    const h1 = /^#\s+(.+?)\s*$/.exec(line);
    const h2 = /^##\s+(.+?)\s*$/.exec(line);
    const h3 = /^###\s+(.+?)\s*$/.exec(line);
    const h4 = /^####\s+(.+?)\s*$/.exec(line);

    if (h1) {
      if (!skipping && !sawColumn && !current && title === null) {
        title = h1[1]!.trim();
        continue;
      }
      if (current) current.body.push(line);
      else if (!skipping) intro.push(line);
      continue;
    }

    if (h2) {
      const status = normalizeStatusHeading(h2[1]!);
      finishTask();
      if (status) {
        column = status;
        sawColumn = true;
        skipping = false;
      } else if (skipping || sawColumn || isLegacyDoneHeading(h2[1]!)) {
        // The retired Done column and any other unsupported column are
        // dropped entirely: their tasks are removed, and nothing from the
        // section leaks into the board intro.
        column = null;
        skipping = true;
      } else {
        intro.push(line);
      }
      continue;
    }

    if (h3 && sawColumn && !skipping) {
      finishTask();
      current = {
        title: h3[1]!.trim(),
        meta: new Map(),
        extra: new Map(),
        body: [],
        comments: [],
        phase: "header",
      };
      continue;
    }

    if (skipping) continue;

    if (!current) {
      intro.push(line);
      continue;
    }

    if (current.phase !== "comments" && h4 && /^comments?$/i.test(h4[1]!.trim())) {
      current.phase = "comments";
      continue;
    }

    if (current.phase === "header") {
      if (line.trim() === "") continue;
      const meta = META_LINE.exec(line);
      if (meta) {
        const key = meta[1]!.trim().toLowerCase();
        const value = stripWrapping(meta[2] ?? "");
        if (key === "tags") continue;
        if (["id", "created", "updated", "priority", "status"].includes(key)) {
          current.meta.set(key, value);
        } else {
          current.extra.set(meta[1]!.trim(), value);
        }
        continue;
      }
      current.phase = "body";
      current.body.push(line);
      continue;
    }

    if (current.phase === "body") {
      current.body.push(line);
      continue;
    }

    // Comments section.
    if (h4) {
      // A nested heading that is not "Comments" is comment prose.
      current.comments.at(-1)?.lines.push(line);
      continue;
    }
    const item = /^[-*]\s+(.*)$/.exec(line);
    if (item) {
      current.comments.push({ createdAt: null, lines: [item[1]!] });
      continue;
    }
    if (line.trim() === "") {
      const last = current.comments.at(-1);
      if (last && last.lines.at(-1) !== "") last.lines.push("");
      continue;
    }
    const last = current.comments.at(-1);
    if (last) {
      // The canonical writer indents continuation lines by two spaces; strip
      // only that indent (or a single lenient space) so inner indentation survives.
      last.lines.push(
        line.startsWith("  ") ? line.slice(2) : line.startsWith(" ") ? line.slice(1) : line,
      );
    } else {
      current.comments.push({ createdAt: null, lines: [line.trim()] });
    }
  }
  finishTask();

  return {
    title: title ?? DEFAULT_TITLE,
    intro: trimBlankLines(intro).join("\n"),
    tasks: materializeTasks(rawTasks, now),
  };
}

const LEGACY_TASK_ID = /^TASK-(\d+)$/;

function materializeTasks(
  rawTasks: Array<{ raw: RawTask; status: TaskStatus }>,
  now: string,
): Task[] {
  const usedNumbers = new Set<number>();
  const usedDateIds = new Set<string>();
  const ids = new Array<string>(rawTasks.length);
  const pending: number[] = [];
  rawTasks.forEach(({ raw }, index) => {
    const value = raw.meta.get("id")?.trim() ?? "";
    const legacy = LEGACY_TASK_ID.exec(value);
    const number = legacy ? Number(legacy[1]) : NaN;
    if (legacy && Number.isSafeInteger(number) && number >= 1 && !usedNumbers.has(number)) {
      usedNumbers.add(number);
      ids[index] = `TASK-${number}`;
      return;
    }
    // A generated date id is already unique and authoritative: never rewrite
    // it to TASK-n, so new and legacy ids coexist on one board.
    if (isDateTaskId(value) && !usedDateIds.has(value)) {
      usedDateIds.add(value);
      ids[index] = value;
      return;
    }
    pending.push(index);
  });
  let next = 1;
  for (const index of pending) {
    while (usedNumbers.has(next)) next += 1;
    usedNumbers.add(next);
    ids[index] = `TASK-${next}`;
  }
  return rawTasks.map(({ raw, status }, index) =>
    materializeTask(raw, status, now, ids[index]!),
  );
}

function materializeTask(
  raw: RawTask,
  status: TaskStatus,
  now: string,
  id: string,
): Task {
  const createdAt = raw.meta.get("created") || now;
  const updatedAt = raw.meta.get("updated") || createdAt;
  const priority: TaskPriority = normalizePriority(raw.meta.get("priority") ?? "none");

  const usedCommentIds = new Set<string>();
  const comments: Comment[] = [];
  raw.comments.forEach((item, index) => {
    const itemLines = trimBlankLines(item.lines);
    const first = itemLines[0] ?? "";
    let createdAt = item.createdAt;
    let body = itemLines.join("\n").trim();
    if (!createdAt) {
      const bold = COMMENT_BOLD.exec(first);
      const plain = COMMENT_PLAIN.exec(first);
      if (bold) {
        createdAt = bold[1]!.trim();
        body = [bold[2] ?? "", ...itemLines.slice(1)].join("\n").trim();
      } else if (plain) {
        createdAt = plain[1]!.trim();
        body = [plain[2] ?? "", ...itemLines.slice(1)].join("\n").trim();
      }
    }
    if (!body) return;
    createdAt ??= now;
    let commentId = commentIdFor(id, index, createdAt, body);
    if (usedCommentIds.has(commentId)) {
      let suffix = 2;
      while (usedCommentIds.has(`${commentId}-${suffix}`)) suffix += 1;
      commentId = `${commentId}-${suffix}`;
    }
    usedCommentIds.add(commentId);
    comments.push({ id: commentId, createdAt, body });
  });

  return {
    id,
    title: oneLine(raw.title) || "Untitled task",
    description: trimBlankLines(raw.body).join("\n"),
    status,
    priority,
    createdAt,
    updatedAt,
    comments,
    extra: Object.fromEntries(raw.extra),
  };
}


function trimBlankLines(lines: string[]): string[] {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start]!.trim() === "") start += 1;
  while (end > start && lines[end - 1]!.trim() === "") end -= 1;
  return lines.slice(start, end);
}

export function serializeBoard(board: Board): string {
  const chunks: string[] = [`# ${oneLine(board.title) || DEFAULT_TITLE}`];
  const intro = board.intro.trim();
  if (intro) chunks.push(intro);

  for (const status of TASK_STATUSES) {
    const tasks = board.tasks.filter((task) => task.status === status);
    const heading = `## ${STATUS_LABELS[status]}`;
    const body = tasks.map(serializeTask).join("\n\n");
    chunks.push(body ? `${heading}\n\n${body}` : heading);
  }

  return `${chunks.join("\n\n")}\n`;
}

function serializeTask(task: Task): string {
  const lines: string[] = [`### ${oneLine(task.title) || "Untitled task"}`];
  lines.push(`- id: \`${task.id}\``);
  if (task.priority !== "none") lines.push(`- priority: ${task.priority}`);
  lines.push(`- created: ${task.createdAt}`);
  lines.push(`- updated: ${task.updatedAt}`);
  for (const [key, value] of Object.entries(task.extra)) {
    if (key.trim() && value.trim()) lines.push(`- ${oneLine(key)}: ${oneLine(value)}`);
  }

  if (task.description.trim()) {
    lines.push("", ...task.description.replace(/\r\n?/g, "\n").split("\n"));
  }

  if (task.comments.length > 0) {
    lines.push("", "#### Comments", "");
    for (const comment of task.comments) {
      const bodyLines = comment.body.replace(/\r\n?/g, "\n").split("\n");
      const first = bodyLines[0] ?? "";
      lines.push(first ? `- **${comment.createdAt}** — ${first}` : `- **${comment.createdAt}** —`);
      for (const extra of bodyLines.slice(1)) {
        lines.push(extra ? `  ${extra}` : "  ");
      }
    }
  }

  return lines.join("\n");
}

export function summarizeBoard(board: Board): {
  title: string;
  counts: Record<TaskStatus, number>;
  total: number;
} {
  const counts: Record<TaskStatus, number> = {
    confirm: 0,
    todo: 0,
    "in-progress": 0,
    acceptance: 0,
  };
  for (const task of board.tasks) counts[task.status] += 1;
  return { title: board.title, counts, total: board.tasks.length };
}
