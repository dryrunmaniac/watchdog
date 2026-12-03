/**
 * Watchdog service worker.
 *  - Registers the recorder scripts for sites the user opted into recording on.
 *    Enabling a site only grants host access; recording is a separate,
 *    opt-in switch (see lib/sites.js) — nothing runs in the background until
 *    the user explicitly turns it on for that site.
 *  - Manual capture sessions ("Start capture" / "Stop capture"): for a site with
 *    background recording off, injects the same recorder into one tab for the
 *    length of the session only, then shuts it down again.
 *  - Stashes the buffer of pages the tab navigated away from (storage.session).
 *  - Records full request/response headers via webRequest, for
 *    recording-enabled sites only. Page scripts can't see cross-origin
 *    headers (CORS), Set-Cookie, or browser-added headers like Cookie;
 *    capture.js merges these into the hooked entries.
 *  - Answers content scripts' "bc:settings" (they can't read storage.local, see below).
 *
 * Sections below: sites → manual capture sessions → stash of previous pages → full headers
 * (webRequest) → messages. The worker sleeps when idle, so state that must survive is mirrored
 * to chrome.storage.session; lib/keys.js names those keys.
 */

// storage.local holds the secret key. By default content scripts, which run next to untrusted
// page code, may read it; restrict it to extension pages and this worker. (Settings reach content
// scripts through "bc:settings" instead.)
chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" }).catch(console.error);

import { domainPatternFor, isAllowedUrl, urlFromPattern } from "./lib/domain.js";
import { getSites } from "./lib/sites.js";
import { getSettings } from "./lib/settings.js";
import { stashKey, netKey, STASH_KEY_PREFIX, NET_KEY_PREFIX, MANUAL_KEY } from "./lib/keys.js";

const SCRIPT_IDS = ["bc-main", "bc-isolated"];
const MAX_STASHED_PAGES = 3;
const STASH_MAX_CHARS = 2_000_000;

// ---- sites -----------------------------------------------------------------

/** Domain buckets (via domainPatternFor) of sites with recording turned on. Gates webRequest capture below. */
let recordingDomains = new Set();

function computeRecordingDomains(sites) {
  return new Set(
    sites
      .filter((s) => s.recording)
      .map((s) => domainPatternFor(urlFromPattern(s.pattern)))
      .filter(Boolean)
  );
}

// Recomputed on every service-worker wake, since in-memory state doesn't
// survive the worker sleeping; syncRegistration() keeps it fresh after that.
const recordingReady = getSites().then((sites) => {
  recordingDomains = computeRecordingDomains(sites);
});

async function syncRegistration() {
  const sites = await getSites();
  // drop anything malformed (e.g. edited by hand); http(s) only
  const recording = sites.filter((s) => s.recording && isAllowedUrl(urlFromPattern(s.pattern)));
  recordingDomains = computeRecordingDomains(sites);

  await purgeUnwantedData();

  const existing = await chrome.scripting.getRegisteredContentScripts({ ids: SCRIPT_IDS });
  if (existing.length) {
    await chrome.scripting.unregisterContentScripts({ ids: existing.map((s) => s.id) });
  }
  if (!recording.length) return;
  const matches = recording.map((s) => s.pattern);
  await chrome.scripting.registerContentScripts([
    {
      id: "bc-main",
      matches,
      js: ["lib/vendor/rrweb-record.min.js", "inject.js"],
      runAt: "document_start",
      world: "MAIN",
      persistAcrossSessions: true,
    },
    {
      id: "bc-isolated",
      matches,
      js: ["content.js"],
      runAt: "document_start",
      persistAcrossSessions: true,
    },
  ]);
}

chrome.runtime.onInstalled.addListener(() => {
  syncRegistration().catch(console.error);
});

// ---- manual capture sessions ---------------------------------------------------

const MAIN_FILES = ["lib/vendor/rrweb-record.min.js", "inject.js"];
const ISOLATED_FILES = ["content.js"];

