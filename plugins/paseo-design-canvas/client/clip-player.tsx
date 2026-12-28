import { HtmlFrame, type HtmlFrameHandle } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { Platform, View } from "react-native";
import type { OpenVideoOutput } from "../shared/video";
import { type ClipFeed, type ClipStatus, createClipFeed } from "./clip-feed";
import { mountPlayerFrame } from "./web/stage";
import { type PlayerCommand, type PlayerEvent, playerPage } from "./web/video-page";

export interface Playback {
  time: number;
  paused: boolean;
  waiting: boolean;
  muted: boolean;
  isSilenced: boolean;
  progress: number;
  hasPicture: boolean;
  status: ClipStatus;
}

export interface ClipToPlay {
  open(wholeFile: boolean): Promise<OpenVideoOutput>;
  read(key: string, offset: number, length: number): Promise<Uint8Array>;
  poster: string | null;
  at: number;
  startsPlaying: boolean;
}

export interface ClipPlayer {
  get(): Playback;
  subscribe(listener: () => void): () => void;
  load(clip: ClipToPlay): void;
  /** Opens the clip once more after it could not be. */
  retry(): void;
  play(): void;
  pause(): void;
  toggle(): void;
  seek(time: number): void;
  setMuted(muted: boolean): void;
  stop(): void;
  /** For the frame that draws the picture. */
  connect(send: (command: PlayerCommand) => void): void;
  receive(event: PlayerEvent): void;
}

const NOTHING: Playback = {
  time: 0,
  paused: true,
  waiting: false,
  muted: false,
  isSilenced: false,
  progress: 0,
  hasPicture: false,
  status: "opening",
};

const isWeb = Platform.OS === "web";

function createPlayer(onKey: (key: string, shift: boolean) => void): ClipPlayer {
  const listeners = new Set<() => void>();
  let state = NOTHING;
  let clip: ClipToPlay | null = null;
  let feed: ClipFeed | null = null;
  let send: ((command: PlayerCommand) => void) | null = null;
  let isReady = false;
  let startsPlaying = false;

  const set = (patch: Partial<Playback>) => {
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  };
  const post = (command: PlayerCommand) => {
    if (isReady) send?.(command);
  };
  const start = (at: number) => {
    feed?.stop();
    feed = null;
    if (!clip || !isReady) return;
    set({ status: "opening" });
    feed = createClipFeed({
      open: clip.open,
      read: clip.read,
      poster: clip.poster,
      send: post,
      onStatus: (status) => set({ status }),
      asText: !isWeb,
    });
    feed.load(at, state.muted);
  };

  return {
    get: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    load(next) {
      clip = next;
      startsPlaying = next.startsPlaying;
      set({ ...NOTHING, muted: state.muted, time: next.at });
      start(next.at);
    },
    retry: () => start(state.time),
    play: () => post({ type: "play" }),
    pause: () => post({ type: "pause" }),
    toggle: () => post({ type: state.paused ? "play" : "pause" }),
    seek(time) {
      set({ time });
      post({ type: "seek", time });
    },
    setMuted(muted) {
      set({ muted, isSilenced: false });
      post({ type: "mute", muted });
    },
    stop() {
      feed?.stop();
      feed = null;
      clip = null;
    },
    connect(next) {
      send = next;
      isReady = false;
    },
    receive(event) {
      if (event.type === "ready") {
        isReady = true;
        start(state.time);
        return;
      }
      if (event.type === "key") {
        onKey(event.key, event.shift);
        return;
      }
      feed?.handle(event);
      if (event.type === "state" && state.status !== "opening") {
        const { time, paused, waiting, muted, isSilenced, progress, hasPicture } = event;
        // Going back to a frame that is still on screen is not a picture less.
        set({ time, paused, waiting, muted, isSilenced, progress, hasPicture: hasPicture || state.hasPicture });
        if (hasPicture && startsPlaying) {
          startsPlaying = false;
          post({ type: "play" });
        }
      }
    },
  };
}

export function useClipPlayer(onKey: (key: string, shift: boolean) => void): ClipPlayer {
  const latest = useRef(onKey);
  latest.current = onKey;
  const player = useMemo(() => createPlayer((key, shift) => latest.current(key, shift)), []);
  useEffect(() => () => player.stop(), [player]);
  return player;
}

/** Redraws only when the selected part changes, while the time changes many times a second. */
export function usePlayback<T extends string | number | boolean>(player: ClipPlayer, select: (state: Playback) => T): T {
  return useSyncExternalStore(player.subscribe, () => select(player.get()));
}

export function PlayerFrame({ player }: { player: ClipPlayer }) {
  return isWeb ? <WebFrame player={player} /> : <NativeFrame player={player} />;
}

function WebFrame({ player }: { player: ClipPlayer }) {
  const host = useRef<View>(null);
  useEffect(() => {
    const frame = mountPlayerFrame(host.current as unknown as HTMLElement, player.receive);
    player.connect(frame.send);
    return frame.destroy;
  }, [player]);
  return <View ref={host} style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0 }} />;
}

function NativeFrame({ player }: { player: ClipPlayer }) {
  const frame = useRef<HtmlFrameHandle>(null);
  const html = useMemo(() => playerPage({ withPolicy: false }), []);
  useEffect(() => player.connect((command) => frame.current?.postMessage(command)), [player]);
  return (
    <View style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0 }}>
      <HtmlFrame
        ref={frame}
        html={html}
        fill
        scrollEnabled={false}
        onMessage={(message) => player.receive(message as PlayerEvent)}
        testID="design-canvas-player"
      />
    </View>
  );
}
