import { describe, expect, it } from "vite-plus/test";
import {
  DEFAULT_LAYOUT,
  isDefaultLayout,
  moveWidget,
  moveWidgetTo,
  normalizeLayout,
  readLegacyHidden,
} from "./dashboard-layout";

describe("dashboard layout (#567)", () => {
  it("fills in widgets added since the layout was saved, and drops unknown ones", () => {
    expect(normalizeLayout(null)).toEqual(DEFAULT_LAYOUT);
    const known = ["a", "b", "c", "d"];
    expect(normalizeLayout({ order: ["c", "gone", "a"], hidden: ["gone", "b"] }, known)).toEqual({
      order: ["c", "d", "a", "b"],
      hidden: ["b"],
    });
    expect(normalizeLayout({ order: ["d"] }, known).order).toEqual(["a", "b", "c", "d"]);
  });

  it("moves widgets up, down and onto another", () => {
    expect(moveWidget(["a", "b", "c"], "c", -1)).toEqual(["a", "c", "b"]);
    expect(moveWidget(["a", "b", "c"], "a", -1)).toEqual(["a", "b", "c"]);
    expect(moveWidgetTo(["a", "b", "c"], "a", "c")).toEqual(["b", "c", "a"]);
    expect(moveWidgetTo(["a", "b", "c"], "c", "a")).toEqual(["c", "a", "b"]);
  });

  it("knows the default and reads the old per-browser choice", () => {
    expect(isDefaultLayout(normalizeLayout(null))).toBe(true);
    expect(isDefaultLayout(normalizeLayout({ hidden: ["bank"] }))).toBe(false);
    const storage = (v: string | null) => ({ getItem: () => v });
    expect(readLegacyHidden(storage(null))).toBeNull();
    expect(readLegacyHidden(storage('{"bank":true,"pl":false}'))).toEqual(["bank"]);
    expect(readLegacyHidden(storage("not json"))).toBeNull();
  });
});
