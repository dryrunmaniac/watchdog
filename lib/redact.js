/**
 * Default-on redaction for captured data. Strips auth/session material that would otherwise let
 * anyone holding the zip replay the session (bearer tokens, cookies) or read secrets out of
 * request bodies, URLs and console output.
 *
 * What is covered (see also README → "Data handling"):
 *   - request/response headers            (redactHeaders)
 *   - request/response bodies             (redactBody: JSON, form, multipart; sniffed when the
 *                                           Content-Type is missing or wrong)
 *   - URLs: query, #fragment, user:pass@  (redactUrl)
 *   - free text such as console lines     (redactText)
 * What is NOT covered: the DOM replay. Typed input is masked while recording (content.js);
 * text visible on screen is only masked if "Mask all text in replay" is on.
 *
 * Best-effort: a key name that is not recognised is not masked.
 */

import { headerValue } from "./headers.js";

const MASK = "[redacted by Watchdog]";
/** Used inside URLs, where brackets and spaces would get percent-encoded. */
const URL_MASK = "redacted";
const URL_PAIRS = { mask: URL_MASK, field: "urls", isSensitive: (name) => isSensitiveUrlParam(name) };

// ---- what counts as sensitive -----------------------------------------------------------------

/**
 * Key/header names, matched case-insensitively as substrings unless anchored. Deliberately a
 * substring match: `new_password`, `idToken`, `x-xsrf-token` and `cf-access-jwt-assertion` all
 * need to be caught, not just the exact names.
 */
const SENSITIVE_NAME = new RegExp(
  [
    "pass(word|wd|code|phrase)", // password, passwd, passcode, passphrase
    "(^|[-_.])pass$",
    "pwd",
    "token",
    "secret",
    "api[-_]?key|access[-_]?key|private[-_]?key",
    "auth(?!or(?!iz))", // authorization, auth, authToken; not author/authors
    "jwt",
    "session",
    "csrf|xsrf",
    "credential",
    "signature|^sig$", // signed URLs (X-Amz-Signature, …)
    "cookie",
    "^(otp|pin|pan|ssn|cvv|cvc|iban)$|[-_.](otp|pin|ssn|cvv|cvc)$",
    "^card([-_]?(num(ber)?|no))?$|credit[-_]?card|card[-_]?number",
  ].join("|"),
  "i"
);

/** Names that match the pattern above but carry nothing secret. */
const NAME_ALLOWLIST = new Set(["www-authenticate"]);

const isSensitiveName = (name) => !NAME_ALLOWLIST.has(String(name).toLowerCase()) && SENSITIVE_NAME.test(name);

/**
 * Query-string-only names. As a URL parameter `code` is an OAuth authorization code and `sid` a
 * session id; in a JSON body `code` is usually an error code worth keeping, so these are not in the list above.
 */
const SENSITIVE_URL_PARAM = /^(code|sid|ticket|jsessionid|phpsessid)$/i;
const isSensitiveUrlParam = (name) => isSensitiveName(name) || SENSITIVE_URL_PARAM.test(name);

/** `eyJ…` header.payload.signature: a JWT wherever it shows up, whatever the key is called. */
const JWT = /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*/g;
const AUTH_SCHEME_VALUE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;

// ---- headers -----------------------------------------------------------------------------------

function redactHeaders(headers, counters) {
  if (!headers) return headers;
  const out = {};
  for (const [k, v] of Object.entries(headers)) {
    if (isSensitiveName(k)) {
      out[k] = MASK;
      counters.headers++;
    } else {
      out[k] = v;
    }
  }
  return out;
}

// ---- bodies ------------------------------------------------------------------------------------

function redactJsonValue(value, counters) {
  if (Array.isArray(value)) return value.map((v) => redactJsonValue(v, counters));
  if (value && typeof value === "object") {
    const out = Object.create(null); // a "__proto__" key must stay an ordinary key
    for (const [k, v] of Object.entries(value)) {
      if (isSensitiveName(k)) {
        out[k] = MASK;
        counters.bodyFields++;
      } else {
        out[k] = redactJsonValue(v, counters);
      }
    }
    return out;
  }
  return value;
}

/** `"key": "value"` pairs inside text that is not valid JSON (truncated bodies, log lines). */
const JSON_PAIR = /("(?:[^"\\]|\\.)*")(\s*:\s*)("(?:[^"\\]|\\.)*"?|[^,}\]\s"]+)/g;
/** `key=value` pairs of a urlencoded body. */
const FORM_PAIR = /(^|[&?])([^&=\s]+)=([^&\s]*)/g;
/** Text part of a multipart body: the field name, the blank line, then the value up to the next boundary. */
const MULTIPART_FIELD = /(Content-Disposition:[^\r\n]*\bname="([^"]*)"[^\r\n]*\r?\n(?:[^\r\n]+\r?\n)*\r?\n)([\s\S]*?)(?=\r?\n--)/gi;

function maskJsonPairs(text, counters) {
  return text.replace(JSON_PAIR, (match, key, sep) => {
    if (!isSensitiveName(key.slice(1, -1))) return match;
    counters.bodyFields++;
    return `${key}${sep}"${MASK}"`;
  });
}

const safeDecode = (s) => {
  try {
    return decodeURIComponent(s.replace(/\+/g, " "));
  } catch {
    return s;
  }
};

