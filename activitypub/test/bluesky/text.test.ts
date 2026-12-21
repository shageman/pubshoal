import { describe, expect, it } from "vitest";
import {
  composePostText, ELLIPSIS, graphemeLength, htmlToDraft, richTextToHtml, toRichText, toTag, truncate, withTags,
} from "../../src/bluesky/text.ts";
import { sitePost } from "../helpers.ts";

const link = (uri: string) => ({ $type: "app.bsky.richtext.facet#link" as const, uri });

describe("htmlToDraft", () => {
  it("turns paragraphs, breaks, lists and entities into plain text", () => {
    const d = htmlToDraft("<p>One &amp; it&rsquo;s\n  <b>bold</b></p>\n\n<p>Two<br>three</p><ul><li>a</li><li>b</li></ul><p>end</p>");
    expect(d.text).toBe("One & it’s bold\n\nTwo\nthree\n\n• a\n• b\n\nend");
    expect(d.spans).toEqual([]);
  });

  it("keeps http(s) links as spans over their text and drops other links", () => {
    const d = htmlToDraft('<p>See <a href="https://ex.com/a?b=1&amp;c=2">this <i>page</i></a> and <a href="mailto:x@y">mail</a>.</p>');
    expect(d.text).toBe("See this page and mail.");
    expect(d.spans).toEqual([{ start: 4, end: 13, feature: link("https://ex.com/a?b=1&c=2") }]);
  });
});

describe("tags and truncation", () => {
  it("formats tags like Bridgy Fed and appends them with tag facets", () => {
    expect(toTag("kent beck")).toBe("kent-beck");
    const d = withTags({ text: "Hi", spans: [] }, ["ai", "kent-beck"]);
    expect(d.text).toBe("Hi\n\n#ai #kent-beck");
    expect(d.spans.map((s) => d.text.slice(s.start, s.end))).toEqual(["#ai", "#kent-beck"]);
  });

  it("cuts at a word boundary within the grapheme budget and drops spans that cross the cut", () => {
    const words = "word ".repeat(80).trim(); // 399 chars
    const d = truncate({ text: words, spans: [{ start: 0, end: 4, feature: link("https://a") }, { start: 390, end: 399, feature: link("https://b") }] }, 300, ELLIPSIS);
    expect(graphemeLength(d.text)).toBeLessThanOrEqual(300);
    expect(d.text.endsWith("word […]")).toBe(true);
    expect(d.spans).toHaveLength(1);
  });

  it("can make the ellipsis a link to the page", () => {
    const d = truncate({ text: "x ".repeat(200), spans: [] }, 300, ELLIPSIS, "https://site/p");
    const s = d.spans[0];
    expect(d.text.slice(s.start, s.end)).toBe("[…]");
    expect(s.feature).toEqual(link("https://site/p"));
  });

  it("counts graphemes, not code units", () => {
    expect(graphemeLength("👍🏽é")).toBe(2);
  });
});

describe("toRichText", () => {
  it("converts span indices to UTF-8 byte offsets", () => {
    const d = htmlToDraft('<p>It’s 👍🏽 — <a href="https://ex.com">link</a></p>');
    const { text, facets } = toRichText(d);
    const bytes = Buffer.from(text, "utf8");
    const { byteStart, byteEnd } = facets[0].index;
    expect(bytes.subarray(byteStart, byteEnd).toString("utf8")).toBe("link");
  });
});

describe("composePostText", () => {
  it("keeps a short post whole with its tags in the text", () => {
    const c = composePostText(sitePost({ html: "<p>Short</p>", tags: [{ name: "ai", url: "https://x/tags/ai" }] }), { linkEllipsis: false });
    expect(c).toMatchObject({ text: "Short\n\n#ai", truncated: false, hiddenTags: [] });
    expect(c.facets[0].features[0]).toEqual({ $type: "app.bsky.richtext.facet#tag", tag: "ai" });
  });

  it("moves tags to hidden tags when only the tags would not fit", () => {
    const html = `<p>${"a".repeat(295)}</p>`;
    const c = composePostText(sitePost({ html, tags: [{ name: "coding agents", url: "https://x" }] }), { linkEllipsis: false });
    expect(c).toMatchObject({ text: "a".repeat(295), truncated: false, hiddenTags: ["coding-agents"] });
  });

  it("truncates a long post with the Bridgy Fed suffix and hides its tags", () => {
    const c = composePostText(sitePost({ html: `<p>${"word ".repeat(100)}</p>`, tags: [{ name: "ai", url: "https://x" }] }), { linkEllipsis: false });
    expect(c.truncated).toBe(true);
    expect(c.text.endsWith(" […]")).toBe(true);
    expect(c.hiddenTags).toEqual(["ai"]);
  });
});

describe("richTextToHtml", () => {
  it("renders links, mentions and tags from byte-indexed facets and escapes the rest", () => {
    const text = "héllo @bob.test <b> #tag https://x.com";
    const at = (s: string) => {
      const i = Buffer.from(text).indexOf(s);
      return { byteStart: i, byteEnd: i + Buffer.byteLength(s) };
    };
    const html = richTextToHtml(text + "\nnext", [
      { index: at("@bob.test"), features: [{ $type: "app.bsky.richtext.facet#mention", did: "did:plc:bob" }] },
      { index: at("#tag"), features: [{ $type: "app.bsky.richtext.facet#tag", tag: "tag" }] },
      { index: at("https://x.com"), features: [{ $type: "app.bsky.richtext.facet#link", uri: "https://x.com" }] },
      { index: { byteStart: 999, byteEnd: 1000 }, features: [] },
      "garbage",
    ]);
    expect(html).toBe(
      '<p>héllo <a href="https://bsky.app/profile/did:plc:bob">@bob.test</a> &lt;b&gt; ' +
      '<a href="https://bsky.app/hashtag/tag">#tag</a> <a href="https://x.com">https://x.com</a><br>next</p>',
    );
  });
});
