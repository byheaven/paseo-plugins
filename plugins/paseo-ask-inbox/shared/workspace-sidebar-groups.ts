import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { CALENDAR_TIME_BUCKETS, resolveCalendarTimeBucket } from "./time-buckets";

export type WorkspaceStatusBucketKey = "running" | "done";
export type WorkspaceWork = "running" | "waiting";

export type DoneWorkspaceTimeGroupKey =
  | "pinned"
  | "today"
  | "yesterday"
  | "last_7_days"
  | "earlier";

export interface WorkspaceStatusBucketSpec {
  readonly key: WorkspaceStatusBucketKey;
  readonly label: string;
  readonly defaultExpanded: boolean;
  readonly showWhenEmpty: boolean;
}

export interface DoneWorkspaceTimeGroupSpec {
  readonly key: DoneWorkspaceTimeGroupKey;
  readonly label: string;
}

export const ASK_INBOX_SIDEBAR_VIEW_ID = "inbox-first";

export const WORKSPACE_STATUS_BUCKETS: readonly WorkspaceStatusBucketSpec[] = [
  { key: "running", label: "运行中", defaultExpanded: true, showWhenEmpty: true },
  { key: "done", label: "已完成", defaultExpanded: false, showWhenEmpty: false },
];

export const DONE_WORKSPACE_TIME_GROUPS: readonly DoneWorkspaceTimeGroupSpec[] = [
  { key: "pinned", label: "置顶" },
  ...CALENDAR_TIME_BUCKETS,
];

export type ExpandedWorkspaceBuckets = Record<WorkspaceStatusBucketKey, boolean>;
export type CollapsedDoneTimeGroups = Record<DoneWorkspaceTimeGroupKey, boolean>;

export const sidebarWorkspacesPrefsSchema = z.object({
  workspacesOpen: z.boolean().default(true),
  expandedBuckets: z
    .object({
      running: z.boolean().default(true),
      done: z.boolean().default(false),
    })
    .default({ running: true, done: false }),
  collapsedDoneTimeGroups: z
    .object({
      pinned: z.boolean().default(false),
      today: z.boolean().default(false),
      yesterday: z.boolean().default(false),
      last_7_days: z.boolean().default(false),
      earlier: z.boolean().default(false),
    })
    .default({
      pinned: false,
      today: false,
      yesterday: false,
      last_7_days: false,
      earlier: false,
    }),
});

export type SidebarWorkspacesPrefs = z.output<typeof sidebarWorkspacesPrefsSchema>;

export const DEFAULT_SIDEBAR_WORKSPACES_PREFS: SidebarWorkspacesPrefs =
  sidebarWorkspacesPrefsSchema.parse({});

export const sidebarPrefsDeviceSettings = defineSettings({
  id: "sidebar-prefs",
  scope: "device",
  version: 1,
  schema: sidebarWorkspacesPrefsSchema,
});

export interface WorkspaceVisibilityInput {
  readonly background?: boolean | null;
  readonly archivingAt?: string | null;
}

export interface HostWorkspaceActivity {
  readonly generatedAtMs: number;
  readonly byWorkspace: Readonly<Record<string, number>>;
  readonly awaiting?: ReadonlySet<string>;
}

export type WorkspaceActivityByHost = ReadonlyMap<string, HostWorkspaceActivity>;

export interface WorkspaceSortInput {
  readonly hostId?: string;
  readonly id: string;
  readonly name: string;
  readonly title?: string | null;
  readonly pinnedAt?: string | null;
  readonly statusEnteredAt?: string | null;
  readonly lastPromptAt?: string | null;
  readonly createdAt?: string | null;
  readonly indicator?: string | null;
  readonly status?: string | null;
  readonly memberWork?: WorkspaceWork;
}

export interface WorkspaceDoneTimeSection<T> {
  readonly key: DoneWorkspaceTimeGroupKey;
  readonly label: string;
  readonly items: readonly T[];
}

export interface WorkspaceStatusSection<T> {
  readonly key: WorkspaceStatusBucketKey;
  readonly label: string;
  readonly items: readonly T[];
  readonly timeGroups?: readonly WorkspaceDoneTimeSection<T>[];
}

export interface WorkspaceStatusSummary<T> {
  readonly sections: readonly WorkspaceStatusSection<T>[];
  readonly runningCount: number;
  readonly totalCount: number;
}

const VALID_DONE_TIME_KEYS = new Set<string>(DONE_WORKSPACE_TIME_GROUPS.map((g) => g.key));

export function isVisibleSidebarWorkspace(workspace: WorkspaceVisibilityInput): boolean {
  return workspace.background !== true && !workspace.archivingAt;
}

function isRunningOrWaiting(status: string | null | undefined): boolean {
  return status === "running" || status === "waiting";
}

export function resolveWorkspaceWork(
  workspace: WorkspaceSortInput,
  activity?: WorkspaceActivityByHost,
): WorkspaceWork | null {
  const { indicator, status, memberWork } = workspace;
  if (memberWork === "running" || indicator === "running" || status === "running") return "running";
  if (memberWork === "waiting" || indicator === "waiting" || status === "waiting") return "waiting";
  const host = activity?.get(workspace.hostId ?? "");
  if (!host?.awaiting?.has(workspace.id)) return null;
  // A new completion can arrive before the host's next inbox refresh.
  if ((status === "done" || status === "attention") &&
    parseIsoTimestamp(workspace.statusEnteredAt) > host.generatedAtMs) return null;
  return "waiting";
}

