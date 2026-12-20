// #660: the Edit Project toast says what stayed with the previous client when a project moved.
import { describe, expect, it } from "vite-plus/test";
import { keptWithPreviousClientNote } from "./forms";

describe("keptWithPreviousClientNote", () => {
  it("is empty when nothing stayed", () => {
    expect(keptWithPreviousClientNote([], [])).toBe("");
  });

  it("names the expenses kept for another currency", () => {
    const note = keptWithPreviousClientNote(
      [{ amount: "50.00", currencyCode: "USD", reason: "currency" }],
      [],
    );
    expect(note).toMatch(
      /^ 1 unbilled expense \(.*50\.00.*\) stayed with the previous client: it's in another currency/,
    );
  });

  it("names the time and expenses kept when the project became internal", () => {
    const note = keptWithPreviousClientNote(
      [{ amount: "50.00", currencyCode: "USD", reason: "internal" }],
      [{ seconds: 3600 }, { seconds: 1800 }],
    );
    expect(note).toContain("2 unbilled time entries (1h 30m) and 1 unbilled expense");
    expect(note).toContain("they can still be invoiced: an internal project bills no one");
  });
});
