import { useRpc } from "@getpaseo/plugin/client";
import {
  Icon,
  Modal,
  ProviderIcon,
  SettingsCard,
  SettingsSection,
  copyText,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  defaultIsolatedAccountRelativePath,
  isCodexFamily,
  resolveEffectiveBillingMode,
  type ProviderCooldownEntry,
  type ProviderRuntimeMeta,
} from "../shared/provider-family";
import {
  clearCooldownRpc,
  manageProviderProfileRpc,
  type RouterPreviewOutput,
} from "../shared/rpc";
import type { SmartRouterConfig } from "../shared/settings";
import { isProtectedPaidCreditsReport } from "../shared/usage-types";
import { AccountLoginModal } from "./account-login-modal";
import { formatCooldownRemaining, providerLabel } from "./format";
import { Badge, Button, Field, IconButton, Notice, Segmented, TextField } from "./primitives";
import { typeScale, type Theme } from "./theme";

type Commit = (next: SmartRouterConfig, success?: string) => Promise<boolean>;

type BaseFamilyChoice = "codex" | "claude" | "better-paseo-antigravity";
type SlotKindChoice = "subscription_isolated" | "api_key";

const FAMILY_OPTIONS: readonly { value: BaseFamilyChoice; label: string }[] = [
  { value: "codex", label: "Codex" },
  { value: "claude", label: "Claude" },
  { value: "better-paseo-antigravity", label: "Antigravity" },
];

const KIND_OPTIONS: readonly { value: SlotKindChoice; label: string }[] = [
  { value: "subscription_isolated", label: "隔离订阅账号" },
  { value: "api_key", label: "按量 API Key" },
];

function defaultIdPrefix(family: BaseFamilyChoice, kind: SlotKindChoice): string {
  if (family === "better-paseo-antigravity") return "better-paseo-antigravity-";
  return kind === "api_key" ? `${family}-api` : `${family}-`;
}

