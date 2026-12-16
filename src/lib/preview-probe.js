// Injected into every preview page (WebContainer setPreviewScript) so App Builder's agents
// can see and use the running app. Runs as a classic script before the app's own scripts.
// It answers requests from its parent frame (the App Builder tab) only:
//   { __appBuilderProbe: "req", id, cmd: "snapshot" | "screenshot" | "interact" | "logs", args }
// and replies with { __appBuilderProbe: "res", id, ok, result | error }.
(function () {
  if (window.__appBuilderProbeInstalled) return;
  window.__appBuilderProbeInstalled = true;

  // ---- WebGL: keep the last frame readable, so screenshots of 3D views aren't blank ----
  var getContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (type, attrs) {
    if (type === "webgl" || type === "webgl2" || type === "experimental-webgl") {
      attrs = Object.assign({}, attrs || {}, { preserveDrawingBuffer: true });
    }
    return getContext.call(this, type, attrs);
  };

  // ---- console capture ----
  var logs = [];
  var MAX_LOGS = 200;
  function fmt(v) {
    if (typeof v === "string") return v;
    if (v instanceof Error) return v.name + ": " + v.message;
    try { return JSON.stringify(v); } catch (e) { return String(v); }
  }
  function push(level, text) {
    logs.push({ level: level, t: Date.now(), text: String(text).slice(0, 2000) });
    if (logs.length > MAX_LOGS) logs.shift();
  }
  ["log", "info", "warn", "error", "debug"].forEach(function (level) {
    var orig = console[level];
    console[level] = function () {
      try { push(level, Array.prototype.map.call(arguments, fmt).join(" ")); } catch (e) { /* ignore */ }
      return orig.apply(console, arguments);
    };
  });
  window.addEventListener("error", function (e) { push("error", "Uncaught " + (e.message || fmt(e.error))); });
  window.addEventListener("unhandledrejection", function (e) { push("error", "Unhandled rejection: " + fmt(e.reason)); });

  // ---- element refs ----
  var nextRef = 1;
  var refOf = new WeakMap();
  var byRef = new Map();
  function refFor(el) {
    var r = refOf.get(el);
    if (!r) {
      r = "e" + nextRef++;
      refOf.set(el, r);
      byRef.set(r, typeof WeakRef === "function" ? new WeakRef(el) : { deref: function () { return el; } });
    }
    return r;
  }
  function isVisible(el) {
    var r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    var s = getComputedStyle(el);
    return s.visibility !== "hidden" && s.display !== "none" && Number(s.opacity) > 0.01;
  }
  function clean(s, n) {
    s = String(s || "").replace(/\s+/g, " ").trim();
    return s.length > n ? s.slice(0, n - 1) + "…" : s;
  }
  function roleOf(el) {
    var role = el.getAttribute("role");
    if (role) return role;
    var tag = el.tagName.toLowerCase();
    if (tag === "a") return "link";
    if (tag === "input") return "input:" + (el.type || "text");
    return tag;
  }
  function labelOf(el) {
    return clean(
      el.getAttribute("aria-label") || el.getAttribute("title") ||
      (el.tagName === "INPUT" || el.tagName === "TEXTAREA" ? el.getAttribute("placeholder") || el.name : "") ||
      el.innerText || el.getAttribute("alt") || el.value || "",
      80
    );
  }
  var INTERACTIVE = [
    "a[href]", "button", "input", "select", "textarea", "summary", "label[for]",
    "[role=button]", "[role=tab]", "[role=checkbox]", "[role=switch]", "[role=slider]", "[role=menuitem]",
    "[role=option]", "[role=link]", "[onclick]", "[tabindex]:not([tabindex='-1'])", "[contenteditable=true]"
  ].join(",");

  function snapshot() {
    var vw = window.innerWidth, vh = window.innerHeight;
    var interactive = [];
    var els = document.querySelectorAll(INTERACTIVE);
    for (var i = 0; i < els.length && interactive.length < 150; i++) {
      var el = els[i];
      if (!isVisible(el)) continue;
      var r = el.getBoundingClientRect();
      var item = {
        ref: refFor(el), role: roleOf(el), label: labelOf(el),
        x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height),
        offscreen: r.bottom < 0 || r.top > vh || r.right < 0 || r.left > vw
      };
      if (el.disabled) item.disabled = true;
      if (el.type === "checkbox" || el.type === "radio") item.checked = !!el.checked;
      else if ("value" in el && el.tagName !== "BUTTON" && el.value !== undefined && el.value !== "") item.value = clean(el.value, 60);
      if (el.tagName === "SELECT") item.options = Array.prototype.slice.call(el.options, 0, 20).map(function (o) { return clean(o.text, 30); });
      interactive.push(item);
    }
    var canvases = Array.prototype.filter.call(document.querySelectorAll("canvas"), isVisible).slice(0, 20).map(function (c) {
      var r = c.getBoundingClientRect();
      return { ref: refFor(c), x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
    });
    var text = clean(document.body ? document.body.innerText : "", 6000);
    return {
      title: document.title,
      url: location.pathname + location.search + location.hash,
      viewport: { w: vw, h: vh, scrollX: Math.round(window.scrollX), scrollY: Math.round(window.scrollY), pageHeight: document.documentElement.scrollHeight },
      text: text,
      interactive: interactive,
      canvases: canvases,
      logs: logs.slice(-30)
    };
  }

  // ---- screenshot (DOM rendered to an image by html-to-image, cropped to the viewport) ----
  var libPromise = null;
  function loadLib() {
    libPromise = libPromise || import("https://cdn.jsdelivr.net/npm/html-to-image@1.11.11/+esm");
    return libPromise;
  }
  function screenshot(args) {
    args = args || {};
    var maxWidth = args.maxWidth || 1024;
    var quality = args.quality || 0.75;
    return loadLib().then(function (lib) {
      var vw = window.innerWidth, vh = window.innerHeight;
      var scale = Math.min(1, maxWidth / vw);
      var body = document.body;
      var bodyRect = body.getBoundingClientRect();
      var bg = getComputedStyle(body).backgroundColor;
      if (!bg || bg === "rgba(0, 0, 0, 0)" || bg === "transparent") bg = getComputedStyle(document.documentElement).backgroundColor;
      if (!bg || bg === "rgba(0, 0, 0, 0)" || bg === "transparent") bg = "#ffffff";
      return lib.toCanvas(body, {
        pixelRatio: scale,
        skipFonts: true,
        cacheBust: false,
        backgroundColor: bg,
        width: Math.max(body.scrollWidth, Math.ceil(vw - bodyRect.left)),
        height: Math.max(body.scrollHeight, Math.ceil(vh - bodyRect.top))
      }).then(function (full) {
        var out = document.createElement("canvas");
        out.width = Math.round(vw * scale);
        out.height = Math.round(vh * scale);
        var ctx = out.getContext("2d");
        ctx.fillStyle = bg;
        ctx.fillRect(0, 0, out.width, out.height);
        ctx.drawImage(full, -bodyRect.left * scale, -bodyRect.top * scale);
        return { dataUrl: out.toDataURL("image/jpeg", quality), width: out.width, height: out.height, viewport: { w: vw, h: vh } };
      });
    });
  }

  // ---- interactions ----
  function findEl(a) {
    if (a.ref) {
      var h = byRef.get(a.ref);
      var el = h && h.deref();
      if (!el || !el.isConnected) throw new Error("Unknown or stale ref " + a.ref + "; take a new snapshot.");
      return el;
    }
    if (a.selector) {
      var s = document.querySelector(a.selector);
      if (!s) throw new Error("No element matches " + a.selector);
      return s;
    }
    if (typeof a.x === "number" && typeof a.y === "number") {
      var p = document.elementFromPoint(a.x, a.y);
      if (!p) throw new Error("No element at " + a.x + "," + a.y);
      return p;
    }
    throw new Error("Give a ref (from the snapshot), a CSS selector, or x/y viewport coordinates.");
  }
  function pointerSequence(el, cx, cy) {
    var opts = { bubbles: true, cancelable: true, composed: true, clientX: cx, clientY: cy, button: 0, buttons: 1, view: window };
    var popts = Object.assign({ pointerId: 1, pointerType: "mouse", isPrimary: true }, opts);
    if (typeof PointerEvent === "function") el.dispatchEvent(new PointerEvent("pointerdown", popts));
    el.dispatchEvent(new MouseEvent("mousedown", opts));
    if (typeof el.focus === "function") el.focus({ preventScroll: true });
    var up = Object.assign({}, opts, { buttons: 0 });
    if (typeof PointerEvent === "function") el.dispatchEvent(new PointerEvent("pointerup", Object.assign({}, popts, { buttons: 0 })));
    el.dispatchEvent(new MouseEvent("mouseup", up));
    el.dispatchEvent(new MouseEvent("click", up));
  }
  function setValue(el, value) {
    var proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype
      : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    var desc = Object.getOwnPropertyDescriptor(proto, "value");
    if (desc && desc.set) desc.set.call(el, value); else el.value = value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }
  function key(el, k) {
    var o = { key: k, code: k.length === 1 ? "Key" + k.toUpperCase() : k, bubbles: true, cancelable: true };
    el.dispatchEvent(new KeyboardEvent("keydown", o));
    el.dispatchEvent(new KeyboardEvent("keyup", o));
  }
  function interact(a) {
    a = a || {};
    var action = a.action;
    var el, r;
    if (action === "click") {
      el = findEl(a);
      if (a.ref || a.selector) {
        el.scrollIntoView({ block: "center", inline: "center" });
        r = el.getBoundingClientRect();
        // x/y with a ref: offset inside that element (e.g. a point on a canvas plot)
        var cx = typeof a.x === "number" ? r.left + a.x : r.left + r.width / 2;
        var cy = typeof a.y === "number" ? r.top + a.y : r.top + r.height / 2;
        pointerSequence(typeof a.x === "number" ? (document.elementFromPoint(cx, cy) || el) : el, cx, cy);
      } else {
        pointerSequence(el, a.x, a.y);
      }
    } else if (action === "type") {
      el = findEl(a);
      el.focus();
      setValue(el, String(a.text == null ? "" : a.text));
      if (a.submit) {
        key(el, "Enter");
        if (el.form && typeof el.form.requestSubmit === "function") el.form.requestSubmit();
      }
    } else if (action === "select") {
      el = findEl(a);
      var want = String(a.text == null ? "" : a.text);
      var opt = Array.prototype.find.call(el.options || [], function (o) { return o.value === want || o.text.trim() === want; });
      if (!opt) throw new Error("No option " + JSON.stringify(want));
      setValue(el, opt.value);
    } else if (action === "press") {
      el = a.ref || a.selector ? findEl(a) : (document.activeElement || document.body);
      key(el, String(a.key || "Enter"));
    } else if (action === "scroll") {
      if (a.ref || a.selector) findEl(a).scrollBy({ left: a.deltaX || 0, top: a.deltaY || 0 });
      else window.scrollBy({ left: a.deltaX || 0, top: a.deltaY || 0 });
    } else if (action === "hover") {
      el = findEl(a);
      r = el.getBoundingClientRect();
      var hopts = { bubbles: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
      el.dispatchEvent(new MouseEvent("mouseover", hopts));
      el.dispatchEvent(new MouseEvent("mousemove", hopts));
    } else {
      throw new Error("Unknown action " + action + " (click, type, select, press, scroll, hover)");
    }
    var waitMs = typeof a.waitMs === "number" ? Math.min(a.waitMs, 10000) : 500;
    return new Promise(function (res) { setTimeout(res, waitMs); }).then(snapshot);
  }

  // ---- messaging ----
  window.addEventListener("message", function (e) {
    var m = e.data;
    if (!m || m.__appBuilderProbe !== "req" || e.source !== window.parent || window.parent === window) return;
    var reply = function (payload) {
      payload.__appBuilderProbe = "res";
      payload.id = m.id;
      e.source.postMessage(payload, e.origin === "null" ? "*" : e.origin);
    };
    Promise.resolve()
      .then(function () {
        if (m.cmd === "snapshot") return snapshot();
        if (m.cmd === "screenshot") return screenshot(m.args);
        if (m.cmd === "interact") return interact(m.args);
        if (m.cmd === "logs") return logs.slice(-(m.args && m.args.n || 100));
        if (m.cmd === "ping") return { url: location.href };
        throw new Error("Unknown command " + m.cmd);
      })
      .then(function (result) { reply({ ok: true, result: result }); },
            function (err) { reply({ ok: false, error: String((err && err.message) || err) }); });
  });
})();
