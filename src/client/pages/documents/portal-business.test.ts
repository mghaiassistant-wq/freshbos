// A second business's public pages link to its own client portal (#751).
import { describe, expect, it } from "vite-plus/test";
import { shownBusiness } from "./portal-data";

describe("shownBusiness", () => {
  it("reads the business from a public document token", () => {
    expect(shownBusiness("/view/invoice/biz_0123456789.abcdef")).toBe("biz_0123456789");
    expect(shownBusiness("/view/estimate/biz_abcdefabcd.xyz")).toBe("biz_abcdefabcd");
    expect(shownBusiness("/sign/biz_0123456789.abc")).toBe("biz_0123456789");
  });

  it("is business #1 for a token without a business prefix", () => {
    expect(shownBusiness("/view/invoice/abcdef123456")).toBeNull();
    expect(shownBusiness("/view/invoice/nope.abcdef")).toBeNull();
    expect(shownBusiness("/view/invoice/%E0%A4%A")).toBeNull();
  });
});
