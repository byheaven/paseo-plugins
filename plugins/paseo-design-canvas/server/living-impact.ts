import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import {
  hasLivingTracking,
  isOpen,
  type LivingArtboardKind,
  type LivingRuntimeStatus,
} from "../shared/design";
import type { LivingArtboardImpact, LivingFilteredPath, LivingFilteredReason, LivingImpactReport } from "../shared/rpc";
import {
  type DesignCanvasConfig,
  isDisallowedLivingModelTarget,
  isEligibleLivingModelCandidate,
  LIGHTWEIGHT_LIVING_MODEL_RE,
} from "../shared/settings";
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
  baselineOf,
  evaluateAutoInstallSafety,
  evaluateLivingExecutionAuth,
  isLivingCandidateReady,
  matchWatchPath,
} from "./living";
import { inspectLivingRecapture } from "./living-recapture";
import { findReferencedFiles, inferArtboardScopes, resolveWatchScopes } from "./living-scopes";
import { resolvePaseoHome } from "./paths";
import * as store from "./store";
import { captureDesignSnapshot } from "./sync-bundle";
import type { PaseoApi } from "./workspace";

const MAX_HTML_INSPECT_BYTES = 2 * 1024 * 1024;
const MAX_IMAGE_HEADER_BYTES = 64 * 1024;
const MAX_DIFF_INSPECT_BYTES = 256 * 1024;
const COMMIT_SHA_RE = /^[a-f0-9]{7,40}$/;

const RASTER_EXTS: ReadonlySet<string> = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const SMART_ROUTER_PROVIDER = "smart-router";

