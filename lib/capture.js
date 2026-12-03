/**
 * Capture orchestration — runs in the popup (needs DOM for Blob URLs).
 * Collects the content buffer + stashed previous pages, zips it, downloads it, and builds a
 * plain-text summary to attach to a bug report.
 *
 * Two steps, so the user can add details without moving the capture time:
 *   collect()  on click    freeze everything the page and browser know right now
 *   finish()   on Confirm  redact, zip, encrypt (if a key is set), download, save to history
 *
 * Auth headers/cookies, sensitive body fields, URL secrets and console output are redacted by
 * default (lib/redact.js); turn off "Redact sensitive data" in Settings to keep raw.
 * With a secret key set (Settings → Encryption) the downloaded file is encrypted (lib/crypto.js).
 */

import { zipSync, strToU8 } from "./vendor/fflate.js";
import { toHar } from "./har.js";
import { getSettings, getSecretKey } from "./settings.js";
import { encryptBytes, ENCRYPTED_EXT } from "./crypto.js";
import { redactNetwork, redactConsole, redactUrl, newCounters } from "./redact.js";
import { saveCapture } from "./history.js";
import { domainPatternFor, isAllowedUrl } from "./domain.js";
import { headerValue } from "./headers.js";
import { stashKey } from "./keys.js";

async function bg(type, payload = {}) {
  const res = await chrome.runtime.sendMessage({ type, ...payload });
  if (!res?.ok) throw new Error(res?.error || `${type} failed`);
  return res.result;
}

const MATCH_MS = 2000;
const WR_TYPES = { main_frame: "document", sub_frame: "iframe", xmlhttprequest: "xhr", ping: "ping", other: "other" };
const noHash = (u) => String(u).split("#")[0];

/** Header objects merged case-insensitively; `full` (from the browser) wins. */
function mergeHeaders(partial, full) {
  // failed requests (network error) have no response headers on either side
  const out = { ...(full || {}) };
  const have = new Set(Object.keys(out).map((k) => k.toLowerCase()));
  for (const [k, v] of Object.entries(partial || {})) {
    if (!have.has(k.toLowerCase())) out[k] = v;
  }
  return out;
}

/**
 * Page hooks have bodies but only the headers page JS may see; webRequest has
 * every header but no bodies. Pair them up (same method + URL, close in time),
 * then add the requests the hooks never see (page loads, beacons).
 */
function mergeFullHeaders(hooked, browserSide) {
  const unused = [...browserSide];
  const merged = hooked.map((h) => {
    let best = -1;
    let bestGap = MATCH_MS;
    unused.forEach((w, i) => {
      if (w.type !== "xmlhttprequest" || w.method !== h.method || noHash(w.url) !== noHash(h.url)) return;
      const gap = Math.abs(w.startedAt - h.startedAt);
      if (gap < bestGap) [best, bestGap] = [i, gap];
    });
    if (best < 0) return h;
    const [w] = unused.splice(best, 1);
    return {
      ...h,
      requestHeaders: mergeHeaders(h.requestHeaders, w.requestHeaders),
      responseHeaders: mergeHeaders(h.responseHeaders, w.responseHeaders),
      remoteAddress: w.remoteAddress,
      fromCache: w.fromCache,
    };
  });
  const extra = unused.map((w) => ({
    source: "webRequest",
    startedAt: w.startedAt,
    duration: w.duration,
    method: w.method,
    url: w.url,
    requestHeaders: w.requestHeaders,
    responseHeaders: w.responseHeaders,
    status: w.status,
    statusText: w.statusLine?.replace(/^\S+\s+\d+\s*/, "") || "",
    mimeType: headerValue(w.responseHeaders, "content-type"),
    resourceType: WR_TYPES[w.type] || w.type,
    remoteAddress: w.remoteAddress,
    error: w.error,
  }));
  return [...merged, ...extra];
}

function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function shortPath(url) {
  try {
    const u = new URL(url);
    return u.pathname + (u.search.length > 60 ? u.search.slice(0, 60) + "…" : u.search);
  } catch {
    return url;
  }
}

/** Filesystem-safe slug for the zip filename; empty if nothing usable survives. */
function slugify(s, maxLen = 40) {
  return String(s || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLen);
}

