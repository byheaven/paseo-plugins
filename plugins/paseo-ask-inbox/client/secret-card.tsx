import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginChatFooterItemProps } from "@getpaseo/plugin/client";
import { Icon, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  SECRET_FIELD_NAME_RE,
  type ActiveSudoLeaseSummary,
  type BwsSecretMetadata,
  type PendingSecretRequest,
  type SecretBwsFieldBinding,
  type SettledSecretReceipt,
} from "../shared/secret-request";
import { sealSecretJson, type SealingTicket } from "../shared/secret-seal";
import type { SecretRequestInboxItem } from "../shared/types";
import {
  actOnSecretRequestOnHost,
  listHostBwsSecrets,
  requestProactiveSecretTicketOnHost,
  revokeSudoLeaseOnHost,
  submitProactiveSecretOnHost,
} from "./rpc-bridge";
import {
  closeProactiveSecretComposer,
  useAgentSecretState,
  type ProactiveSecretComposerState,
} from "./secret-runtime-store";
import { accentTextColor, typeScale } from "./theme";

const RECENT_RECEIPT_WINDOW_MS = 90_000;

function formatRemainingCountdown(expiresAtMs: number, nowMs: number): string {
  const remainingSec = Math.max(0, Math.floor((expiresAtMs - nowMs) / 1000));
  const mins = Math.floor(remainingSec / 60);
  const secs = remainingSec % 60;
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

function withAlpha(color: string, fallback: string, alphaHex: string): string {
  const trimmed = color.trim();
  if (/^#[0-9a-f]{6}$/i.test(trimmed)) {
    return `${trimmed}${alphaHex}`;
  }
  return fallback;
}

function cardSurfacePalette(theme: PluginTheme) {
  const colors = theme.colors;
  const accentText = accentTextColor(theme);
  return {
    accentText,
    dangerTint: withAlpha(colors.statusDanger, "rgba(220, 68, 68, 0.22)", "38"),
    dangerBorder: withAlpha(colors.statusDanger, "rgba(220, 68, 68, 0.65)", "a6"),
    warningTint: withAlpha(colors.statusWarning, "rgba(234, 179, 8, 0.14)", "24"),
    warningBorder: withAlpha(colors.statusWarning, "rgba(234, 179, 8, 0.45)", "73"),
    accentTint: withAlpha(colors.accent, "rgba(46, 115, 80, 0.16)", "26"),
    accentBorder: withAlpha(colors.accent, "rgba(46, 115, 80, 0.48)", "78"),
  };
}

function HostPill({
  label,
  theme,
  compact,
}: {
  readonly label: string;
  readonly theme: PluginTheme;
  readonly compact: boolean;
}) {
  const type = typeScale(theme, compact);
  return (
    <View
      style={{
        paddingHorizontal: 8,
        paddingVertical: 3,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
        maxWidth: compact ? 180 : 260,
      }}
    >
      <Text
        numberOfLines={1}
        style={{
          color: theme.colors.foregroundMuted,
          fontSize: type.badge,
          fontWeight: "600",
        }}
      >
        {label}
      </Text>
    </View>
  );
}

function BalancedActionRow({
  primaryLabel,
  primaryDisabled,
  busy,
  compact,
  theme,
  onDecline,
  onPrimary,
  testIDPrefix,
}: {
  readonly primaryLabel: string;
  readonly primaryDisabled?: boolean;
  readonly busy: boolean;
  readonly compact: boolean;
  readonly theme: PluginTheme;
  readonly onDecline: () => void;
  readonly onPrimary: () => void;
  readonly testIDPrefix: string;
}) {
  const colors = theme.colors;
  const type = typeScale(theme, compact);
  const palette = cardSurfacePalette(theme);
  const buttonHeight = compact ? 44 : 40;

  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: compact ? "space-between" : "flex-end",
        gap: 10,
      }}
    >
      <Pressable
        testID={`${testIDPrefix}-decline`}
        accessibilityRole="button"
        accessibilityLabel="拒绝"
        disabled={busy}
        onPress={onDecline}
        style={({ pressed }) => ({
          flex: compact ? 1 : 0,
          minWidth: compact ? 0 : 164,
          minHeight: buttonHeight,
          paddingHorizontal: 16,
          borderRadius: 9,
          borderWidth: 1.5,
          borderColor: palette.dangerBorder,
          backgroundColor: palette.dangerTint,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: 6,
          opacity: busy ? 0.5 : pressed ? 0.82 : 1,
        })}
      >
        <Icon name="X" size={15} color={colors.statusDanger} />
        <Text
          numberOfLines={1}
          style={{
            color: colors.statusDanger,
            fontSize: type.sm,
            fontWeight: "700",
          }}
        >
          拒绝
        </Text>
      </Pressable>

      <Pressable
        testID={`${testIDPrefix}-primary`}
        accessibilityRole="button"
        accessibilityLabel={primaryLabel}
        disabled={busy || primaryDisabled}
        onPress={onPrimary}
        style={({ pressed }) => ({
          flex: compact ? 1 : 0,
          minWidth: compact ? 0 : 164,
          minHeight: buttonHeight,
          paddingHorizontal: 16,
          borderRadius: 9,
          borderWidth: 1.5,
          borderColor: colors.accent,
          backgroundColor: colors.accent,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: 6,
          opacity: busy || primaryDisabled ? 0.5 : pressed ? 0.85 : 1,
        })}
      >
        <Text
          numberOfLines={1}
          style={{
            color: colors.accentForeground,
            fontSize: type.sm,
            fontWeight: "700",
          }}
        >
          {busy ? "处理中…" : primaryLabel}
        </Text>
      </Pressable>
    </View>
  );
}

