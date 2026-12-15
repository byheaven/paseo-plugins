import type { PluginComposer, PluginPaseoApi } from "@getpaseo/plugin/client";
import { describe, expect, test } from "bun:test";
import {
  clearSessionAnnotations,
  closeAnnotationEditor,
  formatPendingSessionAnnotations,
  getEditingAnnotationId,
  isInlineChatAnnotationsEnabled,
  listBlockAnnotations,
  listSessionAnnotations,
  openBlockAnnotationEditor,
  registerInlineChatAnnotationsController,
  removeAnnotation,
  resetChatAnnotationStoreForTests,
  sendAnnotationsWithComposerMerge,
  setInlineChatAnnotationsEnabled,
  switchAnnotationToFullBlock,
  syncInlineChatAnnotationsEnabled,
  updateAnnotationNote,
} from "./chat-annotation-store";
import {
  CHAT_ANNOTATION_TIMELINE_KIND,
  formatSingleAnnotation,
  transformAssistantMessageForAnnotations,
} from "../shared/chat-annotations";
import { parseAskInboxConfig } from "../shared/settings";

function makeMemoryStorage() {
  let raw: string | null = null;
  return {
    get value() {
      return raw;
    },
    adapter: {
      readRaw: () => raw,
      writeRaw: (next: string | null) => {
        raw = next;
      },
    },
  };
}

