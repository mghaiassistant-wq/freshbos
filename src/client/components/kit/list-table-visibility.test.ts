// ListTable reads a stored visibilityState in the server's terms (R5 payments bug 5).
import { describe, expect, it } from "vite-plus/test";
import { pluralLabel, tableVisibility } from "./ListTable";

describe("tableVisibility", () => {
  it("maps the server's 1 deleted / 2 archived to the table's archived and deleted views", () => {
    expect(tableVisibility(0)).toBe(0);
    expect(tableVisibility(null)).toBe(0);
    expect(tableVisibility(1)).toBe(2);
    expect(tableVisibility("1")).toBe(2);
    expect(tableVisibility(2)).toBe(1);
  });
});

describe("pluralLabel", () => {
  it("writes the All option of a filter in good English", () => {
    expect(pluralLabel("Currency")).toBe("Currencies");
    expect(pluralLabel("Status")).toBe("Statuses");
    expect(pluralLabel("Type")).toBe("Types");
    expect(pluralLabel("Day")).toBe("Days");
  });
});
