import type { OpenVideoOutput } from "../shared/video";
import type { PlayerCommand, PlayerEvent } from "./web/video-page";

export type ClipStatus =
  | "opening"
  | "ready"
  /** The computer with the clip does not answer; the feed keeps trying. */
  | "away"
  | "missing"
  | "changed"
  | "unplayable";

export interface ClipFeedOptions {
  open(wholeFile: boolean): Promise<OpenVideoOutput>;
  read(key: string, offset: number, length: number): Promise<Uint8Array>;
  send(command: PlayerCommand): void;
  onStatus(status: ClipStatus): void;
  poster: string | null;
  /** True where a message to the player can only be text. */
  asText: boolean;
}

export interface ClipFeed {
  load(at: number, muted: boolean): void;
  handle(event: PlayerEvent): void;
  stop(): void;
}

/** Enough at once that a phone on a slow relay still gets more than the clip plays. */
const READS_AT_ONCE = 6;
const RETRY_MS = [400, 1_000, 2_000, 4_000];

function toBase64(bytes: Uint8Array): string {
  let text = "";
  for (let at = 0; at < bytes.length; at += 8_192) {
    text += String.fromCharCode.apply(null, bytes.subarray(at, at + 8_192) as unknown as number[]);
  }
  return btoa(text);
}

/** Answers the player's reads from the computer that has the clip, through lost connections and changed files. */
export function createClipFeed(options: ClipFeedOptions): ClipFeed {
  let token = 0;
  let stopped = false;
  let key = "";
  let isWhole = false;
  let status: ClipStatus = "opening";
  let last = { time: 0, muted: false, isPlaying: false };

  const setStatus = (next: ClipStatus) => {
    if (stopped || next === status) return;
    status = next;
    options.onStatus(next);
  };

  /** Repeats a request until it is answered or no longer wanted. */
  async function keepAsking<T>(own: number, ask: () => Promise<T>): Promise<T | null> {
    for (let attempt = 0; ; attempt++) {
      try {
        const answer = await ask();
        return own === token && !stopped ? answer : null;
      } catch {
        if (own !== token || stopped) return null;
        if (attempt > 0) setStatus("away");
        await new Promise((resolve) => setTimeout(resolve, RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)]));
        if (own !== token || stopped) return null;
      }
    }
  }

  async function load(at: number, muted: boolean, resume: boolean): Promise<void> {
    const own = ++token;
    last = { time: at, muted, isPlaying: resume };
    const opened = await keepAsking(own, () => options.open(isWhole));
    if (!opened) return;
    if (opened.status !== "ready") {
      setStatus(opened.status);
      return;
    }
    key = opened.source.key;
    setStatus("ready");
    options.send({ type: "load", token: own, source: opened.source, at, poster: options.poster, muted, reads: READS_AT_ONCE });
    if (resume) options.send({ type: "play" });
  }

  async function answer(event: Extract<PlayerEvent, { type: "read" }>): Promise<void> {
    const bytes = await keepAsking(event.token, () => options.read(key, event.offset, event.length));
    if (!bytes) return;
    if (bytes.length !== event.length) {
      void load(last.time, last.muted, last.isPlaying);
      return;
    }
    setStatus("ready");
    const data = options.asText
      ? toBase64(bytes)
      : (bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
    options.send({ type: "bytes", token: event.token, id: event.id, data });
  }

  return {
    load: (at, muted) => void load(at, muted, false),
    handle(event) {
      if (stopped || !("token" in event) || event.token !== token) return;
      if (event.type === "read") void answer(event);
      else if (event.type === "state") last = { time: event.time, muted: event.muted, isPlaying: !event.paused };
      else if (event.type === "refused") {
        if (isWhole) {
          setStatus("unplayable");
          return;
        }
        isWhole = true;
        void load(last.time, last.muted, last.isPlaying);
      }
    },
    stop() {
      stopped = true;
      token++;
    },
  };
}
