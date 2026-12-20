// Projects → project: Team rates (#559, #578) and service hour budgets (#578).
// Team rates are each member's billable and cost rate on this project. FreshBooks: "The new rates
// will apply to the current project only". Only owners and admins see or change them.
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Modal } from "../../components/form-bits";
import { DecimalInput } from "../../components/decimal-input";
import { MoneyInput } from "../../components/inputs";
import { useToast } from "../../components/toast";
import { money } from "../../lib/format";
import { projectServiceBudgets } from "../../../shared/project-settings";
import { checkedHourlyRate } from "../../../shared/money";
import type { GenericRow } from "../../lib/api";
import { stopForRefusedAmount } from "../../lib/refused-amount";

export type ProjectTeamRateRow = {
  userSourceId: string;
  name: string;
  status: string;
  assigned: boolean;
  profileBillableRate: number;
  profileCostRate: number;
  billableRate: number | null;
  costRate: number | null;
  /** The currency of the billable rate that applies (#756). */
  billableCurrency?: string;
  /** That rate is in another currency than the project bills in: it isn't used (#756). */
  billableCurrencyMismatch?: boolean;
};

const rateText = (v: number | null) => (v !== null && v > 0 ? String(v) : "");

/**
 * One member's typed Team Rates fields. `profileBillable` / `profileCost`: the editor chose "Use
 * profile rate" for a rate frozen at no rate (0, #683), which a blank field alone keeps.
 */
export type TeamRateEdit = {
  billable: string;
  cost: string;
  profileBillable?: boolean;
  profileCost?: boolean;
};

type RateChange = {
  userSourceId: string;
  billableRate?: string | null;
  costRate?: string | null;
};

/**
 * What one field asks for: a typed rate (text), the profile rate (null) or, for a rate frozen at
 * no rate, to keep it (0). Undefined when it's what is already saved, so it isn't sent (#680: an
 * unchanged rate from before v0.7.2 with 3 decimals must not block saving other rates).
 */
function fieldChange(
  text: string,
  stored: number | null,
  useProfile: boolean | undefined,
): string | null | undefined {
  const typed = text.trim();
  if (typed) return Number(typed) === stored ? undefined : typed;
  if (stored === 0) return useProfile ? null : undefined;
  return stored === null ? undefined : null;
}

/** The rates to send: only the fields that changed (null = back to the profile rate). */
export function changedTeamRates(
  rows: ProjectTeamRateRow[],
  edits: Record<string, TeamRateEdit>,
): RateChange[] {
  const out: RateChange[] = [];
  for (const r of rows) {
    const e = edits[r.userSourceId];
    if (!e) continue;
    // A rate in another currency isn't shown in the field (#756): a blank field leaves it alone.
    const billable =
      r.billableCurrencyMismatch && !e.billable.trim()
        ? undefined
        : fieldChange(e.billable, r.billableRate, e.profileBillable);
    const cost = fieldChange(e.cost, r.costRate, e.profileCost);
    if (billable === undefined && cost === undefined) continue;
    out.push({
      userSourceId: r.userSourceId,
      ...(billable === undefined ? {} : { billableRate: billable }),
      ...(cost === undefined ? {} : { costRate: cost }),
    });
  }
  return out;
}

/**
 * A rate frozen at no rate (0): the member had no rate when their profile rate changed, so their
 * time here is billed at the project's rate (#602 review, #683). Says so, and offers the profile rate.
 */
function FrozenNoRate({
  usingProfile,
  profileRate,
  currency,
  billable,
  onUseProfile,
}: {
  usingProfile: boolean;
  profileRate: number;
  currency: string;
  billable: boolean;
  onUseProfile: (use: boolean) => void;
}) {
  return (
    <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
      {usingProfile ? (
        <>
          Will use the profile rate
          {profileRate > 0 ? ` (${money(profileRate, currency)})` : ""}.{" "}
          <button type="button" className="link-btn" onClick={() => onUseProfile(false)}>
            Undo
          </button>
        </>
      ) : (
        <>
          {billable ? "No rate (billed at the project rate)" : "No cost rate"}.{" "}
          <button type="button" className="link-btn" onClick={() => onUseProfile(true)}>
            Use profile rate{profileRate > 0 ? ` (${money(profileRate, currency)})` : ""}
          </button>
        </>
      )}
    </div>
  );
}

