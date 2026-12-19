import { type PluginScreenProps, useRpc, useTranslation } from "@getpaseo/plugin/client";
import { useEffect, useMemo, useRef, useState } from "react";
import { Platform, View } from "react-native";
import {
  exportAllPngs,
  exportArtboardPng,
  exportDesign,
  getDesign,
  getDesignVersion,
  listDesigns,
} from "../shared/rpc";
import { messages } from "./i18n";
import { MobileCanvas } from "./mobile-canvas";
import { type CanvasApi, type CanvasHandle, mountCanvas, type Translate } from "./web/canvas";

export const PREVIEW_SCREEN_ID = "preview";

const READ_ONLY_ERR = "Read-only archive preview";

/** Read-only canvas screen for inspecting archived or orphaned external designs on both desktop and mobile. */
export function DesignPreviewScreen({ theme, layout, params }: PluginScreenProps) {
  const { t, locale } = useTranslation(messages);
  const storageKey = params.storageKey ?? "";
  const slugParam = params.slug ?? null;
  const useMobileStage = Platform.OS !== "web" || layout.compact;
  const [selectedSlug, setSelectedSlug] = useState<string | null>(slugParam);

  useEffect(() => {
    setSelectedSlug(slugParam);
    if (slugParam) handleRef.current?.select(slugParam);
  }, [slugParam, storageKey]);

  const calls = {
    listDesigns: useRpc(listDesigns),
    getDesign: useRpc(getDesign),
    getDesignVersion: useRpc(getDesignVersion),
    exportDesign: useRpc(exportDesign),
    exportArtboardPng: useRpc(exportArtboardPng),
    exportAllPngs: useRpc(exportAllPngs),
  };
  const latest = useRef({ calls });
  latest.current = { calls };

  const hostRef = useRef<View>(null);
  const handleRef = useRef<CanvasHandle | null>(null);

  const api = useMemo<CanvasApi>(
    () => ({
      listDesigns: async () => ({
        ...(await latest.current.calls.listDesigns({ storageKey })),
        readOnly: true,
      }),
      getDesign: async (slug) => ({
        ...(await latest.current.calls.getDesign({ storageKey, slug })),
        readOnly: true,
      }),
      getDesignVersion: async (slug) => (await latest.current.calls.getDesignVersion({ storageKey, slug })).version,
      exportDesign: (slug) => latest.current.calls.exportDesign({ storageKey, slug }),
      exportArtboardPng: (slug, artboardId, height) =>
        latest.current.calls.exportArtboardPng({ storageKey, slug, artboardId, height }),
      exportAllPngs: (slug, heights) => latest.current.calls.exportAllPngs({ storageKey, slug, heights }),
      addComment: () => Promise.reject(new Error(READ_ONLY_ERR)),
      updateComment: () => Promise.reject(new Error(READ_ONLY_ERR)),
      deleteComment: () => Promise.reject(new Error(READ_ONLY_ERR)),
      markSent: () => Promise.reject(new Error(READ_ONLY_ERR)),
      moveElement: () => Promise.reject(new Error(READ_ONLY_ERR)),
      editText: () => Promise.reject(new Error(READ_ONLY_ERR)),
      saveTweaks: () => Promise.reject(new Error(READ_ONLY_ERR)),
      moveArtboard: () => Promise.reject(new Error(READ_ONLY_ERR)),
      sendToAgent: () => Promise.reject(new Error(READ_ONLY_ERR)),
      startDesign: () => Promise.reject(new Error(READ_ONLY_ERR)),
      renameDesign: () => Promise.reject(new Error(READ_ONLY_ERR)),
      deleteDesign: () => Promise.reject(new Error(READ_ONLY_ERR)),
      importDesign: () => Promise.reject(new Error(READ_ONLY_ERR)),
      pickZip: () => Promise.resolve(null),
    }),
    [storageKey],
  );

  useEffect(() => {
    if (useMobileStage || Platform.OS !== "web" || !storageKey) return;
    const host = hostRef.current as unknown as HTMLElement | null;
    if (!host) return;
    const handle = mountCanvas({
      host,
      t: t as unknown as Translate,
      api,
      theme: theme.colors,
      initialSlug: selectedSlug,
      readOnly: true,
      onSlugChange: setSelectedSlug,
    });
    handleRef.current = handle;
    return () => {
      handle.destroy();
      handleRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, locale, storageKey, useMobileStage]);

  useEffect(() => {
    handleRef.current?.setTheme(theme.colors);
  }, [theme]);

  if (!storageKey) {
    return <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }} />;
  }

  if (useMobileStage) {
    return (
      <MobileCanvas
        key={storageKey}
        api={api}
        t={t as unknown as Translate}
        theme={theme.colors}
        selectedSlug={selectedSlug}
        onSlugChange={setSelectedSlug}
        liveAgents={[]}
        activeLeftAgentId={null}
        agentStatus={null}
        readOnly
      />
    );
  }

  return <View ref={hostRef} style={{ flex: 1, position: "relative", overflow: "hidden" }} />;
}
