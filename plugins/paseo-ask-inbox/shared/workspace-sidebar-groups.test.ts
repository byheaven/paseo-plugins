import { describe, expect, test } from "bun:test";
import {
  buildWorkspaceStatusSummary,
  compareSidebarWorkspaces,
  createInitialExpandedBuckets,
  formatWorkspaceMetaLine,
  isVisibleSidebarWorkspace,
  resolveWorkspaceStatusBucket,
} from "./workspace-sidebar-groups";

describe("workspace-sidebar-groups", () => {
  test("defaults only running bucket expanded while all other categories stay collapsed", () => {
    const initial = createInitialExpandedBuckets();
    expect(initial).toEqual({
      running: true,
      needs_input: false,
      failed: false,
      attention: false,
      done: false,
    });
  });

  test("excludes background and archiving workspaces from visible sidebar items", () => {
    expect(isVisibleSidebarWorkspace({ background: false, archivingAt: null })).toBe(true);
    expect(isVisibleSidebarWorkspace({ background: true, archivingAt: null })).toBe(false);
    expect(
      isVisibleSidebarWorkspace({ background: false, archivingAt: "2026-12-08T08:00:00Z" }),
    ).toBe(false);
  });

  test("keeps running section visible when empty and hides empty non-running sections", () => {
    const summary = buildWorkspaceStatusSummary([
      { key: "done", items: ["w1", "w2"] },
      { key: "needs_input", items: ["w3"] },
    ]);

    expect(summary.runningCount).toBe(0);
    expect(summary.totalCount).toBe(3);
    expect(summary.sections.map((section) => [section.key, section.items.length])).toEqual([
      ["running", 0],
      ["needs_input", 1],
      ["done", 2],
    ]);
  });

  test("places running first ahead of other active status buckets", () => {
    const summary = buildWorkspaceStatusSummary([
      { key: "done", items: ["d1"] },
      { key: "failed", items: ["f1"] },
      { key: "running", items: ["r1", "r2"] },
      { key: "attention", items: ["a1"] },
      { key: "needs_input", items: ["n1"] },
    ]);

    expect(summary.runningCount).toBe(2);
    expect(summary.totalCount).toBe(6);
    expect(summary.sections.map((section) => section.key)).toEqual([
      "running",
      "needs_input",
      "failed",
      "attention",
      "done",
    ]);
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
        statusEnteredAt: "2026-12-08T08:00:00Z",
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

  test("maps unknown indicators safely to done and formats multi-host metadata cleanly", () => {
    expect(resolveWorkspaceStatusBucket("running", "done")).toBe("running");
    expect(resolveWorkspaceStatusBucket(null, "failed")).toBe("failed");
    expect(resolveWorkspaceStatusBucket("unknown", "unknown")).toBe("done");

    const nowMs = Date.parse("2026-12-08T08:30:00Z");
    expect(
      formatWorkspaceMetaLine({
        projectDisplayName: "notes",
        hostLabel: "Host B",
        showHost: true,
        activityIso: "2026-12-08T08:15:00Z",
        nowMs,
      }),
    ).toBe("notes · Host B · 15m");
    expect(
      formatWorkspaceMetaLine({
        projectDisplayName: "alpha",
        hostLabel: "Host A",
        showHost: false,
        activityIso: "2026-12-08T08:29:40Z",
        nowMs,
      }),
    ).toBe("alpha · 刚刚");
  });
});
