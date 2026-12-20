import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createDatabase } from "../db/client";
import { lockedPostingsFingerprint } from "../server/repositories/reports";

/**
 * The command-line importer (`pnpm run freshbooks:import`) keeps to the lock date like the in-app
 * import: an overwrite never undoes a correction made here in the closed period (#472).
 */
let dir: string;
const saved = { argv: process.argv, env: { ...process.env } };

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "freshbos-cli-import-"));
  process.env.DATABASE_URL = path.join(dir, "freshbos.sqlite");
  process.env.FRESHBOS_DATA_DIR = path.join(dir, "data");
});

afterEach(() => {
  process.argv = saved.argv;
  process.env = { ...saved.env };
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

const LOCK = "2025-03-31";

const expense = (id: number, date: string, amount: string) => ({
  expenseid: id,
  vendor: "Acme Supplies",
  amount: { amount, code: "USD" },
  date,
  categoryid: 1,
  category: { categoryid: 1, category: "Office", parentid: 0 },
  status: 0,
  vis_state: 0,
});

function writeSnapshot(exportId: string): string {
  const snap = path.join(dir, "snapshots", exportId);
  const write = (endpointId: string, records: unknown[]) => {
    mkdirSync(path.join(snap, endpointId), { recursive: true });
    writeFileSync(path.join(snap, endpointId, "records.json"), JSON.stringify(records));
  };
  write("users", [
    {
      id: 1,
      identity_id: 1,
      first_name: "Jane",
      last_name: "Doe",
      email: "jane@example.com",
      business_memberships: [
        {
          business: { id: 10, account_id: "acct-1", name: "Acme Inc.", base_currency_code: "USD" },
        },
      ],
    },
  ]);
  // One expense in what becomes the closed period, one after it.
  write("expenses", [expense(501, "2025-02-10", "40.00"), expense(502, "2025-06-10", "25.00")]);
  const entry = (endpointId: string) => ({
    endpointId,
    label: endpointId,
    path: endpointId,
    exportedAt: "2026-01-01T00:00:00.000Z",
    pages: 1,
    total: 1,
    records: 1,
    files: [`${endpointId}/records.json`],
    checksum: "x",
    status: "ok",
  });
  writeFileSync(
    path.join(snap, "manifest.json"),
    JSON.stringify({
      id: exportId,
      createdAt: "2026-01-01T00:00:00.000Z",
      accountId: "acct-1",
      businessId: "10",
      entries: [entry("users"), entry("expenses")],
    }),
  );
  return snap;
}

async function runCli(...args: string[]) {
  process.argv = ["node", "import-snapshot.ts", "--no-backup", ...args];
  vi.resetModules();
  await import("./import-snapshot");
}

describe("pnpm run freshbooks:import", () => {
  it("never undoes a correction made here in the closed period, even with --mode=refresh", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await runCli(`--snapshot=${writeSnapshot("export-1")}`);

    // Corrected in Freshbos, then the books are closed.
    let { sqlite, db } = createDatabase(process.env.DATABASE_URL);
    const correct = sqlite.prepare("UPDATE expenses SET amount = ? WHERE source_id = ?");
    correct.run("50.00", "501");
    correct.run("30.00", "502");
    sqlite
      .prepare("UPDATE business_settings SET raw_json = ?")
      .run(JSON.stringify({ accounting: { financialLockDate: LOCK } }));
    const closed = lockedPostingsFingerprint(db, LOCK);
    sqlite.close();

    await runCli(`--snapshot=${writeSnapshot("export-2")}`, "--mode=refresh");

    ({ sqlite, db } = createDatabase(process.env.DATABASE_URL));
    const amount = (id: string) =>
      (
        sqlite.prepare("SELECT amount FROM expenses WHERE source_id = ?").get(id) as {
          amount: string;
        }
      ).amount;
    // The closed period reads exactly as before; the open period took FreshBooks' copy.
    expect(lockedPostingsFingerprint(db, LOCK)).toBe(closed);
    expect(amount("501")).toBe("50.00");
    expect(amount("502")).toBe("25.00");
    sqlite.close();
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/^expenses: 1 record\(s\) not imported .*lock date \(501\)/),
    );
  });
});
