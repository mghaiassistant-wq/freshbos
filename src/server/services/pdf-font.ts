/**
 * The fonts the binary PDF embeds (every font is embedded, as PDF/UA-1 requires):
 *
 * - Freshbos PDF Sans, Serif and Mono (pdf-fonts/standard-fonts.ts): Liberation Sans, Serif and Mono
 *   (SIL Open Font License 1.1, see pdf-fonts/OFL-Liberation.txt), cut down to WinAnsiEncoding and
 *   renamed. They have the advance widths of Helvetica, Times and Courier, so documents are laid out
 *   with those fonts' metrics. About 17 KB a font.
 * - Noto Sans (SIL Open Font License 1.1, see pdf-fonts/OFL.txt), for documents with text WinAnsi
 *   can't hold, such as Greek, Russian, Croatian or Romanian ones. It covers Latin with Latin
 *   Extended, Greek, Cyrillic, punctuation and currency signs. About 140 KB a weight.
 *
 * - Noto Sans JP, SC and KR (SIL Open Font License 1.1, see public/pdf-fonts/OFL.txt), the CJK
 *   fallback: Japanese kana and kanji, simplified Chinese hanzi and Korean Hangul. Too big for the
 *   Worker bundle (about 2.2 MB gzipped against a 2.5 MB budget), they are static assets
 *   (public/pdf-fonts, built by scripts/build-pdf-cjk-fonts.py) read through the ASSETS binding, only
 *   when a document has CJK text (see loadCjkFonts). Their glyphs go into the same embedded subset
 *   font as Noto Sans'. Regular weight only: bold CJK text is drawn in the regular weight.
 * - Noto Emoji (SIL Open Font License 1.1), the emoji fallback: monochrome outlines of the
 *   single-code-point emoji, scaled to Noto Sans' 1000 units per em. A static asset like the CJK
 *   fonts (public/pdf-fonts/noto-emoji.ttf.gz, built by scripts/build-pdf-emoji-font.py, about
 *   470 KB gzipped), read only when a document has emoji (see loadEmojiFont).
 *
 * The fonts ship in the Worker as base64 and are only decoded the first time a document needs them.
 * Each PDF embeds a subset: just the glyphs it uses, so a one-page invoice carries a few KB of font
 * rather than the whole file. Text is written as glyph ids (Identity-H) with a ToUnicode map, so it can
 * be searched, copied and extracted.
 */
import { NOTO_SANS_BOLD, NOTO_SANS_REGULAR } from "./pdf-fonts/noto-sans";
import {
  MONO_BOLD,
  MONO_REGULAR,
  SANS_BOLD,
  SANS_REGULAR,
  SERIF_BOLD,
  SERIF_REGULAR,
} from "./pdf-fonts/standard-fonts";

export type TrueTypeFont = {
  name: string;
  bytes: Uint8Array;
  tables: Map<string, { offset: number; length: number }>;
  unitsPerEm: number;
  bbox: [number, number, number, number];
  ascent: number;
  descent: number;
  capHeight: number;
  italicAngle: number;
  numGlyphs: number;
  advances: Uint16Array;
  cmap: Map<number, number>;
  loca: Uint32Array;
};

function u16(b: Uint8Array, o: number): number {
  return (b[o] << 8) | b[o + 1];
}
function i16(b: Uint8Array, o: number): number {
  const v = u16(b, o);
  return v & 0x8000 ? v - 0x10000 : v;
}
function u32(b: Uint8Array, o: number): number {
  return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
}

