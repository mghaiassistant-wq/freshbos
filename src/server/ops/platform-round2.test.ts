/**
 * Platform fixes from the round-2 test pass: ids aren't reused, the audit log reads well and says
 * when an API token or an AI assistant made a change, notes have a before and after, MCP's expense
 * filter takes a category name, and AI Assistants shows APP_URL.
 */
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { canRequest } from "../../client/lib/can";
import { describeEventPayload, diffValues } from "../../shared/audit-changes";
import { ROLE_DEFINITIONS } from "../../shared/roles";
import { runReport } from "../repositories/reports";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let app: ReturnType<typeof createTestApp>;
beforeEach(async () => {
  app = createTestApp();
  const res = await app.request("POST", "/api/setup", {
    business: TEST_BUSINESS,
    owner: TEST_OWNER,
  });
  expect(res.status).toBe(200);
});
afterEach(() => app.close());

const ALL_TIME = { start: "2020-01-01", end: "2099-12-31" };
const auditRows = () =>
  runReport(app.db, "audit-log", ALL_TIME).rows.map((r) => r.cells.map(String));

describe("record ids", () => {
  it("a deleted time entry's id isn't given to the next one", async () => {
    const first = await app.request("POST", "/api/resources/timeEntries", { duration: 600 });
    expect(first.status).toBe(201);
    const id = first.json.data.sourceId as string;
    expect((await app.request("DELETE", `/api/resources/timeEntries/${id}`)).status).toBe(200);
    const second = await app.request("POST", "/api/resources/timeEntries", { duration: 900 });
    expect(Number(second.json.data.sourceId)).toBeGreaterThan(Number(id));
  });

  it("on an install from before the fix, ids seen in the audit trail aren't reused", async () => {
    const first = await app.request("POST", "/api/resources/timeEntries", { duration: 600 });
    const id = first.json.data.sourceId as string;
    await app.request("DELETE", `/api/resources/timeEntries/${id}`);
    app.sqlite.prepare("DELETE FROM app_meta WHERE key LIKE 'source_id_high_water:%'").run();
    const second = await app.request("POST", "/api/resources/timeEntries", { duration: 900 });
    expect(Number(second.json.data.sourceId)).toBeGreaterThan(Number(id));
  });
});

describe("audit log details", () => {
  it("records note edits with before and after", async () => {
    const client = await app.request("POST", "/api/resources/clients", {
      organization: "Acme Inc.",
    });
    const inv = await app.request("POST", "/api/resources/invoices", {
      clientSourceId: client.json.data.sourceId,
      notes: "Thanks for your business",
      lines: [{ name: "Design", quantity: 1, unitCost: 100 }],
    });
    expect(inv.status).toBe(201);
    const id = inv.json.data.sourceId as string;
    expect(
      (await app.request("PUT", `/api/resources/invoices/${id}`, { notes: "Net 30, please" }))
        .status,
    ).toBe(200);
    const details = auditRows().find((r) => r[0] === "invoices.update")?.[3] ?? "";
    expect(details).toContain('Notes: "Thanks for your business" → "Net 30, please"');
  });

  it("shows client, team member and settings changes as readable before and after", async () => {
    const client = await app.request("POST", "/api/resources/clients", {
      organization: "Acme Inc.",
      email: "old@example.com",
    });
    await app.request("PUT", `/api/resources/clients/${client.json.data.sourceId}`, {
      email: "jane@example.com",
    });
    const invited = await app.request("POST", "/api/team-members", {
      firstName: "Casey",
      email: "casey@example.com",
      role: "manager",
    });
    await app.request("PUT", `/api/team-members/${invited.json.data.userSourceId}`, {
      role: "accountant",
      clientAccess: { mode: "specific", clientIds: [client.json.data.sourceId] },
    });
    await app.request("PUT", "/api/settings/time-tracking", { roundTo: "15" });

    const rows = auditRows();
    const detail = (type: string) => rows.find((r) => r[0] === type)?.[3] ?? "";
    expect(detail("clients.update")).toContain("Email: old@example.com → jane@example.com");
    expect(detail("team_members.update")).toContain("Role: manager → accountant");
    expect(detail("team_members.update")).toContain(
      "Client access: All clients → Only specific clients (1)",
    );
    expect(detail("settings.time-tracking.update")).toContain("→ 15");
    for (const r of rows) expect(r[3]).not.toMatch(/^\{"/);
  });

  it("marks changes made with an API token or over MCP", async () => {
    const token = (await app.request("POST", "/api/auth/tokens", { name: "Assistant" })).json
      .token as string;
    app.setCookie("");
    const auth = { Authorization: `Bearer ${token}` };
    expect(
      (await app.request("POST", "/api/resources/clients", { organization: "Acme Inc." }, auth))
        .status,
    ).toBe(201);
    const mcp = await app.request(
      "POST",
      "/api/mcp",
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "create_client", arguments: { data: { organization: "Globex" } } },
      },
      { ...auth, Accept: "application/json, text/event-stream" },
    );
    expect(mcp.status).toBe(200);
    const creates = auditRows().filter((r) => r[0] === "clients.create");
    const actors = creates.map((r) => r[2]);
    expect(actors).toContain('Jane Doe (via API token "Assistant")');
    expect(actors).toContain('Jane Doe (via MCP, API token "Assistant")');
  });

  it("never writes a secret's value", () => {
    expect(diffValues({ apiKey: "old", name: "A" }, { apiKey: "new", name: "B" })).toEqual([
      { field: "apiKey", from: "(hidden)", to: "(hidden, changed)" },
      { field: "name", from: "A", to: "B" },
    ]);
    expect(describeEventPayload({ userSourceId: "1", section: "business", fields: ["a"] })).toBe(
      "Section: business · Fields: a",
    );
  });
});

