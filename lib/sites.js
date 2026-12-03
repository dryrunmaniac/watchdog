/**
 * Enabled sites, stored as { pattern, recording }.
 *
 * "Enabled" only grants host access (needed for full network headers).
 * "Recording" is a separate, opt-in switch: only recording-enabled sites get
 * the injected recorder (rrweb replay, console/network hooks) and have their
 * webRequest traffic captured. A site can be enabled without ever recording.
 */

function normalize(raw) {
  return (raw || []).map((s) => (typeof s === "string" ? { pattern: s, recording: false } : s));
}

export async function getSites() {
  const { sites } = await chrome.storage.local.get("sites");
  return normalize(sites);
}

async function setSites(sites) {
  await chrome.storage.local.set({ sites });
}

export async function addSite(pattern) {
  const sites = await getSites();
  if (!sites.some((s) => s.pattern === pattern)) sites.push({ pattern, recording: false });
  await setSites(sites);
  return sites;
}

export async function removeSite(pattern) {
  const sites = (await getSites()).filter((s) => s.pattern !== pattern);
  await setSites(sites);
  return sites;
}

export async function setRecording(pattern, recording) {
  const sites = await getSites();
  const site = sites.find((s) => s.pattern === pattern);
  if (site) site.recording = recording;
  await setSites(sites);
  return sites;
}
