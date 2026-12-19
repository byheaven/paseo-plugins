import path from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { AgentRecordObject } from "../shared/design";
import {
  addComment,
  createDesignAgent as createDesignAgentRpc,
  deleteComment,
  deleteDesign,
  editText,
  exportAllPngs,
  exportArtboardPng,
  exportDesign,
  getCover,
  getCoverImage,
  getDesign,
  getDesignVersion,
  type HomeProject,
  importDesign,
  initCanvas,
  inspectDesignAgent as inspectDesignAgentRpc,
  listDesigns,
  listHome,
  listWorkspaceAgents as listWorkspaceAgentsRpc,
  markCommentsSent,
  moveArtboard,
  moveElement,
  rememberDesignAgentRpc,
  removeInsertedImage,
  renameDesign,
  restoreDesignAgent as restoreDesignAgentRpc,
  saveTweaks,
  updateComment,
  uploadAsset,
  usesCanvas,
} from "../shared/rpc";
import { DEFAULT_DESIGN_CANVAS_CONFIG, type DesignCanvasConfig } from "../shared/settings";
import { listExternalStorageEntries, type ResolvedStorage, resolveStorageLocation } from "./paths";
import * as store from "./store";
import {
  createDesignAgent,
  inspectDesignAgent,
  listWorkspaceAgents,
  listWorkspaces,
  resolveRpcStorage,
  restoreDesignAgent,
  workspaceInfo,
} from "./workspace";

function assertWritable(storage: ResolvedStorage): void {
  if (storage.readOnly) {
    throw new store.ReadOnlyCanvasError(
      "This design belongs to an archived or removed workspace and is currently open read-only. Rebind or start a session to edit it.",
    );
  }
}

