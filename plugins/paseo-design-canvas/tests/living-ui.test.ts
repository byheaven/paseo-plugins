import { afterEach, beforeEach, describe, expect, jest, mock, test } from "bun:test";
import { Window } from "happy-dom";
import type { ReactElement, ReactNode } from "react";
import en from "../client/locales/en.json";
import {
  artboardLivingStatuses,
  LivingController,
  type LivingHost,
  type LivingNotice,
  livingBar,
  livingStaleMeta,
  modelLabel,
  type Translate,
} from "../client/living";
import { livingModelChoices } from "../client/living-models";
import { type CanvasApi, mountCanvas } from "../client/web/canvas";
import type { DesignView, LivingArtboardImpact, LivingImpactReport } from "../shared/rpc";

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
const t: Translate = (key, values) => {
  if (!(key in dict)) throw new Error(`Missing translation: ${key}`);
  return dict[key]!.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, name: string) => values?.[name] ?? "");
};
const LIVING_POLL_MS = 20;
const settle = () => jest.advanceTimersByTimeAsync(0);

const OLD = "a".repeat(40);
const TARGET = "b".repeat(40);
const CONFIG_HASH = "1".repeat(64);
const DIGEST = "2".repeat(64);

function board(id: string, over: Partial<LivingArtboardImpact> = {}): LivingArtboardImpact {
  return {
    artboardId: id,
    title: id.toUpperCase(),
    file: `${id}.html`,
    kind: "html",
    kindSource: "auto",
    kindReason: "",
    status: "stale",
    reflectedCommit: OLD,
    targetCommit: TARGET,
    watchPaths: [`src/${id}`],
    sharedWatchPaths: [],
    uiChangedPaths: [`src/${id}/View.swift`],
    sharedChangedPaths: [],
    filteredPaths: [],
    dirtyPaths: [],
    openComments: 0,
    reason: null,
    ...over,
  };
}

function report(over: Partial<LivingImpactReport> = {}): LivingImpactReport {
  const artboards = over.artboards ?? [
    board("home"),
    board("shop", { kind: "screenshot" }),
    board("about", { status: "fresh", uiChangedPaths: [] }),
  ];
  return {
    slug: "alpha",
    designId: "d-1",
    livingConfigHash: CONFIG_HASH,
    liveDigest: DIGEST,
    hasLiving: true,
    livingEnabled: true,
    status: "stale",
    sourceBranch: "main",
    targetSource: "origin",
    reflectedCommit: OLD,
    targetCommit: TARGET,
    originFetched: false,
    checkedAt: 1,
    staleArtboardCount: artboards.filter((b) => b.status === "stale").length,
    totalArtboardCount: artboards.length,
    openCommentCount: 0,
    hasSyncConflict: false,
    authState: { authorized: true, source: "local_tool", reason: null },
    sharedWatchPaths: [],
    ignorePaths: [],
    artboards,
    pendingRefresh: null,
    recapture: null,
    error: null,
    ...over,
  };
}

type Run = NonNullable<LivingImpactReport["pendingRefresh"]>;

function run(over: Partial<Run> = {}): Run {
  return {
    status: "running",
    runId: "ref-1",
    targetCommit: TARGET,
    selectedArtboardIds: ["home"],
    candidateReady: false,
    applyWhenReady: true,
    resolvedModel: null,
    lastError: null,
    deadlineAt: null,
    ...over,
  };
}

const FINISHED = run({ status: "candidate_ready", candidateReady: true });

