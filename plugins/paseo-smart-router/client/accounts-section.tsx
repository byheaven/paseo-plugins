import { useRpc } from "@getpaseo/plugin/client";
import {
  Icon,
  Modal,
  ProviderIcon,
  SettingsCard,
  SettingsSection,
  SettingsSwitch,
  copyText,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  defaultIsolatedAccountRelativePath,
  inferBaseFamilyFromId,
  isCodexFamily,
  type CooldownModelPool,
  type ProviderBaseFamily,
  type ProviderCooldownEntry,
  type ProviderRuntimeMeta,
  type RetainedAccountDir,
} from "../shared/provider-family";
import { isUltraReport } from "../shared/omp-quota";
import {
  isReportObservedAtStale,
  resolveProviderBillingMode,
} from "../shared/routing-engine";
import {
  clearCooldownRpc,
  manageProviderProfileRpc,
  type AccountLoginSessionView,
  type RouterPreviewOutput,
} from "../shared/rpc";
import {
  PROTECTED_CREDITS_MAX_CUTOFF_PCT,
  clearCreditsAuthorization,
  parseCreditsExpiresAtMs,
  type SmartRouterConfig,
} from "../shared/settings";
import {
  describeExpiringFreeCreditsState,
  prepareExpiringFreeCreditsGrant,
  revokeExpiringFreeCreditsGrant,
} from "./config-edit";
import { lookupFreshProviderStatus } from "../shared/provider-status";
import {
  getCodexCreditsRemaining,
  hasConflictingUsageReports,
  isAntigravityProvider,
  isProtectedPaidCreditsReport,
  isSparkQuotaWindow,
  type NormalizedUsageReport,
} from "../shared/usage-types";
import { AccountLoginModal } from "./account-login-modal";
import {
  accountLifecycleBadge,
  antigravityDefaultVariant,
  cleanProviderDisplayName,
  familyDisplayLabel,
  formatAccountSlotName,
  formatCooldownRemaining,
  formatCreditsRemaining,
  formatResetCreditsBadge,
  formatResetIn,
  formatServiceStatusBadge,
  providerLabel,
  usageTone,
  windowUsedPct,
  type AccountQuotaVisualState,
} from "./format";
import { Badge, Button, Field, IconButton, Meter, Notice, Segmented, TextField } from "./primitives";
import { invalidateSmartRouterCaches } from "./state-sync";
import { toneColor, typeScale, type Theme } from "./theme";

type Commit = (next: SmartRouterConfig, success?: string) => Promise<boolean>;

type BaseFamilyChoice = "codex" | "claude" | "better-paseo-antigravity";
type SlotKindChoice = "subscription_isolated" | "api_key";

const ALL_CREATABLE_FAMILIES: readonly { value: BaseFamilyChoice; label: string }[] = [
  { value: "codex", label: "Codex" },
  { value: "claude", label: "Claude" },
  { value: "better-paseo-antigravity", label: "Antigravity" },
];

const KIND_OPTIONS: readonly { value: SlotKindChoice; label: string }[] = [
  { value: "subscription_isolated", label: "隔离订阅账号" },
  { value: "api_key", label: "按量 API Key" },
];

function defaultIdFor(family: BaseFamilyChoice, kind: SlotKindChoice): string {
  if (family === "better-paseo-antigravity") return "better-paseo-antigravity-work";
  return kind === "api_key" ? `${family}-api` : `${family}-work`;
}

function defaultLabelFor(family: BaseFamilyChoice, kind: SlotKindChoice, slug = "work"): string {
  const fam = familyDisplayLabel(family);
  if (family === "better-paseo-antigravity") return `${fam} · ${slug}`;
  return kind === "api_key" ? `${fam} · API` : `${fam} · ${slug}`;
}

function AddAccountModal({
  theme,
  compact,
  disabledFamilies,
  allowedFamilies,
  onClose,
  onChanged,
  onStartLogin,
}: {
  theme: Theme;
  compact: boolean;
  disabledFamilies: ReadonlySet<ProviderBaseFamily>;
  allowedFamilies: typeof ALL_CREATABLE_FAMILIES;
  onClose(): void;
  onChanged(stamp?: { instanceId?: string; stateEpoch?: number }): void;
  onStartLogin(providerId: string, label: string): void;
}) {
  const { colors } = theme;
  const type = typeScale(theme);
  const toast = useToast();
  const manageProfile = useRpc(manageProviderProfileRpc);

  const initialFamily: BaseFamilyChoice = allowedFamilies[0]?.value ?? "codex";

  const [family, setFamily] = useState<BaseFamilyChoice>(initialFamily);
  const [kind, setKind] = useState<SlotKindChoice>("subscription_isolated");
  const [id, setId] = useState(() => defaultIdFor(initialFamily, "subscription_isolated"));
  const [label, setLabel] = useState(() => defaultLabelFor(initialFamily, "subscription_isolated"));
  const [isolatedHomePath, setIsolatedHomePath] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showCliFallback, setShowCliFallback] = useState(false);
  const [createdResult, setCreatedResult] = useState<{
    id: string;
    label: string;
    message: string;
    loginHint: string | null;
  } | null>(null);

  const effectiveKind: SlotKindChoice =
    family === "better-paseo-antigravity" ? "subscription_isolated" : kind;
  const defaultIsolatedPreview = defaultIsolatedAccountRelativePath(
    family,
    id.trim() || defaultIdFor(family, "subscription_isolated"),
  );

  const clearSensitiveFields = () => {
    setApiKey("");
    setBaseUrl("");
    setIsolatedHomePath("");
  };

  const canCreate = allowedFamilies.some(option => option.value === family);
  // A host can lose the provider or change its policy while the dialog is open.
  useEffect(() => {
    if (createdResult || canCreate) return;
    clearSensitiveFields();
    const fallback = allowedFamilies[0]?.value;
    if (fallback && fallback !== family) {
      setFamily(fallback);
      const nextKind: SlotKindChoice =
        fallback === "better-paseo-antigravity" ? "subscription_isolated" : kind;
      setKind(nextKind);
      setId(defaultIdFor(fallback, nextKind));
      setLabel(defaultLabelFor(fallback, nextKind));
      setError(`本机已无法新增 ${familyDisplayLabel(family)} 账号，已清空输入并切换至 ${familyDisplayLabel(fallback)}。`);
    } else {
      setError(`本机当前无法新增 ${familyDisplayLabel(family)} 账号。`);
    }
  }, [allowedFamilies, canCreate, createdResult, family, kind]);

  const handleFamilyChange = (next: BaseFamilyChoice) => {
    if (submitting) return;
    setFamily(next);
    const nextKind: SlotKindChoice =
      next === "better-paseo-antigravity" ? "subscription_isolated" : kind;
    setKind(nextKind);
    setId(defaultIdFor(next, nextKind));
    setLabel(defaultLabelFor(next, nextKind));
    clearSensitiveFields();
    setError(null);
  };

  const handleKindChange = (next: SlotKindChoice) => {
    if (submitting) return;
    setKind(next);
    setId(defaultIdFor(family, next));
    setLabel(defaultLabelFor(family, next));
    clearSensitiveFields();
    setError(null);
  };

  const handleSubmit = async () => {
    if (submitting || allowedFamilies.length === 0) return;
    if (!canCreate) {
      clearSensitiveFields();
      setError(`本机当前无法新增 ${familyDisplayLabel(family)} 账号。`);
      return;
    }
    const trimmedId = id.trim().toLowerCase();
    const trimmedLabel = label.trim();
    if (!/^[a-z](?:[a-z0-9-]*[a-z0-9])?$/.test(trimmedId)) {
      setError("槽位 ID 仅支持小写字母、数字和连字符，且须以字母开头、以字母或数字结尾。");
      return;
    }
    if (!trimmedLabel) {
      setError("请填写显示名称。");
      return;
    }
    if (effectiveKind === "api_key" && !apiKey.trim()) {
      setError("请填写 API Key。");
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      const res = await manageProfile({
        action: "create",
        id: trimmedId,
        extendsProvider: family,
        label: trimmedLabel,
        kind: effectiveKind,
        ...(effectiveKind === "subscription_isolated" && isolatedHomePath.trim()
          ? { isolatedHomePath: isolatedHomePath.trim() }
          : {}),
        ...(effectiveKind === "api_key" ? { apiKey: apiKey.trim() } : {}),
        ...(effectiveKind === "api_key" && baseUrl.trim() ? { baseUrl: baseUrl.trim() } : {}),
        enabled: true,
      });
      setApiKey("");
      onChanged({ instanceId: res.instanceId, stateEpoch: res.stateEpoch });
      if (res.loginHint) {
        setCreatedResult({
          id: trimmedId,
          label: trimmedLabel,
          message: `已添加「${trimmedLabel}」，请完成登录授权`,
          loginHint: res.loginHint,
        });
      } else {
        toast.show(`已添加「${trimmedLabel}」并重载配置`, { variant: "success" });
        onClose();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存失败，请检查参数后重试。");
    } finally {
      setSubmitting(false);
    }
  };

  const disabledLabels = ALL_CREATABLE_FAMILIES.filter((f) => disabledFamilies.has(f.value)).map(
    (f) => f.label,
  );

  return (
    <Modal
      title="添加账号或 API 槽位"
      icon={<Icon name="KeyRound" size={16} color={colors.foreground} />}
      open
      onOpenChange={(open) => {
        if (!open && !submitting) onClose();
      }}
    >
      <Modal.Content>
        {createdResult ? (
          <View style={{ gap: 14 }}>
            <Notice theme={theme} tone="success" icon="CheckCircle2">
              {createdResult.message}
            </Notice>
            <View style={{ gap: 6 }}>
              <Text style={{ color: colors.foreground, fontSize: type.sm, fontWeight: "600" }}>
                完成一次账号授权登录
              </Text>
              <Text style={{ color: colors.foregroundMuted, fontSize: type.caption + 0.5, lineHeight: 19 }}>
                推荐直接在插件内完成登录（跨机与手机均免终端）；未登录前智能路由会自动跳过该槽位。
              </Text>
            </View>

            {createdResult.loginHint ? (
              <View style={{ gap: 6 }}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="展开或收起终端备选命令"
                  accessibilityState={{ expanded: showCliFallback }}
                  onPress={() => setShowCliFallback((v) => !v)}
                  style={{ flexDirection: "row", alignItems: "center", gap: 4 }}
                >
                  <Icon
                    name={showCliFallback ? "ChevronDown" : "ChevronRight"}
                    size={13}
                    color={colors.foregroundMuted}
                  />
                  <Text style={{ color: colors.foregroundMuted, fontSize: type.caption }}>
                    终端备选命令
                  </Text>
                </Pressable>
                {showCliFallback ? (
                  <View
                    style={{
                      gap: 8,
                      padding: 10,
                      borderRadius: 8,
                      borderWidth: 1,
                      borderColor: colors.border,
                      backgroundColor: colors.surface1,
                    }}
                  >
                    <Text selectable style={{ color: colors.foreground, fontSize: type.caption }}>
                      {createdResult.loginHint}
                    </Text>
                    <View style={{ flexDirection: "row" }}>
                      <Button
                        theme={theme}
                        compact={false}
                        icon="Copy"
                        label="复制命令"
                        onPress={() => {
                          void copyText(createdResult.loginHint!)
                            .then(() => toast.show("已复制登录命令", { variant: "success" }))
                            .catch(() => toast.error("复制失败，请长按手动复制"));
                        }}
                      />
                    </View>
                  </View>
                ) : null}
              </View>
            ) : null}

            <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: 8 }}>
              <Button
                theme={theme}
                compact={compact}
                variant="ghost"
                label={canCreate ? "稍后登录" : "关闭"}
                onPress={onClose}
              />
              {canCreate ? (
                <Button
                  theme={theme}
                  compact={compact}
                  variant="primary"
                  icon="KeyRound"
                  label="立即在插件内登录"
                  onPress={() => {
                    const targetId = createdResult.id;
                    const targetLabel = createdResult.label;
                    onClose();
                    onStartLogin(targetId, targetLabel);
                  }}
                />
              ) : null}
            </View>
          </View>
        ) : allowedFamilies.length === 0 ? (
          <View style={{ gap: 14 }}>
            <Notice theme={theme} tone="warning" icon="ShieldAlert">
              本机当前没有可新增账号的引擎。
            </Notice>
            <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
              <Button theme={theme} compact={compact} label="关闭" onPress={onClose} />
            </View>
          </View>
        ) : (
          <View style={{ gap: 14 }}>
            {disabledLabels.length > 0 ? (
              <Text style={{ color: colors.foregroundMuted, fontSize: type.caption, lineHeight: 17 }}>
                {`本机已按策略禁用 ${disabledLabels.join("、")}，以下仅列出允许新增的引擎。`}
              </Text>
            ) : null}

            <Field theme={theme} label="底层引擎">
              <Segmented
                theme={theme}
                compact={compact}
                value={family}
                options={allowedFamilies}
                onChange={handleFamilyChange}
                accessibilityLabel="选择底层引擎"
              />
            </Field>

            {family !== "better-paseo-antigravity" ? (
              <Field theme={theme} label="认证与计费方式">
                <Segmented
                  theme={theme}
                  compact={compact}
                  value={effectiveKind}
                  options={KIND_OPTIONS}
                  onChange={handleKindChange}
                  accessibilityLabel="选择认证方式"
                />
              </Field>
            ) : null}

            <Field theme={theme} label="显示名称">
              <TextField
                theme={theme}
                compact={compact}
                editable={!submitting}
                accessibilityLabel="槽位显示名称"
                value={label}
                onChangeText={setLabel}
                placeholder={`例如 ${defaultLabelFor(family, effectiveKind)}`}
              />
            </Field>

            <Field
              theme={theme}
              label="槽位 ID"
              hint={
                family === "better-paseo-antigravity"
                  ? "用于内部协议识别（保留默认前缀即可），保存后自动隔离凭据目录"
                  : "写入 Paseo 原生 extends 槽位，保存后可在路由候选里直接选择"
              }
            >
              <TextField
                theme={theme}
                compact={compact}
                monospace
                editable={!submitting}
                accessibilityLabel="槽位 ID"
                value={id}
                onChangeText={setId}
                placeholder={`例如 ${defaultIdFor(family, effectiveKind)}`}
              />
            </Field>

            {effectiveKind === "subscription_isolated" ? (
              <Field
                theme={theme}
                label="隔离凭据目录（可选）"
                hint={`留空则自动创建 ${defaultIsolatedPreview}`}
              >
                <TextField
                  theme={theme}
                  compact={compact}
                  monospace
                  editable={!submitting}
                  accessibilityLabel="隔离凭据目录"
                  value={isolatedHomePath}
                  onChangeText={setIsolatedHomePath}
                  placeholder={defaultIsolatedPreview}
                />
              </Field>
            ) : (
              <>
                <Field
                  theme={theme}
                  label="API Key"
                  hint="仅写入本机私有隔离目录 (0600)，不进入 Paseo 配置传输或 JSON 备份"
                >
                  <TextField
                    theme={theme}
                    compact={compact}
                    monospace
                    secureTextEntry
                    editable={!submitting}
                    accessibilityLabel="API Key"
                    value={apiKey}
                    onChangeText={setApiKey}
                    placeholder={family === "claude" ? "sk-ant-..." : "sk-..."}
                  />
                </Field>
                <Field theme={theme} label="自定义 Base URL（可选）" hint="留空使用官方默认地址">
                  <TextField
                    theme={theme}
                    compact={compact}
                    monospace
                    editable={!submitting}
                    accessibilityLabel="自定义 Base URL"
                    value={baseUrl}
                    onChangeText={setBaseUrl}
                    placeholder="https://..."
                  />
                </Field>
                <Notice theme={theme} tone="accent" icon="ShieldCheck">
                  按量 API 默认严格受控，仅在策略显式开启「改用兜底层」或草稿箱手动指定时才会扣费。
                </Notice>
              </>
            )}

            {error ? (
              <Notice theme={theme} tone="danger" icon="TriangleAlert">
                {error}
              </Notice>
            ) : null}

            <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
              <Button
                theme={theme}
                compact={compact}
                label="取消"
                disabled={submitting}
                onPress={onClose}
              />
              <Button
                theme={theme}
                compact={compact}
                variant="primary"
                label="保存并重载"
                busy={submitting}
                busyLabel="正在写入…"
                onPress={() => void handleSubmit()}
              />
            </View>
          </View>
        )}
      </Modal.Content>
    </Modal>
  );
}

