import { randomBytes } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  COMMENTS_FILE,
  commentsFileSchema,
  isOpen,
  type LivingRecapture,
  type LivingRecaptureReservation,
  type LivingRequestedModel,
  type LivingScopes,
  type Manifest,
  MANIFEST_FILE,
} from "../shared/design";
import { buildStableMessageId } from "../shared/prompts";
import type { LivingArtboardImpact, LivingImpactReport } from "../shared/rpc";
import type { DesignCanvasConfig } from "../shared/settings";
import { TWEAKS_CSS, TWEAKS_FILE } from "../shared/tweaks";
import { validateRasterImageByExt } from "./assets";
import {
  type CommandRunner,
  defaultCommandRunner,
  detectDefaultBranchFromGit,
  detectGitHubRepo,
  getBoundRepoNodeId,
} from "./github-guard";
import { hasUnresolvedConflict, scheduleAutoSync } from "./github-sync";
import { noteSync } from "./authors";
import { keepSnapshot } from "./history";
import {
  baselineOf,
  ensureLocalLivingAuthLocked,
  evaluateLivingExecutionAuth,
  hashOf,
  leadsToTarget,
  persistLivingState,
  readCanvasFileDistinguishingMissing,
  resolveCandidateDir,
  safeRemoveCandidateDir,
} from "./living";
import {
  archiveAgentConfirmed,
  disallowedLivingAgentReason,
  isAgentPendingPermission,
  isAgentTurnActiveOrQueued,
  LIVING_RECAPTURE_LABEL,
  type LivingAgentSnapshot,
  LivingDispatchAmbiguousError,
  probeAgentMessageAccepted,
  spawnVerifiedLivingAgent,
} from "./living-agent";
import {
  analyzeLivingImpact,
  classifyArtboardKind,
  collectArtboardRasterAssets,
  extractEmbeddedImageSlots,
  type ResolvedLivingModel,
  resolveLivingModelConfig,
  resolveLivingTarget,
} from "./living-impact";
import { resolvePaseoHome } from "./paths";
import * as store from "./store";
import {
  captureDesignSnapshot,
  firstChangedFile,
  installBundleAtomically,
  MAX_BUNDLE_BYTES,
  MAX_BUNDLE_FILES,
  readMovedOutDesign,
} from "./sync-bundle";
import { type PaseoApi, probeWorkspaceState } from "./workspace";

const RECAPTURE_PICKUP_MS = 10_000;
const RESERVATION_STALE_MS = 60_000;
const STALE_UNKNOWN_REFRESH_MS = 15 * 60_000;
const HANDOFF_FILE_LIMIT = 20;
const RASTER_EXTS: ReadonlySet<string> = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);

export type RecaptureLiveState = "running" | "waiting_permission" | "stopped" | "failed" | "unknown";

export interface InspectedRecapture {
  agentId: string;
  targetCommit: string;
  artboardIds: string[];
  sentAt: number;
  active: boolean;
  state: RecaptureLiveState;
  resolvedModel: string | null;
  error: string | null;
  isolated: boolean;
}

export interface StartLivingRecaptureInput {
  storageRoot: string;
  workspaceRoot: string;
  workspaceId: string;
  slug: string;
  artboardIds: string[];
  config: DesignCanvasConfig;
  getConfig?: () => DesignCanvasConfig;
  preResolvedModel?: ResolvedLivingModel;
  authorizeLocal?: boolean;
  expectedDesignId?: string | null;
  expectedLivingConfigHash?: string;
  expectedTargetCommit?: string;
  expectedLiveDigest?: string;
  paseo: PaseoApi;
  paseoHome?: string;
  runner?: CommandRunner;
  now?: () => number;
}

export interface StartLivingRecaptureResult {
  slug: string;
  agentId: string;
  runId: string;
  targetCommit: string;
  artboardIds: string[];
  resolvedModel: string | null;
  reused: boolean;
}

const inFlightRecaptures = new Map<string, Promise<StartLivingRecaptureResult>>();

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isNotFoundError(error: unknown): boolean {
  const msg = describe(error).toLowerCase();
  return /not found|unknown agent|does not exist|no such agent|404/.test(msg);
}

function designIdsMatch(recordDesignId: string | null | undefined, liveDesignId: string | null): boolean {
  if (recordDesignId === undefined) return true;
  return (recordDesignId ?? null) === (liveDesignId ?? null);
}

function reservationAsRecapture(res: LivingRecaptureReservation): LivingRecapture | null {
  if (res.phase !== "sending" || !res.agentId) return null;
  return {
    agentId: res.agentId,
    targetCommit: res.targetCommit,
    ...(res.targetSource !== undefined ? { targetSource: res.targetSource } : {}),
    ...(res.targetBranch !== undefined ? { targetBranch: res.targetBranch } : {}),
    artboardIds: res.artboardIds,
    sentAt: res.startedAt,
    runId: res.runId,
    designId: res.designId ?? null,
    workspaceId: res.workspaceId,
    ...(res.requestedModel !== undefined ? { requestedModel: res.requestedModel } : {}),
    resolvedModel: res.resolvedModel ?? null,
    stagingDir: res.stagingDir ?? null,
    isolated: true,
    ...(res.startFiles ? { startFiles: res.startFiles } : {}),
    ...(res.startTracking ? { startTracking: res.startTracking } : {}),
  };
}

/**
 * Inspects persisted `livingState[slug].recapture` (or an in-flight `"sending"` `recaptureReservation`)
 * against live Paseo agent state.
 * - Legacy pre-isolation left-chat records (`isolated !== true`) are ignored for dedup & jump (kept only as history).
 * - Enforces designId, workspaceId, background flag, recapture label, and strict concrete model compliance.
 * - Classifies terminal states (`archivedAt`, `closed`, `error`, disallowed model) FIRST so the pickup
 *   grace window never masks immediate failures.
 * - Surfaces `"sending"` reservations on canvas reopen so ambiguous sends never appear lost or spawn duplicates.
 */
