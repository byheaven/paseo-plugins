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
    now: performance.now.bind(performance)
  };
  /** Longer than this and an animation is not on its way to rest by itself. */
  var ENDLESS_MS = 4000;
  var held = false;
  var heldAt = 0;
  var lost = 0;
  var lastFrame = 0;
  var frames = new Map();
  var due = new Map();
  var animations = [];
  var media = [];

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
    return native.interval(function () { if (!held) run.apply(window, args); }, delay);
  };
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
  }
  function drawings(act) {
    document.querySelectorAll("svg").forEach(function (svg) { if (svg[act]) svg[act](); });
  }
  function hold() {
    if (held) return;
    held = true;
    heldAt = native.now();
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
    drawings("unpauseAnimations");
    var waiting = Array.from(due.entries());
    due.clear();
    waiting.forEach(function (entry) { due.set(entry[0], entry[1]); });
    native.timeout(function () {
      waiting.forEach(function (entry) { if (due.delete(entry[0])) entry[1](); });
    }, 0);
    frames.forEach(function (entry, id) { if (entry.native === null) requestFrame(id); });
  }
  return {
    frame: native.frame,
    interval: native.interval,
    run: function (on) { if (on) release(); else hold(); },
    rest: function () { if (held) pauseAll(); }
  };
})()`;