/**
 * Hosts on the app's own domain that Watchdog can't read full headers for —
 * usually a site enabled before 1.2.0 (only the app host was granted).
 * Other domains (analytics, WAF, …) are expected to be partial, so not listed.
 */
async function missingHeaderAccess(tabUrl, hooked) {
  const domain = domainPatternFor(tabUrl);
  if (!domain) return [];
  const origins = new Map(); // "https://api.x.com/*" → host
  for (const n of hooked) {
    try {
      const { protocol, hostname } = new URL(n.url);
      if (domainPatternFor(n.url) === domain) origins.set(`${protocol}//${hostname}/*`, hostname);
    } catch {
      /* skip bad URL */
    }
  }
  const missing = new Set();
  for (const [origin, host] of origins) {
    if (!(await chrome.permissions.contains({ origins: [origin] }))) missing.add(host);
  }
  if (!missing.size) return [];
  return [
    `Full headers and cookies missing for ${[...missing].join(", ")}: Watchdog lacks access. ` +
      `Open Watchdog on the app and click "Allow full headers", then reload the tab.`,
  ];
}

/** The facts both summaries report; each formatter below only decides how to print them. */
function summaryFacts({ meta, network, consoleLog }) {
  const firstLine = (c) => (c.args?.[0] || "").split("\n")[0].slice(0, 200);
  return {
    url: meta.page?.url || meta.tabUrl,
    captured: new Date(meta.capturedAt).toLocaleString(),
    browser: meta.page?.userAgent || navigator.userAgent,
    viewport: meta.page ? `${meta.page.viewport.width}x${meta.page.viewport.height}` : "n/a",
    failed: network.filter((n) => n.error || n.status >= 400),
    errorLines: consoleLog.filter((c) => c.level === "error").map(firstLine),
  };
}

export function buildSummary({ meta, network, consoleLog, filename }) {
  const f = summaryFacts({ meta, network, consoleLog });
  const lines = [
    `Bug capture: ${f.url}`,
    `Captured: ${f.captured}`,
    `Browser: ${f.browser}`,
    `Viewport: ${f.viewport}`,
  ];
  if (meta.bugName) lines.push("", `Bug: ${meta.bugName}`);
  if (meta.note) lines.push("", `Note: ${meta.note}`);
  lines.push("", `Failed requests (${f.failed.length}):`);
  for (const n of f.failed.slice(-10)) {
    lines.push(`- ${n.method} ${shortPath(n.url)} → ${n.status || n.error} (${n.duration ?? "?"}ms)`);
  }
  lines.push("", `Console errors (${f.errorLines.length}):`);
  for (const line of f.errorLines.slice(-10)) lines.push(`- ${line}`);
  lines.push("", `Full capture attached: ${filename} (open with the Watchdog viewer)`);
  return lines.join("\n");
}

export function buildMarkdownSummary({ meta, network, consoleLog, filename }) {
  const f = summaryFacts({ meta, network, consoleLog });
  const lines = [
    `# Bug capture`,
    "",
    `**URL:** ${f.url}`,
    `**Captured:** ${f.captured}`,
    `**Browser:** ${f.browser}`,
    `**Viewport:** ${f.viewport}`,
  ];
  if (meta.bugName) lines.push(`**Bug:** ${meta.bugName}`);
  if (meta.note) lines.push("", `**Note:** ${meta.note}`);
  lines.push("", `## Failed requests (${f.failed.length})`);
  if (f.failed.length) {
    lines.push("", "| Method | Path | Status | Duration |", "|---|---|---|---|");
    for (const n of f.failed.slice(-10)) {
      lines.push(`| ${n.method} | ${shortPath(n.url)} | ${n.status || n.error} | ${n.duration ?? "?"}ms |`);
    }
  }
  lines.push("", `## Console errors (${f.errorLines.length})`);
  for (const line of f.errorLines.slice(-10)) lines.push(`- ${line}`);
  if (meta.redactionStats) {
    const s = meta.redactionStats;
    lines.push(
      "",
      `_Redacted ${s.headers} header(s), ${s.bodyFields} body field(s) and ${s.urls} URL part(s) across ${s.requests} request(s)._`
    );
  }
  lines.push("", `Full capture attached: \`${filename}\` (open with the Watchdog viewer)`);
  return lines.join("\n");
}