/** The project's Team rates, with the currencies they're in (owners and admins only). */
export function useProjectTeamRates(projectId: string, enabled = true) {
  return useQuery({
    queryKey: ["project-team-rates", projectId],
    enabled,
    queryFn: async () => {
      const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}/team-rates`, {
        credentials: "same-origin",
      });
      const json = (await res.json().catch(() => ({}))) as {
        data?: ProjectTeamRateRow[];
        currency?: string;
        baseCurrency?: string;
        error?: string;
      };
      if (!res.ok) throw new Error(json.error || "Couldn't load team rates");
      return { rows: json.data ?? [], currency: json.currency, baseCurrency: json.baseCurrency };
    },
  });
}

export function ProjectTeamRatesModal({
  projectId,
  projectTitle,
  currency,
  onClose,
}: {
  projectId: string;
  projectTitle: string;
  currency: string;
  onClose: () => void;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const q = useProjectTeamRates(projectId);
  const rows = q.data?.rows ?? [];
  // Billable rates are in the currency the project bills in, cost rates in the base currency (#756).
  const billCurrency = q.data?.currency || currency;
  const baseCurrency = q.data?.baseCurrency || currency;
  const [edits, setEdits] = useState<Record<string, TeamRateEdit>>({});
  const [saving, setSaving] = useState(false);
  const valueOf = (r: ProjectTeamRateRow): TeamRateEdit =>
    edits[r.userSourceId] ?? {
      billable: r.billableCurrencyMismatch ? "" : rateText(r.billableRate),
      cost: rateText(r.costRate),
    };
  const edit = (r: ProjectTeamRateRow, change: Partial<TeamRateEdit>) =>
    setEdits((s) => ({ ...s, [r.userSourceId]: { ...valueOf(r), ...change } }));

  const save = async () => {
    const rates = changedTeamRates(rows, edits);
    for (const r of rates) {
      const name = rows.find((row) => row.userSourceId === r.userSourceId)?.name ?? "";
      for (const [value, label] of [
        [r.billableRate, "the billable rate"],
        [r.costRate, "the cost rate"],
      ] as const) {
        const checked = checkedHourlyRate(value, label, { allowZero: false });
        if ("error" in checked) {
          toast(name ? `${name}: ${checked.error}` : checked.error, "error");
          return;
        }
      }
    }
    if (rates.length === 0) {
      onClose();
      return;
    }
    // Nothing is saved while a rate field refuses its text (#717).
    const refused = stopForRefusedAmount();
    if (refused) {
      toast(refused, "error");
      return;
    }
    setSaving(true);
    const resp = await fetch(`/api/projects/${encodeURIComponent(projectId)}/team-rates`, {
      method: "PUT",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rates }),
    }).catch(() => null);
    const data = resp ? await resp.json().catch(() => ({})) : {};
    setSaving(false);
    if (!resp?.ok || data?.ok === false) {
      toast(data?.error || "Team rates not saved", "error");
      return;
    }
    await Promise.all([
      qc.invalidateQueries({ queryKey: ["project-team-rates", projectId] }),
      qc.invalidateQueries({ queryKey: ["resource", "projects"] }),
      qc.invalidateQueries({ queryKey: ["resources", "projects"] }),
      qc.invalidateQueries({ queryKey: ["resources", "timeEntries"] }),
    ]);
    toast("Team rates saved for this project", "success");
    onClose();
  };

  return (
    <Modal
      title={`Team rates — ${projectTitle}`}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={saving || q.isLoading}
            onClick={save}
          >
            {saving ? "Saving…" : "Save Rates"}
          </button>
        </>
      }
    >
      <p className="muted" style={{ marginTop: 0, fontSize: 13 }}>
        Rates for this project only. The billable rate values time on projects billed at "Team
        member rates": a change re-prices this project's time that isn't invoiced yet, and time
        already on an invoice keeps its rate. The cost rate is what Project Profitability subtracts
        as labour. Leave a field blank to use the rate on the member's profile. A member who had no
        rate when their profile rate changed keeps "No rate" here, so their time is billed at the
        project's rate until you choose their profile rate.
      </p>
      {q.isLoading ? (
        <p className="muted">Loading…</p>
      ) : q.error ? (
        <p className="muted">{(q.error as Error).message}</p>
      ) : rows.length === 0 ? (
        <p className="muted">No team members on this project yet.</p>
      ) : (
        <div className="table-wrap">
          <table className="tbl">
            <thead>
              <tr>
                <th>Team Member</th>
                <th>Billable Rate ({billCurrency}/hr)</th>
                <th>Cost Rate ({baseCurrency}/hr)</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const v = valueOf(r);
                return (
                  <tr key={r.userSourceId} style={{ cursor: "default" }}>
                    <td className="cell-main">
                      {r.name}
                      {r.assigned ? null : (
                        <div className="muted" style={{ fontSize: 12 }}>
                          Logged time, not on the team
                        </div>
                      )}
                    </td>
                    <td>
                      <MoneyInput
                        value={v.billable}
                        onChange={(x) => edit(r, { billable: x, profileBillable: false })}
                        currency={billCurrency}
                        ariaLabel={`Billable rate for ${r.name}`}
                        placeholder={
                          r.billableCurrencyMismatch
                            ? `Enter a ${billCurrency} rate`
                            : r.billableRate === 0 && !v.profileBillable
                              ? "No rate"
                              : r.profileBillableRate > 0
                                ? `Profile: ${money(r.profileBillableRate, baseCurrency)}`
                                : "No rate"
                        }
                      />
                      {r.billableCurrencyMismatch && !v.billable.trim() ? (
                        <div
                          role="alert"
                          style={{ fontSize: 12, marginTop: 4, color: "var(--danger)" }}
                        >
                          {money(r.billableRate ?? r.profileBillableRate, r.billableCurrency)}{" "}
                          isn&apos;t used: this project bills in {billCurrency}, and rates
                          aren&apos;t converted. Enter the rate in {billCurrency}.
                        </div>
                      ) : null}
                      {r.billableRate === 0 && !v.billable.trim() ? (
                        <FrozenNoRate
                          billable
                          usingProfile={!!v.profileBillable}
                          profileRate={r.profileBillableRate}
                          currency={baseCurrency}
                          onUseProfile={(use) => edit(r, { profileBillable: use })}
                        />
                      ) : null}
                    </td>
                    <td>
                      <MoneyInput
                        value={v.cost}
                        onChange={(x) => edit(r, { cost: x, profileCost: false })}
                        currency={baseCurrency}
                        ariaLabel={`Cost rate for ${r.name}`}
                        placeholder={
                          r.costRate === 0 && !v.profileCost
                            ? "No cost rate"
                            : r.profileCostRate > 0
                              ? `Profile: ${money(r.profileCostRate, baseCurrency)}`
                              : "No rate"
                        }
                      />
                      {r.costRate === 0 && !v.cost.trim() ? (
                        <FrozenNoRate
                          billable={false}
                          usingProfile={!!v.profileCost}
                          profileRate={r.profileCostRate}
                          currency={baseCurrency}
                          onUseProfile={(use) => edit(r, { profileCost: use })}
                        />
                      ) : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Modal>
  );
}

/** Service hour budgets: `{ serviceSourceId: hours }` from the typed fields (blank = no budget). */
export function serviceBudgetsBody(edits: Record<string, string>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [id, text] of Object.entries(edits)) {
    const n = Number(text.trim() || 0);
    if (Number.isFinite(n) && n > 0) out[id] = Math.round(n * 100) / 100;
  }
  return out;
}

export function ServiceBudgetsModal({
  project,
  services,
  onSave,
  saving,
  onClose,
}: {
  project: GenericRow;
  services: Array<{ id: string; name: string }>;
  onSave: (budgets: Record<string, number>) => Promise<void>;
  saving: boolean;
  onClose: () => void;
}) {
  const [edits, setEdits] = useState<Record<string, string>>(() => {
    const current = projectServiceBudgets(project);
    return Object.fromEntries(
      services.map((s) => [s.id, current[s.id] ? String(current[s.id]) : ""]),
    );
  });
  return (
    <Modal
      title="Service hour budgets"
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
            onClick={() => onSave(serviceBudgetsBody(edits))}
          >
            {saving ? "Saving…" : "Save Budgets"}
          </button>
        </>
      }
    >
      <p className="muted" style={{ marginTop: 0, fontSize: 13 }}>
        The hours you expect each service to take on this project. Services & Rates shows the hours
        logged against each budget. Leave a service blank for no budget.
      </p>
      <div style={{ display: "grid", gap: 8 }}>
        {services.map((s) => (
          <label
            key={s.id}
            style={{ display: "flex", gap: 10, alignItems: "center", fontSize: 13.5 }}
          >
            <span style={{ flex: 1 }}>{s.name}</span>
            <DecimalInput
              className="input"
              style={{ width: 120 }}
              aria-label={`Hours budget for ${s.name}`}
              placeholder="Hours"
              maxDecimals={2}
              maxIntegerDigits={6}
              value={edits[s.id] ?? ""}
              onValueChange={(_, text) => setEdits((e) => ({ ...e, [s.id]: text }))}
            />
          </label>
        ))}
      </div>
    </Modal>
  );
}
