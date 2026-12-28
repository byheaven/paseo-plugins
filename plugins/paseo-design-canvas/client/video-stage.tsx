import { Icon, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, type GestureResponderEvent, Image, Platform, Pressable, Text, View } from "react-native";
import type { AnchorRegion, ArtboardVideo, Comment } from "../shared/design";
import { buildStableMessageId, commentsPrompt } from "../shared/prompts";
import type { ArtboardView, DesignView } from "../shared/rpc";
import { formatClock, posterOf } from "../shared/video";
import { type ClipPlayer, PlayerFrame, useClipPlayer, usePlayback } from "./clip-player";
import { useKeyboardOverlap } from "./keyboard";
import type { CanvasApi, ClipOnCanvas, Translate } from "./web/canvas";
import { listenStageKeys, toggleFullscreen, whenHidden } from "./web/stage";
import type { ThemeColors } from "./web/styles";

const isWeb = Platform.OS === "web";
const POLL_MS = 2_500;
/** How long before and after its moment a pin is on the picture. */
const PIN_SECONDS = 0.35;
/** A smaller drag than this is a tap on one spot. */
const MIN_BOX = 14;
const NOTES_WIDTH = 300;
const MIN_NOTES_HEIGHT = 224;
/** About what the track, the other clips and the buttons take on a phone. */
const CONTROLS_HEIGHT = 170;
const STAGE = { background: "#101113", raised: "#2a2c2f", line: "#3a3c40", text: "#f1f1ef", muted: "#a9abae" };
const FILL = { position: "absolute", top: 0, right: 0, bottom: 0, left: 0 } as const;

type Clip = ArtboardView & { video: ArtboardVideo };
type Size = { width: number; height: number };
type Box = Size & { x: number; y: number };

interface Note {
  clipId: string;
  sourceId: string;
  time: number;
  region: AnchorRegion;
  text: string;
}

/** Unsent words outlive the page, by design. */
const drafts = new Map<string, Note>();

/** The picture on screen at a time, as the moment that picture starts. */
function frameStart(time: number, fps: number): number {
  return Math.floor(time * fps + 0.01) / fps;
}

/** Inside a frame rather than on its edge, where the player could show the one before. */
function insideFrame(time: number, { fps, duration }: ArtboardVideo): number {
  return Math.max(0, Math.min(duration, frameStart(time, fps) + 0.4 / fps));
}

