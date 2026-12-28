/** What the page around the player says to it, and hears back. Bytes are base64 only where binary cannot cross. */
export type PlayerCommand =
  | { type: "load"; token: number; source: PlayerSource; at: number; poster: string | null; muted: boolean; reads: number }
  | { type: "bytes"; token: number; id: number; data: ArrayBuffer | string }
  | { type: "play" }
  | { type: "pause" }
  | { type: "seek"; time: number }
  | { type: "mute"; muted: boolean };

export interface PlayerSource {
  mode: "segments" | "file";
  mime: string;
  bytes: number;
  duration: number;
  initBytes?: number;
  shift?: number;
  segments?: readonly (readonly [number, number, number])[];
}

export type PlayerEvent =
  | { type: "ready" }
  | { type: "read"; token: number; id: number; offset: number; length: number }
  | {
      type: "state";
      token: number;
      time: number;
      paused: boolean;
      waiting: boolean;
      muted: boolean;
      /** Playing without sound because the system wants a tap on the picture first. */
      isSilenced: boolean;
      /** Share of the file that has arrived; only while nothing can play yet. */
      progress: number;
      hasPicture: boolean;
    }
  | { type: "refused"; token: number; reason: string }
  | { type: "key"; key: string; shift: boolean };

const READ_BYTES = 512 * 1024;

/**
 * The player as a page of its own, so that phones, whose app has no video element, run the same one as the web. It
 * asks for bytes instead of loading them: the page has no network access and the clip has no address.
 */
