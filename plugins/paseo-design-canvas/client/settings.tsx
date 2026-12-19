import { type PluginSurfaceProps, useSettings, useTranslation } from "@getpaseo/plugin/client";
import {
  Loading,
  ScrollView,
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsSection,
  SettingsSelect,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Text, View } from "react-native";
import {
  type DesignCanvasConfig,
  designCanvasSettings,
  type PanelPlacement,
  type StorageMode,
} from "../shared/settings";
import { messages } from "./i18n";
import { setCachedPlacement } from "./layout-helper";

export const SETTINGS_SCREEN_ID = "settings";

export function DesignCanvasSettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const state = useSettings(designCanvasSettings);
  const [rootDraft, setRootDraft] = useState<string | null>(null);

  if (state.status === "loading") return <Loading />;

  if (state.status === "error" || state.status === "invalid") {
    return (
      <View style={{ flex: 1, padding: layout.compact ? 16 : 24, backgroundColor: theme.colors.surface0 }}>
        <Text style={{ color: theme.colors.statusDanger, fontSize: theme.fontSize?.sm ?? 13 }}>
          {state.error}
        </Text>
      </View>
    );
  }

  const values = state.values;
  const revision = state.revision;

  async function savePatch(patch: Partial<DesignCanvasConfig>) {
    const next: DesignCanvasConfig = { ...values, ...patch };
    const ok = await state.save(next, revision);
    if (ok) {
      setCachedPlacement(next.defaultPlacement);
      toast.show(t("settingsSaved"), { variant: "success" });
    } else if (state.saveError) toast.error(state.saveError);
  }

  const currentExternalRoot = rootDraft ?? values.externalRoot;

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{
        padding: layout.compact ? 16 : 24,
        gap: 16,
        maxWidth: 720,
      }}
    >
      <SettingsSection title={t("settingsStorageSection")}>
        <SettingsCard>
          <SettingsSelect<StorageMode>
            label={t("settingsStorageMode")}
            hint={t("settingsStorageModeHint")}
            value={values.storageMode}
            disabled={state.saving}
            options={[
              { value: "external", label: t("settingsStorageExternal") },
              { value: "workspace", label: t("settingsStorageWorkspace") },
            ]}
            onValueChange={(storageMode) => void savePatch({ storageMode })}
          />
          {values.storageMode === "external" ? (
            <SettingsInput
              label={t("settingsExternalRoot")}
              hint={t("settingsExternalRootHint")}
              initialValue={values.externalRoot}
              placeholder={t("settingsExternalRootPlaceholder")}
              disabled={state.saving}
              onChangeText={(text) => setRootDraft(text)}
            />
          ) : null}
          {values.storageMode === "external" && rootDraft !== null && rootDraft.trim() !== values.externalRoot ? (
            <SettingsAction
              label={t("settingsExternalRoot")}
              hint={currentExternalRoot.trim() || "~/.paseo/design-canvas"}
              actionLabel={t("save")}
              disabled={state.saving}
              onPress={() => {
                const trimmed = currentExternalRoot.trim();
                setRootDraft(null);
                void savePatch({ externalRoot: trimmed });
              }}
            />
          ) : null}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t("settingsLayoutSection")}>
        <SettingsCard>
          <SettingsSelect<PanelPlacement>
            label={t("settingsPlacement")}
            hint={t("settingsPlacementHint")}
            value={values.defaultPlacement}
            disabled={state.saving}
            options={[
              { value: "explorer", label: t("settingsPlacementExplorer") },
              { value: "beside", label: t("settingsPlacementBeside") },
              { value: "workspace", label: t("settingsPlacementWorkspace") },
            ]}
            onValueChange={(defaultPlacement) => void savePatch({ defaultPlacement })}
          />
          <SettingsSelect<"1" | "2">
            label={t("settingsPngScale")}
            hint={t("settingsPngScaleHint")}
            value={String(values.pngScale) as "1" | "2"}
            disabled={state.saving}
            options={[
              { value: "2", label: t("settingsPng2x") },
              { value: "1", label: t("settingsPng1x") },
            ]}
            onValueChange={(scale) => void savePatch({ pngScale: scale === "1" ? 1 : 2 })}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t("settingsReset")}>
        <SettingsCard>
          <SettingsAction
            label={t("settingsReset")}
            hint={t("settingsResetHint")}
            actionLabel={t("resetTweaks")}
            disabled={state.saving}
            onPress={() => {
              setRootDraft(null);
              void state.reset().then((ok) => {
                if (ok) {
                  setCachedPlacement("explorer");
                  toast.show(t("settingsSaved"), { variant: "success" });
                }
              });
            }}
          />
        </SettingsCard>
      </SettingsSection>

      {state.saveError ? (
        <Text style={{ color: theme.colors.statusDanger, fontSize: theme.fontSize?.sm ?? 13 }}>
          {state.saveError}
        </Text>
      ) : null}
    </ScrollView>
  );
}