/** Reads the tables a PDF needs from a TrueType (glyf) font. */
export function parseTrueType(bytes: Uint8Array, name: string): TrueTypeFont {
  const tables = new Map<string, { offset: number; length: number }>();
  const numTables = u16(bytes, 4);
  for (let i = 0; i < numTables; i++) {
    const rec = 12 + i * 16;
    const tag = String.fromCharCode(...bytes.subarray(rec, rec + 4));
    tables.set(tag, { offset: u32(bytes, rec + 8), length: u32(bytes, rec + 12) });
  }
  const table = (tag: string) => {
    const t = tables.get(tag);
    if (!t) throw new Error(`Font ${name} has no ${tag} table`);
    return t.offset;
  };
  const head = table("head");
  const unitsPerEm = u16(bytes, head + 18);
  const bbox: [number, number, number, number] = [
    i16(bytes, head + 36),
    i16(bytes, head + 38),
    i16(bytes, head + 40),
    i16(bytes, head + 42),
  ];
  const longLoca = i16(bytes, head + 50) === 1;
  const hhea = table("hhea");
  const numberOfHMetrics = u16(bytes, hhea + 34);
  const numGlyphs = u16(bytes, table("maxp") + 4);

  const hmtx = table("hmtx");
  const advances = new Uint16Array(numGlyphs);
  for (let g = 0; g < numGlyphs; g++) {
    advances[g] = u16(bytes, hmtx + Math.min(g, numberOfHMetrics - 1) * 4);
  }

  const locaOff = table("loca");
  const loca = new Uint32Array(numGlyphs + 1);
  for (let g = 0; g <= numGlyphs; g++) {
    loca[g] = longLoca ? u32(bytes, locaOff + g * 4) : u16(bytes, locaOff + g * 2) * 2;
  }

  const os2 = tables.get("OS/2");
  const post = tables.get("post");
  return {
    name,
    bytes,
    tables,
    unitsPerEm,
    bbox,
    ascent: i16(bytes, hhea + 4),
    descent: i16(bytes, hhea + 6),
    capHeight: os2 && os2.length >= 90 ? i16(bytes, os2.offset + 88) : bbox[3],
    italicAngle: post ? i16(bytes, post.offset + 4) : 0,
    numGlyphs,
    advances,
    // A subset embedded in a PDF has no cmap: the PDF addresses its glyphs by id.
    cmap: tables.has("cmap") ? parseCmap(bytes, table("cmap")) : new Map(),
    loca,
  };
}

/** Unicode → glyph id, from the font's Windows Unicode subtable (format 12, or format 4). */
function parseCmap(b: Uint8Array, cmap: number): Map<number, number> {
  const map = new Map<number, number>();
  const count = u16(b, cmap + 2);
  let format4 = -1;
  let format12 = -1;
  for (let i = 0; i < count; i++) {
    const rec = cmap + 4 + i * 8;
    const platform = u16(b, rec);
    const encoding = u16(b, rec + 2);
    const sub = cmap + u32(b, rec + 4);
    const format = u16(b, sub);
    if (format === 12 && (platform === 3 || platform === 0)) format12 = sub;
    if (format === 4 && ((platform === 3 && encoding === 1) || platform === 0)) format4 = sub;
  }
  if (format12 >= 0) {
    const groups = u32(b, format12 + 12);
    for (let i = 0; i < groups; i++) {
      const g = format12 + 16 + i * 12;
      const start = u32(b, g);
      const end = u32(b, g + 4);
      const glyph = u32(b, g + 8);
      for (let c = start; c <= end; c++) map.set(c, glyph + (c - start));
    }
    return map;
  }
  if (format4 < 0) return map;
  const segX2 = u16(b, format4 + 6);
  const ends = format4 + 14;
  const starts = ends + segX2 + 2;
  const deltas = starts + segX2;
  const rangeOffsets = deltas + segX2;
  for (let s = 0; s < segX2; s += 2) {
    const end = u16(b, ends + s);
    const start = u16(b, starts + s);
    const delta = u16(b, deltas + s);
    const rangeOffset = u16(b, rangeOffsets + s);
    for (let c = start; c <= end && c !== 0xffff; c++) {
      let glyph: number;
      if (rangeOffset === 0) glyph = (c + delta) & 0xffff;
      else {
        const at = rangeOffsets + s + rangeOffset + (c - start) * 2;
        glyph = u16(b, at);
        if (glyph !== 0) glyph = (glyph + delta) & 0xffff;
      }
      if (glyph !== 0) map.set(c, glyph);
    }
  }
  return map;
}

