import { createHash, randomBytes } from "node:crypto";
import { lstat } from "node:fs/promises";
import { type CanvasFile, normalizeAgentRecord } from "../shared/design";
import type { DesignCanvasConfig } from "../shared/settings";
import { type CommandRunner, defaultCommandRunner } from "./github-guard";
import { buildProjectRegistry, resolveOrphanProject } from "./home-index";
import { listExternalStorageEntries, type ResolvedStorage } from "./paths";
import * as store from "./store";
import {
  createDesignAgent,
  directoryMatchesStorageKey,
  findWorkspaceChat,
  type PaseoApi,
  probeWorkspaceState,
  verifyWorkspaceAgent,
  workspaceInfo,
} from "./workspace";

type WorkspaceSource = NonNullable<Parameters<PaseoApi["workspaces"]["create"]>[0]>["source"];

export interface OpenedDesignWorkspace {
  workspaceId: string;
  agentId: string | null;
  /** True when the design's previous workspace was gone and a new one was created for it. */
  fresh: boolean;
  /** Set when the workspace opened but its chat could not be started. */
  agentError: string | null;
}

const inFlight = new Map<string, Promise<{ workspaceId: string; fresh: boolean }>>();
/** Workspaces created here that still miss something, so the next click finishes them instead of making more. */
const unfinished = new Map<string, "details" | "chat">();

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function isRealDirectory(directory: string): Promise<boolean> {
  const info = await lstat(directory).catch(() => null);
  return Boolean(info && !info.isSymbolicLink() && info.isDirectory());
}

function worktreeName(slug: string): string {
  return `design-${slug.slice(0, 40).replace(/-+$/, "")}-${randomBytes(3).toString("hex")}`;
}

/**
 * Where a design whose workspace is gone should live next: its own directory while that still exists,
 * else a new worktree of its project, else the project's folder, else a folder Paseo manages.
 */
async function freshWorkspaceSource(
  paseo: PaseoApi,
  storage: ResolvedStorage,
  slug: string,
  config: DesignCanvasConfig,
  options: { paseoHome?: string; runner: CommandRunner },
): Promise<WorkspaceSource> {
  const { workspaceRoot, storageKey } = storage;
  // The recorded directory is only trusted when it hashes to this storage's own key.
  if (
    workspaceRoot &&
    storageKey &&
    (await directoryMatchesStorageKey(workspaceRoot, storageKey)) &&
    (await isRealDirectory(workspaceRoot))
  ) {
    return { kind: "directory", path: workspaceRoot };
  }

  const entry = (await listExternalStorageEntries(config, options.paseoHome)).find((e) => e.key === storageKey);
  const registry = await buildProjectRegistry(paseo, { runner: options.runner });
  const project = entry ? await resolveOrphanProject(registry, entry, options.runner) : null;
  const root = project?.rootPath;
  if (!root || !(await isRealDirectory(root))) return { kind: "managed_directory" };

  const projectId = project.projectId ? { projectId: project.projectId } : {};
  const head = await options.runner.run("git", ["-C", root, "rev-parse", "--verify", "--quiet", "HEAD"]);
  if (head.exitCode !== 0) return { kind: "directory", path: root, ...projectId };
  const name = worktreeName(slug);
  return { kind: "worktree", cwd: root, ...projectId, action: "branch-off", branchName: name, worktreeSlug: name };
}

/** The workspaces a design can open in, the one that used it last first. */
function workspacesOfDesign(canvas: CanvasFile | null, storage: ResolvedStorage, slug: string): string[] {
  const users = Object.entries(canvas?.workspaces ?? {})
    .flatMap(([id, use]) => (use.designs[slug] ? [{ id, at: use.designs[slug].lastAt }] : []))
    .sort((a, b) => b.at - a.at)
    .map(({ id }) => id);
  const recorded = [normalizeAgentRecord(canvas?.agents?.[slug])?.workspaceId, canvas?.workspaceId ?? storage.workspaceId];
  return [...new Set([...users, ...recorded.filter((id): id is string => Boolean(id))])];
}

