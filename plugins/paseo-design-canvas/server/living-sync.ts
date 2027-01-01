import type { LivingArtboardImpact, LivingImpactReport } from "../shared/rpc";
import type { DesignCanvasConfig } from "../shared/settings";
import { type CommandRunner, defaultCommandRunner } from "./github-guard";
import { checkLivingDesigns, discardLivingCandidate, startLivingRefresh, withLivingLock } from "./living";
import { analyzeLivingImpact, resolveLivingModelConfig } from "./living-impact";
import { startLivingRecapture } from "./living-recapture";
import { inferArtboardScopes } from "./living-scopes";
import * as store from "./store";
import { captureDesignSnapshot } from "./sync-bundle";
import { type PaseoApi, probeWorkspaceState } from "./workspace";

const STALE_ANCHOR_RE = /changed (?:locally )?before confirmation/;

export interface LivingSyncInput {
  storageRoot: string;
  workspaceRoot: string;
  workspaceId: string;
  slug: string;
  config: DesignCanvasConfig;
  getConfig?: () => DesignCanvasConfig;
  paseo: PaseoApi;
  paseoHome?: string;
  runner?: CommandRunner;
  now?: () => number;
}

export interface LivingSyncResult {
  slug: string;
  report: LivingImpactReport;
  refreshingArtboardIds: string[];
  /** Always empty so older unrefreshed clients never send recapture prompts into the left chat. */
  recaptureArtboardIds: string[];
  /** Screenshot artboards currently being recaptured by the host-managed standalone session. */
  recapturingArtboardIds: string[];
  /** Agent ID of the host-managed standalone screenshot recapture session, when active. */
  recaptureAgentId: string | null;
  paused: "comments" | "conflict" | null;
  error: string | null;
}

/**
 * Everything one click on "Sync" does on the host:
 * 1. Enforces `livingCatchupEnabled` and active workspace state BEFORE touching disk or models.
 * 2. Fetches latest upstream code and computes per-artboard impact while pinning the clicked `designId`.
 * 3. Resolves ONE compliant lightweight non-Opus model (`livingModelRoute`, default `smart-router/mechanical`)
 *    shared by BOTH HTML refreshes and standalone screenshot recapture sessions.
 * 4. Independently starts HTML incremental refresh AND/OR an isolated host-side screenshot recapture
 *    session (never touching the left design chat, never stealing focus, never using Opus/`design`).
 */
