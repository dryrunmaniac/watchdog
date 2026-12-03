# Watchdog

**Bug reports with the evidence attached.** Watchdog is a Chrome extension that saves a session replay, the console and every network request into one zip, on your own device, at the click of a button.

![Replay and network side by side in the Watchdog viewer](docs/images/screenshot-1-replay-and-network.png)

When something breaks, "can you reproduce it?" is the slowest part of a bug report. Watchdog keeps the last few minutes of a page in the background (or records one session on demand), so the moment you see the bug you click **Capture bug** and attach the file to your ticket. Whoever opens it can watch what happened, then inspect the exact requests and errors behind it.

- **Local-first.** No server, no account, no analytics. The zip lands in your Downloads folder and nothing is uploaded.
- **Opt-in per site.** Nothing records until you enable a site and turn recording on for it.
- **Secrets redacted by default**, with optional AES-256 encryption for files you share.

## What you get

A capture is a zip with:

| File | Contents |
|---|---|
| `replay.json` | DOM-level session replay ([rrweb](https://github.com/rrweb-io/rrweb)), including pages you navigated through |
| `network.har` | Requests and responses with full headers and bodies. Opens in Chrome DevTools → Network too |
| `console.json` | Console output, uncaught errors, unhandled rejections, SPA navigation |
| `meta.json` | URL, browser, viewport, your bug title and description |
| `summary.md` | Failed requests and errors, ready to paste into a ticket |

The built-in viewer plays the replay with the request list following along, so you can see which call was in flight at any moment.

| | |
|---|---|
| ![A failed request and its response](docs/images/screenshot-2-failed-request.png) | ![Auth headers and cookies redacted](docs/images/screenshot-3-redacted-headers.png) |
| ![Console with errors and stack traces](docs/images/screenshot-4-console.png) | ![The popup and its privacy settings](docs/images/screenshot-5-popup-and-privacy.png) |

*The screenshots use a fictional demo shop and synthetic data.*

## Install

Watchdog has no build step. You load the folder as is.

1. Clone or download this repository.
2. Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and pick this folder.
3. Open the site you want to capture, click the Watchdog icon, then **Enable on this site** and **Allow**. This only grants access to the domain.
4. Click **Turn on recording**, then reload the tab. The badge shows `REC`.

Requires Chrome 120 or newer. The full walkthrough (manual start/stop recording, settings, encryption) is in the **[user guide](docs/USER-GUIDE.md)**.

## Privacy and security

Watchdog asks for no host access up front. You grant it one domain at a time, and enabling a site is separate from turning recording on.

By default these are redacted before the zip is written:

- **Headers:** `Authorization`, cookies, tokens, API keys, CSRF headers and similar.
- **Bodies:** password, token, secret, card and similar fields in JSON, form and multipart bodies. The body is inspected, not just its `Content-Type`.
- **URLs:** secrets in query strings and fragments, and `user:password@`.
- **Console:** URLs, bearer tokens, JWTs and JSON secrets inside log text.
- **Replay:** typed input is masked, and password fields always are. An optional setting masks all on-screen text.

Redaction is best-effort, not a guarantee, so look over a capture before you share it. Setting a secret key encrypts downloaded captures with AES-256-GCM (key derived with PBKDF2-SHA256, 600,000 rounds). The viewer treats every capture as untrusted input: values are HTML-escaped, the replay runs in a sandboxed iframe, and oversized or malformed files are refused.

Details and limits are in the [user guide](docs/USER-GUIDE.md#data-handling) and the [privacy policy](PRIVACY.md).

## How it works

```
page (MAIN world)          extension                       output
inject.js  ──events──▶  content.js ──▶ background.js ──▶ lib/capture.js ──▶ zip
 rrweb, fetch/XHR,       rolling        site registration,   redact, encrypt,
 console hooks           buffer         previous-page stash, download
                                        webRequest headers
```

- `inject.js` runs in the page's own context, where it can observe the page's `fetch`, XHR, console and DOM APIs, and runs the rrweb recorder.
- `content.js` runs in the extension's isolated context, validates what the page sends and keeps a rolling buffer for the current page.
- `background.js` registers the recorder for enabled sites, keeps the pages you navigated away from, and records full request headers with `webRequest`.
- `lib/capture.js` merges all of it, redacts, optionally encrypts, and writes the zip.

## Project layout

```
manifest.json
background.js        site registration, manual sessions, previous-page stash, header buffer
inject.js            page world: rrweb recorder + fetch/XHR/console hooks
content.js           isolated world: buffers events, stashes on leave
popup.*              capture UI and settings
viewer.*             zip viewer (replay, network, console, summary)
lib/                 capture, redaction, encryption, HAR, history, settings
lib/vendor/          fflate, rrweb record, rrweb-player (see THIRD_PARTY_NOTICES.txt)
docs/                user guide, images
package.sh           builds dist/Watchdog-v<version>.zip
```

## Development

There is nothing to install or build. Edit the files, then press the reload button for Watchdog on `chrome://extensions` (and reload any tab you are testing on, so it picks up the new scripts).

To build a shareable zip, bump `"version"` in `manifest.json` and run:

```sh
./package.sh
```

It writes `dist/Watchdog-v<version>.zip` with a SHA-256 checksum and verifies that the required files are present.

## Limits

- The replay is a DOM recording. Text on screen is only masked if you turn that setting on.
- Only `fetch` and XHR calls have bodies. Page loads, form posts and beacons have headers only. WebSocket messages and service-worker requests are not captured.
- Up to 1–10 minutes are kept (default 5), 500 requests and 1,000 console entries per page, with bodies capped at 200 KB.
- Chrome only.

## Third-party software

Watchdog bundles [fflate](https://github.com/101arrowz/fflate), [rrweb](https://github.com/rrweb-io/rrweb) and rrweb-player, all MIT-licensed. Their licenses are in [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt).
