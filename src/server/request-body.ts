/**
 * Reads a request body with a size limit that holds even when the client sends no Content-Length
 * (chunked): the stream is read chunk by chunk and abandoned as soon as it passes the limit, so an
 * oversized body is never buffered whole in the Worker's memory.
 */

/** Thrown when the body (declared or actual) is over the limit. */
export class BodyTooLargeError extends Error {
  readonly status = 413;
  constructor(message = "Request body is too large") {
    super(message);
    this.name = "BodyTooLargeError";
  }
}

/** The raw body bytes, refusing more than `maxBytes`. */
export async function readLimitedBytes(
  request: Request,
  maxBytes: number,
  tooLarge?: string,
): Promise<Uint8Array> {
  if (Number(request.headers.get("content-length") ?? "0") > maxBytes)
    throw new BodyTooLargeError(tooLarge);
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new BodyTooLargeError(tooLarge);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

/** The body as UTF-8 text, refusing more than `maxBytes` bytes. */
export async function readLimitedText(
  request: Request,
  maxBytes: number,
  tooLarge?: string,
): Promise<string> {
  return new TextDecoder().decode(await readLimitedBytes(request, maxBytes, tooLarge));
}
