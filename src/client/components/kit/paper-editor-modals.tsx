/**
 * Dialogs the invoice/estimate editor opens without leaving the document (#519, FreshBooks parity):
 * Edit Client on the chosen client, and Create Tax from a line's tax picker.
 */
import { useState } from "react";
import { DecimalField, Modal, TextField } from "../form-bits";
import type { PaperClientInfo, TaxOption } from "./PaperDocument";
import { isValidEmail } from "../../pages/settings/options";

function splitName(client: PaperClientInfo): { first: string; last: string } {
  const full = (client.contactName ?? "").trim();
  const first = client.firstName?.trim() || full.split(/\s+/)[0] || "";
  const last = full.startsWith(first) ? full.slice(first.length).trim() : "";
  return { first, last };
}

export type EditedClient = PaperClientInfo & { firstName?: string; lastName?: string };

export function EditClientModal({
  client,
  onSave,
  onClose,
}: {
  client: PaperClientInfo;
  /** Saves the client; throw to show the error. */
  onSave: (client: EditedClient) => Promise<void>;
  onClose: () => void;
}) {
  const names = splitName(client);
  const [v, setV] = useState({
    organization: client.organization ?? "",
    firstName: names.first,
    lastName: names.last,
    email: client.email ?? "",
    phone: client.phone ?? "",
    street: client.street ?? "",
    street2: client.street2 ?? "",
    city: client.city ?? "",
    province: client.province ?? "",
    postalCode: client.postalCode ?? "",
    country: client.country ?? "",
  });
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const set = (key: keyof typeof v) => (value: string) => setV((p) => ({ ...p, [key]: value }));
  const save = async () => {
    if (!v.organization.trim() && !v.firstName.trim() && !v.lastName.trim() && !v.email.trim()) {
      setError("A client needs a name, a company name or an email address.");
      return;
    }
    // The same rule as the client form (#691).
    if (v.email.trim() && !isValidEmail(v.email.trim())) {
      setError("Enter a valid email address, like jane@example.com.");
      return;
    }
    setError("");
    setSaving(true);
    try {
      const trimmed = Object.fromEntries(
        Object.entries(v).map(([k, val]) => [k, val.trim()]),
      ) as typeof v;
      await onSave({
        ...client,
        ...trimmed,
        contactName: [trimmed.firstName, trimmed.lastName].filter(Boolean).join(" ") || undefined,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't save the client.");
      setSaving(false);
    }
  };
  return (
    <Modal
      title="Edit Client"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={saving}
            onClick={() => void save()}
          >
            {saving ? "Saving…" : "Save Client"}
          </button>
        </>
      }
    >
      <p className="muted" style={{ marginTop: 0 }}>
        Changes are saved to the client and shown on this document.
      </p>
      <TextField
        label="Company / Organization Name"
        value={v.organization}
        onChange={set("organization")}
      />
      <div className="form-grid">
        <TextField label="First Name" value={v.firstName} onChange={set("firstName")} />
        <TextField label="Last Name" value={v.lastName} onChange={set("lastName")} />
        <TextField label="Email Address" type="email" value={v.email} onChange={set("email")} />
        <TextField label="Phone" type="tel" value={v.phone} onChange={set("phone")} />
      </div>
      <TextField label="Street Address" value={v.street} onChange={set("street")} />
      <TextField label="Street Address 2" value={v.street2} onChange={set("street2")} />
      <div className="form-grid">
        <TextField label="City" value={v.city} onChange={set("city")} />
        <TextField label="Province / State" value={v.province} onChange={set("province")} />
        <TextField label="Postal / Zip Code" value={v.postalCode} onChange={set("postalCode")} />
        <TextField label="Country" value={v.country} onChange={set("country")} />
      </div>
      {error ? (
        <p role="alert" className="error">
          {error}
        </p>
      ) : null}
    </Modal>
  );
}

export type NewTax = { name: string; percent: number; number?: string; compound: boolean };

export function CreateTaxModal({
  onSave,
  onClose,
}: {
  /** Creates the tax; throw to show the error. */
  onSave: (tax: NewTax) => Promise<TaxOption | void>;
  onClose: () => void;
}) {
  const [name, setName] = useState("");
  const [rate, setRate] = useState("");
  const [number, setNumber] = useState("");
  const [compound, setCompound] = useState(false);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const save = async () => {
    const percent = Number(rate);
    if (!name.trim()) return setError("Enter the tax's name.");
    if (!rate.trim() || !Number.isFinite(percent) || percent < 0 || percent > 100)
      return setError("Enter a rate from 0 to 100%.");
    setError("");
    setSaving(true);
    try {
      await onSave({
        name: name.trim(),
        percent,
        number: number.trim() || undefined,
        compound,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't create the tax.");
      setSaving(false);
    }
  };
  return (
    <Modal
      title="Create Tax"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={saving}
            onClick={() => void save()}
          >
            {saving ? "Saving…" : "Create Tax"}
          </button>
        </>
      }
    >
      <p className="muted" style={{ marginTop: 0 }}>
        The tax is added to Settings → Taxes and to this line.
      </p>
      <TextField label="Tax Name" required value={name} onChange={setName} placeholder="GST" />
      <DecimalField
        label="Rate (%)"
        required
        value={rate}
        onChange={setRate}
        maxDecimals={4}
        maxIntegerDigits={3}
      />
      <TextField label="Tax Number (optional)" value={number} onChange={setNumber} />
      <label style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 8 }}>
        <input type="checkbox" checked={compound} onChange={(e) => setCompound(e.target.checked)} />
        Compound tax (charged on top of the line's other tax)
      </label>
      {error ? (
        <p role="alert" className="error">
          {error}
        </p>
      ) : null}
    </Modal>
  );
}
