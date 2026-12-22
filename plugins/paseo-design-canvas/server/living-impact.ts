import { createHash } from "node:crypto";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import {
  type CanvasFile,
  hasLivingTracking,
  isOpen,
  type LivingArtboardKind,
  type LivingImpactSummary,
  livingImpactSummarySchema,
  type LivingRuntimeStatus,
  type LivingSummaryRun,
  type Manifest,
  safeWatchPathSchema,
} from "../shared/design";
import type { LivingArtboardImpact, LivingFilteredPath, LivingFilteredReason, LivingImpactReport } from "../shared/rpc";
import { type DesignCanvasConfig, isDisallowedLivingModelTarget } from "../shared/settings";
import { parseImageDimensions } from "./assets";
import {
  type CommandRunner,
  defaultCommandRunner,
  detectDefaultBranchFromGit,
  detectGitHubRepo,
  getBoundRepoNodeId,
} from "./github-guard";
import { hasUnresolvedConflict } from "./github-sync";
import {
  APPLYABLE_CANDIDATE_STATUSES,
  evaluateAutoInstallSafety,
  evaluateLivingExecutionAuth,
  isLivingCandidateReady,
  matchWatchPath,
  matchWatchPaths,
} from "./living";
import { resolvePaseoHome } from "./paths";
import * as store from "./store";
import { captureDesignSnapshot } from "./sync-bundle";
import type { PaseoApi } from "./workspace";

const MAX_HTML_INSPECT_BYTES = 2 * 1024 * 1024;
const MAX_IMAGE_HEADER_BYTES = 64 * 1024;
const MAX_DIFF_INSPECT_BYTES = 256 * 1024;
const MAX_SUMMARY_FILE_BYTES = 64 * 1024;
const COMMIT_SHA_RE = /^[a-f0-9]{7,40}$/;

const RASTER_EXTS: ReadonlySet<string> = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const LIGHTWEIGHT_MODEL_RE = /(^|[-_./:\s])(helium|flash|mini|haiku|nano|lite|fast|spark|small)([-_./:\s0-9]|$)/i;
const SMART_ROUTER_PROVIDER = "smart-router";

const SUCCESS_AGENT_STATUSES: ReadonlySet<string> = new Set(["idle", "completed", "stopped", "archived"]);
const FAILED_AGENT_STATUSES: ReadonlySet<string> = new Set(["failed", "error", "cancelled", "closed"]);

