import { afterEach, describe, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import type { ReactElement, ReactNode } from "react";
import en from "../client/locales/en.json";
import {
  LivingImpactController,
  type LivingImpactHost,
  type LivingNotice,
  livingStaleMeta,
  modelLabel,
  type Translate,
} from "../client/living-impact";
import { livingModelChoices } from "../client/living-models";
import { type CanvasApi, mountCanvas } from "../client/web/canvas";
import type { DesignSyncItem, DesignView, LivingArtboardImpact, LivingImpactReport } from "../shared/rpc";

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
const wait = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));

const OLD = "a".repeat(40);
const TARGET = "b".repeat(40);
const NEXT_TARGET = "c".repeat(40);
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
    reason: null,
    ...over,
  };
}

function report(over: Partial<LivingImpactReport> = {}): LivingImpactReport {
  const artboards = over.artboards ?? [
    board("home"),
    board("shop", { kind: "screenshot", filteredPaths: [{ path: "src/shop/ShopTests.swift", reason: "test_or_fixture" }] }),
    board("about", { status: "fresh", uiChangedPaths: [] }),
  ];
  return {
    slug: "alpha",
    designId: "d-1",
    livingConfigHash: CONFIG_HASH,
    liveDigest: DIGEST,
    hasLiving: true,
    livingEnabled: true,
    scopingMode: "artboard",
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
    summary: null,
    summaryRun: null,
    pendingRefresh: null,
    resolvedModelPreview: "smart-router/mechanical",
    resolvedModelError: null,
    error: null,
    ...over,
  };
}

const PULLED = { authorized: false, source: "remote_pull", reason: "not confirmed here" };

function summaryRun(): NonNullable<LivingImpactReport["summaryRun"]> {
  return {
    runId: "sum-1",
    targetCommit: TARGET,
    inputHash: DIGEST,
    outputPath: "/tmp/out.json",
    status: "running",
    startedAt: 1,
    deadlineAt: 2,
  };
}

/** A host whose report changes the way the real one does after each call. */
function fakeLiving(initial: LivingImpactReport) {
  const calls: Array<{ name: string; args: unknown[] }> = [];
  const living = {
    current: initial,
    calls,
    named: (name: string) => calls.filter((call) => call.name === name).map((call) => call.args),
  };
  const log = (name: string, args: unknown[]) => void calls.push({ name, args });
  const api = {
    checkLivingDesigns: async (...args) => {
      log("check", args);
      return { defaultBranch: "main", items: [] };
    },
    getLivingImpact: async (...args) => {
      log("impact", args);
      return { ...living.current, slug: args[0] };
    },
    summarizeLivingImpact: async (...args) => {
      log("summary", args);
      living.current = { ...living.current, summaryRun: summaryRun() };
      return { slug: args[0], status: "running", runId: "sum-1", error: null };
    },
    startLivingRefresh: async (...args) => {
      log("refresh", args);
      return { slug: args[0], status: "running", runId: "ref-1", error: null };
    },
    markLivingAligned: async (slug, opts) => {
      log("align", [slug, opts]);
      const prev = living.current;
      const ids = opts?.artboardIds ?? living.current.artboards.map((b) => b.artboardId);
      const undoSnapshot = {
        designReflectedCommit: prev.reflectedCommit,
        artboards: Object.fromEntries(
          ids.map((id) => {
            const b = prev.artboards.find((entry) => entry.artboardId === id);
            return [id, { present: true, reflectedCommit: b?.reflectedCommit ?? null }];
          }),
        ),
        postAlignDigest: DIGEST,
      };
      living.current = report({
        ...living.current,
        artboards: living.current.artboards.map((b) =>
          ids.includes(b.artboardId)
            ? { ...b, status: opts?.targetCommit === TARGET ? "fresh" : "stale", reflectedCommit: opts?.targetCommit ?? null }
            : b,
        ),
        staleArtboardCount: undefined,
      } as Partial<LivingImpactReport>);
      living.current.staleArtboardCount = living.current.artboards.filter((b) => b.status === "stale").length;
      return { slug, alignedArtboardIds: ids, targetCommit: opts?.targetCommit ?? TARGET, allAligned: false, undoSnapshot };
    },
    restoreLivingBaselines: async (slug, snapshot) => {
      log("restore", [slug, snapshot]);
      living.current = report({
        ...living.current,
        reflectedCommit: snapshot.designReflectedCommit,
        artboards: living.current.artboards.map((b) => {
          const entry = snapshot.artboards[b.artboardId];
          if (!entry) return b;
          const commit = entry.present ? (entry.reflectedCommit ?? null) : snapshot.designReflectedCommit;
          return {
            ...b,
            reflectedCommit: commit,
            status: commit === TARGET ? "fresh" : commit ? "stale" : "unknown",
          };
        }),
        staleArtboardCount: undefined,
      } as Partial<LivingImpactReport>);
      living.current.staleArtboardCount = living.current.artboards.filter((b) => b.status === "stale").length;
      return { slug, restored: true };
    },
    suggestLivingScopes: async (slug) => {
      log("suggest", [slug]);
      return {
        slug,
        sharedWatchPaths: ["src/theme"],
        artboards: {
          home: { watchPaths: ["src/home"], kind: "html", kindReason: "" },
          shop: { watchPaths: [], kind: "screenshot", kindReason: "" },
        },
      };
    },
    updateLivingScopes: async (...args) => {
      log("scopes", args);
      living.current = { ...living.current, scopingMode: "artboard" };
      return { slug: args[0], livingConfigHash: CONFIG_HASH, scopingMode: "artboard" };
    },
    applyLivingCandidate: async (...args) => {
      log("candidate", args);
      living.current = { ...living.current, pendingRefresh: null };
      return { slug: args[0], status: args[1] === "apply" ? "applied" : "stale", appliedCommit: null };
    },
  } satisfies Partial<CanvasApi>;
  return { living, api };
}

