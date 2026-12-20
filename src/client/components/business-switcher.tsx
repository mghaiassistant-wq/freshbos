/**
 * The business switcher at the top of the sidebar (FreshBooks: the business menu, #290): the
 * current business and your role, your other businesses with your role in each, invitations to
 * accept or decline, Create a business (owners of any business), Business settings and My Account.
 */
import { Link } from "@tanstack/react-router";
import { Check, ChevronDown, Plus, Settings as SettingsIcon, UserRound } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useBusinessProfile } from "../lib/business";
import { useBusinessActions, useMyBusinesses } from "../lib/businesses";
import type { MyBusiness } from "../lib/businesses";
import { errorMessage } from "../lib/api";
import { Field } from "./form-bits";
import { Select } from "./inputs";
import {
  browserTimeZone,
  countryOptions,
  currencyOptions,
  timeZoneOptions,
} from "../pages/settings/options";

export function BusinessSwitcher({
  businessName,
  roleLabel,
  canOpenSettings,
}: {
  businessName: string;
  roleLabel: string;
  canOpenSettings: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const businesses = useMyBusinesses();
  const actions = useBusinessActions();
  const [error, setError] = useState<string | null>(null);
  const list = businesses.data?.data ?? [];
  const others = list.filter((b) => !b.current && b.status === "active");
  const invitations = list.filter((b) => b.status === "invited");

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const escape = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);

  const run = (fn: () => Promise<void>) => () => {
    setError(null);
    fn().catch((err) => setError(errorMessage(err)));
  };

  return (
    <div ref={ref} style={{ position: "relative", width: "calc(100% - 24px)" }}>
      <button
        type="button"
        className="biz-switcher"
        style={{ width: "100%" }}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="biz-avatar">{(businessName.trim()[0] || "?").toUpperCase()}</span>
        <span style={{ textAlign: "left", minWidth: 0 }}>
          <span className="biz-name" style={{ display: "block" }}>
            {businessName}
          </span>
          {roleLabel ? (
            <span className="biz-role" style={{ display: "block" }}>
              {roleLabel}
            </span>
          ) : null}
        </span>
        <ChevronDown size={16} style={{ marginLeft: "auto", opacity: 0.85, flexShrink: 0 }} />
        {invitations.length > 0 ? (
          <span className="sr-only">, {invitations.length} invitation(s)</span>
        ) : null}
      </button>
      {open ? (
        <div className="card" role="menu" style={menuStyle}>
          {error ? (
            <div className="notice warn" role="alert" style={{ margin: 8 }}>
              {error}
            </div>
          ) : null}
          <div style={itemStyle}>
            <Check size={14} aria-hidden="true" />
            <span style={{ fontWeight: 600 }}>{businessName}</span>
          </div>
          {others.map((b) => (
            <button
              key={b.businessId}
              type="button"
              role="menuitem"
              style={itemStyle}
              onClick={() => actions.open(b)}
            >
              <span style={{ width: 14 }} />
              <BusinessLabel business={b} />
            </button>
          ))}
          {invitations.length ? (
            <div style={{ padding: "8px 12px 4px", fontSize: 12 }} className="muted">
              Invitations
            </div>
          ) : null}
          {invitations.map((b) => (
            <div key={b.businessId} style={{ ...itemStyle, flexWrap: "wrap" }}>
              <BusinessLabel business={b} />
              <span style={{ marginLeft: "auto", display: "flex", gap: 6 }}>
                <button type="button" className="btn sm" onClick={run(() => actions.accept(b))}>
                  Accept
                </button>
                <button
                  type="button"
                  className="btn ghost sm"
                  onClick={run(() => actions.decline(b))}
                >
                  Decline
                </button>
              </span>
            </div>
          ))}
          <div className="nav-divider" />
          {businesses.data?.canCreate ? (
            <button
              type="button"
              role="menuitem"
              style={itemStyle}
              onClick={() => setCreating(true)}
            >
              <Plus size={14} aria-hidden="true" /> Create a business
            </button>
          ) : null}
          {canOpenSettings ? (
            <Link
              to="/settings/$section"
              params={{ section: "business" }}
              role="menuitem"
              style={itemStyle}
            >
              <SettingsIcon size={14} aria-hidden="true" /> Business settings
            </Link>
          ) : null}
          <Link to="/account" role="menuitem" style={itemStyle}>
            <UserRound size={14} aria-hidden="true" /> My Account
          </Link>
        </div>
      ) : null}
      {creating ? <CreateBusinessDialog onClose={() => setCreating(false)} /> : null}
    </div>
  );
}

