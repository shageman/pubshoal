import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.ts";
import { loadStats } from "../../src/stats/index.ts";
import { TEST_ENV } from "../helpers.ts";

afterEach(() => vi.restoreAllMocks());

const days = ["2026-12-06", "2026-12-07", "2026-12-08"];
function setup(content: unknown | null, env: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "stats-file-"));
  if (content !== null) writeFileSync(join(dir, "stats.json"), typeof content === "string" ? content : JSON.stringify(content));
  return loadConfig({ ...TEST_ENV, SITE_FILES: dir, STATS_PROVIDER: "file", TIMEZONE: "America/Denver", ...env });
}

describe("the file stats provider", () => {
  it("returns a valid file as it is", async () => {
    const stats = { days, posts: { a: { total: 10, daily: [1, 2, 3] } } };
    expect(await loadStats(setup(stats))).toEqual(stats);
  });

  it("ignores a post whose daily list does not match the days, keeps the rest", async () => {
    const config = setup({ days, posts: { a: { total: 10, daily: [1, 2, 3] }, short: { total: 1, daily: [1] }, bad: { total: "x", daily: [1, 2, 3] } } });
    expect(Object.keys((await loadStats(config))!.posts)).toEqual(["a"]);
  });

  it("returns null and warns for a malformed or missing file", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await loadStats(setup("{not json"))).toBeNull();
    expect(await loadStats(setup({ days: "x", posts: {} }))).toBeNull();
    expect(await loadStats(setup(null))).toBeNull();
    expect(warn).toHaveBeenCalledTimes(3);
    expect(String(warn.mock.calls[0][0])).toMatch(/stats/);
  });

  it("reads STATS_PATH when set", async () => {
    const dir = mkdtempSync(join(tmpdir(), "stats-path-"));
    writeFileSync(join(dir, "elsewhere.json"), JSON.stringify({ days, posts: {} }));
    expect(await loadStats(setup(null, { STATS_PATH: join(dir, "elsewhere.json") }))).toEqual({ days, posts: {} });
  });

  it("is null without a provider", async () => {
    expect(await loadStats(loadConfig(TEST_ENV))).toBeNull();
  });
});
