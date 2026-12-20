// Merging duplicate clients, and the client's own team in the client portal, on the client pages.
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Trash2, Users, X } from "lucide-react";
import { useToast } from "../components/toast";
import { apiGet, apiSend, errorMessage } from "../lib/api";
import type { ClientRow } from "../lib/api";
import { useClientsByIds } from "../lib/client-picker";
import { ClientPicker } from "../components/client-picker";
import { useCanRequest } from "../lib/can";
import { formatDate } from "../lib/format";
import { DialogBox, ModalBackdrop } from "../components/form-bits";

function displayName(c: ClientRow): string {
  return (
    c.organization?.trim() ||
    [c.firstName, c.lastName].filter(Boolean).join(" ").trim() ||
    c.email ||
    c.sourceId
  );
}

const mergePath = (sourceId: string) => `/api/clients/${encodeURIComponent(sourceId)}/merge`;

/** Whether the signed-in member may merge clients (owners and admins). */
export function useCanMergeClients(): boolean {
  return useCanRequest()("POST", mergePath("x"));
}

type MergeResult = {
  data: {
    name: string;
    mergedName: string;
    moved: Record<string, number>;
    removedCard: string | null;
  };
};

/**
 * Merge two clients: pick the client to keep and the duplicate. Everything of the duplicate moves to
 * the kept client and the duplicate is deleted (src/server/ops/client-merge.ts).
 */
