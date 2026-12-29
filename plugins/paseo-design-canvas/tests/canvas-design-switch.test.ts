import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import en from "../client/locales/en.json";
import { type CanvasApi, mountCanvas, type Translate } from "../client/web/canvas";
import * as store from "../server/store";
import { PROTOCOL_MARK } from "../shared/runtime-protocol";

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

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 2000, stepMs = 10): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await wait(stepMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

// Valid 1x1 PNG bytes for real uploadAsset validation.
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

const ALPHA_HTML = '<!doctype html><html><body><div data-dc-id="hero" style="position: relative; left: 0px;">Alpha</div></body></html>\n';
const BETA_HTML = '<!doctype html><html><body><div data-dc-id="hero" style="position: relative; left: 99px;">Beta</div></body></html>\n';
const GAMMA_HTML = '<!doctype html><html><body><div data-dc-id="hero" style="position: relative; left: 11px;">Gamma</div></body></html>\n';

let tempDir: string;
let activeWin: Window | null = null;
let activeDestroy: (() => void) | null = null;

async function writeDesignFixture(
  storageRoot: string,
  slug: string,
  opts: { title: string; html: string; tweakSize?: number; x?: number; y?: number },
): Promise<void> {
  const dir = path.join(storageRoot, slug);
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, "design.json"),
    `${JSON.stringify(
      {
        version: 1,
        title: opts.title,
        kind: "prototype",
        artboards: [
          {
            id: "main",
            title: "Main",
            file: "main.html",
            width: 390,
            height: 600,
            ...(opts.x !== undefined ? { x: opts.x } : {}),
            ...(opts.y !== undefined ? { y: opts.y } : {}),
          },
        ],
        tweaks: [{ id: "size", label: "Size", type: "range", var: "--size", min: 8, max: 120, step: 1, unit: "px", default: 16 }],
      },
      null,
      2,
    )}\n`,
  );
  await writeFile(path.join(dir, "main.html"), opts.html);
  if (opts.tweakSize !== undefined) {
    await store.saveTweaks(storageRoot, slug, { size: opts.tweakSize });
  }
}

interface DeferredGate {
  release(): void;
  promise: Promise<void>;
}

function createGate(): DeferredGate {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { release, promise };
}

interface DiskHooks {
  beforeGetDesign?: (slug: string, callIndex: number) => Promise<void>;
  beforeMoveElement?: (slug: string) => Promise<void>;
  beforeEditText?: (slug: string) => Promise<void>;
  beforeSaveTweaks?: (slug: string) => Promise<void>;
  beforeMoveArtboard?: (slug: string) => Promise<void>;
  beforeUploadAsset?: (slug: string) => Promise<void>;
  beforeDeleteDesign?: (slug: string) => Promise<void>;
  pickImage?: () => Promise<File | null>;
}

