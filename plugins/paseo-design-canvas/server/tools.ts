import path from "node:path";
import { type AgentToolContext, type AgentToolDefinition, defineAgentTool } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  artboardSchema,
  designKindSchema,
  isOpen,
  livingArtboardKindSchema,
  type LivingDesign,
  type LivingScopes,
  type Manifest,
  MANIFEST_FILE,
  manifestSchema,
  projectLegacyWatchPaths,
  README_FILE,
  safeWatchPathSchema,
  slugSchema,
} from "../shared/design";
import { formatComment, formatTweaks } from "../shared/prompts";
import { formatClock, hasVideo } from "../shared/video";
import { DEFAULT_DESIGN_CANVAS_CONFIG, type DesignCanvasConfig } from "../shared/settings";
import { TWEAKS_CSS, tweaksListSchema } from "../shared/tweaks";
import { defaultCommandRunner, detectGitHubRepo, getBoundRepoNodeId } from "./github-guard";
import { scheduleAutoSync, syncWorkspaceDesigns } from "./github-sync";
import { commitLivingRefresh, findBoundRefreshForAgent, inspectLivingForWorktree } from "./living";
import { analyzeLivingImpact } from "./living-impact";
import { commitLivingRecapture, findBoundRecaptureForAgent } from "./living-recapture";
import { announceDesignChange } from "./events";
import { designDir, listExternalStorageEntries, resolveStorageLocation } from "./paths";
import { publishPrDecisionCard } from "./pr-card";
import { findProjectDesigns, listProjectDesigns, locateDesign, useOf } from "./project-designs";
import * as store from "./store";
import { clipPaths, type ClipRequest, placeClips, prepareClips, VIDEO_EXTENSIONS } from "./video";
import { type PaseoApi, workspaceInfo } from "./workspace";

type ToolAgent = Pick<AgentToolContext["agent"], "id" | "cwd" | "workspaceId">;

/** An agent's workspace and its storage; with a slug, the folder holding that design's current version. */
export async function resolveAgentStorage(agent: ToolAgent, paseo: PaseoApi, config: DesignCanvasConfig, slug?: string) {
  const meta = agent.workspaceId ? await workspaceInfo(paseo, agent.workspaceId).catch(() => null) : null;
  const workspace = { directory: agent.cwd, projectRootPath: meta?.projectRootPath ?? null };
  const own = await resolveStorageLocation({
    workspaceRoot: agent.cwd,
    workspaceId: agent.workspaceId,
    projectRootPath: workspace.projectRootPath,
    config,
  });
  return { storage: slug ? await locateDesign(own, slug, workspace, config) : own, meta, workspace };
}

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

const madeWithInput = manifestSchema.shape.madeWith
  .unwrap()
  .describe("Only when another engine made it and you are placing it here: that agent's provider, e.g. claude, codex or antigravity");

