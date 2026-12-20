import { describe, expect, it } from "vite-plus/test";
import { AGREEMENT_STRINGS, DOCUMENT_LANGUAGES, agreementTranslator } from "./agreement-i18n";
import { embeddedFontCanDraw } from "../server/services/pdf-font";

const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

/** Characters the binary PDF's standard fonts (WinAnsiEncoding) can draw. */
function isWinAnsi(text: string): boolean {
  const extras = "€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ";
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    const ok =
      (code >= 0x20 && code <= 0x7e) || (code >= 0xa0 && code <= 0xff) || extras.includes(text[i]);
    if (!ok) return false;
  }
  return true;
}

/** Languages whose text needs the PDF's embedded font (Noto Sans) instead of the standard fonts. */
const EMBEDDED_FONT_LANGUAGES = ["el", "et", "hr", "ro", "ru"];

describe("agreement translations", () => {
  const english = AGREEMENT_STRINGS.en;
  const keys = Object.keys(english);

  it.each(DOCUMENT_LANGUAGES)("%s has every key, filled in, with the same placeholders", (lang) => {
    const dict = AGREEMENT_STRINGS[lang] as Record<string, string>;
    expect(Object.keys(dict).sort()).toEqual([...keys].sort());
    for (const key of keys) {
      expect(dict[key]?.trim(), `${lang}.${key}`).toBeTruthy();
      expect(placeholders(dict[key]), `${lang}.${key}`).toEqual(
        placeholders(english[key as keyof typeof english]),
      );
    }
  });

  it.each(DOCUMENT_LANGUAGES)("%s can be drawn by the PDF fonts", (lang) => {
    for (const [key, text] of Object.entries(AGREEMENT_STRINGS[lang])) {
      // Every string must be drawable by the embedded font; the Western European languages also by
      // the standard fonts, so their PDFs stay small (nothing embedded).
      expect(embeddedFontCanDraw(text), `${lang}.${key}: ${text}`).toBe(true);
      if (!EMBEDDED_FONT_LANGUAGES.includes(lang)) {
        expect(isWinAnsi(text), `${lang}.${key}: ${text}`).toBe(true);
      }
    }
  });

  it("uses the standard Romanian letters with a comma below (ș, ț), not a cedilla", () => {
    for (const [key, text] of Object.entries(AGREEMENT_STRINGS.ro)) {
      expect(text, `ro.${key}`).not.toMatch(/[şţŞŢ]/);
    }
  });

  it("is translated, not copied from English", () => {
    for (const lang of DOCUMENT_LANGUAGES.filter((l) => l !== "en")) {
      expect(AGREEMENT_STRINGS[lang], lang).not.toBe(english);
      expect(agreementTranslator(lang)("reviewAndSign"), lang).not.toBe("Review and sign");
    }
  });

  it("fills placeholders and falls back to English for unknown languages", () => {
    expect(agreementTranslator("en")("agreementNo", { number: "0042" })).toBe("Agreement 0042");
    expect(agreementTranslator("de")("agreementNo", { number: "0042" })).toBe("Vereinbarung 0042");
    expect(
      agreementTranslator("en")("eventSent", { name: "Jane", email: "jane@example.com" }),
    ).toBe("Sent to Jane <jane@example.com>");
    expect(agreementTranslator("xx")("agreement")).toBe("Agreement");
    expect(agreementTranslator(null)("agreement")).toBe("Agreement");
  });

  it("resolves a regional code to its language", () => {
    expect(agreementTranslator("fr-CA")("sign")).toBe("Signer");
    expect(agreementTranslator("fr-CA")("signedOn", { date: "1 mars 2026" })).toBe(
      "Signé le 1 mars 2026",
    );
  });

  it('elides French "de" before a name that starts with a vowel', () => {
    const fr = agreementTranslator("fr");
    expect(fr("awaitingCountersign", { business: "Acme Studio" })).toBe(
      "Signé. En attente de la contresignature d'Acme Studio.",
    );
    expect(fr("awaitingCountersign", { business: "Globex" })).toBe(
      "Signé. En attente de la contresignature de Globex.",
    );
  });
});