function parseIsoTimestamp(value: string | null | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function workspaceActivityTimestamp(
  workspace: WorkspaceSortInput,
  activity?: WorkspaceActivityByHost,
): number {
  const host = activity?.get(workspace.hostId ?? "");
  const timeline = host?.byWorkspace[workspace.id] ?? 0;
  const prompt = parseIsoTimestamp(workspace.lastPromptAt);
  // Only active work and pending input have a status clock unaffected by a read.
  const live = resolveWorkspaceWork(workspace, activity) !== null ||
    workspace.indicator === "needs_input" || workspace.status === "needs_input";
  // The native prompt can include maintenance turns or a tab that has since been archived.
  if (!live && timeline > 0 && host && prompt <= host.generatedAtMs) return timeline;
  return Math.max(
    live ? parseIsoTimestamp(workspace.statusEnteredAt) : 0,
    timeline,
    prompt,
    parseIsoTimestamp(workspace.createdAt),
  );
}

export function resolveDoneWorkspaceTimeGroup(
  workspace: WorkspaceSortInput,
  nowMs: number,
  activity?: WorkspaceActivityByHost,
): DoneWorkspaceTimeGroupKey {
  if (workspace.pinnedAt) {
    return "pinned";
  }
  return resolveCalendarTimeBucket(workspaceActivityTimestamp(workspace, activity), nowMs);
}

export function resolveWorkspaceSidebarGroupKey(
  workspace: WorkspaceSortInput,
  nowMs: number,
  activity?: WorkspaceActivityByHost,
): string {
  if (resolveWorkspaceWork(workspace, activity)) {
    return "running";
  }
  return `done:${resolveDoneWorkspaceTimeGroup(workspace, nowMs, activity)}`;
}

export function compareSidebarWorkspaces(
  a: WorkspaceSortInput,
  b: WorkspaceSortInput,
  activity?: WorkspaceActivityByHost,
): number {
  const aPinned = Boolean(a.pinnedAt);
  const bPinned = Boolean(b.pinnedAt);
  if (aPinned !== bPinned) {
    return aPinned ? -1 : 1;
  }

  const timeDiff = workspaceActivityTimestamp(b, activity) - workspaceActivityTimestamp(a, activity);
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
  return {
    running: true,
    done: false,
  };
}

export function createInitialCollapsedDoneTimeGroups(): CollapsedDoneTimeGroups {
  return {
    pinned: false,
    today: false,
    yesterday: false,
    last_7_days: false,
    earlier: false,
  };
}

export function createInitialSidebarWorkspacesPrefs(): SidebarWorkspacesPrefs {
  return {
    workspacesOpen: true,
    expandedBuckets: createInitialExpandedBuckets(),
    collapsedDoneTimeGroups: createInitialCollapsedDoneTimeGroups(),
  };
}

export function buildWorkspaceStatusSummary<T>(
  groups: readonly { readonly key: string; readonly items: readonly T[] }[],
): WorkspaceStatusSummary<T> {
  const runningItems: T[] = [];
  const doneByTime = new Map<DoneWorkspaceTimeGroupKey, T[]>();

  const pushDone = (timeKey: DoneWorkspaceTimeGroupKey, items: readonly T[]) => {
    const existing = doneByTime.get(timeKey);
    if (existing) existing.push(...items);
    else doneByTime.set(timeKey, items.slice());
  };

  for (const group of groups) {
    if (group.items.length === 0) continue;
    if (isRunningOrWaiting(group.key)) {
      runningItems.push(...group.items);
      continue;
    }
    if (group.key.startsWith("done:")) {
      const suffix = group.key.slice("done:".length);
      const timeKey: DoneWorkspaceTimeGroupKey = VALID_DONE_TIME_KEYS.has(suffix)
        ? (suffix as DoneWorkspaceTimeGroupKey)
        : "earlier";
      pushDone(timeKey, group.items);
      continue;
    }
    // Fold any other legacy status group into done.
    pushDone("earlier", group.items);
  }

  const doneTimeGroups: WorkspaceDoneTimeSection<T>[] = [];
  const allDoneItems: T[] = [];
  for (const spec of DONE_WORKSPACE_TIME_GROUPS) {
    const items = doneByTime.get(spec.key);
    if (items && items.length > 0) {
      doneTimeGroups.push({
        key: spec.key,
        label: spec.label,
        items,
      });
      allDoneItems.push(...items);
    }
  }

  const sections: WorkspaceStatusSection<T>[] = [
    {
      key: "running",
      label: "运行中",
      items: runningItems,
    },
  ];

  if (allDoneItems.length > 0) {
    sections.push({
      key: "done",
      label: "已完成",
      items: allDoneItems,
      timeGroups: doneTimeGroups,
    });
  }

  return {
    sections,
    runningCount: runningItems.length,
    totalCount: runningItems.length + allDoneItems.length,
  };
}

export function formatCompactWorkspaceAge(ts: number, nowMs: number): string {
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
  readonly activityMs: number;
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
  const age = formatCompactWorkspaceAge(input.activityMs, input.nowMs);
  if (age) {
    parts.push(age);
  }
  return parts.join(" · ");
}
