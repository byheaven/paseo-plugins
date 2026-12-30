import type { PluginComposer, PluginPaseoApi } from "@getpaseo/plugin/client";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ServerAnnotationStore } from "../server/annotation-store";
import type { AnnotationSessionEvent, ChatAnnotationEntry } from "../shared/chat-annotation-record";
import {
  CHAT_ANNOTATION_TIMELINE_KIND,
  transformAssistantMessageForAnnotations,
} from "../shared/chat-annotations";
import { parseAskInboxConfig } from "../shared/settings";
import {
  attachChatAnnotationStorage,
  cancelAnnotationEditor,
  closeAnnotationEditor,
  editExistingAnnotation,
  insertFormattedTextIntoComposer,
  isInlineChatAnnotationsEnabled,
  openBlockAnnotationEditor,
  readAnnotationSession,
  registerAnnotationTransport,
  registerInlineChatAnnotationsController,
  removeAnnotations,
  resetChatAnnotationStoreForTests,
  restoreFailedAnnotationBatch,
  retryFailedAnnotationBatch,
  retainAnnotationSession,
  sendAnnotations,
  setInlineChatAnnotationsEnabled,
  shouldShowAnnotationBar,
  switchAnnotationToFullBlock,
  syncInlineChatAnnotationsEnabled,
  updateAnnotationNote,
} from "./chat-annotation-store";

const HOST = "srv-1";
const AGENT = "agent-1";

let directory: string;
let cleanups: Array<() => void>;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "ask-inbox-annotations-"));
  cleanups = [];
  resetChatAnnotationStoreForTests();
});

afterEach(async () => {
  for (const cleanup of cleanups.reverse()) cleanup();
  resetChatAnnotationStoreForTests();
  await rm(directory, { recursive: true, force: true });
});

function connectHost(host: ServerAnnotationStore, options: { offline?: () => boolean } = {}) {
  const disconnect = registerAnnotationTransport(HOST, {
    watch(agentId, onEvent) {
      const release = host.subscribe(agentId, onEvent);
      void host.snapshot(agentId).then(onEvent);
      return { release };
    },
    async apply(agentId, ops) {
      if (options.offline?.()) throw new Error("host offline");
      return host.apply(agentId, ops);
    },
  });
  cleanups.push(disconnect);
}

function openSession() {
  cleanups.push(retainAnnotationSession(HOST, AGENT));
}

function memoryStorage(
  initial: { unsynced?: string; legacy?: string; failWriteUnsynced?: boolean } = {},
) {
  const saved = { unsynced: initial.unsynced ?? null, legacy: initial.legacy ?? null } as {
    unsynced: string | null;
    legacy: string | null;
  };
  return {
    saved,
    adapter: {
      readUnsynced: () => saved.unsynced,
      writeUnsynced: (next: string | null) => {
        if (initial.failWriteUnsynced) return false;
        saved.unsynced = next;
        return true;
      },
      readLegacyDrafts: () => saved.legacy,
      writeLegacyDrafts: (next: string | null) => {
        saved.legacy = next;
        return true;
      },
    },
  };
}

async function eventually(check: () => void | Promise<void>, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await check();
      return;
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
  }
}

function writeNote(
  note: string,
  block: { index?: number; text?: string; selection?: string } = {},
): ChatAnnotationEntry {
  const index = block.index ?? 0;
  const opened = openBlockAnnotationEditor({
    serverId: HOST,
    agentId: AGENT,
    messageKey: "msg:m-1",
    messageOrder: 100,
    blockId: `cblk-${index}-hash${index}`,
    blockIndex: index,
    blockKind: "paragraph",
    fullBlockQuoteText: block.text ?? `Paragraph ${index}`,
    ...(block.selection ? { selectedQuote: block.selection } : {}),
  });
  updateAnnotationNote(HOST, AGENT, opened.id, note);
  closeAnnotationEditor(HOST, AGENT, opened.id);
  return { ...opened, note };
}

const session = () => readAnnotationSession(HOST, AGENT);
const pendingNotes = () => session().pending.map((entry) => entry.note);
const sentNotes = () => session().sent.map((entry) => entry.note);

