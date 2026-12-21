import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { PluginWorkspaceLayout, PluginWorkspaceLayoutState } from "@getpaseo/plugin/client";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import en from "../client/locales/en.json";
import {
  canonicalDesignKey,
  designPanelIdentity,
  openDesignInSiblingTab,
  registerMountedDesignTab,
} from "../client/layout-helper";
import { handOffToTab, listenTabHandoff } from "../client/open";
import {
  type CanvasApi,
  type CatalogDesignEntry,
  type DesignCatalogSnapshot,
  mountCanvas,
  type Translate,
} from "../client/web/canvas";
import { buildMobileArtboardHtml } from "../client/web/mobile-runtime";
import { buildSrcdoc } from "../client/web/runtime";
import * as store from "../server/store";
import { captureDesignSnapshot, parseRemoteDesignBundle } from "../server/sync-bundle";
import { type PaseoApi, resolveRpcStorage } from "../server/workspace";
import {
  anchorRegionSchema,
  COMMENTS_FILE,
  commentsFileSchema,
  resolveRegionGeometry,
} from "../shared/design";
import { commentsPrompt } from "../shared/prompts";
import { PROTOCOL_MARK } from "../shared/runtime-protocol";
import { DEFAULT_DESIGN_CANVAS_CONFIG } from "../shared/settings";

const THEME = {
  surface0: "#ffffff",
  surface1: "#f5f5f5",
  surface2: "#eaeaea",
  border: "#dddddd",
  foreground: "#111111",
  foregroundMuted: "#666666",
  accent: "#d97757",
  accentForeground: "#ffffff",
  statusInfo: "#3b82f6",
  statusSuccess: "#16a34a",
  statusWarning: "#d97706",
  statusDanger: "#dc2626",
};

const dict = en as Record<string, string>;
const t: Translate = (key, values) =>
  (dict[key] ?? key).replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k: string) => values?.[k] ?? "");

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let tempRoot: string;
let activeWin: Window | null = null;
let activeDestroy: (() => void) | null = null;

beforeEach(async () => {
  tempRoot = await mkdtemp(path.join(tmpdir(), "dc-b1-b2-"));
});

afterEach(async () => {
  if (activeDestroy) {
    activeDestroy();
    activeDestroy = null;
  }
  if (activeWin) {
    activeWin.happyDOM.close();
    activeWin = null;
  }
  await rm(tempRoot, { recursive: true, force: true });
});

async function seedDesign(storageRoot: string, slug: string, title: string): Promise<void> {
  const dir = path.join(storageRoot, slug);
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, "design.json"),
    `${JSON.stringify(
      {
        version: 1,
        title,
        kind: "prototype",
        artboards: [{ id: "main", title: "Main", file: "main.html", width: 400, height: 600 }],
      },
      null,
      2,
    )}\n`,
  );
  await writeFile(
    path.join(dir, "main.html"),
    '<!doctype html><html><body><div data-dc-id="card"><img data-dc-id="shot" src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==" style="width:300px;height:400px" /></div></body></html>\n',
  );
}

