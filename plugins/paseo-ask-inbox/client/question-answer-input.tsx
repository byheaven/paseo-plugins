import { TextInput } from "@getpaseo/plugin/client/ui";
import { Platform, type TextInputProps } from "react-native";

interface DesktopInputKey {
  key: string;
  shiftKey?: boolean;
  isComposing?: boolean;
  keyCode?: number;
  repeat?: boolean;
}

function hasDesktopPointer(): boolean {
  const browser = globalThis as typeof globalThis & {
    matchMedia?: (query: string) => { matches: boolean };
  };
  return browser.matchMedia?.("(hover: hover) and (pointer: fine)").matches === true;
}

export function QuestionAnswerInput({
  onPrimary,
  ...props
}: TextInputProps & { onPrimary: () => void }) {
  const handleKey: TextInputProps["onKeyPress"] = (event) => {
    const key: DesktopInputKey = event.nativeEvent;
    if (key.key !== "Enter" || key.shiftKey || key.isComposing || key.keyCode === 229) return;
    if (!hasDesktopPointer()) return;
    event.preventDefault();
    if (!key.repeat) onPrimary();
  };
  return <TextInput {...props} multiline onKeyPress={Platform.OS === "web" ? handleKey : undefined} />;
}