function createDiskApi(storageRoot: string, hooks?: DiskHooks): CanvasApi {
  const getDesignCounts = new Map<string, number>();
  return {
    listDesigns: async () => {
      const slugs = await store.listSlugs(storageRoot);
      const designs = await Promise.all(slugs.map((s) => store.summarize(storageRoot, s)));
      const version = await store.listVersion(storageRoot);
      return { initialized: true, storagePath: storageRoot, readOnly: false, designs, version };
    },
    getDesign: async (slug) => {
      const count = (getDesignCounts.get(slug) ?? 0) + 1;
      getDesignCounts.set(slug, count);
      await hooks?.beforeGetDesign?.(slug, count);
      return store.viewDesign(storageRoot, slug, { readOnly: false });
    },
    getDesignVersion: (slug) => store.designVersion(storageRoot, slug),
    addComment: (slug, body, anchor) => store.addComment(storageRoot, slug, body, anchor, Date.now()),
    updateComment: (slug, id, patch) => store.editComment(storageRoot, slug, id, patch, Date.now()),
    deleteComment: (slug, id) => store.deleteComment(storageRoot, slug, id),
    markSent: (slug, ids) => store.markSent(storageRoot, slug, ids, Date.now()),
    moveElement: async (slug, artboardId, dcId, style, expected) => {
      await hooks?.beforeMoveElement?.(slug);
      return store.moveElement(storageRoot, slug, artboardId, dcId, style, expected);
    },
    editText: async (slug, artboardId, target, before, after, expected) => {
      await hooks?.beforeEditText?.(slug);
      return store.editText(storageRoot, slug, artboardId, target, before, after, expected);
    },
    saveTweaks: async (slug, values) => {
      await hooks?.beforeSaveTweaks?.(slug);
      return store.saveTweaks(storageRoot, slug, values);
    },
    moveArtboard: async (slug, artboardId, position) => {
      await hooks?.beforeMoveArtboard?.(slug);
      return store.moveArtboard(storageRoot, slug, artboardId, position);
    },
    uploadAsset: async (slug, input) => {
      await hooks?.beforeUploadAsset?.(slug);
      return store.uploadAsset(storageRoot, slug, {
        ...input,
        data: Buffer.from(input.base64, "base64"),
      });
    },
    removeInsertedImage: (slug, artboardId, dcId, expected) =>
      store.removeInsertedImage(storageRoot, slug, artboardId, dcId, expected),
    pickImage: hooks?.pickImage,
    sendToAgent: async () => {},
    startDesign: async () => {},
    renameDesign: async (slug, title) => {
      await store.renameDesign(storageRoot, slug, title);
    },
    deleteDesign: async (slug) => {
      await hooks?.beforeDeleteDesign?.(slug);
      return (await store.trashDesign(storageRoot, slug, Date.now())).trashedTo;
    },
    exportDesign: async (slug) => {
      const out = await store.exportDesign(storageRoot, slug);
      return { fileName: out.fileName, base64: out.zip.toString("base64") };
    },
    importDesign: async (base64) => store.importDesign(storageRoot, Buffer.from(base64, "base64")),
    pickZip: async () => null,
  };
}

function dispatchRuntime(win: Window, host: HTMLElement, payload: Record<string, unknown>): void {
  const frame = host.querySelector<HTMLIFrameElement>("iframe.dc-board-frame");
  if (!frame?.contentWindow) throw new Error("Expected mounted artboard iframe");
  // Elements move in Move only, and every design opens in Preview. Text may arrive later than that: leaving Move ends its edit.
  if (payload.type === "moved") chooseMove(win, host);
  const event = new win.MessageEvent("message", {
    data: { mark: PROTOCOL_MARK, ...payload },
    source: frame.contentWindow as never,
  });
  win.dispatchEvent(event as never);
}

function chooseMove(win: Window, host: HTMLElement): void {
  const root = host.querySelector<HTMLElement>('[data-testid="design-canvas"]')!;
  root.dispatchEvent(new win.KeyboardEvent("keydown", { key: "v", bubbles: true }) as never);
}

function pressUndo(win: Window, host: HTMLElement, shiftKey = false): void {
  const root = host.querySelector<HTMLElement>('[data-testid="design-canvas"]')!;
  root.dispatchEvent(
    new win.KeyboardEvent("keydown", { key: shiftKey ? "Z" : "z", metaKey: true, shiftKey, bubbles: true }) as never,
  );
}

async function waitForBoardContent(host: HTMLElement, text: string): Promise<void> {
  await waitFor(() => {
    const frame = host.querySelector<HTMLIFrameElement>("iframe.dc-board-frame");
    return Boolean(frame && frame.srcdoc.includes(text));
  });
}