function syncItem(source: LivingImpactReport): DesignSyncItem {
  const stale = source.artboards.filter((b) => b.status === "stale").map((b) => b.artboardId);
  return {
    slug: source.slug,
    livingStatus: source.status,
    livingChangedPaths: [],
    livingCandidateReady: Boolean(source.pendingRefresh?.candidateReady),
    livingStaleArtboardIds: stale,
    livingStaleCount: stale.length,
    livingTotalArtboards: source.artboards.length,
    livingRunId: source.pendingRefresh?.runId ?? null,
    livingSelectedArtboards: source.pendingRefresh?.selectedArtboardIds ?? [],
  } as unknown as DesignSyncItem;
}

let cleanup: (() => void) | null = null;
afterEach(() => {
  cleanup?.();
  cleanup = null;
});

function mountDesktop(
  initial: LivingImpactReport,
  opts: { readOnly?: boolean; withAgent?: boolean; api?: Partial<CanvasApi> } = {},
) {
  const win = new Window({ url: "http://localhost/" });
  const host = win.document.createElement("div") as unknown as HTMLElement;
  Object.defineProperty(host, "clientWidth", { value: 1200 });
  win.document.body.append(host as never);
  const { living, api: livingApi } = fakeLiving(initial);
  const sent: Array<{ agentId: string; text: string; messageId: string }> = [];
  const created: string[] = [];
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
      designs: [{ ...syncItem(living.current), status: "synced" }],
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
    readOnly: opts.readOnly,
    initialAgents: [{ id: "agt_left", title: "Left chat", provider: "x", model: null, status: "idle", updatedAt: null }],
    initialActiveLeftAgentId: opts.withAgent === false ? null : "agt_left",
    onSlugChange: () => {},
    pollMs: 60_000,
    livingPollMs: 20,
  });
  cleanup = () => {
    handle.destroy();
    win.happyDOM.close();
  };
  const find = <T extends HTMLElement = HTMLButtonElement>(id: string) =>
    host.querySelector<T>(`[data-testid="design-canvas-${id}"]`);
  const click = async (id: string) => {
    const node = find(id);
    if (!node) throw new Error(`No control "${id}"`);
    if (node.disabled) throw new Error(`Control "${id}" is disabled`);
    node.click();
    await wait();
  };
  return { host, handle, living, sent, created, find, click };
}