export function MergeClientsModal({
  keepId,
  duplicateId,
  lockKeep,
  onClose,
  onMerged,
}: {
  keepId?: string;
  duplicateId?: string;
  /** On a client's page: the client being viewed is always the one kept. */
  lockKeep?: boolean;
  onClose: () => void;
  onMerged: (keptSourceId: string) => void;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const [keep, setKeep] = useState(keepId ?? "");
  const [dup, setDup] = useState(duplicateId ?? "");
  const [confirmed, setConfirmed] = useState(false);
  const [saving, setSaving] = useState(false);
  // The two chosen clients, read by id (the pickers search active and archived clients, #492).
  const chosen = useClientsByIds([keep, dup]).data ?? [];
  const live = (id: string) =>
    id ? chosen.find((c) => c.sourceId === id && c.visibilityState !== 1) : undefined;
  const keepRow = live(keep);
  const dupRow = keep !== dup ? live(dup) : undefined;

  const submit = async () => {
    if (!keepRow || !dupRow) return;
    setSaving(true);
    try {
      const res = await apiSend<MergeResult>(mergePath(keepRow.sourceId), "POST", {
        duplicateSourceId: dupRow.sourceId,
      });
      await qc.invalidateQueries();
      const card = res.data.removedCard
        ? ` ${res.data.mergedName}'s saved card (${res.data.removedCard}) was removed; ${res.data.name}'s card is kept.`
        : "";
      toast(`Merged ${res.data.mergedName} into ${res.data.name}.${card}`, "success");
      onMerged(keepRow.sourceId);
    } catch (err) {
      toast(errorMessage(err, "Couldn't merge the clients"), "error");
      setSaving(false);
    }
  };

  const select = (
    id: string,
    value: string,
    onChange: (v: string) => void,
    exclude: string,
    disabled?: boolean,
  ) => (
    <ClientPicker
      id={id}
      includeArchived
      value={value}
      disabled={disabled}
      placeholder="Choose a client…"
      onChange={(v) => {
        // The same client on both sides is no merge: keep the other side empty instead.
        onChange(v === exclude ? "" : v);
        setConfirmed(false);
      }}
    />
  );

  return (
    <ModalBackdrop className="modal-overlay" onClose={onClose}>
      <DialogBox onClose={onClose} style={{ width: 520 }} aria-label="Merge clients">
        <div className="modal-head">
          <h3>Merge Clients</h3>
          <button type="button" className="icon-x" onClick={onClose} aria-label="Close">
            <X size={18} />
          </button>
        </div>
        <div className="modal-body">
          <p className="muted" style={{ marginTop: 0 }}>
            Moves everything from the duplicate to the client you keep: invoices, estimates,
            payments, credits, expenses, mileage, time, projects, retainers, recurring templates,
            contacts, comments, emails, the saved card, client portal access and your team's Client
            Access. Then the duplicate is deleted. The kept client's details stay as they are.
          </p>
          <div className="field">
            <label htmlFor="merge-keep">Client to keep</label>
            {select("merge-keep", keep, setKeep, dup, lockKeep)}
          </div>
          <div className="field">
            <label htmlFor="merge-dup">Duplicate to merge in and delete</label>
            {select("merge-dup", dup, setDup, keep)}
          </div>
          {keepRow && dupRow ? (
            <label
              htmlFor="merge-confirm"
              style={{
                display: "flex",
                gap: 10,
                alignItems: "flex-start",
                marginTop: 12,
                padding: "10px 12px",
                borderRadius: 6,
                border: `1px solid ${confirmed ? "var(--green-border)" : "var(--warning-border)"}`,
                background: confirmed ? "var(--green-soft)" : "var(--warning-bg)",
                cursor: "pointer",
              }}
            >
              <input
                id="merge-confirm"
                type="checkbox"
                aria-describedby="merge-confirm-hint"
                style={{ width: 18, height: 18, marginTop: 1, flex: "none" }}
                checked={confirmed}
                onChange={(e) => setConfirmed(e.target.checked)}
              />
              <span>
                <strong>Confirm the merge:</strong> move everything from{" "}
                <strong>{displayName(dupRow)}</strong> to <strong>{displayName(keepRow)}</strong>{" "}
                and delete {displayName(dupRow)}. This can't be undone.
              </span>
            </label>
          ) : null}
          <p
            id="merge-confirm-hint"
            className="muted"
            role="status"
            style={{ margin: "8px 0 0", fontSize: 13 }}
          >
            {mergeHint(Boolean(keepRow), Boolean(dupRow), confirmed)}
          </p>
        </div>
        <div className="modal-foot">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={!keepRow || !dupRow || !confirmed || saving}
            onClick={() => void submit()}
          >
            {saving ? "Merging…" : "Merge Clients"}
          </button>
        </div>
      </DialogBox>
    </ModalBackdrop>
  );
}

type PortalMember = {
  id: string;
  name: string;
  email: string;
  invitedAt: string;
  lastSignInAt: string | null;
  /** "documents": invoices and estimates only (#555). */
  access?: "full" | "documents";
};

/**
 * The people the client invited to their client account (the client's own team). Owners and admins
 * can take someone's access away. The client invites them from the portal.
 */
export function PortalTeamPanel({ clientSourceId }: { clientSourceId: string }) {
  const can = useCanRequest();
  const toast = useToast();
  const qc = useQueryClient();
  const path = `/api/clients/${encodeURIComponent(clientSourceId)}/portal-team`;
  const canRead = can("GET", path);
  const canRemove = can("DELETE", `${path}/x`);
  const q = useQuery({
    enabled: canRead,
    queryKey: ["portal-team", clientSourceId],
    queryFn: () => apiGet<{ data: PortalMember[] }>(path),
  });
  if (!canRead || !q.data) return null;
  const members = q.data.data;

  return (
    <div className="card pad" style={{ marginTop: 16 }}>
      <h3 style={{ margin: "0 0 4px", fontSize: 15, color: "var(--ui-navy)" }}>
        <Users size={15} aria-hidden /> Client portal team
      </h3>
      <p className="muted" style={{ margin: "0 0 8px" }}>
        People the client invited to their client account. They sign in with their own email and see
        this client's invoices and estimates, and with full access also its payments, credits and
        projects.
      </p>
      {members.length === 0 ? (
        <p className="muted" style={{ margin: 0 }}>
          No one yet.
        </p>
      ) : (
        <table className="tbl">
          <thead>
            <tr>
              <th>Name</th>
              <th>Email</th>
              <th>Access</th>
              <th>Invited</th>
              <th>Last sign-in</th>
              <th>
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {members.map((m) => (
              <tr key={m.id}>
                <td>{m.name || "—"}</td>
                <td>{m.email}</td>
                <td>{m.access === "documents" ? "Invoices and estimates only" : "Full access"}</td>
                <td>{formatDate(m.invitedAt)}</td>
                <td>{m.lastSignInAt ? formatDate(m.lastSignInAt) : "Not yet"}</td>
                <td style={{ textAlign: "right" }}>
                  {canRemove ? (
                    <button
                      type="button"
                      className="btn ghost sm"
                      aria-label={`Remove ${m.email}`}
                      onClick={async () => {
                        if (!window.confirm(`Remove ${m.email} from the client's portal?`)) return;
                        try {
                          await apiSend(`${path}/${encodeURIComponent(m.id)}`, "DELETE");
                          await qc.invalidateQueries({ queryKey: ["portal-team", clientSourceId] });
                          toast(`Removed ${m.email}`, "success");
                        } catch (err) {
                          toast(errorMessage(err), "error");
                        }
                      }}
                    >
                      <Trash2 size={14} /> Remove
                    </button>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

/**
 * Why Merge Clients is still disabled, or that it's ready: the button stays off until both clients
 * are chosen and the confirmation is ticked (merging can't be undone).
 */
export function mergeHint(hasKeep: boolean, hasDup: boolean, confirmed: boolean): string {
  if (!hasKeep) return "Choose the client to keep.";
  if (!hasDup) return "Choose the duplicate to merge in.";
  if (!confirmed) return "Tick the confirmation above to turn on Merge Clients.";
  return "Ready to merge.";
}