describe("B1: region anchor schema, comments.json v1/v2 protection, sync roundtrip & prompts", () => {
  test("validates point and box regions strictly and rejects invalid shapes", () => {
    expect(anchorRegionSchema.safeParse({ kind: "point", x: 0.42, y: 0.68 }).success).toBe(true);
    expect(anchorRegionSchema.safeParse({ kind: "box", x: 0.1, y: 0.2, width: 0.5, height: 0.4 }).success).toBe(true);
    expect(anchorRegionSchema.safeParse({ kind: "point", x: 0.5, y: 0.5, width: 0.2 }).success).toBe(false);
    expect(anchorRegionSchema.safeParse({ kind: "box", x: 0.1, y: 0.2 }).success).toBe(false);
    expect(anchorRegionSchema.safeParse({ kind: "box", x: 0.8, y: 0.2, width: 0.5, height: 0.2 }).success).toBe(false);
    expect(anchorRegionSchema.safeParse({ kind: "point", x: -0.1, y: 0.5 }).success).toBe(false);
  });

  test("writes comments.json v1 without regions, upgrades to v2 with region, survives sync bundle roundtrip, and formats prompt", async () => {
    await store.initCanvas(tempRoot);
    await seedDesign(tempRoot, "atlas", "AMIO Atlas");

    const plain = await store.addComment(
      tempRoot,
      "atlas",
      "Tighten card radius",
      {
        artboardId: "main",
        dcId: "card",
        path: "body > div:nth-of-type(1)",
        tag: "div",
        text: "Card",
        html: '<div data-dc-id="card"></div>',
        rect: { x: 10, y: 20, width: 300, height: 400 },
      },
      1000,
    );
    const v1Raw = JSON.parse(await readFile(path.join(tempRoot, "atlas", COMMENTS_FILE), "utf8"));
    expect(v1Raw.version).toBe(1);

    const pointComment = await store.addComment(
      tempRoot,
      "atlas",
      "Swap this badge icon",
      {
        artboardId: "main",
        dcId: "shot",
        path: "body > div:nth-of-type(1) > img:nth-of-type(1)",
        tag: "img",
        text: "",
        html: '<img data-dc-id="shot">',
        rect: { x: 120, y: 260, width: 24, height: 24 },
        region: { kind: "point", x: 0.42, y: 0.68 },
      },
      2000,
    );
    const boxComment = await store.addComment(
      tempRoot,
      "atlas",
      "Rebalance illustration crop",
      {
        artboardId: "main",
        dcId: "shot",
        path: "body > div:nth-of-type(1) > img:nth-of-type(1)",
        tag: "img",
        text: "",
        html: '<img data-dc-id="shot">',
        rect: { x: 64, y: 116, width: 132, height: 96 },
        region: { kind: "box", x: 0.18, y: 0.24, width: 0.44, height: 0.24 },
      },
      3000,
    );

    const v2Raw = JSON.parse(await readFile(path.join(tempRoot, "atlas", COMMENTS_FILE), "utf8"));
    expect(v2Raw.version).toBe(2);
    expect(commentsFileSchema.parse(v2Raw).comments).toHaveLength(3);

    // Sync bundle roundtrip preserves v2 and both regions cleanly.
    const snapshot = await captureDesignSnapshot(tempRoot, "atlas");
    const parsed = parseRemoteDesignBundle("atlas", snapshot.files);
    expect(parsed.comments.version).toBe(2);
    expect(parsed.comments.comments.find((c) => c.id === pointComment.id)?.anchor.region).toEqual({
      kind: "point",
      x: 0.42,
      y: 0.68,
    });
    expect(parsed.comments.comments.find((c) => c.id === boxComment.id)?.anchor.region).toEqual({
      kind: "box",
      x: 0.18,
      y: 0.24,
      width: 0.44,
      height: 0.24,
    });

    // Prompt formatting includes readable normalized coordinates.
    const prompt = commentsPrompt("atlas", snapshot.manifest, [plain, pointComment, boxComment], tempRoot);
    expect(prompt).toContain("Region: point (42%, 68%) within element");
    expect(prompt).toContain("Region: box (x=18%..62%, y=24%..48%) within element");

    // Removing all region comments safely downgrades back to v1.
    await store.deleteComment(tempRoot, "atlas", pointComment.id);
    await store.deleteComment(tempRoot, "atlas", boxComment.id);
    const backToV1 = JSON.parse(await readFile(path.join(tempRoot, "atlas", COMMENTS_FILE), "utf8"));
    expect(backToV1.version).toBe(1);
  });

  test("resolveRegionGeometry projects onto resized elements and falls back cleanly when element is absent", () => {
    const pt = resolveRegionGeometry(
      { x: 100, y: 200, width: 200, height: 400 },
      { kind: "point", x: 0.25, y: 0.5 },
      { x: 0, y: 0, width: 10, height: 10 },
    );
    expect(pt.pinX).toBe(150);
    expect(pt.pinY).toBe(400);
    expect(pt.boxRect).toBeNull();

    const bx = resolveRegionGeometry(
      { x: 100, y: 200, width: 200, height: 400 },
      { kind: "box", x: 0.1, y: 0.25, width: 0.5, height: 0.25 },
      { x: 0, y: 0, width: 10, height: 10 },
    );
    expect(bx.boxRect).toEqual({ x: 120, y: 300, width: 100, height: 100 });
    expect(bx.pinX).toBe(220);
    expect(bx.pinY).toBe(300);

    const fallback = resolveRegionGeometry(
      null,
      { kind: "box", x: 0.1, y: 0.25, width: 0.5, height: 0.25 },
      { x: 50, y: 60, width: 80, height: 40 },
    );
    expect(fallback.boxRect).toEqual({ x: 50, y: 60, width: 80, height: 40 });
    expect(fallback.pinX).toBe(130);
    expect(fallback.pinY).toBe(60);
  });
});

