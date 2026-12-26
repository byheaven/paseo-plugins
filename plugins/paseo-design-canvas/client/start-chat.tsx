import { Icon, TextInput } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { ActivityIndicator, Platform, Pressable, Text, View } from "react-native";
import { ModelPicker } from "./model-picker";
import type { LaunchModelsSnapshot, Translate } from "./web/canvas";
import type { ThemeColors } from "./web/styles";

/** What a chat started from the canvas runs on when the user chooses nothing. */
function labelOf(models: LaunchModelsSnapshot | undefined, provider: string | null): string | null {
  const value = provider ?? models?.inherited?.value;
  const all = [...(models?.routes ?? []), ...(models?.providers.flatMap((group) => group.models) ?? [])];
  return all.find((model) => model.value === value)?.label ?? models?.inherited?.label ?? null;
}

/** Where the first message about a design is written. Nothing exists before it is sent. */
export function StartChat({
  text,
  onText,
  provider,
  onProvider,
  models,
  starting,
  compact,
  t,
  theme,
  onSend,
}: {
  text: string;
  onText: (text: string) => void;
  provider: string | null;
  onProvider: (provider: string | null) => void;
  models: LaunchModelsSnapshot | undefined;
  starting: boolean;
  compact: boolean;
  t: Translate;
  theme: ThemeColors;
  onSend: () => void;
}) {
  const [picking, setPicking] = useState(false);
  const canSend = !starting && text.trim() !== "";
  const model = labelOf(models, provider);

  const input = (
    <TextInput
      testID="design-canvas-start-text"
      accessibilityLabel={t("startChatPlaceholder")}
      placeholder={t("startChatPlaceholder")}
      placeholderTextColor={theme.foregroundMuted}
      value={text}
      onChangeText={onText}
      editable={!starting}
      multiline
      onKeyPress={(event) => {
        if (Platform.OS !== "web" || compact) return;
        const key = event.nativeEvent as unknown as { key: string; shiftKey?: boolean; isComposing?: boolean; keyCode?: number };
        // Enter also confirms a word in Chinese and Japanese input, which is not sending yet.
        if (key.key !== "Enter" || key.shiftKey || key.isComposing || key.keyCode === 229) return;
        event.preventDefault();
        if (canSend) onSend();
      }}
      style={{
        color: theme.foreground,
        fontSize: compact ? 16 : 14,
        lineHeight: compact ? 23 : 20,
        minHeight: compact ? 96 : 20,
        maxHeight: 160,
        flex: compact ? undefined : 1,
        padding: 0,
        textAlignVertical: "top",
        ...(Platform.OS === "web" ? { outlineStyle: "none" as never } : {}),
      }}
    />
  );
  const modelButton = model ? (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${t("startChatModel")}: ${model}`}
      disabled={starting}
      onPress={() => setPicking(true)}
      style={({ pressed }) => ({
        minHeight: compact ? 40 : 32,
        maxWidth: 220,
        paddingHorizontal: 10,
        borderRadius: 8,
        backgroundColor: pressed ? theme.surface2 : "transparent",
        flexDirection: "row",
        alignItems: "center",
        gap: 4,
      })}
    >
      <Text numberOfLines={1} style={{ color: theme.foregroundMuted, fontSize: 13, flexShrink: 1 }}>
        {model}
      </Text>
      <Icon name="ChevronDown" size={13} color={theme.foregroundMuted} />
    </Pressable>
  ) : null;
  const sendButton = (
    <Pressable
      testID="design-canvas-start-send"
      accessibilityRole="button"
      accessibilityLabel={starting ? t("startingChat") : t("startChatSend")}
      disabled={!canSend}
      onPress={onSend}
      style={({ pressed }) => ({
        minHeight: compact ? 40 : 32,
        minWidth: compact ? 40 : 32,
        paddingHorizontal: compact ? 16 : 0,
        borderRadius: compact ? 10 : 16,
        backgroundColor: theme.accent,
        opacity: canSend ? (pressed ? 0.85 : 1) : starting ? 1 : 0.4,
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: 6,
      })}
    >
      {starting ? (
        <ActivityIndicator size="small" color={theme.accentForeground} />
      ) : (
        <Icon name="ArrowUp" size={16} color={theme.accentForeground} />
      )}
      {compact ? (
        <Text style={{ color: theme.accentForeground, fontSize: 14, fontWeight: "600" }}>
          {starting ? t("startingChat") : t("startChatSend")}
        </Text>
      ) : null}
    </Pressable>
  );

  return (
    <View
      style={
        compact
          ? { gap: 12 }
          : {
              flexDirection: "row",
              alignItems: "flex-end",
              gap: 8,
              paddingVertical: 8,
              paddingLeft: 16,
              paddingRight: 8,
              borderRadius: 24,
              borderWidth: 1,
              borderColor: theme.border,
              backgroundColor: theme.surface1,
            }
      }
    >
      {compact ? (
        <View
          style={{ padding: 12, borderRadius: 12, borderWidth: 1, borderColor: theme.border, backgroundColor: theme.surface0 }}
        >
          {input}
        </View>
      ) : (
        <View style={{ flex: 1, minHeight: 32, justifyContent: "center" }}>{input}</View>
      )}
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        {modelButton ?? <View />}
        {sendButton}
      </View>
      <ModelPicker
        open={picking}
        onOpenChange={setPicking}
        title={t("startChatModel")}
        models={models}
        selected={provider ?? models?.inherited?.value ?? null}
        t={t}
        theme={theme}
        onPick={(value) => {
          setPicking(false);
          onProvider(value);
        }}
      />
    </View>
  );
}