const PLAYER_SOURCE = String.raw`(function () {
  "use strict";
  var READ = ${READ_BYTES};
  var video = document.getElementById("v");
  var token = 0, run = 0, reads = 4, source = null, url = null;
  var media = null, buffer = null, loaded = [], order = [], cursor = null, queue = [], arrived = {}, nextId = 1, inFlight = {};
  var parts = [], got = 0, wanted = null, wantsPlay = false, refused = false, waiting = false, isFull = false, isSilenced = false;

  function post(message) { window.parent.postMessage(message, "*"); }
  function report() {
    if (!source) return;
    post({
      type: "state", token: token, time: wanted === null ? video.currentTime : wanted, paused: !wantsPlay,
      waiting: waiting, muted: peek ? peek.muted : video.muted && !isSilenced, isSilenced: isSilenced, progress: source.bytes ? Math.min(1, got / source.bytes) : 0,
      hasPicture: video.readyState >= 2
    });
  }
  function refuse(reason) {
    if (refused) return;
    refused = true;
    post({ type: "refused", token: token, reason: String(reason) });
  }

  function reset() {
    run++;
    peek = null;
    inFlight = {}; arrived = {}; queue = []; order = []; loaded = []; cursor = null; parts = []; got = 0;
    media = null; buffer = null; wanted = null; refused = false; waiting = false; isFull = false;
    video.srcObject = null;
    video.removeAttribute("src");
    video.load();
    if (url) URL.revokeObjectURL(url);
    url = null;
  }

  // Reading: a queue of byte ranges, several under way at once, handed on in order.
  function pump() {
    while (queue.length && Object.keys(inFlight).length < reads) {
      var range = queue.shift();
      var id = nextId++;
      inFlight[id] = { range: range, run: run };
      post({ type: "read", token: token, id: id, offset: range.offset, length: range.length });
    }
  }
  function split(offset, length, unit) {
    for (var at = 0; at < length; at += READ) {
      queue.push({ offset: offset + at, length: Math.min(READ, length - at), unit: unit, last: at + READ >= length });
    }
  }
  function receive(message) {
    var entry = inFlight[message.id];
    if (!entry || message.token !== token) return;
    delete inFlight[message.id];
    var data = message.data;
    if (typeof data === "string") {
      var text = atob(data);
      data = new Uint8Array(text.length);
      for (var i = 0; i < text.length; i++) data[i] = text.charCodeAt(i);
    } else data = new Uint8Array(data);
    if (data.length !== entry.range.length) { refuse("short read"); return; }
    got += data.length;
    if (source.mode === "file") receivePart(entry.range, data);
    else if (entry.run === run) { arrived[entry.range.offset] = { data: data, range: entry.range }; append(); }
    pump();
    report();
  }

  // The whole file, for formats that cannot be played while they load.
  function receivePart(range, data) {
    parts[range.offset / READ] = data;
    if (got < source.bytes) return;
    url = URL.createObjectURL(new Blob(parts, { type: source.mime }));
    parts = [];
    video.src = url;
  }

  // Segments: from the keyframe before the wanted moment to the end, then whatever is missing before it.
  function indexAt(time) {
    var list = source.segments, index = 0;
    while (index + 1 < list.length && list[index + 1][0] <= time + 0.001) index++;
    return index;
  }
  function isBuffered(time) {
    var ranges = video.buffered;
    for (var i = 0; i < ranges.length; i++) if (ranges.start(i) <= time + 0.05 && ranges.end(i) > time) return true;
    return false;
  }
  function middleOf(index) {
    var list = source.segments;
    var end = index + 1 < list.length ? list[index + 1][0] : source.duration;
    return (list[index][0] + end) / 2;
  }
  function forgetEvicted() {
    for (var i = 0; i < loaded.length; i++) if (loaded[i] && !isBuffered(middleOf(i))) loaded[i] = false;
  }
  function startAt(time) {
    run++;
    inFlight = {}; arrived = {}; queue = []; cursor = null; isFull = false;
    if (buffer.updating) buffer.addEventListener("updateend", function once() { buffer.removeEventListener("updateend", once); fill(time); });
    else fill(time);
  }
  function fill(time) {
    forgetEvicted();
    var list = source.segments, first = indexAt(time), i;
    // Half an appended segment would be taken for the start of the next one.
    try { if (media.readyState === "open") buffer.abort(); } catch (e) {}
    buffer.timestampOffset = -source.shift;
    order = [];
    for (i = first; i < list.length; i++) if (!loaded[i]) order.push(i);
    for (i = 0; i < first; i++) if (!loaded[i]) order.push(i);
    split(0, source.initBytes, -1);
    order.forEach(function (index) { split(list[index][1], list[index][2], index); });
    cursor = queue.map(function (range) { return range.offset; });
    pump();
    append();
  }
  function append() {
    if (!buffer || buffer.updating || !cursor || !cursor.length) { finish(); return; }
    var next = arrived[cursor[0]];
    if (!next) return;
    try {
      buffer.appendBuffer(next.data);
    } catch (error) {
      if (error.name === "QuotaExceededError") makeRoom();
      else refuse(error.message);
      return;
    }
    delete arrived[cursor.shift()];
    if (next.range.last && next.range.unit >= 0) loaded[next.range.unit] = true;
  }
  // Longer clips than the browser keeps: what was watched goes first, then loading waits for playback.
  function makeRoom() {
    var start = video.buffered.length ? video.buffered.start(0) : 0;
    if (start < video.currentTime - 12) { buffer.remove(0, video.currentTime - 10); return; }
    isFull = true;
  }
  function finish() {
    if (!media || !buffer || buffer.updating || !cursor || cursor.length || media.readyState !== "open") return;
    try { media.endOfStream(); } catch (e) {}
  }

  function openSegments() {
    var Source = window.ManagedMediaSource || window.MediaSource;
    if (!Source || !Source.isTypeSupported(source.mime)) { refuse("type"); return; }
    if (window.ManagedMediaSource) video.disableRemotePlayback = true;
    media = new Source();
    var current = media, at = wanted === null ? 0 : wanted;
    media.addEventListener("sourceopen", function () {
      if (media !== current || buffer) return;
      try {
        buffer = media.addSourceBuffer(source.mime);
        media.duration = source.duration;
      } catch (error) { refuse(error.message); return; }
      buffer.addEventListener("updateend", function () { if (media === current) { append(); settle(); } });
      startAt(at);
    });
    // WebKit refuses the address of a source in a page without an origin, but takes the source itself.
    if (window.ManagedMediaSource) { video.srcObject = media; return; }
    url = URL.createObjectURL(media);
    video.src = url;
  }

  // Phones load no picture before playback, and a comment needs the one it is about: play silently until it is there.
  var peek = null;
  function endPeek() {
    if (!peek) return;
    var muted = peek.muted;
    peek = null;
    video.pause();
    video.muted = muted;
  }
  function showFirstPicture(own) {
    setTimeout(function () {
      if (own !== token || wantsPlay || video.readyState >= 2) return;
      peek = { muted: video.muted };
      video.muted = true;
      var attempt = video.play();
      if (attempt) attempt.catch(endPeek);
    }, 300);
  }

  function load(message) {
    reset();
    token = message.token;
    source = message.source;
    reads = message.reads;
    wanted = message.at > 0 ? message.at : null;
    video.muted = message.muted;
    if (message.poster) video.poster = message.poster; else video.removeAttribute("poster");
    if (source.mode === "segments") openSegments();
    else { split(0, source.bytes, 0); pump(); }
    showFirstPicture(token);
    report();
  }

  // Only one seek at a time, so dragging shows pictures on the way instead of none until it stops.
  function settle() {
    // A phone never finishes a seek in a whole file that it has no picture of yet.
    if (wanted === null || video.seeking || video.readyState < (source.mode === "file" ? 2 : 1)) return;
    var time = Math.min(wanted, Math.max(0, (video.duration || source.duration) - 0.001));
    wanted = null;
    if (Math.abs(video.currentTime - time) > 0.0005) video.currentTime = time;
  }
  function seek(time) {
    if (!source) return;
    wanted = Math.max(0, Math.min(time, source.duration));
    if (buffer) {
      forgetEvicted();
      var index = indexAt(wanted);
      var isComing = cursor && order.indexOf(index) >= 0 && cursor.indexOf(source.segments[index][1]) >= 0 && cursor.indexOf(source.segments[index][1]) < reads * 2;
      if (!loaded[index] && !isComing) startAt(wanted);
    }
    settle();
    report();
  }
  function play() {
    if (!source) return;
    endPeek();
    wantsPlay = true;
    if (video.ended || video.currentTime >= source.duration - 0.05) seek(0);
    var attempt = video.play();
    if (attempt) attempt.catch(function (error) {
      if (error.name !== "NotAllowedError") return;
      // Without a tap inside the page, a phone only lets silent playback start.
      isSilenced = !video.muted;
      video.muted = true;
      video.play().catch(function () { wantsPlay = false; report(); });
    });
    report();
  }
  function pause() { wantsPlay = false; video.pause(); report(); }

  video.addEventListener("seeked", function () { settle(); report(); });
  video.addEventListener("loadedmetadata", function () { settle(); report(); });
  video.addEventListener("loadeddata", function () { settle(); report(); });
  video.addEventListener("waiting", function () {
    waiting = true;
    // The browser may drop what it had loaded, for example when memory is short.
    if (buffer && loaded[indexAt(video.currentTime)] && !isBuffered(video.currentTime)) startAt(video.currentTime);
    report();
  });
  video.addEventListener("playing", function () { waiting = false; report(); });
  video.addEventListener("canplay", function () { waiting = false; endPeek(); settle(); if (wantsPlay && video.paused) video.play().catch(function () {}); report(); });
  video.addEventListener("ended", function () { wantsPlay = false; report(); });
  video.addEventListener("volumechange", report);
  video.addEventListener("timeupdate", function () { if (isFull) { isFull = false; append(); } });
  video.addEventListener("error", function () { if (video.error && source) refuse(video.error.message || video.error.code); });
  // The system can stop playback, for a call or when the app leaves the screen.
  video.addEventListener("pause", function () { if (wantsPlay && video.paused && !video.ended && !video.seeking) { wantsPlay = false; report(); } });

  // Asking for frames costs power even when nothing moves, so only while it plays.
  var lastReport = 0;
  var isTicking = false;
  function tick(now) {
    isTicking = !video.paused && !video.ended;
    if (!isTicking) return;
    if (source && now - lastReport > 40) { lastReport = now; report(); }
    requestAnimationFrame(tick);
  }
  video.addEventListener("play", function () { if (!isTicking) { isTicking = true; requestAnimationFrame(tick); } });

  document.addEventListener("click", function () {
    if (isSilenced) { isSilenced = false; video.muted = false; if (wantsPlay) { report(); return; } }
    if (wantsPlay) pause(); else play();
  });
  document.addEventListener("keydown", function (event) {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if ([" ", "ArrowLeft", "ArrowRight", "c", "C", "m", "M", "Escape"].indexOf(event.key) < 0) return;
    event.preventDefault();
    post({ type: "key", key: event.key, shift: event.shiftKey });
  });
  window.addEventListener("message", function (event) {
    var message = event.data;
    if (!message || typeof message !== "object") return;
    if (message.type === "load") load(message);
    else if (message.type === "bytes") receive(message);
    else if (message.type === "play") play();
    else if (message.type === "pause") pause();
    else if (message.type === "seek") seek(message.time);
    else if (message.type === "mute") { endPeek(); isSilenced = false; video.muted = message.muted; report(); }
  });
  post({ type: "ready" });
})();`;

/** Paseo's own frame adds its policy; the web's frame needs this one. */
const PLAYER_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; media-src blob:";

export function playerPage(options: { withPolicy: boolean }): string {
  const policy = options.withPolicy ? `<meta http-equiv="Content-Security-Policy" content="${PLAYER_CSP}">` : "";
  return `<!doctype html><html><head><meta charset="utf-8">${policy}<style>html,body{margin:0;height:100%;background:#101113;overflow:hidden;-webkit-tap-highlight-color:transparent}video{display:block;width:100%;height:100%;object-fit:contain}</style></head><body><video id="v" playsinline webkit-playsinline preload="auto"></video><script>${PLAYER_SOURCE}</script></body></html>`;
}
