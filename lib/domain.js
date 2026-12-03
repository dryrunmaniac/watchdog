/** Match patterns for site access. Shared by the popup, the background worker and capture. */

/** Match pattern for the tab's host. No port: Chrome patterns match all ports. */
export function patternFor(url) {
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol)) return null;
    return `${u.protocol}//${u.hostname}/*`;
  } catch {
    return null;
  }
}

/** A site's match pattern ("https://x.com/*") as a plain URL ("https://x.com/"), for the functions below. */
export const urlFromPattern = (pattern) => pattern.replace("/*", "/");

// Second-level labels that act like TLDs (example.co.uk → base is 3 labels).
const SLD = new Set(["co", "com", "org", "net", "gov", "ac", "edu"]);

/**
 * Hosting suffixes where every customer gets a subdomain (alice.github.io, bob.github.io). The
 * "domain" there is one label deeper; treating github.io itself as the domain would grant access
 * to, and record, every unrelated tenant. A short list of the common ones, not a public-suffix list.
 */
const SHARED_HOSTING_SUFFIXES = [
  "github.io", "gitlab.io", "pages.dev", "workers.dev", "vercel.app", "netlify.app", "herokuapp.com",
  "web.app", "firebaseapp.com", "appspot.com", "azurewebsites.net", "cloudfront.net", "onrender.com",
  "fly.dev", "glitch.me", "repl.co", "replit.app", "ngrok.io", "ngrok-free.app", "surge.sh",
  "blogspot.com", "wordpress.com", "myshopify.com", "s3.amazonaws.com", "trycloudflare.com",
];

/** How many trailing labels make up the site's own domain (example.com → 2, example.co.uk → 3, alice.github.io → 3). */
function domainLabelCount(labels, hostname) {
  const shared = SHARED_HOSTING_SUFFIXES.find((s) => hostname === s || hostname.endsWith("." + s));
  if (shared) return shared.split(".").length + 1;
  return labels.length >= 3 && labels.at(-1).length === 2 && SLD.has(labels.at(-2)) ? 3 : 2;
}

/**
 * Whole-domain pattern (every subdomain, http + https) so full headers are also
 * captured for API calls to e.g. api.<domain> — webRequest needs host access to
 * the API host, not just the app host. Heuristic, not a full public-suffix list.
 */
export function domainPatternFor(url) {
  try {
    const { protocol, hostname } = new URL(url);
    if (!/^https?:$/.test(protocol)) return null;
    const labels = hostname.split(".");
    if (labels.length < 2 || /^[\d.]+$/.test(hostname) || hostname.includes(":")) return `*://${hostname}/*`;
    const n = Math.min(domainLabelCount(labels, hostname), labels.length);
    return `*://*.${labels.slice(-n).join(".")}/*`;
  } catch {
    return null;
  }
}

/**
 * Watchdog has no hardcoded site allowlist: any http(s) page can be enabled.
 * The real gate is Chrome's own permission prompt — recording only starts
 * once the user explicitly grants host access to that one domain.
 */
export function isAllowedUrl(url) {
  try {
    const { protocol } = new URL(url);
    return /^https?:$/.test(protocol);
  } catch {
    return false;
  }
}
