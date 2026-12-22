import { type PluginSurfaceProps, useRpc, useSettings, useTranslation } from "@getpaseo/plugin/client";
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
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Text, View } from "react-native";
import { listLivingModels } from "../shared/rpc";
import {
  type DesignCanvasConfig,
  designCanvasSettings,
  type GitHubSyncMode,
  type PanelPlacement,
  repoSlugSchema,
  type StorageMode,
} from "../shared/settings";
import { messages } from "./i18n";
import { setCachedPlacement } from "./layout-helper";
import { modelLabel, type Translate } from "./living-impact";
import { livingModelChoices } from "./living-models";

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export const SETTINGS_SCREEN_ID = "settings";

export function DesignCanvasSettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const state = useSettings(designCanvasSettings);
  const [rootDraft, setRootDraft] = useState<string | null>(null);
  const [publicReposDraft, setPublicReposDraft] = useState<string | null>(null);

  const callListLivingModels = useRpc(listLivingModels);
  const livingModels = useQuery({
    queryKey: ["design-canvas-living-models"],
    queryFn: () => callListLivingModels({}),
    staleTime: 30_000,
  });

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
  const serializedPublicRepos = values.allowedPublicRepos.join(", ");
  const currentPublicRepos = publicReposDraft ?? serializedPublicRepos;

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

      <SettingsSection title={t("settingsSyncSection")}>
        <SettingsCard>
          <SettingsSelect<GitHubSyncMode>
            label={t("settingsSyncMode")}
            hint={t("settingsSyncModeHint")}
            value={values.githubSyncMode}
            disabled={state.saving}
            options={[
              { value: "auto-private", label: t("settingsSyncAutoPrivate") },
              { value: "manual", label: t("settingsSyncManual") },
              { value: "off", label: t("settingsSyncOff") },
            ]}
            onValueChange={(githubSyncMode) => void savePatch({ githubSyncMode })}
          />
          <SettingsInput
            label={t("settingsAllowedPublicRepos")}
            hint={t("settingsAllowedPublicReposHint")}
            initialValue={serializedPublicRepos}
            placeholder={t("settingsAllowedPublicReposPlaceholder")}
            disabled={state.saving}
            onChangeText={(text) => setPublicReposDraft(text)}
          />
          {publicReposDraft !== null && publicReposDraft.trim() !== serializedPublicRepos ? (
            <SettingsAction
              label={t("settingsAllowedPublicRepos")}
              hint={currentPublicRepos.trim() || "—"}
              actionLabel={t("save")}
              disabled={state.saving}
              onPress={() => {
                const rawItems = currentPublicRepos
                  .split(/[,\n]/)
                  .map((item) => item.trim())
                  .filter(Boolean);
                for (const item of rawItems) {
                  if (!repoSlugSchema.safeParse(item).success) {
                    toast.error(t("settingsAllowedPublicReposInvalid", { repo: item }));
                    return;
                  }
                }
                const deduped = [...new Set(rawItems)];
                setPublicReposDraft(null);
                void savePatch({ allowedPublicRepos: deduped });
              }}
            />
          ) : null}
          <SettingsSelect<"on" | "off">
            label={t("settingsLivingCatchup")}
            hint={t("settingsLivingCatchupHint")}
            value={values.livingCatchupEnabled ? "on" : "off"}
            disabled={state.saving}
            options={[
              { value: "on", label: t("settingsLivingOn") },
              { value: "off", label: t("settingsLivingOff") },
            ]}
            onValueChange={(val) => void savePatch({ livingCatchupEnabled: val === "on" })}
          />
          {values.livingCatchupEnabled ? (
            <SettingsSelect
              label={t("settingsLivingModel")}
              hint={[
                t("settingsLivingModelHint"),
                livingModels.data?.autoResolved
                  ? t("settingsLivingModelResolved", { model: modelLabel(livingModels.data.autoResolved) })
                  : null,
              ]
                .filter(Boolean)
                .join(" ")}
              error={
                livingModels.error
                  ? describe(livingModels.error)
                  : livingModels.data && !livingModels.data.autoResolved
                    ? t("settingsLivingModelNone")
                    : null
              }
              value={values.livingModelRoute}
              disabled={state.saving}
              options={livingModelChoices(livingModels.data?.options ?? [], values.livingModelRoute, t as unknown as Translate)}
              onValueChange={(livingModelRoute) => void savePatch({ livingModelRoute })}
            />
          ) : null}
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
              setPublicReposDraft(null);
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
