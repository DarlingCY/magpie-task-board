import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { BoardError } from "./types.ts";

/** Largest project image the board serves to the page. */
export const PROJECT_IMAGE_LIMIT = 20 * 1024 * 1024;

const MAX_PATH_LENGTH = 2048;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;
const PROTOCOL = /^[a-z][a-z0-9+.-]*:/i;
const DRIVE = /^[a-z]:/i;

export interface ProjectImage {
  bytes: Uint8Array;
  /** Sniffed content type; never taken from the file extension. */
  type: string;
  /** SVG is served with a restrictive CSP because it is an active document. */
  svg: boolean;
}

export type ImageKind = Pick<ProjectImage, "type" | "svg">;

/**
 * Validates a board-relative image path and returns its forward-slash form.
 * Rejects absolute paths, drive letters, protocols, control characters and
 * `.`/`..` segments, including their percent-encoded spellings.
 */
export function normalizeProjectImagePath(raw: string): string {
  const value = String(raw ?? "").trim();
  if (!value) throw new BoardError("invalid", "图片路径不能为空。");
  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    throw new BoardError("invalid", "图片路径编码无效。");
  }
  if (decoded.length > MAX_PATH_LENGTH) throw new BoardError("invalid", "图片路径过长。");
  if (CONTROL_CHARACTERS.test(decoded)) throw new BoardError("invalid", "图片路径包含非法字符。");
  if (
    decoded.startsWith("/") ||
    decoded.startsWith("\\") ||
    DRIVE.test(decoded) ||
    PROTOCOL.test(decoded)
  ) {
    throw new BoardError("invalid", "图片路径必须是项目内的相对路径。");
  }
  const segments = decoded.split(/[\\/]+/).filter(Boolean);
  if (segments.length === 0) throw new BoardError("invalid", "图片路径不能为空。");
  for (const segment of segments) {
    if (segment === "." || segment === "..") {
      throw new BoardError("invalid", "图片路径不能包含 . 或 .. 目录。");
    }
    if (segment.includes(":")) throw new BoardError("invalid", "图片路径包含非法字符。");
  }
  return segments.join("/");
}

/** Reads an image below the project folder, rejecting escapes and non-images. */
export async function readProjectImageFile(
  directory: string,
  rawPath: string,
): Promise<ProjectImage> {
  const relativePath = normalizeProjectImagePath(rawPath);
  let root: string;
  try {
    root = await realpath(directory);
  } catch {
    throw new BoardError("not_found", "项目目录不存在。");
  }
  const candidate = resolve(root, relativePath);
  let real: string;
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
  if (!info.isFile()) throw new BoardError("not_found", "图片不存在。");
  if (info.size > PROJECT_IMAGE_LIMIT) throw new BoardError("invalid", "图片文件超过 20 MB。");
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

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** Detects the image type from its bytes, not its name or declared type. */
export function sniffImage(bytes: Uint8Array): ImageKind | null {
  if (startsWith(bytes, PNG_SIGNATURE)) {
    return { type: "image/png", svg: false };
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { type: "image/jpeg", svg: false };
  }
  if (ascii(bytes, 0, 6) === "GIF87a" || ascii(bytes, 0, 6) === "GIF89a") {
    return { type: "image/gif", svg: false };
  }
  if (
    ascii(bytes, 0, 4) === "RIFF" &&
    ascii(bytes, 8, 4) === "WEBP"
  ) {
    return { type: "image/webp", svg: false };
  }
  if (looksLikeSvg(bytes)) return { type: "image/svg+xml", svg: true };
  return null;
}

function looksLikeSvg(bytes: Uint8Array): boolean {
  const head = new TextDecoder("utf-8", { fatal: false }).decode(
    bytes.subarray(0, 4096),
  );
  let rest = head.replace(/^\uFEFF/, "").trimStart();
  for (;;) {
    if (rest.startsWith("<?xml")) {
      const end = rest.indexOf("?>");
      if (end === -1) return false;
      rest = rest.slice(end + 2).trimStart();
      continue;
    }
    if (rest.startsWith("<!--")) {
      const end = rest.indexOf("-->");
      if (end === -1) return false;
      rest = rest.slice(end + 3).trimStart();
      continue;
    }
    if (/^<!DOCTYPE\b/i.test(rest)) {
      const end = rest.indexOf(">");
      if (end === -1) return false;
      rest = rest.slice(end + 1).trimStart();
      continue;
    }
    return /^<svg(?:\s|>|\/)/i.test(rest);
  }
}

function ascii(bytes: Uint8Array, start: number, length: number): string {
  if (bytes.length < start + length) return "";
  let text = "";
  for (let index = start; index < start + length; index += 1) {
    text += String.fromCharCode(bytes[index] ?? 0);
  }
  return text;
}

function startsWith(bytes: Uint8Array, signature: number[]): boolean {
  if (bytes.length < signature.length) return false;
  return signature.every((byte, index) => bytes[index] === byte);
}