describe("B1: desktop & mobile runtime free-pin, marquee box, click suppression & pinch lock", () => {
  test("desktop runtime supports image point click, marquee box over overlay, click suppression, and cancel safety", () => {
    const raw = `<!doctype html><html><body>
      <div class="frame" data-dc-id="phone-1" style="position:relative;width:300px;height:400px">
        <img id="shot" data-dc-id="shot-1" src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==" style="width:300px;height:400px" />
        <div id="hit-btn" data-dc-id="shot-1-btn">Submit</div>
      </div>
    </body></html>`;
    const built = buildSrcdoc(raw);
    const win = new Window({ url: "http://localhost/" });
    activeWin = win;
    const posted: Array<Record<string, unknown>> = [];
    Object.defineProperty(win, "parent", {
      value: { postMessage: (msg: Record<string, unknown>) => posted.push(msg) },
      configurable: true,
    });
    win.document.open();
    win.document.write(built);
    win.document.close();

    const img = win.document.getElementById("shot")!;
    const hitBtn = win.document.getElementById("hit-btn")!;
    const frame = win.document.querySelector(".frame")!;
    img.getBoundingClientRect = () =>
      ({ left: 20, top: 40, width: 300, height: 400, right: 320, bottom: 440, x: 20, y: 40, toJSON: () => ({}) }) as DOMRect;
    frame.getBoundingClientRect = () =>
      ({ left: 20, top: 40, width: 300, height: 400, right: 320, bottom: 440, x: 20, y: 40, toJSON: () => ({}) }) as DOMRect;
    hitBtn.getBoundingClientRect = () =>
      ({ left: 40, top: 60, width: 100, height: 40, right: 140, bottom: 100, x: 40, y: 60, toJSON: () => ({}) }) as DOMRect;
    (win.document as unknown as { elementsFromPoint: (x: number, y: number) => unknown[] }).elementsFromPoint = () => [
      hitBtn,
      img,
      frame,
    ];

    const scriptEl = win.document.querySelector("script")!;
    win.eval(scriptEl.textContent!);
    win.dispatchEvent(
      new win.MessageEvent("message", {
        source: win.parent as never,
        data: { mark: PROTOCOL_MARK, type: "mode", mode: "comment" },
      }),
    );

    const PE = (win as unknown as { PointerEvent?: typeof win.MouseEvent }).PointerEvent ?? win.MouseEvent;
    const makePointer = (type: string, x: number, y: number, pointerId = 1) => {
      const ev = new PE(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 });
      Object.defineProperty(ev, "pointerId", { value: pointerId, configurable: true });
      return ev;
    };

    // 1. Clean click on semantic UIKit overlay picks the semantic node (no region) and swallows synthetic click.
    hitBtn.dispatchEvent(makePointer("pointerdown", 70, 80, 1));
    hitBtn.dispatchEvent(makePointer("pointerup", 71, 81, 1));
    hitBtn.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true, clientX: 71, clientY: 81 }));
    let picks = posted.filter((m) => m.type === "pick");
    expect(picks).toHaveLength(1);
    expect((picks[0]!.picked as { dcId?: string; region?: unknown }).dcId).toBe("shot-1-btn");
    expect((picks[0]!.picked as { region?: unknown }).region).toBeUndefined();

    // 2. Clean click directly on <img> drops normalized point pin inside the image.
    img.dispatchEvent(makePointer("pointerdown", 170, 240, 2));
    img.dispatchEvent(makePointer("pointerup", 170, 240, 2));
    picks = posted.filter((m) => m.type === "pick");
    expect(picks).toHaveLength(2);
    expect((picks[1]!.picked as { dcId?: string; region?: unknown }).dcId).toBe("shot-1");
    expect((picks[1]!.picked as { region?: unknown }).region).toEqual({ kind: "point", x: 0.5, y: 0.5 });

    // 3. Drag marquee starting over hitBtn anchors box to underlying <img> and ignores trailing click.
    hitBtn.dispatchEvent(makePointer("pointerdown", 50, 80, 3));
    hitBtn.dispatchEvent(makePointer("pointermove", 200, 280, 3));
    hitBtn.dispatchEvent(makePointer("pointerup", 200, 280, 3));
    hitBtn.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true, clientX: 200, clientY: 280 }));
    picks = posted.filter((m) => m.type === "pick");
    expect(picks).toHaveLength(3);
    expect((picks[2]!.picked as { dcId?: string; region?: unknown }).dcId).toBe("shot-1");
    expect((picks[2]!.picked as { region?: unknown }).region).toEqual({
      kind: "box",
      x: 0.1,
      y: 0.1,
      width: 0.5,
      height: 0.5,
    });

    // 4. pointercancel during marquee commits nothing.
    hitBtn.dispatchEvent(makePointer("pointerdown", 50, 80, 4));
    hitBtn.dispatchEvent(makePointer("pointermove", 180, 220, 4));
    hitBtn.dispatchEvent(makePointer("pointercancel", 180, 220, 4));
    expect(posted.filter((m) => m.type === "pick")).toHaveLength(3);
  });

  test("mobile runtime supports tap-point on image, box-mode drag, and pinch-lock prevents stray box on lift", () => {
    const raw = `<!doctype html><html><body>
      <img id="shot" data-dc-id="shot-m" src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==" style="width:300px;height:400px" />
    </body></html>`;
    const built = buildMobileArtboardHtml(raw, {
      instanceId: "mob-1",
      width: 390,
      height: 600,
      stageBackground: "#111111",
    });

    const win = new Window({ url: "http://localhost/" });
    activeWin = win;
    const posted: Array<Record<string, unknown>> = [];
    Object.defineProperty(win, "parent", {
      value: { postMessage: (msg: Record<string, unknown>) => posted.push(msg) },
      configurable: true,
    });
    win.document.open();
    win.document.write(built);
    win.document.close();

    const img = win.document.getElementById("shot")!;
    win.document.body.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 390, height: 600, right: 390, bottom: 600, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
    img.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 300, height: 400, right: 300, bottom: 400, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
    (win.document as unknown as { elementFromPoint: () => unknown }).elementFromPoint = () => img;
    (win.document as unknown as { elementsFromPoint: () => unknown[] }).elementsFromPoint = () => [img];

    const runtimeEl = win.document.querySelector("script[data-dc-mobile-runtime]")!;
    win.eval(runtimeEl.textContent!);

    const PE = (win as unknown as { PointerEvent?: typeof win.MouseEvent }).PointerEvent ?? win.MouseEvent;
    const makePointer = (type: string, x: number, y: number, pointerId: number) => {
      const ev = new PE(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 });
      Object.defineProperty(ev, "pointerId", { value: pointerId, configurable: true });
      return ev;
    };

    // Switch to comment mode + tap tool -> tap inside image captures normalized point.
    win.dispatchEvent(
      new win.MessageEvent("message", {
        data: { mark: PROTOCOL_MARK, instanceId: "mob-1", type: "mode", mode: "comment" },
      }),
    );
    img.dispatchEvent(makePointer("pointerdown", 150, 200, 1));
    img.dispatchEvent(makePointer("pointerup", 150, 200, 1));
    let picks = posted.filter((m) => m.type === "pick");
    expect(picks).toHaveLength(1);
    expect((picks[0]!.picked as { region?: unknown }).region).toEqual({ kind: "point", x: 0.5, y: 0.5 });

    // Switch to box sub-tool -> single-finger drag draws marquee box.
    win.dispatchEvent(
      new win.MessageEvent("message", {
        data: { mark: PROTOCOL_MARK, instanceId: "mob-1", type: "comment-tool", tool: "box" },
      }),
    );
    img.dispatchEvent(makePointer("pointerdown", 30, 40, 2));
    img.dispatchEvent(makePointer("pointermove", 180, 240, 2));
    img.dispatchEvent(makePointer("pointerup", 180, 240, 2));
    picks = posted.filter((m) => m.type === "pick");
    expect(picks).toHaveLength(2);
    expect((picks[1]!.picked as { region?: unknown }).region).toEqual({
      kind: "box",
      x: 0.1,
      y: 0.1,
      width: 0.5,
      height: 0.5,
    });

    // Pinch-to-box safety: 2nd finger down cancels box and lifting fingers one by one never emits a stray pick.
    img.dispatchEvent(makePointer("pointerdown", 50, 50, 10));
    img.dispatchEvent(makePointer("pointermove", 80, 80, 10));
    img.dispatchEvent(makePointer("pointerdown", 140, 140, 11));
    img.dispatchEvent(makePointer("pointermove", 160, 160, 11));
    img.dispatchEvent(makePointer("pointerup", 160, 160, 11));
    img.dispatchEvent(makePointer("pointermove", 110, 110, 10));
    img.dispatchEvent(makePointer("pointerup", 110, 110, 10));
    expect(posted.filter((m) => m.type === "pick")).toHaveLength(2);
  });
});

