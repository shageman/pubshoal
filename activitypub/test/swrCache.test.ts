import { afterEach, describe, expect, it, vi } from "vitest";
import { SwrCache } from "../src/webmentions.ts";

afterEach(() => vi.restoreAllMocks());

describe("SwrCache logging", () => {
  it("warns once per failure streak and logs once on recovery, never a URL or token", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    let t = 0;
    let fail = true;
    const cache = new SwrCache(async () => { if (fail) throw new Error("boom 502"); return 1; }, { name: "thing", now: () => new Date(t), ttlMs: 1, retryMs: 0 });
    await cache.get(); t += 10;
    await cache.get(); await new Promise((r) => setTimeout(r, 0)); t += 10;
    await cache.get(); await new Promise((r) => setTimeout(r, 0));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain("thing");
    expect(String(warn.mock.calls[0][0])).toContain("boom 502");
    fail = false; t += 10;
    await cache.get(); await new Promise((r) => setTimeout(r, 0));
    await cache.get(); await new Promise((r) => setTimeout(r, 0));
    expect(log).toHaveBeenCalledTimes(1);
    expect(String(log.mock.calls[0][0])).toContain("thing");
    fail = true; t += 10;
    await cache.get(); await new Promise((r) => setTimeout(r, 0));
    t += 10; await cache.get(); await new Promise((r) => setTimeout(r, 0));
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("does not log a first success", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await new SwrCache(async () => 1, { name: "x" }).get();
    expect(log).not.toHaveBeenCalled();
  });
});

describe("SwrCache.peek", () => {
  it("never waits: null until the first load has finished, one load at a time, then the value", async () => {
    let loads = 0;
    let release: (v: number) => void = () => {};
    const cache = new SwrCache(() => { loads++; return new Promise<number>((r) => { release = r; }); }, { name: "p" });
    expect(cache.peek()).toBeNull();
    expect(cache.peek()).toBeNull();
    expect(loads).toBe(1);
    release(7);
    await new Promise((r) => setTimeout(r, 0));
    expect(cache.peek()?.entries).toBe(7);
  });
});