/** tabId → session start (ms). Mirrored to storage.session because the worker sleeps. */
let manualTabs = new Map();
const manualReady = chrome.storage.session.get(MANUAL_KEY).then(({ [MANUAL_KEY]: saved = [] }) => {
  manualTabs = new Map(saved);
});
const saveManual = () => chrome.storage.session.set({ [MANUAL_KEY]: [...manualTabs] });

/** Same scripts, same order as the registered ones; both are no-ops if already on the page. */
async function injectRecorder(tabId) {
  const target = { tabId };
  await chrome.scripting.executeScript({ target, files: MAIN_FILES, world: "MAIN" });
  await chrome.scripting.executeScript({ target, files: ISOLATED_FILES });
}

async function manualStart(tabId) {
  await manualReady;
  const startedAt = Date.now();
  try {
    // recorder left on the page by an earlier session: restart it clean
    await chrome.tabs.sendMessage(tabId, { type: "bc:resume" });
  } catch {
    await injectRecorder(tabId);
  }
  manualTabs.set(tabId, startedAt);
  await saveManual();
  return { startedAt };
}

async function manualStop(tabId) {
  await manualReady;
  await chrome.tabs.sendMessage(tabId, { type: "bc:stop" }).catch(() => {});
  manualTabs.delete(tabId);
  await saveManual();
  await chrome.action.setBadgeText({ tabId, text: "" });
  // The session is over: the raw headers and stashed pages recorded for it have no other reader.
  await dropTabData(tabId);
}

// A full page load drops the injected scripts; put them back for the session's tab.
// `url` fires at commit, `complete` is the fallback (same-URL reload).
chrome.tabs.onUpdated.addListener(async (tabId, info) => {
  if (!info.url && info.status !== "complete") return;
  await manualReady;
  if (manualTabs.has(tabId)) injectRecorder(tabId).catch(() => {});
});

// ---- stash of previous pages ----------------------------------------------

const size = (v) => JSON.stringify(v).length;

/**
 * Keep one stashed page under STASH_MAX_CHARS (storage.session has a 10 MB quota in total):
 * drop response bodies first, then the oldest replay segments (each segment starts with a
 * full snapshot, so the rest still plays), and finally the replay altogether.
 */
function shrinkPage(page) {
  if (size(page) <= STASH_MAX_CHARS) return page;
  page = {
    ...page,
    network: (page.network || []).map((n) => ({
      ...n,
      responseBody: n.responseBody == null ? n.responseBody : "[dropped: stash too large]",
    })),
  };
  let replay = (page.replay || []).filter((s) => s.length);
  while (replay.length && size({ ...page, replay }) > STASH_MAX_CHARS) replay = replay.slice(1);
  return { ...page, replay, replayTrimmed: replay.length < (page.replay || []).filter((s) => s.length).length };
}

async function stashPage(tabId, page) {
  const key = stashKey(tabId);
  const { [key]: pages = [] } = await chrome.storage.session.get(key);
  pages.push(shrinkPage({ ...page, leftAt: Date.now() }));
  const keep = pages.slice(-MAX_STASHED_PAGES);
  try {
    await chrome.storage.session.set({ [key]: keep });
  } catch {
    // over quota: keep the network/console trail, give up the replays
    await chrome.storage.session.set({ [key]: keep.map((p) => ({ ...p, replay: [], replayTrimmed: true })) });
  }
}

// ---- full headers (webRequest) ---------------------------------------------
// Fires only for hosts we have host permission for AND recording turned on
// (or a manual capture session running in that tab).

const NET_MAX = 500;
const NET_KEEP_MS = 10 * 60_000; // longest "Keep last" setting
const NET_TYPES = ["main_frame", "sub_frame", "xmlhttprequest", "ping", "other"];

/** tabId → entries; mirrored to storage.session because the worker sleeps */
const netBuf = new Map();
/** requestId → in-flight entry */
const inflight = new Map();
const dirty = new Set();
let flushTimer = null;

