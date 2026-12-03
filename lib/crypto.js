/**
 * Optional encryption of capture files with a shared secret key (Settings → Encryption).
 * Used by capture.js (encrypt before download) and the viewer (decrypt on open).
 *
 * File layout (.wdog):
 *   "WDOG" | version u8 | PBKDF2 iterations u32 | salt 16 | iv 12 | AES-256-GCM ciphertext+tag
 * The key is derived per file from the secret (PBKDF2-SHA256, random salt). The whole header is
 * bound to the ciphertext as GCM additional data, so a tampered header fails like a wrong key.
 *
 * Encrypted files come from other people — treat the header as untrusted (see MAX_ITERATIONS).
 */

const MAGIC = [0x57, 0x44, 0x4f, 0x47]; // "WDOG"
const VERSION = 1;
const ITERATIONS = 600_000; // OWASP guidance for PBKDF2-HMAC-SHA256
const MIN_ITERATIONS = 100_000;
const MAX_ITERATIONS = 2_000_000; // a hostile file can't make the viewer spin on a huge count
const SALT_BYTES = 16;
const IV_BYTES = 12;
const HEADER_BYTES = MAGIC.length + 1 + 4 + SALT_BYTES + IV_BYTES;

export const MIN_KEY_LENGTH = 16;
export const MAX_KEY_LENGTH = 128;
export const ENCRYPTED_EXT = ".wdog";

/** "" if the key is acceptable, else a message for the user. */
export function keyProblem(key) {
  if (key.length < MIN_KEY_LENGTH) return `Use at least ${MIN_KEY_LENGTH} characters (now ${key.length}).`;
  if (key.length > MAX_KEY_LENGTH) return `Use at most ${MAX_KEY_LENGTH} characters (now ${key.length}).`;
  // a pasted trailing space/newline would make the key impossible to match elsewhere
  if (key !== key.trim()) return "Remove the spaces at the start or end of the key.";
  return "";
}

// no look-alikes (0 O 1 l I) so a key can be read out or retyped
const KEY_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";

/** Random key from the OS CSPRNG: 32 chars ≈ 186 bits. Rejection sampling avoids modulo bias. */
export function generateKey(length = 32) {
  const limit = 256 - (256 % KEY_ALPHABET.length);
  let out = "";
  while (out.length < length) {
    for (const b of crypto.getRandomValues(new Uint8Array(length * 2))) {
      if (b < limit && out.length < length) out += KEY_ALPHABET[b % KEY_ALPHABET.length];
    }
  }
  return out;
}

export function isEncrypted(bytes) {
  return bytes?.length > HEADER_BYTES && MAGIC.every((b, i) => bytes[i] === b);
}

async function deriveKey(secret, salt, iterations) {
  const material = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), "PBKDF2", false, [
    "deriveKey",
  ]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

/** bytes: Uint8Array → Uint8Array in the layout above. */
export async function encryptBytes(bytes, secret) {
  const header = new Uint8Array(HEADER_BYTES);
  header.set(MAGIC, 0);
  header[MAGIC.length] = VERSION;
  new DataView(header.buffer).setUint32(MAGIC.length + 1, ITERATIONS);
  const salt = header.subarray(MAGIC.length + 5, MAGIC.length + 5 + SALT_BYTES);
  const iv = header.subarray(HEADER_BYTES - IV_BYTES);
  crypto.getRandomValues(salt);
  crypto.getRandomValues(iv);

  const key = await deriveKey(secret, salt, ITERATIONS);
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: header }, key, bytes)
  );
  const out = new Uint8Array(HEADER_BYTES + sealed.length);
  out.set(header, 0);
  out.set(sealed, HEADER_BYTES);
  return out;
}

/** Throws WrongKeyError for a wrong key or a damaged/tampered file. */
export async function decryptBytes(bytes, secret) {
  if (!isEncrypted(bytes)) throw new Error("Not an encrypted Watchdog file.");
  if (bytes[MAGIC.length] !== VERSION) throw new Error("Encrypted with a newer Watchdog version. Update the extension.");
  const header = bytes.subarray(0, HEADER_BYTES);
  const iterations = new DataView(bytes.buffer, bytes.byteOffset).getUint32(MAGIC.length + 1);
  if (iterations < MIN_ITERATIONS || iterations > MAX_ITERATIONS) throw new Error("Damaged file (bad header).");
  const salt = header.slice(MAGIC.length + 5, MAGIC.length + 5 + SALT_BYTES);
  const iv = header.slice(HEADER_BYTES - IV_BYTES);

  const key = await deriveKey(secret, salt, iterations);
  try {
    return new Uint8Array(
      await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: header }, key, bytes.subarray(HEADER_BYTES))
    );
  } catch {
    throw new WrongKeyError();
  }
}

export class WrongKeyError extends Error {
  constructor() {
    super("Wrong key, or the file is damaged.");
    this.name = "WrongKeyError";
  }
}
