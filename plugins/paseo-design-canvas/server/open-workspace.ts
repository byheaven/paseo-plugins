import { lstat } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { type CanvasFile, normalizeAgentRecord } from "../shared/design";
import type { DesignCanvasConfig } from "../shared/settings";
import { type CommandRunner, defaultCommandRunner } from "./github-guard";
import { buildProjectRegistry, resolveOrphanProject } from "./home-index";
import { probeAgentMessageAccepted } from "./living-agent";
import { listExternalStorageEntries, type ResolvedStorage } from "./paths";
import * as store from "./store";
import {
  createDesignAgent,
  directoryMatchesStorageKey,
  findWorkspaceChat,
  listLaunchModels,
  listWorkspaceAgents,
  listWorkspaces,
  type PaseoApi,
  probeWorkspace,
  verifyWorkspaceAgent,
  workspaceInfo,
} from "./workspace";

type WorkspaceSource = NonNullable<Parameters<PaseoApi["workspaces"]["create"]>[0]>["source"];

export interface DesignPlace {
  /** The workspace a design is being worked on in, or null when nobody has started one. */
  workspaceId: string | null;
  agentId: string | null;
  /** False when that chat merely is in the same workspace and may be about something else. */
  isOwnChat: boolean;
}

interface DesignDirectory {
  path: string;
  projectId: string | null;
  /** The directory the design's own workspace had, rather than the project it belongs to. */
  own: boolean;
}

interface HostOptions {
  paseoHome?: string;
  runner?: CommandRunner;
}

async function isRealDirectory(directory: string): Promise<boolean> {
  const info = await lstat(directory).catch(() => null);
  return Boolean(info && !info.isSymbolicLink() && info.isDirectory());
}

async function findDesignDirectory(
  paseo: PaseoApi,
  storageKey: string,
  config: DesignCanvasConfig,
  options: HostOptions = {},
): Promise<DesignDirectory | null> {
  const runner = options.runner ?? defaultCommandRunner;
  const entry = (await listExternalStorageEntries(config, options.paseoHome)).find((item) => item.key === storageKey);
  if (!entry) return null;
  // A recorded directory is only trusted when it hashes to this folder's own key.
  const trusted = async (directory: string | null) =>
    directory && (await directoryMatchesStorageKey(directory, storageKey)) && (await isRealDirectory(directory))
      ? directory
      : null;
  const root = await trusted(entry.projectRootPath);
  if (root) return { path: root, projectId: entry.projectId, own: false };
  const own = await trusted(entry.workspaceRoot);
  if (own) return { path: own, projectId: entry.projectId, own: true };
  // "No such project" would put the design's chat in an unrelated folder, so a failed lookup must not look like it.
  const project = await resolveOrphanProject(await buildProjectRegistry(paseo, { runner, strict: true }), entry, runner);
  if (!project?.rootPath || !(await isRealDirectory(project.rootPath))) return null;
  return { path: project.rootPath, projectId: project.projectId, own: false };
}

const DIRECTORY_TTL_MS = 60_000;
const directories = new Map<string, { at: number; found: Promise<DesignDirectory | null> }>();

/**
 * Lets a design that no workspace has open be worked on from its project's directory, so opening one does
 * not have to create a workspace. Without a project on this host the directory stays null.
 */
export async function withProjectDirectory<Storage extends ResolvedStorage>(
  paseo: PaseoApi,
  storage: Storage,
  config: DesignCanvasConfig,
): Promise<Storage> {
  if (storage.workspaceRoot || !storage.storageKey) return storage;
  const known = directories.get(storage.storageRoot);
  let found = known && Date.now() - known.at < DIRECTORY_TTL_MS ? known.found : null;
  if (!found) {
    found = findDesignDirectory(paseo, storage.storageKey, config);
    directories.set(storage.storageRoot, { at: Date.now(), found });
    found.then(
      (directory) => directory || directories.delete(storage.storageRoot),
      () => directories.delete(storage.storageRoot),
    );
  }
  return { ...storage, workspaceRoot: (await found.catch(() => null))?.path ?? null };
}

/**
 * The workspaces a design was worked on in, the latest first. The workspace its folder belongs to only counts
 * when nothing is known about the design itself: other designs of the project share that folder.
 */
function workspacesOfDesign(canvas: CanvasFile | null, slug: string): string[] {
  const users = Object.entries(canvas?.workspaces ?? {})
    .flatMap(([id, use]) => (use.designs[slug] ? [{ id, at: use.designs[slug].lastAt }] : []))
    .sort((a, b) => b.at - a.at)
    .map(({ id }) => id);
  const recorded = normalizeAgentRecord(canvas?.agents?.[slug])?.workspaceId;
  if (recorded) users.push(recorded);
  if (users.length === 0 && canvas?.workspaceId) users.push(canvas.workspaceId);
  return [...new Set(users)];
}

