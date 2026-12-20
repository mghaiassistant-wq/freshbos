/**
 * For tests: the bytes of a PDF Freshbos wrote, as a "latin1" string with each text-showing operator's
 * glyph ids (`<0012001f…> Tj`) replaced by the text they stand for, through the font's ToUnicode map,
 * as a PDF string literal (`(Invoice \(EUR\)) Tj`). Tests can then look for document text with
 * `toContain`, as they could when the PDF used the standard fonts' WinAnsi strings.
 */
export function readablePdf(bytes: Uint8Array): string {
  const pdf = Buffer.from(bytes).toString("latin1");
  const objects = new Map<number, string>();
  for (const m of pdf.matchAll(/(?:^|\n)(\d+) 0 obj\n([\s\S]*?)\nendobj/g)) {
    objects.set(Number(m[1]), m[2]);
  }
  // Font resource name → CID → text. Every page shares the same /F1 and /F2.
  const fonts = new Map<string, Map<number, string>>();
  const page = [...objects.values()].find((o) => o.includes("/Type /Page "));
  for (const m of page?.matchAll(/\/(F\d) (\d+) 0 R/g) ?? []) {
    const font = objects.get(Number(m[2])) ?? "";
    const cmapRef = /\/ToUnicode (\d+) 0 R/.exec(font);
    const cmap = cmapRef ? (objects.get(Number(cmapRef[1])) ?? "") : "";
    const map = new Map<number, string>();
    for (const c of cmap.matchAll(/<([0-9A-F]{4})> <([0-9A-F]+)>/g)) {
      const units = c[2].match(/.{4}/g)!.map((h) => Number.parseInt(h, 16));
      map.set(Number.parseInt(c[1], 16), String.fromCharCode(...units));
    }
    fonts.set(m[1], map);
  }
  let font = new Map<number, string>();
  return pdf.replaceAll(/\/(F\d) ([\d.]+) Tf|<([0-9a-fA-F]*)> Tj/g, (match, name, _size, hex) => {
    if (name) {
      font = fonts.get(name) ?? new Map();
      return match;
    }
    let text = "";
    for (const h of (hex as string).match(/.{4}/g) ?? []) {
      text += font.get(Number.parseInt(h, 16)) ?? "\uFFFD";
    }
    return `(${text.replaceAll(/[\\()]/g, (c) => `\\${c}`)}) Tj`;
  });
}

/** A text run of a PDF Freshbos wrote, with its box in points (for layout tests). */
export type PdfTextBox = {
  page: number;
  text: string;
  x: number;
  y: number;
  width: number;
  fontSize: number;
  bold: boolean;
  /** The fill colour, as written ("0.118 0.161 0.231"). */
  color: string;
};

/**
 * For tests: every text run (`BT /F1 9.5 Tf … x y Td <…> Tj ET`) of a PDF Freshbos wrote, per page,
 * with its text and its width from the embedded font's /W widths, so a test can check that no two
 * runs overlap and that each stays on the page.
 */
export function pdfTextBoxes(bytes: Uint8Array): PdfTextBox[] {
  const pdf = Buffer.from(bytes).toString("latin1");
  const objects = new Map<number, string>();
  for (const m of pdf.matchAll(/(?:^|\n)(\d+) 0 obj\n([\s\S]*?)\nendobj/g)) {
    objects.set(Number(m[1]), m[2]);
  }
  const page = [...objects.values()].find((o) => o.includes("/Type /Page "));
  const fonts = new Map<string, { widths: number[]; dw: number; text: Map<number, string> }>();
  for (const m of page?.matchAll(/\/(F\d) (\d+) 0 R/g) ?? []) {
    const type0 = objects.get(Number(m[2])) ?? "";
    const cid = objects.get(Number(/\/DescendantFonts \[(\d+) 0 R\]/.exec(type0)?.[1])) ?? "";
    const widths = (/\/W \[\d+ \[([\d\s]*)\]\]/.exec(cid)?.[1] ?? "")
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map(Number);
    const dw = Number(/\/DW (\d+)/.exec(cid)?.[1] ?? 0);
    const cmapRef = /\/ToUnicode (\d+) 0 R/.exec(type0);
    const cmap = cmapRef ? (objects.get(Number(cmapRef[1])) ?? "") : "";
    const text = new Map<number, string>();
    for (const c of cmap.matchAll(/<([0-9A-F]{4})> <([0-9A-F]+)>/g)) {
      const units = c[2].match(/.{4}/g)!.map((h) => Number.parseInt(h, 16));
      text.set(Number.parseInt(c[1], 16), String.fromCharCode(...units));
    }
    fonts.set(m[1], { widths, dw, text });
  }
  const out: PdfTextBox[] = [];
  let pageNo = 0;
  for (const body of objects.values()) {
    if (!/\nstream\n/.test(body) || !body.includes(" Td <")) continue;
    pageNo += 1;
    for (const m of body.matchAll(
      /BT \/(F\d) ([\d.]+) Tf ([\d.]+ [\d.]+ [\d.]+) rg (-?[\d.]+) (-?[\d.]+) Td <([0-9a-fA-F]*)> Tj ET/g,
    )) {
      const font = fonts.get(m[1]);
      const fontSize = Number(m[2]);
      let units = 0;
      let text = "";
      for (const h of m[6].match(/.{4}/g) ?? []) {
        const cid = Number.parseInt(h, 16);
        units += cid >= 1 ? (font?.widths[cid - 1] ?? font?.dw ?? 0) : (font?.dw ?? 0);
        text += font?.text.get(cid) ?? "�";
      }
      out.push({
        page: pageNo,
        text,
        x: Number(m[4]),
        y: Number(m[5]),
        width: (units / 1000) * fontSize,
        fontSize,
        bold: m[1] === "F2",
        color: m[3],
      });
    }
  }
  return out;
}

/**
 * Pairs of text runs on the same page whose boxes (from the baseline, the descender to the cap
 * height) overlap by more than `slack` points both ways.
 */
export function overlappingTextBoxes(boxes: PdfTextBox[], slack = 0.5): Array<[string, string]> {
  const box = (b: PdfTextBox) => ({
    left: b.x,
    right: b.x + b.width,
    bottom: b.y - 0.21 * b.fontSize,
    top: b.y + 0.72 * b.fontSize,
  });
  const out: Array<[string, string]> = [];
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      if (boxes[i].page !== boxes[j].page) continue;
      const a = box(boxes[i]);
      const b = box(boxes[j]);
      const w = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const h = Math.min(a.top, b.top) - Math.max(a.bottom, b.bottom);
      if (w > slack && h > slack) out.push([boxes[i].text, boxes[j].text]);
    }
  }
  return out;
}