/**
 * Where each component glyph id sits in a composite glyph's data (byte offsets from the glyph's start),
 * or [] for a simple glyph.
 */
function componentOffsets(font: TrueTypeFont, gid: number): number[] {
  const glyf = font.tables.get("glyf")!.offset;
  const start = glyf + font.loca[gid];
  if (font.loca[gid + 1] === font.loca[gid]) return [];
  const b = font.bytes;
  if (i16(b, start) >= 0) return [];
  let p = start + 10;
  const out: number[] = [];
  for (;;) {
    const flags = u16(b, p);
    out.push(p + 2 - start);
    p += 4 + (flags & 0x0001 ? 4 : 2);
    if (flags & 0x0008) p += 2;
    else if (flags & 0x0040) p += 4;
    else if (flags & 0x0080) p += 8;
    if (!(flags & 0x0020)) break;
  }
  return out;
}

function checksum(data: Uint8Array): number {
  let sum = 0;
  for (let i = 0; i < data.length; i += 4) {
    const word =
      ((data[i] << 24) |
        ((data[i + 1] ?? 0) << 16) |
        ((data[i + 2] ?? 0) << 8) |
        (data[i + 3] ?? 0)) >>>
      0;
    sum = (sum + word) >>> 0;
  }
  return sum;
}

/**
 * A font of just the glyphs in `order` (glyph `order[i]` of the full font becomes glyph i; order[0]
 * should be 0, .notdef), followed by any glyphs composite glyphs are built from. Keeps only the tables
 * a PDF reader uses for an embedded TrueType font.
 */
export function subsetTrueType(font: TrueTypeFont, order: readonly number[]): Uint8Array {
  return subsetGlyphs(
    [font],
    order.map((gid) => [0, gid] as const),
  );
}

/**
 * Like subsetTrueType, with glyphs from several fonts of the same units per em (Noto Sans and the CJK
 * fallback fonts): `order[i]` is [font index, glyph id]. The first font gives the font-wide tables
 * (head, hhea, hinting programs); glyphs of the others must be unhinted, as the CJK fonts are.
 */
