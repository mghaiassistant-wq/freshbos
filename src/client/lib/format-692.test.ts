/** #692: timestamps follow the business's date format; amounts with a code use the short symbol. */
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  formatDateText,
  formatDateTime,
  initials,
  moneyWithCode,
  setFormatDefaults,
} from "./format";

afterEach(() => setFormatDefaults({ locale: "en-US", currency: "USD", dateFormat: "" }));

describe("formatDateTime (#692)", () => {
  it("writes the local date in the chosen date format, then the time", () => {
    setFormatDefaults({ locale: "en-GB", currency: "GBP", dateFormat: "dd/mm/yyyy" });
    const local = new Date(2026, 11, 18, 15, 3).toISOString();
    expect(formatDateTime(local)).toMatch(/^18\/12\/2026, 15:03$/);
    setFormatDefaults({ locale: "en-US", dateFormat: "yyyy-mm-dd" });
    expect(formatDateTime(local)).toMatch(/^2026-12-18, 3:03\sPM$/);
    expect(formatDateTime("not a date")).toBe("not a date");
  });
});

describe("moneyWithCode (#692)", () => {
  it("doesn't write the currency twice in English (UK)", () => {
    expect(moneyWithCode(15152, "USD", "en-GB")).toBe("$15,152.00 USD");
    expect(moneyWithCode(15152, "USD", "en-US")).toBe("$15,152.00 USD");
    expect(moneyWithCode(40, "EUR", "en-US")).toBe("€40.00 EUR");
  });
});

describe("formatDateText (#761)", () => {
  it("writes a General Ledger row's date in the chosen date format and leaves other text alone", () => {
    setFormatDefaults({ locale: "en-US", dateFormat: "dd/mm/yyyy" });
    expect(formatDateText("2026-12-19")).toBe("19/12/2026");
    setFormatDefaults({ locale: "en-US", dateFormat: "" });
    expect(formatDateText("2026-12-19")).toBe("12/19/2026");
    expect(formatDateText("Total Cash — Cash")).toBe("Total Cash — Cash");
    expect(formatDateText("2026-12-19 note")).toBe("2026-12-19 note");
  });
});

describe("initials (#834)", () => {
  it("never cuts an emoji or an accented letter in half", () => {
    expect(initials("Jane Doe")).toBe("JD");
    expect(initials("Robin 🙂")).toBe("R🙂");
    expect(initials("👩‍💻")).toBe("👩‍💻");
    expect(initials("Élodie")).toBe("ÉL");
    expect(initials(" ")).toBe("?");
  });
});
