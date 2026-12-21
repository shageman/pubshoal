import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { STATIC_DIR } from "../../src/app/static.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");

describe("static files", () => {
  it("resolve to the static/app directory of the package, from src and from dist alike", () => {
    expect(STATIC_DIR).toBe(join(root, "static/app"));
    // dist/app/static.js sits at the same depth as src/app/static.ts, so ../../static/app lands in the same place.
    expect(join(root, "dist/app", "../../static/app")).toBe(STATIC_DIR);
    for (const f of ["pwa.js", "sw.js", "app.css", "avatar.svg", "icons/icon-192.png", "icons/icon-512.png", "icons/icon-maskable-512.png", "icons/apple-touch-icon.png"]) {
      expect(existsSync(join(STATIC_DIR, f)), f).toBe(true);
    }
  });

  it("are copied into the runtime image next to dist", () => {
    const dockerfile = readFileSync(join(root, "Dockerfile"), "utf8");
    const runtime = dockerfile.slice(dockerfile.lastIndexOf("\nFROM "));
    expect(runtime).toMatch(/^COPY static \.\/static$/m);
    expect(runtime).toMatch(/^COPY --from=build \/app\/dist \.\/dist$/m);
    expect(runtime).toMatch(/^WORKDIR \/app$/m);
  });
});
