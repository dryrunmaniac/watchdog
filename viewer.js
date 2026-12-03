/**
 * Watchdog viewer. Loads a capture zip (or bare .har) and renders
 * summary / replay / console / network.
 *
 * Capture files can come from anyone — treat as untrusted: every value goes
 * through escapeHtml or textContent, never raw into innerHTML.
 */

import { unzipSync, strFromU8 } from "./lib/vendor/fflate.js";
import { getCaptureBytes } from "./lib/history.js";
import { escapeHtml, renderRecentCaptures } from "./lib/ui.js";
import { isEncrypted, decryptBytes, WrongKeyError } from "./lib/crypto.js";
import { getSecretKey } from "./lib/settings.js";

const $ = (sel) => document.querySelector(sel);

const state = {
  meta: null,
  har: null,
  harText: "",
  consoleLog: [],
  replay: [],
  entries: [],
  capturedAt: Date.now(),
  consoleLevel: "all",
  netType: "all",
  selected: null,
  detailTab: "headers",
  player: null,
  replayStart: 0,
  replayNow: null, // absolute ms of the replay playhead; null until the player reports
  syncKey: -1,
  lastLive: null,
};

// A request with no recorded duration still counts as "in flight" for this long.
const LIVE_MIN_MS = 600;

// ---- formatting --------------------------------------------------------------

function rel(t) {
  const s = (t - state.capturedAt) / 1000;
  return `${s <= 0 ? "" : "+"}${s.toFixed(1)}s`;
}

function clock(t) {
  return new Date(t).toLocaleTimeString([], { hour12: false }) + "." + String(t % 1000).padStart(3, "0");
}

