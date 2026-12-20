// The shared date field (#504): one labelled text box for a date in the business's format (#544)
// and a calendar button.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { fieldDateFormat } from "../../shared/field-date-format";
import { formatDate, setFormatDefaults } from "../lib/format";
import { DatePicker, parseTypedDate, typedDateProblem } from "./date-input";
import { Field } from "./form-bits";

const US = fieldDateFormat("en-US");
const GB = fieldDateFormat("en-GB");
const DE = fieldDateFormat("de-DE");
const CA = fieldDateFormat("en-CA");

describe("the business's date format", () => {
  it("writes dates as digits in the locale's order", () => {
    expect(US.format("2026-03-31")).toBe("03/31/2026");
    expect(US.pattern).toBe("MM/DD/YYYY");
    expect(GB.format("2026-03-31")).toBe("31/03/2026");
    expect(GB.pattern).toBe("DD/MM/YYYY");
    expect(DE.format("2026-03-31")).toBe("31.03.2026");
    expect(DE.pattern).toBe("DD.MM.YYYY");
    expect(CA.format("2026-03-31")).toBe("2026-03-31");
    expect(CA.pattern).toBe("YYYY-MM-DD");
    // An unknown locale falls back rather than throwing.
    expect(fieldDateFormat("not a locale").format("2026-03-31")).toBe("03/31/2026");
  });
});

describe("typed dates", () => {
  it("accepts a real calendar date in the business's format and normalizes it", () => {
    expect(parseTypedDate("12/31/2020", US)).toBe("2020-12-31");
    expect(parseTypedDate("1/5/2020", US)).toBe("2020-01-05");
    expect(parseTypedDate("31/12/2020", GB)).toBe("2020-12-31");
    expect(parseTypedDate("5/1/2020", GB)).toBe("2020-01-05");
    expect(parseTypedDate("31.12.2020", DE)).toBe("2020-12-31");
    expect(parseTypedDate("02/29/2024", US)).toBe("2024-02-29");
  });

  it("always accepts YYYY-MM-DD (and YYYY/M/D), whatever the format", () => {
    for (const fmt of [US, GB, DE, CA]) {
      expect(parseTypedDate("2020-12-31", fmt)).toBe("2020-12-31");
      expect(parseTypedDate(" 2020/1/5 ", fmt)).toBe("2020-01-05");
    }
  });

  it("refuses dates that don't exist and anything that isn't a date", () => {
    expect(parseTypedDate("2026-02-30", US)).toBeNull();
    expect(parseTypedDate("02/30/2026", US)).toBeNull();
    expect(parseTypedDate("30/02/2026", GB)).toBeNull();
    expect(parseTypedDate("02/29/2025", US)).toBeNull();
    expect(parseTypedDate("13/01/2026", US)).toBeNull();
    // A two-digit year is ambiguous: not taken.
    expect(parseTypedDate("12/31/20", US)).toBeNull();
    expect(parseTypedDate("12/31/2020", CA)).toBeNull();
    expect(parseTypedDate("", US)).toBeNull();
  });

  it("says why, in the API's words for an impossible date", () => {
    expect(typedDateProblem("2026-02-30", US)).toBe("2026-02-30 isn't a real date.");
    expect(typedDateProblem("02/30/2026", US)).toBe("02/30/2026 isn't a real date.");
    expect(typedDateProblem("next tuesday", US)).toBe(
      "Type the date as MM/DD/YYYY, like 03/31/2026, or as YYYY-MM-DD.",
    );
    expect(typedDateProblem("next tuesday", CA)).toBe(
      "Type the date as YYYY-MM-DD, like 2026-03-31.",
    );
    expect(typedDateProblem("02/28/2026", US)).toBeNull();
    expect(typedDateProblem("", US)).toBeNull();
  });
});

