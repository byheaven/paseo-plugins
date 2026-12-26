import { useQuery } from "@tanstack/react-query";
import { Platform } from "react-native";
import type { DesignCoverSource } from "../shared/home-aggregate";
import type { ArtboardView } from "../shared/rpc";
import { computeHomeCoverQueryKey } from "./cross-host-home-store";
import { type GetCoverImageOutput, getCoverFrom, getCoverImageFrom } from "./host-bridge";

export interface DesignCover {
  /** For the web: the first artboard, shown live. */
  artboard: ArtboardView | null;
  /** For phones: a picture, or a page without scripts when no computer could make one. */
  image: GetCoverImageOutput | null;
}

const NO_COVER: DesignCover = { artboard: null, image: null };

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
  const { data } = useQuery({
    queryKey: computeHomeCoverQueryKey(web ? "web" : "native", input),
    queryFn: async (): Promise<DesignCover> =>
      web
        ? { artboard: (await getCoverFrom(input.sources))?.cover ?? null, image: null }
        : { artboard: null, image: await getCoverImageFrom(input.sources) },
    enabled: input.enabled && input.sources.length > 0,
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    // The previous version of the same design stays visible until the new one has loaded.
    placeholderData: (previous, query) => (query?.queryKey[2] === input.identityKey ? previous : undefined),
  });
  return data ?? NO_COVER;
}
