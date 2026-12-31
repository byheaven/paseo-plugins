import {
  Icon,
  Modal,
  SettingsAction,
  SettingsCard,
  SettingsSelect,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  nextTomorrowMorningEightIso,
  resolveActiveCodexEarlyReset,
} from "../shared/codex-fast";
import {
  normalizeSmartRouterConfigForWrite,
  resolveUnifiedWaitMinutes,
  type BotMatchRule,
  type CodexFastPolicyConfig,
  type ExhaustionBehavior,
  type RecoveryPolicyConfig,
  type RoutingPolicyConfig,
  type SmartRouterConfig,
} from "../shared/settings";
import {
  UNIFIED_WAIT_PRESET_MINUTES,
  botRuleToDraft,
  validateBotRuleDraft,
  type BotRuleDraft,
} from "./config-edit";
import {
  EXHAUSTION_HINT,
  EXHAUSTION_OPTIONS,
  formatDurationMinutes,
  formatHours,
  summarizePolicy,
} from "./format";
import { Badge, Button, Field, Notice, TextField } from "./primitives";
import { typeScale, type Theme } from "./theme";

type Commit = (next: SmartRouterConfig, success?: string) => Promise<boolean>;

function presetOptions(
  presets: readonly number[],
  current: number,
  format: (value: number) => string,
): { value: string; label: string }[] {
  const values = presets.includes(current) ? presets : [...presets, current].sort((a, b) => a - b);
  return values.map((value) => ({ value: String(value), label: format(value) }));
}

const pct = (value: number) => `${value}%`;

