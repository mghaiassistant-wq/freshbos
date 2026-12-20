import { describe, expect, it } from "vite-plus/test";
import {
  allMatchingSelection,
  emptySelection,
  isSelected,
  selectedCount,
  selectedRowsOf,
  staleSelectionMessage,
  toggleRows,
} from "./list-selection";

type Row = { id: string };
const key = (r: Row) => r.id;
const rows = (n: number, from = 1): Row[] =>
  Array.from({ length: n }, (_, i) => ({ id: `r${from + i}` }));
const page = (list: Row[]) => new Map(list.map((r) => [r.id, r]));

describe("server list selection", () => {
  it("keeps rows ticked on several pages", () => {
    let sel = toggleRows(emptySelection<Row>(), ["r1", "r2"], true, page(rows(3)));
    sel = toggleRows(sel, ["r31"], true, page(rows(3, 31)));
    expect(selectedCount(sel)).toBe(3);
    expect(selectedRowsOf(sel, key).map(key)).toEqual(["r1", "r2", "r31"]);
    sel = toggleRows(sel, ["r2"], false, page(rows(3)));
    expect(isSelected(sel, "r2")).toBe(false);
    expect(selectedCount(sel)).toBe(2);
  });

  it("unticking one row after Select all keeps every other matching row (all except these)", () => {
    const all = rows(65);
    let sel = allMatchingSelection(all, key);
    expect(selectedCount(sel)).toBe(65);
    sel = toggleRows(sel, ["r1"], false, page(all.slice(0, 30)));
    expect(selectedCount(sel)).toBe(64);
    // Rows on other pages still read as ticked, and are in the selection.
    expect(isSelected(sel, "r40")).toBe(true);
    expect(isSelected(sel, "r1")).toBe(false);
    expect(selectedRowsOf(sel, key)).toHaveLength(64);
    expect(selectedRowsOf(sel, key).some((r) => r.id === "r1")).toBe(false);
    // Ticking it again brings it back.
    sel = toggleRows(sel, ["r1"], true, page(all.slice(0, 30)));
    expect(selectedCount(sel)).toBe(65);
  });

  it("unticking a whole page after Select all leaves the other pages", () => {
    const all = rows(65);
    let sel = allMatchingSelection(all, key);
    sel = toggleRows(sel, all.slice(30, 60).map(key), false, page(all.slice(30, 60)));
    expect(selectedCount(sel)).toBe(35);
  });

  it("is empty once every row is unticked", () => {
    const all = rows(2);
    let sel = allMatchingSelection(all, key);
    sel = toggleRows(sel, ["r1", "r2"], false, page(all));
    expect(sel.kind).toBe("some");
    expect(selectedCount(sel)).toBe(0);
  });

  it("a row not in the Select all answer is not selected", () => {
    const sel = allMatchingSelection(rows(3), key);
    expect(isSelected(sel, "r99")).toBe(false);
  });

  it("refuses when the list changed since Select all", () => {
    const keys = new Set(["a", "b", "c"]);
    expect(staleSelectionMessage(keys, ["c", "b", "a"])).toBeNull();
    expect(staleSelectionMessage(keys, ["a", "b"])).toMatch(/changed since you selected all 3/);
    // Same count, different rows.
    expect(staleSelectionMessage(keys, ["a", "b", "d"])).toMatch(/3 match now/);
  });
});
