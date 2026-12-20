// More decimals than an amount or rate keeps are refused with a 400, never rounded away (#717).
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../../db/schema";
import { createTestApp } from "../test-utils";
import { lateFeeProblem } from "../../shared/late-payments";
import { createTypedResource, withStoredAmounts } from "./resources";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

function setup(baseCurrency = "USD") {
  t = createTestApp();
  t.db
    .insert(schema.businessSettings)
    .values({ businessSourceId: "b1", companyName: "Acme Inc.", baseCurrency, rawJson: {} })
    .run();
  const db = t.db;
  const client = createTypedResource(db, "clients", {
    organization: "Globex",
    email: "jane@example.com",
  }) as Record<string, any>;
  const invoice = (extra: Record<string, unknown>) =>
    createTypedResource(db, "invoices", {
      clientSourceId: client.sourceId,
      status: "draft",
      lines: [{ name: "Work", qty: 1, unitCost: 100 }],
      ...extra,
    });
  return { db, invoice };
}

describe("over-precision amounts (#717)", () => {
  it("refuses a line rate with more than 4 decimals, and keeps one with 4", () => {
    const { invoice } = setup();
    expect(() => invoice({ lines: [{ name: "Work", qty: 1, unitCost: "10.12345" }] })).toThrow(
      /4 decimal places/,
    );
    expect(invoice({ lines: [{ name: "Work", qty: 1, unitCost: "10.1234" }] })).toBeTruthy();
  });

  it("refuses a discount, deposit or installment amount with more decimals than the currency", () => {
    const { invoice } = setup();
    expect(() => invoice({ discountTotal: "10.005" })).toThrow(/2 decimal places/);
    expect(() => invoice({ depositAmount: "10.005" })).toThrow(/2 decimal places/);
    expect(invoice({ discountTotal: "10.50", depositAmount: "20.25" })).toBeTruthy();
  });

  it("refuses expense, bill and item amounts with too many decimals", () => {
    const { db } = setup();
    expect(() => createTypedResource(db, "expenses", { vendor: "Acme", amount: "77.777" })).toThrow(
      /2 decimal places/,
    );
    const vendor = createTypedResource(db, "billVendors", { name: "Acme Supplies" }) as Record<
      string,
      any
    >;
    expect(() =>
      createTypedResource(db, "bills", {
        vendor: vendor.sourceId,
        lines: [{ description: "Paper", rate: "1.23456", quantity: 1 }],
      }),
    ).toThrow(/4 decimal places/);
    expect(() => createTypedResource(db, "items", { name: "Widget", unitCost: "3.12345" })).toThrow(
      /4 decimal places/,
    );
  });

  it("keeps a three-decimal currency's fils", () => {
    const { db } = setup("KWD");
    expect(
      createTypedResource(db, "expenses", { vendor: "Acme", amount: "1.250", currencyCode: "KWD" }),
    ).toBeTruthy();
    expect(() =>
      createTypedResource(db, "expenses", {
        vendor: "Acme",
        amount: "1.2505",
        currencyCode: "KWD",
      }),
    ).toThrow(/3 decimal places/);
  });

  it("refuses a flat late fee with more decimals than the currency keeps (#804)", () => {
    const { invoice } = setup();
    const flat = (value: string) => ({ enabled: true, type: "flat", value, days: 7 });
    expect(() => invoice({ lateFee: flat("10.005") })).toThrow(/Late fee: .*2 decimal places/);
    expect(invoice({ lateFee: flat("10.50") })).toBeTruthy();
    // A percent fee keeps its 4 decimals.
    expect(
      invoice({ lateFee: { enabled: true, type: "percent", value: "1.2345", days: 7 } }),
    ).toBeTruthy();
    expect(lateFeeProblem(flat("1.5"), "JPY")).toMatch(/whole numbers/);
    expect(lateFeeProblem(flat("1.250"), "KWD")).toBeNull();
    expect(lateFeeProblem(flat("1.2505"), "KWD")).toMatch(/3 decimal places/);
  });

  it("takes amounts already stored as they are (a recurring run, an import), rounding as before", () => {
    const { db, invoice } = setup();
    expect(
      withStoredAmounts(() => invoice({ lines: [{ name: "Work", qty: 1, unitCost: "10.12345" }] })),
    ).toBeTruthy();
    expect(
      withStoredAmounts(() =>
        createTypedResource(db, "expenses", { vendor: "Acme", amount: "77.777" }),
      ),
    ).toMatchObject({ amount: "77.78" });
    // Back to typed amounts afterwards.
    expect(() => createTypedResource(db, "expenses", { vendor: "Acme", amount: "77.777" })).toThrow(
      /2 decimal places/,
    );
  });

  it("keeps a stored write's leniency to that write, when another runs in the middle (#643)", async () => {
    const { db } = setup();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    // A stored write that waits partway, as a Durable Object request can while another runs.
    const stored = withStoredAmounts(async () => {
      await gate;
      return createTypedResource(db, "expenses", { vendor: "Acme", amount: "25.005" });
    });
    // A typed write that runs while the stored one is waiting: still refused.
    const typed = (async () => {
      await Promise.resolve();
      try {
        createTypedResource(db, "expenses", { vendor: "Acme", amount: "77.777" });
        return null;
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      } finally {
        release();
      }
    })();
    expect(await typed).toMatch(/2 decimal places/);
    expect(await stored).toMatchObject({ amount: "25.01" });
    // And nothing is left over afterwards.
    expect(() => createTypedResource(db, "expenses", { vendor: "Acme", amount: "1.005" })).toThrow(
      /2 decimal places/,
    );
  });
});
