import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { access, lstat, mkdtemp, open, readFile, realpath, rm } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { crc32 } from "node:zlib";
import { z } from "zod";
import type { RenderError } from "../shared/design";
import { PNG_EXPORT_CSP } from "./inline";

const execFileAsync = promisify(execFile);

export class PngRenderError extends Error {
  constructor(message: string, readonly renderError: RenderError) {
    super(message);
    console.warn({ event: "png_render_failed", ...renderError });
  }
}

export function renderFailure(error: unknown): RenderError {
  if (error instanceof PngRenderError) return error.renderError;
  const message = error instanceof Error ? error.message : "";
  if (/requires google chrome|chromium|renderer\.json/i.test(message)) {
    return { category: "unavailable", stage: "resolve", exitCode: null };
  }
  return { category: /timeout|timed out/i.test(message) ? "timeout" : "failed", stage: "capture", exitCode: null };
}

const rendererConfig = z.object({ executable: z.string().min(1) }).strict();
type Renderer = { kind: "host" | "chrome"; executable: string };

function invalidConfig(): never {
  throw new PngRenderError("Cannot use the host PNG renderer. Check renderer.json, the executable path and file permissions.",
    { category: "unavailable", stage: "resolve", exitCode: null });
}

async function inspectSetting(file: string): Promise<Stats | null> {
  try {
    return await lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function protectedPath(info: Stats): boolean {
  return (info.uid === process.getuid?.() || info.uid === 0) && !(info.mode & 0o022);
}

async function validateProgram(program: string, home: string): Promise<void> {
  if (!path.isAbsolute(program) || (await realpath(program)) !== program) invalidConfig();
  const info = await lstat(program);
  if (!info.isFile() || !protectedPath(info)) invalidConfig();
  for (let dir = path.dirname(program); ; dir = path.dirname(dir)) {
    const parent = await lstat(dir);
    if (!parent.isDirectory() || !protectedPath(parent)) invalidConfig();
    if (dir === home || dir === path.dirname(dir)) break;
  }
  await access(program, constants.X_OK);
}

// Only an absent setting permits native discovery. Never consult a workspace or PASEO_HOME.
async function configuredRenderer(): Promise<string | null> {
  const home = path.resolve(os.homedir());
  try {
    let dir = home;
    let protectedParents = true;
    for (const part of [".paseo", "plugin-settings", "paseo-design-canvas"]) {
      dir = path.join(dir, part);
      const parent = await inspectSetting(dir);
      if (!parent) return null;
      if (!parent.isDirectory()) invalidConfig();
      protectedParents &&= protectedPath(parent);
    }
    const file = path.join(dir, "renderer.json");
    const info = await inspectSetting(file);
    if (!info) return null;
    if (!protectedParents || !info.isFile()) invalidConfig();
    const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const current = await fd.stat();
      if (info.ino !== current.ino || info.dev !== current.dev || current.nlink !== 1 ||
          current.uid !== process.getuid?.() || (current.mode & 0o077)) invalidConfig();
      const { executable } = rendererConfig.parse(JSON.parse(await fd.readFile("utf8")));
      await validateProgram(executable, home);
      return executable;
    } finally {
      await fd.close();
    }
  } catch {
    return invalidConfig();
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

async function discoverChrome(envOverride = process.env.PASEO_DESIGN_CANVAS_CHROME): Promise<string | null> {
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

export async function findChromeBinary(envOverride?: string): Promise<string | null> {
  return (await configuredRenderer()) ? null : discoverChrome(envOverride);
}

export async function resolveRenderer(chromeBinary?: string | null): Promise<Renderer | null> {
  const host = await configuredRenderer();
  if (host) return { kind: "host", executable: host };
  const chrome = chromeBinary === undefined ? await discoverChrome() : chromeBinary;
  return chrome ? { kind: "chrome", executable: chrome } : null;
}

/** Scripts run as in the canvas: in an origin of their own, without any network. */
const SCRIPTED_CSP = `sandbox allow-scripts; ${PNG_EXPORT_CSP.replace("script-src 'none'", "script-src 'unsafe-inline'")}`;

async function startSingleShotCspServer(html: string, runScripts: boolean): Promise<{ url: string; close: () => Promise<void> }> {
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
      "Connection": "close",
      "Content-Type": "text/html; charset=utf-8",
      "Content-Length": String(body.length),
      "Content-Security-Policy": runScripts ? SCRIPTED_CSP : PNG_EXPORT_CSP,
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
    close: () => new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}

interface Capture {
  html: string;
  width: number;
  height: number;
  scale: number;
  maxBytes: number;
  timeout: number;
  runScripts?: boolean;
}

/** Time a page gets to draw itself, counted by the page's own clock. */
const SCRIPT_BUDGET_MS = 3_000;

async function nativeScreenshot(chrome: string, url: string, input: Capture): Promise<Buffer> {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "paseo-dc-png-"));
  try {
    const outPath = path.join(tmpDir, "artboard.png");
    const profileDir = path.join(tmpDir, "profile");
    const args = [
      "--headless=new",
      // A page that draws in 3D without the graphics processor stays empty, or keeps a core busy for a minute.
      ...(input.runScripts ? [] : ["--disable-gpu"]),
      "--disable-dev-shm-usage",
      "--disable-component-update",
      "--disable-breakpad",
      "--password-store=basic",
      "--use-mock-keychain",
      "--hide-scrollbars",
      "--no-first-run",
      "--disable-background-networking",
      "--disable-sync",
      "--metrics-recording-only",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
      `--user-data-dir=${profileDir}`,
      `--force-device-scale-factor=${input.scale}`,
      `--window-size=${input.width},${input.height}`,
      ...(input.runScripts ? [`--virtual-time-budget=${SCRIPT_BUDGET_MS}`] : []),
      `--screenshot=${outPath}`,
      url,
    ];

    await execFileAsync(chrome, args, { timeout: input.timeout, maxBuffer: 2 * 1024 * 1024 });
    return await readFile(outPath);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

// Reject diagnostics, truncated chunks and mismatched captures before caching or publishing bytes.
function validPng(data: Buffer, { width, height, scale }: Capture): boolean {
  if (data.length < 57 || data.toString("hex", 0, 16) !== "89504e470d0a1a0a0000000d49484452") return false;
  for (const [offset, expected] of [[16, width * scale], [20, height * scale]] as const) {
    const actual = data.readUInt32BE(offset);
    if (actual !== Math.floor(expected) && actual !== Math.ceil(expected)) return false;
  }
  let pixels = false;
  for (let i = 8; i + 12 <= data.length; ) {
    const size = data.readUInt32BE(i);
    const type = data.toString("latin1", i + 4, i + 8);
    const end = i + 8 + size;
    if (end + 4 > data.length || crc32(data.subarray(i + 4, end)) !== data.readUInt32BE(end)) return false;
    if (type === "IDAT" && size > 0) pixels = true;
    if (type === "IEND") return pixels && size === 0 && end + 4 === data.length;
    i = end + 4;
  }
  return false;
}

async function capture(renderer: Renderer, url: string, input: Capture): Promise<Buffer> {
  if (renderer.kind === "chrome") return nativeScreenshot(renderer.executable, url, input);
  const { stdout } = await execFileAsync(
    renderer.executable,
    [url, String(input.width), String(input.height), String(input.scale)],
    {
      cwd: os.homedir(),
      env: { HOME: os.homedir(), PATH: "/usr/bin:/bin" },
      timeout: input.timeout,
      maxBuffer: input.maxBytes,
      encoding: "buffer",
    },
  );
  return stdout;
}

export async function renderPage(renderer: Renderer, input: Capture): Promise<Buffer> {
  const page = await startSingleShotCspServer(input.html, Boolean(input.runScripts)).catch(() => {
    throw new PngRenderError("Cannot serve the PNG source. Check local server access and retry.",
      { category: "failed", stage: "serve", exitCode: null });
  });
  try {
    const png = await capture(renderer, page.url, input).catch((error: { code?: number | string; killed?: boolean }) => {
      const exitCode = typeof error.code === "number" && Number.isInteger(error.code) ? error.code : null;
      const category = error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? "budget"
        : error.killed || error.code === "ETIMEDOUT" ? "timeout"
        : exitCode !== null ? "process_exit"
        : error.code === "ENOENT" || error.code === "EACCES" ? "unavailable" : "failed";
      const message = category === "budget" ? "PNG renderer exceeds the output budget."
        : category === "timeout" ? "PNG render timed out. Check the renderer and retry."
        : "PNG renderer failed. Check the host renderer and retry.";
      throw new PngRenderError(message, { category, stage: "capture", exitCode });
    });
    if (png.length > input.maxBytes) throw new PngRenderError("PNG renderer exceeds the output budget.",
      { category: "budget", stage: "validate", exitCode: 0 });
    if (!validPng(png, input)) throw new PngRenderError("PNG renderer must return only a complete PNG at the requested scale.",
      { category: "invalid_png", stage: "validate", exitCode: 0 });
    return png;
  } finally {
    await page.close();
  }
}
