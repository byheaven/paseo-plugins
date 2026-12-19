import {
  type PluginWorkspacePanelProps,
  usePaseo,
  useRpc,
  useTabState,
  useTranslation,
  useWorkspaceLayout,
} from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef } from "react";
import { Platform, Text, View } from "react-native";
import { z } from "zod";
import {
  addComment,
  deleteComment,
  deleteDesign,
  editText,
  exportAllPngs,
  exportArtboardPng,
  exportDesign,
  getDesign,
  getDesignVersion,
  importDesign,
  initCanvas,
  listDesigns,
  listWorkspaceAgents,
  markCommentsSent,
  moveArtboard,
  moveElement,
  rememberDesignAgentRpc,
  removeInsertedImage,
  renameDesign,
  saveTweaks,
  updateComment,
  uploadAsset,
} from "../shared/rpc";
import { messages } from "./i18n";
import { selectActiveMainAgentId, sendQueuedToAgent } from "./layout-helper";
import { type Handoff, listenHandoff, takeHandoff } from "./open";
import { startDesign } from "./start";
import { type AgentStatus, type CanvasApi, type CanvasHandle, mountCanvas, type Translate } from "./web/canvas";
import { pickImage, pickZip } from "./web/files";

export const designPanelParamsSchema = z.object({
  agentId: z.string().optional(),
  slug: z.string().optional(),
});
export type DesignPanelParams = z.infer<typeof designPanelParamsSchema>;

const tabStateSchema = z.object({ slug: z.string().nullable() });

