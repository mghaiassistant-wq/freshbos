// Chart of Accounts page: reads accounts/sub-accounts from the API and balances from the ledger.
import { LockedSettingsNote } from "../../components/locked-settings-note";
import React, { Fragment, useMemo, useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  Download,
  Equal,
  Lock,
  Minus,
  Pencil,
  Plus,
  SlidersHorizontal,
  X,
} from "lucide-react";
import {
  apiGet,
  useCreateResource,
  useDeleteResource,
  useResourceList,
  useUpdateResource,
} from "../../lib/api";
import { DialogBox, Modal, ModalBackdrop } from "../../components/form-bits";
import type { GenericRow } from "../../lib/api";
import { FolderSubTabs, StackedCell } from "../../components/kit";
import { EmptyState, Loading, useMenuDismiss } from "../../components/ui";
import { useToast } from "../../components/toast";
import { exportCsv } from "../../lib/csv";
import { money, titleCase } from "../../lib/format";
import { fiscalYearStartOf } from "../../../shared/fiscal-year";
import { fromThousandths, storedMoney, toThousandths } from "../../../shared/money";
import { useBusinessProfile, useToday } from "../../lib/business";
import { DatePicker } from "../../components/date-input";

export type AccountType = "asset" | "liability" | "equity" | "income" | "expense";
const ACCOUNT_TYPES: AccountType[] = ["asset", "liability", "equity", "income", "expense"];

type AccountTab = "All Accounts" | "Asset" | "Liability" | "Equity" | "Income" | "Expense";
const ACCOUNT_TABS: AccountTab[] = [
  "All Accounts",
  "Asset",
  "Liability",
  "Equity",
  "Income",
  "Expense",
];

export type SubAccountApiRow = {
  sourceId: string;
  name: string | null;
  subAccountNumber: string | null;
  parentAccountSourceId: string | null;
  currencyCode: string | null;
  custom?: boolean | null;
  archived?: boolean;
  description?: string | null;
};

export type AccountApiRow = GenericRow & {
  accountName?: string | null;
  name?: string | null;
  accountNumber?: string | null;
  accountType?: string | null;
  custom?: boolean | null;
  archived?: boolean;
  description?: string | null;
  subAccounts?: SubAccountApiRow[];
  /** Posting roles this account is the default for (e.g. "Expenses"). */
  defaultFor?: string[];
  /** Roles this account fits too, though another account is their default. */
  alsoFits?: string[];
};

export function normalizeType(raw: string | null | undefined): AccountType {
  const t = (raw ?? "").trim().toLowerCase();
  if (t.startsWith("asset")) return "asset";
  if (t.startsWith("liabilit")) return "liability";
  if (t.startsWith("equity")) return "equity";
  if (t.startsWith("income") || t.startsWith("revenue") || t.startsWith("sales")) return "income";
  return "expense";
}

export type ParsedAccount = {
  sourceId: string;
  accountName: string;
  accountNumber: string;
  accountType: AccountType;
  /** Added by the business (built-in accounts can't be edited, archived or deleted). */
  custom: boolean;
  archived: boolean;
  description: string;
  subAccounts: ParsedSubAccount[];
  defaultFor: string[];
  alsoFits: string[];
};

export type ParsedSubAccount = {
  sourceId: string;
  name: string;
  number: string;
  archived: boolean;
  description: string;
};

export function parseAccounts(rows: AccountApiRow[] | undefined): ParsedAccount[] {
  return (rows ?? [])
    .map((row) => ({
      sourceId: row.sourceId,
      accountName: row.accountName || row.name || row.title || "Account",
      accountNumber: row.accountNumber || row.sourceNumber || "",
      accountType: normalizeType(row.accountType ?? row.type),
      custom: Boolean(row.custom),
      archived: Boolean(row.archived),
      description: row.description ?? "",
      defaultFor: row.defaultFor ?? [],
      alsoFits: row.alsoFits ?? [],
      subAccounts: (row.subAccounts ?? [])
        .map((s) => ({
          sourceId: s.sourceId,
          name: s.name || "Sub-account",
          number: s.subAccountNumber || "",
          archived: Boolean(row.archived || s.archived),
          description: s.description ?? "",
        }))
        .sort((a, b) => a.number.localeCompare(b.number, undefined, { numeric: true })),
    }))
    .sort((a, b) => a.accountNumber.localeCompare(b.accountNumber, undefined, { numeric: true }));
}