async function mountOnDisk(
  storageRoot: string,
  hooks?: DiskHooks,
  opts?: { pollMs?: number; initialAgents?: Array<{ id: string; title: string; provider: string; model: string | null; status: "idle" | "running"; updatedAt: null }> },
) {
  const win = new Window({ url: "http://localhost/" });
  activeWin = win;
  const host = win.document.createElement("div") as unknown as HTMLElement;
  Object.defineProperty(host, "clientWidth", { value: 1100 });
  Object.defineProperty(host, "clientHeight", { value: 700 });
  win.document.body.append(host as never);

  // The file is visible before the store finishes rendering and the canvas updates its undo stack.
  const moves = new Map<string, Promise<unknown>>();
  const api = createDiskApi(storageRoot, hooks);
  const moveElement = api.moveElement;
  api.moveElement = (...args) => {
    const result = moveElement(...args);
    moves.set(args[0], result);
    return result;
  };
  async function waitForMove(slug: string, left: number) {
    await waitFor(() => moves.has(slug));
    await moves.get(slug);
    moves.delete(slug);
    await setImmediate();
    expect(await readFile(path.join(storageRoot, slug, "main.html"), "utf8")).toContain(`left: ${left}px`);
  }
  async function expectNoMove() {
    await setImmediate();
    expect([...moves.keys()]).toEqual([]);
  }

  const handle = mountCanvas({
    host,
    t,
    api,
    theme: THEME,
    initialSlug: "alpha",
    initialAgents: opts?.initialAgents,
    initialActiveLeftAgentId: opts?.initialAgents?.[0]?.id ?? null,
    onSlugChange: () => {},
    pollMs: opts?.pollMs ?? 60_000,
  });
  activeDestroy = () => handle.destroy();
  await waitForBoardContent(host, "Alpha");
  return { win, host, handle, waitForMove, expectNoMove };
}

beforeEach(async () => {
  tempDir = await mkdtemp(path.join(tmpdir(), "dc-switch-"));
  await store.initCanvas(tempDir);
  await writeDesignFixture(tempDir, "alpha", { title: "Alpha", html: ALPHA_HTML, x: 40, y: 40 });
  await writeDesignFixture(tempDir, "beta", { title: "Beta", html: BETA_HTML, tweakSize: 77, x: 200, y: 200 });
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
  await rm(tempDir, { recursive: true, force: true });
});

test("a design opens in Preview, also when switched to, and keeps the chosen tool while it stays open", async () => {
  const { win, host, handle } = await mountOnDisk(tempDir, undefined, { pollMs: 20 });
  const root = host.querySelector<HTMLElement>('[data-testid="design-canvas"]')!;
  const lit = () => [...host.querySelectorAll<HTMLElement>("[data-tool].dc-on")].map((node) => node.dataset.tool);
  const press = (key: string) => root.dispatchEvent(new win.KeyboardEvent("keydown", { key, bubbles: true }) as never);
  expect(lit()).toEqual(["preview"]);

  press("c");
  await writeFile(path.join(tempDir, "alpha", "main.html"), ALPHA_HTML.replace("Alpha", "Alpha changed"));
  await waitForBoardContent(host, "Alpha changed");
  expect(lit()).toEqual(["comment"]);
  press("Escape");
  expect(lit()).toEqual(["preview"]);

  press("v");
  handle.select("beta");
  await waitForBoardContent(host, "Beta");
  expect(lit()).toEqual(["preview"]);
});

