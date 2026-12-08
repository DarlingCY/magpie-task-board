#!/usr/bin/env node

// src/cli.ts
import { spawn } from "node:child_process";
import { resolve as resolve4 } from "node:path";
// package.json
var package_default = {
  name: "magpie-task-board",
  version: "0.1.0",
  description: "Project-local TaskBoard.md task board with a Magpie sidebar page, To Do / In Progress / Done columns, comments, and an MCP server registered by the Library plugin",
  type: "module",
  main: "./index.mjs",
  license: "MIT",
  author: "DarlingCY",
  homepage: "https://github.com/DarlingCY/magpie-task-board",
  repository: {
    type: "git",
    url: "git+https://github.com/DarlingCY/magpie-task-board.git"
  },
  keywords: [
    "task-board",
    "kanban",
    "markdown",
    "mcp",
    "magpie",
    "magpie-plugin",
    "magpie-page",
    "claude-plugin"
  ],
  bin: {
    taskboard: "./dist/taskboard.mjs",
    "taskboard-mcp": "./dist/mcp.mjs"
  },
  files: [
    "dist",
    "src",
    ".claude-plugin",
    ".mcp.json",
    "index.mjs",
    "page",
    "skills",
    "README.md",
    "LICENSE"
  ],
  magpie: {
    name: "Task Board",
    summary: {
      en: "Project TaskBoard.md boards in magpie's sidebar: To Do, In Progress, Done, with comments.",
      zh: "在 magpie 侧栏打开项目的 TaskBoard.md 看板：待办、进行中、完成，支持评论。"
    },
    page: {
      title: "Task Board",
      titles: {
        zh: "任务看板"
      },
      file: "page/index.html",
      icon: "page/icon.svg"
    },
    options: {
      port: 3478
    }
  },
  scripts: {
    build: "bun scripts/build.mjs",
    serve: "node dist/taskboard.mjs serve",
    mcp: "node dist/mcp.mjs",
    init: "node dist/taskboard.mjs init",
    "install:magpie": "node scripts/install-magpie.mjs",
    test: "bun test",
    typecheck: "tsc --noEmit",
    prepack: "bun run build"
  },
  engines: {
    node: ">=20"
  },
  devDependencies: {
    "@types/bun": "^1.4.5",
    typescript: "^7.0.2"
  }
};

// src/core/store.ts
import { setTimeout as sleep } from "node:timers/promises";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";

// src/core/types.ts
var TASK_STATUSES = ["todo", "in-progress", "done"];
var STATUS_LABELS = {
  todo: "To Do",
  "in-progress": "In Progress",
  done: "Done"
};
var PRIORITIES = ["none", "low", "medium", "high"];

class BoardError extends Error {
  code;
  constructor(code, message) {
    super(message);
    this.name = "BoardError";
    this.code = code;
  }
}
function isTaskStatus(value) {
  return typeof value === "string" && TASK_STATUSES.includes(value);
}
function isTaskPriority(value) {
  return typeof value === "string" && PRIORITIES.includes(value);
}
function emptyCounts() {
  return { todo: 0, "in-progress": 0, done: 0, total: 0 };
}
function countTasks(tasks) {
  const counts = emptyCounts();
  for (const task of tasks) {
    counts[task.status] += 1;
    counts.total += 1;
  }
  return counts;
}
function groupColumns(tasks) {
  return TASK_STATUSES.map((status) => ({
    status,
    label: STATUS_LABELS[status],
    tasks: tasks.filter((task) => task.status === status)
  }));
}

// src/core/ids.ts
var HASH_OFFSET = 2166136261;
var HASH_PRIME = 16777619;
function hashId(seed) {
  let hash = HASH_OFFSET;
  for (let i = 0;i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, HASH_PRIME);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}
function commentIdFor(taskId, index, createdAt, body) {
  return `c_${hashId(`${taskId}
${index}
${createdAt}
${body}`)}`;
}
function slugify(value) {
  const slug = value.normalize("NFKD").replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "").toLowerCase();
  return slug || "project";
}
function normalizeStatusHeading(heading) {
  const key = heading.trim().toLowerCase().replace(/[^a-z]/g, "");
  if (key === "todo" || key === "todos" || key === "backlog")
    return "todo";
  if (key === "inprogress" || key === "doing" || key === "wip") {
    return "in-progress";
  }
  if (key === "done" || key === "completed" || key === "complete")
    return "done";
  return null;
}
function normalizePriority(value) {
  const key = value.trim().toLowerCase();
  if (key === "low" || key === "medium" || key === "high")
    return key;
  return "none";
}
function oneLine(value) {
  return value.replace(/\s*\r?\n\s*/g, " ").trim();
}
function stripWrapping(value) {
  let text = value.trim();
  if (text.length >= 2 && text.startsWith("`") && text.endsWith("`")) {
    text = text.slice(1, -1).trim();
  }
  if (text.length >= 4 && text.startsWith("**") && text.endsWith("**")) {
    text = text.slice(2, -2).trim();
  }
  return text;
}

