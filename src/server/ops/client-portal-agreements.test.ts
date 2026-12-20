/**
 * Agreements in the client portal (#408, client-portal-agreements.ts): scoped to the signed-in
 * client, signing and declining as the signer whose email is the signed-in address, read only for
 * anyone else at the client, and the signed PDF once everyone signed.
 */
import { describe, expect, it } from "vite-plus/test";
import { files } from "../../db/schema";
import { setup } from "./client-portal-test-setup";
import { tinyPng } from "../test-images";

type Setup = Awaited<ReturnType<typeof setup>>;

const SIGNATURE = { type: "typed", text: "Alex Payable" };

/** Creates and sends an agreement as the owner. Returns its id. */
async function sendAgreement(
  s: Setup,
  clientSourceId: string,
  signers: Array<{ name: string; email: string }>,
  opts: { send?: boolean; bodyHtml?: string; signingOrder?: boolean } = {},
): Promise<string> {
  s.t.setCookie(s.staffCookie);
  const res = await s.t.request("POST", "/api/agreements", {
    title: "Services agreement",
    bodyHtml: opts.bodyHtml ?? "<p>{{client.name}} hires {{business.name}}.</p>",
    clientSourceId,
    signers,
    ...(opts.signingOrder ? { signingOrder: true } : {}),
  });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  const id = res.json.data.sourceId as string;
  if (opts.send !== false) {
    const sent = await s.t.request("POST", `/api/agreements/${id}/send`, {});
    expect(sent.status, JSON.stringify(sent.json)).toBe(200);
  }
  return id;
}

/** The signing link token in the last email to `email`. */
function linkTokenFor(s: Setup, email: string): string {
  const mail = [...s.sent].reverse().find((m) => m.to.includes(email) && m.text.includes("/sign/"));
  const m = mail ? /\/sign\/([A-Za-z0-9_-]+)/.exec(mail.text) : null;
  if (!m) throw new Error(`No signing link sent to ${email}`);
  return m[1];
}

async function world() {
  const s = await setup();
  const acme = await sendAgreement(s, "c-acme", [
    { name: "Alex Payable", email: "AP@acme.example.com" },
    { name: "Pat Partner", email: "pat@example.com" },
  ]);
  const acmeDraft = await sendAgreement(
    s,
    "c-acme",
    [{ name: "Alex Payable", email: "ap@acme.example.com" }],
    { send: false },
  );
  const globex = await sendAgreement(s, "c-globex", [
    { name: "Gil Billing", email: "billing@globex.example.com" },
  ]);
  return { s, acme, acmeDraft, globex };
}

