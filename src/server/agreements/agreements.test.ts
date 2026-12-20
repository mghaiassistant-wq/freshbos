/**
 * Agreements clients e-sign (#361): templates and merge fields, signing in order with typed and
 * drawn signatures, the countersignature, the signed PDF and its audit trail, the tamper checks
 * (SHA-256 of the signed text and of the stored PDF), decline, void, expiry, reminders, the "when
 * signed" actions and permissions.
 */
import { eq } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../../db/schema";
import { agreementHashInput, sha256Hex } from "../../shared/agreements";
import { checkApiEndpointPermission } from "../../shared/api-permissions";
import { ROLE_DEFINITIONS } from "../../shared/roles";
import { createTypedResource } from "../repositories/resources";
import { createSession } from "../services/auth-store";
import { createTeamMemberRecord } from "../services/auth-service";
import { configureEmailBinding } from "../services/email-service";
import type { EmailBinding } from "../services/email-service";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import {
  AGREEMENTS_RETRY_MS,
  agreementsPendingAt,
  drawnSignatureHasInk,
  expiryAt,
  pdfFilename,
  runAgreementsStep,
} from "./agreements";
import type { AgreementDeps } from "./agreements";
import { readablePdf } from "../pdf-test-text";

/** A 1×1 PNG: a "drawing" with no real mark on it, which the server refuses. */
const BLANK_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

/** A greyscale PNG data URL, `width`×`height`, white with a dark stroke where `ink(x, y)`. */
async function pngDataUrl(width: number, height: number, ink: (x: number, y: number) => boolean) {
  const raw = new Uint8Array(height * (width + 1));
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) raw[y * (width + 1) + 1 + x] = ink(x, y) ? 20 : 255;
  const idat = new Uint8Array(
    await new Response(
      new Blob([raw]).stream().pipeThrough(new CompressionStream("deflate")),
    ).arrayBuffer(),
  );
  const chunk = (type: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length);
    new DataView(out.buffer).setUint32(0, data.length);
    out.set(new TextEncoder().encode(type), 4);
    out.set(data, 8);
    return out;
  };
  const ihdr = new Uint8Array(13);
  new DataView(ihdr.buffer).setUint32(0, width);
  new DataView(ihdr.buffer).setUint32(4, height);
  ihdr.set([8, 0, 0, 0, 0], 8);
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", idat),
    chunk("IEND", new Uint8Array()),
  ];
  return `data:image/png;base64,${Buffer.from(Buffer.concat(parts)).toString("base64")}`;
}

/** A drawn signature as the signature pad sends it: a stroke across a 600×160 canvas. */
let PNG = "";
/** The same canvas with a single dot. */
let DOT_PNG = "";
beforeAll(async () => {
  PNG = await pngDataUrl(600, 160, (x, y) => x > 40 && x < 400 && Math.abs(y - 80 - (x % 30)) < 3);
  DOT_PNG = await pngDataUrl(600, 160, (x, y) => x >= 300 && x < 303 && y >= 80 && y < 83);
});

type App = ReturnType<typeof createTestApp>;
let t: App;
let owner = "";
let sends: Array<{ to: string[]; subject: string; text: string; attachments: string[] }>;
let clientId = "";

const any = (v: unknown) => v as Record<string, any>;

beforeEach(async () => {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  owner = t.getCookie();
  sends = [];
  const binding: EmailBinding = {
    send: vi.fn(async (m) => {
      sends.push({
        to: m.to,
        subject: m.subject,
        text: String(m.text ?? ""),
        attachments: (m.attachments ?? []).map((a: { filename: string }) => a.filename),
      });
      return { messageId: `<m${sends.length}@example.com>` };
    }),
  };
  configureEmailBinding(binding);
  writeSettingsSection(t.db, "emails", { provider: "cloudflare", smtpFrom: "billing@example.com" });
  clientId = any(
    createTypedResource(t.db, "clients", {
      organization: "Globex Corp",
      firstName: "Sam",
      lastName: "Client",
      email: "sam@example.com",
    }),
  ).sourceId;
});

afterEach(() => {
  configureEmailBinding(null);
  t.close();
});

function as(cookie: string) {
  t.setCookie(cookie);
  return t;
}

/** The signing link token from the last email sent to `email`. */
function tokenFor(email: string): string {
  const mail = [...sends].reverse().find((s) => s.to.includes(email) && s.text.includes("/sign/"));
  const m = mail ? /\/sign\/([A-Za-z0-9_-]+)/.exec(mail.text) : null;
  if (!m) throw new Error(`No signing link sent to ${email}`);
  return m[1];
}