function formatEarlyResetDeadline(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const d = new Date(ms);
  const pad2 = (n: number) => String(n).padStart(2, "0");
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function GroupLabel({ theme, children }: { theme: Theme; children: string }) {
  const type = typeScale(theme);
  return (
    <Text
      style={{
        marginTop: 6,
        paddingHorizontal: 4,
        color: theme.colors.foregroundMuted,
        fontSize: type.caption + 0.5,
        fontWeight: "600",
      }}
    >
      {children}
    </Text>
  );
}

function GuidanceEditor({
  theme,
  compact,
  initial,
  saving,
  onSave,
  onClose,
}: {
  theme: Theme;
  compact: boolean;
  initial: string;
  saving: boolean;
  onSave(text: string): Promise<boolean>;
  onClose(): void;
}) {
  const { colors } = theme;
  const type = typeScale(theme);
  const [text, setText] = useState(initial);
  return (
    <Modal
      title="交给 Bot 时的附加说明"
      icon={<Icon name="Bot" size={16} color={colors.foreground} />}
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <Modal.Content>
        <Text style={{ color: colors.foregroundMuted, fontSize: type.sm, lineHeight: 21 }}>
          会话因额度用尽交给 Bot 处理时，这段话会附在交办消息末尾，例如优先切换到哪些模型、哪些项目宁可等待。
        </Text>
        <TextField
          theme={theme}
          compact={compact}
          multiline
          minHeight={160}
          value={text}
          maxLength={2000}
          placeholder="例如：编码任务优先切到同档次模型；评审类任务可以等待重置"
          onChangeText={setText}
        />
        <Text style={{ alignSelf: "flex-end", color: colors.foregroundMuted, fontSize: type.caption, fontVariant: ["tabular-nums"] }}>
          {text.length}/2000
        </Text>
        <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
          <Button theme={theme} compact={compact} label="取消" onPress={onClose} />
          <Button
            theme={theme}
            compact={compact}
            variant="primary"
            label="保存"
            busy={saving}
            busyLabel="正在保存…"
            disabled={text === initial}
            onPress={() => {
              void onSave(text).then((ok) => {
                if (ok) onClose();
              });
            }}
          />
        </View>
      </Modal.Content>
    </Modal>
  );
}

function BotRuleEditor({
  theme,
  compact,
  rule,
  rules,
  saving,
  onSave,
  onDelete,
  onClose,
}: {
  theme: Theme;
  compact: boolean;
  rule: BotMatchRule | null;
  rules: readonly BotMatchRule[];
  saving: boolean;
  onSave(rule: BotMatchRule): Promise<boolean>;
  onDelete(key: string): Promise<boolean>;
  onClose(): void;
}) {
  const { colors } = theme;
  const [draft, setDraft] = useState<BotRuleDraft>(() => botRuleToDraft(rule));
  const [attempted, setAttempted] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const validation = validateBotRuleDraft(draft, rules);
  const set = (patch: Partial<BotRuleDraft>) => setDraft((current) => ({ ...current, ...patch }));

  return (
    <Modal
      title={rule ? `接管规则 · ${rule.label || rule.key}` : "新建接管规则"}
      icon={<Icon name="Bot" size={16} color={colors.foreground} />}
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <Modal.Content>
        <Field theme={theme} label="规则名称">
          <TextField theme={theme} compact={compact} value={draft.label} maxLength={64} placeholder="例如：前端项目" onChangeText={(label) => set({ label })} />
        </Field>
        <Field theme={theme} label="交给哪个 Bot" hint="填写 Bot 名称里包含的文字；留空时交给发起会话的 Bot 或主 Bot">
          <TextField theme={theme} compact={compact} value={draft.botMatch} maxLength={64} placeholder="Bot 名称" onChangeText={(botMatch) => set({ botMatch })} />
        </Field>
        <Text style={{ color: colors.foregroundMuted, fontSize: typeScale(theme).caption + 0.5, lineHeight: 18 }}>
          会话满足下面任意一项就命中这条规则，多个值用逗号分隔。
        </Text>
        <Field theme={theme} label="仓库名" hint="工作目录最后一级的名字">
          <TextField theme={theme} compact={compact} value={draft.repoNames} placeholder="web, api" onChangeText={(repoNames) => set({ repoNames })} />
        </Field>
        <Field theme={theme} label="路径片段" hint="工作目录路径里包含的片段">
          <TextField theme={theme} compact={compact} value={draft.pathFragments} placeholder="projects/web" onChangeText={(pathFragments) => set({ pathFragments })} />
        </Field>
        <Field theme={theme} label="标题关键词" hint="会话标题里包含的词">
          <TextField theme={theme} compact={compact} value={draft.keywords} placeholder="前端, UI" onChangeText={(keywords) => set({ keywords })} />
        </Field>
        {attempted && !validation.ok ? (
          <Notice theme={theme} tone="danger" icon="CircleAlert">
            {validation.message}
          </Notice>
        ) : null}
        <View style={{ flexDirection: compact ? "column-reverse" : "row", gap: 8, alignItems: compact ? "stretch" : "center" }}>
          {rule ? (
            <Button
              theme={theme}
              compact={compact}
              variant={confirmDelete ? "danger" : "ghost"}
              icon="Trash2"
              label={confirmDelete ? "确认删除规则" : "删除规则"}
              disabled={saving}
              onPress={() => {
                if (!confirmDelete) {
                  setConfirmDelete(true);
                  return;
                }
                void onDelete(rule.key).then((ok) => {
                  if (ok) onClose();
                });
              }}
            />
          ) : null}
          <View style={{ flex: compact ? undefined : 1 }} />
          <Button theme={theme} compact={compact} label="取消" onPress={onClose} />
          <Button
            theme={theme}
            compact={compact}
            variant="primary"
            label={rule ? "保存" : "添加规则"}
            busy={saving}
            busyLabel="正在保存…"
            onPress={() => {
              setAttempted(true);
              if (!validation.ok) return;
              void onSave(validation.rule).then((ok) => {
                if (ok) onClose();
              });
            }}
          />
        </View>
      </Modal.Content>
    </Modal>
  );
}

function describeRule(rule: BotMatchRule): string {
  const conditions = [...rule.repoNames, ...rule.pathFragments, ...rule.keywords];
  const when = conditions.length > 0 ? conditions.slice(0, 3).join("、") + (conditions.length > 3 ? " 等" : "") : "主 Bot 会话";
  return `${when} → ${rule.botMatch ? `名称含「${rule.botMatch}」的 Bot` : "发起会话的 Bot"}`;
}

export function PolicyPanel({
  theme,
  compact,
  values,
  saving,
  saveError,
  commit,
}: {
  theme: Theme;
  compact: boolean;
  values: SmartRouterConfig;
  saving: boolean;
  saveError: string | null;
  commit: Commit;
}) {
  const { colors } = theme;
  const type = typeScale(theme);
  const [expanded, setExpanded] = useState(false);
  const [lastField, setLastField] = useState<string | null>(null);
  const [guidanceOpen, setGuidanceOpen] = useState(false);
  const [ruleEditor, setRuleEditor] = useState<{ rule: BotMatchRule | null } | null>(null);

  const { policy, recovery, botHandoff } = values;
  const errorFor = (field: string) => (lastField === field ? saveError : null);
  const meteredFallbackEnabled = policy.exhaustionBehavior === "allow_fallback_tier";

  const savePolicy = (field: string, patch: Partial<RoutingPolicyConfig>) => {
    setLastField(field);
    void commit({ ...values, policy: { ...policy, ...patch } });
  };
  const saveFast = (field: string, patch: Partial<CodexFastPolicyConfig>) => {
    setLastField(field);
    void commit(
      normalizeSmartRouterConfigForWrite({
        ...values,
        policy: { ...policy, codexFast: { ...policy.codexFast, ...patch } },
      }),
    );
  };
  const saveRecovery = (field: string, patch: Partial<RecoveryPolicyConfig>) => {
    setLastField(field);
    void commit(
      normalizeSmartRouterConfigForWrite({
        ...values,
        recovery: { ...recovery, ...patch },
      }),
    );
  };

  const fastOn = policy.codexFast.enabled;
  const recoveryOn = recovery.enabled;
  const unifiedWaitMinutes = resolveUnifiedWaitMinutes(recovery);
  const nowMs = Date.now();
  const activeEarlyReset = resolveActiveCodexEarlyReset({
    policy: policy.codexFast,
    nowMs,
  });
  const earlyResetActive = activeEarlyReset.active && Boolean(policy.codexFast.earlyResetAt);

  const activateEarlyReset = (resetIso: string) => {
    saveFast("codexFast.earlyResetAt", {
      earlyResetAt: resetIso,
      earlyResetDeclaredAt: new Date().toISOString(),
    });
  };
  const clearEarlyReset = () => {
    saveFast("codexFast.earlyResetAt", {
      earlyResetAt: undefined,
      earlyResetDeclaredAt: undefined,
    });
  };

  return (
    <>
      <View style={{ gap: 8 }}>
        <SettingsCard>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="展开或收起配额与恢复策略"
            accessibilityState={{ expanded }}
            onPress={() => setExpanded((v) => !v)}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              paddingHorizontal: compact ? 14 : 16,
              paddingVertical: 10,
              minHeight: compact ? 48 : 42,
              gap: 10,
              opacity: pressed ? 0.7 : 1,
            })}
          >
            <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
              <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
                <Text style={{ color: colors.foreground, fontSize: type.sm, fontWeight: "600" }}>
                  配额与恢复策略
                </Text>
                {meteredFallbackEnabled ? (
                  <Badge theme={theme} label="已开启按量兜底" tone="warning" />
                ) : (
                  <Badge theme={theme} label="严格订阅优先" tone="muted" />
                )}
              </View>
              <Text style={{ color: colors.foregroundMuted, fontSize: type.caption, lineHeight: 17 }}>
                {summarizePolicy(values)}
              </Text>
            </View>
            <Icon
              name={expanded ? "ChevronUp" : "ChevronDown"}
              size={15}
              color={colors.foregroundMuted}
            />
          </Pressable>
        </SettingsCard>

        {expanded ? (
          <View style={{ gap: 8 }}>
            <GroupLabel theme={theme}>订阅熔断与兜底保护</GroupLabel>
            <SettingsCard>
              <SettingsSelect
                label="周额度熔断线"
                hint="订阅本周（及 OMP Ultra 月度）用到这条线后，新会话不再选它"
                value={String(policy.weeklyCutoffPct)}
                options={presetOptions([80, 85, 90, 95, 98, 100], policy.weeklyCutoffPct, pct)}
                onValueChange={(next) => savePolicy("weeklyCutoffPct", { weeklyCutoffPct: Number(next) })}
                disabled={saving}
                error={errorFor("weeklyCutoffPct")}
              />
              <SettingsSelect
                label="5 小时额度熔断线"
                hint="5 小时窗口用到这条线后，暂时不选它"
                value={String(policy.sessionCutoffPct)}
                options={presetOptions([80, 90, 95, 98, 100], policy.sessionCutoffPct, pct)}
                onValueChange={(next) => savePolicy("sessionCutoffPct", { sessionCutoffPct: Number(next) })}
                disabled={saving}
                error={errorFor("sessionCutoffPct")}
              />
              <SettingsSelect
                label="快过期的判定"
                hint="距周重置不超过这个时长、且还有余量的订阅优先用"
                value={String(policy.expiringWindowHours)}
                options={presetOptions([6, 12, 24, 36, 48, 72], policy.expiringWindowHours, formatHours)}
                onValueChange={(next) => savePolicy("expiringWindowHours", { expiringWindowHours: Number(next) })}
                disabled={saving}
                error={errorFor("expiringWindowHours")}
              />
              <SettingsSelect
                label="快过期至少还剩"
                hint="余量高于这个比例才算快过期，避免为零头抢优先"
                value={String(policy.expiringMinRemainingPct)}
                options={presetOptions([0, 2, 5, 10, 20], policy.expiringMinRemainingPct, pct)}
                onValueChange={(next) => savePolicy("expiringMinRemainingPct", { expiringMinRemainingPct: Number(next) })}
                disabled={saving}
                error={errorFor("expiringMinRemainingPct")}
              />
              <SettingsSwitch
                label="隔离 Free 与纯 credits 账户"
                hint="自动隔离 Free 计划与无订阅额度的 credits 账户；含 credits 的付费订阅正常按熔断线路由，需消耗 credits 时请在对应账号菜单单独开启"
                value={policy.excludeFreePlans}
                onValueChange={(next) => savePolicy("excludeFreePlans", { excludeFreePlans: next })}
                disabled={saving}
                error={errorFor("excludeFreePlans")}
              />
              <SettingsSwitch
                label="官方状态页感知与重大故障避让"
                hint="按核心组件查看 OpenAI、Anthropic 和 Google 的官方状态。轻微降级时仍按原顺位使用，临期备选不提前。重大故障时优先用其他健康订阅。"
                value={policy.providerStatus.enabled}
                onValueChange={(next) =>
                  savePolicy("providerStatus", {
                    providerStatus: { ...policy.providerStatus, enabled: next },
                  })
                }
                disabled={saving}
                error={errorFor("providerStatus")}
              />
              <SettingsSelect<ExhaustionBehavior>
                label="订阅全部用尽时"
                hint={EXHAUSTION_HINT[policy.exhaustionBehavior]}
                value={policy.exhaustionBehavior}
                options={EXHAUSTION_OPTIONS}
                onValueChange={(next) => savePolicy("exhaustionBehavior", { exhaustionBehavior: next })}
                disabled={saving}
                error={errorFor("exhaustionBehavior")}
              />
              {meteredFallbackEnabled ? (
                <View style={{ paddingHorizontal: compact ? 14 : 16, paddingBottom: 12 }}>
                  <Notice theme={theme} tone="warning" icon="TriangleAlert">
                    当前已开启「改用兜底层」：所有订阅触达熔断线后，新建会话可能自动路由至按量 API 槽位并产生按量费用（会话中途自动切模仍受严格保护）。
                  </Notice>
                </View>
              ) : null}
            </SettingsCard>

            <GroupLabel theme={theme}>会话执行与等待保护</GroupLabel>
            <SettingsCard>
              <SettingsSwitch
                label="无人值守模式保护"
                hint="派发、定时和 Bot 委派的任务即使传入 Plan 也会免审批执行。手动新建会话保留你选的模式。直连时若未选模式，默认免审批。后台辅助任务和标记 smart-router.keepMode 的会话除外"
                value={policy.nativeUnattendedModeGuard}
                onValueChange={(next) =>
                  savePolicy("nativeUnattendedModeGuard", { nativeUnattendedModeGuard: next })
                }
                disabled={saving}
                error={errorFor("nativeUnattendedModeGuard")}
              />
              <SettingsSwitch
                label="Claude 免审批对齐复合 rm"
                hint="仅对本机原生 Claude 的 bypassPermissions 会话生效：复合命令（如 cd && rm）因 Claude 自带删除路径安全检查弹窗，且全部可读本地 Claude 配置无 permissions.ask 与 PreToolUse 钩子时自动放行；含任意 ask 规则、钩子、自定义设置覆盖或标记 smart-router.keepMode 时保守跳过"
                value={policy.claudeBypassCompoundRemoval}
                onValueChange={(next) =>
                  savePolicy("claudeBypassCompoundRemoval", { claudeBypassCompoundRemoval: next })
                }
                disabled={saving}
                error={errorFor("claudeBypassCompoundRemoval")}
              />
              <SettingsSwitch
                label="禁用 Antigravity 内置 schedule"
                hint="在 macOS/Linux 上通过 Antigravity PreToolUse 钩子从工具层拦截 Paseo 会话中的内置 schedule（同时覆盖既有常驻会话与新建会话，避免锁住 ACP 回合并卡住子代理回调与 send_agent_prompt 来信）；并为新建会话注入等待提示。不改非 Paseo 会话，不影响 run_command 与人工排队"
                value={policy.antigravitySubagentWaitGuard}
                onValueChange={(next) =>
                  savePolicy("antigravitySubagentWaitGuard", { antigravitySubagentWaitGuard: next })
                }
                disabled={saving}
                error={errorFor("antigravitySubagentWaitGuard")}
              />
              <SettingsSwitch
                label="流式复读与角色标签泄露熔断"
                hint="跨全部引擎实时监测活跃回合的回复与思考流：检测到未转义的系统/角色消息标签泄露或持续复读死循环时单次自动中止本轮并阻止自动重试，止损额度并防刷屏；不设字数/轮次硬上限，避免误杀正常代码、日志与讨论（单会话可用 smart-router.disableStreamGuard 豁免）"
                value={policy.streamRunawayGuard}
                onValueChange={(next) =>
                  savePolicy("streamRunawayGuard", { streamRunawayGuard: next })
                }
                disabled={saving}
                error={errorFor("streamRunawayGuard")}
              />
            </SettingsCard>

            <GroupLabel theme={theme}>Codex Fast 策略</GroupLabel>
            <SettingsCard>
              <SettingsSwitch
                label="自动管理 Codex Fast"
                hint="前台交互默认 Fast（达降档线后切标准）；后台/盈余/定时任务默认标准 1×；临期或提前重置冲刺期统一开 Fast；消耗 credits 或 persistent 长程模式始终标准档。"
                value={fastOn}
                onValueChange={(next) => saveFast("codexFast.enabled", { enabled: next })}
                disabled={saving}
                error={errorFor("codexFast.enabled")}
              />
              {fastOn ? (
                <>
                  <SettingsSelect
                    label="前台降档用量线"
                    hint="非临期窗口下，本周已用达到此比例后前台会话自动降为标准档"
                    value={String(policy.codexFast.disableUsedPct)}
                    options={presetOptions([70, 80, 85, 90, 95, 100], policy.codexFast.disableUsedPct, pct)}
                    onValueChange={(next) => saveFast("codexFast.disableUsedPct", { disableUsedPct: Number(next) })}
                    disabled={saving}
                    error={errorFor("codexFast.disableUsedPct")}
                  />
                  <View
                    style={{
                      paddingHorizontal: compact ? 14 : 16,
                      paddingVertical: 12,
                      gap: 8,
                      borderTopWidth: 1,
                      borderTopColor: colors.border,
                    }}
                  >
                    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                      <Text style={{ color: colors.foreground, fontSize: type.sm, fontWeight: "500" }}>
                        提前重置冲刺
                      </Text>
                      <Badge
                        theme={theme}
                        label={earlyResetActive ? "冲刺中" : "未开启"}
                        tone={earlyResetActive ? "accent" : "muted"}
                      />
                    </View>
                    <Text style={{ color: colors.foregroundMuted, fontSize: type.caption, lineHeight: 17 }}>
                      {earlyResetActive && policy.codexFast.earlyResetAt
                        ? `冲刺至 ${formatEarlyResetDeadline(policy.codexFast.earlyResetAt)}（到期或新周期落账后自动结束；同步驱动 Fast、临期排序、98% 放行与盈余续泵）。`
                        : "仅在平台公告提前重置时手动开启，自动联动 Fast、临期判定、98% 放行与盈余续泵。"}
                    </Text>
                    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                      <Button
                        theme={theme}
                        compact
                        label="+12 小时"
                        disabled={saving}
                        onPress={() => activateEarlyReset(new Date(Date.now() + 12 * 3_600_000).toISOString())}
                      />
                      <Button
                        theme={theme}
                        compact
                        label="+24 小时"
                        disabled={saving}
                        onPress={() => activateEarlyReset(new Date(Date.now() + 24 * 3_600_000).toISOString())}
                      />
                      <Button
                        theme={theme}
                        compact
                        label="明早 08:00"
                        disabled={saving}
                        onPress={() => activateEarlyReset(nextTomorrowMorningEightIso(Date.now()))}
                      />
                      {policy.codexFast.earlyResetAt ? (
                        <Button
                          theme={theme}
                          compact
                          variant="ghost"
                          label="清除"
                          disabled={saving}
                          onPress={clearEarlyReset}
                        />
                      ) : null}
                    </View>
                    {errorFor("codexFast.earlyResetAt") ? (
                      <Text style={{ color: colors.statusDanger, fontSize: type.caption }}>
                        {errorFor("codexFast.earlyResetAt")}
                      </Text>
                    ) : null}
                  </View>
                </>
              ) : null}
            </SettingsCard>

            <GroupLabel theme={theme}>会话中断后</GroupLabel>
            <SettingsCard>
              <SettingsSwitch
                label="自动恢复中断的会话"
                hint="额度用尽、进程退出或连接中断后自动接着做"
                value={recoveryOn}
                onValueChange={(next) => saveRecovery("enabled", { enabled: next })}
                disabled={saving}
                error={errorFor("enabled")}
              />
              {recoveryOn ? (
                <>
                  <SettingsSelect
                    label="等待超过多久切换或交办"
                    hint={
                      recovery.routeFailoverEnabled
                        ? "短于此时长原地等重置以保留缓存；更长等待会优先自动切模，无可用候选时交给 Bot。单条路由可在编辑弹窗内覆盖「限额切模耐心」。"
                        : "短于此时长原地等重置以保留缓存；当前已关闭自动切模，超过此时长将直接交给 Bot 决定。单条路由可在编辑弹窗内覆盖「限额切模耐心」。"
                    }
                    value={String(unifiedWaitMinutes)}
                    options={presetOptions(UNIFIED_WAIT_PRESET_MINUTES, unifiedWaitMinutes, formatDurationMinutes)}
                    onValueChange={(next) =>
                      saveRecovery("routeFailoverMinWaitMinutes", { routeFailoverMinWaitMinutes: Number(next) })
                    }
                    disabled={saving}
                    error={errorFor("routeFailoverMinWaitMinutes")}
                  />
                  <SettingsSwitch
                    label="额度用尽时自动切模"
                    hint="超出上方等待时长时，路由会话切到同路由健康候选，直连会话尝试切到同家族兄弟订阅（不跨模型族）"
                    value={recovery.routeFailoverEnabled}
                    onValueChange={(next) => saveRecovery("routeFailoverEnabled", { routeFailoverEnabled: next })}
                    disabled={saving}
                    error={errorFor("routeFailoverEnabled")}
                  />
                  <SettingsSwitch
                    label="Pi 订阅失效时切回 Antigravity"
                    hint="Pi 的 Google AI Ultra 登录过期或月度额度用尽时，自动切到 Antigravity 继续"
                    value={recovery.piFallbackEnabled}
                    onValueChange={(next) => saveRecovery("piFallbackEnabled", { piFallbackEnabled: next })}
                    disabled={saving}
                    error={errorFor("piFallbackEnabled")}
                  />
                  <SettingsSwitch
                    label="瞬时故障自动重试"
                    hint="进程退出、连接断开或上游 5xx 后自动重试，最多 2 次"
                    value={recovery.errorRetryEnabled}
                    onValueChange={(next) => saveRecovery("errorRetryEnabled", { errorRetryEnabled: next })}
                    disabled={saving}
                    error={errorFor("errorRetryEnabled")}
                  />
                </>
              ) : null}
            </SettingsCard>

            <GroupLabel theme={theme}>交给 Bot 处理</GroupLabel>
            <SettingsCard>
              <SettingsAction
                label="附加说明"
                hint={botHandoff.handoffGuidance.trim() ? botHandoff.handoffGuidance.trim().slice(0, 80) : "未填写，Bot 会按实时配额自行判断"}
                actionLabel="编辑"
                onPress={() => setGuidanceOpen(true)}
                disabled={saving}
              />
              {botHandoff.botRules.map((rule) => (
                <SettingsAction
                  key={rule.key}
                  label={rule.label || rule.key}
                  hint={describeRule(rule)}
                  actionLabel="编辑"
                  onPress={() => setRuleEditor({ rule })}
                  disabled={saving}
                />
              ))}
              <SettingsAction
                label={botHandoff.botRules.length > 0 ? "添加接管规则" : "按项目指定 Bot"}
                hint={botHandoff.botRules.length > 0 ? undefined : "未设置时交给发起会话的 Bot 或主 Bot"}
                actionLabel="添加"
                onPress={() => setRuleEditor({ rule: null })}
                disabled={saving}
              />
            </SettingsCard>
          </View>
        ) : null}
      </View>

      {guidanceOpen ? (
        <GuidanceEditor
          theme={theme}
          compact={compact}
          initial={botHandoff.handoffGuidance}
          saving={saving}
          onClose={() => setGuidanceOpen(false)}
          onSave={(text) =>
            commit({ ...values, botHandoff: { ...botHandoff, handoffGuidance: text } }, "已保存附加说明")
          }
        />
      ) : null}
      {ruleEditor ? (
        <BotRuleEditor
          theme={theme}
          compact={compact}
          rule={ruleEditor.rule}
          rules={botHandoff.botRules}
          saving={saving}
          onClose={() => setRuleEditor(null)}
          onSave={(rule) => {
            const existing = botHandoff.botRules.some((r) => r.key === ruleEditor.rule?.key);
            const botRules = existing
              ? botHandoff.botRules.map((r) => (r.key === ruleEditor.rule?.key ? rule : r))
              : [...botHandoff.botRules, rule];
            return commit({ ...values, botHandoff: { ...botHandoff, botRules } }, "已保存接管规则");
          }}
          onDelete={(key) =>
            commit(
              { ...values, botHandoff: { ...botHandoff, botRules: botHandoff.botRules.filter((r) => r.key !== key) } },
              "已删除接管规则",
            )
          }
        />
      ) : null}
    </>
  );
}
