import { constants as fsConstants } from "node:fs";
import { lstat, open, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import {
  DIRECT_WORKSPACE_RULE_EXTS,
  expandUserPath,
  hasPathTraversalSegment,
  isSensitiveRuleFilename,
  isWithinDirectory,
} from "./rule-file-reader";

export const BOT_RULE_FILES_MARKER = "[Paseo Bot Rule Files]";
export const BOT_ROLE_PRECEDENCE_MARKER = "[Bot Role Precedence]";
export const MAX_INJECTED_RULE_FILE_BYTES = 64 * 1024;
export const MAX_TOTAL_INJECTED_RULE_BYTES = 128 * 1024;
export const DEFAULT_RULE_INJECT_BUDGET_MS = 3_000;

const BINARY_CHECK_BYTES = 4096;
const YAML_FRONTMATTER_RE = /^---\n(?:[\s\S]*?\n)?---(?:\n|$)/;
const FENCE_LINE_RE = /^\s*(?:```|~~~)/;
const MD_LINK_TARGET_RE = /(!?\[[^\]]+\])\(([^)\s]+)\)/g;
const CLAUDE_AGENT_NAME_RE = /^[A-Za-z0-9._-]+$/;

function providerBaseId(provider: string | null | undefined): string {
  const norm = (provider ?? "").trim().toLowerCase();
  return norm.includes("/") ? norm.slice(0, norm.indexOf("/")) : norm;
}

export function isClaudeProviderId(provider: string | null | undefined): boolean {
  const base = providerBaseId(provider);
  return base === "claude" || base.startsWith("claude-");
}

function isAntigravityProviderId(provider: string): boolean {
  const base = providerBaseId(provider);
  return (
    base === "antigravity" ||
    base.startsWith("antigravity-") ||
    base === "better-paseo-antigravity" ||
    base.startsWith("better-paseo-antigravity-")
  );
}

function isCodexProviderId(provider: string): boolean {
  const base = providerBaseId(provider);
  return base === "codex" || base.startsWith("codex-");
}

function isOmpProviderId(provider: string): boolean {
  const base = providerBaseId(provider);
  return base === "omp" || base.startsWith("omp-");
}

export function normalizeInjectedRuleBody(raw: string): string {
  const withoutBom = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
  const normalized = withoutBom.replace(/\r\n/g, "\n");
  return normalized.replace(YAML_FRONTMATTER_RE, "").trim();
}

function isRelativeLinkTarget(rawTarget: string): boolean {
  return !(
    rawTarget.startsWith("#") ||
    rawTarget.startsWith("/") ||
    rawTarget.startsWith("http://") ||
    rawTarget.startsWith("https://") ||
    rawTarget.startsWith("mailto:") ||
    rawTarget.startsWith("file://")
  );
}

/**
 * Asynchronously rewrite relative Markdown links whose target exists on disk next to `sourceDir`
 * so injected rule files keep working when the agent's cwd is a different directory.
 */
export async function relocateRelativeMarkdownLinks(
  text: string,
  sourceDir: string,
  deadlineMs?: number,
): Promise<string> {
  const lines = text.split("\n");
  const candidateTargets = new Set<string>();
  let inFence = false;

  for (const line of lines) {
    if (FENCE_LINE_RE.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    for (const match of line.matchAll(MD_LINK_TARGET_RE)) {
      const rawTarget = match[2];
      if (!rawTarget || !isRelativeLinkTarget(rawTarget)) continue;
      const hashIdx = rawTarget.indexOf("#");
      const targetPath = hashIdx >= 0 ? rawTarget.slice(0, hashIdx) : rawTarget;
      if (targetPath) candidateTargets.add(resolve(sourceDir, targetPath));
    }
  }

  if (candidateTargets.size === 0) return text;
  if (deadlineMs !== undefined && Date.now() >= deadlineMs) return text;

  const existingTargets = new Set<string>();
  await Promise.all(
    Array.from(candidateTargets).map(async (resolvedTarget) => {
      try {
        await stat(resolvedTarget);
        existingTargets.add(resolvedTarget);
      } catch {
        // Missing target stays unrewritten.
      }
    }),
  );

  if (existingTargets.size === 0) return text;

  const out: string[] = [];
  inFence = false;
  for (const line of lines) {
    if (FENCE_LINE_RE.test(line)) {
      inFence = !inFence;
      out.push(line);
      continue;
    }
    if (inFence) {
      out.push(line);
      continue;
    }
    const rewritten = line.replace(MD_LINK_TARGET_RE, (full, label: string, rawTarget: string) => {
      if (!isRelativeLinkTarget(rawTarget)) return full;
      const hashIdx = rawTarget.indexOf("#");
      const targetPath = hashIdx >= 0 ? rawTarget.slice(0, hashIdx) : rawTarget;
      const suffix = hashIdx >= 0 ? rawTarget.slice(hashIdx) : "";
      if (!targetPath) return full;
      const resolved = resolve(sourceDir, targetPath);
      if (!existingTargets.has(resolved)) return full;
      return `${label}(${resolved}${suffix})`;
    });
    out.push(rewritten);
  }
  return out.join("\n");
}

async function readSafeTextFile(
  resolvedFile: string,
  maxBytes: number,
  oversized?: () => void,
): Promise<string | null> {
  let expectedStat: Awaited<ReturnType<typeof lstat>>;
  try {
    expectedStat = await lstat(resolvedFile);
  } catch {
    return null;
  }
  if (!expectedStat.isFile()) return null;

  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    const openFlags =
      fsConstants.O_RDONLY |
      (typeof fsConstants.O_NONBLOCK === "number" ? fsConstants.O_NONBLOCK : 0) |
      (typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0);
    handle = await open(resolvedFile, openFlags);
    const info = await handle.stat();
    if (!info.isFile()) return null;
    if (info.dev !== expectedStat.dev || info.ino !== expectedStat.ino) return null;
    if (info.size > maxBytes) oversized?.();
    if (info.size <= 0 || info.size > maxBytes) return null;

    const buf = Buffer.alloc(maxBytes + 1);
    let totalRead = 0;
    while (totalRead < buf.length) {
      const { bytesRead } = await handle.read(buf, totalRead, buf.length - totalRead, null);
      if (bytesRead <= 0) break;
      totalRead += bytesRead;
      if (totalRead > maxBytes) return null;
    }
    if (totalRead <= 0 || totalRead > maxBytes) return null;

    const slice = buf.subarray(0, totalRead);
    const checkLen = Math.min(slice.length, BINARY_CHECK_BYTES);
    for (let i = 0; i < checkLen; i += 1) {
      if (slice[i] === 0) return null;
    }
    return slice.toString("utf8");
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function resolveNativeWorkspaceRulePaths(
  cwd: string,
  provider: string,
): Promise<Set<string>> {
  const result = new Set<string>();
  const trimmedCwd = cwd.trim();
  if (!trimmedCwd) return result;

  if (isCodexProviderId(provider)) {
    // Codex loads AGENTS.override.md exclusively when non-empty in a directory, ignoring AGENTS.md.
    const overrideCandidate = join(trimmedCwd, "AGENTS.override.md");
    try {
      const resolvedOverride = await realpath(overrideCandidate);
      const overrideStat = await stat(resolvedOverride);
      if (overrideStat.isFile() && overrideStat.size > 0) {
        result.add(resolvedOverride);
        return result;
      }
    } catch {
      // Fall through to AGENTS.md.
    }
    try {
      result.add(await realpath(join(trimmedCwd, "AGENTS.md")));
    } catch {
      // Absent.
    }
    return result;
  }

  const candidates: string[] = [];
  if (isAntigravityProviderId(provider)) {
    candidates.push("AGENTS.md", "GEMINI.md");
  } else if (isOmpProviderId(provider)) {
    candidates.push("AGENTS.md");
  } else if (isClaudeProviderId(provider)) {
    candidates.push("CLAUDE.md");
  }

  for (const name of candidates) {
    try {
      result.add(await realpath(join(trimmedCwd, name)));
    } catch {
      // File absent or unreadable; nothing to deduplicate.
    }
  }
  return result;
}

async function readNativeClaudeAgentDefinition(
  claudeAgent: string,
  cwd: string,
  resolvedHome: string,
): Promise<{ resolvedPath: string; normalizedBody: string } | null> {
  if (!CLAUDE_AGENT_NAME_RE.test(claudeAgent)) return null;

  // Claude Code resolves project-level `.claude/agents/<name>.md` before user-level `~/.claude/agents/<name>.md`.
  const searchCandidates: Array<{ path: string; root: string }> = [];
  if (cwd.trim()) {
    let resolvedCwd: string;
    try {
      resolvedCwd = await realpath(cwd.trim());
    } catch {
      resolvedCwd = resolve(cwd.trim());
    }
    searchCandidates.push({
      path: join(resolvedCwd, ".claude", "agents", `${claudeAgent}.md`),
      root: resolvedCwd,
    });
  }
  searchCandidates.push({
    path: join(resolvedHome, ".claude", "agents", `${claudeAgent}.md`),
    root: resolvedHome,
  });

  for (const candidate of searchCandidates) {
    let resolvedPath: string;
    try {
      resolvedPath = await realpath(candidate.path);
    } catch {
      continue;
    }
    if (
      !isWithinDirectory(resolvedPath, candidate.root) &&
      !isWithinDirectory(resolvedPath, resolvedHome)
    ) {
      continue;
    }
    const raw = await readSafeTextFile(resolvedPath, MAX_INJECTED_RULE_FILE_BYTES);
    if (!raw) return null;
    const normalizedBody = normalizeInjectedRuleBody(raw);
    if (!normalizedBody) return null;
    return { resolvedPath, normalizedBody };
  }
  return null;
}

export interface StampedClaudeAgent {
  readonly agent: string;
  readonly provider: string;
}

export function parseStampedClaudeAgent(raw: unknown): StampedClaudeAgent | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as { agent?: unknown; provider?: unknown };
  const agent = typeof obj.agent === "string" ? obj.agent.trim() : "";
  const provider = typeof obj.provider === "string" ? obj.provider.trim() : "";
  if (!agent || !provider || !CLAUDE_AGENT_NAME_RE.test(agent)) return null;
  return { agent, provider };
}

export type RuleIssue = "timeout" | "skipped_rule" | "oversized_rule";

export interface BuildBotDynamicRulePromptParams {
  readonly onIssue?: (issue: RuleIssue, index?: number) => void;
  readonly ruleFiles: readonly string[];
  readonly provider: string;
  readonly cwd: string;
  readonly effectiveWorkspaceDir: string;
  readonly claudeAgent: string | null;
  readonly claudeAgentActive: boolean;
  readonly homeDir?: string;
  readonly budgetMs?: number;
}

async function buildBotDynamicRulePromptInner(
  params: BuildBotDynamicRulePromptParams,
  deadlineMs: number,
): Promise<string | null> {
  if (params.ruleFiles.length === 0) return null;

  const homeDir = params.homeDir ?? homedir();
  let resolvedHome: string;
  try {
    resolvedHome = await realpath(homeDir);
  } catch {
    resolvedHome = resolve(homeDir);
  }

  let realWorkspaceDir: string | null = null;
  if (params.effectiveWorkspaceDir.trim()) {
    try {
      realWorkspaceDir = await realpath(params.effectiveWorkspaceDir);
    } catch {
      realWorkspaceDir = resolve(params.effectiveWorkspaceDir);
    }
  }

  const isClaude = isClaudeProviderId(params.provider);
  const nativeWorkspacePaths = await resolveNativeWorkspaceRulePaths(params.cwd, params.provider);
  const claudeAgentActive = Boolean(isClaude && params.claudeAgent && params.claudeAgentActive);
  const nativeClaudeAgent = claudeAgentActive
    ? await readNativeClaudeAgentDefinition(params.claudeAgent!, params.cwd, resolvedHome)
    : null;

  const seenRealpaths = new Set<string>();
  const sections: string[] = [];
  let totalBytes = 0;

  for (const [index, rawEntry] of params.ruleFiles.entries()) {
    const skipped = () => params.onIssue?.("skipped_rule", index);
    if (Date.now() >= deadlineMs) {
      params.onIssue?.("timeout");
      console.warn("[paseo-ask-inbox] Dynamic bot rule injection hit time budget; truncating remaining rule files");
      break;
    }

    const raw = rawEntry.trim();
    if (!raw || raw.includes("\0") || hasPathTraversalSegment(raw)) {
      skipped();
      continue;
    }

    const expanded = expandUserPath(raw, resolvedHome);
    if (!expanded) {
      skipped();
      continue;
    }

    let resolvedFile: string;
    try {
      resolvedFile = await realpath(expanded);
    } catch {
      skipped();
      continue;
    }

    if (seenRealpaths.has(resolvedFile)) continue;
    seenRealpaths.add(resolvedFile);

    const insideOwnWorkspace = Boolean(
      realWorkspaceDir && isWithinDirectory(resolvedFile, realWorkspaceDir),
    );
    const insideHome = isWithinDirectory(resolvedFile, resolvedHome);
    if (!insideHome && !insideOwnWorkspace) {
      skipped();
      continue;
    }

    if (!DIRECT_WORKSPACE_RULE_EXTS.has(extname(resolvedFile).toLowerCase())) {
      skipped();
      continue;
    }
    if (isSensitiveRuleFilename(resolvedFile, insideOwnWorkspace)) {
      skipped();
      continue;
    }
    if (nativeWorkspacePaths.has(resolvedFile)) continue;

    let oversized = false;
    const rawText = await readSafeTextFile(resolvedFile, MAX_INJECTED_RULE_FILE_BYTES, () => { oversized = true; });
    if (!rawText) {
      params.onIssue?.(oversized ? "oversized_rule" : "skipped_rule", index);
      continue;
    }

    const normalizedBody = normalizeInjectedRuleBody(rawText);
    if (!normalizedBody) {
      skipped();
      continue;
    }

    if (
      nativeClaudeAgent &&
      (resolvedFile === nativeClaudeAgent.resolvedPath ||
        normalizedBody === nativeClaudeAgent.normalizedBody)
    ) {
      continue;
    }

    const relocated = await relocateRelativeMarkdownLinks(
      normalizedBody,
      dirname(resolvedFile),
      deadlineMs,
    );
    const section = `<!-- Bot rule file: ${resolvedFile} -->\n${relocated}`;
    const sectionBytes = Buffer.byteLength(section, "utf8");
    if (totalBytes + sectionBytes > MAX_TOTAL_INJECTED_RULE_BYTES) {
      params.onIssue?.("oversized_rule", index);
      continue;
    }
    sections.push(section);
    totalBytes += sectionBytes;
  }

  if (sections.length === 0) return null;

  const headerParts: string[] = [BOT_RULE_FILES_MARKER];
  if (isClaude && params.claudeAgent && !claudeAgentActive) {
    headerParts.push(
      `${BOT_ROLE_PRECEDENCE_MARKER} Operate strictly under this Bot's injected instructions and rule files below, overriding any default user-level agent preset.`,
    );
  }
  return `${headerParts.join("\n")}\n\n${sections.join("\n\n---\n\n")}`;
}

export async function buildBotDynamicRulePrompt(
  params: BuildBotDynamicRulePromptParams,
): Promise<string | null> {
  const budgetMs = Math.max(50, params.budgetMs ?? DEFAULT_RULE_INJECT_BUDGET_MS);
  const deadlineMs = Date.now() + budgetMs;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      buildBotDynamicRulePromptInner(params, deadlineMs),
      new Promise<null>((resolveTimeout) => {
        timer = setTimeout(() => {
          params.onIssue?.("timeout");
          console.warn(
            `[paseo-ask-inbox] Dynamic bot rule injection exceeded ${budgetMs}ms budget; skipping rule files for this open`,
          );
          resolveTimeout(null);
        }, budgetMs);
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}
