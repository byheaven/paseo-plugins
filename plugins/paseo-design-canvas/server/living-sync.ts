import type { LivingArtboardImpact, LivingImpactReport } from "../shared/rpc";
import type { DesignCanvasConfig } from "../shared/settings";
import { type CommandRunner, defaultCommandRunner } from "./github-guard";
import {
  checkLivingDesigns,
  discardLivingCandidate,
  persistLivingState,
  readCanvasFileDistinguishingMissing,
  startLivingRefresh,
} from "./living";
import { analyzeLivingImpact } from "./living-impact";
import { inferArtboardScopes } from "./living-scopes";
import * as store from "./store";
import type { PaseoApi } from "./workspace";

const STALE_ANCHOR_RE = /changed (?:locally )?before confirmation/;

export interface LivingSyncInput {
  storageRoot: string;
  workspaceRoot: string;
  workspaceId: string;
  slug: string;
  config: DesignCanvasConfig;
  paseo: PaseoApi;
  paseoHome?: string;
  runner?: CommandRunner;
  now?: () => number;
}

export interface LivingSyncResult {
  slug: string;
  report: LivingImpactReport;
  refreshingArtboardIds: string[];
  recaptureArtboardIds: string[];
  paused: "comments" | "conflict" | null;
  error: string | null;
}

/**
 * Everything one click on "sync" does on the host: looks at the latest upstream code, then starts
 * refreshing the affected HTML artboards. Artboards made of real screenshots are only named, because
 * an agent in a chat has to run the app to capture them again. The click is the user's go-ahead for
 * the run and for installing what it produces.
 */
export async function syncLivingDesign(input: LivingSyncInput): Promise<LivingSyncResult> {
  const runner = input.runner ?? defaultCommandRunner;
  const analyze = (): Promise<LivingImpactReport> => analyzeLivingImpact({ ...input, runner, fetchOrigin: false });

  const { originFetched } = await checkLivingDesigns({ ...input, runner, fetchOrigin: true });
  let report = await analyze();
  const done = (rest: Partial<LivingSyncResult> = {}): LivingSyncResult => ({
    slug: input.slug,
    report: { ...report, originFetched },
    refreshingArtboardIds: [],
    recaptureArtboardIds: [],
    paused: null,
    error: null,
    ...rest,
  });
  if (!report.hasLiving) throw new Error(`Design "${input.slug}" does not follow any code.`);

  const pending = report.pendingRefresh;
  if (pending?.status === "running" || (pending?.applyWhenReady && pending.status === "candidate_ready")) {
    return done({ refreshingArtboardIds: pending.selectedArtboardIds });
  }
  if (report.hasSyncConflict) return done({ paused: "conflict" });
  if (report.status === "blocked_by_unreadable_state") return done({ error: report.error });
  // A finished run held back by a comment installs once that comment is settled; any other leftover starts over.
  if (pending?.candidateReady && !(pending.applyWhenReady && pending.status === "blocked_by_open_comments")) {
    await discardLivingCandidate({ ...input, expectedRunId: pending.runId });
  }

  await fetchMissingBaselines(report, input.workspaceRoot, runner);
  await applyInferredScopes(input);
  report = await analyze();

  const affected = report.artboards.filter(
    (board) => board.targetCommit && (board.status === "stale" || board.status === "unknown"),
  );
  // An open comment is feedback on what is there now, so that artboard waits until it is settled.
  const ready = affected.filter((board) => board.openComments === 0);
  const beingRecaptured = report.recapture?.active ? report.recapture.artboardIds : [];
  const recaptureArtboardIds = idsOf(ready.filter((board) => board.kind === "screenshot")).filter(
    (id) => !beingRecaptured.includes(id),
  );
  const refreshingArtboardIds = idsOf(ready.filter((board) => board.kind === "html"));
  if (refreshingArtboardIds.length === 0) {
    return done({ recaptureArtboardIds, paused: affected.length > 0 && ready.length === 0 ? "comments" : null });
  }

  const start = () =>
    startLivingRefresh({
      ...input,
      runner,
      artboardIds: refreshingArtboardIds,
      authorizeLocal: true,
      expectedDesignId: report.designId,
      expectedLivingConfigHash: report.livingConfigHash ?? undefined,
      expectedTargetCommit: report.targetCommit ?? undefined,
      expectedLiveDigest: report.liveDigest ?? undefined,
    });
  try {
    const started = await start().catch(async (error: unknown) => {
      // Something was saved between looking and starting; look once more.
      if (!STALE_ANCHOR_RE.test(describe(error))) throw error;
      const clicked = report;
      report = await analyze();
      if (report.designId !== clicked.designId || report.livingConfigHash !== clicked.livingConfigHash) {
        throw new Error("This design was replaced while syncing. Look at the new version, then sync again.");
      }
      return start();
    });
    report = await analyze();
    if (started.status !== "running") return done({ recaptureArtboardIds, error: started.error });
    return done({ refreshingArtboardIds, recaptureArtboardIds });
  } catch (error) {
    return done({ recaptureArtboardIds, error: describe(error) });
  }
}

/** Remembers which chat was asked to recapture which artboards, so every open canvas shows it. */
export async function recordLivingRecapture(input: {
  storageRoot: string;
  workspaceRoot?: string | null;
  workspaceId?: string | null;
  slug: string;
  agentId: string;
  targetCommit: string;
  artboardIds: string[];
  now?: () => number;
}): Promise<void> {
  const now = input.now ?? Date.now;
  const { agentId, targetCommit, artboardIds } = input;
  await store.withDesignLock(input.storageRoot, input.slug, async () => {
    const { canvas } = await readCanvasFileDistinguishingMissing(input.storageRoot);
    const state = canvas?.livingState?.[input.slug] ?? { status: "stale" as const, targetCommit, updatedAt: now() };
    await persistLivingState(
      input.storageRoot,
      input.slug,
      { ...state, recapture: { agentId, targetCommit, artboardIds, sentAt: now() } },
      { workspaceId: input.workspaceId, workspaceRoot: input.workspaceRoot },
    );
  });
}

/** A shallow clone, or a baseline from a deleted branch, may lack a commit that origin still has. */
async function fetchMissingBaselines(report: LivingImpactReport, workspaceRoot: string, runner: CommandRunner): Promise<void> {
  const missing = new Set(
    report.artboards.filter((b) => b.status === "unknown" && b.targetCommit && b.reflectedCommit).map((b) => b.reflectedCommit!),
  );
  for (const commit of missing) {
    await runner.run("git", ["-C", workspaceRoot, "fetch", "--no-tags", "--", "origin", commit]).catch(() => null);
  }
}

/**
 * Stores the worked-out artboard scopes in the design. The design's own list stays as it was, so older
 * versions of this plugin still see it and anything the guess left out keeps being noticed.
 */
async function applyInferredScopes(input: LivingSyncInput): Promise<void> {
  await store.withDesignLock(input.storageRoot, input.slug, async () => {
    const { manifest } = await store.readManifest(input.storageRoot, input.slug);
    if (!manifest) return;
    const livingScopes = await inferArtboardScopes({ ...input, manifest });
    if (livingScopes) await store.writeManifest(input.storageRoot, input.slug, { ...manifest, livingScopes });
  });
}

function idsOf(boards: readonly LivingArtboardImpact[]): string[] {
  return boards.map((board) => board.artboardId);
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
