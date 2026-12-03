import { collect, finish } from "./lib/capture.js";
import { getSettings, saveSettings, getSecretKey, saveSecretKey } from "./lib/settings.js";
import { keyProblem, generateKey } from "./lib/crypto.js";
import { clearCaptures } from "./lib/history.js";
import { escapeHtml, renderRecentCaptures } from "./lib/ui.js";
import * as sitesStore from "./lib/sites.js";
import { patternFor, domainPatternFor, isAllowedUrl, urlFromPattern } from "./lib/domain.js";

const KBD = "<span class=\"kbd\">⌘⏎</span>";
// Which button the popup shows. With background recording on, Capture bug freezes the rolling
// buffer. With it off there is no buffer, so the button starts a manual recording and then stops it.
// Either way the capture is frozen on that click, then bug details are added and confirmed.
const MODES = {
  capture: { html: `● Capture bug ${KBD}`, start: false },
  start: { html: "▶ Start recording", start: true },
  stop: { html: `■ Stop recording ${KBD}`, start: false },
  none: { html: "▶ Start recording", start: true, disabled: true },
};

const $ = (sel) => document.querySelector(sel);

let tab = null;
let sitePattern = null;
let domainPattern = null;
let mode = "none";
let manualSince = 0;
/** Frozen capture waiting for bug details + Confirm (lib/capture.js collect()). */
let snapshot = null;

async function bg(type, payload = {}) {
  const res = await chrome.runtime.sendMessage({ type, ...payload });
  if (!res?.ok) throw new Error(res?.error || `${type} failed`);
  return res.result;
}

