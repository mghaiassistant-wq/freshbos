// Team Rates sends only the fields that changed (#680) and keeps a rate frozen at no rate unless
// the editor chooses the profile rate (#683).
import { describe, expect, it } from "vite-plus/test";
import { changedTeamRates } from "./project-rates-modals";
import type { ProjectTeamRateRow } from "./project-rates-modals";

const row = (over: Partial<ProjectTeamRateRow>): ProjectTeamRateRow => ({
  userSourceId: "u1",
  name: "Sam Example",
  status: "Active",
  assigned: true,
  profileBillableRate: 80,
  profileCostRate: 30,
  billableRate: null,
  costRate: null,
  ...over,
});

describe("changedTeamRates", () => {
  it("doesn't send an unchanged 3-decimal rate next to a changed cost rate (#680)", () => {
    const rows = [row({ billableRate: 75.555, costRate: 40 })];
    expect(changedTeamRates(rows, { u1: { billable: "75.555", cost: "41" } })).toEqual([
      { userSourceId: "u1", costRate: "41" },
    ]);
    expect(changedTeamRates(rows, { u1: { billable: "75.555", cost: "40" } })).toEqual([]);
  });

  it("clears a project rate back to the profile rate when the field is emptied", () => {
    expect(
      changedTeamRates([row({ billableRate: 95 })], { u1: { billable: "", cost: "" } }),
    ).toEqual([{ userSourceId: "u1", billableRate: null }]);
  });

  it("keeps a rate frozen at no rate unless Use profile rate is chosen (#683)", () => {
    const rows = [row({ billableRate: 0 })];
    expect(changedTeamRates(rows, { u1: { billable: "", cost: "" } })).toEqual([]);
    expect(
      changedTeamRates(rows, { u1: { billable: "", cost: "", profileBillable: true } }),
    ).toEqual([{ userSourceId: "u1", billableRate: null }]);
    expect(changedTeamRates(rows, { u1: { billable: "60", cost: "" } })).toEqual([
      { userSourceId: "u1", billableRate: "60" },
    ]);
  });
});