/** A host whose report changes the way the real one does after each call. */
function fakeLiving(initial: LivingImpactReport) {
  const calls: Array<{ name: string; args: unknown[] }> = [];
  const living = {
    current: initial,
    calls,
    named: (name: string) => calls.filter((call) => call.name === name).map((call) => call.args),
  };
  const log = (name: string, args: unknown[]) => void calls.push({ name, args });
  const setStatus = (ids: readonly string[], status: "fresh" | "stale") => {
    living.current = report({
      ...living.current,
      artboards: living.current.artboards.map((b) => (ids.includes(b.artboardId) ? { ...b, status } : b)),
    });
  };
  const idsOf = (kind: "html" | "screenshot") =>
    living.current.artboards.filter((b) => b.kind === kind && b.status === "stale").map((b) => b.artboardId);
  let recaptureSeq = 0;
  const api = {
    checkLivingDesigns: async () => ({ defaultBranch: "main", items: [] }),
    getLivingImpact: async (...args) => {
      log("look", args);
      return { ...living.current, slug: args[0] };
    },
    syncLivingDesign: async (...args) => {
      log("sync", args);
      const [html, screenshots] = [idsOf("html"), idsOf("screenshot")];
      if (html.length > 0) living.current = { ...living.current, pendingRefresh: run({ selectedArtboardIds: html }) };
      let recaptureAgentId: string | null = null;
      if (screenshots.length > 0) {
        recaptureAgentId = `agt_recap_${++recaptureSeq}`;
        living.current = {
          ...living.current,
          recapture: {
            agentId: recaptureAgentId,
            targetCommit: living.current.targetCommit ?? TARGET,
            artboardIds: screenshots,
            sentAt: 1,
            active: true,
            state: "running",
            resolvedModel: "antigravity/gemini-helium",
            error: null,
            isolated: true,
          },
        };
      }
      return {
        report: { ...living.current, originFetched: true },
        refreshingArtboardIds: html,
        recaptureArtboardIds: [],
        recapturingArtboardIds: screenshots,
        recaptureAgentId,
        paused: null,
        error: null,
      };
    },
    applyLivingCandidate: async (...args) => {
      log("apply", args);
      const ids = living.current.pendingRefresh?.selectedArtboardIds ?? [];
      living.current = { ...living.current, pendingRefresh: null };
      setStatus(ids, "fresh");
      return { status: "applied", undoRunId: args[1] };
    },
    undoLivingRefresh: async (...args) => {
      log("undo", args);
      setStatus(["home"], "stale");
      return {};
    },
    markLivingAligned: async (...args) => {
      log("align", args);
      setStatus(living.current.artboards.map((b) => b.artboardId), "fresh");
      return { undoSnapshot: { designReflectedCommit: OLD, artboards: {}, postAlignDigest: DIGEST } };
    },
    restoreLivingBaselines: async (...args) => {
      log("restore", args);
      setStatus(["home", "shop"], "stale");
      return {};
    },
  } satisfies Partial<CanvasApi>;
  return { living, api };
}

let cleanup: (() => void | Promise<void>) | null = null;
beforeEach(() => jest.useFakeTimers());
afterEach(async () => {
  await cleanup?.();
  cleanup = null;
  jest.useRealTimers();
});

function mountDesktop(
  initial: LivingImpactReport,
  opts: {
    readOnly?: boolean;
    withAgent?: boolean;
    initialShown?: boolean;
    api?: Partial<CanvasApi>;
    syncItem?: Record<string, unknown>;
  } = {},
) {
  const win = new Window({ url: "http://localhost/" });
  const host = win.document.createElement("div") as unknown as HTMLElement;
  Object.defineProperty(host, "clientWidth", { value: 1200 });
  win.document.body.append(host as never);
  const { living, api: livingApi } = fakeLiving(initial);
  const sent: Array<{ agentId: string; text: string; messageId: string }> = [];
  const created: string[] = [];
  const opened: string[] = [];
  const view = (slug: string): DesignView => ({
    slug,
    storagePath: "/store",
    readOnly: Boolean(opts.readOnly),
    manifest: {
      version: 1,
      title: slug,
      kind: "prototype",
      artboards: initial.artboards.map((b) => ({ id: b.artboardId, title: b.title, file: b.file, width: 390, height: 844 })),
    },
    error: null,
    artboards: initial.artboards.map((b) => ({
      id: b.artboardId,
      title: b.title,
      file: b.file,
      width: 390,
      height: 844,
      html: "<body></body>",
      error: null,
      version: "v1",
      source: "s1",
    })),
    comments: [],
    tweakValues: {},
    version: "dv1",
  });
  const api = {
    listDesigns: async () => ({
      initialized: true,
      storagePath: "/store",
      readOnly: Boolean(opts.readOnly),
      designs: ["alpha", "beta"].map((slug) => ({ slug, title: slug, kind: "prototype", artboards: 3, openComments: 0, error: null })),
      version: "l1",
    }),
    getDesign: async (slug: string) => view(slug),
    getDesignVersion: async () => "dv1",
    getSyncStatus: async () => ({
      repositoryId: "o/r",
      defaultBranch: "main",
      policy: "allowed_private",
      policyReason: null,
      activePrNumber: null,
      activePrUrl: null,
      designs: [{ slug: "alpha", status: "synced", ...opts.syncItem }],
    }),
    sendToAgent: async (agentId: string, text: string, messageId: string) => void sent.push({ agentId, text, messageId }),
    createSession: async (slug: string) => {
      created.push(slug);
      return { agentId: "agt_new", title: "New chat" };
    },
    ...livingApi,
    ...opts.api,
  } as unknown as CanvasApi;
  const handle = mountCanvas({
    host,
    t,
    api,
    theme: THEME,
    initialSlug: "alpha",
    initialShown: opts.initialShown,
    readOnly: opts.readOnly,
    initialAgents: [{ id: "agt_left", title: "Left chat", provider: "x", model: null, status: "idle", updatedAt: null }],
    initialActiveLeftAgentId: opts.withAgent === false ? null : "agt_left",
    onSlugChange: () => {},
    onOpenAgent: (agentId) => void opened.push(agentId),
    pollMs: 60_000,
    livingPollMs: LIVING_POLL_MS,
  });
  cleanup = () => {
    handle.destroy();
    return win.happyDOM.close();
  };
  const find = <T extends HTMLElement = HTMLButtonElement>(id: string) =>
    host.querySelector<T>(`[data-testid="design-canvas-${id}"]`);
  const click = async (id: string) => {
    const node = find(id);
    if (!node) throw new Error(`No control "${id}"`);
    if (node.disabled) throw new Error(`Control "${id}" is disabled`);
    node.click();
    await settle();
  };
  const bar = () => find<HTMLElement>("sync-bar")!;
  const buttons = () => [...bar().querySelectorAll("button")].map((node) => node.textContent);
  const toast = () => host.querySelector<HTMLElement>(".dc-toast");
  const pressToast = async () => {
    toast()!.querySelector("button")!.click();
    await settle();
  };
  return { win, host, handle, living, sent, created, opened, find, click, bar, buttons, toast, pressToast };
}

