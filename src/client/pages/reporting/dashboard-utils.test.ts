import { describe, expect, it } from "vite-plus/test";
import { compactNumber, niceTicks, outstandingScale } from "./dashboard-utils";

describe("niceTicks and outstandingScale", () => {
  it("shows only 0 when the outstanding total is 0", () => {
    const scale = outstandingScale(0, "en-US");
    expect(scale.max).toBe(1);
    expect(scale.markers).toEqual([{ val: 0, pct: 0, label: "0" }]);
  });

  it("uses 5 steps for 2.5 and 5 tops and 4 steps for 1 and 2 tops, omitting the top label", () => {
    expect(outstandingScale(2500, "en-US").markers.map((m) => m.label)).toEqual([
      "0",
      "500",
      "1K",
      "1.5K",
      "2K",
    ]);
    expect(outstandingScale(4000, "en-US").markers.map((m) => m.label)).toEqual([
      "0",
      "1K",
      "2K",
      "3K",
      "4K",
    ]);
    expect(outstandingScale(8953, "en-US").markers.map((m) => m.label)).toEqual([
      "0",
      "2.5K",
      "5K",
      "7.5K",
    ]);
    expect(outstandingScale(0.5, "en-US").markers.map((m) => m.label)).toEqual([
      "0",
      "0.25",
      "0.5",
      "0.75",
    ]);
  });

  it("never rounds a tick label away from its position across magnitudes and locales", () => {
    for (const locale of ["en-US", "de-DE", "fr-FR", "ja-JP"]) {
      for (let exp = 0; exp <= 7; exp += 1) {
        for (const mult of [1, 2, 2.5, 5]) {
          const { ticks } = niceTicks(mult * 10 ** exp);
          for (const val of ticks) {
            const label = compactNumber(val, locale);
            const exact = new Intl.NumberFormat(locale, {
              notation: "compact",
              maximumFractionDigits: 6,
            }).format(val);
            expect(label, `${locale} ${val}`).toBe(exact);
          }
        }
      }
    }
  });

  it("prints up to 2 decimals for half-scales like 1.25K", () => {
    expect(compactNumber(1250, "en-US")).toBe("1.25K");
    expect(compactNumber(3750, "en-US")).toBe("3.75K");
  });
});
