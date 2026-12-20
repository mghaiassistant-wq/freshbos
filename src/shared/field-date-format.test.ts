import { describe, expect, it } from "vite-plus/test";
import {
  fieldDateFormat,
  formatBusinessDate,
  normalizeDateFormat,
  parseFieldDate,
} from "./field-date-format";

describe("business date format (#586)", () => {
  it("takes FreshBooks' date formats and treats anything else as Automatic", () => {
    expect(normalizeDateFormat("mm/dd/yyyy")).toBe("mm/dd/yyyy");
    expect(normalizeDateFormat(" DD/MM/YYYY ")).toBe("dd/mm/yyyy");
    expect(normalizeDateFormat("yyyy-mm-dd")).toBe("yyyy-mm-dd");
    expect(normalizeDateFormat("")).toBe("");
    expect(normalizeDateFormat("dd.mm.yy")).toBe("");
    expect(normalizeDateFormat(null)).toBe("");
  });

  it("writes and reads a chosen format whatever the locale", () => {
    const gb = fieldDateFormat("en-US", "dd/mm/yyyy");
    expect(gb.pattern).toBe("DD/MM/YYYY");
    expect(gb.format("2026-03-31")).toBe("31/03/2026");
    expect(parseFieldDate("31/3/2026", gb)).toBe("2026-03-31");
    const iso = fieldDateFormat("de-DE", "yyyy-mm-dd");
    expect(iso.pattern).toBe("YYYY-MM-DD");
    expect(iso.format("2026-03-31")).toBe("2026-03-31");
    expect(fieldDateFormat("en-GB", "mm/dd/yyyy").format("2026-03-31")).toBe("03/31/2026");
  });

  it("follows the locale when Automatic, and formats stored timestamps by their date", () => {
    expect(formatBusinessDate("2026-03-31", "en-GB", "")).toBe("31/03/2026");
    expect(formatBusinessDate("2026-03-31", "de-DE")).toBe("31.03.2026");
    expect(formatBusinessDate("2026-03-31T10:00:00Z", "en-US", "dd/mm/yyyy")).toBe("31/03/2026");
    expect(formatBusinessDate("", "en-US")).toBe("");
    expect(formatBusinessDate("soon", "en-US")).toBe("soon");
  });
});
