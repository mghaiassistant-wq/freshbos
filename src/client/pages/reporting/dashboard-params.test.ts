import { describe, expect, it } from "vite-plus/test";
import { issuesFirst, spendingParams } from "./dashboard-utils";

const CAL = { month: 1, day: 1 };

describe("Spending's request for a period (#565)", () => {
  it("sends fiscal years and All Time by name, other ranges as dates", () => {
    expect(spendingParams("thisYear", "2026-05-14", CAL)).toEqual({
      spendingPeriod: "2026",
      key: "2026",
    });
    expect(spendingParams("lastYear", "2026-05-14", CAL).key).toBe("2025");
    expect(spendingParams("all", "2026-05-14", CAL).key).toBe("all");
    expect(spendingParams("thisQuarter", "2026-05-14", CAL)).toEqual({
      spendingStart: "2026-04-01",
      spendingEnd: "2026-06-30",
      key: "2026-04-01..2026-06-30",
    });
  });
});

describe("Bank Connections (#568)", () => {
  it("lists connections with issues first, otherwise in order", () => {
    const rows = [
      { id: 1, status: "active" },
      { id: 2, status: "login_required" },
      { id: 3, status: "manual" },
      { id: 4, status: "error" },
    ];
    expect(issuesFirst(rows).map((r) => r.id)).toEqual([2, 4, 1, 3]);
  });
});