/**
 * Replay across the tab's journey: the pages it navigated away from, then the current page.
 * Each page starts with its own full snapshot, so the player switches pages as it goes.
 *
 * `replay` is a list of segments, and every segment starts with a full snapshot. Whole segments
 * are kept or dropped, never single events, so what stays can always be played. A segment goes
 * only when it ends before the cutoff.
 */
function journeyReplay(prev, dump, cutoff) {
  const inWindow = (segments) =>
    (segments || []).filter((seg) => seg.length && seg[seg.length - 1].timestamp >= cutoff).flat();
  return [...prev.flatMap((p) => inWindow(p.replay)), ...inWindow(dump?.replay)];
}

/**
 * Step 1, on click: freeze everything the page and the browser know right now
 * (recorder buffer, stashed pages, full headers). Nothing is written yet,
 * so the user can add details afterwards without moving the capture time.
 * `since`: start of a manual recording session; nothing older goes in the zip.
 */
export async function collect({ tab, since = 0 }) {
  if (!isAllowedUrl(tab?.url)) throw new Error("Watchdog only works on http(s) pages.");
  const capturedAt = Date.now();
  const settings = await getSettings();
  const windowMs = settings.windowMinutes * 60_000;
  const cutoff = Math.max(capturedAt - windowMs, since);
  const warnings = [];

  let dump = null;
  try {
    dump = await chrome.tabs.sendMessage(tab.id, { type: "bc:dump" });
  } catch {
    warnings.push(
      "Recorder not running on this page (site not enabled, background recording is off, or the tab needs a reload)."
    );
  }

  const prevKey = stashKey(tab.id);
  const { [prevKey]: prevPages = [] } = await chrome.storage.session.get(prevKey);
  const prev = prevPages.filter((p) => p.leftAt >= cutoff);
  for (const p of prev) {
    if (p.replayTrimmed) warnings.push(`Replay of ${p.url} was cut short to fit the browser's storage limit.`);
  }

  const hooked = [...prev.flatMap((p) => p.network), ...(dump?.network || [])];
  const accessWarnings = await missingHeaderAccess(tab.url, hooked);
  warnings.push(...accessWarnings);
  const browserSide = await bg("net:dump", { tabId: tab.id }).catch((err) => {
    warnings.push(`Full headers unavailable: background net:dump failed (${err.message}).`);
    return null;
  });
  const webRequestStats = await bg("net:stats").catch((err) => ({ error: err.message }));
  // access looks fine but webRequest saw nothing → say so, or the HAR silently has partial headers
  if (browserSide?.length === 0 && hooked.length && !accessWarnings.length) {
    warnings.push(
      `Full headers unavailable: background recorded 0 requests for this tab (tab ${tab.id}). ` +
        `Open the page in a new tab and capture again; old tabs can lose header capture.`
    );
  }

  return {
    capturedAt,
    cutoff,
    settings,
    tab: { id: tab.id, url: tab.url, title: tab.title },
    dump,
    prev,
    hooked,
    browserSide,
    webRequestStats,
    warnings,
  };
}

/**
 * Applies the "Redact sensitive data" setting to everything that goes into the zip except the
 * DOM replay: network entries, console output and every URL (page, referrer, history, perf entries).
 */
function redactSnapshot({ network, consoleLog, page, tabUrl, prev, resources }) {
  const counters = newCounters();
  const url = (u) => redactUrl(u, counters);
  return {
    network: redactNetwork(network, counters).entries,
    consoleLog: redactConsole(consoleLog, counters),
    page: page && { ...page, url: url(page.url), referrer: url(page.referrer) },
    tabUrl: url(tabUrl),
    previousPages: prev.map((p) => ({ ...p, url: url(p.url) })),
    resources: resources.map((r) => ({ ...r, url: url(r.url) })),
    stats: counters,
  };
}

/**
 * The bug title is the whole file name. An encrypted file gets a generic name instead: the title
 * is readable inside it, but a file name is visible to anyone who sees the file. That includes the
 * host name, so the generic name leaves it out too.
 */