function MaskedSecretInput({
  value,
  onChangeText,
  placeholder,
  disabled,
  theme,
  compact,
  testID,
  onSubmitEditing,
}: {
  readonly value: string;
  readonly onChangeText: (next: string) => void;
  readonly placeholder: string;
  readonly disabled: boolean;
  readonly theme: PluginTheme;
  readonly compact: boolean;
  readonly testID?: string;
  readonly onSubmitEditing?: () => void;
}) {
  const [revealed, setRevealed] = useState(false);
  const colors = theme.colors;
  const type = typeScale(theme, compact);
  const controlHeight = compact ? 44 : 38;

  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        borderWidth: 1,
        borderColor: colors.border,
        borderRadius: 9,
        backgroundColor: colors.surface0,
        minHeight: controlHeight,
        paddingLeft: 12,
        paddingRight: 4,
      }}
    >
      <TextInput
        testID={testID}
        value={value}
        onChangeText={onChangeText}
        placeholder={placeholder}
        placeholderTextColor={colors.foregroundMuted}
        secureTextEntry={!revealed}
        autoCapitalize="none"
        autoCorrect={false}
        textContentType="password"
        autoComplete="off"
        editable={!disabled}
        onSubmitEditing={onSubmitEditing}
        style={{
          flex: 1,
          minHeight: controlHeight - 2,
          color: colors.foreground,
          fontSize: type.base,
          paddingVertical: 6,
        }}
      />
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={revealed ? "隐藏输入" : "显示输入"}
        disabled={disabled}
        onPress={() => setRevealed((prev) => !prev)}
        style={({ pressed }) => ({
          minWidth: compact ? 40 : 34,
          minHeight: compact ? 40 : 34,
          borderRadius: 7,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: pressed ? colors.surface2 : "transparent",
        })}
      >
        <Icon
          name={revealed ? "EyeOff" : "Eye"}
          size={16}
          color={colors.foregroundMuted}
        />
      </Pressable>
    </View>
  );
}

