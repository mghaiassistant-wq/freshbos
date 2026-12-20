import { describe, expect, it } from "vite-plus/test";
import { defaultParseSearch, defaultStringifySearch } from "@tanstack/react-router";
import { clientIdParam, validateNewDocumentSearch } from "./new-document-search";

describe("validateNewDocumentSearch", () => {
  it("reads the client id the client page's link writes (JSON-quoted by the router)", () => {
    const href = defaultStringifySearch({ clientId: "6" });
    expect(href).toBe("?clientId=%226%22");
    expect(validateNewDocumentSearch(defaultParseSearch(href))).toEqual({ clientId: "6" });
  });

  it("reads a hand-typed plain id, which the router parses as a number", () => {
    expect(validateNewDocumentSearch(defaultParseSearch("?clientId=6"))).toEqual({
      clientId: "6",
    });
    expect(validateNewDocumentSearch(defaultParseSearch("?clientId=c_9f2"))).toEqual({
      clientId: "c_9f2",
    });
  });

  it("accepts the older clientid and client spellings, and keeps other params", () => {
    expect(validateNewDocumentSearch({ clientid: "7", type: "proposal" })).toEqual({
      clientId: "7",
      type: "proposal",
    });
    expect(validateNewDocumentSearch({ client: 8, recurring: "1" })).toEqual({
      clientId: "8",
      recurring: "1",
    });
  });

  it("drops a missing or malformed id", () => {
    expect(validateNewDocumentSearch({})).toEqual({});
    expect(validateNewDocumentSearch({ clientId: "" })).toEqual({});
    expect(validateNewDocumentSearch({ clientId: { id: 1 } })).toEqual({});
  });
});

describe("clientIdParam", () => {
  it("unwraps a quoted id left in a raw query string", () => {
    expect(clientIdParam('"6"')).toBe("6");
    expect(clientIdParam(" 6 ")).toBe("6");
    expect(clientIdParam('""')).toBeUndefined();
    expect(clientIdParam(Number.NaN)).toBeUndefined();
  });
});
