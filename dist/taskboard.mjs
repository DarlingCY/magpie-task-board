#!/usr/bin/env node

// src/cli.ts
import { spawn as spawn2 } from "node:child_process";
import { resolve as resolve7 } from "node:path";
// package.json
var package_default = {
  name: "magpie-task-board",
  version: "0.1.9",
  description: "Project-local TaskBoard.md task board with a Magpie sidebar page, Awaiting Confirmation / To Do / In Progress / Awaiting Acceptance columns, comments, and an MCP server registered by the Library plugin",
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
      en: "Project TaskBoard.md boards in magpie's sidebar: Awaiting Confirmation, To Do, In Progress, Awaiting Acceptance, with comments.",
      zh: "在 magpie 侧栏打开项目的 TaskBoard.md 看板：待确认、待办、进行中、待验收，支持评论。"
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
import { setTimeout as sleep3 } from "node:timers/promises";
import { mkdir as mkdir4, readFile as readFile4, rename as rename3, rm as rm4, stat as stat3, writeFile as writeFile3 } from "node:fs/promises";
import { basename as basename2, join as join3, resolve as resolve4 } from "node:path";

// src/core/assets.ts
import { createHash } from "node:crypto";
import {
  link,
  lstat,
  mkdir as mkdir2,
  readFile as readFile2,
  realpath as realpath2,
  rename,
  rm as rm2,
  writeFile
} from "node:fs/promises";
import { basename, isAbsolute as isAbsolute2, join, relative as relative2, resolve as resolve2 } from "node:path";

// src/core/images.ts
import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";

// src/core/types.ts
var TASK_STATUSES = [
  "confirm",
  "todo",
  "in-progress",
  "acceptance"
];
var STATUS_LABELS = {
  confirm: "Awaiting Confirmation",
  todo: "To Do",
  "in-progress": "In Progress",
  acceptance: "Awaiting Acceptance"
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
  return { confirm: 0, todo: 0, "in-progress": 0, acceptance: 0, total: 0 };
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

// src/core/images.ts
var PROJECT_IMAGE_LIMIT = 20 * 1024 * 1024;
var MAX_PATH_LENGTH = 2048;
var CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;
var PROTOCOL = /^[a-z][a-z0-9+.-]*:/i;
var DRIVE = /^[a-z]:/i;
function normalizeProjectImagePath(raw) {
  const value = String(raw ?? "").trim();
  if (!value)
    throw new BoardError("invalid", "图片路径不能为空。");
  let decoded;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    throw new BoardError("invalid", "图片路径编码无效。");
  }
  if (decoded.length > MAX_PATH_LENGTH)
    throw new BoardError("invalid", "图片路径过长。");
  if (CONTROL_CHARACTERS.test(decoded))
    throw new BoardError("invalid", "图片路径包含非法字符。");
  if (decoded.startsWith("/") || decoded.startsWith("\\") || DRIVE.test(decoded) || PROTOCOL.test(decoded)) {
    throw new BoardError("invalid", "图片路径必须是项目内的相对路径。");
  }
  const segments = decoded.split(/[\\/]+/).filter(Boolean);
  if (segments.length === 0)
    throw new BoardError("invalid", "图片路径不能为空。");
  for (const segment of segments) {
    if (segment === "." || segment === "..") {
      throw new BoardError("invalid", "图片路径不能包含 . 或 .. 目录。");
    }
    if (segment.includes(":"))
      throw new BoardError("invalid", "图片路径包含非法字符。");
  }
  return segments.join("/");
}
async function readProjectImageFile(directory, rawPath) {
  const relativePath = normalizeProjectImagePath(rawPath);
  let root;
  try {
    root = await realpath(directory);
  } catch {
    throw new BoardError("not_found", "项目目录不存在。");
  }
  const candidate = resolve(root, relativePath);
  let real;
  try {
    real = await realpath(candidate);
  } catch {
    throw new BoardError("not_found", "图片不存在。");
  }
  const inside = relative(root, real);
  if (!inside || isAbsolute(inside) || inside.split(/[\\/]/).includes("..")) {
    throw new BoardError("invalid", "图片路径超出项目目录。");
  }
  const info = await stat(real);
  if (!info.isFile())
    throw new BoardError("not_found", "图片不存在。");
  if (info.size > PROJECT_IMAGE_LIMIT)
    throw new BoardError("invalid", "图片文件超过 20 MB。");
  const bytes = await readFile(real);
  if (bytes.byteLength > PROJECT_IMAGE_LIMIT) {
    throw new BoardError("invalid", "图片文件超过 20 MB。");
  }
  const kind = sniffImage(bytes);
  if (!kind) {
    throw new BoardError("invalid", "只支持 PNG、JPEG、GIF、WebP 和 SVG 图片。");
  }
  return { bytes, type: kind.type, svg: kind.svg };
}
var PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
function sniffImage(bytes) {
  if (startsWith(bytes, PNG_SIGNATURE)) {
    return { type: "image/png", svg: false };
  }
  if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) {
    return { type: "image/jpeg", svg: false };
  }
  if (ascii(bytes, 0, 6) === "GIF87a" || ascii(bytes, 0, 6) === "GIF89a") {
    return { type: "image/gif", svg: false };
  }
  if (ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP") {
    return { type: "image/webp", svg: false };
  }
  if (looksLikeSvg(bytes))
    return { type: "image/svg+xml", svg: true };
  return null;
}
function looksLikeSvg(bytes) {
  const head = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, 4096));
  let rest = head.replace(/^\uFEFF/, "").trimStart();
  for (;; ) {
    if (rest.startsWith("<?xml")) {
      const end = rest.indexOf("?>");
      if (end === -1)
        return false;
      rest = rest.slice(end + 2).trimStart();
      continue;
    }
    if (rest.startsWith("<!--")) {
      const end = rest.indexOf("-->");
      if (end === -1)
        return false;
      rest = rest.slice(end + 3).trimStart();
      continue;
    }
    if (/^<!DOCTYPE\b/i.test(rest)) {
      const end = rest.indexOf(">");
      if (end === -1)
        return false;
      rest = rest.slice(end + 1).trimStart();
      continue;
    }
    return /^<svg(?:\s|>|\/)/i.test(rest);
  }
}
function ascii(bytes, start, length) {
  if (bytes.length < start + length)
    return "";
  let text = "";
  for (let index = start;index < start + length; index += 1) {
    text += String.fromCharCode(bytes[index] ?? 0);
  }
  return text;
}
function startsWith(bytes, signature) {
  if (bytes.length < signature.length)
    return false;
  return signature.every((byte, index) => bytes[index] === byte);
}

