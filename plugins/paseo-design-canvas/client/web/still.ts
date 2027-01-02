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
    eval: typeof window.eval === "function" ? window.eval : null,
    now: performance.now.bind(performance)
  };
  /** Longer than this and an animation is not on its way to rest by itself. */
  var ENDLESS_MS = 4000;
  var held = false;
  var heldAt = 0;
  var lost = 0;
  var runEpoch = 0;
  var lastFrame = 0;
  var lastTimer = 0;
  var lastInternalInterval = 0;
  var frames = new Map();
  var due = new Map();
  var pageTimers = new Map();
  var internalIntervals = new Map();
  var animations = [];
  var media = [];
  var audioContexts = new Map();
  var wrappedAudioProtos = typeof WeakSet === "function" ? new WeakSet() : null;

  function syncAudioState(ctx, entry) {
    if (ctx.state !== entry.lastState) {
      entry.lastState = ctx.state;
      entry.stateGen++;
    }
  }

  function patchAudioProto(Orig) {
    var proto = Orig && Orig.prototype;
    if (!proto || (wrappedAudioProtos && wrappedAudioProtos.has(proto))) return;
    if (wrappedAudioProtos) wrappedAudioProtos.add(proto);
    try {
      var origSuspend = proto.suspend;
      if (typeof origSuspend === "function") {
        proto.suspend = function () {
          var entry = audioContexts.get(this);
          if (entry && entry.internalSuspendDepth === 0) {
            entry.heldByUs = false;
            entry.userPaused = true;
            var res = origSuspend.apply(this, arguments);
            if (res && typeof res.catch === "function") {
              var ctx = this;
              res.catch(function () {
                if (audioContexts.get(ctx) === entry && ctx.state === "running") {
                  entry.userPaused = false;
                  if (held) reconcileAudio(ctx);
                }
              });
            }
            return res;
          }
          return origSuspend.apply(this, arguments);
        };
      }
      var origResume = proto.resume;
      if (typeof origResume === "function") {
        proto.resume = function () {
          var entry = audioContexts.get(this);
          if (entry && entry.internalResumeDepth === 0) {
            entry.userPaused = false;
          }
          return origResume.apply(this, arguments);
        };
      }
    } catch (e) {}
  }

  function runAudioOp(ctx, entry, kind) {
    var fn = ctx[kind];
    if (typeof fn !== "function") return;
    var startedEpoch = runEpoch;
    var startedStateGen = entry.stateGen;
    if (kind === "suspend") {
      entry.suspendInFlight++;
      if (!entry.userPaused) entry.heldByUs = true;
    } else {
      entry.resumeInFlight++;
    }
    var result;
    try {
      if (kind === "suspend") entry.internalSuspendDepth++;
      else entry.internalResumeDepth++;
      try {
        result = fn.call(ctx);
      } finally {
        if (kind === "suspend") entry.internalSuspendDepth--;
        else entry.internalResumeDepth--;
      }
    } catch (e) {
      if (kind === "suspend") {
        entry.suspendInFlight--;
        if (entry.suspendInFlight === 0 && ctx.state === "running" && runEpoch === startedEpoch) entry.heldByUs = false;
      } else {
        entry.resumeInFlight--;
        if (!held && entry.suspendInFlight === 0 && runEpoch === startedEpoch) entry.heldByUs = false;
      }
      if (ctx.state === "closed") audioContexts.delete(ctx);
      return;
    }
    if (kind === "resume" && !held && ctx.state === "running" && entry.suspendInFlight === 0 && runEpoch === startedEpoch) {
      entry.heldByUs = false;
    }
    var settled = false;
    function finish(ok) {
      if (settled) return;
      settled = true;
      if (kind === "suspend") entry.suspendInFlight--;
      else entry.resumeInFlight--;
      if (!audioContexts.has(ctx)) return;
      syncAudioState(ctx, entry);
      if (ctx.state === "closed") {
        audioContexts.delete(ctx);
        return;
      }
      // Re-reconcile whenever target epoch or observed state moved since start; otherwise never retry a rejected/no-op op.
      var changed = runEpoch !== startedEpoch || entry.stateGen !== startedStateGen;
      if (kind === "suspend") {
        if (!held || changed) reconcileAudio(ctx);
        else if (!ok && entry.suspendInFlight === 0 && ctx.state === "running") entry.heldByUs = false;
      } else {
        if (held || changed) reconcileAudio(ctx);
        else if (entry.suspendInFlight === 0) entry.heldByUs = false;
      }
    }
    if (result && typeof result.then === "function") {
      result.then(function () { finish(true); }, function () { finish(false); });
    } else {
      finish(true);
    }
  }

  function reconcileAudio(ctx) {
    var entry = audioContexts.get(ctx);
    if (!entry) return;
    syncAudioState(ctx, entry);
    if (ctx.state === "closed") {
      audioContexts.delete(ctx);
      return;
    }
    if (held) {
      if (ctx.state === "running" && !entry.userPaused && entry.suspendInFlight === 0) {
        runAudioOp(ctx, entry, "suspend");
      }
      return;
    }
    if (!entry.heldByUs) return;
    if (ctx.state === "suspended" && entry.resumeInFlight === 0) {
      runAudioOp(ctx, entry, "resume");
    } else if (ctx.state === "running" && entry.suspendInFlight === 0) {
      entry.heldByUs = false;
    }
  }

  function trackAudio(ctx) {
    if (!ctx || audioContexts.has(ctx)) return;
    audioContexts.set(ctx, {
      heldByUs: false,
      userPaused: false,
      suspendInFlight: 0,
      resumeInFlight: 0,
      internalSuspendDepth: 0,
      internalResumeDepth: 0,
      lastState: ctx.state,
      stateGen: 0
    });
    if (typeof ctx.addEventListener === "function") {
      ctx.addEventListener("statechange", function () {
        reconcileAudio(ctx);
      });
    }
    reconcileAudio(ctx);
  }
  function wrapAudio(Orig) {
    if (typeof Orig !== "function") return Orig;
    patchAudioProto(Orig);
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

  function timerKey(id) {
    if (typeof id === "number") return id;
    if (typeof id === "string" && id.trim() !== "") return Number(id);
    return NaN;
  }

  function startInternalInterval(id) {
    var entry = internalIntervals.get(id);
    if (!entry || entry.native !== null) return;
    entry.native = native.interval(function () {
      if (!held && internalIntervals.get(id) === entry) entry.run();
    }, entry.delay);
  }
  function addInternalInterval(run, delay) {
    var id = ++lastInternalInterval;
    internalIntervals.set(id, { run: run, delay: delay, native: null });
    if (!held) startInternalInterval(id);
    return id;
  }

  function startPageInterval(id) {
    var entry = pageTimers.get(id);
    if (!entry || entry.kind !== "interval" || entry.native !== null) return;
    if (entry.raw) {
      entry.native = native.interval(entry.run, entry.delay);
    } else {
      entry.native = native.interval(function () {
        if (!held && pageTimers.get(id) === entry) entry.run();
      }, entry.delay);
    }
  }
  function clearPageTimer(id) {
    var key = timerKey(id);
    due.delete(key);
    var entry = pageTimers.get(key);
    if (!entry) return;
    pageTimers.delete(key);
    if (entry.native !== null) {
      if (entry.kind === "interval") native.clearInterval(entry.native);
      else native.clearTimeout(entry.native);
      entry.native = null;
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
    var isFn = typeof run === "function";
    var code = isFn ? null : String(run);
    var args = isFn ? Array.prototype.slice.call(arguments, 2) : null;
    var id = ++lastTimer;
    var entry = { kind: "timeout", native: null };
    pageTimers.set(id, entry);
    var fire = isFn
      ? function () { run.apply(window, args); }
      : native.eval
        ? function () { native.eval.call(window, code); }
        : function () { native.timeout(code, 0); };
    entry.native = native.timeout(function () {
      if (pageTimers.get(id) !== entry) return;
      entry.native = null;
      if (held) {
        due.set(id, fire);
      } else {
        pageTimers.delete(id);
        fire();
      }
    }, delay);
    return id;
  };
  window.clearTimeout = function (id) { clearPageTimer(id); };
  window.setInterval = function (run, delay) {
    var isFn = typeof run === "function";
    var code = isFn ? null : String(run);
    var id = ++lastTimer;
    var entry;
    if (isFn) {
      var args = Array.prototype.slice.call(arguments, 2);
      entry = { kind: "interval", run: function () { run.apply(window, args); }, delay: delay, native: null, raw: false };
    } else if (native.eval) {
      entry = { kind: "interval", run: function () { native.eval.call(window, code); }, delay: delay, native: null, raw: false };
    } else {
      entry = { kind: "interval", run: code, delay: delay, native: null, raw: true };
    }
    pageTimers.set(id, entry);
    if (!held) startPageInterval(id);
    return id;
  };
  window.clearInterval = function (id) { clearPageTimer(id); };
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
    audioContexts.forEach(function (_entry, ctx) {
      reconcileAudio(ctx);
    });
  }
  function drawings(act) {
    document.querySelectorAll("svg").forEach(function (svg) { if (svg[act]) svg[act](); });
  }
  function hold() {
    if (held) return;
    held = true;
    runEpoch++;
    heldAt = native.now();
    internalIntervals.forEach(function (entry) {
      if (entry.native !== null) {
        native.clearInterval(entry.native);
        entry.native = null;
      }
    });
    pageTimers.forEach(function (entry) {
      if (entry.kind === "interval" && entry.native !== null) {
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
    runEpoch++;
    lost += native.now() - heldAt;
    // Only the ones held here; the page may have cancelled one of them meanwhile.
    animations.splice(0).forEach(function (animation) { if (animation.playState === "paused") animation.play(); });
    media.splice(0).forEach(function (node) { var played = node.play(); if (played) played.catch(function () {}); });
    audioContexts.forEach(function (_entry, ctx) {
      reconcileAudio(ctx);
    });
    drawings("unpauseAnimations");
    if (due.size > 0) {
      var waiting = Array.from(due.entries());
      native.timeout(function () {
        waiting.forEach(function (item) {
          if (held) return;
          var id = item[0];
          if (!due.delete(id)) return;
          pageTimers.delete(id);
          item[1]();
        });
      }, 0);
    }
    internalIntervals.forEach(function (_entry, id) { startInternalInterval(id); });
    pageTimers.forEach(function (entry, id) { if (entry.kind === "interval") startPageInterval(id); });
    frames.forEach(function (entry, id) { if (entry.native === null) requestFrame(id); });
  }
  return {
    frame: native.frame,
    interval: addInternalInterval,
    run: function (on) { if (on) release(); else hold(); },
    rest: function () { if (held) pauseAll(); }
  };
})()`;
