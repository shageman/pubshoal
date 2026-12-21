import { describe, expect, it } from "vitest";
import { personLabel, timelineHtml, webUrl } from "../../src/app/sanitize.tsx";
import type { TimelineEntry } from "../../src/following/store.ts";

const entry = (over: Partial<TimelineEntry>): TimelineEntry => ({
  id: "e", network: "fediverse", kind: "post", handle: "@a@x.example", url: "https://x.example/e",
  author: { name: "A", handle: null, url: null, photo: null }, booster: null, boost_of: null, in_reply_to: null,
  in_reply_to_author: null, content_html: null, content_text: null, content_warning: null, sensitive: false, images: [],
  published: "2026-10-09T10:00:00Z", received_at: "2026-10-09T10:00:00Z", ...over,
});
const html = (content_html: string | null, content_text: string | null = null) => timelineHtml(entry({ content_html, content_text }));

describe("timelineHtml", () => {
  it("keeps the allowed formatting tags", () => {
    const input = "<p>a<br>b <strong>s</strong><em>e</em><b>b</b><i>i</i><u>u</u><s>s</s><del>d</del><span>sp</span></p><ul><li>x</li></ul><ol><li>y</li></ol><blockquote>q</blockquote><pre><code>c</code></pre>";
    const out = html(input);
    for (const tag of ["p", "strong", "em", "b", "i", "u", "s", "del", "span", "ul", "ol", "li", "blockquote", "pre", "code"]) {
      expect(out).toContain(`<${tag}>`);
    }
    expect(out).toContain("<br />");
  });

  it("gives every link rel and keeps only http(s) hrefs", () => {
    const out = html('<a href="https://ok.example/x">ok</a> <a href="http://ok.example">plain</a> <a href="javascript:alert(1)">js</a> <a href="JaVaScRiPt:alert(1)">js2</a> <a href="data:text/html,<script>1</script>">data</a> <a href="mailto:a@b.example">mail</a> <a href="//evil.example">proto</a> <a href="/relative">rel</a> <a href="http:evil">odd</a>');
    expect(out).toContain('href="https://ok.example/x"');
    expect(out).toContain('href="http://ok.example"');
    for (const bad of ["javascript", "JaVaScRiPt", "data:", "mailto", "//evil", "/relative", "http:evil"]) expect(out).not.toContain(`href="${bad}`);
    expect(out.match(/<a /g)).toHaveLength(9);
    expect(out.match(/rel="nofollow noopener noreferrer"/g)).toHaveLength(9);
  });

  it("drops scripts, handlers, styles, iframes and other attributes", () => {
    const out = html('<p onclick="x()" style="color:red" class="c" id="i">hi</p><script>alert(1)</script><img src=x onerror=alert(1)><iframe src="https://evil.example"></iframe><a href="https://ok.example" onmouseover="x()" target="_blank" style="x">l</a><style>p{}</style><svg onload=alert(1)></svg><object data="x"></object><form action="/x"><input></form>');
    expect(out).not.toMatch(/<script|<img|<iframe|<style|<svg|<object|<form|<input/i);
    expect(out).not.toMatch(/onclick|onerror|onmouseover|onload|style=|class=|id=|target=|alert/i);
    expect(out).toContain("hi");
    expect(out).toMatch(/<a href="https:\/\/ok.example" rel="nofollow noopener noreferrer">l<\/a>/);
  });

  it("escapes text-only entries", () => {
    const out = html(null, '<script>alert("x")</script> & <b>bold</b>');
    expect(out).not.toContain("<script");
    expect(out).not.toContain("<b>");
    expect(out).toContain("&lt;script&gt;");
    expect(out).toContain("&amp;");
    expect(html("", "plain")).toBe("plain");
    expect(timelineHtml(entry({}))).toBe("");
  });
});

describe("webUrl", () => {
  it("accepts http and https only", () => {
    expect(webUrl("https://a.example")).toBe("https://a.example");
    expect(webUrl("HTTP://a.example")).toBe("HTTP://a.example");
    for (const bad of ["javascript:alert(1)", "data:text/html,x", "//a.example", "ftp://a.example", "", null, undefined, " https://a.example"]) {
      expect(webUrl(bad)).toBeNull();
    }
  });
});

describe("personLabel", () => {
  const render = (p: Parameters<typeof personLabel>[0]) => String(personLabel(p));
  it("links a name to the profile and shows the handle after it", () => {
    expect(render({ name: "Ann", handle: "@ann@x.example", url: "https://x.example/@ann", photo: null }))
      .toBe('<a href="https://x.example/@ann" rel="nofollow noopener noreferrer">Ann</a> <span class="handle">@ann@x.example</span>');
  });
  it("falls back to the handle, then to Someone, without repeating the handle", () => {
    expect(render({ name: null, handle: "ann.bsky.social", url: null, photo: null })).toBe("<span>ann.bsky.social</span>");
    expect(render(null)).toBe("<span>Someone</span>");
    expect(render({ name: "", handle: "", url: null, photo: null })).toBe("<span>Someone</span>");
  });
  it("escapes the name and drops a non-http profile url", () => {
    const out = render({ name: '<img src=x onerror=alert(1)>', handle: null, url: "javascript:alert(1)", photo: null });
    expect(out).not.toContain("<img");
    expect(out).not.toContain("javascript");
    expect(out).toContain("&lt;img");
  });
});