const HTML_ONLY = [board("home"), board("about", { status: "fresh" })];
const SCREENSHOT_ONLY = [board("shop", { kind: "screenshot" }), board("about", { status: "fresh" })];

describe("desktop Living Design", () => {
  test("a design behind the code shows one line and one button, and no model has run", async () => {
    const { living, find, bar, buttons } = mountDesktop(report());
    await settle();
    expect(living.calls.every((call) => call.name === "look")).toBe(true);
    // What is known locally shows at once; origin is asked right after, once.
    expect(living.named("look")).toEqual([["alpha", undefined], ["alpha", { fetchOrigin: true }]]);
    expect(bar().textContent).toContain("2 artboards need sync");
    expect(buttons()).toEqual(["Ignore this", "Sync"]);
    expect(find("stale-badge-home")).toBeTruthy();
    expect(find("stale-badge-shop")).toBeTruthy();
    expect(find("stale-badge-about")).toBeNull();
  });

  test("a design in step with the code shows nothing at all", async () => {
    const { bar } = mountDesktop(report({ status: "fresh", artboards: [board("home", { status: "fresh" })] }));
    await settle();
    expect(bar().hidden).toBe(true);
  });

  test("one click updates HTML artboards by itself, installs the result, and offers undo", async () => {
    const { living, click, bar, buttons, toast, pressToast, sent } = mountDesktop(report({ artboards: HTML_ONLY }));
    await settle();
    await click("living-sync");
    expect(living.named("sync")).toEqual([["alpha"]]);
    expect(bar().textContent).toContain("Syncing HOME");
    expect(buttons()).toEqual([]);

    living.current = { ...living.current, pendingRefresh: FINISHED };
    await jest.advanceTimersByTimeAsync(LIVING_POLL_MS);
    expect(living.named("apply")).toEqual([["alpha", "ref-1"]]);
    expect(bar().hidden).toBe(true);
    expect(toast()!.textContent).toContain("Updated HOME");
    expect(sent).toEqual([]);

    await pressToast();
    expect(living.named("undo")).toEqual([["alpha", "ref-1"]]);
    expect(bar().textContent).toContain("1 artboard needs sync");
  });

  test("a screenshot artboard recaptures in a standalone session without touching the left chat, with a direct link to inspect it", async () => {
    const { living, click, sent, created, bar, toast, opened } = mountDesktop(report({ artboards: SCREENSHOT_ONLY }));
    await settle();
    await click("living-sync");
    expect(sent).toEqual([]);
    expect(created).toEqual([]);
    expect(living.named("sync")).toEqual([["alpha"]]);
    expect(toast()).toBeNull();
    expect(bar().textContent).toContain("Recapturing SHOP");
    await click("living-chat");
    expect(opened).toEqual(["agt_recap_1"]);
  });

  test("with no left chat open, screenshots still recapture in a standalone host session without opening a chat", async () => {
    const { click, sent, created, opened } = mountDesktop(report({ artboards: SCREENSHOT_ONLY }), { withAgent: false });
    await settle();
    await click("living-sync");
    expect(created).toEqual([]);
    expect(sent).toEqual([]);
    await click("living-chat");
    expect(opened).toEqual(["agt_recap_1"]);
  });

  test("a design with both kinds shows one unified progress count, keeps left chat status independent, and lets the user view or retry if recapture stops", async () => {
    const { host, handle, living, click, find, sent, bar, buttons, toast, opened } = mountDesktop(report());
    await settle();
    handle.setAgents([{ id: "agt_left", title: "Left chat", provider: "x", model: null, status: "running", updatedAt: null }], "agt_left");
    expect(host.querySelector(".dc-status")?.textContent).toContain("Agent is working");

    await click("living-sync");
    expect(sent).toEqual([]);
    expect(living.current.pendingRefresh?.selectedArtboardIds).toEqual(["home"]);
    // One unified progress bar for both artboards, with View progress and independent left-chat working status.
    expect(bar().textContent).toContain("Syncing 2 artboards");
    expect(buttons()).toEqual(["View progress"]);
    expect(toast()).toBeNull();
    expect(host.querySelector(".dc-status")?.textContent).toContain("Agent is working");
    expect(find("stale-badge-home")?.dataset.status).toBe("syncing");
    expect(find("stale-badge-shop")?.dataset.status).toBe("recapturing");

    living.current = { ...living.current, pendingRefresh: FINISHED };
    await jest.advanceTimersByTimeAsync(LIVING_POLL_MS);
    expect(bar().textContent).toContain("Recapturing SHOP");
    expect(find("stale-badge-home")).toBeNull();
    expect(find("stale-badge-shop")?.dataset.status).toBe("recapturing");
    expect(toast()!.textContent).toContain("Updated HOME");

    // When the standalone session stops without marking the screenshot fresh, the bar offers Ignore, View session, and Sync again.
    living.current = { ...living.current, recapture: { ...living.current.recapture!, active: false, state: "stopped" } };
    await jest.advanceTimersToNextTimerAsync();
    expect(bar().textContent).toContain("Screenshot sync stopped for SHOP");
    expect(buttons()).toEqual(["Ignore this", "View session", "Sync again"]);
    expect(find("stale-badge-shop")?.dataset.status).toBe("needs_chat");
    await click("living-chat");
    expect(opened).toEqual(["agt_recap_1"]);
  });

  test("ignoring takes the current code as the new baseline and can be undone", async () => {
    const { living, click, bar, pressToast } = mountDesktop(report());
    await settle();
    await click("living-ignore");
    expect(living.named("align")).toEqual([["alpha", { targetCommit: TARGET }]]);
    expect(bar().hidden).toBe(true);
    await pressToast();
    expect(living.named("restore")).toHaveLength(1);
    expect(bar().hidden).toBe(false);
  });

  test("artboards waiting on comments lead to the comments instead of a sync", async () => {
    const { host, click, bar, buttons } = mountDesktop(report({ artboards: [board("home", { openComments: 1 })] }));
    await settle();
    expect(bar().textContent).toContain("waiting on open comments");
    expect(buttons()).toEqual(["Ignore this", "View comments"]);
    await click("living-comments");
    expect(host.querySelector(".dc-tab.dc-on")!.textContent).toContain("Comments");
  });

  test("a failure is said in place, and the button is there to try again", async () => {
    const failing = mountDesktop(report({ artboards: HTML_ONLY }), {
      api: {
        syncLivingDesign: async () => {
          throw new Error("No lightweight model");
        },
      },
    });
    await settle();
    await failing.click("living-sync");
    expect(failing.toast()!.textContent).toContain("No lightweight model");
    expect(failing.buttons()).toEqual(["Ignore this", "Sync"]);
  });

  test("GitHub sync stays off the bar until there is a real conflict", async () => {
    const calm = mountDesktop(report({ artboards: [board("home", { status: "fresh" })] }));
    await settle();
    expect(calm.host.textContent).not.toContain("GitHub");
    await cleanup?.();
    const conflicted = mountDesktop(report(), {
      syncItem: { status: "conflict", unresolvedConflict: true, conflictReason: "Changed on both sides" },
      api: { resolveSyncConflict: async (slug) => ({ slug, action: "noop", commit: null }) },
    });
    await settle();
    expect(conflicted.bar().textContent).toContain("Changed on both sides");
    expect(conflicted.find("living-sync")).toBeNull();
  });

  test("a slow response for the previous design never reaches the one now on screen", async () => {
    const firstLook = Promise.withResolvers<void>();
    const firstReport = Promise.withResolvers<LivingImpactReport>();
    const { handle, find, bar } = mountDesktop(report(), {
      api: {
        getLivingImpact: async (slug) => {
          if (slug !== "alpha") return report({ slug, artboards: [], hasLiving: false });
          firstLook.resolve();
          return firstReport.promise;
        },
      },
    });
    await firstLook.promise;
    handle.select("beta");
    await settle();
    firstReport.resolve(report());
    await settle();
    expect(bar().hidden).toBe(true);
    expect(find("stale-badge-home")).toBeNull();
  });

  test("a read-only canvas shows no Living status and calls nothing", async () => {
    const { living, find, bar } = mountDesktop(report(), { readOnly: true });
    await settle();
    expect(living.calls).toEqual([]);
    expect(bar().hidden).toBe(true);
    expect(find("stale-badge-home")).toBeNull();
  });

  test("a hidden desktop tab pauses Living polling and ignores focus/visibility rechecks until shown again", async () => {
    const { win, handle, living } = mountDesktop(
      report({
        artboards: HTML_ONLY,
        pendingRefresh: run(),
        recapture: {
          agentId: "agt_left",
          targetCommit: TARGET,
          artboardIds: ["home"],
          sentAt: 1,
          active: true,
          state: "running",
          resolvedModel: "antigravity/gemini-helium",
          error: null,
          isolated: true,
        },
      }),
    );
    await settle();
    handle.setShown(false);
    const looksAfterHide = living.named("look").length;

    // Advance well past both LIVING_POLL_MS (20ms) and LIVING_FOCUS_RECHECK_MS (5000ms) while doc.hidden is false.
    await jest.advanceTimersByTimeAsync(6_000);
    expect(living.named("look")).toHaveLength(looksAfterHide);

    // Focus, visibilitychange, and agent status updates must not fire Living RPCs while the tab is hidden.
    win.dispatchEvent(new win.Event("focus"));
    win.document.dispatchEvent(new win.Event("visibilitychange"));
    handle.setAgents(
      [{ id: "agt_left", title: "Left chat", provider: "x", model: null, status: "idle", updatedAt: null }],
      "agt_left",
    );
    await settle();
    expect(living.named("look")).toHaveLength(looksAfterHide);

    // Normal-path control: showing the tab again immediately rechecks and resumes polling.
    handle.setShown(true);
    await settle();
    const looksAfterShow = living.named("look").length;
    expect(looksAfterShow).toBeGreaterThan(looksAfterHide);

    await jest.advanceTimersByTimeAsync(LIVING_POLL_MS);
    expect(living.named("look").length).toBeGreaterThan(looksAfterShow);

    // Focus recheck still works normally when the tab is shown and visible.
    const looksBeforeFocus = living.named("look").length;
    await jest.advanceTimersByTimeAsync(6_000);
    const looksAfterPoll = living.named("look").length;
    expect(looksAfterPoll).toBeGreaterThan(looksBeforeFocus);
  });

  test("a desktop tab mounted with initialShown=false stays quiet on polls and focus until shown", async () => {
    const { win, handle, living } = mountDesktop(report({ artboards: HTML_ONLY, pendingRefresh: run() }), {
      initialShown: false,
    });
    await settle();
    const looksAtMount = living.named("look").length;
    await jest.advanceTimersByTimeAsync(6_000);
    win.dispatchEvent(new win.Event("focus"));
    await settle();
    expect(living.named("look")).toHaveLength(looksAtMount);

    handle.setShown(true);
    await settle();
    expect(living.named("look").length).toBeGreaterThan(looksAtMount);
  });
});