async function bindWorkspace(
  paseo: PaseoApi,
  storage: ResolvedStorage,
  slug: string,
  title: string,
  config: DesignCanvasConfig,
  options: { paseoHome?: string; runner: CommandRunner },
): Promise<{ workspaceId: string; fresh: boolean }> {
  // Read again rather than trusting `storage`: an earlier click may have rebound the design since.
  const canvas = await store.readCanvasFileStrict(storage.storageRoot);
  let unanswered = false;
  for (const boundId of workspacesOfDesign(canvas, storage, slug)) {
    const state = await probeWorkspaceState(paseo, boundId);
    if (state === "active") {
      if (unfinished.get(boundId) === "details") await recordDetails(paseo, storage.storageRoot, boundId);
      return { workspaceId: boundId, fresh: unfinished.has(boundId) };
    }
    unanswered ||= state === "unknown";
  }
  if (unanswered) throw new Error("Paseo did not answer while looking up this design's workspace. Try again.");
  const ownDirectory = canvas?.scope === "project" ? null : storage.workspaceRoot;
  const source = await freshWorkspaceSource(paseo, { ...storage, workspaceRoot: ownDirectory }, slug, config, options);
  const created = await paseo.workspaces.create({ title, source });
  // A project's folder stays with the project; one that belonged to the old workspace moves to the new one.
  if (!storage.shared) await store.initCanvas(storage.storageRoot, { workspaceId: created.id, rebind: true });
  await store.recordDesignUse(storage.storageRoot, slug, { workspaceId: created.id, at: Date.now() });
  unfinished.set(created.id, "details");
  await recordDetails(paseo, storage.storageRoot, created.id);
  return { workspaceId: created.id, fresh: true };
}

async function recordDetails(paseo: PaseoApi, storageRoot: string, workspaceId: string): Promise<void> {
  const meta = await workspaceInfo(paseo, workspaceId);
  await store.initCanvas(storageRoot, {
    workspaceId: meta.id,
    workspaceRoot: meta.directory,
    projectId: meta.projectId,
    project: meta.project,
    projectRootPath: meta.projectRootPath,
    workspaceName: meta.name,
  });
  unfinished.set(workspaceId, "chat");
}

/**
 * Returns the workspace a design opens in, together with a chat that belongs to it.
 *
 * A design keeps its storage folder for life and opens in the workspace that used it last. When all of them
 * have been archived or deleted a new one is created. A folder that belonged to one workspace is rebound to
 * the new one, so every design that lived there moves along.
 */
export async function openDesignWorkspace(
  paseo: PaseoApi,
  storage: ResolvedStorage,
  slug: string,
  config: DesignCanvasConfig,
  options?: { paseoHome?: string; runner?: CommandRunner },
): Promise<OpenedDesignWorkspace> {
  const read = await store.readManifest(storage.storageRoot, slug);
  if (!read.manifest) throw new Error(read.error);
  const title = read.manifest.title.trim() || slug;

  // One lookup at a time, so a second click joins the first instead of creating another workspace. Designs in
  // a workspace's own folder move together and share it; those in a project's folder open separately.
  const lookup = storage.shared ? `${storage.storageRoot}:${slug}` : storage.storageRoot;
  let binding = inFlight.get(lookup);
  if (!binding) {
    binding = bindWorkspace(paseo, storage, slug, title, config, {
      paseoHome: options?.paseoHome,
      runner: options?.runner ?? defaultCommandRunner,
    }).finally(() => inFlight.delete(lookup));
    inFlight.set(lookup, binding);
  }
  const { workspaceId, fresh } = await binding;

  if (!fresh) {
    const canvas = await store.readCanvasFileStrict(storage.storageRoot).catch(() => null);
    const recorded =
      canvas?.workspaces?.[workspaceId]?.designs[slug]?.agentId ?? normalizeAgentRecord(canvas?.agents?.[slug])?.agentId;
    const live = recorded ? (await verifyWorkspaceAgent(paseo, workspaceId, recorded)).valid : false;
    const agentId = live ? recorded! : await findWorkspaceChat(paseo, workspaceId).catch(() => null);
    return { workspaceId, agentId, fresh, agentError: null };
  }

  try {
    const agent = await createDesignAgent(paseo, { ...storage, readOnly: false, workspaceId }, slug, {
      operationId: `open-${createHash("sha1").update(`${workspaceId}:${slug}`).digest("hex").slice(0, 24)}`,
    });
    unfinished.delete(workspaceId);
    return { workspaceId, agentId: agent.agentId, fresh, agentError: null };
  } catch (error) {
    return { workspaceId, agentId: null, fresh, agentError: describe(error) };
  }
}
