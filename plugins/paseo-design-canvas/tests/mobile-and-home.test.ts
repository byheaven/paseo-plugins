import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { forwardRef } from "react";
import en from "../client/locales/en.json";
import { isRenderableComponent } from "../client/layout-helper";
import { type CanvasApi, mountCanvas, type PersistedCommentDraft, type Translate } from "../client/web/canvas";
import { buildMobileArtboardHtml, normalizeResponsiveCssForArtboard } from "../client/web/mobile-runtime";
import {
  getCachedCoverDataUrl,
  prepareHtmlForCoverSnapshot,
  resolveCoverCacheDir,
  resolveCoverViewport,
} from "../server/cover-cache";
import { resolveRenderer } from "../server/png-renderer";
import * as store from "../server/store";
import { createDesignAgent, inspectDesignAgent, listWorkspaceAgents, type PaseoApi } from "../server/workspace";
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

const flush = () => new Promise((resolve) => setTimeout(resolve, 35));

let tempRoot: string;
let activeWin: Window | null = null;

beforeEach(async () => {
  tempRoot = await mkdtemp(path.join(tmpdir(), "dc-mobile-home-"));
});

afterEach(async () => {
  if (activeWin) {
    activeWin.happyDOM.close();
    activeWin = null;
  }
  await rm(tempRoot, { recursive: true, force: true });
});

describe("React forwardRef component detection", () => {
  test("recognizes forwardRef objects and function components, rejects undefined/null/primitives", () => {
    const Forwarded = forwardRef(() => null);
    const Fn = () => null;
    expect(typeof Forwarded).toBe("object");
    expect(isRenderableComponent(Forwarded)).toBe(true);
    expect(isRenderableComponent(Fn)).toBe(true);
    expect(isRenderableComponent(undefined)).toBe(false);
    expect(isRenderableComponent(null)).toBe(false);
    expect(isRenderableComponent("HtmlFrame")).toBe(false);
    expect(isRenderableComponent({})).toBe(false);
  });
});

