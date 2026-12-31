import { getPaseoClient } from "@getpaseo/plugin/client";
import { Icon, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import type { ResolvedCrossHostBot } from "../shared/bot-ownership";
import {
  BOT_COLOR_SWATCHES,
  BOT_PORTRAIT_SHAPES,
  MAX_BOT_RULE_FILES,
  type BotAgentConfig,
  type BotClientSummary,
  type BotPortraitShape,
} from "../shared/bots";
import { BotActionButton, BotNote, BotToggle, MONO_FONT, type BotControlTheme } from "./bot-controls";
import {
  draftErrors,
  findUnpersistedUpgradeFields,
  isHostPath,
  newBotDraft,
  normalizeDraft,
  useBotDraft,
  type BotDraft,
  type BotDraftErrors,
} from "./bot-draft";
import { errorText } from "./bot-navigation";
import { BotPortrait } from "./bot-portrait";
import { archiveBotOnHost, createBotOnHost } from "./rpc-bridge";
import { typeScale } from "./theme";

const SHAPE_LABEL: Readonly<Record<BotPortraitShape, string>> = {
  bean: "软团",
  square: "方块",
  cushion: "圆角软方",
  bun: "小馒头",
  diamond: "软菱",
  arch: "小拱门",
  riverStone: "鹅卵石",
  pudding: "小布丁",
};

const COLOR_LABEL: Readonly<Record<(typeof BOT_COLOR_SWATCHES)[number], string>> = {
  "#EC9BAD": "樱粉",
  "#F0D695": "杏黄",
  "#83CBAC": "薄荷",
  "#9BC4E2": "雾蓝",
  "#C4A8E0": "藤紫",
  "#F2B494": "陶土",
  "#A8D5BA": "嫩芽",
  "#B8C5D6": "石灰蓝",
};

function useProviderCatalog(serverId: string) {
  return useQuery({
    queryKey: ["paseo-ask-inbox", "bot-providers", serverId],
    staleTime: 60_000,
    queryFn: async () => {
      const client = getPaseoClient(serverId);
      if (!client) throw new Error("主机未连接");
      return (await client.providers.snapshot()).entries;
    },
  });
}

function FieldRow({
  label,
  children,
  theme,
  compact,
  alignTop = false,
}: BotControlTheme & {
  readonly label: string;
  readonly children: ReactNode;
  readonly alignTop?: boolean;
}) {
  const type = typeScale(theme, compact);
  const height = compact ? 44 : 32;
  return (
    <View style={{ flexDirection: "row", alignItems: alignTop ? "flex-start" : "center", gap: 8 }}>
      <View style={{ width: compact ? 40 : 34, minHeight: height, justifyContent: "center" }}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: type.sm }}>{label}</Text>
      </View>
      <View style={{ flex: 1, minWidth: 0, minHeight: height, justifyContent: "center" }}>
        {children}
      </View>
    </View>
  );
}

function FormInput({
  value,
  label,
  placeholder,
  mono = false,
  multiline = false,
  invalid = false,
  disabled,
  maxLength,
  onChange,
  onCommit,
  onSubmit = onCommit,
  theme,
  compact,
}: BotControlTheme & {
  readonly value: string;
  readonly label: string;
  readonly placeholder?: string;
  readonly mono?: boolean;
  readonly multiline?: boolean;
  readonly invalid?: boolean;
  readonly disabled: boolean;
  readonly maxLength: number;
  readonly onChange: (value: string) => void;
  readonly onCommit?: () => void;
  readonly onSubmit?: () => void;
}) {
  const { colors } = theme;
  const type = typeScale(theme, compact);
  return (
    <TextInput
      accessibilityLabel={label}
      value={value}
      placeholder={placeholder}
      placeholderTextColor={colors.foregroundMuted}
      editable={!disabled}
      multiline={multiline}
      maxLength={maxLength}
      autoCapitalize={mono ? "none" : undefined}
      autoCorrect={!mono}
      onChangeText={onChange}
      onBlur={onCommit}
      onSubmitEditing={multiline ? undefined : onSubmit}
      style={{
        minHeight: multiline ? 72 : compact ? 40 : 30,
        paddingHorizontal: 9,
        paddingVertical: multiline ? 7 : 4,
        borderRadius: 7,
        borderWidth: 1,
        borderColor: invalid ? colors.statusDanger : colors.border,
        backgroundColor: colors.surface0,
        color: colors.foreground,
        // iOS zooms the page when a focused field is smaller than 16px.
        fontSize: compact ? 16 : type.sm,
        ...(mono ? { fontFamily: MONO_FONT } : {}),
        ...(multiline ? { textAlignVertical: "top" as const } : {}),
      }}
    />
  );
}