/** Finds the workspace and chat a design is being worked on in. Opening a design never creates either. */
export async function findDesignPlace(paseo: PaseoApi, storage: ResolvedStorage, slug: string): Promise<DesignPlace> {
  const read = await store.readManifest(storage.storageRoot, slug);
  if (!read.manifest) throw new Error(read.error);
  const canvas = await store.readCanvasFileStrict(storage.storageRoot);
  const candidates = workspacesOfDesign(canvas, slug);
  const lookupError = "Paseo did not answer while looking up this design's workspace. Try again.";
  let workspaceId: string | undefined;
  if (candidates.length === 1) {
    const { state, background } = await probeWorkspace(paseo, candidates[0]!);
    if (state === "unknown") throw new Error(lookupError);
    if (state === "active" && !background) workspaceId = candidates[0];
  } else if (candidates.length > 1) {
    // A partial directory must never make us start a second workspace for the same design.
    const workspaces = await listWorkspaces(paseo, { requireComplete: true }).catch((cause) => {
      throw new Error(lookupError, { cause });
    });
    const active = new Set(workspaces.map((ws) => ws.id));
    workspaceId = candidates.find((id) => active.has(id));
  }
  if (workspaceId) {
    const recorded =
      canvas?.workspaces?.[workspaceId]?.designs[slug]?.agentId ?? normalizeAgentRecord(canvas?.agents?.[slug])?.agentId;
    const live = recorded ? (await verifyWorkspaceAgent(paseo, workspaceId, recorded)).valid : false;
    const agentId = live ? recorded! : await findWorkspaceChat(paseo, workspaceId).catch(() => null);
    return { workspaceId, agentId, isOwnChat: live };
  }
  return { workspaceId: null, agentId: null, isOwnChat: false };
}

function worktreeName(slug: string): string {
  return `design-${slug.slice(0, 40).replace(/-+$/, "")}-${randomBytes(3).toString("hex")}`;
}

/**
 * Where work on a design starts: the directory its workspace had while that still exists, else a new worktree
 * of its project, else the project's folder, else a folder Paseo manages.
 */
async function newWorkspaceSource(
  paseo: PaseoApi,
  storage: ResolvedStorage,
  slug: string,
  config: DesignCanvasConfig,
  options: HostOptions,
): Promise<WorkspaceSource> {
  const directory = storage.storageKey ? await findDesignDirectory(paseo, storage.storageKey, config, options) : null;
  if (!directory) return { kind: "managed_directory" };
  const { path: root, projectId } = directory;
  if (directory.own) return { kind: "directory", path: root };
  const project = projectId ? { projectId } : {};
  const runner = options.runner ?? defaultCommandRunner;
  const head = await runner.run("git", ["-C", root, "rev-parse", "--verify", "--quiet", "HEAD"]);
  if (head.exitCode !== 0) return { kind: "directory", path: root, ...project };
  const name = worktreeName(slug);
  return { kind: "worktree", cwd: root, ...project, action: "branch-off", branchName: name, worktreeSlug: name };
}

export interface StartChatInput {
  slug: string;
  prompt: string;
  /** Names the message, so sending it again, even from another window, never starts a second chat. */
  messageId: string;
  provider?: string;
  modeId?: string;
  thinkingOptionId?: string;
}

interface StartedChat {
  workspaceId: string;
  agentId: string;
}

const starting = new Map<string, Promise<StartedChat>>();
/** Chats whose first message may or may not have arrived; trying again sends to them instead of starting over. */
const unconfirmed = new Map<string, StartedChat>();
/** Chats that did start, kept a while for a request that is repeated because its answer was lost on the way. */
const delivered = new Map<string, StartedChat>();
const DELIVERED_TTL_MS = 10 * 60_000;
/** The last start of each design. The next one waits for it and then finds the workspace it made. */
const lastStart = new Map<string, Promise<unknown>>();