describe("mobile-runtime: DOM preservation, responsive layout normalization, tweaks, gestures, and protocol safety", () => {
  test("evaluates responsive width media queries and vw units against declared artboard width", () => {
    const desktopHtml = `<!doctype html><html><head><style>
      .hero { width: 100vw; padding: 2vw; }
      @media (max-width: 600px) { .desktop-nav { display: none; } }
      @media (min-width: 1024px) { .grid { grid-template-columns: repeat(3, 1fr); } }
      @media (prefers-color-scheme: dark) { body { color: #eee; } }
    </style></head><body style="min-width: 50vw">Hi</body></html>`;

    const normalized = normalizeResponsiveCssForArtboard(desktopHtml, 1440, 900);
    expect(normalized).toContain("width: 1440.00px");
    expect(normalized).toContain("padding: 28.80px");
    expect(normalized).toContain("min-width: 720.00px");
    // max-width: 600px evaluates FALSE for 1440px -> disabled via `not all`
    expect(normalized).toMatch(/@media\s+not all\s*\{\s*\.desktop-nav/);
    // min-width: 1024px evaluates TRUE for 1440px -> enabled via `(min-width: 0px)`
    expect(normalized).toMatch(/@media\s+\(min-width: 0px\)\s*\{\s*\.grid/);
    // Non-width queries like prefers-color-scheme stay untouched
    expect(normalized).toContain("@media (prefers-color-scheme: dark)");
  });

  test("preserves body hierarchy, neutralizes versioned tweaks.css, isolates comment-mode pointers, and supports zoom-readable", () => {
    const raw = `<!doctype html><html><head>
      <style>:root { --accent: #112233; }</style>
      <style data-dc-href="tweaks.css?v=2">:root { --accent: #ff0000; }</style>
    </head><body>
      <main data-dc-id="hero"><button id="cta" data-dc-id="cta-btn">Go</button><a href="detail.html" id="next-link">Next</a></main>
    </body></html>`;

    const built = buildMobileArtboardHtml(raw, {
      instanceId: "inst-1",
      width: 2660,
      height: 1872,
      stageBackground: "#101012",
    });

    // Must not inject a duplicate CSP meta (Paseo HtmlFrame injects its own CSP)
    expect(built).not.toContain('http-equiv="Content-Security-Policy"');
    // Must keep original direct child under body (no wrapper div)
    expect(built).toContain('<body>\n      <main data-dc-id="hero">');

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

    const runtimeEl = win.document.querySelector("script[data-dc-mobile-runtime]");
    expect(runtimeEl?.textContent).toBeTruthy();
    win.eval(runtimeEl!.textContent!);

    // Ready handshake carries instanceId
    const ready = posted.find((m) => m.type === "ready");
    expect(ready?.mark).toBe(PROTOCOL_MARK);
    expect(ready?.instanceId).toBe("inst-1");

    // Wrong instanceId message must be ignored
    win.dispatchEvent(
      new win.MessageEvent("message", {
        data: { mark: PROTOCOL_MARK, instanceId: "wrong-inst", type: "tweaks", vars: { "--accent": "#00ff00" } },
      }),
    );
    expect(win.document.querySelector('style[data-dc-href="tweaks.css?v=2"]')?.textContent).toContain("#ff0000");

    // Authoritative tweaks snapshot takes over baked tweaks.css (even with ?v=2 query); empty reset restores author defaults
    win.dispatchEvent(
      new win.MessageEvent("message", {
        data: { mark: PROTOCOL_MARK, instanceId: "inst-1", type: "tweaks", vars: { "--accent": "#00ff00" } },
      }),
    );
    expect(win.document.querySelector('style[data-dc-href="tweaks.css?v=2"]')?.textContent).toBe("");
    expect(win.document.querySelector("style[data-dc-live-tweaks]")?.textContent).toContain("--accent: #00ff00;");

    win.dispatchEvent(
      new win.MessageEvent("message", {
        data: { mark: PROTOCOL_MARK, instanceId: "inst-1", type: "tweaks", vars: {} },
      }),
    );
    expect(win.document.querySelector('style[data-dc-href="tweaks.css?v=2"]')?.textContent).toBe("");
    expect(win.document.querySelector("style[data-dc-live-tweaks]")?.textContent).toBe("");

    // Preview mode intercepts .html artboard link clicks and posts navigate
    const link = win.document.getElementById("next-link")!;
    link.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(posted.some((m) => m.type === "navigate" && m.file === "detail.html")).toBe(true);

    // Comment mode isolates prototype pointerdown listeners and emits pick on clean tap (<=8px move)
    const cta = win.document.getElementById("cta")!;
    let prototypePointerDownFired = 0;
    cta.addEventListener("pointerdown", () => {
      prototypePointerDownFired += 1;
    });
    (win.document as unknown as { elementFromPoint: (x: number, y: number) => unknown }).elementFromPoint = () => cta;
    (win.document as unknown as { elementsFromPoint: (x: number, y: number) => unknown[] }).elementsFromPoint = () => [cta];
    win.dispatchEvent(
      new win.MessageEvent("message", {
        data: { mark: PROTOCOL_MARK, instanceId: "inst-1", type: "mode", mode: "comment" },
      }),
    );

    const PE = (win as unknown as { PointerEvent?: typeof win.MouseEvent }).PointerEvent ?? win.MouseEvent;
    const makePointer = (type: string, x: number, y: number, pointerId = 1) => {
      const ev = new PE(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 });
      Object.defineProperty(ev, "pointerId", { value: pointerId, configurable: true });
      return ev;
    };

    // Drag > 8px -> pan, must not emit pick or fire prototype pointerdown
    cta.dispatchEvent(makePointer("pointerdown", 100, 100, 1));
    cta.dispatchEvent(makePointer("pointermove", 140, 100, 1));
    cta.dispatchEvent(makePointer("pointerup", 140, 100, 1));
    expect(posted.filter((m) => m.type === "pick")).toHaveLength(0);
    expect(prototypePointerDownFired).toBe(0);

    // Clean tap -> immediately emits pick snapping to data-dc-id="cta-btn"
    cta.dispatchEvent(makePointer("pointerdown", 100, 100, 2));
    cta.dispatchEvent(makePointer("pointerup", 102, 101, 2));
    const picks = posted.filter((m) => m.type === "pick");
    expect(picks).toHaveLength(1);
    expect((picks[0]!.picked as { dcId?: string }).dcId).toBe("cta-btn");
    expect(prototypePointerDownFired).toBe(0);

    // zoom-readable zooms an ultra-wide artboard into readable scale and reports isFit=false
    win.dispatchEvent(
      new win.MessageEvent("message", {
        data: { mark: PROTOCOL_MARK, instanceId: "inst-1", type: "zoom-readable" },
      }),
    );
    const zoomEvents = posted.filter((m) => m.type === "zoom-state");
    const lastZoom = zoomEvents[zoomEvents.length - 1] as { zoom?: number; isFit?: boolean } | undefined;
    expect(lastZoom?.isFit).toBe(false);
    expect((lastZoom?.zoom ?? 0) >= 0.8).toBe(true);
  });
});

describe("cover-cache: symlink safety, true-viewport cover rendering, and disk caching", () => {
  test("refuses symlinked design-canvas-cache segment inside PASEO_HOME", async () => {
    const fakeHome = path.join(tempRoot, "home");
    const outside = path.join(tempRoot, "outside");
    await mkdir(fakeHome, { recursive: true });
    await mkdir(outside, { recursive: true });
    await symlink(outside, path.join(fakeHome, "design-canvas-cache"));

    await expect(resolveCoverCacheDir(fakeHome)).rejects.toThrow(/symlink/);
  });

  test("handles concurrent cold cover-cache directory initialization cleanly", async () => {
    const fakeHome = path.join(tempRoot, "concurrent-home");
    const results = await Promise.all([
      resolveCoverCacheDir(fakeHome),
      resolveCoverCacheDir(fakeHome),
      resolveCoverCacheDir(fakeHome),
    ]);
    expect(new Set(results).size).toBe(1);
  });

  test("preserves true artboard viewport width for responsive covers and strips scripts", () => {
    const vp = resolveCoverViewport(2660, 1872);
    expect(vp.viewportWidth).toBe(2660);
    expect(vp.viewportHeight).toBe(1872);
    expect(vp.deviceScaleFactor).toBe(0.5);

    const html = '<!doctype html><html><head></head><body style="width:2660px;min-height:1872px"><script>alert(1)</script><h1>Wide</h1></body></html>';
    const coverHtml = prepareHtmlForCoverSnapshot(html, 2660, 1872);
    expect(coverHtml).not.toContain("<script");
    expect(coverHtml).toContain("width: 2660px !important;");
    expect(coverHtml).toContain("height: 1872px !important;");
  });

  test(
    "renders cover PNG, caches to disk, and reads cached covers without a native browser",
    async () => {
      const renderer = await resolveRenderer();
      if (!renderer) return;
      const fakeHome = path.join(tempRoot, "paseo-home");
      await mkdir(fakeHome, { recursive: true });

      const html =
        '<!doctype html><html><head><style>body{margin:0;background:#1e293b;color:#fff;font:32px sans-serif;padding:40px}</style></head><body><h1>Cover OK</h1></body></html>';
      const first = await getCachedCoverDataUrl({
        storageRoot: path.join(tempRoot, "storage"),
        slug: "demo",
        artboardId: "overview",
        version: "ver-1",
        inlinedHtml: html,
        width: 1440,
        height: 900,
        paseoHome: fakeHome,
      });
      expect(first).toMatch(/^data:image\/png;base64,/);

      const second = await getCachedCoverDataUrl({
        storageRoot: path.join(tempRoot, "storage"),
        slug: "demo",
        artboardId: "overview",
        version: "ver-1",
        inlinedHtml: html,
        width: 1440,
        height: 900,
        paseoHome: fakeHome,
        chromeBinary: null,
      });
      expect(second).toBe(first);

      const third = await getCachedCoverDataUrl({
        storageRoot: path.join(tempRoot, "storage"),
        slug: "demo",
        artboardId: "overview",
        version: "ver-2",
        inlinedHtml: html,
        width: 1440,
        height: 900,
        paseoHome: fakeHome,
        chromeBinary: null,
      });
      if (renderer.kind === "host") expect(third).toMatch(/^data:image\/png;base64,/);
      else expect(third).toBeNull();
    },
    25_000,
  );
});

describe("concurrent comment safety, contentVersion separation, workspace inspection, and pagination", () => {
  test("bidirectional comment edit/send concurrency keeps edited comments pending", async () => {
    const dir = path.join(tempRoot, "alpha");
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, "design.json"),
      JSON.stringify({
        version: 1,
        title: "Alpha",
        kind: "prototype",
        artboards: [{ id: "main", title: "Main", file: "main.html", width: 390 }],
      }),
    );
    await writeFile(path.join(dir, "main.html"), "<!doctype html><body><button>Ok</button></body>");

    const anchor = {
      artboardId: "main",
      path: "body > button:nth-of-type(1)",
      tag: "button",
      text: "Ok",
      html: "<button>Ok</button>",
      rect: { x: 0, y: 0, width: 60, height: 30 },
    };
    const c1 = await store.addComment(tempRoot, "alpha", "Original one", anchor, 1000);
    const c2 = await store.addComment(tempRoot, "alpha", "Original two", anchor, 1001);

    // Order A: user edits c2 BEFORE markSent runs -> markSent skips c2
    await store.editComment(tempRoot, "alpha", c2.id, { body: "Edited two" }, 1002);
    const res = await store.markSent(tempRoot, "alpha", [c1.id, c2.id], 1005, {
      [c1.id]: "Original one",
      [c2.id]: "Original two",
    });
    expect(res.markedIds).toEqual([c1.id]);
    expect(res.skippedIds).toEqual([c2.id]);

    // Order B: c1 is already marked sent; a stale client submits `{ body }` without `status` ->
    // server must automatically move c1 back to `pending` and clear `sentAt`.
    const updatedC1 = await store.editComment(tempRoot, "alpha", c1.id, { body: "Edited after sent" }, 1010);
    expect(updatedC1.status).toBe("pending");
    expect(updatedC1.sentAt).toBeUndefined();

    const after = await store.readComments(tempRoot, "alpha");
    expect(after.comments.find((c) => c.id === c1.id)?.status).toBe("pending");
    expect(after.comments.find((c) => c.id === c2.id)?.status).toBe("pending");
  });

  test("artboard contentVersion stays stable across tweaks.css saves but changes on HTML edits", async () => {
    const dir = path.join(tempRoot, "beta");
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, "design.json"),
      JSON.stringify({
        version: 1,
        title: "Beta",
        kind: "prototype",
        artboards: [{ id: "main", title: "Main", file: "main.html", width: 390 }],
        tweaks: [{ id: "accent", var: "--accent", label: "Accent", type: "color", default: "#111111" }],
      }),
    );
    await writeFile(
      path.join(dir, "main.html"),
      '<!doctype html><html><head><link rel="stylesheet" href="tweaks.css"></head><body><h1>Original</h1></body></html>',
    );

    const before = await store.viewDesign(tempRoot, "beta");
    const cv1 = before.artboards[0]!.contentVersion;
    expect(cv1).toBeTruthy();

    // Saving tweaks updates tweaks.css (version changes) without changing contentVersion
    await store.saveTweaks(tempRoot, "beta", { accent: "#ff0000" });
    const afterTweak = await store.viewDesign(tempRoot, "beta");
    expect(afterTweak.artboards[0]!.contentVersion).toBe(cv1);

    // Concurrent agent HTML revision MUST change contentVersion so live frames reload
    await writeFile(
      path.join(dir, "main.html"),
      '<!doctype html><html><head><link rel="stylesheet" href="tweaks.css"></head><body><h1>Revised by agent</h1></body></html>',
    );
    const afterHtml = await store.viewDesign(tempRoot, "beta");
    expect(afterHtml.artboards[0]!.contentVersion).not.toBe(cv1);
  });

  test("inspectDesignAgent clears stale workspaceId when workspace is no longer active so orphaned preview works", async () => {
    const storageRoot = path.join(tempRoot, "orphan-storage");
    await mkdir(path.join(storageRoot, "old-design"), { recursive: true });
    await store.initCanvas(storageRoot, { workspaceId: "wks_removed", workspaceRoot: path.join(tempRoot, "gone") });

    const fakePaseo = {
      agents: { list: async () => ({ entries: [] }) },
      workspaces: {
        ref: () => ({
          refresh: async () => null,
        }),
      },
    } as unknown as PaseoApi;

    const inspected = await inspectDesignAgent(
      fakePaseo,
      {
        storageRoot,
        storageKey: "gone-1234567890",
        mode: "external",
        readOnly: true,
        workspaceRoot: path.join(tempRoot, "gone"),
        workspaceId: "wks_removed",
      },
      "old-design",
    );
    expect(inspected.state).toBe("missing");
    if (inspected.state === "missing") {
      expect(inspected.workspaceId).toBeNull();
    }
  });

  test("listWorkspaceAgents paginates past the first page to find agents in older workspaces", async () => {
    let calls = 0;
    const fakePaseo = {
      agents: {
        list: async ({ page }: { page?: { cursor?: string } }) => {
          calls += 1;
          if (!page?.cursor) {
            return {
              entries: [
                {
                  agent: {
                    id: "agt_other",
                    workspaceId: "wks_other",
                    title: "Other",
                    provider: "claude",
                    model: null,
                    status: "idle",
                    archivedAt: null,
                    internal: false,
                    background: false,
                    updatedAt: "2026-12-19T00:00:00Z",
                  },
                },
              ],
              pageInfo: { hasMore: true, nextCursor: "page-2" },
            };
          }
          return {
            entries: [
              {
                agent: {
                  id: "agt_target",
                  workspaceId: "wks_target",
                  title: "Target Agent",
                  provider: "codex",
                  model: "gpt-6.3",
                  status: "idle",
                  archivedAt: null,
                  internal: false,
                  background: false,
                  updatedAt: "2026-12-18T00:00:00Z",
                },
              },
            ],
            pageInfo: { hasMore: false, nextCursor: null },
          };
        },
      },
    };
    const agents = await listWorkspaceAgents(fakePaseo as never, "wks_target");
    expect(calls).toBe(2);
    expect(agents).toHaveLength(1);
    expect(agents[0]!.id).toBe("agt_target");
  });
});

