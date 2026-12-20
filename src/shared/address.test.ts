import { describe, expect, it } from "vite-plus/test";
import { addressCityLine, addressLines, clientAddress, documentAddress } from "./address";

const full = {
  street: "100 Example St",
  street2: "Suite 200",
  city: "Springfield",
  province: "ON",
  postalCode: "00000",
  country: "CA",
};

describe("addressLines", () => {
  it("prints every part: both street lines, city/province/postal code, and the country by name", () => {
    expect(addressLines(full)).toEqual([
      "100 Example St",
      "Suite 200",
      "Springfield, ON 00000",
      "Canada",
    ]);
  });

  it("leaves out empty parts", () => {
    expect(addressLines({ street: " ", city: "Springfield", postalCode: "00000" })).toEqual([
      "Springfield 00000",
    ]);
    expect(addressLines({})).toEqual([]);
    expect(addressCityLine({ province: "ON" })).toBe("ON");
  });
});

describe("documentAddress", () => {
  it("reads the postal code as `code` (database) or `postalCode` (portal payload)", () => {
    expect(documentAddress({ code: "00000" }).postalCode).toBe("00000");
    expect(documentAddress({ postalCode: "00000", code: "" }).postalCode).toBe("00000");
  });

  it("fills missing parts from the client", () => {
    const client = {
      pStreet: "1 Other Rd",
      pStreet2: "Unit 5",
      pCity: "Shelbyville",
      pCode: "11111",
    };
    expect(documentAddress({ street: "100 Example St", street2: "" }, client)).toMatchObject({
      street: "100 Example St",
      street2: "Unit 5",
      city: "Shelbyville",
      postalCode: "11111",
    });
    expect(clientAddress(client).street2).toBe("Unit 5");
  });
});
