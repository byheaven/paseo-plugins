import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { placeCover } from "../shared/cover-placement";
import { prepareHtmlForPngExport } from "./inline";
import { PathError, resolvePaseoHome } from "./paths";
import type { RenderError } from "../shared/design";
import { renderFailure, renderPage, resolveRenderer } from "./png-renderer";
import { shrinkImage } from "./video";

const COVER_RENDERER_VERSION = "v4";
const COVER_WIDTH = 640;
const COVER_HEIGHT = 400;
/** About the widest card, and the pixels a sharp screen puts in each of its points. */
const CARD = { width: 440, height: 275 };
const CARD_DENSITY = 2;
const MAX_COVER_VIEWPORT_W = 2800;
const MAX_COVER_VIEWPORT_H = 2200;
const MAX_COVER_BYTES = 2_200_000;
const MAX_CACHED_FILES = 120;
const MAX_RENDERS = 2;
const MAX_QUEUE_DEPTH = 48;
const RENDER_TIMEOUT_MS = 20_000;
const CHROME_MISSING_TTL_MS = 60_000;

let activeCoverRenders = 0;
const coverWaitQueue: Array<() => void> = [];
interface CoverRender {
  dataUrl: string | null;
  renderError?: RenderError;
}
const inflightByKey = new Map<string, Promise<CoverRender>>();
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
  runScripts?: boolean;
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
        input.runScripts ? "scripts" : "static",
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
  // As many pixels as the card shows. Headless Chrome accepts no scale below 0.5.
  const shown = placeCover({ width: w, height: h }, CARD).scale * CARD_DENSITY;
  const scale = Math.min(2, Math.max(0.5, Math.ceil(shown * 20) / 20));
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
  runScripts = false,
): string {
  const safe = runScripts ? inlinedHtml : prepareHtmlForPngExport(inlinedHtml);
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

/** Kept well below what one RPC message may carry to a phone. */
const MAX_PAGE_LENGTH = 3_000_000;

export interface CoverPage {
  html: string;
  width: number;
  height: number;
}

/** A cover to show as a live page, for a computer that has no browser to render an image with. */
export function coverPage(cover: { html: string | null; width: number; height?: number }): CoverPage | null {
  if (!cover.html) return null;
  const page = prepareHtmlForCoverSnapshot(cover.html, cover.width, cover.height ?? null);
  // Animations play once and then rest, so a list of covers costs nothing to look at.
  const html = page.replace("<style data-dc-cover-scale>", "$&\n*, *::before, *::after { animation-iteration-count: 1 !important; }");
  if (html.length > MAX_PAGE_LENGTH) return null;
  const { viewportWidth, viewportHeight } = resolveCoverViewport(cover.width, cover.height ?? null);
  return { html, width: viewportWidth, height: viewportHeight };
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

async function withCoverRenderSlot<T>(task: () => Promise<T>): Promise<T | null> {
  if (activeCoverRenders >= MAX_RENDERS) {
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
 * Renders or serves a cached PNG cover data URL for a design's first artboard.
 * Runs in a bounded low-priority queue separate from user PNG exports, deduplicates
 * concurrent requests by key, and returns diagnostics alongside the fallback when rendering fails.
 */
export async function getCachedCover(input: {
  storageRoot: string;
  slug: string;
  artboardId: string;
  version: string;
  inlinedHtml: string;
  width: number;
  height: number | null;
  paseoHome?: string;
  chromeBinary?: string | null;
  /** For designs made here: one that draws itself with a script has an empty cover without it. */
  runScripts?: boolean;
  small?: boolean;
}): Promise<CoverRender> {
  const { small, ...full } = input;
  if (small) {
    const result = await getCachedCover(full);
    return result.dataUrl ? { dataUrl: await shrinkImage(result.dataUrl) } : result;
  }
  const key = coverCacheKey(input);
  const inflight = inflightByKey.get(key);
  if (inflight) return inflight;

  const job = (async (): Promise<CoverRender> => {
    const cacheDir = await resolveCoverCacheDir(input.paseoHome).catch(() => null);
    const fileName = `${key}.png`;
    if (cacheDir) {
      const cached = await readSafeCachedPng(cacheDir, fileName);
      if (cached) return { dataUrl: `data:image/png;base64,${cached.toString("base64")}` };
    }

    let renderError: RenderError = { category: "busy", stage: "queue", exitCode: null };
    const png = await withCoverRenderSlot(async () => {
      const coolingDown = input.chromeBinary === undefined && Date.now() < chromeUnavailableUntil;
      const renderer = await resolveRenderer(coolingDown ? null : input.chromeBinary);
      if (!renderer) {
        renderError = { category: "unavailable", stage: "resolve", exitCode: null };
        if (!coolingDown && input.chromeBinary === undefined) chromeUnavailableUntil = Date.now() + CHROME_MISSING_TTL_MS;
        return null;
      }
      const { viewportWidth, viewportHeight, deviceScaleFactor } = resolveCoverViewport(input.width, input.height);
      return renderPage(renderer, {
        html: prepareHtmlForCoverSnapshot(input.inlinedHtml, input.width, input.height, input.runScripts),
        runScripts: input.runScripts,
        width: viewportWidth, height: viewportHeight, scale: deviceScaleFactor,
        maxBytes: MAX_COVER_BYTES, timeout: RENDER_TIMEOUT_MS,
      });
    }).catch(error => {
      renderError = renderFailure(error);
      return null;
    });

    if (!png) return { dataUrl: null, renderError };
    if (cacheDir) {
      await writeSafeCachedPng(cacheDir, fileName, png);
      void pruneCoverCache(cacheDir);
    }
    return { dataUrl: `data:image/png;base64,${png.toString("base64")}` };
  })().finally(() => {
    inflightByKey.delete(key);
  });

  inflightByKey.set(key, job);
  return job;
}

export async function getCachedCoverDataUrl(input: Parameters<typeof getCachedCover>[0]): Promise<string | null> {
  return (await getCachedCover(input)).dataUrl;
}
