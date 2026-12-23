import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { isLivingBarWorking, type LivingBar, livingBarText, type Translate } from "./living";

type Theme = PluginHostProps["theme"];
type Colors = Theme["colors"];

/** An action the user can still take back. */
export interface LivingUndo {
  text: string;
  label: string;
  run(): void;
}

export interface LivingBarProps {
  bar: LivingBar | null;
  busy: boolean;
  t: Translate;
  colors: Colors;
  fontSize?: Theme["fontSize"];
  onSync(): void;
  onIgnore(): void;
  onViewComments(): void;
  onOpenAgent?(agentId: string): void;
}

export interface LivingNoticeBannerProps {
  notice: LivingUndo | null;
  onDismiss(): void;
  t: Translate;
  colors: Colors;
  fontSize?: Theme["fontSize"];
  bottomOffset?: number;
}

const TOUCH = 40;

function BarButton(props: {
  id: string;
  label: string;
  onPress(): void;
  colors: Colors;
  size: number;
  tone?: "primary" | "secondary" | "plain";
  disabled?: boolean;
  hint?: string;
}) {
  const { colors, tone = "plain", disabled = false } = props;
  const primary = tone === "primary";
  const quiet = tone === "plain";
  return (
    <Pressable
      testID={`living-${props.id}`}
      accessibilityRole="button"
      accessibilityLabel={props.label}
      accessibilityHint={props.hint}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={props.onPress}
      hitSlop={4}
      style={({ pressed }) => ({
        minHeight: TOUCH - 6,
        paddingHorizontal: quiet ? 8 : 14,
        borderRadius: 9,
        borderWidth: tone === "secondary" ? 1 : 0,
        borderColor: colors.border,
        backgroundColor: primary ? colors.accent : pressed ? colors.surface2 : "transparent",
        opacity: disabled ? 0.45 : pressed ? 0.85 : 1,
        alignItems: "center",
        justifyContent: "center",
      })}
    >
      <Text
        numberOfLines={1}
        style={{
          color: primary ? colors.accentForeground : quiet ? colors.foregroundMuted : colors.foreground,
          fontSize: props.size,
          fontWeight: quiet ? "500" : "600",
        }}
      >
        {props.label}
      </Text>
    </Pressable>
  );
}

/** One row under the artboard strip: whether the design still matches the code, and the one thing to do about it. */
export function LivingBarView(props: LivingBarProps) {
  const { bar, busy, t, colors } = props;
  const size = props.fontSize?.sm ?? 12;
  if (!bar) return null;

  const working = isLivingBarWorking(bar);
  const button = (id: string, label: string, onPress: () => void, extra?: { tone?: "primary" | "secondary"; hint?: string }) => (
    <BarButton id={id} label={label} onPress={onPress} colors={colors} size={size} disabled={busy} {...extra} />
  );
  return (
    <View
      testID="living-bar"
      style={{
        minHeight: TOUCH + 4,
        paddingLeft: 12,
        paddingRight: 8,
        paddingVertical: 6,
        backgroundColor: colors.surface1,
        borderBottomWidth: 1,
        borderColor: colors.border,
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        gap: 8,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexGrow: 1, flexShrink: 1, minWidth: 150 }}>
        {working ? (
          <ActivityIndicator size="small" color={colors.accent} />
        ) : (
          <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: colors.statusWarning }} />
        )}
        <Text accessibilityLiveRegion="polite" style={{ color: colors.foreground, fontSize: size, lineHeight: size * 1.45, flex: 1 }}>
          {livingBarText(bar, t)}
        </Text>
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "flex-end", gap: 6, marginLeft: "auto" }}>
        {working ? (
          bar.agentId && props.onOpenAgent
            ? button(
                "chat",
                t(bar.waitingPermission ? "livingHandlePermission" : "livingViewProgress"),
                () => props.onOpenAgent?.(bar.agentId!),
                bar.waitingPermission ? { tone: "primary" } : undefined,
              )
            : null
        ) : (
          <>
            {button("ignore", t("livingIgnore"), props.onIgnore, { hint: t("livingIgnoreHint") })}
            {bar.agentId && props.onOpenAgent
              ? button("chat", t("livingViewRecaptureSession"), () => props.onOpenAgent?.(bar.agentId!), { tone: "secondary" })
              : null}
            {bar.kind === "comments"
              ? button("comments", t("livingViewComments"), props.onViewComments, { tone: "primary" })
              : button(
                  "sync",
                  t(bar.kind === "edited" || bar.kind === "recapture_stopped" ? "livingSyncAgain" : "livingSync"),
                  props.onSync,
                  { tone: "primary" },
                )}
          </>
        )}
      </View>
    </View>
  );
}

/** Dismissible floating undo pill on the stage, keeping the persistent status bar intact when other artboards remain. */
export function LivingNoticeBanner(props: LivingNoticeBannerProps) {
  const { notice, onDismiss, t, colors, bottomOffset = 72 } = props;
  const size = props.fontSize?.sm ?? 12;
  if (!notice) return null;

  return (
    <View
      testID="living-notice"
      style={{
        position: "absolute",
        left: 12,
        right: 12,
        bottom: bottomOffset,
        paddingLeft: 12,
        paddingRight: 6,
        paddingVertical: 6,
        borderRadius: 14,
        backgroundColor: colors.surface1,
        borderWidth: 1,
        borderColor: colors.border,
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        shadowColor: "#000",
        shadowOpacity: 0.16,
        shadowRadius: 10,
        shadowOffset: { width: 0, height: 4 },
        elevation: 6,
      }}
    >
      <Icon name="Check" size={14} color={colors.statusSuccess} />
      <Text
        accessibilityLiveRegion="polite"
        numberOfLines={2}
        style={{ color: colors.foreground, fontSize: size, lineHeight: size * 1.4, flex: 1 }}
      >
        {notice.text}
      </Text>
      <BarButton id="undo" label={notice.label} onPress={notice.run} colors={colors} size={size} tone="secondary" />
      <Pressable
        testID="living-notice-dismiss"
        accessibilityRole="button"
        accessibilityLabel={t("close")}
        hitSlop={6}
        onPress={onDismiss}
        style={{ width: 28, height: 28, alignItems: "center", justifyContent: "center" }}
      >
        <Icon name="X" size={14} color={colors.foregroundMuted} />
      </Pressable>
    </View>
  );
}
