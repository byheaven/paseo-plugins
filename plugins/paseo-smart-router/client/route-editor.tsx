import {
  Icon,
  Modal,
  ProviderIcon,
  ScrollView,
  SettingsCard,
  SettingsInput,
  SettingsSelect,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  isFamilyDisabled,
  resolveProviderBaseFamily,
  type ProviderRuntimeMeta,
} from "../shared/provider-family";
import type { CandidatePreview, HostProviderCatalogEntry } from "../shared/rpc";
import {
  resolveUnifiedWaitMinutes,
  type RouteFailoverPolicy,
  type RouteTier,
  type SmartRouteConfig,
  type SmartRouterConfig,
} from "../shared/settings";
import {
  UNIFIED_WAIT_PRESET_MINUTES,
  comparableRouteDraft,
  deriveRouteId,
  failoverPolicyToSelectValue,
  moveItem,
  moveRouteToFront,
  sameValue,
  selectValueToFailoverPolicy,
  suggestCandidate,
  upsertRoute,
  validateRouteDraft,
  type CandidateDraft,
  type RouteDraft,
  type RouteDraftField,
} from "./config-edit";
import {
  STRATEGY_HINT,
  STRATEGY_OPTIONS,
  TIER_LABEL,
  TIER_OPTIONS,
  candidateHealth,
  formatDurationMinutes,
  modelLabel,
  providerLabel,
} from "./format";
import { Badge, Button, Field, IconButton, Notice, Segmented, TextField } from "./primitives";
import { WinnerBlock } from "./route-card";
import { tint, typeScale, type Theme } from "./theme";
import { useRouterPreview } from "./use-router-preview";

const CUSTOM = "__custom__";
const ENGINE_DEFAULT = "__default__";

type Option = { value: string; label: string };

function providerOptions(
  providers: readonly HostProviderCatalogEntry[],
  current: string,
  customProfileIds?: ReadonlySet<string>,
): Option[] {
  const options: Option[] = providers
    .filter(
      (entry) =>
        entry.id === current ||
        customProfileIds?.has(entry.id) === true ||
        (!entry.disabled && entry.available),
    )
    .map((entry) => {
      const clean = providerLabel(providers, entry.id);
      return {
        value: entry.id,
        label: entry.disabled
          ? `${clean}（本机已禁用）`
          : entry.available
            ? clean
            : `${clean}（不可用）`,
      };
    });
  if (current && !options.some((entry) => entry.value === current)) {
    options.push({ value: current, label: `${providerLabel(providers, current)}（本机未安装）` });
  }
  options.push({ value: CUSTOM, label: "手动输入…" });
  return options;
}

function listOptions(
  items: readonly { id: string; label: string }[],
  current: string,
  missingSuffix: string,
): Option[] {
  const options: Option[] = items.map((item) => ({
    value: item.id,
    label: item.label === item.id ? item.id : `${item.label}`,
  }));
  if (current && !items.some((item) => item.id === current)) {
    options.push({ value: current, label: `${current}（${missingSuffix}）` });
  }
  return options;
}

function failoverPolicyOptions(
  globalWaitMinutes: number,
  current: RouteFailoverPolicy,
): Option[] {
  const globalLabel =
    globalWaitMinutes <= 0
      ? "跟随全局（当前立即）"
      : `跟随全局（当前 ${formatDurationMinutes(globalWaitMinutes)}）`;
  const presets: number[] = [...UNIFIED_WAIT_PRESET_MINUTES];
  if (current.mode === "custom" && !presets.includes(current.minWaitMinutes)) {
    presets.push(current.minWaitMinutes);
    presets.sort((a, b) => a - b);
  }
  return [
    { value: "inherit", label: globalLabel },
    { value: "wait_only", label: "仅等重置（不自动降级）" },
    ...presets.map((minutes) => ({
      value: `custom:${minutes}`,
      label: minutes === 0 ? "不等待（立即切换）" : formatDurationMinutes(minutes),
    })),
  ];
}

function failoverPolicyHint(policy: RouteFailoverPolicy, globalWaitMinutes: number): string {
  if (policy.mode === "wait_only") {
    return "5 小时限额原地等重置，不自动降级以保留主力质量；周限额或未知长时限额仍会交由 Bot 评估，并附不降级提示。";
  }
  if (policy.mode === "custom") {
    return policy.minWaitMinutes <= 0
      ? "此路由不等待重置，遇到限额后立即尝试同路由切模，无可用候选时交给 Bot"
      : `覆盖全局耐心：短于 ${formatDurationMinutes(policy.minWaitMinutes)} 时原地等重置保缓存，更长等待自动切模或交给 Bot`;
  }
  return globalWaitMinutes <= 0
    ? "跟随全局策略（当前不等待，限额后立即尝试切模或交办）"
    : `跟随全局策略（当前 ${formatDurationMinutes(globalWaitMinutes)}）：短于此时长原地等重置保缓存，更长等待自动切模或交给 Bot`;
}

