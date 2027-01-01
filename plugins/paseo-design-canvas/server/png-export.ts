import { prepareHtmlForPngExport } from "./inline";
import { PngRenderError, renderPage, resolveRenderer } from "./png-renderer";
import { writeZip, type ZipEntry } from "./zip";

export { findChromeBinary } from "./png-renderer";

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

export function resolveRenderBudget(width: number, height: number, requestedScale: 1 | 2): {
  width: number;
  height: number;
  scale: 1 | 2;
  scaleClamped: boolean;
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
  return { width: w, height: h, scale, scaleClamped: scale !== requestedScale };
}

export interface PngRenderResult {
  png: Buffer;
  width: number;
  height: number;
  scale: 1 | 2;
  scaleClamped: boolean;
}

export async function renderArtboardToPng(input: {
  inlinedHtml: string;
  width: number;
  height: number;
  scale?: 1 | 2;
  chromeBinary?: string | null;
}): Promise<PngRenderResult> {
  const budget = resolveRenderBudget(input.width, input.height, input.scale ?? 2);
  return withRenderSlot(async () => {
    const renderer = await resolveRenderer(input.chromeBinary);
    if (!renderer) {
      throw new PngRenderError("PNG export requires Google Chrome, Chromium or a configured host PNG renderer.",
        { category: "unavailable", stage: "resolve", exitCode: null });
    }
    const png = await renderPage(renderer, {
      ...budget, html: prepareHtmlForPngExport(input.inlinedHtml), maxBytes: MAX_PNG_BYTES, timeout: RENDER_TIMEOUT_MS,
    });
    return { png, ...budget };
  });
}

export async function renderDesignPngZip(input: {
  slug: string;
  artboards: ReadonlyArray<{ id: string; inlinedHtml: string; width: number; height: number }>;
  scale?: 1 | 2;
  chromeBinary?: string | null;
}): Promise<{ fileName: string; zip: Buffer; count: number; scaleClamped: boolean }> {
  const entries: ZipEntry[] = [];
  let totalBytes = 0;
  let scaleClamped = false;
  const now = Date.now();
  for (const board of input.artboards) {
    const rendered = await renderArtboardToPng({
      inlinedHtml: board.inlinedHtml,
      width: board.width,
      height: board.height,
      scale: input.scale,
      chromeBinary: input.chromeBinary,
    });
    scaleClamped ||= rendered.scaleClamped;
    totalBytes += rendered.png.length;
    if (totalBytes > MAX_PNG_ZIP_BYTES) {
      throw new Error(`Combined PNG archive exceeds ${MAX_PNG_ZIP_BYTES / 1024 / 1024} MB limit`);
    }
    entries.push({ name: `${input.slug}/${board.id}.png`, data: rendered.png, mtime: now });
  }
  return { fileName: `${input.slug}-pngs.zip`, zip: writeZip(entries), count: entries.length, scaleClamped };
}
