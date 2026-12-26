import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { type DesignLocator, listVersionsOnHost, restoreVersionOnHost } from "./host-bridge";

/** The older versions of a design, each of which can become the current one again. */
export function DesignVersions({
  serverId,
  design,
  colors,
  locale,
  labels,
  onRestored,
  onError,
}: {
  serverId: string;
  design: DesignLocator;
  colors: PluginScreenProps["theme"]["colors"];
  locale: string;
  labels: { empty: string; restore: string };
  onRestored: () => void;
  onError: (error: unknown) => void;
}) {
  const queryKey = ["design-canvas:versions", serverId, design];
  const queries = useQueryClient();
  const versions = useQuery({ queryKey, queryFn: () => listVersionsOnHost(serverId, design), staleTime: 0 });
  const [restoring, setRestoring] = useState<string | null>(null);

  const restore = async (id: string) => {
    setRestoring(id);
    try {
      await restoreVersionOnHost(serverId, design, id);
      await queries.invalidateQueries({ queryKey });
      onRestored();
    } catch (error) {
      onError(error);
    } finally {
      setRestoring(null);
    }
  };

  if (versions.isPending) return <ActivityIndicator size="small" color={colors.foregroundMuted} />;
  if (versions.error) {
    return <Text style={{ color: colors.statusDanger, fontSize: 13 }}>{versions.error.message}</Text>;
  }
  if (versions.data.length === 0) {
    return <Text style={{ color: colors.foregroundMuted, fontSize: 13 }}>{labels.empty}</Text>;
  }
  const format = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
  return (
    <View style={{ gap: 2 }}>
      {versions.data.map(({ id, editedAt }) => (
        <View
          key={id}
          style={{ minHeight: 44, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 }}
        >
          <Text style={{ color: colors.foreground, fontSize: 14 }}>{format.format(editedAt)}</Text>
          <Pressable
            accessibilityRole="button"
            disabled={restoring !== null}
            onPress={() => void restore(id)}
            style={{
              minHeight: 34,
              paddingHorizontal: 12,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: colors.border,
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              opacity: restoring !== null && restoring !== id ? 0.45 : 1,
            }}
          >
            {restoring === id ? (
              <ActivityIndicator size="small" color={colors.foregroundMuted} />
            ) : (
              <Icon name="RotateCcw" size={13} color={colors.foregroundMuted} />
            )}
            <Text style={{ color: colors.foreground, fontSize: 13 }}>{labels.restore}</Text>
          </Pressable>
        </View>
      ))}
    </View>
  );
}