function maskFormPairs(text, counters, { mask = MASK, field = "bodyFields", isSensitive = isSensitiveName } = {}) {
  return text.replace(FORM_PAIR, (match, lead, key) => {
    if (!isSensitive(safeDecode(key))) return match;
    counters[field]++;
    return `${lead}${key}=${encodeURIComponent(mask)}`;
  });
}

function maskMultipart(text, counters) {
  return text.replace(MULTIPART_FIELD, (match, head, name) => {
    if (!isSensitiveName(name)) return match;
    counters.bodyFields++;
    return head + MASK;
  });
}

/**
 * The Content-Type header is a hint, not a fact: fetch() with a string body sends text/plain,
 * FormData is turned into urlencoded text by the page hook, and headers can be missing. So when
 * the type does not say what the body is, look at the body.
 */
function bodyKind(text, contentType) {
  const ct = (contentType || "").toLowerCase();
  if (ct.includes("json")) return "json";
  if (ct.includes("x-www-form-urlencoded")) return "form";
  if (ct.includes("multipart/form-data")) return "multipart";
  const head = text.slice(0, 2000).trimStart();
  if (/^[{[]/.test(head)) return "json";
  if (/^--[^\r\n]+\r?\nContent-Disposition:/i.test(head)) return "multipart";
  if (/^[\w.%[\]+-]+=/.test(head) && !/\s/.test(head)) return "form";
  return null;
}

function redactBody(text, contentType, counters) {
  if (typeof text !== "string" || !text) return text;
  let out = text;
  switch (bodyKind(text, contentType)) {
    case "json":
      try {
        out = JSON.stringify(redactJsonValue(JSON.parse(text), counters));
      } catch {
        // Not valid JSON: usually a body cut at the 200 KB capture limit. Those are the big
        // payloads most likely to hold secrets, so mask pair by pair instead of passing it on.
        out = maskJsonPairs(text, counters);
      }
      break;
    case "form":
      out = maskFormPairs(text, counters);
      break;
    case "multipart":
      out = maskMultipart(text, counters);
      break;
  }
  return maskTokensInText(out, counters);
}

function maskTokensInText(text, counters) {
  return text.replace(JWT, () => (counters.bodyFields++, MASK)).replace(AUTH_SCHEME_VALUE, (_m, scheme) => {
    counters.bodyFields++;
    return `${scheme} ${MASK}`;
  });
}

// ---- URLs and free text ------------------------------------------------------------------------

/** Masks credentials in a URL: user:pass@, sensitive query values, and #fragment values (OAuth). */
export function redactUrl(url, counters = { urls: 0, bodyFields: 0 }) {
  if (typeof url !== "string" || !url) return url;
  const before = counters.urls;
  let out = url;
  try {
    const u = new URL(url);
    if (u.username || u.password) {
      u.username = "";
      u.password = "";
      counters.urls++;
    }
    for (const key of [...new Set(u.searchParams.keys())]) {
      if (isSensitiveUrlParam(key)) {
        u.searchParams.set(key, URL_MASK);
        counters.urls++;
      }
    }
    if (u.hash.includes("=")) u.hash = maskFormPairs(u.hash.slice(1), counters, URL_PAIRS);
    if (counters.urls !== before) out = u.href;
  } catch {
    out = maskFormPairs(url, counters, URL_PAIRS); // relative or odd URL: pair-wise on the raw text
  }
  return out;
}

/** Console lines, stacks and other free text: embedded URLs, bearer tokens, JWTs, JSON pairs. */
export function redactText(text, counters = { urls: 0, bodyFields: 0 }) {
  if (typeof text !== "string" || !text) return text;
  const withUrls = text.replace(/https?:\/\/[^\s"'<>)\]]+/g, (u) => redactUrl(u, counters));
  return maskTokensInText(maskJsonPairs(withUrls, counters), counters);
}

// ---- entry points used by capture.js ----------------------------------------------------------

function redactEntry(entry, counters) {
  const before = counters.headers + counters.bodyFields + counters.urls;
  const reqContentType = headerValue(entry.requestHeaders, "content-type");
  const out = {
    ...entry,
    url: redactUrl(entry.url, counters),
    requestHeaders: redactHeaders(entry.requestHeaders, counters),
    responseHeaders: redactHeaders(entry.responseHeaders, counters),
    requestBody: redactBody(entry.requestBody, reqContentType, counters),
    responseBody: redactBody(entry.responseBody, entry.mimeType, counters),
  };
  if (counters.headers + counters.bodyFields + counters.urls > before) counters.requests++;
  return out;
}

/** Redacts every network entry and returns counts, so the UI can show what it did. */
export function redactNetwork(entries, counters = newCounters()) {
  const redacted = entries.map((e) => redactEntry(e, counters));
  return { entries: redacted, stats: counters };
}

/** Console entries: message arguments, stack traces and source locations. */
export function redactConsole(entries, counters = newCounters()) {
  return entries.map((c) => ({
    ...c,
    args: (c.args || []).map((a) => redactText(a, counters)),
    stack: redactText(c.stack, counters),
    location: redactText(c.location, counters),
  }));
}

export const newCounters = () => ({ headers: 0, bodyFields: 0, requests: 0, urls: 0 });