describe("canvas design-switch edit, tweak, and undo/redo identity isolation", () => {
  test("T1: Cmd+Z after switching designs never edits the newly selected design on disk", async () => {
    const { win, host, handle, waitForMove, expectNoMove } = await mountOnDisk(tempDir);

    dispatchRuntime(win, host, {
      type: "moved",
      dcId: "hero",
      before: { left: "0px" },
      after: { left: "50px" },
    });
    await waitForMove("alpha", 50);

    handle.select("beta");
    await waitForBoardContent(host, "Beta");

    const betaBefore = await readFile(path.join(tempDir, "beta", "main.html"), "utf8");
    pressUndo(win, host);
    await expectNoMove();

    expect(await readFile(path.join(tempDir, "beta", "main.html"), "utf8")).toBe(betaBefore);
    expect(await readFile(path.join(tempDir, "alpha", "main.html"), "utf8")).toContain("left: 50px");
  });

  test("T2: Cmd+Shift+Z (redo) after switching designs never edits the newly selected design on disk", async () => {
    const { win, host, handle, waitForMove, expectNoMove } = await mountOnDisk(tempDir);

    dispatchRuntime(win, host, {
      type: "moved",
      dcId: "hero",
      before: { left: "0px" },
      after: { left: "50px" },
    });
    await waitForMove("alpha", 50);

    pressUndo(win, host, false);
    await waitForMove("alpha", 0);

    handle.select("beta");
    await waitForBoardContent(host, "Beta");

    const betaBefore = await readFile(path.join(tempDir, "beta", "main.html"), "utf8");
    pressUndo(win, host, true);
    await expectNoMove();

    expect(await readFile(path.join(tempDir, "beta", "main.html"), "utf8")).toBe(betaBefore);
    expect(await readFile(path.join(tempDir, "alpha", "main.html"), "utf8")).toContain("left: 0px");
  });

  test("T3: changing a tweak and switching within 400ms saves alpha and preserves beta tweaks on disk and in UI", async () => {
    const gate = createGate();
    let alphaSaveStarted = false;
    const { win, host, handle } = await mountOnDisk(tempDir, {
      beforeSaveTweaks: async (slug) => {
        if (slug === "alpha") {
          alphaSaveStarted = true;
          await gate.promise;
        }
      },
    });

    const tweaksTab = host.querySelector<HTMLButtonElement>('button[data-side="tweaks"]')!;
    tweaksTab.click();
    const range = host.querySelector<HTMLInputElement>('.dc-tweak[data-tweak="size"] input[type="range"]')!;
    range.value = "33";
    range.dispatchEvent(new win.Event("input", { bubbles: true }) as never);

    handle.select("beta");
    await waitForBoardContent(host, "Beta");

    expect(alphaSaveStarted).toBe(true);
    const betaRange = host.querySelector<HTMLInputElement>('.dc-tweak[data-tweak="size"] input[type="range"]')!;
    expect(betaRange.value).toBe("77");

    gate.release();
    await waitFor(async () => (await store.readTweakValues(tempDir, "alpha")).size === 33);
    await wait(450);

    expect(await store.readTweakValues(tempDir, "beta")).toEqual({ size: 77 });
    expect(await store.readTweakValues(tempDir, "alpha")).toEqual({ size: 33 });
  });

  test("T4: pending move flushed on switch writes to alpha (distinct or identical HTML) with no conflict toast", async () => {
    // 4a: distinct HTML
    {
      const { win, host, handle } = await mountOnDisk(tempDir);
      const betaBefore = await readFile(path.join(tempDir, "beta", "main.html"), "utf8");

      dispatchRuntime(win, host, {
        type: "moved",
        dcId: "hero",
        before: { left: "0px" },
        after: { left: "50px" },
      });
      await wait(40);
      handle.select("beta");
      await waitForBoardContent(host, "Beta");
      await waitFor(async () => (await readFile(path.join(tempDir, "alpha", "main.html"), "utf8")).includes("left: 50px"));

      expect(await readFile(path.join(tempDir, "beta", "main.html"), "utf8")).toBe(betaBefore);
      expect(host.querySelector(".dc-toast")?.textContent ?? "").not.toContain("changed on disk");

      handle.destroy();
      activeDestroy = null;
      win.happyDOM.close();
      activeWin = null;
    }

    // 4b: byte-identical HTML across alpha and beta
    await writeFile(path.join(tempDir, "alpha", "main.html"), ALPHA_HTML);
    await writeFile(path.join(tempDir, "beta", "main.html"), ALPHA_HTML);
    {
      const { win, host, handle } = await mountOnDisk(tempDir);

      dispatchRuntime(win, host, {
        type: "moved",
        dcId: "hero",
        before: { left: "0px" },
        after: { left: "64px" },
      });
      await wait(40);
      handle.select("beta");
      await waitFor(async () => (await readFile(path.join(tempDir, "alpha", "main.html"), "utf8")).includes("left: 64px"));
      await wait(280);

      expect(await readFile(path.join(tempDir, "beta", "main.html"), "utf8")).toBe(ALPHA_HTML);
      expect(host.querySelector(".dc-toast")?.textContent ?? "").not.toContain("changed on disk");
    }
  });

  test("T5: undoing an artboard position move after switching never modifies beta design.json", async () => {
    const { win, host, handle } = await mountOnDisk(tempDir);
    chooseMove(win, host);
    const label = host.querySelector<HTMLElement>(".dc-board-label")!;
    label.setPointerCapture = () => {};

    label.dispatchEvent(new win.PointerEvent("pointerdown", { button: 0, clientX: 100, clientY: 100, pointerId: 1, bubbles: true }) as never);
    label.dispatchEvent(new win.PointerEvent("pointermove", { button: 0, clientX: 160, clientY: 140, pointerId: 1, bubbles: true }) as never);
    label.dispatchEvent(new win.PointerEvent("pointerup", { button: 0, clientX: 160, clientY: 140, pointerId: 1, bubbles: true }) as never);
    await waitFor(async () => (await store.readManifest(tempDir, "alpha")).manifest?.artboards[0]?.x !== 40);
    await wait(20);

    handle.select("beta");
    await waitForBoardContent(host, "Beta");

    const betaManifestBefore = await readFile(path.join(tempDir, "beta", "design.json"), "utf8");
    pressUndo(win, host);
    await wait(80);

    expect(await readFile(path.join(tempDir, "beta", "design.json"), "utf8")).toBe(betaManifestBefore);
  });

  test("T6: an in-flight write resolving after a design switch never pushes onto the new design's undo stack", async () => {
    const gate = createGate();
    let alphaWriteStarted = false;
    const { win, host, handle, waitForMove } = await mountOnDisk(tempDir, {
      beforeMoveElement: async (slug) => {
        if (slug === "alpha") {
          alphaWriteStarted = true;
          await gate.promise;
        }
      },
    });

    dispatchRuntime(win, host, {
      type: "moved",
      dcId: "hero",
      before: { left: "0px" },
      after: { left: "50px" },
    });
    await waitFor(() => alphaWriteStarted);

    // Switch to beta and make a real edit on beta so beta has its own undo entry.
    handle.select("beta");
    await waitForBoardContent(host, "Beta");

    dispatchRuntime(win, host, {
      type: "moved",
      dcId: "hero",
      before: { left: "99px" },
      after: { left: "123px" },
    });
    await waitForMove("beta", 123);

    // Now release alpha's in-flight write; it must NOT land on top of beta's undo stack.
    gate.release();
    await waitForMove("alpha", 50);

    // First Cmd+Z in beta must undo beta's own edit (123px -> 99px), not alpha's (50px -> 0px).
    pressUndo(win, host);
    await waitForMove("beta", 99);
    expect(await readFile(path.join(tempDir, "beta", "main.html"), "utf8")).not.toContain("left: 0px");
  });

  test("T7: rapid alpha -> beta -> alpha awaits flushed writes, keeps visit #2 undo stack clean, and preserves single-design undo", async () => {
    const moveGate = createGate();
    const tweakGate = createGate();
    let alphaMoves = 0;
    const { win, host, handle, waitForMove, expectNoMove } = await mountOnDisk(tempDir, {
      beforeMoveElement: async (slug) => {
        if (slug === "alpha" && alphaMoves++ === 0) await moveGate.promise;
      },
      beforeSaveTweaks: async (slug) => {
        if (slug === "alpha") await tweakGate.promise;
      },
    });

    const tweaksTab = host.querySelector<HTMLButtonElement>('button[data-side="tweaks"]')!;
    tweaksTab.click();
    const range = host.querySelector<HTMLInputElement>('.dc-tweak[data-tweak="size"] input[type="range"]')!;
    range.value = "44";
    range.dispatchEvent(new win.Event("input", { bubbles: true }) as never);

    dispatchRuntime(win, host, {
      type: "moved",
      dcId: "hero",
      before: { left: "0px" },
      after: { left: "80px" },
    });

    handle.select("beta");
    await waitFor(() => alphaMoves === 1);
    handle.select("alpha");

    moveGate.release();
    tweakGate.release();
    await waitForMove("alpha", 80);
    await waitForBoardContent(host, "left: 80px");
    expect(await store.readTweakValues(tempDir, "alpha")).toEqual({ size: 44 });
    const reloadedRange = host.querySelector<HTMLInputElement>('.dc-tweak[data-tweak="size"] input[type="range"]')!;
    expect(reloadedRange.value).toBe("44");

    // H5 check: visit #1's flushed move must NOT have resurfaced on visit #2's undo stack.
    pressUndo(win, host, false);
    await expectNoMove();
    expect(await readFile(path.join(tempDir, "alpha", "main.html"), "utf8")).toContain("left: 80px");

    // Control: normal single-design move + undo + redo works in visit #2.
    dispatchRuntime(win, host, {
      type: "moved",
      dcId: "hero",
      before: { left: "80px" },
      after: { left: "110px" },
    });
    await waitForMove("alpha", 110);

    pressUndo(win, host, false);
    await waitForMove("alpha", 80);

    pressUndo(win, host, true);
    await waitForMove("alpha", 110);
  });

  test("H1: image picker returning after design switch does not write to new design, and selection clears on switch", async () => {
    const pickerGate = createGate();
    const { win, host, handle } = await mountOnDisk(tempDir, {
      pickImage: async () => {
        await pickerGate.promise;
        return new win.File([TINY_PNG], "shot.png", { type: "image/png" }) as unknown as File;
      },
    });

    const insertBtn = host.querySelector<HTMLButtonElement>('[data-testid="design-canvas-insert-image"]')!;
    insertBtn.click();
    await wait(20);

    handle.select("beta");
    await waitForBoardContent(host, "Beta");

    pickerGate.release();
    await wait(80);

    expect(await readFile(path.join(tempDir, "alpha", "main.html"), "utf8")).not.toContain("<img");
    expect(await readFile(path.join(tempDir, "beta", "main.html"), "utf8")).not.toContain("<img");
  });

  test("H2: old tweak slider cannot overwrite beta tweaks while beta is still loading", async () => {
    const betaLoadGate = createGate();
    let betaLoadStarted = false;
    const { win, host, handle } = await mountOnDisk(tempDir, {
      beforeGetDesign: async (slug) => {
        if (slug === "beta") {
          betaLoadStarted = true;
          await betaLoadGate.promise;
        }
      },
    });

    const tweaksTab = host.querySelector<HTMLButtonElement>('button[data-side="tweaks"]')!;
    tweaksTab.click();
    const oldRange = host.querySelector<HTMLInputElement>('.dc-tweak[data-tweak="size"] input[type="range"]')!;

    handle.select("beta");
    await waitFor(() => betaLoadStarted);

    // Old slider must be torn down immediately and firing input on the detached node must be a no-op.
    expect(host.querySelector('.dc-tweak[data-tweak="size"] input[type="range"]')).toBeNull();
    oldRange.value = "38";
    oldRange.dispatchEvent(new win.Event("input", { bubbles: true }) as never);

    betaLoadGate.release();
    await waitForBoardContent(host, "Beta");
    await wait(450);

    expect(await store.readTweakValues(tempDir, "beta")).toEqual({ size: 77 });
    const betaRange = host.querySelector<HTMLInputElement>('.dc-tweak[data-tweak="size"] input[type="range"]')!;
    expect(betaRange.value).toBe("77");
  });

  test("H3 & M3: concurrent upload + text edit never deadlocks, and single-design inserted-image undo refreshes iframe", async () => {
    const uploadGate = createGate();
    let uploadStarted = false;
    const { win, host } = await mountOnDisk(tempDir, {
      beforeUploadAsset: async (slug) => {
        if (slug === "alpha") {
          uploadStarted = true;
          await uploadGate.promise;
        }
      },
      pickImage: async () => new win.File([TINY_PNG], "card.png", { type: "image/png" }) as unknown as File,
    });

    const insertBtn = host.querySelector<HTMLButtonElement>('[data-testid="design-canvas-insert-image"]')!;
    insertBtn.click();
    await waitFor(() => uploadStarted);

    // Queue a text edit on the same board while uploadAsset is still in flight.
    dispatchRuntime(win, host, {
      type: "text-edited",
      target: { dcId: "hero", path: [], index: 0 },
      before: "Alpha",
      after: "Alpha Edited",
    });

    uploadGate.release();
    await waitFor(async () => {
      const html = await readFile(path.join(tempDir, "alpha", "main.html"), "utf8");
      return html.includes("<img") && html.includes("Alpha Edited");
    });
    await waitForBoardContent(host, "Alpha Edited");

    // Undo text edit, then undo inserted image -> iframe srcdoc must also refresh (M3).
    await wait(20);
    pressUndo(win, host, false);
    await waitFor(async () => !(await readFile(path.join(tempDir, "alpha", "main.html"), "utf8")).includes("Alpha Edited"));
    await wait(20);
    pressUndo(win, host, false);
    await waitFor(async () => !(await readFile(path.join(tempDir, "alpha", "main.html"), "utf8")).includes("<img"));
    await waitFor(() => {
      const frame = host.querySelector<HTMLIFrameElement>("iframe.dc-board-frame");
      return Boolean(frame && !frame.srcdoc.includes("<img"));
    });
  });

  test("H4: stale in-flight getDesign response from visit #1 never overwrites fresh visit #2 after A -> B -> A", async () => {
    const stalePollGate = createGate();
    let secondAlphaGetStarted = false;
    const { win, host, handle } = await mountOnDisk(
      tempDir,
      {
        beforeGetDesign: async (slug, callIndex) => {
          // Call 1 = initial load of alpha; Call 2 = poll triggered after on-disk edit -> hold stale!
          if (slug === "alpha" && callIndex === 2) {
            secondAlphaGetStarted = true;
            await stalePollGate.promise;
          }
        },
      },
      { pollMs: 60 },
    );

    // Trigger a poll getDesign on alpha by modifying disk version outside the canvas.
    await store.saveTweaks(tempDir, "alpha", { size: 22 });
    await waitFor(() => secondAlphaGetStarted);

    // Now edit alpha locally, switch A -> B -> A so visit #2 loads fresh state (50px).
    dispatchRuntime(win, host, {
      type: "moved",
      dcId: "hero",
      before: { left: "0px" },
      after: { left: "50px" },
    });
    handle.select("beta");
    await waitForBoardContent(host, "Beta");
    handle.select("alpha");
    await waitForBoardContent(host, "left: 50px");

    // Release the stale poll getDesign from visit #1; visit #2 must keep 50px.
    stalePollGate.release();
    await wait(120);
    const frame = host.querySelector<HTMLIFrameElement>("iframe.dc-board-frame")!;
    expect(frame.srcdoc).toContain("left: 50px");
  });

  test("H6 & H7: failed delete restores pending edits; successful delete never errors or clobbers recreated slug", async () => {
    // H7: occupy .trash with a file so trashDesign fails with EEXIST/ENOTDIR.
    await writeFile(path.join(tempDir, ".trash"), "block");
    {
      const { win, host } = await mountOnDisk(tempDir);
      const tweaksTab = host.querySelector<HTMLButtonElement>('button[data-side="tweaks"]')!;
      tweaksTab.click();
      const range = host.querySelector<HTMLInputElement>('.dc-tweak[data-tweak="size"] input[type="range"]')!;
      range.value = "38";
      range.dispatchEvent(new win.Event("input", { bubbles: true }) as never);
      dispatchRuntime(win, host, {
        type: "moved",
        dcId: "hero",
        before: { left: "0px" },
        after: { left: "50px" },
      });

      // Open picker -> alpha row menu -> Delete -> Confirm
      host.querySelector<HTMLButtonElement>('[data-testid="design-canvas-picker"]')!.click();
      const alphaRow = host.querySelector<HTMLElement>('.dc-menu-item[data-design="alpha"]')!;
      alphaRow.querySelector<HTMLButtonElement>(".dc-more")!.click();
      host.querySelector<HTMLButtonElement>(".dc-row-menu .dc-menu-danger .dc-menu-pick")!.click();
      const confirmBtn = host.querySelector<HTMLButtonElement>('.dc-menu-item[data-design="alpha"] .dc-mini-danger')!;
      confirmBtn.click();

      // After failed delete, pending move and tweak must be restored and saved to disk.
      await waitFor(async () => (await readFile(path.join(tempDir, "alpha", "main.html"), "utf8")).includes("left: 50px"));
      await waitFor(async () => (await store.readTweakValues(tempDir, "alpha")).size === 38);

      activeDestroy?.();
      activeDestroy = null;
      win.happyDOM.close();
      activeWin = null;
    }

    // H6: remove .trash blocker; delete succeeds cleanly without tweak-save error even if edit attempted during delete.
    await rm(path.join(tempDir, ".trash"), { force: true });
    const deleteGate = createGate();
    let deleteStarted = false;
    {
      const { win, host } = await mountOnDisk(tempDir, {
        beforeDeleteDesign: async (slug) => {
          if (slug === "alpha") {
            deleteStarted = true;
            await deleteGate.promise;
          }
        },
      });
      const tweaksTab = host.querySelector<HTMLButtonElement>('button[data-side="tweaks"]')!;
      tweaksTab.click();
      const range = host.querySelector<HTMLInputElement>('.dc-tweak[data-tweak="size"] input[type="range"]')!;
      range.value = "55";
      range.dispatchEvent(new win.Event("input", { bubbles: true }) as never);

      host.querySelector<HTMLButtonElement>('[data-testid="design-canvas-picker"]')!.click();
      const alphaRow = host.querySelector<HTMLElement>('.dc-menu-item[data-design="alpha"]')!;
      alphaRow.querySelector<HTMLButtonElement>(".dc-more")!.click();
      host.querySelector<HTMLButtonElement>(".dc-row-menu .dc-menu-danger .dc-menu-pick")!.click();
      host.querySelector<HTMLButtonElement>('.dc-menu-item[data-design="alpha"] .dc-mini-danger')!.click();

      await waitFor(() => deleteStarted);
      // Editing while delete is in flight must be ignored.
      range.value = "66";
      range.dispatchEvent(new win.Event("input", { bubbles: true }) as never);

      deleteGate.release();
      await waitForBoardContent(host, "Beta");
      await wait(450);

      expect(host.querySelector(".dc-toast")?.textContent ?? "").not.toContain("Couldn't save");
    }
  });

  test("H8 & M1: blocked alpha tweak save never stalls beta save/reload, and destroy suppresses post-unmount toasts", async () => {
    await writeDesignFixture(tempDir, "gamma", { title: "Gamma", html: GAMMA_HTML });
    const alphaTweakGate = createGate();
    let alphaSaveStarted = false;
    const { win, host, handle } = await mountOnDisk(
      tempDir,
      {
        beforeSaveTweaks: async (slug) => {
          if (slug === "alpha") {
            alphaSaveStarted = true;
            await alphaTweakGate.promise;
          }
        },
      },
      {
        initialAgents: [{ id: "agt_1", title: "Agent", provider: "codex", model: "gpt", status: "idle", updatedAt: null }],
      },
    );

    const tweaksTab = host.querySelector<HTMLButtonElement>('button[data-side="tweaks"]')!;
    tweaksTab.click();
    const alphaRange = host.querySelector<HTMLInputElement>('.dc-tweak[data-tweak="size"] input[type="range"]')!;
    alphaRange.value = "30";
    alphaRange.dispatchEvent(new win.Event("input", { bubbles: true }) as never);

    handle.select("beta");
    await waitForBoardContent(host, "Beta");
    expect(alphaSaveStarted).toBe(true);

    // Edit beta tweak, switch beta -> gamma -> beta while alpha's tweak save is STILL blocked.
    const betaRange = host.querySelector<HTMLInputElement>('.dc-tweak[data-tweak="size"] input[type="range"]')!;
    betaRange.value = "81";
    betaRange.dispatchEvent(new win.Event("input", { bubbles: true }) as never);

    handle.select("gamma");
    await waitForBoardContent(host, "Gamma");
    handle.select("beta");
    await waitForBoardContent(host, "Beta");

    // Beta must save and reload to 81 immediately without waiting for alphaTweakGate!
    expect(await store.readTweakValues(tempDir, "beta")).toEqual({ size: 81 });
    expect(host.querySelector<HTMLInputElement>('.dc-tweak[data-tweak="size"] input[type="range"]')!.value).toBe("81");

    // M1: destroy while alpha's save is still blocked, then release -> no toast created on removed root.
    handle.destroy();
    activeDestroy = null;
    alphaTweakGate.release();
    await wait(60);
    expect(host.querySelector(".dc-toast")).toBeNull();
  });
});
