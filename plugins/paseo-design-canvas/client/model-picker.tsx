import { Modal, ScrollView } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View } from "react-native";
import type { LaunchModelsSnapshot, Translate } from "./web/canvas";
import type { ThemeColors } from "./web/styles";

/** Picks what a new chat runs on. Null stands for the one that is used without choosing. */
export function ModelPicker({
  open,
  onOpenChange,
  title,
  models,
  selected,
  t,
  theme,
  onPick,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  models: LaunchModelsSnapshot | undefined;
  /** Marks the one in use. Without it, using the current chat's model is offered instead. */
  selected?: string | null;
  t: Translate;
  theme: ThemeColors;
  onPick: (provider: string | null) => void;
}) {
  return (
    <Modal open={open} onOpenChange={onOpenChange} title={title}>
      <Modal.Content>
        <ScrollView style={{ maxHeight: 420 }} contentContainerStyle={{ gap: 8 }}>
          {selected === undefined ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => onPick(null)}
              style={({ pressed }) => ({
                minHeight: 44,
                paddingHorizontal: 12,
                paddingVertical: 10,
                borderRadius: 10,
                borderWidth: 1,
                borderColor: theme.accent,
                backgroundColor: pressed ? theme.surface2 : theme.surface1,
                gap: 2,
              })}
            >
              <Text style={{ color: theme.foreground, fontSize: 14, fontWeight: "600" }}>
                {t("sendModelInherit")}
              </Text>
              {models?.inherited ? (
                <Text numberOfLines={1} style={{ color: theme.foregroundMuted, fontSize: 12 }}>
                  {models.inherited.label}
                </Text>
              ) : null}
            </Pressable>
          ) : null}

          {models && models.routes.length > 0 ? (
            <View style={{ gap: 6, marginTop: 4 }}>
              <Text style={{ color: theme.foregroundMuted, fontSize: 11, fontWeight: "600", letterSpacing: 0.4 }}>
                {t("sendModelRoutesGroup")}
              </Text>
              {models.routes.map((route) => (
                <Pressable
                  key={route.value}
                  accessibilityState={{ selected: route.value === selected }}
                  accessibilityRole="button"
                  onPress={() => onPick(route.value)}
                  style={({ pressed }) => ({
                    minHeight: 44,
                    paddingHorizontal: 12,
                    paddingVertical: 9,
                    borderRadius: 10,
                    borderWidth: 1,
                    borderColor: route.value === selected ? theme.accent : theme.border,
                    backgroundColor: pressed ? theme.surface2 : theme.surface1,
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                  })}
                >
                  <Text numberOfLines={1} style={{ color: theme.foreground, fontSize: 14, fontWeight: "500", flex: 1 }}>
                    {route.label}
                  </Text>
                  {route.description ? (
                    <Text numberOfLines={1} style={{ color: theme.foregroundMuted, fontSize: 11 }}>
                      {route.description}
                    </Text>
                  ) : null}
                </Pressable>
              ))}
            </View>
          ) : null}

          {models && models.providers.length > 0 ? (
            <View style={{ gap: 6, marginTop: 4 }}>
              <Text style={{ color: theme.foregroundMuted, fontSize: 11, fontWeight: "600", letterSpacing: 0.4 }}>
                {t("sendModelProvidersGroup")}
              </Text>
              {models.providers.map((group) =>
                group.models.map((opt) => (
                  <Pressable
                    key={opt.value}
                    accessibilityState={{ selected: opt.value === selected }}
                    accessibilityRole="button"
                    onPress={() => onPick(opt.value)}
                    style={({ pressed }) => ({
                      minHeight: 44,
                      paddingHorizontal: 12,
                      paddingVertical: 9,
                      borderRadius: 10,
                      borderWidth: 1,
                      borderColor: opt.value === selected ? theme.accent : theme.border,
                      backgroundColor: pressed ? theme.surface2 : theme.surface1,
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                    })}
                  >
                    <Text numberOfLines={1} style={{ color: theme.foreground, fontSize: 14, fontWeight: "500", flex: 1 }}>
                      {opt.label}
                    </Text>
                    <Text numberOfLines={1} style={{ color: theme.foregroundMuted, fontSize: 11 }}>
                      {group.label}
                    </Text>
                  </Pressable>
                )),
              )}
            </View>
          ) : null}
        </ScrollView>
      </Modal.Content>
    </Modal>
  );
}
