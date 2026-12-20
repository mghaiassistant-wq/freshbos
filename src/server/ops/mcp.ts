/**
 * MCP op: runs an MCP JSON-RPC 2.0 request inside the Durable Object in one RPC round trip.
 */
import { z } from "zod";
import { handleMcpPayload, MCP_MAX_BATCH } from "../mcp/server";
import type { McpHandleResult } from "../mcp/server";
import { durableRateLimit } from "../services/auth-store";
import { defineOp, OpError } from "./types";

export const McpHandleInput = z.object({
  payload: z.unknown(),
});

/**
 * JSON-RPC messages one member may send to /api/mcp per window, across all their tokens and
 * connected apps (each message of a batch counts). Kept in the database like the sign-in limits,
 * so restarting the Durable Object doesn't reset it.
 */
export const MCP_RATE_LIMIT = 120;
export const MCP_RATE_WINDOW_MS = 60 * 1000;

function messageCount(payload: unknown): number {
  if (!Array.isArray(payload)) return 1;
  // An oversized batch is refused without running anything: count it once.
  return payload.length > MCP_MAX_BATCH ? 1 : Math.max(1, payload.length);
}

export const handle = defineOp({
  access: "session",
  input: McpHandleInput,
  run: (ctx, { payload }): Promise<McpHandleResult> => {
    const limit = durableRateLimit(
      ctx.sqlite,
      `mcp:${ctx.session!.userSourceId}`,
      MCP_RATE_LIMIT,
      MCP_RATE_WINDOW_MS,
      messageCount(payload),
    );
    if (!limit.allowed) {
      const retryAfterSeconds = Math.max(1, Math.ceil(limit.retryAfterMs / 1000));
      throw new OpError(
        429,
        `Too many MCP requests: at most ${MCP_RATE_LIMIT} messages a minute. Try again in ${retryAfterSeconds} seconds.`,
        { retryAfterSeconds },
      );
    }
    return handleMcpPayload(ctx, payload);
  },
});