/** The posting role of the account payments and expenses post to (ROLE_LABELS in account-mapping.ts). */
const CASH_ROLE = "Cash (payments, expenses)";

/** "6000-6150" style number of a sub-account. */
export const subAccountNumber = (account: ParsedAccount, sub: ParsedSubAccount) =>
  [account.accountNumber, sub.number].filter(Boolean).join("-");

/**
 * Accounts that an expense category (expense accounts) or a tax (liability accounts) can be mapped
 * to, as select options, each followed by its sub-accounts. The first option, "", is the default
 * account for `role`. Archived accounts aren't offered. Empty when the user can't read the chart
 * of accounts.
 */
export function useAccountMappingOptions(type: "expense" | "liability", role: string) {
  const accounts = useResourceList<AccountApiRow>("journalEntryAccounts");
  return useMemo(() => {
    const parsed = parseAccounts(accounts.data).filter(
      (a) => a.accountType === type && !a.archived,
    );
    if (parsed.length === 0) return [];
    const fallback = parsed.find((a) => a.defaultFor.includes(role));
    return [
      {
        value: "",
        label: fallback
          ? `Default (${fallback.accountNumber} ${fallback.accountName})`
          : `Default (${type === "liability" ? "2200 Sales Taxes Payable" : role === "Cost of goods sold" ? "5000 Cost of Goods Sold" : "6000 Expenses"})`,
      },
      ...parsed.flatMap((a) => [
        { value: a.sourceId, label: `${a.accountNumber} ${a.accountName}`.trim() },
        ...a.subAccounts
          .filter((sub) => !sub.archived)
          .map((sub) => ({
            // Account and sub-account ids are separate sequences: a sub-account mapping is "sub:<id>".
            value: `sub:${sub.sourceId}`,
            label: `\u00a0\u00a0\u00a0${subAccountNumber(a, sub)} ${sub.name} (${a.accountName})`,
          })),
      ]),
    ];
  }, [accounts.data, type, role]);
}

/**
 * Accounts bank accounts and credit cards can post to, as select options: for a bank account the
 * other cash accounts and the sub-accounts of them all, for a card or loan the liability accounts.
 * The first option, "", is the default Cash account. Empty when the user can't read the chart of
 * accounts.
 */
export function useBankAccountOptions() {
  const accounts = useResourceList<AccountApiRow>("journalEntryAccounts");
  return useMemo(() => {
    const parsed = parseAccounts(accounts.data).filter((a) => !a.archived);
    if (parsed.length === 0) return { bank: [], credit: [] };
    const isDefault = (a: ParsedAccount) => a.defaultFor.includes(CASH_ROLE);
    const fallback = parsed.find(isDefault);
    const first = {
      value: "",
      label: fallback ? `${fallback.accountNumber} ${fallback.accountName}`.trim() : "1000 Cash",
    };
    const choices = (list: ParsedAccount[]) =>
      list.flatMap((a) => [
        ...(isDefault(a)
          ? []
          : [{ value: a.sourceId, label: `${a.accountNumber} ${a.accountName}`.trim() }]),
        ...a.subAccounts
          .filter((sub) => !sub.archived)
          .map((sub) => ({
            value: `sub:${sub.sourceId}`,
            label: `${subAccountNumber(a, sub)} ${sub.name} (${a.accountName})`,
          })),
      ]);
    return {
      bank: [
        first,
        ...choices(parsed.filter((a) => isDefault(a) || a.alsoFits.includes(CASH_ROLE))),
      ],
      credit: [first, ...choices(parsed.filter((a) => a.accountType === "liability"))],
    };
  }, [accounts.data]);
}

/** Pull the most useful message out of an apiSend error ("400 Bad Request: {"error":"..."}"). */
export function apiErrorMessage(err: unknown, fallback: string): string {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  const json = msg.indexOf("{");
  if (json >= 0) {
    try {
      const parsed = JSON.parse(msg.slice(json)) as { error?: string; message?: string };
      if (parsed.error || parsed.message) return String(parsed.error ?? parsed.message);
    } catch {
      // fall through
    }
  }
  return msg || fallback;
}