// src/core/json.ts
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// src/core/lock.ts
import { mkdir, rm, stat as stat2 } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
var BOARD_LOCK_NAME = ".taskboard.lock";
var DEFAULT_TIMEOUT_MS = 5000;
var DEFAULT_STALE_MS = 30000;
function isExists(error) {
  return error?.code === "EEXIST";
}
async function withLock(lockPath, run, options = {}) {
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
      if (!isExists(error))
        throw error;
      let age = 0;
      try {
        age = Date.now() - (await stat2(lockPath)).mtimeMs;
      } catch {
        age = 0;
      }
      if (age > staleMs) {
        await rm(lockPath, { recursive: true, force: true });
        continue;
      }
      if (Date.now() > deadline) {
        throw new BoardError("locked", `Timed out waiting for the ${what} lock (${lockPath}). Another writer may be stuck.`);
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

// src/core/assets.ts
var CLIPBOARD_ASSET_DIR = ".taskboard/assets";
var CLIPBOARD_ASSET_MANIFEST = `${CLIPBOARD_ASSET_DIR}/manifest.json`;
var PENDING_ASSET_PREFIX = `${CLIPBOARD_ASSET_DIR}/pending-`;
var CLIPBOARD_IMAGE_LIMIT = 10 * 1024 * 1024;
var CLIPBOARD_TOTAL_LIMIT = 20 * 1024 * 1024;
var CLIPBOARD_MAX_FILES = 8;
var CLIPBOARD_REQUEST_LIMIT = 24 * 1024 * 1024;
var MANIFEST_VERSION = 1;
var MANIFEST_FILE = "manifest.json";
var MANAGED_NAME = /^screenshot-[A-Za-z0-9-]+-[0-9a-f]{16}(?:-\d+)?\.(?:png|jpg|gif|webp)$/;
var EXTENSIONS = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp"
};
function isClipboardAssetSurface(value) {
  return value === "description" || value === "comment";
}
function assertNoPendingAssetRefs(text) {
  if (/!\[[^\]]*\]\([^)]*\.taskboard[\\/]assets[\\/]pending-[^)]*\)/i.test(text)) {
    throw new BoardError("invalid", "截图尚未写入项目，请重新保存后再试。");
  }
}
async function saveClipboardAssets(directory, inputs, options) {
  if (inputs.length === 0) {
    throw new BoardError("invalid", "没有可保存的截图。");
  }
  if (inputs.length > CLIPBOARD_MAX_FILES) {
    throw new BoardError("invalid", `一次最多保存 ${CLIPBOARD_MAX_FILES} 张截图。`);
  }
  let root;
  try {
    root = await realpath2(directory);
  } catch {
    throw new BoardError("not_found", "项目目录不存在。");
  }
  let total = 0;
  const prepared = inputs.map((input) => {
    const bytes = input.bytes;
    if (bytes.byteLength === 0) {
      throw new BoardError("invalid", "截图内容为空。");
    }
    if (bytes.byteLength > CLIPBOARD_IMAGE_LIMIT) {
      throw new BoardError("invalid", "单张截图不能超过 10 MB。");
    }
    total += bytes.byteLength;
    if (total > CLIPBOARD_TOTAL_LIMIT) {
      throw new BoardError("invalid", "截图总大小不能超过 20 MB。");
    }
    const kind = sniffImage(bytes);
    if (!kind) {
      throw new BoardError("invalid", "只支持粘贴 PNG、JPEG、GIF 或 WebP 图片。");
    }
    if (kind.svg) {
      throw new BoardError("invalid", "不支持粘贴 SVG 图片。");
    }
    const extension = EXTENSIONS[kind.type];
    if (!extension) {
      throw new BoardError("invalid", "只支持粘贴 PNG、JPEG、GIF 或 WebP 图片。");
    }
    return {
      bytes,
      type: kind.type,
      extension,
      sha256: createHash("sha256").update(bytes).digest("hex")
    };
  });
  const now = options.now ?? (() => new Date().toISOString());
  const source = `clipboard-${options.surface}`;
  return withLock(join(root, BOARD_LOCK_NAME), async () => {
    const { assetsDir, manifestPath } = await ensureManagedDirectory(root);
    const entries = await readManifest(manifestPath);
    const bySha = new Map;
    for (const entry of entries) {
      if (entry.sha256 && !bySha.has(entry.sha256))
        bySha.set(entry.sha256, entry);
    }
    const created = [];
    const saved = [];
    try {
      for (const item of prepared) {
        const reusable = bySha.get(item.sha256);
        if (reusable) {
          const file = join(root, reusable.path);
          const info = await lstatOrNull(file);
          if (info?.isFile() && !info.isSymbolicLink() && info.size === item.bytes.byteLength && await fileSha256(file) === item.sha256) {
            saved.push({
              path: reusable.path,
              createdAt: reusable.createdAt,
              sha256: reusable.sha256,
              bytes: reusable.bytes,
              type: reusable.type
            });
            continue;
          }
          const index = entries.indexOf(reusable);
          if (index >= 0)
            entries.splice(index, 1);
          bySha.delete(reusable.sha256);
        }
        const createdAt = now();
        const base = `screenshot-${stampFor(createdAt)}-${item.sha256.slice(0, 16)}`;
        const path = await writeAssetFile(assetsDir, entries, base, item.extension, item.bytes);
        created.push(path);
        const entry = {
          path,
          createdAt,
          sha256: item.sha256,
          bytes: item.bytes.byteLength,
          type: item.type,
          source
        };
        entries.push(entry);
        bySha.set(item.sha256, entry);
        saved.push({
          path: entry.path,
          createdAt: entry.createdAt,
          sha256: entry.sha256,
          bytes: entry.bytes,
          type: entry.type
        });
      }
      await writeManifest(manifestPath, entries);
      return saved;
    } catch (error) {
      await Promise.all(created.map((path) => rm2(join(root, path), { force: true }).catch(() => {})));
      throw error;
    }
  }, { what: "attachment", timeoutMs: 15000 });
}
async function ensureManagedDirectory(root) {
  const taskboardDir = join(root, ".taskboard");
  const assetsDir = join(taskboardDir, "assets");
  const manifestPath = join(assetsDir, MANIFEST_FILE);
  await rejectLinkedDirectory(taskboardDir, "附件目录");
  await ensureDirectory(taskboardDir, "附件目录");
  await rejectLinkedDirectory(taskboardDir, "附件目录");
  await ensureDirectory(assetsDir, "附件目录");
  await rejectLinkedDirectory(assetsDir, "附件目录");
  let realAssets;
  try {
    realAssets = await realpath2(assetsDir);
  } catch (error) {
    throw new BoardError("io", `无法读取附件目录：${errorMessage(error)}`);
  }
  const inside = relative2(root, realAssets);
  if (!inside || isAbsolute2(inside) || inside.split(/[\\/]/).includes("..")) {
    throw new BoardError("invalid", "附件目录超出项目目录。");
  }
  const manifestInfo = await lstatOrNull(manifestPath);
  if (manifestInfo?.isSymbolicLink()) {
    throw new BoardError("invalid", "附件记录不能是符号链接。");
  }
  return { assetsDir, manifestPath };
}
async function ensureDirectory(path, label) {
  try {
    await mkdir2(path, { recursive: true });
  } catch (error) {
    throw new BoardError("io", `无法创建${label}：${errorMessage(error)}`);
  }
}
async function rejectLinkedDirectory(path, label) {
  const info = await lstatOrNull(path);
  if (info?.isSymbolicLink()) {
    throw new BoardError("invalid", `${label}不能是符号链接。`);
  }
}
async function writeAssetFile(assetsDir, entries, base, extension, bytes) {
  const recorded = new Set(entries.map((entry) => entry.path));
  for (let attempt = 0;attempt < 100; attempt += 1) {
    const fileName = attempt === 0 ? `${base}.${extension}` : `${base}-${attempt}.${extension}`;
    const path = `${CLIPBOARD_ASSET_DIR}/${fileName}`;
    if (recorded.has(path))
      continue;
    const target = join(assetsDir, fileName);
    const existing = await lstatOrNull(target);
    if (existing)
      continue;
    const temp = join(assetsDir, `.${fileName}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`);
    try {
      await writeFile(temp, bytes, { flag: "wx" });
      await link(temp, target);
      return path;
    } catch (error) {
      if (error?.code === "EEXIST")
        continue;
      throw new BoardError("io", `无法写入截图：${errorMessage(error)}`);
    } finally {
      await rm2(temp, { force: true }).catch(() => {});
    }
  }
  throw new BoardError("io", "无法生成不冲突的截图文件名。");
}
async function readManifest(manifestPath) {
  let text;
  try {
    text = await readFile2(manifestPath, "utf8");
  } catch (error) {
    if (isMissing(error))
      return [];
    throw new BoardError("io", `无法读取附件记录：${errorMessage(error)}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  if (!isRecord(parsed) || parsed.version !== MANIFEST_VERSION)
    return [];
  if (!Array.isArray(parsed.assets))
    return [];
  const entries = [];
  for (const item of parsed.assets) {
    if (!isRecord(item))
      continue;
    if (typeof item.path !== "string")
      continue;
    const path = item.path.trim().replace(/\\/g, "/");
    if (!path.startsWith(`${CLIPBOARD_ASSET_DIR}/`) || path.includes("/../") || path.includes("\x00")) {
      continue;
    }
    const name = path.slice(CLIPBOARD_ASSET_DIR.length + 1);
    if (!name || !MANAGED_NAME.test(name))
      continue;
    entries.push({
      path,
      createdAt: typeof item.createdAt === "string" ? item.createdAt : "",
      sha256: typeof item.sha256 === "string" ? item.sha256 : "",
      bytes: typeof item.bytes === "number" && Number.isFinite(item.bytes) ? item.bytes : 0,
      type: typeof item.type === "string" ? item.type : "",
      source: typeof item.source === "string" ? item.source : "clipboard"
    });
  }
  return entries;
}
async function writeManifest(manifestPath, entries) {
  const content = `${JSON.stringify({ version: MANIFEST_VERSION, assets: entries }, null, 2)}
`;
  const temp = `${manifestPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    await writeFile(temp, content, "utf8");
    await rename(temp, manifestPath);
  } catch (error) {
    await rm2(temp, { force: true }).catch(() => {});
    throw new BoardError("io", `无法写入附件记录：${errorMessage(error)}`);
  }
}
async function fileSha256(path) {
  const bytes = await readFile2(path);
  return createHash("sha256").update(bytes).digest("hex");
}
function stampFor(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime()))
    return "unknown";
  const pad = (value) => String(value).padStart(2, "0");
  return [
    date.getUTCFullYear(),
    pad(date.getUTCMonth() + 1),
    pad(date.getUTCDate()),
    "-",
    pad(date.getUTCHours()),
    pad(date.getUTCMinutes()),
    pad(date.getUTCSeconds())
  ].join("");
}
async function lstatOrNull(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (isMissing(error))
      return null;
    throw new BoardError("io", `无法检查附件路径：${errorMessage(error)}`);
  }
}
function isMissing(error) {
  return error?.code === "ENOENT";
}
var SHA256_HEX = /^[0-9a-f]{64}$/;
var CASE_INSENSITIVE_FILES = process.platform === "win32" || process.platform === "darwin";
var LINK_DESTINATION = /\]\(\s*(<[^>\n]+>|[^)\s]+)/g;
var IMAGE_SOURCE = /<img\b[^>]*?\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
async function cleanupClipboardAssets(directory, boardText, options = {}) {
  const result = {
    removed: [],
    forgotten: [],
    failures: []
  };
  try {
    await sweepClipboardAssets(directory, boardText, result, options);
  } catch (error) {
    result.failures.push(`截图清理中断：${errorMessage(error)}`);
  }
  await writeCleanupReport(directory, result.failures).catch(() => {});
  return result;
}
async function sweepClipboardAssets(directory, boardText, result, options) {
  let root;
  try {
    root = await realpath2(directory);
  } catch {
    result.failures.push("项目目录不存在，跳过截图清理");
    return;
  }
  const taskboardDir = join(root, ".taskboard");
  const assetsDir = join(taskboardDir, "assets");
  for (const path of [taskboardDir, assetsDir]) {
    const info = await lstatOrNull(path);
    if (info?.isSymbolicLink()) {
      result.failures.push(`${path} 是符号链接，跳过截图清理`);
      return;
    }
  }
  let realAssets;
  try {
    realAssets = await realpath2(assetsDir);
  } catch (error) {
    if (isMissing(error))
      return;
    result.failures.push(`无法读取附件目录：${errorMessage(error)}`);
    return;
  }
  const inside = relative2(root, realAssets);
  if (!inside || isAbsolute2(inside) || inside.split(/[\\/]/).includes("..")) {
    result.failures.push("附件目录超出项目目录，跳过截图清理");
    return;
  }
  const manifestPath = join(assetsDir, MANIFEST_FILE);
  const entries = await readManifest(manifestPath);
  if (entries.length === 0)
    return;
  const referenced = await referencedAssetFiles(root, boardText);
  const haystack = foldCase(boardText);
  const kept = [];
  for (const entry of entries) {
    const absolute = join(root, entry.path);
    const info = await lstatOrNull(absolute);
    if (!info) {
      result.forgotten.push(entry.path);
      continue;
    }
    if (info.isSymbolicLink() || !info.isFile()) {
      kept.push(entry);
      continue;
    }
    let real;
    try {
      real = await realpath2(absolute);
    } catch (error) {
      kept.push(entry);
      result.failures.push(`${entry.path}：无法读取（${errorMessage(error)}）`);
      continue;
    }
    const contained = relative2(realAssets, real);
    if (!contained || isAbsolute2(contained) || contained.split(/[\\/]/).includes("..")) {
      kept.push(entry);
      result.failures.push(`${entry.path}：附件路径超出附件目录，跳过`);
      continue;
    }
    if (referenced.has(foldCase(real)) || haystack.includes(foldCase(basename(entry.path)))) {
      kept.push(entry);
      continue;
    }
    if (!SHA256_HEX.test(entry.sha256) || !Number.isSafeInteger(entry.bytes) || entry.bytes <= 0) {
      kept.push(entry);
      result.failures.push(`${entry.path}：附件记录缺少可校验的摘要，跳过`);
      continue;
    }
    let unchanged = info.size === entry.bytes;
    if (unchanged) {
      try {
        unchanged = await fileSha256(real) === entry.sha256;
      } catch (error) {
        kept.push(entry);
        result.failures.push(`${entry.path}：无法读取（${errorMessage(error)}）`);
        continue;
      }
    }
    if (!unchanged) {
      result.forgotten.push(entry.path);
      continue;
    }
    try {
      await (options.removeFile ?? rm2)(absolute);
      result.removed.push(entry.path);
    } catch (error) {
      kept.push(entry);
      result.failures.push(`${entry.path}：无法删除（${errorMessage(error)}）`);
    }
  }
  if (result.removed.length === 0 && result.forgotten.length === 0)
    return;
  try {
    await writeManifest(manifestPath, kept);
  } catch (error) {
    result.failures.push(`无法更新附件记录：${errorMessage(error)}`);
  }
}
async function referencedAssetFiles(root, boardText) {
  const found = new Set;
  const candidates = [];
  for (const match of boardText.matchAll(LINK_DESTINATION)) {
    candidates.push(match[1] ?? "");
  }
  for (const match of boardText.matchAll(IMAGE_SOURCE)) {
    candidates.push(match[1] ?? match[2] ?? match[3] ?? "");
  }
  for (const raw of candidates) {
    const relativePath = boardRelativePath(raw);
    if (!relativePath)
      continue;
    try {
      found.add(foldCase(await realpath2(resolve2(root, relativePath))));
    } catch {}
  }
  return found;
}
function boardRelativePath(raw) {
  let value = raw.trim();
  if (value.startsWith("<") && value.endsWith(">")) {
    value = value.slice(1, -1).trim();
  }
  const suffix = value.search(/[?#]/);
  if (suffix >= 0)
    value = value.slice(0, suffix);
  if (!value)
    return null;
  let decoded;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    return null;
  }
  if (/[\u0000-\u001f\u007f]/.test(decoded))
    return null;
  decoded = decoded.replace(/\\/g, "/");
  if (decoded.startsWith("/") || /^[a-z]:/i.test(decoded) || /^[a-z][a-z0-9+.-]*:/i.test(decoded)) {
    return null;
  }
  const segments = [];
  for (const segment of decoded.split("/")) {
    if (!segment || segment === ".")
      continue;
    if (segment === "..")
      return null;
    segments.push(segment);
  }
  return segments.length > 0 ? segments.join("/") : null;
}
function foldCase(value) {
  return CASE_INSENSITIVE_FILES ? value.toLowerCase() : value;
}
async function writeCleanupReport(directory, failures) {
  let root;
  try {
    root = await realpath2(directory);
  } catch {
    root = resolve2(directory);
  }
  const taskboardDir = join(root, ".taskboard");
  const info = await lstatOrNull(taskboardDir);
  if (info?.isSymbolicLink())
    return;
  const logPath = join(taskboardDir, "asset-cleanup.log");
  if (failures.length === 0) {
    await rm2(logPath, { force: true });
    return;
  }
  const content = `${new Date().toISOString()} 截图清理未完成
${failures.map((line) => `- ${line}`).join(`
`)}
`;
  const temp = `${logPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    await writeFile(temp, content, "utf8");
    await rename(temp, logPath);
  } catch (error) {
    await rm2(temp, { force: true }).catch(() => {});
    throw error;
  }
}
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

// src/core/numbering.ts
import { mkdir as mkdir3, readFile as readFile3, rename as rename2, rm as rm3, writeFile as writeFile2 } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join as join2, resolve as resolve3 } from "node:path";
import { setTimeout as sleep2 } from "node:timers/promises";
var BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;
var MAX_DAILY_SERIAL = 9999;
var DEFAULT_LOCK_TIMEOUT_MS = 5000;
var NUMBERING_FILE_NAME = "numbering.json";
var NUMBERING_FILE_ENV = "TASKBOARD_NUMBERING_FILE";
function defaultNumberingFile() {
  const configured = process.env[NUMBERING_FILE_ENV]?.trim();
  if (configured)
    return resolve3(configured);
  return join2(homedir(), ".config", "magpie", "magpie-task-board", NUMBERING_FILE_NAME);
}
function beijingDate(now) {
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
function isDateTaskId(value) {
  if (!/^\d{12}$/.test(value))
    return false;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(4, 6));
  const day = Number(value.slice(6, 8));
  if (month < 1 || month > 12 || day < 1)
    return false;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day > daysInMonth)
    return false;
  const serial = Number(value.slice(8));
  return serial >= 1 && serial <= MAX_DAILY_SERIAL;
}

class TaskNumberSequence {
  file;
  #now;
  #lockTimeoutMs;
  constructor(options) {
    this.file = resolve3(options.file ?? defaultNumberingFile());
    this.#now = options.now;
    this.#lockTimeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  }
  async next() {
    try {
      await mkdir3(dirname(this.file), { recursive: true });
    } catch (error) {
      throw new BoardError("io", `Cannot prepare the task numbering state ${this.file}: ${error.message}`);
    }
    return withLock(`${this.file}.lock`, async () => {
      const today = beijingDate(this.#now());
      const state = await this.#read();
      if (state && state.date > today) {
        throw new BoardError("invalid", `Task numbering stopped: ${this.file} is at ${state.date}, later than the Beijing date ${today}. The clock moved backwards, so no id was issued and the sequence was not reset.`);
      }
      const last = state?.date === today ? state.last : 0;
      if (last >= MAX_DAILY_SERIAL) {
        throw new BoardError("exhausted", `Daily task ids are used up for ${today}: ${MAX_DAILY_SERIAL} of ${MAX_DAILY_SERIAL} issued. No task was created; ids resume on the next Beijing day.`);
      }
      const serial = last + 1;
      await this.#write({ date: today, last: serial });
      return `${today}${String(serial).padStart(4, "0")}`;
    }, { what: "task numbering", timeoutMs: this.#lockTimeoutMs });
  }
  async#read() {
    let raw;
    try {
      raw = await readFile3(this.file, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT")
        return null;
      throw new BoardError("io", `Cannot read the task numbering state ${this.file}: ${error.message}`);
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new BoardError("invalid", `Task numbering state ${this.file} is not valid JSON. Refusing to reset to 0001; restore the file or delete it deliberately.`);
    }
    const last = isRecord(parsed) ? parsed.last : undefined;
    if (!isRecord(parsed) || typeof parsed.date !== "string" || !/^\d{8}$/.test(parsed.date) || !Number.isInteger(last) || last < 0 || last > MAX_DAILY_SERIAL) {
      throw new BoardError("invalid", `Task numbering state ${this.file} is damaged (expected {"date":"YYYYMMDD","last":N} with last at most ${MAX_DAILY_SERIAL}). Refusing to reset to 0001; restore the file or delete it deliberately.`);
    }
    return { date: parsed.date, last };
  }
  async#write(state) {
    const temp = `${this.file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
    await writeFile2(temp, `${JSON.stringify(state, null, 2)}
`, "utf8");
    for (let attempt = 0;attempt < 8; attempt += 1) {
      try {
        await rename2(temp, this.file);
        return;
      } catch (error) {
        if (attempt === 7) {
          await rm3(temp, { force: true }).catch(() => {});
          throw new BoardError("io", `Cannot write the task numbering state ${this.file}: ${error.message}`);
        }
        await sleep2(15 * (attempt + 1));
      }
    }
  }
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
function normalizeStatusHeading(heading) {
  const compact = heading.replace(/\s+/g, "");
  if (compact === "待确认")
    return "confirm";
  if (compact === "待办")
    return "todo";
  if (compact === "进行中" || compact === "处理中")
    return "in-progress";
  if (compact === "待验收")
    return "acceptance";
  const key = heading.trim().toLowerCase().replace(/[^a-z]/g, "");
  if (key === "todo" || key === "todos" || key === "backlog")
    return "todo";
  if (key === "inprogress" || key === "doing" || key === "wip") {
    return "in-progress";
  }
  if (key === "confirm" || key === "awaitingconfirmation" || key === "needsconfirmation" || key === "pendingconfirmation") {
    return "confirm";
  }
  if (key === "acceptance" || key === "awaitingacceptance" || key === "needsacceptance" || key === "pendingacceptance") {
    return "acceptance";
  }
  return null;
}
function isLegacyDoneHeading(heading) {
  const key = heading.trim().toLowerCase().replace(/[^a-z]/g, "");
  return key === "done" || key === "completed" || key === "complete";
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
function hasLegacyDoneSection(source) {
  for (const line of source.replace(/^\uFEFF/, "").replace(/\r\n?/g, `
`).split(`
`)) {
    const match = /^##\s+(.+?)\s*$/.exec(line);
    if (match?.[1] && isLegacyDoneHeading(match[1]))
      return true;
  }
  return false;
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
  let skipping = false;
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
      if (!skipping && !sawColumn && !current && title === null) {
        title = h1[1].trim();
        continue;
      }
      if (current)
        current.body.push(line);
      else if (!skipping)
        intro.push(line);
      continue;
    }
    if (h2) {
      const status = normalizeStatusHeading(h2[1]);
      finishTask();
      if (status) {
        column = status;
        sawColumn = true;
        skipping = false;
      } else if (skipping || sawColumn || isLegacyDoneHeading(h2[1])) {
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
        title: h3[1].trim(),
        meta: new Map,
        extra: new Map,
        body: [],
        comments: [],
        phase: "header"
      };
      continue;
    }
    if (skipping)
      continue;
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
      last.lines.push(line.startsWith("  ") ? line.slice(2) : line.startsWith(" ") ? line.slice(1) : line);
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
var LEGACY_TASK_ID = /^TASK-(\d+)$/;
function materializeTasks(rawTasks, now) {
  const usedNumbers = new Set;
  const usedDateIds = new Set;
  const ids = new Array(rawTasks.length);
  const pending = [];
  rawTasks.forEach(({ raw }, index) => {
    const value = raw.meta.get("id")?.trim() ?? "";
    const legacy = LEGACY_TASK_ID.exec(value);
    const number = legacy ? Number(legacy[1]) : NaN;
    if (legacy && Number.isSafeInteger(number) && number >= 1 && !usedNumbers.has(number)) {
      usedNumbers.add(number);
      ids[index] = `TASK-${number}`;
      return;
    }
    if (isDateTaskId(value) && !usedDateIds.has(value)) {
      usedDateIds.add(value);
      ids[index] = value;
      return;
    }
    pending.push(index);
  });
  let next = 1;
  for (const index of pending) {
    while (usedNumbers.has(next))
      next += 1;
    usedNumbers.add(next);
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
var LOCK_TIMEOUT_MS = 5000;
var DEFAULT_TITLE2 = "Task Board";
var CONFIRM_TO_TODO_ONLY = "待确认任务确认后只能转为待办：请先确认并转为待办，再开始执行。";
var ACCEPTANCE_FROM_IN_PROGRESS_ONLY = "只有进行中的任务可以移入待验收（acceptance）：任务需先处于进行中（in-progress）并交付后才能等待验收。";
var CANNOT_CREATE_IN_ACCEPTANCE = "任务不能直接创建在待验收（acceptance）列：请先创建到待办或进行中（in-progress），交付后再移入待验收。";
var ACCEPTANCE_REJECT_ONLY = "待验收任务只能通过「打回」退回进行中（in-progress），并填写打回评论。";

class BoardStore {
  directory;
  filePath;
  #now;
  #lockTimeoutMs;
  #sequence;
  constructor(directory, options = {}) {
    this.directory = resolve4(directory);
    this.filePath = join3(this.directory, BOARD_FILE_NAME);
    this.#now = options.now ?? (() => new Date().toISOString());
    this.#lockTimeoutMs = options.lockTimeoutMs ?? LOCK_TIMEOUT_MS;
    this.#sequence = new TaskNumberSequence({
      file: options.numberingFile,
      now: () => this.#now(),
      lockTimeoutMs: this.#lockTimeoutMs
    });
  }
  async exists() {
    try {
      const info = await stat3(this.filePath);
      return info.isFile();
    } catch (error) {
      if (isMissing2(error))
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
    await mkdir4(this.directory, { recursive: true });
    return this.#withLock(async () => {
      const text = await this.#readRaw();
      if (text !== null)
        return parseBoard(text, { now: this.#now() });
      const board = createEmptyBoard(title);
      await this.#writeAtomic(serializeBoard(board));
      return board;
    });
  }
  async migrateLegacyStatuses() {
    const text = await this.#readRaw();
    if (text === null || !hasLegacyDoneSection(text))
      return false;
    return this.#withLock(async () => {
      const current = await this.#readRaw();
      if (current === null || !hasLegacyDoneSection(current))
        return false;
      const board = parseBoard(current, { now: this.#now() });
      await this.#writeAtomic(serializeBoard(board));
      return true;
    });
  }
  async createTask(input) {
    const title = oneLine(input.title ?? "");
    if (!title)
      throw new BoardError("invalid", "Task title is required.");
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
      if (patch.status !== undefined) {
        assertStatusChangeAllowed(task.status, patch.status);
      }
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
    }, { createIfMissing: false, sweepAssets: patch.description !== undefined });
  }
  async moveTask(taskId, status, position) {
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
  async deleteTask(taskId) {
    return this.#transaction((board) => {
      const task = findTask(board, taskId);
      board.tasks.splice(board.tasks.indexOf(task), 1);
      return task;
    }, { createIfMissing: false, sweepAssets: true });
  }
  async applyTransition(taskId, plan) {
    const result = await this.#transaction((board) => {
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
      let body;
      if (comment !== undefined) {
        body = normalizeBody(comment);
        if (!body)
          throw new BoardError("invalid", "Comment body is required.");
      }
      assertStatusChangeAllowed(task.status, status, {
        allowAcceptanceReject: body !== undefined
      });
      const now = this.#now();
      if (body !== undefined)
        appendComment(task, body, now);
      if (status !== task.status)
        placeTaskInStatus(board, task, status);
      task.updatedAt = now;
      return { task, changed: true, deleted: false };
    }, {
      createIfMissing: false,
      shouldWrite: ({ changed }) => changed,
      sweepAssets: ({ deleted }) => deleted
    });
    return result.task;
  }
  async readTask(taskId) {
    return findTask(await this.read(), taskId);
  }
  async addComment(taskId, body) {
    const text = normalizeBody(body);
    if (!text)
      throw new BoardError("invalid", "Comment body is required.");
    return this.#transaction((board) => {
      const task = findTask(board, taskId);
      const now = this.#now();
      const comment = appendComment(task, text, now);
      task.updatedAt = now;
      return comment;
    }, { createIfMissing: false });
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
    }, { createIfMissing: false, sweepAssets: true });
  }
  async#transaction(mutate, options = {}) {
    await mkdir4(this.directory, { recursive: true });
    return this.#withLock(async () => {
      const text = await this.#readRaw();
      if (text === null && options.createIfMissing === false) {
        throw new BoardError("not_found", `No ${BOARD_FILE_NAME} in ${this.directory}.`);
      }
      const board = text === null ? createEmptyBoard(this.#defaultTitle()) : parseBoard(text, { now: this.#now() });
      const result = await mutate(board);
      if (options.shouldWrite && !options.shouldWrite(result))
        return result;
      const next = serializeBoard(board);
      if (next !== text)
        await this.#writeAtomic(next);
      const sweepAssets = typeof options.sweepAssets === "function" ? options.sweepAssets(result) : options.sweepAssets;
      if (sweepAssets && text !== null) {
        await this.#sweepClipboardAssets();
      }
      return result;
    });
  }
  async#sweepClipboardAssets() {
    let boardText;
    try {
      boardText = await this.#readRaw();
    } catch {
      return;
    }
    if (boardText === null)
      return;
    await cleanupClipboardAssets(this.directory, boardText);
  }
  async#withLock(run) {
    return withLock(join3(this.directory, BOARD_LOCK_NAME), run, {
      what: "board",
      timeoutMs: this.#lockTimeoutMs
    });
  }
  async#readRaw() {
    try {
      return await readFile4(this.filePath, "utf8");
    } catch (error) {
      if (isMissing2(error))
        return null;
      throw new BoardError("io", `Cannot read ${this.filePath}: ${error.message}`);
    }
  }
  async#writeAtomic(content) {
    const temp = `${this.filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
    await writeFile3(temp, content, "utf8");
    for (let attempt = 0;attempt < 8; attempt += 1) {
      try {
        await rename3(temp, this.filePath);
        return;
      } catch (error) {
        if (attempt === 7) {
          await rm4(temp, { force: true }).catch(() => {});
          throw new BoardError("io", `Cannot replace ${this.filePath}: ${error.message}`);
        }
        await sleep3(15 * (attempt + 1));
      }
    }
  }
  #defaultTitle() {
    return basename2(this.directory) || DEFAULT_TITLE2;
  }
  async#nextTaskId(board) {
    const used = new Set(board.tasks.map((task) => task.id));
    for (;; ) {
      const id = await this.#sequence.next();
      if (!used.has(id))
        return id;
    }
  }
}
function findTask(board, taskId) {
  const task = board.tasks.find((item) => item.id === taskId);
  if (!task)
    throw new BoardError("not_found", `Task ${taskId} not found.`);
  return task;
}
function assertStatusChangeAllowed(current, next, options = {}) {
  if (current === next)
    return;
  if (current === "confirm" && next !== "todo") {
    throw new BoardError("invalid", CONFIRM_TO_TODO_ONLY);
  }
  if (current === "acceptance" && !(options.allowAcceptanceReject && next === "in-progress")) {
    throw new BoardError("invalid", ACCEPTANCE_REJECT_ONLY);
  }
  if (next === "acceptance" && current !== "in-progress") {
    throw new BoardError("invalid", ACCEPTANCE_FROM_IN_PROGRESS_ONLY);
  }
}
function placeTaskInStatus(board, task, status, position) {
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
}
function appendComment(task, body, now) {
  const usedIds = new Set(task.comments.map((item) => item.id));
  let id = commentIdFor(task.id, task.comments.length, now, body);
  if (usedIds.has(id)) {
    let suffix = 2;
    while (usedIds.has(`${id}-${suffix}`))
      suffix += 1;
    id = `${id}-${suffix}`;
  }
  const comment = { id, createdAt: now, body };
  task.comments.push(comment);
  return comment;
}
function normalizeBody(value) {
  const text = value.replace(/\r\n?/g, `