export function subsetGlyphs(
  fonts: readonly TrueTypeFont[],
  order: ReadonlyArray<readonly [number, number]>,
): Uint8Array {
  const font = fonts[0];
  const b = font.bytes;
  const glyphs = order.map(([f, g]) => [f, g] as [number, number]);
  const key = (f: number, g: number) => f * 0x10000 + g;
  const newId = new Map<number, number>(glyphs.map(([f, g], i) => [key(f, g), i]));
  for (let i = 0; i < glyphs.length; i++) {
    const [f, g] = glyphs[i];
    const src = fonts[f];
    const glyfOff = src.tables.get("glyf")!.offset;
    for (const at of componentOffsets(src, g)) {
      const component = u16(src.bytes, glyfOff + src.loca[g] + at);
      if (!newId.has(key(f, component)))
        newId.set(key(f, component), glyphs.push([f, component]) - 1);
    }
  }

  const count = glyphs.length;
  const parts: Uint8Array[] = [];
  const loca = new Uint8Array((count + 1) * 4);
  const locaView = new DataView(loca.buffer);
  const hmtx = new Uint8Array(count * 4);
  const hmtxView = new DataView(hmtx.buffer);
  let size = 0;
  glyphs.forEach(([f, g], i) => {
    const src = fonts[f];
    const sb = src.bytes;
    const glyfOff = src.tables.get("glyf")!.offset;
    const hmtxOff = src.tables.get("hmtx")!.offset;
    const numberOfHMetrics = u16(sb, src.tables.get("hhea")!.offset + 34);
    locaView.setUint32(i * 4, size);
    hmtxView.setUint16(i * 4, src.advances[g]);
    const lsbAt =
      g < numberOfHMetrics
        ? hmtxOff + g * 4 + 2
        : hmtxOff + numberOfHMetrics * 4 + (g - numberOfHMetrics) * 2;
    hmtxView.setInt16(i * 4 + 2, i16(sb, lsbAt));
    const data = sb.slice(glyfOff + src.loca[g], glyfOff + src.loca[g + 1]);
    for (const at of componentOffsets(src, g)) {
      const component = newId.get(key(f, u16(data, at)))!;
      data[at] = component >> 8;
      data[at + 1] = component & 0xff;
    }
    parts.push(data);
    size += data.length;
    if (size % 4) {
      const pad = 4 - (size % 4);
      parts.push(new Uint8Array(pad));
      size += pad;
    }
  });
  locaView.setUint32(count * 4, size);
  const glyf = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    glyf.set(part, at);
    at += part.length;
  }

  const copy = (tag: string) => {
    const t = font.tables.get(tag);
    return t ? b.slice(t.offset, t.offset + t.length) : null;
  };
  const head = copy("head")!;
  head.set([0, 0, 0, 0], 8); // checksumAdjustment, set below
  head.set([0, 1], 50); // long loca offsets
  const hhea = copy("hhea")!;
  hhea.set([count >> 8, count & 0xff], 34); // numberOfHMetrics
  const maxp = copy("maxp")!;
  maxp.set([count >> 8, count & 0xff], 4); // numGlyphs
  // The other fonts' glyphs may have more points, contours or components: take the largest limits.
  for (const other of fonts.slice(1)) {
    const t = other.tables.get("maxp");
    if (!t) continue;
    for (let at = 6; at + 1 < Math.min(maxp.length, t.length); at += 2) {
      const v = Math.max(u16(maxp, at), u16(other.bytes, t.offset + at));
      maxp.set([v >> 8, v & 0xff], at);
    }
  }
  if (fonts.length > 1) {
    // The union of the fonts' bounding boxes.
    const box = [0, 1, 2, 3].map((k) =>
      fonts.reduce(
        (acc, f) => (k < 2 ? Math.min(acc, f.bbox[k]) : Math.max(acc, f.bbox[k])),
        k < 2 ? Infinity : -Infinity,
      ),
    );
    [36, 38, 40, 42].forEach((at, k) => head.set([(box[k] >> 8) & 0xff, box[k] & 0xff], at));
  }
  const built: Record<string, Uint8Array> = { glyf, head, hhea, hmtx, loca, maxp };
  const tables: Array<[string, Uint8Array]> = [];
  for (const tag of ["cvt ", "fpgm", "glyf", "head", "hhea", "hmtx", "loca", "maxp", "prep"]) {
    const data = built[tag] ?? copy(tag);
    if (data) tables.push([tag, data]);
  }

  const headerSize = 12 + tables.length * 16;
  let total = headerSize;
  for (const [, data] of tables) total += Math.ceil(data.length / 4) * 4;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x00010000);
  view.setUint16(4, tables.length);
  let pow = 1;
  let log = 0;
  while (pow * 2 <= tables.length) {
    pow *= 2;
    log++;
  }
  view.setUint16(6, pow * 16);
  view.setUint16(8, log);
  view.setUint16(10, tables.length * 16 - pow * 16);
  let offset = headerSize;
  let headAt = 0;
  tables.forEach(([tag, data], i) => {
    const rec = 12 + i * 16;
    for (let c = 0; c < 4; c++) out[rec + c] = tag.charCodeAt(c);
    view.setUint32(rec + 4, checksum(data));
    view.setUint32(rec + 8, offset);
    view.setUint32(rec + 12, data.length);
    out.set(data, offset);
    if (tag === "head") headAt = offset;
    offset += Math.ceil(data.length / 4) * 4;
  });
  view.setUint32(headAt + 8, (0xb1b0afba - checksum(out)) >>> 0);
  return out;
}