export async function inspectLivingRecapture(input: {
  recapture: LivingRecapture | null | undefined;
  reservation?: LivingRecaptureReservation | null;
  artboards: readonly LivingArtboardImpact[];
  designId: string | null;
  workspaceId?: string | null;
  paseo?: PaseoApi;
  nowMs: number;
}): Promise<InspectedRecapture | null> {
  const { artboards, designId, paseo, nowMs } = input;
  const pendingFromRes = input.reservation ? reservationAsRecapture(input.reservation) : null;
  const explicitRecapture = input.recapture?.isolated === true ? input.recapture : null;

  // Prefer an active `"sending"` reservation when it is newer than (or has no) promoted isolated recapture.
  const candidate =
    pendingFromRes && (!explicitRecapture || pendingFromRes.sentAt >= explicitRecapture.sentAt)
      ? pendingFromRes
      : explicitRecapture;
  if (!candidate) return null;

  const isFromSendingReservation = Boolean(pendingFromRes && candidate === pendingFromRes);

  if (!designIdsMatch(candidate.designId, designId)) return null;
  // Every workspace of the project sees the run; its agent must still sit in the one that started it.
  const workspaceId = candidate.workspaceId ?? input.workspaceId;

  const remainingIds = artboards
    .filter((board) => board.status !== "fresh" && candidate.artboardIds.includes(board.artboardId))
    .map((board) => board.artboardId);
  if (remainingIds.length === 0) return null;

  const baseOut = {
    agentId: candidate.agentId,
    targetCommit: candidate.targetCommit,
    artboardIds: remainingIds,
    sentAt: candidate.sentAt,
    resolvedModel: candidate.resolvedModel ?? null,
    isolated: true,
  };

  if (!paseo) {
    return { ...baseOut, active: isFromSendingReservation, state: "unknown", error: null };
  }

  let refreshedAgent: LivingAgentSnapshot | null = null;
  let lookupError: unknown = null;
  try {
    const res = await paseo.agents.ref(candidate.agentId).refresh();
    refreshedAgent = (res?.agent as LivingAgentSnapshot | undefined) ?? null;
  } catch (err) {
    lookupError = err;
  }

  if (lookupError) {
    if (isNotFoundError(lookupError)) {
      return { ...baseOut, active: false, state: "stopped", error: null };
    }
    const freshEnough = nowMs - candidate.sentAt >= 0 && nowMs - candidate.sentAt < STALE_UNKNOWN_REFRESH_MS;
    return {
      ...baseOut,
      active: freshEnough,
      state: "unknown",
      error: null,
    };
  }

  if (!refreshedAgent) {
    return { ...baseOut, active: false, state: "stopped", error: null };
  }

  if (refreshedAgent.workspaceId && workspaceId && refreshedAgent.workspaceId !== workspaceId) {
    return null;
  }
  if (refreshedAgent.background === false) {
    return null;
  }
  if (refreshedAgent.labels && refreshedAgent.labels[LIVING_RECAPTURE_LABEL] !== "true") {
    return null;
  }
  const violation = disallowedLivingAgentReason(refreshedAgent, {
    requested: candidate.requestedModel ?? undefined,
    workspaceId: workspaceId ?? undefined,
    requireConcreteModel: true,
  });
  if (violation) {
    return { ...baseOut, active: false, state: "failed", error: violation };
  }

  // Terminal states take precedence over the pickup grace window.
  const status = refreshedAgent.status ?? null;
  if (refreshedAgent.archivedAt || status === "closed") {
    return { ...baseOut, active: false, state: "stopped", error: null };
  }
  if (status === "error" || status === "failed" || status === "cancelled") {
    return {
      ...baseOut,
      active: false,
      state: "failed",
      error: `Screenshot recapture session exited with status "${status}".`,
    };
  }

  if (isAgentPendingPermission(refreshedAgent)) {
    return { ...baseOut, active: true, state: "waiting_permission", error: null };
  }
  if (isAgentTurnActiveOrQueued(refreshedAgent)) {
    return { ...baseOut, active: true, state: "running", error: null };
  }

  // For an in-flight `"sending"` reservation, probe whether the prompt was accepted or still pending.
  if (isFromSendingReservation) {
    const snippets = [input.reservation?.messageId, input.reservation?.runId].filter(
      (s): s is string => Boolean(s),
    );
    const probe = await probeAgentMessageAccepted(paseo, candidate.agentId, snippets).catch(() => ({
      outcome: "unknown" as const,
      accepted: false,
      agent: refreshedAgent,
      terminal: false,
    }));
    if (probe.outcome === "accepted") {
      const elapsed = nowMs - candidate.sentAt;
      if (status === "idle" && !(elapsed >= 0 && elapsed < RECAPTURE_PICKUP_MS)) {
        return { ...baseOut, active: false, state: "stopped", error: null };
      }
      return { ...baseOut, active: true, state: "running", error: null };
    }
    const elapsed = nowMs - candidate.sentAt;
    if (probe.outcome === "unknown" && elapsed >= 0 && elapsed < STALE_UNKNOWN_REFRESH_MS) {
      return { ...baseOut, active: true, state: "unknown", error: null };
    }
    if (status === "idle" && elapsed >= 0 && elapsed < RECAPTURE_PICKUP_MS) {
      return { ...baseOut, active: true, state: "running", error: null };
    }
    return { ...baseOut, active: false, state: "stopped", error: null };
  }

  // Only an idle, non-archived, compliant agent within the short post-send window counts as starting up.
  const elapsed = nowMs - candidate.sentAt;
  if (status === "idle" && elapsed >= 0 && elapsed < RECAPTURE_PICKUP_MS) {
    return { ...baseOut, active: true, state: "running", error: null };
  }

  return { ...baseOut, active: false, state: "stopped", error: null };
}

/** Builds the host-authored recapture prompt targeting the isolated staging copy and scoped commit tool. */
export function buildRecapturePrompt(input: {
  slug: string;
  manifest: Manifest;
  storageRoot: string;
  stagingDir: string;
  workspaceRoot: string;
  report: LivingImpactReport;
  artboardIds: readonly string[];
  targetFilesByBoard: ReadonlyMap<string, { screenshotLocalImages: readonly string[]; hasEmbeddedScreenshot: boolean }>;
}): string {
  const { slug, manifest, storageRoot, stagingDir, workspaceRoot, report, artboardIds, targetFilesByBoard } = input;
  const boards = report.artboards.filter((board) => artboardIds.includes(board.artboardId));
  const liveDir = path.join(storageRoot, slug);
  const target = report.targetSource === "origin" ? `origin/${report.sourceBranch ?? "main"}` : "HEAD";
  const commit = report.targetCommit ?? target;

  const sections = boards.map((board) => {
    const files = [...new Set([...board.uiChangedPaths, ...board.sharedChangedPaths])];
    const more = files.length - HANDOFF_FILE_LIMIT;
    const targets = targetFilesByBoard.get(board.artboardId);
    const hints: string[] = [];
    if (targets?.screenshotLocalImages.length) {
      hints.push(`  Target screenshot image file(s) in staging: ${targets.screenshotLocalImages.join(", ")}`);
    }
    if (targets?.hasEmbeddedScreenshot) {
      hints.push(
        `  Embedded screenshot HTML in staging: ${board.file} (replace ONLY the embedded data:image screenshot payload; keep all surrounding HTML, overlays, and data-dc-id attributes identical)`,
      );
    }
    if (hints.length === 0) {
      hints.push(`  Target file in staging: ${board.file}`);
    }
    return [
      `- ${board.artboardId} ("${board.title}", ${board.file})`,
      ...hints,
      ...(board.status === "unknown"
        ? [`  Never compared with the code. It follows: ${[...board.watchPaths, ...board.sharedWatchPaths].join(", ")}`]
        : [
            `  Commits: ${board.reflectedCommit}..${commit}`,
            `  Changed files: ${files.slice(0, HANDOFF_FILE_LIMIT).join(", ")}${more > 0 ? ` (+${more} more)` : ""}`,
          ]),
    ].join("\n");
  });

  const one = boards.length === 1;
  return [
    `Standalone Living Design screenshot recapture for "${manifest.title}" (${slug}).`,
    `Target commit: ${commit} (${target}) in workspace ${workspaceRoot}.`,
    `Recapture ${one ? "this screenshot artboard" : `these ${boards.length} screenshot artboards`}:`,
    "",
    sections.join("\n\n"),
    "",
    `The staging directory ALREADY contains a copy of the current design:`,
    `  ${stagingDir}/`,
    "",
    `STRICT RULES:`,
    `1. NEVER modify ${liveDir}/ or any repository source files directly.`,
    `2. Run the app at ${commit}, capture the same screens and states again, and write the updated screenshot image file(s) ONLY inside ${stagingDir}/.`,
    `3. NEVER redraw a screenshot artboard as HTML, and NEVER modify design.json, comments.json, tweaks.json, tweaks.css, styles.css, decorative icons, or any unselected artboard.`,
    `4. Keep existing overlays and data-dc-id attributes completely intact.`,
    `5. As your FINAL step, call the tool design_commit_recapture with artboardIds listing the artboards you recaptured (and unchangedArtboards mapping any artboard whose screen did not visibly change to a brief reason).`,
  ].join("\n");
}

