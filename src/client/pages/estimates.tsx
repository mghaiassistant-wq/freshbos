import { useEffect, useMemo, useState } from "react";
import type { ListServerQuery } from "../components/kit";
import { LinkedAgreements } from "../components/linked-agreements";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useParams } from "@tanstack/react-router";
import { useEmailRequest } from "../lib/email-request";
import {
  Archive,
  ArrowLeft,
  CheckCircle,
  ChevronDown,
  ChevronRight,
  Copy,
  FileCheck,
  FileDown,
  FilePlus,
  FolderOpen,
  FolderPlus,
  History,
  Link2,
  MessageSquare,
  Printer,
  RotateCcw,
  Send,
  Trash2,
} from "lucide-react";
import {
  apiGet,
  apiSend,
  clientNameMap,
  emailGreetingName,
  useCreateResource,
  useResource,
  useResourceList,
  useUpdateResource,
} from "../lib/api";
import type { ClientRow, EstimateRow, GenericRow, InvoiceRow, Raw } from "../lib/api";
import { useClientsByIds } from "../lib/client-picker";
import { ClientPicker } from "../components/client-picker";
import { Dropdown, Loading, StatusBadge } from "../components/ui";
import {
  DocumentStatusBanner,
  ListTable as DataTable,
  NarrowRowSummary,
  OnboardingBanner,
  PaperDocumentSheet,
  useDocumentTaxNumbers,
  RecentCardsSection,
  RecentDocumentCard,
  SendEmailModal as FbSendEmailModal,
} from "../components/kit";
import type { BulkAction, ListColumn } from "../components/kit";
import { CURRENCIES, amt, mapClientRowToPaperClient, mapRawLinesToPaperLines } from "./forms";
import { useToast } from "../components/toast";
import { DocumentAttachments, useDocumentAttachments } from "./documents/attachments";
import { DocumentComments } from "./documents/comments";
import { ConvertToProjectModal } from "./documents/convert-to-project";
import { CreateFromRecentModal, downloadEstimatePdf } from "./documents/recent-estimates";
import { useEstimateWording } from "../lib/estimate-wording";
import { fetchShareLink } from "./documents/share-link";
import { useDocumentLifecycle } from "./documents/lifecycle";
import type { HiddenView } from "./documents/lifecycle";
import {
  copiedDocumentFields,
  copyLines,
  documentDeposit,
  documentStyle,
} from "./documents/line-taxes";
import { storedDocumentTotals } from "./documents/totals";
import {
  documentAuditEvents,
  historyDate,
  createdAmount,
  recordChangeEvents,
  sortHistory,
  useCurrentUserName,
  useRecordChanges,
} from "./documents/history";
import { NotFoundState, errorMessage, useRunAction } from "./documents/states";
import {
  isProposalDocument,
  proposalSections as readProposalSections,
} from "./documents/portal-data";
import { useBusinessProfile } from "../lib/business";
import { defaultCurrency, formatDate, money, moneyWithCode } from "../lib/format";
import { estimateListStatus } from "../../shared/estimate-list";
import {
  canMarkEstimateAccepted,
  canMarkEstimateSent,
  isConvertedEstimate,
} from "./documents/estimate-status";

const ESTIMATE_STATUSES = ["Accepted", "Draft", "Invoiced", "Sent", "Viewed", "Declined"];

function moneyCode(val: unknown, currency = defaultCurrency()): string {
  return moneyWithCode(amt(val), currency);
}

async function postResourceAction<T = unknown>(
  resource: string,
  sourceId: string,
  action: string,
  body?: unknown,
): Promise<T> {
  return apiSend<T>(`/api/resources/${resource}/${sourceId}/actions/${action}`, "POST", body);
}

/** The status the list shows (src/shared/estimate-list.ts, which the server's list uses too). */
function displayEstimateStatus(est: EstimateRow): string {
  const raw = (est.rawJson ?? {}) as Raw;
  return estimateListStatus({
    uiStatus: est.uiStatus,
    status: est.status,
    rawDisplayStatus: raw.display_status,
  });
}

function estimateDescription(est: EstimateRow): string {
  const raw = (est.rawJson ?? {}) as Raw;
  if (typeof raw.description === "string" && raw.description.trim()) {
    return raw.description.trim();
  }
  const lines = (raw.lines as Raw[] | undefined) ?? [];
  for (const l of lines) {
    const desc = String(l.description ?? "").trim();
    const name = String(l.name ?? "").trim();
    if (desc) return desc;
    if (name) return name;
  }
  return "";
}

type EstimateListParams = {
  view: "active" | "archived" | "deleted";
  status?: string;
  client?: string;
  currency?: string;
  docType?: string;
};

/** What GET /api/estimates/list answers (src/server/ops/domain-list-pages-documents.ts). */
type EstimatesPageData = { rows: EstimateRow[]; total: number; recent: EstimateRow[] };

const ESTIMATE_SORT_KEYS: Record<string, string> = {
  client: "client",
  date: "date",
  amount: "amount",
};

function estimatesListUrl(
  params: EstimateListParams,
  table: ListServerQuery | null,
  opts: { all?: boolean } = {},
): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v) qs.set(k, String(v));
  if (table?.search) qs.set("q", table.search);
  const sort = table?.sortKey ? ESTIMATE_SORT_KEYS[table.sortKey] : undefined;
  if (sort) {
    qs.set("sort", sort);
    qs.set("dir", table?.sortDir === 1 ? "asc" : "desc");
  }
  if (opts.all) qs.set("all", "1");
  else if (table) {
    qs.set("offset", String((table.page - 1) * table.pageSize));
    qs.set("limit", String(table.pageSize));
  }
  return `/api/estimates/list?${qs.toString()}`;
}

/** One page of the Estimates list and the recent estimates, from the server. */
function useEstimatesPage(params: EstimateListParams, table: ListServerQuery | null) {
  return useQuery({
    // Under ["resources", "estimates"], so every estimate change refreshes it.
    queryKey: ["resources", "estimates", "page", params, table],
    enabled: table !== null,
    queryFn: () =>
      apiGet<{ data: EstimatesPageData }>(estimatesListUrl(params, table)).then((r) => r.data),
    placeholderData: (previous) => previous,
  });
}

