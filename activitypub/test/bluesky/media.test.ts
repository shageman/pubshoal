import { describe, expect, it } from "vitest";
import sharp from "sharp";
import { fitImage, IMAGE_LIMIT, loadImage, THUMB_LIMIT } from "../../src/bluesky/media.ts";

const noisyPng = (size: number) =>
  sharp({ create: { width: size, height: size, channels: 3, background: "#fff", noise: { type: "gaussian", mean: 128, sigma: 40 } } }).png().toBuffer();

describe("images", () => {
  it("keeps a small supported image as it is", async () => {
    const png = await sharp({ create: { width: 40, height: 20, channels: 3, background: "#f00" } }).png().toBuffer();
    const img = await fitImage(png, IMAGE_LIMIT);
    expect(img.mimeType).toBe("image/png");
    expect(Buffer.from(img.bytes).equals(png)).toBe(true);
    expect(img.aspectRatio).toEqual({ width: 40, height: 20 });
  });

  it("re-encodes an image over the limit as a JPEG under it", async () => {
    const png = await noisyPng(1500);
    expect(png.length).toBeGreaterThan(IMAGE_LIMIT);
    for (const limit of [IMAGE_LIMIT, THUMB_LIMIT]) {
      const img = await fitImage(png, limit);
      expect(img.mimeType).toBe("image/jpeg");
      expect(img.bytes.length).toBeLessThanOrEqual(limit);
      expect(img.aspectRatio!.width).toBe(img.aspectRatio!.height);
    }
  });

  it("downloads with the given fetch and fails on HTTP errors", async () => {
    const png = await sharp({ create: { width: 4, height: 4, channels: 3, background: "#00f" } }).png().toBuffer();
    const ok = (async () => new Response(png)) as unknown as typeof fetch;
    expect((await loadImage("https://site/a.png", IMAGE_LIMIT, ok)).mimeType).toBe("image/png");
    const missing = (async () => new Response("no", { status: 404 })) as unknown as typeof fetch;
    await expect(loadImage("https://site/b.png", IMAGE_LIMIT, missing)).rejects.toThrow("HTTP 404");
  });
});
