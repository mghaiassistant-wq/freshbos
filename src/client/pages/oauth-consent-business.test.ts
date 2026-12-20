// The consent screen names the business an app connects to (#755).
import { describe, expect, it } from "vite-plus/test";
import { consentBusiness } from "./oauth-consent";

const list = [
  {
    businessId: "biz_aaaaaaaaaa",
    name: "Acme Inc.",
    primary: true,
    status: "active" as const,
    roleLabel: "Owner",
    current: true,
  },
  {
    businessId: "biz_bbbbbbbbbb",
    name: "Globex Ltd.",
    primary: false,
    status: "active" as const,
    roleLabel: "Owner",
    current: false,
  },
];

describe("consentBusiness", () => {
  it("reads the business from the requested MCP endpoint", () => {
    expect(consentBusiness("https://books.example.com/api/mcp/biz_bbbbbbbbbb", list)?.name).toBe(
      "Globex Ltd.",
    );
    expect(consentBusiness("https://books.example.com/api/mcp", list)?.name).toBe("Acme Inc.");
    expect(consentBusiness(null, list)?.name).toBe("Acme Inc.");
    expect(consentBusiness("https://books.example.com/api/mcp/biz_cccccccccc", list)).toBeNull();
  });
});
