import { useCallback, useState } from "react";
import { Text } from "react-native";
import {
  useSettings,
  type PluginSurfaceProps,
  type SettingsState,
} from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsSection,
  SettingsSelect,
} from "@getpaseo/plugin/client/ui";
import { idleCompactSettings, type IdleCompactConfig } from "../shared/config";
import { formatTokensShort } from "./format";
import { typeScale } from "./theme";

type ReadySettings = Extract<
  SettingsState<typeof idleCompactSettings.schema>,
  { status: "ready" }
>;

type NumericField =
  | "tokenThreshold"
  | "antigravityIdleMinutes"
  | "claudeIdleMinutes"
  | "codexIdleMinutes"
  | "ompIdleMinutes"
  | "piIdleMinutes";

const TOKEN_PRESETS = [
  100_000, 150_000, 200_000, 250_000, 300_000, 400_000, 500_000, 750_000, 1_000_000, 1_500_000,
  2_000_000,
] as const;
const IDLE_PRESETS = [0, 10, 15, 20, 30, 40, 45, 50, 55, 60, 90, 120, 180, 240] as const;

const ENGINE_ROWS: readonly {
  field: Exclude<NumericField, "tokenThreshold">;
  label: string;
  hint?: string;
}[] = [
  { field: "antigravityIdleMinutes", label: "Antigravity", hint: "隐式缓存，没有固定过期时间" },
  {
    field: "claudeIdleMinutes",
    label: "Claude Code",
    hint: "缓存 1 小时过期，赶在过期前压缩更省",
  },
  { field: "codexIdleMinutes", label: "Codex", hint: "隐式缓存，没有固定过期时间" },
  { field: "ompIdleMinutes", label: "OMP", hint: "OMP 内置冷启动无损压缩，默认仅观测缓存" },
  { field: "piIdleMinutes", label: "Pi", hint: "隐式缓存，按模型供应商复用前缀" },
];

function withCurrent(presets: readonly number[], current: number): number[] {
  return presets.includes(current)
    ? [...presets]
    : [...presets, current].sort((a, b) => a - b);
}

function tokenOptions(current: number) {
  return withCurrent(TOKEN_PRESETS, current).map((value) => ({
    value: String(value),
    label: `${formatTokensShort(value)} token`,
  }));
}

function idleOptions(current: number) {
  return withCurrent(IDLE_PRESETS, current).map((value) => ({
    value: String(value),
    label: value <= 0 ? "仅观测" : `${value} 分钟`,
  }));
}

function ReadyIdleCompactSettings({
  settings,
  openDashboard,
}: {
  settings: ReadySettings;
  openDashboard: () => void;
}) {
  const [lastField, setLastField] = useState<NumericField | null>(null);

  const saveField = useCallback(
    (field: NumericField, text: string) => {
      const value = Number.parseInt(text, 10);
      if (!Number.isFinite(value) || value === settings.values[field]) return;
      setLastField(field);
      const next: IdleCompactConfig = { ...settings.values, [field]: value };
      void settings.save(next, settings.revision);
    },
    [settings],
  );

  const errorFor = (field: NumericField) => (lastField === field ? settings.saveError : null);

  return (
    <>
      <SettingsSection title="触发条件">
        <SettingsCard>
          <SettingsSelect
            label="上下文阈值"
            hint="会话上下文超过这个大小后，闲置到时才会自动压缩"
            value={String(settings.values.tokenThreshold)}
            options={tokenOptions(settings.values.tokenThreshold)}
            onValueChange={(next) => saveField("tokenThreshold", next)}
            disabled={settings.saving}
            error={errorFor("tokenThreshold")}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="闲置多久后压缩">
        <SettingsCard>
          {ENGINE_ROWS.map((row) => (
            <SettingsSelect
              key={row.field}
              label={row.label}
              hint={
                settings.values[row.field] <= 0
                  ? "只显示缓存状态，不会自动压缩"
                  : row.hint
              }
              value={String(settings.values[row.field])}
              options={idleOptions(settings.values[row.field])}
              onValueChange={(next) => saveField(row.field, next)}
              disabled={settings.saving}
              error={errorFor(row.field)}
            />
          ))}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="统计">
        <SettingsCard>
          <SettingsAction
            label="缓存与压缩看板"
            hint="各引擎的缓存命中、每日趋势与压缩效果"
            actionLabel="打开"
            onPress={openDashboard}
          />
        </SettingsCard>
      </SettingsSection>
    </>
  );
}

export function createIdleCompactSettings(openDashboard: () => void) {
  return function IdleCompactSettings({ theme }: PluginSurfaceProps) {
    const settings = useSettings(idleCompactSettings);
    const type = typeScale(theme);

    if (settings.status === "loading") {
      return <Text style={{ color: theme.colors.foregroundMuted, fontSize: type.sm }}>读取中…</Text>;
    }

    if (settings.status !== "ready") {
      return (
        <SettingsSection title="闲置压缩">
          <SettingsCard>
            <SettingsAction
              label="设置读取失败"
              hint={settings.error}
              actionLabel="重试"
              onPress={() => void settings.reload()}
            />
            {settings.status === "invalid" ? (
              <SettingsAction
                label="恢复默认设置"
                actionLabel="重置"
                onPress={() => void settings.reset()}
              />
            ) : null}
          </SettingsCard>
        </SettingsSection>
      );
    }

    return <ReadyIdleCompactSettings settings={settings} openDashboard={openDashboard} />;
  };
}
