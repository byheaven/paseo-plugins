import { describe, expect, test } from "bun:test";
import {
  buildWorkspaceStatusSummary,
  compareSidebarWorkspaces,
  createInitialExpandedBuckets,
  createInitialSidebarWorkspacesPrefs,
  formatWorkspaceMetaLine,
  isVisibleSidebarWorkspace,
  resolveDoneWorkspaceTimeGroup,
  resolveWorkspaceSidebarGroupKey,
  resolveWorkspaceWork,
  sidebarWorkspacesPrefsSchema,
  workspaceActivityTimestamp,
} from "./workspace-sidebar-groups";

describe("workspace-sidebar-groups", () => {
  test("defaults outer drawer expanded with only running bucket expanded and done collapsed", () => {
    const initialBuckets = createInitialExpandedBuckets();
    expect(initialBuckets).toEqual({
      running: true,
      done: false,
    });

    const initialPrefs = createInitialSidebarWorkspacesPrefs();
    expect(initialPrefs).toEqual({
      workspacesOpen: true,
      expandedBuckets: {
        running: true,
        done: false,
      },
      collapsedDoneTimeGroups: {
        pinned: false,
        today: false,
        yesterday: false,
        earlier: false,
      },
    });
    expect(sidebarWorkspacesPrefsSchema.parse({})).toEqual(initialPrefs);

    // Legacy persisted prefs containing collapsedDoneTimeGroups.last_7_days must parse cleanly
    // without throwing and strip the removed key while preserving remaining preferences.
    const legacyParsed = sidebarWorkspacesPrefsSchema.parse({
      workspacesOpen: false,
      expandedBuckets: { running: true, done: true },
      collapsedDoneTimeGroups: {
        pinned: false,
        today: true,
        yesterday: false,
        last_7_days: true,
        earlier: false,
      },
    });
    expect(legacyParsed).toEqual({
      workspacesOpen: false,
      expandedBuckets: { running: true, done: true },
      collapsedDoneTimeGroups: {
        pinned: false,
        today: true,
        yesterday: false,
        earlier: false,
      },
    });
    expect("last_7_days" in legacyParsed.collapsedDoneTimeGroups).toBe(false);
  });

  test("excludes background and archiving workspaces from visible sidebar items", () => {
    expect(isVisibleSidebarWorkspace({ background: false, archivingAt: null })).toBe(true);
    expect(isVisibleSidebarWorkspace({ background: true, archivingAt: null })).toBe(false);
    expect(
      isVisibleSidebarWorkspace({ background: false, archivingAt: "2026-12-08T08:00:00Z" }),
    ).toBe(false);
  });

  test("keeps work reported by either status in the expanded running section", () => {
    const rows = [
      { id: "child", name: "Child", indicator: "waiting", status: "done" },
      { id: "watch", name: "Watch", indicator: null, status: "waiting" },
      { id: "raw", name: "Raw", indicator: "done", status: "waiting" },
      { id: "finished", name: "Finished", indicator: "done", status: "done" },
    ];
    const summary = buildWorkspaceStatusSummary(rows.map(row => ({
      key: resolveWorkspaceSidebarGroupKey(row, Date.now()),
      items: [row.id],
    })));
    expect(summary.sections.map(section => [section.key, section.items])).toEqual([
      ["running", ["child", "watch", "raw"]],
      ["done", ["finished"]],
    ]);
    expect(summary.runningCount).toBe(3);
  });

  test("keeps the live waiting clock ahead of older conversation activity", () => {
    const row = {
      hostId: "local", id: "a", name: "A", lastPromptAt: "2026-12-19T10:00:00Z",
      statusEnteredAt: "2026-12-19T12:00:00Z",
    };
    const lastReply = Date.parse("2026-12-19T10:30:00Z");
    const activity = new Map([["local", {
      generatedAtMs: Date.parse("2026-12-19T12:10:00Z"), byWorkspace: { a: lastReply },
    }]]);
    const running = { id: "b", name: "B", status: "running", statusEnteredAt: "2026-12-19T11:00:00Z" };
    for (const waiting of [{ ...row, indicator: "waiting" }, { ...row, status: "waiting" }]) {
      expect(workspaceActivityTimestamp(waiting, activity)).toBe(Date.parse(row.statusEnteredAt));
      expect(compareSidebarWorkspaces(waiting, running, activity)).toBeLessThan(0);
    }
    expect(workspaceActivityTimestamp({ ...row, indicator: "done", status: "waiting" }, activity))
      .toBe(Date.parse(row.statusEnteredAt));
  });

  test("reading or clearing attention does not end a live wait on another agent", () => {
    const activity = new Map([["host", {
      generatedAtMs: 1_000, byWorkspace: {}, awaiting: new Set(["same"]),
    }]]);
    const row = { id: "same", hostId: "host", name: "Example", status: "failed" };
    expect(resolveWorkspaceSidebarGroupKey(row, 2_000, activity)).toBe("running");
    expect(resolveWorkspaceSidebarGroupKey({ ...row, hostId: "other" }, 2_000, activity)).toStartWith("done:");
    for (const status of ["attention", "done"]) {
      const read = { ...row, status, statusEnteredAt: new Date(1_500).toISOString() };
      expect(resolveWorkspaceSidebarGroupKey(read, 2_000, activity)).toBe("running");
      const settled = new Map([["host", { generatedAtMs: 1_600, byWorkspace: {} }]]);
      expect(resolveWorkspaceSidebarGroupKey(read, 2_000, settled)).toStartWith("done:");
    }
  });

  test("collapses attention, needs_input, failed and done into done", () => {
    const row = { id: "one", name: "Example" };
    expect(resolveWorkspaceWork({ ...row, indicator: "running", status: "done" })).toBe("running");
    expect(resolveWorkspaceWork({ ...row, indicator: null, status: "running" })).toBe("running");
    for (const status of ["attention", "needs_input", "failed", "done", "unknown"]) {
      expect(resolveWorkspaceSidebarGroupKey({ ...row, indicator: status, status }, 0)).toStartWith("done:");
    }
  });

  test("reading a finished or failed chat cannot move its row, day or age", () => {
    const now = new Date(2026, 11, 14, 0, 20).getTime();
    const minutesAgo = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
    const older = {
      hostId: "first", id: "same", name: "A", lastPromptAt: minutesAgo(90),
      statusEnteredAt: minutesAgo(35),
    };
    const newer = { ...older, hostId: "second", name: "B", statusEnteredAt: minutesAgo(8) };
    const activity = new Map([
      ["first", { generatedAtMs: Date.parse(minutesAgo(6)), byWorkspace: { same: Date.parse(minutesAgo(35)) } }],
      ["second", { generatedAtMs: Date.parse(minutesAgo(6)), byWorkspace: { same: Date.parse(minutesAgo(8)) } }],
    ]);
    for (const status of ["attention", "failed", "done"]) {
      const row = { ...older, status, statusEnteredAt: status === "done" ? minutesAgo(0) : minutesAgo(35) };
      expect(compareSidebarWorkspaces(row, newer, activity)).toBeGreaterThan(0);
      expect(resolveWorkspaceSidebarGroupKey(row, now, activity)).toBe("done:yesterday");
      expect(formatWorkspaceMetaLine({
        showHost: false, nowMs: now, activityMs: workspaceActivityTimestamp(row, activity),
      })).toBe("35m");
    }
    const read = { ...older, status: "done", statusEnteredAt: minutesAgo(0) };
    expect(workspaceActivityTimestamp(read)).toBe(Date.parse(minutesAgo(90)));
    expect(workspaceActivityTimestamp({ ...read, lastPromptAt: null, createdAt: minutesAgo(120) }))
      .toBe(Date.parse(minutesAgo(120)));
    const sent = { ...read, lastPromptAt: minutesAgo(2) };
    expect(compareSidebarWorkspaces(sent, newer, activity)).toBeLessThan(0);
    expect(resolveWorkspaceSidebarGroupKey(sent, now, activity)).toBe("done:today");
    expect(workspaceActivityTimestamp({ ...sent, status: "running" }, activity)).toBe(now);
  });

  test("pending input keeps its live time and a settled scan supersedes non-conversation prompts", () => {
    const row = {
      hostId: "first", id: "a", name: "A", lastPromptAt: "2026-12-19T12:00:00Z",
      statusEnteredAt: "2026-12-19T13:00:00Z",
    };
    const lastReply = Date.parse("2026-12-18T19:00:00Z");
    const activity = new Map([["first", {
      generatedAtMs: Date.parse("2026-12-19T12:10:00Z"), byWorkspace: { a: lastReply },
    }]]);
    expect(workspaceActivityTimestamp({ ...row, indicator: "needs_input" }, activity))
      .toBe(Date.parse(row.statusEnteredAt));
    expect(workspaceActivityTimestamp({ ...row, indicator: "done" }, activity)).toBe(lastReply);
    expect(workspaceActivityTimestamp({ ...row, indicator: "done", id: "b" }, activity))
      .toBe(Date.parse(row.lastPromptAt));
  });

  test("groups done workspaces cleanly by pinned and local calendar day buckets", () => {
    const nowMs = new Date(2026, 11, 14, 18, 0, 0).getTime();
    const todayIso = new Date(2026, 11, 14, 9, 0, 0).toISOString();
    const yesterdayLateIso = new Date(2026, 11, 13, 23, 55, 0).toISOString();
    const threeDaysAgoIso = new Date(2026, 11, 11, 10, 0, 0).toISOString();
    const tenDaysAgoIso = new Date(2026, 11, 4, 10, 0, 0).toISOString();

    expect(
      resolveDoneWorkspaceTimeGroup(
        { id: "p", name: "p", pinnedAt: tenDaysAgoIso, lastPromptAt: tenDaysAgoIso },
        nowMs,
      ),
    ).toBe("pinned");
    expect(
      resolveDoneWorkspaceTimeGroup({ id: "t", name: "t", lastPromptAt: todayIso }, nowMs),
    ).toBe("today");
    expect(
      resolveDoneWorkspaceTimeGroup(
        { id: "y", name: "y", lastPromptAt: yesterdayLateIso },
        nowMs,
      ),
    ).toBe("yesterday");
    expect(
      resolveDoneWorkspaceTimeGroup(
        { id: "w", name: "w", lastPromptAt: threeDaysAgoIso },
        nowMs,
      ),
    ).toBe("earlier");
    const sixDaysAgoIso = new Date(2026, 11, 8, 10, 0, 0).toISOString();
    expect(
      resolveDoneWorkspaceTimeGroup(
        { id: "w6", name: "w6", lastPromptAt: sixDaysAgoIso },
        nowMs,
      ),
    ).toBe("earlier");
    expect(
      resolveDoneWorkspaceTimeGroup(
        { id: "e", name: "e", lastPromptAt: tenDaysAgoIso },
        nowMs,
      ),
    ).toBe("earlier");

    expect(
      resolveWorkspaceSidebarGroupKey(
        { id: "a", name: "a", indicator: "attention", lastPromptAt: yesterdayLateIso },
        nowMs,
      ),
    ).toBe("done:yesterday");
    expect(
      resolveWorkspaceSidebarGroupKey(
        { id: "r", name: "r", indicator: "running", statusEnteredAt: yesterdayLateIso },
        nowMs,
      ),
    ).toBe("running");
  });

  test("builds strictly running and time-grouped done sections in deterministic order", () => {
    const summary = buildWorkspaceStatusSummary([
      { key: "done:earlier", items: ["e1"] },
      { key: "done:last_7_days", items: ["legacy-w7"] },
      { key: "done:today", items: ["t1", "t2"] },
      { key: "done:pinned", items: ["p1"] },
      { key: "running", items: ["r1"] },
      { key: "waiting", items: ["legacy-w"] },
      { key: "done:yesterday", items: ["y1"] },
      { key: "attention", items: ["legacy-a"] },
    ]);

    expect(summary.runningCount).toBe(2);
    expect(summary.totalCount).toBe(9);
    expect(summary.sections.map((section) => [section.key, section.items.length])).toEqual([
      ["running", 2],
      ["done", 7],
    ]);
    expect(
      summary.sections[1]!.timeGroups?.map((g) => [g.key, g.label, g.items]),
    ).toEqual([
      ["pinned", "置顶", ["p1"]],
      ["today", "今天", ["t1", "t2"]],
      ["yesterday", "昨天", ["y1"]],
      ["earlier", "更早", ["e1", "legacy-w7", "legacy-a"]],
    ]);
  });

  test("keeps running section visible when empty and omits empty done section", () => {
    const summary = buildWorkspaceStatusSummary([]);
    expect(summary.runningCount).toBe(0);
    expect(summary.totalCount).toBe(0);
    expect(summary.sections.map((s) => [s.key, s.items.length])).toEqual([["running", 0]]);
  });

  test("sorts pinned workspaces first and then by most recent activity descending", () => {
    const items = [
      {
        id: "older",
        name: "older",
        pinnedAt: null,
        lastPromptAt: "2026-12-08T06:00:00Z",
      },
      {
        id: "newest",
        name: "newest",
        pinnedAt: null,
        lastPromptAt: "2026-12-08T08:00:00Z",
      },
      {
        id: "pinned",
        name: "pinned",
        pinnedAt: "2026-12-07T00:00:00Z",
        createdAt: "2026-12-07T00:00:00Z",
      },
    ];

    items.sort(compareSidebarWorkspaces);
    expect(items.map((item) => item.id)).toEqual(["pinned", "newest", "older"]);
  });

  test("formats multi-host metadata cleanly", () => {
    const nowMs = Date.parse("2026-12-08T08:30:00Z");
    expect(
      formatWorkspaceMetaLine({
        projectDisplayName: "notes",
        hostLabel: "Host B",
        showHost: true,
        activityMs: Date.parse("2026-12-08T08:15:00Z"),
        nowMs,
      }),
    ).toBe("notes · Host B · 15m");
    expect(
      formatWorkspaceMetaLine({
        projectDisplayName: "alpha",
        hostLabel: "Host A",
        showHost: false,
        activityMs: Date.parse("2026-12-08T08:29:40Z"),
        nowMs,
      }),
    ).toBe("alpha · 刚刚");
  });
});
