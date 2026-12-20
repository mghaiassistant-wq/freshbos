// Bank Connections page (/banking): data-driven list of bank accounts, statement import and bank feeds.
import { storedMoney } from "../../../shared/money";
import { useMemo, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ChevronDown,
  ChevronRight,
  Landmark,
  Link2,
  ListChecks,
  Plus,
  RefreshCw,
  Scale,
  Search,
  Trash2,
  Unplug,
  Upload,
} from "lucide-react";
import {
  apiGet,
  apiSend,
  useCreateResource,
  useResourceList,
  useUpdateResource,
} from "../../lib/api";
import type { GenericRow } from "../../lib/api";
import { useCanRequest } from "../../lib/can";
import { PageHeader, StatusBadge, onTabListKeyDown } from "../../components/ui";
import { Field, Modal, TextField } from "../../components/form-bits";
import { Select, Toggle } from "../../components/inputs";
import type { Option } from "../../components/inputs";
import { PLAID_SANDBOX_BANKS } from "./plaid-sandbox";
import { useToast } from "../../components/toast";
import { formatDate, money } from "../../lib/format";
import { useDebouncedValue } from "../../lib/use-debounced-value";
import { useBusinessProfile } from "../../lib/business";
import { readFileText } from "../../lib/csv";
import { useSession } from "../../lib/session";
import { APP_NAME } from "../../../shared/app-info";
import { currencyOptions } from "../settings/options";
import { loginEffect } from "./bank-login-effect";
import { BankExpenseDialog } from "./BankExpenseDialog";
import { useDuplicateExpenseCheck } from "../../components/duplicate-expense-check";
import { hasCategorySuggestion } from "./bank-expense";
import { ImportFromField } from "./ImportFromField";
import { isBeforeImportFrom } from "../../../shared/bank-import-from";
import { assertNoRefusedAmount } from "../../lib/refused-amount";

type Row = GenericRow & Record<string, unknown>;

/** A likely transfer between two of your accounts (src/server/banking/transfers.ts). */
type TransferSuggestion = {
  transactionSourceId: string;
  counterpartSourceId: string;
  counterpartAccount: string;
  direction: "to" | "from";
  counterpartDate: string | null;
};

export type BankConnection = {
  sourceId: string;
  institutionName: string;
  accountName: string;
  accountMask: string;
  accountType: string;
  currencyCode: string;
  balance: number | null;
  status: string;
  provider: string;
  lastSyncedAt: string | null;
  /** Why a feed needs reconnecting (bank-refresh.ts), when it does. */
  connectionError: string | null;
  /** "Start importing from" (#286): nothing dated before it is imported. */
  importFrom: string | null;
  /** A Plaid webhook said the bank's consent ends soon (plaid-webhook.ts): still syncing. */
  connectionWarning: string | null;
  /** The Plaid login this account is on. */
  itemId: string | null;
  /** Plaid's NEW_ACCOUNTS_AVAILABLE (#340): the bank has accounts the login doesn't share yet. */
  newAccountsAvailable: boolean;
  /** Unticked in Plaid Link's account selection (#351): Plaid no longer shares it. */
  removedAtBank: boolean;
};

type BankTx = {
  sourceId: string;
  connectionSourceId: string;
  date: string;
  description: string;
  merchant: string;
  /** Positive = money out (charge), negative = money in (credit/deposit). */
  amount: number;
  currencyCode: string;
  categoryName: string;
  matchedExpenseSourceId: string | null;
  status: string;
  /** How a line matched to something other than an expense is accounted for ("Transfer to Savings"). */
  matchLabel: string | null;
  /** Why it wasn't made into an expense automatically (a transfer, a card payment...), if so. */
  reviewReason: string | null;
  /** An expense entered by hand that looks like this charge (#301): match it instead. */
  suggestedExpense: {
    sourceId: string;
    vendor: string | null;
    date: string | null;
    amount: string;
    reasons: string[];
  } | null;
};

