import { open, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, relative, resolve, sep } from "node:path";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { readLinkedFileRpc } from "../shared/rpc";

const MAX_READ_BYTES = 256 * 1024;
const BINARY_CHECK_BYTES = 4096;
const INTERNAL_PLUGIN_DATA_SEGMENT = `${sep}plugin-data${sep}`;

interface AllowedRoot {
  label: string;
  rawPath: string;
}

export interface FileReaderProjectLike {
  readonly projectRootPath?: string | null;
  readonly projectDisplayName?: string | null;
  readonly projectCustomName?: string | null;
}

export interface FileReaderPaseoLike {
  readonly projects?: {
    list(): Promise<{ readonly projects?: readonly FileReaderProjectLike[] }>;
  };
}

export interface ReadLinkedFileOptions {
  readonly paseo?: Pick<PluginHandlerContext["paseo"], "projects"> | FileReaderPaseoLike;
  readonly extraAllowedRoots?: readonly string[];
}

const DENIED_BASENAMES = new Set([
  ".env",
  ".envrc",
  "secrets.env",
  "push-tokens.json",
  "credentials",
  "credentials.json",
  ".credentials.json",
  ".git-credentials",
  "auth.json",
  "local-credential",
  "daemon-keypair.json",
  "worker-owner-endpoint.json",
  "hosts.json",
  "paseo.db",
  "paseo.db-wal",
  "paseo.db-shm",
  ".netrc",
  ".npmrc",
  ".pypirc",
  "id_rsa",
  "id_dsa",
  "id_ed25519",
  "id_ecdsa",
  "id_ed25519_sk",
  "id_ecdsa_sk",
]);

const DENIED_SEGMENTS = new Set([
  ".git",
  ".ssh",
  ".gnupg",
  ".aws",
  ".kube",
  ".docker",
  ".paseo",
  ".codex",
  ".claude",
  ".gemini",
  ".omp",
  ".pi",
  "plugin-data",
]);

const DENIED_KEY_EXTENSION_PATTERN =
  /(?:\.(?:pem|key|p12|pfx|p8|ppk|jks|keystore|kdbx))(?:$|\.)/i;
const DENIED_PRIVATE_KEY_BASENAME_PATTERN =
  /^id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?(?:\.|$)/i;
const DENIED_CREDENTIAL_FILENAME_PATTERN =
  /(?:secret|credential|service[-_]?account)/i;
const DENIED_CREDENTIAL_SUFFIX_PATTERN =
  /\.(?:json|ya?ml|toml|env|txt|ini|cfg)$/i;

const EXTENSION_LANGUAGES: Record<string, string> = {
  ".md": "markdown",
  ".mdx": "markdown",
  ".ts": "typescript",
  ".tsx": "tsx",
  ".js": "javascript",
  ".jsx": "jsx",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".py": "python",
  ".json": "json",
  ".yaml": "yaml",
  ".yml": "yaml",
  ".toml": "toml",
  ".sh": "bash",
  ".zsh": "bash",
  ".sql": "sql",
  ".html": "html",
  ".css": "css",
  ".xml": "xml",
};

function expandUserPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return "";
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return resolve(homedir(), trimmed.slice(2));
  }
  return isAbsolute(trimmed) ? resolve(trimmed) : "";
}

function isInternalPluginDataPath(candidatePath: string): boolean {
  const normalized = resolve(candidatePath);
  return (
    normalized.includes(INTERNAL_PLUGIN_DATA_SEGMENT) ||
    normalized.endsWith(`${sep}plugin-data`)
  );
}

async function buildAllowedRoots(options?: ReadLinkedFileOptions): Promise<AllowedRoot[]> {
  const seen = new Set<string>();
  const roots: AllowedRoot[] = [];

  const addRoot = (rawPath: string, label?: string | null) => {
    const expanded = expandUserPath(rawPath);
    if (!expanded || seen.has(expanded) || isInternalPluginDataPath(expanded)) return;
    seen.add(expanded);
    roots.push({
      label: label?.trim() || basename(expanded) || expanded,
      rawPath: expanded,
    });
  };

  if (options?.paseo?.projects?.list) {
    try {
      const listed = await options.paseo.projects.list();
      for (const project of listed?.projects ?? []) {
        const rootPath = project.projectRootPath?.trim();
        if (!rootPath) continue;
        addRoot(rootPath, project.projectCustomName || project.projectDisplayName);
      }
    } catch {
      // Fall back to explicitly configured roots if project discovery fails.
    }
  }

  for (const extra of options?.extraAllowedRoots ?? []) {
    addRoot(extra);
  }

  return roots;
}

