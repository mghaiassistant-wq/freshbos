import { describe, expect, it } from "vite-plus/test";
import { DEFAULT_ACCENT, fiscalYearEndForMonth, isValidHex } from "./options";

describe("Brand accent colour", () => {
  it("defaults to a hex colour the form accepts and PDFs can draw (not a CSS variable)", () => {
    expect(isValidHex(DEFAULT_ACCENT)).toBe(true);
  });
});

describe("Fiscal year end month change", () => {
  it("keeps a month end a month end, and other days when the month has them", () => {
    expect(fiscalYearEndForMonth({ month: "June", day: 30 }, "December")).toBe("December 31");
    expect(fiscalYearEndForMonth({ month: "December", day: 31 }, "June")).toBe("June 30");
    expect(fiscalYearEndForMonth({ month: "December", day: 31 }, "February")).toBe("February 28");
    expect(fiscalYearEndForMonth({ month: "February", day: 28 }, "March")).toBe("March 31");
    expect(fiscalYearEndForMonth({ month: "December", day: 15 }, "June")).toBe("June 15");
    expect(fiscalYearEndForMonth({ month: "December", day: 30 }, "February")).toBe("February 29");
  });
});
