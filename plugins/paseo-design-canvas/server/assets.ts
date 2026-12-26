import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { ASSETS_DIR } from "../shared/design";
import { resolveInsideForCreate } from "./paths";
import { noteOwnWrite } from "./own-writes";

export const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;
export const MAX_IMAGE_DIMENSION = 8192;
export const MAX_IMAGE_PIXELS = 33_554_432; // 32 MP

/** Raster-only allowlist (SVG intentionally excluded to eliminate active XML/script XSS surfaces). */
const ALLOWED_MIME: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
};

export interface ImageDimensions {
  width: number;
  height: number;
}

function parsePngDimensions(buf: Buffer): ImageDimensions | null {
  if (buf.length < 24) return null;
  if (
    buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47 ||
    buf[4] !== 0x0d || buf[5] !== 0x0a || buf[6] !== 0x1a || buf[7] !== 0x0a
  ) return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function parseGifDimensions(buf: Buffer): ImageDimensions | null {
  if (buf.length < 10) return null;
  const header = buf.toString("ascii", 0, 6);
  if (header !== "GIF87a" && header !== "GIF89a") return null;
  return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
}

function parseJpegDimensions(buf: Buffer): ImageDimensions | null {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 4 < buf.length) {
    if (buf[offset] !== 0xff) {
      offset++;
      continue;
    }
    while (offset < buf.length && buf[offset] === 0xff) offset++;
    if (offset >= buf.length) break;
    const marker = buf[offset++]!;
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > buf.length) break;
    const length = buf.readUInt16BE(offset);
    if (length < 2 || offset + length > buf.length) break;
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof && offset + 7 <= buf.length) {
      return { height: buf.readUInt16BE(offset + 3), width: buf.readUInt16BE(offset + 5) };
    }
    offset += length;
  }
  return null;
}

function parseWebpDimensions(buf: Buffer): ImageDimensions | null {
  if (buf.length < 30) return null;
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WEBP") return null;
  const chunk = buf.toString("ascii", 12, 16);
  if (chunk === "VP8X" && buf.length >= 30) {
    const width = 1 + (buf[24]! | (buf[25]! << 8) | (buf[26]! << 16));
    const height = 1 + (buf[27]! | (buf[28]! << 8) | (buf[29]! << 16));
    return { width, height };
  }
  if (chunk === "VP8 " && buf.length >= 30) {
    return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
  }
  if (chunk === "VP8L" && buf.length >= 25) {
    const bits = buf.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  return null;
}

function assertDimensions(dims: ImageDimensions | null, mime: string): void {
  if (!dims || dims.width <= 0 || dims.height <= 0) {
    throw new Error(`Invalid or corrupted ${mime} image data`);
  }
  if (dims.width > MAX_IMAGE_DIMENSION || dims.height > MAX_IMAGE_DIMENSION) {
    throw new Error(`Image dimensions (${dims.width}×${dims.height}) exceed ${MAX_IMAGE_DIMENSION}px limit`);
  }
  if (dims.width * dims.height > MAX_IMAGE_PIXELS) {
    throw new Error(`Image pixel count (${dims.width}×${dims.height}) exceeds 32MP safety limit`);
  }
}

export function parseImageDimensions(ext: string, data: Buffer): ImageDimensions | null {
  switch (ext.toLowerCase()) {
    case ".png":
      return parsePngDimensions(data);
    case ".jpg":
    case ".jpeg":
      return parseJpegDimensions(data);
    case ".gif":
      return parseGifDimensions(data);
    case ".webp":
      return parseWebpDimensions(data);
    default:
      return null;
  }
}

function hasValidPngStructure(buf: Buffer): boolean {
  if (buf.length < 33) return false;
  if (buf.toString("ascii", 12, 16) !== "IHDR") return false;
  let offset = 8;
  let sawIhdr = false;
  let sawIdat = false;
  let sawIend = false;
  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString("ascii", offset + 4, offset + 8);
    const next = offset + 12 + length;
    if (next > buf.length) return false;
    if (type === "IHDR") sawIhdr = length === 13;
    else if (type === "IDAT") sawIdat = true;
    else if (type === "IEND") {
      sawIend = length === 0;
      break;
    }
    offset = next;
  }
  return sawIhdr && sawIdat && sawIend;
}