export async function syncLivingDesign(input: LivingSyncInput): Promise<LivingSyncResult> {
  const activeConfig = () => input.getConfig?.() ?? input.config;
  if (!activeConfig().livingCatchupEnabled) {
    throw new Error("Living Design is disabled in Design Canvas settings.");
  }

  const wsState = await probeWorkspaceState(input.paseo, input.workspaceId);
  if (wsState === "archived") {
    throw new Error("This workspace is archived or being archived; reopen the design in an active workspace to sync.");
  }

  const runner = input.runner ?? defaultCommandRunner;
  const analyze = (fetchOrigin = false): Promise<LivingImpactReport> =>
    analyzeLivingImpact({
      ...input,
      config: activeConfig(),
      runner,
      fetchOrigin,
    });

  // Pin clicked design identity BEFORE fetching origin or writing inferred scopes so a concurrent
  // remote replacement (including replacing a legacy design lacking designId) can never be auto-authorized (P1-3).
  const initialManifest = (await store.readManifest(input.storageRoot, input.slug)).manifest;
  if (!initialManifest?.living) {
    throw new Error(`Design "${input.slug}" does not follow any code.`);
  }
  const clickedDesignId = initialManifest.designId ?? null;
  const clickedLegacyDigest =
    clickedDesignId === null
      ? ((await captureDesignSnapshot(input.storageRoot, input.slug).catch(() => null))?.contentDigest ?? null)
      : null;

  // Concurrent clicks must not race Git's ref locks during a fetch.
  let report = await withLivingLock(input.storageRoot, () => analyze(true));
  const { originFetched, sourceBranch, targetSource } = report;
  const failedBaselines = new Set<string>();
  const blocked = (board: LivingArtboardImpact) => Boolean(board.reflectedCommit &&
    (failedBaselines.has(board.reflectedCommit) || board.status === "unknown"));
  const sourceError = (current: LivingImpactReport) => current.gitPreflightError ??
    (current.sourceBranch !== sourceBranch || current.targetSource !== targetSource
      ? "git_preflight_failed: The tracked Git source changed. Retry sync." : null);
  const preflightError = () => {
    const error = sourceError(report);
    if (error) return error;
    const ids = idsOf(report.artboards.filter(blocked));
    return ids.length ? `git_preflight_failed: Check baseline history for ${ids.join(", ")} and retry.` : null;
  };

  const isolatedActiveRecapture = (r: LivingImpactReport) =>
    r.recapture && r.recapture.isolated === true && r.recapture.active ? r.recapture : null;

  const done = (rest: Partial<LivingSyncResult> = {}): LivingSyncResult => {
    const activeRec = isolatedActiveRecapture(report);
    return {
      slug: input.slug,
      report: { ...report, originFetched },
      refreshingArtboardIds: [],
      recaptureArtboardIds: [],
      recapturingArtboardIds: activeRec ? activeRec.artboardIds : [],
      recaptureAgentId: activeRec ? activeRec.agentId : null,
      paused: null,
      error: preflightError(),
      ...rest,
    };
  };

  if (!report.hasLiving) throw new Error(`Design "${input.slug}" does not follow any code.`);
  const stopBeforeMutation = () => {
    if (report.designId !== clickedDesignId || (clickedLegacyDigest && report.liveDigest !== clickedLegacyDigest)) {
      return done({ error: "This design was replaced while syncing. Look at the new version, then sync again." });
    }
    if (report.hasSyncConflict) return done({ paused: "conflict" });
    if (report.status === "blocked_by_unreadable_state") return done({ error: report.error });
    return sourceError(report) ? done() : null;
  };
  const initialBlock = stopBeforeMutation();
  if (initialBlock) return initialBlock;
  if (report.artboards.some(blocked)) {
    await withLivingLock(input.storageRoot, () => fetchMissingBaselines(report, input.workspaceRoot, runner, failedBaselines));
    report = await analyze();
    const afterFetch = stopBeforeMutation();
    if (afterFetch) return afterFetch;
  }
  // Settlement itself can supersede a candidate. Keep it intact until its Git evidence is readable.
  if (!preflightError()) {
    await checkLivingDesigns({ ...input, config: activeConfig(), runner, fetchOrigin: false });
    report = await analyze();
    const afterCheck = stopBeforeMutation();
    if (afterCheck) return afterCheck;
  }
  if (report.artboards.every(blocked) && report.artboards.length) return done();
  const preserveCandidate = report.artboards.some(blocked) && Boolean(report.pendingRefresh);
  const pending = report.pendingRefresh;
  const htmlAlreadyRunning = Boolean(
    pending?.status === "running" || (pending?.applyWhenReady && pending.status === "candidate_ready"),
  );
  // A finished HTML run held back by a comment installs once settled; any other leftover starts over.
  if (!preserveCandidate && !htmlAlreadyRunning && pending?.candidateReady && !(pending.applyWhenReady && pending.status === "blocked_by_open_comments")) {
    await discardLivingCandidate({ ...input, expectedRunId: pending.runId });
  }

  await applyInferredScopes(input, clickedDesignId, clickedLegacyDigest);
  report = await analyze();

  if ((report.designId ?? null) !== clickedDesignId) {
    return done({
      error: "This design was replaced while syncing. Look at the new version, then sync again.",
    });
  }
  if (!activeConfig().livingCatchupEnabled) {
    throw new Error("Living Design is disabled in Design Canvas settings.");
  }

  const computePlan = (currentReport: LivingImpactReport) => {
    const affected = currentReport.artboards.filter(
      (board) => !sourceError(currentReport) && board.targetCommit && !blocked(board) &&
        (board.status === "stale" || board.status === "unknown"),
    );
    const ready = affected.filter((board) => board.openComments === 0);
    const activeHtml =
      currentReport.pendingRefresh?.status === "running" ||
      (currentReport.pendingRefresh?.applyWhenReady && currentReport.pendingRefresh.status === "candidate_ready");
    const htmlIds = activeHtml || preserveCandidate ? [] : idsOf(ready.filter((board) => board.kind === "html"));
    const existingRecapture = isolatedActiveRecapture(currentReport);
    const sameCommitActiveRecapture = Boolean(
      existingRecapture &&
        currentReport.targetCommit &&
        existingRecapture.targetCommit === currentReport.targetCommit,
    );
    const activeRecaptureIds = sameCommitActiveRecapture ? existingRecapture!.artboardIds : [];
    const screenshotReadyIds = idsOf(ready.filter((board) => board.kind === "screenshot"));
    // Only skip screenshot start when the active isolated recapture for THIS exact targetCommit already covers every ready screenshot artboard.
    const screenshotIdsToStart =
      screenshotReadyIds.length > 0 && screenshotReadyIds.every((id) => activeRecaptureIds.includes(id))
        ? []
        : screenshotReadyIds;
    return {
      affected,
      ready,
      activeHtml,
      activeHtmlIds: activeHtml ? (currentReport.pendingRefresh?.selectedArtboardIds ?? []) : [],
      htmlIds,
      screenshotIdsToStart,
      activeRecaptureIds,
    };
  };

  let plan = computePlan(report);
  const needsModel = plan.htmlIds.length > 0 || plan.screenshotIdsToStart.length > 0;

  if (!needsModel) {
    const allBlockedByComments =
      plan.affected.length > 0 && plan.ready.length === 0 && !plan.activeHtml && plan.activeRecaptureIds.length === 0;
    return done({
      refreshingArtboardIds: plan.activeHtmlIds,
      paused: allBlockedByComments ? "comments" : null,
    });
  }

  // Resolve ONE compliant lightweight non-Opus model up front so missing/disallowed models fail closed before spawning either worker.
  let model;
  try {
    model = await resolveLivingModelConfig(input.paseo, activeConfig());
  } catch (err) {
    return done({
      refreshingArtboardIds: plan.activeHtmlIds,
      error: describe(err),
    });
  }

  const errors: string[] = [];
  let refreshingArtboardIds = [...plan.activeHtmlIds];
  let recapturingArtboardIds = [...plan.activeRecaptureIds];
  let recaptureAgentId: string | null = isolatedActiveRecapture(report)?.agentId ?? null;

  const withSingleStaleRetry = async <T>(
    run: (curReport: LivingImpactReport, curPlan: ReturnType<typeof computePlan>) => Promise<T>,
  ): Promise<T> => {
    try {
      return await run(report, plan);
    } catch (error) {
      if (!STALE_ANCHOR_RE.test(describe(error))) throw error;
      const prev = report;
      report = await analyze();
      if (
        (report.designId ?? null) !== clickedDesignId ||
        (report.designId ?? null) !== (prev.designId ?? null) ||
        report.livingConfigHash !== prev.livingConfigHash
      ) {
        throw new Error("This design was replaced while syncing. Look at the new version, then sync again.");
      }
      plan = computePlan(report);
      return await run(report, plan);
    }
  };

  // 1. Start HTML incremental refresh (if needed).
  if (plan.htmlIds.length > 0) {
    try {
      const started = await withSingleStaleRetry(async (curReport, curPlan) => {
        if (curPlan.htmlIds.length === 0) return null;
        return startLivingRefresh({
          ...input,
          config: activeConfig(),
          getConfig: activeConfig,
          preResolvedModel: model,
          runner,
          artboardIds: curPlan.htmlIds,
          authorizeLocal: true,
          expectedDesignId: clickedDesignId,
          expectedLivingConfigHash: curReport.livingConfigHash ?? undefined,
          expectedTargetCommit: curReport.targetCommit ?? undefined,
          expectedLiveDigest: curReport.liveDigest ?? undefined,
        });
      });
      if (started) {
        if (started.status === "running") {
          refreshingArtboardIds = started.selectedArtboardIds;
        } else if (started.error) {
          errors.push(started.error);
        }
      }
    } catch (error) {
      errors.push(describe(error));
    }
    report = await analyze();
    plan = computePlan(report);
  }

  // 2. Independently start standalone non-Opus screenshot recapture (if needed).
  if (plan.screenshotIdsToStart.length > 0) {
    try {
      const startedRecapture = await withSingleStaleRetry(async (curReport, curPlan) => {
        if (curPlan.screenshotIdsToStart.length === 0) return null;
        return startLivingRecapture({
          ...input,
          config: activeConfig(),
          getConfig: activeConfig,
          preResolvedModel: model,
          runner,
          artboardIds: curPlan.screenshotIdsToStart,
          authorizeLocal: true,
          expectedDesignId: clickedDesignId,
          expectedLivingConfigHash: curReport.livingConfigHash ?? undefined,
          expectedTargetCommit: curReport.targetCommit ?? undefined,
          expectedLiveDigest: curReport.liveDigest ?? undefined,
        });
      });
      if (startedRecapture) {
        recapturingArtboardIds = startedRecapture.artboardIds;
        recaptureAgentId = startedRecapture.agentId;
      }
    } catch (error) {
      errors.push(describe(error));
    }
    report = await analyze();
  }

  const finalActiveRec = isolatedActiveRecapture(report);
  return done({
    refreshingArtboardIds,
    recapturingArtboardIds: finalActiveRec ? finalActiveRec.artboardIds : recapturingArtboardIds,
    recaptureAgentId: finalActiveRec ? finalActiveRec.agentId : recaptureAgentId,
    error: [preflightError(), ...errors].filter(Boolean).join(" ") || null,
  });
}

