import {
  Icon,
  Modal,
  SettingsAction,
  SettingsCard,
  SettingsSection,
  copyText,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import type { SmartRouterConfig } from "../shared/settings";
import { exportConfigJson, parseConfigImport } from "./config-edit";
import { Button, Notice, TextField } from "./primitives";
import { typeScale, type Theme } from "./theme";

const RESET_CONFIRM_MS = 5_000;

export function ImportEditor({
  theme,
  compact,
  current,
  saving,
  onImport,
  onClose,
}: {
  theme: Theme;
  compact: boolean;
  current: SmartRouterConfig;
  saving: boolean;
  onImport(next: SmartRouterConfig): Promise<boolean>;
  onClose(): void;
}) {
  const { colors } = theme;
  const type = typeScale(theme);
  const [text, setText] = useState("");
  const result = text.trim() ? parseConfigImport(text, current) : null;

  return (
    <Modal
      title="从 JSON 导入"
      icon={<Icon name="FileInput" size={16} color={colors.foreground} />}
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <Modal.Content>
        <Text style={{ color: colors.foregroundMuted, fontSize: type.sm, lineHeight: 21 }}>
          粘贴从另一台主机导出的配置。只包含部分内容时（例如只有 routes），其余设置保持不变。
        </Text>
        <TextField
          theme={theme}
          compact={compact}
          multiline
          monospace
          minHeight={compact ? 180 : 220}
          value={text}
          placeholder={'{\n  "routes": [ … ]\n}'}
          onChangeText={setText}
        />
        {result ? (
          result.ok ? (
            <Notice theme={theme} tone="success" icon="CircleCheck">
              {`可以导入：将替换${result.replaced.join("、")}（${result.routeCount} 条路由，${result.candidateCount} 个候选）。`}
            </Notice>
          ) : (
            <Notice theme={theme} tone="danger" icon="CircleAlert">
              {result.message}
            </Notice>
          )
        ) : null}
        <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
          <Button theme={theme} compact={compact} label="取消" onPress={onClose} />
          <Button
            theme={theme}
            compact={compact}
            variant="primary"
            label="导入并保存"
            busy={saving}
            busyLabel="正在保存…"
            disabled={!result?.ok}
            onPress={() => {
              if (!result?.ok) return;
              void onImport(result.config).then((ok) => {
                if (ok) onClose();
              });
            }}
          />
        </View>
      </Modal.Content>
    </Modal>
  );
}

export function BackupSection({
  values,
  saving,
  onOpenImport,
  onReset,
}: {
  values: SmartRouterConfig;
  saving: boolean;
  onOpenImport(): void;
  onReset(): Promise<boolean>;
}) {
  const toast = useToast();
  const [confirmReset, setConfirmReset] = useState(false);

  useEffect(() => {
    if (!confirmReset) return;
    const timer = setTimeout(() => setConfirmReset(false), RESET_CONFIRM_MS);
    return () => clearTimeout(timer);
  }, [confirmReset]);

  const exportJson = async () => {
    try {
      await copyText(exportConfigJson(values));
      toast.show(`已复制配置（${values.routes.length} 条路由）到剪贴板`, { variant: "success" });
    } catch (error) {
      toast.error(`复制失败：${error instanceof Error ? error.message : String(error)}`);
    }
  };

  return (
    <SettingsSection title="JSON 导入 / 导出">
      <SettingsCard>
        <SettingsAction
          label="导出配置"
          hint="复制全部路由和规则，可在另一台主机导入或留作备份"
          actionLabel="复制"
          onPress={() => void exportJson()}
        />
        <SettingsAction
          label="导入配置"
          hint="粘贴 JSON，先检查再覆盖"
          actionLabel="导入"
          onPress={onOpenImport}
          disabled={saving}
        />
        <SettingsAction
          label="恢复默认设置"
          hint={confirmReset ? "会清空全部路由并还原所有规则，再点一次确认" : "清空全部路由并还原所有规则"}
          actionLabel={confirmReset ? "确认恢复" : "恢复"}
          disabled={saving}
          onPress={() => {
            if (!confirmReset) {
              setConfirmReset(true);
              return;
            }
            setConfirmReset(false);
            void onReset();
          }}
        />
      </SettingsCard>
    </SettingsSection>
  );
}
