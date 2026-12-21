import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { kindFor, parsePosts, parseProfile, parseUpcoming, postHash, loadJson } from "../src/site.ts";
import { sitePost } from "./helpers.ts";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("site data", () => {
  it("parses posts and fills optional fields", () => {
    const posts = parsePosts([{ slug: "a", url: "https://stephanhagemann.com/posts/a", html: "<p>x</p>", published: "2026-01-01T00:00:00Z",
      tags: [{ name: "ai", url: "https://stephanhagemann.com/tags/ai" }, { bad: 1 }], images: [{ url: "https://x/a.png" }] }]);
    expect(posts).toEqual([{ slug: "a", url: "https://stephanhagemann.com/posts/a", type: "post", title: null, summary: null,
      html: "<p>x</p>", images: [{ url: "https://x/a.png", alt: null }], tags: [{ name: "ai", url: "https://stephanhagemann.com/tags/ai" }],
      published: "2026-01-01T00:00:00Z", in_reply_to: null }]);
  });

  it("rejects anything that is not a list of well-formed posts", () => {
    expect(parsePosts(null)).toBeNull();
    expect(parsePosts({ posts: [] })).toBeNull();
    expect(parsePosts([{ slug: "a" }])).toBeNull();
    expect(parsePosts([])).toEqual([]);
  });

  it("parses the profile", () => {
    expect(parseProfile({ name: "S", bio: "B", photo: "https://x/p.jpg", banner: null, url: "https://stephanhagemann.com/", links: [] }))
      .toEqual({ name: "S", bio: "B", photo: "https://x/p.jpg", banner: null, url: "https://stephanhagemann.com/", links: [] });
    expect(parseProfile({ bio: "no name" })).toBeNull();
  });

  it("maps article to Article and everything else to Note", () => {
    expect(["article", "post", "reply", "photos", "note"].map(kindFor)).toEqual(["article", "note", "note", "note", "note"]);
  });

  it("hashes content but not the publish date", () => {
    const a = sitePost();
    expect(postHash({ ...a, published: "2030-01-01T00:00:00Z" })).toBe(postHash(a));
    expect(postHash({ ...a, html: "<p>edited</p>" })).not.toBe(postHash(a));
  });
});

describe("loadJson", () => {
  it("reads a file path from disk without a request, and returns null when it is missing or broken", async () => {
    const dir = mkdtempSync(join(tmpdir(), "site-"));
    writeFileSync(join(dir, "ok.json"), '[{"a":1}]');
    writeFileSync(join(dir, "bad.json"), "{nope");
    const original = globalThis.fetch;
    let requests = 0;
    globalThis.fetch = (async () => { requests++; return new Response("{}"); }) as typeof fetch;
    try {
      expect(await loadJson(join(dir, "ok.json"), "tok")).toEqual([{ a: 1 }]);
      expect(await loadJson(join(dir, "bad.json"), null)).toBeNull();
      expect(await loadJson(join(dir, "missing.json"), null)).toBeNull();
      expect(requests).toBe(0);
    } finally {
      globalThis.fetch = original;
    }
  });

  describe("against a server", () => {
    let server: Server;
    let base: string;
    const seen: (string | undefined)[] = [];
    beforeAll(async () => {
      server = createServer((req, res) => {
        seen.push(req.headers.authorization);
        if (req.url === "/posts.json") {
          if (req.headers.authorization !== "Bearer s3cret") { res.statusCode = 401; return res.end(); }
          return res.end('{"b":2}');
        }
        if (req.url === "/moved.json") { res.statusCode = 302; res.setHeader("location", "/stolen.json"); return res.end(); }
        if (req.url === "/stolen.json") return res.end("[]");
        if (req.url === "/slow.json") return; // never answers
        if (req.url === "/big.json") return res.end("[" + "1,".repeat(100) + "1]");
        res.statusCode = 404; res.end();
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    afterAll(() => { server.closeAllConnections(); server.close(); });

    it("sends the bearer token and parses the body", async () => {
      expect(await loadJson(`${base}/posts.json`, "s3cret")).toEqual({ b: 2 });
      expect(seen.at(-1)).toBe("Bearer s3cret");
    });
    it("returns null on 401 and 404", async () => {
      expect(await loadJson(`${base}/posts.json`, "wrong")).toBeNull();
      expect(await loadJson(`${base}/posts.json`, null)).toBeNull();
      expect(await loadJson(`${base}/missing.json`, "s3cret")).toBeNull();
    });
    it("does not follow redirects", async () => {
      const before = seen.length;
      expect(await loadJson(`${base}/moved.json`, "s3cret")).toBeNull();
      expect(seen.length - before).toBe(1);
    });
    it("returns null on a timeout", async () => {
      expect(await loadJson(`${base}/slow.json`, "s3cret", { timeoutMs: 100 })).toBeNull();
    });
    it("returns null for an oversized body", async () => {
      expect(await loadJson(`${base}/big.json`, "s3cret", { maxBytes: 50 })).toBeNull();
      expect(await loadJson(`${base}/big.json`, "s3cret")).toHaveLength(101);
    });
  });

  it("parses upcoming posts and rejects anything else", () => {
    const item = { slug: "s", title: "T", scheduled: "2026-12-10T10:00:00Z", preview_url: "https://x.example/app/posts/s", url: "https://x.example/posts/s" };
    expect(parseUpcoming([item])).toEqual([{ slug: "s", title: "T", scheduled: item.scheduled, previewUrl: item.preview_url, url: item.url, inReplyTo: null }]);
    expect(parseUpcoming([{ ...item, in_reply_to: "https://x.example/p" }])![0].inReplyTo).toBe("https://x.example/p");
    expect(parseUpcoming([])).toEqual([]);
    expect(parseUpcoming({})).toBeNull();
    expect(parseUpcoming([{ slug: "s" }])).toBeNull();
  });
});