/**
 * Deprecated legacy client-handoff RPC handler kept as an intentional no-op so unrefreshed clients
 * cannot overwrite host-managed standalone recapture state with a left-chat agentId.
 */
export async function recordLivingRecapture(_input: {
  storageRoot: string;
  workspaceRoot?: string | null;
  workspaceId?: string | null;
  slug: string;
  agentId: string;
  targetCommit: string;
  artboardIds: string[];
  now?: () => number;
}): Promise<void> {
  // Host-side syncLivingDesign exclusively owns livingState.recapture now.
}

/** A shallow clone, or a baseline from a deleted branch, may lack a commit that origin still has. */
async function fetchMissingBaselines(
  report: LivingImpactReport, workspaceRoot: string, runner: CommandRunner, failed: Set<string>,
): Promise<void> {
  const missing = new Set(
    report.artboards.filter((b) => b.status === "unknown" && b.targetCommit && b.reflectedCommit).map((b) => b.reflectedCommit!),
  );
  for (const commit of missing) {
    const result = await runner.run("git", ["-C", workspaceRoot, "fetch", "--no-tags", "--", "origin", commit]).catch(() => null);
    if (result?.exitCode !== 0) failed.add(commit);
  }
}

/**
 * Stores the worked-out artboard scopes in the design. The design's own list stays as it was, so older
 * versions of this plugin still see it and anything the guess left out keeps being noticed.
 */
async function applyInferredScopes(
  input: LivingSyncInput,
  expectedDesignId: string | null,
  expectedLegacyDigest: string | null,
): Promise<void> {
  await store.withDesignLock(input.storageRoot, input.slug, async () => {
    const { manifest } = await store.readManifest(input.storageRoot, input.slug);
    if (!manifest) return;
    if ((manifest.designId ?? null) !== expectedDesignId) return;
    if (expectedLegacyDigest !== null) {
      const snap = await captureDesignSnapshot(input.storageRoot, input.slug).catch(() => null);
      if (!snap || snap.contentDigest !== expectedLegacyDigest) return;
    }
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