function within(base: string, target: string): boolean {
  const rel = path.relative(base, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function isScreenSizedDimensions(dims: { width: number; height: number } | null | undefined): boolean {
  if (!dims) return false;
  return (dims.width >= 240 && dims.height >= 360) || (dims.width >= 360 && dims.height >= 240);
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
 * Shares the exact same `isEligibleLivingModelCandidate` policy as `auto` and explicit selection:
 * strictly excludes `smart-router/design`, Opus, unconfigured/unavailable routes, and heavy native models.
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
      const value = `${entry.provider}/${m.id}`;
      const extModel = m as {
        available?: boolean;
        disabled?: boolean;
        status?: string | null;
      };
      const eligibility = isEligibleLivingModelCandidate({
        provider: entry.provider,
        model: m.id,
        value,
        label: m.label,
        description: m.description,
        isRouter,
        isSelectable: m.isSelectable,
        available: extModel.available,
        disabled: extModel.disabled,
        status: extModel.status,
      });
      if (!eligibility.eligible) continue;
      options.push({
        value,
        label: m.label?.trim() || value,
        description: m.description?.trim() ?? null,
        isRoute: isRouter,
      });
    }
  }

  // Sort Smart Router lightweight routes first (`mechanical`, `general`), then native lightweight models.
  const rank = (opt: LivingModelOption): number => {
    const low = opt.value.toLowerCase();
    if (low === "smart-router/mechanical") return 0;
    if (low === "smart-router/general") return 1;
    if (opt.isRoute) return 3;
    if (LIGHTWEIGHT_LIVING_MODEL_RE.test(`${opt.value} ${opt.label}`)) return 2;
    return 4;
  };
  options.sort((a, b) => rank(a) - rank(b) || a.label.localeCompare(b.label));
  const filteredOptions = options.slice(0, 12);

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
 * Resolves a compliant lightweight model/route for Living Design sync (HTML refresh & screenshot recapture).
 * Shares `isEligibleLivingModelCandidate` with the settings list: hard-blocks `smart-router/design`,
 * Opus, unconfigured/unavailable routes, and heavy native models; defaults to `smart-router/mechanical`
 * -> `smart-router/general` -> lightweight native models, failing closed if none are available.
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
    eligible: boolean;
    ineligibleReason?: "disallowed" | "unavailable" | "not_lightweight";
  };

  const candidates: Candidate[] = [];
  for (const entry of entries) {
    const isRouter = entry.provider === SMART_ROUTER_PROVIDER;
    for (const m of entry.models ?? []) {
      if (!m.id || m.isSelectable === false) continue;
      const value = `${entry.provider}/${m.id}`;
      const extModel = m as {
        available?: boolean;
        disabled?: boolean;
        status?: string | null;
      };
      const eligibility = isEligibleLivingModelCandidate({
        provider: entry.provider,
        model: m.id,
        value,
        label: m.label,
        description: m.description,
        isRouter,
        isSelectable: m.isSelectable,
        available: extModel.available,
        disabled: extModel.disabled,
        status: extModel.status,
      });
      candidates.push({
        provider: entry.provider,
        model: m.id,
        value,
        label: m.label?.trim() || value,
        description: m.description?.trim() ?? null,
        isDefault: Boolean(m.isDefault),
        isRouter,
        eligible: eligibility.eligible,
        ineligibleReason: eligibility.reason,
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
    if (!exact.eligible) {
      if (exact.ineligibleReason === "disallowed") {
        throw new Error(
          `Configured Living Design model "${requested}" currently resolves to a disallowed design/Opus model ("${exact.label}"). Switch to a compliant lightweight model.`,
        );
      }
      if (exact.ineligibleReason === "unavailable") {
        throw new Error(
          `Configured Living Design route "${requested}" is currently unavailable (${exact.description ?? exact.label}).`,
        );
      }
      throw new Error(
        `Configured Living Design model "${requested}" is not a lightweight model. Choose Auto, smart-router/mechanical, smart-router/general, or a lightweight native model (Helium, Flash, Mini, Haiku).`,
      );
    }
    return { provider: exact.value, label: exact.label, isRoute: exact.isRouter };
  }

  const usable = candidates.filter((c) => c.eligible);

  // 1. Prefer smart-router/mechanical, then smart-router/general (never arbitrary feature/bug/design).
  const mechanical = usable.find((c) => c.isRouter && c.model.toLowerCase() === "mechanical");
  if (mechanical) return { provider: mechanical.value, label: mechanical.label, isRoute: true };

  const general = usable.find((c) => c.isRouter && c.model.toLowerCase() === "general");
  if (general) return { provider: general.value, label: general.label, isRoute: true };

  // 2. Native lightweight tier ONLY (helium / flash / mini / haiku / nano / lite / fast / spark / small).
  // Never silently fall back to heavy native models when no compliant lightweight model exists.
  const nativeLightweight = usable.filter((c) => !c.isRouter);
  const nonAnthropic = nativeLightweight.filter((c) => c.provider.toLowerCase() !== "claude");
  const picked =
    nonAnthropic.find((c) => c.isDefault) ??
    nonAnthropic[0] ??
    nativeLightweight.find((c) => c.isDefault) ??
    nativeLightweight[0];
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

export interface EmbeddedImageSlot {
  start: number;
  end: number;
  ext: string;
  bytes: Buffer;
  screenSized: boolean;
}

const EMBEDDED_IMAGE_URI_RE = /data:image\/(png|jpe?g|webp|gif)[^,"')\s]*,([A-Za-z0-9+/=_-]*)/gi;

/** Extracts full embedded `data:image/...` slots with exact spans and decoded bytes for validation. */
export function extractEmbeddedImageSlots(text: string): EmbeddedImageSlot[] {
  const slots: EmbeddedImageSlot[] = [];
  for (const match of text.matchAll(EMBEDDED_IMAGE_URI_RE)) {
    const start = match.index ?? 0;
    const raw = match[0]!;
    const subtype = match[1]!.toLowerCase();
    const ext = subtype === "jpeg" ? ".jpg" : `.${subtype}`;
    const b64 = match[2] ?? "";
    const bytes = Buffer.from(b64, "base64");
    const header = bytes.length > MAX_IMAGE_HEADER_BYTES ? bytes.subarray(0, MAX_IMAGE_HEADER_BYTES) : bytes;
    const dims = parseImageDimensions(ext, header);
    slots.push({
      start,
      end: start + raw.length,
      ext,
      bytes,
      screenSized: isScreenSizedDimensions(dims),
    });
  }
  return slots;
}

/** Raster images written into the page itself, as a single-file export of a screenshot does. */
function extractEmbeddedImages(text: string): Array<{ ext: string; header: Buffer }> {
  const maxChars = Math.ceil(MAX_IMAGE_HEADER_BYTES / 3) * 4;
  return [...text.matchAll(/data:image\/(png|jpe?g|webp|gif)[^,"')\s]*,/gi)].map((match) => {
    const start = match.index + match[0].length;
    return { ext: `.${match[1]!.toLowerCase()}`, header: Buffer.from(text.slice(start, start + maxChars).split(/["')\s]/)[0]!, "base64") };
  });
}

export interface ArtboardRasterAssets {
  /** All local raster references (both screenshots and decorative icons) for shared-asset ownership tracking. */
  localImages: string[];
  /** Screen-sized (or fallback) local screenshot files eligible for recapture updates (excludes small decorative icons). */
  screenshotLocalImages: string[];
  /** True when any embedded `data:image/...` exists in the HTML or linked CSS. */
  hasEmbeddedImages: boolean;
  /** True when the artboard's HTML contains an embedded screenshot target (screen-sized or fallback when no local screenshot exists). */
  hasEmbeddedScreenshot: boolean;
}

/**
 * Extracts local raster references (`<img src>`, inline/linked CSS `url(...)`) and embedded `data:image`
 * targets for one artboard, distinguishing screen-sized screenshots from small decorative icons.
 */
export async function collectArtboardRasterAssets(
  designDir: string,
  htmlFile: string,
): Promise<ArtboardRasterAssets> {
  try {
    const realDesignDir = await realpath(designDir);
    const full = path.join(realDesignDir, htmlFile);
    const st = await lstat(full);
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_HTML_INSPECT_BYTES) {
      return { localImages: [], screenshotLocalImages: [], hasEmbeddedImages: false, hasEmbeddedScreenshot: false };
    }
    const realFull = await realpath(full);
    if (!within(realDesignDir, realFull)) {
      return { localImages: [], screenshotLocalImages: [], hasEmbeddedImages: false, hasEmbeddedScreenshot: false };
    }
    const html = await readFile(realFull, "utf8");
    const htmlEmbeddedSlots = extractEmbeddedImageSlots(html);
    const embeddedImages = extractEmbeddedImages(html);
    const localImages: string[] = [];

    const imgTagRe = /<img\b[^>]*\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/gi;
    let match: RegExpExecArray | null;
    while ((match = imgTagRe.exec(html)) !== null) {
      const rawSrc = (match[1] ?? match[2] ?? match[3] ?? "").trim();
      if (!rawSrc || /^(?:https?:|data:|blob:|mailto:|#)/i.test(rawSrc)) continue;
      const clean = rawSrc.split(/[?#]/)[0] ?? "";
      if (RASTER_EXTS.has(path.extname(clean).toLowerCase())) localImages.push(clean);
    }

    for (const ref of extractLocalRasterRefsFromCss(html, "")) localImages.push(ref);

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
        embeddedImages.push(...extractEmbeddedImages(cssText));
        const cssDir = path.posix.dirname(cleanHref.replace(/\\/g, "/"));
        for (const ref of extractLocalRasterRefsFromCss(cssText, cssDir === "." ? "" : cssDir)) {
          localImages.push(ref);
        }
      } catch {
        // Optional missing stylesheet does not block inspection.
      }
    }

    const uniqueLocal = [...new Set(localImages)];
    const screenSizedLocal: string[] = [];
    const unreadableLocal: string[] = [];

    for (const rel of uniqueLocal.slice(0, 64)) {
      const candidate = path.resolve(realDesignDir, rel);
      if (!within(realDesignDir, candidate)) {
        unreadableLocal.push(rel);
        continue;
      }
      try {
        const imgStat = await lstat(candidate);
        if (imgStat.isSymbolicLink() || !imgStat.isFile()) {
          unreadableLocal.push(rel);
          continue;
        }
        const realImg = await realpath(candidate);
        if (!within(realDesignDir, realImg)) {
          unreadableLocal.push(rel);
          continue;
        }
        const raw = await readFile(realImg);
        const slice = raw.length > MAX_IMAGE_HEADER_BYTES ? raw.subarray(0, MAX_IMAGE_HEADER_BYTES) : raw;
        const dims = parseImageDimensions(path.extname(rel).toLowerCase(), slice);
        if (!dims) unreadableLocal.push(rel);
        else if (isScreenSizedDimensions(dims)) screenSizedLocal.push(rel);
      } catch {
        unreadableLocal.push(rel);
      }
    }

    const hasScreenSizedEmbeddedInHtml = htmlEmbeddedSlots.some((slot) => slot.screenSized);
    const hasAnyEmbeddedInHtml = htmlEmbeddedSlots.length > 0;

    let screenshotLocalImages: string[];
    let hasEmbeddedScreenshot: boolean;
    if (screenSizedLocal.length > 0 || hasScreenSizedEmbeddedInHtml) {
      screenshotLocalImages = [...screenSizedLocal];
      hasEmbeddedScreenshot = hasScreenSizedEmbeddedInHtml;
    } else if (unreadableLocal.length > 0) {
      screenshotLocalImages = [...unreadableLocal];
      hasEmbeddedScreenshot = hasAnyEmbeddedInHtml;
    } else if (uniqueLocal.length > 0) {
      // Explicit screenshot artboards with non-standard small dimensions keep local raster targets.
      screenshotLocalImages = [...uniqueLocal];
      hasEmbeddedScreenshot = false;
    } else {
      screenshotLocalImages = [];
      hasEmbeddedScreenshot = hasAnyEmbeddedInHtml;
    }

    return {
      localImages: uniqueLocal,
      screenshotLocalImages,
      hasEmbeddedImages: embeddedImages.length > 0,
      hasEmbeddedScreenshot,
    };
  } catch {
    return { localImages: [], screenshotLocalImages: [], hasEmbeddedImages: false, hasEmbeddedScreenshot: false };
  }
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

  const embeddedImages = extractEmbeddedImages(html);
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
      embeddedImages.push(...extractEmbeddedImages(cssText));
      const cssDir = path.posix.dirname(cleanHref.replace(/\\/g, "/"));
      for (const ref of extractLocalRasterRefsFromCss(cssText, cssDir === "." ? "" : cssDir)) {
        localImages.push(ref);
      }
    } catch {
      // Missing optional stylesheet (e.g. tweaks.css before first tweak) does not block inspection.
    }
  }

  if (localImages.length === 0 && embeddedImages.length === 0) {
    if (hasScreenshotOverlay) {
      return { kind: "screenshot", source: "auto", reason: "Contains screenshot overlay markers" };
    }
    return { kind: "html", source: "auto", reason: "Pure HTML/CSS artboard" };
  }

  if (hasScreenshotOverlay) {
    return {
      kind: "screenshot",
      source: "auto",
      reason: `Screenshot artboard with ${localImages.length + embeddedImages.length} image(s) and UI overlay layer`,
    };
  }

  const uniqueImgs = [...new Set(localImages)];
  let screenSizedCount = 0;
  let unreadableRasterCount = 0;
  const countImage = (ext: string, header: Buffer): void => {
    const dims = parseImageDimensions(ext, header);
    if (!dims) unreadableRasterCount += 1;
    else if ((dims.width >= 240 && dims.height >= 360) || (dims.width >= 360 && dims.height >= 240)) screenSizedCount += 1;
  };
  for (const image of embeddedImages.slice(0, 64)) countImage(image.ext, image.header);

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
      countImage(path.extname(rel).toLowerCase(), slice);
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

  let changedLines = 0;
  const imports: Record<"+" | "-", string[]> = { "+": [], "-": [] };
  for (const line of diffText.split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("@@") || line.startsWith("diff ")) continue;
    const side = line[0];
    if (side !== "+" && side !== "-") continue;
    changedLines += 1;
    const body = line.slice(1).trim();
    if (body === "") continue;
    if (body.includes("`") || body.includes('"""') || body.includes("'''")) return false;
    const isLineComment = (allowSlash && body.startsWith("//")) || (allowHash && body.startsWith("#"));
    const isSingleLineBlockComment = allowSlash && body.startsWith("/*") && body.endsWith("*/");
    const isTypeImport = allowSlash && !STYLE_IMPORT_RE.test(body) && /^(?:import\s+type\s+|export\s+type\s+)/.test(body);
    if (isLineComment || isSingleLineBlockComment || isTypeImport) continue;
    // Only named imports (never bare side-effect imports like `import "./a.css"`).
    const isPureImport =
      allowSlash &&
      !STYLE_IMPORT_RE.test(body) &&
      (/^import\s+(?:[A-Za-z_$][\w$]*|\*\s+as\s+[A-Za-z_$][\w$]*)\s+from\s+["'][^"']+["']\s*;?$/.test(body) ||
        /^import\s+[A-Za-z_][A-Za-z0-9_.]*$/.test(body));
    const isPyImport = allowHash && /^(?:import\s+[A-Za-z_][\w.]*|from\s+[A-Za-z_.][\w.]*\s+import\s+[A-Za-z_][\w,\s*]*)$/.test(body);
    if (!isPureImport && !isPyImport) return false;
    imports[side].push(body);
  }
  // One import in place of another can put a different component on screen under the same name.
  const [added, removed] = [imports["+"].sort().join("\n"), imports["-"].sort().join("\n")];
  if (added && removed && added !== removed) return false;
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

/** Names both ends, because a clone made for one branch would otherwise fetch another without remembering it. */
export async function fetchOriginBranch(runner: CommandRunner, workspaceRoot: string, branch: string): Promise<boolean> {
  const refspec = `+refs/heads/${branch}:refs/remotes/origin/${branch}`;
  const fetched = await runner
    .run("git", ["-C", workspaceRoot, "fetch", "--no-tags", "--", "origin", refspec])
    .catch(() => ({ exitCode: 1 }));
  return fetched.exitCode === 0;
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
    originFetched = await fetchOriginBranch(runner, input.workspaceRoot, input.sourceBranch);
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

/**
 * Pure zero-LLM per-artboard Living Design impact analyzer.
 * Separates immutable committed targets (`origin/<branch>` / `HEAD`) from local uncommitted `dirtyPaths`,
 * runs multi-baseline `--name-status -z` git diffs, filters unmistakable non-UI noise into collapsible
 * `filteredPaths`, and classifies HTML vs screenshot artboards.
 */
export async function analyzeLivingImpact(input: {
  storageRoot: string;
  workspaceRoot: string;
  workspaceId?: string | null;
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
      pendingRefresh: null,
      recapture: null,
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
      .then((c) => ({ ok: true as const, open: c.comments.filter(isOpen) }))
      .catch((err) => ({ ok: false as const, error: err instanceof Error ? err.message : String(err) })),
    captureDesignSnapshot(input.storageRoot, input.slug).catch(() => null),
  ]);

  const { shared: sharedWatchPaths, boards: watchPathsByBoard, isUnclaimed, isInferred } = resolveWatchScopes(
    manifest,
    await inferArtboardScopes({ storageRoot: input.storageRoot, workspaceRoot: input.workspaceRoot, slug: input.slug, manifest }),
  );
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
    const base = baselineOf(manifest, board.id);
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
    const boardWatchPaths = watchPathsByBoard.get(board.id) ?? [];
    const openComments = commentsResult.ok
      ? commentsResult.open.filter((comment) => comment.anchor.artboardId === board.id).length
      : 0;
    const effectiveBaseline = baselineOf(manifest, board.id);
    const kindRes = await classifyArtboardKind(designDir, board.file, boardCfg?.kind);
    const watchedByBoard = [...boardWatchPaths, ...sharedWatchPaths];
    const dirtyPaths = allDirtyPaths.filter(
      (file) =>
        (watchedByBoard.some((pat) => matchWatchPath(file, pat)) || isUnclaimed(file)) &&
        !ignorePaths.some((pat) => matchWatchPath(file, pat)),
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
        sharedWatchPaths,
        uiChangedPaths: [],
        sharedChangedPaths: [],
        filteredPaths: [],
        dirtyPaths,
        openComments,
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
        sharedWatchPaths,
        uiChangedPaths: [],
        sharedChangedPaths: [],
        filteredPaths: [],
        dirtyPaths,
        openComments,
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
        sharedWatchPaths,
        uiChangedPaths: [],
        sharedChangedPaths: [],
        filteredPaths: [],
        dirtyPaths,
        openComments,
        reason: baseDiff?.reason ?? "Could not inspect diff from baseline commit.",
      });
      continue;
    }

    const uiSet = new Set<string>();
    const sharedSet = new Set<string>();
    const filteredMap = new Map<string, LivingFilteredReason>();
    const elsewhere = baseDiff.changes.map((change) => change.path).filter((file) => !watchedByBoard.some((pat) => matchWatchPath(file, pat)));
    // A folder says which screen a file belongs to, not which other screens show it.
    const shownHere = isInferred
      ? await findReferencedFiles({ runner, workspaceRoot: input.workspaceRoot, commit: targetCommit, files: elsewhere, watchPaths: boardWatchPaths })
      : new Set<string>();

    for (const change of baseDiff.changes) {
      const matchedBoard = boardWatchPaths.some((pat) => matchWatchPath(change.path, pat));
      const matchedShared =
        !matchedBoard &&
        (sharedWatchPaths.some((pat) => matchWatchPath(change.path, pat)) || isUnclaimed(change.path) || shownHere.has(change.path));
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
      sharedWatchPaths,
      uiChangedPaths,
      sharedChangedPaths,
      filteredPaths,
      dirtyPaths,
      openComments,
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
    const sameDesign =
      existingState.designId === undefined || (existingState.designId ?? null) === (manifest.designId ?? null);
    if (sameDesign && (existingState.status === "running" || ready || existingState.status === "failed")) {
      let liveRefreshStatus = existingState.status;
      let liveRefreshError = existingState.lastError ?? null;
      if (ready && APPLYABLE_CANDIDATE_STATUSES.has(liveRefreshStatus)) {
        const liveSafety = await evaluateAutoInstallSafety(
          input.storageRoot,
          input.slug,
          existingState.startDigest ?? null,
          { requireStartDigest: true, run: existingState },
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
        applyWhenReady: Boolean(existingState.applyWhenReady),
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

  const recapture = await inspectLivingRecapture({
    recapture: existingState?.recapture ?? null,
    reservation: existingState?.recaptureReservation ?? null,
    artboards,
    designId: manifest.designId ?? null,
    workspaceId: input.workspaceId ?? canvas?.workspaceId ?? null,
    paseo: input.paseo,
    nowMs: now(),
  });

  return {
    slug: input.slug,
    designId: manifest.designId ?? null,
    livingConfigHash,
    liveDigest: liveSnap?.contentDigest ?? null,
    hasLiving: true,
    livingEnabled: input.config.livingCatchupEnabled,
    status: overallStatus,
    sourceBranch,
    targetSource,
    reflectedCommit: living.reflectedCommit,
    targetCommit,
    originFetched,
    checkedAt: now(),
    staleArtboardCount: staleArtboards.length,
    totalArtboardCount: artboards.length,
    openCommentCount: commentsResult.ok ? commentsResult.open.length : 0,
    hasSyncConflict: hasUnresolvedConflict(canvas?.syncState?.[input.slug]),
    authState: {
      authorized: authEval.authorized,
      source: rawAuth?.source ?? null,
      reason: authEval.reason,
    },
    sharedWatchPaths,
    ignorePaths,
    artboards,
    pendingRefresh,
    recapture,
    error: overallError,
  };
}