const netReady = chrome.storage.session.get(null).then((all) => {
  for (const [k, v] of Object.entries(all)) {
    if (k.startsWith(NET_KEY_PREFIX)) netBuf.set(Number(k.slice(NET_KEY_PREFIX.length)), v);
  }
});

function headersToObj(list) {
  const out = {};
  for (const { name, value } of list || []) {
    // repeated headers (e.g. Set-Cookie) are kept, one per line
    out[name] = name in out ? `${out[name]}\n${value}` : value;
  }
  return out;
}

function scheduleFlush(tabId) {
  dirty.add(tabId);
  flushTimer ??= setTimeout(async () => {
    flushTimer = null;
    const batch = {};
    for (const id of dirty) batch[netKey(id)] = netBuf.get(id) || [];
    dirty.clear();
    await chrome.storage.session.set(batch).catch(() => {});
  }, 500);
}

function netPush(entry) {
  const list = netBuf.get(entry.tabId) || [];
  list.push(entry);
  const cutoff = Date.now() - NET_KEEP_MS;
  while (list.length && (list.length > NET_MAX || list[0].startedAt < cutoff)) list.shift();
  netBuf.set(entry.tabId, list);
  scheduleFlush(entry.tabId);
}

/** Finish a hop. Missing in-flight state (worker restarted mid-request) → headers-only entry. */
function netFinish(d, patch) {
  const entry = inflight.get(d.requestId) || {
    tabId: d.tabId,
    method: d.method,
    url: d.url,
    type: d.type,
    startedAt: Math.round(d.timeStamp),
    requestHeaders: {},
  };
  inflight.delete(d.requestId);
  netPush({ ...entry, ...patch, duration: Math.round(d.timeStamp - entry.startedAt) });
}

// `<all_urls>` is safe here: Chrome only ever delivers webRequest events for
// origins the extension actually has host permission for. isRecordingUrl
// below narrows that further, to sites recording is actually turned on for.
const netFilter = { urls: ["<all_urls>"], types: NET_TYPES };

function isRecordingUrl(url) {
  if (!isAllowedUrl(url)) return false;
  const domain = domainPatternFor(url);
  return domain != null && recordingDomains.has(domain);
}

/** In-memory event counters, reset when the worker restarts. Saved in meta.json to debug missing headers. */
const netStats = { workerStartedAt: Date.now(), events: 0, noTab: 0, lastEventAt: null, byTab: {} };
const onNet = (fn) => (d) => {
  netStats.events++;
  netStats.lastEventAt = Date.now();
  if (d.tabId < 0) {
    netStats.noTab++;
    return; // service-worker / extension traffic
  }
  Promise.all([netReady, recordingReady, manualReady]).then(() => {
    const wanted = manualTabs.has(d.tabId) ? isAllowedUrl(d.url) : isRecordingUrl(d.url);
    if (!wanted) return;
    netStats.byTab[d.tabId] = (netStats.byTab[d.tabId] || 0) + 1;
    fn(d);
  });
};

chrome.webRequest.onSendHeaders.addListener(
  onNet((d) => {
    inflight.set(d.requestId, {
      tabId: d.tabId,
      method: d.method,
      url: d.url,
      type: d.type,
      startedAt: Math.round(d.timeStamp),
      requestHeaders: headersToObj(d.requestHeaders),
    });
  }),
  netFilter,
  ["requestHeaders", "extraHeaders"]
);

const responsePatch = (d) => ({
  status: d.statusCode,
  statusLine: d.statusLine,
  responseHeaders: headersToObj(d.responseHeaders),
  remoteAddress: d.ip,
  fromCache: d.fromCache || undefined,
});

// a redirect closes this hop; the next hop arrives as a new onSendHeaders
chrome.webRequest.onBeforeRedirect.addListener(
  onNet((d) => netFinish(d, responsePatch(d))),
  netFilter,
  ["responseHeaders", "extraHeaders"]
);
chrome.webRequest.onCompleted.addListener(
  onNet((d) => netFinish(d, responsePatch(d))),
  netFilter,
  ["responseHeaders", "extraHeaders"]
);
chrome.webRequest.onErrorOccurred.addListener(
  onNet((d) => netFinish(d, { status: 0, error: d.error })),
  netFilter
);

