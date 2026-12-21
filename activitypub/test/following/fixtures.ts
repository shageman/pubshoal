import type { TimelineEntry } from "../../src/following/store.ts";

export function entry(overrides: Partial<TimelineEntry> = {}): TimelineEntry {
  return {
    id: "https://remote.example/notes/1", network: "fediverse", kind: "post", handle: "@alice@remote.example",
    url: "https://remote.example/@alice/1",
    author: { name: "Alice", handle: "@alice@remote.example", url: "https://remote.example/@alice", photo: null },
    booster: null, boost_of: null, in_reply_to: null, in_reply_to_author: null,
    content_html: "<p>hi</p>", content_text: "hi", content_warning: null, sensitive: false, images: [{ url: "https://remote.example/a.png", alt: "a cat" }],
    published: "2026-10-09T11:00:00Z", received_at: "2026-10-09T11:01:00Z", ...overrides,
  };
}
