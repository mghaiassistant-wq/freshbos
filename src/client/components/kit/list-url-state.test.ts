import { describe, expect, it } from "vite-plus/test";
import {
  listUrlStateKey,
  pickListUrlState,
  toListUrlState,
  validateListUrlState,
} from "./list-url-state";

const defaults = { sortKey: "client", pageSize: 30 };

describe("list URL state", () => {
  it("keeps well-formed search, sort, page, page size and view", () => {
    expect(
      validateListUrlState({
        q: "Acme inc",
        sort: "amount",
        dir: "asc",
        page: "3",
        per: "15",
        view: "deleted",
      }),
    ).toEqual({ q: "Acme inc", sort: "amount", dir: "asc", page: 3, per: 15, view: "deleted" });
  });

  it("drops what is malformed", () => {
    expect(
      validateListUrlState({
        q: "   ",
        sort: "a b;",
        dir: "up",
        page: "0",
        per: "7",
        view: "all",
      }),
    ).toEqual({});
    expect(validateListUrlState({ page: "2.5" })).toEqual({});
  });

  it("leaves defaults out of the URL", () => {
    expect(
      toListUrlState(
        { search: "", sortKey: "client", sortDir: -1, page: 1, pageSize: 30, view: "active" },
        defaults,
      ),
    ).toEqual({});
    expect(
      toListUrlState(
        { search: "R6", sortKey: "amount", sortDir: 1, page: 3, pageSize: 15, view: "archived" },
        defaults,
      ),
    ).toEqual({ q: "R6", sort: "amount", dir: "asc", page: 3, per: 15, view: "archived" });
    // The default column sorted the other way is still written.
    expect(
      toListUrlState(
        { search: "", sortKey: "client", sortDir: 1, page: 1, pageSize: 30, view: "active" },
        defaults,
      ),
    ).toEqual({ sort: "client", dir: "asc" });
  });

  it("round-trips through the URL", () => {
    const state = toListUrlState(
      { search: "x", sortKey: "dates", sortDir: -1, page: 2, pageSize: 50, view: "active" },
      defaults,
    );
    const params = Object.fromEntries(Object.entries(state).map(([k, v]) => [k, String(v)]));
    expect(listUrlStateKey(validateListUrlState(params))).toBe(listUrlStateKey(state));
  });

  it("picks only the list keys from a route's params", () => {
    expect(pickListUrlState({ q: "a", status: "paid", page: 2 })).toEqual({ q: "a", page: 2 });
  });
});
