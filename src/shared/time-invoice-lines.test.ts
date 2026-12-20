import { describe, expect, it } from "vite-plus/test";
import { lineAmountMinor } from "./money";
import { blendedUnitCost, timeInvoiceLines } from "./time-invoice-lines";
import type { TimeInvoiceEntry } from "./time-invoice-lines";

const entry = (over: Partial<TimeInvoiceEntry>): TimeInvoiceEntry => ({
  sourceId: "1",
  projectSourceId: "p1",
  projectTitle: "Acme Website",
  groupKey: "s1",
  serviceName: "Design",
  rate: 120,
  rateSource: "service",
  hours: 1,
  date: "2026-11-02",
  note: "",
  ...over,
});

// A service-rate project: Design 1 h at 120 and Development 1 h at 140.
const serviceRateTime = [
  entry({ sourceId: "1" }),
  entry({
    sourceId: "2",
    groupKey: "s2",
    serviceName: "Development",
    rate: 140,
    date: "2026-11-03",
  }),
];

describe("timeInvoiceLines", () => {
  it("writes dates in the line text with the business's date format (#692)", () => {
    const dmy = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
    const simple = timeInvoiceLines("simple", [entry({})], "USD", dmy);
    expect(simple[0].description).toBe("1 time entry on 02/11/2026");
    const detailed = timeInvoiceLines("detailed", [entry({})], "USD", dmy);
    expect(detailed[0].description).toBe("Logged time on 02/11/2026");
  });

  it("detailed: one line per entry at its own rate", () => {
    const lines = timeInvoiceLines("detailed", serviceRateTime);
    expect(lines.map((l) => [l.name, l.qty, l.unitCost, l.amount])).toEqual([
      ["Acme Website — Design", 1, 120, 120],
      ["Acme Website — Development", 1, 140, 140],
    ]);
  });

  it("grouped: one line per service", () => {
    const lines = timeInvoiceLines("grouped", serviceRateTime);
    expect(lines.map((l) => [l.name, l.qty, l.unitCost, l.amount])).toEqual([
      ["Acme Website — Design", 1, 120, 120],
      ["Acme Website — Development", 1, 140, 140],
    ]);
  });

  it("simple: one line per project even when its time has several rates", () => {
    const lines = timeInvoiceLines("simple", serviceRateTime);
    expect(lines).toHaveLength(1);
    const [l] = lines;
    expect([l.name, l.qty, l.unitCost, l.amount, l.rateSource]).toEqual([
      "Acme Website",
      2,
      130,
      260,
      "blended",
    ]);
    expect(l.modernTimeEntries).toEqual(["1", "2"]);
    expect(l.description).toBe(
      "2 time entries from 2026-11-02 to 2026-11-03 (1 h × 120, 1 h × 140)",
    );
  });

  it("simple: a blended rate that isn't round still gives the exact sum", () => {
    // 0.3333 h × 140 = 46.66 and 1.5 h × 120 = 180: 226.66 over 1.8333 h.
    const lines = timeInvoiceLines("simple", [
      entry({ sourceId: "1", hours: 1.5 }),
      entry({ sourceId: "2", hours: 0.3333, rate: 140 }),
    ]);
    expect(lines).toHaveLength(1);
    const [l] = lines;
    expect(l.qty).toBe(1.8333);
    expect(l.amount).toBe(226.66);
    expect(lineAmountMinor(l.qty, l.unitCost)).toBe(22666);
  });

  it("simple: one rate keeps that rate and its source", () => {
    const lines = timeInvoiceLines("simple", [
      entry({ sourceId: "1", hours: 1.5, rateSource: "project" }),
      entry({ sourceId: "2", hours: 0.3333, groupKey: "s2", rateSource: "project" }),
    ]);
    expect(lines.map((l) => [l.qty, l.unitCost, l.amount, l.rateSource])).toEqual([
      [1.8333, 120, 220, "project"],
    ]);
    expect(lines[0].description).toBe("2 time entries on 2026-11-02");
  });

  it("simple: separate projects get separate lines", () => {
    const lines = timeInvoiceLines("simple", [
      entry({ sourceId: "1" }),
      entry({ sourceId: "2", projectSourceId: "p2", projectTitle: "Acme App" }),
      entry({ sourceId: "3", projectSourceId: null, projectTitle: "" }),
    ]);
    expect(lines.map((l) => l.name)).toEqual([
      "Acme Website",
      "Acme App",
      "Time Tracking Services",
    ]);
  });

  it("grouped: one service at two rates is still one line, listing the rates", () => {
    const lines = timeInvoiceLines("grouped", [
      entry({ sourceId: "1", note: "Sketches" }),
      entry({ sourceId: "2", rate: 100, rateSource: "team_member" }),
    ]);
    expect(lines).toHaveLength(1);
    expect([lines[0].qty, lines[0].unitCost, lines[0].amount]).toEqual([2, 110, 220]);
    expect(lines[0].description).toBe(
      "2026-11-02 · 1 h · Sketches\n2026-11-02 · 1 h\nRates: 1 h × 120, 1 h × 100",
    );
  });
});

describe("blendedUnitCost", () => {
  it("finds a 4-decimal rate that reproduces the amount", () => {
    expect(blendedUnitCost(2, 26000)).toBe(130);
    // A minute of 6-decimal hours (#763): 0.016667 h × 50 = 0.83.
    expect(blendedUnitCost(0.016667, 83)).not.toBeNull();
    const u = blendedUnitCost(3, 10000)!;
    expect(lineAmountMinor(3, u)).toBe(10000);
  });

  it("uses as few decimals as give the amount: ¥70.7, not ¥70.6667 (#763)", () => {
    // 1 h × ¥70 + 2 h × ¥71 = ¥212 over 3 h.
    expect(blendedUnitCost(3, 212, 0)).toBe(70.7);
    expect(blendedUnitCost(2, 213, 0)).toBe(106.5);
    expect(blendedUnitCost(4, 400, 0)).toBe(100);
    const lines = timeInvoiceLines(
      "simple",
      [entry({ sourceId: "1", hours: 1, rate: 70 }), entry({ sourceId: "2", hours: 2, rate: 71 })],
      "JPY",
    );
    expect([lines[0].qty, lines[0].unitCost, lines[0].amount]).toEqual([3, 70.7, 212]);
  });

  it("returns null when no 4-decimal rate fits, and for zero hours", () => {
    expect(blendedUnitCost(0, 100)).toBeNull();
    // 1000 h: each 0.0001 step of rate moves the amount by 10 cents, so 0.05 can't be hit.
    expect(blendedUnitCost(1000, 100005)).toBeNull();
  });

  it("falls back to quantity 1 at the amount when no blended rate fits", () => {
    const lines = timeInvoiceLines("simple", [
      entry({ sourceId: "1", hours: 500, rate: 100.0001 }),
      entry({ sourceId: "2", hours: 500.0001, rate: 120 }),
    ]);
    const [l] = lines;
    expect(lineAmountMinor(l.qty, l.unitCost) / 100).toBe(l.amount);
    expect(l.hours).toBe(1000.0001);
  });
});

describe("rates in line descriptions", () => {
  it("show a stored 3-decimal rate as is, so the description multiplies out", () => {
    const lines = timeInvoiceLines("simple", [
      entry({ sourceId: "1", rate: 75.555, hours: 1.5 }),
      entry({ sourceId: "2", rate: 120, hours: 1, date: "2026-11-03" }),
    ]);
    expect(lines[0].description).toContain("1.5 h × 75.555");
  });
});