export function EstimatesPage() {
  const navigate = useNavigate();
  // "Quotes" for an English (UK) account (#514).
  const w = useEstimateWording();
  const qc = useQueryClient();
  const toast = useToast();
  const run = useRunAction();
  const currentUserName = useCurrentUserName();
  // Staff can only mark estimates accepted on the client's behalf; that is never a client signature.
  const staffAcceptBody = { onBehalfOfClient: true, actorName: currentUserName || undefined };

  const createEstimate = useCreateResource<EstimateRow>("estimates");
  const updateEstimate = useUpdateResource("estimates");
  const lifecycle = useDocumentLifecycle("estimates");
  // The archived or deleted list (FreshBooks: deleted documents can be viewed and restored), or null for the active one.
  const [hiddenView, setHiddenView] = useState<HiddenView | null>(null);
  const showArchived = hiddenView !== null;

  // Filters
  const [statusFilter, setStatusFilter] = useState("");
  const [clientFilter, setClientFilter] = useState("");
  const [currencyFilter, setCurrencyFilter] = useState("");
  const [docTypeFilter, setDocTypeFilter] = useState<"" | "estimate" | "proposal">("");

  // Modals
  const [emailModalEst, setEmailModalEst] = useState<EstimateRow | null>(null);
  const [projectModalEst, setProjectModalEst] = useState<EstimateRow | null>(null);
  const [fromRecentOpen, setFromRecentOpen] = useState(false);

  // The list is filtered, sorted and paged on the server (src/server/ops/domain-list-pages-documents.ts),
  // with the same rules (src/shared/estimate-list.ts): never every estimate of large books.
  const [tableQuery, setTableQuery] = useState<ListServerQuery | null>(null);
  const listFilters: EstimateListParams = {
    view: hiddenView ?? "active",
    status: statusFilter || undefined,
    client: clientFilter || undefined,
    currency: currencyFilter || undefined,
    docType: docTypeFilter || undefined,
  };
  const estimatesPage = useEstimatesPage(listFilters, tableQuery);
  const pageData = estimatesPage.data;
  const recent = pageData?.recent ?? [];
  // The clients of the estimates on screen only (#492).
  const screenClients = useClientsByIds(
    [...(pageData?.rows ?? []), ...recent, emailModalEst].map((e) => e?.clientSourceId),
  );
  const names = useMemo(() => clientNameMap(screenClients.data), [screenClients.data]);
  const clientMap = useMemo(
    () => new Map((screenClients.data ?? []).map((c) => [c.sourceId, c as ClientRow])),
    [screenClients.data],
  );

  const duplicate = (e: EstimateRow) =>
    run(async () => {
      const raw = (e.rawJson ?? {}) as Raw;
      const lines = copyLines(raw.lines);
      const r = await createEstimate.mutateAsync({
        clientSourceId: e.clientSourceId,
        currencyCode: e.currencyCode ?? defaultCurrency(),
        status: "draft",
        uiStatus: "draft",
        description: estimateDescription(e),
        lines,
        terms: raw.terms,
        notes: raw.notes,
        ...copiedDocumentFields(e, raw),
        documentType: raw.documentType ?? "estimate",
      });
      toast(w(`Duplicated Estimate ${e.estimateNumber ?? e.sourceId}`), "success");
      if (r.data?.sourceId) {
        navigate({
          to: "/estimates/$estimateId",
          params: (p) => ({ ...p, estimateId: r.data.sourceId }),
        });
      }
    }, w("Couldn't duplicate the estimate"));

  const convertToInvoice = (e: EstimateRow) =>
    run(async () => {
      const res = await postResourceAction<{ data?: InvoiceRow }>(
        "estimates",
        e.sourceId,
        "convert_to_invoice",
      );
      qc.invalidateQueries({ queryKey: ["resources", "estimates"] });
      qc.invalidateQueries({ queryKey: ["resources", "invoices"] });
      toast(w(`Converted Estimate ${e.estimateNumber ?? e.sourceId} to Invoice`), "success");
      const newInvId = res?.data?.sourceId;
      if (newInvId) {
        navigate({ to: "/invoices/$invoiceId", params: (p) => ({ ...p, invoiceId: newInvId }) });
      }
    }, w("Couldn't convert the estimate"));

  const markAsAccepted = (e: EstimateRow) =>
    run(async () => {
      await postResourceAction("estimates", e.sourceId, "accept", staffAcceptBody);
      qc.invalidateQueries({ queryKey: ["resources", "estimates"] });
      toast(w(`Estimate ${e.estimateNumber ?? e.sourceId} marked as Accepted`), "success");
    }, w("Couldn't mark the estimate as accepted"));

  const bulkActions: BulkAction<EstimateRow>[] = [
    {
      label: "Mark as Sent",
      icon: <Send size={13} />,
      onClick: async (selectedRows, clearSelection) => {
        let done = 0;
        // Accepted and converted estimates keep their status (#509).
        const markable = selectedRows.filter(canMarkEstimateSent);
        const skipped = selectedRows.length - markable.length;
        try {
          for (const e of markable) {
            await updateEstimate.mutateAsync({
              sourceId: e.sourceId,
              body: { status: "sent", uiStatus: "sent" },
            });
            done++;
          }
          toast(
            w(
              `Marked ${markable.length} estimate(s) as sent${skipped ? `; ${skipped} accepted or invoiced left as they are` : ""}`,
            ),
            "success",
          );
          clearSelection();
        } catch (err) {
          toast(
            `Marked ${done} of ${markable.length} as sent, then failed: ${errorMessage(err)}`,
            "error",
          );
        }
        qc.invalidateQueries({ queryKey: ["resources", "estimates"] });
      },
    },
    {
      label: "Mark as Accepted",
      icon: <CheckCircle size={13} />,
      onClick: async (selectedRows, clearSelection) => {
        let done = 0;
        // Accepted and converted estimates keep their status (#690).
        const markable = selectedRows.filter(canMarkEstimateAccepted);
        const skipped = selectedRows.length - markable.length;
        try {
          for (const e of markable) {
            await postResourceAction("estimates", e.sourceId, "accept", staffAcceptBody);
            done++;
          }
          toast(
            w(
              `Marked ${markable.length} estimate(s) as accepted${skipped ? `; ${skipped} accepted or invoiced left as they are` : ""}`,
            ),
            "success",
          );
          clearSelection();
        } catch (err) {
          toast(
            `Marked ${done} of ${markable.length} as accepted, then failed: ${errorMessage(err)}`,
            "error",
          );
        }
        qc.invalidateQueries({ queryKey: ["resources", "estimates"] });
      },
    },
    // FreshBooks: tick one estimate, then Convert to Project from the checkbox actions (#343).
    ...(showArchived
      ? []
      : [
          {
            label: "Convert to Project",
            icon: <FolderPlus size={13} />,
            isVisible: (selectedRows: EstimateRow[]) => selectedRows.length === 1,
            onClick: (selectedRows: EstimateRow[], clearSelection: () => void) => {
              const e = selectedRows[0];
              if (!e) return;
              clearSelection();
              if (e.projectSourceId)
                navigate({
                  to: "/projects/$projectId",
                  params: (p) => ({ ...p, projectId: String(e.projectSourceId) }),
                });
              else setProjectModalEst(e);
            },
          },
        ]),
    ...(showArchived
      ? [
          {
            label: "Restore",
            icon: <RotateCcw size={13} />,
            onClick: async (selectedRows: EstimateRow[], clearSelection: () => void) => {
              if (await lifecycle.restore(selectedRows)) clearSelection();
            },
          },
        ]
      : [
          {
            label: "Archive",
            icon: <Archive size={13} />,
            onClick: async (selectedRows: EstimateRow[], clearSelection: () => void) => {
              if (await lifecycle.archive(selectedRows)) clearSelection();
            },
          },
        ]),
    {
      label: "Delete",
      icon: <Trash2 size={13} />,
      danger: true,
      onClick: async (selectedRows, clearSelection) => {
        if (await lifecycle.remove(selectedRows)) clearSelection();
      },
    },
  ];

  const columns: ListColumn<EstimateRow>[] = [
    {
      key: "client",
      header: w("Client / Estimate Number"),
      width: "26%",
      sortable: true,
      sortValue: (e: EstimateRow) => names.get(e.clientSourceId ?? "") ?? "",
      render: (e: EstimateRow) => {
        const raw = (e.rawJson ?? {}) as Raw;
        const cName =
          names.get(e.clientSourceId ?? "") ||
          (raw.current_organization as string) ||
          (raw.organization as string) ||
          "—";
        const isProposal = isProposalDocument(e as unknown as Raw);
        return (
          <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
            <div className="cell-main" style={{ fontWeight: 600, color: "var(--text)" }}>
              {cName}
            </div>
            <div className="cell-sub">
              {e.estimateNumber ?? e.sourceId}
              {isProposal ? " · Proposal" : ""}
            </div>
            <NarrowRowSummary>
              <span>{moneyCode(e.amount, e.currencyCode ?? defaultCurrency())}</span>
              <StatusBadge status={displayEstimateStatus(e)} />
            </NarrowRowSummary>
          </div>
        );
      },
    },
    {
      key: "desc",
      header: "Description",
      width: "34%",
      render: (e: EstimateRow) => {
        const d = estimateDescription(e);
        return (
          <div
            className="cell-sub"
            style={{
              color: "var(--text)",
              fontSize: 13,
              display: "block",
              maxWidth: 360,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            {d || "No description"}
          </div>
        );
      },
    },
    {
      key: "date",
      header: "Issued Date",
      width: "18%",
      sortable: true,
      sortValue: (e: EstimateRow) => e.createDate ?? "",
      render: (e: EstimateRow) => (
        <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
          <div className="cell-main" style={{ fontWeight: 400 }}>
            {formatDate(e.createDate)}
          </div>
        </div>
      ),
    },
    {
      key: "amount",
      header: "Amount",
      subHeader: "Status",
      width: "22%",
      num: true,
      sortable: true,
      sortValue: (e: EstimateRow) => Number(e.amount ?? 0),
      render: (e: EstimateRow) => {
        const st = displayEstimateStatus(e);
        return (
          <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 2 }}>
            <div className="cell-main" style={{ fontWeight: 700, color: "var(--text)" }}>
              {moneyCode(e.amount, e.currencyCode ?? defaultCurrency())}
            </div>
            <div className="cell-sub" style={{ marginTop: 2 }}>
              <StatusBadge status={st} />
            </div>
          </div>
        );
      },
    },
  ];

  return (
    <>
      {/* Page header */}
      <div
        className="page-head"
        style={{
          display: "grid",
          gridTemplateColumns: "1fr auto 1fr",
          alignItems: "center",
          marginBottom: 20,
        }}
      >
        <h1 style={{ margin: 0 }}>{w("Estimates")}</h1>
        <div />
        <div className="actions" style={{ justifySelf: "end" }}>
          <Dropdown label="Create New…">
            <button onClick={() => navigate({ to: "/estimates/new" })}>
              <FilePlus size={15} /> {w("Estimate")}
            </button>
            <button
              onClick={() =>
                navigate({ to: "/estimates/new", search: { type: "proposal" } as never })
              }
            >
              <FileCheck size={15} /> Proposal
            </button>
            <button onClick={() => setFromRecentOpen(true)}>
              <History size={15} /> Create from Recent…
            </button>
          </Dropdown>
        </div>
      </div>

      {
        <>
          {/* Dismissible Onboarding Banner */}
          <OnboardingBanner
            storageKey="fb-onboard-estimates"
            headline={w("Win More Work with Estimates and Proposals")}
            columns={[
              {
                title: w("Get Going with Estimates"),
                description: w("Learn how Estimates and fast approvals get you paid."),
                ctaLabel: w("Create Estimate"),
                illustration: "estimate-check",
                onCtaClick: () => navigate({ to: "/estimates/new" }),
              },
              {
                title: "One-Click Invoices",
                description: w("Easily turn Estimates into Invoices with just a single click."),
                illustration: "estimate-convert",
              },
              {
                title: "Client-Winning Proposals",
                description: "Showcase your unique value to help win the work you deserve.",
                ctaLabel: "Create Proposal",
                illustration: "proposal-ribbon",
                onCtaClick: () =>
                  navigate({ to: "/estimates/new", search: { type: "proposal" } as never }),
              },
            ]}
          />

          {/* Recently Updated 4-Card Row */}
          {recent.length > 0 && (
            <RecentCardsSection title="Recently Updated">
              {recent.map((e) => {
                const raw = (e.rawJson ?? {}) as Raw;
                const clientObj = clientMap.get(e.clientSourceId ?? "");
                const orgName =
                  clientObj?.organization ||
                  names.get(e.clientSourceId ?? "") ||
                  (raw.current_organization as string) ||
                  (raw.organization as string) ||
                  "—";
                const contactFull = [
                  clientObj?.firstName ?? (raw.fname as string),
                  clientObj?.lastName ?? (raw.lname as string),
                ]
                  .filter(Boolean)
                  .join(" ");
                const st = displayEstimateStatus(e);

                return (
                  <RecentDocumentCard
                    key={e.sourceId}
                    documentNumber={e.estimateNumber ?? e.sourceId}
                    clientName={orgName}
                    contactName={contactFull && contactFull !== orgName ? contactFull : undefined}
                    issueDate={formatDate(e.createDate)}
                    amountFormatted={moneyCode(e.amount, e.currencyCode ?? defaultCurrency())}
                    status={st}
                    onClick={() =>
                      navigate({
                        to: "/estimates/$estimateId",
                        params: (p) => ({ ...p, estimateId: e.sourceId }),
                      })
                    }
                  />
                );
              })}
            </RecentCardsSection>
          )}

          {/* All Estimates and Proposals Table */}
          <DataTable<EstimateRow>
            title={w(
              hiddenView === "deleted"
                ? "Deleted Estimates and Proposals"
                : hiddenView === "archived"
                  ? "Archived Estimates and Proposals"
                  : "All Estimates and Proposals",
            )}
            onQuickAdd={() => navigate({ to: "/estimates/new" })}
            rows={pageData?.rows ?? []}
            columns={columns}
            rowKey={(e) => e.sourceId}
            loading={estimatesPage.isLoading}
            loadError={estimatesPage.data ? undefined : estimatesPage.error}
            onRetry={() => void estimatesPage.refetch()}
            server={{
              total: pageData?.total ?? 0,
              onQueryChange: setTableQuery,
              filters: listFilters,
              // Every matching estimate, as the few fields the list keeps.
              selectAll: () =>
                apiGet<{ data: { rows: EstimateRow[] } }>(
                  estimatesListUrl(listFilters, tableQuery, { all: true }),
                ).then((r) => r.data.rows),
            }}
            emptyMessage={hiddenView ? w(`No ${hiddenView} estimates or proposals.`) : undefined}
            onRowClick={(e) =>
              navigate({
                to: "/estimates/$estimateId",
                params: (p) => ({ ...p, estimateId: e.sourceId }),
              })
            }
            selectable={true}
            bulkActions={
              hiddenView === "deleted"
                ? bulkActions.filter((a) => a.label === "Restore")
                : bulkActions
            }
            searchPlaceholder="Search"
            advancedSearchContent={
              <div>
                <div
                  className="adv-grid"
                  style={{ display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: 12 }}
                >
                  <div className="field">
                    <label htmlFor="estimate-adv-status">Status</label>
                    <select
                      id="estimate-adv-status"
                      className="select"
                      value={statusFilter}
                      onChange={(e) => setStatusFilter(e.target.value)}
                    >
                      <option value="">All Statuses</option>
                      {ESTIMATE_STATUSES.map((s) => (
                        <option key={s} value={s}>
                          {s}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="field">
                    <label htmlFor="estimate-client-filter">Client</label>
                    <ClientPicker
                      id="estimate-client-filter"
                      includeArchived
                      value={clientFilter}
                      options={[{ value: "", label: "All Clients" }]}
                      onChange={(v) => setClientFilter(v)}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="estimate-adv-currency">Currency</label>
                    <select
                      id="estimate-adv-currency"
                      className="select"
                      value={currencyFilter}
                      onChange={(e) => setCurrencyFilter(e.target.value)}
                    >
                      <option value="">All Currencies</option>
                      {CURRENCIES.map((c) => (
                        <option key={c.value} value={c.value}>
                          {c.value}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="field">
                    <label htmlFor="estimate-adv-document-type">Document Type</label>
                    <select
                      id="estimate-adv-document-type"
                      className="select"
                      value={docTypeFilter}
                      onChange={(e) =>
                        setDocTypeFilter(e.target.value as "" | "estimate" | "proposal")
                      }
                    >
                      <option value="">{w("Estimates & Proposals")}</option>
                      <option value="estimate">{w("Estimates Only")}</option>
                      <option value="proposal">Proposals Only</option>
                    </select>
                  </div>
                </div>
                <div className="toolbar" style={{ marginTop: 12, justifyContent: "flex-end" }}>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => {
                      setStatusFilter("");
                      setClientFilter("");
                      setCurrencyFilter("");
                      setDocTypeFilter("");
                    }}
                  >
                    Reset all
                  </button>
                </div>
              </div>
            }
            onEditRow={(e) =>
              navigate({
                to: "/estimates/$estimateId/edit",
                params: (p) => ({ ...p, estimateId: e.sourceId }),
              })
            }
            onDuplicateRow={(e) => duplicate(e)}
            onSendEmailRow={hiddenView === "deleted" ? undefined : (e) => setEmailModalEst(e)}
            onArchiveRow={showArchived ? undefined : (e) => void lifecycle.archive([e])}
            onDeleteRow={hiddenView === "deleted" ? undefined : (e) => void lifecycle.remove([e])}
            moreRowActions={
              showArchived
                ? [
                    {
                      label: "Restore",
                      icon: <RotateCcw size={14} />,
                      onClick: (e) => void lifecycle.restore([e]),
                    },
                  ]
                : [
                    {
                      label: "Convert to Invoice",
                      icon: <FilePlus size={14} />,
                      onClick: (e) => convertToInvoice(e),
                      isVisible: (e) => !isConvertedEstimate(e),
                    },
                    {
                      label: "Convert to Project",
                      icon: <FolderPlus size={14} />,
                      onClick: (e) =>
                        e.projectSourceId
                          ? navigate({
                              to: "/projects/$projectId",
                              params: (p) => ({ ...p, projectId: String(e.projectSourceId) }),
                            })
                          : setProjectModalEst(e),
                    },
                    {
                      label: "Mark as Accepted",
                      icon: <CheckCircle size={14} />,
                      onClick: (e) => markAsAccepted(e),
                      isVisible: (e) => canMarkEstimateAccepted(e),
                    },
                    {
                      label: "Download PDF",
                      icon: <FileDown size={14} />,
                      onClick: (e) => downloadEstimatePdf(e),
                    },
                  ]
            }
            resourceLabel={w("Estimates")}
            // Rows are already split into active / archived lists here.
            getVisibilityState={() => 0}
            showArchivedToggle={false}
          />
          <div style={{ textAlign: "center", margin: "14px 0 8px" }}>
            <button
              type="button"
              className="btn ghost sm"
              onClick={() => setHiddenView(showArchived ? null : "archived")}
            >
              {w(
                showArchived ? "Back to active estimates" : "View archived estimates and proposals",
              )}
            </button>
            {!showArchived && (
              <button
                type="button"
                className="btn ghost sm"
                onClick={() => setHiddenView("deleted")}
              >
                {w("View deleted estimates and proposals")}
              </button>
            )}
          </div>
        </>
      }

      {fromRecentOpen ? (
        <CreateFromRecentModal
          onClose={() => setFromRecentOpen(false)}
          onPick={(e) => navigate({ to: "/estimates/new", search: { from: e.sourceId } as never })}
        />
      ) : null}
      {projectModalEst ? (
        <ConvertToProjectModal
          estimate={projectModalEst}
          onClose={() => setProjectModalEst(null)}
        />
      ) : null}
      {emailModalEst && (
        <FbSendEmailModal
          open={true}
          onClose={() => setEmailModalEst(null)}
          documentType="Estimate"
          documentNumber={emailModalEst.estimateNumber ?? emailModalEst.sourceId}
          recipientEmail={clientMap.get(emailModalEst.clientSourceId ?? "")?.email ?? ""}
          clientSourceId={emailModalEst.clientSourceId}
          recipientName={emailGreetingName(clientMap.get(emailModalEst.clientSourceId ?? ""))}
          language={clientMap.get(emailModalEst.clientSourceId ?? "")?.language}
          amountFormatted={moneyCode(
            emailModalEst.amount,
            emailModalEst.currencyCode ?? defaultCurrency(),
          )}
          amount={emailModalEst.amount}
          currencyCode={emailModalEst.currencyCode ?? defaultCurrency()}
          onSent={async ({ to, cc, subject, message, attachPdf }) => {
            const sendRes = await postResourceAction(
              "estimates",
              emailModalEst.sourceId,
              "send_by_email",
              {
                to,
                cc,
                subject,
                message,
                attachPdf,
              },
            );
            qc.invalidateQueries({ queryKey: ["resources", "estimates"] });
            return sendRes;
          }}
        />
      )}
    </>
  );
}

/* ============================================================================
 * ESTIMATE DETAIL PAGE (/estimates/$estimateId)
 * ========================================================================== */

export function EstimateDetailPage() {
  const w = useEstimateWording();
  const { estimateId } = useParams({ from: "/estimates/$estimateId" });
  const navigate = useNavigate();
  const qc = useQueryClient();
  const toast = useToast();

  const { data, isLoading, error } = useResource<EstimateRow>("estimates", estimateId);
  const run = useRunAction();
  // Only this estimate's client and audit entries, never every record of large books (#488).
  const clientDetail = useResource<ClientRow>("clients", data?.data?.clientSourceId ?? undefined);
  const clients = { data: clientDetail.data?.data ? [clientDetail.data.data] : [] };
  const auditLogs = useResourceList<GenericRow>("auditLogs", undefined, {
    list: { entitySourceId: estimateId },
  });
  // Audited edits, deletions and restores, with the values before and after (#171).
  const recordChanges = useRecordChanges("estimates", estimateId, data ?? null);
  const createAuditLog = useCreateResource<GenericRow>("auditLogs");
  const lifecycle = useDocumentLifecycle("estimates");
  const update = useUpdateResource("estimates");
  const createEstimate = useCreateResource<EstimateRow>("estimates");
  const attachments = useDocumentAttachments("estimate", estimateId);

  const [showEmail, setShowEmail] = useState(false);
  // A notification's "Follow-up" (#570) opens the email dialog.
  const [emailRequest, clearEmailRequest] = useEmailRequest(Boolean(data?.data));
  useEffect(() => {
    if (emailRequest?.kind === "send") setShowEmail(true);
  }, [emailRequest]);
  const [showProject, setShowProject] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(true);
  const [commentText, setCommentText] = useState("");
  const currentUserName = useCurrentUserName();
  const { timezone } = useBusinessProfile();

  const taxNumbers = useDocumentTaxNumbers();
  if (isLoading) return <Loading />;
  if (!data?.data) {
    return (
      <NotFoundState
        title={w("Estimate not found")}
        error={error}
        onBack={() => navigate({ to: "/estimates" })}
        backLabel={w("Back to estimates")}
      />
    );
  }

  const est = data.data;
  const raw = (est.rawJson ?? {}) as Raw;
  const currency = est.currencyCode ?? defaultCurrency();
  const rawLines = (raw.lines as Raw[] | undefined) ?? [];
  const paperLines = mapRawLinesToPaperLines(raw);
  const isProposal = isProposalDocument(est as unknown as Raw);
  const sections = readProposalSections(est as unknown as Raw);
  const signature = (raw.signature ?? {}) as Raw;
  // Accepted, or converted after being accepted: a converted estimate nobody accepted has no
  // acceptance to show (#690).
  const acceptance =
    displayEstimateStatus(est) === "Accepted" ||
    (displayEstimateStatus(est) === "Invoiced" &&
      Boolean(
        (est as unknown as Raw).accepted ||
        signature.name ||
        signature.acceptedAt ||
        raw.acceptedAt,
      ))
      ? {
          name: String(signature.name ?? raw.acceptedBy ?? ""),
          at: String(signature.acceptedAt ?? raw.acceptedAt ?? est.updatedAt ?? ""),
          onBehalf: Boolean(raw.acceptedOnBehalfOfClient ?? signature.onBehalfOfClient),
        }
      : null;

  const clientRow = (clients.data ?? []).find((c) => c.sourceId === est.clientSourceId);
  const paperClient = mapClientRowToPaperClient(clientRow, raw, { issued: true });
  const clientName =
    paperClient?.organization ||
    paperClient?.contactName ||
    clientNameMap(clients.data).get(est.clientSourceId ?? "") ||
    "—";

  // Show the totals the server stored (same figures as the PDF and the client portal), never a recomputation.
  const stored = storedDocumentTotals(est.lines ?? rawLines, est, taxNumbers);
  const totalAmount = stored.total;

  const statusLabel = displayEstimateStatus(est);
  // The invoice this estimate was converted to (converting again is refused by the server).
  const convertedInvoiceId = (() => {
    const links = Array.isArray(raw.invoices) ? (raw.invoices as Raw[]) : [];
    const id = links.length > 0 ? links[links.length - 1].invoiceid : undefined;
    return id != null && id !== "" ? String(id) : null;
  })();
  // Deleted (visibilityState 1): shown read-only with Restore, as FreshBooks does.
  const isDeleted = Number((est as unknown as Raw).visibilityState ?? 0) === 1;
  const isConverted =
    Boolean(est.invoiced) || statusLabel === "Invoiced" || convertedInvoiceId != null;

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["resource", "estimates", estimateId] });
    qc.invalidateQueries({ queryKey: ["resources", "estimates"] });
    qc.invalidateQueries({ queryKey: ["resources", "auditLogs"] });
  };

  const setStatus = (status: string, label: string) =>
    run(async () => {
      if (status === "accepted") {
        await postResourceAction("estimates", est.sourceId, "accept", {
          onBehalfOfClient: true,
          actorName: currentUserName || undefined,
        });
      } else {
        await update.mutateAsync({ sourceId: est.sourceId, body: { status, uiStatus: status } });
      }
      refresh();
      toast(label, "success");
    }, "Couldn't update the status");

  const shareLink = async () => {
    let link: string;
    try {
      link = await fetchShareLink("estimates", est.sourceId);
    } catch (err) {
      toast(
        err instanceof Error
          ? `Couldn't create a share link: ${err.message}`
          : "Couldn't create a share link",
        "error",
      );
      return;
    }
    try {
      await navigator.clipboard.writeText(link);
      toast("Client portal link copied to clipboard", "success");
    } catch {
      window.prompt("Copy this client portal link:", link);
    }
  };

  const openClientPortal = async () => {
    try {
      window.open(await fetchShareLink("estimates", est.sourceId), "_blank", "noopener");
    } catch (err) {
      toast(
        err instanceof Error
          ? `Couldn't open the client portal: ${err.message}`
          : "Couldn't open the client portal",
        "error",
      );
    }
  };

  const downloadPdf = () => downloadEstimatePdf(est);

  const convertToInvoice = () =>
    run(async () => {
      const res = await postResourceAction<{ data?: InvoiceRow }>(
        "estimates",
        est.sourceId,
        "convert_to_invoice",
      );
      qc.invalidateQueries({ queryKey: ["resources", "estimates"] });
      qc.invalidateQueries({ queryKey: ["resources", "invoices"] });
      toast(w("Estimate converted to invoice"), "success");
      const id = res?.data?.sourceId;
      if (id) {
        navigate({ to: "/invoices/$invoiceId", params: (p) => ({ ...p, invoiceId: id }) });
      }
    }, w("Couldn't convert the estimate"));

  const duplicate = () =>
    run(async () => {
      const r = await createEstimate.mutateAsync({
        clientSourceId: est.clientSourceId,
        currencyCode: currency,
        status: "draft",
        uiStatus: "draft",
        description: estimateDescription(est),
        notes: raw.notes,
        terms: raw.terms,
        ...copiedDocumentFields(est, raw),
        lines: copyLines(rawLines),
      });
      toast(w("Estimate duplicated"), "success");
      if (r.data?.sourceId) {
        navigate({
          to: "/estimates/$estimateId",
          params: (p) => ({ ...p, estimateId: r.data.sourceId }),
        });
      }
    }, w("Couldn't duplicate the estimate"));

  // History: only real events for this estimate (creation, acceptance, its own audit logs).
  const historyItems = sortHistory(
    [
      ...(est.createDate
        ? [
            {
              sortKey: est.createDate,
              date: formatDate(est.createDate),
              actor: "",
              text: `${isProposal ? "Proposal" : w("Estimate")} ${est.estimateNumber ?? est.sourceId} created for ${moneyCode(createdAmount(recordChanges, totalAmount), currency)}`,
            },
          ]
        : []),
      ...(acceptance && acceptance.at
        ? [
            {
              sortKey: acceptance.at,
              date: historyDate(acceptance.at, timezone),
              actor: acceptance.name,
              text: acceptance.onBehalf
                ? `Marked as accepted on behalf of the client`
                : `${isProposal ? "Proposal" : w("Estimate")} accepted and signed`,
            },
          ]
        : []),
      ...recordChangeEvents(recordChanges),
      ...documentAuditEvents(auditLogs.data, "estimate", est.sourceId, timezone),
    ],
    timezone,
  );

  const handleAddComment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!commentText.trim()) return;
    const ok = await run(
      () =>
        createAuditLog.mutateAsync({
          category: "estimate_comment",
          title: commentText.trim(),
          description: commentText.trim(),
          createdAt: new Date().toISOString(),
          actorName: currentUserName || undefined,
          entityType: "estimate",
          entitySourceId: est.sourceId,
          estimateId: est.sourceId,
        }),
      "Couldn't add the comment",
    );
    if (!ok) return;
    setCommentText("");
    refresh();
    toast(w("Comment added to estimate history"), "success");
  };

  return (
    <div style={{ maxWidth: 960, margin: "0 auto" }}>
      {/* Back Link */}
      <div style={{ marginBottom: 8 }}>
        <button
          type="button"
          className="back-link"
          onClick={() => navigate({ to: "/estimates" })}
          style={{ fontSize: 14, fontWeight: 600, color: "var(--accent)" }}
        >
          <ArrowLeft size={15} /> {w("Estimates and Proposals")}
        </button>
      </div>

      {/* Top Action Header */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          marginBottom: 18,
          flexWrap: "wrap",
          gap: 12,
        }}
      >
        <h1 style={{ margin: 0, fontSize: 28, fontWeight: 700, color: "var(--text)" }}>
          {isProposal ? "Proposal" : w("Estimate")} {est.estimateNumber ?? est.sourceId}
        </h1>

        {isDeleted ? (
          <div
            className="actions"
            style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}
          >
            <Dropdown label="More Actions">
              <button onClick={duplicate}>
                <Copy size={15} /> Duplicate
              </button>
              <button onClick={() => window.print()}>
                <Printer size={15} /> Print
              </button>
              <button onClick={downloadPdf}>
                <FileDown size={15} /> Download PDF
              </button>
            </Dropdown>
            <button
              type="button"
              className="btn primary"
              style={{ padding: "8px 20px", fontWeight: 600 }}
              onClick={async () => {
                if (await lifecycle.restore([est])) refresh();
              }}
            >
              <RotateCcw size={15} /> Restore
            </button>
          </div>
        ) : (
          <div
            className="actions"
            style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}
          >
            <Dropdown label="More Actions">
              {!isConverted && (
                <button onClick={convertToInvoice}>
                  <FilePlus size={15} /> Convert to Invoice
                </button>
              )}
              {est.projectSourceId ? (
                <button
                  onClick={() =>
                    navigate({
                      to: "/projects/$projectId",
                      params: (p) => ({ ...p, projectId: String(est.projectSourceId) }),
                    })
                  }
                >
                  <FolderOpen size={15} /> View Project
                </button>
              ) : (
                <button onClick={() => setShowProject(true)}>
                  <FolderPlus size={15} /> Convert to Project
                </button>
              )}
              {canMarkEstimateAccepted(est) && statusLabel !== "Invoiced" && (
                <button onClick={() => setStatus("accepted", "Marked as accepted")}>
                  <CheckCircle size={15} /> Mark as Accepted
                </button>
              )}
              {/* Not once accepted or converted: FreshBooks has no unaccept (#509). */}
              {canMarkEstimateSent(est) && (
                <button onClick={() => setStatus("sent", "Marked as sent")}>
                  <Send size={15} /> Mark as Sent
                </button>
              )}
              <button onClick={duplicate}>
                <Copy size={15} /> Duplicate
              </button>
              <button onClick={shareLink}>
                <Link2 size={15} /> Get Share Link
              </button>
              <button onClick={openClientPortal}>
                <Link2 size={15} /> Open Client Portal View ↗
              </button>
              <button onClick={() => window.print()}>
                <Printer size={15} /> Print
              </button>
              <button onClick={downloadPdf}>
                <FileDown size={15} /> Download PDF
              </button>
              <div className="sep" />
              {Number((est as unknown as Raw).visibilityState ?? 0) === 2 ? (
                <button
                  onClick={async () => {
                    if (await lifecycle.restore([est])) refresh();
                  }}
                >
                  <RotateCcw size={15} /> Restore
                </button>
              ) : (
                <button
                  onClick={async () => {
                    if (await lifecycle.archive([est])) navigate({ to: "/estimates" });
                  }}
                >
                  <Archive size={15} /> Archive
                </button>
              )}
              <button
                style={{ color: "var(--red)" }}
                onClick={async () => {
                  if (await lifecycle.remove([est])) navigate({ to: "/estimates" });
                }}
              >
                <Trash2 size={15} /> Delete
              </button>
            </Dropdown>

            {isConverted ? (
              convertedInvoiceId ? (
                <button
                  type="button"
                  className="btn"
                  title={w("This estimate has already been converted to an invoice")}
                  onClick={() =>
                    navigate({
                      to: "/invoices/$invoiceId",
                      params: (p) => ({ ...p, invoiceId: convertedInvoiceId }),
                    })
                  }
                >
                  <FilePlus size={15} /> View Invoice
                </button>
              ) : null
            ) : (
              <button type="button" className="btn" onClick={convertToInvoice}>
                <FilePlus size={15} /> Convert to Invoice
              </button>
            )}

            {canMarkEstimateAccepted(est) && !isConverted && (
              <button
                type="button"
                className="btn"
                onClick={() => setStatus("accepted", "Marked as accepted")}
              >
                <CheckCircle size={15} /> Mark as Accepted
              </button>
            )}

            <button
              type="button"
              className="btn primary"
              style={{ padding: "8px 20px", fontWeight: 600 }}
              onClick={() =>
                navigate({
                  to: "/estimates/$estimateId/edit",
                  params: (p) => ({ ...p, estimateId }),
                })
              }
            >
              Edit
            </button>

            <button
              type="button"
              className="btn"
              style={{ padding: "8px 18px", fontWeight: 600 }}
              onClick={() => setShowEmail(true)}
            >
              Send...
            </button>
          </div>
        )}
      </div>

      {/* Status Pill + Comment Button Row */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
          marginBottom: 18,
        }}
      >
        <div className="ui-detail-banner-wrap" style={{ flex: 1, minWidth: 0 }}>
          {isDeleted ? (
            <DocumentStatusBanner
              status="Deleted"
              message={`This ${isProposal ? "proposal" : w("estimate")} has been deleted. It isn't in your lists until you restore it.`}
            />
          ) : (
            <DocumentStatusBanner status={statusLabel} />
          )}
        </div>
        <button
          type="button"
          className="btn"
          title="Jump to History & Comments"
          onClick={() => {
            setHistoryOpen(true);
            document
              .getElementById("estimate-history-section")
              ?.scrollIntoView({ behavior: "smooth" });
          }}
          style={{ padding: "7px 11px", flexShrink: 0 }}
        >
          <MessageSquare size={16} />
        </button>
      </div>

      {/* Acceptance: a client signs on the public portal; staff can only record acceptance on the client's behalf. */}
      <section className="card pad" style={{ marginBottom: 20 }}>
        {acceptance ? (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 10,
              color: "var(--success)",
              fontWeight: 600,
            }}
          >
            <CheckCircle size={18} />
            <span>
              {acceptance.onBehalf
                ? `Marked as accepted on behalf of the client${acceptance.name ? ` by ${acceptance.name}` : ""}`
                : `Accepted${acceptance.name ? ` and signed by ${acceptance.name}` : ""}`}
              {acceptance.at ? ` on ${formatDate(acceptance.at)}` : ""}
            </span>
          </div>
        ) : isConverted ? (
          // Converted: acceptance no longer applies; the status follows the invoice (#759).
          <div
            data-testid="estimate-converted-note"
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 12,
              flexWrap: "wrap",
            }}
          >
            <div style={{ fontSize: 13.5, color: "var(--text)" }}>
              {`This ${isProposal ? "proposal" : w("estimate")} was converted to an invoice. Its status now follows the invoice.`}
            </div>
            {convertedInvoiceId ? (
              <button
                type="button"
                className="btn"
                onClick={() =>
                  navigate({
                    to: "/invoices/$invoiceId",
                    params: (p) => ({ ...p, invoiceId: convertedInvoiceId }),
                  })
                }
              >
                <FilePlus size={15} /> View Invoice
              </button>
            ) : null}
          </div>
        ) : (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 12,
              flexWrap: "wrap",
            }}
          >
            <div style={{ fontSize: 13.5, color: "var(--text)" }}>
              {String(statusLabel).toLowerCase() === "draft"
                ? "This is a draft. Send it, or mark it as sent, before the client can accept it on the client portal."
                : "Waiting for the client to accept. Share the client portal link so they can review and sign."}
            </div>
            <button
              type="button"
              className="btn"
              // Wraps on a 320px phone instead of widening the page (#760).
              style={{ whiteSpace: "normal", maxWidth: "100%" }}
              onClick={async () => {
                if (
                  !window.confirm(
                    `Mark this ${isProposal ? "proposal" : w("estimate")} as accepted on behalf of ${clientName}? This is recorded as a staff action, not a client signature.`,
                  )
                )
                  return;
                try {
                  await postResourceAction("estimates", est.sourceId, "accept", {
                    onBehalfOfClient: true,
                    actorName: currentUserName || undefined,
                  });
                  await update.mutateAsync({
                    sourceId: est.sourceId,
                    body: {
                      acceptedOnBehalfOfClient: true,
                      acceptedBy: currentUserName || null,
                      acceptedAt: new Date().toISOString(),
                    },
                  });
                  refresh();
                  toast("Marked as accepted", "success");
                } catch (err) {
                  toast(
                    err instanceof Error ? err.message : w("Couldn't update the estimate"),
                    "error",
                  );
                }
              }}
            >
              Mark as accepted (on behalf of client)
            </button>
          </div>
        )}
      </section>

      {/* Skeuomorphic White Paper Document Sheet */}
      <div style={{ marginBottom: 28 }}>
        <PaperDocumentSheet
          data={{
            type: isProposal ? "proposal" : "estimate",
            documentNumber: est.estimateNumber ?? est.sourceId,
            status: statusLabel,
            issueDate: est.createDate ?? "",
            // Valid Until, when one was saved.
            dueDate: String(raw.dueDate ?? raw.due_date ?? "") || undefined,
            poNumber: (raw.po_number as string) || (raw.poNumber as string) || undefined,
            currencyCode: currency,
            client: paperClient,
            lines: paperLines,
            subtotal: stored.subtotal,
            discountPercent: Number(est.discountValue ?? raw.discount_value ?? 0) || undefined,
            discountAmount: stored.discountAmount,
            taxes: stored.taxes,
            total: totalAmount,
            ...documentDeposit(raw, totalAmount),
            ...documentStyle(raw),
            amountPaid: 0,
            amountDue: totalAmount,
            terms: (raw.terms as string) || undefined,
            notes: (raw.notes as string) || undefined,
            proposalSections: sections,
            acceptedAt: acceptance?.at || undefined,
            acceptedBy: acceptance?.name || undefined,
          }}
        />
      </div>

      {showProject ? (
        <ConvertToProjectModal estimate={est} onClose={() => setShowProject(false)} />
      ) : null}
      <LinkedAgreements filter={{ estimateSourceId: est.sourceId }} />
      <DocumentAttachments kind="estimate" sourceId={est.sourceId} />
      <DocumentComments kind="estimate" sourceId={est.sourceId} />

      {/* Collapsible History and Comments Section showing all imported audit_logs */}
      <section id="estimate-history-section" className="card" style={{ marginBottom: 40 }}>
        {/* A real button (WCAG 4.1.2): it says whether the section is open. */}
        <h2 className="card-head" style={{ margin: 0, fontSize: 18 }}>
          <button
            type="button"
            className="section-toggle"
            aria-expanded={historyOpen}
            aria-controls="estimate-history-body"
            onClick={() => setHistoryOpen((v) => !v)}
          >
            <span style={{ display: "flex", alignItems: "center", gap: 8 }}>
              {historyOpen ? (
                <ChevronDown size={18} aria-hidden="true" />
              ) : (
                <ChevronRight size={18} aria-hidden="true" />
              )}
              History and Comments ({historyItems.length})
            </span>
            <span className="muted" style={{ fontSize: 12, fontWeight: 400 }} aria-hidden="true">
              {historyOpen ? "Hide" : "Show"}
            </span>
          </button>
        </h2>

        {historyOpen && (
          <div id="estimate-history-body" style={{ padding: "16px 24px 24px" }}>
            <form
              onSubmit={handleAddComment}
              style={{ display: "flex", gap: 10, marginBottom: 20 }}
            >
              <input
                className="input"
                aria-label="Comment"
                placeholder={w("Write a comment or note on this estimate...")}
                value={commentText}
                onChange={(e) => setCommentText(e.target.value)}
                style={{ flex: 1 }}
              />
              <button type="submit" className="btn primary">
                Add Comment
              </button>
            </form>

            <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              {historyItems.map((ev, idx) => (
                <div
                  key={idx}
                  style={{
                    display: "grid",
                    // Shrinks on a phone instead of pushing the text past the card.
                    gridTemplateColumns:
                      "minmax(min-content, 120px) minmax(0, max-content) minmax(0, 1fr)",
                    overflowWrap: "anywhere",
                    gap: 12,
                    fontSize: 13,
                    paddingBottom: 10,
                    borderBottom:
                      idx < historyItems.length - 1 ? "1px solid var(--border-subtle)" : "none",
                  }}
                >
                  <span style={{ color: "var(--text-muted)" }}>{ev.date}</span>
                  <span style={{ fontWeight: 600, color: "var(--text)" }}>{ev.actor}</span>
                  <span style={{ color: "var(--text)" }}>{ev.text}</span>
                </div>
              ))}
            </div>
          </div>
        )}
      </section>

      <FbSendEmailModal
        open={showEmail}
        onClose={() => {
          setShowEmail(false);
          clearEmailRequest();
        }}
        documentType={isProposal ? "Proposal" : "Estimate"}
        documentNumber={est.estimateNumber ?? est.sourceId}
        recipientEmail={paperClient?.email || ""}
        clientSourceId={est.clientSourceId}
        recipientName={emailGreetingName(paperClient)}
        language={paperClient?.language}
        amountFormatted={moneyCode(totalAmount, currency)}
        amount={totalAmount}
        currencyCode={currency}
        attachmentCount={attachments.data?.length ?? 0}
        onSent={async ({ to, cc, subject, message, attachPdf, includeAttachments }) => {
          const sendRes = await postResourceAction("estimates", est.sourceId, "send_by_email", {
            to,
            cc,
            subject,
            message,
            attachPdf,
            includeAttachments,
          });
          refresh();
          return sendRes;
        }}
      />
    </div>
  );
}
