/**
 * Regression guard for issue #69: invoice modals used bare <h2> titles and an
 * unstyled .modal-actions row, so their content sat flush against the card
 * edges (.modal itself has no padding; spacing comes from the
 * .modal-head / .modal-body / .modal-foot wrappers).
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";

function clientSources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return clientSources(full);
    return /\.(tsx|css)$/.test(entry.name) ? [full] : [];
  });
}

describe("modal markup", () => {
  const root = path.resolve(__dirname);
  const sources = clientSources(root).map((file) => ({
    file: path.relative(root, file),
    text: readFileSync(file, "utf-8"),
  }));

  it("does not use the legacy .modal-actions row anywhere", () => {
    const hits = sources
      .filter(({ text }) => text.includes("modal-actions"))
      .map(({ file }) => file);
    expect(hits).toEqual([]);
  });

  it("does not render a bare <h2> as a modal title", () => {
    const hits = sources
      .filter(({ text }) => /className="modal"[^>]*>\s*<h2>/.test(text))
      .map(({ file }) => file);
    expect(hits).toEqual([]);
  });

  // WCAG 2.1.2 / 2.4.3: a dialog needs role="dialog", a focus trap, Escape to close and focus
  // returned to its opener. DialogBox (form-bits.tsx) does all of that, so every .modal uses it.
  it("renders every .modal through DialogBox", () => {
    const hits = sources
      .filter(({ file }) => file.endsWith(".tsx") && !file.endsWith("form-bits.tsx"))
      .filter(({ text }) => /<div\s[^>]*className="modal"/.test(text))
      .map(({ file }) => file);
    expect(hits).toEqual([]);
  });

  // Issue #403: a dialog needs an accessible name. DialogBox takes aria-label / aria-labelledby,
  // else it is labelled by its first heading, so every <DialogBox> block needs one of those.
  it("gives every DialogBox an accessible name", () => {
    const hits: string[] = [];
    for (const { file, text } of sources) {
      if (!file.endsWith(".tsx") || file.endsWith("form-bits.tsx")) continue;
      for (const match of text.matchAll(/<DialogBox\b[\s\S]*?<\/DialogBox>/g)) {
        const block = match[0];
        const open = block.slice(0, block.indexOf(">", block.indexOf("onClose")) + 1);
        if (/aria-label(ledby)?=/.test(open) || /<h[1-4][\s>]/.test(block)) continue;
        hits.push(`${file}:${text.slice(0, match.index).split("\n").length}`);
      }
    }
    expect(hits).toEqual([]);
  });

  it("labels close buttons plainly as Close", () => {
    const hits = sources
      .filter(({ text }) => text.includes('aria-label="Close modal"'))
      .map(({ file }) => file);
    expect(hits).toEqual([]);
  });
});
