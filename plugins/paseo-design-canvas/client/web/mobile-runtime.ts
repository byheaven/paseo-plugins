import { PROTOCOL_MARK } from "../../shared/runtime-protocol";

export interface MobileArtboardHtmlOptions {
  instanceId: string;
  width: number;
  height: number | null;
  stageBackground: string;
}

function cssLengthToPx(numStr: string, unit: string): number {
  const n = Number(numStr);
  if (!Number.isFinite(n)) return NaN;
  const u = unit.toLowerCase();
  if (u === "px" || u === "") return n;
  if (u === "rem" || u === "em") return n * 16;
  return NaN;
}

function evalWidthConstraint(clause: string, boardWidth: number): boolean | null {
  const trimmed = clause.trim();
  const minMax = /^(min|max)-width\s*:\s*([0-9.]+)(px|rem|em)?$/i.exec(trimmed);
  if (minMax) {
    const px = cssLengthToPx(minMax[2]!, minMax[3] ?? "px");
    if (!Number.isFinite(px)) return null;
    return minMax[1]!.toLowerCase() === "min" ? boardWidth >= px : boardWidth <= px;
  }
  const exact = /^width\s*:\s*([0-9.]+)(px|rem|em)?$/i.exec(trimmed);
  if (exact) {
    const px = cssLengthToPx(exact[1]!, exact[2] ?? "px");
    if (!Number.isFinite(px)) return null;
    return Math.abs(boardWidth - px) < 0.5;
  }
  // CSS Media Queries Level 4 range syntax: (width <= 600px) or (600px <= width <= 1200px)
  const doubleRange = /^([0-9.]+)(px|rem|em)?\s*(<=|<|>=|>)\s*width\s*(<=|<|>=|>)\s*([0-9.]+)(px|rem|em)?$/i.exec(trimmed);
  if (doubleRange) {
    const left = cssLengthToPx(doubleRange[1]!, doubleRange[2] ?? "px");
    const right = cssLengthToPx(doubleRange[5]!, doubleRange[6] ?? "px");
    if (!Number.isFinite(left) || !Number.isFinite(right)) return null;
    const cmp = (a: number, op: string, b: number) =>
      op === "<=" ? a <= b : op === "<" ? a < b : op === ">=" ? a >= b : a > b;
    return cmp(left, doubleRange[3]!, boardWidth) && cmp(boardWidth, doubleRange[4]!, right);
  }
  const rightRange = /^width\s*(<=|<|>=|>)\s*([0-9.]+)(px|rem|em)?$/i.exec(trimmed);
  if (rightRange) {
    const px = cssLengthToPx(rightRange[2]!, rightRange[3] ?? "px");
    if (!Number.isFinite(px)) return null;
    const op = rightRange[1]!;
    return op === "<=" ? boardWidth <= px : op === "<" ? boardWidth < px : op === ">=" ? boardWidth >= px : boardWidth > px;
  }
  const leftRange = /^([0-9.]+)(px|rem|em)?\s*(<=|<|>=|>)\s*width$/i.exec(trimmed);
  if (leftRange) {
    const px = cssLengthToPx(leftRange[1]!, leftRange[2] ?? "px");
    if (!Number.isFinite(px)) return null;
    const op = leftRange[3]!;
    return op === "<=" ? px <= boardWidth : op === "<" ? px < boardWidth : op === ">=" ? px >= boardWidth : px > boardWidth;
  }
  return null;
}

function rewriteMediaPrelude(prelude: string, boardWidth: number): string {
  return prelude
    .split(",")
    .map((branch) => {
      const trimmed = branch.trim();
      if (!trimmed || !/\bwidth\b/i.test(trimmed)) return branch;
      const negated = /^not\s+/i.test(trimmed);
      const body = negated ? trimmed.replace(/^not\s+/i, "") : trimmed;
      let anyFalse = false;
      let anyMatched = false;
      const rewritten = body.replace(/\(([^()]+)\)/g, (full, inner: string) => {
        const res = evalWidthConstraint(inner, boardWidth);
        if (res === null) return full;
        anyMatched = true;
        if (!res) anyFalse = true;
        return res ? "(min-width: 0px)" : "(max-width: 0px)";
      });
      if (!anyMatched) return branch;
      if (negated) {
        return anyFalse ? " all" : ` not ${rewritten}`;
      }
      return anyFalse ? " not all" : ` ${rewritten}`;
    })
    .join(",");
}