`).trim();
  assertNoPendingAssetRefs(text);
  return text;
}
function isMissing2(error) {
  return error?.code === "ENOENT";
}

// src/core/service.ts
import { stat as stat5 } from "node:fs/promises";

// src/core/projects.ts
import { mkdir as mkdir5, readdir, readFile as readFile5, rename as rename4, rm as rm5, stat as stat4, writeFile as writeFile4 } from "node:fs/promises";
import { basename as basename3, dirname as dirname2, isAbsolute as isAbsolute3, join as join4, resolve as resolve5 } from "node:path";
var MAX_PARSE_BYTES = 4 * 1024 * 1024;
var MAX_MIGRATED_PROJECTS = 200;
var MIGRATION_DEPTH = 2;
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
function projectSlug(directory) {
  const id = basename3(directory).normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return id || "project";
}

class ProjectRegistry {
  file;
  #entries;
  #loaded = false;
  #loading = null;
  constructor(options = {}) {
    this.file = options.file ? resolve5(options.file) : null;
    this.#entries = [];
    for (const seed of options.projects ?? []) {
      const directory = resolve5(seed.directory);
      this.#entries.push({
        id: uniqueId(projectSlug(directory), this.#entries),
        directory
      });
    }
  }
  async list() {
    await this.#ensureLoaded();
    const projects = [];
    for (const entry of this.#entries) {
      projects.push(await describeProject(entry));
    }
    return projects;
  }
  async add(directory, name) {
    await this.#ensureLoaded();
    const value = directory.trim();
    if (!value)
      throw new BoardError("invalid", "Project folder is required.");
    if (!isAbsolute3(value)) {
      throw new BoardError("invalid", "Project folder must be an absolute path.");
    }
    const target = resolve5(value);
    const existing = this.#byDirectory(target);
    const store = new BoardStore(existing?.directory ?? target);
    if (await store.exists()) {
      await store.migrateLegacyStatuses();
    } else {
      await store.init(name?.trim() || basename3(store.directory));
    }
    if (existing)
      return describeProject(existing);
    const entry = {
      id: uniqueId(projectSlug(target), this.#entries),
      directory: target
    };
    this.#entries.push(entry);
    await this.#save();
    return describeProject(entry);
  }
  async remove(reference) {
    await this.#ensureLoaded();
    const entry = await this.resolve(reference);
    this.#entries = this.#entries.filter((item) => item !== entry);
    await this.#save();
  }
  async resolve(reference) {
    await this.#ensureLoaded();
    const value = reference.trim();
    if (!value)
      throw new BoardError("invalid", "Project is required.");
    const byId = this.#entries.find((entry) => entry.id === value) ?? this.#entries.find((entry) => entry.id.toLowerCase() === value.toLowerCase());
    if (byId)
      return byId;
    if (isAbsolute3(value) || basename3(value) === BOARD_FILE_NAME) {
      const target = basename3(value) === BOARD_FILE_NAME ? dirname2(value) : resolve5(value);
      const byPath = this.#byDirectory(target);
      if (byPath)
        return byPath;
      throw new BoardError("not_found", `Unknown project folder: ${value}`);
    }
    for (const entry of this.#entries) {
      if ((await projectTitle(entry)).toLowerCase() === value.toLowerCase()) {
        return entry;
      }
    }
    throw new BoardError("not_found", `Unknown project: ${value}`);
  }
  async defaultEntry() {
    await this.#ensureLoaded();
    if (this.#entries.length === 1)
      return this.#entries[0];
    if (this.#entries.length === 0) {
      throw new BoardError("invalid", "No project is registered. Add a project folder first.");
    }
    throw new BoardError("invalid", "Project is required. Pass a project id or register a default project.");
  }
  #byDirectory(directory) {
    const key = pathKey(directory);
    return this.#entries.find((entry) => pathKey(entry.directory) === key);
  }
  async#ensureLoaded() {
    if (this.#loaded)
      return;
    if (!this.#loading) {
      this.#loading = this.#load().then(() => {
        this.#loaded = true;
      }, (error) => {
        this.#loading = null;
        throw error;
      });
    }
    await this.#loading;
  }
  async#load() {
    if (!this.file)
      return;
    let raw;
    try {
      raw = await readFile5(this.file, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT")
        return;
      throw new BoardError("io", `Cannot read ${this.file}: ${error.message}`);
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new BoardError("invalid", `${this.file} is not valid JSON.`);
    }
    const list = parsed && typeof parsed === "object" && !Array.isArray(parsed) && "projects" in parsed ? parsed.projects : undefined;
    if (!Array.isArray(list)) {
      throw new BoardError("invalid", `${this.file} has no projects array.`);
    }
    this.#entries = [];
    for (const item of list) {
      if (!item || typeof item !== "object")
        continue;
      const record = item;
      const directory = typeof record.directory === "string" ? record.directory.trim() : "";
      if (!directory)
        continue;
      const resolved = isAbsolute3(directory) ? resolve5(directory) : resolve5(dirname2(this.file), directory);
      const id = typeof record.id === "string" && record.id.trim() ? record.id.trim() : projectSlug(resolved);
      this.#entries.push({
        id: uniqueId(id, this.#entries),
        directory: resolved
      });
    }
  }
  async#save() {
    if (!this.file)
      return;
    await mkdir5(dirname2(this.file), { recursive: true });
    const body = `${JSON.stringify({
      projects: this.#entries.map(({ id, directory }) => ({ id, directory }))
    }, null, 2)}