function bytes(n) {
  if (!(n > 0)) return "–";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function pretty(text) {
  if (typeof text !== "string") return "";
  const t = text.trimStart();
  if (t[0] === "{" || t[0] === "[") {
    try {
      return JSON.stringify(JSON.parse(text), null, 2);
    } catch {
      /* not JSON */
    }
  }
  return text;
}

function pathOf(url) {
  try {
    const u = new URL(url);
    const last = u.pathname.split("/").filter(Boolean).pop() || u.host;
    return { name: last + u.search, host: u.host, path: u.pathname + u.search };
  } catch {
    return { name: url, host: "", path: url };
  }
}

// ---- HAR entry helpers ------------------------------------------------------

function typeOf(e) {
  const t = String(e._resourceType || "").toLowerCase();
  if (["fetch", "xhr", "xmlhttprequest", "eventsource", "websocket"].includes(t)) return "fetch/xhr";
  if (t === "document" || t === "navigation" || t === "iframe") return "doc";
  if (t === "script") return "js";
  if (["stylesheet", "link", "css"].includes(t)) return "css";
  if (["image", "img"].includes(t)) return "img";
  const mime = e.response?.content?.mimeType || "";
  if (/json|xml/.test(mime)) return "fetch/xhr";
  if (/html/.test(mime)) return "doc";
  if (/javascript/.test(mime)) return "js";
  if (/css/.test(mime)) return "css";
  if (/^image\//.test(mime)) return "img";
  return "other";
}

function errorOf(e) {
  return e._error || e.response?._error || "";
}

function isFailed(e) {
  const status = e.response?.status ?? 0;
  if (errorOf(e)) return true;
  if (status >= 400) return true;
  // perf-API entries often have status 0 just because it's unknown
  return status === 0 && e._source !== "perf";
}

/**
 * A capture file is untrusted input: it may be hand-made or damaged. Give every entry the fields the
 * rest of this file reads without checking (request.url, request.method, response.status), so one
 * malformed entry can't throw in the middle of rendering or filtering the list.
 */
function prepareEntries(har) {
  const raw = Array.isArray(har?.log?.entries) ? har.log.entries : [];
  return raw
    .filter((e) => e && typeof e === "object")
    .map((e, i) => {
      const entry = {
        ...e,
        request: { ...e.request, url: String(e.request?.url ?? ""), method: String(e.request?.method ?? "GET") },
        response: { status: 0, ...e.response },
      };
      return { ...entry, _idx: i, _time: Date.parse(e.startedDateTime), _type: typeOf(entry), _failed: isFailed(entry) };
    });
}

/** `JSON.parse` result that must be a list (console.json, replay.json); anything else counts as empty. */
const asArray = (v) => (Array.isArray(v) ? v : []);

// A capture is a zip: a small one can unpack to gigabytes. Refuse before inflating, not after.
const MAX_ENTRY_BYTES = 200 * 1024 * 1024;
const MAX_TOTAL_BYTES = 400 * 1024 * 1024;

function unzipCapture(bytes) {
  let total = 0;
  let refused = null;
  const files = unzipSync(bytes, {
    filter: ({ name, originalSize }) => {
      total += originalSize;
      if (originalSize > MAX_ENTRY_BYTES || total > MAX_TOTAL_BYTES) refused ??= name;
      return refused === null;
    },
  });
  if (refused) throw new Error(`"${refused}" would unpack to more than the viewer accepts. Not a normal Watchdog capture.`);
  return files;
}

// ---- loading ------------------------------------------------------------------

/** Exactly one screen at a time; Back only makes sense while a capture is open. */
function showScreen(name) {
  $("#drop").hidden = name !== "drop";
  $("#app").hidden = name !== "app";
  $("#back-btn").hidden = name !== "app";
}

/** Encrypted capture waiting for a key: { bytes, name }. */
let locked = null;

/** Try the key saved in this extension first, then ask. A wrong saved key just falls through to the prompt. */
async function openEncrypted(buf, name) {
  const saved = await getSecretKey();
  if (saved) {
    try {
      return await loadBytes(await decryptBytes(buf, saved), name);
    } catch (err) {
      if (!(err instanceof WrongKeyError)) return showLoadError(name, err);
    }
  }
  locked = { bytes: buf, name };
  showScreen("drop");
  $("#unlock-name").textContent = name;
  $("#unlock-error").hidden = true;
  $("#unlock").hidden = false;
  $("#unlock-key").value = "";
  $("#unlock-key").focus();
}

async function submitUnlock(e) {
  e.preventDefault();
  if (!locked) return;
  const btn = $("#unlock-btn");
  btn.disabled = true;
  btn.textContent = "Unlocking…";
  try {
    // trimmed: keys never start or end with spaces, but a pasted one can pick up a newline
    const plain = await decryptBytes(locked.bytes, $("#unlock-key").value.trim());
    const { name } = locked;
    locked = null;
    $("#unlock").hidden = true;
    $("#unlock-error").hidden = true;
    $("#unlock-key").value = "";
    await loadBytes(plain, name);
  } catch (err) {
    $("#unlock-error").hidden = false;
    $("#unlock-error").textContent = err.message || String(err);
  } finally {
    btn.disabled = false;
    btn.textContent = "Unlock";
  }
}

function showLoadError(name, err) {
  showScreen("drop");
  $("#drop-error").hidden = false;
  $("#drop-error").textContent = `Could not open ${name}: ${err.message || err}`;
}

async function loadBytes(buf, name) {
  const errEl = $("#drop-error");
  errEl.hidden = true;
  $("#unlock").hidden = true;
  locked = null;
  if (isEncrypted(buf)) return openEncrypted(buf, name);
  try {
    const isZip = buf[0] === 0x50 && buf[1] === 0x4b;
    reset();
    if (isZip) {
      const files = unzipCapture(buf);
      const read = (fname) => (files[fname] ? strFromU8(files[fname]) : null);
      const metaText = read("meta.json");
      if (!metaText) throw new Error("Not a Watchdog capture (meta.json missing).");
      state.meta = JSON.parse(metaText);
      state.harText = read("network.har") || '{"log":{"entries":[]}}';
      state.har = JSON.parse(state.harText);
      state.consoleLog = asArray(JSON.parse(read("console.json") || "[]"));
      state.replay = asArray(JSON.parse(read("replay.json") || "[]"));
    } else {
      state.harText = strFromU8(buf);
      state.har = JSON.parse(state.harText);
      if (!state.har?.log?.entries) throw new Error("Not a HAR file.");
      state.meta = { note: "", tabUrl: state.har.log.pages?.[0]?.title || name, warnings: [] };
    }
    state.entries = prepareEntries(state.har);
    const lastEntry = state.entries.reduce((m, e) => Math.max(m, e._time), 0);
    state.capturedAt = state.meta.capturedAt || lastEntry || Date.now();

    $("#file-name").textContent = name;
    showScreen("app");
    renderAll();
    switchTab("replay");
  } catch (err) {
    showLoadError(name, err);
  }
}

async function loadFile(file) {
  await loadBytes(new Uint8Array(await file.arrayBuffer()), file.name);
}

async function loadFromHistory(id) {
  const bytes = await getCaptureBytes(id);
  if (!bytes) {
    $("#drop-error").hidden = false;
    $("#drop-error").textContent = "That capture is no longer in history (it may have been pruned).";
    return;
  }
  await loadBytes(bytes, "capture.zip");
}

const renderRecent = () =>
  renderRecentCaptures({
    section: $("#recent"),
    list: $("#recent-list"),
    limit: 8,
    formatWhen: (ms) => new Date(ms).toLocaleString(),
  });

function reset() {
  state.player?.pause?.();
  $("#replay").innerHTML = "";
  Object.assign(state, {
    meta: null,
    har: null,
    harText: "",
    consoleLog: [],
    replay: [],
    entries: [],
    selected: null,
    player: null,
    replayNow: null,
    replayStart: 0,
    detailTab: "headers",
    syncKey: -1,
    lastLive: null,
    consoleLevel: "all",
    netType: "all",
  });
  $("#network-detail").hidden = true;
  $("#now-calling").hidden = true;
}

// ---- render: header + summary ---------------------------------------------------

function renderAll() {
  renderMetaBar();
  renderSummary();
  renderConsole();
  renderNetwork();
  renderCounts();
}

function renderMetaBar() {
  const m = state.meta;
  const url = m.page?.url || m.tabUrl || "";
  $("#meta-bar").innerHTML =
    `<div class="url">${escapeHtml(url)}</div>` +
    `<div class="muted small">${m.capturedAt ? `Captured ${escapeHtml(new Date(m.capturedAt).toLocaleString())}` : ""}` +
    `${m.windowMinutes ? ` · last ${escapeHtml(m.windowMinutes)} min` : ""}</div>` +
    (m.note ? `<div class="note">${escapeHtml(m.note)}</div>` : "");
}

function renderCounts() {
  const errors = state.consoleLog.filter((c) => c.level === "error").length;
  const failed = state.entries.filter((e) => e._failed).length;
  $("#console-count").innerHTML =
    `${state.consoleLog.length}` + (errors ? ` · <span class="bad">${errors} err</span>` : "");
  $("#network-count").innerHTML =
    `${state.entries.length}` + (failed ? ` · <span class="bad">${failed} failed</span>` : "");
}

function renderSummary() {
  const m = state.meta;
  const p = m.page || {};
  const rows = [
    ["URL", p.url || m.tabUrl],
    ["Title", p.title || m.tabTitle],
    ["Captured", m.capturedAt && new Date(m.capturedAt).toLocaleString()],
    ["Browser", p.userAgent],
    ["Viewport", p.viewport && `${p.viewport.width} × ${p.viewport.height} @${p.devicePixelRatio}x`],
    ["Screen", p.screen && `${p.screen.width} × ${p.screen.height}`],
    ["Language", p.language],
    ["Timezone", p.timezone],
    ["Online", p.online === undefined ? undefined : String(p.online)],
    ["Referrer", p.referrer],
    ["Recording since", p.recordingSince && new Date(p.recordingSince).toLocaleString()],
    ["Previous pages", (m.previousPages || []).map((x) => x.url).join("\n")],
    ["Extension", m.extensionVersion],
  ].filter(([, v]) => v);
  $("#meta-table").innerHTML = rows
    .map(([k, v]) => `<tr><th>${escapeHtml(k)}</th><td>${escapeHtml(v).replace(/\n/g, "<br>")}</td></tr>`)
    .join("");

  $("#warnings").innerHTML = (m.warnings || [])
    .map((w) => `<div class="warn-box">⚠ ${escapeHtml(w)}</div>`)
    .join("");

  const items = [
    ...state.consoleLog
      .filter((c) => c.level === "error" || c.level === "nav")
      .map((c) => ({ t: c.time, kind: c.level, text: (c.args || []).join(" ") })),
    ...state.entries
      .filter((e) => e._failed)
      .map((e) => ({
        t: e._time,
        kind: "http",
        label: e.response.status || "ERR",
        text: `${e.request.method} ${pathOf(e.request.url).path}${errorOf(e) ? ` — ${errorOf(e)}` : ""}`,
        idx: e._idx,
      })),
  ].sort((a, b) => a.t - b.t);

  $("#timeline").innerHTML = items.length
    ? items
        .map(
          (it) =>
            `<li class="${it.idx !== undefined ? "clickable" : ""}" ${it.idx !== undefined ? `data-idx="${it.idx}"` : ""} title="${escapeHtml(clock(it.t))}">` +
            `<span class="muted">${escapeHtml(rel(it.t))}</span>` +
            `<span class="badge ${escapeHtml(it.kind)}">${escapeHtml(it.label ?? it.kind)}</span>` +
            `<span class="msg">${escapeHtml(it.text.slice(0, 600))}</span></li>`
        )
        .join("")
    : `<li><span></span><span></span><span class="muted">No errors or failed requests captured.</span></li>`;
}

// ---- render: replay ---------------------------------------------------

function renderReplay() {
  const el = $("#replay");
  if (state.player || el.childElementCount) return;
  if (state.replay.length < 2) {
    el.innerHTML = `<p class="muted">No replay recorded (recorder wasn't running or the page had just loaded).</p>`;
    return;
  }
  if (typeof rrwebPlayer !== "function") {
    el.innerHTML = `<p class="error-text">Replay player failed to load.</p>`;
    return;
  }
  const { width, height } = replaySize(el);
  try {
    state.player = new rrwebPlayer({
      target: el,
      props: {
        events: state.replay,
        width,
        height,
        autoPlay: false,
        showController: true,
        skipInactive: true,
        inactiveColor: "#566078",
        mouseTail: true,
      },
    });
    state.replayStart = state.player.getMetaData().startTime;
    state.player.addEventListener("ui-update-current-time", (ev) => {
      const ms = typeof ev === "number" ? ev : ev?.payload;
      if (typeof ms !== "number") return;
      state.replayNow = state.replayStart + ms;
      syncNetworkToReplay();
    });
    syncNetworkToReplay({ force: true, scroll: false });
  } catch (err) {
    el.innerHTML = `<p class="error-text">Replay failed: ${escapeHtml(err.message || err)}</p>`;
  }
}

// ---- render: console ----------------------------------------------------------------

function renderConsole() {
  const q = $("#console-search").value.trim().toLowerCase();
  const level = state.consoleLevel;
  const rows = state.consoleLog.filter((c) => {
    if (level === "log" && !["log", "info", "debug"].includes(c.level)) return false;
    if (level !== "all" && level !== "log" && c.level !== level) return false;
    if (q && !(c.args || []).join(" ").toLowerCase().includes(q)) return false;
    return true;
  });
  $("#console-list").innerHTML = rows.length
    ? rows
        .map((c) => {
          const [first = "", ...rest] = c.args || [];
          const extra = [
            rest.length ? rest.join("\n") : "",
            c.location ? `at ${c.location}` : "",
            c.stack ? `Logged from:\n${c.stack}` : "",
          ]
            .filter(Boolean)
            .join("\n\n");
          const source = c.source ? ` [${c.source}]` : "";
          return (
            `<div class="console-row ${escapeHtml(c.level)}">` +
            `<span class="muted" title="${escapeHtml(clock(c.time))}">${escapeHtml(rel(c.time))}</span>` +
            `<span class="badge ${escapeHtml(c.level)}">${escapeHtml(c.level)}</span>` +
            `<span class="msg">${escapeHtml(first)}${escapeHtml(source)}</span>` +
            (extra ? `<details><summary>more</summary><pre>${escapeHtml(extra)}</pre></details>` : "") +
            `</div>`
          );
        })
        .join("")
    : `<p class="muted" style="padding:12px">Nothing here.</p>`;
}

// ---- render: network ----------------------------------------------------------------

function filteredEntries() {
  const q = $("#network-search").value.trim().toLowerCase();
  const errorsOnly = $("#network-errors").checked;
  return state.entries.filter((e) => {
    if (state.netType !== "all" && e._type !== state.netType) return false;
    if (errorsOnly && !e._failed) return false;
    if (q && !e.request.url.toLowerCase().includes(q)) return false;
    return true;
  });
}

function renderNetwork() {
  const rows = filteredEntries();
  $("#network-body").innerHTML = rows.length
    ? rows
        .map((e) => {
          const { name, path, host } = pathOf(e.request.url);
          const status = e.response.status || (errorOf(e) ? "ERR" : e._source === "perf" ? "–" : 0);
          const size = e.response.content?.size || e.response.bodySize;
          const cls = [e._failed ? "failed" : "", state.selected === e._idx ? "selected" : ""].join(" ");
          return (
            `<tr class="${cls}" data-idx="${e._idx}" data-t="${e._time}" data-dur="${Math.round(e.time || 0)}">` +
            `<td>${escapeHtml(status)}</td>` +
            `<td>${escapeHtml(e.request.method)}</td>` +
            `<td class="name" title="${escapeHtml(host + path)}">${escapeHtml(name)}</td>` +
            `<td>${escapeHtml(e._type)}</td>` +
            `<td>${escapeHtml(bytes(size))}</td>` +
            `<td>${escapeHtml(e.time ? `${Math.round(e.time)} ms` : "–")}</td>` +
            `<td title="${escapeHtml(clock(e._time))}">${escapeHtml(rel(e._time))}</td>` +
            `</tr>`
          );
        })
        .join("")
    : `<tr><td colspan="7" class="muted">No requests match.</td></tr>`;
  syncNetworkToReplay({ force: true, scroll: false });
}

// ---- network <-> replay sync ----------------------------------------------------------

function isLiveAt(t, dur, now) {
  return t <= now && now < t + Math.max(dur || 0, LIVE_MIN_MS);
}

function renderNowCalling(now) {
  const el = $("#now-calling");
  if (now === null) {
    el.hidden = true;
    return;
  }
  const api = state.entries.filter((e) => e._type === "fetch/xhr" && e._time <= now);
  const live = api.filter((e) => isLiveAt(e._time, e.time, now));
  const label = (e) => {
    const text = `${e.request.method} ${pathOf(e.request.url).path}`;
    return `<span class="${e._failed ? "bad" : ""}">${escapeHtml(text.length > 90 ? text.slice(0, 90) + "…" : text)}</span>`;
  };
  let html;
  if (live.length) {
    html =
      `<span class="dot"></span>Calling now: ${live.slice(0, 3).map(label).join(" · ")}` +
      (live.length > 3 ? ` +${live.length - 3} more` : "");
  } else if (api.length) {
    const last = api.reduce((a, b) => (b._time >= a._time ? b : a));
    html = `Last API call: ${label(last)}`;
  } else {
    html = "No API calls yet";
  }
  el.hidden = false;
  el.classList.toggle("active", live.length > 0);
  el.innerHTML = html;
}

// Marks rows relative to the replay playhead: future rows dimmed, in-flight rows highlighted.
function syncNetworkToReplay({ force = false, scroll = true } = {}) {
  const now = state.replayNow;
  const key = now === null ? null : Math.floor(now / 100);
  if (!force && key === state.syncKey) return;
  state.syncKey = key;
  if (force) state.lastLive = null; // list was re-rendered or playhead jumped: re-follow

  let latest = null;
  let latestT = -Infinity;
  for (const tr of $("#network-body").querySelectorAll("tr[data-idx]")) {
    const t = Number(tr.dataset.t);
    const started = now !== null && t <= now;
    tr.classList.toggle("future", now !== null && !started);
    tr.classList.toggle("live", started && isLiveAt(t, Number(tr.dataset.dur), now));
    if (started && t >= latestT) {
      latest = tr;
      latestT = t;
    }
  }
  renderNowCalling(now);

  if (!scroll || !latest || !$("#network-follow").checked || latest.dataset.idx === state.lastLive) return;
  state.lastLive = latest.dataset.idx;
  // scroll the table wrapper only; scrollIntoView could also shift the replay pane
  const wrap = latest.closest(".network-table-wrap");
  const head = wrap.querySelector("thead").offsetHeight;
  const top = latest.offsetTop - head;
  const bottom = latest.offsetTop + latest.offsetHeight;
  if (top < wrap.scrollTop) wrap.scrollTop = top;
  else if (bottom > wrap.scrollTop + wrap.clientHeight) wrap.scrollTop = bottom - wrap.clientHeight;
}

function headerTable(list) {
  if (!list?.length) return `<p class="muted">None</p>`;
  return (
    `<table class="kv">` +
    list.map((h) => `<tr><th>${escapeHtml(h.name)}</th><td>${escapeHtml(h.value)}</td></tr>`).join("") +
    `</table>`
  );
}

function codeBlock(text) {
  return `<pre class="code">${escapeHtml(text)}</pre>`;
}

function curlFor(e) {
  const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
  const parts = [`curl ${q(e.request.url)}`];
  // quote everything: capture files are untrusted and this gets pasted into a shell
  if (e.request.method !== "GET") parts.push(`-X ${q(e.request.method)}`);
  for (const h of e.request.headers || []) {
    if (h.name.startsWith(":")) continue;
    parts.push(`-H ${q(`${h.name}: ${h.value}`)}`);
  }
  if (e.request.postData?.text != null) parts.push(`--data-raw ${q(e.request.postData.text)}`);
  return parts.join(" \\\n  ");
}

function renderDetail() {
  const el = $("#network-detail");
  const e = state.entries.find((x) => x._idx === state.selected);
  if (!e) {
    el.hidden = true;
    return;
  }
  el.hidden = false;
  const tabs = ["headers", "payload", "response", "initiator"];
  let body = "";
  if (state.detailTab === "headers") {
    const general = [
      { name: "Request URL", value: e.request.url },
      { name: "Method", value: e.request.method },
      { name: "Status", value: `${e.response.status} ${e.response.statusText || ""}`.trim() },
      { name: "Started", value: `${new Date(e._time).toLocaleString()} (${rel(e._time)})` },
      { name: "Duration", value: `${Math.round(e.time || 0)} ms` },
      ...(errorOf(e) ? [{ name: "Error", value: errorOf(e) }] : []),
      ...(e.serverIPAddress ? [{ name: "Remote address", value: e.serverIPAddress }] : []),
      { name: "Captured by", value: e._source || "" },
    ];
    body =
      `<h3>General</h3>${headerTable(general)}` +
      `<h3>Response headers</h3>${headerTable(e.response.headers)}` +
      `<h3>Request headers</h3>${headerTable(e.request.headers)}`;
  } else if (state.detailTab === "payload") {
    body =
      (e.request.queryString?.length ? `<h3>Query</h3>${headerTable(e.request.queryString)}` : "") +
      `<h3>Body</h3>` +
      (e.request.postData?.text != null ? codeBlock(pretty(e.request.postData.text)) : `<p class="muted">No body</p>`);
  } else if (state.detailTab === "response") {
    const text = e.response.content?.text;
    body =
      (e._truncated ? `<p class="warn-box">Body truncated at capture time.</p>` : "") +
      (text != null ? codeBlock(pretty(text)) : `<p class="muted">Body not captured.</p>`);
  } else {
    body = e._initiator ? codeBlock(e._initiator) : `<p class="muted">No initiator stack.</p>`;
  }

  el.innerHTML =
    `<div class="detail-head">` +
    `<strong class="grow">${escapeHtml(e.request.method)} ${escapeHtml(pathOf(e.request.url).name)}</strong>` +
    `<button class="btn btn-secondary" data-action="curl">Copy cURL</button>` +
    `<button class="btn btn-secondary" data-action="copy-response">Copy response</button>` +
    `<button class="btn btn-secondary" data-action="close">✕</button>` +
    `</div>` +
    `<div class="detail-tabs">` +
    tabs
      .map((t) => `<button class="tab ${t === state.detailTab ? "active" : ""}" data-detail-tab="${t}">${t}</button>`)
      .join("") +
    `</div>` +
    `<div class="detail-body">${body}</div>`;
}

function selectEntry(idx) {
  state.selected = idx;
  seekReplayTo(state.entries.find((x) => x._idx === idx));
  renderNetwork();
  renderDetail();
  document.querySelector(`#network-body tr[data-idx="${idx}"]`)?.scrollIntoView({ block: "nearest" });
}

// Jump the replay to the moment a request started, so the click shows what the user saw then.
function seekReplayTo(entry) {
  if (!state.player || !entry || !Number.isFinite(entry._time)) return;
  const meta = state.player.getMetaData();
  const offset = Math.min(Math.max(entry._time - meta.startTime, 0), meta.totalTime);
  state.player.goto(offset);
  state.replayNow = meta.startTime + offset;
  syncNetworkToReplay({ force: true, scroll: false });
}

async function copy(text, btn) {
  await navigator.clipboard.writeText(text);
  const old = btn.textContent;
  btn.textContent = "Copied ✓";
  setTimeout(() => (btn.textContent = old), 1200);
}

function replaySize(el) {
  const vp = state.meta.page?.viewport || { width: 1280, height: 800 };
  const width = Math.max(320, Math.min(el.clientWidth - 20, 1600));
  const height = Math.min(Math.round(width * (vp.height / vp.width)), Math.round(window.innerHeight * 0.68));
  return { width, height };
}

let resizeFrame = 0;
function resizeReplay() {
  if (!state.player || resizeFrame) return;
  resizeFrame = requestAnimationFrame(() => {
    resizeFrame = 0;
    const el = $("#replay");
    if (!el.clientWidth) return; // tab hidden
    state.player.$set(replaySize(el));
    state.player.triggerResize();
  });
}

// Draggable divider between the replay and network panes. Width is remembered across sessions.
function bindSplitter() {
  const split = document.querySelector(".split");
  const handle = $("#split-handle");
  if (!split || !handle) return;
  const KEY = "watchdog.splitLeft";
  const MIN_LEFT = 340;
  const MIN_RIGHT = 280;
  const apply = (px) => {
    if (px == null) split.style.removeProperty("--split-left");
    else {
      const total = split.clientWidth; // 0 while the Replay tab is hidden: keep the value as-is
      const clamped = total ? Math.max(MIN_LEFT, Math.min(px, total - MIN_RIGHT - handle.offsetWidth)) : px;
      split.style.setProperty("--split-left", `${Math.round(clamped)}px`);
    }
    resizeReplay();
  };
  const saved = Number(localStorage.getItem(KEY));
  if (saved > 0) apply(saved);

  const save = () => {
    const v = split.style.getPropertyValue("--split-left");
    if (v) localStorage.setItem(KEY, parseInt(v, 10));
    else localStorage.removeItem(KEY);
  };

  handle.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    handle.classList.add("dragging");
    document.body.classList.add("resizing");
    const left = split.getBoundingClientRect().left;
    const move = (ev) => apply(ev.clientX - left);
    const up = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", up);
      handle.removeEventListener("pointercancel", up);
      handle.classList.remove("dragging");
      document.body.classList.remove("resizing");
      save();
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up);
    handle.addEventListener("pointercancel", up);
  });
  handle.addEventListener("dblclick", () => { apply(null); save(); });
  handle.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const cur = split.querySelector(".split-replay").getBoundingClientRect().width;
    apply(cur + (e.key === "ArrowLeft" ? -40 : 40));
    save();
  });
  window.addEventListener("resize", () => {
    const v = split.style.getPropertyValue("--split-left");
    if (v) apply(parseInt(v, 10)); // re-clamp to the new window width
    else resizeReplay();
  });
}

