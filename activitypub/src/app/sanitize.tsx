import sanitizeHtml from "sanitize-html";
import type { Person, TimelineEntry } from "../following/store.ts";

/** Remote posts are strangers' HTML shown on the app's origin: only a few formatting tags and http(s) links survive. */
const TAGS = ["p", "br", "a", "strong", "em", "b", "i", "u", "s", "del", "ul", "ol", "li", "blockquote", "code", "pre", "span"];
const REL = "nofollow noopener noreferrer";

/** The URL when it is http(s), else null. */
export const webUrl = (url: string | null | undefined): string | null => (url && /^https?:\/\//i.test(url) ? url : null);

const escapeHtml = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

/** An entry's content as safe HTML: allowed tags only, `href` only on http(s) links, and every link with `rel` (links never send a referrer). */
export function timelineHtml(entry: Pick<TimelineEntry, "content_html" | "content_text">): string {
  const html = entry.content_html?.trim() ? entry.content_html : escapeHtml(entry.content_text ?? "");
  return sanitizeHtml(html, {
    allowedTags: TAGS,
    // rel is set by the transform below for every link, whatever the source said
    allowedAttributes: { a: ["href", "rel"] },
    allowedSchemes: ["http", "https"],
    allowProtocolRelative: false,
    transformTags: {
      a: (_tag, attribs) => ({ tagName: "a", attribs: { ...(webUrl(attribs.href) ? { href: attribs.href } : {}), rel: REL } }),
    },
  });
}

/** A person's name (linked to their profile when it is an http(s) URL) and, after it, their handle. */
export function personLabel(person: Person | null | undefined) {
  const label = person?.name || person?.handle || "Someone";
  const url = webUrl(person?.url);
  const name = url ? <a href={url} rel={REL}>{label}</a> : <span>{label}</span>;
  const handle = person?.handle || null;
  return handle && handle !== label ? <>{name} <span class="handle">{handle}</span></> : name;
}

const unescapeHtml = (text: string) =>
  text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");

/**
 * A webmention's content as plain text, as the site's old app page showed it (the caller renders it escaped): HTML content has
 * its blocks and line breaks turned into spaces and every tag removed, and over 300 characters is cut at a word; text-only
 * content is kept whole.
 */
export function commentText(content: { html?: string; text?: string } | null | undefined, limit = 300): string {
  if (!content?.html?.trim()) return content?.text ?? "";
  const blocks = content.html.replace(/<br\s*\/?>|<\/(?:p|li|h\d|blockquote|div)>/gi, " ");
  const text = unescapeHtml(sanitizeHtml(blocks, { allowedTags: [], allowedAttributes: {} })).replace(/\s+/g, " ").trim();
  return text.length <= limit ? text : `${text.slice(0, limit).split(" ").slice(0, -1).join(" ")}...`;
}
