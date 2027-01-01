import { createHash } from "node:crypto";
import { type Comment, isOpen, type PrCardState } from "../shared/design";
import type { DesignCanvasConfig } from "../shared/settings";
import {
  checkRepoPublishPolicy,
  type CommandRunner,
  defaultCommandRunner,
  detectActivePullRequest,
  detectGitHubRepo,
} from "./github-guard";
import {
  checkSyncConfigGate,
  commitDesignAndSnapshotsLocked,
  DESIGNS_TREE_PREFIX,
  readRemoteJsonBlob,
  readRemoteRawBlob,
  SNAPSHOTS_TREE_PREFIX,
  withRepoLock,
} from "./github-sync";
import { resolvePaseoHome } from "./paths";
import { renderFailure } from "./png-renderer";
import type { RenderError } from "../shared/design";
import { renderArtboardToPng } from "./png-export";
import * as store from "./store";
import type { DesignSnapshot } from "./sync-bundle";

export const PR_CARD_SENTINEL = "<!-- paseo-design-canvas:decision-card -->";
export const MAX_PR_ARTBOARDS = 6;
export const MAX_PR_PNG_TOTAL_BYTES = 4 * 1024 * 1024;
export const MAX_PR_CARD_CHARS = 56_000;
const MAX_PR_ARTBOARD_HEIGHT = 2400;
const MAX_DECISIONS_INLINE = 25;

export interface SnapshotArtboardRecord {
  id: string;
  title: string;
  file: string;
  width: number;
  height: number;
  contentHash: string;
  pngFile: string | null;
  pngSha256: string | null;
  bytes: number;
  error: string | null;
}

export interface SnapshotDecisionRecord {
  id: string;
  number: number;
  artboardId: string;
  artboardTitle: string;
  anchorSummary: string;
  body: string;
  resolution: string;
  resolvedAt: number | null;
}

export interface SnapshotManifest {
  version: 1;
  slug: string;
  designId: string | null;
  title: string;
  contentDigest: string;
  publishedAt: number;
  artboards: SnapshotArtboardRecord[];
  decisions: SnapshotDecisionRecord[];
}

function designStartMarker(slug: string): string {
  return `<!-- dc-design:${slug}:start -->`;
}

function designEndMarker(slug: string): string {
  return `<!-- dc-design:${slug}:end -->`;
}

