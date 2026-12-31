import { open, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, relative, resolve, sep } from "node:path";
import type { BotRecord, BotRuleFilePreview } from "../../shared/bots";
import type { FileReaderPaseoLike } from "../file-reader";

const MAX_RULE_FILE_BYTES = 256 * 1024;
const BINARY_CHECK_BYTES = 4096;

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
  "assistants.json",
  "bots.json",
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

const ALWAYS_DENIED_SEGMENTS = new Set([
  ".git",
  ".ssh",
  ".gnupg",
  ".aws",
  ".kube",
  ".docker",
  ".codex",
  ".claude",
  ".gemini",
  ".omp",
  ".pi",
]);

const EXTERNAL_DENIED_SEGMENTS = new Set([".paseo", "plugin-data"]);

const DENIED_KEY_EXTENSION_PATTERN =
  /(?:\.(?:pem|key|p12|pfx|p8|ppk|jks|keystore|kdbx))(?:$|\.)/i;
const DENIED_PRIVATE_KEY_BASENAME_PATTERN =
  /^id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?(?:\.|$)/i;
const DENIED_CREDENTIAL_FILENAME_PATTERN =
  /(?:secret|credential|service[-_]?account)/i;
const DENIED_CREDENTIAL_SUFFIX_PATTERN =
  /\.(?:json|ya?ml|toml|env|txt|ini|cfg)$/i;

export const DIRECT_WORKSPACE_RULE_EXTS = new Set([".md", ".mdx", ".txt"]);

const EXTENSION_LANGUAGES: Record<string, string> = {
  ".md": "markdown",
  ".mdx": "markdown",
  ".txt": "text",
  ".json": "json",
  ".yaml": "yaml",
  ".yml": "yaml",
  ".toml": "toml",
};

export function expandUserPath(rawPath: string, homeDir: string = homedir()): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return "";
  if (trimmed === "~") return homeDir;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return resolve(homeDir, trimmed.slice(2));
  }
  return isAbsolute(trimmed) ? resolve(trimmed) : "";
}

export function hasPathTraversalSegment(rawPath: string): boolean {
  return /(?:^|[\\/])\.\.(?:$|[\\/])/.test(rawPath);
}

