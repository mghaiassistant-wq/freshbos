import { describe, expect, it } from "vite-plus/test";
import { needsPositiveFlatPrice } from "./forms";

describe("needsPositiveFlatPrice", () => {
  it("allows saving an existing $0 flat-rate project when type and numeric price stay unchanged", () => {
    expect(
      needsPositiveFlatPrice("fixed_price", "0", { type: "fixed_price", fixedPrice: "0" }),
    ).toBe(false);
    expect(
      needsPositiveFlatPrice("fixed_price", "0.00", { type: "fixed_price", fixedPrice: "0" }),
    ).toBe(false);
    expect(
      needsPositiveFlatPrice("fixed_price", "", { type: "fixed_price", fixedPrice: "0" }),
    ).toBe(false);
  });

  it("requires a positive price when changing to flat or editing the price", () => {
    expect(
      needsPositiveFlatPrice("fixed_price", "0", { type: "hourly_rate", fixedPrice: "0" }),
    ).toBe(true);
    expect(
      needsPositiveFlatPrice("fixed_price", "-5", { type: "fixed_price", fixedPrice: "0" }),
    ).toBe(true);
    expect(
      needsPositiveFlatPrice("fixed_price", "0", { type: "fixed_price", fixedPrice: "500" }),
    ).toBe(true);
    expect(
      needsPositiveFlatPrice("fixed_price", "", { type: "fixed_price", fixedPrice: "500" }),
    ).toBe(true);
    expect(
      needsPositiveFlatPrice("hourly_rate", "0", { type: "fixed_price", fixedPrice: "0" }),
    ).toBe(false);
  });
});
