// Projects → project → Team → Manage Team: add or remove team members (owners and admins, who edit
// team members). Employees and contractors see only the projects they're on. FreshBooks' project
// team picker has Select All, a search box, a filter by role and an invite for a new team member.
import { useId, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { EmailSetupNeededNotice } from "../../components/email-setup-notice";
import { Modal } from "../../components/form-bits";
import { useToast } from "../../components/toast";
import { useSession } from "../../lib/session";
import {
  TEAM_ROLE_FILTERS,
  filterTeamMembers,
  onProject,
  projectTeamChanges,
  setShownMembers,
} from "./project-team";
import { teamMemberName, useTeamMemberRecords } from "./shared";

const SEES_EVERY_PROJECT = new Set(["owner", "admin", "manager", "accountant"]);

const INVITE_ROLES = [
  { value: "employee", label: "Employee" },
  { value: "contractor", label: "Contractor" },
  { value: "manager", label: "Manager" },
  { value: "admin", label: "Admin" },
  { value: "accountant", label: "Accountant" },
];

type InviteResult = {
  ok?: boolean;
  error?: string;
  data?: { userSourceId?: string };
  inviteUrl?: string;
  emailSent?: boolean;
  emailError?: string | null;
  existingAccount?: boolean;
  emailSetupNeeded?: boolean;
};

export function ProjectTeamModal({
  projectId,
  projectTitle,
  projectManagerId,
  onClose,
}: {
  projectId: string;
  projectTitle: string;
  projectManagerId: string;
  onClose: () => void;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const records = useTeamMemberRecords();
  const canInvite = useSession().state?.permissions.capabilities.canInviteTeamMembers === true;
  const members = records.filter(
    (m) => m.userSourceId && m.status !== "Deleted" && m.status !== "Archived",
  );
  const [picked, setPicked] = useState<Set<string> | null>(null);
  const current =
    picked ??
    new Set(members.filter((m) => onProject(m, projectId)).map((m) => String(m.userSourceId)));
  const [saving, setSaving] = useState(false);
  const [search, setSearch] = useState("");
  const [role, setRole] = useState("");
  const [inviting, setInviting] = useState(false);
  const [inviteLink, setInviteLink] = useState<{
    name: string;
    url: string;
    existingAccount?: boolean;
    emailSetupNeeded?: boolean;
  } | null>(null);
  const ids = { search: useId(), role: useId(), list: useId() };

  const shown = filterTeamMembers(members, search, role);
  const locked = new Set(projectManagerId ? [projectManagerId] : []);
  const shownIds = shown.map((m) => String(m.userSourceId));
  const allShownOn =
    shownIds.length > 0 && shownIds.every((id) => locked.has(id) || current.has(id));

  const toggle = (id: string, on: boolean) => {
    const next = new Set(current);
    if (on) next.add(id);
    else next.delete(id);
    setPicked(next);
  };

  const save = async () => {
    const changes = projectTeamChanges(members, projectId, current);
    setSaving(true);
    const failed: string[] = [];
    for (const c of changes) {
      const resp = await fetch(`/api/team-members/${encodeURIComponent(c.sourceId)}`, {
        method: "PUT",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ assignedProjectIds: c.assignedProjectIds }),
      }).catch(() => null);
      const data = resp ? await resp.json().catch(() => ({})) : {};
      if (!resp?.ok || data?.ok === false) {
        const m = members.find((x) => String(x.userSourceId) === c.userSourceId);
        failed.push(`${m ? teamMemberName(m) : "Team member"}: ${data?.error || "not saved"}`);
      }
    }
    await Promise.all([
      qc.invalidateQueries({ queryKey: ["team-members"] }),
      qc.invalidateQueries({ queryKey: ["resource", "projects"] }),
      qc.invalidateQueries({ queryKey: ["resources", "projects"] }),
    ]);
    setSaving(false);
    if (failed.length) {
      toast(`Couldn't update ${failed.join("; ")}`, "error");
      return;
    }
    toast(changes.length ? "Project team updated" : "No changes", "success");
    onClose();
  };

  /** The invited member is on the project from the start (assignedProjectIds on the invite). */
  const invited = async (userSourceId: string | undefined) => {
    if (userSourceId && picked) setPicked(new Set([...picked, userSourceId]));
    await Promise.all([
      qc.invalidateQueries({ queryKey: ["team-members"] }),
      qc.invalidateQueries({ queryKey: ["resource", "projects"] }),
    ]);
  };

  if (inviting)
    return (
      <InviteToProjectModal
        projectId={projectId}
        projectTitle={projectTitle}
        onCancel={() => setInviting(false)}
        onInvited={async (result, name) => {
          await invited(result.data?.userSourceId);
          if (result.emailSent) toast(`Invited ${name} to ${projectTitle}`, "success");
          else if (result.inviteUrl)
            setInviteLink({
              name,
              url: result.inviteUrl,
              existingAccount: result.existingAccount,
              emailSetupNeeded: result.emailSetupNeeded,
            });
          else toast(`Added ${name} to ${projectTitle}`, "success");
          setInviting(false);
        }}
      />
    );

  return (
    <Modal
      title={`Team — ${projectTitle}`}
      onClose={onClose}
      footer={
        <>
          {canInvite ? (
            <button
              type="button"
              className="btn"
              style={{ marginRight: "auto" }}
              onClick={() => setInviting(true)}
            >
              Invite a Team Member
            </button>
          ) : null}
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn primary" disabled={saving} onClick={save}>
            {saving ? "Saving…" : "Save Team"}
          </button>
        </>
      }
    >
      <p className="muted" style={{ marginTop: 0, fontSize: 13 }}>
        Team members on a project can see it and log time to it. Employees and contractors only see
        the projects they're on; owners, admins, managers and accountants see every project.
      </p>
      {inviteLink ? (
        <div role="status" className="card pad" style={{ marginBottom: 12, fontSize: 13 }}>
          <p style={{ marginTop: 0 }}>
            {inviteLink.name} is on the project. The invite email wasn't sent: share this link with
            them yourself.{" "}
            {inviteLink.existingAccount
              ? "They sign in and accept from the business menu."
              : "It works once and expires in 7 days."}
          </p>
          {inviteLink.emailSetupNeeded ? <EmailSetupNeededNotice name={inviteLink.name} /> : null}
          <input
            className="input"
            readOnly
            aria-label={`Invite link for ${inviteLink.name}`}
            value={inviteLink.url}
            onFocus={(e) => e.currentTarget.select()}
            style={{ width: "100%" }}
          />
        </div>
      ) : null}
      {members.length === 0 ? (
        <p className="muted">No team members yet. Invite them from Team Members.</p>
      ) : (
        <>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 10 }}>
            <div className="field" style={{ flex: "1 1 180px", margin: 0 }}>
              <label htmlFor={ids.search}>Search team members</label>
              <input
                id={ids.search}
                type="search"
                className="input"
                placeholder="Name or email"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
            <div className="field" style={{ flex: "0 1 160px", margin: 0 }}>
              <label htmlFor={ids.role}>Role</label>
              <select
                id={ids.role}
                className="select"
                value={role}
                onChange={(e) => setRole(e.target.value)}
              >
                {TEAM_ROLE_FILTERS.map((r) => (
                  <option key={r.value} value={r.value}>
                    {r.label}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              marginBottom: 6,
            }}
          >
            <span className="muted" style={{ fontSize: 12.5 }} aria-live="polite">
              {shown.length} of {members.length} team members shown ·{" "}
              {/* The project manager is always on it, ticked or not (#684). */}
              {
                members.filter((m) => {
                  const id = String(m.userSourceId);
                  return locked.has(id) || current.has(id);
                }).length
              }{" "}
              on the project
            </span>
            <span style={{ display: "flex", gap: 6 }}>
              <button
                type="button"
                className="btn sm"
                disabled={shown.length === 0 || allShownOn}
                aria-controls={ids.list}
                onClick={() => setPicked(setShownMembers(current, shown, true, locked))}
              >
                Select All
              </button>
              <button
                type="button"
                className="btn sm"
                disabled={shown.length === 0}
                aria-controls={ids.list}
                onClick={() => setPicked(setShownMembers(current, shown, false, locked))}
              >
                Clear
              </button>
            </span>
          </div>
          {shown.length === 0 ? (
            <p className="muted" id={ids.list}>
              No team members match.
            </p>
          ) : (
            <div
              id={ids.list}
              role="group"
              aria-label="Team members"
              style={{ display: "grid", gap: 8 }}
            >
              {shown.map((m) => {
                const id = String(m.userSourceId);
                const isManager = id === projectManagerId;
                const memberRole = String(m.role ?? "");
                return (
                  <label
                    key={id}
                    style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13.5 }}
                  >
                    <input
                      type="checkbox"
                      aria-label={teamMemberName(m)}
                      checked={isManager || current.has(id)}
                      disabled={isManager}
                      onChange={(e) => toggle(id, e.target.checked)}
                    />
                    <span>{teamMemberName(m)}</span>
                    <span className="muted" style={{ fontSize: 12.5 }}>
                      {String(m.roleLabel ?? memberRole)}
                      {m.status === "Invited" ? " · Invited" : ""}
                      {isManager ? " · Project manager" : ""}
                      {!isManager && SEES_EVERY_PROJECT.has(memberRole)
                        ? " · sees every project"
                        : ""}
                    </span>
                  </label>
                );
              })}
            </div>
          )}
        </>
      )}
    </Modal>
  );
}