async function deliver(
  paseo: PaseoApi,
  chat: StartedChat,
  input: StartChatInput,
  isNew: boolean,
): Promise<"sent" | "refused" | "unknown"> {
  const agent = paseo.agents.ref(chat.agentId);
  try {
    await agent.send(input.prompt, { activeTurnBehavior: "queue", messageId: input.messageId });
    return "sent";
  } catch (error) {
    const { outcome } = await probeAgentMessageAccepted(paseo, chat.agentId, [input.messageId], {
      busyWithOthers: !isNew,
    }).catch(() => ({ outcome: "unknown" as const }));
    if (outcome === "accepted") return "sent";
    console.warn("[design-canvas] The first message of a design chat was not confirmed:", error);
    return outcome === "not_accepted" ? "refused" : "unknown";
  }
}

/** Takes back a workspace whose chat never started, unless someone began working in it meanwhile. */
async function removeUnused(paseo: PaseoApi, workspace: { id: string; isWorktree: boolean }, agentId: string | null): Promise<void> {
  try {
    const agents = await listWorkspaceAgents(paseo, workspace.id);
    if (agents.some(({ id }) => id !== agentId)) return;
    // Only a worktree made a moment ago is certain to hold nothing worth a warning.
    const { warnings } = await paseo.workspaces.ref(workspace.id).archive({ force: workspace.isWorktree });
    if (warnings?.length) console.warn("[design-canvas] Kept a workspace that is still in use:", warnings);
  } catch (error) {
    console.warn("[design-canvas] Could not remove an unused workspace:", error);
  }
}

async function createChat(
  paseo: PaseoApi,
  storage: ResolvedStorage,
  config: DesignCanvasConfig,
  input: StartChatInput,
  options: HostOptions,
): Promise<StartedChat> {
  const { slug } = input;
  const place = await findDesignPlace(paseo, storage, slug);
  // Settled before anything is created, so a host without a usable model leaves no empty workspace behind.
  const provider = input.provider ?? (place.workspaceId ? undefined : (await listLaunchModels(paseo, null)).inherited?.value);
  if (!provider && !place.workspaceId) {
    throw new Error("No available AI model is configured on this host to start a new design session.");
  }
  let created: { id: string; isWorktree: boolean } | null = null;
  let agentId: string | null = null;
  try {
    let workspaceId = place.workspaceId;
    if (!workspaceId) {
      const title = (await store.readManifest(storage.storageRoot, slug)).manifest?.title.trim() || slug;
      const source = await newWorkspaceSource(paseo, storage, slug, config, options);
      const workspace = await paseo.workspaces.create({ title, source });
      created = { id: workspace.id, isWorktree: source?.kind === "worktree" };
      workspaceId = workspace.id;
    }
    // Without a model of its own the message joins the design's chat; another chat in the workspace is not asked.
    const ongoing = input.provider || !place.isOwnChat ? null : place.agentId;
    agentId =
      ongoing ??
      (
        await createDesignAgent(paseo, { ...storage, readOnly: false, workspaceId }, slug, {
          // The host ties a key to the workspace it was first used in, and trying again makes a new workspace.
          operationId: created ? `start-${workspaceId}` : input.messageId,
          provider,
          modeId: input.modeId,
          thinkingOptionId: input.thinkingOptionId,
        })
      ).agentId;
    const chat = { workspaceId, agentId };
    if (created) await bindFolder(paseo, storage, slug, chat);
    const outcome = await deliver(paseo, chat, input, !ongoing);
    if (outcome === "sent") return chat;
    if (outcome === "unknown") {
      unconfirmed.set(messageKey(storage, input), chat);
      created = null;
    }
    throw new Error("The message could not be delivered. Try again.");
  } catch (error) {
    if (created) await removeUnused(paseo, created, agentId);
    throw error;
  }
}

/** A project's folder stays with the project; one that belonged to a workspace moves on to the new one. */
async function bindFolder(paseo: PaseoApi, storage: ResolvedStorage, slug: string, chat: StartedChat): Promise<void> {
  const meta = await workspaceInfo(paseo, chat.workspaceId);
  await store.initCanvas(storage.storageRoot, {
    workspaceId: meta.id,
    workspaceRoot: meta.directory,
    projectId: meta.projectId,
    project: meta.project,
    projectRootPath: meta.projectRootPath,
    workspaceName: meta.name,
    rebind: !storage.shared,
  });
  await store.recordDesignUse(storage.storageRoot, slug, { ...chat, at: Date.now() });
}

function designKey(storage: ResolvedStorage, slug: string): string {
  return `${storage.storageRoot}\n${slug}`;
}

function messageKey(storage: ResolvedStorage, input: StartChatInput): string {
  return `${designKey(storage, input.slug)}\n${input.messageId}`;
}

/**
 * Starts the conversation about a design with the user's first message. Only now does the design get a
 * workspace, unless it has one already; when the chat cannot start, that new workspace is taken away again.
 */
