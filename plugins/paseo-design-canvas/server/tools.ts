import { mkdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { type AgentToolDefinition, defineAgentTool } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  artboardSchema,
  designKindSchema,
  isOpen,
  type LivingDesign,
  type Manifest,
  MANIFEST_FILE,
  manifestSchema,
  README_FILE,
  safeWatchPathSchema,
  slugSchema,
} from "../shared/design";
import { formatComment, formatTweaks } from "../shared/prompts";
import { DEFAULT_DESIGN_CANVAS_CONFIG, type DesignCanvasConfig } from "../shared/settings";
import { TWEAKS_CSS, tweaksListSchema } from "../shared/tweaks";
import { defaultCommandRunner, detectGitHubRepo, getBoundRepoNodeId } from "./github-guard";
import { scheduleAutoSync, syncWorkspaceDesigns } from "./github-sync";
import { inspectLivingForWorktree } from "./living";
import { designDir, resolveStorageLocation } from "./paths";
import { publishPrDecisionCard } from "./pr-card";
import * as store from "./store";
import { workspaceInfo } from "./workspace";

function placeholderPage(title: string, artboardTitle: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · ${artboardTitle}</title>
<style>
  :root { --bg: #f6f5f1; --ink: #1f1e1c; --muted: #6b6963; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: var(--bg); color: var(--ink); font: 16px/1.5 system-ui, sans-serif; }
  p { color: var(--muted); }
</style>
</head>
<body>
  <main data-dc-id="placeholder">
    <h1>${artboardTitle}</h1>
    <p>Placeholder: write this artboard's design here.</p>
  </main>
</body>
</html>
`;
}

function text(value: string, structuredContent?: unknown) {
  return structuredContent === undefined ? { text: value } : { text: value, structuredContent };
}

function failure(message: string) {
  return { text: message, isError: true };
}

const createInput = z.object({
  slug: slugSchema.describe("Design folder name, e.g. pricing-page"),
  title: z.string().min(1).max(200).describe("Shown on the canvas"),
  kind: designKindSchema.describe("prototype, wireframe, one-pager, slides or other"),
  description: z.string().max(4000).optional().describe("What the design is for"),
  artboards: z
    .array(
      artboardSchema.extend({
        file: artboardSchema.shape.file.optional().describe("Defaults to <id>.html"),
      }),
    )
    .min(1)
    .max(48)
    .describe("Screens to draw; variants of one screen share a group"),
});

export function createDesignTools(options?: {
  now?: () => number;
  getConfig?: () => DesignCanvasConfig;
  getReadyConfig?: () => Promise<DesignCanvasConfig>;
}): AgentToolDefinition[] {
  const now = options?.now ?? Date.now;
  const getConfig = options?.getConfig ?? (() => DEFAULT_DESIGN_CANVAS_CONFIG);
  const getReadyConfig = options?.getReadyConfig ?? (async () => getConfig());

  async function resolveForAgent(agent: { cwd: string; workspaceId: string | null }) {
    return resolveStorageLocation({
      workspaceRoot: agent.cwd,
      workspaceId: agent.workspaceId,
      config: getConfig(),
    });
  }

  const designCreate = defineAgentTool({
    name: "design_create",
    title: "Create a design",
    description:
      "Create a design on the Paseo Design canvas: creates <storage>/<slug>/ with design.json and a placeholder HTML page per artboard, returning the exact absolute directory to write into.",
    input: createInput,
    async execute(input, { agent, paseo }) {
      const storage = await resolveForAgent(agent);
      const dir = designDir(storage.storageRoot, input.slug);
      try {
        await stat(dir);
        return failure(`${dir} already exists. Pick another slug, or edit that design.`);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        if (code && code !== "ENOENT") return failure(`Cannot check ${dir}: ${String(error)}`);
      }
      const manifest: Manifest = {
        version: 1,
        designId: store.generateDesignId(),
        title: input.title,
        kind: input.kind,
        ...(input.description ? { description: input.description } : {}),
        artboards: input.artboards.map((artboard) => ({ ...artboard, file: artboard.file ?? `${artboard.id}.html` })),
      };
      const checked = manifestSchema.safeParse(manifest);
      if (!checked.success) return failure(`Invalid design: ${checked.error.issues.map((issue) => issue.message).join("; ")}`);

      const [wsMeta, detectedRepo] = await Promise.all([
        agent.workspaceId ? workspaceInfo(paseo, agent.workspaceId).catch(() => null) : Promise.resolve(null),
        detectGitHubRepo(agent.cwd).catch(() => null),
      ]);
      const canvasMeta: store.CanvasMetaUpdate = {
        workspaceId: agent.workspaceId,
        workspaceRoot: storage.workspaceRoot,
        projectId: wsMeta?.projectId ?? null,
        project: wsMeta?.project ?? null,
        projectRootPath: wsMeta?.projectRootPath ?? null,
        workspaceName: wsMeta?.name ?? null,
        repositoryId: detectedRepo?.repositoryId ?? null,
      };

      await store.initCanvas(storage.storageRoot, canvasMeta);
      await mkdir(dir, { recursive: true });
      await store.writeManifest(storage.storageRoot, input.slug, checked.data);
      for (const artboard of checked.data.artboards) {
        await writeFile(path.join(dir, artboard.file), placeholderPage(checked.data.title, artboard.title), "utf8");
      }
      await store
        .rememberDesignAgent(
          storage.storageRoot,
          input.slug,
          {
            agentId: agent.id,
            workspaceId: agent.workspaceId ?? undefined,
            title: agent.title ?? undefined,
            provider: agent.provider,
            updatedAt: now(),
          },
          canvasMeta,
        )
        .catch(() => {});

      const files = checked.data.artboards.map((artboard) => `- ${path.join(dir, artboard.file)} (${artboard.title}, ${artboard.width}px wide)`);
      const guidePath = path.join(storage.storageRoot, README_FILE);
      scheduleAutoSync({
        storageRoot: storage.storageRoot,
        workspaceRoot: agent.cwd,
        workspaceId: agent.workspaceId,
        slug: input.slug,
        getConfig,
        getReadyConfig,
        reason: "mutation",
      });
      return text(
        [
          `Created ${dir}/. It shows on the Design canvas now. Replace each placeholder page with the design:`,
          ...files,
          "",
          `Conventions are in ${guidePath}: self-contained pages with local assets only, data-dc-id on elements the user may comment on, tunable values as CSS custom properties. To add artboards later, edit ${path.join(dir, MANIFEST_FILE)}.`,
        ].join("\n"),
        { slug: input.slug, directory: dir, storageRoot: storage.storageRoot, manifest: checked.data },
      );
    },
  });

  const designList = defineAgentTool({
    name: "design_list",
    title: "List designs",
    description: "List the designs for this workspace with their storage directory, artboard count, and open comment counts.",
    input: z.object({}),
    async execute(_input, { agent }) {
      const storage = await resolveForAgent(agent);
      const slugs = await store.listSlugs(storage.storageRoot);
      if (slugs.length === 0) {
        return text(`No designs in ${storage.storageRoot} yet. Use design_create to start one.`, {
          storageRoot: storage.storageRoot,
          designs: [],
        });
      }
      const designs = await Promise.all(
        slugs.map(async (slug) => {
          const [summary, read] = await Promise.all([
            store.summarize(storage.storageRoot, slug),
            store.readManifest(storage.storageRoot, slug),
          ]);
          const livingReport = read.manifest?.living
            ? await inspectLivingForWorktree(agent.cwd, slug, read.manifest.living).catch(() => null)
            : null;
          return { summary, livingReport };
        }),
      );
      const lines = designs.map(({ summary: design, livingReport }) => {
        if (design.error) return `- ${design.slug}: ${design.error}`;
        const livingNote =
          livingReport?.status === "stale"
            ? ` [LIVING STALE: ${[...livingReport.changedCommittedPaths, ...livingReport.changedDirtyPaths].slice(0, 5).join(", ")}]`
            : livingReport?.status === "unknown"
              ? " [LIVING: baseline unknown]"
              : "";
        return `- ${design.slug}: "${design.title}" (${design.kind}), ${design.artboards} artboards, ${design.openComments} open comments${livingNote} -> ${designDir(storage.storageRoot, design.slug)}`;
      });
      return text(`Storage: ${storage.storageRoot}\n${lines.join("\n")}`, {
        storageRoot: storage.storageRoot,
        designs: designs.map((d) => ({
          ...d.summary,
          livingStatus: d.livingReport?.status ?? null,
          livingChangedPaths: d.livingReport
            ? [...d.livingReport.changedCommittedPaths, ...d.livingReport.changedDirtyPaths]
            : [],
        })),
      });
    },
  });

  const designRead = defineAgentTool({
    name: "design_read",
    title: "Read a design",
    description: "Read a design's manifest, directory path, open comments (each with the element it points at), and current tweak values.",
    input: z.object({
      slug: slugSchema,
      includeResolved: z.boolean().optional().describe("Also list resolved comments"),
    }),
    async execute({ slug, includeResolved }, { agent }) {
      const storage = await resolveForAgent(agent);
      const dir = designDir(storage.storageRoot, slug);
      const read = await store.readManifest(storage.storageRoot, slug);
      if (!read.manifest) return failure(read.error);
      const all = (await store.readComments(storage.storageRoot, slug)).comments;
      const comments = includeResolved ? all : all.filter(isOpen);
      const header = `${path.join(dir, MANIFEST_FILE)}:\n${JSON.stringify(read.manifest, null, 2)}`;
      const body = comments.length
        ? `${includeResolved ? "Comments" : "Open comments"}:\n\n${comments.map((comment) => formatComment(comment, read.manifest)).join("\n\n")}`
        : "No open comments.";
      const values = await store.readTweakValues(storage.storageRoot, slug).catch(() => ({}));
      const tweaks = read.manifest.tweaks?.length ? `\n\nTweak values set on the canvas:\n${formatTweaks(read.manifest, values)}` : "";
      const livingReport = read.manifest.living
        ? await inspectLivingForWorktree(agent.cwd, slug, read.manifest.living).catch(() => null)
        : null;
      const livingSection = livingReport
        ? `\n\nLiving Design status: ${livingReport.status}${
            livingReport.changedCommittedPaths.length
              ? `\nChanged since ${livingReport.living.reflectedCommit?.slice(0, 7)}: ${livingReport.changedCommittedPaths.join(", ")}`
              : ""
          }${
            livingReport.changedDirtyPaths.length
              ? `\nUncommitted watched files: ${livingReport.changedDirtyPaths.join(", ")}`
              : ""
          }${livingReport.reason ? `\nNote: ${livingReport.reason}` : ""}`
        : "";
      return text(`${header}\n\n${body}${tweaks}${livingSection}`, {
        directory: dir,
        storageRoot: storage.storageRoot,
        manifest: read.manifest,
        comments,
        tweakValues: values,
        livingStatus: livingReport,
      });
    },
  });

  const designResolve = defineAgentTool({
    name: "design_resolve_comments",
    title: "Resolve design comments",
    description:
      "Mark comments on a design as resolved once you have made the change, each with one line on what you changed for that comment. The canvas shows each note on its own comment.",
    input: z.object({
      slug: slugSchema,
      resolutions: z
        .array(
          z.object({
            comment: z.union([z.number().int().min(1), z.string().min(1)]).describe("Comment number (e.g. 3) or id"),
            note: z.string().min(1).max(2000).describe("One line on what you changed for this comment"),
          }),
        )
        .min(1),
    }),
    async execute({ slug, resolutions }, { agent }) {
      const storage = await resolveForAgent(agent);
      const result = await store.resolveComments(storage.storageRoot, slug, resolutions, now());
      if (result.resolved.length > 0) {
        scheduleAutoSync({
          storageRoot: storage.storageRoot,
          workspaceRoot: agent.cwd,
          workspaceId: agent.workspaceId,
          slug,
          getConfig,
          getReadyConfig,
          reason: "mutation",
        });
      }
      const parts: string[] = [];
      if (result.resolved.length) parts.push(`Resolved ${result.resolved.map((n) => `#${n}`).join(", ")}.`);
      if (result.unknown.length) parts.push(`No such comments: ${result.unknown.join(", ")}.`);
      return { text: parts.join(" "), structuredContent: result, isError: result.resolved.length === 0 };
    },
  });

  const designSetTweaks = defineAgentTool({
    name: "design_set_tweaks",
    title: "Set a design's tweaks",
    description: `Declare the controls the canvas shows beside a design: each tweak drives one CSS custom property the pages read (color, range, toggle between two CSS values, or select among several). Replaces the design's whole tweak list; an empty list removes them. Values the user already set are kept when they still fit. Pages should link ${TWEAKS_CSS} last in <head>.`,
    input: z.object({ slug: slugSchema, tweaks: tweaksListSchema }),
    async execute({ slug, tweaks }, { agent }) {
      const storage = await resolveForAgent(agent);
      const read = await store.readManifest(storage.storageRoot, slug);
      if (!read.manifest) return failure(read.error);
      const { unused } = await store.setTweaks(storage.storageRoot, slug, tweaks);
      scheduleAutoSync({
        storageRoot: storage.storageRoot,
        workspaceRoot: agent.cwd,
        workspaceId: agent.workspaceId,
        slug,
        getConfig,
        getReadyConfig,
        reason: "mutation",
      });
      const lines = [tweaks.length ? `Set ${tweaks.length} tweaks on "${slug}". They show in the canvas's Tweaks panel.` : `Removed the tweaks of "${slug}".`];
      if (unused.length) lines.push(`No page reads ${unused.join(", ")} yet: use var(${unused[0]}) in the CSS, or the control will do nothing.`);
      return text(lines.join("\n"), { unused });
    },
  });

  const designSync = defineAgentTool({
    name: "design_sync",
    title: "Sync designs with GitHub",
    description:
      "Sync one or all workspace designs with the repository's orphan `design-canvas` branch using safe 3-way content-digest comparison. Public repositories stay local-only unless allowlisted in Design Canvas settings.",
    input: z.object({
      slug: slugSchema.optional().describe("Sync one design, or omit to sync all designs in this workspace"),
      allowPullNew: z.boolean().optional().describe("When true (default), also pull designs stored on GitHub that are not yet on this machine"),
    }),
    async execute({ slug, allowPullNew }, { agent }) {
      const storage = await resolveForAgent(agent);
      const readyConfig = await getReadyConfig();
      const res = await syncWorkspaceDesigns({
        storageRoot: storage.storageRoot,
        workspaceRoot: agent.cwd,
        workspaceId: agent.workspaceId,
        config: readyConfig,
        getConfig,
        slug,
        allowPullNew,
        now,
      });
      if (res.policy !== "allowed_private" && res.policy !== "allowed_public") {
        return text(`Sync skipped (${res.policy}): ${res.policyReason ?? "not allowed"}`, res);
      }
      const summary =
        res.results.length === 0
          ? "No designs to sync."
          : res.results
              .map((r) => `- ${r.slug}: ${r.action}${r.commit ? ` (${r.commit.slice(0, 7)})` : ""}${r.error ? ` — ${r.error}` : ""}`)
              .join("\n");
      return text(`GitHub sync (${res.repositoryId}):\n${summary}`, res);
    },
  });

  const designPublishPr = defineAgentTool({
    name: "design_publish_pr",
    title: "Publish design decision card to PR",
    description:
      "Capture an immutable design snapshot, render 1x PNG previews, push both atomically to the `design-canvas` branch, and upsert the single PR Decision Card comment on the current pull request.",
    input: z.object({
      slug: slugSchema,
      prNumber: z.number().int().min(1).optional().describe("Optional PR number; defaults to the current branch's PR"),
    }),
    async execute({ slug, prNumber }, { agent }) {
      const storage = await resolveForAgent(agent);
      try {
        const readyConfig = await getReadyConfig();
        const res = await publishPrDecisionCard({
          storageRoot: storage.storageRoot,
          workspaceRoot: agent.cwd,
          workspaceId: agent.workspaceId,
          config: readyConfig,
          getConfig,
          slug,
          prNumber,
          now,
        });
        const lines = [
          `Published "${slug}" to PR #${res.prNumber} on ${res.repositoryId} (commit ${res.commit.slice(0, 7)}).`,
          `PNGs: ${res.renderedArtboards} rendered, ${res.reusedArtboards} reused.`,
          ...(res.commentUrl ? [`Comment: ${res.commentUrl}`] : []),
          ...res.warnings.map((w) => `Warning: ${w}`),
        ];
        return text(lines.join("\n"), res);
      } catch (error) {
        return failure(error instanceof Error ? error.message : String(error));
      }
    },
  });

  const designSetLiving = defineAgentTool({
    name: "design_set_living",
    title: "Configure Living Design watch paths",
    description:
      "Enable, update, or disable Living Design tracking on a design. Pass repo-relative `watchPaths` (files, directories, or globs). Set `markReflected: true` ONLY after verifying or updating the design to match current HEAD; otherwise `reflectedCommit` stays null (unknown) until reflected. Pass an empty `watchPaths` array to disable Living tracking.",
    input: z.object({
      slug: slugSchema,
      watchPaths: z.array(safeWatchPathSchema).max(32).describe("Repo-relative files, directories, or globs to watch; empty array disables Living tracking"),
      sourceRef: z.string().min(1).max(120).optional().describe("Optional branch name (defaults to repository default branch)"),
      markReflected: z.boolean().optional().describe("Set true after updating the design to reflect current HEAD"),
    }),
    async execute({ slug, watchPaths, sourceRef, markReflected }, { agent }) {
      const storage = await resolveForAgent(agent);
      const read = await store.readManifest(storage.storageRoot, slug);
      if (!read.manifest) return failure(read.error);
      if (watchPaths.length === 0) {
        const updated = await store.setLivingDesign(storage.storageRoot, slug, null);
        return text(`Disabled Living Design tracking on "${slug}".`, { manifest: updated });
      }
      let reflectedCommit: string | null = read.manifest.living?.reflectedCommit ?? null;
      if (markReflected) {
        const head = await defaultCommandRunner.run("git", ["-C", agent.cwd, "rev-parse", "--verify", "HEAD"]);
        if (head.exitCode !== 0 || !head.stdout.trim()) {
          return failure("Cannot mark design reflected: workspace has no Git HEAD commit.");
        }
        reflectedCommit = head.stdout.trim();
      }
      const living: LivingDesign = {
        watchPaths,
        ...(sourceRef ? { sourceRef } : read.manifest.living?.sourceRef ? { sourceRef: read.manifest.living.sourceRef } : {}),
        reflectedCommit,
      };
      const detectedRepo = await detectGitHubRepo(agent.cwd).catch(() => null);
      const boundNodeId = detectedRepo ? await getBoundRepoNodeId(detectedRepo.repositoryId) : null;
      const updated = await store.setLivingDesign(storage.storageRoot, slug, living, {
        repositoryId: detectedRepo?.repositoryId ?? null,
        repoNodeId: boundNodeId,
        source: "local_tool",
        meta: {
          workspaceId: agent.workspaceId,
          workspaceRoot: agent.cwd,
          repositoryId: detectedRepo?.repositoryId ?? null,
        },
        now: now(),
      });
      scheduleAutoSync({
        storageRoot: storage.storageRoot,
        workspaceRoot: agent.cwd,
        workspaceId: agent.workspaceId,
        slug,
        getConfig,
        getReadyConfig,
        reason: "mutation",
      });
      return text(
        `Updated Living Design on "${slug}": watching ${watchPaths.join(", ")} (reflectedCommit=${reflectedCommit ? reflectedCommit.slice(0, 7) : "unknown"}).`,
        { manifest: updated },
      );
    },
  });

  return [
    designCreate,
    designList,
    designRead,
    designResolve,
    designSetTweaks,
    designSync,
    designPublishPr,
    designSetLiving,
  ];
}
