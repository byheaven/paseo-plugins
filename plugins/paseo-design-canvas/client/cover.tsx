import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import type { DesignCoverSource } from "../shared/home-aggregate";
import { computeHomeCoverQueryKey } from "./cross-host-home-store";
import { deviceStorage } from "./device-storage";
import { type GetCoverImageOutput, getCoverImageFrom, getSmallCoverFrom } from "./host-bridge";
import { createOfflineCovers, type KeptCover } from "./offline-covers";

export interface DesignCover {
  /** A picture, or a page without scripts when no computer could make one. Never the running design. */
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
  /** Designs nobody opened on this computer yet are pictured without running their scripts. */
  staticOnly: boolean;
  enabled: boolean;
}): DesignCover {
  const { identityKey, coverToken, sources } = input;
  const { data } = useQuery({
    queryKey: computeHomeCoverQueryKey(input),
    queryFn: () => getCoverImageFrom(sources),
    enabled: input.enabled && sources.length > 0,
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    // The previous version of the same design stays visible until the new one has loaded.
    placeholderData: (previous, query) => (query?.queryKey[1] === identityKey ? previous : undefined),
  });
  const hasCover = Boolean(data?.dataUrl || data?.page);
  useEffect(() => {
    if (hasCover) keepForOffline(identityKey, coverToken, sources);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasCover, identityKey, coverToken]);
  const kept = useMemo(() => offlineCovers.read(identityKey), [identityKey]);
  return { image: data ?? null, kept };
}
