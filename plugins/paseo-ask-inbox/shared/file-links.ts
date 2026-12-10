import type { LinkedFileRef } from "./types";

function safeDecodeUri(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function basenameOfPath(filePath: string): string {
  const parts = filePath.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? filePath;
}

function parseFileUrl(rawUrl: string): {
  path: string;
  lineStart?: number;
  lineEnd?: number;
} | null {
  const trimmed = rawUrl.trim().replace(/^<|>$/g, "");
  if (!trimmed.toLowerCase().startsWith("file://")) return null;

  let rest = trimmed.slice("file://".length);
  if (rest.toLowerCase().startsWith("localhost/")) {
    rest = rest.slice("localhost".length);
  }
  if (!rest.startsWith("/")) return null;

  let hash = "";
  const hashIndex = rest.indexOf("#");
  if (hashIndex >= 0) {
    hash = rest.slice(hashIndex + 1);
    rest = rest.slice(0, hashIndex);
  }

  const queryIndex = rest.indexOf("?");
  if (queryIndex >= 0) {
    rest = rest.slice(0, queryIndex);
  }

  const decodedPath = safeDecodeUri(rest);
  if (!decodedPath.startsWith("/") || decodedPath.includes("\0")) return null;

  let lineStart: number | undefined;
  let lineEnd: number | undefined;
  const lineMatch = /^L(\d+)(?:-L?(\d+))?$/i.exec(hash);
  if (lineMatch) {
    const startNum = Number(lineMatch[1]);
    if (Number.isSafeInteger(startNum) && startNum > 0) {
      lineStart = startNum;
      if (lineMatch[2]) {
        const endNum = Number(lineMatch[2]);
        if (Number.isSafeInteger(endNum) && endNum >= startNum) {
          lineEnd = endNum;
        }
      }
    }
  }

  return {
    path: decodedPath,
    ...(lineStart !== undefined ? { lineStart } : {}),
    ...(lineEnd !== undefined ? { lineEnd } : {}),
  };
}

function formatLinkLabel(
  explicitLabel: string,
  filePath: string,
  lineStart?: number,
  lineEnd?: number,
): string {
  const cleaned = explicitLabel.replace(/`/g, "").replace(/\s+/g, " ").trim();
  const base = cleaned && !cleaned.toLowerCase().startsWith("file://")
    ? cleaned
    : basenameOfPath(filePath);
  if (lineStart === undefined) return base;
  const suffix = lineEnd !== undefined && lineEnd !== lineStart
    ? `L${lineStart}-L${lineEnd}`
    : `L${lineStart}`;
  if (base.includes(suffix)) return base;
  return `${base} (${suffix})`;
}

export function extractFileLinks(markdown: string): LinkedFileRef[] {
  if (!markdown || !markdown.includes("file://")) return [];

  const results: LinkedFileRef[] = [];
  const seen = new Set<string>();

  const pushRef = (rawUrl: string, explicitLabel: string) => {
    const parsed = parseFileUrl(rawUrl);
    if (!parsed) return;
    const dedupeKey = `${parsed.path}#${parsed.lineStart ?? ""}-${parsed.lineEnd ?? ""}`;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    results.push({
      rawUrl,
      path: parsed.path,
      label: formatLinkLabel(explicitLabel, parsed.path, parsed.lineStart, parsed.lineEnd),
      ...(parsed.lineStart !== undefined ? { lineStart: parsed.lineStart } : {}),
      ...(parsed.lineEnd !== undefined ? { lineEnd: parsed.lineEnd } : {}),
    });
  };

  const mdLinkPattern = /\[([^\]\n]+)\]\((file:\/\/[^)\s]+)\)/gi;
  let match: RegExpExecArray | null;
  while ((match = mdLinkPattern.exec(markdown)) !== null) {
    pushRef(match[2]!, match[1]!);
  }

  const strippedMarkdown = markdown.replace(mdLinkPattern, " ");
  const barePattern = /(?:<)?(file:\/\/\/[^\s<>)\]"'`,;]+)(?:>)?/gi;
  while ((match = barePattern.exec(strippedMarkdown)) !== null) {
    const cleanedUrl = match[1]!.replace(/[。，、；：！？.!?,;:]+$/, "");
    pushRef(cleanedUrl, "");
  }

  return results;
}
