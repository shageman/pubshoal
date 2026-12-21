import { decodeHTML } from "entities";
import type { SitePost } from "../site.ts";

export const MAX_GRAPHEMES = 300;
/** Bridgy Fed's truncation marker. */
export const ELLIPSIS = " […]";

export type Feature =
  | { $type: "app.bsky.richtext.facet#link"; uri: string }
  | { $type: "app.bsky.richtext.facet#tag"; tag: string }
  | { $type: "app.bsky.richtext.facet#mention"; did: string };

export interface Facet {
  $type: "app.bsky.richtext.facet";
  index: { byteStart: number; byteEnd: number };
  features: Feature[];
}

/** Text with spans in UTF-16 indices, the form we edit; facets need UTF-8 byte offsets (toRichText). */
export interface Draft {
  text: string;
  spans: { start: number; end: number; feature: Feature }[];
}

const segmenter = new Intl.Segmenter("en", { granularity: "grapheme" });
export const graphemes = (s: string): string[] => Array.from(segmenter.segment(s), (g) => g.segment);
export const graphemeLength = (s: string): number => graphemes(s).length;

const linkFeature = (uri: string): Feature => ({ $type: "app.bsky.richtext.facet#link", uri });
const BLOCKS = new Set(["p", "div", "blockquote", "pre", "ul", "ol", "h1", "h2", "h3", "h4", "h5", "h6", "figure", "table", "hr"]);

