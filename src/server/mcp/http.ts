/**
 * POST to an MCP endpoint (`/api/mcp`, or `/api/mcp/<businessId>` for a business other than #1),
 * Streamable HTTP. See src/routes/api/mcp.ts.
 */
import { MCP_PROTOCOL_VERSION } from "./server";
import { mcpChallenge, originOf } from "../auth/mcp-http";
import { ApiError, jsonResponse, readJson } from "../rpc";
import type { OpResult } from "../ops/types";
import type { OpOutput } from "../ops";

type McpHandleResult = OpOutput<"mcp.handle">;

export async function mcpPost(
  request: Request,
  /** Runs `mcp.handle` (the route passes `callOp(request, "mcp.handle", { payload })`). */
  handle: (payload: unknown) => Promise<OpResult<McpHandleResult>>,
): Promise<Response> {
  let payload: unknown;
  try {
    payload = await readJson(request);
  } catch (err) {
    if (err instanceof ApiError && err.status === 400) {
      return jsonResponse(
        {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error: request body must be valid JSON" },
        },
        { status: 400 },
      );
    }
    throw err;
  }

  const result = await handle(payload);
  const headers = new Headers();
  for (const [name, value] of result.headers) headers.append(name, value);
  headers.set("MCP-Protocol-Version", MCP_PROTOCOL_VERSION);

  if (!result.ok) {
    if (result.status === 401) {
      const origin = originOf(
        request.url,
        request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim(),
      );
      const sentToken = (request.headers.get("authorization") ?? "")
        .toLowerCase()
        .startsWith("bearer ");
      headers.set(
        "WWW-Authenticate",
        mcpChallenge(origin, {
          invalidToken: sentToken,
          path: new URL(request.url).pathname,
        }),
      );
    }
    const retryAfter = result.details?.retryAfterSeconds;
    if (result.status === 429 && typeof retryAfter === "number")
      headers.set("Retry-After", String(retryAfter));
    return jsonResponse(
      { ...(result.details ?? {}), ok: false, error: result.error },
      { status: result.status, headers },
    );
  }

  if (result.data.kind === "accepted") {
    return new Response(null, { status: 202, headers });
  }
  return jsonResponse(result.data.body, { status: 200, headers });
}
