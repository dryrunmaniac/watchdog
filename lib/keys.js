/**
 * Names shared across files, so a key is spelled in one place only.
 *
 * Not here, on purpose: the __watchdog_* DOM event names. inject.js and content.js are classic
 * scripts (no import), so each declares its own copy; keep them identical when editing.
 */

/** chrome.storage.session key: pages a tab navigated away from (written by background.js, read by capture.js). */
export const STASH_KEY_PREFIX = "prev:";
export const stashKey = (tabId) => `${STASH_KEY_PREFIX}${tabId}`;

/** chrome.storage.session key: webRequest entries (full headers) recorded for a tab. */
export const NET_KEY_PREFIX = "net:";
export const netKey = (tabId) => `${NET_KEY_PREFIX}${tabId}`;

/** chrome.storage.session key: tabId → start time of manual capture sessions. */
export const MANUAL_KEY = "manualTabs";
