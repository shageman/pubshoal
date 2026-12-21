import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import _Ajv from "ajv/dist/2020.js";
import _addFormats from "ajv-formats";

// Both packages are CommonJS; under NodeNext their default import is the module object.
const Ajv2020 = (_Ajv as any).default as typeof _Ajv.default;
const addFormats = (_addFormats as any).default as typeof _addFormats.default;

const dir = join(import.meta.dirname, "../../contract");
const read = (p: string) => JSON.parse(readFileSync(join(dir, p), "utf8"));
const files = ["posts", "profile", "following", "upcoming", "stats"];

function validator(name: string) {
  const ajv = new Ajv2020({ strict: true, allErrors: true });
  addFormats(ajv);
  return ajv.compile(read(`${name}.schema.json`));
}

describe("contract", () => {
  it("has a schema and an example for every file", () => {
    expect(readdirSync(dir).filter((f) => f.endsWith(".schema.json")).sort()).toEqual(files.map((f) => `${f}.schema.json`).sort());
    expect(readdirSync(join(dir, "examples")).sort()).toEqual(files.map((f) => `${f}.json`).sort());
  });

  for (const name of files) {
    it(`${name}.json's example matches its schema`, () => {
      const validate = validator(name);
      expect(validate(read(`examples/${name}.json`)), JSON.stringify(validate.errors)).toBe(true);
    });
  }

  it("rejects malformed files", () => {
    expect(validator("posts")({})).toBe(false);
    expect(validator("posts")([{ slug: "a" }])).toBe(false);
    expect(validator("profile")({ name: "x" })).toBe(false);
    expect(validator("following")([{ handle: 1 }])).toBe(false);
    expect(validator("following")([{ handle: "a.bsky.social", following: "no" }])).toBe(false);
    expect(validator("following")([{ handle: "a.bsky.social", unfollowed: "2026-02-30" }])).toBe(false);
    expect(validator("following")([{ handle: "a.bsky.social", following: false, followed: "2026-10-09T10:00:00Z", unfollowed: "2026-10-10" }])).toBe(true);
    expect(validator("upcoming")([{ slug: "a" }])).toBe(false);
    expect(validator("stats")({ days: ["2026-01-01"], posts: { a: { total: 1, daily: [1, 2] } } })).toBe(true); // length is checked by the reader, not the schema
    expect(validator("stats")({ days: ["01/01"], posts: {} })).toBe(false);
  });
});