export function startDesignChat(
  paseo: PaseoApi,
  storage: ResolvedStorage,
  config: DesignCanvasConfig,
  input: StartChatInput,
  options: HostOptions = {},
): Promise<StartedChat> {
  const key = messageKey(storage, input);
  const running = starting.get(key);
  if (running) return running;
  const run = async () => {
    const done = delivered.get(key);
    if (done && (await findDesignPlace(paseo, storage, input.slug)).workspaceId === done.workspaceId) return done;
    const pending = unconfirmed.get(key);
    if (pending) {
      const outcome = await deliver(paseo, pending, input, false);
      if (outcome === "unknown") throw new Error("The message could not be delivered. Try again.");
      unconfirmed.delete(key);
      if (outcome === "sent") return pending;
    }
    return createChat(paseo, storage, config, input, options);
  };
  const design = designKey(storage, input.slug);
  const started = (lastStart.get(design) ?? Promise.resolve()).catch(() => {}).then(run);
  lastStart.set(design, started);
  starting.set(key, started);
  const settle = () => {
    starting.delete(key);
    if (lastStart.get(design) === started) lastStart.delete(design);
  };
  started.then((chat) => {
    settle();
    delivered.set(key, chat);
    setTimeout(() => delivered.delete(key), DELIVERED_TTL_MS).unref?.();
  }, settle);
  return started;
}

const SYNC_WORKSPACE_KEY = "design-canvas.sync";
const findingSync = new Map<string, Promise<string>>();
const syncsRunning = new Map<string, number>();
let retiring: Promise<void> = Promise.resolve();

/** One hidden workspace per project directory, shared by syncs that run at the same time. */
function syncWorkspaceFor(paseo: PaseoApi, directory: string): Promise<string> {
  const looking = findingSync.get(directory);
  if (looking) return looking;
  const find = async () => {
    await retiring;
    const { entries } = await paseo.workspaces.list({ filter: { includeBackground: true }, page: { limit: 200 } });
    const known = entries.find(
      (ws) => ws.background && !ws.archivingAt && ws.metadata?.[SYNC_WORKSPACE_KEY] === directory,
    );
    if (known) return known.id;
    const created = await paseo.workspaces.create({
      title: "Design Canvas sync",
      source: { kind: "directory", path: directory },
      background: true,
      metadata: { [SYNC_WORKSPACE_KEY]: directory },
    });
    return created.id;
  };
  const found = find().finally(() => findingSync.delete(directory));
  findingSync.set(directory, found);
  return found;
}

/**
 * Takes the hidden workspace away. Paseo leaves a project whose only workspace is hidden out of the sidebar, so
 * one that stayed would make the project disappear there. While a helper still works in it Paseo refuses, and
 * the end of that helper's turn tries again.
 */
function retireSyncWorkspace(paseo: PaseoApi, workspaceId: string, directory: string): Promise<void> {
  retiring = retiring
    .then(async () => {
      if (syncsRunning.has(workspaceId) || findingSync.has(directory)) return;
      await paseo.workspaces.ref(workspaceId).archive();
    })
    .catch((error: unknown) => console.warn("[design-canvas] Could not remove the hidden sync workspace:", error));
  return retiring;
}

/** Catches a design up with its code when no workspace has it open, without anything showing in the sidebar. */
export async function withSyncWorkspace<Result>(
  paseo: PaseoApi,
  directory: string,
  run: (workspaceId: string) => Promise<Result>,
): Promise<Result> {
  const workspaceId = await syncWorkspaceFor(paseo, directory);
  syncsRunning.set(workspaceId, (syncsRunning.get(workspaceId) ?? 0) + 1);
  try {
    return await run(workspaceId);
  } finally {
    const others = syncsRunning.get(workspaceId)! - 1;
    if (others > 0) syncsRunning.set(workspaceId, others);
    else syncsRunning.delete(workspaceId);
    await retireSyncWorkspace(paseo, workspaceId, directory);
  }
}

/** Helpers outlive the sync that started them, so its workspace can only go after their last turn. */
export async function noteHelperTurnEnded(
  paseo: PaseoApi,
  agent: { workspaceId: string | null; background: boolean },
): Promise<void> {
  if (!agent.background || !agent.workspaceId) return;
  const workspace = await paseo.workspaces.ref(agent.workspaceId).refresh();
  const directory = workspace?.background ? workspace.metadata?.[SYNC_WORKSPACE_KEY] : null;
  if (typeof directory === "string") await retireSyncWorkspace(paseo, agent.workspaceId, directory);
}