describe("agreements in the client portal", () => {
  it("lists only the client's sent agreements; drafts and other clients' answer 404", async () => {
    const { s, acme, acmeDraft, globex } = await world();
    const ap = await s.signIn("ap@acme.example.com");

    const list = await ap.call("GET", "/api/portal/agreements");
    expect(list.status, JSON.stringify(list.json)).toBe(200);
    expect(list.json.data.map((a: any) => a.id)).toEqual([acme]);
    expect(list.json.data[0]).toMatchObject({
      status: "sent",
      signersTotal: 2,
      signersSigned: 0,
      awaitingYou: true,
      hasSignedPdf: false,
    });

    for (const id of [acmeDraft, globex, "nope"]) {
      expect((await ap.call("GET", `/api/portal/agreements/${id}`)).status).toBe(404);
      expect(
        (
          await ap.call("POST", `/api/portal/agreements/${id}/sign`, {
            signature: SIGNATURE,
            consent: true,
          })
        ).status,
      ).toBe(404);
      expect((await ap.call("POST", `/api/portal/agreements/${id}/decline`, {})).status).toBe(404);
      expect((await ap.call("GET", `/api/portal/agreements/${id}/pdf`)).status).toBe(404);
    }
    // Globex's agreement is still waiting, untouched.
    s.t.setCookie(s.staffCookie);
    expect((await s.t.request("GET", `/api/agreements/${globex}`)).json.data.status).toBe("sent");

    // Signed out: nothing.
    expect((await s.browser().call("GET", "/api/portal/agreements")).status).toBe(401);
    expect((await s.browser().call("GET", `/api/portal/agreements/${acme}`)).status).toBe(401);
  });

  it("signs as the signer whose email is the signed-in address", async () => {
    const { s, acme } = await world();
    const ap = await s.signIn("ap@acme.example.com");

    const view = await ap.call("GET", `/api/portal/agreements/${acme}`);
    expect(view.status, JSON.stringify(view.json)).toBe(200);
    expect(view.json.data.viewOnly).toBe(false);
    expect(view.json.data.agreement.contentHtml).toContain("Acme Inc. hires");
    expect(view.json.data.you).toMatchObject({ name: "Alex Payable", canSign: true });
    // The portal never hands out the signer's private link.
    expect(JSON.stringify(view.json)).not.toContain(linkTokenFor(s, "ap@acme.example.com"));

    expect((await ap.call("POST", `/api/portal/agreements/${acme}/viewed`)).status).toBe(200);
    const signed = await ap.call("POST", `/api/portal/agreements/${acme}/sign`, {
      signature: SIGNATURE,
      consent: true,
      contentHash: view.json.data.agreement.contentHash,
    });
    expect(signed.status, JSON.stringify(signed.json)).toBe(200);

    s.t.setCookie(s.staffCookie);
    const detail = (await s.t.request("GET", `/api/agreements/${acme}`)).json.data;
    expect(detail.signers[0]).toMatchObject({ status: "signed", signature: SIGNATURE });
    expect(detail.signers[1].status).not.toBe("signed");
    expect(detail.events.map((e: any) => e.action)).toEqual(
      expect.arrayContaining(["viewed", "signed"]),
    );
    // The audit trail says it was signed in the client portal, not through the emailed link.
    const signedLine = detail.trail.find((e: any) => e.text.startsWith("Signed by"));
    expect(signedLine.text).toBe("Signed by Alex Payable (typed signature)");
    expect(signedLine.details).toMatch(/^Client portal/);

    const list = await ap.call("GET", "/api/portal/agreements");
    expect(list.json.data[0]).toMatchObject({
      awaitingYou: false,
      signersSigned: 1,
      you: { status: "signed" },
    });
    // Signing twice is refused by the shared signing path.
    expect(
      (
        await ap.call("POST", `/api/portal/agreements/${acme}/sign`, {
          signature: SIGNATURE,
          consent: true,
        })
      ).status,
    ).toBe(409);
  });

  it("is read only for a contact who isn't a signer: signing and declining are refused", async () => {
    const { s, acme } = await world();
    const sam = await s.signIn("sam@acme.example.com");

    const view = await sam.call("GET", `/api/portal/agreements/${acme}`);
    expect(view.status, JSON.stringify(view.json)).toBe(200);
    expect(view.json.data.viewOnly).toBe(true);
    expect(view.json.data.you).toBeNull();
    expect(view.json.data.signers.every((x: any) => x.isYou === false)).toBe(true);
    expect((await sam.call("GET", "/api/portal/agreements")).json.data[0]).toMatchObject({
      you: null,
      awaitingYou: false,
    });

    const sign = await sam.call("POST", `/api/portal/agreements/${acme}/sign`, {
      signature: { type: "typed", text: "Sam" },
      consent: true,
    });
    expect(sign.status).toBe(403);
    expect(sign.json.code).toBe("not_signer");
    expect((await sam.call("POST", `/api/portal/agreements/${acme}/decline`, {})).status).toBe(403);
    // Opening it isn't recorded as a signer's view.
    expect((await sam.call("POST", `/api/portal/agreements/${acme}/viewed`)).status).toBe(200);

    s.t.setCookie(s.staffCookie);
    const detail = (await s.t.request("GET", `/api/agreements/${acme}`)).json.data;
    expect(detail.status).toBe("sent");
    expect(detail.signers.map((x: any) => x.status)).not.toContain("signed");
    expect(detail.events.map((e: any) => e.action)).not.toContain("viewed");
  });

  it("declines as the matching signer", async () => {
    const { s, acme } = await world();
    const ap = await s.signIn("ap@acme.example.com");
    const res = await ap.call("POST", `/api/portal/agreements/${acme}/decline`, {
      reason: "Wrong dates",
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    const list = await ap.call("GET", "/api/portal/agreements");
    expect(list.json.data[0]).toMatchObject({ status: "declined", you: { status: "declined" } });
    s.t.setCookie(s.staffCookie);
    const detail = (await s.t.request("GET", `/api/agreements/${acme}`)).json.data;
    expect(detail.signers[0]).toMatchObject({ status: "declined", declineReason: "Wrong dates" });
  });

  it("won't let a later signer decline before their turn in the signing order", async () => {
    const s = await setup();
    const id = await sendAgreement(
      s,
      "c-acme",
      [
        { name: "Alex Payable", email: "ap@acme.example.com" },
        { name: "Sam Contact", email: "sam@acme.example.com" },
      ],
      { signingOrder: true },
    );
    const sam = await s.signIn("sam@acme.example.com");
    const early = await sam.call("POST", `/api/portal/agreements/${id}/decline`, {
      reason: "No",
    });
    expect(early.status).toBe(409);
    expect(early.json.code).toBe("not_your_turn");
    s.t.setCookie(s.staffCookie);
    let detail = (await s.t.request("GET", `/api/agreements/${id}`)).json.data;
    expect(detail.status).toBe("sent");
    expect(detail.events.map((e: any) => e.action)).not.toContain("declined");

    // Once the first signer signed, it's Sam's turn: declining works.
    const ap = await s.signIn("ap@acme.example.com");
    const view = await ap.call("GET", `/api/portal/agreements/${id}`);
    expect(
      (
        await ap.call("POST", `/api/portal/agreements/${id}/sign`, {
          signature: SIGNATURE,
          consent: true,
          contentHash: view.json.data.agreement.contentHash,
        })
      ).status,
    ).toBe(200);
    const sam2 = await s.signIn("sam@acme.example.com");
    expect((await sam2.call("POST", `/api/portal/agreements/${id}/decline`, {})).status).toBe(200);
    s.t.setCookie(s.staffCookie);
    detail = (await s.t.request("GET", `/api/agreements/${id}`)).json.data;
    expect(detail.status).toBe("declined");
  });

  it("downloads the signed PDF only once everyone signed", async () => {
    const { s, acme } = await world();
    const ap = await s.signIn("ap@acme.example.com");
    expect((await ap.call("GET", `/api/portal/agreements/${acme}/pdf`)).status).toBe(404);

    expect(
      (
        await ap.call("POST", `/api/portal/agreements/${acme}/sign`, {
          signature: SIGNATURE,
          consent: true,
        })
      ).status,
    ).toBe(200);
    expect((await ap.call("GET", `/api/portal/agreements/${acme}/pdf`)).status).toBe(404);

    // The other signer signs through their emailed link.
    const pat = await s.t.request(
      "POST",
      `/api/public/agreements/${linkTokenFor(s, "pat@example.com")}/sign`,
      { signature: { type: "typed", text: "Pat Partner" }, consent: true },
    );
    expect(pat.status, JSON.stringify(pat.json)).toBe(200);

    const list = await ap.call("GET", "/api/portal/agreements");
    expect(list.json.data[0]).toMatchObject({ status: "completed", hasSignedPdf: true });
    const res = await s.t.app.request(
      `https://books.example.com/api/portal/agreements/${acme}/pdf`,
      { headers: { Cookie: ap.cookie, "CF-Connecting-IP": "10.250.0.1" } },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/pdf");
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe("%PDF-");

    // Another client's address still can't fetch it.
    const globex = await s.signIn("billing@globex.example.com");
    expect((await globex.call("GET", `/api/portal/agreements/${acme}/pdf`)).status).toBe(404);
  });

  it("serves the images the agreement text shows, for the client's own agreements only", async () => {
    const s = await setup();
    await s.t.storage.put("uploads/img-map", await tinyPng(), "image/png");
    s.t.db
      .insert(files)
      .values({
        sourceId: "img-map",
        originalFilename: "map.png",
        localPath: "uploads/img-map",
        mediaType: "image/png",
        storageStatus: "stored",
        rawJson: {},
      })
      .run();
    const html = '<p>The site map:</p><img data-file-id="img-map" alt="Site map">';
    const acme = await sendAgreement(
      s,
      "c-acme",
      [{ name: "Alex Payable", email: "ap@acme.example.com" }],
      { bodyHtml: html },
    );
    const globex = await sendAgreement(
      s,
      "c-globex",
      [{ name: "Gil Billing", email: "billing@globex.example.com" }],
      { bodyHtml: html },
    );
    const ap = await s.signIn("ap@acme.example.com");
    expect((await ap.call("GET", `/api/portal/agreements/${acme}/images/img-map`)).status).toBe(
      200,
    );
    expect((await ap.call("GET", `/api/portal/agreements/${acme}/images/other`)).status).toBe(404);
    expect((await ap.call("GET", `/api/portal/agreements/${globex}/images/img-map`)).status).toBe(
      404,
    );
    expect(
      (await s.browser().call("GET", `/api/portal/agreements/${acme}/images/img-map`)).status,
    ).toBe(401);
  });
});
