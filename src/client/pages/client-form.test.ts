import { describe, expect, it } from "vite-plus/test";
import { clientFormErrors, newClientValues } from "./forms";

describe("new client form", () => {
  it("starts in the business currency and language (FreshBooks parity)", () => {
    expect(newClientValues({ currency: "EUR", locale: "fr-FR" })).toMatchObject({
      currencyCode: "EUR",
      language: "fr",
    });
    expect(newClientValues({ currency: "cad", locale: "en-CA" })).toMatchObject({
      currencyCode: "CAD",
      language: "en",
    });
  });
});

// Issue #416: client form errors are keyed by the field they're shown on.
describe("client form validation", () => {
  const base = newClientValues({ currency: "USD", locale: "en-US" });
  it("needs a name or a company, and a valid email when one is typed", () => {
    expect(clientFormErrors(base).name).toMatch(/name or company/);
    expect(clientFormErrors({ ...base, organization: "Acme Inc." })).toEqual({});
    expect(clientFormErrors({ ...base, firstName: "Jane", email: "jane@" })).toEqual({
      email: "Enter a valid email address, like jane@example.com.",
    });
    expect(clientFormErrors({ ...base, lastName: "Doe", email: "jane@example.com" })).toEqual({});
  });
});
