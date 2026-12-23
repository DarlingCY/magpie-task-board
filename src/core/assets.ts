import { createHash } from "node:crypto";
import {
  link,
  lstat,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import type { Stats } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { sniffImage } from "./images.ts";
import { isRecord } from "./json.ts";
import { BOARD_LOCK_NAME, withLock } from "./lock.ts";
import { BoardError } from "./types.ts";

/** Folder below the project root that holds pasted screenshots. */
export const CLIPBOARD_ASSET_DIR = ".taskboard/assets";
/** Generation record reused by later cleanup passes. */
export const CLIPBOARD_ASSET_MANIFEST = `${CLIPBOARD_ASSET_DIR}/manifest.json`;
/** Draft-only reference prefix; never written to TaskBoard.md. */
export const PENDING_ASSET_PREFIX = `${CLIPBOARD_ASSET_DIR}/pending-`;

/** Largest accepted single screenshot. */
export const CLIPBOARD_IMAGE_LIMIT = 10 * 1024 * 1024;
/** Largest accepted batch of screenshots in one save. */
export const CLIPBOARD_TOTAL_LIMIT = 20 * 1024 * 1024;
/** Most screenshots accepted in one save. */
export const CLIPBOARD_MAX_FILES = 8;
/** HTTP cap for the dedicated multipart attachment channel. */
export const CLIPBOARD_REQUEST_LIMIT = 24 * 1024 * 1024;

const MANIFEST_VERSION = 1;
const MANIFEST_FILE = "manifest.json";
/** Names this module generates; the manifest may never claim anything else. */
const MANAGED_NAME =
  /^screenshot-[A-Za-z0-9-]+-[0-9a-f]{16}(?:-\d+)?\.(?:png|jpg|gif|webp)$/;
const EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

export type ClipboardAssetSurface = "description" | "comment";

export interface ClipboardAssetInput {
  bytes: Uint8Array;
}

export interface SavedClipboardAsset {
  path: string;
  createdAt: string;
  sha256: string;
  bytes: number;
  type: string;
}

/** One managed screenshot as recorded in the project's generation manifest. */
export interface ClipboardAssetRecord extends SavedClipboardAsset {
  source: string;
}

export interface SaveClipboardAssetsOptions {
  surface: ClipboardAssetSurface;
  now?: () => string;
}

export function isClipboardAssetSurface(
  value: unknown,
): value is ClipboardAssetSurface {
  return value === "description" || value === "comment";
}

/** Reads the manifest a cleanup pass may act on, ignoring unmanaged names. */
export async function readClipboardAssetManifest(
  directory: string,
): Promise<ClipboardAssetRecord[]> {
  let root: string;
  try {
    root = await realpath(directory);
  } catch {
    throw new BoardError("not_found", "项目目录不存在。");
  }
  return readManifest(join(root, ".taskboard", "assets", MANIFEST_FILE));
}

/**
 * Rejects draft-only references. They exist only in the page while a paste is
 * pending; persisting one would leave a broken Markdown image link.
 */
export function assertNoPendingAssetRefs(text: string): void {
  if (/!\[[^\]]*\]\([^)]*\.taskboard[\\/]assets[\\/]pending-[^)]*\)/i.test(text)) {
    throw new BoardError(
      "invalid",
      "截图尚未写入项目，请重新保存后再试。",
    );
  }
}

/**
 * Writes the still-referenced pasted screenshots into the project's managed
 * asset folder and records them in the generation manifest. Files are
 * content-addressed, never overwrite an existing file, and are removed again
 * when the manifest cannot be written.
 */