describe("MCP list_expenses", () => {
  it("filters by category name as well as id", async () => {
    const cat = app.sqlite
      .prepare("SELECT source_id, category FROM expense_categories LIMIT 1")
      .get() as { source_id: string; category: string } | undefined;
    expect(cat).toBeTruthy();
    await app.request("POST", "/api/resources/expenses", {
      vendor: "Paper Co",
      amount: 12,
      categorySourceId: cat!.source_id,
    });
    const call = async (category: string) =>
      (
        await app.request(
          "POST",
          "/api/mcp",
          {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "list_expenses", arguments: { category } },
          },
          { Accept: "application/json, text/event-stream" },
        )
      ).json.result.content[0].text as string;
    expect(await call(cat!.source_id)).toContain("Paper Co");
    expect(await call(cat!.category.toUpperCase())).toContain("Paper Co");
    expect(await call(cat!.category.slice(0, 4).toLowerCase())).toContain("Paper Co");
    // QA round 3: an unknown name is an error that lists the categories, not an empty list.
    const unknown = await call("No such category");
    expect(unknown).not.toContain("Paper Co");
    expect(unknown).toContain('No expense category is called "No such category"');
    expect(unknown).toContain(cat!.category);
  });
});

describe("AI Assistants", () => {
  it("gets the MCP URL from APP_URL", async () => {
    const res = await app.request("GET", "/api/auth/tokens");
    expect(res.json.mcpUrl).toBe("https://books.example.com/api/mcp");
  });
});

describe("actions a role can't take are hidden", () => {
  const perms = (role: keyof typeof ROLE_DEFINITIONS) => ({
    role,
    level: ROLE_DEFINITIONS[role].level,
    modules: ROLE_DEFINITIONS[role].modules,
    capabilities: ROLE_DEFINITIONS[role].capabilities,
  });

  it("employees can't add clients; accountants can't edit or send invoices; managers see no banking", () => {
    expect(canRequest(perms("employee"), "POST", "/api/resources/clients")).toBe(false);
    expect(canRequest(perms("employee"), "GET", "/api/resources/clients")).toBe(true);
    expect(canRequest(perms("manager"), "POST", "/api/resources/clients")).toBe(true);
    expect(canRequest(perms("accountant"), "PUT", "/api/resources/invoices/1")).toBe(false);
    expect(canRequest(perms("accountant"), "POST", "/api/emails/send")).toBe(false);
    expect(canRequest(perms("admin"), "PUT", "/api/resources/invoices/1")).toBe(true);
    expect(canRequest(perms("manager"), "GET", "/api/resources/bankConnections")).toBe(false);
  });

  // QA round 3: Remove Payment and bulk Delete on Payments and Bills showed, then failed with 403.
  it("managers and accountants get no Delete for payments or bills; admins do", () => {
    for (const role of ["manager", "accountant"] as const) {
      for (const path of ["/api/resources/payments/x", "/api/resources/bills/x"])
        expect(canRequest(perms(role), "DELETE", path), `${role} ${path}`).toBe(false);
    }
    expect(canRequest(perms("admin"), "DELETE", "/api/resources/payments/x")).toBe(true);
  });
});