/** Invite a new team member straight onto the project (POST /api/team-members). */
function InviteToProjectModal({
  projectId,
  projectTitle,
  onCancel,
  onInvited,
}: {
  projectId: string;
  projectTitle: string;
  onCancel: () => void;
  onInvited: (result: InviteResult, name: string) => void | Promise<void>;
}) {
  const toast = useToast();
  const [f, setF] = useState({ firstName: "", lastName: "", email: "", role: "employee" });
  const [error, setError] = useState<{ field: "firstName" | "email"; message: string } | null>(
    null,
  );
  const [busy, setBusy] = useState(false);
  const ids = { first: useId(), last: useId(), email: useId(), role: useId(), err: useId() };
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) =>
    setF((s) => ({ ...s, [k]: e.target.value }));

  const send = async () => {
    if (!f.firstName.trim()) {
      setError({ field: "firstName", message: "Enter a first name." });
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(f.email.trim())) {
      setError({ field: "email", message: "Enter a valid email address." });
      return;
    }
    setError(null);
    setBusy(true);
    const name = `${f.firstName.trim()} ${f.lastName.trim()}`.trim();
    const resp = await fetch("/api/team-members", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        firstName: f.firstName.trim(),
        lastName: f.lastName.trim(),
        name,
        email: f.email.trim(),
        role: f.role,
        assignedProjectIds: [projectId],
      }),
    }).catch(() => null);
    const data = (resp ? await resp.json().catch(() => ({})) : {}) as InviteResult;
    setBusy(false);
    if (!resp?.ok || data.ok === false) {
      toast(data.error || "Couldn't invite the team member", "error");
      return;
    }
    await onInvited(data, name || f.email.trim());
  };

  const invalid = (field: "firstName" | "email") =>
    error?.field === field ? { "aria-invalid": true, "aria-describedby": ids.err } : {};

  return (
    <Modal
      title={`Invite a Team Member to ${projectTitle}`}
      onClose={onCancel}
      footer={
        <>
          <button type="button" className="btn" onClick={onCancel}>
            Back
          </button>
          <button type="button" className="btn primary" disabled={busy} onClick={send}>
            {busy ? "Sending…" : "Send Invite"}
          </button>
        </>
      }
    >
      <p className="muted" style={{ marginTop: 0, fontSize: 13 }}>
        They get an email to set their password, and are on this project when they sign in.
      </p>
      {error ? (
        <p id={ids.err} role="alert" style={{ color: "var(--red)", fontSize: 13, marginTop: 0 }}>
          {error.message}
        </p>
      ) : null}
      <div className="form-grid">
        <div className="field">
          <label htmlFor={ids.first}>First name</label>
          <input
            id={ids.first}
            className="input"
            required
            value={f.firstName}
            onChange={set("firstName")}
            {...invalid("firstName")}
          />
        </div>
        <div className="field">
          <label htmlFor={ids.last}>Last name</label>
          <input id={ids.last} className="input" value={f.lastName} onChange={set("lastName")} />
        </div>
        <div className="field">
          <label htmlFor={ids.email}>Email</label>
          <input
            id={ids.email}
            type="email"
            className="input"
            required
            value={f.email}
            onChange={set("email")}
            {...invalid("email")}
          />
        </div>
        <div className="field">
          <label htmlFor={ids.role}>Role</label>
          <select id={ids.role} className="select" value={f.role} onChange={set("role")}>
            {INVITE_ROLES.map((r) => (
              <option key={r.value} value={r.value}>
                {r.label}
              </option>
            ))}
          </select>
        </div>
      </div>
    </Modal>
  );
}
