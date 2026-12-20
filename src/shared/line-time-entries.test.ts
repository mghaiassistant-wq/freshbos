import { expect, it } from "vite-plus/test";
import { lineTimeEntryIds } from "./line-time-entries";

it("reads time entry ids stored as strings, numbers or objects", () => {
  expect(lineTimeEntryIds(["1", 2, { id: 3 }, { sourceId: "4" }, null, "", { id: null }])).toEqual([
    "1",
    "2",
    "3",
    "4",
  ]);
  expect(lineTimeEntryIds(null)).toEqual([]);
  expect(lineTimeEntryIds("1")).toEqual([]);
});