function zipFileName({ encrypted, bugName, host, capturedAt }) {
  const when = stamp(new Date(capturedAt));
  if (encrypted) return `watchdog-${when}${ENCRYPTED_EXT}`;
  return (slugify(bugName) || ["watchdog", host, when].join("-")) + ".zip";
}

const hostOf = (url) => {
  try {
    return new URL(url).hostname.replace(/[^a-z0-9.-]/gi, "_");
  } catch {
    return "page";
  }
};

/** Step 2, on Confirm: build the zip from a `collect()` snapshot plus the user's bug details, and save it. */
export async function finish(snapshot, { note, bugName }) {
  const { capturedAt, cutoff, settings, tab, dump, prev, hooked, browserSide, webRequestStats, warnings } =
    snapshot;

  const sorted = (list, key) => list.filter((x) => x[key] >= cutoff).sort((a, b) => a[key] - b[key]);
  const raw = {
    network: sorted(mergeFullHeaders(hooked, browserSide || []), "startedAt"),
    consoleLog: sorted([...prev.flatMap((p) => p.console), ...(dump?.console || [])], "time"),
    page: dump?.page,
    tabUrl: tab.url,
    prev,
    resources: (dump?.resources || []).filter((r) => r.startedAt >= cutoff),
  };
  const out = settings.redact
    ? redactSnapshot(raw)
    : { ...raw, previousPages: prev, stats: null };
  const { network, consoleLog, page, tabUrl, resources } = out;

  // Totals only: the per-tab breakdown would list every other tab that had traffic recorded.
  const { byTab: _byTab, ...webRequestTotals } = webRequestStats || {};

  const version = chrome.runtime.getManifest().version;
  const meta = {
    format: "watchdog/1",
    extensionVersion: version,
    capturedAt,
    note: note || "",
    bugName: bugName || "",
    tabUrl,
    tabTitle: tab.title,
    page: page || null,
    previousPages: out.previousPages.map((p) => ({ url: p.url, leftAt: p.leftAt, replayTrimmed: !!p.replayTrimmed })),
    windowMinutes: settings.windowMinutes,
    redacted: settings.redact,
    redactionStats: out.stats,
    warnings,
    webRequest: { tabId: tab.id, entries: browserSide?.length ?? null, ...webRequestTotals },
  };

  const host = hostOf(tabUrl);
  const secret = await getSecretKey();
  const filename = zipFileName({ encrypted: !!secret, bugName, host, capturedAt });

  const files = {
    "meta.json": strToU8(JSON.stringify(meta, null, 2)),
    "network.har": strToU8(
      JSON.stringify(
        toHar({
          entries: network,
          resources,
          page: page || { url: tabUrl },
          version,
        })
      )
    ),
    "console.json": strToU8(JSON.stringify(consoleLog)),
    "replay.json": strToU8(JSON.stringify(journeyReplay(prev, dump, cutoff))),
    "summary.md": strToU8(buildMarkdownSummary({ meta, network, consoleLog, filename })),
  };

  const zipped = zipSync(files, { level: 6 });
  const toDownload = secret ? await encryptBytes(zipped, secret) : zipped;
  const url = URL.createObjectURL(
    new Blob([toDownload], { type: secret ? "application/octet-stream" : "application/zip" })
  );
  await chrome.downloads.download({ url, filename, saveAs: false });
  setTimeout(() => URL.revokeObjectURL(url), 60_000);

  // History keeps exactly what was downloaded: with a key set, that is the encrypted file, and
  // the labels that name the site or the bug stay out of the (unencrypted) record as well.
  // The viewer decrypts it with the saved key when it is reopened from "Recent captures".
  const label = secret ? { bugName: "", host: "", tabUrl: "" } : { bugName, host, tabUrl };
  saveCapture({ bytes: toDownload, filename, capturedAt, ...label }).catch(() => {
    /* history is a convenience, never block or fail a capture over it */
  });

  // the plain-text summary would leak request paths and errors into the ticket, so skip it when encrypting
  const summary = secret ? null : buildSummary({ meta, network, consoleLog, filename });
  return { filename, summary, encrypted: !!secret, sizeBytes: toDownload.length, warnings, redactionStats: meta.redactionStats };
}