function SudoSecretCard({
  request,
  theme,
  compact,
  offline,
  onSettled,
}: {
  readonly request: Extract<PendingSecretRequest, { kind: "sudo" }>;
  readonly theme: PluginTheme;
  readonly compact: boolean;
  readonly offline?: boolean;
  readonly onSettled?: () => void;
}) {
  const colors = theme.colors;
  const type = typeScale(theme, compact);
  const palette = cardSurfacePalette(theme);
  const toast = useToast();
  const [manualMode, setManualMode] = useState(
    !request.keychainAvailable || request.keychainFailed,
  );
  const [password, setPassword] = useState("");
  const [saveToKeychain, setSaveToKeychain] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    setManualMode(!request.keychainAvailable || request.keychainFailed);
    setPassword("");
    setSaveToKeychain(false);
    setErrorText(null);
  }, [request.requestId, request.keychainAvailable, request.keychainFailed]);

  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, []);

  const canUseKeychain = request.keychainAvailable && !request.keychainFailed && !manualMode;

  const handleDecline = async () => {
    if (busy || offline) return;
    setBusy(true);
    setErrorText(null);
    try {
      await actOnSecretRequestOnHost(request.serverId, {
        action: "decline",
        agentId: request.agentId,
        requestId: request.requestId,
      });
      setPassword("");
      onSettled?.();
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : "拒绝失败，请重试");
    } finally {
      setBusy(false);
    }
  };

  const handlePrimary = async () => {
    if (busy || offline) return;
    setErrorText(null);
    if (canUseKeychain) {
      setBusy(true);
      try {
        const res = await actOnSecretRequestOnHost(request.serverId, {
          action: "approve-sudo-keychain",
          agentId: request.agentId,
          requestId: request.requestId,
        });
        if (res.status === "stale") {
          toast.show("该 sudo 请求已结束", { variant: "info" });
        }
        onSettled?.();
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Keychain 授权失败，请改用手动输入";
        setErrorText(msg);
        setManualMode(true);
      } finally {
        setBusy(false);
      }
      return;
    }

    if (!password) {
      setErrorText("请输入管理员密码");
      return;
    }
    setBusy(true);
    const plain = password;
    try {
      const sealed = sealSecretJson(request.ticket, { password: plain });
      const res = await actOnSecretRequestOnHost(request.serverId, {
        action: "submit-sudo-manual",
        agentId: request.agentId,
        requestId: request.requestId,
        sealed,
        saveToKeychain: request.canSaveToKeychain ? saveToKeychain : false,
      });
      setPassword("");
      if (res.warning) {
        toast.show(res.warning, { variant: "info" });
      } else if (res.keychainSaved) {
        toast.show(`已保存到 ${request.hostLabel} 本机 Keychain`, { variant: "success" });
      }
      onSettled?.();
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : "提交失败，请重试");
    } finally {
      setBusy(false);
    }
  };

  return (
    <View
      testID={`secret-card-sudo-${request.requestId}`}
      style={{
        borderWidth: 1,
        borderColor: palette.warningBorder,
        borderRadius: 12,
        backgroundColor: colors.surface1,
        padding: compact ? 12 : 14,
        gap: 10,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 7, flex: 1, minWidth: 0 }}>
          <View
            style={{
              width: 26,
              height: 26,
              borderRadius: 7,
              backgroundColor: palette.warningTint,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Icon name="ShieldAlert" size={15} color={colors.statusWarning} />
          </View>
          <Text
            numberOfLines={1}
            style={{
              color: colors.foreground,
              fontSize: type.base,
              fontWeight: "600",
              flexShrink: 1,
            }}
          >
            sudo 权限确认
          </Text>
          <Text
            style={{
              color: colors.foregroundMuted,
              fontSize: type.badge,
              fontVariant: ["tabular-nums"],
            }}
          >
            {formatRemainingCountdown(request.expiresAtMs, nowMs)}
          </Text>
        </View>
        <HostPill label={request.hostLabel} theme={theme} compact={compact} />
      </View>

      <View
        style={{
          paddingHorizontal: 10,
          paddingVertical: 8,
          borderRadius: 8,
          backgroundColor: colors.surface0,
          borderWidth: 1,
          borderColor: colors.border,
          gap: 3,
        }}
      >
        <Text
          selectable
          style={{
            color: colors.foreground,
            fontSize: type.code,
            fontFamily: "monospace",
            lineHeight: type.lineHeight(type.code, 1.4),
          }}
        >
          {`sudo ${request.commandDisplay}`}
        </Text>
        {request.cwd ? (
          <Text
            numberOfLines={1}
            style={{
              color: colors.foregroundMuted,
              fontSize: type.badge,
            }}
          >
            {request.cwd}
          </Text>
        ) : null}
      </View>

      {request.keychainFailed ? (
        <Text style={{ color: colors.statusDanger, fontSize: type.caption, fontWeight: "500" }}>
          本机 Keychain 密码未通过，请手动输入
        </Text>
      ) : null}

      {canUseKeychain ? (
        <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
          <Pressable
            accessibilityRole="button"
            disabled={busy || offline}
            onPress={() => setManualMode(true)}
            style={({ pressed }) => ({
              minHeight: compact ? 40 : 28,
              paddingHorizontal: 8,
              borderRadius: 6,
              justifyContent: "center",
              backgroundColor: pressed ? colors.surface2 : "transparent",
            })}
          >
            <Text style={{ color: colors.foregroundMuted, fontSize: type.caption, fontWeight: "500" }}>
              改用手动输入
            </Text>
          </Pressable>
        </View>
      ) : (
        <View style={{ gap: 8 }}>
          <MaskedSecretInput
            testID={`secret-sudo-input-${request.requestId}`}
            value={password}
            onChangeText={setPassword}
            placeholder="输入管理员密码"
            disabled={busy || Boolean(offline)}
            theme={theme}
            compact={compact}
            onSubmitEditing={() => void handlePrimary()}
          />
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              flexWrap: "wrap",
            }}
          >
            {request.canSaveToKeychain ? (
              <Pressable
                testID={`secret-sudo-save-keychain-${request.requestId}`}
                accessibilityRole="checkbox"
                accessibilityState={{ checked: saveToKeychain }}
                disabled={busy || offline}
                onPress={() => setSaveToKeychain((prev) => !prev)}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 8,
                  minHeight: compact ? 40 : 30,
                  paddingVertical: 4,
                }}
              >
                <View
                  style={{
                    width: 18,
                    height: 18,
                    borderRadius: 4,
                    borderWidth: 1.5,
                    borderColor: saveToKeychain ? colors.accent : colors.border,
                    backgroundColor: saveToKeychain ? colors.accent : colors.surface0,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  {saveToKeychain ? (
                    <Icon name="Check" size={12} color={colors.accentForeground} />
                  ) : null}
                </View>
                <Text style={{ color: colors.foregroundMuted, fontSize: type.caption }}>
                  记住到本机 Keychain（下次一键授权）
                </Text>
              </Pressable>
            ) : (
              <View />
            )}

            {request.keychainAvailable && !request.keychainFailed ? (
              <Pressable
                accessibilityRole="button"
                disabled={busy || offline}
                onPress={() => {
                  setPassword("");
                  setManualMode(false);
                }}
                style={({ pressed }) => ({
                  minHeight: compact ? 40 : 28,
                  paddingHorizontal: 8,
                  borderRadius: 6,
                  justifyContent: "center",
                  backgroundColor: pressed ? colors.surface2 : "transparent",
                })}
              >
                <Text style={{ color: palette.accentText, fontSize: type.caption, fontWeight: "600" }}>
                  使用本机 Keychain
                </Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      )}

      {errorText ? (
        <Text style={{ color: colors.statusDanger, fontSize: type.caption }}>
          {errorText}
        </Text>
      ) : null}

      <BalancedActionRow
        primaryLabel={canUseKeychain ? "批准（本机 Keychain）" : "确认并执行"}
        primaryDisabled={Boolean(offline) || (!canUseKeychain && password.length === 0)}
        busy={busy}
        compact={compact}
        theme={theme}
        onDecline={() => void handleDecline()}
        onPrimary={() => void handlePrimary()}
        testIDPrefix={`secret-sudo-${request.requestId}`}
      />
    </View>
  );
}

function InlineBwsPicker({
  serverId,
  theme,
  compact,
  onSelect,
  onCancel,
}: {
  readonly serverId: string;
  readonly theme: PluginTheme;
  readonly compact: boolean;
  readonly onSelect: (item: BwsSecretMetadata) => void;
  readonly onCancel: () => void;
}) {
  const colors = theme.colors;
  const type = typeScale(theme, compact);
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [items, setItems] = useState<BwsSecretMetadata[]>([]);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(
    async (refresh = false) => {
      setLoading(true);
      setError(null);
      try {
        const res = await listHostBwsSecrets(serverId, refresh);
        if (!res.available) {
          setItems([]);
          setError(res.error || "本机未检测到可用的 Bitwarden Secrets (bws)");
        } else {
          setItems(res.items);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : "读取 Bitwarden 列表失败");
      } finally {
        setLoading(false);
      }
    },
    [serverId],
  );

  useEffect(() => {
    void load(false);
  }, [load]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      (item) =>
        item.key.toLowerCase().includes(q) ||
        (item.projectName ?? "").toLowerCase().includes(q),
    );
  }, [items, query]);

  return (
    <View
      style={{
        borderWidth: 1,
        borderColor: colors.border,
        borderRadius: 9,
        backgroundColor: colors.surface0,
        padding: 10,
        gap: 8,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <View
          style={{
            flex: 1,
            flexDirection: "row",
            alignItems: "center",
            borderWidth: 1,
            borderColor: colors.border,
            borderRadius: 7,
            backgroundColor: colors.surface1,
            paddingHorizontal: 8,
            minHeight: compact ? 40 : 34,
            gap: 6,
          }}
        >
          <Icon name="Search" size={14} color={colors.foregroundMuted} />
          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder="搜索密钥名或项目"
            placeholderTextColor={colors.foregroundMuted}
            autoCapitalize="none"
            autoCorrect={false}
            style={{
              flex: 1,
              color: colors.foreground,
              fontSize: type.sm,
              paddingVertical: 4,
            }}
          />
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="刷新 Bitwarden 列表"
          onPress={() => void load(true)}
          style={({ pressed }) => ({
            minWidth: compact ? 40 : 32,
            minHeight: compact ? 40 : 32,
            borderRadius: 7,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: pressed ? colors.surface2 : "transparent",
          })}
        >
          <Icon name="RefreshCw" size={14} color={colors.foregroundMuted} />
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="关闭 Bitwarden 选择"
          onPress={onCancel}
          style={({ pressed }) => ({
            minWidth: compact ? 40 : 32,
            minHeight: compact ? 40 : 32,
            borderRadius: 7,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: pressed ? colors.surface2 : "transparent",
          })}
        >
          <Icon name="X" size={14} color={colors.foregroundMuted} />
        </Pressable>
      </View>

      {loading ? (
        <Text style={{ color: colors.foregroundMuted, fontSize: type.caption, paddingVertical: 6 }}>
          读取 Bitwarden 密钥目录中…
        </Text>
      ) : error ? (
        <Text style={{ color: colors.statusDanger, fontSize: type.caption, paddingVertical: 4 }}>
          {error}
        </Text>
      ) : filtered.length === 0 ? (
        <Text style={{ color: colors.foregroundMuted, fontSize: type.caption, paddingVertical: 6 }}>
          没有匹配的密钥条目
        </Text>
      ) : (
        <ScrollView style={{ maxHeight: 196 }} contentContainerStyle={{ gap: 4 }}>
          {filtered.map((item) => (
            <Pressable
              key={item.id}
              accessibilityRole="button"
              onPress={() => onSelect(item)}
              style={({ pressed }) => ({
                minHeight: compact ? 42 : 34,
                paddingHorizontal: 10,
                paddingVertical: 6,
                borderRadius: 7,
                backgroundColor: pressed ? colors.surface2 : colors.surface1,
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
              })}
            >
              <Text
                numberOfLines={1}
                style={{
                  flex: 1,
                  color: colors.foreground,
                  fontSize: type.sm,
                  fontWeight: "600",
                }}
              >
                {item.key}
              </Text>
              {item.projectName ? (
                <Text
                  numberOfLines={1}
                  style={{
                    color: colors.foregroundMuted,
                    fontSize: type.badge,
                    maxWidth: 130,
                  }}
                >
                  {item.projectName}
                </Text>
              ) : null}
            </Pressable>
          ))}
        </ScrollView>
      )}
    </View>
  );
}

function OneShotSecretCard({
  request,
  bwsAvailable,
  theme,
  compact,
  offline,
  onSettled,
}: {
  readonly request: Extract<PendingSecretRequest, { kind: "secret" }>;
  readonly bwsAvailable: boolean;
  readonly theme: PluginTheme;
  readonly compact: boolean;
  readonly offline?: boolean;
  readonly onSettled?: () => void;
}) {
  const colors = theme.colors;
  const type = typeScale(theme, compact);
  const palette = cardSurfacePalette(theme);
  const toast = useToast();
  const [manualValues, setManualValues] = useState<Record<string, string>>({});
  const [bwsBindings, setBwsBindings] = useState<Record<string, SecretBwsFieldBinding>>({});
  const [pickerField, setPickerField] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    setManualValues({});
    setBwsBindings({});
    setPickerField(null);
    setErrorText(null);
  }, [request.requestId]);

  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, []);

  const allSatisfied = request.fields.every(
    (field) => Boolean(bwsBindings[field.name]) || Boolean(manualValues[field.name]),
  );

  const handleDecline = async () => {
    if (busy || offline) return;
    setBusy(true);
    setErrorText(null);
    try {
      await actOnSecretRequestOnHost(request.serverId, {
        action: "decline",
        agentId: request.agentId,
        requestId: request.requestId,
      });
      setManualValues({});
      setBwsBindings({});
      onSettled?.();
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : "拒绝失败，请重试");
    } finally {
      setBusy(false);
    }
  };

  const handleSubmit = async () => {
    if (busy || offline || !allSatisfied) return;
    setBusy(true);
    setErrorText(null);
    try {
      const manualPayload: Record<string, string> = {};
      const bwsList: SecretBwsFieldBinding[] = [];
      for (const field of request.fields) {
        const bws = bwsBindings[field.name];
        if (bws) {
          bwsList.push(bws);
        } else {
          const val = manualValues[field.name] ?? "";
          if (!val) {
            setErrorText(`请填写 ${field.label}`);
            setBusy(false);
            return;
          }
          manualPayload[field.name] = val;
        }
      }
      const sealedManualFields =
        Object.keys(manualPayload).length > 0
          ? sealSecretJson(request.ticket, { values: manualPayload })
          : undefined;

      const res = await actOnSecretRequestOnHost(request.serverId, {
        action: "submit-secret",
        agentId: request.agentId,
        requestId: request.requestId,
        ...(sealedManualFields ? { sealedManualFields } : {}),
        bwsBindings: bwsList,
      });
      setManualValues({});
      setBwsBindings({});
      setPickerField(null);
      if (res.warning) {
        toast.show(res.warning, { variant: "info" });
      }
      onSettled?.();
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : "加密发送失败，请重试");
    } finally {
      setBusy(false);
    }
  };

  return (
    <View
      testID={`secret-card-secret-${request.requestId}`}
      style={{
        borderWidth: 1,
        borderColor: palette.warningBorder,
        borderRadius: 12,
        backgroundColor: colors.surface1,
        padding: compact ? 12 : 14,
        gap: 10,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 7, flex: 1, minWidth: 0 }}>
          <View
            style={{
              width: 26,
              height: 26,
              borderRadius: 7,
              backgroundColor: palette.warningTint,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Icon name="KeyRound" size={15} color={colors.statusWarning} />
          </View>
          <Text
            numberOfLines={1}
            style={{
              color: colors.foreground,
              fontSize: type.base,
              fontWeight: "600",
              flexShrink: 1,
            }}
          >
            {request.label}
          </Text>
          <Text
            style={{
              color: colors.foregroundMuted,
              fontSize: type.badge,
              fontVariant: ["tabular-nums"],
            }}
          >
            {formatRemainingCountdown(request.expiresAtMs, nowMs)}
          </Text>
        </View>
        <HostPill label={request.hostLabel} theme={theme} compact={compact} />
      </View>

      <Text
        style={{
          color: colors.foregroundMuted,
          fontSize: type.sm,
          lineHeight: type.lineHeight(type.sm, 1.4),
        }}
      >
        {request.reason}
      </Text>

      <View style={{ gap: 10 }}>
        {request.fields.map((field) => {
          const bound = bwsBindings[field.name];
          const picking = pickerField === field.name;
          return (
            <View key={field.name} style={{ gap: 6 }}>
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                }}
              >
                <Text
                  numberOfLines={1}
                  style={{
                    color: colors.foreground,
                    fontSize: type.caption,
                    fontWeight: "600",
                    fontFamily: field.label === field.name ? "monospace" : undefined,
                    flex: 1,
                  }}
                >
                  {field.label}
                </Text>
                {request.allowBws && bwsAvailable && !bound ? (
                  <Pressable
                    accessibilityRole="button"
                    disabled={busy || offline}
                    onPress={() => setPickerField(picking ? null : field.name)}
                    style={({ pressed }) => ({
                      minHeight: compact ? 40 : 28,
                      paddingHorizontal: 9,
                      borderRadius: 7,
                      borderWidth: 1,
                      borderColor: picking ? palette.accentBorder : colors.border,
                      backgroundColor: picking
                        ? palette.accentTint
                        : pressed
                          ? colors.surface2
                          : colors.surface0,
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 5,
                    })}
                  >
                    <Icon
                      name="Database"
                      size={13}
                      color={picking ? palette.accentText : colors.foregroundMuted}
                    />
                    <Text
                      style={{
                        color: picking ? palette.accentText : colors.foregroundMuted,
                        fontSize: type.caption,
                        fontWeight: "600",
                      }}
                    >
                      {compact ? "Bitwarden" : "从 Bitwarden 选"}
                    </Text>
                  </Pressable>
                ) : null}
              </View>

              {bound ? (
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    paddingHorizontal: 10,
                    paddingVertical: compact ? 6 : 7,
                    borderRadius: 9,
                    borderWidth: 1,
                    borderColor: palette.accentBorder,
                    backgroundColor: palette.accentTint,
                  }}
                >
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1, minWidth: 0 }}>
                    <Icon name="ShieldCheck" size={14} color={palette.accentText} />
                    <Text
                      numberOfLines={1}
                      style={{
                        color: palette.accentText,
                        fontSize: type.sm,
                        fontWeight: "600",
                        flex: 1,
                      }}
                    >
                      {`Bitwarden · ${bound.secretKey}`}
                    </Text>
                  </View>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                    <Pressable
                      accessibilityRole="button"
                      disabled={busy || offline}
                      onPress={() => setPickerField(field.name)}
                      style={({ pressed }) => ({
                        minHeight: compact ? 40 : 28,
                        paddingHorizontal: 8,
                        borderRadius: 6,
                        justifyContent: "center",
                        backgroundColor: pressed ? colors.surface2 : "transparent",
                      })}
                    >
                      <Text style={{ color: colors.foreground, fontSize: type.caption, fontWeight: "600" }}>
                        更换
                      </Text>
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      disabled={busy || offline}
                      onPress={() => {
                        setBwsBindings((prev) => {
                          const next = { ...prev };
                          delete next[field.name];
                          return next;
                        });
                        setPickerField(null);
                      }}
                      style={({ pressed }) => ({
                        minHeight: compact ? 40 : 28,
                        paddingHorizontal: 8,
                        borderRadius: 6,
                        justifyContent: "center",
                        backgroundColor: pressed ? colors.surface2 : "transparent",
                      })}
                    >
                      <Text style={{ color: colors.foregroundMuted, fontSize: type.caption }}>
                        改手输
                      </Text>
                    </Pressable>
                  </View>
                </View>
              ) : (
                <MaskedSecretInput
                  testID={`secret-field-input-${field.name}`}
                  value={manualValues[field.name] ?? ""}
                  onChangeText={(nextVal) =>
                    setManualValues((prev) => ({ ...prev, [field.name]: nextVal }))
                  }
                  placeholder={field.placeholder?.trim() || "输入密钥"}
                  disabled={busy || Boolean(offline)}
                  theme={theme}
                  compact={compact}
                />
              )}

              {picking ? (
                <InlineBwsPicker
                  serverId={request.serverId}
                  theme={theme}
                  compact={compact}
                  onSelect={(item) => {
                    setBwsBindings((prev) => ({
                      ...prev,
                      [field.name]: {
                        fieldName: field.name,
                        secretId: item.id,
                        secretKey: item.key,
                      },
                    }));
                    setManualValues((prev) => {
                      const next = { ...prev };
                      delete next[field.name];
                      return next;
                    });
                    setPickerField(null);
                  }}
                  onCancel={() => setPickerField(null)}
                />
              ) : null}
            </View>
          );
        })}
      </View>

      {errorText ? (
        <Text style={{ color: colors.statusDanger, fontSize: type.caption }}>{errorText}</Text>
      ) : null}

      <BalancedActionRow
        primaryLabel="加密发送"
        primaryDisabled={Boolean(offline) || !allSatisfied}
        busy={busy}
        compact={compact}
        theme={theme}
        onDecline={() => void handleDecline()}
        onPrimary={() => void handleSubmit()}
        testIDPrefix={`secret-oneshot-${request.requestId}`}
      />
    </View>
  );
}