describe("B2: multi-tab identity, same-pane sibling opening, storage safety & full-catalog picker", () => {
  test("designPanelIdentity separates default namespace from a slug named 'default' and scopes sibling worktrees", () => {
    expect(designPanelIdentity({})).toBe("default");
    expect(designPanelIdentity({ slug: "default" })).toBe("design:local:default");
    expect(designPanelIdentity({ slug: "atlas", sourceWorkspaceId: "wks_b" })).toBe("design:ws:wks_b:atlas");
    expect(designPanelIdentity({ slug: "atlas", storageKey: "arch-123" })).toBe("design:sk:arch-123:atlas");
  });

  test("openDesignInSiblingTab opens in same pane, deduplicates even default tabs, and handOffToTab isolates sibling tabs", () => {
    const openedCalls: Array<{ target: unknown; opts: unknown }> = [];
    const focusedTabs: string[] = [];
    const state: PluginWorkspaceLayoutState = {
      focusedPaneId: "main-1",
      focusedTabId: "tab-chat",
      explorer: { visible: true },
      panes: [
        { id: "main-1", kind: "main", tabIds: ["tab-chat"], activeTabId: "tab-chat" },
        { id: "explorer-1", kind: "explorer", tabIds: ["tab-default"], activeTabId: "tab-default" },
      ],
      tabs: [
        { id: "tab-chat", paneId: "main-1", panelId: "paseo/agent", params: { agentId: "agt_1" }, locations: ["workspace"], title: "Chat", modified: false },
        { id: "tab-default", paneId: "explorer-1", panelId: "paseo-design-canvas/design", params: {}, locations: ["explorer", "workspace"], title: "Alpha", modified: false },
      ],
    };
    const layout = {
      workspaceId: "wks_1",
      get: () => state,
      open(target: unknown, opts: unknown) {
        openedCalls.push({ target, opts });
        return { tabId: "tab-beta", paneId: "explorer-1" };
      },
      focus(tabId: string) {
        focusedTabs.push(tabId);
      },
      move: () => ({ tabId: "tab-beta", paneId: "explorer-1" }),
      close() {},
      closePane() {},
      explorer: { show() {}, hide() {}, toggle() {} },
      subscribe: () => () => {},
    } as unknown as PluginWorkspaceLayout;

    // Register the parameterless `"default"` tab as currently showing `alpha`.
    const unregister = registerMountedDesignTab("tab-default", {
      workspaceId: "wks_1",
      canonicalKey: canonicalDesignKey({ slug: "alpha", panelWorkspaceId: "wks_1" }),
      slug: "alpha",
    });
    try {
      // Requesting `alpha` coalesces onto the already-open `"default"` tab instead of duplicating!
      const reused = openDesignInSiblingTab(layout, {
        currentTabId: "tab-beta",
        currentWorkspaceId: "wks_1",
        slug: "alpha",
        title: "Alpha",
      });
      expect(reused.reused).toBe(true);
      expect(reused.tabId).toBe("tab-default");
      expect(focusedTabs).toEqual(["tab-default"]);
      expect(openedCalls).toHaveLength(0);

      // Requesting `beta` opens a new sibling tab in the SAME explorer pane with title param.
      const created = openDesignInSiblingTab(layout, {
        currentTabId: "tab-default",
        currentWorkspaceId: "wks_1",
        slug: "beta",
        title: "Beta Design",
      });
      expect(created.reused).toBe(false);
      expect(openedCalls).toHaveLength(1);
      expect(openedCalls[0]).toEqual({
        target: { panelId: "design", params: { slug: "beta", title: "Beta Design" } },
        opts: { placement: { type: "explorer" }, intent: "reveal" },
      });
    } finally {
      unregister();
    }

    // Targeted tab handoff never clobbers sibling tabs.
    const tab1Events: string[] = [];
    const tab2Events: string[] = [];
    const stop1 = listenTabHandoff("tab-1", (h) => tab1Events.push(h.kind === "design" ? h.slug : "new"));
    const stop2 = listenTabHandoff("tab-2", (h) => tab2Events.push(h.kind === "design" ? h.slug : "new"));
    handOffToTab("tab-2", { kind: "design", slug: "beta", remoteOpened: true });
    expect(tab1Events).toEqual([]);
    expect(tab2Events).toEqual(["beta"]);
    stop1();
    stop2();
  });

  test("resolveRpcStorage rejects conflicting workspaceId and storageKey inputs", async () => {
    const wsDir = path.join(tempRoot, "repo-a");
    await mkdir(wsDir, { recursive: true });
    const fakePaseo = {
      workspaces: {
        ref: () => ({
          directory: wsDir,
          name: "repo-a",
          projectId: "prj_1",
          refresh: async () => ({
            workspaceDirectory: wsDir,
            projectRootPath: wsDir,
            projectId: "prj_1",
            projectDisplayName: "AMIO",
            projectKind: "git",
            name: "repo-a",
          }),
        }),
        list: async () => ({ entries: [] }),
      },
    } as unknown as PaseoApi;

    await expect(
      resolveRpcStorage(
        fakePaseo,
        { workspaceId: "wks_a", storageKey: "unrelated-other-storage-deadbeef" },
        { ...DEFAULT_DESIGN_CANVAS_CONFIG, externalStorageRoot: path.join(tempRoot, "ext") },
      ),
    ).rejects.toThrow(/Conflicting storage targets/);
  });

  test("desktop full-catalog picker shows all projects, isolates rename/delete to current storage, delegates openCatalogDesign, and protects pinnedSlug", async () => {
    await store.initCanvas(tempRoot);
    await seedDesign(tempRoot, "alpha", "Alpha Local");

    const openedEntries: CatalogDesignEntry[] = [];
    const catalog: DesignCatalogSnapshot = {
      currentProjectKey: "prj:amio",
      groups: [
        {
          projectKey: "prj:amio",
          label: "AMIO",
          isCurrentProject: true,
          designs: [
            {
              cardId: "local:ws1:alpha",
              slug: "alpha",
              designId: "d-alpha001",
              title: "Alpha Local",
              source: "local",
              projectKey: "prj:amio",
              projectLabel: "AMIO",
              projectActiveWorkspaceId: "wks_1",
              isCurrentProject: true,
              isCurrentStorage: true,
              workspaceId: "wks_1",
              storageKey: "sk-1",
              directory: tempRoot,
              workspaceName: "main-wt",
              repositoryId: "amio-love/amio",
              remoteCommit: null,
              remoteContentDigest: null,
              pinned: false,
              archived: false,
              artboards: 1,
              openComments: 0,
              error: null,
            },
            {
              cardId: "remote:amio:journey",
              slug: "amio-app-user-journey",
              designId: "d-journey1",
              title: "AMIO Journey (Remote)",
              source: "remote",
              projectKey: "prj:amio",
              projectLabel: "AMIO",
              projectActiveWorkspaceId: "wks_1",
              isCurrentProject: true,
              isCurrentStorage: false,
              workspaceId: null,
              storageKey: null,
              directory: null,
              workspaceName: null,
              repositoryId: "amio-love/amio",
              remoteCommit: "abcdef1",
              remoteContentDigest: null,
              pinned: false,
              archived: false,
              artboards: 4,
              openComments: 0,
              error: null,
            },
          ],
        },
        {
          projectKey: "prj:workflow",
          label: "Workflow",
          isCurrentProject: false,
          designs: [
            {
              cardId: "local:ws2:alpha",
              slug: "alpha",
              designId: "d-wf001",
              title: "Workflow Alpha",
              source: "local",
              projectKey: "prj:workflow",
              projectLabel: "Workflow",
              projectActiveWorkspaceId: "wks_2",
              isCurrentProject: false,
              isCurrentStorage: false,
              workspaceId: "wks_2",
              storageKey: "sk-2",
              directory: "/tmp/wf",
              workspaceName: "wf-main",
              repositoryId: null,
              remoteCommit: null,
              remoteContentDigest: null,
              pinned: false,
              archived: false,
              artboards: 2,
              openComments: 0,
              error: null,
            },
          ],
        },
      ],
    };

    const titles: Array<string | null> = [];
    const api: CanvasApi = {
      listDesigns: async () => ({
        initialized: true,
        storagePath: tempRoot,
        readOnly: false,
        designs: [await store.summarize(tempRoot, "alpha")],
        version: await store.listVersion(tempRoot),
      }),
      listAllDesigns: async () => catalog,
      openCatalogDesign: async (entry) => {
        openedEntries.push(entry);
      },
      getDesign: (slug) => store.viewDesign(tempRoot, slug, { readOnly: false }),
      getDesignVersion: (slug) => store.designVersion(tempRoot, slug),
      addComment: (slug, body, anchor) => store.addComment(tempRoot, slug, body, anchor, Date.now()),
      updateComment: (slug, id, patch) => store.editComment(tempRoot, slug, id, patch, Date.now()),
      deleteComment: (slug, id) => store.deleteComment(tempRoot, slug, id),
      markSent: (slug, ids) => store.markSent(tempRoot, slug, ids, Date.now()),
      moveElement: (slug, artboardId, dcId, style, expected) =>
        store.moveElement(tempRoot, slug, artboardId, dcId, style, expected),
      editText: (slug, artboardId, target, before, after, expected) =>
        store.editText(tempRoot, slug, artboardId, target, before, after, expected),
      saveTweaks: (slug, values) => store.saveTweaks(tempRoot, slug, values),
      moveArtboard: (slug, artboardId, position) => store.moveArtboard(tempRoot, slug, artboardId, position),
      sendToAgent: async () => {},
      renameDesign: async () => {},
      deleteDesign: async () => "",
      exportDesign: async () => ({ fileName: "x.zip", base64: "" }),
      importDesign: async () => ({ slug: "alpha", title: "Alpha", kept: [] }),
      pickZip: async () => null,
    };

    const win = new Window({ url: "http://localhost/" });
    activeWin = win;
    const host = win.document.createElement("div") as unknown as HTMLElement;
    Object.defineProperty(host, "clientWidth", { value: 1100 });
    Object.defineProperty(host, "clientHeight", { value: 700 });
    win.document.body.append(host as never);

    let switchedOwner = false;
    const handle = mountCanvas({
      host,
      t,
      api,
      theme: THEME,
      initialSlug: "alpha",
      pinnedSlug: "alpha",
      siblingWorkspaceNotice: { workspaceName: "other-wt", onOpenWorkspace: () => { switchedOwner = true; } },
      onTitleChange: (next) => titles.push(next),
      onSlugChange: () => {},
      pollMs: 60_000,
    });
    activeDestroy = () => handle.destroy();
    await wait(60);

    expect(titles).toContain("Alpha Local");
    const siblingBar = host.querySelector<HTMLElement>('[data-testid="design-canvas-sibling-bar"]')!;
    expect(siblingBar.hidden).toBe(false);
    siblingBar.querySelector<HTMLButtonElement>("button")!.click();
    expect(switchedOwner).toBe(true);

    // Open dropdown menu and wait for catalog load.
    host.querySelector<HTMLButtonElement>('[data-testid="design-canvas-picker"]')!.click();
    await wait(40);

    const menu = host.querySelector<HTMLElement>('[data-testid="design-canvas-menu"]')!;
    const groups = [...menu.querySelectorAll(".dc-menu-group")].map((el) => el.textContent);
    expect(groups).toEqual(["AMIO", "Workflow"]);

    // Only the current-storage item (`Alpha Local`) exposes a `...` row actions button (prevents cross-storage delete/rename!).
    const items = [...menu.querySelectorAll<HTMLElement>(".dc-menu-item[data-design]")];
    expect(items).toHaveLength(3);
    expect(items[0]!.querySelector(".dc-more")).toBeTruthy();
    expect(items[1]!.querySelector(".dc-more")).toBeNull();
    expect(items[2]!.querySelector(".dc-more")).toBeNull();

    // Clicking the remote same-project entry delegates to openCatalogDesign.
    items[1]!.querySelector<HTMLButtonElement>(".dc-menu-pick")!.click();
    await wait(20);
    expect(openedEntries.map((e) => e.cardId)).toEqual(["remote:amio:journey"]);
  });

  test("regression (Codex review): rejects v1+region, clamps marquee overflow, preserves mobile drag across poll, guards F2 & local workspaceId, updates sibling bar & remote menu live", async () => {
    // 1. commentsFileSchema rejects version 1 containing region anchors.
    const badV1 = {
      version: 1,
      nextNumber: 2,
      comments: [
        {
          id: "c-abcd",
          number: 1,
          body: "Check",
          status: "pending",
          createdAt: 1,
          anchor: {
            artboardId: "main",
            path: "body > img:nth-of-type(1)",
            tag: "img",
            text: "",
            html: "<img>",
            rect: { x: 10, y: 10, width: 20, height: 20 },
            region: { kind: "point", x: 0.5, y: 0.5 },
          },
        },
      ],
    };
    expect(commentsFileSchema.safeParse(badV1).success).toBe(false);

    // 2. Desktop marquee crossing left/top edge clamps BOTH endpoints cleanly (50..150 over left=70,width=100 -> x=0, width=0.8).
    {
      const raw = '<!doctype html><html><body><img id="pic" data-dc-id="pic" src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==" /></body></html>';
      const win = new Window({ url: "http://localhost/" });
      activeWin = win;
      const posted: Array<Record<string, unknown>> = [];
      Object.defineProperty(win, "parent", {
        value: { postMessage: (msg: Record<string, unknown>) => posted.push(msg) },
        configurable: true,
      });
      win.document.open();
      win.document.write(buildSrcdoc(raw));
      win.document.close();
      const pic = win.document.getElementById("pic")!;
      pic.getBoundingClientRect = () =>
        ({ left: 70, top: 80, width: 100, height: 100, right: 170, bottom: 180, x: 70, y: 80, toJSON: () => ({}) }) as DOMRect;
      (win.document as unknown as { elementsFromPoint: () => unknown[] }).elementsFromPoint = () => [pic];
      win.eval(win.document.querySelector("script")!.textContent!);
      win.dispatchEvent(new win.MessageEvent("message", { source: win.parent as never, data: { mark: PROTOCOL_MARK, type: "mode", mode: "comment" } }));
      const PE = (win as unknown as { PointerEvent?: typeof win.MouseEvent }).PointerEvent ?? win.MouseEvent;
      const mp = (type: string, x: number, y: number) => {
        const ev = new PE(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 });
        Object.defineProperty(ev, "pointerId", { value: 7, configurable: true });
        return ev;
      };
      pic.dispatchEvent(mp("pointerdown", 50, 60));
      pic.dispatchEvent(mp("pointermove", 150, 140));
      pic.dispatchEvent(mp("pointerup", 150, 140));
      const picked = posted.find((m) => m.type === "pick")?.picked as { region?: { x: number; y: number; width: number; height: number }; rect?: { x: number; width: number } };
      expect(picked.region).toEqual({ kind: "box", x: 0, y: 0, width: 0.8, height: 0.6 });
      expect(picked.rect?.x).toBe(70);
      expect(picked.rect?.width).toBe(80);
      win.happyDOM.close();
      activeWin = null;
    }

    // 3. Mobile drag survives redundant same-mode & same-tool poll messages.
    {
      const raw = '<!doctype html><html><body><img id="pic" data-dc-id="pic" src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==" /></body></html>';
      const win = new Window({ url: "http://localhost/" });
      activeWin = win;
      const posted: Array<Record<string, unknown>> = [];
      Object.defineProperty(win, "parent", {
        value: { postMessage: (msg: Record<string, unknown>) => posted.push(msg) },
        configurable: true,
      });
      win.document.open();
      win.document.write(buildMobileArtboardHtml(raw, { instanceId: "m-poll", width: 390, height: 600, stageBackground: "#111" }));
      win.document.close();
      const pic = win.document.getElementById("pic")!;
      win.document.body.getBoundingClientRect = () =>
        ({ left: 0, top: 0, width: 390, height: 600, right: 390, bottom: 600, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
      pic.getBoundingClientRect = () =>
        ({ left: 70, top: 80, width: 100, height: 100, right: 170, bottom: 180, x: 70, y: 80, toJSON: () => ({}) }) as DOMRect;
      (win.document as unknown as { elementsFromPoint: () => unknown[] }).elementsFromPoint = () => [pic];
      win.eval(win.document.querySelector("script[data-dc-mobile-runtime]")!.textContent!);
      win.dispatchEvent(new win.MessageEvent("message", { data: { mark: PROTOCOL_MARK, instanceId: "m-poll", type: "mode", mode: "comment" } }));
      win.dispatchEvent(new win.MessageEvent("message", { data: { mark: PROTOCOL_MARK, instanceId: "m-poll", type: "comment-tool", tool: "box" } }));
      const PE = (win as unknown as { PointerEvent?: typeof win.MouseEvent }).PointerEvent ?? win.MouseEvent;
      const mp = (type: string, x: number, y: number) => {
        const ev = new PE(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 });
        Object.defineProperty(ev, "pointerId", { value: 9, configurable: true });
        return ev;
      };
      pic.dispatchEvent(mp("pointerdown", 50, 60));
      pic.dispatchEvent(mp("pointermove", 150, 140));
      // Simulate mid-drag poll re-syncing identical mode/tool!
      win.dispatchEvent(new win.MessageEvent("message", { data: { mark: PROTOCOL_MARK, instanceId: "m-poll", type: "mode", mode: "comment" } }));
      win.dispatchEvent(new win.MessageEvent("message", { data: { mark: PROTOCOL_MARK, instanceId: "m-poll", type: "comment-tool", tool: "box" } }));
      pic.dispatchEvent(mp("pointerup", 150, 140));
      const picked = posted.find((m) => m.type === "pick")?.picked as { region?: { kind: string; x: number; y: number; width: number; height: number } };
      expect(picked?.region).toEqual({ kind: "box", x: 0, y: 0, width: 0.8, height: 0.6 });
      win.happyDOM.close();
      activeWin = null;
    }

    // 4. Mounted tab registry is authoritative (does not fall through to stale tab.params after mobile in-place switch).
    {
      const state: PluginWorkspaceLayoutState = {
        focusedPaneId: "main-1",
        focusedTabId: "tab-1",
        explorer: { visible: true },
        panes: [{ id: "explorer-1", kind: "explorer", tabIds: ["tab-1"], activeTabId: "tab-1" }],
        tabs: [
          { id: "tab-1", paneId: "explorer-1", panelId: "paseo-design-canvas/design", params: { slug: "alpha" }, locations: ["explorer"], title: "Alpha", modified: false },
        ],
      };
      const opened: unknown[] = [];
      const layout = {
        workspaceId: "wks_A",
        get: () => state,
        open(tArg: unknown) {
          opened.push(tArg);
          return { tabId: "tab-2", paneId: "explorer-1" };
        },
        focus() {},
        move: () => ({ tabId: "tab-2", paneId: "explorer-1" }),
        close() {},
        closePane() {},
        explorer: { show() {}, hide() {}, toggle() {} },
        subscribe: () => () => {},
      } as unknown as PluginWorkspaceLayout;
      const unreg = registerMountedDesignTab("tab-1", {
        workspaceId: "wks_A",
        canonicalKey: canonicalDesignKey({ slug: "alpha", sourceWorkspaceId: "wks_B" }),
        slug: "alpha",
      });
      try {
        // Tab-1 currently shows wks_B/alpha, so opening wks_A/alpha must NOT falsely coalesce onto tab-1!
        const res = openDesignInSiblingTab(layout, {
          currentTabId: "tab-1",
          currentWorkspaceId: "wks_A",
          slug: "alpha",
          title: "Alpha A",
        });
        expect(res.reused).toBe(false);
        expect(opened).toHaveLength(1);
      } finally {
        unreg();
      }
    }

    // 5. F2 on cross-project same-slug row never renames local design; local click preserves workspaceId; setSiblingWorkspaceNotice & onRemoteRefreshed update live without closing menu.
    {
      await store.initCanvas(tempRoot);
      await seedDesign(tempRoot, "alpha", "Local Alpha");
      await seedDesign(tempRoot, "beta", "Local Beta");
      const opened: CatalogDesignEntry[] = [];
      let pushRemoteFresh: ((fresh: DesignCatalogSnapshot) => void) | undefined;
      const baseCatalog: DesignCatalogSnapshot = {
        currentProjectKey: "prj:amio",
        groups: [
          {
            projectKey: "prj:amio",
            label: "AMIO",
            isCurrentProject: true,
            designs: [
              {
                cardId: "l1", slug: "alpha", designId: "d-a1", title: "Local Alpha", source: "local",
                projectKey: "prj:amio", projectLabel: "AMIO", projectActiveWorkspaceId: "wks_1",
                isCurrentProject: true, isCurrentStorage: true, workspaceId: "wks_1", storageKey: "sk1",
                directory: tempRoot, workspaceName: "wt1", repositoryId: "amio-love/amio",
                remoteCommit: null, remoteContentDigest: null, pinned: false, archived: false, artboards: 1, openComments: 0, error: null,
              },
              {
                cardId: "l2", slug: "beta", designId: "d-b1", title: "Local Beta", source: "local",
                projectKey: "prj:amio", projectLabel: "AMIO", projectActiveWorkspaceId: "wks_1",
                isCurrentProject: true, isCurrentStorage: true, workspaceId: "wks_1", storageKey: "sk1",
                directory: tempRoot, workspaceName: "wt1", repositoryId: "amio-love/amio",
                remoteCommit: null, remoteContentDigest: null, pinned: false, archived: false, artboards: 1, openComments: 0, error: null,
              },
            ],
          },
          {
            projectKey: "prj:other",
            label: "Other",
            isCurrentProject: false,
            designs: [
              {
                cardId: "o1", slug: "alpha", designId: "d-o1", title: "Other Alpha", source: "local",
                projectKey: "prj:other", projectLabel: "Other", projectActiveWorkspaceId: "wks_2",
                isCurrentProject: false, isCurrentStorage: false, workspaceId: "wks_2", storageKey: "sk2",
                directory: "/tmp/o", workspaceName: "wt2", repositoryId: null,
                remoteCommit: null, remoteContentDigest: null, pinned: false, archived: false, artboards: 1, openComments: 0, error: null,
              },
            ],
          },
        ],
      };

      const win = new Window({ url: "http://localhost/" });
      activeWin = win;
      const host = win.document.createElement("div") as unknown as HTMLElement;
      Object.defineProperty(host, "clientWidth", { value: 1100 });
      Object.defineProperty(host, "clientHeight", { value: 700 });
      win.document.body.append(host as never);

      const handle = mountCanvas({
        host,
        t,
        theme: THEME,
        initialSlug: "alpha",
        onSlugChange: () => {},
        pollMs: 60_000,
        api: {
          listDesigns: async () => ({
            initialized: true,
            storagePath: tempRoot,
            workspaceId: "wks_1",
            readOnly: false,
            designs: [await store.summarize(tempRoot, "alpha"), await store.summarize(tempRoot, "beta")],
            version: await store.listVersion(tempRoot),
          }),
          listAllDesigns: async (opts) => {
            pushRemoteFresh = opts?.onRemoteRefreshed;
            return baseCatalog;
          },
          openCatalogDesign: async (entry) => {
            opened.push(entry);
          },
          getDesign: (s) => store.viewDesign(tempRoot, s, { readOnly: false }),
          getDesignVersion: (s) => store.designVersion(tempRoot, s),
          addComment: (s, b, a) => store.addComment(tempRoot, s, b, a, Date.now()),
          updateComment: (s, id, p) => store.editComment(tempRoot, s, id, p, Date.now()),
          deleteComment: (s, id) => store.deleteComment(tempRoot, s, id),
          markSent: (s, ids) => store.markSent(tempRoot, s, ids, Date.now()),
          moveElement: (s, a, d, st, e) => store.moveElement(tempRoot, s, a, d, st, e),
          editText: (s, a, tg, b, af, e) => store.editText(tempRoot, s, a, tg, b, af, e),
          saveTweaks: (s, v) => store.saveTweaks(tempRoot, s, v),
          moveArtboard: (s, a, p) => store.moveArtboard(tempRoot, s, a, p),
          sendToAgent: async () => {},
          renameDesign: async () => {},
          deleteDesign: async () => "",
          exportDesign: async () => ({ fileName: "x.zip", base64: "" }),
          importDesign: async () => ({ slug: "alpha", title: "Alpha", kept: [] }),
          pickZip: async () => null,
        },
      });
      activeDestroy = () => handle.destroy();
      await wait(60);

      host.querySelector<HTMLButtonElement>('[data-testid="design-canvas-picker"]')!.click();
      await wait(40);
      const menu = host.querySelector<HTMLElement>('[data-testid="design-canvas-menu"]')!;

      // Updating sibling notice keeps menu open!
      handle.setSiblingWorkspaceNotice?.({ workspaceName: "Friendly Name", onOpenWorkspace: () => {} });
      expect(host.querySelector('[data-testid="design-canvas-menu"]')).toBe(menu);

      // Remote refresh callback adds newly discovered remote design right into the open menu!
      pushRemoteFresh?.({
        ...baseCatalog,
        groups: [
          {
            ...baseCatalog.groups[0]!,
            designs: [
              ...baseCatalog.groups[0]!.designs,
              {
                cardId: "r-new", slug: "fresh-remote", designId: "d-r9", title: "Fresh Remote", source: "remote",
                projectKey: "prj:amio", projectLabel: "AMIO", projectActiveWorkspaceId: "wks_1",
                isCurrentProject: true, isCurrentStorage: false, workspaceId: null, storageKey: null,
                directory: null, workspaceName: null, repositoryId: "amio-love/amio",
                remoteCommit: "1234567", remoteContentDigest: null, pinned: false, archived: false, artboards: 2, openComments: 0, error: null,
              },
            ],
          },
          baseCatalog.groups[1]!,
        ],
      });
      expect(menu.textContent).toContain("Fresh Remote");

      // Pressing F2 on cross-project `Other Alpha` (same slug `alpha`) must NOT enter rename mode!
      const otherPick = menu.querySelector<HTMLButtonElement>('[data-card-id="o1"] .dc-menu-pick')!;
      otherPick.focus();
      menu.dispatchEvent(new win.KeyboardEvent("keydown", { key: "F2", bubbles: true }) as never);
      expect(menu.querySelector(".dc-menu-field")).toBeNull();

      // Clicking local `Local Beta` preserves exact `workspaceId: "wks_1"` (never turns into orphaned storageKey!).
      const betaPick = menu.querySelector<HTMLButtonElement>('[data-design="beta"] .dc-menu-pick')!;
      betaPick.click();
      await wait(20);
      expect(opened).toHaveLength(1);
      expect(opened[0]!.workspaceId).toBe("wks_1");
    }
  });
});