function escapeMdInline(text: string): string {
  return text
    .replace(/[\r\n]+/g, " ")
    .replace(/([\\`*_[\]|<>])/g, "\\$1")
    .trim();
}

/** Maps raw host-side render exceptions into safe, fixed public error categories (zero local path/stderr leakage). */
export function classifyPublicRenderError(error: unknown): string {
  const msg = (error instanceof Error ? error.message : String(error)).toLowerCase();
  if (msg.includes("requires google chrome") || msg.includes("chromium")) return "Chrome unavailable on host";
  if (msg.includes("timed out") || msg.includes("timeout")) return "PNG render timed out";
  if (msg.includes("exceeds") || msg.includes("budget")) return "Artboard exceeded PNG budget";
  if (msg.includes("missing") || msg.includes("unreadable")) return "Artboard HTML unreadable";
  return "PNG render failed on host";
}

function summarizeAnchor(comment: Comment): string {
  const parts: string[] = [];
  if (comment.anchor.dcId) parts.push(`\`${comment.anchor.dcId}\``);
  else if (comment.anchor.tag) parts.push(`\`<${comment.anchor.tag}>\``);
  const excerpt = comment.anchor.text.replace(/\s+/g, " ").trim().slice(0, 60);
  if (excerpt) parts.push(`"${escapeMdInline(excerpt)}"`);
  return parts.join(" · ") || "element";
}

function buildDecisionRecords(snapshot: DesignSnapshot): SnapshotDecisionRecord[] {
  const titles = new Map(snapshot.manifest.artboards.map((a) => [a.id, a.title]));
  return snapshot.comments.comments
    .filter((c) => c.status === "resolved")
    .sort((a, b) => a.number - b.number)
    .map((c) => ({
      id: c.id,
      number: c.number,
      artboardId: c.anchor.artboardId,
      artboardTitle: titles.get(c.anchor.artboardId) ?? c.anchor.artboardId,
      anchorSummary: summarizeAnchor(c),
      body: c.body,
      resolution: c.resolution ?? "(resolved)",
      resolvedAt: c.resolvedAt ?? null,
    }));
}

/**
 * Renders one design's Markdown section for the PR Decision Card, using immutable commit URLs
 * (`blob/<commit>/snapshots/<slug>/<id>.png?raw=true`) and direct source links.
 */
export function renderDesignCardSection(input: {
  nameWithOwner: string;
  commit: string;
  snapshot: DesignSnapshot;
  manifest: SnapshotManifest;
  previousCommit: string | null;
  warnings: readonly string[];
  maxInlineDecisions?: number;
}): string {
  const { nameWithOwner, commit, snapshot, manifest, previousCommit, warnings } = input;
  const maxDecisions = input.maxInlineDecisions ?? MAX_DECISIONS_INLINE;
  const slug = snapshot.slug;
  const shortSha = commit.slice(0, 7);
  const baseBlob = `https://github.com/${nameWithOwner}/blob/${commit}`;
  const manifestUrl = `${baseBlob}/${DESIGNS_TREE_PREFIX}/${slug}/design.json`;
  const commentsUrl = `${baseBlob}/${DESIGNS_TREE_PREFIX}/${slug}/comments.json`;
  const openCount = snapshot.comments.comments.filter(isOpen).length;
  const resolvedCount = manifest.decisions.length;

  const lines: string[] = [
    designStartMarker(slug),
    `### ${escapeMdInline(snapshot.manifest.title)} (\`${slug}\`)`,
    "",
    `- **Kind**: \`${snapshot.manifest.kind}\` · **Artboards**: ${snapshot.manifest.artboards.length} · **Comments**: ${resolvedCount} resolved, ${openCount} open`,
    `- **Snapshot**: [\`${shortSha}\`](${manifestUrl})${previousCommit && previousCommit !== commit ? ` (previous: [\`${previousCommit.slice(0, 7)}\`](https://github.com/${nameWithOwner}/blob/${previousCommit}/${DESIGNS_TREE_PREFIX}/${slug}/design.json))` : ""}`,
  ];

  if (snapshot.manifest.description?.trim()) {
    lines.push(`- **Summary**: ${escapeMdInline(snapshot.manifest.description.trim().slice(0, 240))}`);
  }

  lines.push("");

  const renderedWithPng = manifest.artboards.filter((a) => a.pngFile !== null);
  if (renderedWithPng.length > 0) {
    for (const board of renderedWithPng) {
      const imgUrl = `${baseBlob}/${SNAPSHOTS_TREE_PREFIX}/${slug}/${board.pngFile}?raw=true`;
      const htmlUrl = `${baseBlob}/${DESIGNS_TREE_PREFIX}/${slug}/${board.file}`;
      lines.push(`**${escapeMdInline(board.title)}** (${board.width}×${board.height} · [HTML](${htmlUrl}) · [PNG](${imgUrl}))`);
      lines.push("");
      lines.push(`![${escapeMdInline(board.title)}](${imgUrl})`);
      lines.push("");
    }
  } else {
    lines.push("_Preview PNGs were not rendered for this publish; open the linked HTML artboards directly:_");
    for (const board of snapshot.manifest.artboards.slice(0, MAX_PR_ARTBOARDS)) {
      const htmlUrl = `${baseBlob}/${DESIGNS_TREE_PREFIX}/${slug}/${board.file}`;
      lines.push(`- [${escapeMdInline(board.title)}](${htmlUrl}) (${board.width}px)`);
    }
    lines.push("");
  }

  if (snapshot.manifest.artboards.length > MAX_PR_ARTBOARDS) {
    lines.push(
      `_Showing ${MAX_PR_ARTBOARDS} of ${snapshot.manifest.artboards.length} artboards; see [design.json](${manifestUrl}) for all pages._`,
    );
    lines.push("");
  }

  if (warnings.length > 0) {
    lines.push(`> **Note**: ${warnings.map(escapeMdInline).join(" ")}`);
    lines.push("");
  }

  if (resolvedCount > 0) {
    lines.push(`<details>`);
    lines.push(`<summary>Decision trail (${resolvedCount} resolved)</summary>`);
    lines.push("");
    for (const item of manifest.decisions.slice(0, maxDecisions)) {
      lines.push(
        `- **#${item.number}** [${escapeMdInline(item.artboardTitle)} · ${item.anchorSummary}] (\`${item.id}\`): ${escapeMdInline(item.body.slice(0, 180))} → ${escapeMdInline(item.resolution.slice(0, 200))}`,
      );
    }
    if (resolvedCount > maxDecisions) {
      lines.push(`- _…and ${resolvedCount - maxDecisions} more in [comments.json](${commentsUrl})._`);
    }
    lines.push("");
    lines.push(`</details>`);
    lines.push("");
  }

  lines.push(designEndMarker(slug));
  return lines.join("\n");
}

/**
 * Pure helper that inserts or replaces ONE design's section inside the single PR Decision Card
 * comment body while preserving all other designs already published on the same PR, enforcing
 * GitHub's overall comment size budget cleanly.
 */
export function upsertDesignSectionInCard(existingBody: string | null, slug: string, section: string): string {
  const header = `${PR_CARD_SENTINEL}\n## Design Decision Card\n\n_Published from Paseo Design Canvas (\`design-canvas\` branch). Updated in place per PR._`;
  let merged: string;
  if (!existingBody || !existingBody.includes(PR_CARD_SENTINEL)) {
    merged = `${header}\n\n${section}\n`;
  } else {
    const start = designStartMarker(slug);
    const end = designEndMarker(slug);
    const startIdx = existingBody.indexOf(start);
    const endIdx = startIdx >= 0 ? existingBody.indexOf(end, startIdx + start.length) : -1;

    if (startIdx >= 0 && endIdx >= 0) {
      const before = existingBody.slice(0, startIdx).trimEnd();
      const after = existingBody.slice(endIdx + end.length).trimStart();
      merged = after ? `${before}\n\n${section}\n\n${after}\n` : `${before}\n\n${section}\n`;
    } else {
      merged = `${existingBody.trimEnd()}\n\n---\n\n${section}\n`;
    }
  }

  // Enforce GitHub's 65,536-char comment ceiling across multi-design cards by collapsing verbose
  // `<details>` trails first while preserving every design's preview images and commit links.
  if (merged.length > MAX_PR_CARD_CHARS) {
    merged = merged.replace(
      /<details>\n<summary>(Decision trail \(\d+ resolved\))<\/summary>[\s\S]*?<\/details>/g,
      "_$1 — trimmed to fit GitHub comment size limit; see each design's linked `comments.json`._",
    );
  }
  if (merged.length > MAX_PR_CARD_CHARS) {
    merged = `${merged.slice(0, MAX_PR_CARD_CHARS - 120)}\n\n_Card truncated to fit GitHub comment size limit; browse the \`design-canvas\` branch for full history._\n`;
  }
  return merged;
}

interface GitHubIssueComment {
  id: number;
  body?: string;
  html_url?: string;
}

async function fetchPrCommentById(
  nameWithOwner: string,
  commentId: number,
  runner: CommandRunner,
): Promise<GitHubIssueComment | null> {
  const res = await runner.run("gh", ["api", `repos/${nameWithOwner}/issues/comments/${commentId}`]);
  if (res.exitCode !== 0) return null;
  try {
    const parsed = JSON.parse(res.stdout) as GitHubIssueComment;
    return typeof parsed.id === "number" ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Scans ALL PR issue comments across all pages (`--paginate --slurp`) to find the existing
 * Decision Card. Throws on API or JSON parse errors instead of returning `null` so an uncertain
 * query never causes a duplicate card to be created.
 */
export async function findExistingDecisionCardComment(
  nameWithOwner: string,
  prNumber: number,
  runner: CommandRunner = defaultCommandRunner,
): Promise<GitHubIssueComment | null> {
  const res = await runner.run("gh", [
    "api",
    "--paginate",
    "--slurp",
    `repos/${nameWithOwner}/issues/${prNumber}/comments?per_page=100`,
  ]);
  if (res.exitCode !== 0) {
    throw new Error(`Failed to list PR #${prNumber} comments: ${res.stderr.trim()}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(res.stdout);
  } catch (error) {
    throw new Error(
      `Could not parse PR #${prNumber} comments response (refusing to create a duplicate card): ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`Unexpected non-array PR #${prNumber} comments response.`);
  }
  const flat: GitHubIssueComment[] = [];
  for (const item of parsed) {
    if (Array.isArray(item)) {
      for (const inner of item) flat.push(inner as GitHubIssueComment);
    } else if (item && typeof item === "object") {
      flat.push(item as GitHubIssueComment);
    }
  }
  return flat.find((c) => typeof c.body === "string" && c.body.includes(PR_CARD_SENTINEL)) ?? null;
}

export interface PublishPrDecisionCardInput {
  storageRoot: string;
  workspaceRoot: string;
  workspaceId?: string | null;
  config: DesignCanvasConfig;
  getConfig?: () => DesignCanvasConfig;
  slug: string;
  prNumber?: number;
  paseoHome?: string;
  runner?: CommandRunner;
  now?: () => number;
  chromeBinary?: string | null;
  renderPng?: typeof renderArtboardToPng;
  remoteOverride?: { remoteUrl: string; nameWithOwner: string; defaultBranch?: string | null };
}

export interface PublishPrDecisionCardResult {
  repositoryId: string;
  prNumber: number;
  prUrl: string | null;
  commit: string;
  commentId: number;
  commentUrl: string | null;
  renderDegraded: boolean;
  renderErrors: RenderError[];
  renderedArtboards: number;
  reusedArtboards: number;
  warnings: string[];
}

/**
 * Under the repository lock: verifies live visibility policy & 3-way sync safety, captures ONE
 * immutable snapshot, renders/reuses hash-verified 1x PNG previews within the 4 MB / 6-artboard
 * budget, commits `designs/<slug>/` + `snapshots/<slug>/` atomically to `design-canvas`, and
 * upserts strictly ONE PR Decision Card comment via `gh api --input -`.
 */
export async function publishPrDecisionCard(
  input: PublishPrDecisionCardInput,
): Promise<PublishPrDecisionCardResult> {
  const runner = input.runner ?? defaultCommandRunner;
  const now = input.now ?? Date.now;
  const renderPng = input.renderPng ?? renderArtboardToPng;
  const paseoHome = input.paseoHome ?? resolvePaseoHome();
  const readLatestConfig = () => input.getConfig?.() ?? input.config;

  const repo = await detectGitHubRepo(input.workspaceRoot, {
    runner,
    remoteOverride: input.remoteOverride,
  });
  const initialPolicy = await checkRepoPublishPolicy(repo, readLatestConfig(), {
    runner,
    now,
    refreshVisibility: true,
    paseoHome,
  });
  if (!repo || !initialPolicy.allowed) {
    throw new Error(initialPolicy.reason ?? "Publishing designs to GitHub is blocked for this repository.");
  }

  const pr = await detectActivePullRequest(input.workspaceRoot, repo, {
    prNumber: input.prNumber,
    runner,
  });
  if (!pr) {
    throw new Error(
      `No open pull request found for this branch on ${repo.nameWithOwner}. Open a PR first or specify a PR number.`,
    );
  }

  return withRepoLock(repo.repositoryId, paseoHome, async (assertHeld) => {
    const warnings: string[] = [];
    const renderErrors: RenderError[] = [];
    let renderedArtboards = 0;
    let reusedArtboards = 0;
    let builtManifest: SnapshotManifest | null = null;

    const { commit, snapshot, visibility } = await commitDesignAndSnapshotsLocked({
      storageRoot: input.storageRoot,
      workspaceRoot: input.workspaceRoot,
      workspaceId: input.workspaceId,
      repo,
      slug: input.slug,
      getConfig: readLatestConfig,
      paseoHome,
      runner,
      now,
      assertHeld,
      remoteOverride: input.remoteOverride,
      message: `design-canvas: publish ${input.slug} for PR #${pr.number}`,
      prepareSnapshots: async (bareDir, parentCommit, snap) => {
        warnings.length = 0;
        renderErrors.length = 0;
        renderedArtboards = 0;
        reusedArtboards = 0;
        const decisions = buildDecisionRecords(snap);

        const prevManifestRaw = parentCommit
          ? await readRemoteJsonBlob(
              bareDir,
              parentCommit,
              `${SNAPSHOTS_TREE_PREFIX}/${snap.slug}/manifest.json`,
              runner,
            )
          : null;
        const prevArtboards = new Map<string, SnapshotArtboardRecord>();
        if (
          prevManifestRaw &&
          typeof prevManifestRaw === "object" &&
          Array.isArray((prevManifestRaw as SnapshotManifest).artboards)
        ) {
          for (const item of (prevManifestRaw as SnapshotManifest).artboards) {
            if (
              item &&
              typeof item.id === "string" &&
              typeof item.contentHash === "string" &&
              item.pngFile &&
              typeof item.pngSha256 === "string" &&
              item.pngSha256.length === 64
            ) {
              prevArtboards.set(item.id, item);
            }
          }
        }

        const snapshotFiles = new Map<string, Buffer>();
        const artboardRecords: SnapshotArtboardRecord[] = [];
        let totalPngBytes = 0;

        for (const board of snap.artboards.slice(0, MAX_PR_ARTBOARDS)) {
          const height = Math.min(board.height ?? 900, MAX_PR_ARTBOARD_HEIGHT);
          if (!board.inlinedHtml || !board.contentHash) {
            warnings.push(`Skipped ${board.title}: Artboard HTML unreadable.`);
            artboardRecords.push({
              id: board.id,
              title: board.title,
              file: board.file,
              width: board.width,
              height,
              contentHash: board.contentHash ?? "",
              pngFile: null,
              pngSha256: null,
              bytes: 0,
              error: "Artboard HTML unreadable",
            });
            continue;
          }

          const pngFile = `${board.id}.png`;
          const prev = prevArtboards.get(board.id);
          let pngBytes: Buffer | null = null;
          let pngSha256: string | null = null;
          let reused = false;

          if (parentCommit && prev && prev.contentHash === board.contentHash && prev.pngFile === pngFile) {
            const cached = await readRemoteRawBlob(
              bareDir,
              parentCommit,
              `${SNAPSHOTS_TREE_PREFIX}/${snap.slug}/${pngFile}`,
              runner,
            );
            if (cached && cached.length > 0) {
              const actualSha = createHash("sha256").update(cached).digest("hex");
              if (actualSha === prev.pngSha256) {
                pngBytes = cached;
                pngSha256 = actualSha;
                reused = true;
              }
            }
          }

          if (!pngBytes) {
            try {
              const rendered = await renderPng({
                inlinedHtml: board.inlinedHtml,
                width: board.width,
                height,
                scale: 1,
                chromeBinary: input.chromeBinary,
              });
              pngBytes = rendered.png;
              pngSha256 = createHash("sha256").update(pngBytes).digest("hex");
            } catch (error) {
              renderErrors.push(renderFailure(error));
              const safeReason = classifyPublicRenderError(error);
              warnings.push(`Could not render PNG for ${board.title}: ${safeReason}.`);
              artboardRecords.push({
                id: board.id,
                title: board.title,
                file: board.file,
                width: board.width,
                height,
                contentHash: board.contentHash,
                pngFile: null,
                pngSha256: null,
                bytes: 0,
                error: safeReason,
              });
              continue;
            }
          }

          if (totalPngBytes + pngBytes.length > MAX_PR_PNG_TOTAL_BYTES) {
            warnings.push(`Omitted PNG for ${board.title} to stay within the 4 MB PR preview budget.`);
            artboardRecords.push({
              id: board.id,
              title: board.title,
              file: board.file,
              width: board.width,
              height,
              contentHash: board.contentHash,
              pngFile: null,
              pngSha256: null,
              bytes: 0,
              error: "Exceeded 4 MB PR preview budget",
            });
            continue;
          }

          totalPngBytes += pngBytes.length;
          snapshotFiles.set(pngFile, pngBytes);
          if (reused) reusedArtboards += 1;
          else renderedArtboards += 1;

          artboardRecords.push({
            id: board.id,
            title: board.title,
            file: board.file,
            width: board.width,
            height,
            contentHash: board.contentHash,
            pngFile,
            pngSha256,
            bytes: pngBytes.length,
            error: null,
          });
        }

        builtManifest = {
          version: 1,
          slug: snap.slug,
          designId: snap.designId,
          title: snap.manifest.title,
          contentDigest: snap.contentDigest,
          publishedAt: now(),
          artboards: artboardRecords,
          decisions,
        };
        snapshotFiles.set("manifest.json", Buffer.from(`${JSON.stringify(builtManifest, null, 2)}\n`, "utf8"));
        return snapshotFiles;
      },
    });

    const assertCommentSyncAllowed = async () => {
      await assertHeld();
      const gate = checkSyncConfigGate({
        config: readLatestConfig(),
        repositoryId: repo.repositoryId,
        visibility,
        automatic: false,
      });
      if (!gate.allowed) {
        throw new Error(gate.reason);
      }
    };

    // Upsert strictly ONE PR Decision Card comment on `pr.number` while STILL holding the repo lock.
    await assertCommentSyncAllowed();
    const cardKey = `${repo.repositoryId}#${pr.number}`;
    const canvas = await store.readCanvasFileStrict(input.storageRoot).catch(() => null);
    const existingCardState: PrCardState | undefined = canvas?.prCards?.[cardKey];
    const previousCommit = existingCardState?.publishedDesigns?.[snapshot.slug]?.commit ?? null;

    let targetComment: GitHubIssueComment | null = null;
    if (existingCardState?.commentId) {
      const cached = await fetchPrCommentById(repo.nameWithOwner, existingCardState.commentId, runner);
      if (cached && typeof cached.body === "string" && cached.body.includes(PR_CARD_SENTINEL)) {
        targetComment = cached;
      }
    }
    if (!targetComment) {
      targetComment = await findExistingDecisionCardComment(repo.nameWithOwner, pr.number, runner);
    }

    const section = renderDesignCardSection({
      nameWithOwner: repo.nameWithOwner,
      commit,
      snapshot,
      manifest: builtManifest!,
      previousCommit,
      warnings,
    });
    const nextBody = upsertDesignSectionInCard(targetComment?.body ?? null, snapshot.slug, section);
    const payload = JSON.stringify({ body: nextBody });

    await assertCommentSyncAllowed();
    let savedComment: GitHubIssueComment;
    if (targetComment) {
      const patch = await runner.run(
        "gh",
        ["api", "-X", "PATCH", `repos/${repo.nameWithOwner}/issues/comments/${targetComment.id}`, "--input", "-"],
        { stdin: payload },
      );
      if (patch.exitCode !== 0) {
        throw new Error(
          `Snapshot pushed (${commit.slice(0, 7)}), but updating PR comment #${targetComment.id} failed: ${patch.stderr.trim()}`,
        );
      }
      savedComment = JSON.parse(patch.stdout) as GitHubIssueComment;
    } else {
      const create = await runner.run(
        "gh",
        ["api", "-X", "POST", `repos/${repo.nameWithOwner}/issues/${pr.number}/comments`, "--input", "-"],
        { stdin: payload },
      );
      if (create.exitCode !== 0) {
        throw new Error(`Snapshot pushed (${commit.slice(0, 7)}), but creating PR comment failed: ${create.stderr.trim()}`);
      }
      savedComment = JSON.parse(create.stdout) as GitHubIssueComment;
    }

    await store.updateCanvasMetadata(
      input.storageRoot,
      (current) => {
        const prevCards = current.prCards ?? {};
        const prevCard = prevCards[cardKey];
        const nextCard: PrCardState = {
          repositoryId: repo.repositoryId,
          prNumber: pr.number,
          commentId: savedComment.id,
          commentUrl: savedComment.html_url ?? prevCard?.commentUrl,
          lastCommit: commit,
          lastPublishedAt: now(),
          publishedDesigns: {
            ...(prevCard?.publishedDesigns ?? {}),
            [snapshot.slug]: {
              commit,
              renderDegraded: warnings.length > 0,
              renderErrors,
              publishedAt: now(),
              title: snapshot.manifest.title,
            },
          },
        };
        return {
          ...current,
          prCards: {
            ...prevCards,
            [cardKey]: nextCard,
          },
        };
      },
      { workspaceId: input.workspaceId, workspaceRoot: input.workspaceRoot },
    );

    return {
      repositoryId: repo.repositoryId,
      prNumber: pr.number,
      prUrl: pr.url,
      commit,
      commentId: savedComment.id,
      commentUrl: savedComment.html_url ?? null,
      renderDegraded: warnings.length > 0,
      renderErrors,
      renderedArtboards,
      reusedArtboards,
      warnings,
    };
  });
}
