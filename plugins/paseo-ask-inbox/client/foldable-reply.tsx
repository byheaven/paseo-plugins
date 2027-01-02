import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useLayoutEffect, useMemo, useRef, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { isSentAnnotation, type ChatAnnotationEntry } from "../shared/chat-annotation-record";
import type { ChatBlock } from "../shared/chat-annotations";
import { planReplySections, sectionLeads, type ReplySection } from "../shared/reply-sections";
import {
  isSectionOpen,
  setSectionsOpen,
  useReplyFold,
  useReplyFoldEnabled,
} from "./reply-fold-store";
import { typeScale } from "./theme";
import { holdChatScrollWhileOpening } from "./web";

const CHEVRON_SIZE = 16;
const TITLE_INDENT = 26;
const SECTION_GAP = 12;
const TOUCH_HEIGHT = 44;
/** From the top of a section to the middle of its title, so that the title stays put when opened. */
const TITLE_CENTER = 20;

export function blockSpacing(block: ChatBlock, previous: ChatBlock | undefined): number {
  if (!previous) return 0;
  if (block.kind === "list-item" && previous.kind === "list-item") return 2;
  if (block.kind === "heading") return 12;
  return previous.kind === "heading" ? 6 : 8;
}

/** The reply's sections when it should fold on this screen, or null to show it as usual. */
export function useFoldableSections(
  serverId: string,
  touchLayout: boolean,
  blocks: readonly ChatBlock[],
): readonly ReplySection[] | null {
  const enabled = useReplyFoldEnabled(serverId) && touchLayout;
  return useMemo(() => (enabled ? planReplySections(blocks) : null), [blocks, enabled]);
}

interface SectionNotes {
  /** A draft, an open editor or an unconfirmed delivery needs the user, so it may not be hidden. */
  readonly needsUser: boolean;
  readonly sentCount: number;
}

function notesIn(
  section: ReplySection,
  annotationsByBlock: ReadonlyMap<string, readonly ChatAnnotationEntry[]> | undefined,
): SectionNotes {
  const blocks = section.heading ? [section.heading, ...section.blocks] : section.blocks;
  const entries = blocks.flatMap((block) => annotationsByBlock?.get(block.id) ?? []);
  return {
    needsUser: entries.some(
      (entry) =>
        !isSentAnnotation(entry) ||
        entry.deliveryStatus === "failed" ||
        entry.deliveryStatus === "uncertain",
    ),
    sentCount: entries.filter(isSentAnnotation).length,
  };
}

/**
 * A long reply on a touch screen. The opening and the closing paragraph stay in full. Each section
 * between them folds to its title and one line for each block.
 */
