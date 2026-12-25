import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { scanStartTags } from "./html-patch";
import { resolveInsideExisting, resolveLexicalInside } from "./paths";

/** An asset bigger than this keeps its URL, which the canvas CSP then blocks. */
export const MAX_ASSET_BYTES = 8 * 1024 * 1024;
const MAX_IMPORT_DEPTH = 4;

const MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".css": "text/css",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".json": "application/json",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
};

export interface InlineResult {
  html: string;
  /** Every local file the page refers to, read or still missing, for versioning. */
  files: string[];
}

export function isLocalReference(reference: string): boolean {
  const trimmed = reference.trim();
  if (trimmed === "" || trimmed.startsWith("#") || trimmed.startsWith("//")) return false;
  return !/^[a-z][a-z0-9+.-]*:/i.test(trimmed);
}

function stripQuery(reference: string): string {
  return reference.trim().replace(/[?#].*$/, "");
}

function unquote(value: string): string {
  const first = value[0];
  if ((first === '"' || first === "'") && value.endsWith(first)) return value.slice(1, -1);
  return value;
}

function attribute(tag: string, name: string): string | null {
  const match = new RegExp(`\\s${name}\\s*=\\s*("[^"]*"|'[^']*'|[^\\s>]+)`, "i").exec(tag);
  return match?.[1] ? unquote(match[1]) : null;
}

async function replaceAsync(
  text: string,
  pattern: RegExp,
  replacer: (match: RegExpExecArray) => Promise<string>,
): Promise<string> {
  const parts: string[] = [];
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    parts.push(text.slice(last, match.index));
    parts.push(await replacer(match as RegExpExecArray));
    last = match.index + match[0].length;
  }
  parts.push(text.slice(last));
  return parts.join("");
}

function escapeAttribute(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
}

/**
 * Inlines a page's local CSS, scripts, images, fonts and media, so it renders in an iframe that
 * can reach nothing. Uses symlink-safe realpath resolution so symlinked macOS directories work
 * cleanly while still blocking any escape outside `allowedRoot`.
 */
export async function inlineHtml(
  html: string,
  htmlFile: string,
  allowedRoot: string,
  options?: {
    readLocalFile?: (absPath: string) => Promise<Buffer>;
    rethrowError?: (error: unknown) => boolean;
  },
): Promise<InlineResult> {
  const files = new Set<string>();
  const readBytes = options?.readLocalFile ?? ((absPath: string) => readFile(absPath));

  async function load(fromDir: string, reference: string): Promise<{ file: string; bytes: Buffer } | null> {
    if (!isLocalReference(reference)) return null;
    let relative: string;
    try {
      relative = decodeURI(stripQuery(reference));
    } catch {
      return null;
    }
    try {
      const file = await resolveInsideExisting(allowedRoot, fromDir, relative);
      files.add(file);
      const info = await stat(file);
      if (!info.isFile() || info.size > MAX_ASSET_BYTES) return null;
      return { file, bytes: await readBytes(file) };
    } catch (error) {
      if (options?.rethrowError?.(error) || (error instanceof Error && error.name === "BundleValidationError")) {
        throw error;
      }
      // Track missing files inside the allowed root so the artboard reloads once created (e.g. tweaks.css).
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        const lexical = await resolveLexicalInside(allowedRoot, fromDir, relative).catch(() => null);
        if (lexical) files.add(lexical);
      }
      return null;
    }
  }

  async function dataUrl(fromDir: string, reference: string): Promise<string | null> {
    const loaded = await load(fromDir, reference);
    if (!loaded) return null;
    const mime = MIME[path.extname(loaded.file).toLowerCase()] ?? "application/octet-stream";
    return `data:${mime};base64,${loaded.bytes.toString("base64")}`;
  }

  async function inlineCss(css: string, fromDir: string, depth: number): Promise<string> {
    let out = css;
    if (depth < MAX_IMPORT_DEPTH) {
      out = await replaceAsync(
        out,
        /@import\s+(?:url\(\s*)?(["']?)([^"')\s;]+)\1\s*\)?\s*([^;]*);/gi,
        async (match) => {
          const reference = match[2] ?? "";
          const loaded = await load(fromDir, reference);
          if (!loaded) return match[0];
          const media = (match[3] ?? "").trim();
          const inner = await inlineCss(loaded.bytes.toString("utf8"), path.dirname(loaded.file), depth + 1);
          return media ? `@media ${media} {\n${inner}\n}` : inner;
        },
      );
    }
    return replaceAsync(out, /url\(\s*(["']?)([^"')]+)\1\s*\)/gi, async (match) => {
      const url = await dataUrl(fromDir, match[2] ?? "");
      return url ? `url("${url}")` : match[0];
    });
  }

  const pageDir = path.dirname(htmlFile);
  let out = html;

  out = await replaceAsync(out, /<link\b[^>]*>/gi, async (match) => {
    const tag = match[0];
    const rel = (attribute(tag, "rel") ?? "").toLowerCase().split(/\s+/);
    const href = attribute(tag, "href");
    if (!href || !rel.includes("stylesheet")) {
      if (href && rel.includes("icon")) {
        const url = await dataUrl(pageDir, href);
        if (url) return tag.replace(/\shref\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/i, ` href="${escapeAttribute(url)}"`);
      }
      return tag;
    }
    const loaded = await load(pageDir, href);
    if (!loaded) return isLocalReference(href) ? `<style data-dc-href="${escapeAttribute(href)}"></style>` : tag;
    const css = await inlineCss(loaded.bytes.toString("utf8"), path.dirname(loaded.file), 0);
    const media = attribute(tag, "media");
    const mediaAttr = media ? ` media="${escapeAttribute(media)}"` : "";
    return `<style data-dc-href="${escapeAttribute(href)}"${mediaAttr}>\n${css}\n</style>`;
  });

  out = await replaceAsync(out, /<script\b([^>]*)>([\s\S]*?)<\/script>/gi, async (match) => {
    const attrs = match[1] ?? "";
    const src = attribute(` ${attrs}`, "src");
    if (!src) return match[0];
    const loaded = await load(pageDir, src);
    if (!loaded) return match[0];
    const rest = attrs.replace(/\ssrc\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/i, "");
    const code = loaded.bytes.toString("utf8").replace(/<\/script/gi, "<\\/script");
    return `<script${rest} data-dc-src="${escapeAttribute(src)}">\n${code}\n</script>`;
  });

  out = await replaceAsync(
    out,
    /(<(?:img|source|video|audio|track|input|image|use)\b[^>]*?\s)(src|poster|href|xlink:href)\s*=\s*("[^"]*"|'[^']*')/gi,
    async (match) => {
      const url = await dataUrl(pageDir, unquote(match[3] ?? ""));
      return url ? `${match[1]}${match[2]}="${escapeAttribute(url)}"` : match[0];
    },
  );

  out = await replaceAsync(out, /<style\b([^>]*)>([\s\S]*?)<\/style>/gi, async (match) => {
    if (/data-dc-href/.test(match[1] ?? "")) return match[0];
    return `<style${match[1] ?? ""}>${await inlineCss(match[2] ?? "", pageDir, 0)}</style>`;
  });

  out = await replaceAsync(out, /\sstyle\s*=\s*("[^"]*"|'[^']*')/gi, async (match) => {
    const quoted = match[1] ?? '""';
    const quote = quoted[0] ?? '"';
    const css = await inlineCss(quoted.slice(1, -1), pageDir, MAX_IMPORT_DEPTH);
    return ` style=${quote}${css.replace(new RegExp(quote, "g"), quote === '"' ? "&quot;" : "&#39;")}${quote}`;
  });

  return { html: out, files: [...files] };
}

/**
 * Inlines CSS, images, fonts, and media strictly from an in-memory remote bundle map (`files`,
 * keyed relative to `designs/<slug>/`, with shared files under `.shared/<rel>`), never touching
 * the host filesystem. Script inlining defaults to `false` for untrusted web covers and may be
 * enabled strictly for non-rendered hash parity against `captureDesignSnapshot()`.
 */
export async function inlineBundleHtmlFromMemory(
  html: string,
  htmlRelPath: string,
  bundleFiles: ReadonlyMap<string, Buffer>,
  options?: { inlineScripts?: boolean },
): Promise<string> {
  function lookup(fromDir: string, reference: string): { key: string; bytes: Buffer } | null {
    if (!isLocalReference(reference)) return null;
    let relative: string;
    try {
      relative = decodeURI(stripQuery(reference));
    } catch {
      return null;
    }
    if (!relative || relative.includes("\0") || relative.includes("\\") || relative.startsWith("/")) return null;
    const joined = path.posix.normalize(fromDir ? `${fromDir}/${relative}` : relative);
    let candidateKey: string;
    if (joined.startsWith("../")) {
      const stripped = joined.slice(3);
      if (!stripped || stripped.startsWith("..") || stripped.startsWith("/")) return null;
      candidateKey = `.shared/${stripped}`;
    } else if (joined === ".." || joined === ".") {
      return null;
    } else {
      candidateKey = joined;
    }
    const bytes = bundleFiles.get(candidateKey);
    if (!bytes || bytes.length > MAX_ASSET_BYTES) return null;
    return { key: candidateKey, bytes };
  }

  function dataUrl(fromDir: string, reference: string): string | null {
    const found = lookup(fromDir, reference);
    if (!found) return null;
    const mime = MIME[path.posix.extname(found.key).toLowerCase()] ?? "application/octet-stream";
    return `data:${mime};base64,${found.bytes.toString("base64")}`;
  }

  async function inlineCss(css: string, fromDir: string, depth: number): Promise<string> {
    let out = css;
    if (depth < MAX_IMPORT_DEPTH) {
      out = await replaceAsync(
        out,
        /@import\s+(?:url\(\s*)?(["']?)([^"')\s;]+)\1\s*\)?\s*([^;]*);/gi,
        async (match) => {
          const found = lookup(fromDir, match[2] ?? "");
          if (!found) return match[0];
          const media = (match[3] ?? "").trim();
          const nextDir = path.posix.dirname(found.key);
          const inner = await inlineCss(found.bytes.toString("utf8"), nextDir === "." ? "" : nextDir, depth + 1);
          return media ? `@media ${media} {\n${inner}\n}` : inner;
        },
      );
    }
    return replaceAsync(out, /url\(\s*(["']?)([^"')]+)\1\s*\)/gi, async (match) => {
      const url = dataUrl(fromDir, match[2] ?? "");
      return url ? `url("${url}")` : match[0];
    });
  }

  const pageDir = path.posix.dirname(htmlRelPath);
  const baseDir = pageDir === "." ? "" : pageDir;
  let out = html;

  out = await replaceAsync(out, /<link\b[^>]*>/gi, async (match) => {
    const tag = match[0];
    const rel = (attribute(tag, "rel") ?? "").toLowerCase().split(/\s+/);
    const href = attribute(tag, "href");
    if (!href || !rel.includes("stylesheet")) {
      if (href && rel.includes("icon")) {
        const url = dataUrl(baseDir, href);
        if (url) return tag.replace(/\shref\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/i, ` href="${escapeAttribute(url)}"`);
      }
      return tag;
    }
    const found = lookup(baseDir, href);
    if (!found) return isLocalReference(href) ? `<style data-dc-href="${escapeAttribute(href)}"></style>` : tag;
    const cssDir = path.posix.dirname(found.key);
    const css = await inlineCss(found.bytes.toString("utf8"), cssDir === "." ? "" : cssDir, 0);
    const media = attribute(tag, "media");
    const mediaAttr = media ? ` media="${escapeAttribute(media)}"` : "";
    return `<style data-dc-href="${escapeAttribute(href)}"${mediaAttr}>\n${css}\n</style>`;
  });

  if (options?.inlineScripts) {
    out = await replaceAsync(out, /<script\b([^>]*)>([\s\S]*?)<\/script>/gi, async (match) => {
      const attrs = match[1] ?? "";
      const src = attribute(` ${attrs}`, "src");
      if (!src) return match[0];
      const found = lookup(baseDir, src);
      if (!found) return match[0];
      const rest = attrs.replace(/\ssrc\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/i, "");
      const code = found.bytes.toString("utf8").replace(/<\/script/gi, "<\\/script");
      return `<script${rest} data-dc-src="${escapeAttribute(src)}">\n${code}\n</script>`;
    });
  }

  out = await replaceAsync(
    out,
    /(<(?:img|source|video|audio|track|input|image|use)\b[^>]*?\s)(src|poster|href|xlink:href)\s*=\s*("[^"]*"|'[^']*')/gi,
    async (match) => {
      const url = dataUrl(baseDir, unquote(match[3] ?? ""));
      return url ? `${match[1]}${match[2]}="${escapeAttribute(url)}"` : match[0];
    },
  );

  out = await replaceAsync(out, /<style\b([^>]*)>([\s\S]*?)<\/style>/gi, async (match) => {
    if (/data-dc-href/.test(match[1] ?? "")) return match[0];
    return `<style${match[1] ?? ""}>${await inlineCss(match[2] ?? "", baseDir, 0)}</style>`;
  });

  out = await replaceAsync(out, /\sstyle\s*=\s*("[^"]*"|'[^']*')/gi, async (match) => {
    const quoted = match[1] ?? '""';
    const quote = quoted[0] ?? '"';
    const css = await inlineCss(quoted.slice(1, -1), baseDir, MAX_IMPORT_DEPTH);
    return ` style=${quote}${css.replace(new RegExp(quote, "g"), quote === '"' ? "&quot;" : "&#39;")}${quote}`;
  });

  return out;
}

export const PNG_EXPORT_CSP =
  "default-src 'none'; img-src data:; style-src 'unsafe-inline' data:; font-src data:; media-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; script-src 'none';";

const PNG_EXPORT_META = `<meta http-equiv="Content-Security-Policy" content="${PNG_EXPORT_CSP}">`;

const STRIP_BLOCK_TAGS = new Set(["script", "iframe", "object", "embed", "noscript"]);

/**
 * Token-aware HTML sanitizer for PNG rasterization: removes executable/embedded tags, meta refreshes,
 * `<base>` tags, and inline `on*` attributes using the HTML start-tag scanner (not regexes), and
 * injects a strict offline script-free CSP meta (in addition to the HTTP CSP header in png-export.ts).
 */
export function prepareHtmlForPngExport(inlinedHtml: string): string {
  const tags = scanStartTags(inlinedHtml);
  const lower = inlinedHtml.toLowerCase();
  const ranges: Array<{ start: number; end: number }> = [];

  for (const tag of tags) {
    if (STRIP_BLOCK_TAGS.has(tag.name)) {
      if (tag.selfClosing || tag.name === "embed") {
        ranges.push({ start: tag.start, end: tag.end });
      } else {
        const closeNeedle = `</${tag.name}`;
        const closeStart = lower.indexOf(closeNeedle, tag.end);
        const closeEnd = closeStart >= 0 ? inlinedHtml.indexOf(">", closeStart) : -1;
        ranges.push({ start: tag.start, end: closeEnd >= 0 ? closeEnd + 1 : inlinedHtml.length });
      }
      continue;
    }
    if (tag.name === "base") {
      ranges.push({ start: tag.start, end: tag.end });
      continue;
    }
    if (tag.name === "meta") {
      const httpEquiv = tag.attributes.find((a) => a.name === "http-equiv")?.value.trim().toLowerCase();
      if (httpEquiv === "refresh" || httpEquiv === "content-security-policy") {
        ranges.push({ start: tag.start, end: tag.end });
        continue;
      }
    }
    for (const attr of tag.attributes) {
      if (attr.name.startsWith("on") && attr.name.length > 2) {
        let start = attr.start;
        while (start > tag.start && /\s/.test(inlinedHtml[start - 1]!)) start--;
        ranges.push({ start, end: attr.end });
      }
    }
  }

  // Merge overlapping/nested removal ranges and rebuild cleanly.
  ranges.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: Array<{ start: number; end: number }> = [];
  for (const r of ranges) {
    const prev = merged.at(-1);
    if (prev && r.start <= prev.end) {
      if (r.end > prev.end) prev.end = r.end;
    } else {
      merged.push({ ...r });
    }
  }
  let clean = "";
  let cursor = 0;
  for (const r of merged) {
    clean += inlinedHtml.slice(cursor, r.start);
    cursor = r.end;
  }
  clean += inlinedHtml.slice(cursor);

  const cleanTags = scanStartTags(clean);
  const headTag = cleanTags.find((tag) => tag.name === "head");
  if (headTag) {
    return `${clean.slice(0, headTag.end)}\n${PNG_EXPORT_META}\n${clean.slice(headTag.end)}`;
  }
  const htmlTag = cleanTags.find((tag) => tag.name === "html");
  if (htmlTag) {
    return `${clean.slice(0, htmlTag.end)}<head>${PNG_EXPORT_META}</head>${clean.slice(htmlTag.end)}`;
  }
  return `<!doctype html><html><head>${PNG_EXPORT_META}</head><body>${clean}</body></html>`;
}