function TerminalInputSecretCard({
  request,
  theme,
  compact,
  offline,
  onSettled,
}: {
  readonly request: Extract<PendingSecretRequest, { kind: "terminal-input" }>;
  readonly theme: PluginTheme;
  readonly compact: boolean;
  readonly offline?: boolean;
  readonly onSettled?: () => void;
}) {
  const colors = theme.colors;
  const type = typeScale(theme, compact);
  const palette = cardSurfacePalette(theme);
  const toast = useToast();
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    setValue("");
    setErrorText(null);
  }, [request.requestId]);

  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, []);

  const handleDecline = async () => {
    if (busy || offline) return;
    setBusy(true);
    setErrorText(null);
    try {
      await actOnSecretRequestOnHost(request.serverId, {
        action: "decline",
        agentId: request.agentId,
        requestId: request.requestId,
      });
      setValue("");
      onSettled?.();
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : "拒绝失败，请重试");
    } finally {
      setBusy(false);
    }
  };

  const handleSend = async () => {
    if (busy || offline || !value) return;
    setBusy(true);
    setErrorText(null);
    const plain = value;
    try {
      const sealed = sealSecretJson(request.ticket, { value: plain });
      const res = await actOnSecretRequestOnHost(request.serverId, {
        action: "submit-terminal-input",
        agentId: request.agentId,
        requestId: request.requestId,
        sealed,
      });
      setValue("");
      if (res.warning) {
        toast.show(res.warning, { variant: "info" });
      }
      onSettled?.();
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : "发送到终端失败");
    } finally {
      setBusy(false);
    }
  };

  return (
    <View
      testID={`secret-card-terminal-${request.requestId}`}
      style={{
        borderWidth: 1,
        borderColor: palette.warningBorder,
        borderRadius: 12,
        backgroundColor: colors.surface1,
        padding: compact ? 12 : 14,
        gap: 10,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 7, flex: 1, minWidth: 0 }}>
          <View
            style={{
              width: 26,
              height: 26,
              borderRadius: 7,
              backgroundColor: palette.warningTint,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Icon name="Terminal" size={15} color={colors.statusWarning} />
          </View>
          <Text
            numberOfLines={1}
            style={{
              color: colors.foreground,
              fontSize: type.base,
              fontWeight: "600",
              flexShrink: 1,
            }}
          >
            {request.label}
          </Text>
          <Text
            style={{
              color: colors.foregroundMuted,
              fontSize: type.badge,
              fontVariant: ["tabular-nums"],
            }}
          >
            {formatRemainingCountdown(request.expiresAtMs, nowMs)}
          </Text>
        </View>
        <HostPill
          label={`${request.hostLabel} · ${request.terminalName}`}
          theme={theme}
          compact={compact}
        />
      </View>

      <Text
        style={{
          color: colors.foregroundMuted,
          fontSize: type.sm,
          lineHeight: type.lineHeight(type.sm, 1.4),
        }}
      >
        {request.reason}
      </Text>

      <MaskedSecretInput
        testID={`secret-terminal-input-${request.requestId}`}
        value={value}
        onChangeText={setValue}
        placeholder="输入口令"
        disabled={busy || Boolean(offline)}
        theme={theme}
        compact={compact}
        onSubmitEditing={() => void handleSend()}
      />

      {errorText ? (
        <Text style={{ color: colors.statusDanger, fontSize: type.caption }}>{errorText}</Text>
      ) : null}

      <BalancedActionRow
        primaryLabel="发送到终端"
        primaryDisabled={Boolean(offline) || value.length === 0}
        busy={busy}
        compact={compact}
        theme={theme}
        onDecline={() => void handleDecline()}
        onPrimary={() => void handleSend()}
        testIDPrefix={`secret-terminal-${request.requestId}`}
      />
    </View>
  );
}

function ProactiveSecretCard({
  composer,
  hostLabel,
  theme,
  compact,
}: {
  readonly composer: ProactiveSecretComposerState;
  readonly hostLabel: string;
  readonly theme: PluginTheme;
  readonly compact: boolean;
}) {
  const colors = theme.colors;
  const type = typeScale(theme, compact);
  const palette = cardSurfacePalette(theme);
  const toast = useToast();
  const [ticket, setTicket] = useState<SealingTicket | null>(null);
  const [bwsAvailable, setBwsAvailable] = useState(false);
  const [label, setLabel] = useState(composer.label || "一次性密钥");
  const [fieldName, setFieldName] = useState("SECRET");
  const [manualValue, setManualValue] = useState("");
  const [bwsBinding, setBwsBinding] = useState<{ secretId: string; secretKey: string } | null>(null);
  const [pickingBws, setPickingBws] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    setTicket(null);
    setErrorText(null);
    void requestProactiveSecretTicketOnHost(composer.serverId, composer.agentId)
      .then((res) => {
        if (!mountedRef.current) return;
        setTicket(res.ticket);
        setBwsAvailable(res.bwsAvailable);
      })
      .catch((err) => {
        if (!mountedRef.current) return;
        setErrorText(err instanceof Error ? err.message : "无法初始化加密输入");
      });
    return () => {
      mountedRef.current = false;
    };
  }, [composer.serverId, composer.agentId, composer.openedAtMs]);

  const normalizedFieldName = fieldName.trim() || "SECRET";
  const fieldValid = SECRET_FIELD_NAME_RE.test(normalizedFieldName);
  const canSubmit =
    Boolean(ticket) &&
    fieldValid &&
    label.trim().length > 0 &&
    (Boolean(bwsBinding) || manualValue.length > 0);

  const handleClose = () => {
    setManualValue("");
    closeProactiveSecretComposer(composer.serverId, composer.agentId);
  };

  const handleSubmit = async () => {
    if (!ticket || !canSubmit || busy) return;
    setBusy(true);
    setErrorText(null);
    try {
      const sealedManual = !bwsBinding
        ? sealSecretJson(ticket, { value: manualValue })
        : undefined;
      const res = await submitProactiveSecretOnHost(composer.serverId, {
        agentId: composer.agentId,
        ticketId: ticket.id,
        label: label.trim(),
        fieldName: normalizedFieldName,
        ...(sealedManual ? { sealedManual } : {}),
        ...(bwsBinding ? { bwsBinding } : {}),
      });
      setManualValue("");
      closeProactiveSecretComposer(composer.serverId, composer.agentId);
      toast.show(res.warning || "已加密提供一次性密钥", {
        variant: res.warning ? "info" : "success",
      });
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : "发送失败，请重试");
    } finally {
      setBusy(false);
    }
  };

  return (
    <View
      testID="secret-proactive-card"
      style={{
        borderWidth: 1,
        borderColor: palette.accentBorder,
        borderRadius: 12,
        backgroundColor: colors.surface1,
        padding: compact ? 12 : 14,
        gap: 10,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 7, flex: 1, minWidth: 0 }}>
          <View
            style={{
              width: 26,
              height: 26,
              borderRadius: 7,
              backgroundColor: palette.accentTint,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Icon name="KeyRound" size={15} color={palette.accentText} />
          </View>
          <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: type.base, fontWeight: "600" }}>
            注入一次性密钥
          </Text>
        </View>
        {hostLabel ? <HostPill label={hostLabel} theme={theme} compact={compact} /> : null}
      </View>

      <View style={{ flexDirection: compact ? "column" : "row", gap: 8 }}>
        <TextInput
          value={label}
          onChangeText={setLabel}
          placeholder="用途标签（如 部署 Token）"
          placeholderTextColor={colors.foregroundMuted}
          editable={!busy}
          style={{
            flex: 1,
            minHeight: compact ? 42 : 36,
            paddingHorizontal: 10,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface0,
            color: colors.foreground,
            fontSize: type.sm,
          }}
        />
        <TextInput
          value={fieldName}
          onChangeText={setFieldName}
          placeholder="变量名（如 API_TOKEN）"
          placeholderTextColor={colors.foregroundMuted}
          autoCapitalize="characters"
          autoCorrect={false}
          editable={!busy}
          style={{
            width: compact ? "100%" : 170,
            minHeight: compact ? 42 : 36,
            paddingHorizontal: 10,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: fieldValid ? colors.border : colors.statusDanger,
            backgroundColor: colors.surface0,
            color: colors.foreground,
            fontSize: type.code,
            fontFamily: "monospace",
          }}
        />
      </View>

      {bwsBinding ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            paddingHorizontal: 10,
            paddingVertical: 6,
            borderRadius: 9,
            borderWidth: 1,
            borderColor: palette.accentBorder,
            backgroundColor: palette.accentTint,
          }}
        >
          <Text numberOfLines={1} style={{ flex: 1, color: palette.accentText, fontSize: type.sm, fontWeight: "600" }}>
            {`Bitwarden · ${bwsBinding.secretKey}`}
          </Text>
          <Pressable
            accessibilityRole="button"
            onPress={() => setBwsBinding(null)}
            style={{ minHeight: compact ? 40 : 28, paddingHorizontal: 8, justifyContent: "center" }}
          >
            <Text style={{ color: colors.foregroundMuted, fontSize: type.caption }}>改手输</Text>
          </Pressable>
        </View>
      ) : (
        <View style={{ gap: 6 }}>
          <MaskedSecretInput
            value={manualValue}
            onChangeText={setManualValue}
            placeholder="输入密钥"
            disabled={busy || !ticket}
            theme={theme}
            compact={compact}
            onSubmitEditing={() => void handleSubmit()}
          />
          {bwsAvailable ? (
            <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
              <Pressable
                accessibilityRole="button"
                disabled={busy}
                onPress={() => setPickingBws((prev) => !prev)}
                style={{
                  minHeight: compact ? 40 : 28,
                  paddingHorizontal: 8,
                  justifyContent: "center",
                }}
              >
                <Text style={{ color: palette.accentText, fontSize: type.caption, fontWeight: "600" }}>
                  {pickingBws ? "收起 Bitwarden" : "从 Bitwarden 选择"}
                </Text>
              </Pressable>
            </View>
          ) : null}
          {pickingBws ? (
            <InlineBwsPicker
              serverId={composer.serverId}
              theme={theme}
              compact={compact}
              onSelect={(item) => {
                setBwsBinding({ secretId: item.id, secretKey: item.key });
                if (label === "一次性密钥" || !label.trim()) setLabel(item.key);
                if (SECRET_FIELD_NAME_RE.test(item.key)) setFieldName(item.key);
                setManualValue("");
                setPickingBws(false);
              }}
              onCancel={() => setPickingBws(false)}
            />
          ) : null}
        </View>
      )}

      {errorText ? (
        <Text style={{ color: colors.statusDanger, fontSize: type.caption }}>{errorText}</Text>
      ) : null}

      <BalancedActionRow
        primaryLabel="加密发送"
        primaryDisabled={!canSubmit}
        busy={busy}
        compact={compact}
        theme={theme}
        onDecline={handleClose}
        onPrimary={() => void handleSubmit()}
        testIDPrefix="secret-proactive"
      />
    </View>
  );
}

