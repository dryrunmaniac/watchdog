/**
 * Internal network entries → HAR 1.2. Extra Watchdog fields use the
 * HAR-sanctioned "_" prefix so DevTools import still works.
 */

import { headerValue } from "./headers.js";

const toNameValue = (obj) =>
  Object.entries(obj || {}).map(([name, value]) => ({ name, value: String(value) }));

function queryString(url) {
  try {
    return [...new URL(url).searchParams].map(([name, value]) => ({ name, value }));
  } catch {
    return [];
  }
}

function entryToHar(e) {
  const httpVersion = e.protocol ? e.protocol.toUpperCase() : "HTTP/1.1";
  const request = {
    method: e.method || "GET",
    url: e.url,
    httpVersion,
    headers: toNameValue(e.requestHeaders),
    queryString: queryString(e.url),
    cookies: [],
    headersSize: -1,
    bodySize: e.requestBody ? e.requestBody.length : 0,
  };
  if (e.requestBody != null) {
    request.postData = {
      mimeType: headerValue(e.requestHeaders, "content-type"),
      text: e.requestBody,
    };
  }
  const content = { size: e.responseBody ? e.responseBody.length : 0, mimeType: e.mimeType || "" };
  if (e.responseBody != null) content.text = e.responseBody;

  return {
    pageref: "page_1",
    startedDateTime: new Date(e.startedAt).toISOString(),
    time: e.duration ?? 0,
    request,
    response: {
      status: e.status ?? 0,
      statusText: e.statusText || "",
      httpVersion,
      headers: toNameValue(e.responseHeaders),
      cookies: [],
      content,
      redirectURL: headerValue(e.responseHeaders, "location"),
      headersSize: -1,
      bodySize: e.encodedSize ?? -1,
      _error: e.error || undefined,
    },
    cache: {},
    timings: { blocked: -1, dns: -1, connect: -1, ssl: -1, send: 0, wait: e.duration ?? 0, receive: 0 },
    serverIPAddress: e.remoteAddress,
    _source: e.source,
    _resourceType: e.resourceType,
    _initiator: e.initiator || undefined,
    _error: e.error || undefined,
    _truncated: e.truncated || undefined,
  };
}

/** Perf-API resource entries (timing only) for anything the hooks didn't see. */
function resourceToEntry(r) {
  return {
    source: "perf",
    startedAt: r.startedAt,
    duration: r.duration,
    method: "GET",
    url: r.url,
    status: r.status,
    resourceType: r.initiatorType,
    encodedSize: r.transferSize,
  };
}

export function toHar({ entries, resources = [], page, version }) {
  const seen = new Set(entries.map((e) => e.url));
  const extra = resources.filter((r) => !seen.has(r.url)).map(resourceToEntry);
  const all = [...entries, ...extra].sort((a, b) => a.startedAt - b.startedAt);
  const first = all[0]?.startedAt ?? Date.now();
  return {
    log: {
      version: "1.2",
      creator: { name: "Watchdog", version },
      pages: [
        {
          startedDateTime: new Date(first).toISOString(),
          id: "page_1",
          title: page?.url || "",
          pageTimings: {},
        },
      ],
      entries: all.map(entryToHar),
    },
  };
}
