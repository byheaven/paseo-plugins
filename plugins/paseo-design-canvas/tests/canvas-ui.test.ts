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

const flush = () => new Promise((resolve) => setTimeout(resolve, 25));

let activeWin: Window | null = null;

afterEach(() => {
  if (activeWin) {
    activeWin.happyDOM.close();
    activeWin = null;
  }
});

describe("canvas UI: cross-model target selector, queued send, PNG export & read-only guard", () => {
  function setup(overrides?: { readOnly?: boolean; comments?: Comment[] }) {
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
      readOnly: overrides?.readOnly,
      onSlugChange: () => {},
      pollMs: 60_000,
    });

    return { win, host, handle, sentCalls, pngCalls, agents };
  }

  test("defaults send target to active left conversation, stays enabled while busy (queued), and allows cross-model override", async () => {
    const { host, handle, sentCalls, agents } = setup();
    await flush();

    const select = host.querySelector<HTMLSelectElement>('[data-testid="design-canvas-target-agent"]')!;
    const sendBtn = host.querySelector<HTMLButtonElement>('[data-testid="design-canvas-send"]')!;
    expect(select.value).toBe("__auto__");
    // Even though Claude Main is running, Send stays enabled because delivery is queued!
    expect(sendBtn.disabled).toBe(false);

    // Override target to Codex Helper
    select.value = "agt_codex";
    select.dispatchEvent(new host.ownerDocument.defaultView!.Event("change"));
    sendBtn.click();
    await flush();

    expect(sentCalls).toHaveLength(1);
    expect(sentCalls[0]!.agentId).toBe("agt_codex");
    expect(sentCalls[0]!.text).toContain("/tmp/paseo-ext/repo-abc/profile/");
    expect(sentCalls[0]!.messageId).toMatch(/^dc-comments-profile-/);

    // If pinned agent disappears from liveAgents, send is blocked with warning (no silent drift!)
    handle.setAgents([agents[0]!], "agt_claude");
    await flush();
    expect(sendBtn.disabled).toBe(true);
    handle.destroy();
  });

  test("exports a single artboard PNG via the artboard header button", async () => {
    const { host, handle, pngCalls } = setup();
    await flush();

    const pngBtn = host.querySelector<HTMLButtonElement>('[data-testid="design-canvas-export-png-mobile"]')!;
    expect(pngBtn).toBeTruthy();
    pngBtn.click();
    await flush();

    expect(pngCalls).toEqual([{ slug: "profile", artboardId: "mobile", height: 844 }]);
    handle.destroy();
  });

  test("shows read-only banner and hides send controls when opened read-only", async () => {
    const { host, handle } = setup({ readOnly: true });
    await flush();

    expect(host.querySelector(".dc-readonly-banner")).toBeTruthy();
    const sendBtn = host.querySelector<HTMLButtonElement>('[data-testid="design-canvas-send"]')!;
    expect(sendBtn.hidden).toBe(true);
    handle.destroy();
  });
});