function AddAccountModal({
  theme,
  compact,
  onClose,
  onChanged,
  onStartLogin,
}: {
  theme: Theme;
  compact: boolean;
  onClose(): void;
  onChanged(): void;
  onStartLogin(providerId: string, label: string): void;
}) {
  const { colors } = theme;
  const type = typeScale(theme);
  const toast = useToast();
  const manageProfile = useRpc(manageProviderProfileRpc);

  const [family, setFamily] = useState<BaseFamilyChoice>("codex");
  const [kind, setKind] = useState<SlotKindChoice>("subscription_isolated");
  const [id, setId] = useState("codex-work");
  const [label, setLabel] = useState("Codex · work");
  const [isolatedHomePath, setIsolatedHomePath] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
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
    id.trim() || (family === "better-paseo-antigravity" ? "better-paseo-antigravity-work" : `${family}-work`),
  );

  const clearSensitiveFields = () => {
    setApiKey("");
    setBaseUrl("");
    setIsolatedHomePath("");
  };

  const handleFamilyChange = (next: BaseFamilyChoice) => {
    if (submitting) return;
    setFamily(next);
    const nextKind: SlotKindChoice =
      next === "better-paseo-antigravity" ? "subscription_isolated" : kind;
    setKind(nextKind);
    setId(
      next === "better-paseo-antigravity"
        ? "better-paseo-antigravity-work"
        : nextKind === "api_key"
          ? `${next}-api`
          : `${next}-work`,
    );
    setLabel(
      next === "better-paseo-antigravity"
        ? "Antigravity · work"
        : next === "claude"
          ? nextKind === "api_key"
            ? "Claude · API"
            : "Claude · work"
          : nextKind === "api_key"
            ? "Codex · API"
            : "Codex · work",
    );
    // Always wipe sensitive & hidden form state when switching provider family.
    clearSensitiveFields();
    setError(null);
  };

  const handleKindChange = (next: SlotKindChoice) => {
    if (submitting) return;
    setKind(next);
    setId(defaultIdPrefix(family, next) + (next === "api_key" ? "" : "work"));
    setLabel(
      family === "claude"
        ? next === "api_key"
          ? "Claude · API"
          : "Claude · work"
        : next === "api_key"
          ? "Codex · API"
          : "Codex · work",
    );
    // Wipe credential & hidden path fields when switching between subscription and API modes.
    clearSensitiveFields();
    setError(null);
  };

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
      onChanged();
      if (res.loginHint) {
        setCreatedResult({
          id: trimmedId,
          label: trimmedLabel,
          message: res.message,
          loginHint: res.loginHint,
        });
      } else {
        toast.show(res.message, { variant: "success" });
        onClose();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存失败，请检查参数后重试。");
    } finally {
      setSubmitting(false);
    }
  };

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
                最后一步：完成一次账号授权登录
              </Text>
              <Text style={{ color: colors.foregroundMuted, fontSize: type.caption + 0.5, lineHeight: 18 }}>
                可直接点「立即在插件内登录」（跨机与手机均免终端），或复制下方命令在终端手动登录；未登录前智能路由会自动跳过该槽位。
              </Text>
              {createdResult.loginHint ? (
                <View
                  style={{
                    padding: 10,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: colors.border,
                    backgroundColor: colors.surface1,
                  }}
                >
                  <Text
                    selectable
                    style={{
                      color: colors.foreground,
                      fontSize: type.caption + 0.5,
                      fontWeight: "500",
                    }}
                  >
                    {createdResult.loginHint}
                  </Text>
                </View>
              ) : null}
            </View>
            <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: 8 }}>
              {createdResult.loginHint ? (
                <Button
                  theme={theme}
                  compact={compact}
                  icon="Copy"
                  label="复制命令"
                  onPress={() => {
                    void copyText(createdResult.loginHint!)
                      .then(() => toast.show("已复制登录命令", { variant: "success" }))
                      .catch(() => toast.error("复制失败，请长按手动复制"));
                  }}
                />
              ) : null}
              <Button
                theme={theme}
                compact={compact}
                variant="ghost"
                label="稍后登录"
                onPress={onClose}
              />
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
            </View>
          </View>
        ) : (
          <View style={{ gap: 14 }}>
            <Field theme={theme} label="底层引擎">
              <Segmented
                theme={theme}
                compact={compact}
                value={family}
                options={FAMILY_OPTIONS}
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

            <Field
              theme={theme}
              label="槽位 ID"
              hint={
                family === "better-paseo-antigravity"
                  ? "必须以 better-paseo-antigravity- 开头，保存后需重载 Antigravity 插件生效"
                  : "写入 Paseo 原生 extends 槽位，之后可在各路由的候选列表里直接选择"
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
                placeholder={
                  family === "better-paseo-antigravity"
                    ? "例如 better-paseo-antigravity-work"
                    : effectiveKind === "api_key"
                      ? `例如 ${family}-api`
                      : `例如 ${family}-work`
                }
              />
            </Field>

            <Field theme={theme} label="显示名称">
              <TextField
                theme={theme}
                compact={compact}
                editable={!submitting}
                accessibilityLabel="槽位显示名称"
                value={label}
                onChangeText={setLabel}
                placeholder={
                  family === "better-paseo-antigravity"
                    ? "例如 Antigravity · work"
                    : family === "claude"
                      ? effectiveKind === "api_key"
                        ? "例如 Claude · API"
                        : "例如 Claude · work"
                      : effectiveKind === "api_key"
                        ? "例如 Codex · API"
                        : "例如 Codex · work"
                }
              />
            </Field>

            {effectiveKind === "subscription_isolated" ? (
              <Field
                theme={theme}
                label="隔离凭据目录（可选）"
                hint={`留空则自动创建 ${defaultIsolatedPreview}（跨工具统一隔离目录，不散落主目录；必须位于用户主目录下且为空目录）`}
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
                  hint="仅写入本机私有隔离目录 (0600 auth.json/settings.json)，绝不写入 Paseo config.json、插件设置或 JSON 备份"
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
                  按量 API 默认严格受控：不会在订阅耗尽或会话自动切模时自动扣费，仅在策略显式开启「改用兜底层」或草稿箱手动指定时生效。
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

export function AccountsSection({
  theme,
  compact,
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
  const clearCooldown = useRpc(clearCooldownRpc);
  const manageProfile = useRpc(manageProviderProfileRpc);

  const [addOpen, setAddOpen] = useState(false);
  const [loginTarget, setLoginTarget] = useState<{ id: string; label: string } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const profiles = useMemo<ProviderRuntimeMeta[]>(() => {
    const raw = data?.providerProfiles ?? [];
    if (raw.length > 0) {
      return raw.slice().sort((a, b) => {
        if (a.isCustomProfile !== b.isCustomProfile) return a.isCustomProfile ? 1 : -1;
        return a.id.localeCompare(b.id);
      });
    }
    return (data?.providers ?? []).map((p) => ({
      id: p.id,
      label: p.label,
      extendsProvider: null,
      baseFamily: "other",
      enabled: !p.disabled,
      isCustomProfile: false,
      billingMode: "subscription",
      hasApiKeyEnv: false,
      baseUrlHost: null,
      isolatedHomePath: null,
      authStatus: p.available ? "authenticated" : "unknown",
      accountLabel: null,
    }));
  }, [data?.providerProfiles, data?.providers]);

  const cooldownMap = useMemo(() => {
    const map = new Map<string, ProviderCooldownEntry>();
    for (const c of data?.cooldowns ?? []) {
      map.set(c.provider, c);
    }
    return map;
  }, [data?.cooldowns]);

  const togglePaused = async (profile: ProviderRuntimeMeta) => {
    const currentCtrl = values.providerControls[profile.id];
    const nextPaused = !(currentCtrl?.paused === true);
    const nextControls = { ...values.providerControls };
    if (!nextPaused && (!currentCtrl?.billingMode || currentCtrl.billingMode === "auto") && !currentCtrl?.note) {
      delete nextControls[profile.id];
    } else {
      nextControls[profile.id] = {
        paused: nextPaused,
        billingMode: currentCtrl?.billingMode ?? "auto",
        note: currentCtrl?.note ?? "",
      };
    }
    await commit(
      { ...values, providerControls: nextControls },
      nextPaused ? `已临时停用「${profile.label}」` : `已恢复「${profile.label}」参与路由`,
    );
  };

  const handleClearCooldown = async (providerId: string) => {
    setBusyId(providerId);
    try {
      await clearCooldown({ provider: providerId });
      toast.show(`已解除 ${providerId} 冷却`, { variant: "success" });
      onRefresh();
    } catch {
      toast.error("解除冷却失败");
    } finally {
      setBusyId(null);
    }
  };

  const handleDeleteProfile = async (profile: ProviderRuntimeMeta) => {
    setBusyId(profile.id);
    try {
      const res = await manageProfile({ action: "delete", id: profile.id });
      toast.show(res.message, { variant: "success" });
      setConfirmDeleteId(null);
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "删除槽位失败");
    } finally {
      setBusyId(null);
    }
  };

  return (
    <>
      <SettingsSection
        title="账号与 API 槽位"
        trailing={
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
              添加槽位
            </Text>
          </Pressable>
        }
      >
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
                      <Button theme={theme} compact={compact} label="重试读取" onPress={onRefresh} />
                    </View>
                  }
                >
                  {`读取本机槽位失败：${previewError}`}
                </Notice>
              ) : previewPending ? (
                <Text style={{ color: colors.foregroundMuted, fontSize: type.sm }}>
                  正在读取本机引擎槽位…
                </Text>
              ) : (
                <Text style={{ color: colors.foregroundMuted, fontSize: type.sm }}>
                  未发现已注册的本机引擎槽位，可点右上角「添加槽位」新增隔离账号或 API。
                </Text>
              )}
            </View>
          ) : (
            profiles.map((profile, idx) => {
              const ctrl = values.providerControls[profile.id];
              const paused = ctrl?.paused === true;
              const report = data?.usage.find((r) => r.sourceId === profile.id);
              const billing = resolveEffectiveBillingMode({
                providerId: profile.id,
                controlBillingMode: ctrl?.billingMode,
                meta: profile,
                reportBillingHint: report?.billingHint ?? null,
              });
              const cooldown = cooldownMap.get(profile.id);
              const protectedFree =
                values.policy.excludeFreePlans &&
                isCodexFamily(profile.id, data?.providerProfiles) &&
                !profile.hasApiKeyEnv &&
                Boolean(report && isProtectedPaidCreditsReport(report));
              const displayLabel = providerLabel(data?.providers, profile.id) || profile.label;
              const canInPluginLogin =
                profile.enabled &&
                profile.isCustomProfile &&
                billing !== "metered" &&
                !profile.hasApiKeyEnv &&
                Boolean(profile.isolatedHomePath) &&
                (profile.baseFamily === "codex" ||
                  profile.baseFamily === "claude" ||
                  profile.baseFamily === "better-paseo-antigravity");

              const detailParts: string[] = [];
              if (profile.accountLabel) detailParts.push(profile.accountLabel);
              if (report?.planLabel) detailParts.push(report.planLabel);
              if (profile.extendsProvider) detailParts.push(`extends ${profile.extendsProvider}`);
              if (profile.baseUrlHost) detailParts.push(profile.baseUrlHost);
              if (cooldown) {
                detailParts.push(
                  `冷却 ${formatCooldownRemaining(cooldown.untilIso, nowMs)}${cooldown.reason ? ` · ${cooldown.reason}` : ""}`,
                );
              }
              const subtitle = detailParts.join(" · ") || profile.id;

              return (
                <View
                  key={profile.id}
                  style={{
                    paddingHorizontal: compact ? 14 : 16,
                    paddingVertical: 11,
                    gap: 6,
                    borderTopWidth: idx === 0 ? 0 : 1,
                    borderTopColor: colors.border,
                    opacity: !profile.enabled || paused ? 0.72 : 1,
                  }}
                >
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 10,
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
                        <Text
                          numberOfLines={1}
                          style={{
                            color: colors.foreground,
                            fontSize: type.sm,
                            fontWeight: "600",
                            flexShrink: 1,
                          }}
                        >
                          {displayLabel}
                        </Text>
                        {billing === "metered" ? (
                          <Badge theme={theme} label="按量 API" tone="warning" />
                        ) : null}
                        {!profile.enabled ? (
                          <Badge theme={theme} label="本机禁用" tone="muted" />
                        ) : paused ? (
                          <Badge theme={theme} label="已临时停用" tone="muted" />
                        ) : cooldown ? (
                          <Badge theme={theme} label="冷却中" tone="warning" />
                        ) : profile.authStatus === "unauthenticated" ? (
                          <Badge theme={theme} label="未登录" tone="warning" />
                        ) : protectedFree ? (
                          <Badge theme={theme} label="免费保护" tone="warning" />
                        ) : null}
                      </View>
                      <Text
                        numberOfLines={1}
                        style={{ color: colors.foregroundMuted, fontSize: type.caption }}
                      >
                        {subtitle}
                      </Text>
                    </View>

                    <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                      {canInPluginLogin ? (
                        <Button
                          theme={theme}
                          compact={false}
                          variant={profile.authStatus === "authenticated" ? "ghost" : "primary"}
                          label={profile.authStatus === "authenticated" ? "重登" : "登录"}
                          accessibilityLabel={`在插件内登录 ${displayLabel}`}
                          disabled={busyId === profile.id}
                          onPress={() => setLoginTarget({ id: profile.id, label: displayLabel })}
                        />
                      ) : null}
                      {cooldown ? (
                        <Button
                          theme={theme}
                          compact={false}
                          variant="ghost"
                          label="解除冷却"
                          accessibilityLabel={`解除 ${displayLabel} 冷却`}
                          busy={busyId === profile.id}
                          onPress={() => void handleClearCooldown(profile.id)}
                        />
                      ) : null}
                      {profile.enabled ? (
                        <Button
                          theme={theme}
                          compact={false}
                          variant={paused ? "secondary" : "ghost"}
                          label={paused ? "恢复" : "停用"}
                          accessibilityLabel={paused ? `恢复 ${displayLabel} 参与路由` : `临时停用 ${displayLabel}`}
                          disabled={saving}
                          onPress={() => void togglePaused(profile)}
                        />
                      ) : null}
                      {profile.isCustomProfile ? (
                        <IconButton
                          theme={theme}
                          compact={compact}
                          icon="Trash2"
                          label={`移除槽位 ${displayLabel}`}
                          tone="danger"
                          disabled={busyId === profile.id}
                          onPress={() =>
                            setConfirmDeleteId((cur) => (cur === profile.id ? null : profile.id))
                          }
                        />
                      ) : null}
                    </View>
                  </View>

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
                            onPress={() => void handleDeleteProfile(profile)}
                          />
                        </View>
                      }
                    >
                      {`从本机 Paseo 配置中移除「${displayLabel}」？（已保存的隔离凭据目录不会删除）`}
                    </Notice>
                  ) : null}
                </View>
              );
            })
          )}
        </SettingsCard>
      </SettingsSection>

      {addOpen ? (
        <AddAccountModal
          theme={theme}
          compact={compact}
          onClose={() => setAddOpen(false)}
          onChanged={onRefresh}
          onStartLogin={(targetId, targetLabel) =>
            setLoginTarget({ id: targetId, label: targetLabel })
          }
        />
      ) : null}

      {loginTarget ? (
        <AccountLoginModal
          theme={theme}
          compact={compact}
          providerId={loginTarget.id}
          displayLabel={loginTarget.label}
          onClose={() => setLoginTarget(null)}
          onLoggedIn={() => onRefresh({ forceUsage: false })}
          onFallbackClose={() => onRefresh({ forceUsage: true })}
        />
      ) : null}
    </>
  );
}
