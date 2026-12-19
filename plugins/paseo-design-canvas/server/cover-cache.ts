import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { PNG_EXPORT_CSP, prepareHtmlForPngExport } from "./inline";
import { PathError, resolvePaseoHome } from "./paths";
import { findChromeBinary } from "./png-export";

const execFileAsync = promisify(execFile);

const COVER_RENDERER_VERSION = "v2";
const COVER_WIDTH = 640;
const COVER_HEIGHT = 400;
const MAX_COVER_VIEWPORT_W = 2800;
const MAX_COVER_VIEWPORT_H = 2200;
const MAX_COVER_BYTES = 1_500_000;
const MAX_CACHED_FILES = 120;
const MAX_QUEUE_DEPTH = 12;
const RENDER_TIMEOUT_MS = 20_000;
const CHROME_MISSING_TTL_MS = 60_000;

let activeCoverRenders = 0;
const coverWaitQueue: Array<() => void> = [];
const inflightByKey = new Map<string, Promise<string | null>>();
let chromeUnavailableUntil = 0;

function within(base: string, target: string): boolean {
  const rel = path.relative(base, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * Resolves and validates `<PASEO_HOME>/design-canvas-cache/covers/`, ensuring no path segment
 * along the cache hierarchy is a symlink escaping `<PASEO_HOME>`.
 */
export async function resolveCoverCacheDir(paseoHome = resolvePaseoHome()): Promise<string> {
  const resolvedHome = path.resolve(paseoHome);
  try {
    const info = await lstat(resolvedHome);
    if (info.isSymbolicLink()) throw new PathError(`Refusing symlinked Paseo home: ${resolvedHome}`);
  } catch (error) {
    if (!isMissing(error)) throw error;
    await mkdir(resolvedHome, { recursive: true });
  }
  const realHome = await realpath(resolvedHome);
  let current = realHome;
  for (const segment of ["design-canvas-cache", "covers"]) {
    const next = path.join(current, segment);
    try {
      const info = await lstat(next);
      if (info.isSymbolicLink()) throw new PathError(`Refusing symlinked cover cache segment: ${next}`);
      if (!info.isDirectory()) throw new PathError(`Cover cache path is not a directory: ${next}`);
      const realNext = await realpath(next);
      if (!within(realHome, realNext)) throw new PathError(`Cover cache escapes Paseo home: ${next}`);
      current = realNext;
    } catch (error) {
      if (!isMissing(error)) throw error;
      await mkdir(next).catch((mkdirErr) => {
        if ((mkdirErr as NodeJS.ErrnoException | null)?.code !== "EEXIST") throw mkdirErr;
      });
      const createdInfo = await lstat(next);
      if (createdInfo.isSymbolicLink()) throw new PathError(`Refusing symlinked cover cache segment: ${next}`);
      if (!createdInfo.isDirectory()) throw new PathError(`Cover cache path is not a directory: ${next}`);
      const realNext = await realpath(next);
      if (!within(realHome, realNext)) throw new PathError(`Cover cache escapes Paseo home: ${next}`);
      current = realNext;
    }
  }
  return current;
}

export function coverCacheKey(input: {
  storageRoot: string;
  slug: string;
  artboardId: string;
  version: string;
  width: number;
  height: number | null;
}): string {
  return createHash("sha1")
    .update(
      [
        COVER_RENDERER_VERSION,
        input.storageRoot,
        input.slug,
        input.artboardId,
        input.version,
        String(input.width),
        String(input.height ?? "auto"),
        `${COVER_WIDTH}x${COVER_HEIGHT}`,
      ].join("\0"),
    )
    .digest("hex");
}

/**
 * Computes the true CSS layout viewport dimensions and Chromium device scale factor so responsive
 * artboards evaluate `@media` width queries and `vw` units at their declared artboard width rather
 * than a shrunken thumbnail width, while keeping output PNGs compact for mobile galleries.
 */
export function resolveCoverViewport(pageWidth: number, pageHeight: number | null): {
  viewportWidth: number;
  viewportHeight: number;
  deviceScaleFactor: number;
} {
  const w = Math.max(160, Math.min(MAX_COVER_VIEWPORT_W, Math.round(pageWidth)));
  const rawH = pageHeight ? Math.max(120, Math.round(pageHeight)) : Math.round((w * COVER_HEIGHT) / COVER_WIDTH);
  const h = Math.max(120, Math.min(MAX_COVER_VIEWPORT_H, rawH));
  // Headless Chrome accepts fractional scale >= 0.5; use 0.5 for wide boards so PNGs stay small & crisp.
  const scale = w >= 1000 ? 0.5 : Math.min(1, Math.max(0.5, Number((COVER_WIDTH / w).toFixed(2))));
  return { viewportWidth: w, viewportHeight: h, deviceScaleFactor: scale };
}

/**
 * Prepares sanitized, script-free artboard HTML for cover rasterization at the artboard's true
 * declared layout width (preserving desktop `@media` breakpoints and `vw` sizing cleanly).
 */
export function prepareHtmlForCoverSnapshot(
  inlinedHtml: string,
  pageWidth: number,
  pageHeight: number | null,
): string {
  const safe = prepareHtmlForPngExport(inlinedHtml);
  const { viewportWidth, viewportHeight } = resolveCoverViewport(pageWidth, pageHeight);
  const needsExtraScale = pageWidth > MAX_COVER_VIEWPORT_W;
  const extraScale = needsExtraScale ? MAX_COVER_VIEWPORT_W / pageWidth : 1;

  const coverCss = `<style data-dc-cover-scale>
html {
  margin: 0 !important;
  padding: 0 !important;
  width: ${viewportWidth}px !important;
  height: ${viewportHeight}px !important;
  overflow: hidden !important;
}
body {
  width: ${pageWidth}px !important;
  min-height: ${viewportHeight}px !important;
  margin: 0 !important;
  ${needsExtraScale ? `transform-origin: 0 0 !important; transform: scale(${extraScale.toFixed(6)}) !important;` : ""}
  overflow: hidden !important;
}
</style>`;

  const closeHead = /<\/head>/i.exec(safe);
  if (closeHead) {
    return `${safe.slice(0, closeHead.index)}${coverCss}${safe.slice(closeHead.index)}`;
  }
  return `${safe}${coverCss}`;
}

async function readSafeCachedPng(cacheDir: string, fileName: string): Promise<Buffer | null> {
  if (!/^[a-f0-9]{40}\.png$/.test(fileName)) return null;
  const filePath = path.join(cacheDir, fileName);
  try {
    const info = await lstat(filePath);
    if (info.isSymbolicLink() || !info.isFile() || info.size === 0 || info.size > MAX_COVER_BYTES) return null;
    const realFile = await realpath(filePath);
    if (!within(cacheDir, realFile)) return null;
    return await readFile(realFile);
  } catch {
    return null;
  }
}

async function writeSafeCachedPng(cacheDir: string, fileName: string, png: Buffer): Promise<void> {
  if (!/^[a-f0-9]{40}\.png$/.test(fileName) || png.length === 0 || png.length > MAX_COVER_BYTES) return;
  const target = path.join(cacheDir, fileName);
  const tmp = path.join(cacheDir, `.${fileName}.${process.pid}-${randomBytes(4).toString("hex")}.tmp`);
  try {
    await writeFile(tmp, png, { flag: "wx", mode: 0o600 });
    await rename(tmp, target);
  } catch {
    await unlink(tmp).catch(() => {});
  }
}

async function pruneCoverCache(cacheDir: string): Promise<void> {
  try {
    const entries = await readdir(cacheDir, { withFileTypes: true });
    const pngs: Array<{ file: string; mtimeMs: number }> = [];
    for (const entry of entries) {
      if (!entry.isFile() || entry.isSymbolicLink() || !/^[a-f0-9]{40}\.png$/.test(entry.name)) continue;
      const full = path.join(cacheDir, entry.name);
      const info = await stat(full).catch(() => null);
      if (info) pngs.push({ file: full, mtimeMs: info.mtimeMs });
    }
    if (pngs.length <= MAX_CACHED_FILES) return;
    pngs.sort((a, b) => a.mtimeMs - b.mtimeMs);
    const excess = pngs.slice(0, pngs.length - MAX_CACHED_FILES);
    await Promise.all(excess.map((item) => unlink(item.file).catch(() => {})));
  } catch {
    // Best-effort pruning; never fail cover reads.
  }
}

async function startCoverCspServer(html: string): Promise<{ url: string; close: () => Promise<void> }> {
  const token = randomBytes(16).toString("hex");
  const expectedPath = `/${token}`;
  const body = Buffer.from(html, "utf8");
  const server = http.createServer((req, res) => {
    if (req.method !== "GET" || req.url !== expectedPath) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not found");
      return;
    }
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Length": String(body.length),
      "Content-Security-Policy": PNG_EXPORT_CSP,
      "X-Frame-Options": "DENY",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Cache-Control": "no-store",
    });
    res.end(body);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}${expectedPath}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function withCoverRenderSlot<T>(task: () => Promise<T>): Promise<T | null> {
  if (activeCoverRenders >= 1) {
    if (coverWaitQueue.length >= MAX_QUEUE_DEPTH) return null;
    await new Promise<void>((resolve) => coverWaitQueue.push(resolve));
  }
  activeCoverRenders++;
  try {
    return await task();
  } finally {
    activeCoverRenders--;
    coverWaitQueue.shift()?.();
  }
}

/**
 * Renders or serves a cached `640x400` PNG cover data URL for a design's first artboard.
 * Runs in a bounded, 1-slot low-priority queue separate from user PNG exports, deduplicates
 * concurrent requests by key, and returns `null` cleanly when Chrome is unavailable or busy.
 */
export async function getCachedCoverDataUrl(input: {
  storageRoot: string;
  slug: string;
  artboardId: string;
  version: string;
  inlinedHtml: string;
  width: number;
  height: number | null;
  paseoHome?: string;
  chromeBinary?: string | null;
}): Promise<string | null> {
  const key = coverCacheKey(input);
  const inflight = inflightByKey.get(key);
  if (inflight) return inflight;

  const job = (async (): Promise<string | null> => {
    const cacheDir = await resolveCoverCacheDir(input.paseoHome).catch(() => null);
    const fileName = `${key}.png`;
    if (cacheDir) {
      const cached = await readSafeCachedPng(cacheDir, fileName);
      if (cached) return `data:image/png;base64,${cached.toString("base64")}`;
    }

    if (input.chromeBinary === undefined && Date.now() < chromeUnavailableUntil) {
      return null;
    }
    const chrome = input.chromeBinary !== undefined ? input.chromeBinary : await findChromeBinary();
    if (!chrome) {
      if (input.chromeBinary === undefined) chromeUnavailableUntil = Date.now() + CHROME_MISSING_TTL_MS;
      return null;
    }

    const coverHtml = prepareHtmlForCoverSnapshot(input.inlinedHtml, input.width, input.height);
    const { viewportWidth, viewportHeight, deviceScaleFactor } = resolveCoverViewport(input.width, input.height);
    const png = await withCoverRenderSlot(async () => {
      const tmpDir = await mkdtemp(path.join(os.tmpdir(), "paseo-dc-cover-"));
      const singleShot = await startCoverCspServer(coverHtml);
      try {
        const outPath = path.join(tmpDir, "cover.png");
        const profileDir = path.join(tmpDir, "profile");
        const args = [
          "--headless=new",
          "--disable-gpu",
          "--disable-dev-shm-usage",
          "--disable-component-update",
          "--disable-breakpad",
          "--password-store=basic",
          "--use-mock-keychain",
          "--hide-scrollbars",
          "--disable-extensions",
          "--no-first-run",
          "--disable-background-networking",
          "--disable-sync",
          "--metrics-recording-only",
          "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
          `--user-data-dir=${profileDir}`,
          `--force-device-scale-factor=${deviceScaleFactor}`,
          `--window-size=${viewportWidth},${viewportHeight}`,
          `--screenshot=${outPath}`,
          singleShot.url,
        ];
        await execFileAsync(chrome, args, {
          timeout: RENDER_TIMEOUT_MS,
          maxBuffer: 2 * 1024 * 1024,
        });
        const bytes = await readFile(outPath);
        if (bytes.length === 0 || bytes.length > MAX_COVER_BYTES) return null;
        return bytes;
      } catch {
        return null;
      } finally {
        await singleShot.close().catch(() => {});
        await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      }
    });

    if (!png) return null;
    if (cacheDir) {
      await writeSafeCachedPng(cacheDir, fileName, png);
      void pruneCoverCache(cacheDir);
    }
    return `data:image/png;base64,${png.toString("base64")}`;
  })().finally(() => {
    inflightByKey.delete(key);
  });

  inflightByKey.set(key, job);
  return job;
}