export function isWithinDirectory(candidatePath: string, rootPath: string): boolean {
  const rel = relative(rootPath, candidatePath);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

export function isSensitiveRuleFilename(filePath: string, insideOwnWorkspace: boolean): boolean {
  const segments = filePath.split(sep).filter(Boolean);
  for (const seg of segments) {
    const lower = seg.toLowerCase();
    if (ALWAYS_DENIED_SEGMENTS.has(lower)) return true;
    if (!insideOwnWorkspace && EXTERNAL_DENIED_SEGMENTS.has(lower)) return true;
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

function fail(path: string, error: string): BotRuleFilePreview {
  return {
    ok: false,
    path,
    title: basename(path) || "规则文件",
    relativePath: path,
    language: "text",
    content: "",
    truncated: false,
    lineCount: 0,
    error,
  };
}

export async function readBotRuleFile(params: {
  readonly bot: Pick<BotRecord, "id" | "ruleFiles">;
  readonly requestedPath: string;
  readonly effectiveWorkspaceDir: string;
  readonly paseo?: FileReaderPaseoLike;
  readonly extraAllowedRoots?: readonly string[];
}): Promise<BotRuleFilePreview> {
  const raw = params.requestedPath.trim();
  if (!raw || raw.includes("\0") || hasPathTraversalSegment(raw)) {
    return fail(raw, "无效的规则文件路径");
  }

  const expandedRequested = expandUserPath(raw);
  if (!expandedRequested) {
    return fail(raw, "规则文件必须使用绝对路径或 ~/ 路径");
  }

  let resolvedTarget: string;
  try {
    resolvedTarget = await realpath(expandedRequested);
  } catch {
    return fail(raw, "当前主机未找到该规则文件");
  }

  let realWorkspaceDir: string | null = null;
  if (params.effectiveWorkspaceDir) {
    try {
      realWorkspaceDir = await realpath(params.effectiveWorkspaceDir);
    } catch {
      realWorkspaceDir = resolve(params.effectiveWorkspaceDir);
    }
  }

  const insideOwnWorkspace = Boolean(
    realWorkspaceDir && isWithinDirectory(resolvedTarget, realWorkspaceDir),
  );

  // Authorize only paths explicitly registered on the Bot OR direct text/Markdown files in the Bot's workspaceDir.
  let registeredOnBot = false;
  for (const configured of params.bot.ruleFiles) {
    const expandedConfigured = expandUserPath(configured);
    if (!expandedConfigured) continue;
    let resolvedConfigured = expandedConfigured;
    try {
      resolvedConfigured = await realpath(expandedConfigured);
    } catch {
      // Keep lexical resolution as fallback.
    }
    if (resolvedConfigured === resolvedTarget) {
      registeredOnBot = true;
      break;
    }
  }

  const isDirectWorkspaceRule =
    insideOwnWorkspace &&
    realWorkspaceDir !== null &&
    !relative(realWorkspaceDir, resolvedTarget).includes(sep) &&
    DIRECT_WORKSPACE_RULE_EXTS.has(extname(resolvedTarget).toLowerCase());

  if (!registeredOnBot && !isDirectWorkspaceRule) {
    return fail(raw, "该路径未挂载在此 Bot 的规则列表中");
  }

  if (isSensitiveRuleFilename(resolvedTarget, insideOwnWorkspace)) {
    return fail(raw, "出于安全策略，禁止预览敏感或凭据文件");
  }

  // Verify the resolved target remains inside allowed roots (Bot workspaceDir, Paseo projects, or extraAllowedRoots).
  const allowedRoots: Array<{ label: string; realRoot: string }> = [];
  if (realWorkspaceDir) {
    allowedRoots.push({ label: basename(realWorkspaceDir) || "workspace", realRoot: realWorkspaceDir });
  }
  if (params.paseo?.projects?.list) {
    try {
      const listed = await params.paseo.projects.list();
      for (const project of listed?.projects ?? []) {
        const root = project.projectRootPath?.trim();
        if (!root) continue;
        const expanded = expandUserPath(root);
        if (!expanded) continue;
        let realRoot = expanded;
        try {
          realRoot = await realpath(expanded);
        } catch {
          realRoot = expanded;
        }
        allowedRoots.push({
          label: project.projectCustomName?.trim() || project.projectDisplayName?.trim() || basename(realRoot),
          realRoot,
        });
      }
    } catch {
      // Continue with Bot workspaceDir + extraAllowedRoots.
    }
  }
  for (const extra of params.extraAllowedRoots ?? []) {
    const expanded = expandUserPath(extra);
    if (!expanded) continue;
    let realRoot = expanded;
    try {
      realRoot = await realpath(expanded);
    } catch {
      realRoot = expanded;
    }
    allowedRoots.push({ label: basename(realRoot) || realRoot, realRoot });
  }

  const matchedRoot = allowedRoots.find((root) => isWithinDirectory(resolvedTarget, root.realRoot));
  if (!matchedRoot) {
    return fail(raw, "该规则文件不在允许预览的工作区或项目目录范围内");
  }

  let fileStat;
  try {
    fileStat = await stat(resolvedTarget);
  } catch {
    return fail(raw, "无法读取规则文件信息");
  }
  if (!fileStat.isFile()) {
    return fail(raw, "仅支持预览普通文本文件");
  }

  const bytesToRead = Math.min(fileStat.size, MAX_RULE_FILE_BYTES);
  const buffer = Buffer.alloc(bytesToRead);
  const handle = await open(resolvedTarget, "r");
  let bytesRead = 0;
  try {
    if (bytesToRead > 0) {
      const res = await handle.read(buffer, 0, bytesToRead, 0);
      bytesRead = res.bytesRead;
    }
  } finally {
    await handle.close();
  }

  const slice = buffer.subarray(0, bytesRead);
  const checkLen = Math.min(slice.length, BINARY_CHECK_BYTES);
  for (let i = 0; i < checkLen; i += 1) {
    if (slice[i] === 0) {
      return fail(raw, "二进制文件不支持预览");
    }
  }

  const content = slice.toString("utf8");
  const ext = extname(resolvedTarget).toLowerCase();
  const relPath = `${matchedRoot.label}/${relative(matchedRoot.realRoot, resolvedTarget)}`;
  const lineCount = content.length === 0 ? 0 : content.split(/\r\n|\r|\n/).length;

  return {
    ok: true,
    path: resolvedTarget,
    title: basename(resolvedTarget),
    relativePath: relPath,
    language: EXTENSION_LANGUAGES[ext] ?? "text",
    content,
    truncated: fileStat.size > MAX_RULE_FILE_BYTES,
    lineCount,
  };
}