interface Choice {
  readonly value: string;
  readonly label: string;
}

/** Expands in place: a host menu would open underneath the panel, which is in the top layer. */
function InlineSelect({
  label,
  value,
  choices,
  open,
  disabled,
  onToggle,
  onSelect,
  theme,
  compact,
}: BotControlTheme & {
  readonly label: string;
  readonly value: string;
  readonly choices: readonly Choice[];
  readonly open: boolean;
  readonly disabled: boolean;
  readonly onToggle: () => void;
  readonly onSelect: (value: string) => void;
}) {
  const { colors } = theme;
  const type = typeScale(theme, compact);
  const height = compact ? 44 : 30;
  const selected = choices.find((choice) => choice.value === value);
  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${label}：${selected?.label ?? value}`}
        accessibilityState={{ expanded: open, disabled }}
        disabled={disabled}
        onPress={onToggle}
        style={({ pressed }) => ({
          minHeight: height,
          paddingHorizontal: 9,
          borderRadius: 7,
          borderWidth: 1,
          borderColor: colors.border,
          backgroundColor: pressed ? colors.surface2 : colors.surface0,
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
        })}
      >
        <Text numberOfLines={1} style={{ flex: 1, color: colors.foreground, fontSize: type.sm }}>
          {selected?.label ?? value}
        </Text>
        <Icon name={open ? "ChevronUp" : "ChevronDown"} size={13} color={colors.foregroundMuted} />
      </Pressable>
      {open ? (
        <View
          accessibilityRole="radiogroup"
          accessibilityLabel={label}
          style={{
            marginTop: 4,
            padding: 3,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface0,
          }}
        >
          {choices.map((choice) => (
            <Pressable
              key={choice.value}
              accessibilityRole="radio"
              accessibilityLabel={choice.label}
              accessibilityState={{ checked: choice.value === value }}
              onPress={() => onSelect(choice.value)}
              style={({ pressed }) => ({
                minHeight: height,
                paddingHorizontal: 7,
                borderRadius: 6,
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
                backgroundColor:
                  pressed || choice.value === value ? colors.surface2 : "transparent",
              })}
            >
              <Text numberOfLines={1} style={{ flex: 1, color: colors.foreground, fontSize: type.sm }}>
                {choice.label}
              </Text>
              {choice.value === value ? (
                <Icon name="Check" size={13} color={colors.foreground} />
              ) : null}
            </Pressable>
          ))}
        </View>
      ) : null}
    </View>
  );
}

type ConfigField = "provider" | "model" | "thinkingOptionId" | "modeId";

/** Clearing a field keeps the provider's own default. A new provider or model drops what depended on it. */
export function nextAgentConfig(
  config: BotAgentConfig | null,
  field: ConfigField,
  value: string,
): BotAgentConfig | null {
  if (field === "provider") {
    if (!value) return null;
    return config?.provider === value ? config : { provider: value };
  }
  if (!config) return null;
  const next = { ...config };
  delete next[field];
  if (field === "model" && value !== (config.model ?? "")) delete next.thinkingOptionId;
  return value ? { ...next, [field]: value } : next;
}

function AgentConfigFields({
  serverId,
  config,
  disabled,
  onChange,
  theme,
  compact,
}: BotControlTheme & {
  readonly serverId: string;
  readonly config: BotAgentConfig | null;
  readonly disabled: boolean;
  readonly onChange: (config: BotAgentConfig | null) => void;
}) {
  const [openField, setOpenField] = useState<ConfigField | null>(null);
  const catalog = useProviderCatalog(serverId);
  const provider = catalog.data?.find((entry) => entry.provider === config?.provider);
  const models = provider?.models?.filter(
    (model) => model.id === config?.model || (model.isSelectable !== false && !model.legacy),
  );
  const model =
    models?.find((entry) => entry.id === config?.model) ??
    (config?.model ? undefined : models?.find((entry) => entry.isDefault));

  const fields: { field: ConfigField; label: string; fallback: string; choices: Choice[] }[] = [
    {
      field: "provider",
      label: "引擎",
      fallback: config?.profileId ? `主机配置档（${config.profileId}）` : "跟随主机默认",
      choices: (catalog.data ?? [])
        .filter((entry) => entry.provider === config?.provider || (entry.enabled && entry.status === "ready"))
        .map((entry) => ({ value: entry.provider, label: entry.label ?? entry.provider })),
    },
    ...(config?.provider
      ? [
          {
            field: "model" as const,
            label: "模型",
            fallback: "引擎默认",
            choices: (models ?? []).map(({ id, label }) => ({ value: id, label })),
          },
          {
            field: "thinkingOptionId" as const,
            label: "思考",
            fallback: "模型默认",
            choices: (model?.thinkingOptions ?? []).map(({ id, label }) => ({ value: id, label })),
          },
          {
            field: "modeId" as const,
            label: "权限",
            fallback: "引擎默认",
            choices: (provider?.modes ?? []).map(({ id, label }) => ({ value: id, label })),
          },
        ]
      : []),
  ];

  return (
    <>
      {fields.map(({ field, label, fallback, choices }) => {
        const value = config?.[field] ?? "";
        if (field !== "provider" && !value && choices.length === 0) return null;
        return (
          <FieldRow key={field} label={label} alignTop theme={theme} compact={compact}>
            <InlineSelect
              label={label}
              value={value}
              choices={[{ value: "", label: fallback }, ...choices]}
              open={openField === field}
              disabled={disabled}
              onToggle={() => {
                setOpenField(openField === field ? null : field);
                // Providers are discovered lazily, so the first read can be incomplete.
                if (catalog.isError || catalog.data?.some((entry) => entry.status === "loading")) {
                  void catalog.refetch();
                }
              }}
              onSelect={(next) => {
                setOpenField(null);
                onChange(nextAgentConfig(config, field, next));
              }}
              theme={theme}
              compact={compact}
            />
          </FieldRow>
        );
      })}
      {catalog.isError ? (
        <BotNote tone="danger" theme={theme} compact={compact}>
          读取引擎列表失败，点「引擎」可重试
        </BotNote>
      ) : null}
    </>
  );
}

function RuleFilesField({
  files,
  disabled,
  onChange,
  theme,
  compact,
}: BotControlTheme & {
  readonly files: readonly string[];
  readonly disabled: boolean;
  readonly onChange: (files: string[]) => void;
}) {
  const { colors } = theme;
  const type = typeScale(theme, compact);
  const [path, setPath] = useState("");
  const [error, setError] = useState<string | null>(null);
  const add = () => {
    const next = path.trim();
    if (!next) return;
    if (!isHostPath(next)) {
      setError("请填绝对路径，或以 ~/ 开头");
      return;
    }
    setError(null);
    setPath("");
    if (!files.includes(next)) onChange([...files, next]);
  };
  return (
    <View style={{ gap: 4 }}>
      {files.map((file) => (
        <View
          key={file}
          style={{
            minHeight: compact ? 44 : 28,
            paddingLeft: 9,
            borderRadius: 7,
            backgroundColor: colors.surface2,
            flexDirection: "row",
            alignItems: "center",
            gap: 4,
          }}
        >
          <Text
            numberOfLines={1}
            ellipsizeMode="middle"
            style={{ flex: 1, color: colors.foreground, fontSize: type.caption, fontFamily: MONO_FONT }}
          >
            {file}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`移除规则文件 ${file}`}
            disabled={disabled}
            onPress={() => onChange(files.filter((entry) => entry !== file))}
            style={{
              width: compact ? 44 : 28,
              height: compact ? 44 : 28,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Icon name="X" size={13} color={colors.foregroundMuted} />
          </Pressable>
        </View>
      ))}
      {files.length < MAX_BOT_RULE_FILES ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
          <View style={{ flex: 1, minWidth: 0 }}>
            <FormInput
              value={path}
              label="规则文件路径"
              placeholder="~/project/AGENTS.md"
              mono
              invalid={error !== null}
              disabled={disabled}
              maxLength={1024}
              onChange={setPath}
              onSubmit={add}
              theme={theme}
              compact={compact}
            />
          </View>
          <BotActionButton
            icon="Plus"
            label="添加"
            accessibilityLabel="添加规则文件"
            disabled={disabled || !path.trim()}
            onPress={add}
            theme={theme}
            compact={compact}
          />
        </View>
      ) : null}
      {error ? (
        <BotNote tone="danger" theme={theme} compact={compact}>
          {error}
        </BotNote>
      ) : null}
    </View>
  );
}

function BotFields({
  serverId,
  draft,
  errors,
  isPrimary,
  persistedClaudeAgent,
  defaultDir,
  disabled = false,
  onChange,
  onCommit,
  theme,
  compact,
}: BotControlTheme & {
  readonly serverId: string;
  readonly draft: BotDraft;
  readonly errors: BotDraftErrors;
  readonly isPrimary: boolean;
  readonly persistedClaudeAgent?: string | null;
  readonly defaultDir: string;
  readonly disabled?: boolean;
  readonly onChange: (patch: Partial<BotDraft>) => void;
  readonly onCommit?: () => void;
}) {
  const { colors } = theme;
  const shared = { theme, compact };
  const pick = (patch: Partial<BotDraft>) => {
    onChange(patch);
    onCommit?.();
  };
  const cell = (checked: boolean) => ({
    flex: 1,
    maxWidth: 48,
    height: compact ? 44 : 36,
    borderRadius: 8,
    borderWidth: 1.5,
    borderColor: checked ? colors.foreground : "transparent",
    backgroundColor: checked ? colors.surface2 : "transparent",
    alignItems: "center" as const,
    justifyContent: "center" as const,
  });

  return (
    <View style={{ gap: 8 }}>
      <FieldRow label="形象" {...shared}>
        <View accessibilityRole="radiogroup" accessibilityLabel="形象" style={{ flexDirection: "row" }}>
          {BOT_PORTRAIT_SHAPES.map((shape) => (
            <Pressable
              key={shape}
              accessibilityRole="radio"
              accessibilityLabel={SHAPE_LABEL[shape]}
              accessibilityState={{ checked: draft.portrait === shape }}
              disabled={disabled}
              onPress={() => pick({ portrait: shape })}
              style={cell(draft.portrait === shape)}
            >
              <BotPortrait portrait={shape} color={draft.color} size={24} theme={theme} />
            </Pressable>
          ))}
        </View>
      </FieldRow>
      <FieldRow label="颜色" {...shared}>
        <View accessibilityRole="radiogroup" accessibilityLabel="颜色" style={{ flexDirection: "row" }}>
          {BOT_COLOR_SWATCHES.map((swatch) => {
            const checked = draft.color.toLowerCase() === swatch.toLowerCase();
            return (
              <Pressable
                key={swatch}
                accessibilityRole="radio"
                accessibilityLabel={COLOR_LABEL[swatch]}
                accessibilityState={{ checked }}
                disabled={disabled}
                onPress={() => pick({ color: swatch })}
                style={cell(checked)}
              >
                <View style={{ width: 20, height: 20, borderRadius: 10, backgroundColor: swatch }} />
              </Pressable>
            );
          })}
        </View>
      </FieldRow>
      <FieldRow label="名称" {...shared}>
        <FormInput
          value={draft.name}
          label="Bot 名称"
          placeholder="给它起个名字"
          invalid={Boolean(onCommit && errors.name)}
          disabled={disabled}
          maxLength={64}
          onChange={(name) => onChange({ name })}
          onCommit={onCommit}
          {...shared}
        />
      </FieldRow>
      {onCommit && errors.name ? (
        <BotNote tone="danger" {...shared}>
          {errors.name}
        </BotNote>
      ) : null}
      <FieldRow label="主控" {...shared}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <BotToggle
            value={isPrimary || draft.primary}
            disabled={disabled || isPrimary}
            label="设为主 Bot"
            onChange={(primary) => pick({ primary })}
            {...shared}
          />
          <View style={{ flex: 1 }}>
            <BotNote {...shared}>
              {isPrimary ? "主 Bot。想换，就在另一个 Bot 上打开" : "没有归属的工作区会归到主 Bot"}
            </BotNote>
          </View>
        </View>
      </FieldRow>

      <View style={{ height: 1, backgroundColor: colors.border, marginVertical: 2 }} />

      <AgentConfigFields
        serverId={serverId}
        config={draft.agentConfig}
        disabled={disabled}
        onChange={(agentConfig) => pick({ agentConfig })}
        {...shared}
      />
      <FieldRow label="目录" {...shared}>
        <FormInput
          value={draft.workspaceDir}
          label="工作目录"
          placeholder={defaultDir}
          mono
          invalid={Boolean(errors.workspaceDir)}
          disabled={disabled}
          maxLength={1024}
          onChange={(workspaceDir) => onChange({ workspaceDir })}
          onCommit={onCommit}
          {...shared}
        />
      </FieldRow>
      {errors.workspaceDir ? (
        <BotNote tone="danger" {...shared}>
          {errors.workspaceDir}
        </BotNote>
      ) : null}
      <FieldRow label="规则" alignTop {...shared}>
        <View style={{ gap: 6 }}>
          <RuleFilesField
            files={draft.ruleFiles}
            disabled={disabled}
            onChange={(ruleFiles) => pick({ ruleFiles })}
            {...shared}
          />
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <BotToggle
              value={draft.injectRuleFiles}
              disabled={disabled}
              label="随会话动态注入规则文件"
              onChange={(injectRuleFiles) => pick({ injectRuleFiles })}
              {...shared}
            />
            <View style={{ flex: 1 }}>
              <BotNote {...shared}>
                随会话动态注入规则（压缩/重载后留存，自动跳过同目录已原生加载的文件）
              </BotNote>
            </View>
          </View>
        </View>
      </FieldRow>
      {draft.injectRuleFiles || draft.claudeAgent || persistedClaudeAgent ? (
        <>
          <FieldRow label="角色" {...shared}>
            <FormInput
              value={draft.claudeAgent ?? ""}
              label="Claude 角色名"
              placeholder="可选，如 manager（覆盖 Claude 全局默认 agent）"
              mono
              invalid={Boolean(errors.claudeAgent)}
              disabled={disabled}
              maxLength={64}
              onChange={(claudeAgent) => onChange({ claudeAgent: claudeAgent || null })}
              onCommit={onCommit}
              {...shared}
            />
          </FieldRow>
          {errors.claudeAgent ? (
            <BotNote tone="danger" {...shared}>
              {errors.claudeAgent}
            </BotNote>
          ) : null}
        </>
      ) : null}
      <FieldRow label="说明" alignTop {...shared}>
        <FormInput
          value={draft.instructions}
          label="附加说明"
          placeholder="可选。一般写在规则文件里就够了"
          multiline
          disabled={disabled}
          maxLength={16_000}
          onChange={(instructions) => onChange({ instructions })}
          onCommit={onCommit}
          {...shared}
        />
      </FieldRow>
      {onCommit ? (
        <BotNote {...shared}>引擎、目录、规则和说明从下一个新话题或「换新会话」起生效。</BotNote>
      ) : null}
    </View>
  );
}

export function BotSettingsEditor({
  entry,
  onArchived,
  theme,
  compact,
}: BotControlTheme & {
  readonly entry: ResolvedCrossHostBot;
  readonly onArchived?: () => void;
}) {
  const { bot, serverId, canMutate } = entry;
  const toast = useToast();
  const { draft, errors, change, commit } = useBotDraft(serverId, bot, (message) =>
    toast.error(message),
  );
  const [archiving, setArchiving] = useState(false);
  const archive = async () => {
    setArchiving(true);
    try {
      const result = await archiveBotOnHost(serverId, bot.id);
      if (!result.ok) throw new Error(result.error || "归档失败");
      toast.show(`已归档「${bot.name}」，可在插件设置里恢复`);
      onArchived?.();
    } catch (error) {
      toast.error(errorText(error, "归档失败"));
      setArchiving(false);
    }
  };
  return (
    <View testID={`bot-settings-${bot.id}`} style={{ gap: 10 }}>
      {canMutate ? null : (
        <BotNote theme={theme} compact={compact}>
          {entry.hostLabel} 未连接，暂时不能修改
        </BotNote>
      )}
      <BotFields
        serverId={serverId}
        draft={draft}
        errors={errors}
        isPrimary={bot.primary}
        persistedClaudeAgent={bot.claudeAgent}
        defaultDir={bot.workspaceDir ? "留空则使用专属目录" : bot.effectiveWorkspaceDir}
        disabled={!canMutate}
        onChange={change}
        onCommit={commit}
        theme={theme}
        compact={compact}
      />
      <View
        style={{
          borderTopWidth: 1,
          borderTopColor: theme.colors.border,
          paddingTop: 6,
          flexDirection: "row",
        }}
      >
        <BotActionButton
          icon="Archive"
          label={`归档 ${bot.name}`}
          tone="muted"
          disabled={!canMutate || archiving}
          onPress={() => void archive()}
          theme={theme}
          compact={compact}
        />
      </View>
    </View>
  );
}

export function BotCreateForm({
  serverId,
  existing,
  onDone,
  theme,
  compact,
}: BotControlTheme & {
  readonly serverId: string;
  readonly existing: readonly BotClientSummary[];
  readonly onDone: () => void;
}) {
  const toast = useToast();
  const [draft, setDraft] = useState(() => newBotDraft(existing));
  const [saving, setSaving] = useState(false);
  const errors = draftErrors(draft);
  const create = async () => {
    setSaving(true);
    try {
      const normalized = normalizeDraft(draft);
      const result = await createBotOnHost(serverId, normalized);
      if (!result.ok) throw new Error(result.error || "创建失败");
      const unpersisted = findUnpersistedUpgradeFields(normalized, result.bot);
      if (unpersisted.length > 0) {
        toast.error(
          "已创建，但目标主机插件版本较旧，未保存动态规则注入或角色设置，请先更新该主机插件",
        );
      } else {
        toast.show(`已创建「${draft.name.trim()}」`);
      }
      onDone();
    } catch (error) {
      toast.error(errorText(error, "创建失败"));
      setSaving(false);
    }
  };
  return (
    <View testID="bot-create-form" style={{ gap: 10 }}>
      <BotFields
        serverId={serverId}
        draft={draft}
        errors={errors}
        isPrimary={existing.length === 0}
        defaultDir="留空则使用专属目录"
        disabled={saving}
        onChange={(patch) => setDraft((current) => ({ ...current, ...patch }))}
        theme={theme}
        compact={compact}
      />
      <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 6 }}>
        <BotActionButton
          label="取消"
          tone="muted"
          disabled={saving}
          onPress={onDone}
          theme={theme}
          compact={compact}
        />
        <BotActionButton
          label={saving ? "创建中…" : "创建"}
          tone="primary"
          disabled={saving || Object.keys(errors).length > 0}
          onPress={() => void create()}
          testID="bot-create-submit"
          theme={theme}
          compact={compact}
        />
      </View>
    </View>
  );
}
