// A project's services (FreshBooks: Projects → project → Services: add or remove the services the
// project uses; time logged to the project picks from them). The server sends the project's
// services as project_services rows (`services`); older imports only have rawJson.services.
import type { GenericRow } from "../../lib/api";
import { entryIsBillable, entryIsBilled, entrySeconds, entryServiceId } from "./projects";

type ProjectLike = { services?: unknown; rawJson?: unknown };

/** The ids of the services picked for the project (empty when none were picked). */
export function projectServiceIds(project: ProjectLike | null | undefined): string[] {
  if (!project) return [];
  const ids: string[] = [];
  const rows = Array.isArray(project.services)
    ? (project.services as Array<Record<string, unknown>>)
    : [];
  for (const r of rows) {
    if (Number(r.visState ?? 0) === 1) continue;
    const id = r.serviceSourceId ?? r.service_id;
    if (id !== undefined && id !== null && id !== "") ids.push(String(id));
  }
  const raw = (project.rawJson ?? {}) as Record<string, unknown>;
  if (Array.isArray(raw.services))
    for (const s of raw.services as Array<Record<string, unknown>>)
      if (s && s.id !== undefined && s.id !== null && s.id !== "") ids.push(String(s.id));
  return [...new Set(ids)];
}

/**
 * The services to offer when logging time to the project: its own, or every service when it has
 * none picked (or no project is chosen). `keepId` (the entry's current service) stays listed.
 */
export function servicesForProject<T extends { sourceId: string }>(
  services: T[],
  project: ProjectLike | null | undefined,
  keepId?: string,
): T[] {
  const ids = new Set(projectServiceIds(project));
  if (!ids.size) return services;
  return services.filter((s) => ids.has(String(s.sourceId)) || String(s.sourceId) === keepId);
}

export type ServiceTime = { loggedSeconds: number; unbilledSeconds: number; entries: number };

/** Logged and unbilled (billable, not yet invoiced) seconds per key (`keyOf` the entry). */
export function timeBy(
  entries: GenericRow[],
  keyOf: (e: GenericRow) => string,
): Map<string, ServiceTime> {
  const out = new Map<string, ServiceTime>();
  for (const e of entries) {
    const id = keyOf(e);
    const t = out.get(id) ?? { loggedSeconds: 0, unbilledSeconds: 0, entries: 0 };
    const secs = entrySeconds(e);
    t.loggedSeconds += secs;
    if (entryIsBillable(e) && !entryIsBilled(e)) t.unbilledSeconds += secs;
    t.entries += 1;
    out.set(id, t);
  }
  return out;
}

/** Logged and unbilled seconds per service id ("" = no service). */
export function timeByService(entries: GenericRow[]): Map<string, ServiceTime> {
  return timeBy(entries, entryServiceId);
}
