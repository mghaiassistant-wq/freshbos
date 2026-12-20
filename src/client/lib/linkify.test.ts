import { describe, expect, it } from "vite-plus/test";
import { linkParts } from "./linkify";

describe("linkParts (#343)", () => {
  it("makes http(s) addresses links and leaves the rest as text", () => {
    expect(linkParts("See https://example.com/brief.pdf, then reply.")).toEqual([
      { text: "See " },
      { text: "https://example.com/brief.pdf", href: "https://example.com/brief.pdf" },
      { text: ", then reply." },
    ]);
    expect(linkParts("(http://example.com/a)")).toEqual([
      { text: "(" },
      { text: "http://example.com/a", href: "http://example.com/a" },
      { text: ")" },
    ]);
    expect(linkParts("https://example.com/wiki/Foo_(bar)")).toEqual([
      { text: "https://example.com/wiki/Foo_(bar)", href: "https://example.com/wiki/Foo_(bar)" },
    ]);
  });

  it("never links other schemes", () => {
    expect(linkParts("javascript:alert(1) and ftp://example.com")).toEqual([
      { text: "javascript:alert(1) and ftp://example.com" },
    ]);
    expect(linkParts("")).toEqual([]);
  });
});