function replaceViewportUnitsInCss(css: string, boardWidth: number, boardHeight: number): string {
  // Preserve quoted strings and url(...) tokens while converting vw/vh units to artboard pixels.
  return css.replace(
    /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|url\([^)]*\))|(-?(?:\d+\.?\d*|\.\d+))([dsl]?v[wh])\b/gi,
    (match, literal: string | undefined, num: string | undefined, unit: string | undefined) => {
      if (literal) return literal;
      const n = Number(num);
      if (!Number.isFinite(n) || !unit) return match;
      const u = unit.toLowerCase();
      if (u.endsWith("vw")) return `${((n * boardWidth) / 100).toFixed(2)}px`;
      if (u.endsWith("vh") && boardHeight > 0) return `${((n * boardHeight) / 100).toFixed(2)}px`;
      return match;
    },
  );
}

/**
 * Evaluates responsive width `@media` queries and viewport units (`vw`/`vh`) against the artboard's
 * declared layout dimensions so a wide desktop artboard (e.g. 1440px) renders its true desktop
 * breakpoint inside a narrow phone viewport instead of collapsing into mobile breakpoints.
 */
export function normalizeResponsiveCssForArtboard(html: string, boardWidth: number, boardHeight: number): string {
  const withStyles = html.replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi, (_full, open: string, css: string, close: string) => {
    const mediaFixed = css.replace(
      /@media(\s+)([^{]+)\{/gi,
      (_m, ws: string, prelude: string) => `@media${ws}${rewriteMediaPrelude(prelude, boardWidth).trim()} {`,
    );
    return `${open}${replaceViewportUnitsInCss(mediaFixed, boardWidth, boardHeight)}${close}`;
  });
  return withStyles.replace(/(\sstyle\s*=\s*)(?:"([^"]*)"|'([^']*)')/gi, (full, prefix: string, dq: string | undefined, sq: string | undefined) => {
    const raw = dq ?? sq ?? "";
    if (!/[dsl]?v[wh]\b/i.test(raw)) return full;
    const quote = dq !== undefined ? '"' : "'";
    return `${prefix}${quote}${replaceViewportUnitsInCss(raw, boardWidth, boardHeight)}${quote}`;
  });
}

/**
 * Pure string builder (safe to import on React Native Hermes; contains zero runtime DOM access
 * outside the generated HTML string). Builds a single-artboard interactive stage document designed
 * to run inside Paseo's cross-platform `<HtmlFrame fill scrollEnabled={false} />` on iOS, Android,
 * and compact Web without injecting a duplicate CSP `<meta>` tag or wrapping `<body>` children.
 */
