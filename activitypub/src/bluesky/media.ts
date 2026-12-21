import sharp from "sharp";

/** Bluesky's blob limits: post images 2 MB; link-card thumbnails, avatars and banners 1 MB. */
export const IMAGE_LIMIT = 2_000_000;
export const THUMB_LIMIT = 1_000_000;

export interface LoadedImage {
  bytes: Uint8Array;
  mimeType: string;
  aspectRatio: { width: number; height: number } | null;
}

export type ImageLoader = (url: string, maxBytes: number) => Promise<LoadedImage>;

const KEEP = new Set(["jpeg", "png", "webp", "gif"]);
const STEPS = [[2000, 85], [2000, 70], [1600, 70], [1200, 60], [800, 60], [600, 50]] as const;

export async function fitImage(input: Buffer, maxBytes: number): Promise<LoadedImage> {
  const meta = await sharp(input).metadata();
  const turned = (meta.orientation ?? 1) >= 5; // EXIF rotation swaps the sides as displayed
  const aspectRatio = meta.width && meta.height
    ? { width: turned ? meta.height : meta.width, height: turned ? meta.width : meta.height }
    : null;
  if (input.length <= maxBytes && meta.format && KEEP.has(meta.format)) {
    return { bytes: input, mimeType: `image/${meta.format}`, aspectRatio };
  }
  for (const [edge, quality] of STEPS) {
    const { data, info } = await sharp(input)
      .rotate()
      .resize({ width: edge, height: edge, fit: "inside", withoutEnlargement: true })
      .flatten({ background: "#ffffff" })
      .jpeg({ quality })
      .toBuffer({ resolveWithObject: true });
    if (data.length <= maxBytes) return { bytes: data, mimeType: "image/jpeg", aspectRatio: { width: info.width, height: info.height } };
  }
  throw new Error(`image still over ${maxBytes} bytes after re-encoding`);
}

export async function loadImage(url: string, maxBytes: number, fetchFn: typeof fetch = fetch): Promise<LoadedImage> {
  const res = await fetchFn(url);
  if (!res.ok) throw new Error(`image ${url}: HTTP ${res.status}`);
  return fitImage(Buffer.from(await res.arrayBuffer()), maxBytes);
}
