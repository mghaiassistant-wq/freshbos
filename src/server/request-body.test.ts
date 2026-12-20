import { describe, expect, it } from "vite-plus/test";
import { BodyTooLargeError, readLimitedBytes, readLimitedText } from "./request-body";

/** A request whose body streams in chunks with no Content-Length (as a chunked upload would). */
function chunked(chunks: Uint8Array[]): { request: Request; pulled: () => number } {
  let pulled = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = chunks[pulled];
      if (!next) return controller.close();
      pulled++;
      controller.enqueue(next);
    },
  });
  const request = new Request("https://example.com/api/x", {
    method: "POST",
    body,
    // @ts-expect-error: needed for a streaming body outside the Workers runtime
    duplex: "half",
  });
  return { request, pulled: () => pulled };
}

describe("bounded request bodies", () => {
  it("reads a body within the limit", async () => {
    const req = new Request("https://example.com/", { method: "POST", body: '{"a":1}' });
    expect(await readLimitedText(req, 100)).toBe('{"a":1}');
  });

  it("refuses a declared Content-Length over the limit without reading", async () => {
    const req = new Request("https://example.com/", {
      method: "POST",
      body: "x",
      headers: { "content-length": "5000" },
    });
    await expect(readLimitedBytes(req, 100)).rejects.toBeInstanceOf(BodyTooLargeError);
  });

  it("stops reading a chunked body once it passes the limit", async () => {
    const chunk = new Uint8Array(64).fill(65);
    const { request, pulled } = chunked(Array.from({ length: 50 }, () => chunk));
    await expect(readLimitedBytes(request, 100, "Payload too large")).rejects.toThrow(
      "Payload too large",
    );
    expect(pulled()).toBeLessThan(5);
  });

  it("returns an empty body for a request without one", async () => {
    const req = new Request("https://example.com/", { method: "POST" });
    expect((await readLimitedBytes(req, 10)).byteLength).toBe(0);
  });
});