export function ActiveSudoLeasePill({
  serverId,
  lease,
  theme,
  compact,
}: {
  readonly serverId: string;
  readonly lease: ActiveSudoLeaseSummary;
  readonly theme: PluginTheme;
  readonly compact: boolean;
}) {
  const colors = theme.colors;
  const type = typeScale(theme, compact);
  const palette = cardSurfacePalette(theme);
  const toast = useToast();
  const [revoking, setRevoking] = useState(false);

  const handleRevoke = async () => {
    if (revoking) return;
    setRevoking(true);
    try {
      await revokeSudoLeaseOnHost(serverId, lease.agentId);
      toast.show("已撤销本轮 sudo 放行", { variant: "default" });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "撤销失败");
    } finally {
      setRevoking(false);
    }
  };

  return (
    <View
      testID={`secret-sudo-lease-pill-${lease.agentId}`}
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 8,
        paddingHorizontal: 12,
        paddingVertical: compact ? 4 : 6,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: palette.accentBorder,
        backgroundColor: palette.accentTint,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1, minWidth: 0 }}>
        <Icon name="ShieldCheck" size={14} color={palette.accentText} />
        <Text
          numberOfLines={1}
          style={{
            color: palette.accentText,
            fontSize: type.caption,
            fontWeight: "600",
            flex: 1,
          }}
        >
          {lease.approvedCount > 1
            ? `本轮 sudo 已放行 · ${lease.hostLabel} · ${lease.approvedCount} 次`
            : `本轮 sudo 已放行 · ${lease.hostLabel}`}
        </Text>
      </View>
      <Pressable
        testID={`secret-sudo-lease-revoke-${lease.agentId}`}
        accessibilityRole="button"
        accessibilityLabel="撤销本轮 sudo 放行"
        disabled={revoking}
        onPress={() => void handleRevoke()}
        style={({ pressed }) => ({
          minHeight: compact ? 40 : 28,
          paddingHorizontal: 10,
          borderRadius: 7,
          backgroundColor: pressed ? colors.surface2 : colors.surface0,
          borderWidth: 1,
          borderColor: colors.border,
          justifyContent: "center",
          opacity: revoking ? 0.5 : 1,
        })}
      >
        <Text style={{ color: colors.foreground, fontSize: type.caption, fontWeight: "600" }}>
          {revoking ? "撤销中…" : "撤销"}
        </Text>
      </Pressable>
    </View>
  );
}