export function htmlToDraft(html: string): Draft {
  let text = "";
  const spans: Draft["spans"] = [];
  const anchors: { start: number; href: string | null }[] = [];
  const clamp = () => {
    for (const s of spans) { s.start = Math.min(s.start, text.length); s.end = Math.min(s.end, text.length); }
    for (const a of anchors) a.start = Math.min(a.start, text.length);
  };
  const trimSpaces = () => { text = text.replace(/[ \t]+$/, ""); clamp(); };
  const breakLines = (n: number) => {
    trimSpaces();
    if (!text) return;
    const have = text.length - text.replace(/\n+$/, "").length;
    if (have < n) text += "\n".repeat(n - have);
  };

  for (const m of html.matchAll(/<(\/?)([a-zA-Z][a-zA-Z0-9]*)([^>]*)>|<!--[\s\S]*?-->|([^<]+)/g)) {
    if (m[4] !== undefined) {
      let chunk = decodeHTML(m[4]).replace(/\s+/g, " ");
      if (!text || /\s$/.test(text)) chunk = chunk.replace(/^ /, "");
      text += chunk;
      continue;
    }
    if (!m[2]) continue; // a comment
    const tag = m[2].toLowerCase();
    const closing = m[1] === "/";
    if (tag === "br") {
      trimSpaces();
      text += "\n";
    } else if (tag === "li" && !closing) {
      breakLines(1);
      text += "• ";
    } else if (BLOCKS.has(tag)) {
      breakLines(2);
    } else if (tag === "a" && !closing) {
      const href = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(m[3]);
      anchors.push({ start: text.length, href: href ? decodeHTML(href[1] ?? href[2]) : null });
    } else if (tag === "a") {
      const a = anchors.pop();
      if (a?.href && /^https?:\/\//i.test(a.href)) spans.push({ start: a.start, end: text.length, feature: linkFeature(a.href) });
    }
  }
  trimSpaces();
  text = text.replace(/\s+$/, "");
  clamp();
  return { text, spans: spans.filter((s) => s.start < s.end) };
}

/** Bridgy Fed's hashtag form: "kent beck" → "kent-beck". */
export const toTag = (name: string): string => name.trim().replace(/\s+/g, "-");

export function withTags(draft: Draft, tags: string[]): Draft {
  if (!tags.length) return draft;
  let text = draft.text ? `${draft.text}\n\n` : "";
  const spans = [...draft.spans];
  tags.forEach((tag, i) => {
    if (i) text += " ";
    spans.push({ start: text.length, end: text.length + tag.length + 1, feature: { $type: "app.bsky.richtext.facet#tag", tag } });
    text += `#${tag}`;
  });
  return { text, spans };
}

/** Cut to `max` graphemes including the suffix, at a word boundary when one is in the second half. */
export function truncate(draft: Draft, max: number, suffix: string, suffixLink: string | null = null): Draft {
  let cut = graphemes(draft.text).slice(0, max - graphemeLength(suffix)).join("");
  const space = cut.search(/\s\S*$/);
  if (space > cut.length / 2) cut = cut.slice(0, space);
  cut = cut.replace(/\s+$/, "");
  const spans = draft.spans.filter((s) => s.end <= cut.length);
  if (suffixLink) {
    const lead = suffix.length - suffix.trimStart().length;
    spans.push({ start: cut.length + lead, end: cut.length + suffix.length, feature: linkFeature(suffixLink) });
  }
  return { text: cut + suffix, spans };
}

export function toRichText(draft: Draft): { text: string; facets: Facet[] } {
  const bytes = (i: number) => Buffer.byteLength(draft.text.slice(0, i), "utf8");
  return {
    text: draft.text,
    facets: [...draft.spans].sort((a, b) => a.start - b.start).map((s) => ({
      $type: "app.bsky.richtext.facet" as const,
      index: { byteStart: bytes(s.start), byteEnd: bytes(s.end) },
      features: [s.feature],
    })),
  };
}

export interface ComposedText { text: string; facets: Facet[]; hiddenTags: string[]; truncated: boolean }

/** A post's Bluesky text the way Bridgy Fed wrote it: whole with #tags if it fits, else cut with " […]". */
export function composePostText(post: SitePost, opts: { linkEllipsis: boolean }): ComposedText {
  const body = htmlToDraft(post.html);
  const tags = post.tags.map((t) => toTag(t.name));
  const full = withTags(body, tags);
  if (graphemeLength(full.text) <= MAX_GRAPHEMES) return { ...toRichText(full), hiddenTags: [], truncated: false };
  if (graphemeLength(body.text) <= MAX_GRAPHEMES) return { ...toRichText(body), hiddenTags: tags, truncated: false };
  const cut = truncate(body, MAX_GRAPHEMES, ELLIPSIS, opts.linkEllipsis ? post.url : null);
  return { ...toRichText(cut), hiddenTags: tags, truncated: true };
}

const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function hrefFor(feature: unknown): string | null {
  const f = feature as { $type?: unknown; uri?: unknown; did?: unknown; tag?: unknown } | null;
  if (!f || typeof f !== "object") return null;
  if (f.$type === "app.bsky.richtext.facet#link" && typeof f.uri === "string" && /^https?:\/\//i.test(f.uri)) return f.uri;
  if (f.$type === "app.bsky.richtext.facet#mention" && typeof f.did === "string") return `https://bsky.app/profile/${f.did}`;
  if (f.$type === "app.bsky.richtext.facet#tag" && typeof f.tag === "string") return `https://bsky.app/hashtag/${encodeURIComponent(f.tag)}`;
  return null;
}

/** A Bluesky post's text as HTML for the webmentions store; facets index UTF-8 bytes and may be malformed. */
export function richTextToHtml(text: string, facets: unknown): string {
  const buf = Buffer.from(text, "utf8");
  const list = (Array.isArray(facets) ? facets : [])
    .map((f) => {
      const index = (f as { index?: { byteStart?: unknown; byteEnd?: unknown } } | null)?.index;
      const features = (f as { features?: unknown } | null)?.features;
      return {
        start: Number.isInteger(index?.byteStart) ? (index!.byteStart as number) : -1,
        end: Number.isInteger(index?.byteEnd) ? (index!.byteEnd as number) : -1,
        href: Array.isArray(features) ? hrefFor(features[0]) : null,
      };
    })
    .filter((f) => f.href && f.start >= 0 && f.start < f.end && f.end <= buf.length)
    .sort((a, b) => a.start - b.start);
  let out = "";
  let pos = 0;
  for (const f of list) {
    if (f.start < pos) continue; // overlapping facet
    out += escapeHtml(buf.subarray(pos, f.start).toString("utf8"));
    out += `<a href="${escapeHtml(f.href!)}">${escapeHtml(buf.subarray(f.start, f.end).toString("utf8"))}</a>`;
    pos = f.end;
  }
  out += escapeHtml(buf.subarray(pos).toString("utf8"));
  return `<p>${out.replace(/\n/g, "<br>")}</p>`;
}