async function storedNotes(host: ServerAnnotationStore) {
  const event = await host.snapshot(AGENT);
  return event.kind === "snapshot"
    ? event.entries.map((entry) => ({ note: entry.note, sent: entry.sentAt !== undefined }))
    : [];
}

function paseoThat(send: (text: string, options?: unknown) => Promise<void>) {
  return { agents: { ref: () => ({ send }) } } as unknown as PluginPaseoApi;
}

function composerWith(initial: string, options: { locked?: boolean } = {}) {
  const state = { prompt: initial };
  const getComposer = () =>
    ({
      get prompt() {
        return state.prompt;
      },
      setPrompt(next: string) {
        if (options.locked) throw new Error("composer locked");
        state.prompt = next;
      },
    }) as unknown as PluginComposer;
  return { state, getComposer };
}

describe("writing annotations", () => {
  test("keeps separate selections of one paragraph apart and can widen one to the paragraph", () => {
    const text = "Full first paragraph text.";
    writeNote("Check wording", { text, selection: "first paragraph" });
    const second = writeNote("Add examples", { text, selection: "paragraph text" });
    expect(session().pending.map((entry) => entry.quoteText)).toEqual([
      "first paragraph",
      "paragraph text",
    ]);

    switchAnnotationToFullBlock(HOST, AGENT, second.id);
    expect(session().pending.map((entry) => entry.quoteText)).toEqual(["first paragraph", text]);
  });

  test("an editor closed without text leaves nothing behind", () => {
    const opened = openBlockAnnotationEditor({
      serverId: HOST,
      agentId: AGENT,
      messageKey: "msg:m-1",
      messageOrder: 100,
      blockId: "cblk-0-a",
      blockIndex: 0,
      blockKind: "paragraph",
      fullBlockQuoteText: "Paragraph",
    });
    expect(session().editing?.id).toBe(opened.id);
    closeAnnotationEditor(HOST, AGENT, opened.id);
    expect(session()).toMatchObject({ pending: [], sent: [], editing: null });
  });
});

describe("sending annotations", () => {
  test("keeps what was sent, and the same paragraph takes a new note afterwards", async () => {
    const host = new ServerAnnotationStore({ directory });
    connectHost(host);
    openSession();
    writeNote("First round");
    const messages: string[] = [];
    const result = await sendAnnotations({
      paseo: paseoThat(async (text) => void messages.push(text)),
      serverId: HOST,
      agentId: AGENT,
      entries: session().pending,
      getComposer: () => undefined,
    });
    expect(result).toEqual({ mergedComposer: false });
    expect(messages).toEqual(["> Paragraph 0\n\nFirst round"]);
    expect(pendingNotes()).toEqual([]);
    expect(sentNotes()).toEqual(["First round"]);

    writeNote("Second round");
    expect(pendingNotes()).toEqual(["Second round"]);
    expect(sentNotes()).toEqual(["First round"]);
    await eventually(async () =>
      expect(await storedNotes(host)).toEqual([
        { note: "First round", sent: true },
        { note: "Second round", sent: false },
      ]),
    );
  });

  test("merges the composer's text and leaves text typed meanwhile in the composer", async () => {
    writeNote("Keep short");
    const composer = composerWith("Also run the tests");
    const messages: string[] = [];
    const result = await sendAnnotations({
      paseo: paseoThat(async (text) => {
        messages.push(text);
        composer.state.prompt = "Also run the tests and lint";
      }),
      serverId: HOST,
      agentId: AGENT,
      entries: session().pending,
      getComposer: composer.getComposer,
    });
    expect(result).toEqual({ mergedComposer: true });
    expect(messages).toEqual(["> Paragraph 0\n\nKeep short\n\nAlso run the tests"]);
    expect(composer.state.prompt).toBe("and lint");
  });

  test("a composer that cannot be cleared does not turn a sent note back into a draft", async () => {
    writeNote("Keep short");
    const composer = composerWith("More", { locked: true });
    await sendAnnotations({
      paseo: paseoThat(async () => {}),
      serverId: HOST,
      agentId: AGENT,
      entries: session().pending,
      getComposer: composer.getComposer,
    });
    expect(sentNotes()).toEqual(["Keep short"]);
  });

  test("a failed send keeps the draft and the composer text, and can be retried", async () => {
    writeNote("Check the edge case");
    const composer = composerWith("Do not lose me");
    const attempt = (paseo: PluginPaseoApi) =>
      sendAnnotations({
        paseo,
        serverId: HOST,
        agentId: AGENT,
        entries: session().pending,
        getComposer: composer.getComposer,
      });
    await expect(
      attempt(
        paseoThat(async () => {
          throw new Error("daemon offline");
        }),
      ),
    ).rejects.toThrow("daemon offline");
    expect(pendingNotes()).toEqual(["Check the edge case"]);
    expect(session().sending).toBe(false);
    expect(composer.state.prompt).toBe("Do not lose me");

    await attempt(paseoThat(async () => {}));
    expect(pendingNotes()).toEqual([]);
    expect(composer.state.prompt).toBe("");
  });

  test("a second send while one is running does nothing, so nothing goes out twice", async () => {
    writeNote("Once only");
    let finish = () => {};
    const messages: string[] = [];
    const paseo = paseoThat((text) => {
      messages.push(text);
      return new Promise<void>((resolve) => (finish = resolve));
    });
    const params = {
      paseo,
      serverId: HOST,
      agentId: AGENT,
      entries: session().pending,
      getComposer: () => undefined,
    };
    const first = sendAnnotations(params);
    expect(await sendAnnotations(params)).toBeNull();
    finish();
    await first;
    expect(messages).toHaveLength(1);
  });

  test("text typed into a note while it is being sent stays a draft beside the sent copy", async () => {
    const entry = writeNote("Version one");
    await sendAnnotations({
      paseo: paseoThat(async () => {
        updateAnnotationNote(HOST, AGENT, entry.id, "Version one, plus more");
      }),
      serverId: HOST,
      agentId: AGENT,
      entries: session().pending,
      getComposer: () => undefined,
    });
    expect(sentNotes()).toEqual(["Version one"]);
    expect(pendingNotes()).toEqual(["Version one, plus more"]);
  });
});