function RecentSecretReceiptRow({
  serverId,
  receipt,
  theme,
  compact,
}: {
  readonly serverId: string;
  readonly receipt: SettledSecretReceipt;
  readonly theme: PluginTheme;
  readonly compact: boolean;
}) {
  const colors = theme.colors;
  const type = typeScale(theme, compact);
  const toast = useToast();
  const [retrying, setRetrying] = useState(false);
  const retry = async () => {
    setRetrying(true);
    try {
      const res = await actOnSecretRequestOnHost(serverId, {
        action: "retry-notification", agentId: receipt.agentId, requestId: receipt.requestId,
      });
      if (res.status !== "approved") toast.show(res.warning || "通知已失效", { variant: "info" });
    } catch {
      toast.show("通知未送达，请稍后重试", { variant: "info" });
    } finally {
      setRetrying(false);
    }
  };
  const text =
    receipt.status === "delivery_failed"
      ? `${receipt.kind === "terminal-input" ? "已写入终端" : "已授权"}，通知未送达 · ${receipt.label}`
      : receipt.status === "approved"
      ? receipt.kind === "sudo"
        ? `已批准 sudo ${receipt.label} · ${receipt.hostLabel}`
        : receipt.kind === "terminal-input"
          ? `已发送口令到终端 ${receipt.label} · ${receipt.hostLabel}`
          : `已加密发送 ${receipt.label} · ${receipt.hostLabel}`
      : receipt.status === "declined"
        ? `已拒绝 ${receipt.label} · ${receipt.hostLabel}`
        : receipt.status === "expired"
          ? `授权已超时 ${receipt.label}`
          : `已取消 ${receipt.label}`;

  return (
    <View
      testID={`secret-receipt-${receipt.receiptId}`}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 8,
        backgroundColor: colors.surface1,
        borderWidth: 1,
        borderColor: colors.border,
      }}
    >
      <Icon
        name={receipt.status === "approved" ? "Check" : "X"}
        size={13}
        color={receipt.status === "approved" ? colors.statusSuccess : colors.foregroundMuted}
      />
      <Text
        numberOfLines={1}
        style={{ flex: 1, color: colors.foregroundMuted, fontSize: type.caption }}
      >
        {text}
      </Text>
      {receipt.status === "delivery_failed" && (
        <Pressable onPress={retry} disabled={retrying} accessibilityRole="button">
          <Text style={{ color: colors.foreground, fontSize: type.caption }}>{retrying ? "发送中…" : "重试通知"}</Text>
        </Pressable>
      )}
    </View>
  );
}

