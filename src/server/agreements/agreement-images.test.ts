/**
 * Images in agreement text (#409): kept when they're stored files, served to signers through their
 * link (only the ones the text shows), drawn in the PDF, and part of the content fingerprint.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { files } from "../../db/schema";
import { agreementHashInput, sha256Hex } from "../../shared/agreements";
import { configureEmailBinding } from "../services/email-service";
import type { EmailBinding } from "../services/email-service";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { tinyGif, tinyPng } from "../test-images";
import { readablePdf } from "../pdf-test-text";

let t: ReturnType<typeof createTestApp>;
let owner = "";
let sends: Array<{ to: string[]; text: string }>;
let png: Uint8Array;

async function storeImage(sourceId: string, bytes: Uint8Array, filename = `${sourceId}.png`) {
  await t.storage.put(`uploads/${sourceId}`, bytes, "image/png");
  t.db
    .insert(files)
    .values({
      sourceId,
      originalFilename: filename,
      localPath: `uploads/${sourceId}`,
      mediaType: filename.endsWith(".gif") ? "image/gif" : "image/png",
      storageStatus: "stored",
      rawJson: {},
    })
    .run();
}

beforeEach(async () => {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  owner = t.getCookie();
  sends = [];
  const binding: EmailBinding = {
    send: vi.fn(async (m) => {
      sends.push({ to: m.to, text: String(m.text ?? "") });
      return { messageId: `<m${sends.length}@example.com>` };
    }),
  };
  configureEmailBinding(binding);
  writeSettingsSection(t.db, "emails", { provider: "cloudflare", smtpFrom: "billing@example.com" });
  png = await tinyPng();
  await storeImage("img-logo", png);
  await storeImage("img-other", png);
});

afterEach(() => {
  configureEmailBinding(null);
  t.close();
});

const BODY =
  '<p>Acme Inc. builds the site.</p><img data-file-id="img-logo" alt="Site map">' +
  '<img data-file-id="no-such-file" alt="gone">';

async function sentAgreement() {
  t.setCookie(owner);
  const created = await t.request("POST", "/api/agreements", {
    title: "Website agreement",
    bodyHtml: BODY,
    signers: [{ name: "Sam Client", email: "sam@example.com" }],
  });
  expect(created.status, JSON.stringify(created.json)).toBe(201);
  const id = created.json.data.sourceId as string;
  const sent = await t.request("POST", `/api/agreements/${id}/send`, {});
  expect(sent.status, JSON.stringify(sent.json)).toBe(200);
  const mail = sends.find((s) => s.to.includes("sam@example.com"))!;
  const token = /\/sign\/([A-Za-z0-9_-]+)/.exec(mail.text)![1];
  return { id, token, data: sent.json.data as Record<string, any> };
}

describe("images in agreements", () => {
  it("keeps stored images, drops unknown ones, and fingerprints the image bytes", async () => {
    const { data } = await sentAgreement();
    expect(data.contentHtml).toBe(
      '<p>Acme Inc. builds the site.</p><img data-file-id="img-logo" alt="Site map">',
    );
    const withImage = await sha256Hex(
      agreementHashInput(data.title, data.contentHtml, [
        { fileId: "img-logo", sha256: await sha256Hex(png) },
      ]),
    );
    expect(data.contentHash).toBe(withImage);
    expect(data.contentHash).not.toBe(
      await sha256Hex(agreementHashInput(data.title, data.contentHtml)),
    );
    expect(data.intact).toBe(true);
  });

  it("serves only the images the text shows, by the signer's link", async () => {
    const { token } = await sentAgreement();
    t.setCookie("");
    const page = await t.request("GET", `/api/public/agreements/${token}`);
    expect(page.json.data.agreement.contentHtml).toContain('data-file-id="img-logo"');
    const img = await t.app.request(
      `https://books.example.com/api/public/agreements/${token}/images/img-logo`,
    );
    expect(img.status).toBe(200);
    expect(img.headers.get("content-type")).toContain("image/png");
    expect(new Uint8Array(await img.arrayBuffer())).toEqual(png);
    for (const other of ["img-other", "no-such-file"]) {
      const res = await t.app.request(
        `https://books.example.com/api/public/agreements/${token}/images/${other}`,
      );
      expect(res.status).toBe(404);
    }
    const bad = await t.app.request(
      "https://books.example.com/api/public/agreements/not-a-token/images/img-logo",
    );
    expect(bad.status).toBe(404);
  });

  it("draws the image in the PDF", async () => {
    const { id } = await sentAgreement();
    const res = await t.app.request(`https://books.example.com/api/agreements/${id}/pdf`, {
      headers: { Cookie: owner },
    });
    expect(res.status).toBe(200);
    const pdf = Buffer.from(await res.arrayBuffer()).toString("latin1");
    expect(pdf).toContain("/Subtype /Image");
    expect(pdf).toContain("/Width 3 /Height 2");
  });

  it("can't be signed once an image changed after sending", async () => {
    const { id, token } = await sentAgreement();
    const changed = png.slice();
    changed[changed.length - 13] ^= 0xff;
    await t.storage.put("uploads/img-logo", changed, "image/png");
    t.setCookie(owner);
    expect((await t.request("GET", `/api/agreements/${id}`)).json.data.intact).toBe(false);
    t.setCookie("");
    const page = await t.request("GET", `/api/public/agreements/${token}`);
    expect(page.json.data.agreement.intact).toBe(false);
    const res = await t.request("POST", `/api/public/agreements/${token}/sign`, {
      signature: { type: "typed", text: "Sam Client" },
      consent: true,
    });
    expect(res.status).toBe(409);
  });

  it("won't send an agreement with an image the signed PDF can't show (GIF, WebP)", async () => {
    await storeImage("img-anim", tinyGif(), "banner.gif");
    t.setCookie(owner);
    const created = await t.request("POST", "/api/agreements", {
      title: "Website agreement",
      bodyHtml:
        '<p>Terms.</p><img data-file-id="img-logo" alt="Map"><img data-file-id="img-anim" alt="Banner">',
      signers: [{ name: "Sam Client", email: "sam@example.com" }],
    });
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    const id = created.json.data.sourceId as string;
    // The draft's PDF says where the image is, rather than leaving it out without a trace.
    const res = await t.app.request(`https://books.example.com/api/agreements/${id}/pdf`, {
      headers: { Cookie: owner },
    });
    expect(res.status).toBe(200);
    expect(readablePdf(new Uint8Array(await res.arrayBuffer()))).toContain(
      "([Image not shown in this PDF: Banner]) Tj",
    );
    const sent = await t.request("POST", `/api/agreements/${id}/send`, {});
    expect(sent.status).toBe(400);
    expect(sent.json.code).toBe("unsupported_image");
    expect(sent.json.error).toContain('"banner.gif"');
    expect(sends).toEqual([]);
    expect((await t.request("GET", `/api/agreements/${id}`)).json.data.status).toBe("draft");
  });
});
