import { beforeEach, expect, mock, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { HostProjectOverviewSnapshot } from "../shared/project-overview";
import { DEFAULT_ASK_INBOX_CONFIG, type AskInboxConfig } from "../shared/settings";
import { ProjectOverviewService } from "../server/project-overview-service";
import {
  computeCrossHostOverviewState,
  markHostOverviewUnsettled,
  receiveHostOverviewSnapshot,
  registerOverviewHost,
  resetOverviewStoreForTests,
} from "./overview-store";

const Container = ({ children }: { children?: ReactNode }) => children ?? null;
mock.module("react-native", () => ({
  Platform: { OS: "web" },
  View: Container,
  Text: ({ children }: { children?: ReactNode }) => createElement("span", {}, children),
  Pressable: ({
    children,
    testID,
  }: {
    children?: ReactNode;
    testID?: string;
    onPress?: () => void;
  }) => createElement("button", { "data-testid": testID }, children),
}));
mock.module("@getpaseo/plugin/client/ui", () => ({
  Icon: () => null,
  Loading: () => createElement("span", {}, "loading"),
  Markdown: ({ content, children }: { content?: string; children?: ReactNode }) =>
    createElement("div", {}, content ?? children ?? null),
  ScrollView: Container,
  TextInput: () => null,
  useToast: () => ({ show: () => {} }),
}));
mock.module("@getpaseo/plugin/client", () => ({
  useRpc: () => async () => null,
}));

const {
  buildVisionSaveRequest,
  reconcileVisionDraftAfterSave,
  reconcileVisionLoadWithDraft,
  VisionEditorView,
} = await import("./vision-editor-view");
const { ProjectsOverviewView } = await import("./projects-overview-view");
const {
  connectInboxHostRpc,
  recoverOverviewCapturesOnPrimary,
  refreshOverviewOnConnectedHosts,
  resetRpcBridgeForTests,
} = await import("./rpc-bridge");

const TEST_THEME = {
  colors: {
    surface0: "#111",
    surface1: "#181818",
    surface2: "#222",
    border: "#333",
    foreground: "#eee",
    foregroundMuted: "#999",
    accent: "#4f86f7",
    accentForeground: "#fff",
    statusSuccess: "#22c55e",
    statusWarning: "#f59e0b",
    statusDanger: "#ef4444",
  },
} as never;

beforeEach(() => {
  resetOverviewStoreForTests();
  resetRpcBridgeForTests();
});

test("Vision draft reconciliation binds base revisions and prevents silent overwrite after remote edit", () => {
  const draftA = {
    content: "# Vision A\n\nMy local edit",
    baseContent: "# Vision A\n\nOriginal",
    baseFullRevision: "rev-1",
    baseSectionRevision: "sec-1",
    version: 1,
  };

  // Same revision on return: restores draft cleanly with no conflict
  const unchanged = reconcileVisionLoadWithDraft(
    {
      projectKey: "alpha",
      editMode: "direct",
      content: "# Vision A\n\nOriginal",
      fullRevision: "rev-1",
      sectionRevision: "sec-1",
    },
    draftA,
  );
  expect(unchanged.draft).toBe(draftA.content);
  expect(unchanged.conflict).toBeNull();

  // Remote edit happened while user was on project B: surfaces conflict AND keeps original base revisions for save payload
  const driftedLoaded = {
    projectKey: "alpha",
    editMode: "direct" as const,
    content: "# Vision A\n\nRemote edit",
    fullRevision: "rev-2",
    sectionRevision: "sec-2",
  };
  const drifted = reconcileVisionLoadWithDraft(driftedLoaded, draftA);
  expect(drifted.draft).toBe(draftA.content);
  expect(drifted.conflict).not.toBeNull();
  expect(drifted.conflict?.projectKey).toBe("alpha");
  expect(drifted.conflict?.currentContent).toBe("# Vision A\n\nRemote edit");

  const savePayload = buildVisionSaveRequest({
    activeLoaded: driftedLoaded,
    preservedDraft: draftA,
    draft: draftA.content,
    prSummary: "",
    force: false,
  });
  expect(savePayload.expectedFullRevision).toBe("rev-1");
  expect(savePayload.expectedSectionRevision).toBe("sec-1");
  expect(savePayload.force).toBeUndefined();
});

test("Vision save completion preserves edits typed while saving and advances their base revision", () => {
  const drafts: Record<
    string,
    {
      readonly content: string;
      readonly baseContent: string;
      readonly baseFullRevision: string;
      readonly baseSectionRevision?: string;
      readonly version: number;
    }
  > = {
    alpha: {
      content: "v2 typed while v1 saving",
      baseContent: "v0",
      baseFullRevision: "rev-0",
      version: 2,
    },
  };

  const clearedWithNewer = reconcileVisionDraftAfterSave({
    draftsByProject: drafts,
    targetProjectKey: "alpha",
    submittedDraft: "v1",
    submittedVersion: 1,
    status: "saved",
    fullRevision: "rev-1",
  });
  expect(clearedWithNewer).toBe(false);
  expect(drafts.alpha?.content).toBe("v2 typed while v1 saving");
  expect(drafts.alpha?.baseContent).toBe("v1");
  expect(drafts.alpha?.baseFullRevision).toBe("rev-1");
  expect(drafts.alpha?.version).toBe(2);

  // When no newer edit arrived, save clears the draft cleanly
  const clearedExact = reconcileVisionDraftAfterSave({
    draftsByProject: drafts,
    targetProjectKey: "alpha",
    submittedDraft: "v2 typed while v1 saving",
    submittedVersion: 2,
    status: "saved",
    fullRevision: "rev-2",
  });
  expect(clearedExact).toBe(true);
  expect(drafts.alpha).toBeUndefined();
});

test("Multi-primary conflict blocks recoverOverviewCapturesOnPrimary while unique primary allows explicit recovery", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ask-inbox-client-recover-"));
  const paseoHome = join(dir, "paseo-home");
  const overviewPath = join(dir, "overview.md");
  const capturePath = join(dir, "captures.md");
  try {
    await writeFile(
      overviewPath,
      "## Alpha <!-- project:alpha -->\n- **自主状态**: active <!-- autonomy:status -->\n\n### [g-1] Goal One\n- **状态**: on-track <!-- goal-status -->\n",
      "utf8",
    );
    await writeFile(
      capturePath,
      '# Quick Captures\n\n- [cap-1] [pending] 2026-12-20T00:00:00Z <!-- capture:{"req":"r-1"} -->\n  > Need triage\n',
      "utf8",
    );

    const cfg: AskInboxConfig = {
      ...DEFAULT_ASK_INBOX_CONFIG,
      projectOverview: {
        ...DEFAULT_ASK_INBOX_CONFIG.projectOverview,
        enabled: true,
        writeMode: "primary",
        overviewPath,
        capturePath,
        captureMatchPrimaryBot: true,
        projects: [
          {
            key: "alpha",
            label: "Alpha",
            order: 1,
            teamRepo: false,
            botMatch: "AlphaBot",
            matchPrimaryBot: false,
            githubSources: [],
          },
        ],
      },
    };

    const delivered: string[] = [];
    let recoveryRequests = 0;
    const service = new ProjectOverviewService({
      getConfig: () => cfg,
      paseoHome,
      deliverToBot: async (p) => {
        delivered.push(p.messageId);
        return { botServerId: "srv-a", botAgentId: "bot-a", botName: "AlphaBot" };
      },
    });
    const fakePaseo = {
      hosts: { list: async () => ({ self: { serverId: "srv-a", label: "Host A" }, hosts: [] }), client: async () => null },
      agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }) },
    } as never;

    const snapA = await service.getSnapshot(fakePaseo);
    const snapB: HostProjectOverviewSnapshot = {
      ...snapA,
      serverId: "srv-b",
      hostLabel: "Host B",
      writeMode: "primary",
    };

    const hostARegistered = Promise.withResolvers<string>();
    const releaseHostA = connectInboxHostRpc({
      paseo: fakePaseo,
      rpc: async (def: { name: string }, input: { refresh?: boolean; recover?: boolean }) => {
        if (def.name === "ask-inbox.overview.snapshot") {
          if (input.recover) recoveryRequests++;
          return service.getSnapshot(fakePaseo, {
            force: input.refresh === true,
            recover: input.recover === true,
          });
        }
        return { failed: 0 };
      },
      subscribe: () => ({ ready: Promise.resolve(), release: async () => {} }),
      composers: () => [],
    } as never, { onRegistered: hostARegistered.resolve });
    await hostARegistered.promise;

    // Unsettled second connected host (Host B registered, hasn't reported yet) -> recoveryReady MUST stay false!
    registerOverviewHost("srv-b", 1);
    receiveHostOverviewSnapshot(snapA, 1);
    expect(computeCrossHostOverviewState().recoveryReady).toBe(false);
    const blockedWhileUnsettled = await recoverOverviewCapturesOnPrimary("srv-a");
    expect(blockedWhileUnsettled).toBe(false);
    expect(recoveryRequests).toBe(0);
    expect(delivered.length).toBe(0);

    // Two online primaries -> multiPrimaryConflict=true -> recovery MUST be blocked
    receiveHostOverviewSnapshot(snapB, 1);
    const blocked = await recoverOverviewCapturesOnPrimary("srv-a");
    expect(blocked).toBe(false);
    expect(recoveryRequests).toBe(0);
    expect(delivered.length).toBe(0);

    // Overview-only disconnect on Host B MUST keep recovery blocked until role is re-confirmed!
    markHostOverviewUnsettled("srv-b", 1);
    expect(computeCrossHostOverviewState().recoveryReady).toBe(false);
    const blockedOnStreamDrop = await recoverOverviewCapturesOnPrimary("srv-a");
    expect(blockedOnStreamDrop).toBe(false);
    expect(recoveryRequests).toBe(0);
    expect(delivered.length).toBe(0);

    // Early overview event + disconnect BEFORE hosts.list() completes must stay unsettled after registration!
    let resolveHostBList!: (val: unknown) => void;
    let pushHostBOverview!: (snap: HostProjectOverviewSnapshot) => void;
    let closeHostBOverview!: (err?: unknown) => void;
    const hostBRegistered = Promise.withResolvers<string>();
    const releaseHostB = connectInboxHostRpc({
      paseo: {
        hosts: {
          list: () => new Promise((resolve) => { resolveHostBList = resolve; }),
        },
      },
      rpc: async () => ({ failed: 0 }),
      subscribe: (
        def: { name: string },
        _input: unknown,
        onEvent: (snap: HostProjectOverviewSnapshot) => void,
        opts?: { onClosed?: (err?: unknown) => void },
      ) => {
        if (def.name === "ask-inbox.overview.events") {
          pushHostBOverview = onEvent;
          closeHostBOverview = opts?.onClosed ?? (() => {});
        }
        return { ready: Promise.resolve(), release: async () => {} };
      },
      composers: () => [],
    } as never, { onRegistered: hostBRegistered.resolve });
    // Host B sends replica snapshot before registration, then its overview stream drops before hosts.list() finishes
    pushHostBOverview({ ...snapB, serverId: "srv-b-early", writeMode: "replica", fetchedAtMs: snapB.fetchedAtMs + 20 });
    closeHostBOverview(new Error("stream dropped"));
    resolveHostBList({ self: { serverId: "srv-b-early", label: "Host B Early" }, hosts: [] });
    await hostBRegistered.promise;
    expect(computeCrossHostOverviewState().recoveryReady).toBe(false);
    releaseHostB();

    // Unregistered connecting host (hosts.list() still pending) MUST also block recoveryReady!
    const releaseHostPending = connectInboxHostRpc({
      paseo: { hosts: { list: () => new Promise(() => {}) } },
      rpc: async () => ({ failed: 0 }),
      subscribe: () => ({ ready: Promise.resolve(), release: async () => {} }),
      composers: () => [],
    } as never);
    // Even if all previously registered hosts look settled, pending new connection blocks recoveryReady
    receiveHostOverviewSnapshot({ ...snapB, writeMode: "replica", fetchedAtMs: snapB.fetchedAtMs + 30 }, 1);
    expect(computeCrossHostOverviewState().recoveryReady).toBe(false);
    releaseHostPending();

    // Stale pre-disconnect refreshOverviewOnConnectedHosts response MUST NOT re-settle a disconnected host!
    const staleRefresh = Promise.withResolvers<HostProjectOverviewSnapshot>();
    const refreshStarted = Promise.withResolvers<void>();
    const hostCRegistered = Promise.withResolvers<string>();
    let dropHostCStream!: (err?: unknown) => void;
    const releaseHostC = connectInboxHostRpc({
      paseo: { hosts: { list: async () => ({ self: { serverId: "srv-c", label: "Host C" }, hosts: [] }) } },
      rpc: async (def: { name: string }) => {
        if (def.name === "ask-inbox.overview.snapshot") {
          refreshStarted.resolve();
          return staleRefresh.promise;
        }
        return { failed: 0 };
      },
      subscribe: (
        def: { name: string },
        _input: unknown,
        _onEvent: unknown,
        opts?: { onClosed?: (err?: unknown) => void },
      ) => {
        if (def.name === "ask-inbox.overview.events") {
          dropHostCStream = opts?.onClosed ?? (() => {});
        }
        return { ready: Promise.resolve(), release: async () => {} };
      },
      composers: () => [],
    } as never, { onRegistered: hostCRegistered.resolve });
    await hostCRegistered.promise;
    const refreshP = refreshOverviewOnConnectedHosts(true);
    await refreshStarted.promise;
    // Overview stream drops BEFORE the in-flight refresh resolves
    dropHostCStream(new Error("dropped mid-refresh"));
    staleRefresh.resolve({ ...snapB, serverId: "srv-c", writeMode: "replica", fetchedAtMs: snapB.fetchedAtMs + 40 });
    await refreshP;
    expect(computeCrossHostOverviewState().recoveryReady).toBe(false);
    releaseHostC();

    // Single online primary (Host B becomes replica) -> recovery succeeds once
    receiveHostOverviewSnapshot({ ...snapB, writeMode: "replica", fetchedAtMs: snapB.fetchedAtMs + 10 }, 1);
    const captureQueued = Promise.withResolvers<void>();
    const stopWatching = service.subscribe(({ recentCaptures }) => {
      if (recentCaptures.some((capture) => capture.id === "cap-1" && capture.status === "queued")) {
        captureQueued.resolve();
      }
    });
    try {
      expect(await recoverOverviewCapturesOnPrimary("srv-a")).toBe(true);
      await captureQueued.promise;
    } finally {
      stopWatching();
    }
    expect(recoveryRequests).toBe(1);
    expect(delivered).toEqual(["cap-dispatch:cap-1"]);

    // Smoke-render both views with real store state to verify zero runtime render issues
    const overviewHtml = renderToStaticMarkup(
      createElement(ProjectsOverviewView, { theme: TEST_THEME, compact: false }),
    );
    expect(overviewHtml).toContain("Alpha");
    const visionHtml = renderToStaticMarkup(
      createElement(VisionEditorView, {
        theme: TEST_THEME,
        compact: false,
        projects: snapA.projects,
        initialProjectKey: "alpha",
        readHostId: "srv-a",
        writeHostId: "srv-a",
        onBack: () => {},
        onSaved: () => {},
      }),
    );
    expect(visionHtml).toContain("Alpha");

    releaseHostA();
    service.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
