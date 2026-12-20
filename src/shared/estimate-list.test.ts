import { describe, expect, it } from "vite-plus/test";
import { sortEstimateList } from "./estimate-list";
import type { EstimateListRow } from "./estimate-list";

const row = (sourceId: string, clientName: string): EstimateListRow => ({
  sourceId,
  clientSourceId: null,
  clientName,
  estimateNumber: sourceId,
  description: "",
  status: "Draft",
  amount: "100",
  currencyCode: "USD",
  createDate: "2026-02-01",
  updatedAt: null,
  proposal: false,
  visibilityState: 0,
});

describe("sortEstimateList", () => {
  it("sorts clients without regard to case", () => {
    const rows = [row("1", "Umbrella Labs"), row("2", "acme lowercase co"), row("3", "Globex")];
    expect(sortEstimateList(rows, "client", 1).map((r) => r.clientName)).toEqual([
      "acme lowercase co",
      "Globex",
      "Umbrella Labs",
    ]);
  });
});