function controllerFor(initial: LivingImpactReport, over: Partial<LivingHost> = {}) {
  const { living, api } = fakeLiving(initial);
  const notices: LivingNotice[] = [];
  const controller = new LivingController({
    api: () => api,
    flushEdits: async () => {},
    isEditing: () => false,
    onDesignChanged: () => {},
    onLivingChanged: () => {},
    notify: (notice) => void notices.push(notice),
    pollMs: LIVING_POLL_MS,
    ...over,
  });
  controller.setSlug("alpha");
  cleanup = () => controller.destroy();
  return { controller, living, api, notices };
}

describe("Living Design controller", () => {
  test("an update that finished while the canvas was closed installs on the next open", async () => {
    const { living, notices } = controllerFor(report({ artboards: HTML_ONLY, pendingRefresh: FINISHED }));
    await settle();
    expect(living.named("apply")).toHaveLength(1);
    expect(notices).toMatchObject([{ kind: "applied", count: 1 }]);
  });

  test("a finished update never auto-installs or keeps polling when livingEnabled is false", async () => {
    const { living, notices } = controllerFor(
      report({ livingEnabled: false, artboards: HTML_ONLY, pendingRefresh: FINISHED }),
    );
    await jest.advanceTimersByTimeAsync(4 * LIVING_POLL_MS);
    expect(living.named("apply")).toHaveLength(0);
    expect(notices).toEqual([]);
    // Initial look only (no origin fetch, no spin-polling).
    expect(living.named("look")).toEqual([["alpha", undefined]]);
  });

  test("it waits while the user is working on one of those artboards", async () => {
    let editing = true;
    const { living } = controllerFor(report({ artboards: HTML_ONLY, pendingRefresh: FINISHED }), { isEditing: () => editing });
    await jest.advanceTimersByTimeAsync(2 * LIVING_POLL_MS);
    expect(living.named("apply")).toHaveLength(0);
    editing = false;
    await jest.advanceTimersByTimeAsync(LIVING_POLL_MS);
    expect(living.named("apply")).toHaveLength(1);
  });

  test("another canvas that was faster is not reported as a problem, and a refusal is not retried forever", async () => {
    const setup = controllerFor(report({ artboards: HTML_ONLY }));
    await settle();
    let attempts = 0;
    setup.api.applyLivingCandidate = async () => {
      attempts++;
      return { status: "failed", undoRunId: "" };
    };
    setup.living.current = { ...setup.living.current, pendingRefresh: FINISHED };
    setup.controller.recheck();
    await jest.advanceTimersByTimeAsync(10 * LIVING_POLL_MS);
    expect(attempts).toBe(3);
    expect(setup.notices).toEqual([]);
    expect(livingBar(setup.controller.getState())?.kind).toBe("failed");
  });

  test("nothing but the outcome is shown while an update lands, though the changed design makes the canvas look again", async () => {
    let recheck = () => {};
    const setup = controllerFor(report({ artboards: HTML_ONLY }), { onDesignChanged: () => recheck() });
    recheck = () => setup.controller.recheck();
    await settle();
    const look = setup.api.getLivingImpact;
    const pendingLook = Promise.withResolvers<void>();
    const installedLook = Promise.withResolvers<void>();
    setup.api.getLivingImpact = async (...args) => {
      const seen = await look(...args);
      await (seen.pendingRefresh ? pendingLook.promise : installedLook.promise);
      return seen;
    };
    const bars: string[] = [];
    setup.controller.subscribe(() => {
      const kind = livingBar(setup.controller.getState())?.kind ?? "none";
      if (bars.at(-1) !== kind) bars.push(kind);
    });
    setup.living.current = { ...setup.living.current, pendingRefresh: FINISHED };
    setup.controller.recheck();
    pendingLook.resolve();
    await settle();
    expect(bars).toEqual(["running"]);
    installedLook.resolve();
    await settle();
    expect(setup.living.named("apply")).toHaveLength(1);
    expect(bars).toEqual(["running", "none"]);
    expect(setup.notices).toHaveLength(1);
  });

  test("an installed update offers undo even when the canvas could not reload", async () => {
    const { notices } = controllerFor(report({ artboards: HTML_ONLY, pendingRefresh: FINISHED }), {
      onDesignChanged: async () => Promise.reject(new Error("reload failed")),
    });
    await settle();
    expect(notices).toMatchObject([{ kind: "applied", undo: expect.any(Function) }]);
  });

  test("moving on to another design does not cancel the host-side screenshot sync, and fails closed on an older host payload", async () => {
    const { controller, api, living } = controllerFor(report({ artboards: SCREENSHOT_ONLY }));
    await settle();
    const sync = api.syncLivingDesign;
    const syncStarted = Promise.withResolvers<void>();
    const finishSync = Promise.withResolvers<void>();
    api.syncLivingDesign = async (...args) => {
      const result = await sync(...args);
      syncStarted.resolve();
      await finishSync.promise;
      return result;
    };
    const syncing = controller.sync();
    await syncStarted.promise;
    controller.setSlug("beta");
    finishSync.resolve();
    await syncing;
    expect(living.named("sync")).toEqual([["alpha"]]);
    expect(living.current.recapture?.agentId).toBe("agt_recap_1");

    // Older host returning legacy recaptureArtboardIds without host-managed recapture fails closed instead of touching left chat.
    await cleanup?.();
    const legacy = controllerFor(report({ artboards: SCREENSHOT_ONLY }));
    await settle();
    legacy.api.syncLivingDesign = async () => ({
      report: { ...legacy.living.current, recapture: null },
      refreshingArtboardIds: [],
      recaptureArtboardIds: ["shop"],
      paused: null,
      error: null,
    });
    await legacy.controller.sync();
    expect(legacy.notices).toMatchObject([{ kind: "error", error: expect.stringMatching(/Host plugin update required/i) }]);
  });

  test("a parked update from an older version is not installed on its own", async () => {
    const { living, controller } = controllerFor(
      report({ artboards: HTML_ONLY, pendingRefresh: { ...FINISHED, applyWhenReady: false } }),
    );
    await settle();
    expect(living.named("apply")).toHaveLength(0);
    expect(livingBar(controller.getState())?.kind).toBe("stale");
  });

  test("an update that did not finish, or that met newer edits, says so and can be started again", async () => {
    const failed = controllerFor(report({ artboards: HTML_ONLY, pendingRefresh: run({ status: "failed" }) }));
    await settle();
    expect(livingBar(failed.controller.getState())?.kind).toBe("failed");
    await cleanup?.();
    const edited = controllerFor(
      report({ artboards: HTML_ONLY, pendingRefresh: { ...FINISHED, status: "blocked_by_local_changes" } }),
    );
    await settle();
    expect(livingBar(edited.controller.getState())?.kind).toBe("edited");
    expect(edited.living.named("apply")).toHaveLength(0);
  });

  test("a standalone recapture session that stopped early surfaces as needing follow-up, stays stale if newer code lands, and can be rerun", async () => {
    const { controller, living } = controllerFor(report({ artboards: SCREENSHOT_ONLY }));
    await settle();
    await controller.sync();
    expect(livingBar(controller.getState())).toMatchObject({ kind: "recapturing", count: 1, agentId: "agt_recap_1" });
    living.current = { ...living.current, recapture: { ...living.current.recapture!, active: false, state: "stopped" } };
    controller.recheck();
    await settle();
    expect(livingBar(controller.getState())).toMatchObject({ kind: "recapture_stopped", count: 1, agentId: "agt_recap_1" });
    expect(artboardLivingStatuses(controller.getState()).get("shop")).toBe("needs_chat");

    // Once upstream moves to a newer commit, the old stopped recapture no longer claims the bar.
    living.current = { ...living.current, targetCommit: "c".repeat(40) };
    controller.recheck();
    await settle();
    expect(livingBar(controller.getState())?.kind).toBe("stale");

    await controller.sync();
    expect(livingBar(controller.getState())).toMatchObject({ kind: "recapturing", count: 1, agentId: "agt_recap_2" });
  });

  test("when the click finds nothing newer it says so, and says when it could not look", async () => {
    const setup = controllerFor(report({ artboards: HTML_ONLY }));
    await settle();
    const fresh = report({ artboards: [board("home", { status: "fresh" })] });
    for (const originFetched of [true, false]) {
      setup.api.syncLivingDesign = async () => ({
        report: { ...fresh, originFetched },
        refreshingArtboardIds: [],
        recaptureArtboardIds: [],
        paused: null,
        error: null,
      });
      await setup.controller.sync();
    }
    expect(setup.notices.map((notice) => notice.kind)).toEqual(["up_to_date", "offline"]);
  });

  test("polling pauses while the canvas is hidden", async () => {
    let visible = false;
    const { living } = controllerFor(report({ artboards: HTML_ONLY, pendingRefresh: run() }), { isVisible: () => visible });
    await settle();
    const looks = living.named("look").length;
    await jest.advanceTimersByTimeAsync(4 * LIVING_POLL_MS);
    expect(living.named("look")).toHaveLength(looks);
    visible = true;
    await jest.advanceTimersByTimeAsync(LIVING_POLL_MS);
    expect(living.named("look").length).toBeGreaterThan(looks);
  });
});

