/**
 * /api/files follows record scope for files that aren't on a record the member can already see:
 * - unlinked uploads (the Expenses → Uploads inbox, receipts emailed in) are listed to members who
 *   see only their own expenses only when they uploaded them;
 * - a document uploaded for a new bill needs the Bills permission, before it's attached too;
 * - a client's files follow the clients an employee works with.
 */
import { beforeAll, afterAll, describe, expect, it } from "vite-plus/test";
import { createSession } from "../services/auth-store";
import { createTeamMemberRecord } from "../services/auth-service";
import { MIGRATIONS } from "../../db/migrations";
import { purgeOrphanInlineImages, ORPHAN_IMAGE_GRACE_MS } from "../repositories/inline-image-purge";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { opCaller } from "./domain-test-helpers";
import type { OpName } from "./index";

type App = ReturnType<typeof createTestApp>;
let t: App;
let ownerCookie = "";
let employeeCookie = "";
let adminCookie = "";
let clientId = "";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

function call(cookie: string, method: string, path: string, op: OpName, input?: unknown) {
  t.setCookie(cookie);
  return opCaller(t)(method, path, op, input);
}

const upload = (cookie: string, entityType: string, entitySourceId: string | null = null) =>
  call(cookie, "POST", "/api/files/upload", "files.upload", {
    filename: "receipt.png",
    bytes: PNG,
    entityType,
    entitySourceId,
    relation: "attachment",
  });

const listed = async (cookie: string) =>
  (
    (await call(cookie, "GET", "/api/files", "files.list")).json.data as Array<{
      source_id: string;
    }>
  ).map((f) => f.source_id);

const content = async (cookie: string, sourceId: string) =>
  (
    await call(
      cookie,
      "GET",
      `/api/files/${encodeURIComponent(sourceId)}/content`,
      "files.content",
      {
        sourceId,
      },
    )
  ).status;

beforeAll(async () => {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  ownerCookie = t.getCookie();
  const m = createTeamMemberRecord(
    t.db,
    { email: "employee@example.com", firstName: "Sam", role: "employee" },
    { status: "Active" },
  );
  employeeCookie = t.sessionCookie(m.userSourceId);
  const admin = createTeamMemberRecord(
    t.db,
    { email: "admin@example.com", firstName: "Alex", role: "admin" },
    { status: "Active" },
  );
  adminCookie = t.sessionCookie(admin.userSourceId);
  t.setCookie(ownerCookie);
  clientId = (
    await t.request("POST", "/api/resources/clients", {
      organization: "Acme Inc.",
      email: "jane@example.com",
    })
  ).json.data.sourceId;
});

afterAll(() => t?.close());

describe("/api/files record scope", () => {
  it("lists other people's unlinked uploads only to members who see every expense", async () => {
    const ownerUpload = (await upload(ownerCookie, "expense")).json.data.sourceId as string;
    const employeeUpload = (await upload(employeeCookie, "expense")).json.data.sourceId as string;

    const employeeSees = await listed(employeeCookie);
    expect(employeeSees).toContain(employeeUpload);
    expect(employeeSees).not.toContain(ownerUpload);

    const ownerSees = await listed(ownerCookie);
    expect(ownerSees).toEqual(expect.arrayContaining([ownerUpload, employeeUpload]));
  });

  it("keeps a document uploaded for a new bill to members with the Bills permission", async () => {
    const up = await call(ownerCookie, "POST", "/api/bills/uploads", "bills.uploadDocument", {
      filename: "bill.png",
      bytes: PNG,
    });
    expect(up.status).toBe(201);
    const id = up.json.data.sourceId as string;
    expect(await listed(employeeCookie)).not.toContain(id);
    expect(await content(employeeCookie, id)).toBe(404);
    expect(await content(ownerCookie, id)).toBe(200);
  });

  it("keeps a client's files to the clients an employee works with", async () => {
    const up = await upload(ownerCookie, "client", clientId);
    expect(up.status).toBe(201);
    const id = up.json.data.sourceId as string;
    expect(await listed(employeeCookie)).not.toContain(id);
    expect(await content(employeeCookie, id)).toBe(404);
    expect(await content(ownerCookie, id)).toBe(200);
    // Nor can they attach files to that client.
    expect((await upload(employeeCookie, "client", clientId)).status).toBe(404);
  });
});

const pasteImage = async (cookie: string) => {
  const res = await call(cookie, "POST", "/api/files/upload", "files.upload", {
    filename: "mockup.png",
    bytes: PNG,
    entityType: "estimate",
    entitySourceId: null,
    relation: "inline-image",
  });
  expect(res.status).toBe(201);
  return res.json.data.sourceId as string;
};