`;
    await writeFileAtomic(this.file, body);
  }
}
async function migrateWorkspace(options) {
  const { workspaceFile, projectsFile } = options;
  if (!workspaceFile || !projectsFile)
    return false;
  if (await fileExists(projectsFile))
    return false;
  let root = null;
  try {
    const parsed = JSON.parse(await readFile5(workspaceFile, "utf8"));
    const value = parsed && typeof parsed === "object" && !Array.isArray(parsed) && "root" in parsed ? parsed.root : undefined;
    if (typeof value === "string" && value.trim())
      root = resolve5(value.trim());
  } catch {
    return false;
  }
  if (!root)
    return false;
  const directories = await discoverBoards(root);
  const entries = [];
  for (const directory of directories) {
    entries.push({
      id: uniqueId(projectSlug(directory), entries),
      directory
    });
  }
  await mkdir5(dirname2(resolve5(projectsFile)), { recursive: true });
  await writeFileAtomic(resolve5(projectsFile), `${JSON.stringify({ projects: entries.map(({ id, directory }) => ({ id, directory })) }, null, 2)}
`);
  await rm5(workspaceFile, { force: true }).catch(() => {});
  return true;
}
async function discoverBoards(root) {
  const found = [];
  const visit = async (directory, depth) => {
    if (found.length >= MAX_MIGRATED_PROJECTS)
      return;
    if (await fileExists(join4(directory, BOARD_FILE_NAME))) {
      found.push(directory);
    }
    if (depth >= MIGRATION_DEPTH || found.length >= MAX_MIGRATED_PROJECTS)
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
      if (entry.name.startsWith(".") || SKIP_DIRS[entry.name.toLowerCase()])
        continue;
      await visit(join4(directory, entry.name), depth + 1);
      if (found.length >= MAX_MIGRATED_PROJECTS)
        return;
    }
  };
  await visit(resolve5(root), 0);
  return found;
}
function projectInfoFromBoard(id, directory, boardPath, board, exists, updatedAt = null) {
  return {
    id,
    name: board?.title || basename3(directory) || "Task Board",
    directory,
    boardPath,
    updatedAt: exists ? updatedAt : null,
    counts: board ? countTasks(board.tasks) : emptyCounts()
  };
}
async function describeProject(entry) {
  const store = new BoardStore(entry.directory);
  let title = null;
  let board = null;
  let updatedAt = null;
  try {
    const info = await stat4(store.filePath);
    updatedAt = info.mtime.toISOString();
    if (info.size <= MAX_PARSE_BYTES) {
      const source = await readFile5(store.filePath, "utf8");
      board = parseBoard(source);
      title = parseBoardTitle(source);
    }
  } catch {}
  return {
    id: entry.id,
    name: (title ?? board?.title ?? basename3(entry.directory)) || "Task Board",
    directory: entry.directory,
    boardPath: store.filePath,
    updatedAt,
    counts: board ? countTasks(board.tasks) : emptyCounts()
  };
}
async function projectTitle(entry) {
  try {
    const info = await stat4(join4(entry.directory, BOARD_FILE_NAME));
    if (info.size <= MAX_PARSE_BYTES) {
      const title = parseBoardTitle(await readFile5(join4(entry.directory, BOARD_FILE_NAME), "utf8"));
      if (title)
        return title;
    }
  } catch {}
  return basename3(entry.directory) || "Task Board";
}
function uniqueId(base, entries) {
  const taken = new Set(entries.map((entry) => entry.id));
  if (!taken.has(base))
    return base;
  for (let suffix = 2;; suffix += 1) {
    const candidate = `${base}-${suffix}`;
    if (!taken.has(candidate))
      return candidate;
  }
}
function pathKey(path) {
  const normalized = resolve5(path);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}
async function writeFileAtomic(file, body) {
  const temp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  await writeFile4(temp, body, "utf8");
  try {
    await rename4(temp, file);
  } catch (error) {
    await rm5(temp, { force: true }).catch(() => {});
    throw new BoardError("io", `Cannot write ${file}: ${error.message}`);
  }
}
async function fileExists(path) {
  try {
    return (await stat4(path)).isFile();
  } catch {
    return false;
  }
}

// src/core/workflow.ts
var NOT_STARTED = "Cannot complete a task that has not been started: call start_task first, then submit_task when the work is delivered, wait for the user's acceptance confirmation, and only then call complete_task with userConfirmed: true.";
var NOT_SUBMITTED = "Cannot complete a task still in progress: the delivered work has not been submitted for user acceptance yet. Call submit_task first, wait for the user to confirm acceptance, then call complete_task with userConfirmed: true.";
var AWAITING_USER = "Cannot complete a task waiting in confirm: the user has not confirmed yet. Wait for their answer, then call confirm_task with userConfirmed: true (confirm -> todo), start_task (todo -> in-progress), submit_task (in-progress -> acceptance), and finally complete_task with userConfirmed: true after the user accepts.";
var COMPLETE_NEEDS_ACCEPTANCE = "Cannot complete a task awaiting acceptance: the user has not accepted the delivered work yet. Wait for the user's acceptance confirmation, then call complete_task with userConfirmed: true; never assert userConfirmed on your own. If the user rejects the delivered work, call reject_task with the required comment to return it to in-progress instead.";
var SUBMIT_NOT_STARTED = "Cannot submit a task that has not been started: call start_task first, then submit_task when the work is delivered for user acceptance.";
var SUBMIT_AWAITING_CONFIRM = "Cannot submit a task waiting in confirm: the user has not confirmed yet. Wait for their answer, then call confirm_task with userConfirmed: true (confirm -> todo), start_task (todo -> in-progress), and finally submit_task.";
var CONFIRM_NEEDS_USER = "Cannot start a task waiting in confirm: the user has not confirmed yet. Wait for their answer, then call confirm_task with userConfirmed: true; it moves the task back to todo, and only then does start_task enter work. Never confirm or start it on your own. get_board, add_comment and update_task still work while it waits.";
var CONFIRM_NEEDS_QUESTION = "request_confirmation needs `question`: the concrete question or options the user must answer. Confirm is a gate for a human decision and never a done state; delivered work is submitted with submit_task and completed with complete_task after the user accepts.";
var CONFIRM_ONLY_IN_CONFIRM = "confirm_task only applies to a task waiting in confirm: a todo task is already queued (start_task), an in-progress task is already being worked on, and an acceptance task has been delivered and waits for the user.";
var CONFIRM_TASK_NEEDS_USER = "Cannot move a task out of confirm: the user has not confirmed yet. Wait for their answer, then call confirm_task with userConfirmed: true and, when useful, their answer as `comment`; never confirm on your own.";
var ACCEPTANCE_CANNOT_START = "Cannot start a task awaiting acceptance: it was delivered and is waiting for the user. If the user rejects the delivered work, call reject_task with the required comment to return it to in-progress; otherwise wait for acceptance.";
var ACCEPTANCE_CANNOT_REQUEST_CONFIRMATION = "Cannot request confirmation for a task awaiting acceptance: it was delivered and is waiting for the user. If the user rejects the delivered work, call reject_task with the required comment to return it to in-progress; otherwise wait for acceptance.";
var REJECT_NOT_IN_ACCEPTANCE = "reject_task only applies to a task waiting in acceptance: todo tasks have not been delivered (use start_task then submit_task), in-progress tasks are already being worked on, and confirm tasks need confirm_task.";
var REJECT_NEEDS_COMMENT = "reject_task requires `comment`: explain why the delivered work was rejected and what needs changing; it is recorded as a task comment and moves the task back to in-progress.";
function planTransition(current, action, context = {}) {
  switch (action) {
    case "start": {
      if (current === "in-progress")
        return {};
      if (current === "todo")
        return { status: "in-progress" };
      if (current === "acceptance") {
        throw new BoardError("invalid", ACCEPTANCE_CANNOT_START);
      }
      throw new BoardError("invalid", CONFIRM_NEEDS_USER);
    }
    case "submit": {
      if (current === "in-progress")
        return { status: "acceptance" };
      if (current === "acceptance")
        return {};
      if (current === "todo") {
        throw new BoardError("invalid", SUBMIT_NOT_STARTED);
      }
      throw new BoardError("invalid", SUBMIT_AWAITING_CONFIRM);
    }
    case "reject": {
      if (current !== "acceptance") {
        throw new BoardError("invalid", REJECT_NOT_IN_ACCEPTANCE);
      }
      const comment = context.comment?.trim();
      if (!comment) {
        throw new BoardError("invalid", REJECT_NEEDS_COMMENT);
      }
      return { status: "in-progress", comment };
    }
    case "request_confirmation": {
      if (current === "acceptance") {
        throw new BoardError("invalid", ACCEPTANCE_CANNOT_REQUEST_CONFIRMATION);
      }
      const question = context.question?.trim();
      if (!question) {
        throw new BoardError("invalid", CONFIRM_NEEDS_QUESTION);
      }
      return current === "confirm" ? { comment: question } : { status: "confirm", comment: question };
    }
    case "confirm": {
      if (current !== "confirm") {
        throw new BoardError("invalid", CONFIRM_ONLY_IN_CONFIRM);
      }
      if (context.userConfirmed !== true) {
        throw new BoardError("invalid", CONFIRM_TASK_NEEDS_USER);
      }
      const comment = context.comment?.trim();
      return comment ? { status: "todo", comment } : { status: "todo" };
    }
    case "complete": {
      if (current === "todo") {
        throw new BoardError("invalid", NOT_STARTED);
      }
      if (current === "confirm") {
        throw new BoardError("invalid", AWAITING_USER);
      }
      if (current === "in-progress") {
        throw new BoardError("invalid", NOT_SUBMITTED);
      }
      if (context.userConfirmed !== true) {
        throw new BoardError("invalid", COMPLETE_NEEDS_ACCEPTANCE);
      }
      return { delete: true };
    }
  }
}

// src/core/service.ts
class TaskBoardService {
  projects;
  #defaultProject;
  #now;
  #numberingFile;
  constructor(options = {}) {
    this.projects = new ProjectRegistry({
      file: options.projectsFile,
      projects: options.projects
    });
    this.#defaultProject = options.defaultProject;
    this.#now = options.now;
    this.#numberingFile = options.numberingFile;
  }
  listProjects() {
    return this.projects.list();
  }
  addProject(directory, name) {
    return this.projects.add(directory, name);
  }
  async migrateLegacyBoards() {
    let migrated = 0;
    for (const project of await this.projects.list()) {
      if (await this.#store(project.directory).migrateLegacyStatuses())
        migrated += 1;
    }
    return migrated;
  }
  async removeProject(reference) {
    await this.projects.remove(reference);
  }
  async resolve(project) {
    const reference = project?.trim();
    const entry = reference ? await this.projects.resolve(reference) : await this.#defaultEntry();
    const store = this.#store(entry.directory);
    return {
      id: entry.id,
      directory: entry.directory,
      store,
      exists: await store.exists()
    };
  }
  async getBoard(project) {
    const resolved = await this.resolve(project);
    const { board, exists } = await resolved.store.readState();
    return {
      project: await this.#projectInfo(resolved, board),
      title: board.title,
      boardPath: resolved.store.filePath,
      exists,
      columns: groupColumns(board.tasks)
    };
  }
  async readProjectImage(project, path) {
    const resolved = await this.resolve(project);
    return readProjectImageFile(resolved.directory, path);
  }
  async saveClipboardAssets(project, surface, files) {
    const resolved = await this.resolve(project);
    return saveClipboardAssets(resolved.directory, files, {
      surface,
      now: this.#now
    });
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
  async createTask(project, input) {
    const resolved = await this.resolve(project);
    return resolved.store.createTask(input);
  }
  async updateTask(project, taskId, patch) {
    const store = await this.#existingStore(project);
    return store.updateTask(taskId, patch);
  }
  async moveTask(project, taskId, status, position) {
    const store = await this.#existingStore(project);
    return store.moveTask(taskId, status, position);
  }
  async deleteTask(project, taskId) {
    return (await this.#existingStore(project)).deleteTask(taskId);
  }
  async startTask(project, taskId) {
    return this.#applyWorkflow(project, taskId, "start");
  }
  async requestConfirmation(project, taskId, question) {
    return this.#applyWorkflow(project, taskId, "request_confirmation", {
      question
    });
  }
  async confirmTask(project, taskId, options = {}) {
    return this.#applyWorkflow(project, taskId, "confirm", {
      userConfirmed: options.userConfirmed,
      comment: options.comment
    });
  }
  async submitTask(project, taskId) {
    return this.#applyWorkflow(project, taskId, "submit");
  }
  async rejectTask(project, taskId, comment) {
    return this.#applyWorkflow(project, taskId, "reject", { comment });
  }
  async completeTask(project, taskId, options = {}) {
    return this.#applyWorkflow(project, taskId, "complete", {
      userConfirmed: options.userConfirmed
    });
  }
  async addComment(project, taskId, body) {
    return (await this.#existingStore(project)).addComment(taskId, body);
  }
  async deleteComment(project, taskId, commentId) {
    return (await this.#existingStore(project)).deleteComment(taskId, commentId);
  }
  async#applyWorkflow(project, taskId, action, context = {}) {
    const store = await this.#existingStore(project);
    return store.applyTransition(taskId, (status) => planTransition(status, action, context));
  }
  #store(directory) {
    return new BoardStore(directory, {
      now: this.#now,
      numberingFile: this.#numberingFile
    });
  }
  async#defaultEntry() {
    const configured = this.#defaultProject?.trim();
    if (configured)
      return this.projects.resolve(configured);
    return this.projects.defaultEntry();
  }
  async#projectInfo(resolved, board) {
    let updatedAt = null;
    try {
      updatedAt = (await stat5(resolved.store.filePath)).mtime.toISOString();
    } catch {
      updatedAt = null;
    }
    return projectInfoFromBoard(resolved.id, resolved.directory, resolved.store.filePath, board, resolved.exists, updatedAt);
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
  description: "Project id from list_projects, its name, or its registered folder path. Defaults to the server's project."
};
var TASK_ID_SCHEMA = {
  type: "string",
  description: "Task id from the board, e.g. 202612230001; older boards use TASK-1."
};
var CONFIRM_GATE_NOTE = "`confirm` is a gate for a human decision, never a done state: get_board, add_comment and update_task still work there, and only confirm_task with userConfirmed: true moves it back to todo.";
var INTENT_TOOLS_NOTE = "Statuses change only through start_task, request_confirmation, confirm_task, submit_task, reject_task and complete_task.";
function textArg(args, key, label = key) {
  const value = args[key];
  if (typeof value !== "string" || !value.trim()) {
    throw new BoardError("invalid", `${label} must be a non-empty string.`);
  }
  return value;
}
function optionalBoolean(value, label) {
  if (value === undefined || value === null)
    return;
  if (typeof value !== "boolean") {
    throw new BoardError("invalid", `${label} must be a boolean.`);
  }
  return value;
}
function requiredUserConfirmed(args) {
  const value = args.userConfirmed;
  if (value === undefined || value === null) {
    throw new BoardError("invalid", "complete_task requires `userConfirmed`: set it to true only after the user explicitly accepts the delivered task; never assume acceptance.");
  }
  if (typeof value !== "boolean") {
    throw new BoardError("invalid", "userConfirmed must be a boolean.");
  }
  if (!value) {
    throw new BoardError("invalid", "complete_task requires `userConfirmed: true` from the user's acceptance; never complete a task on your own.");
  }
  return true;
}
function requiredRejectComment(args) {
  const value = args.comment;
  if (typeof value !== "string" || !value.trim()) {
    throw new BoardError("invalid", "reject_task requires `comment`: explain why the delivered work was rejected and what needs changing; it is recorded as a task comment.");
  }
  return value;
}
function optionalText(args, key) {
  const value = args[key];
  if (value === undefined || value === null)
    return;
  if (typeof value !== "string") {
    throw new BoardError("invalid", `${key} must be a string.`);
  }
  return value.trim() || undefined;
}
function rejectStatusArgument(tool, args, hint) {
  if (args.status === undefined)
    return;
  throw new BoardError("invalid", `${tool} does not take \`status\`: ${hint}`);
}
function createTools(service) {
  return [
    {
      name: "list_projects",
      title: "List projects",
      description: "List the registered task board projects (each has a TaskBoard.md).",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true, openWorldHint: false },
      handler: async () => ({
        projects: await service.listProjects()
      })
    },
    {
      name: "get_board",
      title: "Read a board",
      description: "Read one project's board grouped into Awaiting Confirmation, To Do, In Progress and Awaiting Acceptance (待验收), including comments. Reading is always allowed.",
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
      title: "Register a project",
      description: "Register a folder as a project. Creates the folder and its TaskBoard.md when missing; registering an existing project is a no-op.",
      inputSchema: {
        type: "object",
        properties: {
          directory: {
            type: "string",
            description: "Absolute folder path that holds the project's TaskBoard.md."
          },
          name: {
            type: "string",
            description: "Board title, used when TaskBoard.md has to be created (defaults to the folder name)."
          }
        },
        required: ["directory"],
        additionalProperties: false
      },
      annotations: { destructiveHint: false, openWorldHint: false },
      handler: async (args) => service.addProject(textArg(args, "directory"), typeof args.name === "string" && args.name.trim() ? args.name : undefined)
    },
    {
      name: "create_task",
      title: "Create a task",
      description: `Add a task to a board. New tasks always land in To Do (\`todo\`); ${INTENT_TOOLS_NOTE}`,
      inputSchema: {
        type: "object",
        properties: {
          project: PROJECT_SCHEMA,
          title: { type: "string", description: "Short task title." },
          description: {
            type: "string",
            description: "Optional Markdown description."
          },
          priority: { type: "string", enum: [...PRIORITIES] }
        },
        required: ["title"],
        additionalProperties: false
      },
      annotations: { destructiveHint: false, openWorldHint: false },
      handler: async (args) => {
        rejectStatusArgument("create_task", args, "new tasks start in todo; use start_task or request_confirmation after creating it.");
        return service.createTask(readProjectReference(args.project), readNewTaskInput(args));
      }
    },
    {
      name: "update_task",
      title: "Update a task",
      description: `Edit a task's title, description or priority. Omitted fields stay unchanged. Status is not editable here. ${INTENT_TOOLS_NOTE} Field edits still work while a task waits in confirm or acceptance.`,
      inputSchema: {
        type: "object",
        properties: {
          project: PROJECT_SCHEMA,
          taskId: TASK_ID_SCHEMA,
          title: { type: "string" },
          description: { type: "string" },
          priority: { type: "string", enum: [...PRIORITIES] }
        },
        required: ["taskId"],
        additionalProperties: false
      },
      annotations: { destructiveHint: false, openWorldHint: false },
      handler: async (args) => {
        rejectStatusArgument("update_task", args, INTENT_TOOLS_NOTE);
        return service.updateTask(readProjectReference(args.project), textArg(args, "taskId"), readTaskPatch(args));
      }
    },
    {
      name: "delete_task",
      title: "Delete a task",
      description: `Delete a task and its comments, whatever its column. Managed screenshots are removed only when this was their last reference; screenshots still used elsewhere stay. Use only when the user explicitly asks to delete a task; this is distinct from complete_task, which deletes delivered work only after the user accepts it in acceptance. ${INTENT_TOOLS_NOTE}`,
      inputSchema: {
        type: "object",
        properties: {
          project: PROJECT_SCHEMA,
          taskId: TASK_ID_SCHEMA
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
      description: "Append a comment to a task. Allowed in any column, including confirm and acceptance.",
      inputSchema: {
        type: "object",
        properties: {
          project: PROJECT_SCHEMA,
          taskId: TASK_ID_SCHEMA,
          body: { type: "string", description: "Comment text (Markdown)." }
        },
        required: ["taskId", "body"],
        additionalProperties: false
      },
      annotations: { destructiveHint: false, openWorldHint: false },
      handler: async (args) => service.addComment(readProjectReference(args.project), textArg(args, "taskId"), textArg(args, "body"))
    },
    {
      name: "start_task",
      title: "Start a task",
      description: "Enter work on a task: todo -> in-progress (no-op when already in-progress). Rejects tasks in confirm (confirm_task first) and acceptance (delivered work; if the user rejects it, call reject_task with the required comment, otherwise wait for acceptance). " + INTENT_TOOLS_NOTE + " " + CONFIRM_GATE_NOTE,
      inputSchema: {
        type: "object",
        properties: {
          project: PROJECT_SCHEMA,
          taskId: TASK_ID_SCHEMA
        },
        required: ["taskId"],
        additionalProperties: false
      },
      annotations: {
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      },
      handler: async (args) => {
        if (args.userConfirmed !== undefined) {
          throw new BoardError("invalid", "start_task no longer takes `userConfirmed`: a task in confirm must first be moved to todo with confirm_task(userConfirmed: true, comment?), then start_task.");
        }
        return service.startTask(readProjectReference(args.project), textArg(args, "taskId"));
      }
    },
    {
      name: "request_confirmation",
      title: "Request a user decision",
      description: `Ask the user to decide: todo/in-progress -> confirm (a task already in confirm gets the new question as a comment). \`question\` is required and recorded as a comment: state the concrete question or options the user must answer. Use it only when blocked on a decision, never for finished work (use submit_task); rejects tasks in acceptance (use reject_task if the user rejects the delivered work). ${INTENT_TOOLS_NOTE}`,
      inputSchema: {
        type: "object",
        properties: {
          project: PROJECT_SCHEMA,
          taskId: TASK_ID_SCHEMA,
          question: {
            type: "string",
            description: "The concrete question or decision the user must answer; recorded as a task comment."
          }
        },
        required: ["taskId", "question"],
        additionalProperties: false
      },
      annotations: {
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      },
      handler: async (args) => service.requestConfirmation(readProjectReference(args.project), textArg(args, "taskId"), textArg(args, "question"))
    },
    {
      name: "confirm_task",
      title: "Confirm a task and move it to To Do",
      description: `Resolve a pending human decision: confirm -> todo. Set userConfirmed: true only after the user actually answered the pending question; the optional comment records their answer. start_task then enters work; submit_task delivers finished work. Rejected for tasks not in confirm (including acceptance). ${INTENT_TOOLS_NOTE}`,
      inputSchema: {
        type: "object",
        properties: {
          project: PROJECT_SCHEMA,
          taskId: TASK_ID_SCHEMA,
          userConfirmed: {
            type: "boolean",
            description: "True only when the user confirmed the pending question; required."
          },
          comment: {
            type: "string",
            description: "Optional confirmation answer or decision, recorded as a task comment."
          }
        },
        required: ["taskId", "userConfirmed"],
        additionalProperties: false
      },
      annotations: { destructiveHint: false, openWorldHint: false },
      handler: async (args) => service.confirmTask(readProjectReference(args.project), textArg(args, "taskId"), {
        userConfirmed: optionalBoolean(args.userConfirmed, "userConfirmed"),
        comment: optionalText(args, "comment")
      })
    },
    {
      name: "submit_task",
      title: "Submit delivered work",
      description: `Deliver finished work for acceptance: in-progress -> acceptance (待验收, Awaiting Acceptance); the task, its comments and screenshots are kept on the board. Calling it again in acceptance changes nothing. The optional \`summary\` is echoed in the result only and is never stored. Rejects todo (start it first) and confirm (confirm_task first). ${INTENT_TOOLS_NOTE}`,
      inputSchema: {
        type: "object",
        properties: {
          project: PROJECT_SCHEMA,
          taskId: TASK_ID_SCHEMA,
          summary: {
            type: "string",
            description: "Optional delivery summary, echoed back in the result only; never stored on the board."
          }
        },
        required: ["taskId"],
        additionalProperties: false
      },
      annotations: {
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      },
      handler: async (args) => {
        const task = await service.submitTask(readProjectReference(args.project), textArg(args, "taskId"));
        const summary = optionalText(args, "summary");
        return summary === undefined ? { deleted: false, task } : { deleted: false, task, summary };
      }
    },
    {
      name: "reject_task",
      title: "Reject delivered work",
      description: `Send delivered work back for fixes: acceptance (待验收) -> in-progress (进行中). \`comment\` is required and recorded as a task comment in the same write: explain why the delivered work was rejected and what needs changing. Use it when the user rejects the delivered work or asks to send it back; the task, its earlier comments and screenshots stay on the board. Rejects todo, confirm and in-progress tasks; after the fixes call submit_task again. ${INTENT_TOOLS_NOTE}`,
      inputSchema: {
        type: "object",
        properties: {
          project: PROJECT_SCHEMA,
          taskId: TASK_ID_SCHEMA,
          comment: {
            type: "string",
            description: "Required rejection comment: why the delivered work was rejected and what needs changing; recorded as a task comment."
          }
        },
        required: ["taskId", "comment"],
        additionalProperties: false
      },
      annotations: {
        destructiveHint: false,
        openWorldHint: false
      },
      handler: async (args) => service.rejectTask(readProjectReference(args.project), textArg(args, "taskId"), requiredRejectComment(args))
    },
    {
      name: "complete_task",
      title: "Complete an accepted task",
      description: `Finish a task the user has accepted in acceptance (待验收): deletes the task and its comments from the board and returns the removed task with \`deleted: true\`. Requires \`userConfirmed: true\` only after the user explicitly accepts the delivered work; never assume acceptance. If the user rejects the delivered work, call reject_task with the required comment instead. Rejects todo, confirm and in-progress, and rejects missing or false confirmation. Managed screenshots are removed only when this was their last reference. Use submit_task to deliver work for acceptance; delete_task is only when the user explicitly asks to delete a task. ${INTENT_TOOLS_NOTE}`,
      inputSchema: {
        type: "object",
        properties: {
          project: PROJECT_SCHEMA,
          taskId: TASK_ID_SCHEMA,
          userConfirmed: {
            type: "boolean",
            description: "True only after the user explicitly accepts the delivered task in acceptance; required. Never set it on your own."
          }
        },
        required: ["taskId", "userConfirmed"],
        additionalProperties: false
      },
      annotations: {
        destructiveHint: true,
        openWorldHint: false
      },
      handler: async (args) => {
        const task = await service.completeTask(readProjectReference(args.project), textArg(args, "taskId"), { userConfirmed: requiredUserConfirmed(args) });
        return { deleted: true, task };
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
          instructions: "Task boards live in TaskBoard.md files. Statuses: `confirm` (待确认, a gate for a human decision, never a done state), `todo` (待办), `in-progress` (进行中), and `acceptance` (待验收, delivered work waiting for the user's acceptance). You never set a status directly: express intent through the six intent tools start_task, request_confirmation, confirm_task, submit_task, reject_task and complete_task, and the server performs the transition. start_task: todo -> in-progress (no-op in-progress; rejects confirm and acceptance). request_confirmation: todo/in-progress -> confirm; `question` is required and recorded as a comment; use only when blocked on a decision; rejects acceptance. confirm_task: confirm -> todo, only with `userConfirmed: true` after the user answered; optional `comment` records the answer; rejects other columns. submit_task: in-progress -> acceptance (repeating it in acceptance is a no-op); keeps the task, comments and screenshots; rejects todo and confirm; `summary` is echoed only and never stored. reject_task: acceptance -> in-progress, with a required `comment` recording why the delivered work was rejected; rejects todo, confirm and in-progress; call submit_task again after fixes. complete_task: deletes an acceptance task only with `userConfirmed: true` after the user explicitly accepts the delivered work — never assume acceptance; returns `{deleted: true, task}`, removes the task and its comments, and removes managed screenshots only when this was their last reference; rejects todo, confirm and in-progress and rejects missing or false confirmation. A task in acceptance waits for the user: the user may accept it (complete_task) or reject it (reject_task with a comment; the web board's 打回 action requires the same comment); deliver work with submit_task, never with complete_task. delete_task is only for when the user explicitly asks to delete a task (any task), separate from acceptance completion. A task in confirm is NOT locked: get_board, add_comment and update_task still work there, and only confirm_task moves it out. Call list_projects, then create_task, update_task, add_comment, delete_task, start_task, request_confirmation, confirm_task, submit_task, reject_task or complete_task. Comments are append-only for you: the user removes them on the board. Pass `project` to work on another project."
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
  const protocol = new McpProtocol(createTools(options.service));
  return (message) => protocol.handle(message);
}
async function runMcpServer(options, io = { input: process.stdin, output: process.stdout }) {
  await options.service.migrateLegacyBoards();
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
import { readFile as readFile6 } from "node:fs/promises";
import { createServer } from "node:http";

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
  const handle = createMcpHandler({ service: options.service });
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

// src/server/picker.ts
import { spawn } from "node:child_process";
import { stat as stat6 } from "node:fs/promises";
import { homedir as homedir2 } from "node:os";
import { dirname as dirname3, resolve as resolve6 } from "node:path";
var activePick = null;
async function pickDirectory(options = {}) {
  if (activePick)
    return activePick;
  const run = runPlatformPicker(options).finally(() => {
    if (activePick === run)
      activePick = null;
  });
  activePick = run;
  return run;
}
async function runPlatformPicker(options) {
  const title = options.title?.trim() || "选择项目文件夹";
  const initialDir = await resolveInitialDirectory(options.initialDirectory);
  if (process.platform === "win32") {
    return pickOnWindows(title, initialDir);
  }
  if (process.platform === "darwin") {
    return pickOnMacOS(title, initialDir);
  }
  if (process.platform === "linux") {
    return pickOnLinux(title, initialDir);
  }
  throw new BoardError("invalid", `Unsupported platform for folder picker: ${process.platform}`);
}
async function resolveInitialDirectory(input) {
  const trimmed = input?.trim();
  if (!trimmed)
    return;
  const candidate = resolve6(trimmed);
  if (await isDirectory(candidate))
    return candidate;
  const parent = dirname3(candidate);
  if (parent !== candidate && await isDirectory(parent))
    return parent;
  return;
}
async function isDirectory(path) {
  try {
    return (await stat6(path)).isDirectory();
  } catch {
    return false;
  }
}
function buildWindowsPickerCSharp() {
  return `
using System;
using System.Runtime.InteropServices;

namespace TaskBoardPicker {
  [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")]
  internal class DialogCoclass {}

  [ComImport, Guid("D57C7288-D4AD-4768-BE02-9D969532D960"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  internal interface IFolderPickerDialog {
    [PreserveSig] int Show(IntPtr owner);
    void SlotFileTypes();
    void SlotFileTypeIndex();
    void SlotGetFileTypeIndex();
    void SlotAdvise();
    void SlotUnadvise();
    void SetOptions(uint flags);
    void GetOptions(out uint flags);
    void SetDefaultFolder(IShellFolderItem item);
    void SetFolder(IShellFolderItem item);
    void SlotGetFolder();
    void SlotGetCurrentSelection();
    void SlotSetFileName();
    void SlotGetFileName();
    void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string title);
    void SlotSetOkButtonLabel();
    void SlotSetFileNameLabel();
    void GetResult(out IShellFolderItem item);
  }

  [ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  internal interface IShellFolderItem {
    void SlotBindToHandler();
    void SlotGetParent();
    void GetDisplayName(uint sigdn, [MarshalAs(UnmanagedType.LPWStr)] out string name);
  }

  public static class NativePicker {
    private const uint FosPickFolders = 0x00000020;
    private const uint FosForceFileSystem = 0x00000040;
    private const uint FosPathMustExist = 0x00000800;
    private const uint SigdnFileSysPath = 0x80058000;
    private const int HrCancelled = unchecked((int)0x800704C7);

    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    private static extern IntPtr SetProcessDpiAwarenessContext(IntPtr value);

    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    private static extern int SHCreateItemFromParsingName(
      string path,
      IntPtr pbc,
      ref Guid riid,
      [MarshalAs(UnmanagedType.Interface)] out IShellFolderItem item
    );

    public static string ChooseFolder(string title, string initialDir) {
      try { SetProcessDpiAwarenessContext((IntPtr)(-4)); } catch {}
      var dlg = (IFolderPickerDialog)new DialogCoclass();
      uint opts;
      dlg.GetOptions(out opts);
      dlg.SetOptions(opts | FosPickFolders | FosForceFileSystem | FosPathMustExist);
      if (!string.IsNullOrEmpty(title)) dlg.SetTitle(title);
      if (!string.IsNullOrEmpty(initialDir)) {
        Guid iid = new Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE");
        IShellFolderItem initialItem;
        if (SHCreateItemFromParsingName(initialDir, IntPtr.Zero, ref iid, out initialItem) == 0 && initialItem != null) {
          dlg.SetFolder(initialItem);
        }
      }
      int hr = dlg.Show(GetForegroundWindow());
      if (hr == HrCancelled) return null;
      if (hr != 0) Marshal.ThrowExceptionForHR(hr);
      IShellFolderItem chosen;
      dlg.GetResult(out chosen);
      string path;
      chosen.GetDisplayName(SigdnFileSysPath, out path);
      return path;
    }
  }
}`;
}
async function pickOnWindows(title, initialDir) {
  const script = `
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$code = @'
${buildWindowsPickerCSharp()}
'@
Add-Type -TypeDefinition $code
$picked = [TaskBoardPicker.NativePicker]::ChooseFolder($env:TASKBOARD_PICKER_TITLE, $env:TASKBOARD_PICKER_DIR)
if ($null -ne $picked -and $picked.Length -gt 0) {
  [Console]::Out.Write($picked)
}
`;
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  const result = await spawnCommand("powershell.exe", ["-NoProfile", "-NonInteractive", "-STA", "-EncodedCommand", encoded], {
    windowsHide: true,
    env: {
      ...process.env,
      TASKBOARD_PICKER_TITLE: title,
      TASKBOARD_PICKER_DIR: initialDir ?? ""
    }
  });
  if (result.code !== 0) {
    throw new BoardError("io", result.stderr.trim() || `文件夹选择器退出异常 (${result.code})`);
  }
  const chosen = result.stdout.trim();
  return chosen ? resolve6(chosen) : null;
}
async function pickOnMacOS(title, initialDir) {
  const script = [
    "on run argv",
    "set promptText to item 1 of argv",
    "set startPath to item 2 of argv",
    'if startPath is not "" then',
    "set chosen to choose folder with prompt promptText default location (POSIX file startPath)",
    "else",
    "set chosen to choose folder with prompt promptText",
    "end if",
    "return POSIX path of chosen",
    "end run"
  ].join(`
`);
  const result = await spawnCommand("osascript", [
    "-e",
    script,
    "--",
    title,
    initialDir ?? ""
  ]);
  if (result.code !== 0) {
    if (result.stderr.includes("-128") || /user canceled/i.test(result.stderr)) {
      return null;
    }
    throw new BoardError("io", result.stderr.trim() || `osascript exited with code ${result.code}`);
  }
  const chosen = result.stdout.trim();
  return chosen ? resolve6(chosen) : null;
}
async function pickOnLinux(title, initialDir) {
  const zenityArgs = ["--file-selection", "--directory", "--title", title];
  if (initialDir) {
    zenityArgs.push(`--filename=${initialDir.endsWith("/") ? initialDir : `${initialDir}/`}`);
  }
  try {
    const zenity = await spawnCommand("zenity", zenityArgs);
    if (zenity.code === 1)
      return null;
    if (zenity.code !== 0) {
      throw new BoardError("io", zenity.stderr.trim() || `zenity exited with code ${zenity.code}`);
    }
    const chosen = zenity.stdout.trim();
    return chosen ? resolve6(chosen) : null;
  } catch (error) {
    if (error?.code !== "ENOENT")
      throw error;
  }
  try {
    const kdialog = await spawnCommand("kdialog", [
      "--getexistingdirectory",
      initialDir ?? homedir2(),
      "--title",
      title
    ]);
    if (kdialog.code === 1)
      return null;
    if (kdialog.code !== 0) {
      throw new BoardError("io", kdialog.stderr.trim() || `kdialog exited with code ${kdialog.code}`);
    }
    const chosen = kdialog.stdout.trim();
    return chosen ? resolve6(chosen) : null;
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw new BoardError("io", "未找到系统文件夹选择工具（zenity / kdialog），请手动输入路径。");
    }
    throw error;
  }
}
function spawnCommand(command, args, options = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: options.windowsHide,
      env: options.env
    });
    const stdout = [];
    const stderr = [];
    child.stdout.on("data", (chunk) => stdout.push(chunk));
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    child.once("error", rejectPromise);
    child.once("close", (code) => {
      resolvePromise({
        code: code ?? 1,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8")
      });
    });
  });
}