function hasValidJpegStructure(buf: Buffer): boolean {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return false;
  for (let i = buf.length - 2; i >= 2; i--) {
    if (buf[i] === 0xff && buf[i + 1] === 0xd9) return true;
  }
  return false;
}

function hasValidGifStructure(buf: Buffer): boolean {
  return buf.length >= 14 && buf[buf.length - 1] === 0x3b;
}

function hasValidWebpStructure(buf: Buffer): boolean {
  if (buf.length < 30) return false;
  const riffSize = buf.readUInt32LE(4);
  return riffSize >= 12 && riffSize + 8 <= buf.length + 1;
}

/**
 * Validates that a raster image buffer is non-empty, within size/dimension limits, and structurally
 * complete for its file extension (rejects empty files, fake headers, and truncated streams).
 */
export function validateRasterImageByExt(ext: string, data: Buffer): ImageDimensions {
  const normExt = ext.toLowerCase();
  if (data.length === 0) {
    throw new Error(`Invalid or corrupted ${normExt} image: file is empty.`);
  }
  if (data.length > MAX_UPLOAD_BYTES) {
    throw new Error(`Image exceeds ${MAX_UPLOAD_BYTES / 1024 / 1024} MB limit.`);
  }
  const dims = parseImageDimensions(normExt, data);
  assertDimensions(dims, normExt);
  let complete = false;
  switch (normExt) {
    case ".png":
      complete = hasValidPngStructure(data);
      break;
    case ".jpg":
    case ".jpeg":
      complete = hasValidJpegStructure(data);
      break;
    case ".gif":
      complete = hasValidGifStructure(data);
      break;
    case ".webp":
      complete = hasValidWebpStructure(data);
      break;
    default:
      throw new Error(`Unsupported raster image extension "${normExt}".`);
  }
  if (!complete) {
    throw new Error(`Invalid or truncated ${normExt} image data.`);
  }
  return dims!;
}

export function validateImageUpload(mimeType: string, data: Buffer): { ext: string } {
  const mime = mimeType.trim().toLowerCase();
  const ext = ALLOWED_MIME[mime];
  if (!ext) {
    throw new Error(`Unsupported image type: ${mimeType}. Allowed: PNG, JPEG, WebP, GIF.`);
  }
  if (data.length === 0) throw new Error("Uploaded image is empty");
  if (data.length > MAX_UPLOAD_BYTES) {
    throw new Error(`Image exceeds ${MAX_UPLOAD_BYTES / 1024 / 1024} MB limit`);
  }
  switch (ext) {
    case ".png":
      assertDimensions(parsePngDimensions(data), mime);
      break;
    case ".jpg":
      assertDimensions(parseJpegDimensions(data), mime);
      break;
    case ".gif":
      assertDimensions(parseGifDimensions(data), mime);
      break;
    case ".webp":
      assertDimensions(parseWebpDimensions(data), mime);
      break;
  }
  return { ext };
}

function sanitizeStem(fileName: string): string {
  const base = path.basename(fileName, path.extname(fileName));
  const clean = base
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return clean || "image";
}

/**
 * Validates and exclusively writes a local uploaded raster image into `<designDirectory>/assets/<stem>-<hex>.<ext>`.
 * Returns the relative asset path (`assets/<file>`) safe for `<img src="...">`.
 */
export async function saveDesignAsset(
  designDirectory: string,
  fileName: string,
  mimeType: string,
  data: Buffer,
): Promise<{ assetPath: string; fileName: string }> {
  const { ext } = validateImageUpload(mimeType, data);
  const stem = sanitizeStem(fileName);
  const uniqueName = `${stem}-${randomBytes(4).toString("hex")}${ext}`;
  const { filePath } = await resolveInsideForCreate(designDirectory, [ASSETS_DIR], uniqueName);
  noteOwnWrite(filePath);
  await writeFile(filePath, data, { flag: "wx" });
  return { assetPath: `${ASSETS_DIR}/${uniqueName}`, fileName: uniqueName };
}