function EditAccountModal({
  theme,
  compact,
  profile,
  displayName,
  onClose,
  onChanged,
}: {
  theme: Theme;
  compact: boolean;
  profile: ProviderRuntimeMeta;
  displayName: string;
  onClose(): void;
  onChanged(stamp?: { instanceId?: string; stateEpoch?: number }): void;
}) {
  const { colors } = theme;
  const type = typeScale(theme);
  const toast = useToast();
  const manageProfile = useRpc(manageProviderProfileRpc);

  const supportsApiKeyEdit =
    (profile.billingMode === "metered" || profile.hasApiKeyEnv) &&
    (profile.baseFamily === "codex" || profile.baseFamily === "claude");

  const initialLabel = cleanProviderDisplayName(profile.label, profile.id);
  const [label, setLabel] = useState(initialLabel);
  const [enabled, setEnabled] = useState(profile.enabled);
  const [apiKey, setApiKey] = useState("");
  const [changeBaseUrl, setChangeBaseUrl] = useState(false);
  const [baseUrl, setBaseUrl] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const labelChanged = label.trim() !== initialLabel.trim();
  const enabledChanged = enabled !== profile.enabled;
  const hasApiKey = apiKey.trim().length > 0;
  const hasMutation = labelChanged || enabledChanged || hasApiKey || changeBaseUrl;
  const baseUrlNeedsKey = changeBaseUrl && !hasApiKey;

  const handleSubmit = async () => {
    if (submitting) return;
    if (!label.trim()) {
      setError("显示名称不能为空。");
      return;
    }
    if (baseUrlNeedsKey) {
      setError("修改 Base URL 时必须同时重新提供 API Key，避免将旧密钥发往新地址。");
      return;
    }
    if (!hasMutation) {
      onClose();
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      const res = await manageProfile({
        action: "edit",
        id: profile.id,
        ...(labelChanged ? { label: label.trim() } : {}),
        ...(enabledChanged ? { enabled } : {}),
        ...(hasApiKey ? { apiKey: apiKey.trim() } : {}),
        ...(changeBaseUrl ? { baseUrl: baseUrl.trim() } : {}),
      });
      setApiKey("");
      toast.show(`已保存「${label.trim()}」的修改`, { variant: "success" });
      onChanged({ instanceId: res.instanceId, stateEpoch: res.stateEpoch });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存修改失败，请重试。");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      title={`编辑账号 · ${displayName}`}
      icon={<Icon name="Pencil" size={16} color={colors.foreground} />}
      open
      onOpenChange={(open) => {
        if (!open && !submitting) onClose();
      }}
    >
      <Modal.Content>
        <View style={{ gap: 14 }}>
          <Field theme={theme} label="显示名称">
            <TextField
              theme={theme}
              compact={compact}
              editable={!submitting}
              accessibilityLabel="编辑显示名称"
              value={label}
              onChangeText={(next) => {
                setLabel(next);
                setError(null);
              }}
            />
          </Field>

          <SettingsCard>
            <SettingsSwitch
              label="在 Paseo 主机中启用此槽位"
              hint="关闭后会从本机配置禁用，保留目录与其余自定义参数"
              value={enabled}
              disabled={submitting}
              onValueChange={(next) => {
                setEnabled(next);
                setError(null);
              }}
            />
          </SettingsCard>

          {supportsApiKeyEdit ? (
            <View style={{ gap: 12 }}>
              <Field
                theme={theme}
                label="轮换 API Key（可选）"
                hint={
                  profile.baseUrlHost
                    ? `留空保持现有密钥；当前端点 ${profile.baseUrlHost}`
                    : "留空保持现有密钥；仅更新密钥会保留原有端点及其他配置"
                }
              >
                <TextField
                  theme={theme}
                  compact={compact}
                  monospace
                  secureTextEntry
                  editable={!submitting}
                  accessibilityLabel="新 API Key"
                  value={apiKey}
                  onChangeText={(next) => {
                    setApiKey(next);
                    setError(null);
                  }}
                  placeholder={profile.baseFamily === "claude" ? "sk-ant-..." : "sk-..."}
                />
              </Field>

              <SettingsCard>
                <SettingsSwitch
                  label="同时修改 Base URL"
                  hint="修改端点地址时须重新提供 API Key，避免旧密钥被发送到新地址"
                  value={changeBaseUrl}
                  disabled={submitting}
                  onValueChange={(next) => {
                    setChangeBaseUrl(next);
                    if (!next) setBaseUrl("");
                    setError(null);
                  }}
                />
              </SettingsCard>

              {changeBaseUrl ? (
                <Field
                  theme={theme}
                  label="新的 Base URL"
                  hint="留空将恢复为官方默认端点；需同时填写上方的新 API Key"
                  error={
                    baseUrlNeedsKey
                      ? "请同时在上方填写 API Key 后再保存新的 Base URL"
                      : null
                  }
                >
                  <TextField
                    theme={theme}
                    compact={compact}
                    monospace
                    editable={!submitting}
                    invalid={baseUrlNeedsKey}
                    accessibilityLabel="新的 Base URL"
                    value={baseUrl}
                    onChangeText={(next) => {
                      setBaseUrl(next);
                      setError(null);
                    }}
                    placeholder="https://...（留空恢复官方地址）"
                  />
                </Field>
              ) : null}
            </View>
          ) : (
            <Text style={{ color: colors.foregroundMuted, fontSize: type.caption, lineHeight: 17 }}>
              安全编辑仅修改名称与启停状态，保留原有隔离目录与全部原生字段。
            </Text>
          )}

          {error ? (
            <Notice theme={theme} tone="danger" icon="TriangleAlert">
              {error}
            </Notice>
          ) : null}

          <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
            <Button
              theme={theme}
              compact={compact}
              label="取消"
              disabled={submitting}
              onPress={onClose}
            />
            <Button
              theme={theme}
              compact={compact}
              variant="primary"
              label="保存修改"
              disabled={!hasMutation || baseUrlNeedsKey}
              busy={submitting}
              busyLabel="正在保存…"
              onPress={() => void handleSubmit()}
            />
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}

function ReattachAccountModal({
  theme,
  compact,
  dir,
  onClose,
  onChanged,
}: {
  theme: Theme;
  compact: boolean;
  dir: RetainedAccountDir;
  onClose(): void;
  onChanged(stamp?: { instanceId?: string; stateEpoch?: number }): void;
}) {
  const { colors } = theme;
  const type = typeScale(theme);
  const toast = useToast();
  const manageProfile = useRpc(manageProviderProfileRpc);

  const kind: SlotKindChoice =
    dir.family === "better-paseo-antigravity"
      ? "subscription_isolated"
      : dir.detectedKind === "api_key"
        ? "api_key"
        : "subscription_isolated";

  const [id, setId] = useState(dir.suggestedId);
  const [label, setLabel] = useState(() => defaultLabelFor(dir.family, kind, dir.slug));
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async () => {
    if (submitting) return;
    const trimmedId = id.trim().toLowerCase();
    const trimmedLabel = label.trim();
    if (!/^[a-z](?:[a-z0-9-]*[a-z0-9])?$/.test(trimmedId)) {
      setError("槽位 ID 仅支持小写字母、数字和连字符，且须以字母开头、以字母或数字结尾。");
      return;
    }
    if (!trimmedLabel) {
      setError("请填写显示名称。");
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      // Strictly read-only rebind: omit apiKey and baseUrl so existing isolated credentials stay untouched.
      const res = await manageProfile({
        action: "create",
        id: trimmedId,
        extendsProvider: dir.family,
        label: trimmedLabel,
        kind,
        isolatedHomePath: dir.redactedPath,
        reattachExistingDir: true,
        enabled: true,
      });
      toast.show(`已重新关联「${trimmedLabel}」`, { variant: "success" });
      onChanged({ instanceId: res.instanceId, stateEpoch: res.stateEpoch });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "重新挂载失败，请检查槽位 ID 是否冲突。");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      title={`重新挂载 · ${familyDisplayLabel(dir.family)} · ${dir.slug}`}
      icon={<Icon name="FolderSync" size={16} color={colors.foreground} />}
      open
      onOpenChange={(open) => {
        if (!open && !submitting) onClose();
      }}
    >
      <Modal.Content>
        <View style={{ gap: 14 }}>
          <Notice theme={theme} tone="accent" icon="ShieldCheck">
            将恢复关联该本机目录并沿用原有凭据，不会写入或覆盖已有密钥与配置。
          </Notice>

          <View
            style={{
              padding: 10,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface1,
              gap: 4,
            }}
          >
            <Text style={{ color: colors.foregroundMuted, fontSize: type.caption }}>保留目录</Text>
            <Text style={{ color: colors.foreground, fontSize: type.caption + 0.5, fontWeight: "500" }}>
              {dir.redactedPath}
            </Text>
          </View>

          <Field theme={theme} label="显示名称">
            <TextField
              theme={theme}
              compact={compact}
              editable={!submitting}
              accessibilityLabel="重新挂载显示名称"
              value={label}
              onChangeText={setLabel}
            />
          </Field>

          <Field theme={theme} label="槽位 ID">
            <TextField
              theme={theme}
              compact={compact}
              monospace
              editable={!submitting}
              accessibilityLabel="重新挂载槽位 ID"
              value={id}
              onChangeText={setId}
            />
          </Field>

          {error ? (
            <Notice theme={theme} tone="danger" icon="TriangleAlert">
              {error}
            </Notice>
          ) : null}

          <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
            <Button
              theme={theme}
              compact={compact}
              label="取消"
              disabled={submitting}
              onPress={onClose}
            />
            <Button
              theme={theme}
              compact={compact}
              variant="primary"
              label="确认重新挂载"
              accessibilityLabel="确认重新挂载"
              busy={submitting}
              busyLabel="正在挂载…"
              onPress={() => void handleSubmit()}
            />
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}

function antigravityPool(sourceId: string, windowId: string) {
  if (!isAntigravityProvider(sourceId)) return null;
  if (windowId === "gemini-weekly" || windowId === "gemini-5h") return "Gemini";
  if (windowId === "3p-weekly" || windowId === "3p-5h") return "Claude / GPT";
  return null;
}

function QuotaBarsInline({
  theme,
  compact,
  report,
  config,
  nowMs,
}: {
  theme: Theme;
  compact: boolean;
  report: NormalizedUsageReport;
  config: SmartRouterConfig;
  nowMs: number;
}) {
  const { colors } = theme;
  const type = typeScale(theme);
  const windows = report.windows.filter(
    (w) => !isSparkQuotaWindow(w) && windowUsedPct(w) !== null,
  );
  if (windows.length === 0) return null;

  return (
    <View
      style={{
        flexDirection: compact ? "column" : "row",
        flexWrap: compact ? "nowrap" : "wrap",
        gap: compact ? 8 : 14,
        paddingTop: 2,
      }}
    >
      {windows.map((quotaWindow) => {
        const used = windowUsedPct(quotaWindow);
        const remaining = used === null ? null : Math.max(0, Math.min(100, 100 - used));
        const isWeekly = /week|seven_day|month|周|月/i.test(`${quotaWindow.id} ${quotaWindow.label}`);
        const pool = antigravityPool(report.sourceId, quotaWindow.id);
        const label = pool ? `${pool} · ${isWeekly ? "周" : "5h"}` : quotaWindow.label;
        const cutoff = isWeekly ? config.policy.weeklyCutoffPct : config.policy.sessionCutoffPct;
        const tone = usageTone(used, cutoff);
        const reset = formatResetIn(quotaWindow.resetsAt, nowMs);
        return (
          <View
            key={quotaWindow.id}
            accessible
            accessibilityLabel={`${label} 剩余 ${remaining === null ? "未知" : `${Math.round(remaining)}%`}${reset ? `，${reset}` : ""}`}
            style={{
              flex: compact ? undefined : 1,
              minWidth: compact ? undefined : pool ? 245 : 180,
              gap: 4,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "baseline", gap: 6 }}>
              <Text
                numberOfLines={1}
                style={{ flex: 1, color: colors.foregroundMuted, fontSize: type.caption }}
              >
                {label}
              </Text>
              {reset ? (
                <Text style={{ color: colors.foregroundMuted, fontSize: type.caption - 0.5 }}>
                  {reset}
                </Text>
              ) : null}
              <Text
                style={{
                  minWidth: 52,
                  textAlign: "right",
                  color:
                    tone === "success" || tone === "muted"
                      ? colors.foreground
                      : toneColor(colors, tone),
                  fontSize: type.caption,
                  fontWeight: "600",
                  fontVariant: ["tabular-nums"],
                }}
              >
                {remaining === null ? "—" : `剩 ${Math.round(remaining)}%`}
              </Text>
            </View>
            <Meter theme={theme} pct={remaining} tone={tone} />
          </View>
        );
      })}
    </View>
  );
}

/**
 * Determines whether a provider profile should appear in Smart Router's "账号与额度" list:
 * - User-created custom isolated / API slots are ALWAYS shown so users can manage/login/delete them.
 * - Built-in Paseo providers that are disabled in Paseo's own Provider settings or unavailable/uninstalled
 *   on this host are hidden here (they are managed in Paseo's built-in Provider settings instead).
 */
export function isVisibleAccountProfile(
  profile: ProviderRuntimeMeta,
  catalog: readonly { id: string; available: boolean; disabled: boolean }[] | undefined,
): boolean {
  if (profile.isCustomProfile) return true;
  if (!profile.enabled) return false;
  if (profile.lifecycleState === "unavailable") return false;
  if (!profile.lifecycleState && catalog) {
    const cat = catalog.find((entry) => entry.id === profile.id);
    if (cat && (cat.disabled || (!cat.available && profile.authStatus !== "authenticated"))) {
      return false;
    }
  }
  return true;
}

export function AccountsSection({
  theme,
  compact,
  hostId = "local",
  data,
  previewPending,
  previewError,
  values,
  saving,
  nowMs,
  commit,
  onRefresh,
}: {
  theme: Theme;
  compact: boolean;
  hostId?: string;
  data: RouterPreviewOutput | null | undefined;
  previewPending: boolean;
  previewError: string | null;
  values: SmartRouterConfig;
  saving: boolean;
  nowMs: number;
  commit: Commit;
  onRefresh(options?: { forceUsage?: boolean }): void;
}) {
  const { colors } = theme;
  const type = typeScale(theme);
  const toast = useToast();
  const queryClient = useQueryClient();
  const clearCooldown = useRpc(clearCooldownRpc);
  const manageProfile = useRpc(manageProviderProfileRpc);

  const [addOpen, setAddOpen] = useState(false);
  const [editTarget, setEditTarget] = useState<{
    profile: ProviderRuntimeMeta;
    displayName: string;
  } | null>(null);
  const [reattachTarget, setReattachTarget] = useState<RetainedAccountDir | null>(null);
  const [loginTarget, setLoginTarget] = useState<{ id: string; label: string } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [expandedMenuId, setExpandedMenuId] = useState<string | null>(null);
  const [editingFreeCreditsId, setEditingFreeCreditsId] = useState<string | null>(null);
  const [freeCreditsExpiryDraft, setFreeCreditsExpiryDraft] = useState("");
  const [freeCreditsError, setFreeCreditsError] = useState<string | null>(null);
  const [expiryTickMs, setExpiryTickMs] = useState(0);
  const effectiveNowMs = Math.max(nowMs, expiryTickMs);

  useEffect(() => {
    setEditingFreeCreditsId(null);
    setFreeCreditsExpiryDraft("");
    setFreeCreditsError(null);
  }, [hostId]);

  // Schedule a single timer at the earliest upcoming expiring_free deadline so the UI flips
  // from authorized to expired right at the boundary without waiting for the 30s clock poll.
  useEffect(() => {
    let earliestFutureMs: number | null = null;
    for (const ctrl of Object.values(values.providerControls)) {
      if (ctrl?.allowCreditsBurn !== true || ctrl.creditsKind !== "expiring_free") continue;
      const expMs = parseCreditsExpiresAtMs(ctrl.creditsExpiresAt);
      if (expMs !== null && Number.isFinite(expMs) && expMs > effectiveNowMs) {
        if (earliestFutureMs === null || expMs < earliestFutureMs) {
          earliestFutureMs = expMs;
        }
      }
    }
    if (earliestFutureMs === null) return;
    const delayMs = Math.min(Math.max(1, earliestFutureMs - effectiveNowMs + 50), 2_147_483_647);
    const timer = setTimeout(() => {
      setExpiryTickMs(Math.max(Date.now(), earliestFutureMs!));
    }, delayMs);
    return () => clearTimeout(timer);
  }, [values.providerControls, effectiveNowMs]);

  const disabledFamiliesSet = useMemo(() => {
    const set = new Set<ProviderBaseFamily>(values.cluster.disabledFamilies);
    for (const f of data?.disabledFamilies ?? []) set.add(f);
    return set;
  }, [data?.disabledFamilies, values.cluster.disabledFamilies]);

  const disabledFamilyNames = useMemo(
    () => Array.from(disabledFamiliesSet).map(familyDisplayLabel),
    [disabledFamiliesSet],
  );

  const allowedFamilies = useMemo(
    () => ALL_CREATABLE_FAMILIES.filter(({ value }) =>
      !disabledFamiliesSet.has(value) &&
      (value !== "better-paseo-antigravity" ||
        data?.providers.some(provider => provider.id === value && provider.available && !provider.disabled)),
    ),
    [data?.providers, disabledFamiliesSet],
  );

  const profiles = useMemo<ProviderRuntimeMeta[]>(() => {
    const raw = data?.providerProfiles ?? [];
    const catalog = data?.providers ?? [];
    const list: ProviderRuntimeMeta[] =
      raw.length > 0
        ? raw.slice()
        : catalog.map((p) => ({
            id: p.id,
            label: p.label,
            extendsProvider: null,
            baseFamily: inferBaseFamilyFromId(p.id),
            enabled: !p.disabled,
            isCustomProfile: false,
            billingMode: "subscription",
            hasApiKeyEnv: false,
            baseUrlHost: null,
            isolatedHomePath: null,
            authStatus: p.available ? "authenticated" : "unknown",
            accountLabel: null,
            familyDisabledOnHost: disabledFamiliesSet.has(inferBaseFamilyFromId(p.id)),
          }));

    return list
      .filter((profile) => isVisibleAccountProfile(profile, catalog))
      .sort((a, b) => {
        const aDisabled = Boolean(a.familyDisabledOnHost || disabledFamiliesSet.has(a.baseFamily));
        const bDisabled = Boolean(b.familyDisabledOnHost || disabledFamiliesSet.has(b.baseFamily));
        if (aDisabled !== bDisabled) return aDisabled ? 1 : -1;
        if (a.baseFamily !== b.baseFamily) return a.baseFamily.localeCompare(b.baseFamily);
        if (a.isCustomProfile !== b.isCustomProfile) return a.isCustomProfile ? 1 : -1;
        return a.id.localeCompare(b.id);
      });
  }, [data?.providerProfiles, data?.providers, disabledFamiliesSet]);

  const hasVisibleDisabledFamilyProfile = useMemo(
    () =>
      profiles.some((p) => Boolean(p.familyDisabledOnHost || disabledFamiliesSet.has(p.baseFamily))),
    [profiles, disabledFamiliesSet],
  );

  const retainedDirs = useMemo(
    () => (data?.retainedAccountDirs ?? []).filter(dir =>
      allowedFamilies.some(option => option.value === dir.family),
    ),
    [data?.retainedAccountDirs, allowedFamilies],
  );

  const cooldownsByProvider = useMemo(() => {
    const map = new Map<string, ProviderCooldownEntry[]>();
    for (const c of data?.cooldowns ?? []) {
      if (c.scope) continue;
      const list = map.get(c.provider) ?? [];
      list.push(c);
      map.set(c.provider, list);
    }
    return map;
  }, [data?.cooldowns]);

  const syncAfterMutation = (stamp?: { instanceId?: string; stateEpoch?: number }) => {
    invalidateSmartRouterCaches(queryClient, hostId, stamp);
    onRefresh({ forceUsage: false });
  };

  const togglePaused = async (profile: ProviderRuntimeMeta, cleanName: string) => {
    const currentCtrl = values.providerControls[profile.id];
    const nextPaused = !(currentCtrl?.paused === true);
    const keepBurn = currentCtrl?.allowCreditsBurn === true;
    const nextControls = { ...values.providerControls };
    if (
      !nextPaused &&
      !keepBurn &&
      (!currentCtrl?.billingMode || currentCtrl.billingMode === "auto") &&
      !currentCtrl?.note
    ) {
      delete nextControls[profile.id];
    } else {
      nextControls[profile.id] = {
        paused: nextPaused,
        billingMode: currentCtrl?.billingMode ?? "auto",
        allowCreditsBurn: keepBurn,
        ...(currentCtrl?.creditsKind ? { creditsKind: currentCtrl.creditsKind } : {}),
        ...(currentCtrl?.creditsExpiresAt ? { creditsExpiresAt: currentCtrl.creditsExpiresAt } : {}),
        ...(currentCtrl?.creditsAccountKey ? { creditsAccountKey: currentCtrl.creditsAccountKey } : {}),
        note: currentCtrl?.note ?? "",
      };
    }
    const ok = await commit(
      { ...values, providerControls: nextControls },
      nextPaused ? `已停用「${cleanName}」` : `已启用「${cleanName}」参与路由`,
    );
    if (ok) invalidateSmartRouterCaches(queryClient, hostId);
  };

  const toggleAllowCreditsBurn = async (profile: ProviderRuntimeMeta, cleanName: string) => {
    const currentCtrl = values.providerControls[profile.id];
    const nextBurn = !(currentCtrl?.allowCreditsBurn === true);
    const keepPaused = currentCtrl?.paused === true;
    const nextControls = { ...values.providerControls };
    if (
      !nextBurn &&
      !keepPaused &&
      (!currentCtrl?.billingMode || currentCtrl.billingMode === "auto") &&
      !currentCtrl?.note
    ) {
      delete nextControls[profile.id];
    } else if (!nextBurn) {
      nextControls[profile.id] = clearCreditsAuthorization({
        paused: keepPaused,
        billingMode: currentCtrl?.billingMode ?? "auto",
        allowCreditsBurn: false,
        note: currentCtrl?.note ?? "",
      });
    } else {
      nextControls[profile.id] = {
        paused: keepPaused,
        billingMode: currentCtrl?.billingMode ?? "auto",
        allowCreditsBurn: true,
        note: currentCtrl?.note ?? "",
      };
    }
    const ok = await commit(
      { ...values, providerControls: nextControls },
      nextBurn
        ? `已允许「${cleanName}」在订阅额度用尽后消耗 credits`
        : `已关闭「${cleanName}」credits 消耗，达熔断线后将自动停止`,
    );
    if (ok) {
      if (!nextBurn && editingFreeCreditsId === profile.id) {
        setEditingFreeCreditsId(null);
        setFreeCreditsExpiryDraft("");
        setFreeCreditsError(null);
      }
      invalidateSmartRouterCaches(queryClient, hostId);
    }
  };

  const openFreeCreditsEditor = (profile: ProviderRuntimeMeta) => {
    const currentCtrl = values.providerControls[profile.id];
    setEditingFreeCreditsId(profile.id);
    setFreeCreditsExpiryDraft(currentCtrl?.creditsExpiresAt ?? "");
    setFreeCreditsError(null);
  };

  const closeFreeCreditsEditor = () => {
    setEditingFreeCreditsId(null);
    setFreeCreditsExpiryDraft("");
    setFreeCreditsError(null);
  };

  const saveExpiringFreeCredits = async (profile: ProviderRuntimeMeta, cleanName: string) => {
    const currentCtrl = values.providerControls[profile.id];
    const prepared = prepareExpiringFreeCreditsGrant(currentCtrl, {
      expiresAtRaw: freeCreditsExpiryDraft,
      accountKey: profile.accountKey ?? null,
      nowMs: Date.now(),
    });
    if (!prepared.ok) {
      setFreeCreditsError(prepared.message);
      return;
    }
    const nextControls = {
      ...values.providerControls,
      [profile.id]: prepared.control,
    };
    const ok = await commit(
      { ...values, providerControls: nextControls },
      `已授权「${cleanName}」临期免费赠额（到期 ${prepared.expiryDisplay}）`,
    );
    if (ok) {
      closeFreeCreditsEditor();
      invalidateSmartRouterCaches(queryClient, hostId);
    }
  };

  const revokeExpiringFreeCredits = async (profile: ProviderRuntimeMeta, cleanName: string) => {
    const currentCtrl = values.providerControls[profile.id];
    if (!currentCtrl || currentCtrl.creditsKind !== "expiring_free") return;
    const nextControls = {
      ...values.providerControls,
      [profile.id]: revokeExpiringFreeCreditsGrant(currentCtrl),
    };
    const ok = await commit(
      { ...values, providerControls: nextControls },
      `已将「${cleanName}」改回自费 credits 保护（余量扩活将跳过）`,
    );
    if (ok) {
      if (editingFreeCreditsId === profile.id) closeFreeCreditsEditor();
      invalidateSmartRouterCaches(queryClient, hostId);
    }
  };

  const handleEnableHostProfile = async (profile: ProviderRuntimeMeta, cleanName: string) => {
    setBusyId(profile.id);
    try {
      const res = await manageProfile({
        action: "set_enabled",
        id: profile.id,
        enabled: true,
      });
      toast.show(`已启用「${cleanName}」`, { variant: "success" });
      syncAfterMutation({ instanceId: res.instanceId, stateEpoch: res.stateEpoch });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "启用槽位失败");
    } finally {
      setBusyId(null);
    }
  };

  const handleClearCooldown = async (
    providerId: string,
    cleanName: string,
    modelPool?: CooldownModelPool | null,
  ) => {
    setBusyId(providerId);
    const poolLabel =
      modelPool === "3p" ? "Claude / GPT" : modelPool === "gemini" ? "Gemini" : null;
    const targetName = poolLabel ? `${cleanName} · ${poolLabel}` : cleanName;
    try {
      const res = await clearCooldown({
        provider: providerId,
        scope: null,
        ...(modelPool !== undefined ? { modelPool } : {}),
      });
      toast.show(
        res.cleared ? `已解除「${targetName}」冷却` : `「${targetName}」冷却此前已恢复`,
        { variant: res.cleared ? "success" : "info" },
      );
      syncAfterMutation({ instanceId: res.instanceId, stateEpoch: res.stateEpoch });
    } catch {
      toast.error("解除冷却失败");
    } finally {
      setBusyId(null);
    }
  };

  const handleDeleteProfile = async (profile: ProviderRuntimeMeta, cleanName: string) => {
    setBusyId(profile.id);
    try {
      const res = await manageProfile({ action: "delete", id: profile.id });
      // Clean stale per-slot controls (including `allowCreditsBurn`) so recreating a slot with the
      // same ID never inherits an old spending authorization (H9).
      if (Object.hasOwn(values.providerControls, profile.id)) {
        const nextControls = { ...values.providerControls };
        delete nextControls[profile.id];
        await commit({ ...values, providerControls: nextControls }).catch(() => {});
      }
      toast.show(`已从本机配置移除「${cleanName}」，原有凭据目录已保留`, { variant: "success" });
      setConfirmDeleteId(null);
      syncAfterMutation({ instanceId: res.instanceId, stateEpoch: res.stateEpoch });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "移除槽位失败");
    } finally {
      setBusyId(null);
    }
  };

  return (
    <>
      <SettingsSection
        title="账号与额度"
        trailing={
          allowedFamilies.length > 0 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="添加账号或 API 槽位"
              hitSlop={8}
              onPress={() => setAddOpen(true)}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                opacity: pressed ? 0.6 : 1,
              })}
            >
              <Icon name="Plus" size={14} color={colors.accent} />
              <Text style={{ color: colors.accent, fontSize: type.caption + 0.5, fontWeight: "600" }}>
                添加账号
              </Text>
            </Pressable>
          ) : undefined
        }
      >
        <View style={{ gap: 10 }}>
          {disabledFamilyNames.length > 0 ? (
            <Text
              style={{
                color: colors.foregroundMuted,
                fontSize: type.caption + 0.5,
                lineHeight: 18,
                paddingHorizontal: 2,
              }}
            >
              {hasVisibleDisabledFamilyProfile
                ? `本机策略已禁用 ${disabledFamilyNames.join("、")}，仅展示状态，不提供新增与登录。`
                : `本机策略已禁用 ${disabledFamilyNames.join("、")}，不参与路由与新增。`}
            </Text>
          ) : null}

          <SettingsCard>
            {profiles.length === 0 ? (
              <View style={{ paddingHorizontal: 16, paddingVertical: 14, gap: 8 }}>
                {previewError ? (
                  <Notice
                    theme={theme}
                    tone="warning"
                    icon="TriangleAlert"
                    action={
                      <View style={{ flexDirection: "row" }}>
                        <Button
                          theme={theme}
                          compact={compact}
                          label="重试读取"
                          onPress={() => onRefresh()}
                        />
                      </View>
                    }
                  >
                    {`读取本机账号失败：${previewError}`}
                  </Notice>
                ) : previewPending ? (
                  <Text style={{ color: colors.foregroundMuted, fontSize: type.sm }}>
                    正在读取本机账号与实时配额…
                  </Text>
                ) : (
                  <Text style={{ color: colors.foregroundMuted, fontSize: type.sm }}>
                    未发现已注册的本机账号，可点右上角「添加账号」新增隔离订阅或 API 槽位。
                  </Text>
                )}
              </View>
            ) : (
              profiles.map((profile, idx) => {
                const familyDisabled = Boolean(
                  profile.familyDisabledOnHost || disabledFamiliesSet.has(profile.baseFamily),
                );
                const effectiveProfile: ProviderRuntimeMeta = {
                  ...profile,
                  familyDisabledOnHost: familyDisabled,
                };
                const ctrl = values.providerControls[profile.id];
                const paused = ctrl?.paused === true;
                const allowCreditsBurn = ctrl?.allowCreditsBurn === true;
                const rawMatchingReports = (data?.usage ?? []).filter((r) => r.sourceId === profile.id);
                const matchingReports =
                  profile.id === "omp"
                    ? (() => {
                        const ultra = rawMatchingReports.filter(isUltraReport);
                        return ultra.length > 0 ? ultra : rawMatchingReports;
                      })()
                    : rawMatchingReports;
                const hasReportConflict = hasConflictingUsageReports(matchingReports);
                const report = hasReportConflict ? undefined : matchingReports[0];
                const billing = resolveProviderBillingMode({
                  providerId: profile.id,
                  controlBillingMode: ctrl?.billingMode,
                  meta: effectiveProfile,
                  matchingReports,
                });
                const providerCooldowns = cooldownsByProvider.get(profile.id) ?? [];
                const distinctPoolCooldowns = Array.from(
                  new Map(
                    providerCooldowns.map((c) => [c.modelPool ?? "__all__", c] as const),
                  ).values(),
                );
                const cooldown = distinctPoolCooldowns[0];
                const isCodexSlot = isCodexFamily(profile.id, data?.providerProfiles);
                const protectedFree =
                  values.policy.excludeFreePlans &&
                  isCodexSlot &&
                  !profile.hasApiKeyEnv &&
                  matchingReports.some((r) => isProtectedPaidCreditsReport(r));
                const creditsRemaining =
                  isCodexSlot &&
                  !profile.hasApiKeyEnv &&
                  billing !== "metered" &&
                  !protectedFree &&
                  report?.status === "available"
                    ? getCodexCreditsRemaining(report)
                    : null;
                const canToggleCreditsBurn =
                  !familyDisabled &&
                  profile.enabled &&
                  isCodexSlot &&
                  billing !== "metered" &&
                  !profile.hasApiKeyEnv &&
                  !protectedFree &&
                  (creditsRemaining !== null || allowCreditsBurn);

                const catalogLabel = data?.providers.find((p) => p.id === profile.id)?.label ?? null;
                const accountName = formatAccountSlotName(effectiveProfile, catalogLabel);
                const slotName = accountName === "默认账号"
                  ? antigravityDefaultVariant(data?.providers, profile.id) ?? accountName
                  : accountName;
                const fullName = providerLabel(data?.providers, profile.id);
                const familyLabel = familyDisplayLabel(profile.baseFamily);

                let quotaState: AccountQuotaVisualState = "ok";
                if (
                  !familyDisabled &&
                  profile.enabled &&
                  !paused &&
                  billing !== "metered" &&
                  !protectedFree &&
                  report?.status === "available"
                ) {
                  let weeklyUsed: number | null = null;
                  let sessionUsed: number | null = null;
                  let monthlyUsed: number | null = null;
                  const limitedPools = new Set<string>();
                  for (const w of report.windows) {
                    const used = windowUsedPct(w);
                    if (used === null) continue;
                    const isUltraMonthly =
                      report.sourceId === "omp" &&
                      (report.ompGoogleUltra === true || w.id.toLowerCase() === "monthly") &&
                      /month|月/i.test(`${w.id} ${w.label}`);
                    const isWeekly =
                      !isUltraMonthly &&
                      (/week|seven_day|周/i.test(`${w.id} ${w.label}`) ||
                        (w.durationSeconds ?? 0) >= 86_400);
                    const isSession =
                      !isUltraMonthly &&
                      !isWeekly &&
                      (/5h|five_hour|session/i.test(`${w.id} ${w.label}`) ||
                        ((w.durationSeconds ?? 0) > 0 && (w.durationSeconds ?? 0) < 86_400));
                    const pool = antigravityPool(report.sourceId, w.id);
                    if (pool && used >= (isWeekly ? values.policy.weeklyCutoffPct : values.policy.sessionCutoffPct)) {
                      limitedPools.add(pool);
                    }
                    if (isUltraMonthly) {
                      monthlyUsed = monthlyUsed === null ? used : Math.max(monthlyUsed, used);
                    } else if (isWeekly) {
                      weeklyUsed = weeklyUsed === null ? used : Math.max(weeklyUsed, used);
                    } else if (isSession) {
                      sessionUsed = sessionUsed === null ? used : Math.max(sessionUsed, used);
                    }
                  }
                  const creditsObservedStale = Boolean(
                    (report.observedAt || report.creditsObservedAt !== undefined) &&
                      isReportObservedAtStale(report, nowMs, 60_000),
                  );
                  const canBurnCreditsNow =
                    isCodexSlot &&
                    allowCreditsBurn &&
                    !creditsObservedStale &&
                    creditsRemaining !== null &&
                    creditsRemaining > 0;
                  const hasProtectedCredits =
                    isCodexSlot &&
                    !canBurnCreditsNow &&
                    (creditsRemaining !== null || allowCreditsBurn);
                  const effectiveWeeklyCutoff = hasProtectedCredits
                    ? Math.min(values.policy.weeklyCutoffPct, PROTECTED_CREDITS_MAX_CUTOFF_PCT)
                    : values.policy.weeklyCutoffPct;
                  const effectiveSessionCutoff = hasProtectedCredits
                    ? Math.min(values.policy.sessionCutoffPct, PROTECTED_CREDITS_MAX_CUTOFF_PCT)
                    : values.policy.sessionCutoffPct;

                  const monthlyHit = monthlyUsed !== null && monthlyUsed >= values.policy.weeklyCutoffPct;
                  const weeklyHit = weeklyUsed !== null && weeklyUsed >= effectiveWeeklyCutoff;
                  const sessionHit =
                    sessionUsed !== null && sessionUsed >= effectiveSessionCutoff;
                  if (limitedPools.size === 2) {
                    quotaState = "both_pools_cutoff";
                  } else if (limitedPools.size === 1) {
                    quotaState = limitedPools.has("Gemini") ? "gemini_cutoff" : "partner_cutoff";
                  } else if (monthlyHit) {
                    quotaState = "monthly_cutoff";
                  } else if (weeklyHit || sessionHit) {
                    if (canBurnCreditsNow) {
                      quotaState = "burning_credits";
                    } else if (weeklyHit) {
                      quotaState = weeklyUsed! >= 100 ? "weekly_exhausted" : "weekly_cutoff";
                    } else {
                      quotaState = "session_exhausted";
                    }
                  }
                }

                const statusBadge = accountLifecycleBadge({
                  profile: effectiveProfile,
                  paused,
                  hasCooldown: Boolean(cooldown),
                  protectedFree,
                  billing,
                  quotaState,
                });
                const serviceStatusBadge = formatServiceStatusBadge(
                  lookupFreshProviderStatus(data?.providerStatuses, profile.baseFamily, nowMs, {
                    providerId: profile.id,
                  }),
                );
                const resetCreditsBadge =
                  !familyDisabled &&
                  billing !== "metered" &&
                  report?.status === "available" &&
                  isCodexFamily(profile.id, data?.providerProfiles)
                    ? formatResetCreditsBadge(report.resetCredits, nowMs)
                    : null;

                const canInPluginLogin =
                  !familyDisabled &&
                  profile.enabled &&
                  profile.isCustomProfile &&
                  billing !== "metered" &&
                  !profile.hasApiKeyEnv &&
                  Boolean(profile.isolatedHomePath) &&
                  (profile.baseFamily === "codex" ||
                    profile.baseFamily === "claude" ||
                    profile.baseFamily === "better-paseo-antigravity");

                const isUnauthenticated =
                  profile.lifecycleState === "created_unauthenticated" ||
                  (profile.lifecycleState === "reattached" &&
                    profile.authStatus !== "authenticated") ||
                  (!profile.lifecycleState && profile.authStatus === "unauthenticated");

                const hasPerProviderFast = Boolean(
                  data?.codexFastByProvider && Object.keys(data.codexFastByProvider).length > 0,
                );
                const codexFast =
                  !familyDisabled &&
                  !protectedFree &&
                  report?.status === "available" &&
                  isCodexFamily(profile.id, data?.providerProfiles)
                    ? (data?.codexFastByProvider?.[profile.id] ??
                        (!hasPerProviderFast && profile.id === "codex" ? data?.codexFast : null))
                    : null;

                const subParts: string[] = [];
                const acctLabel = profile.accountLabel ?? report?.accountLabel ?? null;
                if (acctLabel) subParts.push(acctLabel);
                if (report?.planLabel) subParts.push(report.planLabel);
                if (creditsRemaining !== null && creditsRemaining > 0) {
                  subParts.push(formatCreditsRemaining(creditsRemaining));
                }
                if (profile.baseUrlHost) subParts.push(profile.baseUrlHost);
                const subtitle = subParts.join(" · ");
                const scoped = data?.cooldowns.find(c => c.provider === profile.id && c.scope);
                const formatPoolPrefix = (pool?: CooldownModelPool) =>
                  pool === "3p" ? "Claude / GPT " : pool === "gemini" ? "Gemini " : "";
                const cooldownSummary =
                  distinctPoolCooldowns.length > 0
                    ? distinctPoolCooldowns
                        .map(
                          (c) =>
                            `${formatPoolPrefix(c.modelPool)}冷却 ${formatCooldownRemaining(c.untilIso, nowMs)}${c.reason ? ` · ${c.reason}` : ""}`,
                        )
                        .join("；")
                    : scoped
                      ? `Google AI Ultra 冷却 ${formatCooldownRemaining(scoped.untilIso, nowMs)}`
                      : null;
                const isLightTheme = (theme as Theme & { mode?: string }).mode === "light";

                const showQuota =
                  !familyDisabled &&
                  profile.enabled &&
                  billing !== "metered" &&
                  report?.status === "available" &&
                  report.windows.some((w) => windowUsedPct(w) !== null);

                // Keep resting row density calm (1 primary contextual action + overflow toggle for
                // custom slots) while keeping all secondary management actions 1 tap away.
                const primaryKind: "login" | "cooldown" | "enable_host" | "resume" | "edit" | "pause" | null =
                  familyDisabled
                    ? null
                    : canInPluginLogin && isUnauthenticated
                      ? "login"
                      : cooldown
                        ? "cooldown"
                        : !profile.enabled && profile.isCustomProfile
                          ? "enable_host"
                          : paused
                            ? "resume"
                            : profile.isCustomProfile
                              ? "edit"
                              : profile.enabled
                                ? "pause"
                                : null;

                const hasSecondaryActions =
                  !familyDisabled &&
                  (profile.isCustomProfile ||
                    canToggleCreditsBurn ||
                    (primaryKind !== "pause" && primaryKind !== "resume" && profile.enabled));
                const menuOpen = expandedMenuId === profile.id;

                const primaryActions = !familyDisabled ? (
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "flex-end",
                      gap: 4,
                    }}
                  >
                    {primaryKind === "login" ? (
                      <Button
                        theme={theme}
                        compact={false}
                        variant="primary"
                        label="登录"
                        accessibilityLabel={`登录 ${fullName}`}
                        disabled={busyId === profile.id}
                        onPress={() => setLoginTarget({ id: profile.id, label: fullName })}
                      />
                    ) : primaryKind === "cooldown" ? (
                      distinctPoolCooldowns.length > 1 ? (
                        <>
                          {distinctPoolCooldowns.map((cd) => {
                            const shortPool =
                              cd.modelPool === "3p"
                                ? "Claude / GPT"
                                : cd.modelPool === "gemini"
                                  ? "Gemini"
                                  : "";
                            return (
                              <Button
                                key={cd.modelPool ?? "all"}
                                theme={theme}
                                compact={false}
                                variant="secondary"
                                label={shortPool ? `解除 ${shortPool}` : "解除冷却"}
                                accessibilityLabel={`解除 ${fullName}${shortPool ? ` ${shortPool}` : ""} 冷却`}
                                busy={busyId === profile.id}
                                onPress={() =>
                                  void handleClearCooldown(profile.id, fullName, cd.modelPool ?? null)
                                }
                              />
                            );
                          })}
                        </>
                      ) : (
                        <Button
                          theme={theme}
                          compact={false}
                          variant="secondary"
                          label="解除冷却"
                          accessibilityLabel={`解除 ${fullName} 冷却`}
                          busy={busyId === profile.id}
                          onPress={() =>
                            void handleClearCooldown(
                              profile.id,
                              fullName,
                              cooldown?.modelPool ?? null,
                            )
                          }
                        />
                      )
                    ) : primaryKind === "enable_host" ? (
                      <Button
                        theme={theme}
                        compact={false}
                        variant="secondary"
                        label="启用"
                        accessibilityLabel={`启用 ${fullName}`}
                        busy={busyId === profile.id}
                        onPress={() => void handleEnableHostProfile(effectiveProfile, fullName)}
                      />
                    ) : primaryKind === "resume" ? (
                      <Button
                        theme={theme}
                        compact={false}
                        variant="secondary"
                        label="启用"
                        accessibilityLabel={`启用 ${fullName}`}
                        disabled={saving}
                        onPress={() => void togglePaused(effectiveProfile, fullName)}
                      />
                    ) : primaryKind === "edit" ? (
                      <Button
                        theme={theme}
                        compact={false}
                        variant="ghost"
                        label="编辑"
                        accessibilityLabel={`编辑 ${fullName}`}
                        disabled={busyId === profile.id}
                        onPress={() =>
                          setEditTarget({ profile: effectiveProfile, displayName: fullName })
                        }
                      />
                    ) : primaryKind === "pause" ? (
                      <Button
                        theme={theme}
                        compact={false}
                        variant="ghost"
                        label="停用"
                        accessibilityLabel={`停用 ${fullName}`}
                        disabled={saving}
                        onPress={() => void togglePaused(effectiveProfile, fullName)}
                      />
                    ) : null}

                    {hasSecondaryActions ? (
                      <IconButton
                        theme={theme}
                        compact={false}
                        icon="MoreHorizontal"
                        label={`更多操作 ${fullName}`}
                        disabled={busyId === profile.id}
                        onPress={() =>
                          setExpandedMenuId((cur) => (cur === profile.id ? null : profile.id))
                        }
                      />
                    ) : null}
                  </View>
                ) : null;

                return (
                  <View
                    key={profile.id}
                    style={{
                      paddingHorizontal: compact ? 14 : 16,
                      paddingVertical: 12,
                      gap: 8,
                      borderTopWidth: idx === 0 ? 0 : 1,
                      borderTopColor: colors.border,
                      opacity: familyDisabled || !profile.enabled || paused ? 0.78 : 1,
                    }}
                  >
                    <View
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                      }}
                    >
                      <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                        <View
                          style={{
                            flexDirection: "row",
                            alignItems: "center",
                            flexWrap: "wrap",
                            gap: 6,
                          }}
                        >
                          <ProviderIcon provider={profile.id} size={15} color={colors.foreground} />
                          <Badge theme={theme} label={familyLabel} tone="muted" />
                          <Text
                            numberOfLines={1}
                            style={{
                              color: colors.foreground,
                              fontSize: type.sm + 0.5,
                              fontWeight: "600",
                              flexShrink: 1,
                            }}
                          >
                            {slotName}
                          </Text>
                          {quotaState === "burning_credits" && canToggleCreditsBurn ? (
                            <Pressable
                              accessibilityRole="button"
                              accessibilityLabel={`调整 ${fullName} credits 设置`}
                              onPress={() => setExpandedMenuId(menuOpen ? null : profile.id)}
                              style={({ pressed }) => ({ opacity: pressed ? 0.72 : 1 })}
                            >
                              <Badge
                                theme={theme}
                                label={statusBadge.label}
                                tone={statusBadge.tone}
                                icon={menuOpen ? "ChevronUp" : "ChevronDown"}
                              />
                            </Pressable>
                          ) : (
                            <Badge theme={theme} label={statusBadge.label} tone={statusBadge.tone} />
                          )}
                          {!familyDisabled &&
                          !protectedFree &&
                          allowCreditsBurn &&
                          creditsRemaining !== null &&
                          creditsRemaining > 0 &&
                          quotaState !== "burning_credits" ? (
                            <Pressable
                              accessibilityRole="button"
                              accessibilityLabel={`调整 ${fullName} credits 设置`}
                              onPress={() => setExpandedMenuId(menuOpen ? null : profile.id)}
                              style={({ pressed }) => ({ opacity: pressed ? 0.72 : 1 })}
                            >
                              <Badge
                                theme={theme}
                                label="已允许 credits"
                                tone="accent"
                                icon={menuOpen ? "ChevronUp" : "ChevronDown"}
                              />
                            </Pressable>
                          ) : null}
                          {billing === "metered" ? (
                            <Badge theme={theme} label="按量 API" tone="warning" />
                          ) : null}
                          {serviceStatusBadge ? (
                            <Badge
                              theme={theme}
                              label={serviceStatusBadge.label}
                              tone={serviceStatusBadge.tone}
                            />
                          ) : null}
                          {resetCreditsBadge ? (
                            <Badge
                              theme={theme}
                              label={resetCreditsBadge.label}
                              tone={resetCreditsBadge.tone}
                            />
                          ) : null}
                        </View>

                        {subtitle ? (
                          <Text
                            numberOfLines={1}
                            style={{ color: colors.foregroundMuted, fontSize: type.caption }}
                          >
                            {subtitle}
                          </Text>
                        ) : null}

                        {cooldownSummary ? (
                          <Text
                            style={{
                              color: isLightTheme ? "#b45309" : colors.statusWarning,
                              fontSize: type.caption,
                              lineHeight: 16,
                            }}
                          >
                            {cooldownSummary}
                          </Text>
                        ) : null}
                      </View>

                      {primaryActions}
                    </View>

                    {showQuota && report ? (
                      <QuotaBarsInline
                        theme={theme}
                        compact={compact}
                        report={report}
                        config={values}
                        nowMs={nowMs}
                      />
                    ) : null}

                    {codexFast ? (
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                        <Icon
                          name="Zap"
                          size={12}
                          color={
                            codexFast.fastOn && quotaState !== "weekly_exhausted" && quotaState !== "weekly_cutoff"
                              ? colors.accent
                              : colors.foregroundMuted
                          }
                        />
                        <Text
                          style={{
                            flex: 1,
                            color: colors.foregroundMuted,
                            fontSize: type.caption,
                            lineHeight: 17,
                          }}
                        >
                          {codexFast.reason === "credits_burn_no_fast"
                            ? codexFast.summary
                            : quotaState === "weekly_exhausted"
                              ? "Fast 不可用 · 周额度已耗尽"
                              : quotaState === "weekly_cutoff"
                                ? "Fast 不可用 · 已达周熔断线"
                                : `Fast ${codexFast.fastOn ? "开启" : "暂停"} · ${codexFast.summary}`}
                        </Text>
                      </View>
                    ) : null}

                    {!familyDisabled &&
                    profile.lifecycleState === "authenticated_refresh_degraded" ? (
                      <Text style={{ color: colors.statusWarning, fontSize: type.caption }}>
                        已登录，实时配额刷新暂未完成，可点顶部「刷新」重试
                      </Text>
                    ) : null}

                    {!familyDisabled && hasReportConflict ? (
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                        <Icon name="TriangleAlert" size={12} color={colors.statusWarning} />
                        <Text style={{ flex: 1, color: colors.foregroundMuted, fontSize: type.caption }}>
                          检测到多条冲突配额来源，请点顶部「刷新」或检查账号配置
                        </Text>
                      </View>
                    ) : null}

                    {!familyDisabled && protectedFree ? (
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                        <Icon name="ShieldCheck" size={12} color={colors.statusWarning} />
                        <Text style={{ flex: 1, color: colors.foregroundMuted, fontSize: type.caption }}>
                          检测到 Free 计划或受保护 credits 账户，路由已自动隔离
                        </Text>
                      </View>
                    ) : null}

                    {menuOpen && !familyDisabled ? (
                      <View
                        style={{
                          gap: 8,
                          paddingTop: 8,
                          borderTopWidth: 1,
                          borderTopColor: colors.border,
                        }}
                      >
                        {canToggleCreditsBurn ? (
                          <>
                            <Pressable
                              accessibilityRole="switch"
                              accessibilityState={{ checked: allowCreditsBurn, disabled: saving }}
                              accessibilityLabel={
                                allowCreditsBurn
                                  ? `关闭 ${fullName} credits 消耗`
                                  : `允许 ${fullName} 消耗 credits`
                              }
                              disabled={saving}
                              onPress={() => {
                                void toggleAllowCreditsBurn(effectiveProfile, fullName);
                              }}
                              style={({ pressed }) => ({
                                flexDirection: "row",
                                alignItems: "center",
                                justifyContent: "space-between",
                                gap: 12,
                                paddingHorizontal: 10,
                                paddingVertical: 8,
                                borderRadius: 8,
                                borderWidth: 1,
                                borderColor: allowCreditsBurn ? colors.accent : colors.border,
                                backgroundColor: colors.surface1,
                                opacity: saving ? 0.5 : pressed ? 0.8 : 1,
                              })}
                            >
                              <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                                <Text
                                  style={{
                                    color: colors.foreground,
                                    fontSize: type.sm,
                                    fontWeight: "600",
                                  }}
                                >
                                  订阅额度不足时使用 credits
                                </Text>
                                <Text
                                  style={{
                                    color: colors.foregroundMuted,
                                    fontSize: type.caption,
                                    lineHeight: 16,
                                  }}
                                >
                                  {`周剩余 ≤ ${Math.max(0, 100 - values.policy.weeklyCutoffPct)}% 或 5 小时剩余 ≤ ${Math.max(0, 100 - values.policy.sessionCutoffPct)}% 时自动切换`}
                                </Text>
                              </View>
                              <View
                                style={{
                                  width: 38,
                                  height: 22,
                                  borderRadius: 11,
                                  padding: 2,
                                  justifyContent: "center",
                                  alignItems: allowCreditsBurn ? "flex-end" : "flex-start",
                                  backgroundColor: allowCreditsBurn ? colors.accent : colors.border,
                                  flexShrink: 0,
                                }}
                              >
                                <View
                                  style={{
                                    width: 18,
                                    height: 18,
                                    borderRadius: 9,
                                    backgroundColor: colors.surface0,
                                  }}
                                />
                              </View>
                            </Pressable>
                            {allowCreditsBurn ? (() => {
                              const markedFree = ctrl?.creditsKind === "expiring_free";
                              const freeState = describeExpiringFreeCreditsState(ctrl, {
                                nowMs: effectiveNowMs,
                                accountKey: effectiveProfile.accountKey ?? null,
                                revoked: effectiveProfile.creditsAuthRevoked === true,
                              });
                              const isEditingFree = editingFreeCreditsId === profile.id;
                              const draftCheck = isEditingFree
                                ? prepareExpiringFreeCreditsGrant(ctrl, {
                                    expiresAtRaw: freeCreditsExpiryDraft,
                                    accountKey: effectiveProfile.accountKey ?? null,
                                    nowMs: effectiveNowMs,
                                  })
                                : null;
                              const liveDraftError =
                                isEditingFree &&
                                draftCheck &&
                                !draftCheck.ok &&
                                (freeCreditsExpiryDraft.trim().length > 0 || !effectiveProfile.accountKey)
                                  ? draftCheck.message
                                  : null;
                              const primaryFixLabel =
                                freeState.status === "account_mismatch" ||
                                freeState.status === "missing_account_binding" ||
                                freeState.status === "revoked"
                                  ? "重新绑定"
                                  : "补全授权";
                              return (
                                <View
                                  style={{
                                    gap: 8,
                                    paddingHorizontal: 10,
                                    paddingVertical: 8,
                                    borderRadius: 8,
                                    borderWidth: 1,
                                    borderColor: freeState.authorized ? colors.accent : colors.border,
                                    backgroundColor: colors.surface1,
                                  }}
                                >
                                  <Pressable
                                    accessibilityRole="switch"
                                    accessibilityState={{ checked: freeState.authorized, disabled: saving }}
                                    accessibilityLabel={
                                      freeState.authorized
                                        ? `取消 ${fullName} 临期免费赠额授权`
                                        : `配置 ${fullName} 临期免费赠额授权`
                                    }
                                    disabled={saving}
                                    onPress={() => {
                                      if (freeState.authorized) {
                                        void revokeExpiringFreeCredits(effectiveProfile, fullName);
                                      } else if (isEditingFree) {
                                        closeFreeCreditsEditor();
                                      } else {
                                        openFreeCreditsEditor(effectiveProfile);
                                      }
                                    }}
                                    style={({ pressed }) => ({
                                      flexDirection: "row",
                                      alignItems: "center",
                                      justifyContent: "space-between",
                                      gap: 12,
                                      opacity: saving ? 0.5 : pressed ? 0.8 : 1,
                                    })}
                                  >
                                    <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                                      <Text
                                        style={{
                                          color: colors.foreground,
                                          fontSize: type.sm,
                                          fontWeight: "600",
                                        }}
                                      >
                                        临期免费赠额（允许余量任务利用）
                                      </Text>
                                      <Text
                                        style={{
                                          color: colors.foregroundMuted,
                                          fontSize: type.caption,
                                          lineHeight: 16,
                                        }}
                                      >
                                        {freeState.hint}
                                      </Text>
                                    </View>
                                    <View
                                      style={{
                                        width: 38,
                                        height: 22,
                                        borderRadius: 11,
                                        padding: 2,
                                        justifyContent: "center",
                                        alignItems: freeState.authorized ? "flex-end" : "flex-start",
                                        backgroundColor: freeState.authorized ? colors.accent : colors.border,
                                        flexShrink: 0,
                                      }}
                                    >
                                      <View
                                        style={{
                                          width: 18,
                                          height: 18,
                                          borderRadius: 9,
                                          backgroundColor: colors.surface0,
                                        }}
                                      />
                                    </View>
                                  </Pressable>
                                  {!isEditingFree && markedFree ? (
                                    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                                      <Button
                                        theme={theme}
                                        compact
                                        variant={freeState.authorized ? "ghost" : "primary"}
                                        label={freeState.authorized ? "修改到期" : primaryFixLabel}
                                        disabled={saving}
                                        onPress={() => openFreeCreditsEditor(effectiveProfile)}
                                      />
                                      <Button
                                        theme={theme}
                                        compact
                                        variant="ghost"
                                        label="取消授权"
                                        disabled={saving}
                                        onPress={() => {
                                          void revokeExpiringFreeCredits(effectiveProfile, fullName);
                                        }}
                                      />
                                    </View>
                                  ) : null}
                                  {isEditingFree ? (
                                    <View
                                      style={{
                                        gap: 8,
                                        paddingTop: 6,
                                        borderTopWidth: 1,
                                        borderTopColor: colors.border,
                                      }}
                                    >
                                      <Field
                                        theme={theme}
                                        label="赠额到期时间（ISO-8601 含时区）"
                                        hint={
                                          profile.accountKey
                                            ? "将与当前已验证账户原子绑定；手动启动、切换与续泵均按同一到期与账号合同校验"
                                            : "当前槽位尚未读取到账户身份，请先刷新配额或重新登录后再授权"
                                        }
                                        error={freeCreditsError ?? liveDraftError}
                                      >
                                        <TextField
                                          theme={theme}
                                          compact={compact}
                                          monospace
                                          invalid={Boolean(freeCreditsError ?? liveDraftError)}
                                          value={freeCreditsExpiryDraft}
                                          onChangeText={(nextText) => {
                                            setFreeCreditsExpiryDraft(nextText);
                                            if (freeCreditsError) setFreeCreditsError(null);
                                          }}
                                          placeholder="2026-12-31T23:59:59+08:00"
                                          editable={!saving}
                                        />
                                      </Field>
                                      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                                        <Button
                                          theme={theme}
                                          compact
                                          variant="primary"
                                          label="保存并授权"
                                          disabled={saving || !draftCheck?.ok}
                                          onPress={() => {
                                            void saveExpiringFreeCredits(effectiveProfile, fullName);
                                          }}
                                        />
                                        <Button
                                          theme={theme}
                                          compact
                                          variant="ghost"
                                          label="取消"
                                          disabled={saving}
                                          onPress={closeFreeCreditsEditor}
                                        />
                                        {markedFree ? (
                                          <Button
                                            theme={theme}
                                            compact
                                            variant="ghost"
                                            label="取消授权"
                                            disabled={saving}
                                            onPress={() => {
                                              void revokeExpiringFreeCredits(effectiveProfile, fullName);
                                            }}
                                          />
                                        ) : null}
                                      </View>
                                    </View>
                                  ) : null}
                                </View>
                              );
                            })() : null}
                          </>
                        ) : null}
                        {(canInPluginLogin && primaryKind !== "login") ||
                        (profile.isCustomProfile && primaryKind !== "edit") ||
                        (profile.enabled && primaryKind !== "pause" && primaryKind !== "resume") ||
                        profile.isCustomProfile ? (
                          <View
                            style={{
                              flexDirection: "row",
                              flexWrap: "wrap",
                              alignItems: "center",
                              gap: 6,
                            }}
                          >
                            {canInPluginLogin && primaryKind !== "login" ? (
                              <Button
                                theme={theme}
                                compact={false}
                                variant="ghost"
                                icon="KeyRound"
                                label={isUnauthenticated ? "登录" : "重登"}
                                accessibilityLabel={`登录 ${fullName}`}
                                disabled={busyId === profile.id}
                                onPress={() => {
                                  setExpandedMenuId(null);
                                  setLoginTarget({ id: profile.id, label: fullName });
                                }}
                              />
                            ) : null}
                            {profile.isCustomProfile && primaryKind !== "edit" ? (
                              <Button
                                theme={theme}
                                compact={false}
                                variant="ghost"
                                icon="Pencil"
                                label="编辑"
                                accessibilityLabel={`编辑 ${fullName}`}
                                disabled={busyId === profile.id}
                                onPress={() => {
                                  setExpandedMenuId(null);
                                  setEditTarget({ profile: effectiveProfile, displayName: fullName });
                                }}
                              />
                            ) : null}
                            {profile.enabled && primaryKind !== "pause" && primaryKind !== "resume" ? (
                              <Button
                                theme={theme}
                                compact={false}
                                variant="ghost"
                                label={paused ? "启用" : "停用"}
                                accessibilityLabel={paused ? `启用 ${fullName}` : `停用 ${fullName}`}
                                disabled={saving}
                                onPress={() => {
                                  setExpandedMenuId(null);
                                  void togglePaused(effectiveProfile, fullName);
                                }}
                              />
                            ) : null}
                            {profile.isCustomProfile ? (
                              <View style={{ marginLeft: "auto" }}>
                                <Button
                                  theme={theme}
                                  compact={false}
                                  variant="danger"
                                  icon="Trash2"
                                  label="移除"
                                  accessibilityLabel={`移除槽位 ${fullName}`}
                                  disabled={busyId === profile.id}
                                  onPress={() => {
                                    setExpandedMenuId(null);
                                    setConfirmDeleteId(profile.id);
                                  }}
                                />
                              </View>
                            ) : null}
                          </View>
                        ) : null}
                      </View>
                    ) : null}

                    {confirmDeleteId === profile.id ? (
                      <Notice
                        theme={theme}
                        tone="danger"
                        icon="TriangleAlert"
                        action={
                          <View style={{ flexDirection: "row", gap: 8 }}>
                            <Button
                              theme={theme}
                              compact={false}
                              label="取消"
                              onPress={() => setConfirmDeleteId(null)}
                            />
                            <Button
                              theme={theme}
                              compact={false}
                              variant="danger"
                              label="确认移除"
                              busy={busyId === profile.id}
                              onPress={() => void handleDeleteProfile(effectiveProfile, fullName)}
                            />
                          </View>
                        }
                      >
                        {`从本机 Paseo 配置中移除「${fullName}」？（本机隔离凭据目录会保留，稍后可重新挂载）`}
                      </Notice>
                    ) : null}
                  </View>
                );
              })
            )}
          </SettingsCard>

          {retainedDirs.length > 0 ? (
            <SettingsCard>
              <View
                style={{
                  paddingHorizontal: compact ? 14 : 16,
                  paddingTop: 11,
                  paddingBottom: 8,
                  gap: 2,
                }}
              >
                <Text style={{ color: colors.foreground, fontSize: type.sm, fontWeight: "600" }}>
                  可恢复的账号目录
                </Text>
                <Text style={{ color: colors.foregroundMuted, fontSize: type.caption }}>
                  已移除的账号仍保留在本机，可重新关联并沿用原凭据
                </Text>
              </View>
              {retainedDirs.map((dir) => (
                <View
                  key={`${dir.family}:${dir.slug}`}
                  style={{
                    flexDirection: compact ? "column" : "row",
                    alignItems: compact ? "stretch" : "center",
                    justifyContent: "space-between",
                    gap: 8,
                    paddingHorizontal: compact ? 14 : 16,
                    paddingVertical: 10,
                    borderTopWidth: 1,
                    borderTopColor: colors.border,
                  }}
                >
                  <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                    <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
                      <Badge theme={theme} label={familyDisplayLabel(dir.family)} tone="muted" />
                      <Text style={{ color: colors.foreground, fontSize: type.sm, fontWeight: "600" }}>
                        {dir.slug}
                      </Text>
                      <Badge
                        theme={theme}
                        label={
                          dir.detectedKind === "api_key"
                            ? "按量 API 凭据"
                            : dir.hasCredentials
                              ? "含已有凭据"
                              : "待登录"
                        }
                        tone={dir.hasCredentials ? "accent" : "muted"}
                      />
                    </View>
                    <Text
                      numberOfLines={1}
                      style={{ color: colors.foregroundMuted, fontSize: type.caption }}
                    >
                      {dir.redactedPath}
                    </Text>
                  </View>
                  <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
                    <Button
                      theme={theme}
                      compact={false}
                      variant="secondary"
                      icon="FolderSync"
                      label="重新挂载"
                      accessibilityLabel={`重新挂载 ${familyDisplayLabel(dir.family)} ${dir.slug}`}
                      onPress={() => setReattachTarget(dir)}
                    />
                  </View>
                </View>
              ))}
            </SettingsCard>
          ) : null}
        </View>
      </SettingsSection>

      {addOpen ? (
        <AddAccountModal
          theme={theme}
          compact={compact}
          disabledFamilies={disabledFamiliesSet}
          allowedFamilies={allowedFamilies}
          onClose={() => setAddOpen(false)}
          onChanged={syncAfterMutation}
          onStartLogin={(targetId, targetLabel) =>
            setLoginTarget({ id: targetId, label: targetLabel })
          }
        />
      ) : null}

      {editTarget ? (
        <EditAccountModal
          theme={theme}
          compact={compact}
          profile={editTarget.profile}
          displayName={editTarget.displayName}
          onClose={() => setEditTarget(null)}
          onChanged={syncAfterMutation}
        />
      ) : null}

      {reattachTarget && retainedDirs.some(dir => dir.suggestedId === reattachTarget.suggestedId) ? (
        <ReattachAccountModal
          theme={theme}
          compact={compact}
          dir={reattachTarget}
          onClose={() => setReattachTarget(null)}
          onChanged={syncAfterMutation}
        />
      ) : null}

      {loginTarget ? (
        <AccountLoginModal
          theme={theme}
          compact={compact}
          providerId={loginTarget.id}
          displayLabel={loginTarget.label}
          onClose={() => setLoginTarget(null)}
          onLoggedIn={(settled?: AccountLoginSessionView) =>
            syncAfterMutation({
              instanceId: settled?.instanceId,
              stateEpoch: settled?.stateEpoch,
            })
          }
          onManualRefresh={() => onRefresh({ forceUsage: true })}
          onFallbackClose={() => onRefresh({ forceUsage: true })}
        />
      ) : null}
    </>
  );
}
