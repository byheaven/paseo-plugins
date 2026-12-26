import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import type { DesignVersionSource } from "../shared/home-aggregate";
import { type DesignVersionOnHost, listVersionsFrom, restoreVersion } from "./host-bridge";

/** The older versions of a design, each of which can become the current one again. */
export function DesignVersions({
  sources,
  currentDigest,
  colors,
  locale,
  labels,
  onRestored,
  onError,
}: {
  sources: readonly DesignVersionSource[];
  currentDigest: string | null | undefined;
  colors: PluginScreenProps["theme"]["colors"];
  locale: string;
  labels: { empty: string; restore: string; missing: (hosts: string) => string };
  onRestored: (source: DesignVersionSource) => void;
  onError: (error: unknown) => void;
}) {
  const queryKey = ["design-canvas:versions", sources, currentDigest];
  const queries = useQueryClient();
  const versions = useQuery({ queryKey, queryFn: () => listVersionsFrom(sources, currentDigest ?? null), staleTime: 0 });
  const [restoring, setRestoring] = useState<string | null>(null);

  const restore = async (version: DesignVersionOnHost) => {
    setRestoring(version.digest);
    try {
      await restoreVersion(version);
      await queries.invalidateQueries({ queryKey });
      onRestored(version.source);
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
  const { missing } = versions.data;
  const note = missing.length > 0 ? labels.missing(missing.join(", ")) : null;
  if (versions.data.versions.length === 0) {
    return <Text style={{ color: colors.foregroundMuted, fontSize: 13 }}>{note ?? labels.empty}</Text>;
  }
  const format = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
  return (
    <View style={{ gap: 2 }}>
      {versions.data.versions.map((version) => (
        <View
          key={version.digest}
          style={{ minHeight: 44, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 }}
        >
          <Text style={{ color: colors.foreground, fontSize: 14 }}>{format.format(version.editedAt)}</Text>
          <Pressable
            accessibilityRole="button"
            disabled={restoring !== null}
            onPress={() => void restore(version)}
            style={{
              minHeight: 34,
              paddingHorizontal: 12,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: colors.border,
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              opacity: restoring !== null && restoring !== version.digest ? 0.45 : 1,
            }}
          >
            {restoring === version.digest ? (
              <ActivityIndicator size="small" color={colors.foregroundMuted} />
            ) : (
              <Icon name="RotateCcw" size={13} color={colors.foregroundMuted} />
            )}
            <Text style={{ color: colors.foreground, fontSize: 13 }}>{labels.restore}</Text>
          </Pressable>
        </View>
      ))}
      {note ? <Text style={{ color: colors.foregroundMuted, fontSize: 12, marginTop: 6 }}>{note}</Text> : null}
    </View>
  );
}
