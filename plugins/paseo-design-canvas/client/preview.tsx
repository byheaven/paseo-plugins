import { type PluginScreenProps, useRpc, useTranslation } from "@getpaseo/plugin/client";
import { useEffect, useMemo, useRef } from "react";
import { Platform, Text, View } from "react-native";
import {
  exportAllPngs,
  exportArtboardPng,
  exportDesign,
  getDesign,
  getDesignVersion,
  listDesigns,
} from "../shared/rpc";
import { messages } from "./i18n";
import { type CanvasApi, type CanvasHandle, mountCanvas, type Translate } from "./web/canvas";

export const PREVIEW_SCREEN_ID = "preview";

const READ_ONLY_ERR = "Read-only archive preview";

/** Read-only canvas screen for inspecting orphaned external designs whose workspace was archived or removed. */
export function DesignPreviewScreen({ theme, params }: PluginScreenProps) {
  const { t, locale } = useTranslation(messages);
  const storageKey = params.storageKey ?? "";
  const slugParam = params.slug ?? null;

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
      listDesigns: () => latest.current.calls.listDesigns({ storageKey }),
      getDesign: (slug) => latest.current.calls.getDesign({ storageKey, slug }),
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
    if (Platform.OS !== "web" || !storageKey) return;
    const host = hostRef.current as unknown as HTMLElement | null;
    if (!host) return;
    const handle = mountCanvas({
      host,
      t: t as unknown as Translate,
      api,
      theme: theme.colors,
      initialSlug: slugParam,
      readOnly: true,
      onSlugChange: () => {},
    });
    handleRef.current = handle;
    return () => {
      handle.destroy();
      handleRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, locale, storageKey, slugParam]);

  useEffect(() => {
    handleRef.current?.setTheme(theme.colors);
  }, [theme]);

  if (Platform.OS !== "web") {
    return (
      <View style={{ flex: 1, padding: 24, backgroundColor: theme.colors.surface0 }}>
        <Text style={{ color: theme.colors.foregroundMuted }}>{t("nativeUnsupported")}</Text>
      </View>
    );
  }
  return <View ref={hostRef} style={{ flex: 1, position: "relative", overflow: "hidden" }} />;
}
