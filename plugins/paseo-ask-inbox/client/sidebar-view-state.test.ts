import { describe, expect, test } from "bun:test";
import { acquireInboxSidebarView, isInboxSidebarViewActive } from "./sidebar-view-state";

describe("sidebar-view-state", () => {
  test("hides duplicate header inbox while sidebar view is mounted and restores on unmount", () => {
    expect(isInboxSidebarViewActive()).toBe(false);

    const releaseFirst = acquireInboxSidebarView();
    expect(isInboxSidebarViewActive()).toBe(true);

    const releaseSecond = acquireInboxSidebarView();
    expect(isInboxSidebarViewActive()).toBe(true);

    releaseFirst();
    releaseFirst();
    expect(isInboxSidebarViewActive()).toBe(true);

    releaseSecond();
    expect(isInboxSidebarViewActive()).toBe(false);
  });
});