function fmtSeconds(s) {
  return s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`;
}

function fmtRelative(ms) {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

const renderRecent = () =>
  renderRecentCaptures({
    section: $("#recent"),
    list: $("#recent-list"),
    limit: 5,
    formatWhen: fmtRelative,
    metaClass: "muted",
  });

function setMode(next) {
  mode = next;
  const btn = $("#capture");
  btn.innerHTML = MODES[mode].html;
  btn.classList.toggle("start", MODES[mode].start);
  btn.disabled = !!MODES[mode].disabled;
  btn.hidden = !!snapshot; // the details form replaces the button until Confirm / Cancel
}

function showStats(s) {
  const stats = $("#stats");
  stats.hidden = false;
  stats.innerHTML = [
    `<b>${s.network}</b> requests${s.failed ? ` (<span class="bad">${s.failed} failed</span>)` : ""}`,
    `<b>${s.console}</b> logs${s.errors ? ` (<span class="bad">${s.errors} errors</span>)` : ""}`,
    `replay <b>${fmtSeconds(s.replaySeconds)}</b>`,
  ].join(" · ");
}

async function renderStatus() {
  setMode(await renderStatusCard());
}

/** Fills the status card and returns which capture button mode applies. */
async function renderStatusCard() {
  const statusText = $("#status-text");
  const stats = $("#stats");
  $("#enable-site").hidden = true;
  $("#reload-tab").hidden = true;
  $("#allow-headers").hidden = true;
  $("#headers-note").hidden = true;
  $("#record-cta").hidden = true;
  stats.hidden = true;
  statusText.className = "status-text";

  if (!sitePattern || !isAllowedUrl(tab.url)) {
    statusText.textContent = "Can't record this page (not http/https).";
    statusText.classList.add("off");
    return "none";
  }

  const sites = await sitesStore.getSites();
  let site = sites.find((s) => s.pattern === sitePattern);
  if (!site && (await chrome.permissions.contains({ origins: [sitePattern, domainPattern] }))) {
    // Chrome's permission prompt can close the popup before enableSite() finishes saving the
    // site. The access is granted, so finish enabling it now instead of asking again.
    await sitesStore.addSite(sitePattern);
    await bg("sites:sync");
    await renderSettings();
    site = { pattern: sitePattern, recording: false };
  }
  if (!site) {
    statusText.textContent = "Not enabled on this site.";
    statusText.classList.add("off");
    $("#enable-site").hidden = false;
    return "none"; // button stays disabled until the site is enabled
  }

  // Enabling only grants host access. Recording — the thing that actually
  // runs in the background (replay, console/network hooks, full headers) —
  // is a separate opt-in, off until the user explicitly turns it on here.
  if (!site.recording) {
    const session = await bg("manual:status", { tabId: tab.id }).catch(() => ({ active: false }));
    if (session.active) {
      manualSince = session.startedAt;
      const s = await chrome.tabs.sendMessage(tab.id, { type: "bc:ping" }).catch(() => null);
      if (s?.recording) {
        statusText.textContent = "● Recording. Click Stop recording when done.";
        statusText.classList.add("on");
        showStats(s);
      } else {
        statusText.textContent = "Recording. Starting the recorder on this page…";
        statusText.classList.add("off");
      }
      return "stop";
    }
    statusText.textContent = "Enabled. Background recording is off.";
    statusText.classList.add("off");
    $("#record-cta").hidden = false;
    return "start";
  }

  // sites enabled before full-header capture existed only granted the app host
  if (!(await chrome.permissions.contains({ origins: [domainPattern] }))) {
    $("#allow-headers").hidden = false;
    const note = $("#headers-note");
    note.textContent = `⚠ Headers are limited: API calls to other ${domainPattern.replace(/^\*:\/\/|\/\*$/g, "")} hosts lose most headers and cookies. Click "Allow full headers".`;
    note.hidden = false;
  }

  let s = null;
  try {
    s = await chrome.tabs.sendMessage(tab.id, { type: "bc:ping" });
  } catch {
    /* content script not in this page yet */
  }
  if (!s?.recording) {
    statusText.textContent = "Recording turned on. Reload the tab to start.";
    statusText.classList.add("off");
    $("#reload-tab").hidden = false;
    return "capture";
  }

  statusText.textContent = "● Recording";
  statusText.classList.add("on");
  showStats(s);
  return "capture";
}

async function renderSettings() {
  const settings = await getSettings();
  $("#window-minutes").value = String(settings.windowMinutes);
  $("#mask-inputs").checked = !!settings.maskAllInputs;
  $("#mask-text").checked = !!settings.maskAllText;
  $("#redact").checked = !!settings.redact;

  const sites = await sitesStore.getSites();
  $("#sites").innerHTML = sites.length
    ? sites
        .map(
          (s) =>
            `<li><label class="site-row" title="Record on this site">` +
            `<input type="checkbox" data-recording="${escapeHtml(s.pattern)}" ${s.recording ? "checked" : ""}>` +
            `<span>${escapeHtml(s.pattern)}</span></label>` +
            `<button data-site="${escapeHtml(s.pattern)}" title="Remove this site">✕</button></li>`
        )
        .join("")
    : `<li class="muted">No sites yet</li>`;
}

// ---- encryption settings -------------------------------------------------------

let secretKey = "";
let removeArmed = null;

async function renderEncryption() {
  secretKey = await getSecretKey();
  const on = !!secretKey;
  $("#enc-status").textContent = on
    ? "🔒 On. New captures are saved encrypted (.wdog). Teammates need the same key to open them."
    : "Off. Set a secret key to encrypt downloaded captures; only people with the same key can open them.";
  $("#enc-setup").hidden = on;
  for (const id of ["#enc-copy", "#enc-change", "#enc-remove"]) $(id).hidden = !on;
  $("#enc-note").hidden = !on;
}

function openKeyEditor(rotating) {
  $("#enc-buttons").hidden = true;
  $("#enc-editor").hidden = false;
  $("#secret-key").value = "";
  $("#secret-key").type = "password";
  $("#enc-show").checked = false;
  $("#enc-error").hidden = true;
  $("#enc-hint").textContent = rotating
    ? "Files saved with the old key can only be opened with the old key. Share the new key with your team."
    : "Generate a key, copy it somewhere safe (a password manager), and share it with teammates. Without it nobody can open the files, including you on another machine.";
  $("#secret-key").focus();
}

function closeKeyEditor() {
  $("#enc-editor").hidden = true;
  $("#enc-buttons").hidden = false;
  $("#secret-key").value = "";
}

async function copyText(text, btn) {
  const old = btn.textContent;
  try {
    await navigator.clipboard.writeText(text);
    btn.textContent = "Copied ✓";
  } catch {
    btn.textContent = "Copy failed";
  }
  setTimeout(() => (btn.textContent = old), 1200);
}

async function saveKey() {
  const key = $("#secret-key").value;
  const problem = keyProblem(key);
  $("#enc-error").hidden = !problem;
  $("#enc-error").textContent = problem;
  if (problem) return;
  // Captures saved before a key existed are readable zips. Don't leave them behind once the user chooses to encrypt.
  if (!secretKey) await clearCaptures().catch(() => {});
  await saveSecretKey(key);
  closeKeyEditor();
  await renderEncryption();
}

function bindEncryption() {
  $("#enc-setup").addEventListener("click", () => openKeyEditor(false));
  $("#enc-change").addEventListener("click", () => openKeyEditor(true));
  $("#enc-copy").addEventListener("click", (e) => copyText(secretKey, e.currentTarget));
  $("#enc-copy-new").addEventListener("click", (e) => copyText($("#secret-key").value, e.currentTarget));
  $("#enc-generate").addEventListener("click", () => {
    $("#secret-key").value = generateKey();
    $("#secret-key").type = "text"; // shown, so it can be copied before saving
    $("#enc-show").checked = true;
    $("#enc-error").hidden = true;
  });
  $("#enc-show").addEventListener("change", (e) => ($("#secret-key").type = e.target.checked ? "text" : "password"));
  $("#enc-save").addEventListener("click", saveKey);
  $("#enc-cancel").addEventListener("click", closeKeyEditor);
  $("#secret-key").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation(); // not the capture shortcut
      saveKey();
    }
  });
  // two clicks to remove, so one stray click can't turn encryption off
  $("#enc-remove").addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    if (!removeArmed) {
      btn.textContent = "Click again: remove key + clear recent captures";
      removeArmed = setTimeout(() => {
        removeArmed = null;
        btn.textContent = "Remove";
      }, 4000);
      return;
    }
    clearTimeout(removeArmed);
    removeArmed = null;
    btn.textContent = "Remove";
    await saveSecretKey("");
    // Recent captures are kept readable on this machine; without a key to protect them, don't keep them
    await clearCaptures().catch(() => {});
    await renderEncryption();
    await renderRecent();
  });
}

async function enableSite() {
  if (!isAllowedUrl(tab?.url)) return;
  // permissions.request must be the first await to keep the user gesture
  const granted = await chrome.permissions.request({ origins: [sitePattern, domainPattern] });
  if (!granted) return;
  await sitesStore.addSite(sitePattern);
  await bg("sites:sync");
  await renderSettings();
  await renderStatus();
}

async function startRecording(pattern = sitePattern) {
  await sitesStore.setRecording(pattern, true);
  await bg("sites:sync");
  await renderSettings();
  await renderStatus();
}

async function allowHeaders() {
  // first await, to keep the user gesture
  await chrome.permissions.request({ origins: [domainPattern] });
  await renderStatus();
}

async function removeSite(pattern) {
  const sites = await sitesStore.removeSite(pattern);
  const domain = domainPatternFor(urlFromPattern(pattern));
  const stillUsed = sites.some((s) => domainPatternFor(urlFromPattern(s.pattern)) === domain);
  const origins = stillUsed ? [pattern] : [pattern, domain];
  await chrome.permissions.remove({ origins }).catch(() => {});
  await bg("sites:sync");
  await renderSettings();
  await renderStatus();
}

function showResult(html, isError = false) {
  const el = $("#result");
  el.hidden = false;
  el.classList.remove("result"); // restart the fade-in animation on repeat captures
  void el.offsetWidth;
  el.classList.add("result");
  el.classList.toggle("error", isError);
  el.innerHTML = html;
}

async function onStartRecording() {
  if (!isAllowedUrl(tab?.url)) return;
  const btn = $("#capture");
  btn.disabled = true;
  btn.textContent = "Starting…";
  try {
    await bg("manual:start", { tabId: tab.id });
    showResult("● Recording started. Reproduce the bug, then click <b>Stop recording</b>.");
  } catch (err) {
    showResult(`Could not start recording: ${escapeHtml(err.message || err)}`, true);
  } finally {
    await renderStatus();
  }
}

/** Capture bug / Stop recording: freeze the capture now, then ask for details. */
async function onCapture() {
  if (!isAllowedUrl(tab?.url)) return;
  const btn = $("#capture");
  const ending = mode === "stop";
  btn.disabled = true;
  btn.textContent = ending ? "Stopping…" : "Capturing…";
  try {
    snapshot = await collect({ tab, since: ending ? manualSince : 0 });
    // data is in hand, so shut the recorder down. A failed collect above leaves the recording running to retry.
    if (ending) await bg("manual:stop", { tabId: tab.id }).catch(() => {});
    $("#result").hidden = true;
    $("#details").hidden = false;
    $("#bug-name").focus();
  } catch (err) {
    showResult(`Capture failed: ${escapeHtml(err.message || err)}`, true);
  } finally {
    await renderStatus();
  }
}

function closeDetails() {
  snapshot = null;
  $("#details").hidden = true;
  $("#bug-name").value = "";
  $("#note").value = "";
  setMode(mode);
}

async function onConfirm() {
  if (!snapshot) return;
  const btn = $("#confirm");
  const label = btn.innerHTML;
  btn.disabled = true;
  btn.textContent = "Saving…";
  try {
    const res = await finish(snapshot, { note: $("#note").value.trim(), bugName: $("#bug-name").value.trim() });
    let copied = !!res.summary;
    if (res.summary) {
      try {
        await navigator.clipboard.writeText(res.summary);
      } catch {
        copied = false;
      }
    }
    const kb = Math.round(res.sizeBytes / 1024);
    const warn = res.warnings.length
      ? `<ul>${res.warnings.map((w) => `<li>${escapeHtml(w)}</li>`).join("")}</ul>`
      : "";
    const redactNote = res.redactionStats
      ? `<br><span class="muted">Redacted ${res.redactionStats.headers} header(s), ${res.redactionStats.bodyFields} field(s) across ${res.redactionStats.requests} request(s).</span>`
      : "";
    closeDetails();
    showResult(
      `✓ Saved${res.encrypted ? " 🔒" : ""} <b>${escapeHtml(res.filename)}</b> (${kb} KB).<br>` +
        (res.encrypted
          ? "Encrypted. Attach it to your bug report; teammates need your secret key to open it."
          : copied
            ? "Summary copied — paste it into your bug tracker and attach the zip."
            : "Attach the zip to your bug report.") +
        redactNote +
        warn
    );
    await renderRecent();
  } catch (err) {
    showResult(`Save failed: ${escapeHtml(err.message || err)}`, true); // details stay open to retry
  } finally {
    btn.disabled = false;
    btn.innerHTML = label;
  }
}

const onPrimary = () => (MODES[mode].start ? onStartRecording() : onCapture());

async function init() {
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  sitePattern = patternFor(tab?.url);
  domainPattern = domainPatternFor(tab?.url);
  try {
    $("#host").textContent = new URL(tab.url).host;
  } catch {
    $("#host").textContent = "";
  }

  $("#enable-site").addEventListener("click", enableSite);
  $("#start-recording").addEventListener("click", () => startRecording());
  $("#allow-headers").addEventListener("click", allowHeaders);
  $("#reload-tab").addEventListener("click", async () => {
    await chrome.tabs.reload(tab.id);
    window.close();
  });
  $("#capture").addEventListener("click", onPrimary);
  $("#confirm").addEventListener("click", onConfirm);
  $("#cancel").addEventListener("click", closeDetails);
  $("#open-viewer").addEventListener("click", (e) => {
    e.preventDefault();
    chrome.tabs.create({ url: chrome.runtime.getURL("viewer.html") });
  });


  $("#window-minutes").addEventListener("change", (e) =>
    saveSettings({ windowMinutes: Number(e.target.value) })
  );
  $("#mask-inputs").addEventListener("change", (e) => saveSettings({ maskAllInputs: e.target.checked }));
  $("#mask-text").addEventListener("change", (e) => saveSettings({ maskAllText: e.target.checked }));
  $("#redact").addEventListener("change", (e) => saveSettings({ redact: e.target.checked }));
  $("#sites").addEventListener("click", (e) => {
    const site = e.target.closest("button[data-site]")?.dataset.site;
    if (site) removeSite(site);
  });
  $("#sites").addEventListener("change", async (e) => {
    const pattern = e.target.closest("input[data-recording]")?.dataset.recording;
    if (!pattern) return;
    await sitesStore.setRecording(pattern, e.target.checked);
    await bg("sites:sync");
    await renderStatus();
  });

  $("#recent-list").addEventListener("click", (e) => {
    e.preventDefault();
    const id = e.target.closest("a[data-open]")?.dataset.open;
    if (id) chrome.tabs.create({ url: chrome.runtime.getURL(`viewer.html?id=${encodeURIComponent(id)}`) });
  });

  // Cmd/Ctrl+Enter confirms the details form, or captures. Start recording is deliberately
  // click-only, so a stray shortcut can't start recording.
  document.addEventListener("keydown", (e) => {
    if (!((e.metaKey || e.ctrlKey) && e.key === "Enter")) return;
    if (snapshot) onConfirm();
    else if (!$("#capture").disabled && !MODES[mode].start) onCapture();
  });

  bindEncryption();
  await renderSettings();
  await renderEncryption();
  await renderStatus();
  await renderRecent();
}

init();
