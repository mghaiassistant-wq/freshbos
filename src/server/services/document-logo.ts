/**
 * The document copy of the business logo (#536): a logo much larger than the PDF draws it is
 * downscaled once and kept in R2, so every PDF embeds a few kilobytes instead of the original file.
 *
 * The PDF fits the logo in a 160 × 56 pt box (pdf-service.ts); the copy fits in twice that, in
 * pixels, which still prints sharply. Pure TypeScript plus jpeg-js (a pure-JS decoder), so it runs in
 * Workers with no native code. Anything it can't decode, or that is too large to decode safely, is
 * left as it is: the PDF then embeds the original, as before.
 */
import decodeJpeg from "jpeg-js/lib/decoder.js";
import { decodePngRgb } from "./pdf-image";

/** The largest box the copy fits in (2 × the 160 × 56 pt box the PDF draws the logo in). */
export const DOCUMENT_LOGO_MAX_WIDTH = 320;
export const DOCUMENT_LOGO_MAX_HEIGHT = 112;

/** Largest JPEG decoded for downscaling (megapixels); bigger ones are embedded as they are. */
const MAX_JPEG_MEGAPIXELS = 6;

/** Where the document copy of the logo stored at `key` lives in R2 (versioned by the box size). */
export async function documentLogoKey(key: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  return `document-logos/${DOCUMENT_LOGO_MAX_WIDTH}x${DOCUMENT_LOGO_MAX_HEIGHT}/${hex}.png`;
}

/**
 * Deletes the document copy of the logo stored at `key`, if there is one (#587): when the business
 * replaces or removes its logo, or the file is deleted. Best effort, like the copy's write: a
 * failure only leaves a small orphan in R2.
 */
export async function deleteDocumentLogoCopy(
  storage: { delete?(key: string): Promise<void> } | null | undefined,
  key: string | null | undefined,
): Promise<void> {
  if (!key || !storage?.delete) return;
  await storage.delete(await documentLogoKey(key)).catch(() => undefined);
}

type Rgb = { width: number; height: number; rgb: Uint8Array };

function isJpeg(b: Uint8Array) {
  return b[0] === 0xff && b[1] === 0xd8;
}
function isPng(b: Uint8Array) {
  return b[0] === 0x89 && b[1] === 0x50;
}

/** Width and height of a PNG (IHDR) or JPEG (first SOF) without decoding it, or null. */
function imageSize(bytes: Uint8Array): { width: number; height: number } | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (isPng(bytes)) {
    if (bytes.length < 24) return null;
    return { width: view.getUint32(16), height: view.getUint32(20) };
  }
  if (!isJpeg(bytes)) return null;
  let i = 2;
  while (i + 9 < bytes.length) {
    if (bytes[i] !== 0xff) return null;
    const marker = bytes[i + 1];
    if (marker === 0xff) {
      i += 1;
      continue;
    }
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      i += 2;
      continue;
    }
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc)
      return { width: view.getUint16(i + 7), height: view.getUint16(i + 5) };
    i += 2 + view.getUint16(i + 2);
  }
  return null;
}

async function decodeRgb(bytes: Uint8Array): Promise<Rgb | null> {
  if (isPng(bytes)) return decodePngRgb(bytes);
  if (!isJpeg(bytes)) return null;
  const image = decodeJpeg(bytes, {
    useTArray: true,
    formatAsRGBA: false,
    maxResolutionInMP: MAX_JPEG_MEGAPIXELS,
    maxMemoryUsageInMB: 64,
  });
  return { width: image.width, height: image.height, rgb: image.data };
}

/** Area-average downscale of 8-bit RGB pixels to `width` × `height`. */
export function downscaleRgb(src: Rgb, width: number, height: number): Rgb {
  const rgb = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    const y0 = Math.floor((y * src.height) / height);
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * src.height) / height));
    for (let x = 0; x < width; x++) {
      const x0 = Math.floor((x * src.width) / width);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * src.width) / width));
      let r = 0;
      let g = 0;
      let b = 0;
      for (let sy = y0; sy < y1; sy++) {
        let o = (sy * src.width + x0) * 3;
        for (let sx = x0; sx < x1; sx++, o += 3) {
          r += src.rgb[o];
          g += src.rgb[o + 1];
          b += src.rgb[o + 2];
        }
      }
      const n = (y1 - y0) * (x1 - x0);
      const d = (y * width + x) * 3;
      rgb[d] = Math.round(r / n);
      rgb[d + 1] = Math.round(g / n);
      rgb[d + 2] = Math.round(b / n);
    }
  }
  return { width, height, rgb };
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

/** Encodes 8-bit RGB pixels as a PNG (no filters; zlib via CompressionStream). */
export async function encodePngRgb({ width, height, rgb }: Rgb): Promise<Uint8Array> {
  const stride = width * 3;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++)
    raw.set(rgb.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  const idat = new Uint8Array(
    await new Response(
      new Blob([raw as BlobPart])
        .stream()
        .pipeThrough(
          new CompressionStream("deflate") as unknown as TransformStream<Uint8Array, Uint8Array>,
        ),
    ).arrayBuffer(),
  );
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  ihdr.set([8, 2, 0, 0, 0], 8); // 8-bit, truecolour, deflate, no filter method, not interlaced
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", new Uint8Array()),
  ];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

/**
 * A downscaled PNG of a PNG or JPEG logo larger than the document box, or null when the logo
 * already fits, isn't PNG or JPEG, or can't be decoded (the original is used then). Transparency
 * is flattened on white, like the PDF does.
 */
export async function downscaleDocumentLogo(bytes: Uint8Array): Promise<Uint8Array | null> {
  const size = imageSize(bytes);
  if (!size || !size.width || !size.height) return null;
  const scale = Math.min(
    DOCUMENT_LOGO_MAX_WIDTH / size.width,
    DOCUMENT_LOGO_MAX_HEIGHT / size.height,
  );
  if (scale >= 1) return null;
  let decoded: Rgb | null;
  try {
    decoded = await decodeRgb(bytes);
  } catch {
    return null;
  }
  if (!decoded) return null;
  const width = Math.max(1, Math.round(decoded.width * scale));
  const height = Math.max(1, Math.round(decoded.height * scale));
  return encodePngRgb(downscaleRgb(decoded, width, height));
}
