# Privacy Policy — Watchdog

Last updated: 2026-12-03

## Summary

Watchdog is a local-first bug capture tool. It does not have a server, does not create an account for you, and does not transmit anything it records to the developer or any third party. Everything Watchdog captures is written to a zip file in your own Downloads folder, under your control.

## What Watchdog accesses, and why

Watchdog requests no host permissions by default. When you click **Enable on this site**, Chrome asks you to grant access to that one domain — but enabling a site on its own does not start anything in the background.

Background recording (the rrweb replay, the console/network hooks, and full-header capture via `webRequest`) is a **separate, opt-in switch**, off by default for every site. Only once you explicitly turn recording on for a domain does Watchdog:

- Read page content, console output, and network requests/responses on that domain, in order to build the capture you asked for (`scripting`, `activeTab`, `webRequest`).
- Save the resulting zip to your Downloads folder (`downloads`).
- Copy a short text summary to your clipboard so you can paste it into a bug tracker (`clipboardWrite`).
- Store your settings, the list of enabled/recording sites, and recent captures locally in the browser (`storage`, and the browser's own IndexedDB — see "Data retention" below).

None of this data leaves your device. Watchdog has no backend and makes no network requests of its own.

## What's inside a capture

If you set a secret key (Settings → Encryption), the file is encrypted on your device before it is downloaded; the key is stored in this extension's local storage and never sent anywhere. A capture zip contains a DOM-level session replay, console logs, and a HAR file of network activity for the time window you configured (default 5 minutes). By default, Watchdog redacts auth/session headers (`Authorization`, `Cookie`, `Set-Cookie`, tokens, etc.), sensitive body fields (`password`, `token`, `otp`, card/account numbers, etc.), secrets in URLs (query strings, fragments, `user:password@`) and in console output before writing the zip. The session replay is **not** redacted after the fact: typed input and password fields are masked while recording, and text on screen is masked only if you turn on "Mask all text in replay". See the README's "Data handling" section for exactly what is and isn't covered. Redaction can be turned off in Settings; doing so means the zip can contain live credentials and session cookies, and you are responsible for handling it accordingly (private channels only, delete when done).

## Data retention

Watchdog keeps two things locally, both only in the browser's own storage on your device:

- A short rolling buffer of recent network/console activity for recording-enabled tabs, held in memory and session storage, cleared when the tab closes.
- A copy of your last 20 captures (the same file that was downloaded — replay, console, network), kept in this extension's own IndexedDB so the "Recent captures" list in the popup and viewer can reopen them without you having to find the file in Downloads. If you have set an encryption key, this copy is encrypted too (and its title and site name are not stored in the clear); otherwise it is a normal zip. Older captures are dropped automatically once you pass 20. You can clear this at any time via `chrome://settings/content/all` → this extension → Clear data, or by removing the extension.

Nothing in either store is ever transmitted anywhere — it's the same browser-local storage every extension uses for its own settings.

## Changes to this policy

If Watchdog's data handling changes in a future version, this file will be updated and the change will be called out in the release notes before the new version is published.

## Contact

[Add a contact email or issue-tracker link here before publishing.]
