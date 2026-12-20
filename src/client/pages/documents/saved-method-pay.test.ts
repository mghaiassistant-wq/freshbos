/** #661: "Bank account ending 6789" has its own string, so "ending" agrees with "bank account". */
import { describe, expect, it } from "vite-plus/test";
import { documentTranslator } from "../../../shared/document-i18n";
import { savedMethodName } from "./saved-method-pay";

const bank = { kind: "bank" as const, brand: "bank", last4: "6789" };
const visa = { kind: "card" as const, brand: "visa", last4: "4242" };

describe("savedMethodName", () => {
  it("words a bank account with the bank account's own grammar", () => {
    expect(savedMethodName(documentTranslator("en"), bank)).toBe("Bank account ending 6789");
    expect(savedMethodName(documentTranslator("pt"), bank)).toBe(
      "Conta bancária terminada em 6789",
    );
    expect(savedMethodName(documentTranslator("ru"), bank)).toBe(
      "Банковский счёт, оканчивающийся на 6789",
    );
    expect(savedMethodName(documentTranslator("hr"), bank)).toBe(
      "Bankovni račun koji završava na 6789",
    );
    expect(savedMethodName(documentTranslator("en"), { ...bank, last4: "" })).toBe("Bank account");
  });
  it("leaves cards as they were", () => {
    expect(savedMethodName(documentTranslator("en"), visa)).toBe("Visa ending 4242");
    expect(savedMethodName(documentTranslator("ru"), visa)).toBe("Visa, оканчивающаяся на 4242");
  });
});