// src/server/app.ts
var SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-taskboard": "magpie-task-board",
  "content-security-policy": "default-src 'self' http://127.0.0.1:* http://localhost:* http://[::1]:*; script-src 'self' http://127.0.0.1:* http://localhost:* http://[::1]:*; style-src 'self' http://127.0.0.1:* http://localhost:* http://[::1]:*; img-src 'self' blob: data: https: http:; connect-src 'self' http://127.0.0.1:* http://localhost:* http://[::1]:*"
};
var SESSION_COOKIE = "tb_session";
var TOKEN_HEADER = "x-taskboard-token";
async function startBoardServer(options) {
  await migrateWorkspace({
    workspaceFile: options.workspaceFile,
    projectsFile: options.projectsFile
  });
  const picker = options.pickDirectory ?? pickDirectory;
  const assets = await loadAssets(options.version ?? "", options.token ?? "");
  const service = new TaskBoardService({
    projectsFile: options.projectsFile,
    projects: options.projects,
    defaultProject: options.defaultProject,
    numberingFile: options.numberingFile
  });
  await service.migrateLegacyBoards();
  let actualPort = 0;
  const mcpHttp = createMcpHttpHandler({ service });
  const loopbackHost = (host) => host === `127.0.0.1:${actualPort}` || host === `localhost:${actualPort}` || host === `[::1]:${actualPort}`;
  const guard = (request, url) => {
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
    if (options.token && url.pathname.startsWith("/api/") && !isAuthorized(request, options.token)) {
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
      const response = url.pathname.startsWith("/api/") ? await handleApi(request, url, service, picker) : serveAsset(request, url, assets);
      if (options.token && (url.pathname === "/" || url.pathname === "/index.html")) {
        response.headers.append("set-cookie", `${SESSION_COOKIE}=${options.token}; HttpOnly; SameSite=Strict; Path=/api`);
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
    const response = errorResponse2(error);
    outgoing.statusCode = response.status;
    for (const [key, value] of response.headers)
      outgoing.setHeader(key, value);
    outgoing.end(Buffer.from(await response.arrayBuffer()));
  }
}
async function readBody(incoming) {
  if (incoming.method === "GET" || incoming.method === "HEAD")
    return new Uint8Array;
  const isAttachment = (incoming.url ?? "").startsWith("/api/projects/assets");
  const maxBytes = isAttachment ? CLIPBOARD_REQUEST_LIMIT : 4 * 1024 * 1024;
  const chunks = [];
  let total = 0;
  for await (const chunk of incoming) {
    total += chunk.length;
    if (total > maxBytes) {
      throw new BoardError("invalid", "Request body is too large.");
    }
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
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
    let body = await readFile6(new URL(`./public/${file}`, import.meta.url), "utf8");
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
      body: await readFile6(new URL(`./public/${file}`, import.meta.url)),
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
async function handleApi(request, url, service, picker) {
  let segments;
  try {
    segments = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  } catch {
    throw new BoardError("invalid", "Malformed URL.");
  }
  const project = url.searchParams.get("project")?.trim() || undefined;
  const method = request.method;
  if (segments[1] === "health" && segments.length === 2 && method === "GET") {
    return json({ ok: true });
  }
  if (segments[1] === "projects") {
    if (segments.length === 2 && method === "GET") {
      return json({ projects: await service.listProjects() });
    }
    if (segments[2] === "image" && segments.length === 3) {
      if (method !== "GET")
        return methodNotAllowed();
      const path = url.searchParams.get("path") ?? "";
      return imageResponse(await service.readProjectImage(project, path));
    }
    if (segments[2] === "assets" && segments.length === 3) {
      if (method !== "POST")
        return methodNotAllowed();
      return await storeClipboardAssets(request, project, service);
    }
    if (segments[2] === "add" && segments.length === 3 && method === "POST") {
      const body = await readJsonBody(request);
      const directory = typeof body.directory === "string" ? body.directory.trim() : "";
      if (!directory) {
        throw new BoardError("invalid", "Project folder is required.");
      }
      const name = typeof body.name === "string" && body.name.trim() ? body.name : undefined;
      return json({ project: await service.addProject(directory, name) }, 201);
    }
    if (segments[2] === "remove" && segments.length === 3 && method === "POST") {
      const body = await readJsonBody(request);
      const reference = typeof body.project === "string" ? body.project.trim() : "";
      if (!reference) {
        throw new BoardError("invalid", "project is required.");
      }
      await service.removeProject(reference);
      return json({ removed: true });
    }
    if (segments[2] === "pick-directory" && segments.length === 3 && method === "POST") {
      const body = await readJsonBody(request);
      const initialDirectory = typeof body.directory === "string" && body.directory.trim() ? body.directory.trim() : undefined;
      const directory = await picker({
        initialDirectory,
        title: "选择项目文件夹"
      });
      return json({ directory, cancelled: directory === null });
    }
    return methodNotAllowed();
  }
  if (segments[1] === "board" && segments.length === 2 && method === "GET") {
    if (url.searchParams.get("all") === "1") {
      return json(await service.getAllTasksBoard());
    }
    return json(await service.getBoard(project));
  }
  if (segments[1] === "tasks") {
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
    if (taskId && segments[3] === "reject" && segments.length === 4 && method === "POST") {
      const body = await readJsonBody(request);
      const comment = typeof body.comment === "string" ? body.comment : "";
      return json(await service.rejectTask(project, taskId, comment));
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
async function storeClipboardAssets(request, project, service) {
  const type = (request.headers.get("content-type") ?? "").toLowerCase();
  if (!type.startsWith("multipart/form-data")) {
    throw new BoardError("invalid", "Content-Type must be multipart/form-data.");
  }
  let form;
  try {
    form = await request.formData();
  } catch {
    throw new BoardError("invalid", "附件请求格式无效。");
  }
  const surfaceValue = form.get("surface");
  if (surfaceValue !== null && !isClipboardAssetSurface(surfaceValue)) {
    throw new BoardError("invalid", "Unknown attachment surface.");
  }
  const surface = isClipboardAssetSurface(surfaceValue) ? surfaceValue : "description";
  const files = form.getAll("file").filter((entry) => entry instanceof File && entry.size > 0);
  if (files.length === 0) {
    throw new BoardError("invalid", "没有可保存的截图。");
  }
  if (files.length > CLIPBOARD_MAX_FILES) {
    throw new BoardError("invalid", `一次最多保存 ${CLIPBOARD_MAX_FILES} 张截图。`);
  }
  let total = 0;
  const inputs = [];
  for (const file of files) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.byteLength > CLIPBOARD_IMAGE_LIMIT) {
      throw new BoardError("invalid", "单张截图不能超过 10 MB。");
    }
    total += bytes.byteLength;
    if (total > CLIPBOARD_TOTAL_LIMIT) {
      throw new BoardError("invalid", "截图总大小不能超过 20 MB。");
    }
    inputs.push({ bytes });
  }
  const assets = await service.saveClipboardAssets(project, surface, inputs);
  return json({ assets }, 201);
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
function imageResponse(image) {
  return new Response(image.bytes, {
    headers: {
      "content-type": image.type,
      "content-length": String(image.bytes.byteLength),
      "cache-control": "no-store",
      "content-disposition": "inline",
      ...SECURITY_HEADERS,
      "content-security-policy": image.svg ? "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox" : "default-src 'none'; sandbox"
    }
  });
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
    const status = error.code === "not_found" ? 404 : error.code === "already_exists" ? 409 : error.code === "locked" ? 423 : error.code === "exhausted" ? 429 : error.code === "io" ? 500 : 400;
    return json({ error: error.message, code: error.code }, status);
  }
  console.error("[taskboard] API request failed", error);
  return json({ error: "Internal server error." }, 500);
}

// src/cli.ts
var HELP = `magpie-task-board ${package_default.version}

Markdown task boards, one TaskBoard.md per project folder, with a web UI and an MCP server.

Usage:
  taskboard serve [project-dir] [--port 8787] [--host 127.0.0.1] [--project <id>] [--projects-file <file>] [--open]
  taskboard mcp [project-dir] [--project <id>] [--projects-file <file>]
  taskboard init [dir] [--title "Board title"] [--projects-file <file>]
  taskboard list [project-dir] [--projects-file <file>] [--json]
  taskboard add-project <dir> [--name <name>] [--projects-file <file>]
  taskboard remove-project <project> [--projects-file <file>]

A project is a folder registered in projects.json; each keeps its board in TaskBoard.md.
Without --projects-file, serve/mcp/list use the given folder (default: current directory)
as a single in-memory project.

Environment:
  TASKBOARD_PROJECTS_FILE   Registry file used when --projects-file is absent
  TASKBOARD_PROJECT         Default project id when a call omits one
  TASKBOARD_NUMBERING_FILE  Task-id counter shared by every project of this user
                            (default: ~/.config/magpie/magpie-task-board/numbering.json)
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
  if (value === true)
    throw new Error(`--${name} needs a value.`);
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
function projectsFileFlag(args) {
  const value = stringFlag(args.flags, "projects-file") ?? process.env.TASKBOARD_PROJECTS_FILE;
  return value ? resolve7(value) : undefined;
}
function defaultProjectFlag(args) {
  return stringFlag(args.flags, "project") ?? process.env.TASKBOARD_PROJECT;
}
function projectDir(args, fallback = process.cwd()) {
  return resolve7(args.positional[0] ?? fallback);
}
function serviceFor(args) {
  const projectsFile = projectsFileFlag(args);
  if (projectsFile) {
    return new TaskBoardService({
      projectsFile,
      defaultProject: defaultProjectFlag(args)
    });
  }
  return new TaskBoardService({
    projects: [{ directory: projectDir(args) }],
    defaultProject: defaultProjectFlag(args)
  });
}
function registryService(args) {
  const projectsFile = projectsFileFlag(args);
  if (!projectsFile) {
    throw new Error("Use --projects-file <file> (or TASKBOARD_PROJECTS_FILE) to choose the project registry.");
  }
  return new TaskBoardService({
    projectsFile,
    defaultProject: defaultProjectFlag(args)
  });
}
async function serve(args) {
  const projectsFile = projectsFileFlag(args);
  const directory = projectDir(args);
  const instance = await startBoardServer({
    projectsFile,
    projects: projectsFile ? undefined : [{ directory }],
    port: numberFlag(args.flags, "port", 8787),
    hostname: stringFlag(args.flags, "host") ?? "127.0.0.1",
    version: package_default.version,
    defaultProject: defaultProjectFlag(args)
  });
  console.log(`Task board: ${instance.url}`);
  console.log(`Projects:   ${projectsFile ?? directory}`);
  console.log("Press Ctrl+C to stop.");
  if (args.flags.open === true)
    openBrowser(instance.url);
}
function openBrowser(url) {
  const platform = process.platform;
  const [command, ...args] = platform === "win32" ? ["cmd", "/c", "start", "", url] : platform === "darwin" ? ["open", url] : ["xdg-open", url];
  try {
    const child = spawn2(command, args, { detached: true, stdio: "ignore" });
    child.unref();
  } catch {
    console.error(`Could not open a browser. Open ${url} manually.`);
  }
}
async function mcp(args) {
  await runMcpServer({ service: serviceFor(args) });
}
async function init(args) {
  const directory = projectDir(args);
  const title = stringFlag(args.flags, "title");
  const store = new BoardStore(directory);
  const existed = await store.exists();
  const board = await store.init(title);
  console.log(`${existed ? "Board ready" : "Created board"}: ${store.filePath}`);
  console.log(`Project: ${board.title}`);
  if (projectsFileFlag(args)) {
    const project = await registryService(args).addProject(directory, title);
    console.log(`Registered project: ${project.id}`);
  }
}
async function list(args) {
  const projectsFile = projectsFileFlag(args);
  const directory = projectsFile ? null : projectDir(args);
  const projects = directory && !await new BoardStore(directory).exists() ? [] : await serviceFor(args).listProjects();
  if (args.flags.json === true) {
    console.log(JSON.stringify({ projects }, null, 2));
    return;
  }
  if (projects.length === 0) {
    console.log(projectsFile ? `No projects registered in ${projectsFile}` : `No TaskBoard.md in ${directory}`);
    return;
  }
  for (const project of projects) {
    const counts = project.counts;
    console.log(`${project.id.padEnd(28)} ${project.name}  ` + `[${counts.confirm}/${counts.todo}/${counts["in-progress"]}/${counts.acceptance}]`);
  }
}
async function addProject(args) {
  const directory = args.positional[0];
  if (!directory) {
    throw new Error("Usage: taskboard add-project <dir> [--name <name>] [--projects-file <file>]");
  }
  const name = stringFlag(args.flags, "name");
  const project = await registryService(args).addProject(resolve7(directory), name);
  console.log(JSON.stringify(project, null, 2));
}
async function removeProject(args) {
  const reference = args.positional[0];
  if (!reference) {
    throw new Error("Usage: taskboard remove-project <project> [--projects-file <file>]");
  }
  await registryService(args).removeProject(reference);
  console.log(`Unregistered ${reference}. Its TaskBoard.md was left in place.`);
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
    case "add-project":
      await addProject(args);
      break;
    case "remove-project":
      await removeProject(args);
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