function decodeBase64(base64: string): Uint8Array {
  const bin = atob(base64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

let regular: TrueTypeFont | null = null;
let bold: TrueTypeFont | null = null;

/** Noto Sans Regular or Bold, decoded on first use. */
export function embeddedFont(isBold: boolean): TrueTypeFont {
  if (isBold) return (bold ??= parseTrueType(decodeBase64(NOTO_SANS_BOLD), "NotoSans-Bold"));
  return (regular ??= parseTrueType(decodeBase64(NOTO_SANS_REGULAR), "NotoSans-Regular"));
}

export type StandardFontFamily = "sans" | "serif" | "mono";
const STANDARD_SOURCES: Record<StandardFontFamily, [[string, string], [string, string]]> = {
  sans: [
    [SANS_REGULAR, "FreshbosPDFSans"],
    [SANS_BOLD, "FreshbosPDFSans-Bold"],
  ],
  serif: [
    [SERIF_REGULAR, "FreshbosPDFSerif"],
    [SERIF_BOLD, "FreshbosPDFSerif-Bold"],
  ],
  mono: [
    [MONO_REGULAR, "FreshbosPDFMono"],
    [MONO_BOLD, "FreshbosPDFMono-Bold"],
  ],
};
const standardFonts = new Map<string, TrueTypeFont>();

/**
 * The embedded stand-in for Helvetica ("sans"), Times ("serif") or Courier ("mono"), regular or bold,
 * decoded on first use. It has a glyph for every WinAnsiEncoding character.
 */
export function standardFont(family: StandardFontFamily, isBold: boolean): TrueTypeFont {
  const [base64, name] = STANDARD_SOURCES[family][isBold ? 1 : 0];
  let font = standardFonts.get(name);
  if (!font) {
    font = parseTrueType(decodeBase64(base64), name);
    standardFonts.set(name, font);
  }
  return font;
}

/** True when the embedded font (with the CJK fallback fonts loaded for this document) has a glyph for every character of `text`. */
export function embeddedFontCanDraw(text: string): boolean {
  const font = embeddedFont(false);
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (!font.cmap.has(cp) && !documentCjkFonts.some((f) => f.cmap.has(cp))) return false;
  }
  return true;
}

/**
 * CJK fallback (see the top of this file). The fonts are static assets read through the ASSETS
 * binding (configurePdfFontAssets, from the Durable Object), decoded and parsed once per isolate.
 */
export type CjkFontKey = "jp" | "sc" | "kr";
type FallbackFontKey = CjkFontKey | "emoji";
/** In the order they are tried: Japanese (kana and the JIS kanji), simplified Chinese, Korean. */
const CJK_KEYS: readonly CjkFontKey[] = ["jp", "sc", "kr"];
export const CJK_FONT_PATHS: Record<CjkFontKey, string> = {
  jp: "/pdf-fonts/noto-sans-jp.ttf.gz",
  sc: "/pdf-fonts/noto-sans-sc.ttf.gz",
  kr: "/pdf-fonts/noto-sans-kr.ttf.gz",
};
const CJK_NAMES: Record<CjkFontKey, string> = {
  jp: "NotoSansJP-Regular",
  sc: "NotoSansSC-Regular",
  kr: "NotoSansKR-Regular",
};
/**
 * Emoji fallback: Noto Emoji (monochrome outlines, SIL Open Font License 1.1), a static asset like
 * the CJK fonts (built by scripts/build-pdf-emoji-font.py), read only when a document has emoji.
 * Single code points only: the renderer draws a sequence's (ZWJ, skin tone) base emoji.
 */
export const EMOJI_FONT_PATH = "/pdf-fonts/noto-emoji.ttf.gz";
const FALLBACK_PATHS: Record<FallbackFontKey, string> = {
  ...CJK_FONT_PATHS,
  emoji: EMOJI_FONT_PATH,
};
const FALLBACK_NAMES: Record<FallbackFontKey, string> = {
  ...CJK_NAMES,
  emoji: "NotoEmoji-Regular",
};

/** Reads a font file (its bytes, possibly gzipped), or null when it isn't there. */
export type PdfFontSource = (path: string) => Promise<Uint8Array | null>;
let fontSource: PdfFontSource | null = null;
const cjkFonts = new Map<FallbackFontKey, TrueTypeFont>();
/** When a font last failed to load, so a missing asset isn't fetched for every PDF. */
const cjkFailedAt = new Map<FallbackFontKey, number>();
const RETRY_FAILED_MS = 5 * 60 * 1000;
/** The CJK fonts of the document being rendered, after Noto Sans. */
let documentCjkFonts: TrueTypeFont[] = [];

/** Where the CJK fonts come from: the Worker's static assets (env.ASSETS). */
export function configurePdfFontAssets(
  assets: { fetch(input: string): Promise<Response> } | undefined | null,
): void {
  setPdfFontSource(
    assets
      ? async (path) => {
          // The host is ignored by the assets binding; localhost keeps Vite's dev server (which
          // refuses unknown hosts) serving public/ under `pnpm run dev`.
          const res = await assets.fetch(`http://localhost${path}`);
          if (!res.ok) return null;
          return new Uint8Array(await res.arrayBuffer());
        }
      : null,
  );
}

/** Replaces the font source (tests read public/ from disk), forgetting the fonts read before. */
export function setPdfFontSource(source: PdfFontSource | null): void {
  fontSource = source;
  cjkFonts.clear();
  cjkFailedAt.clear();
}

/** True for a character only the CJK fallback fonts can draw (Han, kana, Hangul, CJK punctuation, fullwidth forms). */
export function isCjkChar(ch: string): boolean {
  const cp = ch.codePointAt(0) ?? 0;
  return (
    (cp >= 0x1100 && cp <= 0x11ff) ||
    (cp >= 0x2e80 && cp <= 0x9fff) ||
    (cp >= 0xa960 && cp <= 0xa97f) ||
    (cp >= 0xac00 && cp <= 0xd7ff) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xffef) ||
    (cp >= 0x20000 && cp <= 0x3ffff)
  );
}