export async function saveClipboardAssets(
  directory: string,
  inputs: readonly ClipboardAssetInput[],
  options: SaveClipboardAssetsOptions,
): Promise<SavedClipboardAsset[]> {
  if (inputs.length === 0) {
    throw new BoardError("invalid", "没有可保存的截图。");
  }
  if (inputs.length > CLIPBOARD_MAX_FILES) {
    throw new BoardError(
      "invalid",
      `一次最多保存 ${CLIPBOARD_MAX_FILES} 张截图。`,
    );
  }

  let root: string;
  try {
    root = await realpath(directory);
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
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
  });

  const now = options.now ?? (() => new Date().toISOString());
  const source = `clipboard-${options.surface}`;

  return withLock(
    join(root, BOARD_LOCK_NAME),
    async () => {
      const { assetsDir, manifestPath } = await ensureManagedDirectory(root);
      const entries = await readManifest(manifestPath);
      const bySha = new Map<string, ClipboardAssetRecord>();
      for (const entry of entries) {
        if (entry.sha256 && !bySha.has(entry.sha256)) bySha.set(entry.sha256, entry);
      }

      const created: string[] = [];
      const saved: SavedClipboardAsset[] = [];
      try {
        for (const item of prepared) {
          const reusable = bySha.get(item.sha256);
          if (reusable) {
            const file = join(root, reusable.path);
            const info = await lstatOrNull(file);
            if (
              info?.isFile() &&
              !info.isSymbolicLink() &&
              info.size === item.bytes.byteLength &&
              (await fileSha256(file)) === item.sha256
            ) {
              saved.push({
                path: reusable.path,
                createdAt: reusable.createdAt,
                sha256: reusable.sha256,
                bytes: reusable.bytes,
                type: reusable.type,
              });
              continue;
            }
            // The recorded file is gone or was replaced by hand: forget the
            // stale record instead of claiming the replacement.
            const index = entries.indexOf(reusable);
            if (index >= 0) entries.splice(index, 1);
            bySha.delete(reusable.sha256);
          }

          const createdAt = now();
          const base = `screenshot-${stampFor(createdAt)}-${item.sha256.slice(0, 16)}`;
          const path = await writeAssetFile(
            assetsDir,
            entries,
            base,
            item.extension,
            item.bytes,
          );
          created.push(path);
          const entry: ClipboardAssetRecord = {
            path,
            createdAt,
            sha256: item.sha256,
            bytes: item.bytes.byteLength,
            type: item.type,
            source,
          };
          entries.push(entry);
          bySha.set(item.sha256, entry);
          saved.push({
            path: entry.path,
            createdAt: entry.createdAt,
            sha256: entry.sha256,
            bytes: entry.bytes,
            type: entry.type,
          });
        }

        await writeManifest(manifestPath, entries);
        return saved;
      } catch (error) {
        await Promise.all(
          created.map((path) => rm(join(root, path), { force: true }).catch(() => {})),
        );
        throw error;
      }
    },
    { what: "attachment", timeoutMs: 15_000 },
  );
}

async function ensureManagedDirectory(
  root: string,
): Promise<{ assetsDir: string; manifestPath: string }> {
  const taskboardDir = join(root, ".taskboard");
  const assetsDir = join(taskboardDir, "assets");
  const manifestPath = join(assetsDir, MANIFEST_FILE);

  await rejectLinkedDirectory(taskboardDir, "附件目录");
  await ensureDirectory(taskboardDir, "附件目录");
  await rejectLinkedDirectory(taskboardDir, "附件目录");
  await ensureDirectory(assetsDir, "附件目录");
  await rejectLinkedDirectory(assetsDir, "附件目录");

  let realAssets: string;
  try {
    realAssets = await realpath(assetsDir);
  } catch (error) {
    throw new BoardError("io", `无法读取附件目录：${errorMessage(error)}`);
  }
  const inside = relative(root, realAssets);
  if (!inside || isAbsolute(inside) || inside.split(/[\\/]/).includes("..")) {
    throw new BoardError("invalid", "附件目录超出项目目录。");
  }

  const manifestInfo = await lstatOrNull(manifestPath);
  if (manifestInfo?.isSymbolicLink()) {
    throw new BoardError("invalid", "附件记录不能是符号链接。");
  }
  return { assetsDir, manifestPath };
}

async function ensureDirectory(path: string, label: string): Promise<void> {
  try {
    await mkdir(path, { recursive: true });
  } catch (error) {
    throw new BoardError("io", `无法创建${label}：${errorMessage(error)}`);
  }
}

async function rejectLinkedDirectory(path: string, label: string): Promise<void> {
  const info = await lstatOrNull(path);
  if (info?.isSymbolicLink()) {
    throw new BoardError("invalid", `${label}不能是符号链接。`);
  }
}