describe("New Design removal, desktop session recovery, and per-design state continuity", () => {
  test("desktop canvas removes New Design, recovers missing sessions on send, and preserves per-design target & draft", async () => {
    const win = new Window({ url: "http://localhost/" });
    activeWin = win;
    const host = win.document.createElement("div") as unknown as HTMLElement;
    Object.defineProperty(host, "clientWidth", { value: 1100 });
    Object.defineProperty(host, "clientHeight", { value: 700 });
    win.document.body.append(host as never);

    let designsList: Array<{ slug: string; title: string; kind: "prototype"; artboards: number; openComments: number; error: null }> = [];
    const sent: Array<{ agentId: string; slug: string }> = [];
    const createdSessions: string[] = [];
    const savedDrafts: Record<string, PersistedCommentDraft | null> = {};

    const api: CanvasApi = {
      listDesigns: async () => ({
        initialized: true,
        storagePath: "/tmp/storage",
        readOnly: false,
        designs: designsList,
        version: String(designsList.length),
      }),
      getDesign: async (slug) => ({
        slug,
        storagePath: "/tmp/storage",
        readOnly: false,
        manifest: {
          version: 1,
          title: slug === "profile" ? "Profile" : "Billing",
          kind: "prototype",
          artboards: [{ id: "m", title: "M", file: "m.html", width: 390, height: 844 }],
        },
        error: null,
        artboards: [
          {
            id: "m",
            title: "M",
            file: "m.html",
            width: 390,
            height: 844,
            html: "<body>Hi</body>",
            error: null,
            version: "v1",
            contentVersion: "cv1",
            source: "s1",
          },
        ],
        comments:
          slug === "profile"
            ? [
                {
                  id: "c-abcd1234",
                  number: 1,
                  body: "Polish spacing",
                  status: "pending",
                  createdAt: 1000,
                  anchor: {
                    artboardId: "m",
                    path: "body",
                    tag: "body",
                    text: "Hi",
                    html: "<body>Hi</body>",
                    rect: { x: 0, y: 0, width: 100, height: 40 },
                  },
                },
              ]
            : [],
        tweakValues: {},
        version: "v1",
      }),
      getDesignVersion: async () => "v1",
      addComment: async () => { throw new Error("unused"); },
      updateComment: async () => { throw new Error("unused"); },
      deleteComment: async () => {},
      markSent: async (_slug, ids) => ({ markedIds: ids, skippedIds: [] }),
      moveElement: async () => ({ source: "s1", version: "v1" }),
      editText: async () => ({ source: "s1", version: "v1" }),
      saveTweaks: async () => ({ values: {}, versions: {} }),
      moveArtboard: async () => {},
      sendToAgent: async (agentId, _text, _msgId, targetSlug) => {
        sent.push({ agentId, slug: targetSlug });
      },
      createSession: async (slug) => {
        createdSessions.push(slug);
        return { agentId: `agt_created_${slug}`, title: `Design: ${slug}` };
      },
      renameDesign: async () => {},
      deleteDesign: async () => ".trash/x",
      exportDesign: async () => ({ fileName: "x.zip", base64: "" }),
      importDesign: async () => ({ slug: "x", title: "X", kept: [] }),
      pickZip: async () => null,
    };

    const handle = mountCanvas({
      host,
      t,
      api,
      theme: THEME,
      initialSlug: null,
      initialAgents: [],
      onSlugChange: () => {},
      initialCommentDraftBySlug: {
        profile: {
          boardId: "m",
          artboardTitle: "M",
          picked: { path: "body", tag: "body", text: "Hi", html: "<body>Hi</body>", rect: { x: 0, y: 0, width: 100, height: 40 } },
          text: "Restored unsaved draft",
        },
      },
      onCommentDraftChange: (slug, draft) => {
        savedDrafts[slug] = draft;
      },
      pollMs: 60_000,
    });
    await flush();

    // Empty workspace shows calm guidance card, zero textarea form
    expect(host.querySelector('[data-testid="design-canvas-empty"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="design-canvas-new"]')).toBeNull();
    expect(host.querySelector("textarea")).toBeNull();

    // Select "profile": restores unsaved comment draft popover AND enables session recovery on Send
    designsList = [
      { slug: "profile", title: "Profile", kind: "prototype", artboards: 1, openComments: 1, error: null },
      { slug: "billing", title: "Billing", kind: "prototype", artboards: 1, openComments: 0, error: null },
    ];
    handle.select("profile");
    await flush();

    const restoredTa = host.querySelector<HTMLTextAreaElement>('[data-testid="design-canvas-popover"] textarea');
    expect(restoredTa?.value).toBe("Restored unsaved draft");

    // With no active left conversation, Send is disabled (no silent session creation); clicking "New chat" creates blank chat first
    const sendBtn = host.querySelector<HTMLButtonElement>('[data-testid="design-canvas-send"]')!;
    const newBtn = host.querySelector<HTMLButtonElement>('[data-testid="design-canvas-target-agent-new"]')!;
    expect(sendBtn.disabled).toBe(true);
    newBtn.click();
    await flush();
    expect(createdSessions).toEqual(["profile"]);
    expect(sent).toEqual([]);
    expect(sendBtn.disabled).toBe(false);

    // Explicit Send then delivers comments to the newly created left conversation
    sendBtn.click();
    await flush();
    expect(sent).toEqual([{ agentId: "agt_created_profile", slug: "profile" }]);

    // Picker dropdown keeps Import and excludes New Design
    const picker = host.querySelector<HTMLButtonElement>('[data-testid="design-canvas-picker"]')!;
    picker.click();
    await flush();
    const menu = host.querySelector('[data-testid="design-canvas-menu"]')!;
    expect(menu.querySelector('[data-testid="design-canvas-import"]')).toBeTruthy();
    expect(menu.textContent).not.toContain(en.newDesign);

    // Switching to "billing" keeps strictly two send options without legacy <select>
    handle.select("billing");
    await flush();
    expect(host.querySelector('[data-testid="design-canvas-target-agent"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="design-canvas-target-agent-new"]')).toBeTruthy();
    expect(savedDrafts).toBeDefined();
    handle.destroy();
  });

  test("Design Home source contains zero New Design creation form or createDesign call", async () => {
    const homeSrc = await readFile(path.resolve(import.meta.dir, "../client/home.tsx"), "utf8");
    expect(homeSrc).not.toContain("createDesign");
    expect(homeSrc).not.toContain("briefPlaceholder");
    expect(homeSrc).not.toContain("FidelityPreview");
  });

  test("createDesignAgent resolves provider/model from providers.snapshot when no existing agents have a model", async () => {
    const dir = path.join(tempRoot, "demo-ws");
    const storageRoot = path.join(tempRoot, "storage");
    await mkdir(dir, { recursive: true });
    await mkdir(path.join(storageRoot, "alpha"), { recursive: true });
    await writeFile(
      path.join(storageRoot, "alpha", "design.json"),
      JSON.stringify({
        version: 1,
        title: "Alpha",
        kind: "prototype",
        artboards: [{ id: "main", title: "Main", file: "main.html", width: 390 }],
      }),
    );

    let capturedConfig: { provider: string; modeId?: string } | null = null;
    const fakePaseo = {
      agents: {
        list: async () => ({ entries: [] }),
      },
      providers: {
        snapshot: async () => ({
          entries: [
            { provider: "codex", enabled: false, models: [{ id: "gpt-6", isDefault: true }] },
            { provider: "claude", enabled: true, models: [{ id: "sonnet-4", isDefault: true }] },
          ],
        }),
      },
      workspaces: {
        ref: (id: string) => ({
          id,
          directory: dir,
          refresh: async () => ({
            workspaceDirectory: dir,
            project: "Demo",
            name: "UX",
          }),
          agents: {
            create: async ({ config }: { config: { provider: string; modeId?: string } }) => {
              capturedConfig = config;
              return {
                id: "agt_new_1",
                refresh: async () => ({ agent: { id: "agt_new_1", title: "Design: Alpha", provider: "claude", model: "sonnet-4" } }),
              };
            },
          },
        }),
      },
      projects: { list: async () => ({ projects: [] }) },
    } as unknown as PaseoApi;

    const created = await createDesignAgent(
      fakePaseo,
      {
        storageRoot,
        storageKey: "demo-ws-12345",
        mode: "external",
        readOnly: false,
        workspaceRoot: dir,
        workspaceId: "wks_demo",
      },
      "alpha",
    );
    expect(created).toEqual({
      agentId: "agt_new_1",
      workspaceId: "wks_demo",
      title: "Design: Alpha",
      provider: "claude",
      model: "sonnet-4",
      reused: false,
    });
    expect(capturedConfig).toEqual({ provider: "claude/sonnet-4" });
  });
});
