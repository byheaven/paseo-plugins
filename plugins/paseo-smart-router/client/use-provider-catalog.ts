import { usePaseo } from "@getpaseo/plugin/client";
import { useEffect, useState } from "react";
import type { HostProviderCatalogEntry } from "../shared/rpc";

type Labeled = { id: string; label?: string };

interface SnapshotModelShape extends Labeled {
  thinkingOptions?: Labeled[];
}

interface SnapshotEntryShape {
  provider?: string;
  id?: string;
  label?: string;
  enabled?: boolean;
  available?: boolean;
  status?: string;
  models?: SnapshotModelShape[];
  modes?: Labeled[];
  thinkingOptions?: Labeled[];
}

interface SnapshotShape {
  entries?: SnapshotEntryShape[];
  providers?: SnapshotEntryShape[];
}

function labeled(items: Labeled[] | undefined): { id: string; label: string }[] {
  return (items ?? []).map((item) => ({ id: item.id, label: item.label?.trim() || item.id }));
}

function collectThinkingOptions(entry: SnapshotEntryShape): { id: string; label: string }[] {
  const seen = new Map<string, string>();
  for (const item of entry.thinkingOptions ?? []) {
    if (item?.id && !seen.has(item.id)) seen.set(item.id, item.label?.trim() || item.id);
  }
  for (const model of entry.models ?? []) {
    for (const item of model.thinkingOptions ?? []) {
      if (item?.id && !seen.has(item.id)) seen.set(item.id, item.label?.trim() || item.id);
    }
  }
  return Array.from(seen.entries()).map(([id, label]) => ({ id, label }));
}

/** Engine, model, and thinking labels from this host's provider snapshot, for display only. */
export function useProviderCatalog(): readonly HostProviderCatalogEntry[] {
  const paseo = usePaseo();
  const [catalog, setCatalog] = useState<readonly HostProviderCatalogEntry[]>([]);

  useEffect(() => {
    let alive = true;
    paseo.providers
      .snapshot()
      .then((raw) => {
        if (!alive) return;
        const snapshot = raw as unknown as SnapshotShape;
        const list = Array.isArray(snapshot.entries)
          ? snapshot.entries
          : (snapshot.providers ?? []);
        setCatalog(
          list.flatMap((entry) => {
            const id = (entry.provider ?? entry.id ?? "").trim();
            if (!id) return [];
            const disabled = entry.enabled === false;
            return [
              {
                id,
                label: entry.label?.trim() || id,
                available:
                  !disabled &&
                  (entry.available === true ||
                    entry.status === "ready" ||
                    entry.status === "available"),
                disabled,
                models: labeled(entry.models),
                modes: labeled(entry.modes),
                thinkingOptions: collectThinkingOptions(entry),
              },
            ];
          }),
        );
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [paseo]);

  return catalog;
}