describe("DatePicker", () => {
  beforeEach(() => setFormatDefaults({ locale: "en-US", dateFormat: "" }));
  afterEach(() => setFormatDefaults({ locale: "en-US", dateFormat: "" }));

  it("uses the business's chosen Date Format over its locale's, in fields and lists (#586)", () => {
    setFormatDefaults({ locale: "en-US", dateFormat: "dd/mm/yyyy" });
    const html = renderToStaticMarkup(
      <DatePicker value="2026-03-31" onChange={() => {}} aria-label="Due Date" />,
    );
    expect(html).toContain('value="31/03/2026"');
    expect(html).toContain('placeholder="DD/MM/YYYY"');
    expect(parseTypedDate("31/03/2026")).toBe("2026-03-31");
    expect(formatDate("2026-03-31")).toBe("31/03/2026");
    setFormatDefaults({ dateFormat: "yyyy-mm-dd" });
    expect(formatDate("2026-03-31")).toBe("2026-03-31");
    setFormatDefaults({ dateFormat: "" });
    expect(formatDate("2026-03-31")).toBe("03/31/2026");
    // A document in a client's locale follows that locale only when the format is Automatic.
    expect(formatDate("2026-03-31", "fr-FR")).toBe("31/03/2026");
    setFormatDefaults({ dateFormat: "mm/dd/yyyy" });
    expect(formatDate("2026-03-31", "fr-FR")).toBe("03/31/2026");
  });

  it("shows the date in the business's format, with its pattern as the placeholder", () => {
    setFormatDefaults({ locale: "en-GB" });
    const html = renderToStaticMarkup(
      <DatePicker value="2026-03-31" onChange={() => {}} aria-label="Due Date" />,
    );
    expect(html).toContain('value="31/03/2026"');
    expect(html).toContain('placeholder="DD/MM/YYYY"');
  });

  it("is one text box and a Choose date button, with no part names of its own", () => {
    const html = renderToStaticMarkup(
      <DatePicker value="2026-03-31" onChange={() => {}} aria-label="Due Date" />,
    );
    expect(html).toContain('type="text"');
    expect(html).toContain('aria-label="Due Date"');
    expect(html).toContain('value="03/31/2026"');
    expect(html).toContain('placeholder="MM/DD/YYYY"');
    expect(html).toMatch(/<button[^>]*aria-label="Choose date"[^>]*aria-haspopup="dialog"/);
    expect(html).not.toContain('type="date"');
    expect(html).not.toMatch(/aria-label="(Year|Month|Day)"/);
  });

  it("is the control a Field labels (the text box comes before the button)", () => {
    const html = renderToStaticMarkup(
      <Field label="Payment Date" error="Choose a payment date.">
        <DatePicker value="" onChange={() => {}} />
      </Field>,
    );
    expect(html.indexOf("<input")).toBeLessThan(html.indexOf("<button"));
    expect(html).toContain('role="alert">Choose a payment date.</div>');
  });

  it("passes a caller's own invalid state and description to the text box", () => {
    const html = renderToStaticMarkup(
      <DatePicker
        value="2026-01-01"
        onChange={() => {}}
        aria-label="Due"
        aria-invalid
        aria-describedby="due-error"
      />,
    );
    expect(html).toContain('aria-invalid="true"');
    expect(html).toContain('aria-describedby="due-error"');
  });
});

describe("date fields", () => {
  const CLIENT = path.resolve(import.meta.dirname, "..");
  function sourceFiles(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return sourceFiles(full);
      return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [full] : [];
    });
  }

  it('use the shared DatePicker, not <input type="date">', () => {
    const found: string[] = [];
    for (const file of sourceFiles(CLIENT)) {
      readFileSync(file, "utf-8")
        .split("\n")
        .forEach((line, i) => {
          const code = line.trim();
          if (code.startsWith("*") || code.startsWith("//") || code.startsWith("/*")) return;
          if (/type\s*=\s*\{?\s*["'`]date["'`]/.test(line))
            found.push(`${path.relative(CLIENT, file)}:${i + 1}`);
        });
    }
    expect(found).toEqual([]);
  });
});
