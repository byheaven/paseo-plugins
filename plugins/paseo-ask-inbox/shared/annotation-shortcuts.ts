export type AnnotationEditorKeyAction = "none" | "finish" | "send" | "cancel";

export interface AnnotationEditorKeyInput {
  readonly key?: string;
  readonly shiftKey?: boolean;
  readonly metaKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly altKey?: boolean;
  readonly isComposing?: boolean;
  readonly keyCode?: number;
  readonly repeat?: boolean;
}

export interface AnnotationEditorShortcutOptions {
  /** Plain Enter finishes only on fine-pointer desktop keyboards where Shift+Enter inserts newlines. */
  readonly allowEnterToFinish: boolean;
  /** True while an IME composition is active or just ended on Safari/WebKit. */
  readonly imeComposing?: boolean;
  /** Whether direct send is currently actionable (non-empty content, composer ready, not busy). */
  readonly canDirectSend: boolean;
  /** Optional mode for secondary inputs (such as report generalNote) where plain Enter stays newline. */
  readonly plainEnterBehavior?: "finish" | "newline";
}

export interface AnnotationEditorKeyResult {
  readonly action: AnnotationEditorKeyAction;
  readonly preventDefault: boolean;
}

export function resolveAnnotationEditorKeyAction(
  input: AnnotationEditorKeyInput,
  options: AnnotationEditorShortcutOptions,
): AnnotationEditorKeyResult {
  if (input.isComposing || input.keyCode === 229 || options.imeComposing) {
    return { action: "none", preventDefault: false };
  }

  if (input.key === "Escape") {
    return {
      action: input.repeat ? "none" : "cancel",
      preventDefault: true,
    };
  }

  if (input.key !== "Enter" || input.altKey) {
    return { action: "none", preventDefault: false };
  }

  if (input.metaKey || input.ctrlKey) {
    if (input.shiftKey) {
      return { action: "none", preventDefault: false };
    }
    return {
      action: options.canDirectSend && !input.repeat ? "send" : "none",
      preventDefault: true,
    };
  }

  if (input.shiftKey) {
    return { action: "none", preventDefault: false };
  }

  if (!options.allowEnterToFinish || options.plainEnterBehavior === "newline") {
    return { action: "none", preventDefault: false };
  }

  return {
    action: input.repeat ? "none" : "finish",
    preventDefault: true,
  };
}