export function DesignPanel({ theme, workspaceId, params, revision, tab }: PluginWorkspacePanelProps<DesignPanelParams>) {
  const paseo = usePaseo();
  const { t, locale } = useTranslation(messages);
  const [tabState, setTabState] = useTabState(tab, tabStateSchema, { slug: null });

  const activeLeftAgentId = useWorkspaceLayout(workspaceId, (state) =>
    selectActiveMainAgentId(state, params.agentId ?? null),
  );

  const callListWorkspaceAgents = useRpc(listWorkspaceAgents);
  const agentsQuery = useQuery({
    queryKey: ["workspace-agents", workspaceId],
    queryFn: () => callListWorkspaceAgents({ workspaceId }),
    refetchInterval: 4000,
  });
  const liveAgents = agentsQuery.data?.agents ?? [];

  const activeStatus: AgentStatus = useMemo(() => {
    const match =
      (activeLeftAgentId ? liveAgents.find((a) => a.id === activeLeftAgentId) : undefined) ?? liveAgents[0];
    if (!match) return null;
    if (
      match.status === "initializing" ||
      match.status === "idle" ||
      match.status === "running" ||
      match.status === "error" ||
      match.status === "closed"
    ) {
      return match.status;
    }
    return null;
  }, [liveAgents, activeLeftAgentId]);

  const calls = {
    listDesigns: useRpc(listDesigns),
    getDesign: useRpc(getDesign),
    getDesignVersion: useRpc(getDesignVersion),
    addComment: useRpc(addComment),
    updateComment: useRpc(updateComment),
    deleteComment: useRpc(deleteComment),
    markCommentsSent: useRpc(markCommentsSent),
    initCanvas: useRpc(initCanvas),
    moveElement: useRpc(moveElement),
    moveArtboard: useRpc(moveArtboard),
    editText: useRpc(editText),
    saveTweaks: useRpc(saveTweaks),
    deleteDesign: useRpc(deleteDesign),
    renameDesign: useRpc(renameDesign),
    exportDesign: useRpc(exportDesign),
    exportArtboardPng: useRpc(exportArtboardPng),
    exportAllPngs: useRpc(exportAllPngs),
    uploadAsset: useRpc(uploadAsset),
    removeInsertedImage: useRpc(removeInsertedImage),
    importDesign: useRpc(importDesign),
    rememberDesignAgent: useRpc(rememberDesignAgentRpc),
  };

  const latest = useRef({ calls, paseo, setTabState, liveAgents, activeLeftAgentId });
  latest.current = { calls, paseo, setTabState, liveAgents, activeLeftAgentId };

  const hostRef = useRef<View>(null);
  const handleRef = useRef<CanvasHandle | null>(null);
  const initialSlug = useRef(params.slug ?? tabState.slug);

  const api = useMemo<CanvasApi>(
    () => ({
      listDesigns: () => latest.current.calls.listDesigns({ workspaceId }),
      getDesign: (slug) => latest.current.calls.getDesign({ workspaceId, slug }),
      getDesignVersion: async (slug) => (await latest.current.calls.getDesignVersion({ workspaceId, slug })).version,
      addComment: async (slug, body, anchor) =>
        (await latest.current.calls.addComment({ workspaceId, slug, body, anchor })).comment,
      updateComment: async (slug, id, patch) =>
        (await latest.current.calls.updateComment({ workspaceId, slug, id, ...patch })).comment,
      deleteComment: async (slug, id) => {
        await latest.current.calls.deleteComment({ workspaceId, slug, id });
      },
      markSent: async (slug, ids) => {
        await latest.current.calls.markCommentsSent({ workspaceId, slug, ids });
      },
      moveElement: (slug, artboardId, dcId, style, expected) =>
        latest.current.calls.moveElement({ workspaceId, slug, artboardId, dcId, style, expected }),
      editText: (slug, artboardId, target, before, after, expected) =>
        latest.current.calls.editText({ workspaceId, slug, artboardId, target, before, after, expected }),
      renameDesign: async (slug, title) => {
        await latest.current.calls.renameDesign({ workspaceId, slug, title });
      },
      exportDesign: (slug) => latest.current.calls.exportDesign({ workspaceId, slug }),
      exportArtboardPng: (slug, artboardId, height) =>
        latest.current.calls.exportArtboardPng({ workspaceId, slug, artboardId, height }),
      exportAllPngs: (slug, heights) => latest.current.calls.exportAllPngs({ workspaceId, slug, heights }),
      uploadAsset: (slug, input) => latest.current.calls.uploadAsset({ workspaceId, slug, ...input }),
      removeInsertedImage: (slug, artboardId, dcId, expected) =>
        latest.current.calls.removeInsertedImage({ workspaceId, slug, artboardId, dcId, expected }),
      importDesign: (base64) => latest.current.calls.importDesign({ workspaceId, base64 }),
      pickZip,
      pickImage,
      deleteDesign: async (slug) => (await latest.current.calls.deleteDesign({ workspaceId, slug })).trashedTo,
      saveTweaks: (slug, values) => latest.current.calls.saveTweaks({ workspaceId, slug, values }),
      moveArtboard: async (slug, artboardId, position) => {
        await latest.current.calls.moveArtboard({ workspaceId, slug, artboardId, position });
      },
      sendToAgent: async (targetAgentId, text, messageId) => {
        await sendQueuedToAgent(latest.current.paseo, targetAgentId, text, messageId);
        const currentSlug = initialSlug.current;
        if (currentSlug) {
          void latest.current.calls.rememberDesignAgent({ workspaceId, slug: currentSlug, agentId: targetAgentId }).catch(() => {});
        }
      },
      startDesign: (targetAgentId, brief) =>
        startDesign({
          paseo: latest.current.paseo,
          initCanvas: () => latest.current.calls.initCanvas({ workspaceId }),
          agentId: targetAgentId,
          brief,
        }),
    }),
    [workspaceId],
  );

  useEffect(() => {
    if (Platform.OS !== "web") return;
    const host = hostRef.current as unknown as HTMLElement | null;
    if (!host) return;
    const handoff = takeHandoff(workspaceId);
    if (handoff?.kind === "design") initialSlug.current = handoff.slug;
    else if (params.slug) initialSlug.current = params.slug;

    const handle = mountCanvas({
      host,
      t: t as unknown as Translate,
      api,
      theme: theme.colors,
      initialSlug: initialSlug.current,
      initialAgents: latest.current.liveAgents,
      initialActiveLeftAgentId: latest.current.activeLeftAgentId,
      onSlugChange: (nextSlug) => {
        initialSlug.current = nextSlug;
        latest.current.setTabState({ slug: nextSlug });
      },
    });
    handleRef.current = handle;

    const apply = (next: Handoff) => {
      if (next.kind === "design") handle.select(next.slug);
      else handle.expectNew(next.known);
    };
    if (handoff?.kind === "new") apply(handoff);
    const stopListening = listenHandoff(workspaceId, apply);
    return () => {
      stopListening();
      handle.destroy();
      handleRef.current = null;
    };
    // Remount only when workspace or locale changes; theme, agents, and retargeted params push below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, locale, workspaceId]);

  useEffect(() => {
    if (params.slug && handleRef.current) {
      handleRef.current.select(params.slug);
    }
  }, [params.slug, revision]);

  useEffect(() => {
    handleRef.current?.setTheme(theme.colors);
  }, [theme]);

  useEffect(() => {
    handleRef.current?.setAgents(liveAgents, activeLeftAgentId);
  }, [liveAgents, activeLeftAgentId, api, locale]);

  useEffect(() => {
    handleRef.current?.setAgentStatus(activeStatus);
  }, [activeStatus, api, locale]);

  if (Platform.OS !== "web") {
    return (
      <View style={{ flex: 1, padding: 24, backgroundColor: theme.colors.surface0 }}>
        <Text style={{ color: theme.colors.foregroundMuted }}>{t("nativeUnsupported")}</Text>
      </View>
    );
  }
  return <View ref={hostRef} style={{ flex: 1, position: "relative", overflow: "hidden" }} />;
}
