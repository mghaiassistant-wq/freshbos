/** #505: reopening a picker lists the chosen record first when it isn't on the first page. */
import { describe, expect, it } from "vite-plus/test";
import { pickerItems } from "./client-picker";

const hit = (value: string) => ({ value, label: `Client ${value}`, item: { id: value } });

describe("pickerItems", () => {
  const hits = [hit("a"), hit("b")];

  it("puts the chosen record first when the results don't include it", () => {
    const items = pickerItems({
      options: [],
      hits,
      q: "",
      value: "z",
      selected: hit("z"),
      create: false,
    });
    expect(items.map((i) => i.value)).toEqual(["z", "a", "b"]);
  });

  it("doesn't repeat it when it is among the results or a fixed option", () => {
    expect(
      pickerItems({ options: [], hits, q: "", value: "b", selected: hit("b"), create: true }).map(
        (i) => i.value,
      ),
    ).toEqual(["a", "b", "__create__"]);
    expect(
      pickerItems({
        options: [{ value: "z", label: "No client" }],
        hits,
        q: "",
        value: "z",
        selected: hit("z"),
        create: false,
      }).map((i) => i.value),
    ).toEqual(["z", "a", "b"]);
  });

  it("lists only the results while searching", () => {
    const items = pickerItems({
      options: [],
      hits,
      q: "cl",
      value: "z",
      selected: hit("z"),
      create: false,
    });
    expect(items.map((i) => i.value)).toEqual(["a", "b"]);
  });
});
