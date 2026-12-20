// Estimate follow-ups from #509 and #523, through the real API routes. Fictional data only.
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { writeSettingsSection } from "./settings-store";
import { configureEmailBinding } from "./services/email-service";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  configureEmailBinding(null);
  vi.useRealTimers();
  t?.close();
  t = undefined;
});

async function setup() {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  const client = await t.request("POST", "/api/resources/clients", {
    organization: "Acme Inc.",
    email: "jane@example.com",
  });
  expect(client.status).toBe(201);
  return { clientSourceId: String(client.json.data.sourceId) };
}

const LINES = [{ name: "Design", qty: 10, unitCost: 100 }];

async function newEstimate(body: Record<string, unknown> = {}) {
  const res = await t!.request("POST", "/api/resources/estimates", {
    lines: LINES,
    status: "sent",
    ...body,
  });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  return res.json.data as Record<string, any>;
}
const getEstimate = async (id: string) =>
  (await t!.request("GET", `/api/resources/estimates/${id}`)).json.data as Record<string, any>;
const action = (id: string, name: string, body: unknown = {}) =>
  t!.request("POST", `/api/resources/estimates/${id}/actions/${name}`, body);
async function shareToken(id: string) {
  const share = await t!.request("GET", `/api/estimates/${id}/share-link`);
  expect(share.status).toBe(200);
  return String(share.json.token);
}
function enableEmail() {
  configureEmailBinding({ send: vi.fn(async () => ({ messageId: "<m1@example.com>" })) });
  writeSettingsSection(t!.db, "emails", {
    provider: "cloudflare",
    smtpFrom: "billing@example.com",
  });
}

describe("sending an accepted or converted estimate by email (#509)", () => {
  it("logs the send but keeps the status", async () => {
    const { clientSourceId } = await setup();
    enableEmail();
    const accepted = await newEstimate({ clientSourceId });
    expect((await action(accepted.sourceId, "accept", { onBehalfOfClient: true })).status).toBe(
      200,
    );
    const sentAccepted = await action(accepted.sourceId, "send_by_email", {
      to: "jane@example.com",
    });
    expect(sentAccepted.status, JSON.stringify(sentAccepted.json)).toBe(200);
    const a = await getEstimate(accepted.sourceId);
    expect([a.accepted, a.uiStatus]).toEqual([true, "accepted"]);
    expect(a.auditLogsJson.at(-1).event).toBe("Sent");

    const converted = await newEstimate({ clientSourceId });
    expect((await action(converted.sourceId, "convert_to_invoice")).status).toBe(200);
    expect(
      (await action(converted.sourceId, "send_by_email", { to: "jane@example.com" })).status,
    ).toBe(200);
    const c = await getEstimate(converted.sourceId);
    expect([c.invoiced, c.uiStatus]).toEqual([true, "invoiced"]);

    // An open estimate still becomes Sent.
    const draft = await newEstimate({ clientSourceId, status: "draft" });
    expect((await action(draft.sourceId, "send_by_email", { to: "jane@example.com" })).status).toBe(
      200,
    );
    expect((await getEstimate(draft.sourceId)).uiStatus).toBe("sent");
  });
});

describe("editing a converted estimate (#509)", () => {
  it("refuses line and total changes, and allows notes and unchanged lines", async () => {
    const { clientSourceId } = await setup();
    const est = await newEstimate({ clientSourceId, depositPercent: 50 });
    expect((await action(est.sourceId, "accept", { onBehalfOfClient: true })).status).toBe(200);
    expect((await action(est.sourceId, "convert_to_invoice")).status).toBe(200);

    const put = (body: Record<string, unknown>) =>
      t!.request("PUT", `/api/resources/estimates/${est.sourceId}`, body);
    expect((await put({ lines: [{ name: "Design", qty: 20, unitCost: 100 }] })).status).toBe(409);
    expect((await put({ discountValue: 10 })).status).toBe(409);
    expect((await put({ notes: "Thanks" })).status).toBe(200);
    expect((await put({ lines: LINES })).status).toBe(200);
    const after = await getEstimate(est.sourceId);
    expect([after.amount, after.accepted, after.invoiced, after.uiStatus]).toEqual([
      "1000.00",
      true,
      true,
      "invoiced",
    ]);
  });
});

describe("estimate Valid Until on the client's page (#523)", () => {
  it("sends the date and the business timezone, and refuses acceptance once it has passed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    // 11 pm in New York on Dec 18 (already Dec 19 in UTC): still valid through the 18th.
    vi.setSystemTime(new Date("2026-12-19T04:00:00Z"));
    const { clientSourceId } = await setup();
    const est = await newEstimate({ clientSourceId, dueDate: "2026-12-18" });
    const token = await shareToken(est.sourceId);
    const owner = t!.getCookie();
    t!.setCookie("");

    let page = await t!.request("GET", `/api/public/estimates/${token}`);
    expect(page.json.data.estimate).toMatchObject({
      validUntil: "2026-12-18",
      expired: false,
      acceptable: true,
    });
    expect(page.json.data.business.timezone).toBe("America/New_York");

    vi.setSystemTime(new Date("2026-12-19T06:00:00Z")); // 1 am Dec 19 in New York
    page = await t!.request("GET", `/api/public/estimates/${token}`);
    expect(page.json.data.estimate).toMatchObject({ expired: true, acceptable: false });
    const refused = await t!.request("POST", `/api/public/estimates/${token}/accept`, {
      signerName: "Jane Doe",
    });
    expect(refused.status).toBe(409);
    expect(refused.json.code).toBe("estimate_expired");

    // A new Valid Until re-opens it.
    t!.setCookie(owner);
    expect(
      (
        await t!.request("PUT", `/api/resources/estimates/${est.sourceId}`, {
          dueDate: "2026-12-31",
        })
      ).status,
    ).toBe(200);
    t!.setCookie("");
    expect(
      (
        await t!.request("POST", `/api/public/estimates/${token}/accept`, {
          signerName: "Jane Doe",
        })
      ).status,
    ).toBe(200);
  });
});