// src/core/markdown.ts
var BOARD_FILE_NAME = "TaskBoard.md";
var DEFAULT_TITLE = "Task Board";
var META_LINE = /^[-*]\s+(?:\*\*)?([A-Za-z][A-Za-z0-9 _-]*?)(?:\*\*)?\s*:\s*(.*)$/;
var COMMENT_BOLD = /^\*\*(\d{4}-\d{2}-\d{2}T[^*]*)\*\*\s*(?:—|–|--|-)?\s*(.*)$/;
var COMMENT_PLAIN = /^(\d{4}-\d{2}-\d{2}T[^\s—–]+)\s*(?:—|–|--|-)\s*(.*)$/;
function createEmptyBoard(title = DEFAULT_TITLE) {
  return {
    title: oneLine(title) || DEFAULT_TITLE,
    intro: "",
    tasks: []
  };
}
function parseBoardTitle(source) {
  for (const line of source.split(/\r?\n/)) {
    const match = /^#\s+(.+?)\s*$/.exec(line);
    if (match?.[1])
      return match[1].trim();
  }
  return null;
}
function parseBoard(source, options = {}) {
  const now = options.now ?? new Date().toISOString();
  const lines = source.replace(/^\uFEFF/, "").replace(/\r\n?/g, `
`).split(`
`);
  let title = null;
  const intro = [];
  const rawTasks = [];
  let column = null;
  let current = null;
  let sawColumn = false;
  const finishTask = () => {
    if (!current)
      return;
    rawTasks.push({ raw: current, status: column ?? "todo" });
    current = null;
  };
  for (const line of lines) {
    const h1 = /^#\s+(.+?)\s*$/.exec(line);
    const h2 = /^##\s+(.+?)\s*$/.exec(line);
    const h3 = /^###\s+(.+?)\s*$/.exec(line);
    const h4 = /^####\s+(.+?)\s*$/.exec(line);
    if (h1) {
      if (!sawColumn && !current && title === null) {
        title = h1[1].trim();
        continue;
      }
      if (current)
        current.body.push(line);
      else
        intro.push(line);
      continue;
    }
    if (h2) {
      const status = normalizeStatusHeading(h2[1]);
      finishTask();
      if (status) {
        column = status;
        sawColumn = true;
      } else if (sawColumn) {
        intro.push(line);
      } else {
        intro.push(line);
      }
      continue;
    }
    if (h3 && sawColumn) {
      finishTask();
      current = {
        title: h3[1].trim(),
        meta: new Map,
        extra: new Map,
        body: [],
        comments: [],
        phase: "header"
      };
      continue;
    }
    if (!current) {
      intro.push(line);
      continue;
    }
    if (current.phase !== "comments" && h4 && /^comments?$/i.test(h4[1].trim())) {
      current.phase = "comments";
      continue;
    }
    if (current.phase === "header") {
      if (line.trim() === "")
        continue;
      const meta = META_LINE.exec(line);
      if (meta) {
        const key = meta[1].trim().toLowerCase();
        const value = stripWrapping(meta[2] ?? "");
        if (key === "tags")
          continue;
        if (["id", "created", "updated", "priority", "status"].includes(key)) {
          current.meta.set(key, value);
        } else {
          current.extra.set(meta[1].trim(), value);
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
    if (h4) {
      current.comments.at(-1)?.lines.push(line);
      continue;
    }
    const item = /^[-*]\s+(.*)$/.exec(line);
    if (item) {
      current.comments.push({ createdAt: null, lines: [item[1]] });
      continue;
    }
    if (line.trim() === "") {
      const last = current.comments.at(-1);
      if (last && last.lines.at(-1) !== "")
        last.lines.push("");
      continue;
    }
    const last = current.comments.at(-1);
    if (last) {
      last.lines.push(line.replace(/^ {1,4}/, ""));
    } else {
      current.comments.push({ createdAt: null, lines: [line.trim()] });
    }
  }
  finishTask();
  return {
    title: title ?? DEFAULT_TITLE,
    intro: trimBlankLines(intro).join(`
`),
    tasks: materializeTasks(rawTasks, now)
  };
}
var TASK_ID = /^TASK-(\d+)$/;
function materializeTasks(rawTasks, now) {
  const used = new Set;
  const ids = new Array(rawTasks.length);
  const pending = [];
  rawTasks.forEach(({ raw }, index) => {
    const match = TASK_ID.exec(raw.meta.get("id")?.trim() ?? "");
    const number = match ? Number(match[1]) : NaN;
    if (!match || !Number.isSafeInteger(number) || number < 1 || used.has(number)) {
      pending.push(index);
      return;
    }
    used.add(number);
    ids[index] = `TASK-${number}`;
  });
  let next = 1;
  for (const index of pending) {
    while (used.has(next))
      next += 1;
    used.add(next);
    ids[index] = `TASK-${next}`;
  }
  return rawTasks.map(({ raw, status }, index) => materializeTask(raw, status, now, ids[index]));
}
function materializeTask(raw, status, now, id) {
  const createdAt = raw.meta.get("created") || now;
  const updatedAt = raw.meta.get("updated") || createdAt;
  const priority = normalizePriority(raw.meta.get("priority") ?? "none");
  const usedCommentIds = new Set;
  const comments = [];
  raw.comments.forEach((item, index) => {
    const itemLines = trimBlankLines(item.lines);
    const first = itemLines[0] ?? "";
    let createdAt = item.createdAt;
    let body = itemLines.join(`
`).trim();
    if (!createdAt) {
      const bold = COMMENT_BOLD.exec(first);
      const plain = COMMENT_PLAIN.exec(first);
      if (bold) {
        createdAt = bold[1].trim();
        body = [bold[2] ?? "", ...itemLines.slice(1)].join(`
`).trim();
      } else if (plain) {
        createdAt = plain[1].trim();
        body = [plain[2] ?? "", ...itemLines.slice(1)].join(`
`).trim();
      }
    }
    if (!body)
      return;
    createdAt ??= now;
    let commentId = commentIdFor(id, index, createdAt, body);
    if (usedCommentIds.has(commentId)) {
      let suffix = 2;
      while (usedCommentIds.has(`${commentId}-${suffix}`))
        suffix += 1;
      commentId = `${commentId}-${suffix}`;
    }
    usedCommentIds.add(commentId);
    comments.push({ id: commentId, createdAt, body });
  });
  return {
    id,
    title: oneLine(raw.title) || "Untitled task",
    description: trimBlankLines(raw.body).join(`
`),
    status,
    priority,
    createdAt,
    updatedAt,
    comments,
    extra: Object.fromEntries(raw.extra)
  };
}
function trimBlankLines(lines) {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start].trim() === "")
    start += 1;
  while (end > start && lines[end - 1].trim() === "")
    end -= 1;
  return lines.slice(start, end);
}
function serializeBoard(board) {
  const chunks = [`# ${oneLine(board.title) || DEFAULT_TITLE}`];
  const intro = board.intro.trim();
  if (intro)
    chunks.push(intro);
  for (const status of TASK_STATUSES) {
    const tasks = board.tasks.filter((task) => task.status === status);
    const heading = `## ${STATUS_LABELS[status]}`;
    const body = tasks.map(serializeTask).join(`

`);
    chunks.push(body ? `${heading}

${body}` : heading);
  }
  return `${chunks.join(`

`)}
`;
}
function serializeTask(task) {
  const lines = [`### ${oneLine(task.title) || "Untitled task"}`];
  lines.push(`- id: \`${task.id}\``);
  if (task.priority !== "none")
    lines.push(`- priority: ${task.priority}`);
  lines.push(`- created: ${task.createdAt}`);
  lines.push(`- updated: ${task.updatedAt}`);
  for (const [key, value] of Object.entries(task.extra)) {
    if (key.trim() && value.trim())
      lines.push(`- ${oneLine(key)}: ${oneLine(value)}`);
  }
  if (task.description.trim()) {
    lines.push("", ...task.description.replace(/\r\n?/g, `
`).split(`
`));
  }
  if (task.comments.length > 0) {
    lines.push("", "#### Comments", "");
    for (const comment of task.comments) {
      const bodyLines = comment.body.replace(/\r\n?/g, `
`).split(`
`);
      const first = bodyLines[0] ?? "";
      lines.push(first ? `- **${comment.createdAt}** — ${first}` : `- **${comment.createdAt}** —`);
      for (const extra of bodyLines.slice(1)) {
        lines.push(extra ? `  ${extra}` : "  ");
      }
    }
  }
  return lines.join(`
`);
}

// src/core/store.ts
var LOCK_NAME = ".taskboard.lock";
var LOCK_STALE_MS = 30000;
var LOCK_TIMEOUT_MS = 5000;
var DEFAULT_TITLE2 = "Task Board";

class BoardStore {
  directory;
  filePath;
  #now;
  #lockTimeoutMs;
  constructor(directory, options = {}) {
    this.directory = resolve(directory);
    this.filePath = join(this.directory, BOARD_FILE_NAME);
    this.#now = options.now ?? (() => new Date().toISOString());
    this.#lockTimeoutMs = options.lockTimeoutMs ?? LOCK_TIMEOUT_MS;
  }
  async exists() {
    try {
      const info = await stat(this.filePath);
      return info.isFile();
    } catch (error) {
      if (isMissing(error))
        return false;
      throw error;
    }
  }
  async read() {
    const text = await this.#readRaw();
    if (text === null) {
      throw new BoardError("not_found", `No ${BOARD_FILE_NAME} in ${this.directory}. Create a board first.`);
    }
    return parseBoard(text, { now: this.#now() });
  }
  async readState() {
    const text = await this.#readRaw();
    return text === null ? { board: createEmptyBoard(this.#defaultTitle()), exists: false } : { board: parseBoard(text, { now: this.#now() }), exists: true };
  }
  async init(title = this.#defaultTitle()) {
    await mkdir(this.directory, { recursive: true });
    return this.#withLock(async () => {
      const text = await this.#readRaw();
      if (text !== null)
        return parseBoard(text, { now: this.#now() });
      const board = createEmptyBoard(title);
      await this.#writeAtomic(serializeBoard(board));
      return board;
    });
  }
  async createTask(input) {
    const title = oneLine(input.title ?? "");
    if (!title)
      throw new BoardError("invalid", "Task title is required.");
    if (input.status !== undefined && !isTaskStatus(input.status)) {
      throw new BoardError("invalid", `Unknown status: ${String(input.status)}`);
    }
    if (input.priority !== undefined && !isTaskPriority(input.priority)) {
      throw new BoardError("invalid", `Unknown priority: ${String(input.priority)}`);
    }
    return this.#transaction((board) => {
      const now = this.#now();
      const id = this.#uniqueTaskId(board);
      const task = {
        id,
        title,
        description: normalizeBody(input.description ?? ""),
        status: input.status ?? "todo",
        priority: input.priority ?? "none",
        createdAt: now,
        updatedAt: now,
        comments: [],
        extra: {}
      };
      board.tasks.push(task);
      return task;
    });
  }
  async updateTask(taskId, patch) {
    const keys = Object.keys(patch).filter((key) => patch[key] !== undefined);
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
      if (patch.title !== undefined)
        task.title = oneLine(patch.title);
      if (patch.description !== undefined) {
        task.description = normalizeBody(patch.description);
      }
      if (patch.status !== undefined)
        task.status = patch.status;
      if (patch.priority !== undefined)
        task.priority = patch.priority;
      task.updatedAt = this.#now();
      return task;
    }, false);
  }
  async moveTask(taskId, status, position) {
    if (!isTaskStatus(status)) {
      throw new BoardError("invalid", `Unknown status: ${String(status)}`);
    }
    return this.#transaction((board) => {
      const task = findTask(board, taskId);
      board.tasks.splice(board.tasks.indexOf(task), 1);
      task.status = status;
      const targetGroup = board.tasks.filter((item) => item.status === status);
      const clamped = position === undefined || !Number.isFinite(position) ? targetGroup.length : Math.max(0, Math.min(Math.trunc(position), targetGroup.length));
      if (clamped >= targetGroup.length) {
        const last = targetGroup.at(-1);
        const index = last ? board.tasks.indexOf(last) + 1 : board.tasks.length;
        board.tasks.splice(index, 0, task);
      } else {
        const index = board.tasks.indexOf(targetGroup[clamped]);
        board.tasks.splice(index, 0, task);
      }
      task.updatedAt = this.#now();
      return task;
    }, false);
  }
  async deleteTask(taskId) {
    return this.#transaction((board) => {
      const task = findTask(board, taskId);
      board.tasks.splice(board.tasks.indexOf(task), 1);
      return task;
    }, false);
  }
  async addComment(taskId, body) {
    const text = normalizeBody(body);
    if (!text)
      throw new BoardError("invalid", "Comment body is required.");
    return this.#transaction((board) => {
      const task = findTask(board, taskId);
      const now = this.#now();
      const usedIds = new Set(task.comments.map((item) => item.id));
      let id = commentIdFor(task.id, task.comments.length, now, text);
      if (usedIds.has(id)) {
        let suffix = 2;
        while (usedIds.has(`${id}-${suffix}`))
          suffix += 1;
        id = `${id}-${suffix}`;
      }
      const comment = { id, createdAt: now, body: text };
      task.comments.push(comment);
      task.updatedAt = now;
      return comment;
    }, false);
  }
  async deleteComment(taskId, commentId) {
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
  async#transaction(mutate, createIfMissing = true) {
    await mkdir(this.directory, { recursive: true });
    return this.#withLock(async () => {
      const text = await this.#readRaw();
      if (text === null && !createIfMissing) {
        throw new BoardError("not_found", `No ${BOARD_FILE_NAME} in ${this.directory}.`);
      }
      const board = text === null ? createEmptyBoard(this.#defaultTitle()) : parseBoard(text, { now: this.#now() });
      const result = await mutate(board);
      const next = serializeBoard(board);
      if (next !== text)
        await this.#writeAtomic(next);
      return result;
    });
  }
  async#withLock(run) {
    const lockPath = join(this.directory, LOCK_NAME);
    const deadline = Date.now() + this.#lockTimeoutMs;
    let acquired = false;
    while (!acquired) {
      try {
        await mkdir(lockPath);
        acquired = true;
      } catch (error) {
        if (!isExists(error))
          throw error;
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
          throw new BoardError("locked", `Timed out waiting for the board lock (${lockPath}). Another writer may be stuck.`);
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
  async#readRaw() {
    try {
      return await readFile(this.filePath, "utf8");
    } catch (error) {
      if (isMissing(error))
        return null;
      throw new BoardError("io", `Cannot read ${this.filePath}: ${error.message}`);
    }
  }
  async#writeAtomic(content) {
    const temp = `${this.filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
    await writeFile(temp, content, "utf8");
    for (let attempt = 0;attempt < 8; attempt += 1) {
      try {
        await rename(temp, this.filePath);
        return;
      } catch (error) {
        if (attempt === 7) {
          await rm(temp, { force: true }).catch(() => {});
          throw new BoardError("io", `Cannot replace ${this.filePath}: ${error.message}`);
        }
        await sleep(15 * (attempt + 1));
      }
    }
  }
  #defaultTitle() {
    return basename(this.directory) || DEFAULT_TITLE2;
  }
  #uniqueTaskId(board) {
    let max = 0;
    for (const task of board.tasks) {
      const match = /^TASK-(\d+)$/.exec(task.id);
      if (match)
        max = Math.max(max, Number(match[1]));
    }
    return `TASK-${max + 1}`;
  }
}
function findTask(board, taskId) {
  const task = board.tasks.find((item) => item.id === taskId);
  if (!task)
    throw new BoardError("not_found", `Task ${taskId} not found.`);
  return task;
}
function normalizeBody(value) {
  return value.replace(/\r\n?/g, `
`).trim();
}
function isMissing(error) {
  return error?.code === "ENOENT";
}
function isExists(error) {
  return error?.code === "EEXIST";
}

// src/core/projects.ts
import { mkdir as mkdir2, readdir, readFile as readFile2, stat as stat2 } from "node:fs/promises";
import { basename as basename2, dirname, isAbsolute, join as join2, relative, resolve as resolve2, sep } from "node:path";
var SKIP_DIRS = {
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
  ".cache": true
};
var MAX_DEPTH = 2;
var MAX_PROJECTS = 200;
var MAX_PARSE_BYTES = 4 * 1024 * 1024;
function toProjectId(root, directory) {
  const rel = relative(root, directory);
  return rel ? rel.split(sep).join("/") : ".";
}
function isInside(root, target) {
  const normalizedRoot = resolve2(root);
  const normalizedTarget = resolve2(target);
  if (normalizedTarget === normalizedRoot)
    return true;
  const caseFold = process.platform === "win32" ? (value) => value.toLowerCase() : (value) => value;
  return caseFold(normalizedTarget).startsWith(`${caseFold(normalizedRoot)}${sep}`);
}

class TaskBoardWorkspace {
  root;
  constructor(root) {
    this.root = resolve2(root);
  }
  async listProjects() {
    const found = [];
    const visit = async (directory, depth) => {
      if (found.length >= MAX_PROJECTS)
        return;
      const boardPath = join2(directory, BOARD_FILE_NAME);
      if (await fileExists(boardPath)) {
        found.push(await describeProject(this.root, directory, boardPath));
      }
      if (depth >= MAX_DEPTH || found.length >= MAX_PROJECTS)
        return;
      let entries;
      try {
        entries = await readdir(directory, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (!entry.isDirectory())
          continue;
        if (entry.name.startsWith(".") || SKIP_DIRS[entry.name.toLowerCase()]) {
          continue;
        }
        await visit(join2(directory, entry.name), depth + 1);
        if (found.length >= MAX_PROJECTS)
          return;
      }
    };
    await visit(this.root, 0);
    return found.sort((a, b) => a.id === "." ? -1 : b.id === "." ? 1 : a.name.localeCompare(b.name));
  }
  async createProject(name, directory) {
    const title = name.trim();
    if (!title)
      throw new BoardError("invalid", "Project name is required.");
    const relativeDir = (directory?.trim() || slugify(title)).replace(/\\/g, "/");
    const target = resolve2(this.root, relativeDir);
    if (!isInside(this.root, target)) {
      throw new BoardError("invalid", "Project directory must stay inside the workspace.");
    }
    const store = new BoardStore(target);
    if (await store.exists()) {
      throw new BoardError("already_exists", `${BOARD_FILE_NAME} already exists in ${target}.`);
    }
    await mkdir2(target, { recursive: true });
    const board = await store.init(title);
    return projectInfoFromBoard(this.root, target, store.filePath, board, true);
  }
  resolveReference(reference) {
    const cleaned = reference.trim() || ".";
    let candidate;
    if (cleaned === ".") {
      candidate = this.root;
    } else if (isAbsolute(cleaned)) {
      candidate = resolve2(cleaned);
    } else {
      candidate = resolve2(this.root, cleaned);
    }
    if (basename2(candidate) === BOARD_FILE_NAME)
      candidate = dirname(candidate);
    if (!isInside(this.root, candidate)) {
      throw new BoardError("invalid", `Project path escapes the workspace: ${reference}`);
    }
    return { id: toProjectId(this.root, candidate), directory: candidate };
  }
  storeFor(reference) {
    return new BoardStore(this.resolveReference(reference).directory);
  }
  async projectInfo(reference, board) {
    const { id, directory } = this.resolveReference(reference);
    const store = new BoardStore(directory);
    const exists = await store.exists();
    const loaded = board ?? (exists ? await store.read() : null);
    let updatedAt = null;
    try {
      updatedAt = (await stat2(store.filePath)).mtime.toISOString();
    } catch {
      updatedAt = null;
    }
    return projectInfoFromBoard(this.root, directory, store.filePath, loaded, exists, updatedAt);
  }
}
function projectInfoFromBoard(root, directory, boardPath, board, exists, updatedAt = null) {
  const fallbackName = basename2(directory) || "Workspace";
  return {
    id: toProjectId(root, directory),
    name: board?.title || fallbackName,
    directory,
    boardPath,
    updatedAt: exists ? updatedAt : null,
    counts: board ? countTasks(board.tasks) : emptyCounts()
  };
}
async function describeProject(root, directory, boardPath) {
  let title = null;
  let board = null;
  let updatedAt = null;
  try {
    const info = await stat2(boardPath);
    updatedAt = info.mtime.toISOString();
    if (info.size <= MAX_PARSE_BYTES) {
      const source = await readFile2(boardPath, "utf8");
      board = parseBoard(source);
      title = parseBoardTitle(source);
    }
  } catch {}
  return {
    id: toProjectId(root, directory),
    name: (title ?? board?.title ?? basename2(directory)) || "Workspace",
    directory,
    boardPath,
    updatedAt,
    counts: board ? countTasks(board.tasks) : emptyCounts()
  };
}
async function fileExists(path) {
  try {
    return (await stat2(path)).isFile();
  } catch {
    return false;
  }
}

// src/core/json.ts
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// src/core/service.ts
class TaskBoardService {
  workspace;
  #defaultProject;
  #now;
  constructor(options) {
    const normalized = typeof options === "string" ? { root: options } : options;
    this.workspace = new TaskBoardWorkspace(normalized.root);
    this.#defaultProject = normalized.defaultProject;
    this.#now = normalized.now;
  }
  get root() {
    return this.workspace.root;
  }
  listProjects() {
    return this.workspace.listProjects();
  }
  async resolve(project) {
    const reference = project?.trim() || this.#defaultProject?.trim() || ".";
    const { id, directory } = this.workspace.resolveReference(reference);
    const store = new BoardStore(directory, this.#now ? { now: this.#now } : {});
    return { id, directory, store, exists: await store.exists() };
  }
  async getBoard(project) {
    const resolved = await this.resolve(project);
    const { board, exists } = await resolved.store.readState();
    if (!exists && resolved.id !== ".") {
      throw new BoardError("not_found", `No TaskBoard.md for project "${resolved.id}".`);
    }
    const info = await this.workspace.projectInfo(resolved.id, board);
    return {
      project: info,
      title: board.title,
      boardPath: resolved.store.filePath,
      exists,
      columns: groupColumns(board.tasks)
    };
  }
  async getAllTasksBoard() {
    const projects = await this.listProjects();
    const columns = TASK_STATUSES.map((status) => ({
      status,
      tasks: []
    }));
    let exists = false;
    for (const project of projects) {
      const view = await this.getBoard(project.id);
      if (!view.exists)
        continue;
      exists = true;
      for (const column of view.columns) {
        const target = columns.find((item) => item.status === column.status);
        if (!target)
          continue;
        for (const task of column.tasks) {
          target.tasks.push({
            ...task,
            projectId: project.id,
            projectName: project.name
          });
        }
      }
    }
    return { title: "所有任务", exists, columns };
  }
  createProject(name, directory) {
    return this.workspace.createProject(name, directory);
  }
  async createTask(project, input) {
    const resolved = await this.resolve(project);
    if (!resolved.exists && resolved.id !== ".") {
      throw new BoardError("not_found", `No TaskBoard.md for project "${resolved.id}". Create the project first.`);
    }
    return resolved.store.createTask(input);
  }
  async updateTask(project, taskId, patch) {
    return (await this.#existingStore(project)).updateTask(taskId, patch);
  }
  async moveTask(project, taskId, status, position) {
    return (await this.#existingStore(project)).moveTask(taskId, status, position);
  }
  async deleteTask(project, taskId) {
    return (await this.#existingStore(project)).deleteTask(taskId);
  }
  async addComment(project, taskId, body) {
    return (await this.#existingStore(project)).addComment(taskId, body);
  }
  async deleteComment(project, taskId, commentId) {
    return (await this.#existingStore(project)).deleteComment(taskId, commentId);
  }
  async#existingStore(project) {
    const resolved = await this.resolve(project);
    if (!resolved.exists) {
      throw new BoardError("not_found", `No TaskBoard.md for project "${resolved.id}".`);
    }
    return resolved.store;
  }
}

// src/core/inputs.ts
function optionalString(value, field, allowEmpty = false) {
  if (value === undefined || value === null)
    return;
  if (typeof value !== "string") {
    throw new BoardError("invalid", `${field} must be a string.`);
  }
  if (!allowEmpty && !value.trim()) {
    throw new BoardError("invalid", `${field} must not be empty.`);
  }
  return value;
}
function readNewTaskInput(args) {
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
    priority
  };
}
function readTaskPatch(args) {
  const patch = {};
  const title = optionalString(args.title, "title");
  if (title !== undefined)
    patch.title = title;
  const description = optionalString(args.description, "description", true);
  if (description !== undefined)
    patch.description = description;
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
  if (Object.keys(patch).length === 0) {
    throw new BoardError("invalid", "No task fields to update.");
  }
  return patch;
}
function readProjectReference(value) {
  if (value === undefined || value === null)
    return;
  if (typeof value !== "string") {
    throw new BoardError("invalid", "project must be a string.");
  }
  return value.trim() || undefined;
}

// src/mcp/tools.ts
var PROJECT_SCHEMA = {
  type: "string",
  description: "Project id from list_projects, a directory, or a TaskBoard.md path. Defaults to the server's project (the workspace root)."
};
function textArg(args, key, label = key) {
  const value = args[key];
  if (typeof value !== "string" || !value.trim()) {
    throw new BoardError("invalid", `${label} must be a non-empty string.`);
  }
  return value;
}
function optionalPosition(value) {
  if (value === undefined || value === null)
    return;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new BoardError("invalid", "position must be a number.");
  }
  return value;
}
function createTools(service) {
  return [
    {
      name: "list_projects",
      title: "List projects",
      description: "List task board projects under the workspace root (each has a TaskBoard.md).",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true, openWorldHint: false },
      handler: async () => ({
        root: service.root,
        projects: await service.listProjects()
      })
    },
    {
      name: "get_board",
      title: "Read a board",
      description: "Read one project's board with tasks grouped into To Do, In Progress, and Done, including comments.",
      inputSchema: {
        type: "object",
        properties: { project: PROJECT_SCHEMA },
        additionalProperties: false
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      handler: async (args) => service.getBoard(readProjectReference(args.project))
    },
    {
      name: "create_project",
      title: "Create a project",
      description: "Create a project folder with an empty TaskBoard.md under the workspace root.",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string", description: "Display name for the board." },
          directory: {
            type: "string",
            description: "Optional folder relative to the workspace root (defaults to a slug of the name)."
          }
        },
        required: ["name"],
        additionalProperties: false
      },
      annotations: { destructiveHint: false, openWorldHint: false },
      handler: async (args) => service.createProject(textArg(args, "name"), typeof args.directory === "string" ? args.directory : undefined)
    },
    {
      name: "create_task",
      title: "Create a task",
      description: "Add a task to a board. New tasks default to the To Do column.",
      inputSchema: {
        type: "object",
        properties: {
          project: PROJECT_SCHEMA,
          title: { type: "string", description: "Short task title." },
          description: {
            type: "string",
            description: "Optional Markdown description."
          },
          status: { type: "string", enum: [...TASK_STATUSES] },
          priority: { type: "string", enum: [...PRIORITIES] }
        },
        required: ["title"],
        additionalProperties: false
      },
      annotations: { destructiveHint: false, openWorldHint: false },
      handler: async (args) => service.createTask(readProjectReference(args.project), readNewTaskInput(args))
    },
    {
      name: "update_task",
      title: "Update a task",
      description: "Edit a task's title, description, status, or priority. Omitted fields stay unchanged.",
      inputSchema: {
        type: "object",
        properties: {
          project: PROJECT_SCHEMA,
          taskId: { type: "string", description: "Task id, e.g. TASK-1." },
          title: { type: "string" },
          description: { type: "string" },
          status: { type: "string", enum: [...TASK_STATUSES] },
          priority: { type: "string", enum: [...PRIORITIES] }
        },
        required: ["taskId"],
        additionalProperties: false
      },
      annotations: { destructiveHint: false, openWorldHint: false },
      handler: async (args) => service.updateTask(readProjectReference(args.project), textArg(args, "taskId"), readTaskPatch(args))
    },
    {
      name: "move_task",
      title: "Move a task",
      description: "Move a task to another column, optionally at a specific zero-based position.",
      inputSchema: {
        type: "object",
        properties: {
          project: PROJECT_SCHEMA,
          taskId: { type: "string" },
          status: { type: "string", enum: [...TASK_STATUSES] },
          position: { type: "integer", minimum: 0 }
        },
        required: ["taskId", "status"],
        additionalProperties: false
      },
      annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
      handler: async (args) => {
        const status = args.status;
        if (typeof status !== "string" || !TASK_STATUSES.includes(status)) {
          throw new BoardError("invalid", `Unknown status: ${String(status)}`);
        }
        return service.moveTask(readProjectReference(args.project), textArg(args, "taskId"), status, optionalPosition(args.position));
      }
    },
    {
      name: "delete_task",
      title: "Delete a task",
      description: "Permanently remove a task and its comments from the board.",
      inputSchema: {
        type: "object",
        properties: {
          project: PROJECT_SCHEMA,
          taskId: { type: "string" }
        },
        required: ["taskId"],
        additionalProperties: false
      },
      annotations: { destructiveHint: true, openWorldHint: false },
      handler: async (args) => {
        const task = await service.deleteTask(readProjectReference(args.project), textArg(args, "taskId"));
        return { deleted: true, task };
      }
    },
    {
      name: "add_comment",
      title: "Add a comment",
      description: "Append a comment to a task.",
      inputSchema: {
        type: "object",
        properties: {
          project: PROJECT_SCHEMA,
          taskId: { type: "string" },
          body: { type: "string", description: "Comment text (Markdown)." }
        },
        required: ["taskId", "body"],
        additionalProperties: false
      },
      annotations: { destructiveHint: false, openWorldHint: false },
      handler: async (args) => service.addComment(readProjectReference(args.project), textArg(args, "taskId"), textArg(args, "body"))
    },
    {
      name: "delete_comment",
      title: "Delete a comment",
      description: "Remove one comment from a task.",
      inputSchema: {
        type: "object",
        properties: {
          project: PROJECT_SCHEMA,
          taskId: { type: "string" },
          commentId: { type: "string" }
        },
        required: ["taskId", "commentId"],
        additionalProperties: false
      },
      annotations: { destructiveHint: true, openWorldHint: false },
      handler: async (args) => {
        const comment = await service.deleteComment(readProjectReference(args.project), textArg(args, "taskId"), textArg(args, "commentId"));
        return { deleted: true, comment };
      }
    }
  ];
}

// src/mcp/protocol.ts
var SERVER_NAME = "magpie-task-board";
var SERVER_VERSION = package_default.version;
var LATEST_PROTOCOL_VERSION = "2025-06-18";
var SUPPORTED_PROTOCOL_VERSIONS = [
  LATEST_PROTOCOL_VERSION,
  "2025-03-26",
  "2024-11-05"
];

class RpcErrorException extends Error {
  code;
  data;
  constructor(code, message, data) {
    super(message);
    this.code = code;
    this.data = data;
  }
}
function errorResponse(id, error) {
  return { jsonrpc: "2.0", id, error };
}
function toolResult(result) {
  const text = typeof result === "string" ? result : JSON.stringify(result, null, 2);
  return {
    content: [{ type: "text", text }]
  };
}

class McpProtocol {
  #tools;
  constructor(tools) {
    this.#tools = new Map(tools.map((tool) => [tool.name, tool]));
  }
  async handle(message) {
    if (!isRecord(message) || message.jsonrpc !== "2.0") {
      return errorResponse(null, {
        code: -32600,
        message: "Invalid JSON-RPC request."
      });
    }
    const id = typeof message.id === "string" || typeof message.id === "number" ? message.id : null;
    const isNotification = !("id" in message);
    const method = message.method;
    if (typeof method !== "string") {
      return isNotification ? null : errorResponse(id, { code: -32600, message: "Missing method." });
    }
    if (method.startsWith("notifications/") || isNotification)
      return null;
    try {
      const result = await this.#dispatch(method, isRecord(message.params) ? message.params : {});
      return { jsonrpc: "2.0", id, result };
    } catch (error) {
      if (error instanceof RpcErrorException) {
        return errorResponse(id, {
          code: error.code,
          message: error.message,
          data: error.data
        });
      }
      return errorResponse(id, {
        code: -32603,
        message: error instanceof Error ? error.message : "Internal error."
      });
    }
  }
  async#dispatch(method, params) {
    switch (method) {
      case "initialize": {
        const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
        return {
          protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : LATEST_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: {
            name: SERVER_NAME,
            title: "Magpie Task Board",
            version: SERVER_VERSION
          },
          instructions: "Task boards live in TaskBoard.md files. Call list_projects, then create_task, update_task, move_task, add_comment or delete_task. Pass `project` to work on a project other than the server default."
        };
      }
      case "ping":
        return {};
      case "tools/list":
        return {
          tools: [...this.#tools.values()].map(({ handler: _handler, ...definition }) => definition)
        };
      case "tools/call":
        return this.#callTool(params);
      default:
        throw new RpcErrorException(-32601, `Method not found: ${method}`);
    }
  }
  async#callTool(params) {
    const name = params.name;
    if (typeof name !== "string") {
      throw new RpcErrorException(-32602, "tools/call requires a tool name.");
    }
    const tool = this.#tools.get(name);
    if (!tool) {
      throw new RpcErrorException(-32602, `Unknown tool: ${name}`);
    }
    const args = isRecord(params.arguments) ? params.arguments : {};
    try {
      return toolResult(await tool.handler(args));
    } catch (error) {
      return {
        content: [
          {
            type: "text",
            text: error instanceof Error ? error.message : "Tool call failed."
          }
        ],
        isError: true
      };
    }
  }
}

// src/mcp/server.ts
function createMcpHandler(options) {
  const service = new TaskBoardService({
    root: options.root,
    defaultProject: options.defaultProject
  });
  const protocol = new McpProtocol(createTools(service));
  return (message) => protocol.handle(message);
}
async function runMcpServer(options, io = { input: process.stdin, output: process.stdout }) {
  const handle = createMcpHandler(options);
  const finished = Promise.withResolvers();
  const send = (message) => {
    io.output.write(`${JSON.stringify(message)}
`);
  };
  let buffer = "";
  let queue = Promise.resolve();
  const processLine = (line) => {
    queue = queue.then(async () => {
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        send({
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32700,
            message: "Parse error: expected one JSON object per line."
          }
        });
        return;
      }
      let response;
      try {
        response = await handle(parsed);
      } catch (error) {
        const id = isRecord(parsed) && (typeof parsed.id === "string" || typeof parsed.id === "number") ? parsed.id : null;
        response = {
          jsonrpc: "2.0",
          id,
          error: {
            code: -32603,
            message: error instanceof Error ? error.message : "Internal error."
          }
        };
      }
      if (response)
        send(response);
    });
  };
  io.input.setEncoding("utf8");
  io.input.on("data", (chunk) => {
    buffer += chunk;
    let newline = buffer.indexOf(`
`);
    while (newline !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line)
        processLine(line);
      newline = buffer.indexOf(`
`);
    }
  });
  io.input.on("end", () => finished.resolve());
  io.input.on("error", (error) => finished.reject(error));
  io.input.resume();
  await finished.promise;
  const trailing = buffer.trim();
  if (trailing)
    processLine(trailing);
  await queue;
}

// src/server/app.ts
import { timingSafeEqual } from "node:crypto";
import { mkdir as mkdir3, readFile as readFile3, stat as stat3, writeFile as writeFile2 } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname as dirname2, resolve as resolve3 } from "node:path";

// src/mcp/http.ts
var MAX_BODY = 2 * 1024 * 1024;
function rpcError(id, code, message) {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }), {
    status: 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store"
    }
  });
}
function createMcpHttpHandler(options) {
  let cache = null;
  const handlerFor = (root) => {
    if (!cache || cache.root !== root) {
      cache = {
        root,
        handle: createMcpHandler({
          root,
          defaultProject: options.defaultProject
        })
      };
    }
    return cache.handle;
  };
  return async (request) => {
    if (request.method !== "POST") {
      return new Response("Method not allowed", {
        status: 405,
        headers: { allow: "POST" }
      });
    }
    const body = await request.text();
    if (body.length > MAX_BODY) {
      return rpcError(null, -32600, "Request body is too large.");
    }
    let message;
    try {
      message = JSON.parse(body);
    } catch {
      return rpcError(null, -32700, "Parse error.");
    }
    const batch = Array.isArray(message);
    const messages = Array.isArray(message) ? message : [message];
    const callsTools = messages.some((item) => isRecord(item) && item.method === "tools/call");
    const root = options.root();
    if (callsTools && !root) {
      return rpcError(null, -32000, "请先选择工作区。");
    }
    const handle = handlerFor(root ?? process.cwd());
    const responses = [];
    for (const item of messages) {
      const response = await handle(item);
      if (response)
        responses.push(response);
    }
    if (responses.length === 0) {
      return new Response(null, {
        status: 202,
        headers: { "cache-control": "no-store" }
      });
    }
    return new Response(JSON.stringify(batch ? responses : responses[0]), {
      status: 200,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store"
      }
    });
  };
}

// src/server/app.ts
var SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-taskboard": "magpie-task-board",
  "content-security-policy": "default-src 'self' http://127.0.0.1:* http://localhost:* http://[::1]:*; script-src 'self' http://127.0.0.1:* http://localhost:* http://[::1]:*; style-src 'self' http://127.0.0.1:* http://localhost:* http://[::1]:*; img-src 'self' http://127.0.0.1:* http://localhost:* http://[::1]:* data:; connect-src 'self' http://127.0.0.1:* http://localhost:* http://[::1]:*"
};
var SESSION_COOKIE = "tb_session";
var TOKEN_HEADER = "x-taskboard-token";
async function startBoardServer(options) {
  const assets = await loadAssets(options.version ?? "", options.token ?? "");
  const saved = options.root ? null : await readSavedRoot(options.workspaceFile);
  const state = { root: options.root ? resolve3(options.root) : saved };
  let service = state.root ? new TaskBoardService({
    root: state.root,
    defaultProject: options.defaultProject
  }) : null;
  const boards = {
    root: () => state.root,
    service: () => {
      if (!service) {
        throw new BoardError("invalid", "Choose a workspace folder first.");
      }
      return service;
    },
    async setRoot(next) {
      state.root = next;
      service = new TaskBoardService({
        root: next,
        defaultProject: options.defaultProject
      });
      await saveWorkspace(options.workspaceFile, next);
      return service;
    }
  };
  let actualPort = 0;
  const mcpHttp = createMcpHttpHandler({
    root: () => boards.root(),
    defaultProject: options.defaultProject
  });
  const loopbackHost = (host) => host === `127.0.0.1:${actualPort}` || host === `localhost:${actualPort}` || host === `[::1]:${actualPort}`;
  const guard = (request, url) => {
    if (!options.token)
      return null;
    const host = request.headers.get("host");
    const allowed = host === `127.0.0.1:${actualPort}` || host === `localhost:${actualPort}` || host === `[::1]:${actualPort}`;
    if (!allowed)
      return new Response("Forbidden", { status: 403 });
    const origin = request.headers.get("origin");
    if (origin && !originAllowed(origin, actualPort)) {
      return new Response("Forbidden", { status: 403 });
    }
    if (request.method === "OPTIONS")
      return preflight(origin);
    if (url.pathname.startsWith("/api/") && !isAuthorized(request, options.token)) {
      return json({ error: "Unauthorized." }, 401);
    }
    return null;
  };
  const handler = async (request) => {
    const url = new URL(request.url);
    const origin = request.headers.get("origin");
    if (url.pathname === "/mcp") {
      if (!loopbackHost(request.headers.get("host")) || origin) {
        return new Response("Forbidden", { status: 403 });
      }
      return await mcpHttp(request);
    }
    const denial = guard(request, url);
    if (denial)
      return withCors(denial, origin);
    try {
      const response = url.pathname.startsWith("/api/") ? await handleApi(request, url, boards) : serveAsset(request, url, assets);
      if (options.token && (url.pathname === "/" || url.pathname === "/index.html")) {
        response.headers.append("set-cookie", `${SESSION_COOKIE}=${options.token}; HttpOnly; SameSite=Strict; Path=/`);
      }
      return withCors(response, origin);
    } catch (error) {
      return withCors(errorResponse2(error), origin);
    }
  };
  const hostname = options.hostname ?? "127.0.0.1";
  const server = createServer((request, response) => {
    respond(request, response, handler);
  });
  server.on("clientError", (_error, socket) => {
    socket.end(`HTTP/1.1 400 Bad Request\r
\r
`);
  });
  const listening = Promise.withResolvers();
  server.once("error", listening.reject);
  server.listen(options.port ?? 0, hostname, () => {
    server.off("error", listening.reject);
    listening.resolve();
  });
  await listening.promise;
  const address = server.address();
  actualPort = address && typeof address === "object" ? address.port : 0;
  const browserHost = hostname === "0.0.0.0" || hostname === "::" ? "localhost" : hostname;
  return {
    url: `http://${browserHost}:${actualPort}`,
    port: actualPort,
    stop() {
      server.closeAllConnections();
      server.close();
    }
  };
}
function originAllowed(origin, port) {
  return origin === "null" || origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}` || origin === `http://[::1]:${port}`;
}
function corsHeaders(origin) {
  if (!origin)
    return {};
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-headers": `content-type, ${TOKEN_HEADER}`,
    "access-control-allow-methods": "GET, POST, PATCH, DELETE, OPTIONS",
    vary: "Origin"
  };
}
function withCors(response, origin) {
  for (const [key, value] of Object.entries(corsHeaders(origin))) {
    response.headers.set(key, value);
  }
  return response;
}
function preflight(origin) {
  return new Response(null, { status: 204, headers: corsHeaders(origin) });
}
function isAuthorized(request, token) {
  const provided = request.headers.get(TOKEN_HEADER);
  if (provided && safeEqual(provided, token))
    return true;
  return hasSession(request, token);
}
function safeEqual(left, right) {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}
function hasSession(request, token) {
  const cookie = request.headers.get("cookie") ?? "";
  return cookie.split(";").some((part) => part.trim() === `${SESSION_COOKIE}=${token}`);
}
async function readSavedRoot(file) {
  if (!file)
    return null;
  try {
    const parsed = JSON.parse(await readFile3(file, "utf8"));
    const value = isRecord(parsed) ? parsed.root : undefined;
    return typeof value === "string" && value.trim() ? resolve3(value.trim()) : null;
  } catch {
    return null;
  }
}
async function saveWorkspace(file, root) {
  if (!file)
    return;
  await mkdir3(dirname2(file), { recursive: true });
  await writeFile2(file, `${JSON.stringify({ root }, null, 2)}
`, "utf8");
}
async function respond(incoming, outgoing, handler) {
  try {
    const headers = new Headers;
    for (const [key, value] of Object.entries(incoming.headers)) {
      if (value === undefined)
        continue;
      if (Array.isArray(value)) {
        for (const item of value)
          headers.append(key, item);
      } else {
        headers.set(key, value);
      }
    }
    const body = await readBody(incoming);
    const request = new Request(`http://${incoming.headers.host ?? "127.0.0.1"}${incoming.url ?? "/"}`, {
      method: incoming.method ?? "GET",
      headers,
      body: body.length > 0 ? body : undefined
    });
    const result = await handler(request);
    outgoing.statusCode = result.status;
    for (const [key, value] of result.headers)
      outgoing.setHeader(key, value);
    const payload = Buffer.from(await result.arrayBuffer());
    outgoing.setHeader("content-length", String(payload.byteLength));
    outgoing.end(payload);
  } catch (error) {
    console.error("[taskboard] request failed", error);
    if (!outgoing.headersSent) {
      outgoing.statusCode = 500;
      outgoing.setHeader("content-type", "application/json; charset=utf-8");
    }
    outgoing.end(JSON.stringify({ error: "Internal server error." }));
  }
}
async function readBody(incoming) {
  if (incoming.method === "GET" || incoming.method === "HEAD")
    return "";
  const chunks = [];
  for await (const chunk of incoming) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}
