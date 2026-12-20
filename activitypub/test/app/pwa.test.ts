import { parseHTML } from "linkedom";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { STATIC_DIR } from "../../src/app/static.ts";

// pwa.js is a classic browser script that exports its pure helpers when it finds `module`.
const source = readFileSync(`${STATIC_DIR}/pwa.js`, "utf8");
const module_ = { exports: {} as Record<string, (...args: any[]) => any> };
runInNewContext(source, { module: module_ });
const pwa = module_.exports;

describe("pwa.js helpers", () => {
  it("tabFromHash opens Social unless the fragment names another tab", () => {
    expect(pwa.tabFromHash("")).toBe("timeline");
    expect(pwa.tabFromHash("#webmentions")).toBe("webmentions");
    expect(pwa.tabFromHash("#following")).toBe("following");
    expect(pwa.tabFromHash("#followers")).toBe("followers");
    expect(pwa.tabFromHash("#nope")).toBe("timeline");
  });

  it("countNewer counts times after the last visit, and nothing on a first visit", () => {
    const times = ["2026-10-09T10:00:00Z", "2026-10-08T10:00:00Z", null];
    expect(pwa.countNewer(times, "2026-10-08T12:00:00Z")).toBe(1);
    expect(pwa.countNewer(times, null)).toBe(0);
    expect(pwa.countNewer(times, "")).toBe(2);
  });

  it("newEntries keeps webmentions received after the last visit", () => {
    const feed = { entries: [{ received: "2026-10-09T10:00:00Z" }, { received: "2026-10-01T10:00:00Z" }, {}] };
    expect(pwa.newEntries(feed, "2026-10-05T00:00:00Z")).toHaveLength(1);
    expect(pwa.newEntries(feed, null)).toHaveLength(0);
  });

  it("changedFollows finds new follows and changed statuses, and nothing without a snapshot", () => {
    const follows = [{ handle: "a", status: "following" }, { handle: "b", status: "pending" }, { handle: "c", status: "rejected" }];
    const seen = { a: "following", b: "unresolved" };
    expect(pwa.changedFollows(follows, seen).map((f: { handle: string }) => f.handle)).toEqual(["b", "c"]);
    expect(pwa.changedFollows(follows, null)).toEqual([]);
  });

  it("toggleStar adds or removes one id, leaving the others", () => {
    expect(pwa.toggleStar(["a", "b"], "c", true)).toEqual(["a", "b", "c"]);
    expect(pwa.toggleStar(["a", "b"], "a", true)).toEqual(["b", "a"]);
    expect(pwa.toggleStar(["a", "b"], "a", false)).toEqual(["b"]);
    expect(pwa.toggleStar([], "a", false)).toEqual([]);
  });

  it("pickRead takes the later read time, and pushes what only this device knows", () => {
    const early = "2026-12-01T00:00:00Z", late = "2026-12-02T00:00:00Z";
    expect(pwa.pickRead("timeline", late, early)).toEqual({ value: late, push: false });
    expect(pwa.pickRead("timeline", early, late)).toEqual({ value: late, push: true });
    expect(pwa.pickRead("followers", null, early)).toEqual({ value: early, push: true });
    expect(pwa.pickRead("webmentions", early, undefined)).toEqual({ value: early, push: false });
    expect(pwa.pickRead("webmentions", undefined, undefined)).toEqual({ value: null, push: false });
    expect(pwa.pickRead("webmentions", null, "")).toEqual({ value: "", push: true });
  });

  it("pickRead takes the service's Following snapshot over this device's", () => {
    const server = { a: "following" }, local = { b: "pending" };
    expect(pwa.pickRead("following", server, local)).toEqual({ value: server, push: false });
    expect(pwa.pickRead("following", null, local)).toEqual({ value: local, push: true });
  });

  it("calls the app's session endpoints, not a token endpoint, and names no site", () => {
    expect(source).toContain("'api/read'");
    expect(source).toContain("'api/stars'");
    expect(source).toContain("credentials: 'same-origin'");
    expect(source).not.toMatch(/Authorization|\/ap\/(read|stars)|stephanhagemann/);
  });
});

it("loads each cursor once, retries manually and restores a virtual page", async () => {
  const { document } = parseHTML(`<html><body><div id="wm-pages"></div>
    <button id="wm-latest"></button><button id="wm-more" data-cursor="start">Load more</button>
    <p id="wm-status"></p></body></html>`);
  const callbacks: IntersectionObserverCallback[] = [];
  class Observer {
    constructor(cb: IntersectionObserverCallback) { callbacks.push(cb); }
    observe() {}
    unobserve() {}
  }
  let calls = 0;
  const fetch = async (url: string) => {
    if (!url.includes("api/activity")) return Response.json({});
    if (++calls === 1) return new Response("", { status: 503 });
    return Response.json({ html: "<article>older</article>", next: null });
  };
  runInNewContext(source, { document, navigator: {}, window: { IntersectionObserver: Observer },
    IntersectionObserver: Observer, setInterval() {}, fetch, URLSearchParams });
  const tick = () => new Promise(resolve => setTimeout(resolve, 0));
  const more = document.getElementById("wm-more")!;
  const fire = (index: number, target: Element, isIntersecting: boolean) =>
    callbacks[index]([{ target, isIntersecting, boundingClientRect: { height: 420 } } as IntersectionObserverEntry], {} as IntersectionObserver);
  fire(1, more, true);
  fire(1, more, true);
  await tick();
  expect(calls).toBe(1);
  expect(more.textContent).toBe("Retry");
  more.click();
  await tick();
  expect(more.hidden).toBe(true);
  const page = document.querySelector<HTMLElement>(".wm-page")!;
  expect(page.textContent).toBe("older");
  fire(0, page, false);
  expect(page.childElementCount).toBe(0);
  expect(page.style.height).toBe("420px");
  fire(0, page, true);
  await tick();
  expect(page.textContent).toBe("older");
  expect(calls).toBe(3);
});
