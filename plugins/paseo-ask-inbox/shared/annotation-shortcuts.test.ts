import { describe, expect, test } from "bun:test";
import { resolveAnnotationEditorKeyAction } from "./annotation-shortcuts";

describe("annotation editor keyboard shortcuts", () => {
  const desktopReady = {
    allowEnterToFinish: true,
    canDirectSend: true,
  } as const;

  test("maps Enter to finish, Shift+Enter to newline, Cmd/Ctrl+Enter to send, and Escape to cancel on desktop", () => {
    expect(resolveAnnotationEditorKeyAction({ key: "Enter" }, desktopReady)).toEqual({
      action: "finish",
      preventDefault: true,
    });
    expect(
      resolveAnnotationEditorKeyAction({ key: "Enter", shiftKey: true }, desktopReady),
    ).toEqual({
      action: "none",
      preventDefault: false,
    });
    expect(
      resolveAnnotationEditorKeyAction({ key: "Enter", metaKey: true }, desktopReady),
    ).toEqual({
      action: "send",
      preventDefault: true,
    });
    expect(
      resolveAnnotationEditorKeyAction({ key: "Enter", ctrlKey: true }, desktopReady),
    ).toEqual({
      action: "send",
      preventDefault: true,
    });
    expect(resolveAnnotationEditorKeyAction({ key: "Escape" }, desktopReady)).toEqual({
      action: "cancel",
      preventDefault: true,
    });
  });

  test("never submits during IME composition or Safari post-compositionend window", () => {
    for (const input of [
      { key: "Enter", isComposing: true },
      { key: "Enter", keyCode: 229 },
      { key: "Enter", metaKey: true, isComposing: true },
    ]) {
      expect(resolveAnnotationEditorKeyAction(input, desktopReady)).toEqual({
        action: "none",
        preventDefault: false,
      });
    }
    expect(
      resolveAnnotationEditorKeyAction(
        { key: "Enter" },
        { ...desktopReady, imeComposing: true },
      ),
    ).toEqual({
      action: "none",
      preventDefault: false,
    });
  });

  test("keeps touch soft-keyboard Enter as newline and blocks empty/disabled direct send without inserting newline", () => {
    expect(
      resolveAnnotationEditorKeyAction(
        { key: "Enter" },
        { allowEnterToFinish: false, canDirectSend: true },
      ),
    ).toEqual({
      action: "none",
      preventDefault: false,
    });
    expect(
      resolveAnnotationEditorKeyAction(
        { key: "Enter", metaKey: true },
        { allowEnterToFinish: true, canDirectSend: false },
      ),
    ).toEqual({
      action: "none",
      preventDefault: true,
    });
    expect(
      resolveAnnotationEditorKeyAction(
        { key: "Enter", repeat: true },
        desktopReady,
      ),
    ).toEqual({
      action: "none",
      preventDefault: true,
    });
  });

  test("supports newline-mode secondary inputs where only Cmd/Ctrl+Enter sends", () => {
    const generalNoteOpts = {
      allowEnterToFinish: true,
      canDirectSend: true,
      plainEnterBehavior: "newline" as const,
    };
    expect(resolveAnnotationEditorKeyAction({ key: "Enter" }, generalNoteOpts)).toEqual({
      action: "none",
      preventDefault: false,
    });
    expect(
      resolveAnnotationEditorKeyAction({ key: "Enter", metaKey: true }, generalNoteOpts),
    ).toEqual({
      action: "send",
      preventDefault: true,
    });
  });
});
