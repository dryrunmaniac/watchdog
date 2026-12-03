/**
 * Shared settings for the worker and extension pages. Content scripts get the recorder-related ones
 * from the worker ("bc:settings", see background.js), since they can't read storage.local.
 */

export const DEFAULT_SETTINGS = {
  windowMinutes: 5,
  maskAllInputs: true,
  maskAllText: false, // also mask text visible on screen in the replay, not just typed input
  redact: true,
};

export async function getSettings() {
  const { settings } = await chrome.storage.local.get("settings");
  return { ...DEFAULT_SETTINGS, ...(settings || {}) };
}

/**
 * Secret key for encrypting captures (lib/crypto.js). Kept under its own storage key, apart from
 * `settings`. background.js restricts storage.local to trusted contexts, so page-side content
 * scripts can't read it.
 */
export async function getSecretKey() {
  const { secretKey } = await chrome.storage.local.get("secretKey");
  return secretKey || "";
}

export async function saveSecretKey(key) {
  if (key) await chrome.storage.local.set({ secretKey: key });
  else await chrome.storage.local.remove("secretKey");
}

export async function saveSettings(patch) {
  const settings = await getSettings();
  await chrome.storage.local.set({ settings: { ...settings, ...patch } });
}