async function draft(body: Record<string, unknown> = {}) {
  const res = await as(owner).request("POST", "/api/agreements", {
    title: "Services agreement with {{client.name}}",
    bodyHtml:
      "<p>{{client.name}} hires {{business.name}} for {{agreement.amount}}, from {{agreement.effective_date}}.</p>",
    clientSourceId: clientId,
    amount: "1500",
    currencyCode: "USD",
    effectiveDate: "2027-01-04",
    signers: [
      { name: "Sam Client", email: "sam@example.com" },
      { name: "Pat Partner", email: "pat@example.com" },
    ],
    ...body,
  });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  return res.json.data as Record<string, any>;
}

const sign = (
  token: string,
  signature: Record<string, unknown>,
  extra: Record<string, unknown> = {},
) =>
  t.request("POST", `/api/public/agreements/${token}/sign`, {
    signature,
    consent: true,
    ...extra,
  });

describe("agreements", () => {
  it("fills merge fields when sent, signs in order (typed then drawn), countersigns and stores a signed PDF with its audit trail", async () => {
    const a = await draft({ signingOrder: true, requiresCountersign: true });
    expect(a.status).toBe("draft");
    expect(a.preview.html).toContain("Globex Corp hires Acme Inc. for $1,500.00");
    expect(a.agreementNumber).toBe("AGR-0001");

    const sent = await as(owner).request("POST", `/api/agreements/${a.sourceId}/send`, {});
    expect(sent.status, JSON.stringify(sent.json)).toBe(200);
    expect(sent.json.data.title).toBe("Services agreement with Globex Corp");
    expect(sent.json.data.contentHtml).toContain("January 4, 2027");
    const hash = sent.json.data.contentHash as string;
    expect(hash).toBe(
      await sha256Hex(agreementHashInput(sent.json.data.title, sent.json.data.contentHtml)),
    );
    // In order: only the first signer is emailed, and the link isn't kept in the email history.
    expect(sends.map((s) => s.to[0])).toEqual(["sam@example.com"]);
    expect(sends[0].subject).toBe("Please sign: Services agreement with Globex Corp");
    const stored = t.db.select().from(schema.sentEmails).all();
    expect(stored.every((e) => !String(e.body).includes("/sign/"))).toBe(true);

    // The second signer's link doesn't work before it's their turn: there isn't one yet.
    expect(() => tokenFor("pat@example.com")).toThrow();
    const sam = tokenFor("sam@example.com");
    t.setCookie("");
    const page = await t.request("GET", `/api/public/agreements/${sam}`);
    expect(page.status).toBe(200);
    expect(page.json.data.you).toMatchObject({ canSign: true, name: "Sam Client" });
    expect(page.json.data.agreement).toMatchObject({ intact: true, contentHash: hash });
    expect(JSON.stringify(page.json)).not.toContain("pat@example.com");
    await t.request("POST", `/api/public/agreements/${sam}/viewed`, {});

    // Consent and a name are required.
    expect(
      (await sign(sam, { type: "typed", text: "Sam Client" }, { consent: false })).status,
    ).toBe(400);
    expect(
      (await sign(sam, { type: "drawn", text: "Sam Client", image: "data:image/gif;base64,R0lG" }))
        .status,
    ).toBe(400);
    const s1 = await sign(sam, { type: "typed", text: "Sam Client" }, { contentHash: hash });
    expect(s1.status, JSON.stringify(s1.json)).toBe(200);
    expect((await sign(sam, { type: "typed", text: "Sam Client" })).status).toBe(409);

    // The next signer is emailed now.
    const pat = tokenFor("pat@example.com");
    const s2 = await sign(
      pat,
      { type: "drawn", text: "Pat Partner", image: PNG },
      { contentHash: hash },
    );
    expect(s2.status, JSON.stringify(s2.json)).toBe(200);

    let detail = (await as(owner).request("GET", `/api/agreements/${a.sourceId}`)).json.data;
    expect(detail.status).toBe("awaiting_countersign");
    expect(detail.signers.map((s: any) => [s.status, s.signature.type])).toEqual([
      ["signed", "typed"],
      ["signed", "drawn"],
    ]);

    const cs = await as(owner).request("POST", `/api/agreements/${a.sourceId}/countersign`, {
      signature: { type: "typed", text: "Jane Doe" },
      consent: true,
      contentHash: hash,
    });
    expect(cs.status, JSON.stringify(cs.json)).toBe(200);
    detail = cs.json.data;
    expect(detail.status).toBe("completed");
    expect(detail.signedPdfHash).toMatch(/^[0-9a-f]{64}$/);
    expect(detail.trail.map((e: any) => e.text)).toEqual([
      "Created by Jane Doe",
      "Sent to Sam Client <sam@example.com>",
      "Opened by Sam Client",
      "Signed by Sam Client (typed signature)",
      "Sent to Pat Partner <pat@example.com>",
      "Signed by Pat Partner (drawn signature)",
      "Everyone signed: waiting for the countersignature",
      "Countersigned by Jane Doe (typed signature)",
      "Completed: everyone signed",
    ]);

    // The signed PDF: stored in R2 with its SHA-256, emailed to both signers, downloadable by both sides.
    const key = `agreements/${a.sourceId}/signed.pdf`;
    const bytes = t.storage.objects.get(key)!;
    expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe("%PDF-");
    expect(await sha256Hex(bytes)).toBe(detail.signedPdfHash);
    const pdfText = readablePdf(bytes);
    expect(pdfText).toContain(hash);
    expect(pdfText).toContain("AUDIT TRAIL");
    const completedMails = sends.filter((s) => s.subject.startsWith("Signed:"));
    expect(completedMails.map((s) => s.to[0]).sort()).toEqual([
      "pat@example.com",
      "sam@example.com",
    ]);
    expect(completedMails[0].attachments).toEqual(["Agreement-AGR-0001-signed.pdf"]);
    const own = await t.app.request(`https://books.example.com/api/agreements/${a.sourceId}/pdf`, {
      headers: { Cookie: owner },
    });
    expect(own.status).toBe(200);
    expect(await sha256Hex(new Uint8Array(await own.arrayBuffer()))).toBe(detail.signedPdfHash);
    const theirs = await t.app.request(
      `https://books.example.com/api/public/agreements/${pat}/pdf`,
    );
    expect(theirs.status).toBe(200);
    expect(theirs.headers.get("content-disposition")).toContain("Agreement-AGR-0001-signed.pdf");

    // Every step is in the audit log (app events).
    const types = t.db
      .select()
      .from(schema.appEvents)
      .all()
      .map((e) => e.type)
      .filter((x) => x.startsWith("agreements."));
    expect(types).toEqual(
      expect.arrayContaining([
        "agreements.create",
        "agreements.sent",
        "agreements.viewed",
        "agreements.signed",
        "agreements.awaiting_countersign",
        "agreements.countersigned",
        "agreements.completed",
      ]),
    );
  });

  it("refuses to sign text that changed after it was sent, and a stored PDF that changed", async () => {
    const a = await draft({ signers: [{ name: "Sam Client", email: "sam@example.com" }] });
    const sent = (await as(owner).request("POST", `/api/agreements/${a.sourceId}/send`, {})).json
      .data;
    const token = tokenFor("sam@example.com");
    t.setCookie("");

    // The page shows one text, the signer posts the fingerprint of another: refused.
    const wrong = await sign(
      token,
      { type: "typed", text: "Sam Client" },
      { contentHash: "0".repeat(64) },
    );
    expect(wrong.status).toBe(409);
    expect(wrong.json.code).toBe("content_changed");

    // The stored text is changed behind the fingerprint's back.
    t.sqlite
      .prepare("UPDATE agreements SET content_html = ? WHERE source_id = ?")
      .run("<p>Globex Corp owes everything.</p>", a.sourceId);
    const page = await t.request("GET", `/api/public/agreements/${token}`);
    expect(page.json.data.agreement.intact).toBe(false);
    expect(page.json.data.you.canSign).toBe(false);
    const tampered = await sign(
      token,
      { type: "typed", text: "Sam Client" },
      { contentHash: sent.contentHash },
    );
    expect(tampered.status).toBe(409);
    expect(tampered.json.code).toBe("content_changed");
    expect((await as(owner).request("GET", `/api/agreements/${a.sourceId}`)).json.data.intact).toBe(
      false,
    );

    // Put the text back: it signs, completes, and the stored PDF is checked when downloaded.
    t.sqlite
      .prepare("UPDATE agreements SET content_html = ? WHERE source_id = ?")
      .run(sent.contentHtml, a.sourceId);
    t.setCookie("");
    expect((await sign(token, { type: "typed", text: "Sam Client" })).status).toBe(200);
    const key = `agreements/${a.sourceId}/signed.pdf`;
    const pdf = t.storage.objects.get(key)!;
    t.storage.objects.set(key, new Uint8Array([...pdf.slice(0, -10), 1, 2, 3]));
    const res = await t.app.request(`https://books.example.com/api/public/agreements/${token}/pdf`);
    expect(res.status).toBe(409);
  });

  it("won't send with an unknown merge field, and a sent agreement can't be edited", async () => {
    const a = await draft({ bodyHtml: "<p>Hello {{client.nmae}}</p>" });
    const res = await as(owner).request("POST", `/api/agreements/${a.sourceId}/send`, {});
    expect(res.status).toBe(400);
    expect(res.json.error).toContain("{{client.nmae}}");
    await as(owner).request("PUT", `/api/agreements/${a.sourceId}`, { bodyHtml: "<p>Hello</p>" });
    expect((await as(owner).request("POST", `/api/agreements/${a.sourceId}/send`, {})).status).toBe(
      200,
    );
    const edit = await as(owner).request("PUT", `/api/agreements/${a.sourceId}`, {
      title: "Other",
    });
    expect(edit.status).toBe(409);
  });

  it("creates from a template, and lists templates", async () => {
    const tpl = await as(owner).request("POST", "/api/agreements/templates", {
      name: "Retainer",
      title: "Retainer for {{client.name}}",
      bodyHtml: "<p>Monthly {{recurring.amount}}</p><script>alert(1)</script>",
    });
    expect(tpl.status).toBe(201);
    expect(tpl.json.data.bodyHtml).not.toContain("script");
    const a = await as(owner).request("POST", "/api/agreements", {
      templateSourceId: tpl.json.data.sourceId,
      clientSourceId: clientId,
    });
    expect(a.json.data.title).toBe("Retainer for {{client.name}}");
    expect(a.json.data.preview.title).toBe("Retainer for Globex Corp");
    expect((await t.request("GET", "/api/agreements/templates")).json.data).toHaveLength(1);
  });

  it("a signer can decline with a reason; the business can void; drafts and voided ones can be deleted", async () => {
    const a = await draft();
    await as(owner).request("POST", `/api/agreements/${a.sourceId}/send`, {});
    t.setCookie("");
    const declined = await t.request(
      "POST",
      `/api/public/agreements/${tokenFor("pat@example.com")}/decline`,
      {
        reason: "Wrong amount",
      },
    );
    expect(declined.status).toBe(200);
    const d = (await as(owner).request("GET", `/api/agreements/${a.sourceId}`)).json.data;
    expect(d.status).toBe("declined");
    expect(d.signers[1]).toMatchObject({ status: "declined", declineReason: "Wrong amount" });
    t.setCookie("");
    expect(
      (await sign(tokenFor("sam@example.com"), { type: "typed", text: "Sam Client" })).status,
    ).toBe(409);

    const b = await draft();
    await as(owner).request("POST", `/api/agreements/${b.sourceId}/send`, {});
    const before = sends.length;
    const voided = await as(owner).request("POST", `/api/agreements/${b.sourceId}/void`, {
      reason: "Sent by mistake",
    });
    expect(voided.json.data.status).toBe("voided");
    expect(sends.slice(before).map((s) => s.subject)).toEqual([
      "Cancelled: Services agreement with Globex Corp",
      "Cancelled: Services agreement with Globex Corp",
    ]);
    t.setCookie("");
    const page = await t.request("GET", `/api/public/agreements/${tokenFor("sam@example.com")}`);
    expect(page.json.data.agreement.status).toBe("voided");
    expect((await as(owner).request("DELETE", `/api/agreements/${b.sourceId}`)).status).toBe(200);
    t.setCookie("");
    expect(
      (await t.request("GET", `/api/public/agreements/${tokenFor("sam@example.com")}`)).status,
    ).toBe(404);
  });

  it("expires after the sign-by date and reminds signers who haven't signed", async () => {
    const a = await draft({ reminderDays: 2, expiresOn: "2099-01-31" });
    await as(owner).request("POST", `/api/agreements/${a.sourceId}/send`, {});
    const deps: AgreementDeps = {
      db: t.db,
      sqlite: t.sqlite,
      storage: t.storage,
      recordEvent: t.services.recordEvent,
      linkBase: "https://books.example.com",
    };
    const due = agreementsPendingAt(t.db)!;
    expect(due - Date.now()).toBeGreaterThan(1.9 * 86_400_000);
    const before = sends.length;
    await runAgreementsStep(deps, new Date(due + 1000));
    const reminders = sends.slice(before);
    expect(reminders.map((s) => s.subject)).toEqual([
      "Reminder: Services agreement with Globex Corp is waiting for your signature",
      "Reminder: Services agreement with Globex Corp is waiting for your signature",
    ]);
    expect(reminders[0].text).toContain("/sign/");
    // Not again until another two days have passed.
    await runAgreementsStep(deps, new Date(due + 2000));
    expect(sends.length).toBe(before + 2);

    t.db
      .update(schema.agreements)
      .set({ expiresOn: "2020-01-01" })
      .where(eq(schema.agreements.sourceId, a.sourceId))
      .run();
    await runAgreementsStep(deps);
    const row = t.db
      .select()
      .from(schema.agreements)
      .where(eq(schema.agreements.sourceId, a.sourceId))
      .get()!;
    expect(row.status).toBe("expired");
    t.setCookie("");
    expect(
      (await sign(tokenFor("sam@example.com"), { type: "typed", text: "Sam Client" })).status,
    ).toBe(409);
  });

  it("when signed, sends the linked draft invoice and activates the linked recurring template", async () => {
    const invoice = any(
      createTypedResource(t.db, "invoices", {
        clientSourceId: clientId,
        lines: [{ name: "First month", qty: 1, unitCost: 1500 }],
      }),
    );
    const template = any(
      createTypedResource(t.db, "recurringProfiles", {
        clientSourceId: clientId,
        frequency: "m",
        status: "paused",
        lines: [{ name: "Retainer", qty: 1, unitCost: 1500 }],
      }),
    );
    const a = await draft({
      signers: [{ name: "Sam Client", email: "sam@example.com" }],
      invoiceSourceId: invoice.sourceId,
      onSignedSendInvoice: true,
      recurringProfileSourceId: template.sourceId,
      onSignedActivateRecurring: true,
    });
    await as(owner).request("POST", `/api/agreements/${a.sourceId}/send`, {});
    t.setCookie("");
    expect(
      (await sign(tokenFor("sam@example.com"), { type: "typed", text: "Sam Client" })).status,
    ).toBe(200);
    const d = (await as(owner).request("GET", `/api/agreements/${a.sourceId}`)).json.data;
    expect(d.onSignedResult).toMatchObject({ invoice: { ok: true }, recurring: { ok: true } });
    const inv = t.db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.sourceId, invoice.sourceId))
      .get()!;
    expect(String(inv.status).toLowerCase()).not.toBe("draft");
    const rec = t.db
      .select()
      .from(schema.recurringProfiles)
      .where(eq(schema.recurringProfiles.sourceId, template.sourceId))
      .get()!;
    expect(rec.status).toBe("active");
    expect(sends.some((s) => s.to.includes("sam@example.com") && /invoice/i.test(s.subject))).toBe(
      true,
    );
  });
});