function CandidateEditor({
  theme,
  compact,
  index,
  count,
  candidate,
  providers,
  customProfileIds,
  evaluation,
  expanded,
  invalid,
  onToggle,
  onChange,
  onMove,
  onRemove,
}: {
  theme: Theme;
  compact: boolean;
  index: number;
  count: number;
  candidate: CandidateDraft;
  providers: readonly HostProviderCatalogEntry[];
  customProfileIds?: ReadonlySet<string>;
  evaluation: CandidatePreview | null;
  expanded: boolean;
  invalid: boolean;
  onToggle(): void;
  onChange(patch: Partial<CandidateDraft>): void;
  onMove(offset: -1 | 1): void;
  onRemove(): void;
}) {
  const { colors } = theme;
  const type = typeScale(theme);
  const catalog = providers.find((entry) => entry.id === candidate.provider) ?? null;
  const [manualProvider, setManualProvider] = useState(
    () => providers.length > 0 && candidate.provider !== "" && catalog === null,
  );
  const [manualModel, setManualModel] = useState(false);
  const health = evaluation ? candidateHealth(evaluation.status) : null;
  const showProviderInput = manualProvider || providers.length === 0;
  const models = catalog?.models ?? [];
  const showModelInput = manualModel || models.length === 0;

  const selectProvider = (value: string) => {
    if (value === CUSTOM) {
      setManualProvider(true);
      return;
    }
    const next = providers.find((entry) => entry.id === value);
    setManualModel(false);
    onChange({
      provider: value,
      model:
        next && next.models.length > 0
          ? next.models.some((m) => m.id === candidate.model)
            ? candidate.model
            : next.models[0]!.id
          : "",
      modeId: next?.modes.some((m) => m.id === candidate.modeId) ? candidate.modeId : "",
      thinkingOptionId: next?.thinkingOptions.some((t) => t.id === candidate.thinkingOptionId)
        ? candidate.thinkingOptionId
        : "",
    });
  };

  const title = candidate.model
    ? modelLabel(providers, candidate.provider, candidate.model)
    : "未选择模型";

  return (
    <View
      style={{
        borderRadius: 10,
        borderWidth: 1,
        borderColor: invalid ? colors.statusDanger : expanded ? colors.border : colors.border,
        backgroundColor: expanded ? colors.surface1 : colors.surface0,
        overflow: "hidden",
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", paddingRight: 6 }}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`第 ${index + 1} 个候选，${providerLabel(providers, candidate.provider)} ${title}，${expanded ? "收起" : "展开编辑"}`}
          accessibilityState={{ expanded }}
          onPress={onToggle}
          style={{
            flex: 1,
            minWidth: 0,
            flexDirection: "row",
            alignItems: "center",
            gap: 10,
            paddingVertical: compact ? 12 : 10,
            paddingLeft: 12,
          }}
        >
          <Icon name={expanded ? "ChevronDown" : "ChevronRight"} size={14} color={colors.foregroundMuted} />
          <ProviderIcon provider={candidate.provider || "unknown"} size={15} color={colors.foreground} />
          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            <Text
              numberOfLines={1}
              style={{
                color: candidate.model ? colors.foreground : colors.foregroundMuted,
                fontSize: type.sm,
                fontWeight: "600",
              }}
            >
              {title}
            </Text>
            <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: type.caption }}>
              {[TIER_LABEL[candidate.tier], candidate.provider ? providerLabel(providers, candidate.provider) : "未选择引擎"].join(" · ")}
            </Text>
          </View>
          {!candidate.enabled ? (
            <Badge theme={theme} label="已停用" />
          ) : health && evaluation?.status !== "healthy" ? (
            <Badge theme={theme} label={health.label} tone={health.tone} />
          ) : null}
        </Pressable>
        <IconButton theme={theme} compact={compact} icon="ArrowUp" label="上移" disabled={index === 0} onPress={() => onMove(-1)} />
        <IconButton theme={theme} compact={compact} icon="ArrowDown" label="下移" disabled={index === count - 1} onPress={() => onMove(1)} />
        <IconButton theme={theme} compact={compact} icon="Trash2" label="删除候选" onPress={onRemove} />
      </View>

      {expanded ? (
        <View style={{ paddingHorizontal: 12, paddingBottom: 12, gap: 12 }}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: type.caption + 0.5 }}>所在层级</Text>
            <Segmented<RouteTier>
              theme={theme}
              compact={compact}
              value={candidate.tier}
              options={TIER_OPTIONS}
              accessibilityLabel="候选层级"
              onChange={(tier) => onChange({ tier })}
            />
          </View>
          <SettingsCard>
            {showProviderInput ? (
              <SettingsInput
                key={`${candidate.key}:provider-input`}
                label="引擎"
                hint={providers.length > 0 ? "填写引擎 ID，例如 codex、claude" : "读取不到本机引擎列表，请手动填写引擎 ID"}
                initialValue={candidate.provider}
                placeholder="codex"
                onChangeText={(text) => onChange({ provider: text.trim() })}
              />
            ) : (
              <SettingsSelect
                label="引擎"
                value={candidate.provider || CUSTOM}
                options={providerOptions(providers, candidate.provider, customProfileIds)}
                onValueChange={selectProvider}
              />
            )}
            {showModelInput ? (
              <SettingsInput
                key={`${candidate.key}:${candidate.provider}:model-input`}
                label="模型"
                hint={models.length > 0 ? undefined : "这个引擎没有提供模型列表，请手动填写模型 ID"}
                initialValue={candidate.model}
                placeholder="模型 ID"
                onChangeText={(text) => onChange({ model: text.trim() })}
              />
            ) : (
              <SettingsSelect
                label="模型"
                value={candidate.model || CUSTOM}
                options={[...listOptions(models, candidate.model, "不在本机列表"), { value: CUSTOM, label: "手动输入…" }]}
                onValueChange={(value) => {
                  if (value === CUSTOM) setManualModel(true);
                  else onChange({ model: value });
                }}
              />
            )}
            {catalog && catalog.thinkingOptions.length > 0 ? (
              <SettingsSelect
                label="思考强度"
                value={candidate.thinkingOptionId || ENGINE_DEFAULT}
                options={[
                  { value: ENGINE_DEFAULT, label: "引擎默认" },
                  ...listOptions(catalog.thinkingOptions, candidate.thinkingOptionId, "不在本机列表"),
                ]}
                onValueChange={(value) =>
                  onChange({ thinkingOptionId: value === ENGINE_DEFAULT ? "" : value })
                }
              />
            ) : null}
            {catalog && catalog.modes.length > 0 ? (
              <SettingsSelect
                label="模式"
                value={candidate.modeId || ENGINE_DEFAULT}
                options={[
                  { value: ENGINE_DEFAULT, label: "引擎默认" },
                  ...listOptions(catalog.modes, candidate.modeId, "不在本机列表"),
                ]}
                onValueChange={(value) => onChange({ modeId: value === ENGINE_DEFAULT ? "" : value })}
              />
            ) : null}
            <SettingsSwitch
              label="参与路由"
              hint={candidate.providerOptions ? "关闭后保留配置但不会被选中。这个候选带有 JSON 自定义参数，会原样保留" : "关闭后保留配置，但不会被选中"}
              value={candidate.enabled}
              onValueChange={(enabled) => onChange({ enabled })}
            />
          </SettingsCard>
          {evaluation?.skipReason ? (
            <Text style={{ color: colors.foregroundMuted, fontSize: type.caption + 0.5, lineHeight: 18 }}>
              {`当前试算：${evaluation.skipReason}`}
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

export function RouteEditor({
  theme,
  compact,
  hostId = "local",
  initialDraft,
  config,
  providers,
  providerProfiles = [],
  saving,
  saveError,
  onSave,
  onDelete,
  onClose,
}: {
  theme: Theme;
  compact: boolean;
  hostId?: string;
  initialDraft: RouteDraft;
  config: SmartRouterConfig;
  providers: readonly HostProviderCatalogEntry[];
  providerProfiles?: readonly ProviderRuntimeMeta[];
  saving: boolean;
  saveError: string | null;
  onSave(next: SmartRouterConfig, route: SmartRouteConfig): Promise<boolean>;
  onDelete(routeId: string): Promise<boolean>;
  onClose(): void;
}) {
  const { colors } = theme;
  const type = typeScale(theme);
  const [draft, setDraft] = useState(initialDraft);
  const [makeDefault, setMakeDefault] = useState(false);
  const [expandedKey, setExpandedKey] = useState<string | null>(() =>
    initialDraft.originalId === null ? (initialDraft.candidates[0]?.key ?? null) : null,
  );
  const [attempted, setAttempted] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const isNew = draft.originalId === null;
  const isDefault = !isNew && config.routes[0]?.id === draft.originalId;
  const globalWaitMinutes = resolveUnifiedWaitMinutes(config.recovery);
  const otherIds = config.routes.filter((r) => r.id !== draft.originalId).map((r) => r.id);
  const validation = useMemo(
    () => validateRouteDraft(draft, config.routes),
    [draft, config.routes],
  );
  const dirty = !sameValue(
    comparableRouteDraft(draft, makeDefault),
    comparableRouteDraft(initialDraft, false),
  );

  const draftConfig = useMemo(() => {
    if (!validation.ok) return null;
    const next = upsertRoute(config, draft.originalId, validation.route);
    return makeDefault ? moveRouteToFront(next, validation.route.id) : next;
  }, [validation, config, draft.originalId, makeDefault]);
  const preview = useRouterPreview(draftConfig, { hostId, debounceMs: 450 });
  const routePreview =
    validation.ok && preview.data
      ? (preview.data.routes.find((route) => route.routeId === validation.route.id) ?? null)
      : null;
  const effectiveDisabledFamilies = preview.data?.disabledFamilies ?? config.cluster.disabledFamilies;
  const effectiveProfiles = preview.data?.providerProfiles?.length
    ? preview.data.providerProfiles
    : providerProfiles;
  const customProfileIds = useMemo(
    () => new Set(effectiveProfiles.filter((p) => p.isCustomProfile).map((p) => p.id)),
    [effectiveProfiles],
  );
  const rawCatalog = preview.data?.providers.length ? preview.data.providers : providers;
  const catalog = useMemo(() => {
    const mapped = rawCatalog.map((entry) =>
      isFamilyDisabled(
        resolveProviderBaseFamily(entry.id, effectiveProfiles),
        effectiveDisabledFamilies,
      )
        ? { ...entry, disabled: true, available: false }
        : entry,
    );
    const seenIds = new Set(mapped.map((entry) => entry.id));
    // Include enabled custom slots from `providerProfiles` even before the host catalog snapshot
    // picks them up (marked unavailable so `suggestCandidate` never auto-selects them, #17).
    for (const prof of effectiveProfiles) {
      if (!prof.isCustomProfile || seenIds.has(prof.id)) continue;
      const famDisabled =
        prof.familyDisabledOnHost === true ||
        isFamilyDisabled(prof.baseFamily, effectiveDisabledFamilies);
      mapped.push({
        id: prof.id,
        label: prof.label,
        available: false,
        disabled: !prof.enabled || famDisabled,
        models: [],
        modes: [],
        thinkingOptions: [],
      });
      seenIds.add(prof.id);
    }
    return mapped;
  }, [rawCatalog, effectiveProfiles, effectiveDisabledFamilies]);

  const update = (patch: Partial<RouteDraft>) => {
    setConfirmDiscard(false);
    setDraft((current) => {
      const next = { ...current, ...patch };
      if (patch.name !== undefined && !current.idEdited) {
        next.id = deriveRouteId(patch.name, otherIds);
      }
      return next;
    });
  };

  const updateCandidate = (key: string, patch: Partial<CandidateDraft>) => {
    setConfirmDiscard(false);
    setDraft((current) => ({
      ...current,
      candidates: current.candidates.map((c) => (c.key === key ? { ...c, ...patch } : c)),
    }));
  };

  const addCandidate = () => {
    const used = new Set(draft.candidates.map((c) => c.provider));
    const fresh = catalog.filter((entry) => !used.has(entry.id));
    const last = draft.candidates[draft.candidates.length - 1];
    const candidate = suggestCandidate(
      fresh.length > 0 ? fresh : catalog,
      last?.tier ?? "primary",
      effectiveDisabledFamilies,
    );
    setDraft((current) => ({ ...current, candidates: [...current.candidates, candidate] }));
    setExpandedKey(candidate.key);
  };

  const requestClose = () => {
    if (dirty && !confirmDiscard) {
      setConfirmDiscard(true);
      return;
    }
    onClose();
  };

  const save = async () => {
    setAttempted(true);
    if (!validation.ok || !draftConfig) {
      if (!validation.ok && validation.candidateIndex !== undefined) {
        setExpandedKey(draft.candidates[validation.candidateIndex]?.key ?? null);
      }
      return;
    }
    const ok = await onSave(draftConfig, validation.route);
    if (ok) onClose();
  };

  const remove = async () => {
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    if (draft.originalId && (await onDelete(draft.originalId))) onClose();
  };

  const fieldError = (field: RouteDraftField) =>
    attempted && !validation.ok && validation.field === field && validation.candidateIndex === undefined
      ? validation.message
      : null;

  const footerError = attempted ? (validation.ok ? saveError : validation.message) : null;

  return (
    <Modal
      title={isNew ? "新建路由" : `编辑路由 · ${initialDraft.name}`}
      icon={<Icon name="GitBranch" size={16} color={colors.foreground} />}
      open
      onOpenChange={(open) => {
        if (!open) requestClose();
      }}
    >
      <Modal.Content scrollable={false} contentContainerStyle={{ padding: 0, gap: 0 }}>
        <View style={{ flexShrink: 1, minHeight: 0 }}>
          <ScrollView
            style={{ flexGrow: 0, flexShrink: 1, minHeight: 0 }}
            contentContainerStyle={{ padding: compact ? 16 : 20, paddingBottom: 28, gap: 20 }}
            keyboardShouldPersistTaps="handled"
          >
            <View style={{ gap: 8 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <Icon name="FlaskConical" size={13} color={colors.foregroundMuted} />
                <Text style={{ color: colors.foregroundMuted, fontSize: type.caption + 0.5, flex: 1 }}>
                  {preview.pending && validation.ok ? "按实时配额试算中…" : "按当前草稿和实时配额试算"}
                </Text>
              </View>
              {!validation.ok ? (
                <View style={{ padding: 12, borderRadius: 8, backgroundColor: colors.surface2 }}>
                  <Text style={{ color: colors.foregroundMuted, fontSize: type.caption + 0.5 }}>
                    填好名称和候选引擎后，这里会显示新会话将用到的模型
                  </Text>
                </View>
              ) : routePreview && !routePreview.ok ? (
                <Notice theme={theme} tone="danger" icon="CircleAlert">
                  {routePreview.error ?? "按这个草稿选不出可用引擎"}
                </Notice>
              ) : routePreview?.winner ? (
                <WinnerBlock
                  theme={theme}
                  winner={routePreview.winner}
                  providers={catalog}
                  fastValue={config.policy.codexFast.fastValue}
                />
              ) : preview.error ? (
                <Notice theme={theme} tone="warning" icon="TriangleAlert">
                  {`暂时无法试算：${preview.error}`}
                </Notice>
              ) : (
                <View style={{ padding: 12, borderRadius: 8, backgroundColor: tint(colors.accent, 0.06, colors.surface2) }}>
                  <Text style={{ color: colors.foregroundMuted, fontSize: type.caption + 0.5 }}>正在试算…</Text>
                </View>
              )}
            </View>

            <Field theme={theme} label="名称" error={fieldError("name")}>
              <TextField
                theme={theme}
                compact={compact}
                invalid={fieldError("name") !== null}
                value={draft.name}
                maxLength={64}
                placeholder="例如：日常编码"
                onChangeText={(name) => update({ name })}
              />
            </Field>

            <Field
              theme={theme}
              label="路由 ID"
              error={fieldError("id")}
              hint={
                isNew
                  ? "计划任务和 create_agent 用 smart-router/<ID> 指定这条路由，默认随名称生成"
                  : "改动后，引用旧 ID 的计划任务需要同步更新"
              }
            >
              <TextField
                theme={theme}
                compact={compact}
                monospace
                invalid={fieldError("id") !== null}
                value={draft.id}
                maxLength={64}
                placeholder="daily-coding"
                onChangeText={(id) => update({ id: id.trim(), idEdited: true })}
              />
            </Field>

            <Field theme={theme} label="说明" hint="可选，会显示在引擎选择列表里" error={fieldError("description")}>
              <TextField
                theme={theme}
                compact={compact}
                multiline
                minHeight={56}
                value={draft.description}
                maxLength={240}
                placeholder="这条路由适合做什么"
                onChangeText={(description) => update({ description })}
              />
            </Field>

            <Field theme={theme} label="同层挑选方式" hint={STRATEGY_HINT[draft.strategy]}>
              <Segmented
                theme={theme}
                compact={compact}
                value={draft.strategy}
                options={STRATEGY_OPTIONS}
                accessibilityLabel="同层挑选方式"
                onChange={(strategy) => update({ strategy })}
              />
            </Field>

            <Field
              theme={theme}
              label="候选引擎"
              hint="先在主力里挑；主力都不可用时降到备选，最后才用兜底"
              error={fieldError("candidates")}
            >
              <View style={{ gap: 8 }}>
                {draft.candidates.map((candidate, index) => {
                  const evaluation = routePreview?.candidates[index] ?? null;
                  return (
                    <CandidateEditor
                      key={candidate.key}
                      theme={theme}
                      compact={compact}
                      index={index}
                      count={draft.candidates.length}
                      candidate={candidate}
                      providers={catalog}
                      customProfileIds={customProfileIds}
                      evaluation={
                        evaluation &&
                        evaluation.provider === candidate.provider &&
                        evaluation.model === candidate.model
                          ? evaluation
                          : null
                      }
                      expanded={expandedKey === candidate.key}
                      invalid={attempted && !validation.ok && validation.candidateIndex === index}
                      onToggle={() => setExpandedKey((current) => (current === candidate.key ? null : candidate.key))}
                      onChange={(patch) => updateCandidate(candidate.key, patch)}
                      onMove={(offset) =>
                        setDraft((current) => ({
                          ...current,
                          candidates: moveItem(current.candidates, index, index + offset),
                        }))
                      }
                      onRemove={() =>
                        setDraft((current) => ({
                          ...current,
                          candidates: current.candidates.filter((c) => c.key !== candidate.key),
                        }))
                      }
                    />
                  );
                })}
                <View style={{ flexDirection: "row" }}>
                  <Button theme={theme} compact={compact} icon="Plus" label="添加候选" onPress={addCandidate} />
                </View>
              </View>
            </Field>

            <SettingsCard>
              <SettingsSelect
                label="限额切模耐心"
                hint={failoverPolicyHint(draft.failoverPolicy, globalWaitMinutes)}
                value={failoverPolicyToSelectValue(draft.failoverPolicy)}
                options={failoverPolicyOptions(globalWaitMinutes, draft.failoverPolicy)}
                onValueChange={(value) => update({ failoverPolicy: selectValueToFailoverPolicy(value) })}
                error={fieldError("failoverPolicy")}
              />
              {!isDefault ? (
                <SettingsSwitch
                  label="设为默认路由"
                  hint="选 Smart Router 但没指定路由时使用这一条"
                  value={makeDefault}
                  onValueChange={setMakeDefault}
                />
              ) : null}
            </SettingsCard>

            {isDefault ? (
              <Text style={{ color: colors.foregroundMuted, fontSize: type.caption + 0.5, lineHeight: 18 }}>
                这是默认路由：选 Smart Router 但没指定路由时使用它。
              </Text>
            ) : null}
          </ScrollView>

          <View
            style={{
              gap: 10,
              paddingHorizontal: compact ? 16 : 20,
              paddingVertical: 14,
              borderTopWidth: 1,
              borderTopColor: colors.border,
              backgroundColor: colors.surface0,
            }}
          >
            {confirmDiscard ? (
              <Notice
                theme={theme}
                tone="warning"
                icon="TriangleAlert"
                action={
                  <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
                    <Button theme={theme} compact={compact} label="继续编辑" onPress={() => setConfirmDiscard(false)} />
                    <Button theme={theme} compact={compact} variant="danger" label="放弃修改" onPress={onClose} />
                  </View>
                }
              >
                还有没保存的修改，关闭后会丢失。
              </Notice>
            ) : footerError ? (
              <Text style={{ color: colors.statusDanger, fontSize: type.caption + 0.5, lineHeight: 18 }}>
                {footerError}
              </Text>
            ) : null}
            <View
              style={{
                flexDirection: compact ? "column-reverse" : "row",
                alignItems: compact ? "stretch" : "center",
                gap: 8,
              }}
            >
              {!isNew ? (
                <Button
                  theme={theme}
                  compact={compact}
                  variant={confirmDelete ? "danger" : "ghost"}
                  icon="Trash2"
                  label={confirmDelete ? "确认删除路由" : "删除路由"}
                  disabled={saving}
                  onPress={() => void remove()}
                />
              ) : null}
              <View style={{ flex: compact ? undefined : 1 }} />
              <Button theme={theme} compact={compact} label="取消" onPress={requestClose} />
              <Button
                theme={theme}
                compact={compact}
                variant="primary"
                label={isNew ? "添加路由" : "保存"}
                busy={saving}
                busyLabel="正在保存…"
                onPress={() => void save()}
              />
            </View>
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}