async function loadAssets(version, token) {
  const files = [
    ["/", "index.html", "text/html; charset=utf-8"],
    ["/index.html", "index.html", "text/html; charset=utf-8"],
    ["/app.js", "app.js", "text/javascript; charset=utf-8"],
    ["/theme.js", "theme.js", "text/javascript; charset=utf-8"],
    ["/styles.css", "styles.css", "text/css; charset=utf-8"],
    ["/favicon.svg", "favicon.svg", "image/svg+xml"]
  ];
  const assets = new Map;
  for (const [route, file, type] of files) {
    let body = await readFile3(new URL(`./public/${file}`, import.meta.url), "utf8");
    if (file === "index.html") {
      body = body.replaceAll("__TASKBOARD_VERSION__", version).replaceAll("__TASKBOARD_TOKEN__", token);
    }
    assets.set(route, { body, type });
  }
  const binary = [
    ["/fonts/InterVariable.woff2", "fonts/InterVariable.woff2", "font/woff2"],
    ["/fonts/NotoSansSC-GBK.woff2", "fonts/NotoSansSC-GBK.woff2", "font/woff2"]
  ];
  for (const [route, file, type] of binary) {
    assets.set(route, {
      body: await readFile3(new URL(`./public/${file}`, import.meta.url)),
      type
    });
  }
  return assets;
}
function serveAsset(request, url, assets) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return json({ error: "Method not allowed." }, 405);
  }
  const asset = assets.get(url.pathname);
  if (!asset)
    return new Response("Not found", { status: 404 });
  const body = request.method === "HEAD" ? null : asset.body;
  return new Response(body, {
    headers: {
      "content-type": asset.type,
      "cache-control": "no-store",
      ...SECURITY_HEADERS
    }
  });
}
async function handleApi(request, url, boards) {
  let segments;
  try {
    segments = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  } catch {
    throw new BoardError("invalid", "Malformed URL.");
  }
  const project = url.searchParams.get("project")?.trim() || undefined;
  const method = request.method;
  if (segments[1] === "workspace") {
    if (method === "GET") {
      const root = boards.root();
      return json({ root, configured: root !== null });
    }
    if (method === "POST") {
      const body = await readJsonBody(request);
      const value = typeof body.root === "string" ? body.root.trim() : "";
      if (!value) {
        throw new BoardError("invalid", "Workspace folder is required.");
      }
      const target = resolve3(value);
      const info = await stat3(target).catch(() => null);
      if (!info?.isDirectory()) {
        throw new BoardError("invalid", `Not a folder: ${target}`);
      }
      const service = await boards.setRoot(target);
      return json({
        root: target,
        configured: true,
        projects: await service.listProjects()
      });
    }
    return methodNotAllowed();
  }
  if (segments[1] === "health" && method === "GET") {
    return json({ ok: true, root: boards.root() });
  }
  if (segments[1] === "projects") {
    if (method === "GET") {
      const root = boards.root();
      if (!root)
        return json({ root: null, projects: [] });
      return json({ root, projects: await boards.service().listProjects() });
    }
    if (method === "POST") {
      const body = await readJsonBody(request);
      const name = body.name;
      if (typeof name !== "string" || !name.trim()) {
        throw new BoardError("invalid", "Project name is required.");
      }
      const directory = typeof body.directory === "string" ? body.directory : undefined;
      return json(await boards.service().createProject(name, directory), 201);
    }
    return methodNotAllowed();
  }
  if (segments[1] === "board" && segments.length === 2 && method === "GET") {
    if (url.searchParams.get("all") === "1") {
      return json(await boards.service().getAllTasksBoard());
    }
    return json(await boards.service().getBoard(project));
  }
  if (segments[1] === "tasks") {
    const service = boards.service();
    if (segments.length === 2 && method === "POST") {
      const input = readNewTaskInput(await readJsonBody(request));
      return json(await service.createTask(project, input), 201);
    }
    const taskId = segments[2];
    if (taskId && segments.length === 3) {
      if (method === "PATCH") {
        const patch = readTaskPatch(await readJsonBody(request));
        return json(await service.updateTask(project, taskId, patch));
      }
      if (method === "DELETE") {
        const task = await service.deleteTask(project, taskId);
        return json({ deleted: true, task });
      }
    }
    if (taskId && segments[3] === "move" && segments.length === 4 && method === "POST") {
      const body = await readJsonBody(request);
      if (!isTaskStatus(body.status)) {
        throw new BoardError("invalid", `Unknown status: ${String(body.status)}`);
      }
      const status = body.status;
      const position = typeof body.position === "number" && Number.isFinite(body.position) ? body.position : undefined;
      return json(await service.moveTask(project, taskId, status, position));
    }
    if (taskId && segments[3] === "comments" && segments.length === 4 && method === "POST") {
      const body = await readJsonBody(request);
      if (typeof body.body !== "string" || !body.body.trim()) {
        throw new BoardError("invalid", "Comment body is required.");
      }
      return json(await service.addComment(project, taskId, body.body), 201);
    }
    const commentId = segments[4];
    if (taskId && commentId && segments[3] === "comments" && segments.length === 5 && method === "DELETE") {
      const comment = await service.deleteComment(project, taskId, commentId);
      return json({ deleted: true, comment });
    }
  }
  return json({ error: "Not found." }, 404);
}
async function readJsonBody(request) {
  const type = request.headers.get("content-type") ?? "";
  if (!type.toLowerCase().startsWith("application/json")) {
    throw new BoardError("invalid", "Content-Type must be application/json.");
  }
  const text = await request.text();
  if (text.length > 512 * 1024) {
    throw new BoardError("invalid", "Request body is too large.");
  }
  if (!text.trim())
    return {};
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new BoardError("invalid", "Request body must be valid JSON.");
  }
  if (!isRecord(parsed)) {
    throw new BoardError("invalid", "Request body must be a JSON object.");
  }
  return parsed;
}
function methodNotAllowed() {
  return json({ error: "Method not allowed." }, 405);
}
function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...SECURITY_HEADERS
    }
  });
}
function errorResponse2(error) {
  if (error instanceof BoardError) {
    const status = error.code === "not_found" ? 404 : error.code === "already_exists" ? 409 : error.code === "locked" ? 423 : error.code === "io" ? 500 : 400;
    return json({ error: error.message, code: error.code }, status);
  }
  console.error("[taskboard] API request failed", error);
  return json({ error: "Internal server error." }, 500);
}