function isHangul(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x11ff) ||
    (cp >= 0x3130 && cp <= 0x318f) ||
    (cp >= 0xa960 && cp <= 0xa97f) ||
    (cp >= 0xac00 && cp <= 0xd7ff)
  );
}

async function decompressIfGzipped(bytes: Uint8Array): Promise<Uint8Array> {
  if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) return bytes;
  const stream = new Blob([bytes as BlobPart])
    .stream()
    .pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function loadCjkFont(key: FallbackFontKey, now: number): Promise<TrueTypeFont | null> {
  const cached = cjkFonts.get(key);
  if (cached) return cached;
  if (!fontSource) return null;
  const failed = cjkFailedAt.get(key);
  if (failed !== undefined && now - failed < RETRY_FAILED_MS) return null;
  try {
    const bytes = await fontSource(FALLBACK_PATHS[key]);
    if (!bytes) throw new Error("not found");
    const font = parseTrueType(await decompressIfGzipped(bytes), FALLBACK_NAMES[key]);
    cjkFonts.set(key, font);
    return font;
  } catch (err) {
    cjkFailedAt.set(key, now);
    console.warn(
      key === "emoji"
        ? `[Freshbos] The PDF font ${EMOJI_FONT_PATH} couldn't be loaded, so emoji are left out`
        : `[Freshbos] The PDF font ${CJK_FONT_PATHS[key]} couldn't be loaded, so CJK text prints as "?"`,
      err instanceof Error ? err.message : err,
    );
    return null;
  }
}

/**
 * Loads the CJK fonts that draw `chars` (characters Noto Sans lacks), the Japanese font first, then
 * the Chinese one for hanzi it lacks, and the Korean one for Hangul. Returns the fonts to use, in
 * order (empty when none is needed or none could be loaded).
 */
export async function loadCjkFonts(
  chars: Iterable<string>,
  now = Date.now(),
): Promise<TrueTypeFont[]> {
  let missing = [...new Set(chars)].map((ch) => ch.codePointAt(0) ?? 0);
  const out: TrueTypeFont[] = [];
  for (const key of CJK_KEYS) {
    const wanted = missing.filter((cp) => (key === "kr") === isHangul(cp));
    if (wanted.length === 0) continue;
    const font = await loadCjkFont(key, now);
    if (!font) continue;
    if (wanted.some((cp) => font.cmap.has(cp))) out.push(font);
    missing = missing.filter((cp) => !font.cmap.has(cp));
  }
  return out;
}

