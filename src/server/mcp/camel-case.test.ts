import { describe, expect, it } from "vite-plus/test";
import { camelCaseKeys } from "./camel-case";

describe("camelCaseKeys", () => {
  it("renames SQL columns, keeps values, and parses the stored raw record as is", () => {
    expect(
      camelCaseKeys({
        data: [
          {
            source_id: "7",
            accounting_systemid: "abc",
            category_name: "Travel",
            has_receipt: 1,
            raw_json: '{"vis_state":0,"staffid":2}',
            taxes: [{ tax_name1: "GST", amount: "5.00" }],
          },
        ],
      }),
    ).toEqual({
      data: [
        {
          sourceId: "7",
          accountingSystemid: "abc",
          categoryName: "Travel",
          hasReceipt: 1,
          rawJson: { vis_state: 0, staffid: 2 },
          taxes: [{ taxName1: "GST", amount: "5.00" }],
        },
      ],
    });
  });

  it("leaves camelCase keys and plain values alone", () => {
    expect(camelCaseKeys({ sourceId: "1", n: null, list: [1, "a"] })).toEqual({
      sourceId: "1",
      n: null,
      list: [1, "a"],
    });
  });
});