// ---- Mobile: the bar is a plain function of its props, so its element tree can be read directly. ----

const hostElement = (name: string) => name as unknown as never;
void mock.module("react-native", () => ({
  ActivityIndicator: hostElement("ActivityIndicator"),
  Pressable: hostElement("Pressable"),
  Text: hostElement("Text"),
  View: hostElement("View"),
}));
void mock.module("@getpaseo/plugin/client/ui", () => ({
  Icon: hostElement("Icon"),
}));

type Host = ReactElement<Record<string, unknown> & { children?: ReactNode }>;

function flatten(node: ReactNode, out: Array<Host | string> = []): Array<Host | string> {
  if (node === null || node === undefined || typeof node === "boolean") return out;
  if (typeof node === "string" || typeof node === "number") return [...out, String(node)];
  if (Array.isArray(node)) return node.reduce<Array<Host | string>>((all, child) => flatten(child as ReactNode, all), out);
  const element = node as Host;
  if (typeof element.type === "function") return flatten((element.type as (props: unknown) => ReactNode)(element.props), out);
  return flatten(element.props.children, [...out, element]);
}

describe("mobile Living Design", () => {
  test("the same one line, one button and one quiet way out, and undo floats without replacing remaining bar actions", async () => {
    const { LivingBarView, LivingNoticeBanner } = await import("../client/mobile-living");
    const { controller, living } = controllerFor(report());
    await settle();
    const opened: string[] = [];
    const barTree = () =>
      flatten(
        LivingBarView({
          bar: livingBar(controller.getState()),
          busy: false,
          t,
          colors: THEME as never,
          onSync: () => void controller.sync(),
          onIgnore: () => void controller.ignore(),
          onViewComments() {},
          onOpenAgent: (id) => void opened.push(id),
        }),
      );
    const buttons = (nodes = barTree()) =>
      nodes.filter((entry): entry is Host => typeof entry !== "string" && entry.props.accessibilityRole === "button");
    expect(barTree().filter((entry) => typeof entry === "string")).toEqual(["2 artboards need sync", "Ignore this", "Sync"]);
    expect(buttons()).toHaveLength(2);
    (buttons()[1]!.props.onPress as () => void)();
    await settle();
    expect(living.named("sync")).toHaveLength(1);
    expect(barTree().filter((entry) => typeof entry === "string")).toEqual(["Syncing 2 artboards…", "View progress"]);

    // HTML completes while standalone screenshot session stops: bar stays visible with Ignore, View session, and Sync again alongside Undo pill.
    living.current = { ...living.current, pendingRefresh: FINISHED };
    await jest.advanceTimersByTimeAsync(LIVING_POLL_MS);
    living.current = { ...living.current, recapture: { ...living.current.recapture!, active: false, state: "stopped" } };
    controller.recheck();
    await settle();
    expect(barTree().filter((entry) => typeof entry === "string")).toEqual([
      "Screenshot sync stopped for SHOP",
      "Ignore this",
      "View session",
      "Sync again",
    ]);
    (buttons()[1]!.props.onPress as () => void)();
    expect(opened).toEqual(["agt_recap_1"]);

    // Permission-waiting standalone session highlights Review permission.
    living.current = {
      ...living.current,
      recapture: { ...living.current.recapture!, active: true, state: "waiting_permission" },
    };
    controller.recheck();
    await settle();
    expect(barTree().filter((entry) => typeof entry === "string")).toEqual([
      "Screenshot sync session is waiting for permission",
      "Review permission",
    ]);

    let undone = false;
    let dismissed = false;
    const noticeNodes = flatten(
      LivingNoticeBanner({
        notice: { text: "Artboards updated: 1", label: "Undo", run: () => (undone = true) },
        onDismiss: () => (dismissed = true),
        t,
        colors: THEME as never,
      }),
    );
    const noticeBtns = buttons(noticeNodes);
    expect(noticeBtns).toHaveLength(2);
    (noticeBtns[0]!.props.onPress as () => void)();
    (noticeBtns[1]!.props.onPress as () => void)();
    expect(undone).toBe(true);
    expect(dismissed).toBe(true);
  });
});

