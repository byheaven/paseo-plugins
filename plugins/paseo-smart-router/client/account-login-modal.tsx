import { openExternalUrl, useRpc } from "@getpaseo/plugin/client";
import { Icon, Modal, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import {
  accountLoginCancelRpc,
  accountLoginStartRpc,
  accountLoginStatusRpc,
  accountLoginSubmitRpc,
  type AccountLoginSessionView,
} from "../shared/rpc";
import { Button, Field, Notice, TextField } from "./primitives";
import { typeScale, type Theme, type Tone } from "./theme";

const POLL_INTERVAL_MS = 1_500;
const MAX_CONSECUTIVE_POLL_FAILURES = 3;

function isActiveStatus(status: AccountLoginSessionView["status"] | undefined): boolean {
  return status === "starting" || status === "awaiting_user" || status === "verifying";
}

export interface LoginCompletionPresentation {
  tone: Tone;
  icon: string;
  message: string;
  needsManualRefresh: boolean;
}

/**
 * Derive truthful completion copy strictly from `refreshState` — never claim quota has updated
 * unless `refreshState === "ready"`.
 */
export function resolveLoginCompletionView(
  session: Pick<AccountLoginSessionView, "refreshState">,
): LoginCompletionPresentation {
  switch (session.refreshState) {
    case "ready":
      return {
        tone: "success",
        icon: "CheckCircle2",
        message: "登录成功，账号状态与实时配额已更新。",
        needsManualRefresh: false,
      };
    case "auth_only":
      return {
        tone: "success",
        icon: "CheckCircle2",
        message: "登录成功，账号认证已更新；暂未读到实时配额窗口，路由将先按候选顺位使用。",
        needsManualRefresh: false,
      };
    case "timed_out":
      return {
        tone: "warning",
        icon: "Clock",
        message: "登录已验证，但实时配额刷新超时。后台仍在同步，可点下方「立即刷新」或稍后重试。",
        needsManualRefresh: true,
      };
    case "failed":
      return {
        tone: "warning",
        icon: "TriangleAlert",
        message: "登录已验证，但配额与状态自动刷新失败，请点击「立即刷新」手动同步。",
        needsManualRefresh: true,
      };
    case "refreshing":
      return {
        tone: "accent",
        icon: "CheckCircle2",
        message: "登录已验证，正在同步账号状态与实时配额。",
        needsManualRefresh: false,
      };
    default:
      return {
        tone: "accent",
        icon: "CheckCircle2",
        message: "登录已验证，账号状态正在同步中。",
        needsManualRefresh: false,
      };
  }
}

export function AccountLoginModal({
  theme,
  compact,
  providerId,
  displayLabel,
  onClose,
  onLoggedIn,
  onManualRefresh,
  onFallbackClose,
}: {
  theme: Theme;
  compact: boolean;
  providerId: string;
  displayLabel: string;
  onClose(): void;
  onLoggedIn(session?: AccountLoginSessionView): void;
  onManualRefresh?(): void;
  onFallbackClose?(): void;
}) {
  const { colors } = theme;
  const type = typeScale(theme);
  const toast = useToast();

  const startLogin = useRpc(accountLoginStartRpc);
  const pollStatus = useRpc(accountLoginStatusRpc);
  const submitCode = useRpc(accountLoginSubmitRpc);
  const cancelLogin = useRpc(accountLoginCancelRpc);

  // Keep parent callbacks & RPC handles in refs so parent clock ticks never restart login.
  const onLoggedInRef = useRef(onLoggedIn);
  onLoggedInRef.current = onLoggedIn;
  const onManualRefreshRef = useRef(onManualRefresh);
  onManualRefreshRef.current = onManualRefresh;
  const onFallbackCloseRef = useRef(onFallbackClose);
  onFallbackCloseRef.current = onFallbackClose;
  const startLoginRef = useRef(startLogin);
  startLoginRef.current = startLogin;
  const pollStatusRef = useRef(pollStatus);
  pollStatusRef.current = pollStatus;
  const submitCodeRef = useRef(submitCode);
  submitCodeRef.current = submitCode;
  const cancelLoginRef = useRef(cancelLogin);
  cancelLoginRef.current = cancelLogin;

  const [session, setSession] = useState<AccountLoginSessionView | null>(null);
  const [fatalError, setFatalError] = useState<string | null>(null);
  const [starting, setStarting] = useState(true);
  const [authCode, setAuthCode] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [showFallback, setShowFallback] = useState(false);

  const attemptGenRef = useRef(0);
  const activeSessionIdRef = useRef<string | null>(null);
  const activeRef = useRef(false);
  const mountedRef = useRef(true);
  const notifiedSessionIdRef = useRef<string | null>(null);

  const notifySuccessOnce = useCallback((settled: AccountLoginSessionView) => {
    if (notifiedSessionIdRef.current === settled.sessionId) return;
    notifiedSessionIdRef.current = settled.sessionId;
    onLoggedInRef.current(settled);
  }, []);

  const cancelActiveOnServer = useCallback(() => {
    const sid = activeSessionIdRef.current;
    if (sid && activeRef.current) {
      activeRef.current = false;
      activeSessionIdRef.current = null;
      void cancelLoginRef.current({ sessionId: sid }).catch(() => {});
    }
  }, []);

  const beginSession = useCallback(async () => {
    cancelActiveOnServer();
    const gen = ++attemptGenRef.current;
    setStarting(true);
    setFatalError(null);
    setSubmitError(null);
    setSubmitting(false);
    setAuthCode("");
    setSession(null);

    try {
      const next = await startLoginRef.current({ providerId });
      if (!mountedRef.current || attemptGenRef.current !== gen) {
        if (isActiveStatus(next.status)) {
          void cancelLoginRef.current({ sessionId: next.sessionId }).catch(() => {});
        }
        return;
      }
      setSession(next);
      activeSessionIdRef.current = next.sessionId;
      activeRef.current = isActiveStatus(next.status);
      if (next.status === "succeeded") {
        notifySuccessOnce(next);
      }
    } catch (err) {
      if (!mountedRef.current || attemptGenRef.current !== gen) return;
      setFatalError(err instanceof Error ? err.message : "启动登录流程失败，请重试。");
    } finally {
      if (mountedRef.current && attemptGenRef.current === gen) {
        setStarting(false);
      }
    }
  }, [cancelActiveOnServer, notifySuccessOnce, providerId]);

  useEffect(() => {
    mountedRef.current = true;
    void beginSession();
    return () => {
      mountedRef.current = false;
      attemptGenRef.current += 1;
      cancelActiveOnServer();
    };
  }, [beginSession, cancelActiveOnServer]);

  useEffect(() => {
    const sid = session?.sessionId;
    if (!sid || !isActiveStatus(session.status)) return;
    const gen = attemptGenRef.current;
    let cancelled = false;
    let consecutiveFailures = 0;

    const timer = setInterval(() => {
      if (cancelled || !mountedRef.current || attemptGenRef.current !== gen) return;
      void pollStatusRef
        .current({ sessionId: sid })
        .then((next) => {
          if (
            cancelled ||
            !mountedRef.current ||
            attemptGenRef.current !== gen ||
            activeSessionIdRef.current !== sid
          ) {
            return;
          }
          consecutiveFailures = 0;
          setSession(next);
          activeRef.current = isActiveStatus(next.status);
          if (next.status === "succeeded") {
            notifySuccessOnce(next);
          }
        })
        .catch((err) => {
          if (
            cancelled ||
            !mountedRef.current ||
            attemptGenRef.current !== gen ||
            activeSessionIdRef.current !== sid
          ) {
            return;
          }
          consecutiveFailures += 1;
          const msg = err instanceof Error ? err.message : "";
          const expired = /不存在|已过期/.test(msg);
          if (expired || consecutiveFailures >= MAX_CONSECUTIVE_POLL_FAILURES) {
            cancelled = true;
            clearInterval(timer);
            activeRef.current = false;
            setFatalError(
              expired
                ? msg
                : "与目标主机登录会话失去同步（会话可能已过期或插件已重载），请重新发起登录。",
            );
          }
        });
    }, POLL_INTERVAL_MS);

    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [notifySuccessOnce, session?.sessionId, session?.status]);

  const handleClose = () => {
    attemptGenRef.current += 1;
    cancelActiveOnServer();
    if (session?.status === "succeeded") {
      notifySuccessOnce(session);
    } else if (showFallback) {
      onFallbackCloseRef.current?.();
    }
    onClose();
  };

  const handleOpenBrowser = async (copyCodeFirst: boolean) => {
    if (!session?.verificationUrl) return;
    if (copyCodeFirst && session.userCode) {
      await copyText(session.userCode)
        .then(() => toast.show(`已复制验证码 ${session.userCode}`, { variant: "success" }))
        .catch(() => {});
    }
    try {
      await openExternalUrl(session.verificationUrl);
    } catch {
      toast.error("无法自动拉起浏览器，请点「复制链接」后手动打开");
    }
  };

  const handleSubmitCode = async () => {
    if (!session || submitting) return;
    const trimmed = authCode.trim();
    if (!trimmed) {
      setSubmitError("请先粘贴浏览器给出的授权码或完整回调链接。");
      return;
    }
    const targetSessionId = session.sessionId;
    const gen = attemptGenRef.current;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const next = await submitCodeRef.current({ sessionId: targetSessionId, code: trimmed });
      if (
        !mountedRef.current ||
        attemptGenRef.current !== gen ||
        activeSessionIdRef.current !== targetSessionId
      ) {
        return;
      }
      setSession(next);
      activeRef.current = isActiveStatus(next.status);
      setAuthCode("");
      if (next.status === "succeeded") {
        notifySuccessOnce(next);
      }
    } catch (err) {
      if (
        !mountedRef.current ||
        attemptGenRef.current !== gen ||
        activeSessionIdRef.current !== targetSessionId
      ) {
        return;
      }
      setSubmitError(err instanceof Error ? err.message : "提交授权码失败，请检查后重试。");
    } finally {
      if (mountedRef.current && attemptGenRef.current === gen) {
        setSubmitting(false);
      }
    }
  };

  const isSucceeded = !fatalError && session?.status === "succeeded";
  const isFailed =
    Boolean(fatalError) || session?.status === "failed" || session?.status === "canceled";
  const isWaiting = !fatalError && session?.status === "awaiting_user";
  const isVerifying = !fatalError && session?.status === "verifying";
  const completion = isSucceeded && session ? resolveLoginCompletionView(session) : null;

  return (
    <Modal
      title={`登录账号 · ${displayLabel}`}
      icon={<Icon name="KeyRound" size={16} color={colors.foreground} />}
      open
      onOpenChange={(open) => {
        if (!open) handleClose();
      }}
    >
      <Modal.Content>
        <View style={{ gap: 14 }}>
          {starting ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 8 }}>
              <ActivityIndicator size="small" color={colors.accent} />
              <Text style={{ color: colors.foregroundMuted, fontSize: type.sm }}>
                正在目标主机启动官方 CLI 登录流程…
              </Text>
            </View>
          ) : isSucceeded && session && completion ? (
            <View style={{ gap: 12 }}>
              <Notice theme={theme} tone={completion.tone} icon={completion.icon}>
                {completion.message}
              </Notice>
              {session.accountLabel ? (
                <Text style={{ color: colors.foregroundMuted, fontSize: type.caption + 0.5 }}>
                  {`已识别账号：${session.accountLabel}`}
                </Text>
              ) : null}
            </View>
          ) : isFailed ? (
            <Notice theme={theme} tone="danger" icon="TriangleAlert">
              {fatalError ?? session?.message ?? "登录未完成，请重试。"}
            </Notice>
          ) : session ? (
            <View style={{ gap: 14 }}>
              <Text style={{ color: colors.foregroundMuted, fontSize: type.caption + 0.5, lineHeight: 19 }}>
                {session.message}
              </Text>

              {session.flow === "device_code" && session.userCode ? (
                <View
                  style={{
                    alignItems: "center",
                    gap: 8,
                    paddingVertical: 14,
                    paddingHorizontal: 16,
                    borderRadius: 10,
                    borderWidth: 1,
                    borderColor: colors.border,
                    backgroundColor: colors.surface1,
                  }}
                >
                  <Text style={{ color: colors.foregroundMuted, fontSize: type.caption }}>
                    一次性设备验证码
                  </Text>
                  <Text
                    selectable
                    style={{
                      color: colors.foreground,
                      fontSize: 22,
                      fontWeight: "700",
                      letterSpacing: 3,
                    }}
                  >
                    {session.userCode}
                  </Text>
                </View>
              ) : null}

              {session.verificationUrl ? (
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                  <Button
                    theme={theme}
                    compact={compact}
                    variant="primary"
                    icon="ExternalLink"
                    label={
                      session.flow === "device_code" ? "复制验证码并打开浏览器" : "打开官方登录页"
                    }
                    onPress={() => void handleOpenBrowser(session.flow === "device_code")}
                  />
                  <Button
                    theme={theme}
                    compact={compact}
                    icon="Copy"
                    label="复制链接"
                    onPress={() => {
                      void copyText(session.verificationUrl!)
                        .then(() => toast.show("已复制登录链接", { variant: "success" }))
                        .catch(() => toast.error("复制失败"));
                    }}
                  />
                </View>
              ) : null}

              {isWaiting && session.flow !== "device_code" ? (
                <View style={{ gap: 8 }}>
                  <Field
                    theme={theme}
                    label="授权码或回调链接"
                    hint={
                      session.flow === "url_and_code"
                        ? "完成 Google 登录页授权后，复制页面显示的授权码或完整回调 URL 粘贴到此处"
                        : "若浏览器未能自动回调，可将页面给出的授权码粘贴到此处提交"
                    }
                  >
                    <TextField
                      theme={theme}
                      compact={compact}
                      monospace
                      editable={!submitting}
                      accessibilityLabel="粘贴授权码或回调链接"
                      value={authCode}
                      onChangeText={setAuthCode}
                      placeholder="粘贴授权码或 https://... 回调链接"
                    />
                  </Field>
                  {submitError ? (
                    <Notice theme={theme} tone="danger" icon="TriangleAlert">
                      {submitError}
                    </Notice>
                  ) : null}
                  <View style={{ flexDirection: "row", justifyContent: "flex-start" }}>
                    <Button
                      theme={theme}
                      compact={compact}
                      variant="secondary"
                      label="提交授权码"
                      busy={submitting}
                      onPress={() => void handleSubmitCode()}
                    />
                  </View>
                </View>
              ) : null}

              {isWaiting || isVerifying ? (
                <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                  <ActivityIndicator size="small" color={colors.accent} />
                  <Text style={{ color: colors.foregroundMuted, fontSize: type.caption }}>
                    {isVerifying
                      ? session.refreshState === "refreshing"
                        ? "凭据已核验，正在同步账号状态与实时配额…"
                        : "正在核验隔离凭据与账号信息…"
                      : "正在等待浏览器授权完成（自动监听，无需手动刷新）"}
                  </Text>
                </View>
              ) : null}
            </View>
          ) : null}

          {session?.fallbackCommand && !isSucceeded ? (
            <View style={{ gap: 6 }}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="展开或收起终端备选命令"
                accessibilityState={{ expanded: showFallback }}
                onPress={() => setShowFallback((v) => !v)}
                style={{ flexDirection: "row", alignItems: "center", gap: 4 }}
              >
                <Icon
                  name={showFallback ? "ChevronDown" : "ChevronRight"}
                  size={13}
                  color={colors.foregroundMuted}
                />
                <Text style={{ color: colors.foregroundMuted, fontSize: type.caption }}>
                  终端备选命令
                </Text>
              </Pressable>
              {showFallback ? (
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
                    {session.fallbackCommand}
                  </Text>
                  <View style={{ flexDirection: "row" }}>
                    <Button
                      theme={theme}
                      compact={false}
                      icon="Copy"
                      label="复制命令"
                      onPress={() => {
                        void copyText(session.fallbackCommand!)
                          .then(() => toast.show("已复制终端登录命令", { variant: "success" }))
                          .catch(() => toast.error("复制失败"));
                      }}
                    />
                  </View>
                </View>
              ) : null}
            </View>
          ) : null}

          <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
            {completion?.needsManualRefresh ? (
              <Button
                theme={theme}
                compact={compact}
                variant="secondary"
                icon="RotateCw"
                label="立即刷新"
                onPress={() => {
                  onManualRefreshRef.current?.();
                  handleClose();
                }}
              />
            ) : null}
            {isFailed ? (
              <Button
                theme={theme}
                compact={compact}
                variant="secondary"
                icon="RefreshCw"
                label="重新发起登录"
                onPress={() => void beginSession()}
              />
            ) : null}
            <Button
              theme={theme}
              compact={compact}
              variant={isSucceeded ? "primary" : "ghost"}
              label={isSucceeded ? "完成" : "关闭"}
              onPress={handleClose}
            />
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}
