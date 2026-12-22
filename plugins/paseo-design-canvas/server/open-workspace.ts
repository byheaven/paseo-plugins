import { createHash, randomBytes } from "node:crypto";
import { lstat } from "node:fs/promises";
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

async function bindWorkspace(
  paseo: PaseoApi,
  storage: ResolvedStorage,
  slug: string,
  title: string,
  config: DesignCanvasConfig,
  options: { paseoHome?: string; runner: CommandRunner },
): Promise<{ workspaceId: string; fresh: boolean }> {
  // Read again rather than trusting `storage`: an earlier click may have rebound the folder since.
  const boundId = (await store.readCanvasFileStrict(storage.storageRoot))?.workspaceId ?? storage.workspaceId;
  if (boundId) {
    const state = await probeWorkspaceState(paseo, boundId);
    if (state === "active") {
      if (unfinished.get(boundId) === "details") await recordDetails(paseo, storage.storageRoot, boundId);
      return { workspaceId: boundId, fresh: unfinished.has(boundId) };
    }
    if (state === "unknown") throw new Error("Paseo did not answer while looking up this design's workspace. Try again.");
  }
  const source = await freshWorkspaceSource(paseo, storage, slug, config, options);
  const created = await paseo.workspaces.create({ title, source });
  await store.initCanvas(storage.storageRoot, { workspaceId: created.id, rebind: true });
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
 * A design keeps its storage folder for life. When its workspace has been archived or deleted, a new
 * workspace is created and the folder is rebound to it, so every design that lived there moves along.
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

  // One lookup at a time per folder, so a second click joins the first instead of creating another workspace.
  let binding = inFlight.get(storage.storageRoot);
  if (!binding) {
    binding = bindWorkspace(paseo, storage, slug, title, config, {
      paseoHome: options?.paseoHome,
      runner: options?.runner ?? defaultCommandRunner,
    }).finally(() => inFlight.delete(storage.storageRoot));
    inFlight.set(storage.storageRoot, binding);
  }
  const { workspaceId, fresh } = await binding;

  if (!fresh) {
    const agents = await store.readDesignAgents(storage.storageRoot).catch(() => null);
    const recorded = agents?.[slug]?.agentId;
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
