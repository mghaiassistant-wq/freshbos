/**
 * Helpers shared by the domain ops (resources, expenses, files, banking, documents, ...).
 * Runtime-agnostic: no HTTP and no Worker globals in here.
 */
import { z } from "zod";
import type { AuthInfo } from "../app-context";
import type { ResourceActor } from "../repositories/resources";
import { checkApiEndpointPermission } from "../../shared/api-permissions";
import { invalidDateMessage, isRealIsoDay } from "../../shared/iso-date";
import { OpError } from "./types";
import type { OpContext } from "./types";

/** A JSON object body. Fields are validated by the repository/service that uses them. */
export const JsonObject = z.record(z.string(), z.unknown());
export type JsonObject = z.infer<typeof JsonObject>;

/** A path segment such as a source ID or resource name. */
export const PathId = z.string().min(1).max(300);

/**
 * A YYYY-MM-DD date that exists on the calendar: 2026-02-30 is refused ("isn't a real date")
 * instead of rolling over to March 2. Every API date field uses this.
 */
export function isoDateField(message = "Dates must be YYYY-MM-DD") {
  return z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}-\d{2}$/, message)
    .refine(isRealIsoDay, { error: (iss) => invalidDateMessage(String(iss.input)) });
}

/**
 * A 0/1 or true/false flag. Forms and older clients send SQLite's 0/1 for booleans (the inline
 * New Expense panel sends `billable: 0`), so flags accept both and come out as booleans.
 */
export const FlagField = z.preprocess(
  (v) => (v === 0 || v === "0" ? false : v === 1 || v === "1" ? true : v),
  z.boolean(),
);

/** The signed-in member. "session" ops always have one; this narrows the type. */
export function sessionOf(ctx: OpContext): AuthInfo {
  if (!ctx.session) throw new OpError(401, "unauthorized");
  return ctx.session;
}

/** The signed-in user, as recorded in audit logs and staff actions. */
export function actorOf(ctx: OpContext): ResourceActor {
  const auth = sessionOf(ctx);
  return { userSourceId: auth.userSourceId, name: auth.member.fullName || auth.member.email };
}

/**
 * Role check for something an op does beyond what its URL says: the URL's own permission was
 * checked before the op ran, but some writes touch another record type or are a delete in disguise.
 */
export function requirePermission(ctx: OpContext, method: string, path: string): void {
  const perms = ctx.session?.member.permissions;
  if (!perms) throw new OpError(401, "unauthorized");
  const check = checkApiEndpointPermission(method, path, perms);
  if (!check.allowed) throw new OpError(403, check.reason || "Access denied for your role");
}

/** HTTP status carried by a repository error (404/409), else 400. */
function clientErrorStatus(err: unknown): 400 | 404 | 409 {
  const status = (err as { status?: unknown } | null)?.status;
  return status === 404 || status === 409 ? status : 400;
}

/**
 * Runs repository/service code whose errors are the caller's fault (bad input, missing record,
 * conflict) and turns any error into a 400/404/409 with its message.
 */
export async function asClientError<T>(fn: () => T | Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof OpError) throw err;
    // A repository error may carry `details` for the client (e.g. the original of a duplicate bill).
    const details = (err as { details?: unknown } | null)?.details;
    throw new OpError(
      clientErrorStatus(err),
      err instanceof Error ? err.message : String(err),
      isRecord(details) ? details : undefined,
    );
  }
}

/** Keys clients may never set through the generic resources API. */
const PROTECTED_WRITE_KEYS = ["rawJson", "raw_json", "locallyCreated", "locallyUpdated", "id"];

export function stripProtectedKeys(body: Record<string, unknown>): Record<string, unknown> {
  const out = { ...body };
  for (const k of PROTECTED_WRITE_KEYS) delete out[k];
  return out;
}

export function stringOrNull(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  return String(value);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