/** The emoji fallback font when one of `chars` needs it and it can be loaded, else null. */
export async function loadEmojiFont(
  chars: Iterable<string>,
  now = Date.now(),
): Promise<TrueTypeFont | null> {
  const wanted = [...new Set(chars)].map((ch) => ch.codePointAt(0) ?? 0);
  if (wanted.length === 0) return null;
  const font = await loadCjkFont("emoji", now);
  return font && wanted.some((cp) => font.cmap.has(cp)) ? font : null;
}

/** Sets the CJK fonts of the document being rendered (empty for none). */
export function setDocumentCjkFonts(fonts: TrueTypeFont[]): void {
  documentCjkFonts = fonts;
}

/** The CJK fonts of the document being rendered. */
export function documentFallbackFonts(): TrueTypeFont[] {
  return documentCjkFonts;
}

/** Advance width of one character in 1/1000 em in `font` (Noto Sans by default), or null when it has no glyph for it. */
export function embeddedGlyphWidth(
  ch: string,
  isBold: boolean,
  font?: TrueTypeFont,
): number | null {
  const cp = ch.codePointAt(0) ?? 0;
  const fonts = font ? [font] : [embeddedFont(isBold), ...documentCjkFonts];
  for (const f of fonts) {
    const gid = f.cmap.get(cp);
    if (gid !== undefined) return Math.round((f.advances[gid] * 1000) / f.unitsPerEm);
  }
  return null;
}

/**
 * Collects the glyphs a document uses and writes the PDF font objects for them. Each glyph gets the
 * next character id (CID) the first time it is drawn, and the embedded subset font numbers its glyphs
 * the same way, so the font file holds only those glyphs.
 */
export class EmbeddedFontUse {
  /** [font index, glyph id in that font] by CID (CID 0 is the first font's .notdef). */
  private readonly order: Array<[number, number]> = [[0, 0]];
  private readonly cids = new Map<number, number>();
  /** The text each CID stands for (for the ToUnicode map). */
  private readonly unicode: string[] = [""];
  /** The font, then fallback fonts (CJK) for characters it has no glyph for. */
  private readonly fonts: TrueTypeFont[];
  constructor(
    readonly font: TrueTypeFont,
    fallbacks: readonly TrueTypeFont[] = [],
  ) {
    this.fonts = [font, ...fallbacks.filter((f) => f.unitsPerEm === font.unitsPerEm)];
  }

  /** `text` as a PDF hex string of CIDs. Characters without a glyph are left out. */
  encode(text: string): string {
    let hex = "";
    for (const ch of text) {
      const cp = ch === "\n" || ch === "\r" || ch === "\t" ? 0x20 : (ch.codePointAt(0) ?? 0);
      const f = this.fonts.findIndex((font) => font.cmap.has(cp));
      if (f < 0) continue;
      const gid = this.fonts[f].cmap.get(cp)!;
      let cid = this.cids.get(f * 0x10000 + gid);
      if (cid === undefined) {
        cid = this.order.push([f, gid]) - 1;
        this.cids.set(f * 0x10000 + gid, cid);
        this.unicode.push(String.fromCodePoint(cp));
      }
      hex += cid.toString(16).padStart(4, "0");
    }
    return `<${hex}>`;
  }

