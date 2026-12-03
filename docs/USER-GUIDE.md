# Watchdog user guide

[← Back to the project README](../README.md)

One-click bug capture. Records the last few minutes of a page in the background (or on demand with **Start / Stop recording**); **Capture bug** saves a zip with:

| File | What |
|---|---|
| `replay.json` | rrweb session replay (what you clicked/typed) |
| `network.har` | Requests + responses (bodies included). Also importable in Chrome DevTools → Network |
| `console.json` | Console logs, uncaught errors, unhandled rejections, SPA navigation |
| `meta.json` | URL, browser, viewport, your bug title and description, previous pages |

Everything stays on your machine. Nothing is uploaded — the zip lands in your Downloads folder and that's the only copy. Open it back up with **Open viewer →** in the popup; drop the zip in.

## Install (unpacked)
1. `chrome://extensions` → enable Developer mode → **Load unpacked** → pick this folder.
2. Open the site you want to capture, click the extension → **Enable on this site** → **Allow**. This only grants host access — nothing runs in the background yet.
3. Click **▶ Turn on recording** (highlighted in the popup) → **Reload tab**. Badge shows `REC`.
   The Chrome prompt covers the whole domain (`*://*.example.com/*`) so API calls to other subdomains get full headers too.

Enabling and recording are deliberately two separate steps: a site can be allowed without Watchdog ever running the recorder on it. Recording — the rrweb replay, the console/network hooks, and the `webRequest` header capture — only starts once you explicitly turn it on for that site, and can be turned off again any time from Settings.

## Capture flow
The capture is frozen the moment you click the button; the bug details come after, so typing them doesn't change what's captured.

