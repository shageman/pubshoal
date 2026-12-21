import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loginBluesky } from "../../src/bluesky/client.ts";

describe("loginBluesky", () => {
  let server: Server;
  let base = "";
  const seen: { path: string; body: unknown }[] = [];

  beforeAll(async () => {
    server = createServer(async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const path = new URL(req.url!, "http://x").pathname;
      seen.push({ path, body: raw ? JSON.parse(raw) : null });
      const json = (status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
      if (path === "/xrpc/com.atproto.server.createSession") return json(200, { did: "did:plc:me", handle: "me.test", accessJwt: "a", refreshJwt: "r", active: true });
      if (path === "/xrpc/com.atproto.repo.putRecord") return json(200, { uri: "at://did:plc:me/app.bsky.feed.post/3k", cid: "bafyreib2rxk3rybk3aobmv5cjuql3bm2twh4jo5uxgf5kpqcsgz7soitae" });
      if (path === "/xrpc/com.atproto.identity.resolveHandle") return json(400, { error: "InvalidRequest", message: "Unable to resolve handle" });
      json(404, { error: "MethodNotImplemented" });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it("logs in, writes to its own repo and maps an unknown handle to null", async () => {
    const client = await loginBluesky(base, "me.test", "app-pass");
    expect(client.did).toBe("did:plc:me");
    expect(await client.putRecord("app.bsky.feed.post", "3k", { text: "hi" })).toEqual({ uri: "at://did:plc:me/app.bsky.feed.post/3k", cid: "bafyreib2rxk3rybk3aobmv5cjuql3bm2twh4jo5uxgf5kpqcsgz7soitae" });
    expect(seen.find((s) => s.path.endsWith("putRecord"))?.body).toMatchObject({ repo: "did:plc:me", collection: "app.bsky.feed.post", rkey: "3k", record: { text: "hi" } });
    expect(await client.resolveHandle("nobody.test")).toBeNull();
  });
});