function BusinessLabel({ business }: { business: MyBusiness }) {
  return (
    <span style={{ textAlign: "left", minWidth: 0 }}>
      <span style={{ display: "block" }}>{business.name || "Untitled business"}</span>
      {business.roleLabel ? (
        <span className="muted" style={{ display: "block", fontSize: 12 }}>
          {business.roleLabel}
        </span>
      ) : null}
    </span>
  );
}

/**
 * Create a business (FreshBooks: Create a New Business): its name, country, base currency and time
 * zone, which start as this business's (#752). Its email setup is copied from this business.
 */
export function CreateBusinessDialog({ onClose }: { onClose: () => void }) {
  const profile = useBusinessProfile();
  const actions = useBusinessActions();
  const [name, setName] = useState("");
  // null: not changed here, so it follows this business's profile once that has loaded.
  const [country, setCountry] = useState<string | null>(null);
  const [currency, setCurrency] = useState<string | null>(null);
  const [timezone, setTimezone] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const values = {
    country: country ?? (profile.country || "US"),
    currency: currency ?? (profile.currency || "USD"),
    // The empty profile says "UTC" while it loads: the browser's zone is a better start.
    timezone:
      timezone ??
      (!profile.isLoading && profile.timezone && profile.timezone !== "UTC"
        ? profile.timezone
        : browserTimeZone()),
  };
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      await actions.create({ name: name.trim(), ...values });
    } catch (err) {
      setError(errorMessage(err));
      setSaving(false);
    }
  };
  return (
    <div className="modal-backdrop" role="presentation">
      <form
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="create-business-title"
        onSubmit={submit}
      >
        <div className="modal-head">
          <h2 id="create-business-title" style={{ margin: 0, fontSize: 18 }}>
            Create a business
          </h2>
        </div>
        <div className="modal-body" style={{ display: "grid", gap: 12 }}>
          <label style={{ display: "grid", gap: 4 }}>
            <span>Business name</span>
            <input
              className="input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              required
              maxLength={200}
              autoFocus
            />
          </label>
          <Field label="Country">
            <Select
              value={values.country}
              options={countryOptions(values.country)}
              onChange={setCountry}
              placeholder="Select a country…"
              searchable
            />
          </Field>
          <Field label="Base Currency">
            <Select
              value={values.currency}
              options={currencyOptions(values.currency)}
              onChange={setCurrency}
              placeholder="Select a currency…"
              searchable
            />
          </Field>
          <Field label="Time Zone">
            <Select
              value={values.timezone}
              options={timeZoneOptions(values.timezone)}
              onChange={setTimezone}
              searchable
            />
          </Field>
          <p className="muted" style={{ margin: 0, fontSize: 13 }}>
            You'll be its owner. It sends email the way this business does; change that in its
            Settings → Email.
          </p>
          {error ? (
            <div className="notice warn" role="alert">
              {error}
            </div>
          ) : null}
        </div>
        <div className="modal-foot">
          <button type="button" className="btn ghost" onClick={onClose} disabled={saving}>
            Cancel
          </button>
          <button type="submit" className="btn" disabled={saving || !name.trim()}>
            {saving ? "Creating…" : "Create business"}
          </button>
        </div>
      </form>
    </div>
  );
}

const menuStyle: React.CSSProperties = {
  position: "absolute",
  top: "calc(100% + 4px)",
  left: 0,
  right: 0,
  zIndex: 30,
  padding: "6px 0",
  display: "grid",
  color: "var(--text)",
};

const itemStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 8,
  width: "100%",
  padding: "8px 12px",
  background: "none",
  border: 0,
  font: "inherit",
  color: "inherit",
  textAlign: "left",
  textDecoration: "none",
  cursor: "pointer",
};