async function netDump(tabId) {
  await netReady;
  return netBuf.get(tabId) || [];
}

// ---- cleanup ---------------------------------------------------------------
// Raw headers (cookies, Authorization) and unredacted stashed pages live in storage.session
// until a capture reads them. Drop them as soon as nothing is going to.

/** Everything buffered for one tab: webRequest entries and stashed previous pages. */
async function dropTabData(tabId) {
  netBuf.delete(tabId);
  dirty.delete(tabId);
  await chrome.storage.session.remove([stashKey(tabId), netKey(tabId)]).catch(() => {});
}

/**
 * After the list of recording sites changed: forget buffered data from sites that are no longer
 * recorded, in tabs that have no manual session either. Called from syncRegistration().
 */
async function purgeUnwantedData() {
  await Promise.all([netReady, manualReady]);
  const tabIds = new Set(netBuf.keys());
  const stashed = await chrome.storage.session.get(null);
  for (const k of Object.keys(stashed)) if (k.startsWith(STASH_KEY_PREFIX)) tabIds.add(Number(k.slice(STASH_KEY_PREFIX.length)));

  for (const tabId of tabIds) {
    if (manualTabs.has(tabId)) continue;
    const wanted = (item) => isRecordingUrl(item.url);
    const net = (netBuf.get(tabId) || []).filter(wanted);
    const prev = (stashed[stashKey(tabId)] || []).filter(wanted);
    if (net.length) netBuf.set(tabId, net);
    else netBuf.delete(tabId);
    for (const [key, list] of [[netKey(tabId), net], [stashKey(tabId), prev]]) {
      if (list.length) await chrome.storage.session.set({ [key]: list }).catch(() => {});
      else await chrome.storage.session.remove(key).catch(() => {});
    }
  }
}

// ---- messages -------------------------------------------------------------

const EXTENSION_ORIGIN = new URL(chrome.runtime.getURL("")).origin;

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // Content scripts may only act on their own tab, and only extension pages
  // may change site registration — content scripts sit next to untrusted pages.
  const fromExtensionPage = sender.origin === EXTENSION_ORIGIN;
  const tabId = fromExtensionPage ? msg?.tabId : sender.tab?.id;
  const contentHandlers = {
    "bc:alive": async () => {
      // tab badges reset on navigation, so re-set on every page load
      await chrome.action.setBadgeText({ tabId, text: "REC" });
      await chrome.action.setBadgeBackgroundColor({ tabId, color: "#ef4444" });
    },
    "bc:stash": () => stashPage(tabId, msg.page),
    // only what the recorder needs; the rest of storage.local (secret key, site list) stays here
    "bc:settings": async () => {
      const { windowMinutes, maskAllInputs, maskAllText } = await getSettings();
      return { windowMinutes, maskAllInputs, maskAllText };
    },
  };
  const pageHandlers = {
    "sites:sync": () => syncRegistration(),
    "net:dump": () => netDump(tabId),
    "net:stats": () => netStats,
    "manual:start": () => manualStart(tabId),
    "manual:stop": () => manualStop(tabId),
    "manual:status": async () => {
      await manualReady;
      return { active: manualTabs.has(tabId), startedAt: manualTabs.get(tabId) ?? null };
    },
  };
  const handler = fromExtensionPage
    ? pageHandlers[msg?.type]
    : tabId != null
      ? contentHandlers[msg?.type]
      : null;
  if (!handler) return false;
  Promise.resolve()
    .then(handler)
    .then(
      (result) => sendResponse({ ok: true, result }),
      (err) => sendResponse({ ok: false, error: String(err?.message || err) })
    );
  return true;
});

chrome.tabs.onRemoved.addListener((tabId) => {
  manualReady.then(() => {
    if (manualTabs.delete(tabId)) saveManual();
  });
  dropTabData(tabId);
});
