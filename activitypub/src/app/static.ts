import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { Context } from "hono";

/**
 * The app's static files. `static/` sits next to `src/` (and `dist/`, in the image), and this module is
 * two levels below the package root both as src/app/static.ts and as dist/app/static.js.
 */
export const STATIC_DIR = fileURLToPath(new URL("../../static/app", import.meta.url));

const TYPES: Record<string, string> = {
  js: "text/javascript; charset=utf-8", css: "text/css; charset=utf-8", png: "image/png", svg: "image/svg+xml",
};

/** One file of the static directory by relative path (`app.css`, `icons/icon-192.png`); a 404 for anything else. */
export async function serveStatic(c: Context, relative: string, cacheControl?: string): Promise<Response> {
  const parts = relative.split("/");
  const ok = parts.length <= 2 && parts.every((p) => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(p) && p !== "..");
  const type = TYPES[relative.split(".").pop() ?? ""];
  if (!ok || !type) return c.notFound();
  try {
    const body = await readFile(`${STATIC_DIR}/${relative}`);
    c.header("content-type", type);
    if (cacheControl) c.header("cache-control", cacheControl);
    return c.body(body);
  } catch {
    return c.notFound();
  }
}
