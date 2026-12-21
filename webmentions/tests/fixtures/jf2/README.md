Each case is a stored mention as `GET /webmentions` lists it (`<name>.mention.json`),
its stored source page (`<name>.html`), and the jf2 entry expected for it
(`<name>.expected.json`).

The pages use fictional text, people, dates, identifiers, and URLs. They retain
the markup patterns that matter to the parser, including bridge wrappers,
nested entries, date-only values, and hostile content.

The original expected entries came from the Ruby converter this service
replaced (the `microformats` gem), run with `TZ=UTC`. The current snapshots
describe the same output fields for the fictional data. `tests/jf2.rs` normalises
three known differences between the Ruby and Rust converters before comparing.

Two entries differ from what that converter made, on purpose: `like-in-bookmark-list`
is read at the h-entry that likes the target, not at the page's outer h-entry,
so it is a `like-of` (the converter made it a `mention-of`); and
`mention-description-only` has no text of its own, so it carries the page's meta
description as its summary.