// ---- tabs + events ----------------------------------------------------------------------

function switchTab(name) {
  document.querySelectorAll("#tabs .tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === name));
  document.querySelectorAll(".panel").forEach((p) => (p.hidden = p.dataset.panel !== name));
  if (name === "replay") { renderReplay(); resizeReplay(); }
  else state.player?.pause?.();
}

function setActiveChip(container, attr, value) {
  container.querySelectorAll(".chip").forEach((c) => c.classList.toggle("active", c.dataset[attr] === value));
}

function bind() {
  bindSplitter();
  $("#file-input").addEventListener("change", (e) => {
    const f = e.target.files?.[0];
    if (f) loadFile(f);
    e.target.value = "";
  });

  $("#unlock").addEventListener("submit", submitUnlock);

  $("#back-btn").addEventListener("click", () => {
    reset();
    $("#file-name").textContent = "";
    $("#drop-error").hidden = true;
    showScreen("drop");
    renderRecent();
  });

  $("#recent-list").addEventListener("click", (e) => {
    e.preventDefault();
    const id = e.target.closest("a[data-open]")?.dataset.open;
    if (id) loadFromHistory(id);
  });

  const drop = $("#drop");
  document.addEventListener("dragover", (e) => {
    e.preventDefault();
    drop.classList.add("over");
  });
  document.addEventListener("dragleave", () => drop.classList.remove("over"));
  document.addEventListener("drop", (e) => {
    e.preventDefault();
    drop.classList.remove("over");
    const f = e.dataTransfer?.files?.[0];
    if (f) loadFile(f);
  });

  $("#tabs").addEventListener("click", (e) => {
    const t = e.target.closest(".tab")?.dataset.tab;
    if (t) switchTab(t);
  });

  $("#timeline").addEventListener("click", (e) => {
    const idx = e.target.closest("li[data-idx]")?.dataset.idx;
    if (idx === undefined) return;
    switchTab("replay");
    selectEntry(Number(idx));
  });

  $("#console-search").addEventListener("input", renderConsole);
  $("#console-levels").addEventListener("click", (e) => {
    const level = e.target.closest(".chip")?.dataset.level;
    if (!level) return;
    state.consoleLevel = level;
    setActiveChip($("#console-levels"), "level", level);
    renderConsole();
  });

  $("#network-search").addEventListener("input", renderNetwork);
  $("#network-errors").addEventListener("change", renderNetwork);
  $("#network-types").addEventListener("click", (e) => {
    const type = e.target.closest(".chip")?.dataset.type;
    if (!type) return;
    state.netType = type;
    setActiveChip($("#network-types"), "type", type);
    renderNetwork();
  });
  $("#network-body").addEventListener("click", (e) => {
    const idx = e.target.closest("tr[data-idx]")?.dataset.idx;
    if (idx !== undefined) selectEntry(Number(idx));
  });
  $("#network-detail").addEventListener("click", (e) => {
    const tab = e.target.closest("[data-detail-tab]")?.dataset.detailTab;
    if (tab) {
      state.detailTab = tab;
      renderDetail();
      return;
    }
    const btn = e.target.closest("[data-action]");
    const entry = state.entries.find((x) => x._idx === state.selected);
    if (!btn || !entry) return;
    if (btn.dataset.action === "close") {
      state.selected = null;
      renderNetwork();
      renderDetail();
    } else if (btn.dataset.action === "curl") {
      copy(curlFor(entry), btn);
    } else if (btn.dataset.action === "copy-response") {
      copy(entry.response.content?.text ?? "", btn);
    }
  });

  $("#download-har").addEventListener("click", () => {
    const url = URL.createObjectURL(new Blob([state.harText], { type: "application/json" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = ($("#file-name").textContent || "capture").replace(/\.(zip|wdog|har)$/i, "") + ".har";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  });
}

bind();

const openId = new URLSearchParams(location.search).get("id");
if (openId) {
  loadFromHistory(openId);
} else {
  renderRecent();
}