export function buildMobileArtboardHtml(rawHtml: string, options: MobileArtboardHtmlOptions): string {
  const safeInstance = JSON.stringify(options.instanceId);
  const safeMark = JSON.stringify(PROTOCOL_MARK);
  const boardWidth = Math.max(160, Math.min(4096, Math.round(options.width)));
  const boardHeight = options.height ? Math.max(120, Math.min(8192, Math.round(options.height))) : 0;
  const normalizedHtml = normalizeResponsiveCssForArtboard(rawHtml, boardWidth, boardHeight);
  const safeBgColor = (options.stageBackground || "#111111").replace(/[^#A-Za-z0-9(),.% -]/g, "") || "#111111";
  const safeBg = JSON.stringify(safeBgColor);

  const stageStyle = `<style data-dc-mobile-stage>
html {
  position: fixed !important;
  inset: 0 !important;
  width: 100% !important;
  height: 100% !important;
  margin: 0 !important;
  padding: 0 !important;
  overflow: hidden !important;
  touch-action: none !important;
  -webkit-user-select: none;
  user-select: none;
  background: var(--dc-stage-bg, ${safeBgColor}) !important;
}
body {
  position: relative !important;
  width: ${boardWidth}px !important;
  ${boardHeight > 0 ? `min-height: ${boardHeight}px !important;` : ""}
  margin: 0 !important;
  transform-origin: 0 0 !important;
  will-change: transform;
  box-shadow: 0 4px 28px rgba(0, 0, 0, 0.22);
}
</style>`;

  const runtimeBody = String.raw`(function () {
  "use strict";
  var MARK = ${safeMark};
  var INSTANCE_ID = ${safeInstance};
  var BOARD_W = ${boardWidth};
  var FIXED_H = ${boardHeight};
  var MIN_ZOOM = 0.08;
  var MAX_ZOOM = 4;
  var DRAG_THRESHOLD = 8;
  var DOUBLE_TAP_MS = 280;
  var DOUBLE_TAP_DIST = 28;
  var COLORS = { pending: "#d97757", sent: "#3b82f6", resolved: "#16a34a" };

  var mode = "preview";
  var pins = [];
  var selectedId = null;
  var pickedEl = null;
  var stageBg = ${safeBg};

  var vx = 0;
  var vy = 0;
  var vz = 1;
  var fitZoom = 1;
  var isFit = true;
  var userMoved = false;
  var boardH = FIXED_H > 0 ? FIXED_H : 900;

  var host = null;
  var pickBox = null;
  var pinLayer = null;
  var liveTweakStyle = null;
  var tweaksTakenOver = false;
  var frameQueued = false;
  var lastZoomReport = "";

  // Gesture state
  var pointers = new Map();
  var gesture = null;
  var suppressClickUntil = 0;
  var lastTap = null;

  function post(message) {
    message.mark = MARK;
    message.instanceId = INSTANCE_ID;
    try {
      if (window.parent && typeof window.parent.postMessage === "function") {
        window.parent.postMessage(message, "*");
      }
    } catch (e) {}
  }

  function isOurs(el) {
    return !!(el && (el === host || (host && host.contains(el))));
  }

  function clampZoom(z) {
    var floor = Math.min(MIN_ZOOM, fitZoom * 0.65);
    return Math.min(MAX_ZOOM, Math.max(floor, z));
  }

  function measureBoardHeight() {
    if (FIXED_H > 0) return FIXED_H;
    var b = document.body;
    if (!b) return boardH;
    var h = Math.max(b.scrollHeight || 0, b.offsetHeight || 0, 240);
    return Math.min(20000, Math.max(120, Math.ceil(h)));
  }

  function viewportDims() {
    var w = window.innerWidth || document.documentElement.clientWidth || 390;
    var h = window.innerHeight || document.documentElement.clientHeight || 640;
    return { w: Math.max(1, w), h: Math.max(1, h) };
  }

  function clampPan(nextX, nextY, nextZ) {
    var vp = viewportDims();
    var sw = BOARD_W * nextZ;
    var sh = boardH * nextZ;
    var margin = 56;
    var cx = nextX;
    var cy = nextY;
    if (sw <= vp.w) {
      cx = (vp.w - sw) / 2;
    } else {
      var minX = vp.w - sw - margin;
      var maxX = margin;
      cx = Math.min(maxX, Math.max(minX, nextX));
    }
    if (sh <= vp.h) {
      cy = Math.max(12, (vp.h - sh) / 2);
    } else {
      var minY = vp.h - sh - margin;
      var maxY = margin;
      cy = Math.min(maxY, Math.max(minY, nextY));
    }
    return { x: cx, y: cy };
  }

  function computeFitState() {
    var vp = viewportDims();
    boardH = measureBoardHeight();
    // Mobile-width prototypes fill viewport width top-aligned; wide/desktop boards fit whole cleanly.
    var narrowBoard = BOARD_W <= vp.w * 1.18;
    var padX = narrowBoard ? 0 : 12;
    var padY = narrowBoard ? 0 : 12;
    var zW = (vp.w - padX * 2) / Math.max(1, BOARD_W);
    var zH = (vp.h - padY * 2) / Math.max(1, boardH);
    var z = narrowBoard ? Math.min(1.5, zW) : Math.min(1, zW, zH);
    z = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z));
    var x = (vp.w - BOARD_W * z) / 2;
    var y = narrowBoard ? 0 : Math.max(padY, (vp.h - boardH * z) / 2);
    return { x: x, y: y, zoom: z };
  }

  function applyStageTransform() {
    if (!document.body) return;
    document.documentElement.style.setProperty("--dc-stage-bg", stageBg);
    document.body.style.transform = "translate3d(" + vx.toFixed(2) + "px, " + vy.toFixed(2) + "px, 0) scale(" + vz.toFixed(5) + ")";
    scheduleOverlay();
    var zoomPct = Math.round(vz * 100);
    var fitFlag = isFit && Math.abs(vz - fitZoom) < 0.015;
    var reportKey = zoomPct + ":" + (fitFlag ? "1" : "0");
    if (reportKey !== lastZoomReport) {
      lastZoomReport = reportKey;
      post({ type: "zoom-state", zoom: vz, fitZoom: fitZoom, isFit: fitFlag });
    }
  }

  function fitToViewport(resetUser) {
    var f = computeFitState();
    fitZoom = f.zoom;
    vx = f.x;
    vy = f.y;
    vz = f.zoom;
    isFit = true;
    if (resetUser) userMoved = false;
    applyStageTransform();
  }

  function zoomAround(nextZoom, px, py) {
    var clamped = clampZoom(nextZoom);
    var worldX = (px - vx) / vz;
    var worldY = (py - vy) / vz;
    var rawX = px - worldX * clamped;
    var rawY = py - worldY * clamped;
    var c = clampPan(rawX, rawY, clamped);
    vx = c.x;
    vy = c.y;
    vz = clamped;
    isFit = false;
    userMoved = true;
    applyStageTransform();
  }

  function focusArtboardRect(rect) {
    if (!rect) return;
    var vp = viewportDims();
    var targetZ = Math.max(vz, Math.min(1.35, Math.max(fitZoom * 1.8, 0.75)));
    if (BOARD_W <= vp.w * 1.18) targetZ = Math.max(fitZoom, Math.min(1.5, vz));
    targetZ = clampZoom(targetZ);
    var cx = rect.x + rect.width / 2;
    var cy = rect.y + rect.height / 2;
    var rawX = vp.w / 2 - cx * targetZ;
    var rawY = vp.h * 0.42 - cy * targetZ;
    var c = clampPan(rawX, rawY, targetZ);
    vx = c.x;
    vy = c.y;
    vz = targetZ;
    isFit = false;
    userMoved = true;
    applyStageTransform();
  }

  function artboardRect(el) {
    var br = document.body.getBoundingClientRect();
    var er = el.getBoundingClientRect();
    var z = vz > 0 ? vz : 1;
    return {
      x: (er.left - br.left) / z,
      y: (er.top - br.top) / z,
      width: er.width / z,
      height: er.height / z
    };
  }

  function toScreenRect(rect) {
    return {
      x: vx + rect.x * vz,
      y: vy + rect.y * vz,
      width: rect.width * vz,
      height: rect.height * vz
    };
  }

  function escCss(value) {
    if (typeof CSS !== "undefined" && CSS && typeof CSS.escape === "function") {
      return CSS.escape(String(value));
    }
    return String(value).replace(/([^A-Za-z0-9_-])/g, "\\$1");
  }

  function cssPath(el) {
    var parts = [];
    var node = el;
    while (node && node.nodeType === 1 && node !== document.body && node !== document.documentElement) {
      if (node.id && document.querySelectorAll("#" + escCss(node.id)).length === 1) {
        parts.unshift("#" + escCss(node.id));
        return parts.join(" > ");
      }
      var tag = node.tagName.toLowerCase();
      var index = 1;
      var sibling = node.previousElementSibling;
      while (sibling) {
        if (sibling.tagName === node.tagName) index++;
        sibling = sibling.previousElementSibling;
      }
      parts.unshift(tag + ":nth-of-type(" + index + ")");
      node = node.parentElement;
    }
    parts.unshift("body");
    return parts.join(" > ");
  }

  function clip(text, max) {
    var flat = String(text || "").replace(/\s+/g, " ").trim();
    return flat.length > max ? flat.slice(0, max) : flat;
  }

  function pickTarget(el) {
    if (!el || el.nodeType !== 1 || isOurs(el)) return null;
    if (el === document.documentElement) return null;
    if (el.closest) {
      var named = el.closest("[data-dc-id]");
      if (named && named !== document.documentElement && !isOurs(named)) return named;
    }
    return el;
  }

  function elementAtPoint(x, y) {
    if (typeof document.elementsFromPoint === "function") {
      var list = document.elementsFromPoint(x, y);
      for (var i = 0; i < list.length; i++) {
        var el = list[i];
        if (!el || el === document.documentElement || isOurs(el)) continue;
        if (document.body && (el === document.body || document.body.contains(el))) return el;
      }
    }
    var single = document.elementFromPoint(x, y);
    if (!single || single === document.documentElement || isOurs(single)) return null;
    return single;
  }

  function describe(el) {
    var info = {
      path: cssPath(el),
      tag: el.tagName.toLowerCase(),
      text: clip(el.innerText || el.textContent, 200),
      html: String(el.outerHTML || "").slice(0, 1200),
      rect: artboardRect(el)
    };
    var dcId = el.getAttribute("data-dc-id");
    if (dcId) info.dcId = dcId.slice(0, 120);
    return info;
  }

  function findPinElement(pin) {
    var el = null;
    try {
      if (pin.dcId) el = document.querySelector('[data-dc-id="' + escCss(pin.dcId) + '"]');
      if (!el && pin.path) el = document.querySelector(pin.path);
    } catch (e) {
      el = null;
    }
    return el && !isOurs(el) ? el : null;
  }

  function isInteractive(el) {
    if (!el || el.nodeType !== 1 || isOurs(el)) return false;
    return !!(el.closest && el.closest('button,a[href],input,select,textarea,label,summary,[role="button"],[role="tab"],[role="switch"],[role="checkbox"],[role="radio"],[tabindex]'));
  }

  function neutralizeBakedTweaks() {
    if (tweaksTakenOver) return;
    tweaksTakenOver = true;
    var styles = document.querySelectorAll('style[data-dc-href]');
    for (var i = 0; i < styles.length; i++) {
      var href = styles[i].getAttribute("data-dc-href") || "";
      if (/(?:^|\/)tweaks\.css(?:[?#].*)?$/i.test(href)) {
        styles[i].textContent = "";
      }
    }
  }

  function applyTweaks(vars) {
    neutralizeBakedTweaks();
    if (!liveTweakStyle) {
      liveTweakStyle = document.createElement("style");
      liveTweakStyle.setAttribute("data-dc-live-tweaks", "");
      (document.head || document.documentElement).appendChild(liveTweakStyle);
    }
    var decls = [];
    if (vars && typeof vars === "object") {
      Object.keys(vars).forEach(function (name) {
        if (!/^--[A-Za-z0-9_-]{1,60}$/.test(name)) return;
        var value = String(vars[name] || "").trim();
        if (value) decls.push("  " + name + ": " + value + ";");
      });
    }
    liveTweakStyle.textContent = decls.length ? ":root {\n" + decls.join("\n") + "\n}" : "";
    scheduleOverlay();
  }

  function ensureOverlay() {
    if (host || !document.documentElement) return;
    host = document.createElement("design-canvas-overlay");
    host.style.cssText = "position:fixed;inset:0;width:100%;height:100%;z-index:2147483647;pointer-events:none;";
    var root = host.attachShadow ? host.attachShadow({ mode: "closed" }) : host;
    var style = document.createElement("style");
    style.textContent = [
      ".pick{position:fixed;pointer-events:none;border:2px solid #d97757;background:rgba(217,119,87,.14);border-radius:4px;box-sizing:border-box;display:none}",
      ".pin-hit{position:fixed;width:44px;height:44px;margin:-22px 0 0 -22px;display:grid;place-items:center;pointer-events:auto;cursor:pointer;touch-action:none;-webkit-tap-highlight-color:transparent}",
      ".pin{width:26px;height:26px;border-radius:13px 13px 13px 3px;color:#fff;font:700 12px/26px system-ui,-apple-system,sans-serif;text-align:center;box-shadow:0 2px 8px rgba(0,0,0,.34);border:2px solid #fff;box-sizing:border-box;transition:transform .12s ease}",
      ".pin-hit.selected .pin{transform:scale(1.22);box-shadow:0 3px 12px rgba(0,0,0,.45)}",
      ".pin-hit.resolved .pin{opacity:.55}"
    ].join("");
    root.appendChild(style);
    pickBox = document.createElement("div");
    pickBox.className = "pick";
    pinLayer = document.createElement("div");
    root.appendChild(pickBox);
    root.appendChild(pinLayer);
    document.documentElement.appendChild(host);
  }

  function renderOverlay() {
    frameQueued = false;
    ensureOverlay();
    if (!pinLayer) return;

    if (pickedEl && pickedEl.isConnected) {
      var pr = toScreenRect(artboardRect(pickedEl));
      pickBox.style.display = "block";
      pickBox.style.left = pr.x + "px";
      pickBox.style.top = pr.y + "px";
      pickBox.style.width = Math.max(4, pr.width) + "px";
      pickBox.style.height = Math.max(4, pr.height) + "px";
    } else {
      pickBox.style.display = "none";
    }

    while (pinLayer.firstChild) pinLayer.removeChild(pinLayer.firstChild);
    var vp = viewportDims();
    var inset = 14 / Math.max(0.08, vz);
    for (var i = 0; i < pins.length; i++) {
      var pin = pins[i];
      var targetEl = findPinElement(pin);
      var rect = targetEl ? artboardRect(targetEl) : pin.rect;
      var ax = Math.min(Math.max(rect.x + rect.width, inset), Math.max(inset, BOARD_W - inset));
      var ay = Math.max(rect.y, inset);
      var px = vx + ax * vz;
      var py = vy + ay * vz;
      if (px < -32 || px > vp.w + 32 || py < -32 || py > vp.h + 32) continue;
      var hit = document.createElement("div");
      hit.className = "pin-hit" + (pin.id === selectedId ? " selected" : "") + (pin.status === "resolved" ? " resolved" : "");
      hit.style.left = px + "px";
      hit.style.top = py + "px";
      hit.dataset.pinId = pin.id;
      var dot = document.createElement("div");
      dot.className = "pin";
      dot.style.background = COLORS[pin.status] || COLORS.pending;
      dot.textContent = String(pin.number);
      hit.appendChild(dot);
      (function (pinItem, hitNode) {
        var pinStart = null;
        hitNode.addEventListener("pointerdown", function (ev) {
          pinStart = { x: ev.clientX, y: ev.clientY, id: ev.pointerId };
          ev.stopPropagation();
        });
        hitNode.addEventListener("pointerup", function (ev) {
          if (!pinStart || pinStart.id !== ev.pointerId) return;
          var dist = Math.hypot(ev.clientX - pinStart.x, ev.clientY - pinStart.y);
          pinStart = null;
          if (dist <= DRAG_THRESHOLD) {
            ev.preventDefault();
            ev.stopPropagation();
            suppressClickUntil = Date.now() + 400;
            var r = hitNode.getBoundingClientRect();
            post({ type: "pin", id: pinItem.id, viewport: { x: r.left, y: r.top, width: r.width, height: r.height } });
          }
        });
      })(pin, hit);
      pinLayer.appendChild(hit);
    }
  }

  function scheduleOverlay() {
    if (frameQueued) return;
    frameQueued = true;
    requestAnimationFrame(renderOverlay);
  }

  // ---- Unified Pointer Events Multi-Touch State Machine ----

  function startPinch() {
    var arr = Array.from(pointers.values());
    if (arr.length < 2) return;
    var a = arr[0];
    var b = arr[1];
    var dist = Math.max(1, Math.hypot(b.x - a.x, b.y - a.y));
    var mx = (a.x + b.x) / 2;
    var my = (a.y + b.y) / 2;
    gesture = {
      kind: "pinch",
      startDist: dist,
      startZoom: vz,
      worldX: (mx - vx) / vz,
      worldY: (my - vy) / vz
    };
    suppressClickUntil = Date.now() + 500;
  }

  window.addEventListener("pointerdown", function (event) {
    if (event.button && event.button !== 0) return;
    if (isOurs(event.target)) return;
    if (mode === "comment") {
      event.preventDefault();
      event.stopPropagation();
    }
    pointers.set(event.pointerId, {
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      startX: event.clientX,
      startY: event.clientY,
      startAt: Date.now(),
      target: event.target
    });
    if (pointers.size >= 2) {
      startPinch();
      return;
    }
    gesture = {
      kind: "single",
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startVx: vx,
      startVy: vy,
      moved: false,
      startAt: Date.now(),
      target: event.target
    };
  }, true);

  window.addEventListener("pointermove", function (event) {
    var pt = pointers.get(event.pointerId);
    if (!pt) return;
    if (mode === "comment") {
      event.preventDefault();
      event.stopPropagation();
    }
    pt.x = event.clientX;
    pt.y = event.clientY;

    if (pointers.size >= 2) {
      if (!gesture || gesture.kind !== "pinch") startPinch();
      var arr = Array.from(pointers.values());
      var a = arr[0];
      var b = arr[1];
      var dist = Math.max(1, Math.hypot(b.x - a.x, b.y - a.y));
      var mx = (a.x + b.x) / 2;
      var my = (a.y + b.y) / 2;
      var nextZ = clampZoom(gesture.startZoom * (dist / gesture.startDist));
      var rawX = mx - gesture.worldX * nextZ;
      var rawY = my - gesture.worldY * nextZ;
      var c = clampPan(rawX, rawY, nextZ);
      vx = c.x;
      vy = c.y;
      vz = nextZ;
      isFit = false;
      userMoved = true;
      suppressClickUntil = Date.now() + 450;
      applyStageTransform();
      return;
    }

    if (gesture && gesture.kind === "single" && gesture.pointerId === event.pointerId) {
      var dx = event.clientX - gesture.startX;
      var dy = event.clientY - gesture.startY;
      if (!gesture.moved && Math.hypot(dx, dy) > DRAG_THRESHOLD) {
        gesture.moved = true;
        suppressClickUntil = Date.now() + 450;
      }
      if (gesture.moved) {
        var clamped = clampPan(gesture.startVx + dx, gesture.startVy + dy, vz);
        vx = clamped.x;
        vy = clamped.y;
        isFit = false;
        userMoved = true;
        applyStageTransform();
      }
    }
  }, true);

  function finishPointer(event, cancelled) {
    var had = pointers.delete(event.pointerId);
    if (!had) return;
    if (mode === "comment") {
      event.preventDefault();
      event.stopPropagation();
    }

    if (gesture && gesture.kind === "pinch") {
      suppressClickUntil = Date.now() + 450;
      if (pointers.size === 1) {
        var remaining = Array.from(pointers.values())[0];
        gesture = {
          kind: "single",
          pointerId: remaining.id,
          startX: remaining.x,
          startY: remaining.y,
          startVx: vx,
          startVy: vy,
          moved: true,
          startAt: Date.now(),
          target: remaining.target
        };
      } else if (pointers.size === 0) {
        gesture = null;
      }
      return;
    }

    if (!cancelled && gesture && gesture.kind === "single" && gesture.pointerId === event.pointerId) {
      var g = gesture;
      gesture = null;
      var elapsed = Date.now() - g.startAt;
      if (!g.moved && elapsed < 450) {
        if (mode === "comment") {
          suppressClickUntil = Date.now() + 450;
          var hit = elementAtPoint(event.clientX, event.clientY);
          var chosen = pickTarget(hit);
          if (chosen) {
            pickedEl = chosen;
            scheduleOverlay();
            var sr = toScreenRect(artboardRect(chosen));
            post({ type: "pick", picked: describe(chosen), viewport: sr });
          }
          return;
        }
        // Preview mode: double-tap on non-interactive area toggles fit <-> zoom-in.
        var interactive = isInteractive(g.target);
        if (!interactive) {
          var now = Date.now();
          if (lastTap && now - lastTap.at <= DOUBLE_TAP_MS && Math.hypot(event.clientX - lastTap.x, event.clientY - lastTap.y) <= DOUBLE_TAP_DIST) {
            lastTap = null;
            suppressClickUntil = now + 350;
            if (!isFit && vz > fitZoom * 1.15) {
              fitToViewport(false);
            } else {
              var zoomTarget = Math.min(MAX_ZOOM, Math.max(fitZoom * 2.2, 1.0));
              zoomAround(zoomTarget, event.clientX, event.clientY);
            }
            return;
          }
          lastTap = { x: event.clientX, y: event.clientY, at: now };
        } else {
          lastTap = null;
        }
      }
      return;
    }

    if (pointers.size === 0) gesture = null;
  }

  window.addEventListener("pointerup", function (event) { finishPointer(event, false); }, true);
  window.addEventListener("pointercancel", function (event) { finishPointer(event, true); }, true);

  // Guard clicks after pan/pinch or in comment mode; intercept cross-artboard .html links in preview mode.
  document.addEventListener("click", function (event) {
    if (isOurs(event.target)) return;
    if (mode === "comment" || Date.now() < suppressClickUntil) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    var link = event.target && event.target.closest ? event.target.closest("a[href]") : null;
    if (link) {
      var href = link.getAttribute("href") || "";
      var match = /^(?:\.\/)?([A-Za-z0-9][A-Za-z0-9._-]*\.html)(?:[?#].*)?$/.exec(href);
      if (match) {
        event.preventDefault();
        event.stopPropagation();
        post({ type: "navigate", file: match[1] });
      }
    }
  }, true);

  // Desktop/compact-web trackpad/mouse wheel support
  window.addEventListener("wheel", function (event) {
    event.preventDefault();
    if (event.ctrlKey || event.metaKey) {
      var step = Math.max(-60, Math.min(60, event.deltaY));
      zoomAround(vz * Math.exp(-step * 0.01), event.clientX, event.clientY);
    } else {
      var c = clampPan(vx - event.deltaX, vy - event.deltaY, vz);
      vx = c.x;
      vy = c.y;
      isFit = false;
      userMoved = true;
      applyStageTransform();
    }
  }, { passive: false });

  // ---- Host Message Protocol ----

  window.addEventListener("message", function (event) {
    var data = event.data;
    if (!data || typeof data !== "object" || data.mark !== MARK) return;
    if (data.instanceId && data.instanceId !== INSTANCE_ID) return;

    if (data.type === "mode") {
      mode = data.mode === "comment" ? "comment" : "preview";
      if (mode !== "comment") pickedEl = null;
      scheduleOverlay();
    } else if (data.type === "pins") {
      pins = Array.isArray(data.pins) ? data.pins : [];
      selectedId = data.selectedId || null;
      scheduleOverlay();
    } else if (data.type === "clear-selection") {
      pickedEl = null;
      selectedId = null;
      scheduleOverlay();
    } else if (data.type === "tweaks") {
      applyTweaks(data.vars);
    } else if (data.type === "fit") {
      fitToViewport(true);
    } else if (data.type === "zoom-readable") {
      var rvp = viewportDims();
      var targetZ = clampZoom(Math.max(fitZoom * 3.2, 0.85));
      var c = clampPan(16 - 24 * targetZ, 16 - 24 * targetZ, targetZ);
      vx = c.x;
      vy = c.y;
      vz = targetZ;
      isFit = false;
      userMoved = true;
      applyStageTransform();
    } else if (data.type === "zoom-step") {
      var vp = viewportDims();
      var factor = data.direction > 0 ? 1.35 : 1 / 1.35;
      zoomAround(vz * factor, vp.w / 2, vp.h / 2);
    } else if (data.type === "focus-rect") {
      focusArtboardRect(data.rect);
    } else if (data.type === "stage-theme" && typeof data.background === "string") {
      stageBg = data.background;
      applyStageTransform();
    }
  });

  window.addEventListener("resize", function () {
    if (!userMoved) fitToViewport(false);
    else {
      var c = clampPan(vx, vy, vz);
      vx = c.x;
      vy = c.y;
      applyStageTransform();
    }
  });

  function start() {
    ensureOverlay();
    fitToViewport(true);
    if (window.ResizeObserver && document.body) {
      new ResizeObserver(function () {
        var nextH = measureBoardHeight();
        if (Math.abs(nextH - boardH) >= 2) {
          boardH = nextH;
          if (!userMoved) fitToViewport(false);
          else scheduleOverlay();
        }
      }).observe(document.body);
    }
    window.addEventListener("load", function () {
      if (!userMoved) fitToViewport(false);
      else scheduleOverlay();
    });
    post({ type: "ready", height: boardH });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
})();`;

  const escapedBody = runtimeBody.replace(/<\/script/gi, "<\\/script");
  const injection = `${stageStyle}<script data-dc-mobile-runtime>${escapedBody}</script>`;

  const closeHead = /<\/head>/i.exec(normalizedHtml);
  if (closeHead) {
    return `${normalizedHtml.slice(0, closeHead.index)}${injection}${normalizedHtml.slice(closeHead.index)}`;
  }
  const headTag = /<head\b[^>]*>/i.exec(normalizedHtml);
  if (headTag) {
    const at = headTag.index + headTag[0].length;
    return `${normalizedHtml.slice(0, at)}${injection}${normalizedHtml.slice(at)}`;
  }
  const htmlTag = /<html\b[^>]*>/i.exec(normalizedHtml);
  if (htmlTag) {
    const at = htmlTag.index + htmlTag[0].length;
    return `${normalizedHtml.slice(0, at)}<head>${injection}</head>${normalizedHtml.slice(at)}`;
  }
  const doctype = /^\s*<!doctype[^>]*>/i.exec(normalizedHtml);
  const at = doctype ? doctype[0].length : 0;
  return `${normalizedHtml.slice(0, at)}<head>${injection}</head>${normalizedHtml.slice(at)}`;
}
