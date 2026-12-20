/** Recurring template history and Monthly Recurring Revenue by month (#635). */
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { migrateDatabase } from "../../db/migrations";
import { runReport } from "../repositories/reports";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { monthEnds, recurringTimeline, statesAt } from "./mrr-history";
import type { RecurringEvent, RecurringProfileNow } from "./mrr-history";

let t: ReturnType<typeof createTestApp> | undefined;
let raw: Database.Database | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
  raw?.close();
  raw = undefined;
});

const profile = (over: Partial<RecurringProfileNow> = {}): RecurringProfileNow => ({
  sourceId: "1",
  active: true,
  status: "active",
  amount: "100.00",
  frequency: "m",
  currencyCode: "USD",
  createDate: "2026-03-15",
  updatedAt: "2026-03-15 10:00:00",
  ...over,
});

describe("recurringTimeline and statesAt", () => {
  it("lists month ends, capped to the latest ones", () => {
    expect(monthEnds("2026-01-10", "2026-03-02")).toEqual([
      "2026-01-31",
      "2026-02-28",
      "2026-03-31",
    ]);
    expect(monthEnds("2023-12-01", "2024-02-29")).toEqual([
      "2023-12-31",
      "2024-01-31",
      "2024-02-29",
    ]);
    expect(monthEnds("2020-01-01", "2026-12-31", 12)).toHaveLength(12);
  });

  it("backfills a template with no history: started at its create date, stopped at its last update", () => {
    const dates = ["2026-02-28", "2026-03-31", "2026-06-30", "2026-08-31"];
    const active = statesAt(recurringTimeline(profile(), [], "2026-08-31"), dates);
    expect(active.map((s) => s?.active ?? null)).toEqual([null, true, true, true]);

    const stopped = profile({
      active: false,
      status: "stopped",
      updatedAt: "2026-07-02 09:00:00",
    });
    const states = statesAt(recurringTimeline(stopped, [], "2026-08-31"), dates);
    expect(states.map((s) => s?.active ?? null)).toEqual([null, true, true, false]);
  });

  it("reads recorded events, and today's state when the history is behind", () => {
    const ev = (id: number, date: string, over: Partial<RecurringEvent>): RecurringEvent => ({
      id,
      profileSourceId: "1",
      date,
      kind: "changed",
      active: true,
      status: "active",
      amount: "100.00",
      frequency: "m",
      currencyCode: "USD",
      ...over,
    });
    const events = [
      ev(1, "2026-01-10", { kind: "started" }),
      ev(2, "2026-03-05", { amount: "150.00" }),
      ev(3, "2026-05-20", { kind: "paused", active: false, status: "paused" }),
    ];
    const now = profile({ amount: "200.00", updatedAt: "2026-07-01 08:00:00" });
    const states = statesAt(recurringTimeline(now, events, "2026-08-01"), [
      "2026-01-31",
      "2026-03-31",
      "2026-05-31",
      "2026-07-31",
    ]);
    expect(states.map((s) => (s?.active ? s.amount : 0))).toEqual([
      "100.00",
      "150.00",
      0,
      "200.00",
    ]);
  });
});

