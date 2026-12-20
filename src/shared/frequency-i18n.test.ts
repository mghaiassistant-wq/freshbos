import { describe, expect, it } from "vite-plus/test";
import { DOCUMENT_LANGUAGES } from "./document-i18n";
import { frequencyInWords as inWords } from "./frequency-i18n";

/** Intl puts a no-break space between the number and the unit in some languages. */
const frequencyInWords = (...args: Parameters<typeof inWords>) =>
  inWords(...args).replaceAll(/[\u00a0\u202f]/g, " ");

describe("frequencyInWords", () => {
  it("says a frequency code in words, in the document's language", () => {
    expect(frequencyInWords("m", "en")).toBe("monthly");
    expect(frequencyInWords("y", "en")).toBe("yearly");
    expect(frequencyInWords("2w", "en", "en-US")).toBe("every 2 weeks");
    expect(frequencyInWords("3m", "en", "en-US")).toBe("every 3 months");
    expect(frequencyInWords("m", "fr")).toBe("mensuel");
    expect(frequencyInWords("2w", "fr", "fr-FR")).toBe("toutes les 2 semaines");
    expect(frequencyInWords("3m", "fr", "fr-FR")).toBe("tous les 3 mois");
    expect(frequencyInWords("2w", "de", "de-DE")).toBe("alle 2 Wochen");
    expect(frequencyInWords("monthly", "de")).toBe("monatlich");
  });

  it("has words for every language, and leaves other text alone", () => {
    for (const lang of DOCUMENT_LANGUAGES) {
      expect(frequencyInWords("w", lang)).not.toBe("w");
      expect(frequencyInWords("6m", lang)).toMatch(/6/);
    }
    expect(frequencyInWords("", "en")).toBe("");
    expect(frequencyInWords("whenever", "en")).toBe("whenever");
  });
});