describe("desktop Living Design", () => {
  test("opening a canvas checks with Git only and marks just the affected artboards", async () => {
    const { living, find } = mountDesktop(report());
    await wait();

    expect(living.named("check")).toEqual([[{ fetchOrigin: false }]]);
    expect(living.calls.map((call) => call.name)).toEqual(["check"]);
    expect(find("sync-bar")!.textContent).toContain("2/3 artboards have code updates");
    expect(find("stale-badge-home")).toBeTruthy();
    expect(find("stale-badge-shop")).toBeTruthy();
    expect(find("stale-badge-about")).toBeNull();
    expect(find("sync-pill")!.title).toContain("Product code changes are tracked separately");
  });

  test("an artboard's badge opens the panel on that artboard, and closing returns to the previous tab", async () => {
    const { find, click, host } = mountDesktop(report());
    await wait();
    await click("stale-badge-shop");
    expect(find("impact-board-shop")!.classList.contains("dc-impact-focus")).toBe(true);
    expect(find("impact-board-home")!.classList.contains("dc-impact-focus")).toBe(false);
    expect(find("impact-panel")!.hidden).toBe(false);
    expect(find("living-align")).toBeNull();

    await click("living-view");
    expect(find("impact-panel")!.hidden).toBe(true);
    expect(host.querySelector<HTMLElement>(".dc-side")!.hidden).toBe(false);
    expect(host.querySelector(".dc-tab.dc-on")!.textContent).toContain("Comments");
  });

  test("a screenshot artboard is handed to chat and never offered an HTML refresh", async () => {
    const { living, sent, find, click, host } = mountDesktop(report());
    await wait();
    await click("living-view");
    expect(host.querySelectorAll(".dc-impact-check")).toHaveLength(1);
    expect(find("impact-board-shop")!.querySelector(".dc-impact-check")).toBeNull();

    await click("impact-refresh");
    expect(living.named("refresh")).toEqual([
      [
        "alpha",
        ["home"],
        {
          expectedDesignId: "d-1",
          expectedLivingConfigHash: CONFIG_HASH,
          expectedTargetCommit: TARGET,
          expectedLiveDigest: DIGEST,
        },
      ],
    ]);

    await click("impact-recapture-shop");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.agentId).toBe("agt_left");
    expect(sent[0]!.text).toContain(`${OLD}..${TARGET}`);
    expect(sent[0]!.text).toContain(`reflectedCommit set to "${TARGET}"`);
    expect(sent[0]!.text).toContain("src/shop/View.swift");
    expect(sent[0]!.text).not.toContain("home.html");

    await click("impact-recapture-shop");
    expect(sent[1]!.messageId).not.toBe(sent[0]!.messageId);
  });

  test("with no chat open, a recapture request starts one and lands in it", async () => {
    const { sent, created, click } = mountDesktop(report(), { withAgent: false });
    await wait();
    await click("living-view");
    await click("impact-recapture-shop");
    expect(created).toEqual(["alpha"]);
    expect(sent.map((message) => message.agentId)).toEqual(["agt_new"]);
  });

  test("a cloud-pulled design previews, hands off and aligns freely, and asks inline before a model runs", async () => {
    const { living, sent, find, click } = mountDesktop(report({ authState: PULLED }));
    await wait();
    expect(find("impact-confirm")).toBeNull();
    await click("living-view");
    expect(find("impact-confirm")).toBeNull();
    await click("impact-recapture-shop");
    await click("impact-align-shop");
    expect(sent).toHaveLength(1);
    expect(living.named("align")).toEqual([["alpha", { artboardIds: ["shop"], targetCommit: TARGET }]]);

    await click("impact-summary");
    expect(living.named("summary")).toHaveLength(0);
    expect(find("impact-confirm")!.textContent).toContain("Mechanical");
    expect(find("impact-confirm")!.textContent).toContain("summarize");
    await click("impact-confirm-cancel");
    expect(find("impact-confirm")).toBeNull();

    await click("impact-refresh");
    expect(living.named("refresh")).toHaveLength(0);
    expect(find("impact-confirm")!.textContent).toContain("1");
    expect(find("impact-confirm")!.textContent).toContain("preview");
    await click("impact-confirm-run");
    expect(living.named("refresh")).toEqual([
      [
        "alpha",
        ["home"],
        {
          authorizeLocal: true,
          expectedDesignId: "d-1",
          expectedLivingConfigHash: CONFIG_HASH,
          expectedTargetCommit: TARGET,
          expectedLiveDigest: DIGEST,
        },
      ],
    ]);
  });

  test("a running summary is polled until it settles, then shows per-artboard results and stops polling", async () => {
    const { living, find, click } = mountDesktop(report());
    await wait();
    await click("living-view");
    await click("impact-summary");
    expect(living.named("summary")).toEqual([
      [
        "alpha",
        {
          expectedDesignId: "d-1",
          expectedLivingConfigHash: CONFIG_HASH,
          expectedTargetCommit: TARGET,
          expectedLiveDigest: DIGEST,
        },
      ],
    ]);
    expect(find("impact-summary-card")!.textContent).toContain("Reading the diff");

    living.current = {
      ...living.current,
      summaryRun: null,
      summary: {
        targetCommit: TARGET,
        inputHash: DIGEST,
        generatedAt: 1,
        overview: "Header is taller.",
        artboards: { home: { headline: "New header", bullets: ["Adds a search field"], visualImpact: "high" } },
      },
    };
    await wait(80);
    expect(find("impact-panel")!.textContent).toContain("Header is taller.");
    expect(find("impact-board-home")!.textContent).toContain("Adds a search field");
    expect(find("impact-board-home")!.textContent).toContain("Large change");
    const settled = living.named("impact").length;
    await wait(80);
    expect(living.named("impact")).toHaveLength(settled);
  });

  test("a staged update is applied against the run on screen, and blocks have no overwrite path", async () => {
    const pendingRefresh = {
      status: "candidate_ready" as const,
      runId: "ref-9",
      targetCommit: TARGET,
      selectedArtboardIds: ["home"],
      candidateReady: true,
      resolvedModel: null,
      lastError: null,
      deadlineAt: null,
    };
    const ready = mountDesktop(report({ pendingRefresh, status: "candidate_ready" }));
    await wait(50);
    await ready.click("living-view");
    expect(ready.find("impact-align-home")!.disabled).toBe(true);
    expect(ready.find("impact-align-shop")!.disabled).toBe(false);
    await ready.click("living-apply");
    expect(ready.living.named("candidate")).toEqual([["alpha", "apply", "ref-9"]]);
    cleanup?.();

    const blocked = mountDesktop(
      report({ pendingRefresh: { ...pendingRefresh, status: "blocked_by_local_changes" }, status: "blocked_by_local_changes" }),
    );
    await wait(50);
    expect(blocked.find("living-apply")).toBeNull();
    await blocked.click("living-discard");
    expect(blocked.living.named("candidate")).toEqual([["alpha", "discard", "ref-9"]]);
  });

  test("marking all aligned clears the bar and can be undone to the previous baselines", async () => {
    const { living, find, click, host } = mountDesktop(report());
    await wait();
    await click("living-align");
    expect(living.named("align")).toEqual([["alpha", { targetCommit: TARGET }]]);
    expect(find("sync-bar")!.hidden).toBe(true);
    expect(find("stale-badge-home")).toBeNull();
    const toastNode = host.querySelector<HTMLElement>(".dc-toast")!;
    expect(toastNode.textContent).toContain("Marked aligned: 2");
    expect(toastNode.classList.contains("dc-toast-interactive")).toBe(true);
    expect(host.querySelector("style")!.textContent).toContain(".dc-toast.dc-toast-interactive { pointer-events: auto;");

    host.querySelector<HTMLButtonElement>(".dc-toast-action")!.click();
    await wait();
    expect(living.named("restore")).toHaveLength(1);
    expect(living.named("restore")[0]![0]).toBe("alpha");
    expect(find("sync-bar")!.hidden).toBe(false);
  });

  test("M4 & L1: fresh design keeps a low-key toolbar pill, surfaces fetch failures and fresh filtered/dirty details, and reports discard errors honestly", async () => {
    const freshReport = report({
      status: "fresh",
      originFetched: false,
      artboards: [
        board("home", {
          status: "fresh",
          uiChangedPaths: [],
          filteredPaths: [{ path: "src/home/Home.test.tsx", reason: "test_or_fixture" }],
          dirtyPaths: ["src/home/Draft.tsx"],
        }),
      ],
    });
    const { find, click, host } = mountDesktop(freshReport);
    await wait();
    // Bar is hidden when fresh, but the subtle living pill stays accessible so the user can fetch latest!
    expect(find("sync-bar")!.hidden).toBe(true);
    expect(find("living-pill")!.hidden).toBe(false);
    await click("living-pill");
    expect(find("impact-panel")!.hidden).toBe(false);
    expect(find("impact-panel")!.textContent).toContain("Home.test.tsx");
    expect(find("impact-panel")!.textContent).toContain("Draft.tsx");

    // Fetch latest returning originFetched: false surfaces an explicit fetch-failed warning.
    await click("impact-fetch");
    expect(find("impact-fetch-failed")).toBeTruthy();
    expect(find("impact-fetch-failed")!.textContent).toContain("Couldn't fetch from origin");
    cleanup?.();

    // L1: discard returning an error must notify error rather than "Update discarded".
    const staleDiscard = mountDesktop(
      report({
        status: "candidate_ready",
        pendingRefresh: {
          status: "candidate_ready",
          runId: "ref-stale",
          targetCommit: TARGET,
          selectedArtboardIds: ["home"],
          candidateReady: true,
          resolvedModel: null,
          lastError: null,
          deadlineAt: null,
        },
      }),
      {
        api: {
          applyLivingCandidate: async () => ({
            slug: "alpha",
            status: "candidate_ready",
            appliedCommit: null,
            error: "Candidate runId changed in another window.",
          }),
        },
      },
    );
    await wait(50);
    await staleDiscard.click("living-discard");
    expect(staleDiscard.host.querySelector(".dc-toast")!.textContent).toContain("Candidate runId changed");
    expect(staleDiscard.host.querySelector(".dc-toast")!.textContent).not.toContain("Update discarded");
  });

  test("coarse tracking is split through an editable preview that rejects unusable paths", async () => {
    const { living, find, click, host } = mountDesktop(report({ scopingMode: "coarse" }));
    await wait();
    await click("living-view");
    await click("impact-split");
    expect(living.named("scopes")).toHaveLength(0);
    const field = (key: string) => host.querySelector<HTMLTextAreaElement>(`[data-key="scope:${key}"]`)!;
    const type = (key: string, value: string) => {
      field(key).value = value;
      field(key).dispatchEvent(new (host.ownerDocument.defaultView as unknown as Window).Event("input") as never);
    };
    type("shop", "../outside");
    await click("impact-scope-apply");
    expect(living.named("scopes")).toHaveLength(0);
    expect(find("impact-scope-editor")!.textContent).toContain("“../outside” isn't a valid path");
    expect(field("shop").value).toBe("../outside");

    type("shop", "src/shop\nsrc/cart");
    await click("impact-scope-apply");
    expect(living.named("scopes")).toEqual([
      [
        "alpha",
        {
          sharedWatchPaths: ["src/theme"],
          artboards: { home: { watchPaths: ["src/home"] }, shop: { watchPaths: ["src/shop", "src/cart"] } },
        },
      ],
    ]);
    expect(find("impact-coarse")).toBeNull();
  });

  test("a slow response for the previous design never reaches the one now on screen", async () => {
    let release: (value: LivingImpactReport) => void = () => {};
    const { handle, find, click } = mountDesktop(report(), {
      api: {
        getLivingImpact: (slug) =>
          slug === "alpha"
            ? new Promise((resolve) => (release = resolve))
            : Promise.resolve(report({ slug, artboards: [], hasLiving: false })),
      },
    });
    await wait();
    await click("living-view");
    handle.select("beta");
    await wait();
    release(report());
    await wait();
    expect(find("sync-bar")!.hidden).toBe(true);
    expect(find("impact-panel")!.hidden).toBe(true);
    expect(find("stale-badge-home")).toBeNull();
  });

  test("a read-only canvas shows no Living status and calls nothing", async () => {
    const { living, find } = mountDesktop(report(), { readOnly: true });
    await wait();
    expect(living.calls).toEqual([]);
    expect(find("sync-bar")!.hidden).toBe(true);
    expect(find("stale-badge-home")).toBeNull();
  });
});

