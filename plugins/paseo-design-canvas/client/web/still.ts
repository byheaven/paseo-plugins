/**
 * Lets the canvas hold a page still. Runs before the page's own scripts, so their frames, timers and clock go
 * through here: while a page is held it does no work, and afterwards it goes on from where it stopped.
 */
export const STILL_SOURCE = String.raw`(function () {
  "use strict";
  var native = {
    frame: window.requestAnimationFrame.bind(window),
    cancelFrame: window.cancelAnimationFrame.bind(window),
    timeout: window.setTimeout.bind(window),
    clearTimeout: window.clearTimeout.bind(window),
    interval: window.setInterval.bind(window),
    clearInterval: window.clearInterval ? window.clearInterval.bind(window) : function () {},
    now: performance.now.bind(performance)
  };
  /** Longer than this and an animation is not on its way to rest by itself. */
  var ENDLESS_MS = 4000;
  var held = false;
  var heldAt = 0;
  var lost = 0;
  var lastFrame = 0;
  var lastInterval = 0;
  var frames = new Map();
  var due = new Map();
  var intervals = new Map();
  var animations = [];
  var media = [];
  var audioContexts = new Set();
  var suspendedAudio = new Set();

  function trackAudio(ctx) {
    if (!ctx) return;
    audioContexts.add(ctx);
    if (typeof ctx.addEventListener === "function") {
      ctx.addEventListener("statechange", function () {
        if (ctx.state === "closed") {
          audioContexts.delete(ctx);
          suspendedAudio.delete(ctx);
        }
      });
    }
  }
  function wrapAudio(Orig) {
    if (typeof Orig !== "function") return Orig;
    function WrappedAudioContext() {
      var target = typeof new.target === "function" ? new.target : WrappedAudioContext;
      var ctx = typeof Reflect === "object" && Reflect.construct
        ? Reflect.construct(Orig, arguments, target)
        : new Orig(arguments[0]);
      trackAudio(ctx);
      return ctx;
    }
    WrappedAudioContext.prototype = Orig.prototype;
    if (Object.setPrototypeOf) Object.setPrototypeOf(WrappedAudioContext, Orig);
    return WrappedAudioContext;
  }
  var NativeAudio = window.AudioContext;
  var NativeWebkitAudio = window.webkitAudioContext;
  if (typeof NativeAudio === "function") {
    var WrappedAudio = wrapAudio(NativeAudio);
    window.AudioContext = WrappedAudio;
    if (NativeWebkitAudio === NativeAudio) window.webkitAudioContext = WrappedAudio;
  }
  if (typeof NativeWebkitAudio === "function" && NativeWebkitAudio !== NativeAudio) {
    window.webkitAudioContext = wrapAudio(NativeWebkitAudio);
  }

  function startInterval(id) {
    var entry = intervals.get(id);
    if (!entry || entry.native !== null) return;
    entry.native = native.interval(function () {
      if (!held && intervals.has(id)) entry.run();
    }, entry.delay);
  }
  function addInterval(run, delay) {
    var id = ++lastInterval;
    intervals.set(id, { run: run, delay: delay, native: null });
    if (!held) startInterval(id);
    return id;
  }
  function removeInterval(id) {
    var entry = intervals.get(id);
    if (entry) {
      if (entry.native !== null) native.clearInterval(entry.native);
      intervals.delete(id);
    } else {
      native.clearInterval(id);
    }
  }

  function requestFrame(id) {
    frames.get(id).native = native.frame(function (time) {
      var entry = frames.get(id);
      if (!entry) return;
      if (held) { entry.native = null; return; }
      frames.delete(id);
      entry.run(time - lost);
    });
  }
  window.requestAnimationFrame = function (run) {
    var id = ++lastFrame;
    frames.set(id, { run: run, native: null });
    if (!held) requestFrame(id);
    return id;
  };
  window.cancelAnimationFrame = function (id) {
    var entry = frames.get(id);
    if (entry && entry.native !== null) native.cancelFrame(entry.native);
    frames.delete(id);
  };
  window.setTimeout = function (run, delay) {
    if (typeof run !== "function") return native.timeout(run, delay);
    var args = Array.prototype.slice.call(arguments, 2);
    var id = native.timeout(function () {
      if (held) due.set(id, function () { run.apply(window, args); });
      else run.apply(window, args);
    }, delay);
    return id;
  };
  window.clearTimeout = function (id) { due.delete(id); native.clearTimeout(id); };
  window.setInterval = function (run, delay) {
    if (typeof run !== "function") return native.interval(run, delay);
    var args = Array.prototype.slice.call(arguments, 2);
    return addInterval(function () { run.apply(window, args); }, delay);
  };
  window.clearInterval = function (id) { removeInterval(id); };
  performance.now = function () { return (held ? heldAt : native.now()) - lost; };

  /** Also what started since: a page can still react to the pointer or to a changed value. */
  function pauseAll() {
    (document.getAnimations ? document.getAnimations() : []).forEach(function (animation) {
      if (animation.playState !== "running" || !animation.effect) return;
      if (animation.effect.getComputedTiming().endTime - Number(animation.currentTime || 0) <= ENDLESS_MS) return;
      animation.pause();
      animations.push(animation);
    });
    document.querySelectorAll("video, audio").forEach(function (node) {
      if (node.paused) return;
      node.pause();
      media.push(node);
    });
    audioContexts.forEach(function (ctx) {
      if (ctx.state === "closed") {
        audioContexts.delete(ctx);
        suspendedAudio.delete(ctx);
        return;
      }
      if (ctx.state !== "running" || typeof ctx.suspend !== "function") return;
      suspendedAudio.add(ctx);
      try {
        var result = ctx.suspend();
        if (result && typeof result.catch === "function") result.catch(function () {});
      } catch (e) {}
    });
  }
  function drawings(act) {
    document.querySelectorAll("svg").forEach(function (svg) { if (svg[act]) svg[act](); });
  }
  function hold() {
    if (held) return;
    held = true;
    heldAt = native.now();
    intervals.forEach(function (entry) {
      if (entry.native !== null) {
        native.clearInterval(entry.native);
        entry.native = null;
      }
    });
    pauseAll();
    drawings("pauseAnimations");
  }
  function release() {
    if (!held) return;
    held = false;
    lost += native.now() - heldAt;
    // Only the ones held here; the page may have cancelled one of them meanwhile.
    animations.splice(0).forEach(function (animation) { if (animation.playState === "paused") animation.play(); });
    media.splice(0).forEach(function (node) { var played = node.play(); if (played) played.catch(function () {}); });
    suspendedAudio.forEach(function (ctx) {
      if (ctx.state !== "suspended" || typeof ctx.resume !== "function") return;
      try {
        var result = ctx.resume();
        if (result && typeof result.catch === "function") result.catch(function () {});
      } catch (e) {}
    });
    suspendedAudio.clear();
    drawings("unpauseAnimations");
    var waiting = Array.from(due.entries());
    due.clear();
    waiting.forEach(function (entry) { due.set(entry[0], entry[1]); });
    native.timeout(function () {
      waiting.forEach(function (entry) { if (due.delete(entry[0])) entry[1](); });
    }, 0);
    intervals.forEach(function (_entry, id) { startInterval(id); });
    frames.forEach(function (entry, id) { if (entry.native === null) requestFrame(id); });
  }
  return {
    frame: native.frame,
    interval: addInterval,
    run: function (on) { if (on) release(); else hold(); },
    rest: function () { if (held) pauseAll(); }
  };
})()`;