describe("Recurring Revenue by month", () => {
  it("records a template's start, changes and stop, and charts MRR at each month end", async () => {
    t = createTestApp();
    await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
    const client = (
      await t.request("POST", "/api/resources/clients", { organization: "Acme Inc." })
    ).json.data;
    const create = async (amount: string) => {
      const res = await t!.request("POST", "/api/resources/recurringProfiles", {
        clientSourceId: client.sourceId,
        frequency: "m",
        lines: [{ name: "Retainer", qty: 1, unit_cost: { amount } }],
        nextDate: "2099-01-01",
      });
      expect(res.status, JSON.stringify(res.json)).toBe(201);
      return res.json.data as { sourceId: string };
    };
    const a = await create("100.00");
    const b = await create("50.00");
    const events = (id: string) =>
      t!.sqlite
        .prepare(
          "SELECT kind, active, amount FROM recurring_profile_events WHERE profile_source_id = ? ORDER BY id",
        )
        .all(id) as Array<{ kind: string; active: number; amount: string }>;
    expect(events(a.sourceId)).toEqual([{ kind: "started", active: 1, amount: "100.00" }]);

    // A save that changes nothing MRR-related records nothing.
    await t.request("PUT", `/api/resources/recurringProfiles/${a.sourceId}`, {
      notes: "Thanks!",
    });
    expect(events(a.sourceId)).toHaveLength(1);

    await t.request("PUT", `/api/resources/recurringProfiles/${a.sourceId}`, {
      lines: [{ name: "Retainer", qty: 1, unit_cost: { amount: "120.00" } }],
    });
    await t.request("PUT", `/api/resources/recurringProfiles/${b.sourceId}`, {
      status: "paused",
    });
    expect(events(a.sourceId).map((e) => e.kind)).toEqual(["started", "changed"]);
    expect(events(b.sourceId).map((e) => [e.kind, e.active])).toEqual([
      ["started", 1],
      ["paused", 0],
    ]);

    // Spread the events over past months: A started in January at 100 and went to 120 in March;
    // B started in January and was paused in April.
    const today = new Date().toISOString().slice(0, 10);
    const y = Number(today.slice(0, 4)) - 1;
    const setDates = (id: string, dates: string[]) => {
      const ids = t!.sqlite
        .prepare("SELECT id FROM recurring_profile_events WHERE profile_source_id = ? ORDER BY id")
        .all(id) as Array<{ id: number }>;
      ids.forEach((r, i) =>
        t!.sqlite
          .prepare("UPDATE recurring_profile_events SET event_date = ? WHERE id = ?")
          .run(dates[i], r.id),
      );
    };
    setDates(a.sourceId, [`${y}-01-10`, `${y}-03-15`]);
    setDates(b.sourceId, [`${y}-01-20`, `${y}-04-02`]);

    const report = runReport(t.db, "recurring-revenue", {
      start: `${y}-01-01`,
      end: `${y}-05-31`,
      currency: "USD",
    });
    expect(report.mrrByMonth?.map((m) => m.mrr)).toEqual([150, 150, 170, 120, 120]);
    expect(report.columns.map((c) => c.label).slice(-5)).toEqual([
      `MRR Jan ${y}`,
      `MRR Feb ${y}`,
      `MRR Mar ${y}`,
      `MRR Apr ${y}`,
      `MRR May ${y}`,
    ]);
    const total = report.rows.find((r) => r.kind === "total")!;
    expect(total.cells.slice(-5)).toEqual([150, 150, 170, 120, 120]);
    // Today's figure is unchanged: only the active template.
    const now = runReport(t.db, "recurring-revenue", { start: today, end: today, currency: "USD" });
    expect(now.rows.find((r) => r.kind === "total")!.cells[4]).toBe(120);

    // Deleting stops it counting from today; the months it billed keep it.
    await t.request("DELETE", `/api/resources/recurringProfiles/${a.sourceId}`);
    expect(events(a.sourceId).at(-1)).toMatchObject({ kind: "stopped", active: 0 });
    const after = runReport(t.db, "recurring-revenue", {
      start: `${y}-01-01`,
      end: `${y}-05-31`,
      currency: "USD",
    });
    expect(after.mrrByMonth?.map((m) => m.mrr)).toEqual([150, 150, 170, 120, 120]);
  });

  it("charts one month without monthly columns (the dashboard's today figure)", async () => {
    t = createTestApp();
    await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
    const today = new Date().toISOString().slice(0, 10);
    const report = runReport(t.db, "recurring-revenue", { start: today, end: today });
    expect(report.columns).toHaveLength(7);
    expect(report.mrrByMonth).toHaveLength(1);
  });
});

describe("migration 53", () => {
  it("backfills each template from its create date, and an inactive one's stop at its last update", () => {
    raw = new Database(":memory:");
    migrateDatabase(raw);
    raw.exec("DELETE FROM schema_migrations WHERE id = 53; DROP TABLE recurring_profile_events;");
    const insert = raw.prepare(
      `INSERT INTO recurring_profiles (source_id, status, create_date, amount, frequency, currency_code, visibility_state, updated_at, raw_json)
       VALUES (?, ?, ?, '100.00', 'm', 'USD', ?, ?, '{}')`,
    );
    insert.run("1", "active", "2025-02-01", 0, "2025-02-01 10:00:00");
    insert.run("2", "paused", "2025-01-15", 0, "2025-06-03 10:00:00");
    insert.run("3", "active", "2025-03-01", 1, "2025-09-09 10:00:00");
    insert.run("4", "completed", null, 0, "2025-04-04 10:00:00");
    migrateDatabase(raw);
    const rows = raw
      .prepare(
        "SELECT profile_source_id AS p, event_date AS d, kind, active FROM recurring_profile_events ORDER BY profile_source_id, id",
      )
      .all();
    expect(rows).toEqual([
      { p: "1", d: "2025-02-01", kind: "started", active: 1 },
      { p: "2", d: "2025-01-15", kind: "started", active: 1 },
      { p: "2", d: "2025-06-03", kind: "paused", active: 0 },
      { p: "3", d: "2025-03-01", kind: "started", active: 1 },
      { p: "3", d: "2025-09-09", kind: "stopped", active: 0 },
      { p: "4", d: "2025-04-04", kind: "started", active: 1 },
      { p: "4", d: "2025-04-04", kind: "stopped", active: 0 },
    ]);
  });
});
