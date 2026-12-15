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
  setInlineChatAnnotationsEnabled,
  switchAnnotationToFullBlock,
  syncInlineChatAnnotationsEnabled,
  updateAnnotationNote,
} from "./chat-annotation-store";
import {
  CHAT_ANNOTATION_TIMELINE_KIND,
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
});