export function registerHandlers(
  server: PluginServerContext,
  options?: {
    now?: () => number;
    getConfig?: () => DesignCanvasConfig;
  },
): void {
  const now = options?.now ?? Date.now;
  const getConfig = options?.getConfig ?? (() => DEFAULT_DESIGN_CANVAS_CONFIG);

  server.handle(listDesigns, async (input, { paseo }) => {
    const storage = await resolveRpcStorage(paseo, input, getConfig());
    const [initialized, slugs, version] = await Promise.all([
      store.isInitialized(storage.storageRoot),
      store.listSlugs(storage.storageRoot),
      store.listVersion(storage.storageRoot),
    ]);
    const designs = await Promise.all(slugs.map((slug) => store.summarize(storage.storageRoot, slug)));
    if (initialized && !storage.readOnly && !input.storageKey) {
      await store.refreshGuide(storage.storageRoot).catch(() => {});
    }
    return {
      initialized,
      storagePath: storage.storageRoot,
      readOnly: storage.readOnly,
      designs,
      version,
    };
  });

  server.handle(getDesign, async (input, { paseo }) => {
    const storage = await resolveRpcStorage(paseo, input, getConfig());
    return store.viewDesign(storage.storageRoot, input.slug, { readOnly: storage.readOnly });
  });

  server.handle(getDesignVersion, async (input, { paseo }) => {
    const storage = await resolveRpcStorage(paseo, input, getConfig());
    return { version: await store.designVersion(storage.storageRoot, input.slug) };
  });

  server.handle(addComment, async (input, { paseo }) => {
    const storage = await resolveRpcStorage(paseo, input, getConfig());
    assertWritable(storage);
    return { comment: await store.addComment(storage.storageRoot, input.slug, input.body, input.anchor, now()) };
  });

  server.handle(updateComment, async (input, { paseo }) => {
    const storage = await resolveRpcStorage(paseo, input, getConfig());
    assertWritable(storage);
    return {
      comment: await store.editComment(
        storage.storageRoot,
        input.slug,
        input.id,
        { body: input.body, status: input.status },
        now(),
      ),
    };
  });

  server.handle(deleteComment, async (input, { paseo }) => {
    const storage = await resolveRpcStorage(paseo, input, getConfig());
    assertWritable(storage);
    await store.deleteComment(storage.storageRoot, input.slug, input.id);
    return {};
  });

  server.handle(markCommentsSent, async (input, { paseo }) => {
    const storage = await resolveRpcStorage(paseo, input, getConfig());
    assertWritable(storage);
    return store.markSent(storage.storageRoot, input.slug, input.ids, now(), input.expectedBodies);
  });

  server.handle(moveElement, async (input, { paseo }) => {
    const storage = await resolveRpcStorage(paseo, input, getConfig());
    assertWritable(storage);
    return store.moveElement(storage.storageRoot, input.slug, input.artboardId, input.dcId, input.style, input.expected);
  });

  server.handle(moveArtboard, async (input, { paseo }) => {
    const storage = await resolveRpcStorage(paseo, input, getConfig());
    assertWritable(storage);
    await store.moveArtboard(storage.storageRoot, input.slug, input.artboardId, input.position);
    return {};
  });

  server.handle(renameDesign, async (input, { paseo }) => {
    const storage = await resolveRpcStorage(paseo, input, getConfig());
    assertWritable(storage);
    return store.renameDesign(storage.storageRoot, input.slug, input.title);
  });

  server.handle(deleteDesign, async (input, { paseo }) => {
    const storage = await resolveRpcStorage(paseo, input, getConfig());
    assertWritable(storage);
    return store.trashDesign(storage.storageRoot, input.slug, now());
  });

  server.handle(exportDesign, async (input, { paseo }) => {
    const storage = await resolveRpcStorage(paseo, input, getConfig());
    const { fileName, zip } = await store.exportDesign(storage.storageRoot, input.slug);
    return { fileName, base64: zip.toString("base64") };
  });

  server.handle(exportArtboardPng, async (input, { paseo }) => {
    const config = getConfig();
    const storage = await resolveRpcStorage(paseo, input, config);
    const result = await store.exportArtboardPng(storage.storageRoot, input.slug, input.artboardId, {
      height: input.height,
      scale: input.scale ?? config.pngScale,
    });
    return {
      fileName: result.fileName,
      base64: result.png.toString("base64"),
      width: result.width,
      height: result.height,
      scale: result.scale,
    };
  });

  server.handle(exportAllPngs, async (input, { paseo }) => {
    const config = getConfig();
    const storage = await resolveRpcStorage(paseo, input, config);
    const result = await store.exportAllPngs(storage.storageRoot, input.slug, {
      heights: input.heights,
      scale: input.scale ?? config.pngScale,
    });
    return {
      fileName: result.fileName,
      base64: result.zip.toString("base64"),
      count: result.count,
    };
  });

  server.handle(uploadAsset, async (input, { paseo }) => {
    const storage = await resolveRpcStorage(paseo, input, getConfig());
    assertWritable(storage);
    return store.uploadAsset(storage.storageRoot, input.slug, {
      fileName: input.fileName,
      mimeType: input.mimeType,
      data: Buffer.from(input.base64, "base64"),
      artboardId: input.artboardId,
      mode: input.mode,
      targetDcId: input.targetDcId,
      position: input.position,
      expected: input.expected,
    });
  });

  server.handle(removeInsertedImage, async (input, { paseo }) => {
    const storage = await resolveRpcStorage(paseo, input, getConfig());
    assertWritable(storage);
    return store.removeInsertedImage(storage.storageRoot, input.slug, input.artboardId, input.dcId, input.expected);
  });

  server.handle(importDesign, async ({ workspaceId, base64 }, { paseo }) => {
    const config = getConfig();
    const meta = await workspaceInfo(paseo, workspaceId);
    const storage = await resolveStorageLocation({ workspaceRoot: meta.directory, workspaceId: meta.id, config });
    return store.importDesign(storage.storageRoot, Buffer.from(base64, "base64"), {
      workspaceId: meta.id,
      workspaceRoot: meta.directory,
      project: meta.project,
      workspaceName: meta.name,
    });
  });

  server.handle(editText, async (input, { paseo }) => {
    const storage = await resolveRpcStorage(paseo, input, getConfig());
    assertWritable(storage);
    return store.editText(
      storage.storageRoot,
      input.slug,
      input.artboardId,
      input.target,
      input.before,
      input.after,
      input.expected,
    );
  });

  server.handle(saveTweaks, async (input, { paseo }) => {
    const storage = await resolveRpcStorage(paseo, input, getConfig());
    assertWritable(storage);
    return store.saveTweaks(storage.storageRoot, input.slug, input.values);
  });

  server.handle(listHome, async (_input, { paseo }) => {
    const config = getConfig();
    const [workspaces, agentsList, externalEntries] = await Promise.all([
      listWorkspaces(paseo),
      paseo.agents
        .list({ sort: [{ key: "updated_at", direction: "desc" }], page: { limit: 400 } })
        .then((res) => res.entries.map((entry) => entry.agent))
        .catch(() => []),
      listExternalStorageEntries(config).catch(() => []),
    ]);

    const liveAgents = new Map(
      agentsList
        .filter((agent) => !agent.archivedAt && !agent.internal)
        .map((agent) => [agent.id, agent]),
    );

    const coveredStorageRoots = new Set<string>();
    const projects: HomeProject[] = [];

    for (const workspace of workspaces) {
      const storage = await resolveStorageLocation({
        workspaceRoot: workspace.directory,
        workspaceId: workspace.id,
        config,
      });
      coveredStorageRoots.add(path.resolve(storage.storageRoot));

      const initialized = await store.isInitialized(storage.storageRoot).catch(() => false);
      const [slugs, agents]: [string[], Record<string, AgentRecordObject>] = initialized
        ? await Promise.all([
            store.listSlugs(storage.storageRoot),
            store.readDesignAgents(storage.storageRoot).catch(() => ({} as Record<string, AgentRecordObject>)),
          ])
        : [[], {}];

      const designs = await Promise.all(
        slugs.map(async (slug) => {
          const rec = agents[slug] ?? null;
          const live = rec ? liveAgents.get(rec.agentId) : undefined;
          const [summary, updatedAt, coverVersion] = await Promise.all([
            store.summarize(storage.storageRoot, slug),
            store.designUpdatedAt(storage.storageRoot, slug),
            store.designVersion(storage.storageRoot, slug).catch(() => undefined),
          ]);
          return {
            ...summary,
            updatedAt,
            coverVersion,
            agentId: rec?.agentId ?? null,
            agentTitle: live?.title ?? rec?.title ?? null,
            agentProvider: live?.provider ?? rec?.provider ?? null,
            agentArchived: Boolean(rec && !live),
          };
        }),
      );

      projects.push({
        workspaceId: workspace.id,
        storageKey: storage.storageKey,
        directory: workspace.directory,
        storagePath: storage.storageRoot,
        project: workspace.project,
        workspace: workspace.name,
        orphaned: false,
        designs,
      });
    }

    // Surface archived/orphaned external canvases so historical designs remain browsable & restorable.
    for (const entry of externalEntries) {
      if (coveredStorageRoots.has(path.resolve(entry.storageRoot))) continue;
      const slugs = await store.listSlugs(entry.storageRoot).catch(() => []);
      if (slugs.length === 0) continue;
      const agents = await store.readDesignAgents(entry.storageRoot).catch(() => ({} as Record<string, AgentRecordObject>));
      const designs = await Promise.all(
        slugs.map(async (slug) => {
          const rec = agents[slug] ?? null;
          const live = rec ? liveAgents.get(rec.agentId) : undefined;
          const [summary, updatedAt, coverVersion] = await Promise.all([
            store.summarize(entry.storageRoot, slug),
            store.designUpdatedAt(entry.storageRoot, slug),
            store.designVersion(entry.storageRoot, slug).catch(() => undefined),
          ]);
          return {
            ...summary,
            updatedAt,
            coverVersion,
            agentId: rec?.agentId ?? null,
            agentTitle: live?.title ?? rec?.title ?? null,
            agentProvider: live?.provider ?? rec?.provider ?? null,
            agentArchived: Boolean(rec && !live),
          };
        }),
      );
      const dirLabel = entry.workspaceRoot ? path.basename(entry.workspaceRoot) : entry.key;
      projects.push({
        workspaceId: null,
        storageKey: entry.key,
        directory: entry.workspaceRoot ?? entry.storageRoot,
        storagePath: entry.storageRoot,
        project: entry.project ?? dirLabel,
        workspace: entry.workspaceName ?? dirLabel,
        orphaned: true,
        designs,
      });
    }

    return { projects };
  });

  server.handle(getCover, async (input, { paseo }) => {
    const storage = await resolveRpcStorage(paseo, input, getConfig());
    return { cover: await store.coverView(storage.storageRoot, input.slug) };
  });

  server.handle(getCoverImage, async (input, { paseo }) => {
    const storage = await resolveRpcStorage(paseo, input, getConfig());
    return store.coverImage(storage.storageRoot, input.slug);
  });

  server.handle(usesCanvas, async ({ workspaceId }, { paseo }) => {
    const config = getConfig();
    const meta = await workspaceInfo(paseo, workspaceId);
    const storage = await resolveStorageLocation({ workspaceRoot: meta.directory, workspaceId: meta.id, config });
    return {
      initialized: await store.isInitialized(storage.storageRoot),
      storagePath: storage.storageRoot,
    };
  });

  server.handle(initCanvas, async ({ workspaceId }, { paseo }) => {
    const config = getConfig();
    const meta = await workspaceInfo(paseo, workspaceId);
    const storage = await resolveStorageLocation({ workspaceRoot: meta.directory, workspaceId: meta.id, config });
    const created = await store.initCanvas(storage.storageRoot, {
      workspaceId: meta.id,
      workspaceRoot: meta.directory,
      project: meta.project,
      workspaceName: meta.name,
    });
    return { created, storagePath: storage.storageRoot };
  });

  server.handle(listWorkspaceAgentsRpc, async ({ workspaceId }, { paseo }) => ({
    agents: await listWorkspaceAgents(paseo, workspaceId),
  }));

  server.handle(inspectDesignAgentRpc, async (input, { paseo }) => {
    const storage = await resolveRpcStorage(paseo, input, getConfig());
    return inspectDesignAgent(paseo, storage, input.slug);
  });

  server.handle(restoreDesignAgentRpc, async (input, { paseo }) => {
    const storage = await resolveRpcStorage(paseo, input, getConfig());
    return restoreDesignAgent(paseo, storage, input.slug, input.agentId);
  });

  server.handle(createDesignAgentRpc, async (input, { paseo }) => {
    const storage = await resolveRpcStorage(paseo, input, getConfig());
    return createDesignAgent(paseo, storage, input.slug);
  });

  server.handle(rememberDesignAgentRpc, async (input, { paseo }) => {
    const storage = await resolveRpcStorage(paseo, input, getConfig());
    assertWritable(storage);
    const refreshed = await paseo.agents.ref(input.agentId).refresh().catch(() => null);
    const agent = refreshed?.agent;
    await store.rememberDesignAgent(
      storage.storageRoot,
      input.slug,
      {
        agentId: input.agentId,
        workspaceId: agent?.workspaceId ?? storage.workspaceId ?? undefined,
        title: agent?.title ?? undefined,
        provider: agent?.provider ?? undefined,
        model: agent?.model ?? undefined,
        updatedAt: now(),
      },
      storage.meta
        ? {
            workspaceId: storage.meta.id,
            workspaceRoot: storage.meta.directory,
            project: storage.meta.project,
            workspaceName: storage.meta.name,
          }
        : undefined,
    );
    return {};
  });
}