const str = (v: unknown) => (v === null || v === undefined ? "" : String(v));
const num = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** POST JSON and surface the server's `error` message on failure. */
async function postJson<T = Record<string, unknown>>(path: string, body: unknown): Promise<T> {
  // Nothing is sent while a number field in the same form refuses its text (#717).
  assertNoRefusedAmount();
  const res = await fetch(path, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let data: Record<string, unknown> = {};
  try {
    data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    data = {};
  }
  if (!res.ok || data.ok === false) {
    throw new Error(typeof data.error === "string" ? data.error : `Request failed (${res.status})`);
  }
  return data as T;
}

function toConnection(row: Row): BankConnection {
  const raw = (row.rawJson ?? {}) as Record<string, unknown>;
  const balanceRaw = row.balance ?? raw.balance;
  return {
    sourceId: str(row.sourceId),
    institutionName: str(row.institutionName ?? raw.institution_name) || "Bank account",
    accountName: str(row.accountName ?? raw.account_name),
    accountMask: str(row.accountMask ?? raw.account_mask),
    accountType: str(row.accountType ?? raw.account_type),
    currencyCode: str(row.currencyCode ?? raw.currency_code),
    balance:
      balanceRaw === null || balanceRaw === undefined || balanceRaw === "" ? null : num(balanceRaw),
    status: str(row.status ?? raw.status) || "unknown",
    provider: str(raw.provider) || "manual",
    lastSyncedAt: str(row.lastSyncedAt ?? raw.last_synced_at) || null,
    connectionError:
      raw.connection_error && typeof raw.connection_error === "object"
        ? str((raw.connection_error as Record<string, unknown>).message) || null
        : null,
    importFrom: str(raw.importFrom) || null,
    connectionWarning:
      raw.connection_warning && typeof raw.connection_warning === "object"
        ? str((raw.connection_warning as Record<string, unknown>).message) || null
        : null,
    itemId: str(raw.itemId) || null,
    newAccountsAvailable: Boolean(raw.newAccountsAvailable),
    removedAtBank: Boolean(raw.removedAtBank),
  };
}

function toTx(row: Row): BankTx {
  const raw = (row.rawJson ?? {}) as Record<string, unknown>;
  return {
    sourceId: str(row.sourceId),
    connectionSourceId: str(row.bankConnectionSourceId ?? raw.bank_connection_source_id),
    date: str(row.date ?? raw.date),
    description: str(row.description ?? raw.description),
    merchant: str(row.merchant ?? raw.merchant) || str(row.description ?? raw.description),
    amount: num(row.amount ?? raw.amount),
    currencyCode: str(row.currencyCode ?? raw.currency_code),
    categoryName: str(raw.predictedCategoryName ?? raw.categoryName ?? raw.category_name),
    matchedExpenseSourceId:
      str(row.matchedExpenseSourceId ?? raw.matched_expense_source_id) || null,
    status: str(row.status ?? raw.status),
    matchLabel: str(row.matchLabel) || null,
    reviewReason: str(raw.reviewReason) || null,
    suggestedExpense:
      raw.suggestedExpenseSourceId &&
      raw.suggestedExpense &&
      typeof raw.suggestedExpense === "object"
        ? {
            sourceId: str(raw.suggestedExpenseSourceId),
            vendor: str((raw.suggestedExpense as Record<string, unknown>).vendor) || null,
            date: str((raw.suggestedExpense as Record<string, unknown>).date) || null,
            amount: str((raw.suggestedExpense as Record<string, unknown>).amount),
            reasons: Array.isArray((raw.suggestedExpense as Record<string, unknown>).reasons)
              ? ((raw.suggestedExpense as Record<string, unknown>).reasons as unknown[]).map(str)
              : [],
          }
        : null,
  };
}

const ACCOUNT_TYPES: Option[] = [
  { value: "checking", label: "Chequing / Checking" },
  { value: "savings", label: "Savings" },
  { value: "credit_card", label: "Credit Card" },
  { value: "other", label: "Other" },
];

const isFeed = (c: BankConnection) => c.provider === "plaid" || c.provider === "simplefin";
const canSync = (c: BankConnection) => isFeed(c) && c.status !== "unlinked";
/** Unticked in Plaid Link (#351): it can't sync until it's added back or disconnected. */
const isRemovedAtBank = (c: BankConnection) =>
  c.provider === "plaid" && c.removedAtBank && c.status !== "unlinked";
/**
 * A feed the bank stopped (sign in again), the user disconnected, or whose consent ends soon (a Plaid
 * webhook): Reconnect brings it back or renews it.
 */
const needsReconnect = (c: BankConnection) =>
  isFeed(c) &&
  (c.status === "disconnected" ||
    c.status === "unlinked" ||
    (c.provider === "plaid" && Boolean(c.connectionWarning)));

/**
 * Live bank feeds (SimpleFIN, Plaid, syncing) are limited to owners and admins on the server
 * (role level 80, ROLE_DEFINITIONS.admin). Other roles can still add manual accounts and import statements.
 */
const ADMIN_ROLE_LEVEL = 80;
function useCanManageBankFeeds(): boolean {
  const { state } = useSession();
  return (state?.permissions.level ?? 0) >= ADMIN_ROLE_LEVEL;
}

const statusLabel = (status: string) => {
  const s = status.toLowerCase();
  if (s === "manual") return "Manual";
  if (s === "connected" || s === "active") return "Connected";
  if (s === "error" || s === "failed") return "Error";
  // A feed whose bank login needs the owner (bank-refresh.ts marks it); "unlinked" is one the user
  // disconnected on purpose.
  if (s === "disconnected") return "Reconnect needed";
  if (s === "unlinked") return "Disconnected";
  return status.charAt(0).toUpperCase() + status.slice(1);
};

// ============================================================================
// Page
// ============================================================================

export function BankingPage() {
  const toast = useToast();
  const qc = useQueryClient();
  // Each account's transaction count; a card reads its own transactions a page at a time (#492).
  const bankTxQuery = useQuery({
    queryKey: ["resources", "bankTransactions", "counts"],
    queryFn: () =>
      apiGet<{ data: { counts: Record<string, number> } }>("/api/banking/transactions/list").then(
        (r) => r.data.counts,
      ),
  });
  const bankConnQuery = useResourceList<Row>("bankConnections");
  const createBankConn = useCreateResource("bankConnections");

  const [syncingId, setSyncingId] = useState<string | null>(null);
  const [importFor, setImportFor] = useState<string | null | undefined>(undefined);
  const [connectTab, setConnectTab] = useState<"manual" | "simplefin" | "plaid" | null>(null);
  const setShowConnectModal = (show: boolean) => setConnectTab(show ? "manual" : null);
  const [chooseAccountsFor, setChooseAccountsFor] = useState<string | null>(null);
  /** Accounts just shared in Plaid Link (#340), ticked in Choose accounts. */
  const [choosePicked, setChoosePicked] = useState<string[]>([]);
  const [addingAccountsFor, setAddingAccountsFor] = useState<string | null>(null);
  /** Add accounts asks first to keep the imported accounts ticked in Plaid (#351). */
  const [addAccountsAsk, setAddAccountsAsk] = useState<BankConnection | null>(null);
  const canManageFeeds = useCanManageBankFeeds();
  const [reconnectingId, setReconnectingId] = useState<string | null>(null);
  /** A Plaid feed whose Reconnect asks how far back to import first. */
  const [reconnectAsk, setReconnectAsk] = useState<BankConnection | null>(null);
  const [disconnecting, setDisconnecting] = useState<BankConnection | null>(null);
  const [removing, setRemoving] = useState<BankConnection | null>(null);
  const [changingType, setChangingType] = useState<BankConnection | null>(null);

  const connections = useMemo(
    () => (bankConnQuery.data ?? []).map(toConnection),
    [bankConnQuery.data],
  );
  // "Transfer to …": the other side of a transfer between your own accounts (#287).
  const transferQuery = useQuery({
    queryKey: ["banking", "transfer-suggestions"],
    queryFn: () => apiGet<{ data?: TransferSuggestion[] }>("/api/banking/transfer-suggestions"),
    enabled: connections.length > 1,
  });
  const transferByTx = useMemo(() => {
    const map = new Map<string, TransferSuggestion>();
    for (const s of transferQuery.data?.data ?? []) map.set(s.transactionSourceId, s);
    return map;
  }, [transferQuery.data]);
  const invalidateBankingQueries = async () => {
    await Promise.all([
      qc.invalidateQueries({ queryKey: ["resources", "bankConnections"] }),
      qc.invalidateQueries({ queryKey: ["resources", "bankTransactions"] }),
      qc.invalidateQueries({ queryKey: ["banking", "transfer-suggestions"] }),
      qc.invalidateQueries({ queryKey: ["reconciliations"] }),
      qc.invalidateQueries({ queryKey: ["reconciliation"] }),
      qc.invalidateQueries({ queryKey: ["expenses"] }),
      qc.invalidateQueries({ queryKey: ["dashboard"] }),
    ]);
  };

  const handleSync = async (conn: BankConnection) => {
    setSyncingId(conn.sourceId);
    try {
      const raw = await postJson<Record<string, unknown>>(
        `/api/banking/connections/${encodeURIComponent(conn.sourceId)}/sync`,
        {},
      );
      const res = ((raw.data as Record<string, unknown> | undefined) ?? raw) as Record<
        string,
        unknown
      >;
      const newTransactions = num(res.newTransactions ?? res.imported ?? res.newCount ?? 0);
      // One sync brings every account on the same bank login.
      const allAccounts = num(res.newTransactionsAllAccounts ?? newTransactions);
      await invalidateBankingQueries();
      toast(
        `Synced ${conn.institutionName}: ${newTransactions} new transaction(s)` +
          (allAccounts > newTransactions
            ? `, ${allAccounts} across all accounts on this login`
            : ""),
        "success",
      );
    } catch (err) {
      toast(`Sync failed: ${errMsg(err)}`, "error");
    } finally {
      setSyncingId(null);
    }
  };

  /**
   * Reconnect a feed. Plaid: sign in again in Link, in update mode while the login still has an
   * access token (this account's, or another account's on the same login); once the login was revoked
   * it's a new login, which the server matches to the existing accounts. SimpleFIN: a new token.
   */
  const handleReconnect = (conn: BankConnection) => {
    if (conn.provider === "simplefin") {
      setConnectTab("simplefin");
      return;
    }
    setReconnectAsk(conn);
  };

  const runReconnect = async (conn: BankConnection, importFrom: string | null) => {
    setReconnectAsk(null);
    setReconnectingId(conn.sourceId);
    try {
      const { updateMode, result } = await runPlaidLink(conn.sourceId, importFrom);
      if (!result) return;
      if (updateMode) {
        await postJson(`/api/banking/connections/${encodeURIComponent(conn.sourceId)}/sync`, {
          reconnect: true,
          importFrom,
        });
      } else {
        await exchangePlaidToken(result.publicToken, result.metadata, importFrom);
      }
      await invalidateBankingQueries();
      toast(`Reconnected ${conn.institutionName}`, "success");
    } catch (err) {
      toast(`Couldn't reconnect: ${errMsg(err)}`, "error");
    } finally {
      setReconnectingId(null);
    }
  };

  /**
   * "New accounts available" (#340): one notice per Plaid login. Add accounts opens Plaid Link in
   * update mode with account selection, so the user shares the new accounts with Freshbos, then
   * fetches the login's accounts again and opens Choose accounts with the shared ones ticked.
   */
  const newAccountLogins = useMemo(() => {
    const seen = new Set<string>();
    return connections.filter((c) => {
      if (c.provider !== "plaid" || !c.newAccountsAvailable || !canSync(c) || !c.itemId)
        return false;
      if (seen.has(c.itemId)) return false;
      seen.add(c.itemId);
      return true;
    });
  }, [connections]);
  const newAccountsPath = (conn: BankConnection) =>
    `/api/banking/connections/${encodeURIComponent(conn.sourceId)}/new-accounts`;
  const addNewAccounts = async (conn: BankConnection) => {
    setAddAccountsAsk(null);
    setAddingAccountsFor(conn.sourceId);
    try {
      const { result } = await runPlaidLink(conn.sourceId, null, { accountSelection: true });
      if (!result) return;
      const res = await postJson<{ removedAtBank?: Array<{ accountName?: string }> }>(
        newAccountsPath(conn),
        {},
      );
      await invalidateBankingQueries();
      // An imported account unticked in Link (#351) is marked on its card with Add it back.
      const removed = res.removedAtBank ?? [];
      if (removed.length > 0)
        toast(
          `${removed.map((a) => a.accountName || "An account").join(", ")} ${removed.length === 1 ? "was" : "were"} unticked in Plaid and no longer ${removed.length === 1 ? "syncs" : "sync"}. Add ${removed.length === 1 ? "it" : "them"} back, or disconnect to keep the history.`,
          "error",
        );
      setChoosePicked((result.metadata.accounts ?? []).map((a) => str(a.id)).filter(Boolean));
      setChooseAccountsFor(conn.sourceId);
    } catch (err) {
      toast(`Couldn't add accounts: ${errMsg(err)}`, "error");
    } finally {
      setAddingAccountsFor(null);
    }
  };
  const dismissNewAccounts = async (conn: BankConnection) => {
    try {
      await postJson(newAccountsPath(conn), { dismiss: true });
      await invalidateBankingQueries();
    } catch (err) {
      toast(errMsg(err), "error");
    }
  };

  const loading = bankConnQuery.isLoading || bankTxQuery.isLoading;
  const loadError = bankConnQuery.isError || bankTxQuery.isError;

  return (
    <>
      <PageHeader
        title="Bank Connections"
        description={`Bring bank and card transactions into ${APP_NAME} by importing statements or connecting a bank feed.`}
        actions={
          <>
            <Link to="/banking/reconcile" className="btn">
              <Scale size={15} /> Reconcile
            </Link>
            <button type="button" className="btn" onClick={() => setImportFor(null)}>
              <Upload size={15} /> Import Statement
            </button>
            <button type="button" className="btn primary" onClick={() => setShowConnectModal(true)}>
              <Plus size={15} /> Add Bank Account
            </button>
          </>
        }
      />

      {loadError ? (
        <div className="card pad" style={{ marginBottom: 16, color: "var(--danger-text)" }}>
          Couldn't load bank connections.{" "}
          <button
            type="button"
            className="btn sm"
            onClick={() => {
              bankConnQuery.refetch();
              bankTxQuery.refetch();
            }}
          >
            Retry
          </button>
        </div>
      ) : null}

      {canManageFeeds
        ? newAccountLogins.map((conn) => (
            <div
              key={`new-accounts-${conn.itemId}`}
              className="card pad"
              role="status"
              style={{
                marginBottom: 16,
                display: "flex",
                alignItems: "center",
                gap: 12,
                flexWrap: "wrap",
              }}
            >
              <ListChecks size={18} />
              <div style={{ flex: 1, minWidth: 220, fontSize: 13.5 }}>
                <strong>New accounts available at {conn.institutionName}</strong>
                <div className="muted" style={{ fontSize: 12.5 }}>
                  The bank has accounts this connection doesn't share yet. Add them to import their
                  transactions.
                </div>
              </div>
              <button
                type="button"
                className="btn sm primary"
                disabled={addingAccountsFor === conn.sourceId}
                onClick={() => setAddAccountsAsk(conn)}
              >
                {addingAccountsFor === conn.sourceId ? "Opening Plaid…" : "Add accounts"}
              </button>
              <button
                type="button"
                className="btn sm"
                onClick={() => void dismissNewAccounts(conn)}
              >
                Dismiss
              </button>
            </div>
          ))
        : null}

      {loading ? (
        <div className="card pad muted">Loading bank accounts…</div>
      ) : connections.length === 0 && !loadError ? (
        <section className="card pad" style={{ textAlign: "center", padding: "40px 24px" }}>
          <Landmark size={36} color="var(--text-faint)" />
          <h2 style={{ margin: "12px 0 6px", fontSize: 18, color: "var(--ui-navy)" }}>
            No bank accounts connected
          </h2>
          <p className="muted" style={{ margin: "0 auto 16px", maxWidth: 480, fontSize: 13.5 }}>
            Add a manual account and import an OFX, QFX or CSV statement, or connect a bank feed
            through SimpleFIN or Plaid.
          </p>
          <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "center", gap: 8 }}>
            <button type="button" className="btn" onClick={() => setImportFor(null)}>
              <Upload size={15} /> Import a statement
            </button>
            <button type="button" className="btn primary" onClick={() => setShowConnectModal(true)}>
              <Plus size={15} /> Add bank account
            </button>
          </div>
        </section>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          {connections.map((conn) => (
            <ConnectionCard
              key={conn.sourceId}
              conn={conn}
              transactionCount={bankTxQuery.data?.[conn.sourceId] ?? 0}
              transfers={transferByTx}
              syncing={syncingId === conn.sourceId}
              onSync={() => handleSync(conn)}
              onImport={() => setImportFor(conn.sourceId)}
              onDisconnect={() => setDisconnecting(conn)}
              reconnecting={reconnectingId === conn.sourceId}
              onReconnect={() => handleReconnect(conn)}
              onChooseAccounts={() => setChooseAccountsFor(conn.sourceId)}
              addingBack={addingAccountsFor === conn.sourceId}
              onAddBack={() => setAddAccountsAsk(conn)}
              onChangeType={() => setChangingType(conn)}
              onRemove={() => setRemoving(conn)}
              onChanged={invalidateBankingQueries}
            />
          ))}
        </div>
      )}

      {importFor !== undefined && (
        <ImportBankStatementModal
          connections={connections}
          initialConnectionId={importFor}
          onClose={() => setImportFor(undefined)}
          createBankConn={(body) => createBankConn.mutateAsync(body)}
          onImported={async (message, kind) => {
            await invalidateBankingQueries();
            toast(message, kind);
            setImportFor(undefined);
          }}
        />
      )}

      {disconnecting && (
        <DisconnectConnectionModal
          conn={disconnecting}
          onClose={() => setDisconnecting(null)}
          onDone={async (message) => {
            await invalidateBankingQueries();
            toast(message, "success");
            setDisconnecting(null);
          }}
        />
      )}

      {changingType && (
        <AccountTypeModal
          conn={changingType}
          onClose={() => setChangingType(null)}
          onDone={async (message) => {
            await invalidateBankingQueries();
            toast(message, "success");
            setChangingType(null);
          }}
        />
      )}

      {removing && (
        <RemoveConnectionModal
          conn={removing}
          onClose={() => setRemoving(null)}
          onDone={async (message) => {
            await invalidateBankingQueries();
            toast(message, "success");
            setRemoving(null);
          }}
        />
      )}

      {connectTab && (
        <ConnectBankModal
          initialTab={connectTab}
          onClose={() => setShowConnectModal(false)}
          createBankConn={(body) => createBankConn.mutateAsync(body)}
          onConnected={async (message, chooseFor) => {
            await invalidateBankingQueries();
            toast(message, "success");
            setShowConnectModal(false);
            if (chooseFor) setChooseAccountsFor(chooseFor);
          }}
        />
      )}

      {reconnectAsk && (
        <ReconnectModal
          conn={reconnectAsk}
          onClose={() => setReconnectAsk(null)}
          onContinue={(importFrom) => void runReconnect(reconnectAsk, importFrom)}
        />
      )}

      {addAccountsAsk && (
        <KeepAccountsTickedModal
          conn={addAccountsAsk}
          onClose={() => setAddAccountsAsk(null)}
          onContinue={() => void addNewAccounts(addAccountsAsk)}
        />
      )}

      {chooseAccountsFor && (
        <ChooseAccountsModal
          connectionSourceId={chooseAccountsFor}
          initialPicked={choosePicked}
          onClose={() => {
            setChooseAccountsFor(null);
            setChoosePicked([]);
          }}
          onDone={async (message) => {
            await invalidateBankingQueries();
            if (message) toast(message, "success");
            setChooseAccountsFor(null);
            setChoosePicked([]);
          }}
        />
      )}
    </>
  );
}

