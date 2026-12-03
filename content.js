/**
 * Watchdog content script: isolated world, document_start. The middle of the data flow:
 *
 *   inject.js (page, MAIN world)  →  content.js (here)  →  background.js  →  lib/capture.js
 *      records rrweb, network,          keeps a rolling         stashes pages     builds the zip
 *      console, SPA navigation          buffer for this page    the tab left
 *
 * Why two scripts: the page's own APIs can only be observed from the page's world (inject.js),
 * but only this world may talk to the extension. They talk through DOM CustomEvents carrying JSON
 * strings (object details don't cross worlds reliably). Event names are declared in both files;
 * keep them identical.
 *
 *   inject.js → here   __watchdog_evt__    { kind: "network" | "console" | "rrweb" | "rrweb-error", data }
 *   here → inject.js   __watchdog_rr__     { cmd: "start" | "stop", options }  (rrweb on/off)
 *   both ways          __watchdog_hello__ / __watchdog_ready__   handshake: whichever loads second announces itself
 *
 * Everything from the page is untrusted (any page script can dispatch these events). Events are
 * checked for shape and size before they are kept, and the recorder's options are chosen by
 * inject.js, not taken from the page. A page can still invent log entries; that cannot be
 * prevented, only limited.
 *
 * This script buffers raw data; redaction happens later, at capture time (lib/redact.js).
 *
 * Messages from the popup/background:
 *   bc:ping    live counts for the popup        bc:dump    everything buffered, for a capture
 *   bc:stop    end a manual capture session    bc:resume  start one (clean buffers + fresh replay snapshot)
 * ("bc" is short for the extension's first name, bug-capture; kept so stored sessions keep working.)
 *
 * On pagehide the buffer is sent to the background ("bc:stash"), so a capture right after the
 * tab navigated still has the page it left. capture.js reads those stashes from storage.session.
 */