/**
 * Creates a content-addressed file next to the manifest without replacing
 * anything that is already on disk. Manual files that happen to share a name
 * are left untouched and a suffixed name is used instead.
 */
async function writeAssetFile(
  assetsDir: string,
  entries: readonly ClipboardAssetRecord[],
  base: string,
  extension: string,
  bytes: Uint8Array,
): Promise<string> {
  const recorded = new Set(entries.map((entry) => entry.path));
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const fileName = attempt === 0 ? `${base}.${extension}` : `${base}-${attempt}.${extension}`;
    const path = `${CLIPBOARD_ASSET_DIR}/${fileName}`;
    if (recorded.has(path)) continue;
    const target = join(assetsDir, fileName);
    const existing = await lstatOrNull(target);
    if (existing) continue;

    const temp = join(
      assetsDir,
      `.${fileName}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`,
    );
    try {
      await writeFile(temp, bytes, { flag: "wx" });
      await link(temp, target);
      return path;
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code === "EEXIST") continue;
      throw new BoardError("io", `无法写入截图：${errorMessage(error)}`);
    } finally {
      await rm(temp, { force: true }).catch(() => {});
    }
  }
  throw new BoardError("io", "无法生成不冲突的截图文件名。");
}

async function readManifest(
  manifestPath: string,
): Promise<ClipboardAssetRecord[]> {
  let text: string;
  try {
    text = await readFile(manifestPath, "utf8");
  } catch (error) {
    if (isMissing(error)) return [];
    throw new BoardError("io", `无法读取附件记录：${errorMessage(error)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // A corrupt record must never let cleanup delete files it cannot verify.
    return [];
  }
  if (!isRecord(parsed) || parsed.version !== MANIFEST_VERSION) return [];
  if (!Array.isArray(parsed.assets)) return [];
  const entries: ClipboardAssetRecord[] = [];
  for (const item of parsed.assets) {
    if (!isRecord(item)) continue;
    if (typeof item.path !== "string") continue;
    const path = item.path.trim().replace(/\\/g, "/");
    if (
      !path.startsWith(`${CLIPBOARD_ASSET_DIR}/`) ||
      path.includes("/../") ||
      path.includes("\u0000")
    ) {
      continue;
    }
    const name = path.slice(CLIPBOARD_ASSET_DIR.length + 1);
    if (!name || !MANAGED_NAME.test(name)) continue;
    entries.push({
      path,
      createdAt: typeof item.createdAt === "string" ? item.createdAt : "",
      sha256: typeof item.sha256 === "string" ? item.sha256 : "",
      bytes:
        typeof item.bytes === "number" && Number.isFinite(item.bytes)
          ? item.bytes
          : 0,
      type: typeof item.type === "string" ? item.type : "",
      source: typeof item.source === "string" ? item.source : "clipboard",
    });
  }
  return entries;
}

async function writeManifest(
  manifestPath: string,
  entries: readonly ClipboardAssetRecord[],
): Promise<void> {
  const content = `${JSON.stringify(
    { version: MANIFEST_VERSION, assets: entries },
    null,
    2,
  )}\n`;
  const temp = `${manifestPath}.${process.pid}.${Date.now()}.${Math.random()
    .toString(36)
    .slice(2)}.tmp`;
  try {
    await writeFile(temp, content, "utf8");
    await rename(temp, manifestPath);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    throw new BoardError("io", `无法写入附件记录：${errorMessage(error)}`);
  }
}

async function fileSha256(path: string): Promise<string> {
  const bytes = await readFile(path);
  return createHash("sha256").update(bytes).digest("hex");
}

function stampFor(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "unknown";
  const pad = (value: number) => String(value).padStart(2, "0");
  return [
    date.getUTCFullYear(),
    pad(date.getUTCMonth() + 1),
    pad(date.getUTCDate()),
    "-",
    pad(date.getUTCHours()),
    pad(date.getUTCMinutes()),
    pad(date.getUTCSeconds()),
  ].join("");
}

async function lstatOrNull(path: string): Promise<Stats | null> {
  try {
    return await lstat(path);
  } catch (error) {
    if (isMissing(error)) return null;
    throw new BoardError("io", `无法检查附件路径：${errorMessage(error)}`);
  }
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
