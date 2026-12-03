/**
 * Watchdog page hook — runs in the page's MAIN world at document_start.
 * Runs the rrweb recorder (on content.js's command) and wraps fetch / XHR /
 * console / errors / history, forwarding events to the isolated content
 * script (content.js) via DOM CustomEvents (JSON strings, since object
 * details don't cross worlds reliably). content.js documents the full flow
 * and the event names; both files declare the names, keep them identical.
 *
 * Rule: never change app behaviour. Every hook calls the original first and
 * swallows its own errors.
 */
(() => {
  if (window.__watchdogHooked) return;
  Object.defineProperty(window, "__watchdogHooked", { value: true });

  const EVT = "__watchdog_evt__";
  const RR_CMD = "__watchdog_rr__";
  const READY = "__watchdog_ready__";
  const HELLO = "__watchdog_hello__";
  const BODY_CAP = 200_000;
  const ARG_CAP = 4_000;
  const EXT_FRAME = /chrome-extension:\/\//;

  // ---- transport (queue until content.js answers) -------------------------
  let ready = false;
  const queue = [];
  function emit(kind, data) {
    try {
      const detail = JSON.stringify({ kind, data });
      if (!ready) {
        if (queue.length < 2000) queue.push(detail);
        return;
      }
      document.dispatchEvent(new CustomEvent(EVT, { detail }));
    } catch {
      /* never throw into the app */
    }
  }
  document.addEventListener(READY, () => {
    if (ready) return;
    ready = true;
    for (const detail of queue.splice(0)) {
      document.dispatchEvent(new CustomEvent(EVT, { detail }));
    }
  });
  document.dispatchEvent(new CustomEvent(HELLO));

  // ---- rrweb (started/stopped by content.js) -------------------------------
  // It lives here, in the page's world, because it has to patch the page's own APIs
  // (CSSStyleSheet.insertRule, input value setters, attachShadow, …). From the isolated world it
  // never sees the page calling them, and e.g. CSS-in-JS rules added after a client-side
  // navigation would be missing from the replay.
  //
  // lib/vendor/rrweb-record.min.js is loaded right before this file; take the global now so the
  // page can't swap it out later.
  const rrRecord = typeof rrwebRecord === "function" ? rrwebRecord : null;
  let stopRr = null;

  /**
   * The command comes over a DOM event the page can fire too, so it only gets to pick the two
   * things the user can choose in Settings. Everything else is fixed here: in particular password
   * fields are always masked, and the snapshot interval can't be set to flood memory.
   */
  function recorderOptions(requested) {
    return {
      checkoutEveryNms: 60_000, // new full snapshot every minute, so old minutes can be dropped
      maskAllInputs: requested?.maskAllInputs !== false,
      maskInputOptions: { password: true },
      maskTextSelector: requested?.maskAllText === true ? "*" : undefined,
      blockClass: "bc-block", // elements with this class are left out of the replay
      recordCanvas: false,
      collectFonts: false,
      sampling: { mousemove: 50, scroll: 150, input: "last" },
    };
  }

  document.addEventListener(RR_CMD, (e) => {
    let msg;
    try {
      msg = JSON.parse(e.detail);
    } catch {
      return;
    }
    try {
      if (msg.cmd === "stop") {
        stopRr?.();
        stopRr = null;
      } else if (msg.cmd === "start" && !stopRr) {
        if (!rrRecord) return emit("rrweb-error", "recorder script not loaded");
        stopRr =
          rrRecord({
            ...recorderOptions(msg.options),
            emit(event, isCheckout) {
              emit("rrweb", { event, isCheckout: !!isCheckout });
            },
          }) || null;
      }
    } catch (err) {
      emit("rrweb-error", String(err?.message || err));
    }
  });

  // ---- helpers -------------------------------------------------------------
  let seq = 0;
  const nextId = () => `${Date.now().toString(36)}-${(seq++).toString(36)}`;

  function cap(text, max = BODY_CAP) {
    if (typeof text !== "string") return { text, truncated: false };
    if (text.length <= max) return { text, truncated: false };
    return { text: text.slice(0, max), truncated: true };
  }

  function callerStack() {
    const stack = new Error().stack || "";
    return stack
      .split("\n")
      .slice(1)
      .filter((l) => !EXT_FRAME.test(l))
      .slice(0, 8)
      .map((l) => l.trim())
      .join("\n");
  }

  function absUrl(u) {
    try {
      return new URL(String(u), location.href).href;
    } catch {
      return String(u);
    }
  }

  function describeNode(n) {
    if (!(n instanceof Element)) return String(n);
    const id = n.id ? `#${n.id}` : "";
    const cls =
      typeof n.className === "string" && n.className.trim()
        ? "." + n.className.trim().split(/\s+/).slice(0, 3).join(".")
        : "";
    return `<${n.tagName.toLowerCase()}${id}${cls}>`;
  }

  function safeStringify(value) {
    const seen = new WeakSet();
    try {
      return JSON.stringify(value, (_k, v) => {
        if (typeof v === "bigint") return `${v}n`;
        if (typeof v === "function") return `[Function ${v.name || "anonymous"}]`;
        if (v instanceof Error) return `${v.name}: ${v.message}`;
        if (typeof Node !== "undefined" && v instanceof Node) return describeNode(v);
        if (v && typeof v === "object") {
          if (seen.has(v)) return "[Circular]";
          seen.add(v);
        }
        return v;
      });
    } catch {
      return String(value);
    }
  }

  function fmtError(err) {
    const head = `${err.name}: ${err.message}`;
    const stack = err.stack || "";
    return stack.startsWith(head) ? stack : `${head}\n${stack}`;
  }

  function fmtArg(arg) {
    let out;
    if (arg instanceof Error) out = fmtError(arg);
    else if (typeof arg === "string") out = arg;
    else if (arg === undefined) out = "undefined";
    else if (typeof arg !== "object" || arg === null) out = String(arg);
    else if (typeof Node !== "undefined" && arg instanceof Node) out = describeNode(arg);
    else out = safeStringify(arg);
    return cap(out ?? String(arg), ARG_CAP).text;
  }

  function bodyToText(body) {
    if (body == null) return null;
    if (typeof body === "string") return body;
    if (body instanceof URLSearchParams) return body.toString();
    if (typeof FormData !== "undefined" && body instanceof FormData) {
      const parts = [];
      for (const [k, v] of body.entries()) {
        parts.push(
          typeof v === "string"
            ? `${encodeURIComponent(k)}=${encodeURIComponent(v)}`
            : `${encodeURIComponent(k)}=[File ${v.name} ${v.size}B ${v.type}]`
        );
      }
      return parts.join("&");
    }
    if (typeof Blob !== "undefined" && body instanceof Blob) {
      return `[Blob ${body.size}B ${body.type}]`;
    }
    if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
      return `[binary ${body.byteLength}B]`;
    }
    return `[${Object.prototype.toString.call(body)}]`;
  }

  function headersToObj(h) {
    const out = {};
    try {
      new Headers(h || undefined).forEach((v, k) => (out[k] = v));
    } catch {
      /* ignore */
    }
    return out;
  }

  function parseRawHeaders(raw) {
    const out = {};
    for (const line of (raw || "").trim().split(/[\r\n]+/)) {
      const i = line.indexOf(":");
      if (i > 0) out[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
    }
    return out;
  }

  const TEXTUAL = /json|text|xml|javascript|x-www-form-urlencoded|graphql/i;
  const STREAMING = /event-stream|octet-stream|multipart\/x-mixed-replace/i;

  // ---- console -------------------------------------------------------------
  for (const level of ["log", "info", "warn", "error", "debug"]) {
    const orig = console[level];
    if (typeof orig !== "function") continue;
    console[level] = function (...args) {
      const result = orig.apply(this, args);
      try {
        emit("console", {
          time: Date.now(),
          level,
          args: args.map(fmtArg),
          stack: level === "error" || level === "warn" ? callerStack() : undefined,
        });
      } catch {
        /* ignore */
      }
      return result;
    };
  }

  window.addEventListener(
    "error",
    (e) => {
      try {
        const t = e.target;
        if (t && t !== window && t instanceof Element) {
          emit("console", {
            time: Date.now(),
            level: "error",
            source: "resource",
            args: [`Failed to load ${describeNode(t)} ${t.src || t.href || ""}`],
          });
          return;
        }
        emit("console", {
          time: Date.now(),
          level: "error",
          source: "uncaught",
          args: [e.error ? fmtArg(e.error) : String(e.message)],
          location: e.filename ? `${e.filename}:${e.lineno}:${e.colno}` : undefined,
        });
      } catch {
        /* ignore */
      }
    },
    true
  );

  window.addEventListener("unhandledrejection", (e) => {
    try {
      emit("console", {
        time: Date.now(),
        level: "error",
        source: "unhandledrejection",
        args: ["Unhandled promise rejection: " + fmtArg(e.reason)],
      });
    } catch {
      /* ignore */
    }
  });

  // ---- SPA navigation ------------------------------------------------------
  for (const fn of ["pushState", "replaceState"]) {
    const orig = history[fn];
    history[fn] = function (...args) {
      const result = orig.apply(this, args);
      emit("console", { time: Date.now(), level: "nav", args: [`${fn} → ${location.href}`] });
      return result;
    };
  }
  window.addEventListener("popstate", () =>
    emit("console", { time: Date.now(), level: "nav", args: [`popstate → ${location.href}`] })
  );

  // ---- fetch ---------------------------------------------------------------
  const origFetch = window.fetch;
  if (typeof origFetch === "function") {
    window.fetch = function (input, init) {
      const promise = origFetch.apply(this, arguments);
      try {
        const isReq = typeof Request !== "undefined" && input instanceof Request;
        const entry = {
          id: nextId(),
          source: "fetch",
          startedAt: Date.now(),
          method: String(init?.method || (isReq ? input.method : "GET")).toUpperCase(),
          url: absUrl(isReq ? input.url : input),
          requestHeaders: headersToObj(init?.headers ?? (isReq ? input.headers : undefined)),
          requestBody: bodyToText(init?.body),
          initiator: callerStack(),
          resourceType: "fetch",
        };
        const t0 = performance.now();
        const reqBodyPromise =
          entry.requestBody == null && isReq && input.body && !input.bodyUsed
            ? input.clone().text().catch(() => null)
            : Promise.resolve(entry.requestBody);

        promise.then(
          async (res) => {
            try {
              entry.duration = Math.round(performance.now() - t0);
              entry.status = res.status;
              entry.statusText = res.statusText;
              entry.responseHeaders = headersToObj(res.headers);
              entry.mimeType = res.headers.get("content-type") || "";
              const wantBody = !STREAMING.test(entry.mimeType) && (!entry.mimeType || TEXTUAL.test(entry.mimeType));
              // clone before any await, or the app's own .json() may consume the body first
              const clone = wantBody ? res.clone() : null;
              entry.requestBody = await reqBodyPromise;
              if (STREAMING.test(entry.mimeType)) {
                entry.responseBody = `[stream ${entry.mimeType} not captured]`;
              } else if (clone) {
                const { text, truncated } = cap(await clone.text());
                entry.responseBody = text;
                entry.truncated = truncated;
              } else {
                entry.responseBody = `[${entry.mimeType} not captured]`;
              }
            } catch (err) {
              entry.responseBody ??= `[body unreadable: ${err?.message || err}]`;
            }
            emit("network", entry);
          },
          (err) => {
            entry.duration = Math.round(performance.now() - t0);
            entry.status = 0;
            entry.error = err?.name === "AbortError" ? "aborted" : String(err?.message || err);
            emit("network", entry);
          }
        );
      } catch {
        /* ignore */
      }
      return promise;
    };
  }

  // ---- XHR -----------------------------------------------------------------
  const XHR = window.XMLHttpRequest?.prototype;
  if (XHR) {
    const meta = new WeakMap();
    const origOpen = XHR.open;
    const origSend = XHR.send;
    const origSetHeader = XHR.setRequestHeader;

    XHR.open = function (method, url) {
      try {
        meta.set(this, {
          id: nextId(),
          source: "xhr",
          method: String(method || "GET").toUpperCase(),
          url: absUrl(url),
          requestHeaders: {},
          resourceType: "xhr",
        });
      } catch {
        /* ignore */
      }
      return origOpen.apply(this, arguments);
    };

    XHR.setRequestHeader = function (k, v) {
      try {
        const m = meta.get(this);
        if (m) m.requestHeaders[k] = v;
      } catch {
        /* ignore */
      }
      return origSetHeader.apply(this, arguments);
    };

    XHR.send = function (body) {
      try {
        const m = meta.get(this);
        if (m) {
          m.startedAt = Date.now();
          m.requestBody = bodyToText(body);
          m.initiator = callerStack();
          const t0 = performance.now();
          let failure = null;
          this.addEventListener("error", () => (failure = "network error"));
          this.addEventListener("abort", () => (failure = "aborted"));
          this.addEventListener("timeout", () => (failure = "timeout"));
          this.addEventListener("loadend", () => {
            try {
              m.duration = Math.round(performance.now() - t0);
              m.status = this.status;
              m.statusText = this.statusText;
              m.responseHeaders = parseRawHeaders(this.getAllResponseHeaders());
              m.mimeType = m.responseHeaders["content-type"] || "";
              if (failure) m.error = failure;
              const rt = this.responseType;
              let text;
              if (rt === "" || rt === "text") text = this.responseText;
              else if (rt === "json") text = safeStringify(this.response);
              else text = `[responseType ${rt} not captured]`;
              const { text: capped, truncated } = cap(text);
              m.responseBody = capped;
              m.truncated = truncated;
            } catch (err) {
              m.responseBody ??= `[body unreadable: ${err?.message || err}]`;
            }
            emit("network", m);
          });
        }
      } catch {
        /* ignore */
      }
      return origSend.apply(this, arguments);
    };
  }
})();