function normalizePosixAssetPath(rel: string): string | null {
  const cleaned = path.posix.normalize(rel.replace(/\\/g, "/")).replace(/^\.\//, "");
  if (!cleaned || cleaned.startsWith("../") || cleaned === ".." || path.posix.isAbsolute(cleaned)) return null;
  return cleaned;
}

/**
 * Validates that an updated embedded-screenshot HTML file ONLY replaced embedded `data:image/...`
 * payload(s) with valid decodable raster image(s) while leaving every tag, overlay, style, and
 * `data-dc-id` attribute outside the data URI(s) byte-for-byte identical.
 */
function validateEmbeddedScreenshotHtmlUpdate(liveHtml: string, stagedHtml: string, relPath: string): void {
  const liveSlots = extractEmbeddedImageSlots(liveHtml);
  const stagedSlots = extractEmbeddedImageSlots(stagedHtml);
  if (liveSlots.length === 0 || stagedSlots.length !== liveSlots.length) {
    throw new Error(
      `Refusing commit: "${relPath}" altered embedded screenshot slot structure (keep all overlays and markup intact).`,
    );
  }

  const skeletonOf = (html: string, slots: ReturnType<typeof extractEmbeddedImageSlots>): string => {
    let out = "";
    let cursor = 0;
    for (const slot of slots) {
      out += html.slice(cursor, slot.start);
      out += "__DC_EMBEDDED_IMAGE__";
      cursor = slot.end;
    }
    out += html.slice(cursor);
    return out;
  };

  if (skeletonOf(liveHtml, liveSlots) !== skeletonOf(stagedHtml, stagedSlots)) {
    throw new Error(
      `Refusing commit: "${relPath}" modified HTML, overlays, or data-dc-id attributes outside embedded screenshot image data.`,
    );
  }

  const hasScreenSizedLiveSlot = liveSlots.some((slot) => slot.screenSized);
  let anyRelevantImageChanged = false;

  for (let i = 0; i < liveSlots.length; i++) {
    const liveSlot = liveSlots[i]!;
    const stagedSlot = stagedSlots[i]!;
    if (stagedSlot.bytes.equals(liveSlot.bytes)) continue;
    // Validate every modified embedded image is non-empty, decodable, and structurally complete.
    validateRasterImageByExt(stagedSlot.ext, stagedSlot.bytes);
    if (!hasScreenSizedLiveSlot || liveSlot.screenSized) {
      anyRelevantImageChanged = true;
    }
  }

  if (!anyRelevantImageChanged) {
    throw new Error(
      `Refusing commit: "${relPath}" did not update any screenshot image payload; use unchangedArtboards if the screen did not change.`,
    );
  }
}

async function readStagingFiles(stagingDir: string): Promise<Map<string, Buffer>> {
  const dirInfo = await lstat(stagingDir);
  if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
    throw new Error("Recapture staging directory is missing or unsafe.");
  }
  const realRoot = await realpath(stagingDir);
  const out = new Map<string, Buffer>();
  let totalBytes = 0;

  async function walk(cur: string): Promise<void> {
    const entries = await readdir(cur, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === ".DS_Store" || entry.name.endsWith(".tmp")) continue;
      const full = path.join(cur, entry.name);
      const st = await lstat(full);
      if (st.isSymbolicLink()) throw new Error(`Refusing symlink in recapture staging directory: ${entry.name}`);
      const realFull = await realpath(full);
      const relFromRoot = path.relative(realRoot, realFull);
      if (relFromRoot.startsWith("..") || path.isAbsolute(relFromRoot)) {
        throw new Error(`Staging file escapes staging directory: ${entry.name}`);
      }
      if (st.isDirectory()) {
        await walk(realFull);
      } else if (st.isFile()) {
        if (out.size >= MAX_BUNDLE_FILES) {
          throw new Error(`Recapture staging exceeds ${MAX_BUNDLE_FILES} file limit.`);
        }
        if (totalBytes + st.size > MAX_BUNDLE_BYTES) {
          throw new Error(`Recapture staging exceeds ${MAX_BUNDLE_BYTES / 1024 / 1024} MB size limit.`);
        }
        const bytes = await readFile(realFull);
        totalBytes += bytes.length;
        if (totalBytes > MAX_BUNDLE_BYTES) {
          throw new Error(`Recapture staging exceeds ${MAX_BUNDLE_BYTES / 1024 / 1024} MB size limit.`);
        }
        const rel = relFromRoot.split(path.sep).join("/");
        out.set(rel, bytes);
      }
    }
  }

  await walk(realRoot);
  return out;
}

/**
 * Starts (or idempotently joins) a host-managed standalone non-Opus screenshot recapture session.
 * - Serializes via `inFlightRecaptures` + `store.withDesignLock` + durable `recaptureReservation`.
 * - Enforces `livingCatchupEnabled`, `authorizeLocal: true` with 4 TOCTOU anchors, zero open comments,
 *   no sync conflict, required commit tool capability, and strict zero-token pre-send model verification.
 * - Preserves reservations on ambiguous/unknown `send()` outcomes and recovers them cleanly on reopen or retry.
 */
export async function startLivingRecapture(input: StartLivingRecaptureInput): Promise<StartLivingRecaptureResult> {
  const key = `${path.resolve(input.storageRoot)}::${input.slug}`;
  const requestedSorted = [...new Set(input.artboardIds)].sort();
  if (requestedSorted.length === 0) {
    throw new Error("Select at least one screenshot artboard to recapture.");
  }

  // Coalesce concurrent in-process clicks cleanly before acquiring design lock.
  const existingInFlight = inFlightRecaptures.get(key);
  if (existingInFlight) {
    const settled = await existingInFlight.catch(() => null);
    if (
      settled &&
      (!input.expectedTargetCommit || settled.targetCommit === input.expectedTargetCommit) &&
      requestedSorted.every((id) => settled.artboardIds.includes(id))
    ) {
      return { ...settled, reused: true };
    }
  }

  const runPromise = executeStartLivingRecapture(input, requestedSorted);
  inFlightRecaptures.set(key, runPromise);
  try {
    return await runPromise;
  } finally {
    if (inFlightRecaptures.get(key) === runPromise) {
      inFlightRecaptures.delete(key);
    }
  }
}

