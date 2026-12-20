// The list table's sort headers, Advanced Search labels, failed loads and Delete wording (#523).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";
import { renderToStaticMarkup } from "react-dom/server";
import { ListTable, deleteConfirmMessage } from "./ListTable";

type Row = { id: string; name: string; amount: number };
const columns = [
  { key: "name", header: "Name", sortable: true, render: (r: Row) => r.name },
  { key: "amount", header: "Amount", sortable: true, render: (r: Row) => String(r.amount) },
  { key: "note", header: "Note", render: () => "" },
];

const render = (props: Partial<Parameters<typeof ListTable<Row>>[0]> = {}) =>
  renderToStaticMarkup(
    <ListTable<Row>
      title="All Things"
      rows={[{ id: "1", name: "Acme Inc.", amount: 5 }]}
      columns={columns}
      rowKey={(r) => r.id}
      {...props}
    />,
  );

describe("ListTable accessibility", () => {
  it("makes sortable headers buttons and marks the sorted one with aria-sort", () => {
    const html = render();
    expect(html).toMatch(
      /<th[^>]*aria-sort="descending"[^>]*><button type="button" class="th-sort th-active">Name/,
    );
    expect(html).toMatch(
      /<th[^>]*aria-sort="none"[^>]*><button type="button" class="th-sort">Amount/,
    );
    // A header that can't be sorted is plain text, with no aria-sort.
    expect(html).toMatch(/<th class=" "><span>Note<\/span><\/th>/);
  });

  it("says a failed load couldn't load, with Retry, instead of the empty state", () => {
    const html = render({ rows: [], loadError: new Error("500"), onRetry: () => {} });
    expect(html).toContain("Couldn&#x27;t load things.");
    expect(html).toContain(">Retry</button>");
    expect(html).not.toContain("No matching records found.");
  });

  it("shows the empty state when the load worked", () => {
    expect(render({ rows: [] })).toContain("No matching records found.");
  });
});

describe("row action pill on narrow touch screens (#542)", () => {
  const props = { onRowClick: () => {}, onEditRow: () => {}, onArchiveRow: () => {} };
  // The row's cells after the selection checkbox.
  const cellsOf = (html: string) => (html.match(/<td[\s\S]*?<\/td>/g) ?? []).slice(-3);

  it("puts the pill in the last cell on other screens", () => {
    const cells = cellsOf(render(props));
    expect(cells[2]).toContain("ui-row-hover-pill ui-row-hover-pill-last");
    expect(cells[0]).not.toContain("ui-row-hover-pill");
    expect(cells[1]).not.toContain("ui-row-hover-pill");
  });

  it("puts the one pill under the first cell on narrow touch screens", () => {
    const queries: string[] = [];
    const g = globalThis as { window?: unknown };
    g.window = {
      matchMedia: (q: string) => {
        queries.push(q);
        return { matches: q === "(hover: none) and (max-width: 640px)" };
      },
    };
    let cells: string[];
    try {
      cells = cellsOf(render(props));
    } finally {
      delete g.window;
    }
    expect(queries).toContain("(hover: none) and (max-width: 640px)");
    expect(cells[0]).toContain("ui-row-hover-pill ui-row-hover-pill-first");
    expect(cells[0]).toContain('title="Edit"');
    expect(cells[2]).not.toContain("ui-row-hover-pill");
    // Outside the Open button's label, so the button's name stays the row's text.
    expect(cells[0]).toMatch(
      /-label" style="display:contents">Acme Inc\.<\/span><div class="ui-row-hover-pill/,
    );
  });

  it("matches the styles.css touch breakpoint", () => {
    const css = readFileSync(new URL("../../styles.css", import.meta.url), "utf-8");
    expect(css).toContain("@media (hover: none)");
    expect(css).toMatch(/@media \(max-width: 640px\) \{\s*\.list-narrow-summary/);
  });

  it("lets the hidden row pill take the first click, not the badge under it (#717, #763)", () => {
    const css = readFileSync(new URL("../../styles.css", import.meta.url), "utf-8");
    const pill = css.match(/\n\.ui-row-hover-pill \{[^}]*\}/)?.[0] ?? "";
    expect(pill).toContain("opacity: 0");
    expect(pill).not.toContain("pointer-events: none");
  });
});

describe("deleteConfirmMessage", () => {
  it("says deleted rows can be restored when the list has a deleted view", () => {
    expect(deleteConfirmMessage(1, true)).toBe(
      "Delete this item? You can restore it from the deleted view.",
    );
    expect(deleteConfirmMessage(3, true)).toBe(
      "Delete 3 items? You can restore them from the deleted view.",
    );
    expect(deleteConfirmMessage(1, false)).toBe("Delete this item? This can't be undone.");
  });
});