function controllerFor(initial: LivingImpactReport, over: Partial<LivingImpactHost> = {}) {
  const { living, api } = fakeLiving(initial);
  const notices: LivingNotice[] = [];
  const sent: string[] = [];
  const controller = new LivingImpactController({
    api: () => api,
    flushEdits: async () => {},
    sendToChat: async (_slug, build) => {
      sent.push(build("agt").text);
      return { agentId: "agt", title: "Chat" };
    },
    designContext: () => ({ manifest: null, storagePath: "/store" }),
    onDesignChanged: () => {},
    onLivingChanged: () => {},
    notify: (notice) => void notices.push(notice),
    pollMs: 20,
    ...over,
  });
  controller.setSlug("alpha");
  cleanup = () => controller.destroy();
  return { controller, living, api, notices, sent };
}

describe("Living Design controller", () => {
  test("a confirmation the host rejects as outdated is asked again with the new commit, never resent silently", async () => {
    const { controller, living, api } = controllerFor(report({ authState: PULLED }));
    controller.open();
    await wait();
    await controller.requestSummary();
    const refused: unknown[] = [];
    api.summarizeLivingImpact = async (_slug, options) => {
      refused.push(options);
      living.current = report({ authState: PULLED, targetCommit: NEXT_TARGET });
      throw new Error("Target commit changed before confirmation.");
    };
    await controller.confirmModelRun();
    expect(refused).toHaveLength(1);
    expect(controller.getState().error).toContain("Target commit changed");
    expect(controller.getState().confirm?.anchors?.expectedTargetCommit).toBe(NEXT_TARGET);
  });

  test("the preview is taken after unsaved edits settle, so the confirmed digest is the one on disk", async () => {
    const settled = "3".repeat(64);
    const setup = controllerFor(report({ authState: PULLED }), {
      flushEdits: async () => {
        setup.living.current = report({ authState: PULLED, liveDigest: settled });
      },
    });
    setup.controller.open();
    await wait();
    await setup.controller.requestSummary();
    expect(setup.controller.getState().confirm?.anchors?.expectedLiveDigest).toBe(settled);
  });

  test("polling pauses while the canvas is hidden", async () => {
    let visible = false;
    const { controller, living } = controllerFor(report({ summaryRun: summaryRun() }), { isVisible: () => visible });
    await controller.load();
    await wait(80);
    expect(living.named("impact")).toHaveLength(1);
    visible = true;
    await wait(60);
    expect(living.named("impact").length).toBeGreaterThan(1);
  });
});