function isWithinRoot(candidatePath: string, rootPath: string): boolean {
  const rel = relative(rootPath, candidatePath);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

export function isSensitivePath(filePath: string): boolean {
  if (isInternalPluginDataPath(filePath)) return true;

  const segments = filePath.split(sep).filter(Boolean);
  for (const seg of segments) {
    if (DENIED_SEGMENTS.has(seg.toLowerCase())) return true;
  }

  const name = basename(filePath).toLowerCase();
  if (DENIED_BASENAMES.has(name)) return true;
  if (name.startsWith(".env.") || name.endsWith(".env")) return true;
  if (DENIED_PRIVATE_KEY_BASENAME_PATTERN.test(name)) return true;
  if (DENIED_KEY_EXTENSION_PATTERN.test(name)) return true;
  if (
    DENIED_CREDENTIAL_FILENAME_PATTERN.test(name) &&
    DENIED_CREDENTIAL_SUFFIX_PATTERN.test(name)
  ) {
    return true;
  }

  return false;
}

function detectLanguage(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  return EXTENSION_LANGUAGES[ext] ?? "text";
}

function errorResult(path: string, error: string): RpcOutput<typeof readLinkedFileRpc> {
  return {
    ok: false,
    title: basename(path) || "文件",
    path,
    relativePath: path,
    language: "text",
    content: "",
    truncated: false,
    lineCount: 0,
    error,
  };
}

export async function readLinkedFile(
  input: RpcInput<typeof readLinkedFileRpc>,
  options?: ReadLinkedFileOptions,
): Promise<RpcOutput<typeof readLinkedFileRpc>> {
  const requested = input.path.trim();
  if (!requested || requested.includes("\0") || !isAbsolute(requested)) {
    return errorResult(requested, "仅支持绝对路径文件链接");
  }

  const normalized = resolve(requested);
  if (isSensitivePath(normalized)) {
    return errorResult(normalized, "出于安全策略，禁止预览敏感或凭据文件");
  }

  let resolvedFilePath: string;
  try {
    resolvedFilePath = await realpath(normalized);
  } catch {
    return errorResult(normalized, "当前主机未找到该文件，请点击「打开原对话」查看");
  }

  if (isSensitivePath(resolvedFilePath)) {
    return errorResult(normalized, "出于安全策略，禁止预览敏感或凭据文件");
  }

  const roots = await buildAllowedRoots(options);
  let matchedRoot: { label: string; realRoot: string } | null = null;
  for (const root of roots) {
    let realRoot = root.rawPath;
    try {
      realRoot = await realpath(root.rawPath);
    } catch {
      realRoot = root.rawPath;
    }
    if (isInternalPluginDataPath(realRoot)) continue;
    if (isWithinRoot(resolvedFilePath, realRoot)) {
      matchedRoot = { label: root.label, realRoot };
      break;
    }
  }

  if (!matchedRoot) {
    return errorResult(normalized, "该文件路径不在允许预览的工作区范围内");
  }

  let fileStat;
  try {
    fileStat = await stat(resolvedFilePath);
  } catch {
    return errorResult(normalized, "无法读取文件信息");
  }

  if (!fileStat.isFile()) {
    return errorResult(normalized, "仅支持预览普通文本文件");
  }

  const bytesToRead = Math.min(fileStat.size, MAX_READ_BYTES);
  const buffer = Buffer.alloc(bytesToRead);
  const handle = await open(resolvedFilePath, "r");
  let bytesRead = 0;
  try {
    if (bytesToRead > 0) {
      const readRes = await handle.read(buffer, 0, bytesToRead, 0);
      bytesRead = readRes.bytesRead;
    }
  } finally {
    await handle.close();
  }

  const slice = buffer.subarray(0, bytesRead);
  const checkLen = Math.min(slice.length, BINARY_CHECK_BYTES);
  for (let i = 0; i < checkLen; i++) {
    if (slice[i] === 0) {
      return errorResult(normalized, "二进制文件不支持在收件箱内直接预览");
    }
  }

  const content = slice.toString("utf8");
  const relPath = `${matchedRoot.label}/${relative(matchedRoot.realRoot, resolvedFilePath)}`;
  const lineCount = content.length === 0 ? 0 : content.split(/\r\n|\r|\n/).length;

  return {
    ok: true,
    title: basename(resolvedFilePath),
    path: resolvedFilePath,
    relativePath: relPath,
    language: detectLanguage(resolvedFilePath),
    content,
    truncated: fileStat.size > MAX_READ_BYTES,
    lineCount,
  };
}