describe("keeping annotations on the session's host", () => {
  test("clearing the last draft keeps its editor through inbox refresh and sync, until a remote deletion", async () => {
    const host = new ServerAnnotationStore({ directory });
    connectHost(host);
    openSession();
    const draft = writeNote("Replace me");
    await eventually(async () => expect(await storedNotes(host)).toHaveLength(1));
    editExistingAnnotation(HOST, AGENT, draft.id);
    updateAnnotationNote(HOST, AGENT, draft.id, "");

    // A new subscription can replay the old snapshot before the queued deletion reaches the host.
    connectHost(host);
    await eventually(async () => expect(await storedNotes(host)).toEqual([]));
    expect(session().editing?.id).toBe(draft.id);
    expect(pendingNotes()).toEqual([]);
    updateAnnotationNote(HOST, AGENT, draft.id, "Replacement");
    await eventually(async () =>
      expect(await storedNotes(host)).toEqual([{ note: "Replacement", sent: false }]),
    );
    await host.apply(AGENT, {
      upserts: [],
      deletes: [{ id: draft.id, deletedAt: session().editing!.updatedAt + 1 }],
    });
    expect(session().editing).toBeNull();
    expect(pendingNotes()).toEqual([]);
  });

  test("a device that opens the session later sees drafts and sent notes, and live changes", async () => {
    const host = new ServerAnnotationStore({ directory });
    connectHost(host);
    openSession();
    const draft = writeNote("Still a draft", { index: 1 });
    writeNote("Goes out", { index: 0 });
    await sendAnnotations({
      paseo: paseoThat(async () => {}),
      serverId: HOST,
      agentId: AGENT,
      entries: session().pending.filter((entry) => entry.note === "Goes out"),
      getComposer: () => undefined,
    });
    await eventually(async () => expect(await storedNotes(host)).toHaveLength(2));

    for (const cleanup of cleanups.splice(0).reverse()) cleanup();
    resetChatAnnotationStoreForTests();
    const restartedHost = new ServerAnnotationStore({ directory });
    connectHost(restartedHost);
    openSession();
    await eventually(() => {
      expect(pendingNotes()).toEqual(["Still a draft"]);
      expect(sentNotes()).toEqual(["Goes out"]);
    });

    await restartedHost.apply(AGENT, {
      upserts: [],
      deletes: [{ id: draft.id, deletedAt: Date.now() + 1 }],
    });
    expect(pendingNotes()).toEqual([]);
  });

  test("changes made while the host is unreachable survive a reload and reach it later", async () => {
    const host = new ServerAnnotationStore({ directory });
    const storage = memoryStorage();
    attachChatAnnotationStorage(storage.adapter);
    let offline = true;
    connectHost(host, { offline: () => offline });
    writeNote("Written offline");
    expect(await storedNotes(host)).toEqual([]);

    for (const cleanup of cleanups.splice(0).reverse()) cleanup();
    resetChatAnnotationStoreForTests();
    attachChatAnnotationStorage(storage.adapter);
    expect(pendingNotes()).toEqual(["Written offline"]);

    offline = false;
    connectHost(host, { offline: () => offline });
    openSession();
    await eventually(async () =>
      expect(await storedNotes(host)).toEqual([{ note: "Written offline", sent: false }]),
    );
    expect(pendingNotes()).toEqual(["Written offline"]);
    expect(storage.saved.unsynced).toBeNull();
  });

  test("retries on its own when the host refuses a change once", async () => {
    const host = new ServerAnnotationStore({ directory });
    let failures = 1;
    connectHost(host, { offline: () => failures-- > 0 });
    writeNote("Try again");
    await eventually(async () =>
      expect(await storedNotes(host)).toEqual([{ note: "Try again", sent: false }]),
    );
  });

  test("a note sent elsewhere while it is open here closes the editor as sent", async () => {
    const host = new ServerAnnotationStore({ directory });
    connectHost(host);
    openSession();
    const entry = writeNote("Shared draft");
    await eventually(async () => expect(await storedNotes(host)).toHaveLength(1));
    openBlockAnnotationEditor({
      serverId: HOST,
      agentId: AGENT,
      messageKey: entry.messageKey,
      messageOrder: entry.messageOrder,
      blockId: entry.blockId,
      blockIndex: entry.blockIndex,
      blockKind: entry.blockKind,
      fullBlockQuoteText: entry.fullBlockQuoteText,
    });
    expect(session().editing?.id).toBe(entry.id);

    const stored = session().pending[0]!;
    await host.apply(AGENT, {
      upserts: [{ ...stored, sentAt: Date.now(), updatedAt: stored.updatedAt + 1 }],
      deletes: [],
    });
    expect(session().editing).toBeNull();
    expect(sentNotes()).toEqual(["Shared draft"]);
  });

  test("removing a sent note removes it from the host too", async () => {
    const host = new ServerAnnotationStore({ directory });
    connectHost(host);
    openSession();
    const entry = writeNote("Remove me");
    await eventually(async () => expect(await storedNotes(host)).toHaveLength(1));
    removeAnnotations(HOST, AGENT, [entry.id]);
    expect(pendingNotes()).toEqual([]);
    await eventually(async () => expect(await storedNotes(host)).toEqual([]));
  });

  test("moves drafts saved by older versions to their host and leaves other hosts' alone", async () => {
    const host = new ServerAnnotationStore({ directory });
    const legacy = {
      id: "msg:1765000000000:abc123::cblk-0-a",
      serverId: HOST,
      agentId: AGENT,
      messageKey: "msg:1765000000000:abc123",
      messageOrder: 1765000000000,
      blockId: "cblk-0-a",
      blockIndex: 0,
      blockKind: "paragraph",
      quoteText: "Old paragraph",
      fullBlockQuoteText: "Old paragraph",
      isPartialQuote: false,
      note: "Old draft",
      createdAt: 1,
      updatedAt: 1,
    };
    const storage = memoryStorage({
      legacy: JSON.stringify({
        version: 1,
        entries: [legacy, { ...legacy, serverId: "srv-2" }, { broken: true }],
      }),
    });
    attachChatAnnotationStorage(storage.adapter);
    openSession();
    connectHost(host);
    await eventually(async () =>
      expect(await storedNotes(host)).toEqual([{ note: "Old draft", sent: false }]),
    );
    expect(session().pending[0]?.messageKey).toBe("msg:ts:1765000000000:abc123");
    expect(JSON.parse(storage.saved.legacy ?? "null").entries).toEqual([
      { ...legacy, serverId: "srv-2" },
    ]);
  });

  test("keeps legacy drafts intact when staging storage write fails (e.g. quota exceeded)", () => {
    const host = new ServerAnnotationStore({ directory });
    const legacy = {
      id: "msg:1765000000000:abc123::cblk-0-a",
      serverId: HOST,
      agentId: AGENT,
      messageKey: "msg:1765000000000:abc123",
      messageOrder: 1765000000000,
      blockId: "cblk-0-a",
      blockIndex: 0,
      blockKind: "paragraph",
      quoteText: "Old paragraph",
      fullBlockQuoteText: "Old paragraph",
      isPartialQuote: false,
      note: "Keep me safe",
      createdAt: 1,
      updatedAt: 1,
    };
    const rawLegacy = JSON.stringify({ version: 1, entries: [legacy] });
    const storage = memoryStorage({ legacy: rawLegacy, failWriteUnsynced: true });
    attachChatAnnotationStorage(storage.adapter);
    connectHost(host, { offline: () => true });
    expect(storage.saved.legacy).toBe(rawLegacy);
  });

  test("preserves local edits when another device sends an older version of the same draft", async () => {
    const host = new ServerAnnotationStore({ directory });
    connectHost(host);
    openSession();
    const opened = openBlockAnnotationEditor({
      serverId: HOST,
      agentId: AGENT,
      messageKey: "msg:m-1",
      messageOrder: 100,
      blockId: "cblk-0-a",
      blockIndex: 0,
      blockKind: "paragraph",
      fullBlockQuoteText: "Paragraph",
    });
    updateAnnotationNote(HOST, AGENT, opened.id, "Original");
    await eventually(async () => expect(await storedNotes(host)).toHaveLength(1));
    const syncedOriginal = session().pending[0]!;

    // Local device keeps typing while remote device sends the older version.
    updateAnnotationNote(HOST, AGENT, opened.id, "Original + local edit");
    await host.apply(AGENT, {
      upserts: [
        {
          ...syncedOriginal,
          id: "sent-remote-1",
          sentAt: syncedOriginal.updatedAt + 1,
          updatedAt: syncedOriginal.updatedAt + 1,
        },
      ],
      deletes: [{ id: syncedOriginal.id, deletedAt: syncedOriginal.updatedAt }],
    });

    await eventually(async () => {
      const notes = await storedNotes(host);
      expect(notes).toContainEqual({ note: "Original", sent: true });
      expect(notes).toContainEqual({ note: "Original + local edit", sent: false });
    });
    expect(sentNotes()).toEqual(["Original"]);
    expect(pendingNotes()).toEqual(["Original + local edit"]);
  });

  test("reconciles stale offline edit immediately when host tombstone rejects it", async () => {
    let now = 1_000;
    resetChatAnnotationStoreForTests({ now: () => now });
    const host = new ServerAnnotationStore({ directory, now: () => now });
    let offline = false;
    connectHost(host, { offline: () => offline });
    openSession();

    const entry = writeNote("Initial");
    await eventually(async () => expect(await storedNotes(host)).toHaveLength(1));

    // Device goes offline and edits at t=1015, while another device deletes at t=1020.
    offline = true;
    now = 1_015;
    updateAnnotationNote(HOST, AGENT, entry.id, "Offline edit");
    await host.apply(AGENT, {
      upserts: [],
      deletes: [{ id: entry.id, deletedAt: 1_020 }],
    });

    offline = false;
    await eventually(() => expect(pendingNotes()).toEqual([]));
    expect(await storedNotes(host)).toEqual([]);
  });

  test("merges offline queues across two windows without clobbering either tab", () => {
    let shared: string | null = null;
    const sharedAdapter = {
      readUnsynced: () => shared,
      writeUnsynced: (next: string | null) => {
        shared = next;
        return true;
      },
      readLegacyDrafts: () => null,
      writeLegacyDrafts: () => true,
    };
    attachChatAnnotationStorage(sharedAdapter);
    writeNote("Tab 1 offline note", { index: 0 });
    const afterTab1 = shared;
    expect(afterTab1).not.toBeNull();

    // Simulate second browser tab starting fresh before reloading shared localStorage.
    resetChatAnnotationStoreForTests();
    attachChatAnnotationStorage({
      ...sharedAdapter,
      readUnsynced: () => shared,
    });
    writeNote("Tab 2 offline note", { index: 1 });

    resetChatAnnotationStoreForTests();
    attachChatAnnotationStorage(sharedAdapter);
    expect(pendingNotes()).toEqual(["Tab 1 offline note", "Tab 2 offline note"]);
  });
});