describe("chat-annotation-store", () => {
  test("supports whole-block and partial-selection annotations across messages, editing, and full-block switch", () => {
    const storage = makeMemoryStorage();
    let clock = 1_000;
    resetChatAnnotationStoreForTests({ now: () => (clock += 10), storage: storage.adapter });

    const partial = openBlockAnnotationEditor({
      serverId: "srv-1",
      agentId: "agent-1",
      messageKey: "msg-1",
      messageOrder: 100,
      blockId: "blk-0",
      blockIndex: 0,
      blockKind: "paragraph",
      fullBlockQuoteText: "Full first paragraph text.",
      selectedQuote: "first paragraph",
    });
    expect(partial.isPartialQuote).toBe(true);
    expect(partial.quoteText).toBe("first paragraph");
    expect(getEditingAnnotationId("srv-1", "agent-1")).toBe(partial.id);
    // Empty draft does not show up as pending for composer pills yet.
    expect(listSessionAnnotations("srv-1", "agent-1")).toHaveLength(0);

    updateAnnotationNote("srv-1", "agent-1", partial.id, "Check wording here");
    closeAnnotationEditor("srv-1", "agent-1", partial.id);
    expect(listSessionAnnotations("srv-1", "agent-1")).toHaveLength(1);
    expect(storage.value).toContain("Check wording here");

    // A second distinct partial selection on the same block stays separate.
    const secondPartial = openBlockAnnotationEditor({
      serverId: "srv-1",
      agentId: "agent-1",
      messageKey: "msg-1",
      messageOrder: 100,
      blockId: "blk-0",
      blockIndex: 0,
      blockKind: "paragraph",
      fullBlockQuoteText: "Full first paragraph text.",
      selectedQuote: "paragraph text",
    });
    updateAnnotationNote("srv-1", "agent-1", secondPartial.id, "Add examples");
    const wholeId = switchAnnotationToFullBlock("srv-1", "agent-1", secondPartial.id);
    expect(wholeId).toBe("msg-1::blk-0");

    // Cross-message annotation
    const msg2 = openBlockAnnotationEditor({
      serverId: "srv-1",
      agentId: "agent-1",
      messageKey: "msg-2",
      messageOrder: 200,
      blockId: "blk-1",
      blockIndex: 1,
      blockKind: "list-item",
      fullBlockQuoteText: "2. Second step",
    });
    updateAnnotationNote("srv-1", "agent-1", msg2.id, "Split step 2");
    closeAnnotationEditor("srv-1", "agent-1");

    const { entries, formatted } = formatPendingSessionAnnotations("srv-1", "agent-1");
    expect(entries).toHaveLength(3);
    expect(formatted).toContain("> first paragraph\n\nCheck wording here");
    expect(formatted).toContain("> Full first paragraph text.\n\nAdd examples");
    expect(formatted).toContain("> 2. Second step\n\nSplit step 2");

    removeAnnotation("srv-1", "agent-1", partial.id);
    expect(listBlockAnnotations("srv-1", "agent-1", "msg-1", "blk-0")).toHaveLength(1);

    clearSessionAnnotations("srv-1", "agent-1");
    expect(listSessionAnnotations("srv-1", "agent-1")).toHaveLength(0);
    expect(storage.value).toBeNull();
  });

  test("disabling inline annotations via Settings clears all host state and invokes runtime rollback", () => {
    const storage = makeMemoryStorage();
    resetChatAnnotationStoreForTests({ storage: storage.adapter });

    const observed: Array<{ enabled: boolean; source: "sync" | "user" }> = [];
    const unregister = registerInlineChatAnnotationsController("srv-1", (enabled, source) => {
      observed.push({ enabled, source });
    });

    const entry = openBlockAnnotationEditor({
      serverId: "srv-1",
      agentId: "agent-1",
      messageKey: "msg-1",
      messageOrder: 100,
      blockId: "blk-0",
      blockIndex: 0,
      blockKind: "paragraph",
      fullBlockQuoteText: "Hello",
    });
    updateAnnotationNote("srv-1", "agent-1", entry.id, "Keep this");
    expect(listSessionAnnotations("srv-1", "agent-1")).toHaveLength(1);
    expect(storage.value).not.toBeNull();

    setInlineChatAnnotationsEnabled("srv-1", false);
    expect(isInlineChatAnnotationsEnabled("srv-1")).toBe(false);
    expect(listSessionAnnotations("srv-1", "agent-1")).toHaveLength(0);
    expect(getEditingAnnotationId("srv-1", "agent-1")).toBeNull();
    expect(storage.value).toBeNull();
    expect(observed.at(-1)).toEqual({ enabled: false, source: "user" });

    // Late startup sync cannot override an explicit user toggle from Settings.
    syncInlineChatAnnotationsEnabled("srv-1", true);
    expect(isInlineChatAnnotationsEnabled("srv-1")).toBe(false);

    unregister();
  });

  test("settings schema defaults inlineChatAnnotations to true and transformer skips streaming messages", () => {
    expect(parseAskInboxConfig({}).inlineChatAnnotations).toBe(true);
    expect(parseAskInboxConfig({ inlineChatAnnotations: false }).inlineChatAnnotations).toBe(false);

    // Must never intercept while streaming.
    expect(
      transformAssistantMessageForAnnotations({
        phase: "streaming",
        item: { type: "assistant_message", text: "Streaming chunk..." },
      }),
    ).toBeUndefined();

    // Must skip empty or whitespace-only replies.
    expect(
      transformAssistantMessageForAnnotations({
        phase: "complete",
        item: { type: "assistant_message", text: "   \n " },
      }),
    ).toBeUndefined();

    // Completed assistant message transforms cleanly.
    const result = transformAssistantMessageForAnnotations({
      phase: "complete",
      item: { type: "assistant_message", messageId: "m-42", text: "Hello world" },
    });
    expect(result?.items).toHaveLength(1);
    expect(result?.items[0]?.kind).toBe(CHAT_ANNOTATION_TIMELINE_KIND);
    expect(result?.items[0]?.data).toMatchObject({
      text: "Hello world",
      messageId: "m-42",
    });
  });

  test("sendAnnotationsWithComposerMerge merges non-empty composer text, clears on success, and preserves state on failure", async () => {
    const storage = makeMemoryStorage();
    resetChatAnnotationStoreForTests({ storage: storage.adapter });

    const makeComposerHarness = (initialPrompt: string, options?: { throwOnSet?: boolean }) => {
      let currentPrompt = initialPrompt;
      const setPromptCalls: string[] = [];
      const snapshot = (): PluginComposer =>
        ({
          prompt: currentPrompt,
          setPrompt(next: string) {
            setPromptCalls.push(next);
            if (options?.throwOnSet) {
              throw new Error("composer locked");
            }
            currentPrompt = next;
          },
        }) as unknown as PluginComposer;
      return {
        get prompt() {
          return currentPrompt;
        },
        set prompt(next: string) {
          currentPrompt = next;
        },
        setPromptCalls,
        snapshot,
      };
    };

    const makePaseoStub = (
      handler: (text: string, opts?: { activeTurnBehavior?: string }) => Promise<void>,
    ) =>
      ({
        agents: {
          ref: () => ({ send: handler }),
        },
      }) as unknown as PluginPaseoApi;

    // 1. Single send merges non-empty composer text and removes only the sent annotation.
    const entryA = openBlockAnnotationEditor({
      serverId: "srv-1",
      agentId: "agent-1",
      messageKey: "msg-1",
      messageOrder: 100,
      blockId: "blk-0",
      blockIndex: 0,
      blockKind: "paragraph",
      fullBlockQuoteText: "First block",
    });
    updateAnnotationNote("srv-1", "agent-1", entryA.id, "Keep short");
    closeAnnotationEditor("srv-1", "agent-1", entryA.id);

    const entryB = openBlockAnnotationEditor({
      serverId: "srv-1",
      agentId: "agent-1",
      messageKey: "msg-1",
      messageOrder: 100,
      blockId: "blk-1",
      blockIndex: 1,
      blockKind: "paragraph",
      fullBlockQuoteText: "Second block",
    });
    updateAnnotationNote("srv-1", "agent-1", entryB.id, "Rename helper");

    const sentMessages: Array<{ text: string; opts?: { activeTurnBehavior?: string } }> = [];
    const composer1 = makeComposerHarness("Also run tests after editing");
    const singleResult = await sendAnnotationsWithComposerMerge({
      paseo: makePaseoStub(async (text, opts) => {
        sentMessages.push({ text, opts });
      }),
      agentId: "agent-1",
      formattedAnnotations: formatSingleAnnotation(entryB.quoteText, "Rename helper"),
      composer: composer1.snapshot(),
      getLatestComposer: () => composer1.snapshot(),
      onSent: () => removeAnnotation("srv-1", "agent-1", entryB.id),
    });

    expect(singleResult.mergedComposer).toBe(true);
    expect(sentMessages).toEqual([
      {
        text: "> Second block\n\nRename helper\n\nAlso run tests after editing",
        opts: { activeTurnBehavior: "queue" },
      },
    ]);
    expect(composer1.prompt).toBe("");
    expect(listSessionAnnotations("srv-1", "agent-1").map((e) => e.id)).toEqual([entryA.id]);

    // 2. Empty/whitespace composer sends annotations only without touching setPrompt.
    const emptyComposer = makeComposerHarness("   \n ");
    const batchBeforeEmpty = formatPendingSessionAnnotations("srv-1", "agent-1");
    const emptyResult = await sendAnnotationsWithComposerMerge({
      paseo: makePaseoStub(async (text, opts) => {
        sentMessages.push({ text, opts });
      }),
      agentId: "agent-1",
      formattedAnnotations: batchBeforeEmpty.formatted,
      composer: emptyComposer.snapshot(),
      getLatestComposer: () => emptyComposer.snapshot(),
      onSent: () => clearSessionAnnotations("srv-1", "agent-1"),
    });
    expect(emptyResult.mergedComposer).toBe(false);
    expect(sentMessages.at(-1)?.text).toBe("> First block\n\nKeep short");
    expect(emptyComposer.setPromptCalls).toEqual([]);
    expect(listSessionAnnotations("srv-1", "agent-1")).toHaveLength(0);

    // 3. Send failure preserves both annotations and composer text.
    const entryC = openBlockAnnotationEditor({
      serverId: "srv-1",
      agentId: "agent-1",
      messageKey: "msg-2",
      messageOrder: 200,
      blockId: "blk-0",
      blockIndex: 0,
      blockKind: "paragraph",
      fullBlockQuoteText: "Third block",
    });
    updateAnnotationNote("srv-1", "agent-1", entryC.id, "Check edge case");
    const failingComposer = makeComposerHarness("Do not lose my draft");

    await expect(
      sendAnnotationsWithComposerMerge({
        paseo: makePaseoStub(async () => {
          throw new Error("daemon offline");
        }),
        agentId: "agent-1",
        formattedAnnotations: formatPendingSessionAnnotations("srv-1", "agent-1").formatted,
        composer: failingComposer.snapshot(),
        getLatestComposer: () => failingComposer.snapshot(),
        onSent: () => clearSessionAnnotations("srv-1", "agent-1"),
      }),
    ).rejects.toThrow("daemon offline");

    expect(failingComposer.prompt).toBe("Do not lose my draft");
    expect(failingComposer.setPromptCalls).toEqual([]);
    expect(listSessionAnnotations("srv-1", "agent-1")).toHaveLength(1);

    // 4. Text appended by the user while send is in flight is preserved after clearing the sent prefix.
    const racingComposer = makeComposerHarness("Original draft");
    await sendAnnotationsWithComposerMerge({
      paseo: makePaseoStub(async () => {
        racingComposer.prompt = "Original draft plus new sentence";
      }),
      agentId: "agent-1",
      formattedAnnotations: formatPendingSessionAnnotations("srv-1", "agent-1").formatted,
      composer: racingComposer.snapshot(),
      getLatestComposer: () => racingComposer.snapshot(),
      onSent: () => clearSessionAnnotations("srv-1", "agent-1"),
    });
    expect(racingComposer.prompt).toBe("plus new sentence");
    expect(listSessionAnnotations("srv-1", "agent-1")).toHaveLength(0);

    // 5. Completely rewritten draft during in-flight send is preserved untouched, and setPrompt failure
    // after send succeeds still clears annotations cleanly.
    const entryD = openBlockAnnotationEditor({
      serverId: "srv-1",
      agentId: "agent-1",
      messageKey: "msg-3",
      messageOrder: 300,
      blockId: "blk-0",
      blockIndex: 0,
      blockKind: "paragraph",
      fullBlockQuoteText: "Fourth block",
    });
    updateAnnotationNote("srv-1", "agent-1", entryD.id, "Note D");

    const rewrittenComposer = makeComposerHarness("Draft before send");
    await sendAnnotationsWithComposerMerge({
      paseo: makePaseoStub(async () => {
        rewrittenComposer.prompt = "Brand new unrelated message";
      }),
      agentId: "agent-1",
      formattedAnnotations: formatSingleAnnotation(entryD.quoteText, "Note D"),
      composer: rewrittenComposer.snapshot(),
      getLatestComposer: () => rewrittenComposer.snapshot(),
      onSent: () => removeAnnotation("srv-1", "agent-1", entryD.id),
    });
    expect(rewrittenComposer.prompt).toBe("Brand new unrelated message");
    expect(rewrittenComposer.setPromptCalls).toEqual([]);
    expect(listSessionAnnotations("srv-1", "agent-1")).toHaveLength(0);

    const lockedComposer = makeComposerHarness("Will fail to clear", { throwOnSet: true });
    let clearedAfterLocked = false;
    const lockedResult = await sendAnnotationsWithComposerMerge({
      paseo: makePaseoStub(async () => {}),
      agentId: "agent-1",
      formattedAnnotations: "> Quote\n\nNote",
      composer: lockedComposer.snapshot(),
      getLatestComposer: () => lockedComposer.snapshot(),
      onSent: () => {
        clearedAfterLocked = true;
      },
    });
    expect(lockedResult.mergedComposer).toBe(true);
    expect(clearedAfterLocked).toBe(true);
    expect(lockedComposer.setPromptCalls).toEqual([""]);
  });
});
