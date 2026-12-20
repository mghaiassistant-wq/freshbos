import { describe, expect, it } from "vite-plus/test";
import {
  billLineAmountMinor,
  billLineTaxesMinor,
  billLinesBody,
  billLinesFromRaw,
  billTotalsMinor,
  blankBillLine,
} from "./bill-lines";

const taxes = [
  { name: "GST", percent: "5" },
  { name: "PST", percent: "7" },
];
const line = (patch: object) => ({ ...blankBillLine(), ...patch });

describe("bill form lines", () => {
  it("works out each line as rate × qty, with qty 1 when blank", () => {
    expect(billLineAmountMinor(line({ rate: "12.50", quantity: "3" }))).toBe(3750);
    expect(billLineAmountMinor(line({ rate: "0.333", quantity: "10" }))).toBe(333);
    expect(billLineAmountMinor(line({ rate: "40", quantity: "" }))).toBe(4000);
    expect(billLineAmountMinor(line({ rate: "abc" }))).toBe(0);
  });

  it("totals each line's amount and its tax at the tax's rate, or as typed", () => {
    const lines = [
      line({ category: "Supplies", rate: "50", quantity: "2", taxName: "GST" }),
      line({ category: "Travel", rate: "50", taxName: "PST", taxAmount: "3.33" }),
      line({ rate: "10.10" }),
    ];
    expect(billTotalsMinor(lines, taxes)).toEqual({ subtotal: 16010, tax: 833, total: 16843 });
  });

  it("sends the lines the API takes and leaves blank rows out", () => {
    expect(
      billLinesBody([
        line({ category: " Supplies ", rate: "100", quantity: "2", taxName: "GST" }),
        line({}),
        line({ description: "Courier", rate: "", quantity: "", taxAmount: "2" }),
      ]),
    ).toEqual([
      { category: "Supplies", description: null, quantity: "2", unitCost: "100", taxName: "GST" },
      { category: null, description: "Courier", quantity: "1", unitCost: "0", taxAmount: "2" },
    ]);
  });

  it("reads a saved bill's lines with their quantity and rate", () => {
    const lines = billLinesFromRaw(
      {
        lines: [
          {
            category: "Supplies",
            description: "Paper",
            quantity: "4",
            unit_cost: { amount: "25.00", code: "CAD" },
            amount: { amount: "100.00", code: "CAD" },
            tax_name1: "GST",
            tax_amount1: { amount: "5.00", code: "CAD" },
          },
          {
            category: "Travel",
            amount: { amount: "20.00", code: "CAD" },
            tax_name1: "GST",
            tax_amount1: { amount: "1.50", code: "CAD" },
          },
        ],
      },
      "126.50",
      taxes,
    );
    expect(lines.map(({ key: _key, ...l }) => l)).toEqual([
      {
        category: "Supplies",
        description: "Paper",
        rate: "25.00",
        quantity: "4",
        taxName: "GST",
        taxAmount: "",
        taxName2: "",
        taxAmount2: "",
      },
      {
        category: "Travel",
        description: "",
        rate: "20.00",
        quantity: "1",
        taxName: "GST",
        taxAmount: "1.50",
        taxName2: "",
        taxAmount2: "",
      },
    ]);
  });

  it("keeps the imported category with the line and releases it on recategorization", () => {
    const rows = billLinesFromRaw(
      {
        lines: [
          { category: { category: "Supplies", categoryid: 7 }, amount: "100.00" },
          { category_id: 8, category: "Travel", amount: "10.00" },
        ],
      },
      "110.00",
      taxes,
      [{ sourceId: "7", title: "Materials" }],
    );
    expect(rows.map((l) => l.category)).toEqual(["Materials", "Travel"]);
    const [a, b] = billLinesBody([...rows].reverse());
    expect(a).toMatchObject({ categorySourceId: "8", category: "Travel" });
    expect(b).toMatchObject({ categorySourceId: "7", category: "Supplies" });
    expect(billLinesBody([{ ...rows[0]!, category: "Other" }])[0]).toMatchObject({
      category: "Other",
      categorySourceId: null,
    });
  });

  it("keeps an ID-only category on an older bill without embedded lines", () => {
    const rows = billLinesFromRaw({ categoryid: 7 }, "42.00", taxes);
    expect(billLinesBody(rows)[0]).toMatchObject({ categorySourceId: "7" });
  });

  it("shows a line whose rate × qty isn't its amount as 1 × the amount", () => {
    const [only] = billLinesFromRaw(
      { lines: [{ quantity: "3", unit_cost: { amount: "10.00" }, amount: { amount: "31.00" } }] },
      "31.00",
      taxes,
    );
    expect(only).toMatchObject({ rate: "31.00", quantity: "1" });
  });

  it("gives a bill with no lines one line for its total", () => {
    const [only] = billLinesFromRaw({ category: "Supplies" }, "42.00", taxes);
    expect(only).toMatchObject({ category: "Supplies", rate: "42.00", quantity: "1" });
  });

  describe("a second tax (#310)", () => {
    const withQst = [...taxes, { name: "QST", percent: "9.975", compound: true }];

    it("adds a second tax at its rate of the line", () => {
      // $200: GST $10 + PST $14.
      const l = line({ rate: "200", taxName: "GST", taxName2: "PST" });
      expect(billLineTaxesMinor(l, withQst)).toEqual([1000, 1400]);
      expect(billTotalsMinor([l], withQst)).toEqual({ subtotal: 20000, tax: 2400, total: 22400 });
    });

    it("charges a compound tax on the line plus the primary tax, in either slot", () => {
      // $100: GST $5; QST 9.975% of $105 = $10.47375 → $10.47.
      expect(
        billLineTaxesMinor(line({ rate: "100", taxName: "GST", taxName2: "QST" }), withQst),
      ).toEqual([500, 1047]);
      expect(
        billLineTaxesMinor(line({ rate: "100", taxName: "QST", taxName2: "GST" }), withQst),
      ).toEqual([1047, 500]);
      // A typed primary tax is what the compound one sits on: 9.975% of $106 = $10.5735 → $10.57.
      expect(
        billLineTaxesMinor(
          line({ rate: "100", taxName: "GST", taxAmount: "6", taxName2: "QST" }),
          withQst,
        ),
      ).toEqual([600, 1057]);
    });

    it("sends the second tax and reads it back", () => {
      expect(
        billLinesBody([line({ rate: "10", taxName: "GST", taxName2: "PST", taxAmount2: "0.71" })]),
      ).toEqual([
        {
          category: null,
          description: null,
          quantity: "1",
          unitCost: "10",
          taxName: "GST",
          taxName2: "PST",
          taxAmount2: "0.71",
        },
      ]);
      const [read] = billLinesFromRaw(
        {
          lines: [
            {
              quantity: "1",
              unit_cost: { amount: "100.00" },
              amount: { amount: "100.00" },
              tax_name1: "GST",
              tax_amount1: { amount: "5.00" },
              tax_name2: "QST",
              tax_amount2: { amount: "10.47" },
              compounded_tax: true,
            },
            {
              amount: { amount: "100.00" },
              tax_name1: "GST",
              tax_amount1: { amount: "5.00" },
              tax_name2: "PST",
              tax_amount2: { amount: "7.50" },
            },
          ],
        },
        "227.97",
        withQst,
      );
      // At their rates: left automatic.
      expect(read).toMatchObject({
        taxName: "GST",
        taxAmount: "",
        taxName2: "QST",
        taxAmount2: "",
      });
      const second = billLinesFromRaw(
        {
          lines: [
            {
              amount: { amount: "100.00" },
              tax_name1: "GST",
              tax_amount1: { amount: "5.00" },
              tax_name2: "PST",
              tax_amount2: { amount: "7.50" },
            },
          ],
        },
        "112.50",
        withQst,
      )[0];
      // PST isn't 7% of $100 here: kept as typed.
      expect(second).toMatchObject({ taxName2: "PST", taxAmount2: "7.50" });
    });
  });
});

// #601: a KWD bill's lines, taxes and totals in fils, not cents.
describe("bill form lines in a three-decimal currency", () => {
  it("keeps the fils on amounts, typed and rate taxes and totals", () => {
    expect(billLineAmountMinor(line({ rate: "2.225" }), "KWD")).toBe(2225);
    expect(billLineAmountMinor(line({ rate: "2.225" }))).toBe(223);
    const lines = [
      line({ rate: "10.005", taxName: "GST" }),
      line({ rate: "2.225", taxName: "PST", taxAmount: "0.155" }),
    ];
    // 5% of 10.005 = 0.50025 → 0.500.
    expect(billLineTaxesMinor(lines[0], taxes, "KWD")).toEqual([500, 0]);
    expect(billTotalsMinor(lines, taxes, "KWD")).toEqual({
      subtotal: 12230,
      tax: 655,
      total: 12885,
    });
  });
});