describe("agreement QA fixes (R5)", () => {
  const deps = (): AgreementDeps => ({
    db: t.db,
    sqlite: t.sqlite,
    storage: t.storage,
    recordEvent: t.services.recordEvent,
    linkBase: "https://books.example.com",
  });
  const signerRows = (agreementSourceId: string) =>
    t.db
      .select()
      .from(schema.agreementSigners)
      .where(eq(schema.agreementSigners.agreementSourceId, agreementSourceId))
      .all();

  it("expires at local midnight in the business timezone", () => {
    // America/New_York in December is UTC-5: the day after Dec 18 starts at 05:00 UTC.
    expect(expiryAt({ expiresOn: "2026-12-18" }, "America/New_York")).toBe(
      Date.UTC(2026, 11, 19, 5),
    );
    // In summer, UTC-4.
    expect(expiryAt({ expiresOn: "2026-07-01" }, "America/New_York")).toBe(Date.UTC(2026, 6, 2, 4));
    // Ahead of UTC: Auckland in December is UTC+13.
    expect(expiryAt({ expiresOn: "2026-12-18" }, "Pacific/Auckland")).toBe(
      Date.UTC(2026, 11, 18, 11),
    );
    expect(expiryAt({ expiresOn: "2027-02-30" }, "UTC")).toBeNull();
  });

  it("never asks the alarm to fire again straight away", async () => {
    // Signed-by today: before the fix, the alarm was set to UTC midnight, which in a timezone
    // behind UTC had passed while the business's day hadn't, and the alarm fired over and over.
    const a = await draft({ reminderDays: 1 });
    await as(owner).request("POST", `/api/agreements/${a.sourceId}/send`, {});
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(
      new Date(),
    );
    t.db
      .update(schema.agreements)
      .set({ expiresOn: today })
      .where(eq(schema.agreements.sourceId, a.sourceId))
      .run();
    const before = Date.now();
    const next = await runAgreementsStep(deps());
    expect(next).not.toBeNull();
    expect(next!).toBeGreaterThan(before);
    expect(next!).toBe(Math.min(expiryAt({ expiresOn: today }, "America/New_York")!, next!));

    // A reminder that is due but can't go out (the step ran and it's still due) waits, too.
    t.db
      .update(schema.agreementSigners)
      .set({ sentAt: new Date(Date.now() - 3 * 86_400_000).toISOString() })
      .where(eq(schema.agreementSigners.agreementSourceId, a.sourceId))
      .run();
    const now = Date.now();
    expect(agreementsPendingAt(t.db, now, AGREEMENTS_RETRY_MS)).toBe(now + AGREEMENTS_RETRY_MS);
    configureEmailBinding({
      send: vi.fn(async () => {
        throw new Error("down");
      }),
    });
    const t0 = Date.now();
    const retry = await runAgreementsStep(deps());
    expect(retry!).toBeGreaterThan(t0);
  });

  it("refuses links to another client's invoice, estimate or recurring template", async () => {
    const other = any(
      createTypedResource(t.db, "clients", { organization: "Initech", email: "o@example.com" }),
    ).sourceId;
    const theirs = any(
      createTypedResource(t.db, "invoices", {
        clientSourceId: other,
        lines: [{ name: "Work", qty: 1, unitCost: 10 }],
      }),
    ).sourceId;
    const template = any(
      createTypedResource(t.db, "recurringProfiles", {
        clientSourceId: other,
        frequency: "m",
        status: "paused",
        lines: [{ name: "Retainer", qty: 1, unitCost: 10 }],
      }),
    ).sourceId;
    const base = {
      title: "Links",
      bodyHtml: "<p>Text</p>",
      clientSourceId: clientId,
      signers: [{ name: "Sam Client", email: "sam@example.com" }],
    };
    let res = await as(owner).request("POST", "/api/agreements", {
      ...base,
      invoiceSourceId: theirs,
      onSignedSendInvoice: true,
    });
    expect(res.status).toBe(400);
    expect(res.json.error).toMatch(/another client/);
    res = await as(owner).request("POST", "/api/agreements", {
      ...base,
      recurringProfileSourceId: template,
    });
    expect(res.status).toBe(400);
    // Nothing was saved by the failed requests.
    expect(t.db.select().from(schema.agreements).all()).toHaveLength(0);

    // Linking this client's own invoice, then switching the client, is refused too.
    const mine = any(
      createTypedResource(t.db, "invoices", {
        clientSourceId: clientId,
        lines: [{ name: "Work", qty: 1, unitCost: 10 }],
      }),
    ).sourceId;
    const a = await draft({ invoiceSourceId: mine });
    res = await as(owner).request("PUT", `/api/agreements/${a.sourceId}`, {
      clientSourceId: other,
    });
    expect(res.status).toBe(400);
    // A draft invoice with no client can be linked.
    const loose = any(
      createTypedResource(t.db, "invoices", { lines: [{ name: "Work", qty: 1, unitCost: 10 }] }),
    ).sourceId;
    res = await as(owner).request("PUT", `/api/agreements/${a.sourceId}`, {
      invoiceSourceId: loose,
    });
    expect(res.status).toBe(200);
  });

  it("saves nothing when a create fails, and refuses impossible dates and amounts", async () => {
    const res = await as(owner).request("POST", "/api/agreements", {
      title: "Dupes",
      signers: [
        { name: "A", email: "a@example.com" },
        { name: "B", email: "A@example.com" },
      ],
    });
    expect(res.status).toBe(400);
    expect(t.db.select().from(schema.agreements).all()).toHaveLength(0);
    for (const body of [
      { expiresOn: "2027-02-30" },
      { effectiveDate: "2027-13-45" },
      { expiresOn: "not-a-date" },
      { amount: "-50" },
      { amount: "1e20" },
      { amount: "12.345" },
    ]) {
      const r = await as(owner).request("POST", "/api/agreements", { title: "Bad", ...body });
      expect(r.status, JSON.stringify(body)).toBe(400);
    }
    expect(t.db.select().from(schema.agreements).all()).toHaveLength(0);
    const ok = await draft({ expiresOn: "", effectiveDate: "2028-02-29", amount: "0" });
    expect(ok.agreementNumber).toBe("AGR-0001");
    expect(ok.expiresOn).toBeNull();
    expect(ok.effectiveDate).toBe("2028-02-29");
  });

  it("fills {{recurring.frequency}} in words and {{agreement.title}} with the filled title", async () => {
    const template = any(
      createTypedResource(t.db, "recurringProfiles", {
        clientSourceId: clientId,
        frequency: "m",
        status: "paused",
        lines: [{ name: "Retainer", qty: 1, unitCost: 10 }],
      }),
    ).sourceId;
    const a = await draft({
      recurringProfileSourceId: template,
      bodyHtml: "<p>{{agreement.title}}: billed {{recurring.frequency}}.</p>",
    });
    expect(a.preview.html).toContain("Services agreement with Globex Corp: billed monthly.");
    const fr = await draft({
      language: "fr",
      recurringProfileSourceId: template,
      bodyHtml: "<p>{{recurring.frequency}}</p>",
    });
    expect(fr.preview.html).toContain("mensuel");

    // Duplicating a sent agreement starts from the title as written, merge fields and all.
    await as(owner).request("POST", `/api/agreements/${a.sourceId}/send`, {});
    const copy = await as(owner).request("POST", `/api/agreements/${a.sourceId}/duplicate`, {});
    expect(copy.json.data.title).toBe("Services agreement with {{client.name}}");
  });

  it("throttles reminders sent by hand, and they don't use up the automatic ones", async () => {
    const a = await draft({ signers: [{ name: "Sam Client", email: "sam@example.com" }] });
    await as(owner).request("POST", `/api/agreements/${a.sourceId}/send`, {});
    const remind = () => as(owner).request("POST", `/api/agreements/${a.sourceId}/remind`, {});
    // The invite just went out.
    expect((await remind()).status).toBe(429);
    t.db
      .update(schema.agreementSigners)
      .set({ sentAt: new Date(Date.now() - 2 * 3_600_000).toISOString() })
      .where(eq(schema.agreementSigners.agreementSourceId, a.sourceId))
      .run();
    const before = sends.length;
    expect((await remind()).status).toBe(200);
    expect((await remind()).status).toBe(429);
    expect(sends.length).toBe(before + 1);
    expect(signerRows(a.sourceId)[0].reminderCount).toBe(0);
  });

  it("refuses a blank or tiny drawn signature", async () => {
    expect(await drawnSignatureHasInk(PNG)).toBe(true);
    expect(await drawnSignatureHasInk(BLANK_PNG)).toBe(false);
    expect(await drawnSignatureHasInk(DOT_PNG)).toBe(false);
    const a = await draft({
      requiresCountersign: true,
      signers: [{ name: "Sam Client", email: "sam@example.com" }],
    });
    await as(owner).request("POST", `/api/agreements/${a.sourceId}/send`, {});
    t.setCookie("");
    const token = tokenFor("sam@example.com");
    for (const image of [BLANK_PNG, DOT_PNG]) {
      const r = await sign(token, { type: "drawn", text: "Sam Client", image });
      expect(r.status).toBe(400);
      expect(r.json.code).toBe("signature_invalid");
    }
    expect((await sign(token, { type: "drawn", text: "Sam Client", image: PNG })).status).toBe(200);
    const cs = await as(owner).request("POST", `/api/agreements/${a.sourceId}/countersign`, {
      signature: { type: "drawn", text: "Owner Person", image: BLANK_PNG },
      consent: true,
    });
    expect(cs.status).toBe(400);
  });

  it("hides agreement emails from members without Estimates, and names the agreement in notifications", async () => {
    const m = createTeamMemberRecord(
      t.db,
      { email: "accountant@example.com", firstName: "Ada", role: "accountant" },
      { status: "Active" },
    );
    const accountant = t.sessionCookie(m.userSourceId);
    const a = await draft({ signers: [{ name: "Sam Client", email: "sam@example.com" }] });
    await as(owner).request("POST", `/api/agreements/${a.sourceId}/send`, {});
    const agreementEmails = (rows: Array<Record<string, unknown>>) =>
      rows.filter((r) => (r.entityType ?? r.entity_type) === "agreement");
    expect(agreementEmails((await as(owner).request("GET", "/api/emails")).json.data)).toHaveLength(
      1,
    );
    expect(
      agreementEmails((await as(accountant).request("GET", "/api/emails")).json.data),
    ).toHaveLength(0);

    t.setCookie("");
    const declined = await t.request(
      "POST",
      `/api/public/agreements/${tokenFor("sam@example.com")}/decline`,
      { reason: "Too expensive" },
    );
    expect(declined.status).toBe(200);
    const notes = (await as(owner).request("GET", "/api/notifications")).json.data as Array<
      Record<string, any>
    >;
    const note = notes.find((n) => n.type === "agreements.declined");
    expect(note).toMatchObject({
      title: "Sam Client declined AGR-0001 (Services agreement with Globex Corp)",
      message: "Too expensive",
      linkUrl: `/agreements/${a.sourceId}`,
    });
    const forAccountant = (await as(accountant).request("GET", "/api/notifications")).json
      .data as Array<Record<string, any>>;
    expect(forAccountant.some((n) => String(n.type).startsWith("agreements."))).toBe(false);
  });

  it("refuses to send an agreement with no text or only blank markup", async () => {
    for (const bodyHtml of [
      "",
      "   ",
      "<p><br></p>",
      "<p>&nbsp;</p>",
      "<p>{{client.address}}</p>",
    ]) {
      const a = await draft({
        bodyHtml,
        signers: [{ name: "Sam Client", email: "sam@example.com" }],
      });
      const res = await as(owner).request("POST", `/api/agreements/${a.sourceId}/send`, {});
      expect(res.status, `bodyHtml=${JSON.stringify(bodyHtml)}`).toBe(400);
      expect(res.json.error).toBe("Write the agreement first.");
    }
  });
});