async function executeStartLivingRecapture(
  input: StartLivingRecaptureInput,
  selectedIds: readonly string[],
): Promise<StartLivingRecaptureResult> {
  const activeConfig = () => input.getConfig?.() ?? input.config;
  if (!activeConfig().livingCatchupEnabled) {
    throw new Error("Living Design is disabled in Design Canvas settings.");
  }

  const now = input.now ?? Date.now;
  const runner = input.runner ?? defaultCommandRunner;
  const paseoHome = input.paseoHome ?? resolvePaseoHome();
  const meta: store.CanvasMetaUpdate = { workspaceId: input.workspaceId, workspaceRoot: input.workspaceRoot };

  // Validate model policy BEFORE taking reservations or touching staging directories.
  const model = input.preResolvedModel ?? (await resolveLivingModelConfig(input.paseo, activeConfig()));
  const requestedModel: LivingRequestedModel = { provider: model.provider, isRoute: model.isRoute };

  const impact = await analyzeLivingImpact({
    storageRoot: input.storageRoot,
    workspaceRoot: input.workspaceRoot,
    workspaceId: input.workspaceId,
    slug: input.slug,
    config: activeConfig(),
    fetchOrigin: false,
    paseo: input.paseo,
    paseoHome,
    runner,
    now,
  });
  if (!impact.hasLiving || !impact.targetCommit) {
    throw new Error(`Design "${input.slug}" has no valid Living target commit to recapture against.`);
  }
  const impactById = new Map(impact.artboards.map((b) => [b.artboardId, b]));
  for (const boardId of selectedIds) {
    const board = impactById.get(boardId);
    if (!board) throw new Error(`Artboard "${boardId}" does not exist in design "${input.slug}".`);
    if (board.kind !== "screenshot") {
      throw new Error(`Artboard "${board.title}" (${boardId}) is not a screenshot artboard.`);
    }
  }

  const repo = await detectGitHubRepo(input.workspaceRoot, { runner }).catch(() => null);
  const repoNodeId = repo ? await getBoundRepoNodeId(repo.repositoryId, paseoHome) : null;

  type LockDecision =
    | { kind: "reused"; result: StartLivingRecaptureResult }
    | {
        kind: "start";
        runId: string;
        messageId: string;
        stagingDir: string;
        previousStagingDir: string | null;
        targetCommit: string;
        targetSource: "origin" | "head" | null;
        targetBranch: string | null;
        manifest: Manifest;
        designId: string | null;
        startFiles: Record<string, string>;
        startTracking: { sourceRef: string | null; baselines: Record<string, string | null> };
        targetFilesByBoard: Map<string, { screenshotLocalImages: string[]; hasEmbeddedScreenshot: boolean }>;
      };

  const decision: LockDecision = await store.withDesignLock(input.storageRoot, input.slug, async () => {
    if (!activeConfig().livingCatchupEnabled) {
      throw new Error("Living Design is disabled in Design Canvas settings.");
    }
    const manifestRead = await store.readManifest(input.storageRoot, input.slug);
    if (!manifestRead.manifest?.living) {
      throw new Error(`Design "${input.slug}" no longer has Living Design enabled.`);
    }
    const manifest = manifestRead.manifest;
    const living = manifestRead.manifest.living;
    const canvasRead = await readCanvasFileDistinguishingMissing(input.storageRoot);
    if (canvasRead.unreadable) {
      throw new Error("Canvas metadata is unreadable or corrupt.");
    }
    if (hasUnresolvedConflict(canvasRead.canvas?.syncState?.[input.slug])) {
      throw new Error(`Design "${input.slug}" has an unresolved GitHub sync conflict; resolve it before syncing.`);
    }

    let comments;
    try {
      comments = await store.readComments(input.storageRoot, input.slug);
    } catch (error) {
      throw new Error(`Cannot verify open comments safely (${describe(error)}).`);
    }
    const openOnSelected = comments.comments.filter((c) => isOpen(c) && selectedIds.includes(c.anchor.artboardId)).length;
    if (openOnSelected > 0) {
      throw new Error(`${openOnSelected} open comment(s) exist on selected screenshot artboard(s); settle them before recapturing.`);
    }

    const liveDir = path.join(input.storageRoot, input.slug);
    const manifestBoards = new Map(manifest.artboards.map((b) => [b.id, b]));
    const targetFilesByBoard = new Map<string, { screenshotLocalImages: string[]; hasEmbeddedScreenshot: boolean }>();
    for (const boardId of selectedIds) {
      const board = manifestBoards.get(boardId);
      if (!board) throw new Error(`Artboard "${boardId}" no longer exists in design.`);
      const kindRes = await classifyArtboardKind(liveDir, board.file, manifest.livingScopes?.artboards?.[boardId]?.kind);
      if (kindRes.kind !== "screenshot") {
        throw new Error(`Artboard "${board.title}" is not a screenshot artboard.`);
      }
      const assets = await collectArtboardRasterAssets(liveDir, board.file);
      targetFilesByBoard.set(boardId, {
        screenshotLocalImages: assets.screenshotLocalImages,
        hasEmbeddedScreenshot: assets.hasEmbeddedScreenshot,
      });
    }

    const liveSnap = await captureDesignSnapshot(input.storageRoot, input.slug);
    const targetBranch = living.sourceRef?.trim() || impact.sourceBranch;
    const lockedTarget = await resolveLivingTarget({
      workspaceRoot: input.workspaceRoot,
      sourceBranch: targetBranch,
      preferredSource: impact.targetSource === "none" ? null : impact.targetSource,
      fetchOrigin: false,
      runner,
    });
    const resolvedTargetCommit = lockedTarget.targetCommit;
    if (!resolvedTargetCommit) {
      throw new Error("Target Git commit is no longer available.");
    }

    await ensureLocalLivingAuthLocked({
      storageRoot: input.storageRoot,
      slug: input.slug,
      manifest,
      canvas: canvasRead.canvas,
      repositoryId: repo?.repositoryId ?? null,
      repoNodeId,
      targetCommit: resolvedTargetCommit,
      liveDigest: liveSnap.contentDigest,
      anchors: {
        authorizeLocal: input.authorizeLocal,
        expectedDesignId: input.expectedDesignId,
        expectedLivingConfigHash: input.expectedLivingConfigHash,
        expectedTargetCommit: input.expectedTargetCommit,
        expectedLiveDigest: input.expectedLiveDigest,
      },
      meta,
      now,
    });

    const curState = canvasRead.canvas?.livingState?.[input.slug];
    const nowMs = now();

    // 1. Recover or guard against an existing durable reservation (crash recovery / ambiguous send).
    const existingRes = curState?.recaptureReservation ?? null;
    if (existingRes && designIdsMatch(existingRes.designId, manifest.designId ?? null)) {
      if (existingRes.phase === "sending" && existingRes.agentId) {
        const snippets = [existingRes.messageId, existingRes.runId].filter((s): s is string => Boolean(s));
        const probe = await probeAgentMessageAccepted(input.paseo, existingRes.agentId, snippets).catch(() => ({
          outcome: "unknown" as const,
          accepted: false,
          agent: null,
          terminal: false,
        }));

        if (probe.outcome === "accepted") {
          const policyViolation = disallowedLivingAgentReason(probe.agent, {
            requested: existingRes.requestedModel ?? undefined,
            workspaceId: existingRes.workspaceId ?? input.workspaceId,
            requireConcreteModel: true,
          });
          if (policyViolation) {
            const archived = probe.terminal || (await archiveAgentConfirmed(input.paseo, existingRes.agentId).catch(() => false));
            if (archived) {
              await persistLivingState(
                input.storageRoot,
                input.slug,
                {
                  ...(curState ?? { status: "stale" as const, updatedAt: nowMs }),
                  recaptureReservation: null,
                  lastError: policyViolation,
                  updatedAt: nowMs,
                },
                meta,
              );
              if (existingRes.stagingDir) await safeRemoveCandidateDir(existingRes.stagingDir, paseoHome);
            }
            throw new Error(policyViolation);
          }
          const elapsed = nowMs - existingRes.startedAt;
          const stillActive =
            !probe.terminal &&
            (isAgentTurnActiveOrQueued(probe.agent) ||
              (probe.agent?.status === "idle" && elapsed >= 0 && elapsed < RECAPTURE_PICKUP_MS));
          if (!stillActive) {
            await persistLivingState(
              input.storageRoot,
              input.slug,
              {
                ...(curState ?? { status: "stale" as const, updatedAt: nowMs }),
                recaptureReservation: null,
                updatedAt: nowMs,
              },
              meta,
            );
            if (existingRes.stagingDir) await safeRemoveCandidateDir(existingRes.stagingDir, paseoHome);
          } else {
            const promoted: LivingRecapture = {
              agentId: existingRes.agentId,
              targetCommit: existingRes.targetCommit,
              ...(existingRes.targetSource !== undefined ? { targetSource: existingRes.targetSource } : {}),
              ...(existingRes.targetBranch !== undefined ? { targetBranch: existingRes.targetBranch } : {}),
              artboardIds: existingRes.artboardIds,
              sentAt: existingRes.startedAt,
              runId: existingRes.runId,
              designId: existingRes.designId ?? manifest.designId ?? null,
              workspaceId: existingRes.workspaceId ?? input.workspaceId,
              ...(existingRes.requestedModel !== undefined ? { requestedModel: existingRes.requestedModel } : {}),
              resolvedModel: existingRes.resolvedModel ?? null,
              stagingDir: existingRes.stagingDir ?? null,
              isolated: true,
              ...(existingRes.startFiles ? { startFiles: existingRes.startFiles } : {}),
              ...(existingRes.startTracking ? { startTracking: existingRes.startTracking } : {}),
            };
            await persistLivingState(
              input.storageRoot,
              input.slug,
              {
                ...(curState ?? { status: "stale" as const, updatedAt: nowMs }),
                recapture: promoted,
                recaptureReservation: null,
                updatedAt: nowMs,
              },
              meta,
            );
            if (
              existingRes.targetCommit === resolvedTargetCommit &&
              selectedIds.every((id) => existingRes.artboardIds.includes(id))
            ) {
              return {
                kind: "reused",
                result: {
                  slug: input.slug,
                  agentId: existingRes.agentId,
                  runId: existingRes.runId,
                  targetCommit: existingRes.targetCommit,
                  artboardIds: existingRes.artboardIds,
                  resolvedModel: existingRes.resolvedModel ?? null,
                  reused: true,
                },
              };
            }
            throw new Error(
              "Another screenshot recapture session is already running for different artboards or a different commit. Wait for it to finish or inspect it first.",
            );
          }
        } else if (probe.outcome === "unknown") {
          // NEVER drop reservation or spawn a fresh runId while the previous send outcome is unknown!
          throw new Error(
            "A previous screenshot recapture session dispatch is still unconfirmed on this host; keeping its reservation to prevent duplicate sessions. Try again once the host responds.",
          );
        } else {
          // Confirmed `not_accepted`: only release the old reservation once the previous agent is confirmed terminated.
          const confirmedDead = probe.terminal || (await archiveAgentConfirmed(input.paseo, existingRes.agentId));
          if (!confirmedDead) {
            throw new Error(
              "Could not confirm termination of the previous unaccepted screenshot recapture session; keeping its reservation to prevent duplicate sessions.",
            );
          }
        }
      } else if (existingRes.phase === "creating" && nowMs - existingRes.updatedAt < RESERVATION_STALE_MS) {
        throw new Error("A screenshot recapture session is already starting for this design. Try again in a moment.");
      }
    }

    // 2. Check existing persisted isolated recapture against live agent state (legacy non-isolated records are ignored).
    const existingRecapture = curState?.recapture?.isolated === true ? curState.recapture : null;
    if (existingRecapture) {
      const inspected = await inspectLivingRecapture({
        recapture: existingRecapture,
        artboards: impact.artboards,
        designId: manifest.designId ?? null,
        workspaceId: input.workspaceId,
        paseo: input.paseo,
        nowMs,
      });
      if (inspected?.active) {
        if (
          inspected.targetCommit === resolvedTargetCommit &&
          selectedIds.every((id) => inspected.artboardIds.includes(id))
        ) {
          return {
            kind: "reused",
            result: {
              slug: input.slug,
              agentId: inspected.agentId,
              runId: existingRecapture.runId ?? inspected.agentId,
              targetCommit: inspected.targetCommit,
              artboardIds: inspected.artboardIds,
              resolvedModel: inspected.resolvedModel,
              reused: true,
            },
          };
        }
        throw new Error(
          "Another screenshot recapture session is already running for different artboards or a different commit. Wait for it to finish or inspect it first.",
        );
      }
    }

    await keepSnapshot(input.storageRoot, input.slug, liveSnap);

    // 3. Allocate fresh runId, stable messageId, isolated staging copy, and durable reservation BEFORE releasing lock.
    const runId = `rec-${randomBytes(4).toString("hex")}`;
    const messageId = buildStableMessageId("living-recapture", input.slug, [runId]);
    const stagingDir = await resolveCandidateDir(input.storageRoot, input.slug, resolvedTargetCommit, paseoHome, runId);
    for (const [relPath, bytes] of liveSnap.files.entries()) {
      if (relPath.startsWith(".shared/")) continue;
      const dest = path.join(stagingDir, relPath);
      await mkdir(path.dirname(dest), { recursive: true });
      await writeFile(dest, bytes);
    }

    const startFiles = Object.fromEntries([...liveSnap.files].map(([file, bytes]) => [file, hashOf(bytes)!]));
    const startTracking = {
      sourceRef: living.sourceRef?.trim() || null,
      baselines: Object.fromEntries(selectedIds.map((id) => [id, baselineOf(manifest, id)])),
    };
    const targetSource = lockedTarget.targetSource === "none" ? null : lockedTarget.targetSource;

    const reservation: LivingRecaptureReservation = {
      runId,
      designId: manifest.designId ?? null,
      workspaceId: input.workspaceId,
      targetCommit: resolvedTargetCommit,
      targetSource,
      targetBranch: targetBranch ?? null,
      artboardIds: [...selectedIds],
      agentId: null,
      messageId,
      phase: "creating",
      requestedModel,
      resolvedModel: model.provider,
      stagingDir,
      startFiles,
      startTracking,
      startedAt: nowMs,
      updatedAt: nowMs,
      lastError: null,
    };
    await persistLivingState(
      input.storageRoot,
      input.slug,
      {
        ...(curState ?? {
          status: "stale" as const,
          designId: manifest.designId ?? null,
          targetCommit: resolvedTargetCommit,
          updatedAt: nowMs,
        }),
        recaptureReservation: reservation,
        updatedAt: nowMs,
      },
      meta,
    );

    const prevStagingDir =
      existingRecapture?.stagingDir && existingRecapture.stagingDir !== stagingDir
        ? existingRecapture.stagingDir
        : existingRes?.stagingDir && existingRes.stagingDir !== stagingDir
          ? existingRes.stagingDir
          : null;

    return {
      kind: "start",
      runId,
      messageId,
      stagingDir,
      previousStagingDir: prevStagingDir,
      targetCommit: resolvedTargetCommit,
      targetSource,
      targetBranch: targetBranch ?? null,
      manifest,
      designId: manifest.designId ?? null,
      startFiles,
      startTracking,
      targetFilesByBoard,
    };
  });

  if (decision.kind === "reused") {
    return decision.result;
  }

  const prompt = buildRecapturePrompt({
    slug: input.slug,
    manifest: decision.manifest,
    storageRoot: input.storageRoot,
    stagingDir: decision.stagingDir,
    workspaceRoot: input.workspaceRoot,
    report: { ...impact, targetCommit: decision.targetCommit },
    artboardIds: selectedIds,
    targetFilesByBoard: decision.targetFilesByBoard,
  });

  try {
    const spawned = await spawnVerifiedLivingAgent({
      paseo: input.paseo,
      workspaceId: input.workspaceId,
      model,
      idempotencyKey: decision.runId,
      title: `Living recapture: ${decision.manifest.title}`,
      labels: { [LIVING_RECAPTURE_LABEL]: "true" },
      metadata: {
        "design-canvas.recapture": {
          slug: input.slug,
          designId: decision.designId,
          runId: decision.runId,
          targetCommit: decision.targetCommit,
        },
      },
      autoArchive: false,
      requireRecaptureCommitTool: true,
      prompt,
      messageId: decision.messageId,
      getConfig: activeConfig,
      onAgentVerified: async ({ agentId, resolvedModel }) => {
        await store.withDesignLock(input.storageRoot, input.slug, async () => {
          const fresh = await readCanvasFileDistinguishingMissing(input.storageRoot);
          const cur = fresh.canvas?.livingState?.[input.slug];
          if (!cur?.recaptureReservation || cur.recaptureReservation.runId !== decision.runId) {
            throw new Error("Screenshot recapture reservation was superseded before dispatch.");
          }
          await persistLivingState(
            input.storageRoot,
            input.slug,
            {
              ...cur,
              recaptureReservation: {
                ...cur.recaptureReservation,
                agentId,
                phase: "sending",
                resolvedModel,
                updatedAt: now(),
              },
              updatedAt: now(),
            },
            meta,
          );
        });
      },
    });

    const sentAt = now();
    await store.withDesignLock(input.storageRoot, input.slug, async () => {
      const fresh = await readCanvasFileDistinguishingMissing(input.storageRoot);
      const cur = fresh.canvas?.livingState?.[input.slug];
      // Enforce reservation ownership strictly: if the agent already committed during send() and cleared the
      // reservation, or another run took ownership, never overwrite the newer state.
      if (!cur?.recaptureReservation || cur.recaptureReservation.runId !== decision.runId) return;
      const nextRecapture: LivingRecapture = {
        agentId: spawned.agentId,
        targetCommit: decision.targetCommit,
        targetSource: decision.targetSource,
        targetBranch: decision.targetBranch,
        artboardIds: [...selectedIds],
        sentAt,
        runId: decision.runId,
        designId: decision.designId,
        workspaceId: input.workspaceId,
        requestedModel,
        resolvedModel: spawned.resolvedModel,
        stagingDir: decision.stagingDir,
        isolated: true,
        startFiles: decision.startFiles,
        startTracking: decision.startTracking,
      };
      await persistLivingState(
        input.storageRoot,
        input.slug,
        {
          ...(cur ?? {
            status: "stale" as const,
            designId: decision.designId,
            targetCommit: decision.targetCommit,
            updatedAt: sentAt,
          }),
          recapture: nextRecapture,
          recaptureReservation: null,
          updatedAt: sentAt,
        },
        meta,
      );
    });

    if (decision.previousStagingDir) {
      await safeRemoveCandidateDir(decision.previousStagingDir, paseoHome);
    }

    return {
      slug: input.slug,
      agentId: spawned.agentId,
      runId: decision.runId,
      targetCommit: decision.targetCommit,
      artboardIds: [...selectedIds],
      resolvedModel: spawned.resolvedModel,
      reused: false,
    };
  } catch (err) {
    const msg = describe(err);
    if (err instanceof LivingDispatchAmbiguousError) {
      // Preserve reservation + stagingDir + runId + messageId on ambiguous send so reopen/retry recovers the exact run.
      await store
        .withDesignLock(input.storageRoot, input.slug, async () => {
          const fresh = await readCanvasFileDistinguishingMissing(input.storageRoot);
          const cur = fresh.canvas?.livingState?.[input.slug];
          if (!cur?.recaptureReservation || cur.recaptureReservation.runId !== decision.runId) return;
          await persistLivingState(
            input.storageRoot,
            input.slug,
            {
              ...cur,
              recaptureReservation: {
                ...cur.recaptureReservation,
                agentId: err.agentId,
                phase: "sending",
                resolvedModel: err.resolvedModel,
                lastError: msg.slice(0, 500),
                updatedAt: now(),
              },
              updatedAt: now(),
            },
            meta,
          );
        })
        .catch(() => {});
      throw new Error(msg);
    }

    await store
      .withDesignLock(input.storageRoot, input.slug, async () => {
        const fresh = await readCanvasFileDistinguishingMissing(input.storageRoot);
        const cur = fresh.canvas?.livingState?.[input.slug];
        if (!cur?.recaptureReservation || cur.recaptureReservation.runId !== decision.runId) return;
        await persistLivingState(
          input.storageRoot,
          input.slug,
          {
            ...cur,
            recaptureReservation: null,
            updatedAt: now(),
          },
          meta,
        );
      })
      .catch(() => {});
    await safeRemoveCandidateDir(decision.stagingDir, paseoHome);
    throw new Error(msg);
  }
}