export function FoldableReply({
  foldKey,
  sections,
  annotationsByBlock,
  renderBlock,
  theme,
  compact,
}: {
  foldKey: string;
  sections: readonly ReplySection[];
  annotationsByBlock?: ReadonlyMap<string, readonly ChatAnnotationEntry[]>;
  /** Returns an element keyed by the block. */
  renderBlock: (block: ChatBlock, previous: ChatBlock | undefined) => ReactNode;
  theme: PluginTheme;
  compact: boolean;
}) {
  const fold = useReplyFold(foldKey);
  const rootRef = useRef<View>(null);
  const colors = theme.colors;
  const type = typeScale(theme, compact);

  const rows = sections.map((section) => {
    const notes = notesIn(section, annotationsByBlock);
    const pinned = section.foldable && notes.needsUser;
    return {
      section,
      notes,
      pinned,
      open: !section.foldable || pinned || isSectionOpen(fold, section.id),
    };
  });

  // Once the note is sent or removed, the section must not close under the user.
  const pinnedButClosed = rows
    .filter((row) => row.pinned && !isSectionOpen(fold, row.section.id))
    .map((row) => row.section.id);
  const pinnedSignature = pinnedButClosed.join(",");
  useLayoutEffect(() => {
    if (pinnedButClosed.length > 0) setSectionsOpen(foldKey, pinnedButClosed, true);
    // The signature stands for the ids.
  }, [foldKey, pinnedSignature]);

  const setOpen = (sectionIds: readonly number[], open: boolean) => {
    if (open) holdChatScrollWhileOpening(rootRef.current);
    setSectionsOpen(foldKey, sectionIds, open);
  };

  const movable = rows.filter((row) => row.section.foldable && !row.pinned);
  const allOpen = movable.every((row) => row.open);

  return (
    <View ref={rootRef}>
      {rows.map(({ section, notes, pinned, open }, index) => {
        const previous = sections[index - 1];
        const next = sections[index + 1];
        const divided = section.foldable || previous?.foldable === true;
        const beforeBlocks = divided ? undefined : previous && lastBlock(previous);
        const body = section.blocks.map((block, position) =>
          renderBlock(block, section.blocks[position - 1] ?? section.heading ?? beforeBlocks),
        );
        return (
          <View
            key={section.id}
            style={{
              borderTopWidth: divided ? 1 : 0,
              borderTopColor: colors.border,
              paddingTop: divided && !section.foldable ? SECTION_GAP : 0,
              paddingBottom: open && (section.foldable || next?.foldable) ? SECTION_GAP : 0,
            }}
          >
            {!section.foldable ? (
              <>
                {section.heading ? renderBlock(section.heading, beforeBlocks) : null}
                {body}
              </>
            ) : open ? (
              <>
                <OpenHeader
                  title={section.title}
                  pinned={pinned}
                  // Notes have buttons of their own, which a press on the title must not reach past.
                  titleCloses={!annotationsByBlock?.get(section.heading!.id)?.length}
                  theme={theme}
                  onClose={() => setOpen([section.id], false)}
                >
                  {renderBlock(section.heading!, undefined)}
                </OpenHeader>
                {body}
              </>
            ) : (
              <FoldedSection
                section={section}
                sentCount={notes.sentCount}
                theme={theme}
                compact={compact}
                onOpen={() => setOpen([section.id], true)}
              />
            )}
          </View>
        );
      })}
      {movable.length > 0 ? (
        <Pressable
          accessibilityRole="button"
          testID="ask-inbox-fold-all"
          onPress={() =>
            setOpen(
              movable.map((row) => row.section.id),
              !allOpen,
            )
          }
          style={{
            alignSelf: "flex-start",
            minHeight: TOUCH_HEIGHT,
            justifyContent: "center",
            paddingLeft: TITLE_INDENT,
            paddingRight: TITLE_INDENT,
          }}
        >
          <Text style={{ color: colors.foregroundMuted, fontSize: type.content - 1 }}>
            {allOpen ? "全部收起" : "全部展开"}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

function lastBlock(section: ReplySection): ChatBlock | undefined {
  return section.blocks.at(-1) ?? section.heading ?? undefined;
}

function FoldedSection({
  section,
  sentCount,
  theme,
  compact,
  onOpen,
}: {
  section: ReplySection;
  sentCount: number;
  theme: PluginTheme;
  compact: boolean;
  onOpen: () => void;
}) {
  const colors = theme.colors;
  const type = typeScale(theme, compact);
  const leadSize = type.content - 1;
  const leads = useMemo(() => sectionLeads(section), [section]);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={
        sentCount > 0 ? `${section.title}，${sentCount} 条已发送批注` : section.title
      }
      accessibilityState={{ expanded: false }}
      testID="ask-inbox-folded-section"
      onPress={onOpen}
      style={({ pressed }) => ({ paddingBottom: SECTION_GAP, opacity: pressed ? 0.6 : 1 })}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          minHeight: TITLE_CENTER * 2,
        }}
      >
        <View style={{ width: TITLE_INDENT }}>
          <Icon name="ChevronRight" size={CHEVRON_SIZE} color={colors.foregroundMuted} />
        </View>
        <Text
          numberOfLines={1}
          style={{
            flex: 1,
            minWidth: 0,
            color: colors.foreground,
            fontSize: type.content,
            lineHeight: type.lineHeight(type.content),
            fontWeight: "600",
          }}
        >
          {section.title}
        </Text>
        {sentCount > 0 ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 4, marginLeft: 12 }}>
            <Icon name="MessageSquare" size={13} color={colors.foregroundMuted} />
            <Text style={{ color: colors.foregroundMuted, fontSize: type.caption }}>
              {sentCount}
            </Text>
          </View>
        ) : null}
      </View>
      <View style={{ marginTop: -4, paddingLeft: TITLE_INDENT }}>
        {leads.map((lead) => (
          <Text
            key={lead.blockId}
            numberOfLines={1}
            style={{
              paddingVertical: 3,
              color: colors.foregroundMuted,
              fontSize: leadSize,
              lineHeight: type.lineHeight(leadSize),
            }}
          >
            {lead.text}
          </Text>
        ))}
      </View>
    </Pressable>
  );
}

function OpenHeader({
  title,
  pinned,
  titleCloses,
  theme,
  onClose,
  children,
}: {
  title: string;
  pinned: boolean;
  titleCloses: boolean;
  theme: PluginTheme;
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    <View style={{ flexDirection: "row" }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={title}
        accessibilityState={{ expanded: true, disabled: pinned }}
        testID="ask-inbox-open-section"
        disabled={pinned}
        hitSlop={{ left: 12, bottom: 8 }}
        onPress={onClose}
        style={{
          width: TITLE_INDENT,
          height: TITLE_CENTER * 2,
          justifyContent: "center",
          opacity: pinned ? 0.35 : 1,
        }}
      >
        <Icon name="ChevronDown" size={CHEVRON_SIZE} color={theme.colors.foregroundMuted} />
      </Pressable>
      <Pressable
        accessible={false}
        // Not `disabled`, which would also disable an annotation editor under the title.
        onPress={pinned || !titleCloses ? undefined : onClose}
        style={{ flex: 1, minWidth: 0, paddingTop: 8, paddingBottom: 4 }}
      >
        {children}
      </Pressable>
    </View>
  );
}
