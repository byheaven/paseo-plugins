import {
  Icon,
  Modal,
  SettingsCard,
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
          粘贴从另一台主机导出的配置。只包含部分内容时（例如只有 routes），其余设置保持不变；本机角色与本机禁用引擎策略始终保留。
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
              {`可以导入：将替换${result.replaced.join("、")}（${result.routeCount} 条路由，${result.candidateCount} 个候选）${result.preservedLocalCluster ? "，并保留本机角色与禁用引擎策略" : ""}。`}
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

export function BackupPanel({
  theme,
  compact,
  values,
  saving,
  onOpenImport,
  onReset,
}: {
  theme: Theme;
  compact: boolean;
  values: SmartRouterConfig;
  saving: boolean;
  onOpenImport(): void;
  onReset(): Promise<boolean>;
}) {
  const { colors } = theme;
  const type = typeScale(theme);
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
    <SettingsCard>
      <View
        style={{
          flexDirection: compact ? "column" : "row",
          alignItems: compact ? "stretch" : "center",
          justifyContent: "space-between",
          gap: 10,
          paddingHorizontal: compact ? 14 : 16,
          paddingVertical: 11,
        }}
      >
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text style={{ color: colors.foreground, fontSize: type.sm, fontWeight: "600" }}>
            配置备份与迁移
          </Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: type.caption, lineHeight: 17 }}>
            {confirmReset
              ? "将清空全部路由并还原默认规则，再点一次「确认恢复」生效"
              : "不含 API 密钥；跨机导入自动保留本机角色与禁用策略"}
          </Text>
        </View>
        <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: compact ? "flex-start" : "flex-end", gap: 6 }}>
          <Button
            theme={theme}
            compact={false}
            icon="Copy"
            label="导出 JSON"
            onPress={() => void exportJson()}
          />
          <Button
            theme={theme}
            compact={false}
            icon="FileInput"
            label="导入 JSON"
            disabled={saving}
            onPress={onOpenImport}
          />
          <Button
            theme={theme}
            compact={false}
            variant={confirmReset ? "danger" : "ghost"}
            label={confirmReset ? "确认恢复" : "恢复默认"}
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
        </View>
      </View>
    </SettingsCard>
  );
}
