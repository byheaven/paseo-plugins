import { setImmediate } from "node:timers/promises";
import { afterEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import en from "../client/locales/en.json";
import { type CanvasApi, mountCanvas, type Translate } from "../client/web/canvas";
import type { Comment } from "../shared/design";
import type { DesignView, WorkspaceAgentSummary } from "../shared/rpc";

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

let activeWin: Window | null = null;
let activeDestroy: (() => void) | null = null;

afterEach(async () => {
  activeDestroy?.();
  activeDestroy = null;
  if (activeWin) {
    await activeWin.happyDOM.close();
    activeWin = null;
  }
});

describe("canvas UI: cross-model target selector, queued send, PNG export & read-only guard", () => {
  function setup(overrides?: { readOnly?: boolean; comments?: Comment[]; startsChat?: boolean; onShowHistory?: (slug: string) => void }) {
    const win = new Window({ url: "http://localhost/" });
    activeWin = win;
    const host = win.document.createElement("div") as unknown as HTMLElement;
    Object.defineProperty(host, "clientWidth", { value: 1100 });
    Object.defineProperty(host, "clientHeight", { value: 700 });
    win.document.body.append(host as never);

    const sentCalls: Array<{ agentId: string; text: string; messageId: string; targetSlug: string }> = [];
    const pngCalls: Array<{ slug: string; artboardId: string; height: number }> = [];
    const comments: Comment[] = overrides?.comments ?? [
      {
        id: "c-abcd1234",
        number: 1,
        body: "Make CTA warmer",
        status: "pending",
        createdAt: 1000,
        anchor: {
          artboardId: "mobile",
          dcId: "cta",
          path: "button",
          tag: "button",
          text: "Continue",
          html: '<button data-dc-id="cta">Continue</button>',
          rect: { x: 10, y: 20, width: 120, height: 40 },
        },
      },
    ];

    const designView: DesignView = {
      slug: "profile",
      storagePath: "/tmp/paseo-ext/repo-abc",
      readOnly: Boolean(overrides?.readOnly),
      manifest: {
        version: 1,
        title: "Profile",
        kind: "prototype",
        artboards: [{ id: "mobile", title: "Mobile", file: "mobile.html", width: 390, height: 844 }],
      },
      error: null,
      artboards: [
        {
          id: "mobile",
          title: "Mobile",
          file: "mobile.html",
          width: 390,
          height: 844,
          html: '<!doctype html><body><button data-dc-id="cta">Continue</button></body>',
          error: null,
          version: "v1",
          source: "s1",
        },
      ],
      comments,
      tweakValues: {},
      version: "dv1",
    };

    const createdCalls: Array<{ slug: string; provider?: string }> = [];
    const api: CanvasApi = {
      listDesigns: async () => ({
        initialized: true,
        storagePath: "/tmp/paseo-ext/repo-abc",
        readOnly: Boolean(overrides?.readOnly),
        designs: [{ slug: "profile", title: "Profile", kind: "prototype", artboards: 1, openComments: comments.length, error: null }],
        version: "lv1",
      }),
      getDesign: async () => designView,
      getDesignVersion: async () => designView.version,
      addComment: async () => comments[0]!,
      updateComment: async () => comments[0]!,
      deleteComment: async () => {},
      markSent: async () => {},
      moveElement: async () => ({ source: "s2", version: "v2" }),
      editText: async () => ({ source: "s2", version: "v2" }),
      saveTweaks: async () => ({ values: {}, versions: {} }),
      moveArtboard: async () => {},
      sendToAgent: async (agentId, text, messageId, targetSlug) => {
        sentCalls.push({ agentId, text, messageId, targetSlug });
      },
      createSession: async (slug, opts) => {
        createdCalls.push({ slug, provider: opts?.provider });
        return { agentId: "agt_new_left", title: "Design: Profile" };
      },
      startDesign: async () => {},
      renameDesign: async () => {},
      deleteDesign: async () => ".trash/profile",
      exportDesign: async () => ({ fileName: "profile.zip", base64: "" }),
      importDesign: async () => ({ slug: "profile", title: "Profile", kept: [] }),
      pickZip: async () => null,
      exportArtboardPng: async (slug, artboardId, height) => {
        pngCalls.push({ slug, artboardId, height });
        return {
          fileName: `${slug}-${artboardId}.png`,
          base64: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64"),
          width: 390,
          height,
          scale: 2,
        };
      },
    };

    const agents: WorkspaceAgentSummary[] = [
      { id: "agt_claude", title: "Claude Main", provider: "claude", model: "opus", status: "running", updatedAt: null },
      { id: "agt_codex", title: "Codex Helper", provider: "codex", model: "gpt-6.3", status: "idle", updatedAt: null },
    ];

    const handle = mountCanvas({
      host,
      t,
      api,
      theme: THEME,
      initialSlug: "profile",
      initialAgents: agents,
      initialActiveLeftAgentId: "agt_claude",
      initialLaunchModels: {
        inherited: { value: "claude/opus", provider: "claude", model: "opus", label: "Claude Main" },
        routes: [{ value: "smart-router/feature", provider: "smart-router", model: "feature", label: "Feature", isRoute: true }],
        providers: [
          { provider: "codex", label: "Codex", models: [{ value: "codex/gpt-6.3", provider: "codex", model: "gpt-6.3", label: "GPT 6.3" }] },
        ],
      },
      readOnly: overrides?.readOnly,
      startsChat: overrides?.startsChat,
      onShowHistory: overrides?.onShowHistory,
      onSlugChange: () => {},
      pollMs: 60_000,
    });
    activeDestroy = handle.destroy;

    return { win, host, handle, sentCalls, createdCalls, pngCalls, agents };
  }

  test("offers strictly two send options (auto left chat + immediate new chat with model picker), stays queued while busy, and refuses silent drift", async () => {
    const { host, handle, sentCalls, createdCalls, agents } = setup();
    await setImmediate();

    // Strictly two options (no legacy full-agent <select>)
    expect(host.querySelector("select.dc-target-select")).toBeNull();
    const autoBtn = host.querySelector<HTMLButtonElement>('[data-testid="design-canvas-target-agent-auto"]')!;
    const newBtn = host.querySelector<HTMLButtonElement>('[data-testid="design-canvas-target-agent-new"]')!;
    const modelBtn = host.querySelector<HTMLButtonElement>('[data-testid="design-canvas-target-agent-model"]')!;
    const sendBtn = host.querySelector<HTMLButtonElement>('[data-testid="design-canvas-send"]')!;
    expect(autoBtn.textContent).toContain("Current left chat");
    expect(sendBtn.textContent).toContain("Claude Main");
    // Even though Claude Main is running, Send stays enabled because delivery is queued!
    expect(sendBtn.disabled).toBe(false);

    // Send goes directly to active left conversation
    sendBtn.click();
    await setImmediate();
    expect(sentCalls).toHaveLength(1);
    expect(sentCalls[0]!.agentId).toBe("agt_claude");
    expect(sentCalls[0]!.text).toContain("/tmp/paseo-ext/repo-abc/profile/");
    expect(sentCalls[0]!.messageId).toMatch(/^dc-comments-profile-/);

    // Clicking New chat immediately creates a blank left conversation (zero auto-send)
    newBtn.click();
    await setImmediate();
    expect(createdCalls).toEqual([{ slug: "profile", provider: undefined }]);
    expect(sentCalls).toHaveLength(1);
    expect(autoBtn.title).toContain("Design: Profile");

    // Picking a route from the model popover creates a blank chat with that route
    modelBtn.click();
    const items = [...host.querySelectorAll<HTMLButtonElement>(".dc-model-item")];
    const routeItem = items.find((btn) => btn.textContent?.includes("Feature"));
    expect(routeItem).toBeTruthy();
    routeItem!.click();
    await setImmediate();
    expect(createdCalls).toEqual([
      { slug: "profile", provider: undefined },
      { slug: "profile", provider: "smart-router/feature" },
    ]);
    expect(sentCalls).toHaveLength(1);

    // If active left agent disappears (no active left chat), send is blocked (zero silent drift to another agent!)
    handle.setAgents([agents[1]!], null);
    expect(sendBtn.disabled).toBe(true);
  });

  test("opens the history of the design on screen from the toolbar", async () => {
    const opened: string[] = [];
    const { host } = setup({ onShowHistory: (slug) => opened.push(slug) });
    await setImmediate();
    host.querySelector<HTMLButtonElement>('[data-testid="design-canvas-history"]')!.click();
    expect(opened).toEqual(["profile"]);
  });

  test("a canvas without a chat offers one way to send: the first message of a new chat", async () => {
    const { host, handle, sentCalls } = setup({ startsChat: true });
    handle.setAgents([{ id: "new-chat", title: "New chat", provider: "", model: null, status: "idle", updatedAt: null }], "new-chat");
    await setImmediate();
    const auto = host.querySelector<HTMLElement>('[data-testid="design-canvas-target-agent-auto"]')!;
    expect(auto.closest("[hidden]")).toBeTruthy();
    host.querySelector<HTMLButtonElement>('[data-testid="design-canvas-send"]')!.click();
    await setImmediate();
    expect(sentCalls.map((call) => call.agentId)).toEqual(["new-chat"]);
  });

  test("exports a single artboard PNG via the artboard header button", async () => {
    const { host, pngCalls } = setup();
    await setImmediate();

    const pngBtn = host.querySelector<HTMLButtonElement>('[data-testid="design-canvas-export-png-mobile"]')!;
    expect(pngBtn).toBeTruthy();
    pngBtn.click();
    await setImmediate();

    expect(pngCalls).toEqual([{ slug: "profile", artboardId: "mobile", height: 844 }]);
  });

  test("shows read-only banner and hides send controls when opened read-only", async () => {
    const { host } = setup({ readOnly: true });
    await setImmediate();

    expect(host.querySelector(".dc-readonly-banner")).toBeTruthy();
    const sendBtn = host.querySelector<HTMLButtonElement>('[data-testid="design-canvas-send"]')!;
    expect(sendBtn.hidden).toBe(true);
  });
});
