/**
 * #514: an English (UK) account calls Estimates "Quotes" on the estimate's PDF, its file name and the
 * client portal (FreshBooks parity). Other accounts keep "Estimate".
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { readablePdf } from "./pdf-test-text";
import { createTestApp, TEST_OWNER } from "./test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

async function setUp(locale: string) {
  t = createTestApp();
  await t.request("POST", "/api/setup", {
    business: {
      name: "Acme Inc.",
      country: "GB",
      currency: "GBP",
      timezone: "Europe/London",
      locale,
    },
    owner: TEST_OWNER,
  });
  const client = (
    await t.request("POST", "/api/resources/clients", {
      organization: "Example Ltd",
      email: "jane@example.com",
    })
  ).json.data;
  const est = (
    await t.request("POST", "/api/resources/estimates", {
      clientSourceId: client.sourceId,
      lines: [{ name: "Design", qty: 1, unitCost: 100 }],
    })
  ).json.data;
  return est as { sourceId: string; estimateNumber: string };
}

async function pdf(sourceId: string) {
  const res = await t!.app.request(
    `https://books.example.com/api/estimates/${sourceId}/pdf?download=1`,
    { headers: { Cookie: t!.getCookie() } },
  );
  expect(res.status).toBe(200);
  return {
    text: readablePdf(new Uint8Array(await res.arrayBuffer())),
    disposition: res.headers.get("content-disposition") ?? "",
  };
}

describe("Quotes for English (UK) accounts", () => {
  it("says Quote on the PDF, its file name and the portal", async () => {
    const est = await setUp("en-GB");
    const { text, disposition } = await pdf(est.sourceId);
    expect(text).toContain("Quote");
    expect(text).not.toContain("Estimate");
    expect(disposition).toContain("Quote-");

    const share = await t!.request("GET", `/api/estimates/${est.sourceId}/share-link`);
    expect(share.status).toBe(200);
    const portal = await t!.request("GET", `/api/public/estimates/${share.json.token}`);
    expect(portal.json.documentLocale ?? portal.json.data?.documentLocale).toMatchObject({
      language: "en",
      quotes: true,
    });
  });

  it("says Quote when converting to a project and in the accepted notification (#583)", async () => {
    const est = await setUp("en-GB");
    const converted = await t!.request(
      "POST",
      `/api/resources/estimates/${est.sourceId}/actions/convert_to_project`,
      {},
    );
    expect(converted.status).toBe(201);
    const again = await t!.request(
      "POST",
      `/api/resources/estimates/${est.sourceId}/actions/convert_to_project`,
      {},
    );
    expect(again.status).toBe(409);
    expect(again.json.error).toMatch(new RegExp(`^Quote ${est.estimateNumber} is already part`));

    await t!.request("POST", `/api/resources/estimates/${est.sourceId}/actions/mark_sent`, {});
    const share = await t!.request("GET", `/api/estimates/${est.sourceId}/share-link`);
    const owner = t!.getCookie();
    t!.setCookie("");
    const accepted = await t!.request("POST", `/api/public/estimates/${share.json.token}/accept`, {
      signerName: "Jane Doe",
    });
    expect(accepted.status).toBe(200);
    t!.setCookie(owner);
    const notes = await t!.request("GET", "/api/notifications");
    const titles = (notes.json.data as Array<{ title: string; message: string }>).map(
      (n) => `${n.title} ${n.message}`,
    );
    expect(titles).toContain(`Quote ${est.estimateNumber} accepted Accepted by Jane Doe.`);
    expect(titles.join(" ")).not.toMatch(/estimate/i);
  });

  it("keeps Estimate for other English accounts", async () => {
    const est = await setUp("en-US");
    const { text, disposition } = await pdf(est.sourceId);
    expect(text).toContain("Estimate");
    expect(disposition).toContain("Estimate-");
  });
});