**Background recording on** (the site's recording switch is on)
1. Use the site normally. When a bug shows up, click the extension → **Capture bug**.
2. Add a bug title and description (both optional) → **Confirm**.

**Background recording off**
1. Enable the site first (the button stays disabled until you do), then click the extension → **Start recording**. Nothing is reloaded; the recorder is injected into this tab only. A full page load inside the session is picked up again automatically.
2. Reproduce the bug, click the extension → **Stop recording**. The recorder shuts down.
3. Add a bug title and description (both optional) → **Confirm**.

Either way, the zip lands in Downloads and a text summary (failed requests + errors) is copied to your clipboard — paste it into your bug tracker and attach the zip. **Cancel** discards the capture. Keep the popup open between the click and **Confirm**: closing it discards the frozen capture. A manual recording keeps the last *N* minutes (Settings → Keep last), and ends when the tab closes.

## Encrypting captures (optional)
Popup → Settings → **Encryption (advanced)**. Set a secret key and every capture is downloaded **encrypted** as a `.wdog` file instead of a `.zip`. Only people who have the same key can open it.

- **Key rules:** 16 to 128 characters, no spaces at the start or end. **Generate** makes a random 32-character key; copy it somewhere safe (a password manager) and share it with teammates. **Copy key** shows it again later.
- **Change key** rotates it: new captures use the new key. Files saved with the old key still need the old key to open.
- **Recent captures** keep the same encrypted file that was downloaded, so they need the key to reopen (the viewer uses the saved key). Setting a key for the first time clears captures saved before it, which were readable. **Remove** turns encryption off and clears Recent captures too: without a key there's nothing left to open them with. Existing `.wdog` files stay encrypted. **Change key** keeps Recent captures; ones made with the old key ask for the old key when opened.
- **Opening:** drop the `.wdog` in the viewer. If this extension has the same key saved it opens straight away, otherwise the viewer asks for the key. A wrong key is rejected.
- **File name:** an encrypted file gets a generic name (`watchdog-<time>.wdog`), with neither the bug title nor the site, since a file name is visible to anyone who sees the file. Both are inside. Recent captures store no title or site label for it either.
- **No text summary:** the plain-text summary isn't copied to the clipboard when encrypting; it would put request paths and errors into your ticket unencrypted.
- **How:** AES-256-GCM, key derived from your secret with PBKDF2-SHA256 (600,000 rounds), new random salt and IV for every file. Any change to the file, or a wrong key, makes decryption fail.

What it does not do: the key is stored unencrypted in this browser's extension storage (it protects files you share, not a computer someone else controls; only extension pages can read it, not the web page or the recorder scripts that run on it); everyone with the key can open every file made with it; and there is no way to recover a lost key. Keep **Redact sensitive data** on too.

## How it records
- Nothing records until you flip the **recording** switch for a site (see Install, step 3) or click **Start recording** in the popup. Enabling a site alone only grants host access; it doesn't inject anything or watch any traffic. **Start recording** injects the same recorder into that one tab until you click **Stop recording** (or close the tab); it never turns the site's background recording on.
- **Page hooks** wrap `fetch` / `XMLHttpRequest` / `console` in the page → request/response **bodies**, console, initiator stack. But page JS only sees CORS-exposed headers. These hooks are only injected into recording-enabled sites.
- **`webRequest`** (background) records every request's **full headers** — cross-origin API headers, `Set-Cookie`, `Cookie`, browser-added headers — plus requests the hooks never see (page loads, form posts, `sendBeacon`, CORS preflights). `capture.js` pairs them with the hooked entries (same method + URL within 2 s). This only fires for domains that are both granted host access *and* recording-enabled — one domain at a time, nothing implicit.
- Static assets (images, scripts, CSS) come from the Performance API — timing only.
Invisible to the page (no Chrome banner).

## Data handling
By default, Watchdog **redacts** sensitive material before it's written to the zip (see `lib/redact.js`). Names are matched as substrings, case-insensitively, so `new_password`, `idToken` and `x-xsrf-token` are caught, not just exact names.

| Part of the capture | What is redacted |
|---|---|
| Request/response **headers** | Any header whose name contains `auth` (not `author`), `cookie`, `token`, `secret`, `api-key`, `session`, `jwt`, `csrf`/`xsrf`, `credential` or `signature`. `WWW-Authenticate` is kept. |
| Request/response **bodies** | JSON, form-encoded and multipart bodies are scanned for keys like `password`, `token`, `secret`, `apiKey`, `auth`, `session`, `otp`, `pin`, `ssn`, `cvv`, card/`iban` numbers; values are masked. The body is looked at, not just its `Content-Type`, so JSON sent as `text/plain` is covered. A body cut at the 200 KB limit is masked pair by pair. JWTs and `Bearer`/`Basic` values are masked anywhere in a body. |
| **URLs** (network, page, referrer, previous pages, perf entries) | Query and `#fragment` values with sensitive names (plus `code`, `sid`), and `user:password@`. |
| **Console** | Messages and stack traces: URLs, bearer tokens, JWTs and JSON `"password": "…"` pairs inside the text. |
| **Replay** | Typed input is masked by default ("Mask all typed input in replay" in Settings); password fields are **always** masked. Turn on **Mask all text in replay** to hide what is on screen too (the replay then shows blocks instead of words). Add class `bc-block` to any element to leave it out entirely. |

This is best-effort, not a guarantee. **Not covered:** text on screen in the replay (unless you turn on *Mask all text*), secrets in free text that don't look like a token or a key/value pair, binary bodies, and headers or fields with names that don't match the above. Console output is scanned for the patterns above only. You can turn redaction off in Settings if you specifically need raw data for debugging; that puts live credentials in the zip, so treat it like a secret (private tickets only, delete when the bug is closed).

No usage data, analytics, or captured content is ever sent off your device by this extension.

## Security notes
- **Viewer treats zips as untrusted**: all values are HTML-escaped, MV3 CSP blocks inline script, replay runs in a sandboxed iframe without `allow-scripts`, and Copy cURL single-quotes every value.
- **Messages**: content scripts can only act on their own tab; site registration only accepts messages from extension pages. The secret key and site list live in `chrome.storage.local`, which is restricted to extension pages and the background worker; content scripts get just the recorder settings from the worker.
- **The page is untrusted**: the recorder runs in the page, so any script on that page can fire the same DOM events the recorder uses. Events are checked for shape and size before they are kept, and the replay options are fixed in the recorder (a page can't turn off password masking or force snapshot flooding). A page can still add made-up log lines to a capture, or turn off the optional "mask typed input" setting; both only affect that page's own data.
- **Viewer limits**: a capture is refused if any file in it would unpack to more than 200 MB (400 MB in total), and malformed entries are normalised instead of crashing the viewer.
- **Short-lived raw data**: raw headers and stashed pages live in session storage only. They are dropped when a manual recording stops, when a site's recording is switched off, and when the tab closes.
- **Permissions**: `scripting`, `activeTab`, `downloads`, `storage`, `clipboardWrite`, `webRequest` (read-only, non-blocking). All host access is optional and granted per domain, at the moment you click "Enable on this site" — Watchdog declares no required host permissions and ships with no default access to any site. Granting host access doesn't start recording by itself; that's the separate opt-in described above.

## Limits
- Buffer window: 1–10 min (Settings, default 5). Max 500 requests / 1000 console entries per page; bodies capped at 200 KB.
- Navigating away: the network, console **and replay** of the previous pages are kept (stashed on `pagehide`, last 3 pages, up to 2 MB each in session storage; if a replay is too big its oldest part is dropped and the capture says so). The viewer plays the whole journey as one timeline. Everything stays inside the Keep-last window.
- Only `fetch`/XHR calls have bodies; page loads, form posts and beacons have headers only. Not captured: WebSocket messages, requests made by service workers, and API hosts outside the enabled domain (e.g. a third-party domain).

## Release (build a shareable zip)
1. Bump `"version"` in `manifest.json`.
2. `./package.sh` → `dist/Watchdog-v<version>.zip` + `.sha256` (excludes `docs/`, `dist/`, dotfiles; checks required files).

## Layout
```
manifest.json
background.js        site registration, manual sessions, previous-page stash, webRequest header buffer, messages
inject.js            MAIN world: rrweb recorder + hooks for fetch / XHR / console / errors / history
content.js           isolated world: starts/stops rrweb, buffers events, stashes on leave
popup.*              Capture UI, settings
viewer.*             Zip viewer (summary, replay, console, network)
lib/capture.js       builds the zip (popup)
lib/crypto.js        optional .wdog encryption (popup + viewer)
lib/har.js           entries → HAR 1.2
lib/redact.js        default-on redaction: headers, bodies, URLs, console text
lib/headers.js       case-insensitive header lookup
lib/keys.js          storage.session key names shared by the worker and capture.js
lib/ui.js            escapeHtml + "Recent captures" list, shared by popup and viewer
lib/domain.js        match patterns and domain grouping (incl. shared hosts like github.io)
lib/history.js       IndexedDB history of recent captures (for the "Recent captures" list)
lib/sites.js         enabled sites + per-site recording opt-in
lib/settings.js      shared settings + defaults
lib/vendor/          fflate 0.8.3, rrweb 2.0.0-alpha.4 record, rrweb-player 1.0.0-alpha.4
THIRD_PARTY_NOTICES.txt  licenses for lib/vendor (MIT / 0BSD) — must ship in every zip
```
