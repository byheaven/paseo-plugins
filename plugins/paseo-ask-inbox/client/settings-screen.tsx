import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  useSettings,
  type PluginSurfaceProps,
  type SettingsState,
} from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSwitch,
  TextInput,
  type SettingsInputHandle,
} from "@getpaseo/plugin/client/ui";
import {
  askInboxSettings,
  DEFAULT_ASK_INBOX_CONFIG,
  projectGroupRuleSchema,
  projectOverviewConfigSchema,
  type AskInboxConfig,
} from "../shared/settings";
import { z } from "zod";
import { setInlineChatAnnotationsEnabled } from "./chat-annotation-store";
import { typeScale } from "./theme";

type ReadySettings = Extract<
  SettingsState<typeof askInboxSettings.schema>,
  { status: "ready" }
>;

const rulesArraySchema = z.array(projectGroupRuleSchema);

function formatLines(values: readonly string[]): string {
  return values.join("\n");
}

function parseLines(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function ReadyAskInboxSettings({
  settings,
  hostId,
  theme,
  openInbox,
}: {
  settings: ReadySettings;
  hostId: string;
  theme: PluginSurfaceProps["theme"];
  openInbox: () => void;
}) {
  const prefixInputRef = useRef<SettingsInputHandle>(null);
  const [inlineChatAnnotations, setInlineChatAnnotations] = useState(
    settings.values.inlineChatAnnotations,
  );
  const [stripPrefix, setStripPrefix] = useState(settings.values.hostLabelStripPrefix);
  const [extraRootsText, setExtraRootsText] = useState(
    formatLines(settings.values.extraAllowedRoots),
  );
  const [handoffGuidance, setHandoffGuidance] = useState(settings.values.handoffGuidance);
  const [markersText, setMarkersText] = useState(
    formatLines(settings.values.promptTitlePathMarkers),
  );
  const [rulesJson, setRulesJson] = useState(
    JSON.stringify(settings.values.projectRules, null, 2),
  );
  const [showAdvanced, setShowAdvanced] = useState(settings.values.projectRules.length > 0);
  const [overviewEnabled, setOverviewEnabled] = useState(
    settings.values.projectOverview.enabled,
  );
  const [overviewJson, setOverviewJson] = useState(
    JSON.stringify(settings.values.projectOverview, null, 2),
  );
  const [showOverviewConfig, setShowOverviewConfig] = useState(
    settings.values.projectOverview.enabled,
  );
  const [idleArchiveEnabled, setIdleArchiveEnabled] = useState(
    settings.values.idleArchiveEnabled,
  );
  const [idleArchiveDaysText, setIdleArchiveDaysText] = useState(
    String(settings.values.idleArchiveDays),
  );
  const [idleArchiveOptOutLabel, setIdleArchiveOptOutLabel] = useState(
    settings.values.idleArchiveOptOutLabel,
  );
  const [idleArchiveSnapshotDirty, setIdleArchiveSnapshotDirty] = useState(
    settings.values.idleArchiveSnapshotDirtyWorktrees,
  );
  const [validationError, setValidationError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState(false);

  useEffect(() => {
    setInlineChatAnnotations(settings.values.inlineChatAnnotations);
    setStripPrefix(settings.values.hostLabelStripPrefix);
    prefixInputRef.current?.replaceText(settings.values.hostLabelStripPrefix);
    setExtraRootsText(formatLines(settings.values.extraAllowedRoots));
    setHandoffGuidance(settings.values.handoffGuidance);
    setMarkersText(formatLines(settings.values.promptTitlePathMarkers));
    setRulesJson(JSON.stringify(settings.values.projectRules, null, 2));
    setOverviewEnabled(settings.values.projectOverview.enabled);
    setOverviewJson(JSON.stringify(settings.values.projectOverview, null, 2));
    setIdleArchiveEnabled(settings.values.idleArchiveEnabled);
    setIdleArchiveDaysText(String(settings.values.idleArchiveDays));
    setIdleArchiveOptOutLabel(settings.values.idleArchiveOptOutLabel);
    setIdleArchiveSnapshotDirty(settings.values.idleArchiveSnapshotDirtyWorktrees);
  }, [settings.revision, settings.values]);

  const handleToggleInlineAnnotations = async (nextValue: boolean) => {
    setValidationError(null);
    setSavedNotice(false);
    setInlineChatAnnotations(nextValue);
    setInlineChatAnnotationsEnabled(hostId, nextValue);
    const saved = await settings.save(
      {
        ...settings.values,
        inlineChatAnnotations: nextValue,
      },
      settings.revision,
    );
    if (saved) {
      setSavedNotice(true);
    } else {
      setInlineChatAnnotations(settings.values.inlineChatAnnotations);
      setInlineChatAnnotationsEnabled(hostId, settings.values.inlineChatAnnotations);
    }
  };

  const handleSave = async () => {
    setValidationError(null);
    setSavedNotice(false);

    let parsedRules = DEFAULT_ASK_INBOX_CONFIG.projectRules;
    const trimmedJson = rulesJson.trim();
    if (trimmedJson) {
      let rawJson: unknown;
      try {
        rawJson = JSON.parse(trimmedJson);
      } catch (err) {
        setValidationError(
          `项目分组规则 JSON 格式错误：${err instanceof Error ? err.message : "无法解析"}`,
        );
        return;
      }
      const checked = rulesArraySchema.safeParse(rawJson);
      if (!checked.success) {
        setValidationError(
          `项目分组规则校验失败：${checked.error.issues[0]?.message ?? "字段不合法"}`,
        );
        return;
      }
      parsedRules = checked.data;
    }

    let parsedOverview = settings.values.projectOverview;
    const trimmedOverviewJson = overviewJson.trim();
    if (trimmedOverviewJson) {
      let rawOverview: unknown;
      try {
        rawOverview = JSON.parse(trimmedOverviewJson);
      } catch (err) {
        setValidationError(
          `项目总览 JSON 格式错误：${err instanceof Error ? err.message : "无法解析"}`,
        );
        return;
      }
      const checkedOverview = projectOverviewConfigSchema.safeParse({
        ...(rawOverview && typeof rawOverview === "object" ? rawOverview : {}),
        enabled: overviewEnabled,
      });
      if (!checkedOverview.success) {
        setValidationError(
          `项目总览配置校验失败：${checkedOverview.error.issues[0]?.message ?? "字段不合法"}`,
        );
        return;
      }
      parsedOverview = checkedOverview.data;
    } else {
      parsedOverview = { ...DEFAULT_ASK_INBOX_CONFIG.projectOverview, enabled: overviewEnabled };
    }

    const trimmedIdleDays = idleArchiveDaysText.trim();
    if (!/^\d+$/.test(trimmedIdleDays)) {
      setValidationError("闲置自动归档天数必须为 1–365 的整数");
      return;
    }
    const parsedIdleDays = Number.parseInt(trimmedIdleDays, 10);
    if (!Number.isFinite(parsedIdleDays) || parsedIdleDays < 1 || parsedIdleDays > 365) {
      setValidationError("闲置自动归档天数必须为 1–365 的整数");
      return;
    }

    const next: AskInboxConfig = {
      ...settings.values,
      inlineChatAnnotations,
      hostLabelStripPrefix: stripPrefix,
      extraAllowedRoots: parseLines(extraRootsText),
      projectRules: parsedRules,
      handoffGuidance: handoffGuidance.trim(),
      promptTitlePathMarkers: parseLines(markersText),
      projectOverview: parsedOverview,
      idleArchiveEnabled,
      idleArchiveDays: parsedIdleDays,
      idleArchiveOptOutLabel: idleArchiveOptOutLabel.trim(),
      idleArchiveSnapshotDirtyWorktrees: idleArchiveSnapshotDirty,
    };

    const saved = await settings.save(next, settings.revision);
    if (saved) {
      setInlineChatAnnotationsEnabled(hostId, next.inlineChatAnnotations);
      setSavedNotice(true);
    }
  };

  const handleReset = async () => {
    setValidationError(null);
    setSavedNotice(false);
    const ok = await settings.reset();
    if (ok) {
      setInlineChatAnnotationsEnabled(hostId, DEFAULT_ASK_INBOX_CONFIG.inlineChatAnnotations);
    }
  };

  const type = typeScale(theme);
  const multilineStyle = {
    color: theme.colors.foreground,
    backgroundColor: theme.colors.surface0,
    borderColor: theme.colors.border,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: type.caption,
    minHeight: 72,
    textAlignVertical: "top" as const,
  };

  return (
    <>
      <SettingsSection title="对话内按段批注">
        <SettingsCard>
          <SettingsSwitch
            label="启用对话内按段批注"
            hint="在已完成的助手回复中按段落直接批注（桌面端悬停，移动端左滑；代码块与宽表格用右上角角标）。批注保存在会话所在主机，换设备也能看到。关闭后恢复 Paseo 原生消息渲染，已有批注会保留，重新开启即恢复显示。"
            value={inlineChatAnnotations}
            disabled={settings.saving}
            onValueChange={(nextValue) => void handleToggleInlineAnnotations(nextValue)}
            testID="ask-inbox-inline-annotations-switch"
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="显示">
        <SettingsCard>
          <SettingsInput
            ref={prefixInputRef}
            label="主机名裁剪前缀"
            hint="可选：去掉主机显示名开头的固定前缀（例如「Work 」可将「Work MacBook」显示为「MacBook」）"
            initialValue={stripPrefix}
            onChangeText={(text) => {
              setStripPrefix(text);
              setSavedNotice(false);
            }}
            placeholder="留空则显示完整主机名"
            disabled={settings.saving}
          />
          <SettingsRow
            label="通知去重口径"
            hint="建议在 Paseo 客户端通知设置中关闭原生 Error 推送，由收件箱统一接管限额静默与异常提醒。"
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="文件链接预览">
        <SettingsCard>
          <SettingsRow
            label="额外允许预览目录"
            hint="本机已在 Paseo 注册的项目目录会自动允许；如需预览额外目录，每行填写一个绝对路径或 ~/ 路径"
          >
            <View style={{ width: "100%", marginTop: 8 }}>
              <TextInput
                multiline
                value={extraRootsText}
                onChangeText={(text) => {
                  setExtraRootsText(text);
                  setSavedNotice(false);
                }}
                placeholder={"~/docs\n/path/to/workspace"}
                placeholderTextColor={theme.colors.foregroundMuted}
                editable={!settings.saving}
                style={multilineStyle}
              />
            </View>
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Bot 切模交办">
        <SettingsCard>
          <SettingsRow
            label="附加模型路由指引"
            hint="可选：配额受限或报错交办给归属 Bot 时附加的规则说明或文档路径"
          >
            <View style={{ width: "100%", marginTop: 8 }}>
              <TextInput
                multiline
                value={handoffGuidance}
                onChangeText={(text) => {
                  setHandoffGuidance(text);
                  setSavedNotice(false);
                }}
                placeholder="例如：优先切到主用模型池，遵循项目内的路由文档"
                placeholderTextColor={theme.colors.foregroundMuted}
                editable={!settings.saving}
                style={multilineStyle}
              />
            </View>
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="自定义项目分组与标题识别">
        <SettingsCard>
          <SettingsAction
            label="自定义分组规则"
            hint={
              settings.values.projectRules.length > 0
                ? `当前已配置 ${settings.values.projectRules.length} 条分组规则（留空则按项目目录与 Bot 名称自动分组）`
                : "默认按 Paseo 项目目录名与 Bot 名称自动分组；展开可配置业务分组与专属 Bot 路由"
            }
            actionLabel={showAdvanced ? "收起" : "展开"}
            onPress={() => setShowAdvanced((prev) => !prev)}
          />
          {showAdvanced ? (
            <>
              <SettingsRow
                label="项目分组规则（JSON 数组）"
                hint="字段：key, label, order, repoNames, pathFragments, keywords, matchPrimaryBot, botMatch"
              >
                <View style={{ width: "100%", marginTop: 8 }}>
                  <TextInput
                    multiline
                    value={rulesJson}
                    onChangeText={(text) => {
                      setRulesJson(text);
                      setSavedNotice(false);
                    }}
                    placeholder="[]"
                    placeholderTextColor={theme.colors.foregroundMuted}
                    editable={!settings.saving}
                    style={{ ...multilineStyle, fontSize: type.code, minHeight: 160, fontFamily: "monospace" }}
                  />
                </View>
              </SettingsRow>
              <SettingsRow
                label="原始提示词标题路径标记"
                hint="可选：当定时任务标题包含这些路径片段时，自动改用日程名或正文首个标题（每行一条）"
              >
                <View style={{ width: "100%", marginTop: 8 }}>
                  <TextInput
                    multiline
                    value={markersText}
                    onChangeText={(text) => {
                      setMarkersText(text);
                      setSavedNotice(false);
                    }}
                    placeholder="/routines/"
                    placeholderTextColor={theme.colors.foregroundMuted}
                    editable={!settings.saving}
                    style={{ ...multilineStyle, minHeight: 56 }}
                  />
                </View>
              </SettingsRow>
            </>
          ) : null}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="项目总览与 Vision 同步">
        <SettingsCard>
          <SettingsSwitch
            label="启用「项目」总览页"
            hint="在收件箱顶栏展示「项目」标签，绑定开放 Markdown 总览文件、各项目 Vision 文档与自动归类速记队列。多机同步时仅将一台主机设为 writeMode: primary，其余主机设为 replica（只读）。"
            value={overviewEnabled}
            disabled={settings.saving}
            onValueChange={(nextValue) => {
              setOverviewEnabled(nextValue);
              if (nextValue) setShowOverviewConfig(true);
              setSavedNotice(false);
            }}
          />
          <SettingsAction
            label="项目总览配置（JSON）"
            hint={
              settings.values.projectOverview.projects.length > 0
                ? `已配置 ${settings.values.projectOverview.projects.length} 个项目 · writeMode: ${settings.values.projectOverview.writeMode}`
                : "配置 overviewPath、每日速记模板（captureDailyTemplate）或 capturePath、各项目 vision 与可选只读 GitHub 投影"
            }
            actionLabel={showOverviewConfig ? "收起" : "展开"}
            onPress={() => setShowOverviewConfig((prev) => !prev)}
          />
          {showOverviewConfig ? (
            <SettingsRow
              label="projectOverview 配置"
              hint="字段：writeMode (primary|replica|readonly), overviewPath, captureAdapterCommand (可选外部速记适配器可执行路径，需搭配 scheduled), captureDailyTemplate (如 ~/notes/daily/{YYYY-MM-DD}.md), captureTimeZone, captureSectionHeading, captureDispatchMode (immediate|scheduled), captureReservedTokens, capturePath, captureBotMatch, projects[]"
            >
              <View style={{ width: "100%", marginTop: 8 }}>
                <TextInput
                  multiline
                  value={overviewJson}
                  onChangeText={(text) => {
                    setOverviewJson(text);
                    setSavedNotice(false);
                  }}
                  placeholder="{}"
                  placeholderTextColor={theme.colors.foregroundMuted}
                  editable={!settings.saving}
                  style={{
                    ...multilineStyle,
                    fontSize: type.code,
                    minHeight: 180,
                    fontFamily: "monospace",
                  }}
                />
              </View>
            </SettingsRow>
          ) : null}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="闲置工作区自动归档">
        <SettingsCard>
          <SettingsSwitch
            label="启用闲置自动归档"
            hint="后台定期归档超过闲置天数的已完成工作区；自动保护未答收件箱事项、未发送批注、常驻 Bot、活跃终端/心跳、置顶及免归档标签。"
            value={idleArchiveEnabled}
            disabled={settings.saving}
            onValueChange={(nextValue) => {
              setIdleArchiveEnabled(nextValue);
              setSavedNotice(false);
            }}
          />
          <SettingsRow
            label="闲置天数（1–365）"
            hint="工作区在无新消息、无运行任务且无待办状态持续达到该天数后自动归档"
          >
            <View style={{ width: "100%", marginTop: 8 }}>
              <TextInput
                value={idleArchiveDaysText}
                onChangeText={(text) => {
                  setIdleArchiveDaysText(text);
                  setSavedNotice(false);
                }}
                placeholder="3"
                placeholderTextColor={theme.colors.foregroundMuted}
                editable={!settings.saving}
                style={{ ...multilineStyle, minHeight: 40 }}
              />
            </View>
          </SettingsRow>
          <SettingsRow
            label="免归档标签"
            hint="带有该标签的工作区永不自动归档（留空则仅靠置顶保护）"
          >
            <View style={{ width: "100%", marginTop: 8 }}>
              <TextInput
                value={idleArchiveOptOutLabel}
                onChangeText={(text) => {
                  setIdleArchiveOptOutLabel(text);
                  setSavedNotice(false);
                }}
                placeholder="keep"
                placeholderTextColor={theme.colors.foregroundMuted}
                editable={!settings.saving}
                style={{ ...multilineStyle, minHeight: 40 }}
              />
            </View>
          </SettingsRow>
          <SettingsSwitch
            label="归档前为脏 worktree 自动本地 WIP 快照提交"
            hint="仅针对 Paseo 隔离 worktree：若仅有普通未提交改动（排除密钥/大文件/非重建型忽略文件），归档前先在本地分支打一条 WIP 快照提交（不推送），防止残留目录堆积且不丢改动。"
            value={idleArchiveSnapshotDirty}
            disabled={settings.saving}
            onValueChange={(nextValue) => {
              setIdleArchiveSnapshotDirty(nextValue);
              setSavedNotice(false);
            }}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="操作">
        <SettingsCard>
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              paddingHorizontal: 14,
              paddingVertical: 12,
              gap: 12,
            }}
          >
            <View style={{ flex: 1 }}>
              {validationError || settings.saveError ? (
                <Text style={{ color: theme.colors.statusDanger, fontSize: type.caption }}>
                  {validationError || settings.saveError}
                </Text>
              ) : savedNotice ? (
                <Text style={{ color: theme.colors.statusSuccess, fontSize: type.caption }}>
                  已保存并同步到当前主机
                </Text>
              ) : (
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: type.caption }}>
                  修改后点击保存立即生效
                </Text>
              )}
            </View>
            <Pressable
              accessibilityRole="button"
              disabled={settings.saving}
              onPress={() => void handleSave()}
              style={{
                paddingHorizontal: 14,
                paddingVertical: 8,
                borderRadius: 8,
                backgroundColor: theme.colors.accent,
                opacity: settings.saving ? 0.6 : 1,
              }}
            >
              <Text style={{ color: theme.colors.accentForeground, fontSize: type.sm, fontWeight: "600" }}>
                {settings.saving ? "保存中…" : "保存设置"}
              </Text>
            </Pressable>
          </View>
          <SettingsAction
            label="打开收件箱"
            actionLabel="打开"
            onPress={openInbox}
          />
          <SettingsAction
            label="恢复默认设置"
            hint="重置当前主机的所有设置，包括分组规则、附加目录和闲置归档设置"
            actionLabel="重置"
            disabled={settings.saving}
            onPress={() => void handleReset()}
          />
        </SettingsCard>
      </SettingsSection>
    </>
  );
}

export function createAskInboxSettings(openInbox: () => void) {
  return function AskInboxSettings({ theme, host }: PluginSurfaceProps) {
    const settings = useSettings(askInboxSettings);
    const type = typeScale(theme);

    if (settings.status === "loading") {
      return <Text style={{ color: theme.colors.foregroundMuted, fontSize: type.sm }}>读取中…</Text>;
    }

    if (settings.status !== "ready") {
      return (
        <SettingsSection title="收件箱">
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

    return (
      <ReadyAskInboxSettings
        settings={settings}
        hostId={host.id}
        theme={theme}
        openInbox={openInbox}
      />
    );
  };
}