function fit(frame: Size, video: Size): Box {
  const width = Math.min(frame.width, (frame.height * video.width) / video.height);
  const height = (width * video.height) / video.width;
  return { x: (frame.width - width) / 2, y: (frame.height - height) / 2, width, height };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface VideoStageProps {
  api: CanvasApi;
  /** Tells apart the designs of different computers and folders. */
  scope: string;
  slug: string;
  hostLabel: string;
  /** The clip to start with, and the comment to go to. */
  start?: ClipOnCanvas | null;
  /** Who comments go to, or null while there is nobody. */
  agentId: string | null;
  isShown: boolean;
  compact: boolean;
  theme: ThemeColors;
  t: Translate;
  /** Back to the canvas this was opened from. */
  onClose?: () => void;
}

/** Plays the clips of a design and takes comments on a moment and a place in the picture. */
export function VideoStage(props: VideoStageProps) {
  const { api, scope, slug, hostLabel, isShown, theme, t } = props;
  const queries = useQueryClient();
  const queryKey = useMemo(() => ["design-canvas:clips", scope, slug], [scope, slug]);
  const { data: design, error, refetch } = useQuery({ queryKey, queryFn: () => api.getDesign(slug), retry: 2 });
  const { data: version } = useQuery({
    queryKey: [...queryKey, "version"],
    queryFn: () => api.getDesignVersion(slug),
    enabled: isShown,
    refetchInterval: POLL_MS,
  });
  useEffect(() => {
    if (version && design && version !== design.version) void refetch();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [version]);

  const changeComments = useCallback(
    (change: (comments: Comment[]) => Comment[]) => {
      queries.setQueryData<DesignView>(queryKey, (known) => known && { ...known, comments: change(known.comments) });
    },
    [queries, queryKey],
  );

  const clips = useMemo(() => (design?.artboards ?? []).filter((artboard): artboard is Clip => Boolean(artboard.video)), [design]);
  if (!design || clips.length === 0) {
    const problem = design?.error ?? (error ? t("clipAway", { host: hostLabel }) : design ? t("clipNone") : null);
    return (
      <View style={{ flex: 1, backgroundColor: STAGE.background, alignItems: "center", justifyContent: "center", gap: 14, padding: 24 }}>
        {problem ? <Text style={{ color: STAGE.text, fontSize: 14, textAlign: "center" }}>{problem}</Text> : <ActivityIndicator color={STAGE.muted} />}
        {problem && error ? <StageButton label={t("clipRetry")} onPress={() => void refetch()} text={t("clipRetry")} /> : null}
      </View>
    );
  }
  return <Stage key={`${scope}/${slug}`} {...props} design={design} clips={clips} changeComments={changeComments} theme={theme} />;
}

function Stage({
  api,
  scope,
  slug,
  hostLabel,
  start,
  agentId,
  isShown,
  compact,
  theme,
  t,
  onClose,
  design,
  clips,
  changeComments,
}: VideoStageProps & {
  design: DesignView;
  clips: Clip[];
  changeComments: (change: (comments: Comment[]) => Comment[]) => void;
}) {
  const toast = useToast();
  const draftKey = `${scope}/${slug}`;
  const [note, setNote] = useState<Note | null>(() => {
    const kept = drafts.get(draftKey);
    return kept && !start?.commentId && clips.some(({ id, video }) => id === kept.clipId && video.sourceId === kept.sourceId) ? kept : null;
  });
  const [picking, setPicking] = useState(false);
  const [saving, setSaving] = useState(false);
  const [sending, setSending] = useState(false);
  const [{ width, height }, setSize] = useState<Size>({ width: Infinity, height: 0 });
  const [frame, setFrame] = useState<Size>({ width: 0, height: 0 });
  const [clipId, setClipId] = useState(() => note?.clipId ?? start?.artboardId ?? clips[0]!.id);
  const clip = clips.find(({ id }) => id === clipId) ?? clips[0]!;
  const readOnly = design.readOnly;

  const keepNote = (next: Note | null) => {
    setNote(next);
    if (next) drafts.set(draftKey, next);
    else drafts.delete(draftKey);
  };

  const player = useClipPlayer((key, shift) => onKey(key, shift));
  const page = useRef<View>(null);
  const root = useRef<View>(null);
  const covered = useKeyboardOverlap(page);
  /** A phone gives the room below the picture to the comment, so the marked spot stays in sight above the keyboard. */
  const isWritingBelow = compact && note !== null;

  // What plays does not change under an unfinished comment, which is about the picture it was started on.
  const [playing, setPlaying] = useState(clip);
  const isReplaced = playing.id !== clip.id || playing.video.sourceId !== clip.video.sourceId;
  if (isReplaced && !note) setPlaying(clip);
  const { video } = playing;
  const poster = useMemo(() => posterOf(playing.html), [playing.html]);

  const latestApi = useRef(api);
  latestApi.current = api;
  const startAt = useRef<number | null>(null);
  useEffect(() => {
    const comment = start?.commentId ? design.comments.find(({ id }) => id === start.commentId) : undefined;
    const isFirst = startAt.current === null && comment?.anchor.clip?.sourceId === video.sourceId;
    const startsPlaying = startAt.current === null && Boolean(onClose && start && !start.commentId && !note);
    const at = startAt.current ?? (isFirst ? comment!.anchor.clip!.time : note?.time) ?? 0;
    startAt.current = 0;
    player.load({
      open: (wholeFile) => latestApi.current.openVideo(slug, playing.id, wholeFile),
      read: (key, offset, length) => latestApi.current.readVideo(key, offset, length),
      poster,
      at: at > 0 ? insideFrame(at, video) : 0,
      startsPlaying,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [player, slug, playing.id, video.sourceId]);

  useEffect(() => {
    if (!isShown) player.pause();
  }, [isShown, player]);

  const comments = useMemo(() => {
    const order = { pending: 0, sent: 1, resolved: 2 };
    return design.comments
      .filter(({ anchor }) => anchor.clip)
      .sort((a, b) => order[a.status] - order[b.status] || a.number - b.number);
  }, [design.comments]);
  const onThisClip = comments.filter(
    ({ anchor, status }) => status !== "resolved" && anchor.artboardId === playing.id && anchor.clip!.sourceId === video.sourceId,
  );
  const pending = comments.filter(({ status }) => status === "pending");

  const showClip = (id: string, at = 0) => {
    if (id === playing.id) {
      if (at > 0) player.seek(insideFrame(at, video));
      return;
    }
    startAt.current = at;
    keepNote(null);
    setPicking(false);
    setClipId(id);
  };

  const goTo = (comment: Comment) => {
    const { artboardId, clip: moment } = comment.anchor;
    const target = clips.find(({ id }) => id === artboardId);
    if (!target) return;
    player.pause();
    // The same second of a later cut shows something else, but it is the closest there is.
    showClip(artboardId, Math.min(moment!.time, target.video.duration));
  };

  const togglePicking = () => {
    if (readOnly) return;
    if (note) keepNote(null);
    if (!picking) player.pause();
    setPicking(!picking);
  };

  function onKey(key: string, shift: boolean): boolean {
    if (key === " ") player.toggle();
    else if (key === "ArrowLeft" || key === "ArrowRight") {
      const by = (key === "ArrowRight" ? 1 : -1) * (shift ? 1 : 1 / video.fps);
      player.pause();
      player.seek(insideFrame(clamp(player.get().time + by, 0, video.duration - 1 / video.fps), video));
    } else if (key === "c" || key === "C") togglePicking();
    else if (key === "m" || key === "M") player.setMuted(!player.get().muted);
    else if (key === "Escape" && (picking || note)) {
      keepNote(null);
      setPicking(false);
    } else if (key === "Escape" && onClose) onClose();
    else return false;
    return true;
  }
  const latestKey = useRef(onKey);
  latestKey.current = onKey;
  useEffect(() => {
    if (!isWeb) return;
    const node = root.current as unknown as HTMLElement;
    const stopKeys = listenStageKeys(node, (key, shift) => latestKey.current(key, shift));
    const stopWatching = whenHidden(node, player.pause);
    return () => {
      stopKeys();
      stopWatching();
    };
  }, [player]);

  const picture = useMemo(() => fit(frame, video), [frame, video]);

  const pick = (region: AnchorRegion) => {
    setPicking(false);
    keepNote({ clipId: playing.id, sourceId: video.sourceId, time: frameStart(player.get().time, video.fps), region, text: "" });
  };

  const saveNote = async () => {
    const body = note?.text.trim();
    if (!note || !body || saving) return;
    setSaving(true);
    try {
      const comment = await api.addComment(slug, body, {
        artboardId: note.clipId,
        path: "video",
        tag: "video",
        text: "",
        html: "",
        rect: { x: 0, y: 0, width: video.width, height: video.height },
        region: note.region,
        clip: { sourceId: note.sourceId, time: note.time },
      });
      changeComments((known) => (known.some(({ id }) => id === comment.id) ? known : [...known, comment]));
      keepNote(null);
    } catch (failure) {
      toast.error(t("clipNoteNotSaved", { reason: describe(failure) }));
    } finally {
      setSaving(false);
    }
  };

  const remove = async (comment: Comment) => {
    changeComments((known) => known.filter(({ id }) => id !== comment.id));
    try {
      await api.deleteComment(slug, comment.id);
    } catch (error) {
      changeComments((known) => [...known, comment]);
      toast.error(t("error", { error: describe(error) }));
    }
  };

  const send = async () => {
    if (sending || !agentId || pending.length === 0) return;
    setSending(true);
    try {
      const ids = pending.map(({ id }) => id);
      const words = pending.map(({ id, body }) => `${id}:${body}`);
      await api.sendToAgent(
        agentId,
        commentsPrompt(slug, design.manifest, pending, design.storagePath, design.clipPaths),
        buildStableMessageId("comments", slug, [agentId, ...words]),
        slug,
      );
      const marked = await api.markSent(slug, ids, Object.fromEntries(pending.map(({ id, body }) => [id, body])));
      const sent = new Set(marked?.markedIds ?? ids);
      changeComments((known) => known.map((comment) => (sent.has(comment.id) ? { ...comment, status: "sent", sentAt: Date.now() } : comment)));
      toast.show(t("clipNotesSent"), { variant: "success" });
    } catch (error) {
      toast.error(describe(error));
    } finally {
      setSending(false);
    }
  };

  const composer = note ? (
    <NoteComposer
      note={note}
      saving={saving}
      compact={compact}
      theme={theme}
      t={t}
      onText={(text) => keepNote({ ...note, text })}
      onCancel={() => keepNote(null)}
      onSave={() => void saveNote()}
    />
  ) : null;

  const notesBelow = compact || width < 860;
  // The picture keeps its full width or half the height; what it does not need goes to the comments below it.
  const pictureHeight = Math.min(height / 2, (width * video.height) / video.width);
  const notesHeight = Math.max(MIN_NOTES_HEIGHT, height - pictureHeight - CONTROLS_HEIGHT);
  const stageWidth = comments.length > 0 && !notesBelow ? width - NOTES_WIDTH : width;

  const notes =
    comments.length > 0 ? (
      <Notes
        maxHeight={notesBelow ? notesHeight : null}
        comments={comments}
        clips={clips}
        pending={pending.length}
        sending={sending}
        canSend={agentId !== null && !readOnly}
        compact={compact}
        theme={theme}
        t={t}
        onPick={goTo}
        onRemove={readOnly ? undefined : (comment) => void remove(comment)}
        onSend={() => void send()}
      />
    ) : null;

  return (
    <View
      ref={page}
      style={{
        flex: 1,
        minHeight: 0,
        flexDirection: notesBelow ? "column" : "row",
        paddingBottom: isWritingBelow ? covered : 0,
        backgroundColor: isWritingBelow ? theme.surface0 : STAGE.background,
      }}
      onLayout={({ nativeEvent: { layout } }) => setSize({ width: layout.width, height: layout.height })}
    >
      <View ref={root} testID="design-canvas-stage" style={{ flex: 1, minWidth: 0, minHeight: 0, backgroundColor: STAGE.background }}>
        <View
          style={{ flex: 1, minHeight: 0, overflow: "hidden" }}
          onLayout={({ nativeEvent: { layout } }) => setFrame({ width: layout.width, height: layout.height })}
        >
          <PlayerFrame player={player} />
          <Poster player={player} poster={poster} />
          {picking ? null : <Pins player={player} comments={onThisClip} picture={picture} theme={theme} hidden={note !== null} />}
          <StageStatus player={player} offersPlay={!picking && !note} host={hostLabel} fileName={video.fileName} t={t} />
          {picking ? <PickLayer picture={picture} hint={t("clipPickHint")} onPick={pick} /> : null}
          {note ? <Mark region={note.region} picture={picture} label={String(nextNumber(design.comments))} theme={theme} /> : null}
          {note && !compact ? <Popover region={note.region} picture={picture} frame={frame} theme={theme}>{composer}</Popover> : null}
          {onClose ? (
            <View style={{ position: "absolute", left: 10, top: 10 }}>
              <StageButton label={t("clipBackToCanvas")} icon="X" onPress={onClose} raised />
            </View>
          ) : null}
        </View>
        {isWritingBelow ? null : (
          <Controls
            player={player}
            clip={playing}
            clips={clips}
            comments={onThisClip}
            picking={picking}
            compact={compact}
            narrow={compact || stageWidth < 640}
            theme={theme}
            t={t}
            onClip={(id) => showClip(id)}
            onPick={readOnly ? undefined : togglePicking}
            onComment={goTo}
            onFullscreen={isWeb && !compact ? () => toggleFullscreen(root.current as unknown as HTMLElement) : undefined}
          />
        )}
      </View>
      {isWritingBelow ? (
        <View style={{ backgroundColor: theme.surface0, borderTopLeftRadius: 16, borderTopRightRadius: 16, padding: 14 }}>{composer}</View>
      ) : (
        notes
      )}
    </View>
  );
}

function nextNumber(comments: readonly Comment[]): number {
  return Math.max(0, ...comments.map(({ number }) => number)) + 1;
}

/** Shown until the player has the real picture, so the stage never starts out black. */
function Poster({ player, poster }: { player: ClipPlayer; poster: string | null }) {
  const isNeeded = usePlayback(player, ({ hasPicture }) => !hasPicture);
  if (!isNeeded || !poster) return null;
  return (
    <View pointerEvents="none" style={FILL}>
      <Image source={{ uri: poster }} resizeMode="contain" style={{ width: "100%", height: "100%" }} />
    </View>
  );
}

function StageStatus({ player, offersPlay, host, fileName, t }: { player: ClipPlayer; offersPlay: boolean; host: string; fileName: string; t: Translate }) {
  const status = usePlayback(player, (state) => state.status);
  const isLoading = usePlayback(player, (state) => state.status === "opening" || (state.status === "ready" && (!state.hasPicture || state.waiting)));
  const isSilenced = usePlayback(player, (state) => state.isSilenced && !state.paused);
  const isStill = usePlayback(player, (state) => state.paused && state.hasPicture && state.time < 0.05);
  const percent = usePlayback(player, (state) => (state.hasPicture ? 0 : Math.round(state.progress * 100)));
  const [isSlow, setIsSlow] = useState(false);
  useEffect(() => {
    if (!isLoading) return;
    const timer = setTimeout(() => setIsSlow(true), 500);
    return () => {
      clearTimeout(timer);
      setIsSlow(false);
    };
  }, [isLoading]);

  const problem =
    status === "missing"
      ? t("clipMissing", { host, file: fileName })
      : status === "changed"
        ? t("clipChanged", { file: fileName })
        : status === "unplayable"
          ? t("clipUnplayable")
          : null;
  if (problem) {
    return (
      <View style={[FILL, { alignItems: "center", justifyContent: "center", padding: 20 }]}>
        <View style={{ maxWidth: 360, padding: 18, gap: 12, borderRadius: 14, backgroundColor: "rgba(16,17,19,0.88)", alignItems: "center" }}>
          <Text accessibilityRole="alert" style={{ color: STAGE.text, fontSize: 14, lineHeight: 21, textAlign: "center" }}>
            {problem}
          </Text>
          <StageButton label={t("clipRetry")} text={t("clipRetry")} onPress={player.retry} raised />
        </View>
      </View>
    );
  }
  const line =
    status === "away" ? t("clipAway", { host }) : isSilenced ? t("clipTapForSound") : isLoading && isSlow && percent > 0 ? `${percent}%` : null;
  return (
    <View pointerEvents="none" style={[FILL, { alignItems: "center", justifyContent: "center" }]}>
      {isLoading && isSlow ? (
        <ActivityIndicator color="#fff" size="large" />
      ) : isStill && offersPlay ? (
        <View style={{ width: 68, height: 68, borderRadius: 34, backgroundColor: "rgba(16,17,19,0.55)", alignItems: "center", justifyContent: "center" }}>
          <Icon name="Play" size={28} color="#fff" />
        </View>
      ) : null}
      {line ? (
        <View
          accessibilityLiveRegion="polite"
          style={{ position: "absolute", bottom: 14, flexDirection: "row", alignItems: "center", gap: 7, borderRadius: 16, paddingHorizontal: 13, paddingVertical: 7, backgroundColor: "rgba(16,17,19,0.82)" }}
        >
          {isSilenced ? <Icon name="VolumeX" size={14} color={STAGE.text} /> : null}
          <Text style={{ color: STAGE.text, fontSize: 13 }}>{line}</Text>
        </View>
      ) : null}
    </View>
  );
}

/** Where the picture is touched, or dragged across, while a comment is being placed. */
function PickLayer({ picture, hint, onPick }: { picture: Box; hint: string; onPick: (region: AnchorRegion) => void }) {
  const layer = useRef<View>(null);
  const origin = useRef({ x: 0, y: 0 });
  const [drag, setDrag] = useState<{ from: { x: number; y: number }; to: { x: number; y: number } } | null>(null);
  useEffect(() => {
    layer.current?.measureInWindow((x, y) => {
      origin.current = { x, y };
    });
  }, [picture]);

  const at = ({ nativeEvent }: GestureResponderEvent) => ({
    x: clamp((nativeEvent.pageX - origin.current.x - picture.x) / picture.width, 0, 1),
    y: clamp((nativeEvent.pageY - origin.current.y - picture.y) / picture.height, 0, 1),
  });
  const boxOf = ({ from, to }: NonNullable<typeof drag>) => ({
    x: Math.min(from.x, to.x),
    y: Math.min(from.y, to.y),
    width: Math.abs(from.x - to.x),
    height: Math.abs(from.y - to.y),
  });
  const isBox = ({ width, height }: Size) => width * picture.width > MIN_BOX && height * picture.height > MIN_BOX;
  const box = drag ? boxOf(drag) : null;

  return (
    <View
      ref={layer}
      testID="design-canvas-pick"
      onStartShouldSetResponder={() => true}
      onResponderTerminationRequest={() => false}
      onResponderGrant={(event) => {
        const point = at(event);
        setDrag({ from: point, to: point });
      }}
      onResponderMove={(event) => {
        const to = at(event);
        setDrag((known) => known && { ...known, to });
      }}
      onResponderRelease={(event) => {
        if (!drag) return;
        const area = boxOf({ from: drag.from, to: at(event) });
        setDrag(null);
        onPick(isBox(area) ? { kind: "box", ...area } : { kind: "point", x: drag.from.x, y: drag.from.y });
      }}
      onResponderTerminate={() => setDrag(null)}
      style={[FILL, isWeb ? ({ cursor: "crosshair" } as object) : null]}
    >
      {box && isBox(box) ? <BoxOutline box={box} picture={picture} /> : null}
      {drag ? null : (
        <View pointerEvents="none" style={{ position: "absolute", top: 14, left: 0, right: 0, alignItems: "center" }}>
          <Text style={{ color: STAGE.text, fontSize: 13, borderRadius: 16, overflow: "hidden", paddingHorizontal: 13, paddingVertical: 7, backgroundColor: "rgba(16,17,19,0.82)" }}>
            {hint}
          </Text>
        </View>
      )}
    </View>
  );
}

function BoxOutline({ box, picture }: { box: Box; picture: Box }) {
  return (
    <View
      pointerEvents="none"
      style={{
        position: "absolute",
        left: picture.x + box.x * picture.width,
        top: picture.y + box.y * picture.height,
        width: box.width * picture.width,
        height: box.height * picture.height,
        borderWidth: 2,
        borderColor: "#fff",
        borderRadius: 5,
        backgroundColor: "rgba(255,255,255,0.12)",
      }}
    />
  );
}

function pinOf(region: AnchorRegion, picture: Box): { x: number; y: number } {
  return { x: picture.x + (region.x + (region.width ?? 0)) * picture.width, y: picture.y + region.y * picture.height };
}

function Mark({ region, picture, label, theme }: { region: AnchorRegion; picture: Box; label: string; theme: ThemeColors }) {
  const { x, y } = pinOf(region, picture);
  return (
    <>
      {region.kind === "box" ? <BoxOutline box={{ x: region.x, y: region.y, width: region.width ?? 0, height: region.height ?? 0 }} picture={picture} /> : null}
      <View
        pointerEvents="none"
        style={{
          position: "absolute",
          left: x,
          top: y - 30,
          minWidth: 30,
          height: 30,
          paddingHorizontal: 5,
          borderRadius: 15,
          borderBottomLeftRadius: 3,
          borderWidth: 2,
          borderColor: "#fff",
          backgroundColor: theme.accent,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <Text style={{ color: theme.accentForeground, fontSize: 13, fontWeight: "700" }}>{label}</Text>
      </View>
    </>
  );
}

function Pins({
  player,
  comments,
  picture,
  theme,
  hidden,
}: {
  player: ClipPlayer;
  comments: readonly Comment[];
  picture: Box;
  theme: ThemeColors;
  hidden: boolean;
}) {
  const near = usePlayback(player, ({ time }) =>
    comments.flatMap(({ id, anchor }) => (Math.abs(anchor.clip!.time - time) < PIN_SECONDS ? [id] : [])).join(" "),
  );
  if (hidden || !near || picture.width <= 0) return null;
  const ids = near.split(" ");
  return comments
    .filter(({ id, anchor }) => ids.includes(id) && anchor.region)
    .map(({ id, number, anchor }) => <Mark key={id} region={anchor.region!} picture={picture} label={String(number)} theme={theme} />);
}

const POPOVER = { width: 300, height: 140 };

function Popover({ region, picture, frame, theme, children }: { region: AnchorRegion; picture: Box; frame: Size; theme: ThemeColors; children: ReactNode }) {
  const pin = pinOf(region, picture);
  const isRight = pin.x + 40 + POPOVER.width < frame.width - 8;
  return (
    <View
      testID="design-canvas-note"
      style={{
        position: "absolute",
        width: POPOVER.width,
        left: isRight ? pin.x + 40 : clamp(pin.x - POPOVER.width - 12, 8, Math.max(8, frame.width - POPOVER.width - 8)),
        top: clamp(pin.y - 24, 10, Math.max(10, frame.height - POPOVER.height - 10)),
        padding: 12,
        borderRadius: 15,
        borderWidth: 1,
        borderColor: theme.border,
        backgroundColor: theme.surface0,
      }}
    >
      {children}
    </View>
  );
}

function NoteComposer({
  note,
  saving,
  compact,
  theme,
  t,
  onText,
  onCancel,
  onSave,
}: {
  note: Note;
  saving: boolean;
  compact: boolean;
  theme: ThemeColors;
  t: Translate;
  onText: (text: string) => void;
  onCancel: () => void;
  onSave: () => void;
}) {
  const canSave = note.text.trim() !== "" && !saving;
  return (
    <View style={{ gap: 8 }}>
      <TextInput
        autoFocus
        testID="design-canvas-note-text"
        accessibilityLabel={t("commentPlaceholder")}
        placeholder={t("commentPlaceholder")}
        placeholderTextColor={theme.foregroundMuted}
        value={note.text}
        onChangeText={onText}
        editable={!saving}
        multiline
        onKeyPress={(event) => {
          const key = event.nativeEvent as unknown as { key: string; metaKey?: boolean; ctrlKey?: boolean };
          if (key.key === "Escape") onCancel();
          else if (key.key === "Enter" && (key.metaKey || key.ctrlKey) && canSave) onSave();
        }}
        style={{
          color: theme.foreground,
          fontSize: compact ? 16 : 15,
          lineHeight: compact ? 23 : 21,
          minHeight: compact ? 72 : 64,
          maxHeight: 140,
          padding: 0,
          textAlignVertical: "top",
          ...(isWeb ? { outlineStyle: "none" as never } : {}),
        }}
      />
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Moment time={note.time} theme={theme} />
        <View style={{ flex: 1 }} />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("cancel")}
          onPress={onCancel}
          disabled={saving}
          style={(state) => ({
            width: compact ? 44 : 34,
            height: compact ? 44 : 34,
            borderRadius: 9,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: (state as { hovered?: boolean }).hovered ? theme.surface2 : "transparent",
          })}
        >
          <Icon name="X" size={17} color={theme.foregroundMuted} />
        </Pressable>
        <Pressable
          testID="design-canvas-note-save"
          accessibilityRole="button"
          disabled={!canSave}
          onPress={onSave}
          style={{
            height: compact ? 44 : 36,
            paddingHorizontal: 16,
            borderRadius: 10,
            justifyContent: "center",
            backgroundColor: theme.accent,
            opacity: canSave ? 1 : 0.4,
          }}
        >
          <Text style={{ color: theme.accentForeground, fontSize: 14, fontWeight: "600" }}>{t("clipNoteAdd")}</Text>
        </Pressable>
      </View>
    </View>
  );
}

/** The same number as on the picture and the track. */
function NoteNumber({ number, isOpen, theme }: { number: number; isOpen: boolean; theme: ThemeColors }) {
  return (
    <View
      style={{
        minWidth: 20,
        height: 20,
        paddingHorizontal: 5,
        borderRadius: 10,
        borderBottomLeftRadius: 2,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: isOpen ? theme.accent : theme.surface2,
      }}
    >
      <Text style={{ color: isOpen ? theme.accentForeground : theme.foregroundMuted, fontSize: 11, fontWeight: "700", fontVariant: ["tabular-nums"] }}>
        {number}
      </Text>
    </View>
  );
}

function Moment({ time, theme }: { time: number; theme: ThemeColors }) {
  return (
    <Text
      style={{
        color: theme.accent,
        fontSize: 12.5,
        fontWeight: "600",
        fontVariant: ["tabular-nums"],
        borderRadius: 6,
        overflow: "hidden",
        paddingHorizontal: 7,
        paddingVertical: 2,
        backgroundColor: theme.surface2,
      }}
    >
      {formatClock(time, true)}
    </Text>
  );
}

function StageButton({
  label,
  icon,
  text,
  onPress,
  selected = false,
  raised = false,
  compact = false,
  testID,
}: {
  label: string;
  icon?: string;
  text?: string;
  onPress: () => void;
  selected?: boolean;
  raised?: boolean;
  compact?: boolean;
  testID?: string;
}) {
  const color = selected ? STAGE.background : STAGE.text;
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected }}
      onPress={onPress}
      style={(state) => ({
        height: compact ? 44 : 34,
        minWidth: compact ? 44 : 34,
        paddingHorizontal: text ? 12 : 8,
        borderRadius: 9,
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: 7,
        backgroundColor: selected
          ? STAGE.text
          : raised || (state as { hovered?: boolean }).hovered || state.pressed
            ? STAGE.raised
            : "transparent",
      })}
    >
      {icon ? <Icon name={icon} size={18} color={color} /> : null}
      {text ? <Text style={{ color, fontSize: 14, fontWeight: "500" }}>{text}</Text> : null}
    </Pressable>
  );
}

function Controls({
  player,
  clip,
  clips,
  comments,
  picking,
  compact,
  narrow,
  theme,
  t,
  onClip,
  onPick,
  onComment,
  onFullscreen,
}: {
  player: ClipPlayer;
  clip: Clip;
  clips: readonly Clip[];
  comments: readonly Comment[];
  picking: boolean;
  compact: boolean;
  narrow: boolean;
  theme: ThemeColors;
  t: Translate;
  onClip: (id: string) => void;
  onPick?: () => void;
  onComment: (comment: Comment) => void;
  onFullscreen?: () => void;
}) {
  const paused = usePlayback(player, (state) => state.paused);
  const muted = usePlayback(player, (state) => state.muted);
  const films = clips.length > 1 ? <Films clips={clips} selected={clip.id} narrow={narrow} compact={compact} onClip={onClip} /> : null;
  return (
    <View style={{ paddingHorizontal: 18, paddingTop: 6, paddingBottom: 14 }}>
      <Track player={player} duration={clip.video.duration} comments={comments} compact={compact} theme={theme} t={t} onComment={onComment} />
      {narrow ? films : null}
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <StageButton testID="design-canvas-play" compact={compact} label={t(paused ? "clipPlayButton" : "clipPause")} icon={paused ? "Play" : "Pause"} onPress={player.toggle} />
        <StageButton compact={compact} label={t(muted ? "clipUnmute" : "clipMute")} icon={muted ? "VolumeX" : "Volume2"} onPress={() => player.setMuted(!muted)} />
        <Clock player={player} duration={clip.video.duration} />
        {narrow ? <View style={{ flex: 1 }} /> : (
          <>
            <Text numberOfLines={1} style={{ color: STAGE.muted, fontSize: 13, flexShrink: 1, maxWidth: 260 }}>
              {clip.title}
            </Text>
            <View style={{ flex: 1, minWidth: 0, alignItems: "center" }}>{films}</View>
          </>
        )}
        {onPick ? (
          <StageButton testID="design-canvas-clip-comment" compact={compact} label={compact ? t("clipNote") : `${t("clipNote")} (C)`} icon="MessageSquarePlus" text={t("clipNote")} selected={picking} onPress={onPick} />
        ) : null}
        {onFullscreen ? <StageButton label={t("clipFullscreen")} icon="Maximize" onPress={onFullscreen} /> : null}
      </View>
    </View>
  );
}

function Clock({ player, duration }: { player: ClipPlayer; duration: number }) {
  const now = usePlayback(player, ({ time }) => formatClock(time, true));
  return (
    <Text numberOfLines={1} style={{ flexShrink: 0, color: STAGE.muted, fontSize: 13, fontVariant: ["tabular-nums"], marginLeft: 6, marginRight: 8 }}>
      <Text style={{ color: STAGE.text }}>{now}</Text> / {formatClock(duration)}
    </Text>
  );
}

function Films({ clips, selected, compact, narrow, onClip }: { clips: readonly Clip[]; selected: string; narrow: boolean; compact: boolean; onClip: (id: string) => void }) {
  const posters = useMemo(() => new Map(clips.map(({ id, html }) => [id, posterOf(html)])), [clips]);
  const height = compact ? 56 : 50;
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      style={{ flexGrow: 0, maxWidth: "100%", ...(narrow ? { alignSelf: "center" as const, marginBottom: 6 } : {}) }}
      contentContainerStyle={{ gap: 8, padding: 3 }}
    >
      {clips.map(({ id, title, video }) => {
        const poster = posters.get(id);
        const on = id === selected;
        return (
          <Pressable
            key={id}
            testID={`design-canvas-film-${id}`}
            accessibilityRole="button"
            accessibilityLabel={title}
            accessibilityState={{ selected: on }}
            onPress={() => onClip(id)}
            style={(state) => ({
              height,
              width: clamp((height * video.width) / video.height, 28, 100),
              borderRadius: 8,
              overflow: "hidden",
              backgroundColor: STAGE.raised,
              opacity: on ? 1 : (state as { hovered?: boolean }).hovered ? 0.85 : 0.55,
              ...(isWeb ? { boxShadow: on ? "0 0 0 2px #fff" : "none" } : { borderWidth: on ? 2 : 0, borderColor: "#fff" }),
            })}
          >
            {poster ? <Image source={{ uri: poster }} resizeMode="cover" style={{ width: "100%", height: "100%" }} /> : null}
          </Pressable>
        );
      })}
    </ScrollView>
  );
}

function Track({
  player,
  duration,
  comments,
  compact,
  theme,
  t,
  onComment,
}: {
  player: ClipPlayer;
  duration: number;
  comments: readonly Comment[];
  compact: boolean;
  theme: ThemeColors;
  t: Translate;
  onComment: (comment: Comment) => void;
}) {
  const track = useRef<View>(null);
  const place = useRef({ x: 0, width: 1 });
  const wasPlaying = useRef(false);
  const share = usePlayback(player, ({ time }) => Math.round(clamp(time / duration, 0, 1) * 2_000) / 2_000);
  const second = usePlayback(player, ({ time }) => Math.floor(time));
  const height = compact ? 40 : 34;
  const middle = height / 2;
  const knob = compact ? 18 : 14;
  const mark = compact ? 21 : 18;

  const measure = () =>
    track.current?.measureInWindow((x, _y, width) => {
      if (width > 0) place.current = { x, width };
    });
  const seek = ({ nativeEvent }: GestureResponderEvent) =>
    player.seek(clamp((nativeEvent.pageX - place.current.x) / place.current.width, 0, 1) * duration);

  return (
    <View
      ref={track}
      testID="design-canvas-track"
      accessible={false}
      onLayout={measure}
      onStartShouldSetResponder={() => true}
      onResponderTerminationRequest={() => false}
      onResponderGrant={(event) => {
        measure();
        wasPlaying.current = !player.get().paused;
        player.pause();
        seek(event);
      }}
      onResponderMove={seek}
      onResponderRelease={() => {
        if (wasPlaying.current) player.play();
      }}
      style={[{ height }, isWeb ? ({ cursor: "pointer", touchAction: "none" } as object) : null]}
    >
      <View
        accessible
        accessibilityRole="adjustable"
        accessibilityLabel={t("clipPosition")}
        aria-valuemin={0}
        aria-valuemax={Math.round(duration)}
        aria-valuenow={second}
        aria-valuetext={formatClock(second)}
        accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
        onAccessibilityAction={({ nativeEvent }) => player.seek(clamp(player.get().time + (nativeEvent.actionName === "increment" ? 1 : -1), 0, duration))}
        pointerEvents="none"
        style={{ position: "absolute", left: 0, right: 0, top: middle - 2, height: 4, borderRadius: 2, backgroundColor: STAGE.line }}
      >
        <View style={{ height: 4, width: `${share * 100}%`, borderRadius: 2, backgroundColor: STAGE.text }} />
      </View>
      <View
        pointerEvents="none"
        style={{ position: "absolute", top: middle - knob / 2, left: `${share * 100}%`, marginLeft: -knob / 2, width: knob, height: knob, borderRadius: knob / 2, backgroundColor: "#fff" }}
      />
      {comments.map((comment) => (
        <Pressable
          key={comment.id}
          accessibilityRole="button"
          accessibilityLabel={`${t("clipNote")} ${comment.number}, ${formatClock(comment.anchor.clip!.time, true)}`}
          hitSlop={6}
          onPress={() => onComment(comment)}
          style={{
            position: "absolute",
            top: -2,
            left: `${clamp(comment.anchor.clip!.time / duration, 0, 1) * 100}%`,
            marginLeft: -mark / 2,
            minWidth: mark,
            height: mark,
            borderRadius: mark / 2,
            borderBottomLeftRadius: 2,
            borderWidth: 1.5,
            borderColor: STAGE.background,
            backgroundColor: theme.accent,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Text style={{ color: theme.accentForeground, fontSize: compact ? 11.5 : 10.5, fontWeight: "700" }}>{comment.number}</Text>
        </Pressable>
      ))}
    </View>
  );
}

function Notes({
  comments,
  clips,
  pending,
  sending,
  canSend,
  maxHeight,
  compact,
  theme,
  t,
  onPick,
  onRemove,
  onSend,
}: {
  comments: readonly Comment[];
  clips: readonly Clip[];
  pending: number;
  sending: boolean;
  canSend: boolean;
  /** Set when the comments are below the picture. */
  maxHeight: number | null;
  compact: boolean;
  theme: ThemeColors;
  t: Translate;
  onPick: (comment: Comment) => void;
  onRemove?: (comment: Comment) => void;
  onSend: () => void;
}) {
  return (
    <View
      testID="design-canvas-notes"
      style={{
        backgroundColor: theme.surface0,
        borderColor: theme.border,
        ...(maxHeight !== null
          ? { maxHeight, borderTopLeftRadius: 16, borderTopRightRadius: 16, overflow: "hidden" }
          : { width: NOTES_WIDTH, borderLeftWidth: 1 }),
      }}
    >
      <ScrollView style={maxHeight !== null ? { flexGrow: 0, flexShrink: 1 } : { flex: 1 }} contentContainerStyle={{ padding: 12, gap: 4 }}>
        {comments.map((comment) => {
          const clip = clips.find(({ id }) => id === comment.anchor.artboardId);
          const isEarlier = clip?.video.sourceId !== comment.anchor.clip!.sourceId;
          const status = comment.status === "sent" ? t("sectionSent") : comment.status === "resolved" ? t("sectionResolved") : null;
          return (
            <Pressable
              key={comment.id}
              accessibilityRole="button"
              onPress={() => onPick(comment)}
              style={(state) => ({
                padding: 10,
                gap: 4,
                borderRadius: 11,
                backgroundColor: state.pressed || (state as { hovered?: boolean }).hovered ? theme.surface1 : "transparent",
                opacity: comment.status === "pending" ? 1 : 0.8,
              })}
            >
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                <NoteNumber number={comment.number} isOpen={comment.status !== "resolved"} theme={theme} />
                <Moment time={comment.anchor.clip!.time} theme={theme} />
                <Text numberOfLines={1} style={{ flex: 1, color: theme.foregroundMuted, fontSize: 12.5 }}>
                  {[isEarlier ? t("clipEarlierCut") : null, status, clips.length > 1 ? clip?.title : null].filter(Boolean).join(" · ")}
                </Text>
                {onRemove && comment.status !== "resolved" ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t("delete")}
                    hitSlop={10}
                    onPress={() => onRemove(comment)}
                    style={{ width: 22, height: 22, alignItems: "center", justifyContent: "center" }}
                  >
                    <Icon name="X" size={14} color={theme.foregroundMuted} />
                  </Pressable>
                ) : null}
              </View>
              <Text style={{ color: theme.foreground, fontSize: 14, lineHeight: 20 }}>{comment.body}</Text>
              {comment.resolution ? <Text style={{ color: theme.foregroundMuted, fontSize: 13, lineHeight: 18 }}>{comment.resolution}</Text> : null}
            </Pressable>
          );
        })}
      </ScrollView>
      {pending > 0 ? (
        <View style={{ padding: 12, gap: 8, borderTopWidth: 1, borderColor: theme.border }}>
          <Pressable
            testID="design-canvas-notes-send"
            accessibilityRole="button"
            disabled={!canSend || sending}
            onPress={onSend}
            style={{
              height: compact ? 44 : 40,
              borderRadius: 10,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              gap: 7,
              backgroundColor: theme.accent,
              opacity: canSend ? 1 : 0.4,
            }}
          >
            {sending ? <ActivityIndicator size="small" color={theme.accentForeground} /> : <Icon name="ArrowUp" size={16} color={theme.accentForeground} />}
            <Text style={{ color: theme.accentForeground, fontSize: 14, fontWeight: "600" }}>{t("clipNotesSend", { count: String(pending) })}</Text>
          </Pressable>
          {canSend ? null : <Text style={{ color: theme.foregroundMuted, fontSize: 12, textAlign: "center" }}>{t("sendNeedLeftChat")}</Text>}
        </View>
      ) : null}
    </View>
  );
}
