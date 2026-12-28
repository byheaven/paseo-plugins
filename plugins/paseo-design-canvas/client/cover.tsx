import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import { Platform } from "react-native";
import type { DesignCoverSource } from "../shared/home-aggregate";
import type { ArtboardView } from "../shared/rpc";
import { computeHomeCoverQueryKey } from "./cross-host-home-store";
import { deviceStorage } from "./device-storage";
import { type GetCoverImageOutput, getCoverFrom, getCoverImageFrom, getSmallCoverFrom } from "./host-bridge";
import { createOfflineCovers, type KeptCover } from "./offline-covers";

export interface DesignCover {
  /** For the web: the first artboard, shown live. */
  artboard: ArtboardView | null;
  /** For phones: a picture, or a page without scripts when no computer could make one. */
  image: GetCoverImageOutput | null;
  /** What this device kept from last time, until one of the above is here. */
  kept: KeptCover | null;
}

const offlineCovers = createOfflineCovers(deviceStorage);
/** One small picture at a time, so that keeping them never competes with what is on screen. */
let keeping: Promise<unknown> = Promise.resolve();
const asked = new Set<string>();

function keepForOffline(id: string, token: string, sources: readonly DesignCoverSource[]): void {
  const key = `${id}\0${token}`;
  if (asked.has(key) || offlineCovers.has(id, token)) return;
  asked.add(key);
  keeping = keeping
    .then(() => getSmallCoverFrom(sources))
    .then((cover) => cover && offlineCovers.save(id, token, cover))
    .catch(() => {});
}

/** The first artboard of a design, from whichever computer has this exact version. */
export function useDesignCover(input: {
  identityKey: string;
  coverToken: string;
  sources: readonly DesignCoverSource[];
  /** Designs nobody opened on this computer yet are shown without running their scripts. */
  staticOnly: boolean;
  enabled: boolean;
}): DesignCover {
  const web = Platform.OS === "web";
  const { identityKey, coverToken, sources } = input;
  const { data } = useQuery({
    queryKey: computeHomeCoverQueryKey(web ? "web" : "native", input),
    queryFn: async (): Promise<Omit<DesignCover, "kept">> =>
      web
        ? { artboard: (await getCoverFrom(sources))?.cover ?? null, image: null }
        : { artboard: null, image: await getCoverImageFrom(sources) },
    enabled: input.enabled && sources.length > 0,
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    // The previous version of the same design stays visible until the new one has loaded.
    placeholderData: (previous, query) => (query?.queryKey[2] === identityKey ? previous : undefined),
  });
  const hasCover = Boolean(data?.artboard?.html || data?.image?.dataUrl || data?.image?.page);
  useEffect(() => {
    if (hasCover) keepForOffline(identityKey, coverToken, sources);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasCover, identityKey, coverToken]);
  const kept = useMemo(() => offlineCovers.read(identityKey), [identityKey]);
  return { artboard: data?.artboard ?? null, image: data?.image ?? null, kept };
}