export interface BoundRecaptureLookup {
  slug: string;
  recapture: LivingRecapture;
  fromReservation: boolean;
}

/**
 * Finds the exact design slug bound to `agentId` (and optional `workspaceId`) on `storageRoot`.
 * Recognizes BOTH promoted `livingState[slug].recapture` AND pre-ACK `"sending"` `recaptureReservation`
 * so tool calls (`design_read`, `design_commit_recapture`) succeed immediately after agent binding.
 */
export async function findBoundRecaptureForAgent(input: {
  storageRoot: string;
  agentId: string;
  workspaceId?: string | null;
}): Promise<BoundRecaptureLookup | null> {
  const { canvas } = await readCanvasFileDistinguishingMissing(input.storageRoot);
  if (!canvas?.livingState) return null;
  for (const [slug, state] of Object.entries(canvas.livingState)) {
    const rec = state?.recapture;
    if (rec && rec.isolated === true && rec.agentId === input.agentId) {
      if (!input.workspaceId || !rec.workspaceId || rec.workspaceId === input.workspaceId) {
        return { slug, recapture: rec, fromReservation: false };
      }
    }
    const resRec = state?.recaptureReservation ? reservationAsRecapture(state.recaptureReservation) : null;
    if (resRec && resRec.agentId === input.agentId) {
      if (!input.workspaceId || !resRec.workspaceId || resRec.workspaceId === input.workspaceId) {
        return { slug, recapture: resRec, fromReservation: true };
      }
    }
  }
  return null;
}

