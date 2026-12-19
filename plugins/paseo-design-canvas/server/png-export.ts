import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { PNG_EXPORT_CSP, prepareHtmlForPngExport } from "./inline";
import { writeZip, type ZipEntry } from "./zip";

const execFileAsync = promisify(execFile);

export const MAX_PNG_BYTES = 15 * 1024 * 1024;
export const MAX_PNG_ZIP_BYTES = 30 * 1024 * 1024;
export const MAX_RENDER_PIXELS = 67_108_864; // 64 MP
const RENDER_TIMEOUT_MS = 30_000;
const MAX_CONCURRENT = 2;

let activeRenders = 0;
const waitQueue: Array<() => void> = [];

async function withRenderSlot<T>(task: () => Promise<T>): Promise<T> {
  if (activeRenders >= MAX_CONCURRENT) {
    await new Promise<void>((resolve) => waitQueue.push(resolve));
  }
  activeRenders++;
  try {
    return await task();
  } finally {
    activeRenders--;
    waitQueue.shift()?.();
  }
}

const CANDIDATE_BINARIES = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
];

export async function findChromeBinary(envOverride = process.env.PASEO_DESIGN_CANVAS_CHROME): Promise<string | null> {
  const candidates = envOverride?.trim() ? [envOverride.trim(), ...CANDIDATE_BINARIES] : CANDIDATE_BINARIES;
  for (const candidate of candidates) {
    try {
      await access(candidate);
      return candidate;
    } catch {
      // try next
    }
  }
  return null;
}

export function resolveRenderBudget(width: number, height: number, requestedScale: 1 | 2): {
  width: number;
  height: number;
  scale: 1 | 2;
} {
  const w = Math.max(160, Math.min(4096, Math.round(width)));
  const h = Math.max(120, Math.min(8192, Math.round(height)));
  let scale: 1 | 2 = requestedScale;
  if (w * h * scale * scale > MAX_RENDER_PIXELS) {
    scale = 1;
  }
  if (w * h * scale * scale > MAX_RENDER_PIXELS) {
    throw new Error(`Artboard dimensions (${w}×${h}) exceed PNG export pixel budget`);
  }
  return { width: w, height: h, scale };
}

export interface PngRenderResult {
  png: Buffer;
  width: number;
  height: number;
  scale: 1 | 2;
}

/**
 * Starts a short-lived loopback-only HTTP server serving one sanitized HTML page with a real HTTP
 * Content-Security-Policy header (`script-src 'none'; default-src 'none'; ...`) so Chromium enforces
 * script and network blocking BEFORE parsing any HTML byte, with no `file://` origin at all.
 */
async function startSingleShotCspServer(html: string): Promise<{ url: string; close: () => Promise<void> }> {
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

/**
 * Rasterizes an offline-inlined artboard HTML page to PNG via sandboxed headless Chrome.
 * Enforces script and network isolation via BOTH an HTTP-header Content-Security-Policy on a
 * loopback single-shot server AND `--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1`
 * AND token-aware HTML sanitization. Always cleans up its temporary profile directory.
 */
export async function renderArtboardToPng(input: {
  inlinedHtml: string;
  width: number;
  height: number;
  scale?: 1 | 2;
  chromeBinary?: string | null;
}): Promise<PngRenderResult> {
  const chrome = input.chromeBinary ?? (await findChromeBinary());
  if (!chrome) {
    throw new Error(
      "PNG export requires Google Chrome or Chromium on the host (set PASEO_DESIGN_CANVAS_CHROME or install Chrome).",
    );
  }
  const budget = resolveRenderBudget(input.width, input.height, input.scale ?? 2);
  const safeHtml = prepareHtmlForPngExport(input.inlinedHtml);

  return withRenderSlot(async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "paseo-dc-png-"));
    const singleShot = await startSingleShotCspServer(safeHtml);
    try {
      const outPath = path.join(tmpDir, "artboard.png");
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
        `--force-device-scale-factor=${budget.scale}`,
        `--window-size=${budget.width},${budget.height}`,
        `--screenshot=${outPath}`,
        singleShot.url,
      ];

      const { stderr } = await execFileAsync(chrome, args, {
        timeout: RENDER_TIMEOUT_MS,
        maxBuffer: 2 * 1024 * 1024,
      });

      const png = await readFile(outPath).catch((err) => {
        const detail = stderr?.trim() ? ` (${stderr.trim().slice(0, 240)})` : "";
        throw new Error(`Headless Chrome did not write PNG output${detail}`, { cause: err });
      });
      if (png.length === 0) throw new Error("Headless Chrome produced an empty PNG");
      if (png.length > MAX_PNG_BYTES) {
        throw new Error(`Exported PNG exceeds ${MAX_PNG_BYTES / 1024 / 1024} MB limit`);
      }
      return { png, width: budget.width, height: budget.height, scale: budget.scale };
    } finally {
      await singleShot.close().catch(() => {});
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  });
}

export async function renderDesignPngZip(input: {
  slug: string;
  artboards: ReadonlyArray<{ id: string; inlinedHtml: string; width: number; height: number }>;
  scale?: 1 | 2;
  chromeBinary?: string | null;
}): Promise<{ fileName: string; zip: Buffer; count: number }> {
  const entries: ZipEntry[] = [];
  let totalBytes = 0;
  const now = Date.now();
  for (const board of input.artboards) {
    const rendered = await renderArtboardToPng({
      inlinedHtml: board.inlinedHtml,
      width: board.width,
      height: board.height,
      scale: input.scale,
      chromeBinary: input.chromeBinary,
    });
    totalBytes += rendered.png.length;
    if (totalBytes > MAX_PNG_ZIP_BYTES) {
      throw new Error(`Combined PNG archive exceeds ${MAX_PNG_ZIP_BYTES / 1024 / 1024} MB limit`);
    }
    entries.push({ name: `${input.slug}/${board.id}.png`, data: rendered.png, mtime: now });
  }
  return { fileName: `${input.slug}-pngs.zip`, zip: writeZip(entries), count: entries.length };
}