describe("Settings and Design home", () => {
  test("the Living model select never offers the Design route, default route, or Opus, and keeps a vanished choice visible", () => {
    const options = [
      { value: "smart-router/default", label: "Default" },
      { value: "smart-router/mechanical", label: "Mechanical" },
      { value: "smart-router/design", label: "Design" },
      { value: "claude/claude-opus-5-6", label: "Opus 5.6" },
      { value: "smart-router/custom", label: "Custom", description: "claude/opus" },
      { value: "codex/gpt-mini", label: "GPT mini" },
    ];
    expect(livingModelChoices(options, "auto", t).map((choice) => choice.value)).toEqual([
      "auto",
      "smart-router/mechanical",
      "codex/gpt-mini",
    ]);
    const missing = livingModelChoices(options, "gemini/flash", t);
    expect(missing.at(-1)).toEqual({ value: "gemini/flash", label: "gemini/flash (unavailable)" });
  });

  test("a stale card counts its artboards, and falls back when an older host sends no counts", () => {
    expect(livingStaleMeta({ livingStaleArtboardCount: 2, livingTotalArtboardCount: 7 }, t)).toBe(dict.homeLivingStaleCount!.replace("{{count}}", "2").replace("{{total}}", "7"));
    expect(livingStaleMeta({}, t)).toBe("Code updated");
    expect(modelLabel("smart-router/mechanical")).toBe("Mechanical");
    expect(modelLabel("claude/claude-haiku-5-5")).toBe("Haiku 5.5");
    expect(modelLabel("antigravity/gemini-helium")).toBe("Gemini Helium");
  });
});
