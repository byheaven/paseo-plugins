import { expect, test } from "bun:test";
import { createCanvasPresence } from "../client/presence";
import { authorTitles } from "../server/authors";
import type { PaseoApi } from "../server/workspace";
import type { PanelPlacement } from "../shared/settings";

function host(offline = false) {
  type Push = (snapshot: { active: string[]; placement: PanelPlacement }) => void;
  const feeds: { ids: string[]; push: Push; close: () => void; released: boolean }[] = [];
  const presence = createCanvasPresence({
    subscribe: ((_: unknown, { workspaceIds }: { workspaceIds: string[] }, push: Push, { onClosed }: { onClosed: () => void }) => {
      const feed = { ids: workspaceIds, push, close: onClosed, released: false };
      feeds.push(feed);
      if (offline) onClosed();
      return Object.assign(() => { feed.released = true; }, { ready: Promise.resolve() });
    }) as never,
  });
  return { feeds, presence };
}

test("100 workspaces share one feed, with host-local placement and no answers after last release", async () => {
  const a = host();
  const b = host(true);
  try {
    let changes = 0;
    const stops = Array.from({ length: 100 }, (_, i) => a.presence.watch(String(i), () => changes++));
    const stopOther = a.presence.watch("0", () => changes++);
    b.presence.watch("0", () => {});
    await Promise.resolve();
    expect(a.feeds).toHaveLength(1);
    expect(a.feeds[0]!.ids).toHaveLength(100);
    expect(b.feeds[0]!.released).toBe(true);
    const send = (placement: PanelPlacement) => a.feeds[0]!.push({ active: ["0"], placement });
    send("beside");
    send("beside");
    expect(changes).toBe(2);
    expect(b.presence.get("0")).toBeUndefined();
    stopOther();
    send("workspace");
    expect(changes).toBe(3);
    expect(a.presence.get("0")).toBe("workspace");
    for (const stop of stops) stop();
    expect(a.presence.get("0")).toBeUndefined();
    await Promise.resolve();
    expect(a.feeds[0]!.released).toBe(true);
    expect(a.feeds).toHaveLength(1);
  } finally {
    a.presence.dispose();
    b.presence.dispose();
  }
});

test("old arrivals, disconnects and removals cannot revive a closed or re-opened workspace", async () => {
  const { feeds, presence } = host();
  let changes = 0;
  const open = (id: string) => presence.watch(id, () => changes++);
  const stop = open("chat");
  await Promise.resolve();
  const stale = feeds[0]!;
  stale.push({ active: ["chat"], placement: "explorer" });
  stop();
  open("other")();
  open("chat");
  stale.push({ active: ["chat"], placement: "beside" });
  await Promise.resolve();
  stale.close();
  stale.push({ active: ["chat"], placement: "explorer" });
  expect(presence.get("chat")).toBeUndefined();
  const current = feeds[1]!;
  current.push({ active: ["chat"], placement: "beside" });
  expect(presence.get("chat")).toBe("beside");
  current.push({ active: [], placement: "beside" });
  expect(presence.get("chat")).toBeUndefined();
  presence.dispose();
  current.push({ active: ["chat"], placement: "beside" });
  expect(changes).toBe(3);
  expect(current.released).toBe(true);
});

test("version history resolves recent titles in bulk and looks up only missing authors", async () => {
  let reads = 0;
  const ids = Array.from({ length: 100 }, (_, i) => String(i));
  const paseo = { agents: {
    list: async () => {
      reads++;
      return { entries: ids.map((id) => ({ agent: { id, title: "New " + id } })) };
    },
    ref: (id: string) => ({ refresh: async () => { reads++; return { agent: { id, title: "Older" } }; } }),
  } } as unknown as PaseoApi;
  const titles = await authorTitles(paseo, [...ids, "missing"]);
  expect(reads).toBe(2);
  expect(titles.get("20")).toBe("New 20");
  expect(titles.get("missing")).toBe("Older");
});