// src/cli.ts
var HELP = `magpie-task-board ${package_default.version}

A project-local Markdown task board with a web UI and an MCP server.

Usage:
  taskboard serve [root] [--port 8787] [--host 127.0.0.1] [--project <id>] [--open]
  taskboard mcp [--root <dir>] [--project <id>]
  taskboard init [dir] [--title "Board title"]
  taskboard list [root] [--json]

Environment:
  TASKBOARD_ROOT      Default workspace root
  TASKBOARD_PROJECT   Default project id for MCP calls (default: .)

Files:
  Each project stores its board in TaskBoard.md at its root.
  The web UI discovers boards up to two folders deep.
`;
function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let index = 0;index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg.startsWith("--")) {
      const equals = arg.indexOf("=");
      if (equals !== -1) {
        flags[arg.slice(2, equals)] = arg.slice(equals + 1);
        continue;
      }
      const key = arg.slice(2);
      const next = argv[index + 1];
      if (next !== undefined && !next.startsWith("-")) {
        flags[key] = next;
        index += 1;
      } else {
        flags[key] = true;
      }
    } else if (arg === "-h") {
      flags.help = true;
    } else if (arg === "-v") {
      flags.version = true;
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}
function stringFlag(flags, name) {
  const value = flags[name];
  return typeof value === "string" ? value : undefined;
}
function numberFlag(flags, name, fallback) {
  const value = stringFlag(flags, name);
  if (value === undefined)
    return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new Error(`--${name} must be a port number between 0 and 65535.`);
  }
  return parsed;
}
function rootFor(args, fallback) {
  return resolve4(args.positional[0] ?? stringFlag(args.flags, "root") ?? process.env.TASKBOARD_ROOT ?? fallback ?? process.cwd());
}
async function serve(args) {
  const root = rootFor(args, undefined);
  const instance = await startBoardServer({
    root,
    port: numberFlag(args.flags, "port", 8787),
    hostname: stringFlag(args.flags, "host") ?? "127.0.0.1",
    version: package_default.version,
    defaultProject: stringFlag(args.flags, "project") ?? process.env.TASKBOARD_PROJECT
  });
  console.log(`Task board: ${instance.url}`);
  console.log(`Workspace:  ${root}`);
  console.log("Press Ctrl+C to stop.");
  if (args.flags.open === true)
    openBrowser(instance.url);
}
function openBrowser(url) {
  const platform = process.platform;
  const [command, ...args] = platform === "win32" ? ["cmd", "/c", "start", "", url] : platform === "darwin" ? ["open", url] : ["xdg-open", url];
  try {
    const child = spawn(command, args, { detached: true, stdio: "ignore" });
    child.unref();
  } catch {
    console.error(`Could not open a browser. Open ${url} manually.`);
  }
}
async function mcp(args) {
  await runMcpServer({
    root: rootFor(args, undefined),
    defaultProject: stringFlag(args.flags, "project") ?? process.env.TASKBOARD_PROJECT
  });
}
async function init(args) {
  const directory = rootFor(args, undefined);
  const title = stringFlag(args.flags, "title");
  const store = new BoardStore(directory);
  const existed = await store.exists();
  const board = await store.init(title);
  console.log(`${existed ? "Board ready" : "Created board"}: ${store.filePath}`);
  console.log(`Project: ${board.title}`);
}
async function list(args) {
  const workspace = new TaskBoardWorkspace(rootFor(args, undefined));
  const projects = await workspace.listProjects();
  if (args.flags.json === true) {
    console.log(JSON.stringify({ root: workspace.root, projects }, null, 2));
    return;
  }
  if (projects.length === 0) {
    console.log(`No TaskBoard.md files under ${workspace.root}`);
    return;
  }
  for (const project of projects) {
    const counts = project.counts;
    console.log(`${project.id.padEnd(28)} ${project.name}  ` + `[${counts.todo}/${counts["in-progress"]}/${counts.done}]`);
  }
}
async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.flags.version === true) {
    console.log(package_default.version);
    return;
  }
  if (args.flags.help === true) {
    console.log(HELP);
    return;
  }
  const command = args.positional.shift() ?? "help";
  switch (command) {
    case "serve":
      await serve(args);
      break;
    case "mcp":
      await mcp(args);
      break;
    case "init":
      await init(args);
      break;
    case "list":
      await list(args);
      break;
    case "help":
    case "--help":
      console.log(HELP);
      break;
    default:
      console.error(`Unknown command: ${command}
`);
      console.error(HELP);
      process.exitCode = 1;
  }
}
main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
