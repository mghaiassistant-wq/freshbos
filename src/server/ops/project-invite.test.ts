// The project invitation email (#554): when Client Access turns on and the save asks for it, the
// client gets one email with a one-time link that opens the project in their client account.
import { describe, expect, it } from "vite-plus/test";
import { and, eq } from "drizzle-orm";
import * as schema from "../../db/schema";
import { nextIp, setup } from "./client-portal-test-setup";

async function staff(opts?: { email?: boolean }) {
  const s = await setup(opts);
  s.t.setCookie(s.staffCookie);
  const createProject = async (body: Record<string, unknown>) => {
    const res = await s.t.request("POST", "/api/resources/projects", body);
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    return res.json as { data: { sourceId: string }; clientInvite?: Record<string, unknown> };
  };
  const updateProject = async (sourceId: string, body: Record<string, unknown>) => {
    const res = await s.t.request("PUT", `/api/resources/projects/${sourceId}`, body);
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    return res.json as { data: Record<string, unknown>; clientInvite?: Record<string, unknown> };
  };
  const invitesLogged = () =>
    s.t.db
      .select()
      .from(schema.sentEmails)
      .where(eq(schema.sentEmails.entityType, "client_project_invite"))
      .all();
  return { ...s, createProject, updateProject, invitesLogged };
}

describe("project invitation email", () => {
  it("emails the client once when a new project is shared, with a link that opens it", async () => {
    const s = await staff();
    const created = await s.createProject({
      title: "Website redesign",
      clientSourceId: "c-acme",
      clientAccess: true,
      sendClientInvite: true,
    });
    const id = created.data.sourceId;
    expect(created.clientInvite).toEqual({ sent: true, email: "ap@acme.example.com" });
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0].to).toEqual(["ap@acme.example.com"]);
    expect(s.sent[0].subject).toContain("Website redesign");
    const m = s.sent[0].text.match(/\/portal\?project=([^#\s]+)#token=([^\s]+)/);
    expect(m, s.sent[0].text).not.toBeNull();
    expect(decodeURIComponent(m![1])).toBe(id);

    // Kept in the client's email history, without the link.
    const logged = s.invitesLogged();
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({ clientSourceId: "c-acme", entitySourceId: id });
    expect(logged[0].body).not.toContain("#token=");
    expect(logged[0].body).not.toContain(decodeURIComponent(m![2]));

    // The flag isn't stored on the project.
    const row = s.t.db
      .select()
      .from(schema.projects)
      .where(eq(schema.projects.sourceId, id))
      .get()!;
    expect(JSON.stringify(row.rawJson)).not.toContain("sendClientInvite");

    // The link signs the client in, and the project is theirs to open.
    const b = s.browser(nextIp());
    expect(
      (await b.call("POST", "/api/portal/verify", { token: decodeURIComponent(m![2]) })).status,
    ).toBe(200);
    const docs = await b.call("GET", "/api/portal/documents");
    expect(docs.json.data.projects.map((p: { id: string }) => p.id)).toEqual([id]);
  });

  it("emails on an edit that turns Client Access on, and not on later saves", async () => {
    const s = await staff();
    const { data } = await s.createProject({ title: "Brand", clientSourceId: "c-acme" });
    expect(s.sent).toHaveLength(0);
    const on = await s.updateProject(data.sourceId, { clientAccess: true, sendClientInvite: true });
    expect(on.clientInvite).toMatchObject({ sent: true });
    expect(s.sent).toHaveLength(1);
    // Saved again with access already on (the form only sends the flag when turning it on, but the
    // server checks too).
    const again = await s.updateProject(data.sourceId, {
      title: "Brand v2",
      clientAccess: true,
      sendClientInvite: true,
    });
    expect(again.clientInvite).toBeUndefined();
    await s.updateProject(data.sourceId, { title: "Brand v3" });
    expect(s.sent).toHaveLength(1);
    expect(s.invitesLogged()).toHaveLength(1);
  });

  it("emails the new client when the project moves to another client with access on", async () => {
    const s = await staff();
    const { data } = await s.createProject({
      title: "Moving",
      clientSourceId: "c-acme",
      clientAccess: true,
    });
    expect(s.sent).toHaveLength(0);
    await s.updateProject(data.sourceId, {
      clientSourceId: "c-globex",
      clientAccess: true,
      sendClientInvite: true,
    });
    expect(s.sent.map((m) => m.to)).toEqual([["billing@globex.example.com"]]);
  });

  it("sends nothing unless asked", async () => {
    const s = await staff();
    const created = await s.createProject({
      title: "Quiet",
      clientSourceId: "c-acme",
      clientAccess: true,
    });
    expect(created.clientInvite).toBeUndefined();
    const { data } = await s.createProject({ title: "Quiet 2", clientSourceId: "c-acme" });
    await s.updateProject(data.sourceId, { clientAccess: true, sendClientInvite: false });
    expect(s.sent).toHaveLength(0);
  });

  it("sends nothing for internal projects, or when access stays off", async () => {
    const s = await staff();
    const internal = await s.createProject({
      title: "Internal",
      clientAccess: true,
      sendClientInvite: true,
    });
    expect(internal.clientInvite).toBeUndefined();
    const off = await s.createProject({
      title: "Off",
      clientSourceId: "c-acme",
      clientAccess: false,
      sendClientInvite: true,
    });
    expect(off.clientInvite).toBeUndefined();
    expect(s.sent).toHaveLength(0);
    expect(s.invitesLogged()).toHaveLength(0);
  });

  it("saves the project and says why when the client has no email address", async () => {
    const s = await staff();
    s.t.db
      .update(schema.clients)
      .set({ email: null })
      .where(eq(schema.clients.sourceId, "c-acme"))
      .run();
    const created = await s.createProject({
      title: "No email",
      clientSourceId: "c-acme",
      clientAccess: true,
      sendClientInvite: true,
    });
    expect(created.clientInvite).toMatchObject({ sent: false, reason: "no_email" });
    expect(s.sent).toHaveLength(0);
    const row = s.t.db
      .select()
      .from(schema.projects)
      .where(
        and(
          eq(schema.projects.sourceId, created.data.sourceId),
          eq(schema.projects.clientAccess, true),
        ),
      )
      .get();
    expect(row).toBeTruthy();
  });

  it("saves the project when email isn't set up", async () => {
    const s = await staff({ email: false });
    const created = await s.createProject({
      title: "No transport",
      clientSourceId: "c-acme",
      clientAccess: true,
      sendClientInvite: true,
    });
    expect(created.clientInvite).toMatchObject({ sent: false, reason: "failed" });
  });

  it("is in the client's language", async () => {
    const s = await staff();
    s.t.db
      .update(schema.clients)
      .set({ language: "fr" })
      .where(eq(schema.clients.sourceId, "c-acme"))
      .run();
    await s.createProject({
      title: "Site",
      clientSourceId: "c-acme",
      clientAccess: true,
      sendClientInvite: true,
    });
    expect(s.sent[0].subject).toContain("vous a invité au projet Site");
  });
});