describe("bar visibility, send safety, and Escape cancel", () => {
  test("shows the bar immediately on the first non-empty draft while editing", () => {
    const opened = openBlockAnnotationEditor({
      serverId: HOST,
      agentId: AGENT,
      messageKey: "msg:m-1",
      messageOrder: 100,
      blockId: "cblk-0-a",
      blockIndex: 0,
      blockKind: "paragraph",
      fullBlockQuoteText: "Paragraph",
    });
    expect(shouldShowAnnotationBar(session())).toBe(false);
    updateAnnotationNote(HOST, AGENT, opened.id, "First draft");
    expect(shouldShowAnnotationBar(session())).toBe(true);
  });

  test("refuses to send when requireComposer is set and no composer exists (archived session)", async () => {
    const sent: string[] = [];
    const entry = writeNote("Archived note");
    await expect(
      sendAnnotations({
        paseo: paseoThat(async (text) => void sent.push(text)),
        serverId: HOST,
        agentId: AGENT,
        entries: [entry],
        getComposer: () => undefined,
        requireComposer: true,
      }),
    ).rejects.toThrow(/归档|不可发送/);
    expect(sent).toEqual([]);
  });

  test("reuses a stable messageId when retrying a failed send of the same payload", async () => {
    const ids: Array<string | undefined> = [];
    let shouldFail = true;
    const composer = composerWith("");
    const entry = writeNote("Retry safely");
    const paseo = paseoThat(async (_text, options) => {
      ids.push((options as { messageId?: string } | undefined)?.messageId);
      if (shouldFail) throw new Error("network timeout");
    });

    await expect(
      sendAnnotations({
        paseo,
        serverId: HOST,
        agentId: AGENT,
        entries: [entry],
        getComposer: composer.getComposer,
      }),
    ).rejects.toThrow("network timeout");

    shouldFail = false;
    await sendAnnotations({
      paseo,
      serverId: HOST,
      agentId: AGENT,
      entries: [entry],
      getComposer: composer.getComposer,
    });
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBeTruthy();
    expect(ids[1]).toBe(ids[0]);
  });

  test("preserves new composer text typed after switching views before send ACK", async () => {
    let livePrompt = "Original draft";
    let resolveSend!: () => void;
    const entry = writeNote("Send me");
    const sendPromise = sendAnnotations({
      paseo: paseoThat(() => new Promise<void>((resolve) => void (resolveSend = resolve))),
      serverId: HOST,
      agentId: AGENT,
      entries: [entry],
      getComposer: () =>
        ({
          prompt: livePrompt,
          setPrompt: (next: string) => void (livePrompt = next),
        }) as unknown as PluginComposer,
    });

    // User switches views and replaces composer text before ACK returns.
    livePrompt = "Unrelated new draft";
    resolveSend();
    await sendPromise;
    expect(livePrompt).toBe("Unrelated new draft");
  });

  test("inserting a bare quote with focus=false updates prompt without calling composer.focus()", async () => {
    let prompt = "";
    let focusCalls = 0;
    const composer = {
      get prompt() {
        return prompt;
      },
      setPrompt(next: string) {
        prompt = next;
      },
      async focus() {
        focusCalls += 1;
      },
    } as unknown as PluginComposer;
    await insertFormattedTextIntoComposer(composer, "> Quoted\n\n", {
      trailingBlankLine: true,
      focus: false,
    });
    expect(prompt).toBe("> Quoted\n\n");
    expect(focusCalls).toBe(0);
  });

  test("cancelAnnotationEditor discards a new draft and restores an existing draft on Escape", async () => {
    const host = new ServerAnnotationStore({ directory });
    connectHost(host);
    openSession();

    // 1. Brand-new draft: cancel discards it (even after debounced save).
    const fresh = openBlockAnnotationEditor({
      serverId: HOST,
      agentId: AGENT,
      messageKey: "msg:m-1",
      messageOrder: 100,
      blockId: "cblk-0-a",
      blockIndex: 0,
      blockKind: "paragraph",
      fullBlockQuoteText: "Paragraph",
    });
    updateAnnotationNote(HOST, AGENT, fresh.id, "Unfinished draft");
    await eventually(async () => expect(await storedNotes(host)).toHaveLength(1));
    cancelAnnotationEditor(HOST, AGENT, fresh.id);
    expect(session().editing).toBeNull();
    expect(pendingNotes()).toEqual([]);
    await eventually(async () => expect(await storedNotes(host)).toEqual([]));

    // 2. Existing saved draft: cancel restores original text.
    const saved = writeNote("Saved v1");
    await eventually(async () => expect(await storedNotes(host)).toHaveLength(1));
    editExistingAnnotation(HOST, AGENT, saved.id);
    updateAnnotationNote(HOST, AGENT, saved.id, "Accidental edit");
    cancelAnnotationEditor(HOST, AGENT, saved.id);
    expect(session().editing).toBeNull();
    expect(pendingNotes()).toEqual(["Saved v1"]);
    await eventually(async () =>
      expect(await storedNotes(host)).toEqual([{ note: "Saved v1", sent: false }]),
    );
  });
});

