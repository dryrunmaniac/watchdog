/**
 * Recent-captures history, so the popup/viewer can list and reopen past
 * captures without hunting through Downloads. Stored in this extension's own
 * IndexedDB — never leaves the device, same as the zip itself.
 *
 * Holds the same bytes that were downloaded: when a secret key is set, that is the encrypted file
 * (see capture.js), so reopening one needs the key. Popup/settings clear it when the key is removed
 * or first set, so no readable copy outlives the choice to encrypt.
 */

const DB_NAME = "watchdog-history";
const STORE = "captures";
const MAX_HISTORY = 20;

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const store = req.result.createObjectStore(STORE, { keyPath: "id" });
      store.createIndex("capturedAt", "capturedAt");
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function store(db, mode) {
  return db.transaction(STORE, mode).objectStore(STORE);
}

function wrap(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function prune(db) {
  const ids = await wrap(store(db, "readonly").index("capturedAt").getAllKeys());
  if (ids.length <= MAX_HISTORY) return;
  const s = store(db, "readwrite");
  for (const id of ids.slice(0, ids.length - MAX_HISTORY)) s.delete(id);
}

/** bytes: Uint8Array exactly as downloaded (zip or encrypted). Best-effort — callers should swallow errors. */
export async function saveCapture({ bytes, filename, bugName, host, tabUrl, capturedAt }) {
  const db = await openDb();
  const id = `${capturedAt}-${Math.random().toString(36).slice(2, 8)}`;
  await wrap(
    store(db, "readwrite").put({
      id,
      bytes,
      filename,
      bugName: bugName || "",
      host: host || "",
      tabUrl: tabUrl || "",
      capturedAt,
      sizeBytes: bytes.length,
    })
  );
  await prune(db).catch(() => {});
  return id;
}

/** Metadata only (no zip bytes), newest first. Walks the index and stops at `limit`, instead of loading every capture. */
export async function listCaptures(limit = 8) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const out = [];
    const req = store(db, "readonly").index("capturedAt").openCursor(null, "prev");
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor || out.length >= limit) return resolve(out);
      const { bytes: _bytes, ...meta } = cursor.value;
      out.push(meta);
      cursor.continue();
    };
  });
}

export async function getCaptureBytes(id) {
  const db = await openDb();
  const record = await wrap(store(db, "readonly").get(id));
  return record ? record.bytes : null;
}

/** Deletes every saved capture. Used when the secret key is removed or first set. */
export async function clearCaptures() {
  const db = await openDb();
  await wrap(store(db, "readwrite").clear());
}
