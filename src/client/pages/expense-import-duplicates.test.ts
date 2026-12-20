// Import Expenses from CSV: which rows the preview marks and skips by default (#338).
import { describe, expect, it } from "vite-plus/test";
import { importRowChecks } from "./expense-import-duplicates";
import type { DuplicateHit } from "../components/duplicate-expense-check";
import type { DuplicateCandidate } from "../../shared/expense-duplicates";

const row = (over: Partial<DuplicateCandidate> = {}): DuplicateCandidate => ({
  date: "2027-03-03",
  amountMinor: 2500,
  currency: "USD",
  vendor: "Acme Inc.",
  ...over,
});

const hit = (score: number): DuplicateHit => ({
  sourceId: "expense-1",
  kind: "expense",
  score,
  reasons: ["Same amount"],
  date: "2027-03-03",
  amount: "25.00",
  currencyCode: "USD",
  vendor: "Acme Inc.",
  fromBank: false,
  bankMatched: false,
});

describe("the import preview's duplicate marks", () => {
  it("skips high-confidence matches by default and keeps the rest ticked", () => {
    const checks = importRowChecks(
      [row(), row({ amountMinor: 100 }), row({ amountMinor: 200 }), row({ amountMinor: 300 })],
      [[hit(100)], [hit(75)], [], []],
      "balanced",
    );
    expect(checks.map((c) => [c.score, c.skipByDefault])).toEqual([
      [100, true],
      [75, false],
      [0, false],
      [0, false],
    ]);
  });

  it("marks a row that repeats an earlier row of the file", () => {
    const checks = importRowChecks(
      [row(), row({ vendor: "Initech" }), row()],
      [[], [], []],
      "balanced",
    );
    expect(checks[0].inFile).toBeNull();
    expect(checks[1].inFile).toBeNull();
    expect(checks[2].inFile).toMatchObject({ index: 0, score: 100 });
    expect(checks[2].skipByDefault).toBe(true);
  });

  it("marks nothing when duplicate detection is off", () => {
    const checks = importRowChecks([row(), row()], [[hit(100)], []], "off");
    expect(checks.every((c) => c.score === 0 && !c.skipByDefault && c.inFile === null)).toBe(true);
  });
});