/**
 * Least-privilege atomic staging commit invoked exclusively by the scoped `design_commit_recapture` tool.
 * - Binds strictly to the calling `agentId` + `workspaceId` -> persisted `livingState[slug].recapture` (or `"sending"` reservation).
 * - Re-verifies live settings, active (non-archiving) workspace, `evaluateLivingExecutionAuth`, strict concrete
 *   non-Opus model compliance, target branch `leadsToTarget`, run ownership, no sync conflicts, zero open
 *   comments, shared-asset exclusivity, full raster/embedded image integrity, and local edit protection
 *   (including on `unchangedArtboards`) BOTH inside lock AND immediately before atomic swap.
 */
export async function commitLivingRecapture(input: {
  storageRoot: string;
  workspaceRoot: string;
  workspaceId: string | null;
  agentId: string;
  artboardIds?: string[];
  unchangedArtboards?: Record<string, string>;
  config: DesignCanvasConfig;
  getConfig?: () => DesignCanvasConfig;
  getReadyConfig?: () => Promise<DesignCanvasConfig>;
  paseo?: PaseoApi;
  paseoHome?: string;
  runner?: CommandRunner;
  now?: () => number;
}): Promise<{
  slug: string;
  committedArtboardIds: string[];
  remainingArtboardIds: string[];
  targetCommit: string;
}> {
  const readLiveConfig = async (): Promise<DesignCanvasConfig> =>
    input.getReadyConfig ? await input.getReadyConfig() : (input.getConfig?.() ?? input.config);

  const initialCfg = await readLiveConfig();
  if (!initialCfg.livingCatchupEnabled) {
    throw new Error("Living Design is disabled in Design Canvas settings; refusing recapture commit.");
  }

  const now = input.now ?? Date.now;
  const runner = input.runner ?? defaultCommandRunner;
  const paseoHome = input.paseoHome ?? resolvePaseoHome();

  const bound = await findBoundRecaptureForAgent({
    storageRoot: input.storageRoot,
    agentId: input.agentId,
    workspaceId: input.workspaceId,
  });
  if (!bound) {
    throw new Error("This session is not bound to an active Living Design screenshot recapture run.");
  }

  const { slug } = bound;
  const repo = await detectGitHubRepo(input.workspaceRoot, { runner }).catch(() => null);
  const repoNodeId = repo ? await getBoundRepoNodeId(repo.repositoryId, paseoHome) : null;
  const defaultBranch = repo?.defaultBranch ?? (await detectDefaultBranchFromGit(input.workspaceRoot, runner));
  const meta: store.CanvasMetaUpdate = { workspaceId: input.workspaceId, workspaceRoot: input.workspaceRoot };

  const resolveBoundInState = (
    state: { recapture?: LivingRecapture | null; recaptureReservation?: LivingRecaptureReservation | null } | undefined,
  ): { recapture: LivingRecapture; fromReservation: boolean } | null => {
    if (!state) return null;
    if (state.recapture && state.recapture.isolated === true && state.recapture.agentId === input.agentId) {
      return { recapture: state.recapture, fromReservation: false };
    }
    const fromRes = state.recaptureReservation ? reservationAsRecapture(state.recaptureReservation) : null;
    if (fromRes && fromRes.agentId === input.agentId) {
      return { recapture: fromRes, fromReservation: true };
    }
    return null;
  };

  const result = await store.withDesignLock(input.storageRoot, slug, async () => {
    const verifyHostAndTarget = async (
      expectedRec: LivingRecapture,
      prevLivingSourceRef: string | null | undefined,
    ): Promise<void> => {
      const liveCfg = await readLiveConfig();
      if (!liveCfg.livingCatchupEnabled) {
        throw new Error("Living Design is disabled in Design Canvas settings; refusing recapture commit.");
      }

      if (input.paseo && input.workspaceId) {
        const wsState = await probeWorkspaceState(input.paseo, input.workspaceId);
        if (wsState === "archived") {
          throw new Error("This workspace is archived or being archived; refusing screenshot recapture commit.");
        }
      }

      if (input.paseo) {
        const refreshed = (await input.paseo.agents.ref(input.agentId).refresh().catch(() => null))?.agent as
          | LivingAgentSnapshot
          | undefined;
        const violation = disallowedLivingAgentReason(refreshed, {
          requested: expectedRec.requestedModel ?? undefined,
          workspaceId: input.workspaceId ?? undefined,
          requireConcreteModel: true,
        });
        if (violation) {
          throw new Error(violation);
        }
        if (refreshed?.labels && refreshed.labels[LIVING_RECAPTURE_LABEL] !== "true") {
          throw new Error("Calling session does not carry the Living Design recapture label.");
        }
      }

      const freshCanvas = await readCanvasFileDistinguishingMissing(input.storageRoot);
      if (freshCanvas.unreadable || !freshCanvas.canvas) {
        throw new Error("Canvas metadata is unreadable or corrupt.");
      }
      if (hasUnresolvedConflict(freshCanvas.canvas.syncState?.[slug])) {
        throw new Error(`Design "${slug}" has an unresolved GitHub sync conflict; resolve it before committing screenshots.`);
      }
      const owned = resolveBoundInState(freshCanvas.canvas.livingState?.[slug]);
      if (
        !owned ||
        owned.recapture.agentId !== expectedRec.agentId ||
        (expectedRec.runId && owned.recapture.runId !== expectedRec.runId) ||
        owned.recapture.targetCommit !== expectedRec.targetCommit
      ) {
        throw new Error("Recapture run is no longer active or was superseded by a newer sync.");
      }

      const branch = expectedRec.targetBranch ?? prevLivingSourceRef?.trim() ?? defaultBranch;
      const preferredSource = expectedRec.targetSource ?? (branch ? "origin" : null);
      const liveTarget = await resolveLivingTarget({
        workspaceRoot: input.workspaceRoot,
        sourceBranch: branch,
        preferredSource,
        fetchOrigin: false,
        runner,
      });
      const stillOnBranch = await leadsToTarget(
        runner,
        input.workspaceRoot,
        expectedRec.targetCommit,
        liveTarget.targetCommit,
      );
      if (!stillOnBranch) {
        throw new Error(
          `Target commit ${expectedRec.targetCommit.slice(0, 7)} is no longer on the tracked branch (${liveTarget.targetCommit?.slice(0, 7) ?? "unavailable"}); run Sync again.`,
        );
      }
    };

    const canvasRead = await readCanvasFileDistinguishingMissing(input.storageRoot);
    if (canvasRead.unreadable || !canvasRead.canvas) {
      throw new Error("Canvas metadata is unreadable or corrupt.");
    }
    const owned = resolveBoundInState(canvasRead.canvas.livingState?.[slug]);
    if (!owned) {
      throw new Error("Recapture run is no longer active or was superseded by a newer sync.");
    }
    const recapture = owned.recapture;
    if (input.workspaceId && recapture.workspaceId && recapture.workspaceId !== input.workspaceId) {
      throw new Error("Recapture run belongs to a different workspace.");
    }
    if (!recapture.stagingDir) {
      throw new Error("Recapture run is missing its isolated staging directory.");
    }
    if (hasUnresolvedConflict(canvasRead.canvas.syncState?.[slug])) {
      throw new Error(`Design "${slug}" has an unresolved GitHub sync conflict; resolve it before committing screenshots.`);
    }

    const manifestRead = await store.readManifest(input.storageRoot, slug);
    if (!manifestRead.manifest?.living) {
      throw new Error(`Design "${slug}" no longer has Living Design enabled.`);
    }
    const manifest = manifestRead.manifest;
    const prevLiving = manifestRead.manifest.living;
    if (!designIdsMatch(recapture.designId, manifest.designId ?? null)) {
      throw new Error("Design identity changed while screenshot recapture was running; refusing commit.");
    }

    await verifyHostAndTarget(recapture, prevLiving.sourceRef);

    const authCheck = evaluateLivingExecutionAuth({
      canvas: canvasRead.canvas,
      slug,
      manifest,
      repositoryId: repo?.repositoryId ?? null,
      repoNodeId,
    });
    if (!authCheck.authorized) {
      throw new Error(authCheck.reason ?? "Local Living Design authorization is no longer valid.");
    }

    const requestedIds = input.artboardIds?.length
      ? [...new Set(input.artboardIds)]
      : [...recapture.artboardIds];
    if (requestedIds.length === 0) {
      throw new Error("Provide at least one bound screenshot artboard ID to commit.");
    }
    const boundSet = new Set(recapture.artboardIds);
    for (const id of requestedIds) {
      if (!boundSet.has(id)) {
        throw new Error(`Artboard "${id}" is not part of this recapture run (allowed: ${recapture.artboardIds.join(", ")}).`);
      }
    }

    // Check tracking stability for the committed artboards.
    const tracking = recapture.startTracking;
    if (tracking) {
      if ((prevLiving.sourceRef?.trim() || null) !== tracking.sourceRef) {
        throw new Error("Living Design tracking branch changed while recapture was running.");
      }
      for (const id of requestedIds) {
        if (id in tracking.baselines && baselineOf(manifest, id) !== tracking.baselines[id]) {
          throw new Error(`Baseline for artboard "${id}" changed while recapture was running.`);
        }
      }
    }

    let comments;
    try {
      comments = await store.readComments(input.storageRoot, slug);
    } catch (error) {
      throw new Error(`Cannot verify open comments safely (${describe(error)}).`);
    }

    const liveSnap = await captureDesignSnapshot(input.storageRoot, slug);
    const liveDir = path.join(input.storageRoot, slug);
    const boardById = new Map(manifest.artboards.map((b) => [b.id, b]));

    // Inspect raster asset references across ALL artboards (both screenshot images and decorative icons)
    // so shared assets cannot be mutated behind unselected artboards' backs.
    const assetOwners = new Map<string, Set<string>>();
    const boardAssets = new Map<
      string,
      { allLocalImages: string[]; screenshotLocalImages: string[]; hasEmbeddedScreenshot: boolean }
    >();
    for (const board of manifest.artboards) {
      const assets = await collectArtboardRasterAssets(liveDir, board.file);
      const allLocal = assets.localImages
        .map(normalizePosixAssetPath)
        .filter((p): p is string => Boolean(p));
      const screenshotLocal = assets.screenshotLocalImages
        .map(normalizePosixAssetPath)
        .filter((p): p is string => Boolean(p));
      boardAssets.set(board.id, {
        allLocalImages: allLocal,
        screenshotLocalImages: screenshotLocal,
        hasEmbeddedScreenshot: assets.hasEmbeddedScreenshot,
      });
      for (const img of allLocal) {
        let owners = assetOwners.get(img);
        if (!owners) {
          owners = new Set<string>();
          assetOwners.set(img, owners);
        }
        owners.add(board.id);
      }
    }

    const allowedRasterFiles = new Set<string>();
    const allowedEmbeddedHtmlFiles = new Set<string>();
    const deferredBoundFiles = new Set<string>();
    const boardTargetFiles = new Map<string, Set<string>>();

    for (const id of requestedIds) {
      const board = boardById.get(id);
      if (!board) throw new Error(`Artboard "${id}" no longer exists in live design.`);
      const kindRes = await classifyArtboardKind(liveDir, board.file, manifest.livingScopes?.artboards?.[id]?.kind);
      if (kindRes.kind !== "screenshot") {
        throw new Error(`Artboard "${id}" is no longer classified as a screenshot artboard.`);
      }
      const openCount = comments.comments.filter((c) => isOpen(c) && c.anchor.artboardId === id).length;
      if (openCount > 0) {
        throw new Error(`Artboard "${id}" gained ${openCount} open comment(s) during recapture; refusing overwrite.`);
      }
      const assets = boardAssets.get(id)!;
      const targets = new Set<string>();
      for (const img of assets.screenshotLocalImages) {
        allowedRasterFiles.add(img);
        targets.add(img);
      }
      if (assets.hasEmbeddedScreenshot) {
        allowedEmbeddedHtmlFiles.add(board.file);
        targets.add(board.file);
      }
      boardTargetFiles.set(id, targets);
    }

    // Verify startFiles integrity for EVERY requested artboard (BOTH updated AND unchangedArtboards!)
    // so concurrent local edits cannot be overwritten or silently marked fresh via unchangedArtboards.
    const startFiles = recapture.startFiles;
    if (startFiles) {
      for (const id of requestedIds) {
        const board = boardById.get(id)!;
        const targets = boardTargetFiles.get(id) ?? new Set<string>();
        const filesToCheck = new Set<string>([board.file, ...targets]);
        for (const trackedFile of filesToCheck) {
          if (hashOf(liveSnap.files.get(trackedFile)) !== startFiles[trackedFile]) {
            throw new Error(
              `File "${trackedFile}" on artboard "${id}" was modified locally during recapture; preserving local edits.`,
            );
          }
        }
      }
    }

    // Track target files owned by OTHER bound artboards in this same run so partial commits ignore
    // sibling screenshots staged ahead of time without installing them prematurely.
    const requestedSet = new Set(requestedIds);
    for (const id of recapture.artboardIds) {
      if (requestedSet.has(id)) continue;
      const board = boardById.get(id);
      const assets = boardAssets.get(id);
      if (!board || !assets) continue;
      for (const img of assets.screenshotLocalImages) {
        if (!allowedRasterFiles.has(img)) deferredBoundFiles.add(img);
      }
      if (assets.hasEmbeddedScreenshot && !allowedEmbeddedHtmlFiles.has(board.file)) {
        deferredBoundFiles.add(board.file);
      }
    }

    const stagingFiles = await readStagingFiles(recapture.stagingDir);
    const ignoredMeta = new Set([MANIFEST_FILE, COMMENTS_FILE, TWEAKS_FILE, TWEAKS_CSS]);
    const filesToUpdate = new Map<string, Buffer>();

    // Validate every modified file in staging against allowed screenshot targets.
    for (const [relPath, stagedBytes] of stagingFiles.entries()) {
      if (ignoredMeta.has(relPath)) continue;
      const liveBytes = liveSnap.files.get(relPath);
      const untouchedSinceStart = startFiles !== undefined && hashOf(stagedBytes) === startFiles[relPath];
      if (untouchedSinceStart) continue;
      if (liveBytes && stagedBytes.equals(liveBytes)) continue;
      if (deferredBoundFiles.has(relPath)) continue;

      if (allowedRasterFiles.has(relPath)) {
        const ext = path.extname(relPath).toLowerCase();
        if (!RASTER_EXTS.has(ext)) {
          throw new Error(`Refusing non-raster file update "${relPath}" in screenshot recapture.`);
        }
        // Validate image is non-empty, decodable, within dimension limits, and structurally complete.
        validateRasterImageByExt(ext, stagedBytes);
        if (startFiles && hashOf(liveBytes) !== startFiles[relPath]) {
          throw new Error(`Image "${relPath}" was modified locally during recapture; preserving local edits.`);
        }
        // Shared raster image MUST NOT overwrite an asset used by another artboard with open comments or outside this commit scope.
        const owners = assetOwners.get(relPath);
        if (owners) {
          for (const ownerId of owners) {
            if (ownerId === slug) continue;
            const sharedOpen = comments.comments.filter((c) => isOpen(c) && c.anchor.artboardId === ownerId).length;
            if (sharedOpen > 0) {
              throw new Error(
                `Image "${relPath}" is shared with artboard "${ownerId}" which has ${sharedOpen} open comment(s); refusing overwrite.`,
              );
            }
          }
          const unselectedOwners = [...owners].filter((ownerId) => !requestedSet.has(ownerId));
          if (unselectedOwners.length > 0) {
            throw new Error(
              `Image "${relPath}" is shared with unselected artboard(s) (${unselectedOwners.join(", ")}); commit all affected artboards together or separate their image assets.`,
            );
          }
        }
        filesToUpdate.set(relPath, stagedBytes);
        continue;
      }

      if (allowedEmbeddedHtmlFiles.has(relPath)) {
        if (startFiles && hashOf(liveBytes) !== startFiles[relPath]) {
          throw new Error(`Artboard "${relPath}" was modified locally during recapture; preserving local edits.`);
        }
        if (!liveBytes) {
          throw new Error(`Live artboard "${relPath}" is missing; refusing embedded screenshot commit.`);
        }
        const stagedKind = await classifyArtboardKind(recapture.stagingDir, relPath);
        if (stagedKind.kind !== "screenshot") {
          throw new Error(
            `Refusing commit: staged "${relPath}" is no longer a screenshot artboard (screenshots must not be redrawn as HTML).`,
          );
        }
        // Verify ONLY embedded data:image screenshot payload(s) changed with valid decodable image bytes,
        // while keeping all HTML markup, overlays, and data-dc-id attributes identical.
        validateEmbeddedScreenshotHtmlUpdate(liveBytes.toString("utf8"), stagedBytes.toString("utf8"), relPath);
        filesToUpdate.set(relPath, stagedBytes);
        continue;
      }

      throw new Error(
        `Recapture modified out-of-bounds file "${relPath}" outside the bound screenshot artboards; refusing commit.`,
      );
    }

    // Verify every committed artboard either updated at least one valid screenshot target OR attested unchanged.
    for (const id of requestedIds) {
      const targets = boardTargetFiles.get(id) ?? new Set<string>();
      const hasUpdate = [...targets].some((file) => filesToUpdate.has(file));
      const attested = Boolean(input.unchangedArtboards?.[id]?.trim());
      if (!hasUpdate && !attested) {
        throw new Error(
          `Artboard "${id}" has no updated screenshot in staging and no unchangedArtboards attestation.`,
        );
      }
    }

    // Merge validated screenshot updates onto fresh liveSnap.files (preserving concurrent HTML refreshes!).
    const filesToInstall = new Map<string, Buffer>(liveSnap.files);
    for (const [relPath, bytes] of filesToUpdate.entries()) {
      filesToInstall.set(relPath, bytes);
    }

    const prevScopes = manifest.livingScopes;
    const nextArtboards: NonNullable<LivingScopes["artboards"]> = {
      ...(prevScopes?.artboards ?? {}),
    };
    for (const id of requestedIds) {
      nextArtboards[id] = {
        ...(nextArtboards[id] ?? {}),
        reflectedCommit: recapture.targetCommit,
      };
    }
    const nextScopes: LivingScopes = {
      version: 1,
      ...(prevScopes?.sharedWatchPaths ? { sharedWatchPaths: prevScopes.sharedWatchPaths } : {}),
      ...(prevScopes?.ignorePaths ? { ignorePaths: prevScopes.ignorePaths } : {}),
      artboards: nextArtboards,
    };
    const allAligned = manifest.artboards.every((b) => {
      const cfg = nextArtboards[b.id];
      const eff = cfg && "reflectedCommit" in cfg ? (cfg.reflectedCommit ?? null) : prevLiving.reflectedCommit;
      return eff === recapture.targetCommit;
    });
    const updatedManifest: Manifest = {
      ...manifest,
      living: {
        ...prevLiving,
        reflectedCommit: allAligned ? recapture.targetCommit : prevLiving.reflectedCommit,
      },
      livingScopes: nextScopes,
    };
    filesToInstall.set(MANIFEST_FILE, Buffer.from(`${JSON.stringify(updatedManifest, null, 2)}\n`, "utf8"));

    const committedSet = new Set(requestedIds);
    const remainingArtboardIds = recapture.artboardIds.filter((id) => !committedSet.has(id));
    const affectedOwnerIds = new Set<string>(requestedIds);
    for (const file of filesToUpdate.keys()) {
      for (const ownerId of assetOwners.get(file) ?? []) {
        affectedOwnerIds.add(ownerId);
      }
    }

    await installBundleAtomically(input.storageRoot, slug, filesToInstall, {
      mode: "replace-existing",
      expectedExistingDigest: liveSnap.contentDigest,
      allowOverwriteShared: false,
      beforeSwap: async () => {
        // Final pre-swap re-verification of model compliance, settings, active workspace, target branch, and run ownership.
        await verifyHostAndTarget(recapture, prevLiving.sourceRef);
      },
      verifyBackupBeforeCommit: async (backupDir) => {
        const backupFiles = await readMovedOutDesign(backupDir);
        const backupComments = backupFiles.get(COMMENTS_FILE);
        if (backupComments) {
          const parsedComments = commentsFileSchema.parse(JSON.parse(backupComments.toString("utf8")));
          const openNow = parsedComments.comments.filter(
            (c) => isOpen(c) && affectedOwnerIds.has(c.anchor.artboardId),
          ).length;
          if (openNow > 0) {
            throw new Error(`${openNow} open comment(s) appeared concurrently before screenshot commit; preserved feedback.`);
          }
        }
        const changed = firstChangedFile(liveSnap.files, backupFiles);
        if (changed) {
          throw new Error(`Live file "${changed}" changed concurrently before screenshot commit; retry commit.`);
        }
      },
      afterSwap: async () => {
        const freshCanvas = await readCanvasFileDistinguishingMissing(input.storageRoot);
        const cur = freshCanvas.canvas?.livingState?.[slug];
        const nextRecapture: LivingRecapture | null =
          remainingArtboardIds.length > 0 ? { ...recapture, artboardIds: remainingArtboardIds } : null;
        await persistLivingState(
          input.storageRoot,
          slug,
          {
            ...(cur ?? { status: allAligned ? ("fresh" as const) : ("stale" as const), updatedAt: now() }),
            recapture: nextRecapture,
            recaptureReservation: null,
            updatedAt: now(),
          },
          meta,
        );
      },
      meta,
    });

    await noteSync(input.storageRoot, slug, filesToInstall);
    if (remainingArtboardIds.length === 0) {
      await safeRemoveCandidateDir(recapture.stagingDir, paseoHome);
    }

    return {
      slug,
      committedArtboardIds: requestedIds,
      remainingArtboardIds,
      targetCommit: recapture.targetCommit,
    };
  });

  if (input.getConfig) {
    scheduleAutoSync({
      storageRoot: input.storageRoot,
      workspaceRoot: input.workspaceRoot,
      workspaceId: input.workspaceId,
      slug: result.slug,
      getConfig: input.getConfig,
      getReadyConfig: input.getReadyConfig ?? (async () => input.getConfig!()),
      reason: "mutation",
    });
  }

  return result;
}