(() => {
  if (window.__watchdogContent) return;
  window.__watchdogContent = true;

  // Declared again in inject.js (classic scripts can't share imports).
  const EVT = "__watchdog_evt__";
  const RR_CMD = "__watchdog_rr__";
  const READY = "__watchdog_ready__";
  const HELLO = "__watchdog_hello__";

  const MAX_NETWORK = 500;
  const MAX_CONSOLE = 1000;
  /** Longest accepted event, in characters; a full rrweb snapshot of a big page is legitimately several MB. */
  const MAX_EVENT_CHARS = { network: 1_500_000, console: 200_000, rrweb: 30_000_000, "rrweb-error": 1_000 };

  let startedAt = Date.now();
  let paused = false;
  /** Defaults until the background answers "bc:settings" (see lib/settings.js for the real ones). */
  const settings = { windowMinutes: 5, maskAllInputs: true, maskAllText: false };
  const network = [];
  const consoleLog = [];
  /** rrweb events in ~1 minute segments; each starts with a full snapshot, so old segments can be dropped. */
  let segments = [[]];

  const windowMs = () => settings.windowMinutes * 60_000;

  function prune(list, max, timeKey) {
    const cutoff = Date.now() - windowMs();
    while (list.length && (list.length > max || list[0][timeKey] < cutoff)) list.shift();
  }

  function clearBuffers() {
    network.length = 0;
    consoleLog.length = 0;
    segments = [[]];
  }

  // ---- events from inject.js ----------------------------------------------

  const isObject = (v) => v !== null && typeof v === "object";
  const isNetworkEntry = (d) => isObject(d) && typeof d.url === "string" && Number.isFinite(d.startedAt);
  const isConsoleEntry = (d) =>
    isObject(d) &&
    Number.isFinite(d.time) &&
    typeof d.level === "string" &&
    Array.isArray(d.args) &&
    d.args.every((a) => typeof a === "string");
  const isReplayEvent = (d) =>
    isObject(d) && isObject(d.event) && Number.isFinite(d.event.type) && Number.isFinite(d.event.timestamp);

  document.addEventListener(EVT, (e) => {
    if (paused || typeof e.detail !== "string") return;
    let msg;
    try {
      msg = JSON.parse(e.detail);
    } catch {
      return;
    }
    if (!isObject(msg) || e.detail.length > (MAX_EVENT_CHARS[msg.kind] ?? 0)) return; // unknown kinds fall out here

    if (msg.kind === "network" && isNetworkEntry(msg.data)) {
      network.push(msg.data);
      prune(network, MAX_NETWORK, "startedAt");
    } else if (msg.kind === "console" && isConsoleEntry(msg.data)) {
      consoleLog.push(msg.data);
      prune(consoleLog, MAX_CONSOLE, "time");
    } else if (msg.kind === "rrweb" && isReplayEvent(msg.data)) {
      onReplayEvent(msg.data);
    } else if (msg.kind === "rrweb-error") {
      logOwn("warn", `Replay recording failed: ${String(msg.data).slice(0, 200)}`);
    }
  });

  /** A line in the console log that comes from Watchdog itself, not from the page. */
  const logOwn = (level, text) => consoleLog.push({ time: Date.now(), level, source: "watchdog", args: [text] });

  // ---- rrweb: runs in the page (inject.js); we only decide when, and keep the events ---------

  let wantRecording = false;

  const rrCommand = (cmd, options) =>
    document.dispatchEvent(new CustomEvent(RR_CMD, { detail: JSON.stringify({ cmd, options }) }));

  function startRecording() {
    wantRecording = true;
    // Only the user's two choices go across. Everything else (password masking, sampling, …) is
    // fixed in inject.js, so a page that fires this event itself cannot loosen it.
    rrCommand("start", { maskAllInputs: settings.maskAllInputs, maskAllText: settings.maskAllText });
  }

  function stopReplay() {
    wantRecording = false;
    rrCommand("stop");
  }

  /** Throw away what was buffered and start over; the new recording opens with a full snapshot. */
  function restartFresh() {
    clearBuffers();
    stopReplay();
    startRecording();
  }

  function onReplayEvent({ event, isCheckout }) {
    if (isCheckout) {
      segments.push([]);
      // keep enough full segments to cover the window, plus the partial one
      const keep = settings.windowMinutes + 1;
      if (segments.length > keep) segments = segments.slice(-keep);
    }
    segments[segments.length - 1].push(event);
  }

  // Handshake. inject.js may load after us and miss the start command: it says hello, we repeat it.
  // (Starting twice is harmless: inject.js ignores a start while recording.)
  document.addEventListener(HELLO, () => {
    document.dispatchEvent(new CustomEvent(READY));
    if (wantRecording) startRecording();
  });
  document.dispatchEvent(new CustomEvent(READY));

  // Settings come from the background: chrome.storage.local (which also holds the secret key) is
  // not readable from content scripts.
  chrome.runtime
    .sendMessage({ type: "bc:settings" })
    .then((res) => {
      if (res?.ok) Object.assign(settings, res.result);
    })
    .catch(() => {}) // background asleep or reloading: keep the defaults
    .then(() => {
      if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", startRecording, { once: true });
      } else {
        startRecording();
      }
    });

  // ---- page info -----------------------------------------------------------
  function pageInfo() {
    return {
      url: location.href,
      title: document.title,
      referrer: document.referrer,
      userAgent: navigator.userAgent,
      language: navigator.language,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      viewport: { width: innerWidth, height: innerHeight },
      screen: { width: screen.width, height: screen.height },
      devicePixelRatio,
      online: navigator.onLine,
      recordingSince: startedAt,
    };
  }

  function perfResources() {
    const cutoff = Date.now() - windowMs();
    return performance
      .getEntriesByType("resource")
      .map((r) => ({
        url: r.name,
        initiatorType: r.initiatorType,
        startedAt: Math.round(performance.timeOrigin + r.startTime),
        duration: Math.round(r.duration),
        transferSize: r.transferSize,
        status: r.responseStatus || 0,
      }))
      .filter((r) => r.startedAt >= cutoff);
  }

  function stats() {
    prune(network, MAX_NETWORK, "startedAt");
    prune(consoleLog, MAX_CONSOLE, "time");
    const firstEvent = segments.find((s) => s.length)?.[0];
    return {
      recording: true,
      network: network.length,
      failed: network.filter((n) => n.error || n.status >= 400).length,
      console: consoleLog.length,
      errors: consoleLog.filter((c) => c.level === "error").length,
      replaySeconds: firstEvent ? Math.round((Date.now() - firstEvent.timestamp) / 1000) : 0,
    };
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === "bc:ping") {
      sendResponse(paused ? { recording: false } : stats());
    } else if (msg?.type === "bc:stop") {
      paused = true;
      stopReplay();
      clearBuffers();
      sendResponse({ ok: true });
    } else if (msg?.type === "bc:resume") {
      startedAt = Date.now();
      paused = false;
      // restart even if it was still running: the cleared buffer needs a fresh full snapshot
      restartFresh();
      sendResponse({ ok: true });
    } else if (msg?.type === "bc:dump") {
      prune(network, MAX_NETWORK, "startedAt");
      prune(consoleLog, MAX_CONSOLE, "time");
      sendResponse({
        page: pageInfo(),
        network: [...network],
        console: [...consoleLog],
        replay: segments, // as segments, not flattened: capture.js drops whole segments at the window edge
        resources: perfResources(),
      });
    }
  });

  // ---- stash on leave ------------------------------------------------------
  window.addEventListener("pagehide", () => {
    if (paused) return;
    try {
      chrome.runtime.sendMessage({
        type: "bc:stash",
        page: { url: location.href, network, console: consoleLog, replay: segments },
      });
    } catch {
      /* extension reloaded; nothing to do */
    }
  });

  // Back/forward cache: the page comes back with the buffers it already stashed on pagehide.
  // Start fresh (new full snapshot) so the capture doesn't hold that stretch twice.
  window.addEventListener("pageshow", (e) => {
    if (e.persisted && !paused) restartFresh();
  });

  chrome.runtime.sendMessage({ type: "bc:alive" }).catch(() => {});
})();