function within(base: string, target: string): boolean {
  const rel = path.relative(base, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function isSmartRouterModelUnavailable(model: { description?: string | null; label?: string | null }): boolean {
  const text = `${model.label ?? ""} ${model.description ?? ""}`.toLowerCase();
  return /unavailable|不可用|无可用|no healthy|exhausted|disabled/.test(text);
}

export interface LivingModelOption {
  value: string;
  label: string;
  description: string | null;
  isRoute: boolean;
}

export interface ResolvedLivingModel {
  provider: string;
  label: string;
  isRoute: boolean;
}

/**
 * Lists all compliant lightweight Living Design model options available on this host.
 * Strictly excludes `smart-router/design` and every Opus model or route resolving to Opus.
 */
export async function listAllowedLivingModels(paseo: PaseoApi): Promise<{
  autoResolved: string | null;
  autoError: string | null;
  options: LivingModelOption[];
}> {
  const snap = await paseo.providers.snapshot().catch(() => null);
  const options: LivingModelOption[] = [];

  for (const entry of snap?.entries ?? []) {
    if (!entry.enabled || !entry.models?.length) continue;
    if (entry.status === "unavailable" || entry.status === "error") continue;
    const isRouter = entry.provider === SMART_ROUTER_PROVIDER;
    for (const m of entry.models) {
      if (!m.id || m.isSelectable === false) continue;
      if (isRouter && isSmartRouterModelUnavailable(m)) continue;
      const value = `${entry.provider}/${m.id}`;
      if (
        isDisallowedLivingModelTarget({
          provider: entry.provider,
          model: m.id,
          value,
          label: m.label,
          description: m.description,
        })
      ) {
        continue;
      }
      options.push({
        value,
        label: m.label?.trim() || value,
        description: m.description?.trim() ?? null,
        isRoute: isRouter,
      });
    }
  }

  // Sort Smart Router lightweight routes first (`mechanical`, `general`), then native lightweight models, then other compliant models.
  const rank = (opt: LivingModelOption): number => {
    const low = opt.value.toLowerCase();
    if (low === "smart-router/mechanical") return 0;
    if (low === "smart-router/general") return 1;
    if (opt.isRoute) return 4;
    if (LIGHTWEIGHT_MODEL_RE.test(`${opt.value} ${opt.label}`)) return 2;
    return 3;
  };
  options.sort((a, b) => rank(a) - rank(b) || a.label.localeCompare(b.label));

  // Keep the settings dropdown focused on genuinely lightweight options (routes + lightweight native models)
  // so heavy/orchestrator models do not flood or overflow the picker; only fall back to other non-Opus models
  // when no lightweight options exist on the host.
  const focused = options.filter((opt) => rank(opt) <= 2);
  const filteredOptions = (focused.length > 0 ? focused : options.slice(0, 6)).slice(0, 12);

  let autoResolved: string | null = null;
  let autoError: string | null = null;
  try {
    const picked = await resolveLivingModelConfig(paseo, { livingModelRoute: "auto" } as DesignCanvasConfig, snap);
    autoResolved = picked.provider;
  } catch (err) {
    autoError = err instanceof Error ? err.message : String(err);
  }
  return { autoResolved, autoError, options: filteredOptions };
}

/**
 * Resolves a compliant lightweight model/route for Living Design summary & incremental HTML refresh.
 * Hard-blocks `smart-router/design` and any Opus model/route, defaults to `smart-router/mechanical`,
 * falls back to `smart-router/general` -> native lightweight models -> compliant non-Opus models,
 * and never falls back to arbitrary `feature`/`bug`/`design` routes.
 */
export async function resolveLivingModelConfig(
  paseo: PaseoApi,
  config: Pick<DesignCanvasConfig, "livingModelRoute">,
  cachedSnap?: Awaited<ReturnType<PaseoApi["providers"]["snapshot"]>> | null,
): Promise<ResolvedLivingModel> {
  const requested = (config.livingModelRoute || "auto").trim();
  if (requested !== "auto" && isDisallowedLivingModelTarget({ value: requested })) {
    throw new Error(
      `Living Design model "${requested}" is disallowed by policy: design / Opus routes cannot be used for Living sync or summaries. Choose smart-router/mechanical, smart-router/general, or another lightweight model.`,
    );
  }

  const snap = cachedSnap !== undefined ? cachedSnap : await paseo.providers.snapshot().catch(() => null);
  const entries = (snap?.entries ?? []).filter(
    (entry) => entry.enabled && entry.status !== "unavailable" && entry.status !== "error" && (entry.models?.length ?? 0) > 0,
  );

  type Candidate = {
    provider: string;
    model: string;
    value: string;
    label: string;
    description: string | null;
    isDefault: boolean;
    isRouter: boolean;
    disallowed: boolean;
    unavailable: boolean;
  };

  const candidates: Candidate[] = [];
  for (const entry of entries) {
    const isRouter = entry.provider === SMART_ROUTER_PROVIDER;
    for (const m of entry.models ?? []) {
      if (!m.id || m.isSelectable === false) continue;
      const value = `${entry.provider}/${m.id}`;
      candidates.push({
        provider: entry.provider,
        model: m.id,
        value,
        label: m.label?.trim() || value,
        description: m.description?.trim() ?? null,
        isDefault: Boolean(m.isDefault),
        isRouter,
        disallowed: isDisallowedLivingModelTarget({
          provider: entry.provider,
          model: m.id,
          value,
          label: m.label,
          description: m.description,
        }),
        unavailable: isRouter && isSmartRouterModelUnavailable(m),
      });
    }
  }

  if (requested !== "auto") {
    const exact = candidates.find((c) => c.value.toLowerCase() === requested.toLowerCase());
    if (!exact) {
      throw new Error(
        `Configured Living Design model "${requested}" is not currently available on this host. Switch Living model to Auto or pick an available lightweight model in Design Canvas settings.`,
      );
    }
    if (exact.disallowed) {
      throw new Error(
        `Configured Living Design model "${requested}" currently resolves to a disallowed design/Opus model ("${exact.label}"). Switch to a compliant lightweight model.`,
      );
    }
    if (exact.unavailable) {
      throw new Error(
        `Configured Living Design route "${requested}" is currently unavailable (${exact.description ?? "no healthy target"}).`,
      );
    }
    return { provider: exact.value, label: exact.label, isRoute: exact.isRouter };
  }

  const usable = candidates.filter((c) => !c.disallowed && !c.unavailable);

  // 1. Prefer smart-router/mechanical, then smart-router/general (never arbitrary feature/bug/design).
  const mechanical = usable.find((c) => c.isRouter && c.model.toLowerCase() === "mechanical");
  if (mechanical) return { provider: mechanical.value, label: mechanical.label, isRoute: true };

  const general = usable.find((c) => c.isRouter && c.model.toLowerCase() === "general");
  if (general) return { provider: general.value, label: general.label, isRoute: true };

  // 2. Native lightweight tier (helium / flash / mini / haiku / nano / lite / fast / small).
  const nativeUsable = usable.filter((c) => !c.isRouter);
  const lightweight = nativeUsable.find((c) => LIGHTWEIGHT_MODEL_RE.test(`${c.model} ${c.label}`));
  if (lightweight) return { provider: lightweight.value, label: lightweight.label, isRoute: false };

  // 3. Any compliant non-Opus native model (prefer default non-Anthropic first).
  const nonAnthropic = nativeUsable.filter((c) => c.provider.toLowerCase() !== "claude");
  const picked =
    nonAnthropic.find((c) => c.isDefault) ??
    nonAnthropic[0] ??
    nativeUsable.find((c) => c.isDefault) ??
    nativeUsable[0];
  if (picked) return { provider: picked.value, label: picked.label, isRoute: false };

  throw new Error(
    "No compliant lightweight non-Opus model is available on this host for Living Design. Enable smart-router/mechanical, smart-router/general, or a lightweight native model.",
  );
}

export interface ArtboardKindResult {
  kind: "html" | "screenshot";
  source: "explicit" | "auto";
  reason: string;
}

const MAX_CSS_INSPECT_BYTES = 1024 * 1024;

function extractLocalRasterRefsFromCss(cssText: string, cssRelDir: string): string[] {
  const out: string[] = [];
  const urlRe = /url\(\s*(?:"([^"]+)"|'([^']+)'|([^)\s]+))\s*\)/gi;
  let m: RegExpExecArray | null;
  while ((m = urlRe.exec(cssText)) !== null) {
    const raw = (m[1] ?? m[2] ?? m[3] ?? "").trim();
    if (!raw || /^(?:https?:|data:|blob:|mailto:|#)/i.test(raw)) continue;
    const clean = raw.split(/[?#]/)[0] ?? "";
    const ext = path.extname(clean).toLowerCase();
    if (!RASTER_EXTS.has(ext)) continue;
    out.push(cssRelDir ? path.posix.normalize(path.posix.join(cssRelDir, clean)) : clean);
  }
  return out;
}

/**
 * Classifies an artboard as `html` (incrementally refreshable by lightweight LLM) or `screenshot`
 * (real device/simulator capture that must NEVER be overwritten with generated HTML).
 * Inspects `<img src>`, inline `<style>` / `style="..."` CSS `url(...)`, and linked local `.css`
 * stylesheets across WebP, PNG, JPEG, and GIF headers, failing conservatively to `screenshot`.
 */
export async function classifyArtboardKind(
  designDir: string,
  htmlFile: string,
  explicitKind?: LivingArtboardKind,
): Promise<ArtboardKindResult> {
  if (explicitKind === "html" || explicitKind === "screenshot") {
    return {
      kind: explicitKind,
      source: "explicit",
      reason: explicitKind === "screenshot" ? "Marked as screenshot artboard" : "Marked as HTML artboard",
    };
  }

  let html: string;
  let realDesignDir: string;
  try {
    realDesignDir = await realpath(designDir);
    const full = path.join(realDesignDir, htmlFile);
    const st = await lstat(full);
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_HTML_INSPECT_BYTES) {
      return {
        kind: "screenshot",
        source: "auto",
        reason: "HTML could not be safely inspected; treated conservatively as screenshot",
      };
    }
    const realFull = await realpath(full);
    if (!within(realDesignDir, realFull)) {
      return {
        kind: "screenshot",
        source: "auto",
        reason: "Artboard file escapes design directory; treated conservatively as screenshot",
      };
    }
    html = await readFile(realFull, "utf8");
  } catch {
    return {
      kind: "screenshot",
      source: "auto",
      reason: "Artboard HTML unreadable; treated conservatively as screenshot",
    };
  }

  const hasScreenshotOverlay = /data-uikit-class\s*=|class\s*=\s*["'][^"']*\buikit-hit\b|data-dc-screenshot\b/i.test(html);
  const localImages: string[] = [];

  // 1. `<img src="...">` local raster images.
  const imgTagRe = /<img\b[^>]*\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/gi;
  let match: RegExpExecArray | null;
  while ((match = imgTagRe.exec(html)) !== null) {
    const rawSrc = (match[1] ?? match[2] ?? match[3] ?? "").trim();
    if (!rawSrc || /^(?:https?:|data:|blob:|mailto:|#)/i.test(rawSrc)) continue;
    const clean = rawSrc.split(/[?#]/)[0] ?? "";
    const ext = path.extname(clean).toLowerCase();
    if (RASTER_EXTS.has(ext)) {
      localImages.push(clean);
    }
  }

  // 2. Inline `<style>` and `style="..."` CSS `url(...)` local raster images (H6).
  for (const ref of extractLocalRasterRefsFromCss(html, "")) {
    localImages.push(ref);
  }

  // 3. Linked local `<link rel="stylesheet" href="...">` CSS `url(...)` local raster images (H6).
  const linkRe = /<link\b[^>]*>/gi;
  let linkMatch: RegExpExecArray | null;
  while ((linkMatch = linkRe.exec(html)) !== null) {
    const tag = linkMatch[0]!;
    if (!/\brel\s*=\s*["']?[^"'>]*stylesheet/i.test(tag)) continue;
    const hrefMatch = /\bhref\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i.exec(tag);
    const rawHref = (hrefMatch?.[1] ?? hrefMatch?.[2] ?? hrefMatch?.[3] ?? "").trim();
    if (!rawHref || /^(?:https?:|data:|blob:|mailto:|#)/i.test(rawHref)) continue;
    const cleanHref = rawHref.split(/[?#]/)[0] ?? "";
    if (!cleanHref.toLowerCase().endsWith(".css")) continue;
    const cssCandidate = path.resolve(realDesignDir, cleanHref);
    if (!within(realDesignDir, cssCandidate)) continue;
    try {
      const cssStat = await lstat(cssCandidate);
      if (cssStat.isSymbolicLink() || !cssStat.isFile() || cssStat.size > MAX_CSS_INSPECT_BYTES) continue;
      const realCss = await realpath(cssCandidate);
      if (!within(realDesignDir, realCss)) continue;
      const cssText = await readFile(realCss, "utf8");
      const cssDir = path.posix.dirname(cleanHref.replace(/\\/g, "/"));
      for (const ref of extractLocalRasterRefsFromCss(cssText, cssDir === "." ? "" : cssDir)) {
        localImages.push(ref);
      }
    } catch {
      // Missing optional stylesheet (e.g. tweaks.css before first tweak) does not block inspection.
    }
  }

  if (localImages.length === 0) {
    if (hasScreenshotOverlay) {
      return { kind: "screenshot", source: "auto", reason: "Contains screenshot overlay markers" };
    }
    return { kind: "html", source: "auto", reason: "Pure HTML/CSS artboard" };
  }

  if (hasScreenshotOverlay) {
    return {
      kind: "screenshot",
      source: "auto",
      reason: `Screenshot artboard with ${localImages.length} local image(s) and UI overlay layer`,
    };
  }

  const uniqueImgs = [...new Set(localImages)];
  let screenSizedCount = 0;
  let unreadableRasterCount = 0;

  for (const rel of uniqueImgs.slice(0, 64)) {
    const candidate = path.resolve(realDesignDir, rel);
    if (!within(realDesignDir, candidate)) {
      unreadableRasterCount += 1;
      continue;
    }
    try {
      const st = await lstat(candidate);
      if (st.isSymbolicLink() || !st.isFile()) {
        unreadableRasterCount += 1;
        continue;
      }
      const realImg = await realpath(candidate);
      if (!within(realDesignDir, realImg)) {
        unreadableRasterCount += 1;
        continue;
      }
      const raw = await readFile(realImg);
      const slice = raw.length > MAX_IMAGE_HEADER_BYTES ? raw.subarray(0, MAX_IMAGE_HEADER_BYTES) : raw;
      const dims = parseImageDimensions(path.extname(rel).toLowerCase(), slice);
      if (!dims) {
        unreadableRasterCount += 1;
        continue;
      }
      const isScreenSized =
        (dims.width >= 240 && dims.height >= 360) ||
        (dims.width >= 360 && dims.height >= 240);
      if (isScreenSized) screenSizedCount += 1;
    } catch {
      unreadableRasterCount += 1;
    }
  }

  if (screenSizedCount >= 2) {
    return {
      kind: "screenshot",
      source: "auto",
      reason: `Gallery containing ${screenSizedCount} screen-sized local images`,
    };
  }

  if (screenSizedCount === 0 && unreadableRasterCount === 0) {
    return {
      kind: "html",
      source: "auto",
      reason: "HTML artboard with small decorative/icon images",
    };
  }

  if (unreadableRasterCount > 0 && screenSizedCount === 0) {
    return {
      kind: "screenshot",
      source: "auto",
      reason: "Contains unverified local raster assets; treated conservatively as screenshot",
    };
  }

  // Exactly 1 screen-sized image: check whether the page is an authored interactive HTML prototype vs a single-screenshot showcase.
  const interactiveMatches = html.match(/<(?:input|textarea|select|form|button)\b/gi) ?? [];
  if (interactiveMatches.length >= 4) {
    return {
      kind: "html",
      source: "auto",
      reason: "Authored interactive HTML prototype with an embedded visual asset",
    };
  }
  return {
    kind: "screenshot",
    source: "auto",
    reason: "Single screen-sized local screenshot artboard",
  };
}

export interface DiffPathChange {
  path: string;
  status: string;
}

/**
 * Parses `git diff --name-status -z` output, emitting BOTH old and new paths on renames/copies
 * so files renamed out of a watched directory are never missed.
 */
export function parseNameStatusZ(stdout: string): DiffPathChange[] {
  const tokens = stdout.split("\0");
  const out: DiffPathChange[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const status = tokens[i];
    if (!status) continue;
    const code = status[0]!;
    if (code === "R" || code === "C") {
      const oldPath = tokens[i + 1];
      const newPath = tokens[i + 2];
      i += 2;
      if (oldPath) out.push({ path: oldPath, status: `${code}_OLD` });
      if (newPath) out.push({ path: newPath, status: `${code}_NEW` });
    } else {
      const filePath = tokens[i + 1];
      i += 1;
      if (filePath) out.push({ path: filePath, status });
    }
  }
  return out;
}

function parsePorcelainZPaths(stdout: string): string[] {
  const tokens = stdout.split("\0");
  const out: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i]!;
    if (entry.length < 4) continue;
    const status = entry.slice(0, 2);
    const filePath = entry.slice(3);
    if (filePath) out.push(filePath);
    if ((status[0] === "R" || status[0] === "C" || status[1] === "R" || status[1] === "C") && i + 1 < tokens.length) {
      i += 1;
      const orig = tokens[i]!;
      if (orig) out.push(orig);
    }
  }
  return out;
}

const TEST_DIR_OR_DOT_RE =
  /(?:^|\/)(?:__tests__|__mocks__|fixtures|mocks|uitests|tests)\/|(?:^|\/)[^/]*(?:Tests?|Specs?)\/|\.(?:test|spec)\.[A-Za-z0-9]+$/i;
// Case-sensitive CamelCase boundary prevents matching regular words like `Latest.tsx` or `Contest.tsx` (H5).
const TEST_CAMEL_SUFFIX_RE =
  /(?:[a-z0-9]|^|\/)(?:Test|Tests|Spec|Specs)\.(?:swift|kt|java|ts|tsx|js|jsx|py|go|rs|m|mm)$/;

function isTestOrFixturePath(filePath: string): boolean {
  return TEST_DIR_OR_DOT_RE.test(filePath) || TEST_CAMEL_SUFFIX_RE.test(filePath);
}

const DOCS_OR_CONFIG_RE = /\.(?:md|mdx|txt|lock|rst)$/i;
const DOCS_OR_CONFIG_NAMES_RE =
  /(?:^|\/)(?:LICENSE|README|CHANGELOG|CONTRIBUTING|Makefile|Dockerfile|package-lock\.json|Podfile\.lock|Package\.resolved|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|\.gitignore|\.gitattributes|\.editorconfig)$|^\.github\//i;

const SLASH_COMMENT_EXTS: ReadonlySet<string> = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".swift", ".kt", ".java",
  ".c", ".cc", ".cpp", ".h", ".m", ".mm", ".go", ".rs", ".cs", ".dart",
]);
const HASH_COMMENT_EXTS: ReadonlySet<string> = new Set([".py", ".rb", ".sh", ".bash", ".zsh", ".r", ".toml"]);
const STYLE_IMPORT_RE = /\.(?:css|scss|sass|less|styl)["']\s*;?$/i;

/**
 * Extension-aware comment/import-only detector (H5):
 * - Never filters CSS/HTML/JSON/localization files (avoids misclassifying `#hero` or `* { ... }` selectors).
 * - Never filters side-effect imports such as `import "./theme.css"`.
 */
function isCommentsOrImportsOnlyDiff(filePath: string, diffText: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  const allowSlash = SLASH_COMMENT_EXTS.has(ext);
  const allowHash = HASH_COMMENT_EXTS.has(ext);
  if (!allowSlash && !allowHash) return false;

  const lines = diffText.split("\n");
  let changedLines = 0;
  for (const line of lines) {
    if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("@@") || line.startsWith("diff ")) continue;
    if (!line.startsWith("+") && !line.startsWith("-")) continue;
    changedLines += 1;
    const body = line.slice(1).trim();
    if (body === "") continue;
    if (body.includes("`") || body.includes('"""') || body.includes("'''")) return false;
    const isLineComment = (allowSlash && body.startsWith("//")) || (allowHash && body.startsWith("#"));
    const isSingleLineBlockComment = allowSlash && body.startsWith("/*") && body.endsWith("*/");
    // Only filter explicit type-only or non-style named imports (never bare side-effect imports like `import "./a.css"`).
    const isPureImport =
      allowSlash &&
      !STYLE_IMPORT_RE.test(body) &&
      (/^(?:import\s+type\s+|export\s+type\s+)/.test(body) ||
        /^import\s+(?:[A-Za-z_$][\w$]*|\*\s+as\s+[A-Za-z_$][\w$]*)\s+from\s+["'][^"']+["']\s*;?$/.test(body) ||
        /^import\s+[A-Za-z_][A-Za-z0-9_.]*$/.test(body));
    const isPyImport = allowHash && /^(?:import\s+[A-Za-z_][\w.]*|from\s+[A-Za-z_.][\w.]*\s+import\s+[A-Za-z_][\w,\s*]*)$/.test(body);
    if (!isLineComment && !isSingleLineBlockComment && !isPureImport && !isPyImport) return false;
  }
  return changedLines > 0;
}

async function classifyChangedFile(input: {
  workspaceRoot: string;
  baseCommit: string;
  targetCommit: string;
  change: DiffPathChange;
  ignorePaths: readonly string[];
  runner: CommandRunner;
  diffCache: Map<string, boolean>;
}): Promise<{ ui: true } | { ui: false; reason: LivingFilteredReason }> {
  const filePath = input.change.path;
  if (input.ignorePaths.some((pat) => matchWatchPath(filePath, pat))) {
    return { ui: false, reason: "ignored_path" };
  }
  if (isTestOrFixturePath(filePath)) {
    return { ui: false, reason: "test_or_fixture" };
  }
  if (DOCS_OR_CONFIG_RE.test(filePath) || DOCS_OR_CONFIG_NAMES_RE.test(filePath)) {
    return { ui: false, reason: "docs_or_config" };
  }
  // Only inspect pure comment/import diffs for plain modified code files; renames, adds, deletes, and styles fail open to UI!
  if (input.change.status !== "M") {
    return { ui: true };
  }
  const cacheKey = `${input.baseCommit}..${input.targetCommit}::${filePath}`;
  let commentsOnly = input.diffCache.get(cacheKey);
  if (commentsOnly === undefined) {
    const diffRes = await input.runner
      .run("git", [
        "-C",
        input.workspaceRoot,
        "diff",
        "--unified=0",
        "--no-color",
        input.baseCommit,
        input.targetCommit,
        "--",
        filePath,
      ])
      .catch(() => ({ exitCode: 1, stdout: "", stderr: "" }));
    if (diffRes.exitCode !== 0 || diffRes.stdout.length === 0 || diffRes.stdout.length > MAX_DIFF_INSPECT_BYTES) {
      commentsOnly = false;
    } else {
      commentsOnly = isCommentsOrImportsOnlyDiff(filePath, diffRes.stdout);
    }
    input.diffCache.set(cacheKey, commentsOnly);
  }
  if (commentsOnly) {
    return { ui: false, reason: "comments_or_imports_only" };
  }
  return { ui: true };
}

/**
 * Shared target commit resolver used identically by impact analysis, candidate settlement,
 * refresh startup, and manual candidate application (H4).
 */
export async function resolveLivingTarget(input: {
  workspaceRoot: string;
  sourceBranch: string | null;
  preferredSource?: "origin" | "head" | null;
  fetchOrigin?: boolean;
  runner?: CommandRunner;
}): Promise<{
  targetCommit: string | null;
  targetSource: "origin" | "head" | "none";
  originFetched: boolean;
}> {
  const runner = input.runner ?? defaultCommandRunner;
  let originFetched = false;

  if (input.preferredSource === "head") {
    const headRev = await runner.run("git", ["-C", input.workspaceRoot, "rev-parse", "--verify", "HEAD"]);
    const headSha = headRev.exitCode === 0 && COMMIT_SHA_RE.test(headRev.stdout.trim()) ? headRev.stdout.trim() : null;
    return { targetCommit: headSha, targetSource: headSha ? "head" : "none", originFetched: false };
  }

  if (input.fetchOrigin && input.sourceBranch) {
    const fetched = await runner
      .run("git", ["-C", input.workspaceRoot, "fetch", "--no-tags", "--", "origin", input.sourceBranch])
      .catch(() => ({ exitCode: 1, stdout: "", stderr: "" }));
    originFetched = fetched.exitCode === 0;
  }

  const originRev = input.sourceBranch
    ? await runner.run("git", ["-C", input.workspaceRoot, "rev-parse", "--verify", `refs/remotes/origin/${input.sourceBranch}`])
    : { exitCode: 1, stdout: "", stderr: "" };
  const originSha =
    originRev.exitCode === 0 && COMMIT_SHA_RE.test(originRev.stdout.trim()) ? originRev.stdout.trim() : null;

  if (input.preferredSource === "origin") {
    return { targetCommit: originSha, targetSource: originSha ? "origin" : "none", originFetched };
  }

  if (originSha) {
    return { targetCommit: originSha, targetSource: "origin", originFetched };
  }
  const headRev = await runner.run("git", ["-C", input.workspaceRoot, "rev-parse", "--verify", "HEAD"]);
  const headSha = headRev.exitCode === 0 && COMMIT_SHA_RE.test(headRev.stdout.trim()) ? headRev.stdout.trim() : null;
  return {
    targetCommit: headSha,
    targetSource: headSha ? "head" : "none",
    originFetched,
  };
}

async function readVerifiedSummaryOutput(
  run: LivingSummaryRun,
): Promise<LivingImpactSummary | null> {
  try {
    const st = await lstat(run.outputPath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_SUMMARY_FILE_BYTES) return null;
    const raw = await readFile(run.outputPath, "utf8");
    const parsedJson = JSON.parse(raw) as Record<string, unknown>;
    if (!parsedJson || typeof parsedJson !== "object" || Array.isArray(parsedJson)) return null;
    if (parsedJson.runId !== run.runId || parsedJson.targetCommit !== run.targetCommit) return null;
    const validated = livingImpactSummarySchema.safeParse({
      targetCommit: run.targetCommit,
      inputHash: run.inputHash,
      generatedAt: typeof parsedJson.generatedAt === "number" ? parsedJson.generatedAt : Date.now(),
      resolvedModel: run.resolvedModel ?? null,
      overview: parsedJson.overview,
      artboards: parsedJson.artboards ?? {},
    });
    return validated.success ? validated.data : null;
  } catch {
    return null;
  }
}

export function computeSummaryInputHash(input: {
  designId: string | null;
  livingConfigHash: string;
  targetCommit: string;
  artboards: readonly LivingArtboardImpact[];
}): string {
  const payload = {
    designId: input.designId,
    livingConfigHash: input.livingConfigHash,
    targetCommit: input.targetCommit,
    artboards: input.artboards.map((b) => ({
      id: b.artboardId,
      kind: b.kind,
      status: b.status,
      reflectedCommit: b.reflectedCommit,
      uiChangedPaths: b.uiChangedPaths,
      sharedChangedPaths: b.sharedChangedPaths,
      dirtyPaths: b.dirtyPaths,
    })),
  };
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

/**
 * Pure zero-LLM per-artboard Living Design impact analyzer.
 * Separates immutable committed targets (`origin/<branch>` / `HEAD`) from local uncommitted `dirtyPaths`,
 * runs multi-baseline `--name-status -z` git diffs, filters unmistakable non-UI noise into collapsible
 * `filteredPaths`, classifies HTML vs screenshot artboards, and settles finished summary runs safely.
 */
export async function analyzeLivingImpact(input: {
  storageRoot: string;
  workspaceRoot: string;
  slug: string;
  config: DesignCanvasConfig;
  fetchOrigin?: boolean;
  paseo?: PaseoApi;
  paseoHome?: string;
  runner?: CommandRunner;
  now?: () => number;
}): Promise<LivingImpactReport> {
  const runner = input.runner ?? defaultCommandRunner;
  const now = input.now ?? Date.now;
  const paseoHome = input.paseoHome ?? resolvePaseoHome();

  const [manifestRead, canvasRead, repo] = await Promise.all([
    store.readManifest(input.storageRoot, input.slug),
    store
      .readCanvasFileStrict(input.storageRoot)
      .then((canvas) => ({ canvas, unreadable: false }))
      .catch((err) => {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        return { canvas: null, unreadable: code !== "ENOENT" && code !== "ENOTDIR" };
      }),
    detectGitHubRepo(input.workspaceRoot, { runner }).catch(() => null),
  ]);

  const manifest = manifestRead.manifest;
  const defaultBranch = repo?.defaultBranch ?? (await detectDefaultBranchFromGit(input.workspaceRoot, runner));
  const repoNodeId = repo ? await getBoundRepoNodeId(repo.repositoryId, paseoHome) : null;

  if (!manifest || !hasLivingTracking(manifest) || !manifest.living) {
    return {
      slug: input.slug,
      designId: manifest?.designId ?? null,
      livingConfigHash: null,
      liveDigest: null,
      hasLiving: false,
      livingEnabled: input.config.livingCatchupEnabled,
      scopingMode: "coarse",
      status: "fresh",
      sourceBranch: defaultBranch,
      targetSource: "none",
      reflectedCommit: null,
      targetCommit: null,
      originFetched: false,
      checkedAt: now(),
      staleArtboardCount: 0,
      totalArtboardCount: manifest?.artboards.length ?? 0,
      openCommentCount: 0,
      hasSyncConflict: false,
      authState: { authorized: false, source: null, reason: "Living Design is not enabled on this design." },
      sharedWatchPaths: [],
      ignorePaths: [],
      artboards: [],
      summary: null,
      summaryRun: null,
      pendingRefresh: null,
      resolvedModelPreview: null,
      resolvedModelError: null,
      error: manifest ? null : manifestRead.error,
    };
  }

  const living = manifest.living;
  const livingScopes = manifest.livingScopes ?? null;
  const livingConfigHash = store.computeLivingConfigHash(living, livingScopes);
  const designDir = path.join(input.storageRoot, input.slug);

  const [commentsResult, liveSnap] = await Promise.all([
    store
      .readComments(input.storageRoot, input.slug)
      .then((c) => ({ ok: true as const, openCount: c.comments.filter(isOpen).length }))
      .catch((err) => ({ ok: false as const, error: err instanceof Error ? err.message : String(err) })),
    captureDesignSnapshot(input.storageRoot, input.slug).catch(() => null),
  ]);

  const hasArtboardScopes = Object.values(livingScopes?.artboards ?? {}).some(
    (entry) => (entry.watchPaths?.length ?? 0) > 0,
  );
  const scopingMode: "artboard" | "coarse" = hasArtboardScopes ? "artboard" : "coarse";
  const sharedWatchPaths =
    scopingMode === "artboard" ? (livingScopes?.sharedWatchPaths ?? []) : living.watchPaths;
  const ignorePaths = livingScopes?.ignorePaths ?? [];

  const sourceBranch = living.sourceRef?.trim() || defaultBranch;
  const resolvedTarget = await resolveLivingTarget({
    workspaceRoot: input.workspaceRoot,
    sourceBranch,
    fetchOrigin: Boolean(input.fetchOrigin),
    runner,
  });
  const { targetCommit, targetSource, originFetched } = resolvedTarget;

  const statusRes = await runner.run("git", ["-C", input.workspaceRoot, "status", "--porcelain", "-z", "-uall"]);
  const allDirtyPaths = statusRes.exitCode === 0 ? parsePorcelainZPaths(statusRes.stdout) : [];

  // Group artboards by effective baseline commit and run ONE `--name-status -z` diff per unique baseline.
  const diffByBase = new Map<string, { ok: boolean; changes: DiffPathChange[]; reason: string | null }>();
  const uniqueBaselines = new Set<string>();
  for (const board of manifest.artboards) {
    const boardCfg = livingScopes?.artboards?.[board.id];
    const base =
      boardCfg && "reflectedCommit" in boardCfg ? (boardCfg.reflectedCommit ?? null) : living.reflectedCommit;
    if (base) uniqueBaselines.add(base);
  }

  if (targetCommit) {
    for (const base of uniqueBaselines) {
      if (base === targetCommit) {
        diffByBase.set(base, { ok: true, changes: [], reason: null });
        continue;
      }
      const exists = await runner.run("git", ["-C", input.workspaceRoot, "cat-file", "-e", `${base}^{commit}`]);
      if (exists.exitCode !== 0) {
        diffByBase.set(base, {
          ok: false,
          changes: [],
          reason: `Baseline commit ${base.slice(0, 7)} is missing in this clone (shallow or rebased history).`,
        });
        continue;
      }
      const diffRes = await runner.run("git", [
        "-C",
        input.workspaceRoot,
        "diff",
        "--name-status",
        "-z",
        base,
        targetCommit,
        "--",
      ]);
      if (diffRes.exitCode !== 0) {
        diffByBase.set(base, {
          ok: false,
          changes: [],
          reason: diffRes.stderr.trim() || "git diff failed",
        });
        continue;
      }
      diffByBase.set(base, { ok: true, changes: parseNameStatusZ(diffRes.stdout), reason: null });
    }
  }

  const diffFilterCache = new Map<string, boolean>();
  const artboards: LivingArtboardImpact[] = [];

  for (const board of manifest.artboards) {
    const boardCfg = livingScopes?.artboards?.[board.id];
    const boardWatchPaths =
      scopingMode === "artboard" ? (boardCfg?.watchPaths ?? []) : living.watchPaths;
    const effectiveShared = scopingMode === "artboard" ? sharedWatchPaths : [];
    const effectiveBaseline =
      boardCfg && "reflectedCommit" in boardCfg ? (boardCfg.reflectedCommit ?? null) : living.reflectedCommit;
    const kindRes = await classifyArtboardKind(designDir, board.file, boardCfg?.kind);
    const allWatchForBoard = [...new Set([...boardWatchPaths, ...effectiveShared])];
    const dirtyPaths = matchWatchPaths(allDirtyPaths, allWatchForBoard).filter(
      (p) => !ignorePaths.some((ig) => matchWatchPath(p, ig)),
    );

    if (!effectiveBaseline) {
      artboards.push({
        artboardId: board.id,
        title: board.title,
        file: board.file,
        kind: kindRes.kind,
        kindSource: kindRes.source,
        kindReason: kindRes.reason,
        status: "unknown",
        reflectedCommit: null,
        targetCommit,
        watchPaths: boardWatchPaths,
        sharedWatchPaths: effectiveShared,
        uiChangedPaths: [],
        sharedChangedPaths: [],
        filteredPaths: [],
        dirtyPaths,
        reason: "Baseline reflectedCommit is unset; mark aligned once verified.",
      });
      continue;
    }

    if (!targetCommit) {
      artboards.push({
        artboardId: board.id,
        title: board.title,
        file: board.file,
        kind: kindRes.kind,
        kindSource: kindRes.source,
        kindReason: kindRes.reason,
        status: "unknown",
        reflectedCommit: effectiveBaseline,
        targetCommit: null,
        watchPaths: boardWatchPaths,
        sharedWatchPaths: effectiveShared,
        uiChangedPaths: [],
        sharedChangedPaths: [],
        filteredPaths: [],
        dirtyPaths,
        reason: "No Git target commit available.",
      });
      continue;
    }

    const baseDiff = diffByBase.get(effectiveBaseline);
    if (!baseDiff || !baseDiff.ok) {
      artboards.push({
        artboardId: board.id,
        title: board.title,
        file: board.file,
        kind: kindRes.kind,
        kindSource: kindRes.source,
        kindReason: kindRes.reason,
        status: "unknown",
        reflectedCommit: effectiveBaseline,
        targetCommit,
        watchPaths: boardWatchPaths,
        sharedWatchPaths: effectiveShared,
        uiChangedPaths: [],
        sharedChangedPaths: [],
        filteredPaths: [],
        dirtyPaths,
        reason: baseDiff?.reason ?? "Could not inspect diff from baseline commit.",
      });
      continue;
    }

    const uiSet = new Set<string>();
    const sharedSet = new Set<string>();
    const filteredMap = new Map<string, LivingFilteredReason>();

    for (const change of baseDiff.changes) {
      const matchedBoard = boardWatchPaths.some((pat) => matchWatchPath(change.path, pat));
      const matchedShared = effectiveShared.some((pat) => matchWatchPath(change.path, pat));
      if (!matchedBoard && !matchedShared) continue;
      const classified = await classifyChangedFile({
        workspaceRoot: input.workspaceRoot,
        baseCommit: effectiveBaseline,
        targetCommit,
        change,
        ignorePaths,
        runner,
        diffCache: diffFilterCache,
      });
      if (classified.ui) {
        if (matchedBoard) uiSet.add(change.path);
        else sharedSet.add(change.path);
      } else if (!uiSet.has(change.path) && !sharedSet.has(change.path)) {
        filteredMap.set(change.path, classified.reason);
      }
    }

    const uiChangedPaths = [...uiSet].sort();
    const sharedChangedPaths = [...sharedSet].sort();
    const filteredPaths: LivingFilteredPath[] = [...filteredMap.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([p, reason]) => ({ path: p, reason }));
    const isStale = uiChangedPaths.length > 0 || sharedChangedPaths.length > 0;

    artboards.push({
      artboardId: board.id,
      title: board.title,
      file: board.file,
      kind: kindRes.kind,
      kindSource: kindRes.source,
      kindReason: kindRes.reason,
      status: isStale ? "stale" : "fresh",
      reflectedCommit: effectiveBaseline,
      targetCommit,
      watchPaths: boardWatchPaths,
      sharedWatchPaths: effectiveShared,
      uiChangedPaths,
      sharedChangedPaths,
      filteredPaths,
      dirtyPaths,
      reason: null,
    });
  }

  const staleArtboards = artboards.filter((b) => b.status === "stale");
  const unknownArtboards = artboards.filter((b) => b.status === "unknown");

  const canvas = canvasRead.canvas;
  const rawAuth = canvas?.livingAuth?.[input.slug] ?? null;
  const authEval = evaluateLivingExecutionAuth({
    canvas,
    slug: input.slug,
    manifest,
    repositoryId: repo?.repositoryId ?? null,
    repoNodeId,
  });

  const existingState = canvas?.livingState?.[input.slug] ?? null;
  let summary: LivingImpactSummary | null = existingState?.summary ?? null;
  let summaryRun: LivingSummaryRun | null = existingState?.summaryRun ?? null;

  const currentSummaryInputHash = targetCommit
    ? computeSummaryInputHash({
        designId: manifest.designId ?? null,
        livingConfigHash,
        targetCommit,
        artboards,
      })
    : null;

  // Settle any active summaryRun safely (strict agent exit check + deadline + output schema validation).
  if (summaryRun && summaryRun.status === "running") {
    let settledSummary: LivingImpactSummary | null = null;
    let settledError: string | null = null;
    let agentDone = false;

    if (now() > summaryRun.deadlineAt) {
      settledError = "Lightweight summary agent timed out before writing a summary.";
      agentDone = true;
    } else if (summaryRun.backgroundAgentId && input.paseo) {
      const refreshed = await input.paseo.agents.ref(summaryRun.backgroundAgentId).refresh().catch(() => null);
      const st = refreshed?.agent?.status;
      if (typeof st === "string" && FAILED_AGENT_STATUSES.has(st)) {
        settledError = `Summary agent exited with status "${st}".`;
        agentDone = true;
      } else if (typeof st === "string" && SUCCESS_AGENT_STATUSES.has(st)) {
        agentDone = true;
        settledSummary = await readVerifiedSummaryOutput(summaryRun);
        if (!settledSummary) {
          settledError = "Summary agent finished without producing a valid summary output.";
        }
      }
    } else {
      // Allow tests or offline checks without live paseo handle to settle only if output is valid.
      settledSummary = await readVerifiedSummaryOutput(summaryRun);
      if (settledSummary) agentDone = true;
    }

    if (agentDone) {
      const targetRunId = summaryRun.runId;
      await store
        .withDesignLock(input.storageRoot, input.slug, async () => {
          const freshCanvas = await store.readCanvasFileStrict(input.storageRoot).catch(() => null);
          const cur = freshCanvas?.livingState?.[input.slug];
          if (!cur || cur.summaryRun?.runId !== targetRunId) return;
          const nextSummary = settledSummary ?? cur.summary ?? null;
          const nextRun: LivingSummaryRun | null = settledSummary
            ? null
            : {
                ...cur.summaryRun,
                status: "failed",
                error: (settledError ?? "Summary failed").slice(0, 500),
              };
          await store.updateCanvasMetadata(input.storageRoot, (c) => ({
            ...c,
            livingState: {
              ...(c.livingState ?? {}),
              [input.slug]: {
                ...cur,
                summary: nextSummary,
                summaryRun: nextRun,
                updatedAt: now(),
              },
            },
          }));
        })
        .catch(() => {});

      if (settledSummary) {
        summary = settledSummary;
        summaryRun = null;
      } else {
        summaryRun = {
          ...summaryRun,
          status: "failed",
          error: (settledError ?? "Summary failed").slice(0, 500),
        };
      }
    }
  }

  // Only surface cached summary if its inputHash matches the live target + baselines + watchPaths + diff.
  if (summary && currentSummaryInputHash && summary.inputHash !== currentSummaryInputHash) {
    summary = null;
  }

  // Evaluate active/parked refresh candidate state.
  let pendingRefresh: LivingImpactReport["pendingRefresh"] = null;
  let overallStatus: LivingRuntimeStatus =
    staleArtboards.length > 0 ? "stale" : unknownArtboards.length > 0 ? "unknown" : "fresh";
  let overallError: string | null = unknownArtboards[0]?.reason ?? null;

  if (canvasRead.unreadable || !commentsResult.ok) {
    overallStatus = "blocked_by_unreadable_state";
    overallError = canvasRead.unreadable
      ? "Canvas metadata is unreadable or corrupt."
      : !commentsResult.ok
        ? `Cannot verify comments safely: ${commentsResult.error}`
        : null;
  } else if (existingState) {
    const ready = await isLivingCandidateReady(existingState, input.slug, input.storageRoot).catch(() => false);
    const sameDesign = !manifest.designId || !existingState.designId || existingState.designId === manifest.designId;
    if (sameDesign && (existingState.status === "running" || ready || existingState.status === "failed")) {
      let liveRefreshStatus = existingState.status;
      let liveRefreshError = existingState.lastError ?? null;
      if (ready && APPLYABLE_CANDIDATE_STATUSES.has(liveRefreshStatus)) {
        const liveSafety = await evaluateAutoInstallSafety(
          input.storageRoot,
          input.slug,
          existingState.startDigest ?? null,
          { requireStartDigest: true },
        ).catch(() => null);
        if (liveSafety) {
          liveRefreshStatus = liveSafety.safe ? "candidate_ready" : liveSafety.status;
          liveRefreshError = liveSafety.safe ? null : liveSafety.reason;
        }
      }
      pendingRefresh = {
        status: liveRefreshStatus,
        runId: existingState.runId ?? null,
        targetCommit: existingState.targetCommit ?? null,
        selectedArtboardIds: existingState.selectedArtboardIds ?? [],
        candidateReady: ready,
        resolvedModel: existingState.resolvedModel ?? null,
        lastError: liveRefreshError,
        deadlineAt: existingState.deadlineAt ?? null,
      };
      if (liveRefreshStatus === "running" || ready) {
        overallStatus = liveRefreshStatus;
        overallError = liveRefreshError;
      }
    }
  }

  let resolvedModelPreview: string | null = null;
  let resolvedModelError: string | null = null;
  if (input.paseo) {
    try {
      const resolved = await resolveLivingModelConfig(input.paseo, input.config);
      resolvedModelPreview = resolved.provider;
    } catch (err) {
      resolvedModelError = err instanceof Error ? err.message : String(err);
    }
  }

  return {
    slug: input.slug,
    designId: manifest.designId ?? null,
    livingConfigHash,
    liveDigest: liveSnap?.contentDigest ?? null,
    hasLiving: true,
    livingEnabled: input.config.livingCatchupEnabled,
    scopingMode,
    status: overallStatus,
    sourceBranch,
    targetSource,
    reflectedCommit: living.reflectedCommit,
    targetCommit,
    originFetched,
    checkedAt: now(),
    staleArtboardCount: staleArtboards.length,
    totalArtboardCount: artboards.length,
    openCommentCount: commentsResult.ok ? commentsResult.openCount : 0,
    hasSyncConflict: hasUnresolvedConflict(canvas?.syncState?.[input.slug]),
    authState: {
      authorized: authEval.authorized,
      source: rawAuth?.source ?? null,
      reason: authEval.reason,
    },
    sharedWatchPaths,
    ignorePaths,
    artboards,
    summary,
    summaryRun,
    pendingRefresh,
    resolvedModelPreview,
    resolvedModelError,
    error: overallError,
  };
}

const SHARED_HINT_RE = /(?:^|\/)(?:shared|common|core|design|uikit|components|tokens|theme|app\.[a-z]+)$/i;

function tokenizeIdentifier(input: string): string[] {
  const expanded = input
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[^a-zA-Z0-9]+/g, " ")
    .toLowerCase();
  const stop = new Set(["app", "src", "sources", "packages", "apps", "ui", "view", "page", "screen", "index", "and", "the", "for", "with"]);
  return [...new Set(expanded.split(/\s+/).filter((tok) => tok.length >= 2 && !stop.has(tok)))];
}

async function expandCandidatePaths(workspaceRoot: string, rawWatchPaths: readonly string[]): Promise<string[]> {
  const realWs = await realpath(workspaceRoot).catch(() => workspaceRoot);
  const candidates = new Set<string>();

  for (const watchPath of rawWatchPaths) {
    const clean = watchPath.trim().replace(/^\.\//, "").replace(/\/+$/, "");
    if (!clean) continue;
    if (clean.includes("*") || clean.includes("?")) {
      candidates.add(clean);
      continue;
    }
    const full = path.resolve(realWs, clean);
    if (!within(realWs, full)) {
      candidates.add(clean);
      continue;
    }
    const st = await lstat(full).catch(() => null);
    if (!st || st.isSymbolicLink() || !st.isDirectory()) {
      candidates.add(clean);
      continue;
    }
    // If a watched directory holds multiple feature subdirectories (and few direct source files), expand one level for finer per-artboard mapping.
    const children = await readdir(full, { withFileTypes: true }).catch(() => []);
    const subdirs = children.filter((c) => c.isDirectory() && !c.name.startsWith("."));
    const directFiles = children.filter((c) => c.isFile() && !c.name.startsWith("."));
    if (subdirs.length >= 2 && directFiles.length <= 2 && !SHARED_HINT_RE.test(clean)) {
      for (const sub of subdirs) {
        const subRel = `${clean}/${sub.name}`;
        if (safeWatchPathSchema.safeParse(subRel).success) candidates.add(subRel);
      }
      for (const f of directFiles) {
        const fRel = `${clean}/${f.name}`;
        if (safeWatchPathSchema.safeParse(fRel).success) candidates.add(fRel);
      }
    } else {
      candidates.add(clean);
    }
  }
  return [...candidates].sort();
}

/**
 * Zero-LLM deterministic migration helper that inspects coarse design-level `watchPaths`
 * and proposes per-artboard `watchPaths`, shared UI-kit `sharedWatchPaths`, and auto-detected artboard kinds.
 */
export async function suggestArtboardScopes(input: {
  storageRoot: string;
  workspaceRoot: string;
  slug: string;
}): Promise<{
  slug: string;
  sharedWatchPaths: string[];
  artboards: Record<string, { watchPaths: string[]; kind: "html" | "screenshot"; kindReason: string }>;
}> {
  const read = await store.readManifest(input.storageRoot, input.slug);
  if (!read.manifest) throw new Error(read.error);
  const manifest = read.manifest;
  const designDir = path.join(input.storageRoot, input.slug);
  const sourceWatchPaths = manifest.living?.watchPaths ?? [];
  const candidatePaths = await expandCandidatePaths(input.workspaceRoot, sourceWatchPaths);

  const boardTokens = new Map<string, Set<string>>();
  const boardKinds = new Map<string, ArtboardKindResult>();

  for (const board of manifest.artboards) {
    const explicitKind = manifest.livingScopes?.artboards?.[board.id]?.kind;
    boardKinds.set(board.id, await classifyArtboardKind(designDir, board.file, explicitKind));
    const tokens = new Set<string>([
      ...tokenizeIdentifier(board.id),
      ...tokenizeIdentifier(board.title),
    ]);
    const html = await readFile(path.join(designDir, board.file), "utf8").catch(() => "");
    // Extract ASCII tokens from data-dc-id attributes and local asset filenames (works cleanly for Chinese titles too).
    const attrRe = /(?:data-dc-id|src)\s*=\s*["']([^"']{2,160})["']/gi;
    let m: RegExpExecArray | null;
    while ((m = attrRe.exec(html)) !== null) {
      for (const tok of tokenizeIdentifier(m[1]!)) tokens.add(tok);
    }
    boardTokens.set(board.id, tokens);
  }

  const sharedSet = new Set<string>();
  const assignedByBoard = new Map<string, Set<string>>();
  for (const board of manifest.artboards) assignedByBoard.set(board.id, new Set<string>());

  for (const cand of candidatePaths) {
    if (SHARED_HINT_RE.test(cand)) {
      sharedSet.add(cand);
      continue;
    }
    const pathTokens = tokenizeIdentifier(cand.split("/").slice(-2).join(" "));
    const scored: Array<{ id: string; score: number }> = [];
    for (const board of manifest.artboards) {
      // Skip overview/index boards when assigning feature module directories.
      if (/(?:^|-)overview(?:-|$)|(?:^|-)index(?:-|$)/i.test(board.id)) continue;
      const bToks = boardTokens.get(board.id)!;
      const idToks = new Set(tokenizeIdentifier(board.id));
      let score = 0;
      for (const pt of pathTokens) {
        if (idToks.has(pt)) score += 4;
        else if (bToks.has(pt)) score += 2;
        else {
          for (const bt of bToks) {
            if (bt.length >= 4 && pt.length >= 4 && (bt.includes(pt) || pt.includes(bt))) {
              score += 1;
              break;
            }
          }
        }
      }
      if (score > 0) scored.push({ id: board.id, score });
    }

    if (scored.length === 0) {
      sharedSet.add(cand);
      continue;
    }
    scored.sort((a, b) => b.score - a.score);
    const topScore = scored[0]!.score;
    const winners = scored.filter((s) => s.score >= Math.max(2, topScore - 1));
    // Never silently drop weak-matched paths (M3): fall back to sharedWatchPaths so 100% of watched coverage is preserved!
    if (winners.length === 0 || (winners.length >= 3 && winners.length >= Math.ceil(manifest.artboards.length / 2))) {
      sharedSet.add(cand);
    } else {
      for (const w of winners) assignedByBoard.get(w.id)!.add(cand);
    }
  }

  const artboards: Record<string, { watchPaths: string[]; kind: "html" | "screenshot"; kindReason: string }> = {};
  for (const board of manifest.artboards) {
    const existing = manifest.livingScopes?.artboards?.[board.id]?.watchPaths;
    const picked = existing?.length ? existing : [...(assignedByBoard.get(board.id) ?? [])].sort();
    const kindRes = boardKinds.get(board.id)!;
    artboards[board.id] = {
      watchPaths: picked,
      kind: kindRes.kind,
      kindReason: kindRes.reason,
    };
  }

  return {
    slug: input.slug,
    sharedWatchPaths: [...sharedSet].sort(),
    artboards,
  };
}