export function SecretRequestCard({
  request,
  bwsAvailable,
  theme,
  compact,
  offline,
  onSettled,
}: {
  readonly request: PendingSecretRequest;
  readonly bwsAvailable: boolean;
  readonly theme: PluginTheme;
  readonly compact: boolean;
  readonly offline?: boolean;
  readonly onSettled?: () => void;
}) {
  if (request.kind === "sudo") {
    return (
      <SudoSecretCard
        request={request}
        theme={theme}
        compact={compact}
        offline={offline}
        onSettled={onSettled}
      />
    );
  }
  if (request.kind === "terminal-input") {
    return (
      <TerminalInputSecretCard
        request={request}
        theme={theme}
        compact={compact}
        offline={offline}
        onSettled={onSettled}
      />
    );
  }
  return (
    <OneShotSecretCard
      request={request}
      bwsAvailable={bwsAvailable}
      theme={theme}
      compact={compact}
      offline={offline}
      onSettled={onSettled}
    />
  );
}

export function ChatFooterSecretCard({
  agentId,
  theme,
  host,
  layout,
}: PluginChatFooterItemProps) {
  const state = useAgentSecretState(host.id, agentId);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const failed = state.recentReceipts.filter(receipt => receipt.status === "delivery_failed");
  const latestReceipt = state.recentReceipts.at(-1) ?? null;
  const showReceipt = useMemo(() => {
    if (!latestReceipt || latestReceipt.status === "delivery_failed" || state.requests.length > 0) return false;
    const ts = Date.parse(latestReceipt.settledAtIso);
    return Number.isFinite(ts) && nowMs - ts < RECENT_RECEIPT_WINDOW_MS;
  }, [latestReceipt, nowMs, state.requests.length]);

  useEffect(() => {
    if (!showReceipt || !latestReceipt) return;
    const ts = Date.parse(latestReceipt.settledAtIso);
    const remaining = Math.max(1_000, RECENT_RECEIPT_WINDOW_MS - (Date.now() - ts) + 250);
    const timer = setTimeout(() => setNowMs(Date.now()), remaining);
    return () => clearTimeout(timer);
  }, [showReceipt, latestReceipt]);

  const hasContent =
    state.requests.length > 0 ||
    Boolean(state.proactive) ||
    Boolean(state.activeLease) || failed.length > 0 ||
    showReceipt;

  if (!hasContent) return null;

  return (
    <View style={{ marginTop: 8, gap: 8 }}>
      {state.requests.map((req) => (
        <SecretRequestCard
          key={req.requestId}
          request={req}
          bwsAvailable={state.bwsAvailable}
          theme={theme}
          compact={layout.compact}
        />
      ))}
      {state.proactive ? (
        <ProactiveSecretCard
          composer={state.proactive}
          hostLabel={state.hostLabel}
          theme={theme}
          compact={layout.compact}
        />
      ) : null}
      {state.activeLease ? (
        <ActiveSudoLeasePill
          serverId={host.id}
          lease={state.activeLease}
          theme={theme}
          compact={layout.compact}
        />
      ) : null}
      {failed.map(receipt => (
        <RecentSecretReceiptRow key={receipt.receiptId} serverId={host.id}
          receipt={receipt} theme={theme} compact={layout.compact} />
      ))}
      {showReceipt && latestReceipt ? (
        <RecentSecretReceiptRow
          serverId={host.id}
          receipt={latestReceipt}
          theme={theme}
          compact={layout.compact}
        />
      ) : null}
    </View>
  );
}

export function SecretInboxCard({
  item,
  theme,
  compact,
  offline,
  onHandled,
}: {
  readonly item: SecretRequestInboxItem;
  readonly theme: PluginTheme;
  readonly compact: boolean;
  readonly offline: boolean;
  readonly onHandled: (item: SecretRequestInboxItem) => void;
}) {
  const agentState = useAgentSecretState(item.serverId, item.agentId);
  return (
    <ScrollView
      style={{ flex: 1, minHeight: 0 }}
      contentContainerStyle={{
        width: "100%",
        maxWidth: 780,
        alignSelf: "center",
        paddingHorizontal: compact ? 14 : 24,
        paddingVertical: compact ? 12 : 20,
        gap: 10,
      }}
    >
      <SecretRequestCard
        request={item.request}
        bwsAvailable={agentState.bwsAvailable}
        theme={theme}
        compact={compact}
        offline={offline}
        onSettled={() => onHandled(item)}
      />
      {agentState.activeLease ? (
        <ActiveSudoLeasePill
          serverId={item.serverId}
          lease={agentState.activeLease}
          theme={theme}
          compact={compact}
        />
      ) : null}
    </ScrollView>
  );
}