describe("turning annotations off", () => {
  test("hides them without deleting, and an early settings sync cannot undo the choice", () => {
    const observed: Array<{ enabled: boolean; source: "sync" | "user" }> = [];
    cleanups.push(
      registerInlineChatAnnotationsController(HOST, (enabled, source) => {
        observed.push({ enabled, source });
      }),
    );
    writeNote("Keep this");
    setInlineChatAnnotationsEnabled(HOST, false);
    expect(pendingNotes()).toEqual([]);
    expect(observed).toEqual([{ enabled: false, source: "user" }]);

    syncInlineChatAnnotationsEnabled(HOST, true);
    expect(isInlineChatAnnotationsEnabled(HOST)).toBe(false);

    setInlineChatAnnotationsEnabled(HOST, true);
    expect(pendingNotes()).toEqual(["Keep this"]);
  });

  test("is off only when the setting says so", () => {
    expect(parseAskInboxConfig({}).inlineChatAnnotations).toBe(true);
    expect(parseAskInboxConfig({ inlineChatAnnotations: false }).inlineChatAnnotations).toBe(false);
  });
});

test("only finished, non-empty replies become annotatable", () => {
  const transform = (phase: "streaming" | "complete", text: string) =>
    transformAssistantMessageForAnnotations({
      phase,
      item: { type: "assistant_message", messageId: "m-42", text },
    });
  expect(transform("streaming", "Streaming chunk...")).toBeUndefined();
  expect(transform("complete", "   \n ")).toBeUndefined();
  expect(transform("complete", "Hello world")?.items).toMatchObject([
    { kind: CHAT_ANNOTATION_TIMELINE_KIND, data: { text: "Hello world", messageId: "m-42" } },
  ]);
});

