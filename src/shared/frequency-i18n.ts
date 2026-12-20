/**
 * A recurring template's frequency ("m", "2w", "y": FreshBooks' codes) in words, in the 15 document
 * languages: "monthly", "every 2 weeks", "mensuel", "alle 2 Wochen". Used by the agreement merge
 * field {{recurring.frequency}} (#361), which signers read in their own language.
 */
import { normalizeDocumentLanguage } from "./document-i18n";
import type { DocumentLanguage } from "./document-i18n";

type Unit = "d" | "w" | "m" | "y";
type Words = {
  /** Once a day, week, month, year. */
  one: Record<Unit, string>;
  /** "every {period}", where period is e.g. "2 months" in the language (Intl unit format). */
  every: string | ((unit: Unit) => string);
};

const WORDS: Record<DocumentLanguage, Words> = {
  en: {
    one: { d: "daily", w: "weekly", m: "monthly", y: "yearly" },
    every: "every {period}",
  },
  da: {
    one: { d: "dagligt", w: "ugentligt", m: "månedligt", y: "årligt" },
    every: "hver {period}",
  },
  de: {
    one: { d: "täglich", w: "wöchentlich", m: "monatlich", y: "jährlich" },
    every: "alle {period}",
  },
  el: {
    one: { d: "ημερησίως", w: "εβδομαδιαίως", m: "μηνιαίως", y: "ετησίως" },
    every: "κάθε {period}",
  },
  es: {
    one: { d: "diario", w: "semanal", m: "mensual", y: "anual" },
    every: "cada {period}",
  },
  et: {
    one: { d: "iga päev", w: "iga nädal", m: "iga kuu", y: "iga aasta" },
    every: "intervalliga {period}",
  },
  fr: {
    one: { d: "quotidien", w: "hebdomadaire", m: "mensuel", y: "annuel" },
    every: (unit) => (unit === "w" ? "toutes les {period}" : "tous les {period}"),
  },
  hr: {
    one: { d: "dnevno", w: "tjedno", m: "mjesečno", y: "godišnje" },
    every: "svakih {period}",
  },
  it: {
    one: { d: "giornaliero", w: "settimanale", m: "mensile", y: "annuale" },
    every: "ogni {period}",
  },
  nl: {
    one: { d: "dagelijks", w: "wekelijks", m: "maandelijks", y: "jaarlijks" },
    every: "om de {period}",
  },
  nb: {
    one: { d: "daglig", w: "ukentlig", m: "månedlig", y: "årlig" },
    every: "hver {period}",
  },
  pt: {
    one: { d: "diário", w: "semanal", m: "mensal", y: "anual" },
    every: "a cada {period}",
  },
  ro: {
    one: { d: "zilnic", w: "săptămânal", m: "lunar", y: "anual" },
    every: "la fiecare {period}",
  },
  ru: {
    one: { d: "ежедневно", w: "еженедельно", m: "ежемесячно", y: "ежегодно" },
    every: "каждые {period}",
  },
  sv: {
    one: { d: "dagligen", w: "varje vecka", m: "varje månad", y: "varje år" },
    every: "var {period}",
  },
};

const INTL_UNIT: Record<Unit, string> = { d: "day", w: "week", m: "month", y: "year" };

const FREQUENCY_NAMES: Record<string, string> = {
  daily: "d",
  weekly: "w",
  biweekly: "2w",
  monthly: "m",
  quarterly: "3m",
  "semi-annually": "6m",
  yearly: "y",
  annually: "y",
};

/** "m" → { count: 1, unit: "m" }; "2w" → { count: 2, unit: "w" }. Null when it isn't a frequency. */
function parse(code: string): { count: number; unit: Unit } | null {
  const trimmed = code.trim();
  const normal = FREQUENCY_NAMES[trimmed.toLowerCase()] ?? trimmed;
  const m = /^(\d*)\s*([dwmy])$/i.exec(normal);
  if (!m) return null;
  const count = Number(m[1] || 1);
  if (!Number.isFinite(count) || count < 1 || count > 366) return null;
  return { count, unit: m[2].toLowerCase() as Unit };
}

/**
 * A frequency code in words, in `language` (with `locale` for the number): "m" → "monthly",
 * "2w" → "every 2 weeks", in French "mensuel", "toutes les 2 semaines". Text that isn't a
 * frequency code is returned as it is.
 */
export function frequencyInWords(
  code: string | null | undefined,
  language: string | null | undefined,
  locale?: string,
): string {
  const raw = String(code ?? "").trim();
  if (!raw) return "";
  const parsed = parse(raw);
  if (!parsed) return raw;
  const words = WORDS[normalizeDocumentLanguage(language) ?? "en"] ?? WORDS.en;
  if (parsed.count === 1) return words.one[parsed.unit];
  let period: string;
  try {
    period = new Intl.NumberFormat(locale || language || "en", {
      style: "unit",
      unit: INTL_UNIT[parsed.unit],
      unitDisplay: "long",
    }).format(parsed.count);
  } catch {
    period = `${parsed.count} ${INTL_UNIT[parsed.unit]}s`;
  }
  const pattern = typeof words.every === "function" ? words.every(parsed.unit) : words.every;
  return pattern.replace("{period}", period);
}
