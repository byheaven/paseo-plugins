import { useHosts } from "@getpaseo/plugin/client";
import { useMemo, useSyncExternalStore } from "react";
import {
  computeCrossHostBotsState,
  getBotStoreVersion,
  subscribeBotStore,
  type DerivedCrossHostBots,
} from "./bot-store";

export function useCrossHostBots(): DerivedCrossHostBots {
  const hosts = useHosts();
  const version = useSyncExternalStore(
    subscribeBotStore,
    getBotStoreVersion,
    getBotStoreVersion,
  );
  return useMemo(() => computeCrossHostBotsState(hosts), [hosts, version]);
}
