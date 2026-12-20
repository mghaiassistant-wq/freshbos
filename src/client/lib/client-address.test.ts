import { describe, expect, it } from "vite-plus/test";
import { shippingSameAsBilling } from "./client-address";

const billing = {
  p_street: "1 Example Street",
  p_city: "Springfield",
  p_province: "ON",
  p_code: "A1A 1A1",
  p_country: "Canada",
};

describe("shippingSameAsBilling", () => {
  it("is on when there's no shipping address", () => {
    expect(shippingSameAsBilling(billing)).toBe(true);
  });
  it("is on when the shipping address was copied from billing", () => {
    expect(
      shippingSameAsBilling({
        ...billing,
        s_street: "1 Example Street",
        s_street2: "",
        s_city: "Springfield",
        s_province: "ON",
        s_code: "A1A 1A1",
        s_country: "Canada",
      }),
    ).toBe(true);
  });
  it("is off when the shipping address differs", () => {
    expect(shippingSameAsBilling({ ...billing, s_street: "2 Shipping Road" })).toBe(false);
    expect(
      shippingSameAsBilling({
        ...billing,
        s_street: "1 Example Street",
        s_city: "Elsewhere",
      }),
    ).toBe(false);
  });
});
