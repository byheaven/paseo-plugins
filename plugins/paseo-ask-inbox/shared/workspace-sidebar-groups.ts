export type WorkspaceStatusBucketKey = "running" | "needs_input" | "failed" | "attention" | "done";

export interface WorkspaceStatusBucketSpec {
  readonly key: WorkspaceStatusBucketKey;
  readonly label: string;
  readonly defaultExpanded: boolean;
  readonly showWhenEmpty: boolean;
}

export const ASK_INBOX_SIDEBAR_VIEW_ID = "inbox-first";

export const WORKSPACE_STATUS_BUCKETS: readonly WorkspaceStatusBucketSpec[] = [
  { key: "running", label: "运行中", defaultExpanded: true, showWhenEmpty: true },
  { key: "needs_input", label: "待回复", defaultExpanded: false, showWhenEmpty: false },
  { key: "failed", label: "出错", defaultExpanded: false, showWhenEmpty: false },
  { key: "attention", label: "待查看", defaultExpanded: false, showWhenEmpty: false },
  { key: "done", label: "已完成", defaultExpanded: false, showWhenEmpty: false },
];

export type ExpandedWorkspaceBuckets = Record<WorkspaceStatusBucketKey, boolean>;

export interface WorkspaceVisibilityInput {
  readonly background?: boolean | null;
  readonly archivingAt?: string | null;
}

export interface WorkspaceSortInput {
  readonly id: string;
  readonly name: string;
  readonly title?: string | null;
  readonly pinnedAt?: string | null;
  readonly statusEnteredAt?: string | null;
  readonly lastPromptAt?: string | null;
  readonly createdAt?: string | null;
}

export interface WorkspaceStatusSection<T> {
  readonly key: WorkspaceStatusBucketKey;
  readonly label: string;
  readonly items: readonly T[];
}

export interface WorkspaceStatusSummary<T> {
  readonly sections: readonly WorkspaceStatusSection<T>[];
  readonly runningCount: number;
  readonly totalCount: number;
}

const VALID_BUCKET_KEYS = new Set<string>(WORKSPACE_STATUS_BUCKETS.map((bucket) => bucket.key));

export function isVisibleSidebarWorkspace(workspace: WorkspaceVisibilityInput): boolean {
  return workspace.background !== true && !workspace.archivingAt;
}

export function resolveWorkspaceStatusBucket(
  indicator: string | null | undefined,
  status?: string | null,
): WorkspaceStatusBucketKey {
  if (indicator && VALID_BUCKET_KEYS.has(indicator)) {
    return indicator as WorkspaceStatusBucketKey;
  }
  if (status && VALID_BUCKET_KEYS.has(status)) {
    return status as WorkspaceStatusBucketKey;
  }
  return "done";
}

function parseIsoTimestamp(value: string | null | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function workspaceActivityTimestamp(workspace: WorkspaceSortInput): number {
  return Math.max(
    parseIsoTimestamp(workspace.statusEnteredAt),
    parseIsoTimestamp(workspace.lastPromptAt),
    parseIsoTimestamp(workspace.createdAt),
  );
}

export function compareSidebarWorkspaces(a: WorkspaceSortInput, b: WorkspaceSortInput): number {
  const aPinned = Boolean(a.pinnedAt);
  const bPinned = Boolean(b.pinnedAt);
  if (aPinned !== bPinned) {
    return aPinned ? -1 : 1;
  }

  const timeDiff = workspaceActivityTimestamp(b) - workspaceActivityTimestamp(a);
  if (timeDiff !== 0) {
    return timeDiff;
  }

  const aTitle = (a.title ?? a.name).trim();
  const bTitle = (b.title ?? b.name).trim();
  const titleCmp = aTitle.localeCompare(bTitle, "zh-CN");
  if (titleCmp !== 0) {
    return titleCmp;
  }

  return a.id.localeCompare(b.id);
}

export function createInitialExpandedBuckets(): ExpandedWorkspaceBuckets {
  const state = {} as ExpandedWorkspaceBuckets;
  for (const bucket of WORKSPACE_STATUS_BUCKETS) {
    state[bucket.key] = bucket.defaultExpanded;
  }
  return state;
}

export function buildWorkspaceStatusSummary<T>(
  groups: readonly { readonly key: string; readonly items: readonly T[] }[],
): WorkspaceStatusSummary<T> {
  const itemsByBucket = new Map<WorkspaceStatusBucketKey, readonly T[]>();
  for (const group of groups) {
    if (VALID_BUCKET_KEYS.has(group.key)) {
      itemsByBucket.set(group.key as WorkspaceStatusBucketKey, group.items);
    }
  }

  const sections: WorkspaceStatusSection<T>[] = [];
  let runningCount = 0;
  let totalCount = 0;

  for (const spec of WORKSPACE_STATUS_BUCKETS) {
    const items = itemsByBucket.get(spec.key) ?? [];
    totalCount += items.length;
    if (spec.key === "running") {
      runningCount = items.length;
    }
    if (items.length > 0 || spec.showWhenEmpty) {
      sections.push({
        key: spec.key,
        label: spec.label,
        items,
      });
    }
  }

  return { sections, runningCount, totalCount };
}

export function formatCompactWorkspaceAge(
  iso: string | null | undefined,
  nowMs: number,
): string {
  const ts = parseIsoTimestamp(iso);
  if (ts <= 0) return "";
  const mins = Math.max(0, Math.floor((nowMs - ts) / 60_000));
  if (mins < 1) return "刚刚";
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

export function formatWorkspaceMetaLine(input: {
  readonly projectDisplayName?: string | null;
  readonly hostLabel?: string | null;
  readonly showHost: boolean;
  readonly activityIso?: string | null;
  readonly nowMs: number;
}): string {
  const parts: string[] = [];
  const project = input.projectDisplayName?.trim();
  if (project) {
    parts.push(project);
  }
  const host = input.showHost ? input.hostLabel?.trim() : "";
  if (host) {
    parts.push(host);
  }
  const age = formatCompactWorkspaceAge(input.activityIso, input.nowMs);
  if (age) {
    parts.push(age);
  }
  return parts.join(" · ");
}