describe("agreement permissions", () => {
  const perms = (role: keyof typeof ROLE_DEFINITIONS) => ROLE_DEFINITIONS[role];

  it("reads with Estimates, changes with Create Invoices, countersigns as owner or admin", () => {
    const check = (role: keyof typeof ROLE_DEFINITIONS, method: string, path: string) =>
      checkApiEndpointPermission(method, path, perms(role)).allowed;
    expect(check("manager", "GET", "/api/agreements")).toBe(true);
    expect(check("manager", "POST", "/api/agreements")).toBe(true);
    expect(check("manager", "POST", "/api/agreements/agr-1/send")).toBe(true);
    expect(check("manager", "POST", "/api/agreements/agr-1/countersign")).toBe(false);
    expect(check("admin", "POST", "/api/agreements/agr-1/countersign")).toBe(true);
    for (const role of ["accountant", "employee", "contractor"] as const) {
      expect(check(role, "GET", "/api/agreements")).toBe(false);
      expect(check(role, "POST", "/api/agreements")).toBe(false);
    }
  });

  it("is enforced on the API", async () => {
    const member = (email: string, role: "manager" | "employee") => {
      const m = createTeamMemberRecord(
        t.db,
        { email, firstName: "Sam", role },
        { status: "Active" },
      );
      return t.sessionCookie(m.userSourceId);
    };
    const manager = member("manager@example.com", "manager");
    const employee = member("employee@example.com", "employee");
    const a = await draft({
      requiresCountersign: true,
      signers: [{ name: "Sam Client", email: "sam@example.com" }],
    });
    expect((await as(employee).request("GET", "/api/agreements")).status).toBe(403);
    expect((await as(employee).request("POST", "/api/agreements", { title: "x" })).status).toBe(
      403,
    );
    expect((await as(manager).request("GET", "/api/agreements")).status).toBe(200);
    expect(
      (await as(manager).request("POST", `/api/agreements/${a.sourceId}/send`, {})).status,
    ).toBe(200);
    t.setCookie("");
    expect(
      (await sign(tokenFor("sam@example.com"), { type: "typed", text: "Sam Client" })).status,
    ).toBe(200);
    const cs = await as(manager).request("POST", `/api/agreements/${a.sourceId}/countersign`, {
      signature: { type: "typed", text: "Sam Manager" },
      consent: true,
    });
    expect(cs.status).toBe(403);
    // Signing links can't be used to read anything in the app.
    t.setCookie("");
    expect((await t.request("GET", `/api/agreements/${a.sourceId}`)).status).toBe(401);
  });
});

describe("agreement PDF file names", () => {
  it("are in the agreement's language, in plain ASCII", () => {
    const row = (language: string | null) =>
      ({ language, agreementNumber: "AGR-0047" }) as Parameters<typeof pdfFilename>[0];
    expect(pdfFilename(row("fr"), true)).toBe("Contrat-AGR-0047-signe.pdf");
    expect(pdfFilename(row("de"), false)).toBe("Vereinbarung-AGR-0047.pdf");
    expect(pdfFilename(row(null), true)).toBe("Agreement-AGR-0047-signed.pdf");
    // No Latin letters: English.
    expect(pdfFilename(row("ru"), true)).toBe("Agreement-AGR-0047-signed.pdf");
  });
});