// ============================================================================
// One card per bank connection, with its own transactions
// ============================================================================

function ConnectionCard({
  conn,
  transactionCount,
  transfers,
  syncing,
  onSync,
  onImport,
  onDisconnect,
  reconnecting,
  onReconnect,
  onChooseAccounts,
  addingBack,
  onAddBack,
  onChangeType,
  onRemove,
  onChanged,
}: {
  conn: BankConnection;
  /** How many transactions the account has (the card reads them a page at a time). */
  transactionCount: number;
  /** Suggested transfers by transaction id. */
  transfers: Map<string, TransferSuggestion>;
  syncing: boolean;
  onSync: () => void;
  onImport: () => void;
  onDisconnect: () => void;
  reconnecting: boolean;
  onReconnect: () => void;
  onChooseAccounts: () => void;
  addingBack: boolean;
  /** Reopens Plaid Link to share an account unticked there again (#351). */
  onAddBack: () => void;
  onChangeType: () => void;
  onRemove: () => void;
  onChanged: () => Promise<void>;
}) {
  const canManageFeeds = useCanManageBankFeeds();
  const can = useCanRequest();
  const removedAtBank = isRemovedAtBank(conn);
  const toast = useToast();
  const [expanded, setExpanded] = useState(false);
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [convertingId, setConvertingId] = useState<string | null>(null);
  /** The transaction the Create expense dialog is open for. */
  const [dialogTx, setDialogTx] = useState<BankTx | null>(null);

  // One page of this account's transactions, searched on the server, only while it is open.
  const pageSize = 25;
  const q = useDebouncedValue(search.trim(), 250);
  const txPage = useQuery({
    queryKey: ["resources", "bankTransactions", "page", conn.sourceId, q, page],
    enabled: expanded,
    queryFn: () =>
      apiGet<{ data: { rows: Row[]; total: number } }>(
        `/api/banking/transactions/list?${new URLSearchParams({
          connection: conn.sourceId,
          q,
          offset: String((page - 1) * pageSize),
          limit: String(pageSize),
        })}`,
      ).then((r) => r.data),
    placeholderData: (previous) => previous,
  });
  const pageCount = Math.max(1, Math.ceil((txPage.data?.total ?? 0) / pageSize));
  const safePage = Math.min(page, pageCount);
  const visible = useMemo(() => (txPage.data?.rows ?? []).map(toTx), [txPage.data]);
  const currency = conn.currencyCode || undefined;

  // Before a bank line becomes an expense: an expense entered by hand for the same spending is
  // offered as its match instead (#301).
  const duplicates = useDuplicateExpenseCheck();
  const matchTo = async (tx: BankTx, expenseSourceId: string) => {
    try {
      await postJson(`/api/banking/transactions/${encodeURIComponent(tx.sourceId)}/match`, {
        type: "expense",
        sourceId: expenseSourceId,
      });
      await onChanged();
      toast(`Matched "${tx.merchant}" to the expense already in your books`, "success");
    } catch (err) {
      toast(`Couldn't match it: ${errMsg(err)}`, "error");
    }
  };
  /** True when the expense should be created; false when it was matched or cancelled. */
  const clearOfDuplicates = async (tx: BankTx): Promise<boolean> => {
    const decision = await duplicates.check(
      {
        vendor: tx.merchant,
        amount: storedMoney(Math.abs(tx.amount), tx.currencyCode || currency),
        currencyCode: tx.currencyCode || currency,
        date: tx.date,
        taxInclusive: true,
        onlyUnmatchedManual: true,
      },
      { allowMatch: true },
    );
    if (decision === "save") return true;
    if (typeof decision === "object") await matchTo(tx, decision.match);
    return false;
  };

  const handleConvert = async (tx: BankTx) => {
    if (!(await clearOfDuplicates(tx))) return;
    setConvertingId(tx.sourceId);
    try {
      // The server creates the expense and matches it in one step, and refuses a transaction that is
      // already matched (to a transfer, a tax payment, ...), so the money is never counted twice.
      await postJson(
        `/api/banking/transactions/${encodeURIComponent(tx.sourceId)}/create-expense`,
        {},
      );
      await onChanged();
      toast(
        `Created an expense for "${tx.merchant}" (${money(tx.amount, tx.currencyCode || currency)})`,
        "success",
      );
    } catch (err) {
      toast(`Couldn't create expense: ${errMsg(err)}`, "error");
    } finally {
      setConvertingId(null);
    }
  };

  const handleTransfer = async (tx: BankTx, s: TransferSuggestion) => {
    setConvertingId(tx.sourceId);
    try {
      await postJson(`/api/banking/transactions/${encodeURIComponent(tx.sourceId)}/transfer`, {
        counterpartSourceId: s.counterpartSourceId,
      });
      await onChanged();
      toast(`Recorded a transfer ${s.direction} ${s.counterpartAccount}`, "success");
    } catch (err) {
      toast(`Couldn't record the transfer: ${errMsg(err)}`, "error");
    } finally {
      setConvertingId(null);
    }
  };

  /** One click records both sides; the other account and its date are in the tooltip. */
  const transferButton = (tx: BankTx) => {
    const s = transfers.get(tx.sourceId);
    if (!s) return null;
    return (
      <div style={{ marginBottom: 4 }}>
        <button
          type="button"
          className="btn sm"
          disabled={convertingId === tx.sourceId}
          title={`The ${s.direction === "to" ? "deposit into" : "withdrawal from"} ${s.counterpartAccount}${s.counterpartDate ? ` on ${formatDate(s.counterpartDate)}` : ""} has the same amount. Records both sides as one transfer.`}
          onClick={() => handleTransfer(tx, s)}
        >
          {convertingId === tx.sourceId
            ? "Recording…"
            : `Transfer ${s.direction} ${s.counterpartAccount}`}
        </button>
      </div>
    );
  };

  const initials = conn.institutionName
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase())
    .join("");

  return (
    <section className="card" style={{ overflow: "hidden" }}>
      {duplicates.dialog}
      {dialogTx ? (
        <BankExpenseDialog
          transactionSourceId={dialogTx.sourceId}
          onClose={() => setDialogTx(null)}
          onCreated={async (_res, vendor) => {
            const tx = dialogTx;
            setDialogTx(null);
            await onChanged();
            toast(
              `Created an expense for "${vendor}" (${money(tx.amount, tx.currencyCode || currency)})`,
              "success",
            );
          }}
        />
      ) : null}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          padding: "18px 24px",
          gap: 16,
          flexWrap: "wrap",
        }}
      >
        <div style={{ display: "flex", alignItems: "flex-start", gap: 16 }}>
          <div
            aria-hidden="true"
            style={{
              width: 44,
              height: 44,
              borderRadius: 8,
              background: "var(--surface-muted)",
              color: "var(--text-secondary)",
              display: "grid",
              placeItems: "center",
              fontWeight: 800,
              fontSize: 14,
              flex: "none",
            }}
          >
            {initials || <Landmark size={18} />}
          </div>
          <div>
            <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
              <span style={{ fontWeight: 700, fontSize: 16, color: "var(--ui-navy)" }}>
                {conn.institutionName}
              </span>
              <StatusBadge
                status={removedAtBank ? "Removed at the bank login" : statusLabel(conn.status)}
              />
              <span className="muted" style={{ fontSize: 13 }}>
                {[
                  conn.accountName,
                  conn.accountMask ? `•••• ${conn.accountMask}` : "",
                  conn.accountType ? conn.accountType.replaceAll("_", " ") : "",
                  conn.currencyCode,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
              {/* Plaid gives the account's type; a SimpleFIN feed or a statement file doesn't. */}
              {conn.provider !== "plaid" &&
              can("PUT", `/api/resources/bankConnections/${conn.sourceId}`) ? (
                <button
                  type="button"
                  className="link-btn"
                  onClick={onChangeType}
                  aria-label={`Change type of ${conn.institutionName} ${conn.accountName}`}
                >
                  Change type
                </button>
              ) : null}
            </div>
            <div className="muted" style={{ fontSize: 12.5, marginTop: 4 }}>
              {conn.lastSyncedAt ? `Last updated ${formatDate(conn.lastSyncedAt)}` : "Never synced"}
              {conn.balance !== null ? ` · Balance ${money(conn.balance, currency)}` : ""}
              {` · ${transactionCount} transaction${transactionCount === 1 ? "" : "s"}`}
            </div>
            {removedAtBank ? (
              <div style={{ fontSize: 12.5, marginTop: 4, color: "var(--amber)" }} role="status">
                This account was unticked in Plaid, so {APP_NAME} can no longer sync it. Add it
                back, or disconnect it to keep its history.
              </div>
            ) : conn.status === "disconnected" ? (
              <div style={{ fontSize: 12.5, marginTop: 4, color: "var(--danger-text)" }}>
                {conn.connectionError || "The bank needs you to sign in again."} Reconnect to resume
                syncing.
              </div>
            ) : conn.connectionWarning && conn.status !== "unlinked" ? (
              <div style={{ fontSize: 12.5, marginTop: 4, color: "var(--amber)" }}>
                {conn.connectionWarning}
              </div>
            ) : null}
            {transactionCount > 0 ? (
              <button
                type="button"
                onClick={() => setExpanded((v) => !v)}
                aria-expanded={expanded}
                style={{
                  marginTop: 8,
                  border: 0,
                  background: "transparent",
                  padding: 0,
                  cursor: "pointer",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 6,
                  color: "var(--ui-navy)",
                  fontWeight: 600,
                  fontSize: 13.5,
                }}
              >
                {expanded ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
                {expanded ? "Hide transactions" : "Show transactions"}
              </button>
            ) : null}
          </div>
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          <button type="button" className="btn sm" onClick={onImport}>
            <Upload size={14} /> Import statement
          </button>
          {removedAtBank && canManageFeeds ? (
            <button
              type="button"
              className="btn sm primary"
              onClick={onAddBack}
              disabled={addingBack}
            >
              <Link2 size={14} /> {addingBack ? "Opening Plaid…" : "Add it back"}
            </button>
          ) : null}
          {canSync(conn) && !removedAtBank && canManageFeeds ? (
            <button type="button" className="btn sm" onClick={onSync} disabled={syncing}>
              <RefreshCw size={14} className={syncing ? "spin" : undefined} />{" "}
              {syncing ? "Syncing…" : "Sync now"}
            </button>
          ) : null}
          {needsReconnect(conn) && canManageFeeds ? (
            <button
              type="button"
              className="btn sm primary"
              onClick={onReconnect}
              disabled={reconnecting}
            >
              <Link2 size={14} /> {reconnecting ? "Reconnecting…" : "Reconnect"}
            </button>
          ) : null}
          {conn.provider === "plaid" && canSync(conn) && !removedAtBank && canManageFeeds ? (
            <button type="button" className="btn sm" onClick={onChooseAccounts}>
              <ListChecks size={14} /> Accounts
            </button>
          ) : null}
          {canSync(conn) && canManageFeeds ? (
            <button type="button" className="btn sm" onClick={onDisconnect}>
              <Unplug size={14} /> {removedAtBank ? "Disconnect (keep history)" : "Disconnect"}
            </button>
          ) : null}
          {!isFeed(conn) || canManageFeeds ? (
            <button
              type="button"
              className="btn sm"
              onClick={onRemove}
              aria-label={`Remove ${conn.institutionName} ${conn.accountName}`}
            >
              <Trash2 size={14} /> Remove
            </button>
          ) : null}
        </div>
      </div>

      {expanded && transactionCount > 0 ? (
        <div style={{ borderTop: "1px solid var(--border)" }}>
          <div style={{ padding: "12px 24px", display: "flex", alignItems: "center", gap: 8 }}>
            <Search size={15} color="var(--text-muted)" />
            <input
              className="input"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(1);
              }}
              placeholder={`Search ${transactionCount} transactions…`}
              style={{ maxWidth: 360 }}
            />
          </div>
          <table className="tbl" style={{ width: "100%" }}>
            <thead>
              <tr>
                <th>Date</th>
                <th>Merchant / Description</th>
                <th>Category</th>
                <th style={{ textAlign: "right" }}>Amount</th>
                <th style={{ textAlign: "right" }}>Expense</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((tx) => {
                const isCharge = tx.amount > 0;
                return (
                  <tr key={tx.sourceId}>
                    <td>{formatDate(tx.date)}</td>
                    <td>
                      <div style={{ fontWeight: 600 }}>{tx.merchant || "—"}</div>
                      {tx.description && tx.description !== tx.merchant ? (
                        <div className="muted" style={{ fontSize: 12 }}>
                          {tx.description}
                        </div>
                      ) : null}
                    </td>
                    <td className="muted">{tx.categoryName || "—"}</td>
                    <td
                      style={{
                        textAlign: "right",
                        fontVariantNumeric: "tabular-nums",
                        color: isCharge ? undefined : "var(--success)",
                      }}
                    >
                      {isCharge ? "" : "+"}
                      {money(Math.abs(tx.amount), tx.currencyCode || currency)}
                    </td>
                    <td style={{ textAlign: "right" }}>
                      {tx.matchedExpenseSourceId ? (
                        <Link
                          to="/expenses/$expenseId"
                          params={{ expenseId: tx.matchedExpenseSourceId }}
                          style={{ fontSize: 12 }}
                          title="Open the expense this transaction is matched to"
                        >
                          Matched
                        </Link>
                      ) : tx.status === "matched" ? (
                        <span
                          className="muted"
                          style={{ fontSize: 12 }}
                          title={tx.matchLabel ? `Matched: ${tx.matchLabel}` : undefined}
                        >
                          {tx.matchLabel ?? "Matched"}
                        </span>
                      ) : isCharge ? (
                        <>
                          {transferButton(tx)}
                          {tx.suggestedExpense ? (
                            // Held because an expense entered by hand looks like it (#301).
                            <div
                              style={{ fontSize: 11.5, marginBottom: 4 }}
                              title={`Why: ${tx.suggestedExpense.reasons.join(" · ")}`}
                            >
                              <span className="muted">Possible duplicate of </span>
                              <Link
                                to="/expenses/$expenseId"
                                params={{ expenseId: tx.suggestedExpense.sourceId }}
                              >
                                {money(
                                  Number(tx.suggestedExpense.amount),
                                  tx.currencyCode || currency,
                                )}{" "}
                                {tx.suggestedExpense.vendor || "expense"}
                                {tx.suggestedExpense.date
                                  ? ` (${formatDate(tx.suggestedExpense.date)})`
                                  : ""}
                              </Link>{" "}
                              <button
                                type="button"
                                className="btn sm primary"
                                onClick={() => matchTo(tx, tx.suggestedExpense!.sourceId)}
                              >
                                Match
                              </button>
                            </div>
                          ) : tx.reviewReason ? (
                            <div
                              className="muted"
                              style={{ fontSize: 11.5, marginBottom: 4 }}
                              title="Not booked as an expense automatically. Match it as a transfer in Reconcile, or create an expense if it is one."
                            >
                              Looks like a {tx.reviewReason}
                            </div>
                          ) : null}
                          {hasCategorySuggestion(tx) ? (
                            // One click with the suggested category; "Edit…" to choose first.
                            <span style={{ display: "inline-flex", gap: 4 }}>
                              <button
                                type="button"
                                className="btn sm"
                                disabled={convertingId === tx.sourceId}
                                title={`Create it as ${tx.categoryName}`}
                                onClick={() => handleConvert(tx)}
                              >
                                {convertingId === tx.sourceId ? "Creating…" : "Create expense"}
                              </button>
                              <button
                                type="button"
                                className="btn sm ghost"
                                aria-label={`Choose the category and details for ${tx.merchant || "this transaction"}`}
                                onClick={async () => {
                                  if (await clearOfDuplicates(tx)) setDialogTx(tx);
                                }}
                              >
                                Edit…
                              </button>
                            </span>
                          ) : (
                            <button
                              type="button"
                              className="btn sm"
                              onClick={async () => {
                                if (await clearOfDuplicates(tx)) setDialogTx(tx);
                              }}
                            >
                              Create expense…
                            </button>
                          )}
                        </>
                      ) : (
                        (transferButton(tx) ?? (
                          <span className="faint" style={{ fontSize: 12 }}>
                            Credit
                          </span>
                        ))
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {pageCount > 1 ? (
            <div
              style={{
                display: "flex",
                justifyContent: "flex-end",
                alignItems: "center",
                gap: 8,
                padding: "10px 24px",
              }}
            >
              <button
                type="button"
                className="btn sm"
                disabled={safePage <= 1}
                onClick={() => setPage(safePage - 1)}
              >
                Previous
              </button>
              <span className="muted" style={{ fontSize: 12.5 }}>
                Page {safePage} of {pageCount}
              </span>
              <button
                type="button"
                className="btn sm"
                disabled={safePage >= pageCount}
                onClick={() => setPage(safePage + 1)}
              >
                Next
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

// ============================================================================
// Disconnect (stop the feed, keep the history) and Remove (delete what was imported)
// ============================================================================

const accountLabel = (c: BankConnection) =>
  [c.institutionName, c.accountName, c.accountMask ? `•••• ${c.accountMask}` : ""]
    .filter(Boolean)
    .join(" · ");

/**
 * Before Plaid Link's account selection (#351): an account Freshbos imports that is unticked there
 * is no longer shared, so it stops syncing.
 */
function KeepAccountsTickedModal({
  conn,
  onClose,
  onContinue,
}: {
  conn: BankConnection;
  onClose: () => void;
  onContinue: () => void;
}) {
  return (
    <Modal
      title="Choose accounts in Plaid"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn primary" onClick={onContinue}>
            Continue to Plaid
          </button>
        </>
      }
    >
      <div style={{ display: "flex", flexDirection: "column", gap: 10, fontSize: 13.5 }}>
        <p style={{ margin: 0 }}>
          Plaid lists every account at {conn.institutionName}. Tick the ones to share with{" "}
          {APP_NAME}, and <strong>keep the accounts {APP_NAME} already imports ticked</strong>.
        </p>
        <p className="muted" style={{ margin: 0 }}>
          An imported account you untick is no longer shared and stops syncing. You can add it back
          or disconnect it afterwards.
        </p>
      </div>
    </Modal>
  );
}

function DisconnectConnectionModal({
  conn,
  onClose,
  onDone,
}: {
  conn: BankConnection;
  onClose: () => void;
  onDone: (message: string) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const planQuery = useRemovalPlan(conn);
  const handleDisconnect = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await postJson<Record<string, unknown>>(
        `/api/banking/connections/${encodeURIComponent(conn.sourceId)}/disconnect`,
        {},
      );
      const warning = typeof res.warning === "string" ? ` ${res.warning}` : "";
      await onDone(
        `Disconnected ${conn.institutionName}. Its transactions and expenses were kept.${warning}`,
      );
    } catch (err) {
      setError(errMsg(err));
      setBusy(false);
    }
  };
  return (
    <Modal
      title="Disconnect bank account"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn primary" disabled={busy} onClick={handleDisconnect}>
            {busy ? "Disconnecting…" : "Disconnect"}
          </button>
        </>
      }
    >
      <div style={{ display: "flex", flexDirection: "column", gap: 10, fontSize: 13.5 }}>
        <p style={{ margin: 0 }}>
          <strong>{accountLabel(conn)}</strong> will stop syncing.{" "}
          {loginEffect(conn, planQuery.data?.otherAccountsOnLogin)}
        </p>
        <p className="muted" style={{ margin: 0 }}>
          The transactions and expenses already imported stay, so you can still reconcile this
          account or import statements into it. To delete them too, use Remove.
        </p>
        {error ? <ErrorNote message={error} /> : null}
      </div>
    </Modal>
  );
}

function AccountTypeModal({
  conn,
  onClose,
  onDone,
}: {
  conn: BankConnection;
  onClose: () => void;
  onDone: (message: string) => Promise<void>;
}) {
  const updateConnection = useUpdateResource("bankConnections");
  const [accountType, setAccountType] = useState(conn.accountType);
  const [error, setError] = useState<string | null>(null);
  // A type set through the API or an import may not be one of the choices.
  const options =
    !conn.accountType || ACCOUNT_TYPES.some((t) => t.value === conn.accountType)
      ? ACCOUNT_TYPES
      : [
          ...ACCOUNT_TYPES,
          { value: conn.accountType, label: conn.accountType.replaceAll("_", " ") },
        ];
  const handleSave = async () => {
    setError(null);
    try {
      await updateConnection.mutateAsync({ sourceId: conn.sourceId, body: { accountType } });
      await onDone(`Account type saved for ${accountLabel(conn)}`);
    } catch (err) {
      setError(errMsg(err));
    }
  };
  return (
    <Modal
      title="Change account type"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={updateConnection.isPending || !accountType}
            onClick={handleSave}
          >
            {updateConnection.isPending ? "Saving…" : "Save"}
          </button>
        </>
      }
    >
      <div style={{ display: "flex", flexDirection: "column", gap: 12, fontSize: 13.5 }}>
        <p className="muted" style={{ margin: 0 }}>
          Reconciling a credit card works from what you owe: charges raise the balance and payments
          lower it.
        </p>
        <Field label={`Account type of ${accountLabel(conn)}`} error={error}>
          <select
            className="select"
            value={accountType}
            onChange={(e) => setAccountType(e.target.value)}
          >
            {accountType ? null : (
              <option value="" disabled>
                Choose a type…
              </option>
            )}
            {options.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </Field>
      </div>
    </Modal>
  );
}

type RemovalPlan = {
  transactions: number;
  expensesDeleted: number;
  expensesKept: number;
  matchesRemoved: number;
  blockedReason: string | null;
  /** Other accounts on the same Plaid login that keep syncing. */
  otherAccountsOnLogin?: number;
};

function useRemovalPlan(conn: BankConnection) {
  return useQuery({
    queryKey: ["banking", "removal-plan", conn.sourceId],
    queryFn: () =>
      apiGet<RemovalPlan>(`/api/banking/connections/${encodeURIComponent(conn.sourceId)}`),
  });
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function RemoveConnectionModal({
  conn,
  onClose,
  onDone,
}: {
  conn: BankConnection;
  onClose: () => void;
  onDone: (message: string) => Promise<void>;
}) {
  const planQuery = useRemovalPlan(conn);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const plan = planQuery.data;
  const handleRemove = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await apiSend<RemovalPlan>(
        `/api/banking/connections/${encodeURIComponent(conn.sourceId)}`,
        "DELETE",
      );
      await onDone(
        `Removed ${conn.institutionName}: ${plural(res.transactions, "transaction")} and ${plural(res.expensesDeleted, "expense")} deleted` +
          (res.expensesKept ? `, ${plural(res.expensesKept, "edited expense")} kept` : ""),
      );
    } catch (err) {
      setError(errMsg(err));
      setBusy(false);
    }
  };
  return (
    <Modal
      title="Remove bank account"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn danger"
            disabled={busy || !plan || Boolean(plan.blockedReason)}
            onClick={handleRemove}
          >
            {busy ? "Removing…" : "Remove account"}
          </button>
        </>
      }
    >
      <div style={{ display: "flex", flexDirection: "column", gap: 10, fontSize: 13.5 }}>
        <p style={{ margin: 0 }}>
          Remove <strong>{accountLabel(conn)}</strong>?{" "}
          {isFeed(conn) && conn.status !== "unlinked"
            ? loginEffect(conn, plan?.otherAccountsOnLogin)
            : ""}
        </p>
        {planQuery.isLoading ? <div className="muted">Checking what would be deleted…</div> : null}
        {planQuery.isError ? <ErrorNote message={errMsg(planQuery.error)} /> : null}
        {plan ? (
          plan.blockedReason ? (
            <ErrorNote message={plan.blockedReason} />
          ) : (
            <ul style={{ margin: 0, paddingLeft: 18 }}>
              <li>{plural(plan.transactions, "imported transaction")} will be deleted.</li>
              <li>
                {plural(plan.expensesDeleted, "expense")} created automatically from them and never
                changed will be deleted.
              </li>
              {plan.expensesKept ? (
                <li>
                  {plural(plan.expensesKept, "expense")} you edited, matched by hand or that are in
                  a locked period will be kept.
                </li>
              ) : null}
              {plan.matchesRemoved ? (
                <li>
                  {plural(plan.matchesRemoved, "match", "matches")} to payments, income or transfers
                  will be undone; those records stay.
                </li>
              ) : null}
            </ul>
          )
        ) : null}
        {isFeed(conn) && conn.status !== "unlinked" ? (
          <p className="muted" style={{ margin: 0 }}>
            To keep the history and only stop syncing, use Disconnect instead.
          </p>
        ) : null}
        {error ? <ErrorNote message={error} /> : null}
      </div>
    </Modal>
  );
}

type ItemAccount = {
  accountId: string;
  name: string;
  mask: string | null;
  type: string | null;
  subtype: string | null;
  connectionSourceId: string | null;
};

/**
 * The accounts on a Plaid login. Bank and card accounts are imported when it's connected; loans,
 * investments and the like only when picked here (FreshBooks doesn't import them at all).
 */
function ChooseAccountsModal({
  connectionSourceId,
  initialPicked = [],
  onClose,
  onDone,
}: {
  connectionSourceId: string;
  /** Accounts to tick at first (the ones just shared in Plaid Link). */
  initialPicked?: string[];
  onClose: () => void;
  onDone: (message: string | null) => Promise<void>;
}) {
  const path = `/api/banking/connections/${encodeURIComponent(connectionSourceId)}/accounts`;
  const listQuery = useQuery({
    queryKey: ["banking", "item-accounts", connectionSourceId],
    queryFn: () => apiGet<{ institutionName: string | null; accounts: ItemAccount[] }>(path),
  });
  const accounts = listQuery.data?.accounts ?? [];
  const [chosen, setPicked] = useState<Set<string>>(() => new Set(initialPicked));
  // Only accounts that aren't imported yet can be picked.
  const picked = useMemo(
    () =>
      new Set(
        [...chosen].filter((id) =>
          accounts.some((a) => a.accountId === id && !a.connectionSourceId),
        ),
      ),
    [chosen, accounts],
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const handleSave = async () => {
    if (picked.size === 0) {
      await onDone(null);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await postJson<Record<string, unknown>>(path, { accountIds: [...picked] });
      await onDone(
        `Added ${plural(Array.isArray(res.added) ? res.added.length : picked.size, "account")}, ${plural(num(res.newTransactions), "transaction")} imported`,
      );
    } catch (err) {
      setError(errMsg(err));
      setBusy(false);
    }
  };
  return (
    <Modal
      title="Choose accounts to import"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            {picked.size ? "Cancel" : "Close"}
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={busy || picked.size === 0}
            onClick={handleSave}
          >
            {busy ? "Importing…" : `Import ${plural(picked.size, "account")}`}
          </button>
        </>
      }
    >
      <div style={{ display: "flex", flexDirection: "column", gap: 10, fontSize: 13.5 }}>
        <p className="muted" style={{ margin: 0 }}>
          Bank and credit card accounts are imported. Loans, mortgages, retirement and investment
          accounts are left out unless you pick them. To stop importing an account, use Disconnect
          or Remove on it.
        </p>
        {listQuery.isLoading ? <div className="muted">Loading accounts…</div> : null}
        {listQuery.isError ? <ErrorNote message={errMsg(listQuery.error)} /> : null}
        {accounts.map((a) => {
          const imported = Boolean(a.connectionSourceId);
          return (
            <label
              key={a.accountId}
              style={{
                display: "flex",
                gap: 10,
                alignItems: "center",
                opacity: imported ? 0.7 : 1,
              }}
            >
              <input
                type="checkbox"
                checked={imported || picked.has(a.accountId)}
                disabled={imported}
                onChange={(e) => {
                  const next = new Set(picked);
                  if (e.target.checked) next.add(a.accountId);
                  else next.delete(a.accountId);
                  setPicked(next);
                }}
              />
              <span>
                <strong>{a.name}</strong>
                <span className="muted">
                  {" · "}
                  {[
                    a.mask ? `•••• ${a.mask}` : "",
                    (a.subtype || a.type || "").replaceAll("_", " "),
                    imported ? "imported" : "",
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
              </span>
            </label>
          );
        })}
        {error ? <ErrorNote message={error} /> : null}
      </div>
    </Modal>
  );
}

/** Reconnect a Plaid feed: how far back to import, then Plaid Link (#286). */
function ReconnectModal({
  conn,
  onClose,
  onContinue,
}: {
  conn: BankConnection;
  onClose: () => void;
  onContinue: (importFrom: string | null) => void;
}) {
  const [importFrom, setImportFrom] = useState<string | null>(conn.importFrom);
  return (
    <Modal
      title={`Reconnect ${conn.institutionName}`}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn primary" onClick={() => onContinue(importFrom)}>
            Continue to Plaid
          </button>
        </>
      }
    >
      <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <p className="muted" style={{ margin: 0, fontSize: 13 }}>
          Sign in to your bank again in Plaid. Transactions already imported are not imported twice.
        </p>
        <ImportFromField value={importFrom} onChange={setImportFrom} />
      </div>
    </Modal>
  );
}

function ErrorNote({ message }: { message: string }) {
  return (
    <div
      style={{
        color: "var(--danger-text)",
        fontSize: 13,
        background: "var(--danger-bg)",
        padding: "8px 12px",
        borderRadius: 6,
      }}
    >
      {message}
    </div>
  );
}

// ============================================================================
// Statement import (server-side parse + dedupe; no client fallback)
// ============================================================================

type PreviewRow = {
  fitId: string;
  date: string;
  merchant: string;
  description: string;
  amount: number;
  currencyCode: string;
  categoryName: string;
  isDuplicate?: boolean;
};

const NEW_ACCOUNT = "__new__";

/** How a CSV's single signed Amount column is read (the server's AmountSign). */
type AmountSignChoice = "auto" | "positive-in" | "positive-out";

const AMOUNT_SIGN_OPTIONS: Option[] = [
  { value: "auto", label: "Detect automatically" },
  { value: "positive-in", label: "Positive is money in (most banks)" },
  { value: "positive-out", label: "Positive is money out (some cards)" },
];

function ImportBankStatementModal({
  connections,
  initialConnectionId,
  onClose,
  onImported,
  createBankConn,
}: {
  connections: BankConnection[];
  initialConnectionId: string | null;
  onClose: () => void;
  /** `kind` is "default" when the import worked but left something for the user to review. */
  onImported: (message: string, kind: "success" | "default") => Promise<void>;
  createBankConn: (body: Record<string, unknown>) => Promise<unknown>;
}) {
  const toast = useToast();
  const { currency: businessCurrency } = useBusinessProfile();
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [accountId, setAccountId] = useState<string>(
    initialConnectionId ??
      (connections.length === 1 ? connections[0].sourceId : connections.length ? "" : NEW_ACCOUNT),
  );
  const [newInstitution, setNewInstitution] = useState("");
  const [newAccountName, setNewAccountName] = useState("");
  const [newCurrency, setNewCurrency] = useState(businessCurrency);
  const [content, setContent] = useState("");
  const [filename, setFilename] = useState<string | undefined>(undefined);
  const [createExpenses, setCreateExpenses] = useState(false);
  const [preview, setPreview] = useState<PreviewRow[] | null>(null);
  const [previewInfo, setPreviewInfo] = useState<{
    format: string;
    currency: string;
    amountSign: string;
  } | null>(null);
  const [amountSign, setAmountSign] = useState<AmountSignChoice>("auto");
  // Rows before the account's "start importing from" date are skipped (#286).
  const [importFrom, setImportFrom] = useState<string | null>(
    connections.find((c) => c.sourceId === accountId)?.importFrom ?? null,
  );
  const [busy, setBusy] = useState<"preview" | "import" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const accountOptions: Option[] = [
    ...connections.map((c) => ({
      value: c.sourceId,
      label: [c.institutionName, c.accountName, c.accountMask ? `•••• ${c.accountMask}` : ""]
        .filter(Boolean)
        .join(" — "),
    })),
    { value: NEW_ACCOUNT, label: "+ New manual account…" },
  ];
  const selectedConn = connections.find((c) => c.sourceId === accountId);
  const currencyForImport =
    selectedConn?.currencyCode ||
    (accountId === NEW_ACCOUNT ? newCurrency : "") ||
    businessCurrency;

  const resetPreview = () => {
    setPreview(null);
    setPreviewInfo(null);
    setAmountSign("auto");
    setError(null);
  };

  const handleFile = async (file: File | null) => {
    if (!file) return;
    if (file.size > 10 * 1024 * 1024) {
      toast("Statement files must be smaller than 10 MB", "error");
      return;
    }
    try {
      const text = await readFileText(file);
      setContent(text);
      setFilename(file.name);
      resetPreview();
    } catch (err) {
      toast(`Couldn't read file: ${errMsg(err)}`, "error");
    }
  };

  const handlePreview = async (sign: AmountSignChoice = amountSign) => {
    if (!content.trim()) {
      setError("Choose a statement file or paste its contents first.");
      return;
    }
    setBusy("preview");
    setError(null);
    try {
      const res = await postJson<Record<string, unknown>>("/api/banking/parse-preview", {
        content,
        filename,
        defaultCurrency: currencyForImport,
        bankConnectionSourceId: selectedConn?.sourceId,
        amountSign: sign,
      });
      const data = ((res.data as Record<string, unknown> | undefined) ?? res) as Record<
        string,
        unknown
      >;
      const txs = Array.isArray(data.transactions)
        ? (data.transactions as Array<Record<string, unknown>>)
        : [];
      setPreview(
        txs.map((t) => ({
          fitId: str(t.fitId),
          date: str(t.date),
          merchant: str(t.merchant),
          description: str(t.description),
          amount: num(t.amount),
          currencyCode: str(t.currencyCode),
          categoryName: str(t.categoryName),
          isDuplicate: Boolean(t.isDuplicate),
        })),
      );
      setPreviewInfo({
        format: str(data.formatDetected).toUpperCase(),
        currency: str(data.currencyCode),
        amountSign: str(data.amountSign),
      });
    } catch (err) {
      setPreview(null);
      setError(errMsg(err));
    } finally {
      setBusy(null);
    }
  };

  const handleImport = async () => {
    if (!preview) return;
    if (!accountId) {
      setError("Choose which account this statement belongs to.");
      return;
    }
    if (accountId === NEW_ACCOUNT && (!newInstitution.trim() || !newAccountName.trim())) {
      setError("Enter the bank name and account name for the new account.");
      return;
    }
    setBusy("import");
    setError(null);
    try {
      let connectionId = accountId;
      if (accountId === NEW_ACCOUNT) {
        connectionId = `bank-${crypto.randomUUID()}`;
        await createBankConn({
          sourceId: connectionId,
          institutionName: newInstitution.trim(),
          accountName: newAccountName.trim(),
          currencyCode: newCurrency,
          status: "manual",
          provider: "manual",
        });
        // If the import below fails, a retry should reuse this account instead of creating another one.
        setAccountId(connectionId);
      }
      const res = await postJson<Record<string, unknown>>("/api/banking/import-statement", {
        content,
        filename,
        bankConnectionSourceId: connectionId,
        defaultCurrency: currencyForImport,
        autoConvertExpenses: createExpenses,
        amountSign,
        importFrom,
      });
      const imported = num(res.importedTransactionsCount);
      const skipped = num(res.skippedDuplicatesCount);
      const beforeStart = num(res.skippedBeforeStartCount);
      const created = num(res.createdExpensesCount);
      // Charges inside the lock date are imported but not turned into expenses: say how many and why.
      const warning = typeof res.warning === "string" ? res.warning : "";
      await onImported(
        `Imported ${imported} transaction(s)` +
          (skipped ? `, skipped ${skipped} duplicate(s)` : "") +
          (beforeStart ? `, skipped ${beforeStart} before ${importFrom}` : "") +
          (created ? `, created ${created} expense(s)` : "") +
          (warning ? `. ${warning}` : ""),
        warning ? "default" : "success",
      );
    } catch (err) {
      setError(`Import failed, nothing was imported: ${errMsg(err)}`);
    } finally {
      setBusy(null);
    }
  };

  const beforeStart = (r: PreviewRow) => isBeforeImportFrom(r.date, importFrom);
  const newCount = preview?.filter((r) => !r.isDuplicate && !beforeStart(r)).length ?? 0;

  return (
    <Modal
      title="Import Bank Statement"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn"
            disabled={busy !== null || !content.trim()}
            onClick={() => handlePreview()}
          >
            {busy === "preview" ? "Reading…" : "Preview"}
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={busy !== null || !preview || newCount === 0}
            onClick={handleImport}
          >
            {busy === "import"
              ? "Importing…"
              : preview
                ? `Import ${newCount} transaction(s)`
                : "Import"}
          </button>
        </>
      }
    >
      <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
        <p className="muted" style={{ margin: 0, fontSize: 13 }}>
          Upload an OFX, QFX or CSV statement exported from your bank. Transactions already imported
          (same bank transaction id, or same date, amount and merchant) are skipped.
        </p>

        <div className="form-grid">
          <Field label="Account" required full>
            <Select
              value={accountId}
              options={accountOptions}
              onChange={(v) => {
                setAccountId(v);
                setImportFrom(connections.find((c) => c.sourceId === v)?.importFrom ?? null);
                resetPreview();
              }}
              placeholder="Choose an account…"
            />
          </Field>
          {accountId === NEW_ACCOUNT ? (
            <>
              <TextField
                label="Bank / Institution"
                value={newInstitution}
                onChange={setNewInstitution}
                placeholder="e.g. First National Bank"
                required
              />
              <TextField
                label="Account Name"
                value={newAccountName}
                onChange={setNewAccountName}
                placeholder="e.g. Business Chequing"
                required
              />
              <Field label="Currency">
                <Select
                  value={newCurrency}
                  options={currencyOptions(newCurrency)}
                  onChange={setNewCurrency}
                  searchable
                />
              </Field>
            </>
          ) : null}
        </div>

        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <input
            ref={fileRef}
            type="file"
            accept=".ofx,.qfx,.qbo,.csv,text/csv"
            style={{ display: "none" }}
            onChange={(e) => handleFile(e.target.files?.[0] ?? null)}
          />
          <button type="button" className="btn sm" onClick={() => fileRef.current?.click()}>
            <Upload size={14} /> Choose file
          </button>
          <span className="muted" style={{ fontSize: 12.5 }}>
            {filename ?? "or paste the statement contents below"}
          </span>
        </div>
        <textarea
          className="input"
          style={{ minHeight: 120, fontFamily: "monospace", fontSize: 12 }}
          value={content}
          onChange={(e) => {
            setContent(e.target.value);
            setFilename(undefined);
            resetPreview();
          }}
          placeholder="Paste OFX/QFX or CSV statement contents here"
        />

        <ImportFromField
          key={accountId}
          label="Skip transactions before"
          value={importFrom}
          onChange={setImportFrom}
          hint={
            importFrom
              ? `Rows dated before ${importFrom} aren't imported.`
              : "Imports every row in the file."
          }
        />

        <Toggle
          checked={createExpenses}
          onChange={setCreateExpenses}
          label="Also create expenses for charges (categorized by the Expense Auto-Categorizer)"
        />

        {error ? (
          <div
            style={{
              color: "var(--danger-text)",
              fontSize: 13,
              background: "var(--danger-bg)",
              padding: "8px 12px",
              borderRadius: 6,
            }}
          >
            {error}
          </div>
        ) : null}

        {preview ? (
          <div>
            <div style={{ fontSize: 12.5, fontWeight: 600, marginBottom: 6 }}>
              {preview.length} transaction(s) found
              {previewInfo?.format ? ` · ${previewInfo.format}` : ""}
              {previewInfo?.currency ? ` · ${previewInfo.currency}` : ""} · {newCount} new
            </div>
            {previewInfo?.amountSign ? (
              <div
                style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 8 }}
                className="muted"
              >
                <span style={{ fontSize: 12.5 }}>Amounts:</span>
                <div style={{ minWidth: 260 }}>
                  <Select
                    value={amountSign}
                    options={AMOUNT_SIGN_OPTIONS}
                    onChange={(v) => {
                      const next = v as AmountSignChoice;
                      setAmountSign(next);
                      void handlePreview(next);
                    }}
                  />
                </div>
                {amountSign === "auto" ? (
                  <span style={{ fontSize: 12 }}>
                    {previewInfo.amountSign === "positive-out"
                      ? "Detected: positive is money out"
                      : previewInfo.amountSign === "unsigned"
                        ? "All amounts are positive: check the directions"
                        : "Detected: positive is money in"}
                  </span>
                ) : null}
              </div>
            ) : null}
            <div
              style={{
                maxHeight: 260,
                overflowY: "auto",
                border: "1px solid var(--border)",
                borderRadius: 6,
              }}
            >
              <table className="tbl" style={{ width: "100%", fontSize: 12.5 }}>
                <thead>
                  <tr>
                    <th>Date</th>
                    <th>Merchant</th>
                    <th>Category</th>
                    <th style={{ textAlign: "right" }}>Amount</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {preview.map((r, i) => (
                    <tr
                      key={`${r.fitId}-${i}`}
                      style={{ opacity: r.isDuplicate || beforeStart(r) ? 0.5 : 1 }}
                    >
                      <td>{r.date}</td>
                      <td>{r.merchant || r.description}</td>
                      <td className="muted">{r.categoryName || "—"}</td>
                      <td
                        style={{
                          textAlign: "right",
                          color: r.amount < 0 ? "var(--success)" : undefined,
                        }}
                      >
                        {r.amount < 0 ? "+" : "−"}
                        {money(Math.abs(r.amount), r.currencyCode || currencyForImport)}
                      </td>
                      <td className="muted">
                        {r.isDuplicate
                          ? "Duplicate"
                          : beforeStart(r)
                            ? "Before start date"
                            : r.amount < 0
                              ? "Money in"
                              : "Money out"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ) : null}
      </div>
    </Modal>
  );
}

// ============================================================================
// Add a bank account: manual account, SimpleFIN Bridge or Plaid
// ============================================================================

type PlaidLinkMetadata = {
  institution?: { name?: string; institution_id?: string } | null;
  /** The accounts the user picked, when Account Select is on in the Plaid dashboard. */
  accounts?: Array<{ id?: string }>;
};

type PlaidWindow = Window & {
  Plaid?: {
    create: (opts: {
      token: string;
      onSuccess: (publicToken: string, metadata: PlaidLinkMetadata) => void;
      onExit: (err: { error_message?: string } | null) => void;
    }) => { open: () => void; destroy?: () => void };
  };
};

function loadPlaidLink(): Promise<void> {
  if ((window as PlaidWindow).Plaid) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "https://cdn.plaid.com/link/v2/stable/link-initialize.js";
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error("Could not load Plaid Link"));
    document.head.appendChild(script);
  });
}

/**
 * Opens Plaid Link and resolves when it closes: the public token on success, null when the user left.
 * With `connectionSourceId`, Link opens in update mode to sign in to that account's bank again.
 */
async function runPlaidLink(
  connectionSourceId?: string,
  importFrom?: string | null,
  opts: { accountSelection?: boolean } = {},
): Promise<{
  updateMode: boolean;
  result: { publicToken: string; metadata: PlaidLinkMetadata } | null;
}> {
  const raw = await postJson<Record<string, unknown>>("/api/banking/plaid/link-token", {
    ...(connectionSourceId ? { connectionSourceId } : {}),
    ...(importFrom ? { importFrom } : {}),
    ...(opts.accountSelection ? { accountSelection: true } : {}),
  });
  const res = ((raw.data as Record<string, unknown> | undefined) ?? raw) as Record<string, unknown>;
  const linkToken = str(res.link_token ?? res.linkToken);
  if (!linkToken) throw new Error("Plaid did not return a link token");
  await loadPlaidLink();
  const plaid = (window as PlaidWindow).Plaid;
  if (!plaid) throw new Error("Plaid Link failed to load");
  const updateMode = res.updateMode === true;
  return new Promise((resolve, reject) => {
    const handler = plaid.create({
      token: linkToken,
      onSuccess: (publicToken, metadata) => {
        handler.destroy?.();
        resolve({ updateMode, result: { publicToken, metadata } });
      },
      onExit: (exitErr) => {
        handler.destroy?.();
        if (exitErr?.error_message) reject(new Error(exitErr.error_message));
        else resolve({ updateMode, result: null });
      },
    });
    handler.open();
  });
}

type PlaidConnectResult = {
  institutionName?: string;
  accounts?: Array<{ accountId: string; connectionSourceId: string | null }>;
};

/** Exchanges Link's public token; the server reuses accounts already in the books. */
async function exchangePlaidToken(
  publicToken: string,
  metadata: PlaidLinkMetadata,
  importFrom: string | null,
) {
  const picked = (metadata.accounts ?? []).map((a) => str(a.id)).filter(Boolean);
  const raw = await postJson<Record<string, unknown>>("/api/banking/plaid/exchange", {
    publicToken,
    institutionName: metadata.institution?.name ?? undefined,
    importFrom,
    ...(picked.length ? { accountIds: picked } : {}),
  });
  return ((raw.data as Record<string, unknown> | undefined) ?? raw) as PlaidConnectResult;
}

/** The first imported account of a new Plaid login when some of its accounts were left out. */
function connectionWithSkippedAccounts(res: PlaidConnectResult): string | null {
  const accounts = res.accounts ?? [];
  if (!accounts.some((a) => !a.connectionSourceId)) return null;
  return accounts.find((a) => a.connectionSourceId)?.connectionSourceId ?? null;
}

function ConnectBankModal({
  initialTab = "manual",
  onClose,
  onConnected,
  createBankConn,
}: {
  initialTab?: "manual" | "simplefin" | "plaid";
  onClose: () => void;
  /** `chooseAccountsFor`: a new Plaid login with accounts left out, to offer them. */
  onConnected: (message: string, chooseAccountsFor?: string | null) => Promise<void>;
  createBankConn: (body: Record<string, unknown>) => Promise<unknown>;
}) {
  const { currency: businessCurrency } = useBusinessProfile();
  const [modeTab, setModeTab] = useState<"manual" | "simplefin" | "plaid">(initialTab);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Manual account
  const [institution, setInstitution] = useState("");
  const [accountName, setAccountName] = useState("");
  const [accountMask, setAccountMask] = useState("");
  const [accountType, setAccountType] = useState("checking");
  const [currencyCode, setCurrencyCode] = useState(businessCurrency);

  // SimpleFIN and Plaid: how far back to import (#286)
  const [importFrom, setImportFrom] = useState<string | null>(null);
  // SimpleFIN
  const [simplefinToken, setSimplefinToken] = useState("");
  // Plaid sandbox test bank
  const [sandboxInstitution, setSandboxInstitution] = useState(PLAID_SANDBOX_BANKS[0]!.value);

  // Plaid status computed by the server (Settings or PLAID_* Worker vars; secrets never reach the browser)
  const settingsQuery = useQuery({
    queryKey: ["settings", "integrations-raw"],
    queryFn: () => apiGet<Record<string, Record<string, unknown>>>("/api/settings"),
  });
  const plaidEnv = str(settingsQuery.data?.payments?.plaidEnvironment) || "sandbox";
  const plaidConfigured = settingsQuery.data?.payments?.plaidConfigured === true;

  const switchTab = (tab: typeof modeTab) => {
    setModeTab(tab);
    setError(null);
  };

  const handleAddManual = async () => {
    if (!institution.trim() || !accountName.trim()) {
      setError("Bank name and account name are required.");
      return;
    }
    if (accountMask && !/^\d{2,4}$/.test(accountMask)) {
      setError("Last digits should be 2 to 4 numbers.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await createBankConn({
        sourceId: `bank-${crypto.randomUUID()}`,
        institutionName: institution.trim(),
        accountName: accountName.trim(),
        accountMask: accountMask || undefined,
        accountType,
        currencyCode,
        provider: "manual",
        status: "manual",
      });
      await onConnected(
        `Added ${institution.trim()} — ${accountName.trim()}. Import a statement to add transactions.`,
      );
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setBusy(false);
    }
  };

  const handleConnectSimplefin = async () => {
    if (!simplefinToken.trim()) {
      setError("Paste your SimpleFIN setup token.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const raw = await postJson<Record<string, unknown>>("/api/banking/simplefin/connect", {
        setupToken: simplefinToken.trim(),
        importFrom,
      });
      const res = ((raw.data as Record<string, unknown> | undefined) ?? raw) as Record<
        string,
        unknown
      >;
      const accts = num(res.connectionsCount ?? res.accountsConnected ?? 0);
      const txs = num(res.newTransactions ?? res.importedTransactions ?? 0);
      await onConnected(`Connected SimpleFIN: ${accts} account(s), ${txs} transaction(s) imported`);
    } catch (err) {
      setError(`SimpleFIN error: ${errMsg(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleLaunchPlaidLink = async () => {
    setBusy(true);
    setError(null);
    try {
      const { result } = await runPlaidLink(undefined, importFrom);
      if (!result) return;
      const res = await exchangePlaidToken(result.publicToken, result.metadata, importFrom);
      await onConnected(
        `Connected ${res.institutionName || result.metadata.institution?.name || "bank"} via Plaid`,
        connectionWithSkippedAccounts(res),
      );
    } catch (err) {
      setError(`Plaid error: ${errMsg(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleConnectPlaidSandbox = async () => {
    setBusy(true);
    setError(null);
    try {
      const raw = await postJson<Record<string, unknown>>("/api/banking/plaid/sandbox-connect", {
        institutionId: sandboxInstitution,
        importFrom,
      });
      const res = ((raw.data as Record<string, unknown> | undefined) ?? raw) as PlaidConnectResult;
      await onConnected(
        `Connected Plaid sandbox test bank ${str(res.institutionName)} (test data only)`,
        connectionWithSkippedAccounts(res),
      );
    } catch (err) {
      setError(`Plaid error: ${errMsg(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const canManageFeeds = useCanManageBankFeeds();
  const TABS: Array<{ id: typeof modeTab; label: string }> = [
    { id: "manual", label: "Manual account" },
    ...(canManageFeeds
      ? ([
          { id: "simplefin", label: "SimpleFIN Bridge" },
          { id: "plaid", label: "Plaid" },
        ] as const)
      : []),
  ];

  return (
    <Modal
      title="Add a Bank Account"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          {modeTab === "manual" && (
            <button type="button" className="btn primary" disabled={busy} onClick={handleAddManual}>
              {busy ? "Adding…" : "Add account"}
            </button>
          )}
          {modeTab === "simplefin" && (
            <button
              type="button"
              className="btn primary"
              disabled={busy}
              onClick={handleConnectSimplefin}
            >
              {busy ? "Connecting…" : "Connect SimpleFIN"}
            </button>
          )}
          {modeTab === "plaid" && (
            <>
              {plaidConfigured && plaidEnv === "sandbox" ? (
                <button
                  type="button"
                  className="btn"
                  disabled={busy}
                  onClick={handleConnectPlaidSandbox}
                >
                  Connect sandbox test bank
                </button>
              ) : null}
              <button
                type="button"
                className="btn primary"
                disabled={busy || !plaidConfigured}
                onClick={handleLaunchPlaidLink}
              >
                {busy ? "Opening Plaid…" : "Open Plaid Link"}
              </button>
            </>
          )}
        </>
      }
    >
      <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
        <div
          role="tablist"
          onKeyDown={onTabListKeyDown}
          style={{
            display: "grid",
            gridTemplateColumns: `repeat(${TABS.length}, 1fr)`,
            gap: 6,
            background: "var(--surface-muted)",
            padding: 5,
            borderRadius: 8,
          }}
        >
          {TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={modeTab === t.id}
              tabIndex={modeTab === t.id ? 0 : -1}
              onClick={() => switchTab(t.id)}
              style={{
                border: 0,
                borderRadius: 6,
                padding: "8px 6px",
                cursor: "pointer",
                fontWeight: 600,
                fontSize: 13,
                background: modeTab === t.id ? "var(--surface)" : "transparent",
                color: modeTab === t.id ? "var(--ui-navy)" : "var(--text-muted)",
                boxShadow: modeTab === t.id ? "0 1px 2px rgba(0,0,0,0.08)" : "none",
              }}
            >
              {t.label}
            </button>
          ))}
        </div>

        {modeTab === "manual" ? (
          <>
            <p className="muted" style={{ margin: 0, fontSize: 13 }}>
              Track an account by importing statements you download from your bank. No bank login is
              stored.
            </p>
            <div className="form-grid">
              <TextField
                label="Bank / Institution"
                value={institution}
                onChange={setInstitution}
                placeholder="e.g. First National Bank"
                required
              />
              <TextField
                label="Account Name"
                value={accountName}
                onChange={setAccountName}
                placeholder="e.g. Business Chequing"
                required
              />
              <TextField
                label="Last 4 digits (optional)"
                value={accountMask}
                onChange={(v) => setAccountMask(v.replaceAll(/\D/g, "").slice(0, 4))}
              />
              <Field label="Account Type">
                <Select value={accountType} options={ACCOUNT_TYPES} onChange={setAccountType} />
              </Field>
              <Field label="Currency">
                <Select
                  value={currencyCode}
                  options={currencyOptions(currencyCode)}
                  onChange={setCurrencyCode}
                  searchable
                />
              </Field>
            </div>
          </>
        ) : null}

        {modeTab === "simplefin" ? (
          <>
            <p className="muted" style={{ margin: 0, fontSize: 13 }}>
              SimpleFIN Bridge is a low-cost read-only feed for many US banks. Create a setup token
              at{" "}
              <a href="https://beta-bridge.simplefin.org/" target="_blank" rel="noreferrer">
                bridge.simplefin.org
              </a>{" "}
              and paste it below. The token is exchanged once on the server and never shown again.
            </p>
            <TextField
              label="SimpleFIN setup token"
              value={simplefinToken}
              onChange={setSimplefinToken}
              type="password"
              placeholder="Paste setup token"
            />
            <ImportFromField value={importFrom} onChange={setImportFrom} />
          </>
        ) : null}

        {modeTab === "plaid" ? (
          <>
            <p className="muted" style={{ margin: 0, fontSize: 13 }}>
              Plaid connects to banks in the countries your Plaid account supports. Your Plaid
              client ID and secret are stored on the server.
            </p>
            {settingsQuery.isLoading ? (
              <div className="muted" style={{ fontSize: 13 }}>
                Checking Plaid configuration…
              </div>
            ) : plaidConfigured ? (
              <div style={{ fontSize: 13 }}>
                Plaid is configured ({plaidEnv}).
                {plaidEnv === "sandbox"
                  ? " Sandbox mode uses Plaid's test banks and fake transactions."
                  : ""}
              </div>
            ) : (
              <div style={{ fontSize: 13, color: "var(--amber)" }}>
                Plaid isn't configured yet. Add your Plaid client ID and secret in{" "}
                <Link to="/settings/$section" params={{ section: "payments" }} onClick={onClose}>
                  Settings → Online Payments
                </Link>
                .
              </div>
            )}
            {plaidConfigured ? (
              <ImportFromField value={importFrom} onChange={setImportFrom} />
            ) : null}
            {plaidConfigured && plaidEnv === "sandbox" ? (
              <Field label="Sandbox test bank (for Connect sandbox test bank)">
                <Select
                  value={sandboxInstitution}
                  options={PLAID_SANDBOX_BANKS}
                  onChange={setSandboxInstitution}
                />
              </Field>
            ) : null}
          </>
        ) : null}

        {error ? (
          <div
            style={{
              color: "var(--danger-text)",
              fontSize: 13,
              background: "var(--danger-bg)",
              padding: "8px 12px",
              borderRadius: 6,
            }}
          >
            {error}
          </div>
        ) : null}
      </div>
    </Modal>
  );
}
