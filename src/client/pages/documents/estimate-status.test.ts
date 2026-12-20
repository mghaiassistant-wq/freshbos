import { describe, expect, it } from "vite-plus/test";
import {
  canMarkEstimateAccepted,
  canMarkEstimateSent,
  estimateOfferChanged,
  isConvertedEstimate,
} from "./estimate-status";

describe("estimate status rules (#509)", () => {
  it("offers Mark as Sent only before the estimate is accepted or converted", () => {
    expect(canMarkEstimateSent({ uiStatus: "draft" })).toBe(true);
    expect(canMarkEstimateSent({ uiStatus: "viewed" })).toBe(true);
    expect(canMarkEstimateSent({ uiStatus: "accepted", accepted: true })).toBe(false);
    expect(canMarkEstimateSent({ uiStatus: "invoiced", invoiced: true })).toBe(false);
    expect(canMarkEstimateSent({ uiStatus: "sent", accepted: true })).toBe(false);
  });

  it("offers Convert and Mark as Accepted only before the estimate is converted (#690)", () => {
    expect(isConvertedEstimate({ uiStatus: "sent" })).toBe(false);
    expect(isConvertedEstimate({ uiStatus: "invoiced" })).toBe(true);
    expect(isConvertedEstimate({ status: "Invoiced" })).toBe(true);
    expect(isConvertedEstimate({ status: "6" })).toBe(true);
    expect(canMarkEstimateAccepted({ uiStatus: "sent" })).toBe(true);
    expect(canMarkEstimateAccepted({ status: "Accepted" })).toBe(false);
    expect(canMarkEstimateAccepted({ uiStatus: "invoiced", invoiced: true })).toBe(false);
  });

  it("tells an edit that changes the lines or total from one that doesn't", () => {
    const line = { name: "Design", qty: 10, rate: 100, taxPercent1: 13 };
    const before = { lines: [line], total: 1130 };
    expect(estimateOfferChanged(before, { lines: [{ ...line }], total: 1130 })).toBe(false);
    expect(
      estimateOfferChanged(before, { lines: [{ ...line, description: "New words" }], total: 1130 }),
    ).toBe(false);
    expect(estimateOfferChanged(before, { lines: [{ ...line, qty: 30 }], total: 3390 })).toBe(true);
    expect(
      estimateOfferChanged(before, { lines: [{ ...line, name: "Hosting" }], total: 1130 }),
    ).toBe(true);
    expect(estimateOfferChanged(before, { lines: [line, line], total: 1130 })).toBe(true);
  });
});