function TypeBadge({ type }: { type: AccountType }) {
  const map: Record<AccountType, { color: string; icon: React.ReactNode }> = {
    asset: { color: "var(--purple)", icon: <Plus size={11} strokeWidth={2.5} /> },
    liability: { color: "var(--amber)", icon: <Minus size={11} strokeWidth={2.5} /> },
    equity: { color: "var(--blue)", icon: <Equal size={11} strokeWidth={2.5} /> },
    income: { color: "var(--green)", icon: <ArrowUp size={11} strokeWidth={2.5} /> },
    expense: { color: "var(--red)", icon: <ArrowDown size={11} strokeWidth={2.5} /> },
  };
  const m = map[type];
  return (
    <span
      title={titleCase(type)}
      style={{
        width: 18,
        height: 18,
        borderRadius: "50%",
        border: `1.5px solid ${m.color}`,
        color: m.color,
        display: "inline-grid",
        placeItems: "center",
        flex: "none",
      }}
    >
      {m.icon}
    </span>
  );
}

type BalanceReport = {
  currency: string;
  availableCurrencies?: string[];
  rows: Array<{ label: string; cells: Array<string | number> }>;
};

export function ChartOfAccountsPage() {
  const toast = useToast();
  const profile = useBusinessProfile();
  const today = useToday();
  const accountsQuery = useResourceList<AccountApiRow>("journalEntryAccounts");
  const createAccount = useCreateResource("journalEntryAccounts");
  const createSubAccount = useCreateResource("journalEntrySubAccounts");

  const navigate = useNavigate();
  const [activeTab, setActiveTab] = useState<AccountTab>("All Accounts");
  const [showArchived, setShowArchived] = useState(false);
  const [editing, setEditing] = useState<EditTarget | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const moreMenuRef = useMenuDismiss(moreOpen, () => setMoreOpen(false));
  const [filtersOpen, setFiltersOpen] = useState(false);
  const filtersMenuRef = useMenuDismiss(filtersOpen, () => setFiltersOpen(false));
  const [currencySel, setCurrencySel] = useState("");
  const [asOfSel, setAsOfSel] = useState("");
  const asOf = asOfSel || today;

  const balancesQuery = useQuery({
    queryKey: ["report", "account-balances", asOf, currencySel],
    queryFn: () => {
      const qs = new URLSearchParams({ start: asOf, end: asOf });
      if (currencySel) qs.set("currency", currencySel);
      return apiGet<BalanceReport>(`/api/reports/account-balances?${qs.toString()}`);
    },
  });
  const currency = balancesQuery.data?.currency || currencySel || profile.currency;
  const currencyOptions = balancesQuery.data?.availableCurrencies?.length
    ? balancesQuery.data.availableCurrencies
    : [currency];

  const balances = useMemo(() => {
    const byAccount = new Map<string, number>();
    const byNumber = new Map<string, number>();
    const bySub = new Map<string, number>();
    for (const r of balancesQuery.data?.rows ?? []) {
      const [accountId, subId, number, , balance] = r.cells;
      const amt = Number(balance) || 0;
      if (subId) bySub.set(String(subId), amt);
      else if (accountId) byAccount.set(String(accountId), amt);
      else if (number) byNumber.set(String(number), amt);
    }
    return { byAccount, byNumber, bySub };
  }, [balancesQuery.data]);

  const allAccounts = useMemo(() => parseAccounts(accountsQuery.data), [accountsQuery.data]);
  const archivedCount =
    allAccounts.filter((a) => a.archived).length +
    allAccounts.reduce(
      (n, a) => n + (a.archived ? 0 : a.subAccounts.filter((s) => s.archived).length),
      0,
    );
  // Archived accounts and sub-accounts are hidden unless asked for, as in FreshBooks.
  const parsedAccounts = useMemo(
    () =>
      showArchived
        ? allAccounts
        : allAccounts
            .filter((a) => !a.archived)
            .map((a) => ({ ...a, subAccounts: a.subAccounts.filter((sub) => !sub.archived) })),
    [allAccounts, showArchived],
  );
  // Clicking an account opens its transactions: the General Ledger for this fiscal year to date.
  const openLedger = (accountSourceId: string) =>
    navigate({
      to: "/reports/$reportId",
      params: { reportId: "general-ledger" },
      search: {
        start: fiscalYearStartOf(asOf, profile.fiscalYearStartMonth, profile.fiscalYearStartDay),
        end: asOf,
        account: accountSourceId,
      },
    });
  const balanceOf = (a: ParsedAccount) =>
    balances.byAccount.get(a.sourceId) ?? balances.byNumber.get(a.accountNumber) ?? 0;

  const filteredAccounts = useMemo(
    () =>
      activeTab === "All Accounts"
        ? parsedAccounts
        : parsedAccounts.filter((a) => a.accountType === activeTab.toLowerCase()),
    [parsedAccounts, activeTab],
  );
  const totalSubAccountCount = filteredAccounts.reduce((s, a) => s + a.subAccounts.length, 0);

  // Roles more than one account fits: postings go to the first one added unless mapped.
  const ambiguousRoles = useMemo(() => {
    const byRole = new Map<string, { chosen?: ParsedAccount; others: ParsedAccount[] }>();
    for (const a of parsedAccounts) {
      for (const role of a.defaultFor) {
        const r = byRole.get(role) ?? { others: [] };
        r.chosen = a;
        byRole.set(role, r);
      }
      for (const role of a.alsoFits) {
        const r = byRole.get(role) ?? { others: [] };
        r.others.push(a);
        byRole.set(role, r);
      }
    }
    return Array.from(byRole.entries())
      .filter(([, r]) => r.chosen && r.others.length > 0)
      .map(([role, r]) => ({ role, chosen: r.chosen!, others: r.others }));
  }, [parsedAccounts]);

  // New account / sub-account modal
  const [showNewModal, setShowNewModal] = useState(false);
  const [newParentId, setNewParentId] = useState("");
  const [newName, setNewName] = useState("");
  const [newNumber, setNewNumber] = useState("");
  const [newType, setNewType] = useState<AccountType>("expense");

  const openNewModal = () => {
    setNewParentId("");
    setNewName("");
    setNewNumber("");
    setNewType("expense");
    setShowNewModal(true);
  };

  const saving = createAccount.isPending || createSubAccount.isPending;

  const handleSaveNewAccount = async () => {
    const name = newName.trim();
    if (!name) {
      toast("Please enter an account name", "error");
      return;
    }
    const parent = parsedAccounts.find((a) => a.sourceId === newParentId);
    try {
      if (parent) {
        await createSubAccount.mutateAsync({
          parentAccountSourceId: parent.sourceId,
          name,
          subAccountNumber: newNumber.trim() || undefined,
        });
        toast(`Added sub-account "${name}" under ${parent.accountName}`, "success");
      } else {
        if (!newNumber.trim()) {
          toast("Please enter an account number", "error");
          return;
        }
        // Numbers are unique (the server checks too): reports label accounts by number.
        const taken = parsedAccounts.find(
          (a) => a.accountNumber.trim().toLowerCase() === newNumber.trim().toLowerCase(),
        );
        if (taken) {
          toast(
            `Account number ${newNumber.trim()} is already used by ${taken.accountName}. Choose a different number.`,
            "error",
          );
          return;
        }
        await createAccount.mutateAsync({
          accountName: name,
          accountNumber: newNumber.trim(),
          accountType: newType,
          currencyCode: currency,
        });
        toast(`Created account "${name}"`, "success");
      }
      await accountsQuery.refetch();
      setShowNewModal(false);
    } catch (err) {
      toast(apiErrorMessage(err, "Could not save the account"), "error");
    }
  };

  const handleExport = () => {
    const flat: Array<Record<string, unknown>> = [];
    for (const a of filteredAccounts) {
      // The account's own balance, without its sub-accounts (listed on their own rows), so the
      // balance column adds up. The total with sub-accounts is in its own column. In thousandths,
      // written in the currency's decimals: a KWD business keeps its fils (#460).
      const subTotal = a.subAccounts.reduce(
        (sum, sub) => sum + toThousandths(balances.bySub.get(sub.sourceId) ?? 0),
        0,
      );
      const total = toThousandths(balanceOf(a));
      flat.push({
        level: "Account",
        accountNumber: a.accountNumber,
        accountName: a.accountName,
        parentAccount: "",
        accountType: titleCase(a.accountType),
        balance: storedMoney(fromThousandths(total - subTotal), currency),
        balanceWithSubAccounts: storedMoney(fromThousandths(total), currency),
        currency,
      });
      for (const s of a.subAccounts) {
        flat.push({
          level: "Sub-Account",
          accountNumber: [a.accountNumber, s.number].filter(Boolean).join("-"),
          accountName: s.name,
          parentAccount: a.accountName,
          accountType: titleCase(a.accountType),
          balance: storedMoney(balances.bySub.get(s.sourceId) ?? 0, currency),
          balanceWithSubAccounts: "",
          currency,
        });
      }
    }
    exportCsv("chart-of-accounts", flat);
    toast("Exported Chart of Accounts to CSV", "success");
  };

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Chart of Accounts</h1>
        </div>
        <div className="actions">
          <div ref={moreMenuRef} className="dropdown" style={{ position: "relative" }}>
            <button
              type="button"
              className="btn"
              style={{ fontWeight: 700 }}
              aria-expanded={moreOpen}
              onClick={() => setMoreOpen((v) => !v)}
            >
              <span>More Actions</span>
              <ChevronDown size={15} />
            </button>
            {moreOpen && (
              <div className="menu" onClick={() => setMoreOpen(false)}>
                <button type="button" onClick={handleExport}>
                  <Download size={15} /> Export Chart of Accounts (CSV)
                </button>
                <Link to="/journal-entries">View Journal Entries</Link>
              </div>
            )}
          </div>
          <button type="button" className="btn primary" onClick={openNewModal}>
            <Plus size={15} /> New Account
          </button>
        </div>
      </div>

      <LockedSettingsNote style={{ marginBottom: 12 }} />

      {ambiguousRoles.length > 0 && (
        <div
          className="card pad"
          role="status"
          style={{ borderColor: "var(--warning-border)", marginBottom: 12 }}
        >
          <strong>More than one account could receive these postings</strong>
          <ul style={{ margin: "6px 0", paddingLeft: 18, fontSize: 13.5 }}>
            {ambiguousRoles.map(({ role, chosen, others }) => (
              <li key={role}>
                {role}: posted to{" "}
                <strong>
                  {chosen.accountNumber} {chosen.accountName}
                </strong>{" "}
                (the first one added), not{" "}
                {others.map((o) => `${o.accountNumber} ${o.accountName}`).join(", ")}.
              </li>
            ))}
          </ul>
          <span className="muted" style={{ fontSize: 13 }}>
            To post to a specific account, choose one for each expense category (Expenses → Manage
            Categories) and each tax (Settings → Tax and Financial Information).
          </span>
        </div>
      )}

      <FolderSubTabs<AccountTab> tabs={ACCOUNT_TABS} value={activeTab} onChange={setActiveTab} />

      <div className="ui-table-titlebar" style={{ marginTop: 6 }}>
        <div className="ui-table-title-left">
          <h2>{activeTab}</h2>
          <span className="muted" style={{ fontSize: 13 }}>
            ({filteredAccounts.length} accounts · {totalSubAccountCount} sub-accounts · balances as
            of {asOf} in {currency})
          </span>
          {archivedCount > 0 && (
            <label className="muted" style={{ fontSize: 13, display: "flex", gap: 6 }}>
              <input
                type="checkbox"
                checked={showArchived}
                onChange={(e) => setShowArchived(e.target.checked)}
              />
              Show archived ({archivedCount})
            </label>
          )}
        </div>

        <div ref={filtersMenuRef} style={{ position: "relative" }}>
          <button
            type="button"
            className="btn sm"
            style={{
              borderRadius: 999,
              height: 34,
              padding: "0 16px",
              borderColor: "var(--border-strong)",
              fontWeight: 500,
            }}
            aria-expanded={filtersOpen}
            onClick={() => setFiltersOpen((v) => !v)}
          >
            <SlidersHorizontal size={14} />
            <span>Filters</span>
          </button>

          {filtersOpen && (
            <div
              className="menu"
              style={{ right: 0, top: "calc(100% + 6px)", width: 260, padding: 14 }}
            >
              <div className="field" style={{ marginBottom: 10 }}>
                <label>Currency</label>
                <select
                  className="select"
                  value={currency}
                  onChange={(e) => setCurrencySel(e.target.value)}
                >
                  {currencyOptions.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field" style={{ marginBottom: 12 }}>
                <label>Balances as of</label>
                <DatePicker
                  aria-label="Balances as of"
                  value={asOf}
                  onChange={(v) => setAsOfSel(v)}
                />
              </div>
              <button
                type="button"
                className="btn primary sm"
                style={{ width: "100%", justifyContent: "center" }}
                onClick={() => setFiltersOpen(false)}
              >
                Done
              </button>
            </div>
          )}
        </div>
      </div>

      {accountsQuery.isLoading ? (
        <Loading />
      ) : accountsQuery.isError ? (
        <EmptyState
          message={`Could not load accounts: ${apiErrorMessage(accountsQuery.error, "please try again.")}`}
        />
      ) : filteredAccounts.length === 0 ? (
        <div className="card pad" style={{ textAlign: "center" }}>
          <p style={{ marginTop: 0 }}>No accounts in this category yet.</p>
          <button type="button" className="btn primary" onClick={openNewModal}>
            <Plus size={15} /> New Account
          </button>
        </div>
      ) : (
        <div className="table-wrap">
          <table className="tbl">
            <thead>
              <tr>
                <th style={{ width: "42%" }}>Account / Parent Account</th>
                <th style={{ width: "16%" }}>Account Number</th>
                <th style={{ width: "18%" }}>Account Type</th>
                <th className="num" style={{ width: "18%" }}>
                  Balance
                </th>
                <th style={{ width: "6%" }}>
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {filteredAccounts.map((acc) => (
                <Fragment key={acc.sourceId}>
                  <tr
                    style={{
                      background: "var(--surface)",
                      cursor: "pointer",
                      opacity: acc.archived ? 0.6 : 1,
                    }}
                    title={`View ${acc.accountName} transactions`}
                    onClick={() => openLedger(acc.sourceId)}
                  >
                    <td>
                      <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                        <TypeBadge type={acc.accountType} />
                        <span style={{ fontWeight: 600, color: "var(--ui-navy)", fontSize: 14 }}>
                          {acc.accountName}
                        </span>
                        {acc.archived && <span className="badge">Archived</span>}
                      </div>
                    </td>
                    <td style={{ fontWeight: 500, color: "var(--ui-navy)" }}>
                      {acc.accountNumber}
                    </td>
                    <td>{titleCase(acc.accountType)}</td>
                    <td className="num">
                      <span style={{ fontWeight: 500, color: "var(--ui-navy)", fontSize: 14 }}>
                        {money(balanceOf(acc), currency)}
                      </span>
                    </td>
                    <td style={{ textAlign: "right" }}>
                      {acc.custom ? (
                        <button
                          type="button"
                          className="icon-btn"
                          aria-label={`Edit ${acc.accountName}`}
                          title="Edit account"
                          onClick={(e) => {
                            e.stopPropagation();
                            setEditing({ kind: "account", account: acc });
                          }}
                        >
                          <Pencil size={14} />
                        </button>
                      ) : (
                        <span
                          className="faint"
                          title="Built-in account: automatic postings rely on it, so it can't be edited. Add a sub-account under it instead."
                        >
                          <Lock size={13} aria-label="Built-in account" />
                        </span>
                      )}
                    </td>
                  </tr>
                  {acc.subAccounts.map((sub) => (
                    <tr
                      key={sub.sourceId}
                      style={{
                        background: "var(--app-bg)",
                        cursor: "pointer",
                        opacity: sub.archived ? 0.6 : 1,
                      }}
                      title={`View ${sub.name} transactions`}
                      onClick={() => openLedger(`sub:${sub.sourceId}`)}
                    >
                      <td style={{ paddingLeft: 40 }}>
                        <StackedCell
                          primary={sub.archived ? `${sub.name} (archived)` : sub.name}
                          secondary={acc.accountName}
                        />
                      </td>
                      <td style={{ color: "var(--text-muted)", fontSize: 13.5 }}>
                        {[acc.accountNumber, sub.number].filter(Boolean).join(" - ")}
                      </td>
                      <td>{titleCase(acc.accountType)}</td>
                      <td className="num" style={{ color: "var(--text-muted)", fontSize: 13.5 }}>
                        {money(balances.bySub.get(sub.sourceId) ?? 0, currency)}
                      </td>
                      <td style={{ textAlign: "right" }}>
                        <button
                          type="button"
                          className="icon-btn"
                          aria-label={`Edit ${sub.name}`}
                          title="Edit sub-account"
                          onClick={(e) => {
                            e.stopPropagation();
                            setEditing({ kind: "sub", account: acc, sub });
                          }}
                        >
                          <Pencil size={14} />
                        </button>
                      </td>
                    </tr>
                  ))}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {editing && (
        <EditAccountModal
          target={editing}
          onClose={() => setEditing(null)}
          onSaved={async () => {
            setEditing(null);
            await accountsQuery.refetch();
          }}
        />
      )}

      {showNewModal && (
        <ModalBackdrop
          style={{
            position: "fixed",
            inset: 0,
            background: "var(--scrim)",
            display: "grid",
            placeItems: "center",
            zIndex: 100,
          }}
          onClose={() => setShowNewModal(false)}
        >
          <DialogBox
            className="card pad"
            onClose={() => setShowNewModal(false)}
            style={{ width: 480, maxWidth: "calc(100vw - 32px)" }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                marginBottom: 16,
              }}
            >
              <h3 style={{ margin: 0, fontSize: 18 }}>New Account / Sub-Account</h3>
              <button type="button" className="icon-btn" onClick={() => setShowNewModal(false)}>
                <X size={16} />
              </button>
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
              <div className="field" style={{ gridColumn: "1 / -1" }}>
                <label>Parent Account</label>
                <select
                  className="select"
                  value={newParentId}
                  onChange={(e) => setNewParentId(e.target.value)}
                >
                  <option value="">None (create a top-level account)</option>
                  {parsedAccounts.map((a) => (
                    <option key={a.sourceId} value={a.sourceId}>
                      {a.accountNumber} — {a.accountName} ({titleCase(a.accountType)})
                    </option>
                  ))}
                </select>
              </div>

              <div className="field" style={{ gridColumn: "1 / -1" }}>
                <label>{newParentId ? "Sub-Account Name" : "Account Name"}</label>
                <input
                  className="input"
                  placeholder="e.g. Checking Account or Software Subscriptions"
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                />
              </div>

              <div className="field">
                <label>{newParentId ? "Sub-Account Number (optional)" : "Account Number"}</label>
                <input
                  className="input"
                  placeholder={newParentId ? "e.g. 2" : "e.g. 6100"}
                  value={newNumber}
                  onChange={(e) => setNewNumber(e.target.value)}
                />
              </div>

              {!newParentId && (
                <div className="field">
                  <label>Account Type</label>
                  <select
                    className="select"
                    value={newType}
                    onChange={(e) => setNewType(e.target.value as AccountType)}
                  >
                    {ACCOUNT_TYPES.map((t) => (
                      <option key={t} value={t}>
                        {titleCase(t)}
                      </option>
                    ))}
                  </select>
                </div>
              )}
            </div>

            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 18 }}>
              <button type="button" className="btn" onClick={() => setShowNewModal(false)}>
                Cancel
              </button>
              <button
                type="button"
                className="btn primary"
                onClick={handleSaveNewAccount}
                disabled={saving}
              >
                {saving ? "Saving…" : "Save Account"}
              </button>
            </div>
          </DialogBox>
        </ModalBackdrop>
      )}
    </>
  );
}

/** The first day of the fiscal year holding `date` (YYYY-MM-DD). */

type EditTarget =
  | { kind: "account"; account: ParsedAccount }
  | { kind: "sub"; account: ParsedAccount; sub: ParsedSubAccount };

/**
 * Edit an account the business added, or any sub-account: name, number, description and (for an
 * account nothing posts to yet) type. Archive hides it from lists and pickers but keeps its
 * transactions; Delete is for one with no transactions. The server refuses what would move postings.
 */
function EditAccountModal({
  target,
  onClose,
  onSaved,
}: {
  target: EditTarget;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const toast = useToast();
  const isSub = target.kind === "sub";
  const resource = isSub ? "journalEntrySubAccounts" : "journalEntryAccounts";
  const update = useUpdateResource(resource);
  const remove = useDeleteResource(resource);
  const current = isSub ? target.sub : target.account;
  const sourceId = current.sourceId;
  const [name, setName] = useState(isSub ? target.sub.name : target.account.accountName);
  const [number, setNumber] = useState(isSub ? target.sub.number : target.account.accountNumber);
  const [type, setType] = useState<AccountType>(target.account.accountType);
  const [description, setDescription] = useState(current.description);
  const busy = update.isPending || remove.isPending;
  const label = isSub ? "sub-account" : "account";
  const parentArchived = isSub && target.account.archived;

  const send = async (body: Record<string, unknown>, done: string) => {
    try {
      await update.mutateAsync({ sourceId, body });
      toast(done, "success");
      await onSaved();
    } catch (err) {
      toast(apiErrorMessage(err, `Could not save the ${label}`), "error");
    }
  };

  const save = () => {
    if (!name.trim()) return toast(`Enter a ${label} name`, "error");
    if (!isSub && !number.trim()) return toast("Enter an account number", "error");
    return send(
      isSub
        ? { name: name.trim(), subAccountNumber: number.trim(), description }
        : {
            accountName: name.trim(),
            accountNumber: number.trim(),
            accountType: type,
            description,
          },
      `Saved "${name.trim()}"`,
    );
  };

  const del = async () => {
    if (!window.confirm(`Delete the ${label} "${name}"? This can't be undone.`)) return;
    try {
      await remove.mutateAsync(sourceId);
      toast(`Deleted "${name}"`, "success");
      await onSaved();
    } catch (err) {
      toast(apiErrorMessage(err, `Could not delete the ${label}`), "error");
    }
  };

  return (
    <Modal
      title={isSub ? "Edit Sub-Account" : "Edit Account"}
      onClose={onClose}
      footer={
        <div style={{ display: "flex", width: "100%", gap: 8 }}>
          <button type="button" className="btn danger" disabled={busy} onClick={del}>
            Delete
          </button>
          {!parentArchived && (
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={() =>
                send(
                  { archived: !current.archived },
                  current.archived ? `Unarchived "${name}"` : `Archived "${name}"`,
                )
              }
            >
              {current.archived ? "Unarchive" : "Archive"}
            </button>
          )}
          <span style={{ flex: 1 }} />
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn primary" disabled={busy} onClick={save}>
            {update.isPending ? "Saving…" : "Save"}
          </button>
        </div>
      }
    >
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
        {isSub && (
          <p className="muted" style={{ gridColumn: "1 / -1", margin: 0, fontSize: 13 }}>
            Under {target.account.accountNumber} {target.account.accountName}
          </p>
        )}
        <div className="field" style={{ gridColumn: "1 / -1" }}>
          <label htmlFor="coa-edit-name">{isSub ? "Sub-Account Name" : "Account Name"}</label>
          <input
            id="coa-edit-name"
            className="input"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </div>
        <div className="field">
          <label htmlFor="coa-edit-number">
            {isSub ? "Sub-Account Number (optional)" : "Account Number"}
          </label>
          <input
            id="coa-edit-number"
            className="input"
            value={number}
            onChange={(e) => setNumber(e.target.value)}
          />
        </div>
        {!isSub && (
          <div className="field">
            <label htmlFor="coa-edit-type">Account Type</label>
            <select
              id="coa-edit-type"
              className="select"
              value={type}
              onChange={(e) => setType(e.target.value as AccountType)}
            >
              {ACCOUNT_TYPES.map((t) => (
                <option key={t} value={t}>
                  {titleCase(t)}
                </option>
              ))}
            </select>
          </div>
        )}
        <div className="field" style={{ gridColumn: "1 / -1" }}>
          <label htmlFor="coa-edit-description">Description (optional)</label>
          <textarea
            id="coa-edit-description"
            className="input"
            rows={2}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        </div>
        <p className="muted" style={{ gridColumn: "1 / -1", margin: 0, fontSize: 12.5 }}>
          Archive hides the {label} from lists and pickers and keeps its transactions. Only a{" "}
          {label} with no transactions can be deleted.
          {parentArchived ? " Unarchive its parent account to unarchive it." : ""}
        </p>
      </div>
    </Modal>
  );
}
