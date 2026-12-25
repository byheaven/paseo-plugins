import type { DesignCategory, HomeCatalogEntry, LwwStamp } from "./design";

/**
 * Total order on `(ts, seq, deviceId)` LWW stamps so concurrent edits across machines with clock
 * skew or equal wall-clock timestamps always converge deterministically on every device.
 */
export function compareLwwStamps(a: LwwStamp | undefined, b: LwwStamp | undefined): number {
  if (!a && !b) return 0;
  if (!a) return -1;
  if (!b) return 1;
  if (a.ts !== b.ts) return a.ts > b.ts ? 1 : -1;
  if (a.seq !== b.seq) return a.seq > b.seq ? 1 : -1;
  if (a.deviceId !== b.deviceId) return a.deviceId > b.deviceId ? 1 : -1;
  return 0;
}

function mergeBoolField(
  aVal: boolean | undefined,
  aStamp: LwwStamp | undefined,
  bVal: boolean | undefined,
  bStamp: LwwStamp | undefined,
): { value?: boolean; stamp?: LwwStamp } {
  if (aVal === undefined && bVal === undefined) return {};
  if (aVal === undefined) return { value: bVal, stamp: bStamp };
  if (bVal === undefined) return { value: aVal, stamp: aStamp };
  const cmp = compareLwwStamps(aStamp, bStamp);
  if (cmp > 0) return { value: aVal, stamp: aStamp };
  if (cmp < 0) return { value: bVal, stamp: bStamp };
  return aVal || !bVal ? { value: aVal, stamp: aStamp ?? bStamp } : { value: bVal, stamp: bStamp ?? aStamp };
}

function categoryRank(value: DesignCategory | null): number {
  if (value === "live") return 2;
  if (value === "new") return 1;
  return 0;
}

function mergeCategoryField(
  aVal: DesignCategory | null | undefined,
  aStamp: LwwStamp | undefined,
  bVal: DesignCategory | null | undefined,
  bStamp: LwwStamp | undefined,
): { value?: DesignCategory | null; stamp?: LwwStamp } {
  if (aVal === undefined && bVal === undefined) return {};
  if (aVal === undefined) return { value: bVal, stamp: bStamp };
  if (bVal === undefined) return { value: aVal, stamp: aStamp };
  const cmp = compareLwwStamps(aStamp, bStamp);
  if (cmp > 0) return { value: aVal, stamp: aStamp };
  if (cmp < 0) return { value: bVal, stamp: bStamp };
  return categoryRank(aVal) >= categoryRank(bVal)
    ? { value: aVal, stamp: aStamp ?? bStamp }
    : { value: bVal, stamp: bStamp ?? aStamp };
}

export function mergeCatalogEntries(
  a: HomeCatalogEntry | undefined,
  b: HomeCatalogEntry | undefined,
): HomeCatalogEntry {
  if (!a) return b ? { ...b } : {};
  if (!b) return { ...a };
  const pinned = mergeBoolField(a.pinned, a.pinnedStamp, b.pinned, b.pinnedStamp);
  const archived = mergeBoolField(a.archived, a.archivedStamp, b.archived, b.archivedStamp);
  const category = mergeCategoryField(a.category, a.categoryStamp, b.category, b.categoryStamp);
  return {
    ...(pinned.value !== undefined && pinned.stamp ? { pinned: pinned.value, pinnedStamp: pinned.stamp } : {}),
    ...(archived.value !== undefined && archived.stamp ? { archived: archived.value, archivedStamp: archived.stamp } : {}),
    ...(category.value !== undefined && category.stamp ? { category: category.value, categoryStamp: category.stamp } : {}),
    ...(b.slug ?? a.slug ? { slug: b.slug ?? a.slug } : {}),
    ...(b.designId ?? a.designId ? { designId: b.designId ?? a.designId } : {}),
  };
}