  /**
   * The PDF objects of this font: the Type0 font the page resources point at, and the objects it
   * refers to (CIDFontType2, descriptor, FontFile2, ToUnicode), which are numbered from `firstId`.
   */
  objects(firstId: number): { type0: string; rest: string[] } {
    const f = this.font;
    const scale = (v: number) => Math.round((v * 1000) / f.unitsPerEm);
    const used = this.fonts.slice(0, Math.max(...this.order.map(([i]) => i)) + 1);
    const tag = subsetTag(
      this.order.map(([i, g]) => i * 0x10000 + g),
      f.name,
    );
    const baseFont = `${tag}+${f.name}`;
    const file = subsetGlyphs(used, this.order);
    let fileBin = "";
    for (let off = 0; off < file.length; off += 0x8000) {
      fileBin += String.fromCharCode(...file.subarray(off, off + 0x8000));
    }
    const widths = `1 [${this.order
      .slice(1)
      .map(([i, g]) => scale(this.fonts[i].advances[g]))
      .join(" ")}]`;
    const hex = (n: number) => n.toString(16).padStart(4, "0").toUpperCase();
    // ToUnicode targets are UTF-16BE: a JS string's code units as they are.
    const utf16 = (s: string) => {
      let out = "";
      for (let i = 0; i < s.length; i++) out += hex(s.charCodeAt(i));
      return out;
    };
    const bfchars: string[] = [];
    for (let first = 1; first < this.order.length; first += 100) {
      const cids = Array.from(
        { length: Math.min(100, this.order.length - first) },
        (_, i) => first + i,
      );
      bfchars.push(
        `${cids.length} beginbfchar\n${cids.map((c) => `<${hex(c)}> <${utf16(this.unicode[c])}>`).join("\n")}\nendbfchar`,
      );
    }
    const cmap = [
      "/CIDInit /ProcSet findresource begin",
      "12 dict begin",
      "begincmap",
      "/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def",
      "/CMapName /Adobe-Identity-UCS def",
      "/CMapType 2 def",
      "1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange",
      ...bfchars,
      "endcmap",
      "CMapName currentdict /CMap defineresource pop",
      "end",
      "end",
    ].join("\n");
    const [cid, descriptor, fontFile, toUnicode] = [0, 1, 2, 3].map((i) => firstId + i);
    const bbox = [0, 1, 2, 3].map((k) =>
      used.reduce(
        (acc, font) => (k < 2 ? Math.min(acc, font.bbox[k]) : Math.max(acc, font.bbox[k])),
        f.bbox[k],
      ),
    );
    const bold = /Bold/.test(f.name);
    // FontDescriptor flags: FixedPitch (1), Serif (2), Nonsymbolic (32).
    const flags = 32 | (/Mono/.test(f.name) ? 1 : 0) | (/Serif/.test(f.name) ? 2 : 0);
    return {
      type0: `<< /Type /Font /Subtype /Type0 /BaseFont /${baseFont} /Encoding /Identity-H /DescendantFonts [${cid} 0 R] /ToUnicode ${toUnicode} 0 R >>`,
      rest: [
        `<< /Type /Font /Subtype /CIDFontType2 /BaseFont /${baseFont} /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor ${descriptor} 0 R /CIDToGIDMap /Identity /DW ${scale(f.advances[0])} /W [${widths}] >>`,
        `<< /Type /FontDescriptor /FontName /${baseFont} /Flags ${flags} /FontBBox [${bbox.map(scale).join(" ")}] /ItalicAngle ${f.italicAngle} /Ascent ${scale(f.ascent)} /Descent ${scale(f.descent)} /CapHeight ${scale(f.capHeight)} /StemV ${bold ? 140 : 80} /FontFile2 ${fontFile} 0 R >>`,
        `<< /Length ${file.length} /Length1 ${file.length} >>\nstream\n${fileBin}\nendstream`,
        `<< /Length ${cmap.length} >>\nstream\n${cmap}\nendstream`,
      ],
    };
  }
}

/** The six capital letters PDF subset fonts are prefixed with, from the glyphs used. */
function subsetTag(gids: number[], name: string): string {
  let h = 2166136261;
  for (const v of gids) h = Math.imul(h ^ v, 16777619) >>> 0;
  for (let i = 0; i < name.length; i++) h = Math.imul(h ^ name.charCodeAt(i), 16777619) >>> 0;
  let tag = "";
  for (let i = 0; i < 6; i++) {
    tag += String.fromCharCode(65 + (h % 26));
    h = Math.floor(h / 26);
  }
  return tag;
}
