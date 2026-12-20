import { describe, expect, it } from "vite-plus/test";
import { canonicalUncategorized, foldUncategorized, isUncategorizedName } from "./uncategorized";

describe("one Uncategorized Expenses (#430)", () => {
  it("knows the Uncategorized names", () => {
    expect(isUncategorizedName("Uncategorized")).toBe(true);
    expect(isUncategorizedName(" uncategorised expenses ")).toBe(true);
    expect(isUncategorizedName("Office Supplies")).toBe(false);
  });

  it("ignores doubled and non-breaking spaces in the name (#763)", () => {
    expect(isUncategorizedName("UNCATEGORIZED  expenses")).toBe(true);
    expect(isUncategorizedName("Uncategorized\u00a0Expenses")).toBe(true);
    expect(isUncategorizedName("Uncategorized\tExpense")).toBe(true);
    expect(isUncategorizedName("Uncategorizedexpenses")).toBe(false);
  });

  it("picks the category named Uncategorized Expenses, never a deleted one", () => {
    const cats = [
      { sourceId: "a", category: "Uncategorized", visibilityState: 0 },
      { sourceId: "b", category: "Uncategorized Expenses", visibilityState: 1 },
      { sourceId: "c", category: "Uncategorized Expenses", visibilityState: 0 },
      { sourceId: "d", category: "Travel", visibilityState: 0 },
    ];
    expect(canonicalUncategorized(cats)?.sourceId).toBe("c");
    expect(canonicalUncategorized(cats.slice(0, 2))?.sourceId).toBe("a");
    expect(canonicalUncategorized([cats[3]])).toBeNull();
  });

  it("lists Uncategorized once in a picker and keeps a selected Uncategorized category", () => {
    const options = [
      { id: "a", name: "Uncategorized" },
      { id: "c", name: "Uncategorized Expenses" },
      { id: "d", name: "Travel" },
    ];
    const blank = foldUncategorized(
      options,
      (o) => o.name,
      (o) => o.id,
    );
    expect(blank.items).toEqual([{ id: "d", name: "Travel" }]);
    expect(blank.uncategorizedValue).toBe("");
    expect(blank.canonicalId).toBe("c");
    // An expense already in "Uncategorized" keeps it when saved unchanged.
    expect(
      foldUncategorized(
        options,
        (o) => o.name,
        (o) => o.id,
        "a",
      ).uncategorizedValue,
    ).toBe("a");
    expect(
      foldUncategorized(
        options,
        (o) => o.name,
        (o) => o.id,
        "d",
      ).uncategorizedValue,
    ).toBe("");
  });
});