const inlineLinks = (fileId: string) =>
  t.sqlite
    .prepare(
      "SELECT entity_type, entity_source_id, relation FROM file_links WHERE file_source_id = ?",
    )
    .all(fileId);

describe("images pasted into rich text (#379)", () => {
  it("stay with the uploader until saved, then follow the estimate's permission", async () => {
    const img = await pasteImage(ownerCookie);
    // Unsaved: only the uploader (and members who see every expense) can open it, and it isn't
    // listed in the Uploads inbox.
    expect(await content(employeeCookie, img)).toBe(404);
    expect(await content(ownerCookie, img)).toBe(200);
    expect(await listed(ownerCookie)).not.toContain(img);

    t.setCookie(ownerCookie);
    const created = await t.request("POST", "/api/resources/estimates", {
      documentType: "proposal",
      rich_proposal: true,
      proposalSections: [
        { title: "Design", content: `<p>Mockup</p><img data-file-id="${img}" alt="Mockup">` },
      ],
      lines: [{ name: "Website", qty: 1, unitCost: 100 }],
    });
    expect(created.status).toBe(201);
    const estimateId = created.json.data.sourceId as string;
    expect(inlineLinks(img)).toEqual([
      { entity_type: "estimate", entity_source_id: estimateId, relation: "inline-image" },
    ]);
    // Employees have no Estimates permission; an admin does.
    expect(await content(employeeCookie, img)).toBe(404);
    expect(await content(adminCookie, img)).toBe(200);
    // Not an attachment of the estimate.
    t.setCookie(ownerCookie);
    const attachments = await t.request("GET", `/api/estimates/${estimateId}/attachments`);
    expect(JSON.stringify(attachments.json)).not.toContain(img);

    // Taking the image out of the text drops the link.
    const updated = await t.request("PUT", `/api/resources/estimates/${estimateId}`, {
      proposalSections: [{ title: "Design", content: "<p>No image now</p>" }],
    });
    expect(updated.status).toBe(200);
    expect(inlineLinks(img)).toEqual([]);

    // Migration 40 links the images of estimates saved before.
    t.sqlite
      .prepare("UPDATE estimates SET proposal_sections_json = ? WHERE source_id = ?")
      .run(
        JSON.stringify([{ title: "Design", content: `<img data-file-id="${img}" alt="x">` }]),
        estimateId,
      );
    MIGRATIONS.find((m) => m.id === 40)!.up(t.sqlite as never);
    expect(inlineLinks(img)).toHaveLength(1);
  });

  it("are deleted when never saved with a record, after a grace period", async () => {
    const orphan = await pasteImage(ownerCookie);
    const fresh = await pasteImage(ownerCookie);
    const receipt = (await upload(ownerCookie, "expense")).json.data.sourceId as string;
    const old = new Date(Date.now() - ORPHAN_IMAGE_GRACE_MS - 60_000).toISOString();
    for (const id of [orphan, receipt])
      t.sqlite
        .prepare(
          "UPDATE files SET raw_json = json_set(raw_json, '$.uploadedAt', ?) WHERE source_id = ?",
        )
        .run(old, id);
    const next = await purgeOrphanInlineImages({ db: t.db, sqlite: t.sqlite, storage: t.storage });
    const exists = (id: string) =>
      Boolean(t.sqlite.prepare("SELECT 1 FROM files WHERE source_id = ?").get(id));
    expect(exists(orphan)).toBe(false);
    expect(exists(fresh)).toBe(true);
    // Receipts waiting in Uploads are never touched.
    expect(exists(receipt)).toBe(true);
    expect(next).toBeGreaterThan(Date.now());
  });
});

describe("business and logo files (#379)", () => {
  it("only owners and admins upload or link them; everyone reads the logo", async () => {
    expect((await upload(employeeCookie, "business")).status).toBe(403);
    expect((await upload(employeeCookie, "logo")).status).toBe(403);
    const logo = await upload(adminCookie, "business");
    expect(logo.status).toBe(201);
    const logoId = logo.json.data.sourceId as string;
    expect(await content(employeeCookie, logoId)).toBe(200);

    const mine = (await upload(employeeCookie, "expense")).json.data.sourceId as string;
    const linked = await call(employeeCookie, "POST", `/api/files/${mine}/links`, "files.link", {
      sourceId: mine,
      entityType: "business",
      entitySourceId: "1",
    });
    expect(linked.status).toBe(404);
  });
});