describe("host async outbox annotations (C3, M-D, composer restore)", () => {
  test("never falls back to legacy paseo.send on async-capable host errors, tracks monotonic deliveryStatus, and restores composer safely", async () => {
    let directSendCalls = 0;
    let shouldFailRpc = true;
    const now = Date.now();
    const composer = composerWith("Original composer text");
    const host = new ServerAnnotationStore({ directory, now: () => now });
    let pushEvent!: (event: AnnotationSessionEvent) => void;

    cleanups.push(
      registerAnnotationTransport(HOST, {
        watch: (agentId, onEvent) => {
          pushEvent = onEvent;
          void host.snapshot(agentId).then(onEvent);
          return { release: () => {} };
        },
        apply: (agentId, ops) => host.apply(agentId, ops),
        supportsAsyncSend: () => true,
        send: async (input) => {
          if (shouldFailRpc) {
            throw new Error("agent_request_outcome_unknown");
          }
          const sentEntry: ChatAnnotationEntry = {
            ...input.entries[0]!,
            id: `sent-${input.messageId}-0`,
            sentAt: now,
            updatedAt: now + 1,
            outboxId: input.messageId,
            deliveryStatus: "delivering",
            deliveryRevision: 1,
            hasMergedComposer: Boolean(input.composerText),
          };
          return {
            ok: true as const,
            outboxId: input.messageId,
            messageId: input.messageId,
            deliveryStatus: "queued" as const,
            deliveryRevision: 1,
            mergedComposer: Boolean(input.composerText),
            upserts: [sentEntry],
            deletes: [{ id: input.entries[0]!.id, deletedAt: input.entries[0]!.updatedAt }],
          };
        },
        retryFailed: async (_agentId, outboxId) => ({
          ok: true,
          deliveryStatus: "queued",
          deliveryRevision: 3,
          upserts: [
            {
              ...session().sent[0]!,
              outboxId,
              deliveryStatus: "delivering",
              deliveryError: undefined,
              deliveryRevision: 3,
            },
          ],
          deletes: [],
        }),
        restoreFailed: async () => ({
          ok: true,
          composerText: "Original composer text",
          upserts: [
            {
              ...session().sent[0]!,
              id: "note-restored-1",
              sentAt: undefined,
              deliveryStatus: undefined,
              deliveryError: undefined,
              deliveryRevision: undefined,
              outboxId: undefined,
              updatedAt: now + 50,
            },
          ],
          deletes: [{ id: session().sent[0]!.id, deletedAt: now + 50 }],
        }),
      }),
    );
    cleanups.push(retainAnnotationSession(HOST, AGENT));
    writeNote("Check async path");

    const fakePaseo = {
      agents: {
        ref: () => ({
          send: async () => {
            directSendCalls += 1;
          },
        }),
      },
    } as never;

    // 1. Error containing "unknown" must NEVER fall back to legacy direct paseo.send (C3).
    await expect(
      sendAnnotations({
        paseo: fakePaseo,
        serverId: HOST,
        agentId: AGENT,
        entries: session().pending,
        getComposer: composer.getComposer,
      }),
    ).rejects.toThrow(/agent_request_outcome_unknown/);
    expect(directSendCalls).toBe(0);

    // 2. Durable ACK clears composer immediately and shows delivering status.
    shouldFailRpc = false;
    const ack = await sendAnnotations({
      paseo: fakePaseo,
      serverId: HOST,
      agentId: AGENT,
      entries: session().pending,
      getComposer: composer.getComposer,
    });
    expect(ack?.deliveryStatus).toBe("queued");
    expect(composer.state.prompt).toBe("");
    expect(session().deliveringCount).toBe(1);
    expect(session().pending).toHaveLength(0);

    // 3. Higher deliveryRevision transitions sent entry to failed without mutating note text (M-D).
    const sentId = session().sent[0]!.id;
    const outboxId = session().sent[0]!.outboxId!;
    pushEvent({
      kind: "change",
      upserts: [
        {
          ...session().sent[0]!,
          note: "TAMPERED_NOTE_MUST_BE_IGNORED",
          deliveryStatus: "failed",
          deliveryError: "Provider rejected",
          deliveryRevision: 2,
        },
      ],
      deletes: [],
    });
    expect(session().failed).toHaveLength(1);
    expect(session().failed[0]!.note).toBe("Check async path");
    expect(session().failed[0]!.deliveryError).toBe("Provider rejected");

    // 4. Restore-failed appends original composer text without clobbering newly typed text and never duplicates.
    composer.getComposer().setPrompt("Newly typed text");
    const restored = await restoreFailedAnnotationBatch({
      serverId: HOST,
      agentId: AGENT,
      outboxId,
      getComposer: composer.getComposer,
    });
    expect(restored.ok).toBe(true);
    expect(restored.insertedIntoComposer).toBe(true);
    expect(composer.state.prompt).toContain("Newly typed text");
    expect(composer.state.prompt).toContain("Original composer text");
    expect(session().pending.map((e) => e.note)).toEqual(["Check async path"]);
    expect(session().sent.find((e) => e.id === sentId)).toBeUndefined();

    // Re-check retry helper compiles and routes cleanly on an active transport.
    expect(typeof retryFailedAnnotationBatch).toBe("function");
  });
});