// ---- Mobile: the sheet is plain functions of its props, so its element tree can be read directly. ----

const hostElement = (name: string) => name as unknown as never;
void mock.module("react-native", () => ({
  ActivityIndicator: hostElement("ActivityIndicator"),
  Pressable: hostElement("Pressable"),
  Text: hostElement("Text"),
  View: hostElement("View"),
}));
void mock.module("@getpaseo/plugin/client/ui", () => ({
  Icon: hostElement("Icon"),
  TextInput: hostElement("TextInput"),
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
  async function mobile(initial: LivingImpactReport) {
    const { LivingBarView, LivingImpactSheet, LivingImpactSheetFooter } = await import("../client/mobile-living");
    const setup = controllerFor(initial);
    await setup.controller.load();
    const base = () => ({
      state: setup.controller.getState(),
      controller: setup.controller,
      t,
      colors: THEME,
      syncBusy: false,
      undo: null,
    });
    const tree = () => [
      ...flatten(LivingBarView(base())),
      ...flatten(
        LivingImpactSheet({ ...base(), expanded: new Set(), hideFooter: true, onToggle() {}, onShowArtboard() {}, chatTarget: null }),
      ),
      ...flatten(LivingImpactSheetFooter({ ...base(), chatTarget: null })),
    ];
    const node = (id: string) =>
      tree().find((entry): entry is Host => typeof entry !== "string" && entry.props.testID === `living-${id}`);
    const press = async (id: string) => {
      const found = node(id);
      if (!found || found.props.disabled) throw new Error(`Cannot press "${id}"`);
      (found.props.onPress as () => void)();
      await wait();
    };
    const text = () => tree().filter((entry) => typeof entry === "string").join(" ");
    return { ...setup, node, press, text };
  }

  test("offers refresh for HTML, recapture for screenshots, and confirms a cloud-pulled design inline", async () => {
    const { living, sent, node, press, text } = await mobile(report({ authState: PULLED }));
    expect(text()).toContain("2/3 artboards have code updates");
    expect(node("check-home")).toBeTruthy();
    expect(node("check-shop")).toBeUndefined();
    expect(node("recapture-home")).toBeUndefined();
    await press("recapture-shop");
    expect(sent[0]).toContain("shop.html");

    await press("refresh");
    expect(living.named("refresh")).toHaveLength(0);
    expect(node("confirm")).toBeTruthy();
    await press("confirm-run");
    expect(living.named("refresh")[0]![1]).toEqual(["home"]);
    expect(living.named("refresh")[0]![2]).toMatchObject({ authorizeLocal: true, expectedTargetCommit: TARGET });
  });

  test("aligns one artboard or all of them, and settles a staged update by run", async () => {
    const aligned = await mobile(report());
    await aligned.press("align-shop");
    expect(aligned.living.named("align")).toEqual([["alpha", { artboardIds: ["shop"], targetCommit: TARGET }]]);
    await aligned.press("bar-align");
    expect(aligned.living.named("align")[1]).toEqual(["alpha", { targetCommit: TARGET }]);
    expect(aligned.node("bar")).toBeUndefined();
    cleanup?.();

    const staged = await mobile(
      report({
        status: "candidate_ready",
        pendingRefresh: {
          status: "candidate_ready",
          runId: "ref-4",
          targetCommit: TARGET,
          selectedArtboardIds: ["home"],
          candidateReady: true,
          resolvedModel: null,
          lastError: null,
          deadlineAt: null,
        },
      }),
    );
    await staged.press("bar-apply");
    expect(staged.living.named("candidate")).toEqual([["alpha", "apply", "ref-4"]]);
  });

  test("splits coarse tracking through the same editable preview", async () => {
    const { living, node, press } = await mobile(report({ scopingMode: "coarse" }));
    await press("split");
    (node("scope-shop")!.props.onChangeText as (text: string) => void)("src/shop");
    await press("scope-apply");
    expect(living.named("scopes")[0]![1]).toMatchObject({ artboards: { shop: { watchPaths: ["src/shop"] } } });
  });

  test("M4 mobile: surfaces fetch failures and fresh artboard filtered/dirty notes", async () => {
    const freshReport = report({
      status: "fresh",
      originFetched: false,
      artboards: [
        board("home", {
          status: "fresh",
          uiChangedPaths: [],
          filteredPaths: [{ path: "src/home/Home.test.tsx", reason: "test_or_fixture" }],
          dirtyPaths: ["src/home/Local.tsx"],
        }),
      ],
    });
    const { node, press, text } = await mobile(freshReport);
    await press("fetch");
    expect(node("fetch-failed")).toBeTruthy();
    expect(text()).toContain("Couldn't fetch from origin");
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
    expect(livingStaleMeta({ livingStaleArtboardCount: 2, livingTotalArtboardCount: 7 }, t)).toBe("2/7 artboards stale");
    expect(livingStaleMeta({}, t)).toBe("Code updated");
    expect(modelLabel("smart-router/mechanical")).toBe("Mechanical");
    expect(modelLabel("claude/claude-haiku-5-5")).toBe("Haiku 5.5");
    expect(modelLabel("antigravity/gemini-helium")).toBe("Gemini Helium");
  });
});
