import { describe, expect, it } from "vite-plus/test";
import { dayTimeTotals, sortTimeEntryList } from "./time-entry-list";
import type { TimeEntryListRow } from "./time-entry-list";

const entry = (over: Partial<TimeEntryListRow>): TimeEntryListRow => ({
  sourceId: "t",
  identitySourceId: "u1",
  date: "2026-02-01",
  clientSourceId: null,
  projectSourceId: null,
  serviceSourceId: null,
  clientName: "",
  projectName: "",
  serviceName: "",
  note: "",
  duration: 3600,
  billed: false,
  billable: true,
  ...over,
});

describe("sortTimeEntryList: Client / Project", () => {
  it("sorts by client, then project, ignoring case, then date", () => {
    const rows = [
      entry({ sourceId: "a", clientName: "Umbrella Labs", projectName: "", date: "2026-02-03" }),
      entry({ sourceId: "b", clientName: "acme Inc.", projectName: "Website", date: "2026-02-01" }),
      entry({ sourceId: "c", clientName: "Globex", projectName: "", date: "2026-02-05" }),
      entry({ sourceId: "d", clientName: "Acme Inc.", projectName: "app", date: "2026-02-02" }),
      entry({ sourceId: "e", clientName: "Acme Inc.", projectName: "App", date: "2026-02-01" }),
    ];
    const asc = sortTimeEntryList(rows, "clientProject", 1).map((r) => r.sourceId);
    expect(asc).toEqual(["e", "d", "b", "c", "a"]);
    const desc = sortTimeEntryList(rows, "clientProject", -1).map((r) => r.sourceId);
    expect(desc).toEqual(["a", "c", "b", "d", "e"]);
  });

  it("keeps a client's own entries together even when its projects differ from another's", () => {
    const rows = [
      entry({ sourceId: "x", clientName: "Acme", projectName: "Zeta" }),
      entry({ sourceId: "y", clientName: "Acme Inc.", projectName: "Alpha" }),
      entry({ sourceId: "z", clientName: "Acme", projectName: "Beta" }),
    ];
    expect(sortTimeEntryList(rows, "clientProject", 1).map((r) => r.sourceId)).toEqual([
      "z",
      "x",
      "y",
    ]);
  });
});

describe("dayTimeTotals", () => {
  it("counts only billable, not-yet-billed time as unbilled", () => {
    expect(
      dayTimeTotals([
        { seconds: 2700, billed: false, billable: false },
        { seconds: 20700, billed: false, billable: true },
        { seconds: 1800, billed: true, billable: true },
      ]),
    ).toEqual({ totalSec: 25200, billedSec: 1800, unbilledSec: 20700 });
  });

  it("shows no unbilled time for a day of non-billable work", () => {
    expect(dayTimeTotals([{ seconds: 2700, billed: false, billable: false }])).toEqual({
      totalSec: 2700,
      billedSec: 0,
      unbilledSec: 0,
    });
  });
});