const createInput = z.object({
  slug: slugSchema.describe("Design folder name, e.g. pricing-page"),
  title: z.string().min(1).max(200).describe("Shown on the canvas"),
  kind: designKindSchema.describe("prototype, wireframe, one-pager, slides or other"),
  description: z.string().max(4000).optional().describe("What the design is for"),
  madeWith: madeWithInput,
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

/** Names every clip, telling apart files that share a name. */
function clipRequests(videos: ReadonlyArray<{ path: string; title?: string | undefined; id?: string | undefined }>): ClipRequest[] {
  const used = new Set(videos.flatMap(({ id }) => id ?? []));
  return videos.map((video) => {
    const name = path.basename(video.path, path.extname(video.path));
    let id = video.id;
    for (let n = 1; !id; n++) {
      const candidate = `${store.slugify(name, "clip").slice(0, 48)}${n === 1 ? "" : `-${n}`}`.replace(/--+/g, "-");
      if (!used.has(candidate)) id = candidate;
    }
    used.add(id);
    return { id, title: video.title ?? name.slice(0, 120), path: video.path };
  });
}

export function createDesignTools(options?: {
  now?: () => number;
  getConfig?: () => DesignCanvasConfig;
  getReadyConfig?: () => Promise<DesignCanvasConfig>;
}): AgentToolDefinition[] {
  const now = options?.now ?? Date.now;
  const getConfig = options?.getConfig ?? (() => DEFAULT_DESIGN_CANVAS_CONFIG);
  const getReadyConfig = options?.getReadyConfig ?? (async () => getConfig());

  const resolveForAgent = (agent: ToolAgent, paseo: PaseoApi, slug?: string) =>
    resolveAgentStorage(agent, paseo, getConfig(), slug);

  /** Records which workspace works on a design, so it opens there and nowhere else. */
  async function noteUse(
    { storageRoot, storageKey }: { storageRoot: string; storageKey: string | null },
    slug: string,
    agent: ToolAgent,
    changed: boolean,
  ): Promise<void> {
    if (!agent.workspaceId) return;
    await store
      .recordDesignUse(storageRoot, slug, { workspaceId: agent.workspaceId, agentId: agent.id, at: now(), changed })
      .catch(() => {});
    await announceDesignChange({ storageRoot, storageKey, slug, workspaceId: agent.workspaceId, changed });
  }

  type Resolved = Awaited<ReturnType<typeof resolveAgentStorage>>;

  async function metaOf(storage: Resolved["storage"], meta: Resolved["meta"], agent: ToolAgent): Promise<store.CanvasMetaUpdate> {
    const detectedRepo = await detectGitHubRepo(agent.cwd).catch(() => null);
    return {
      workspaceId: agent.workspaceId,
      workspaceRoot: storage.workspaceRoot,
      projectId: meta?.projectId ?? null,
      project: meta?.project ?? null,
      projectRootPath: meta?.projectRootPath ?? null,
      workspaceName: meta?.name ?? null,
      repositoryId: detectedRepo?.repositoryId ?? null,
    };
  }

  /** Makes this chat the one that comments on the design go to. */
  async function rememberAgent(
    storageRoot: string,
    slug: string,
    agent: AgentToolContext["agent"],
    meta: store.CanvasMetaUpdate,
  ): Promise<void> {
    const record = {
      agentId: agent.id,
      workspaceId: agent.workspaceId ?? undefined,
      title: agent.title ?? undefined,
      provider: agent.provider,
      updatedAt: now(),
    };
    await store.rememberDesignAgent(storageRoot, slug, record, meta).catch(() => {});
  }

  const designCreate = defineAgentTool({
    name: "design_create",
    title: "Create a design",
    description:
      "Create a design on the Paseo Design canvas: creates <storage>/<slug>/ with design.json and a placeholder HTML page per artboard, returning the exact absolute directory to write into.",
    input: createInput,
    async execute(input, { agent, paseo }) {
      const { storage, meta: wsMeta, workspace } = await resolveForAgent(agent, paseo);
      const taken = await findProjectDesigns(storage, input.slug, workspace, getConfig());
      if (taken[0]) {
        return failure(
          `${designDir(taken[0].storageRoot, input.slug)} already exists in this project. Pick another slug, or edit that design.`,
        );
      }
      const manifest: Manifest = {
        version: 1,
        designId: store.generateDesignId(),
        title: input.title,
        kind: input.kind,
        ...(input.description ? { description: input.description } : {}),
        madeWith: input.madeWith ?? agent.provider,
        artboards: input.artboards.map((artboard) => ({ ...artboard, file: artboard.file ?? `${artboard.id}.html` })),
      };
      const checked = manifestSchema.safeParse(manifest);
      if (!checked.success) return failure(`Invalid design: ${checked.error.issues.map((issue) => issue.message).join("; ")}`);

      const canvasMeta = await metaOf(storage, wsMeta, agent);
      const pages = new Map(
        checked.data.artboards.map((artboard) => [artboard.file, placeholderPage(checked.data.title, artboard.title)]),
      );
      let dir: string;
      try {
        dir = await store.createDesign(storage.storageRoot, input.slug, checked.data, pages, canvasMeta);
      } catch (error) {
        if (error instanceof store.DesignExistsError) {
          return failure(`${error.message} Pick another slug, or edit that design.`);
        }
        throw error;
      }
      await rememberAgent(storage.storageRoot, input.slug, agent, canvasMeta);
      await noteUse(storage, input.slug, agent, true);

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

  const designAddVideos = defineAgentTool({
    name: "design_add_videos",
    title: "Show videos on the canvas",
    description:
      "Show local video files on the Design canvas, where the user plays them on any of their devices and comments on a moment and a spot in the picture. Creates the design when the slug is new; otherwise adds clips, or puts a new cut in the place of the clip with the same id. The files stay where they are, are never uploaded, and must keep their path while the user reviews them, so save a final cut where it outlives a temporary worktree.",
    input: z.object({
      slug: slugSchema.describe("Design folder name, e.g. launch-trailers"),
      title: z.string().min(1).max(200).optional().describe("Shown on the canvas; needed when the design is new"),
      description: z.string().max(4000).optional().describe("What the clips are for"),
      madeWith: madeWithInput,
      videos: z
        .array(
          z.object({
            path: z.string().min(1).describe(`Absolute path of a finished file (${VIDEO_EXTENSIONS.join(", ")})`),
            title: z.string().min(1).max(120).optional().describe("Defaults to the file name"),
            id: slugSchema.optional().describe("Defaults to the file name; an id the design already has is replaced"),
          }),
        )
        .min(1)
        .max(48)
        .describe("One design holds a whole batch, in the order the user should watch it"),
    }),
    async execute({ slug, title, description, madeWith, videos }, { agent, paseo }) {
      const { storage, meta, workspace } = await resolveForAgent(agent, paseo, slug);
      const { storageRoot } = storage;
      const known = (await findProjectDesigns(storage, slug, workspace, getConfig()))[0];
      if (!known && !title) return failure(`There is no design "${slug}" yet. Pass a title to create it.`);
      const taken = known ? (await store.readManifest(storageRoot, slug)).manifest?.artboards : [];
      const requests = clipRequests(videos);
      const page = requests.find(({ id }) => taken?.some((artboard) => artboard.id === id && !artboard.video));
      if (page) return failure(`"${page.id}" is a page of this design. Pass another id for ${page.path}.`);
      try {
        const clips = await prepareClips(requests);
        const canvasMeta = await metaOf(storage, meta, agent);
        if (known) {
          await store.withDesignLock(storageRoot, slug, async () => {
            const read = await store.readManifest(storageRoot, slug);
            if (!read.manifest) throw new Error(read.error);
            await store.writeManifest(storageRoot, slug, {
              ...(await placeClips(storageRoot, slug, read.manifest, clips)),
              ...(title ? { title } : {}),
              ...(description ? { description } : {}),
              ...(madeWith ? { madeWith } : {}),
            });
          });
        } else {
          const manifest: Manifest = {
            version: 2,
            designId: store.generateDesignId(),
            title: title!,
            kind: "other",
            ...(description ? { description } : {}),
            madeWith: madeWith ?? agent.provider,
            artboards: clips.map(({ artboard }) => artboard),
          };
          const files = new Map(clips.flatMap((clip) => [...clip.files]));
          await store.createDesign(storageRoot, slug, manifest, files, canvasMeta);
        }
        await rememberAgent(storageRoot, slug, agent, canvasMeta);
        await noteUse(storage, slug, agent, true);
        const lines = clips.map(({ artboard: { id, title: name, video } }) => `- ${id}: ${name}, ${formatClock(video.duration)}`);
        return text(
          [
            `${known ? "Updated" : "Created"} "${slug}". It shows on the Design canvas now:`,
            ...lines,
            "",
            "The user's comments arrive here with the file and the time they point at. Keep the files at their paths; to show a new cut, call this tool again with the clip's id.",
          ].join("\n"),
          { slug, directory: designDir(storageRoot, slug), clips: clips.map(({ artboard }) => artboard) },
        );
      } catch (error) {
        return failure(error instanceof Error ? error.message : String(error));
      }
    },
  });

  const designList = defineAgentTool({
    name: "design_list",
    title: "List designs",
    description:
      "List the designs this workspace works on, with their directory, artboard count and open comments, plus the project's other designs.",
    input: z.object({}),
    async execute(_input, { agent, paseo }) {
      const { storage, workspace } = await resolveForAgent(agent, paseo);
      const all = await listProjectDesigns(storage, workspace, getConfig());
      if (all.length === 0) {
        return text(`No designs in ${storage.storageRoot} yet. Use design_create to start one.`, {
          storageRoot: storage.storageRoot,
          designs: [],
        });
      }
      const canvas = await store.readCanvasFileStrict(storage.storageRoot);
      const isOwn = (design: (typeof all)[number]) =>
        design.storageRoot === storage.storageRoot &&
        (!storage.shared || !agent.workspaceId || useOf(canvas, agent.workspaceId, design.slug) > 0);
      const own = all.filter(isOwn);
      const others = all.filter((design) => !own.includes(design));
      const designs = await Promise.all(
        own.map(async ({ slug }) => {
          const [summary, read] = await Promise.all([
            store.summarize(storage.storageRoot, slug),
            store.readManifest(storage.storageRoot, slug),
          ]);
          const livingReport = read.manifest?.living
            ? await inspectLivingForWorktree(agent.cwd, slug, read.manifest.living).catch(() => null)
            : null;
          const impactReport = read.manifest?.living
            ? await analyzeLivingImpact({
                storageRoot: storage.storageRoot,
                workspaceRoot: agent.cwd,
                slug,
                config: getConfig(),
              }).catch(() => null)
            : null;
          return { summary, livingReport, impactReport };
        }),
      );
      const lines = designs.map(({ summary: design, livingReport, impactReport }) => {
        if (design.error) return `- ${design.slug}: ${design.error}`;
        const staleBoards = impactReport?.artboards.filter((b) => b.status === "stale") ?? [];
        const livingNote =
          staleBoards.length > 0
            ? ` [LIVING STALE: ${staleBoards.length}/${impactReport!.totalArtboardCount} artboards (${staleBoards.map((b) => `${b.artboardId}:${b.kind}`).join(", ")})]`
            : livingReport?.status === "stale"
              ? ` [LIVING STALE: ${[...livingReport.changedCommittedPaths, ...livingReport.changedDirtyPaths].slice(0, 5).join(", ")}]`
              : livingReport?.status === "unknown"
                ? " [LIVING: baseline unknown]"
                : "";
        return `- ${design.slug}: "${design.title}" (${design.kind}), ${design.artboards} artboards, ${design.openComments} open comments${livingNote} -> ${designDir(storage.storageRoot, design.slug)}`;
      });
      const otherLines = others.map(
        (design) => `- ${design.slug}: "${design.title}" -> ${designDir(design.storageRoot, design.slug)}`,
      );
      const sections = [
        `Storage: ${storage.storageRoot}`,
        ...lines,
        ...(otherLines.length > 0 ? ["Other designs in this project:", ...otherLines] : []),
      ];
      return text(sections.join("\n"), {
        storageRoot: storage.storageRoot,
        projectDesigns: others.map(({ slug, title }) => ({ slug, title })),
        designs: designs.map((d) => ({
          ...d.summary,
          livingStatus: d.impactReport?.status ?? d.livingReport?.status ?? null,
          livingStaleArtboardIds: d.impactReport?.artboards.filter((b) => b.status === "stale").map((b) => b.artboardId) ?? [],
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
    async execute({ slug, includeResolved }, { agent, paseo }) {
      const { storage } = await resolveForAgent(agent, paseo, slug);
      const dir = designDir(storage.storageRoot, slug);
      const read = await store.readManifest(storage.storageRoot, slug);
      if (!read.manifest) return failure(read.error);
      await noteUse(storage, slug, agent, false);
      const all = (await store.readComments(storage.storageRoot, slug)).comments;
      const comments = includeResolved ? all : all.filter(isOpen);
      const header = `${path.join(dir, MANIFEST_FILE)}:\n${JSON.stringify(read.manifest, null, 2)}`;
      const paths = await clipPaths([
        ...read.manifest.artboards.flatMap(({ video }) => video?.sourceId ?? []),
        ...comments.flatMap(({ anchor }) => anchor.clip?.sourceId ?? []),
      ]);
      const clips = read.manifest.artboards.flatMap(({ id, video }) =>
        video ? [`- ${id}: ${paths[video.sourceId] ?? `${video.fileName} (not on this computer)`}`] : [],
      );
      const videos = clips.length ? `\n\nVideos:\n${clips.join("\n")}` : "";
      const body = comments.length
        ? `${includeResolved ? "Comments" : "Open comments"}:\n\n${comments.map((comment) => formatComment(comment, read.manifest, paths)).join("\n\n")}`
        : "No open comments.";
      const values = await store.readTweakValues(storage.storageRoot, slug).catch(() => ({}));
      const tweaks = read.manifest.tweaks?.length ? `\n\nTweak values set on the canvas:\n${formatTweaks(read.manifest, values)}` : "";
      const livingReport = read.manifest.living
        ? await inspectLivingForWorktree(agent.cwd, slug, read.manifest.living).catch(() => null)
        : null;
      const impactReport = read.manifest.living
        ? await analyzeLivingImpact({
            storageRoot: storage.storageRoot,
            workspaceRoot: agent.cwd,
            slug,
            config: getConfig(),
          }).catch(() => null)
        : null;
      const artboardImpactLines =
        impactReport?.artboards
          .filter((b) => b.status !== "fresh" || b.dirtyPaths.length > 0)
          .map(
            (b) =>
              `  - ${b.artboardId} (${b.kind}, ${b.status}, baseline=${b.reflectedCommit?.slice(0, 7) ?? "none"}): ${[...b.uiChangedPaths, ...b.sharedChangedPaths].join(", ") || "(none)"}${b.dirtyPaths.length ? ` [dirty: ${b.dirtyPaths.join(", ")}]` : ""}`,
          ) ?? [];
      const effectiveLivingStatus =
        impactReport?.status === "stale" || livingReport?.status === "stale"
          ? "stale"
          : (impactReport?.status ?? livingReport?.status);
      const livingSection = livingReport
        ? `\n\nLiving Design status: ${effectiveLivingStatus}${
            artboardImpactLines.length ? `\nPer-artboard impact:\n${artboardImpactLines.join("\n")}` : ""
          }${
            livingReport.changedCommittedPaths.length
              ? `\nChanged since ${livingReport.living.reflectedCommit?.slice(0, 7)}: ${livingReport.changedCommittedPaths.join(", ")}`
              : ""
          }${
            livingReport.changedDirtyPaths.length
              ? `\nUncommitted watched files: ${livingReport.changedDirtyPaths.join(", ")}`
              : ""
          }${livingReport.reason ? `\nNote: ${livingReport.reason}` : ""}`
        : "";
      return text(`${header}${videos}\n\n${body}${tweaks}${livingSection}`, {
        directory: dir,
        storageRoot: storage.storageRoot,
        manifest: read.manifest,
        comments,
        clipPaths: paths,
        tweakValues: values,
        livingStatus: livingReport,
        livingImpact: impactReport,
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
    async execute({ slug, resolutions }, { agent, paseo }) {
      const { storage } = await resolveForAgent(agent, paseo, slug);
      const result = await store.resolveComments(storage.storageRoot, slug, resolutions, now());
      if (result.resolved.length > 0) {
        await noteUse(storage, slug, agent, true);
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
    async execute({ slug, tweaks }, { agent, paseo }) {
      const { storage } = await resolveForAgent(agent, paseo, slug);
      const read = await store.readManifest(storage.storageRoot, slug);
      if (!read.manifest) return failure(read.error);
      const { unused } = await store.setTweaks(storage.storageRoot, slug, tweaks);
      await noteUse(storage, slug, agent, true);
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
    async execute({ slug, allowPullNew }, { agent, paseo }) {
      const { storage } = await resolveForAgent(agent, paseo, slug);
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
    async execute({ slug, prNumber }, { agent, paseo }) {
      const { storage } = await resolveForAgent(agent, paseo, slug);
      if (hasVideo((await store.readManifest(storage.storageRoot, slug)).manifest)) {
        return failure("Designs with video stay on this computer, so there is nothing to publish to a pull request.");
      }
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
      "Enable, update, or disable Living Design tracking on a design. Supports shared `watchPaths`, optional per-artboard `artboards` (`watchPaths`, `kind`: `auto` | `html` | `screenshot`), optional `ignorePaths`, and `markReflected` / `markReflectedArtboardIds`. Pass `disable: true` or empty `watchPaths` (with no artboard watchPaths) to disable Living tracking.",
    input: z.object({
      slug: slugSchema,
      watchPaths: z
        .array(safeWatchPathSchema)
        .max(32)
        .optional()
        .describe("Shared or design-level repo-relative watch paths/globs; empty array with no artboards disables Living tracking"),
      sourceRef: z.string().min(1).max(120).optional().describe("Optional branch name (defaults to repository default branch)"),
      ignorePaths: z.array(safeWatchPathSchema).max(32).optional().describe("Optional repo-relative ignore globs"),
      artboards: z
        .record(
          slugSchema,
          z.object({
            watchPaths: z.array(safeWatchPathSchema).max(32).optional(),
            kind: livingArtboardKindSchema.optional(),
          }),
        )
        .optional()
        .describe("Optional per-artboard watchPaths and kind (auto | html | screenshot)"),
      markReflected: z.boolean().optional().describe("Set true after updating the entire design to reflect current HEAD"),
      markReflectedArtboardIds: z
        .array(slugSchema)
        .max(48)
        .optional()
        .describe("Mark only specific artboard IDs reflected at `reflectedCommit` (or HEAD when omitted)"),
      reflectedCommit: z
        .string()
        .regex(/^[a-f0-9]{7,40}$/)
        .optional()
        .describe("Explicit Git commit SHA to record when marking reflected (preferred for screenshot recaptures so exact captured commit is recorded instead of worktree HEAD)"),
      disable: z.boolean().optional().describe("Explicitly disable Living Design tracking"),
    }),
    async execute(
      { slug, watchPaths, sourceRef, ignorePaths, artboards, markReflected, markReflectedArtboardIds, reflectedCommit: explicitCommit, disable },
      { agent, paseo },
    ) {
      const { storage } = await resolveForAgent(agent, paseo, slug);
      // An update may be installing at the same moment; both have to end up in the design.
      return store.withDesignLock(storage.storageRoot, slug, async () => {
        const read = await store.readManifest(storage.storageRoot, slug);
        if (!read.manifest) return failure(read.error);
        const hasBoardPaths = Object.values(artboards ?? {}).some((b) => (b.watchPaths?.length ?? 0) > 0);
        if (disable || (watchPaths !== undefined && watchPaths.length === 0 && !hasBoardPaths && !markReflectedArtboardIds?.length)) {
          const updated = await store.setLivingDesign(storage.storageRoot, slug, null, { livingScopes: null });
          return text(`Disabled Living Design tracking on "${slug}".`, { manifest: updated });
        }

        let resolvedCommit: string | null = null;
        if (markReflected || (markReflectedArtboardIds && markReflectedArtboardIds.length > 0)) {
          if (explicitCommit) {
            const exists = await defaultCommandRunner.run("git", ["-C", agent.cwd, "cat-file", "-e", `${explicitCommit}^{commit}`]);
            if (exists.exitCode !== 0) {
              return failure(`Cannot mark design reflected: commit ${explicitCommit.slice(0, 7)} does not exist in this repository.`);
            }
            resolvedCommit = explicitCommit;
          } else {
            const head = await defaultCommandRunner.run("git", ["-C", agent.cwd, "rev-parse", "--verify", "HEAD"]);
            if (head.exitCode !== 0 || !head.stdout.trim()) {
              return failure("Cannot mark design reflected: workspace has no Git HEAD commit.");
            }
            resolvedCommit = head.stdout.trim();
          }
        }

        // Baseline-only updates (e.g., screenshot recapture writeback) MUST NOT silently grant LLM execution authority on unauthorized remote_pull designs (H3).
        const isBaselineOnlyUpdate =
          watchPaths === undefined &&
          sourceRef === undefined &&
          ignorePaths === undefined &&
          artboards === undefined &&
          Boolean(read.manifest.living);

        const prevLiving = read.manifest.living;
        const prevScopes = read.manifest.livingScopes;
        const nextArtboards: NonNullable<LivingScopes["artboards"]> = {
          ...(prevScopes?.artboards ?? {}),
        };
        for (const [id, patch] of Object.entries(artboards ?? {})) {
          const prev = nextArtboards[id];
          nextArtboards[id] = {
            ...(prev ?? {}),
            ...(patch.watchPaths !== undefined ? { watchPaths: patch.watchPaths } : {}),
            ...(patch.kind !== undefined ? { kind: patch.kind } : {}),
          };
        }
        if (markReflected && resolvedCommit) {
          for (const board of read.manifest.artboards) {
            if (nextArtboards[board.id]) {
              nextArtboards[board.id] = { ...nextArtboards[board.id], reflectedCommit: resolvedCommit };
            }
          }
        } else if (markReflectedArtboardIds?.length && resolvedCommit) {
          for (const id of markReflectedArtboardIds) {
            nextArtboards[id] = { ...(nextArtboards[id] ?? {}), reflectedCommit: resolvedCommit };
          }
        }

        const nextShared = watchPaths !== undefined ? watchPaths : prevScopes?.sharedWatchPaths;
        const nextIgnore = ignorePaths !== undefined ? ignorePaths : prevScopes?.ignorePaths;
        const hasScopesData =
          Boolean(nextShared?.length && Object.values(nextArtboards).some((b) => b.watchPaths?.length)) ||
          Boolean(nextIgnore?.length) ||
          Object.keys(nextArtboards).length > 0;
        const nextScopes: LivingScopes | null = hasScopesData
          ? {
              version: 1,
              ...(nextShared && nextShared.length > 0 ? { sharedWatchPaths: nextShared } : {}),
              ...(nextIgnore && nextIgnore.length > 0 ? { ignorePaths: nextIgnore } : {}),
              artboards: nextArtboards,
            }
          : null;

        // Recording what an artboard now reflects must not narrow what the design watches.
        const projectedWatchPaths =
          isBaselineOnlyUpdate && prevLiving
            ? prevLiving.watchPaths
            : projectLegacyWatchPaths(nextScopes, watchPaths ?? prevLiving?.watchPaths ?? []);
        if (projectedWatchPaths.length === 0) {
          return failure("Living Design requires at least one watchPath (design-level or per-artboard).");
        }

        const allBoardsAtResolved =
          Boolean(resolvedCommit) &&
          read.manifest.artboards.every((b) => {
            const cfg = nextArtboards[b.id];
            const eff = cfg && "reflectedCommit" in cfg ? (cfg.reflectedCommit ?? null) : (prevLiving?.reflectedCommit ?? null);
            return eff === resolvedCommit;
          });

        const reflectedCommit: string | null =
          (markReflected || allBoardsAtResolved) && resolvedCommit ? resolvedCommit : (prevLiving?.reflectedCommit ?? null);
        const living: LivingDesign = {
          watchPaths: projectedWatchPaths,
          ...(sourceRef ? { sourceRef } : prevLiving?.sourceRef ? { sourceRef: prevLiving.sourceRef } : {}),
          reflectedCommit,
        };
        const detectedRepo = await detectGitHubRepo(agent.cwd).catch(() => null);
        const boundNodeId = detectedRepo ? await getBoundRepoNodeId(detectedRepo.repositoryId) : null;
        const updated = await store.setLivingDesign(storage.storageRoot, slug, living, {
          repositoryId: detectedRepo?.repositoryId ?? null,
          repoNodeId: boundNodeId,
          source: "local_tool",
          livingScopes: nextScopes,
          preserveAuthState: isBaselineOnlyUpdate,
          meta: {
            workspaceId: agent.workspaceId,
            workspaceRoot: agent.cwd,
            repositoryId: detectedRepo?.repositoryId ?? null,
          },
          now: now(),
        });
        await noteUse(storage, slug, agent, false);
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
          `Updated Living Design on "${slug}": watching ${projectedWatchPaths.join(", ")} (reflectedCommit=${reflectedCommit ? reflectedCommit.slice(0, 7) : "unknown"}).`,
          { manifest: updated },
        );
      });
    },
  });

  return [
    designCreate,
    designAddVideos,
    designList,
    designRead,
    designResolve,
    designSetTweaks,
    designSync,
    designPublishPr,
    designSetLiving,
  ];
}

/**
 * Least-privilege tools attached exclusively to standalone Living Design screenshot recapture
 * sessions (`design-canvas/living-recapture`). Both tools bind strictly to the calling `agent.id`
 * and `workspaceId` against the host's persisted recapture record—never trusting labels alone and
 * never allowing changes to watchPaths, Living authorization, or unrelated designs.
 */
export function createRecaptureTools(options?: {
  now?: () => number;
  getConfig?: () => DesignCanvasConfig;
  getReadyConfig?: () => Promise<DesignCanvasConfig>;
}): AgentToolDefinition[] {
  const now = options?.now ?? Date.now;
  const getConfig = options?.getConfig ?? (() => DEFAULT_DESIGN_CANVAS_CONFIG);
  const getReadyConfig = options?.getReadyConfig ?? (async () => getConfig());

  /** Finds the run this session was started for. Its design can live in a folder of a worktree that is long gone. */
  async function findBound(agent: ToolAgent, paseo: PaseoApi) {
    const { storage } = await resolveAgentStorage(agent, paseo, getConfig());
    const others = await listExternalStorageEntries(getConfig());
    const roots = new Set([storage.storageRoot, ...others.map((entry) => entry.storageRoot)]);
    for (const storageRoot of roots) {
      const bound = await findBoundRecaptureForAgent({ storageRoot, agentId: agent.id, workspaceId: agent.workspaceId });
      if (bound) return { storageRoot, bound };
    }
    return { storageRoot: storage.storageRoot, bound: null };
  }

  const scopedDesignRead = defineAgentTool({
    name: "design_read",
    title: "Read bound recapture design",
    description:
      "Read the manifest, staging directory, and Living Design impact for the specific design bound to this screenshot recapture session.",
    input: z.object({
      slug: slugSchema.optional().describe("Optional design slug (must match this session's bound design)"),
    }),
    async execute({ slug }, { agent, paseo }) {
      const { bound, ...storage } = await findBound(agent, paseo);
      if (!bound) {
        return failure("This session is not bound to an active Living Design screenshot recapture run.");
      }
      if (slug && slug !== bound.slug) {
        return failure(`This recapture session is bound to "${bound.slug}" and cannot read "${slug}".`);
      }
      const read = await store.readManifest(storage.storageRoot, bound.slug);
      if (!read.manifest) return failure(read.error);
      const impact = await analyzeLivingImpact({
        storageRoot: storage.storageRoot,
        workspaceRoot: agent.cwd,
        workspaceId: agent.workspaceId,
        slug: bound.slug,
        config: getConfig(),
        paseo,
      }).catch(() => null);
      const stagingNote = bound.recapture.stagingDir
        ? `Staging directory (write updated screenshots here only): ${bound.recapture.stagingDir}`
        : "Staging directory: unavailable";
      const boundNote = `Bound recapture targetCommit: ${bound.recapture.targetCommit}\nBound screenshot artboards: ${bound.recapture.artboardIds.join(", ")}`;
      return text(
        `${stagingNote}\n${boundNote}\n\n${MANIFEST_FILE}:\n${JSON.stringify(read.manifest, null, 2)}`,
        {
          slug: bound.slug,
          stagingDir: bound.recapture.stagingDir ?? null,
          targetCommit: bound.recapture.targetCommit,
          artboardIds: bound.recapture.artboardIds,
          manifest: read.manifest,
          livingImpact: impact,
        },
      );
    },
  });

  const designCommitRecapture = defineAgentTool({
    name: "design_commit_recapture",
    title: "Commit recaptured screenshots",
    description:
      "Atomically installs the updated screenshot image(s) from this session's isolated staging directory into the bound design and advances the reflected commit for the recaptured screenshot artboards.",
    input: z.object({
      artboardIds: z
        .array(slugSchema)
        .min(1)
        .max(48)
        .optional()
        .describe("Subset (or all) of this session's bound screenshot artboard IDs to commit; defaults to all bound artboards"),
      unchangedArtboards: z
        .record(slugSchema, z.string().trim().min(1).max(300))
        .optional()
        .describe("Optional map of bound artboard ID -> brief reason when a screen did not visibly change and kept its existing image"),
    }),
    async execute({ artboardIds, unchangedArtboards }, { agent, paseo }) {
      const storage = await findBound(agent, paseo);
      try {
        const res = await commitLivingRecapture({
          storageRoot: storage.storageRoot,
          workspaceRoot: agent.cwd,
          workspaceId: agent.workspaceId,
          agentId: agent.id,
          artboardIds,
          unchangedArtboards,
          config: getConfig(),
          getConfig,
          getReadyConfig,
          paseo,
          now,
        });
        const remaining =
          res.remainingArtboardIds.length > 0
            ? ` Remaining artboards in this run: ${res.remainingArtboardIds.join(", ")}.`
            : " All bound screenshot artboards are now aligned.";
        return text(
          `Committed screenshot recapture for "${res.slug}" (${res.committedArtboardIds.join(", ")}) at ${res.targetCommit.slice(0, 7)}.${remaining}`,
          res,
        );
      } catch (error) {
        return failure(error instanceof Error ? error.message : String(error));
      }
    },
  });

  return [scopedDesignRead, designCommitRecapture];
}

/**
 * Least-privilege tool attached exclusively to background Living Design HTML refresh sessions
 * (`design-canvas/living-refresh`). Binds strictly to the calling `agent.id` and `workspaceId`
 * against the host's active refresh record so the host validates and writes `.candidate-ready.json`
 * atomically instead of relying solely on agent-authored JSON marker files (F21).
 */
export function createRefreshTools(options?: {
  now?: () => number;
  getConfig?: () => DesignCanvasConfig;
  getReadyConfig?: () => Promise<DesignCanvasConfig>;
  paseoHome?: string;
}): AgentToolDefinition[] {
  const now = options?.now ?? Date.now;
  const getConfig = options?.getConfig ?? (() => DEFAULT_DESIGN_CANVAS_CONFIG);
  const paseoHome = options?.paseoHome;

  async function findBound(agent: ToolAgent, paseo: PaseoApi) {
    const { storage } = await resolveAgentStorage(agent, paseo, getConfig());
    const others = await listExternalStorageEntries(getConfig());
    const roots = new Set([storage.storageRoot, ...others.map((entry) => entry.storageRoot)]);
    for (const storageRoot of roots) {
      const bound = await findBoundRefreshForAgent({ storageRoot, agentId: agent.id, workspaceId: agent.workspaceId });
      if (bound) return { storageRoot, bound };
    }
    return { storageRoot: storage.storageRoot, bound: null };
  }

  const designCommitRefresh = defineAgentTool({
    name: "design_commit_refresh",
    title: "Commit refreshed HTML artboards",
    description:
      "Signal that the selected HTML artboard edits inside this refresh session's staging directory are complete so the host validates and records the candidate-ready marker atomically.",
    input: z.object({
      selectedArtboardIds: z
        .array(slugSchema)
        .min(1)
        .max(48)
        .optional()
        .describe("Optional list matching this run's bound selected artboard IDs; defaults to all bound artboards"),
      unchangedArtboards: z
        .record(slugSchema, z.string().trim().min(1).max(300))
        .optional()
        .describe("Optional map of bound artboard ID -> brief reason when a selected HTML artboard needed zero edits after reading the diff"),
    }),
    async execute({ selectedArtboardIds, unchangedArtboards }, { agent, paseo }) {
      const storage = await findBound(agent, paseo);
      if (!storage.bound) {
        return failure("This session is not bound to an active Living Design HTML refresh run.");
      }
      try {
        const res = await commitLivingRefresh({
          storageRoot: storage.storageRoot,
          workspaceId: agent.workspaceId,
          agentId: agent.id,
          selectedArtboardIds,
          unchangedArtboards,
          paseoHome,
          now,
        });
        return text(
          `Recorded refreshed HTML candidate for "${res.slug}" (${res.selectedArtboardIds.join(", ")}) at ${res.targetCommit.slice(0, 7)}.`,
          res,
        );
      } catch (error) {
        return failure(error instanceof Error ? error.message : String(error));
      }
    },
  });

  return [designCommitRefresh];
}
