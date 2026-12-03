/** Small pieces shared by the popup and the viewer. */

import { listCaptures } from "./history.js";

/** Escapes text for use in HTML, including inside quoted attributes. Captured data is untrusted: always run it through this. */
export function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Fills the "Recent captures" list (each item is a link with data-open="<history id>"; the caller
 * handles clicks) and hides the section when there is nothing to show.
 *   formatWhen: ms timestamp → text, differs per page ("2h ago" in the popup, full date in the viewer)
 */
export async function renderRecentCaptures({ section, list, limit, formatWhen, metaClass = "" }) {
  const captures = await listCaptures(limit).catch(() => []);
  section.hidden = !captures.length;
  if (!captures.length) return;
  list.innerHTML = captures
    .map((c) => {
      const label = c.bugName || c.host || c.filename;
      const kb = Math.round(c.sizeBytes / 1024);
      return (
        `<li><a href="#" data-open="${escapeHtml(c.id)}" title="${escapeHtml(c.filename)}">${escapeHtml(label)}</a>` +
        `<span class="${metaClass}">${escapeHtml(formatWhen(c.capturedAt))} · ${kb} KB</span></li>`
      );
    })
    .join("");
}
