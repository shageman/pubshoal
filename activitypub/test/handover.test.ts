import { afterEach, describe, expect, it } from "vitest";
import { WebmentionsClient } from "../src/handover.ts";
import { installFetchRouter } from "./helpers.ts";

let restore = () => {};
afterEach(() => restore());

describe("WebmentionsClient", () => {
  it("PUTs and DELETEs with the token and an encoded key", async () => {
    const seen: { method: string; path: string; auth: string | null; body: string }[] = [];
    restore = installFetchRouter({
      "webmentions:8081": async (req) => {
        seen.push({ method: req.method, path: new URL(req.url).pathname, auth: req.headers.get("authorization"), body: await req.text() });
        return new Response(null, { status: 204 });
      },
    }).restore;
    const client = new WebmentionsClient("http://webmentions:8081", "tok");
    const i = { type: "like" as const, target: "https://stephanhagemann.com/posts/a", url: null,
      author: { name: "A", url: null, photo: null }, content: null, published: null };
    await client.put("https://r.example/likes/1#x", i);
    await client.delete("https://r.example/likes/1#x");
    expect(seen.map((s) => [s.method, s.path, s.auth])).toEqual([
      ["PUT", "/interactions/https%3A%2F%2Fr.example%2Flikes%2F1%23x", "Bearer tok"],
      ["DELETE", "/interactions/https%3A%2F%2Fr.example%2Flikes%2F1%23x", "Bearer tok"],
    ]);
    expect(JSON.parse(seen[0].body)).toEqual(i);
  });

  it("throws on failure so Fedify retries the activity", async () => {
    restore = installFetchRouter({ "webmentions:8081": async () => new Response("no", { status: 500 }) }).restore;
    await expect(new WebmentionsClient("http://webmentions:8081", "t").delete("k")).rejects.toThrow(/500/);
  });
});
