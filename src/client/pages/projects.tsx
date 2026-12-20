import { useMemo, useState } from "react";
import { useEstimateWording } from "../lib/estimate-wording";
import { LinkedAgreements } from "../components/linked-agreements";
import { BILLING_METHODS, normalizeBillingMethod } from "../../shared/time-rates";
import { useNavigate, useParams } from "@tanstack/react-router";
import {
  ArrowLeft,
  Calendar,
  ChevronDown,
  Clock,
  Edit2,
  FilePlus,
  Plus,
  RotateCcw,
  Trash2,
  User,
  Users,
  X,
} from "lucide-react";
import {
  clientNameMap,
  useCreateResource,
  useDeleteResource,
  useExpenses,
  useResource,
  useResourceList,
  useUpdateResource,
} from "../lib/api";
import type { EstimateRow, ExpenseRow, GenericRow, InvoiceRow, Raw } from "../lib/api";
import { useClientsByIds, usePickedClient } from "../lib/client-picker";
import { DocumentAttachments, useDocumentAttachments } from "./documents/attachments";
import { DocumentComments } from "./documents/comments";
import {
  FolderSubTabs,
  ListTable as DataTable,
  OnboardingBanner,
  StackedCell,
} from "../components/kit";
import type { ListColumn } from "../components/kit";
import { EmptyState, Loading, PageHeader, StatusBadge, useMenuDismiss } from "../components/ui";
import { useToast } from "../components/toast";
import { useCanRequest } from "../lib/can";
import { formatDate, formatDuration, money, titleCase } from "../lib/format";
import { useBusinessProfile, useToday } from "../lib/business";
import { GenerateInvoiceModal, useCanReviewTimeInvoice } from "./ops/generate-invoice-modal";
import {
  memberDisplayName,
  timeEntryRights,
  useMayDeleteTimeEntry,
  useBaseCurrency,
  useCurrentUser,
  useInternalLabel,
  useTimeLogMembers,
  useUserNameMap,
} from "./ops/shared";
import { TeamMemberSelect } from "./ops/team-member-select";
import { ProjectTeamModal } from "./ops/project-team-modal";
import {
  ProjectTeamRatesModal,
  ServiceBudgetsModal,
  useProjectTeamRates,
} from "./ops/project-rates-modals";
import { projectServiceBudgets } from "../../shared/project-settings";
import { useSession } from "../lib/session";
import {
  entryDate,
  entryIdentityId,
  entryIsBillable,
  entryIsBilled,
  entryNote,
  entryProjectId,
  entrySeconds,
  entryServiceId,
  projectBilledByCurrency,
  projectBudgetSeconds,
  projectClientId,
  projectDescription,
  projectDueDate,
  projectFixedPrice,
  projectHourlyRate,
  projectIsFlatRate,
  projectIsInternal,
  projectLoggedSeconds,
  projectManagerId,
  useProjectInvoicing,
} from "./ops/projects";
import { DialogBox, ModalBackdrop } from "../components/form-bits";
import { expenseBilledAmount, isUnbilledBillableExpense } from "../../shared/project-expenses";
import type { ProjectExpenseRow } from "../../shared/project-expenses";
import { addMoney } from "../../shared/business";
import { DatePicker } from "../components/date-input";
import { projectServiceIds, servicesForProject, timeByService } from "./ops/project-services";
import { HoursLoggedChart } from "./ops/project-hours-chart";
import { invoiceBadgeLabel } from "./invoices";
import { ProjectReports } from "./ops/project-reports";

function projRaw(p: GenericRow): Raw {
  return (p.rawJson ?? {}) as Raw;
}

/** Parse "H:MM" or decimal hours into seconds. Returns 0 for blank/invalid input. */
function parseDurationInput(val: string): number {
  const t = val.trim();
  if (!t) return 0;
  if (t.includes(":")) {
    const [h, m] = t.split(":");
    const hn = Number(h || 0);
    const mn = Number(m || 0);
    if (!Number.isFinite(hn) || !Number.isFinite(mn)) return 0;
    return Math.round(hn * 3600 + mn * 60);
  }
  const n = Number(t);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 3600) : 0;
}

export type ProjectStats = {
  loggedSeconds: number;
  loggedHours: number;
  budgetSeconds: number;
  budgetHours: number | null;
  unbilledSeconds: number;
  unbilledAmount: number;
  billedSeconds: number;
  entryCount: number;
};

function billingMethodLabel(method: string): string {
  const m = normalizeBillingMethod(method);
  return BILLING_METHODS.find((b) => b.value === m)?.label ?? "Project rate";
}

/** Hours to 2 decimals (54h 30m = 54.5), not rounded to whole hours. */
/** Whole days from one YYYY-MM-DD to another (negative when `to` is earlier). */
function daysBetween(from: string, to: string): number {
  const a = Date.parse(`${from}T00:00:00Z`);
  const b = Date.parse(`${to}T00:00:00Z`);
  return Math.round((b - a) / 86_400_000);
}

function hoursOf(seconds: number): number {
  return Math.round((seconds / 3600) * 100) / 100;
}

/**
 * Each project's hours and billing, from the totals the server sends with the project (#492: one
 * grouped query instead of every time entry).
 */
function computeProjectStatsMap(projects: GenericRow[]): Map<string, ProjectStats> {
  const map = new Map<string, ProjectStats>();
  for (const p of projects) {
    const t = p as {
      loggedSeconds?: number;
      billedSeconds?: number;
      unbilledLoggedSeconds?: number;
      entryCount?: number;
      unbilledAmount?: number;
    };
    const budgetSec = projectBudgetSeconds(p);
    const logged = Number(t.loggedSeconds ?? 0) || projectLoggedSeconds(p);
    map.set(String(p.sourceId), {
      loggedSeconds: logged,
      loggedHours: hoursOf(logged),
      budgetSeconds: budgetSec,
      budgetHours: budgetSec > 0 ? hoursOf(budgetSec) : null,
      unbilledSeconds: Number(t.unbilledLoggedSeconds ?? 0) || 0,
      // Valued on the server with the shared rate rule (src/shared/time-rates.ts), like the dashboard.
      unbilledAmount: Number(t.unbilledAmount ?? 0) || 0,
      billedSeconds: Number(t.billedSeconds ?? 0) || 0,
      entryCount: Number(t.entryCount ?? 0) || 0,
    });
  }
  return map;
}

/** The list table counts 1 as archived and 2 as deleted; the API uses 2 archived, 1 deleted. */
function projectTableVisibility(p: GenericRow): number {
  const v = Number((p as { visibilityState?: number | null }).visibilityState ?? 0);
  return v === 2 ? 1 : v === 1 ? 2 : 0;
}

/** The project's billing status in words: "Partially Billed", not "partially_billed" (#684). */
export function billedStatusLabel(status: unknown): string {
  const s = String(status ?? "").toLowerCase();
  if (s === "billed") return "Billed";
  if (s === "partially_billed") return "Partially Billed";
  return "Unbilled";
}

function HoursProgressBar({ stats }: { stats: ProjectStats }) {
  const { loggedHours, budgetHours } = stats;
  const hasBudget = budgetHours !== null && budgetHours > 0;
  const overBudget = hasBudget && loggedHours > budgetHours;
  const pct = hasBudget ? Math.min(100, Math.max(6, (loggedHours / budgetHours) * 100)) : 0;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 5, minWidth: 115 }}>
      <div
        style={{
          width: 98,
          height: 6,
          borderRadius: 999,
          background: "var(--surface-muted)",
          overflow: "hidden",
        }}
      >
        {hasBudget && (
          <div
            style={{
              width: `${pct}%`,
              height: "100%",
              borderRadius: 999,
              background: overBudget ? "var(--red)" : "var(--green)",
              transition: "width 0.2s",
            }}
          />
        )}
      </div>
      <div style={{ fontSize: 12.5, color: "var(--text-muted)", lineHeight: 1.2 }}>
        {hasBudget
          ? `${loggedHours} of ${budgetHours} ${budgetHours === 1 ? "hour" : "hours"}`
          : `${loggedHours} ${loggedHours === 1 ? "hour" : "hours"}`}
      </div>
    </div>
  );
}

export function ProjectsPage() {
  const navigate = useNavigate();
  const toast = useToast();
  // Employees and contractors work on their assigned projects but don't add new ones.
  const canList = useCanRequest();
  const canAddProject = canList("POST", "/api/resources/projects");
  const canCreateInvoices = canList("POST", "/api/resources/invoices");
  const canManageTeamMembers = canList("POST", "/api/team-members");
  // Archived and deleted projects too, for the archived/deleted views (the table filters by visibility).
  const projects = useResourceList<GenericRow>("projects", undefined, {
    list: { includeArchived: true, includeDeleted: true },
  });
  const services = useResourceList<GenericRow>("services");
  // Generate Invoice opens the review (date range, projects, expenses, format) for this project.
  const canReviewInvoice = useCanReviewTimeInvoice();
  const [reviewProject, setReviewProject] = useState<GenericRow | null>(null);
  const delProject = useDeleteResource("projects");
  const updateProject = useUpdateResource("projects");
  const createProject = useCreateResource("projects");
  const createTimeEntry = useCreateResource("timeEntries");
  const today = useToday();
  const baseCurrency = useBaseCurrency();
  const internalLabel = useInternalLabel();
  const currentUser = useCurrentUser();
  const timeLog = useTimeLogMembers();
  const userNames = useUserNameMap();
  const invoicing = useProjectInvoicing({
    services: services.data,
    baseCurrency,
    today,
    toast,
  });

  const [createMenuOpen, setCreateMenuOpen] = useState(false);
  const createMenuMenuRef = useMenuDismiss(createMenuOpen, () => setCreateMenuOpen(false));
  const [dateFilterOpen, setDateFilterOpen] = useState(false);
  const dateFilterMenuRef = useMenuDismiss(dateFilterOpen, () => setDateFilterOpen(false));
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [logTimeProject, setLogTimeProject] = useState<GenericRow | null>(null);
  const [logDuration, setLogDuration] = useState("");
  const [logServiceId, setLogServiceId] = useState("");
  const [logNote, setLogNote] = useState("");
  const [logDate, setLogDate] = useState("");
  const [logMemberId, setLogMemberId] = useState("");
  const [logBillable, setLogBillable] = useState(true);

  const rows = useMemo(() => projects.data ?? [], [projects.data]);
  // The projects' clients only (names and currencies), never every client (#492).
  const projectClients = useClientsByIds(useMemo(() => rows.map(projectClientId), [rows]));
  const clientById = useMemo(
    () => new Map((projectClients.data ?? []).map((c) => [c.sourceId, c])),
    [projectClients.data],
  );
  const names = useMemo(() => clientNameMap(projectClients.data), [projectClients.data]);
  const statsMap = useMemo(() => computeProjectStatsMap(rows), [rows]);

  const clientName = (p: GenericRow) => {
    if (projectIsInternal(p)) return internalLabel;
    const cid = projectClientId(p);
    if (!cid) return internalLabel;
    return names.get(cid) ?? (p.clientName || "Unknown client");
  };

  const projectManagerName = (p: GenericRow) => {
    const r = projRaw(p);
    const id = projectManagerId(p);
    if (id && userNames.has(id)) return userNames.get(id) as string;
    if (r.project_manager_name) return String(r.project_manager_name);
    return memberDisplayName(userNames, currentUser, id, p.projectManagerName);
  };

  const dateFilteredRows = useMemo(() => {
    if (!dateFrom && !dateTo) return rows;
    return rows.filter((p) => {
      const r = projRaw(p);
      const d = String(r.due_date ?? p.dueDate ?? r.created_at ?? p.startDate ?? "").slice(0, 10);
      if (!d) return true;
      if (dateFrom && d < dateFrom) return false;
      if (dateTo && d > dateTo) return false;
      return true;
    });
  }, [rows, dateFrom, dateTo]);

  const duplicateProject = async (p: GenericRow) => {
    try {
      await createProject.mutateAsync({
        title: `${p.title ?? "Project"} (Copy)`,
        description: projectDescription(p),
        clientSourceId: projectIsInternal(p) ? null : projectClientId(p) || null,
        internal: projectIsInternal(p),
        projectType: projectIsFlatRate(p) ? "fixed_price" : "hourly_rate",
        billingMethod:
          (p as unknown as { billingMethod?: string | null }).billingMethod ?? undefined,
        fixedPriceAmount: projectFixedPrice(p) || undefined,
        rateAmount: projectHourlyRate(p) || undefined,
        budget: projectBudgetSeconds(p) || undefined,
        dueDate: projectDueDate(p) || undefined,
        serviceIds: projectServiceIds(p),
      });
      toast(`Duplicated "${p.title}"`, "success");
    } catch (err) {
      toast(
        `Could not duplicate project: ${err instanceof Error ? err.message : String(err)}`,
        "error",
      );
    }
  };

  const archiveProject = async (p: GenericRow) => {
    try {
      await updateProject.mutateAsync({ sourceId: p.sourceId, body: { visibilityState: 2 } });
      toast(`Archived "${p.title}"`, "success");
    } catch (err) {
      toast(
        `Could not archive project: ${err instanceof Error ? err.message : String(err)}`,
        "error",
      );
    }
  };

  const restoreProject = async (p: GenericRow) => {
    try {
      await updateProject.mutateAsync({ sourceId: p.sourceId, body: { visibilityState: 0 } });
      toast(`Restored "${p.title}"`, "success");
    } catch (err) {
      toast(
        `Could not restore project: ${err instanceof Error ? err.message : String(err)}`,
        "error",
      );
    }
  };

  const generateInvoice = async (p: GenericRow) => {
    if (canReviewInvoice && projectClientId(p) && !projectIsInternal(p)) {
      setReviewProject(p);
      return;
    }
    const id = await invoicing.generate(p);
    if (!id) return;
    if (canList("GET", `/api/resources/invoices/${id}`)) {
      navigate({ to: "/invoices/$invoiceId", params: (pp) => ({ ...pp, invoiceId: id }) });
    } else {
      toast("An owner or admin can review and send the draft invoice.", "default");
    }
  };

  const openLogTime = (p: GenericRow) => {
    setLogDate(today);
    setLogDuration("");
    setLogServiceId("");
    setLogNote("");
    setLogMemberId(currentUser.id);
    // Time on a flat-rate project starts Non-Billable: the flat price bills the project (#305, #343).
    setLogBillable(!projectIsFlatRate(p));
    setLogTimeProject(p);
  };

  const handleSaveQuickLogTime = async () => {
    if (!logTimeProject) return;
    const sec = parseDurationInput(logDuration);
    if (sec <= 0) {
      toast("Enter a duration greater than zero (e.g. 1:30)", "error");
      return;
    }
    const date = logDate || today;
    const cid = projectClientId(logTimeProject);
    try {
      await createTimeEntry.mutateAsync({
        clientSourceId: cid || null,
        projectSourceId: logTimeProject.sourceId,
        serviceSourceId: logServiceId || null,
        duration: sec,
        note: logNote,
        billable: logBillable,
        billed: false,
        isLogged: true,
        identitySourceId: (timeLog.canPick && logMemberId) || currentUser.id || null,
        startedAt: `${date}T12:00:00`,
      });
    } catch (err) {
      toast(`Could not log time: ${err instanceof Error ? err.message : String(err)}`, "error");
      return;
    }
    toast(`Logged ${formatDuration(sec)} to ${logTimeProject.title}`, "success");
    setLogTimeProject(null);
    setLogNote("");
  };

  const columns: ListColumn<GenericRow>[] = [
    {
      key: "name",
      header: "Project Name",
      subHeader: "Client",
      sortable: true,
      sortValue: (p) => (p.title ?? "").toLowerCase(),
      render: (p) => (
        <StackedCell
          primary={
            <span
              style={{
                borderBottom: "1px dashed var(--text-muted)",
                paddingBottom: 1,
                fontWeight: 500,
                color: "var(--ui-navy)",
              }}
            >
              {p.title ?? "Untitled"}
            </span>
          }
          secondary={clientName(p)}
        />
      ),
    },
    {
      key: "manager",
      header: "Project Manager",
      sortable: true,
      sortValue: (p) => projectManagerName(p),
      render: (p) => (
        <span style={{ color: "var(--text)", fontSize: 13.5 }}>{projectManagerName(p)}</span>
      ),
    },
    {
      key: "hours",
      header: "Hours Logged",
      sortable: true,
      sortValue: (p) => statsMap.get(String(p.sourceId))?.loggedSeconds ?? 0,
      render: (p) => {
        const st = statsMap.get(String(p.sourceId)) ?? {
          loggedSeconds: 0,
          loggedHours: 0,
          budgetSeconds: 0,
          budgetHours: null,
          unbilledSeconds: 0,
          unbilledAmount: 0,
          billedSeconds: 0,
          entryCount: 0,
        };
        return <HoursProgressBar stats={st} />;
      },
    },
    {
      key: "unbilled",
      header: "Unbilled Hours / Amount",
      subHeader: "Last Invoice",
      sortable: true,
      sortValue: (p) => statsMap.get(String(p.sourceId))?.unbilledSeconds ?? 0,
      render: (p) => {
        const st = statsMap.get(String(p.sourceId));
        const unbilledSec = st?.unbilledSeconds ?? 0;
        const unbilledAmt = st?.unbilledAmount ?? 0;
        return (
          <div>
            <div style={{ fontWeight: 500, color: "var(--ui-navy)", fontSize: 14 }}>
              {formatDuration(unbilledSec)}
              {unbilledAmt > 0
                ? ` (${money(unbilledAmt, clientById.get(projectClientId(p))?.currencyCode || baseCurrency)})`
                : ""}
            </div>
          </div>
        );
      },
    },
    {
      key: "due",
      header: "Due Date",
      num: true,
      sortable: true,
      sortValue: (p) => projectDueDate(p) || String(p.endDate ?? ""),
      render: (p) => {
        const d = projectDueDate(p) || p.endDate;
        return <span className="muted">{d ? formatDate(d) : "—"}</span>;
      },
    },
  ];

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Projects</h1>
        </div>
        <div className="actions">
          {canAddProject && (
            <div ref={createMenuMenuRef} className="dropdown" style={{ position: "relative" }}>
              <div className="btn-split">
                <button
                  type="button"
                  aria-expanded={createMenuOpen}
                  onClick={() => setCreateMenuOpen((v) => !v)}
                >
                  Create New…
                </button>
                <button
                  type="button"
                  className="split-caret"
                  aria-label="Project type options"
                  aria-expanded={createMenuOpen}
                  onClick={() => setCreateMenuOpen((v) => !v)}
                >
                  <ChevronDown size={16} />
                </button>
              </div>
              {createMenuOpen && (
                <div
                  className="menu"
                  style={{ width: 280, padding: 8 }}
                  onClick={() => setCreateMenuOpen(false)}
                >
                  <button
                    type="button"
                    onClick={() => {
                      navigate({ to: "/projects/new", search: { type: "hourly_rate" } as never });
                    }}
                    style={{ flexDirection: "column", alignItems: "flex-start", gap: 2 }}
                  >
                    <strong style={{ fontSize: 14, color: "var(--ui-navy)" }}>
                      Hourly Project
                    </strong>
                    <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
                      I’m charging by the hour for this project
                    </span>
                  </button>
                  <div className="sep" />
                  <button
                    type="button"
                    onClick={() => {
                      navigate({ to: "/projects/new", search: { type: "fixed_price" } as never });
                    }}
                    style={{ flexDirection: "column", alignItems: "flex-start", gap: 2 }}
                  >
                    <strong style={{ fontSize: 14, color: "var(--ui-navy)" }}>
                      Flat Rate Project
                    </strong>
                    <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
                      I’m charging a flat rate for this project
                    </span>
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {canAddProject || canManageTeamMembers || canCreateInvoices ? (
        <OnboardingBanner
          storageKey="projects-v1"
          headline="Scope Projects, Track Time and Get Paid Accurately"
          // Only the steps this role can take (#758).
          columns={[
            ...(canAddProject
              ? [
                  {
                    illustration: "project-flask" as const,
                    title: "Get Started with Projects",
                    description: "Set the budget for the project and track time against it.",
                    ctaLabel: "Create a Project",
                    onCtaClick: () => navigate({ to: "/projects/new" }),
                  },
                ]
              : []),
            ...(canManageTeamMembers
              ? [
                  {
                    illustration: "project-team" as const,
                    title: "Assign a Project Manager",
                    description:
                      "Bring your team on board and choose who's responsible for keeping an eye on project progress.",
                    ctaLabel: "Manage Team",
                    onCtaClick: () => navigate({ to: "/team-members" }),
                  },
                ]
              : []),
            ...(canCreateInvoices
              ? [
                  {
                    illustration: "project-bill" as const,
                    title: "Easily Bill Your Client",
                    description:
                      "Create invoices in a few clicks to bill your client for time and expenses",
                    ctaLabel: "Invoice Tracked Time",
                    onCtaClick: () => navigate({ to: "/time-tracking" }),
                  },
                ]
              : []),
          ]}
        />
      ) : null}

      <DataTable
        title="All Projects"
        resourceLabel="Projects"
        rows={dateFilteredRows}
        columns={columns}
        rowKey={(p) => p.sourceId}
        onRowClick={(p) =>
          navigate({
            to: "/projects/$projectId",
            params: (prev) => ({ ...prev, projectId: p.sourceId }),
          })
        }
        searchPlaceholder="Search"
        headerRightExtra={
          <div ref={dateFilterMenuRef} style={{ position: "relative" }}>
            <button
              type="button"
              className="btn sm"
              style={{
                borderRadius: 999,
                height: 36,
                padding: "0 14px",
                borderColor: dateFrom || dateTo ? "var(--accent)" : "var(--border-strong)",
                background: dateFrom || dateTo ? "var(--accent-soft)" : "var(--surface)",
                color: dateFrom || dateTo ? "var(--accent)" : "var(--text)",
              }}
              aria-expanded={dateFilterOpen}
              onClick={() => setDateFilterOpen((v) => !v)}
              title="Choose a Date Range"
            >
              <Calendar size={14} />
              <span>
                {dateFrom || dateTo
                  ? `${dateFrom || "Start"} – ${dateTo || "End"}`
                  : "Choose a Date Range"}
              </span>
              <ChevronDown size={13} />
            </button>
            {dateFilterOpen && (
              <div
                className="menu"
                style={{ right: 0, top: "calc(100% + 6px)", width: 280, padding: 14 }}
              >
                <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 10 }}>
                  Filter by Due / Start Date
                </div>
                <div className="field" style={{ marginBottom: 8 }}>
                  <label>Start Date</label>
                  <DatePicker
                    aria-label="Start Date"
                    value={dateFrom}
                    onChange={(v) => setDateFrom(v)}
                  />
                </div>
                <div className="field" style={{ marginBottom: 12 }}>
                  <label>End Date</label>
                  <DatePicker aria-label="End Date" value={dateTo} onChange={(v) => setDateTo(v)} />
                </div>
                <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                  <button
                    type="button"
                    className="btn sm"
                    style={{ width: "auto" }}
                    onClick={() => {
                      setDateFrom("");
                      setDateTo("");
                      setDateFilterOpen(false);
                    }}
                  >
                    Clear
                  </button>
                  <button
                    type="button"
                    className="btn primary sm"
                    style={{ width: "auto" }}
                    onClick={() => setDateFilterOpen(false)}
                  >
                    Apply
                  </button>
                </div>
              </div>
            )}
          </div>
        }
        filterPredicate={(p, q) =>
          [p.title, clientName(p), projectManagerName(p)].some((v) => v?.toLowerCase().includes(q))
        }
        filterFields={[
          {
            key: "client",
            label: "Client",
            type: "text",
            placeholder: "e.g. Acme Inc. or Internal",
            match: (p, val) => clientName(p).toLowerCase().includes(val.toLowerCase()),
          },
          {
            key: "budgetStatus",
            label: "Budget Status",
            type: "select",
            options: ["Over Budget", "Within Budget", "No Budget"],
            match: (p, val) => {
              const st = statsMap.get(String(p.sourceId));
              if (!st) return false;
              if (val === "Over Budget")
                return st.budgetHours !== null && st.loggedHours > st.budgetHours;
              if (val === "Within Budget")
                return st.budgetHours !== null && st.loggedHours <= st.budgetHours;
              if (val === "No Budget") return st.budgetHours === null;
              return true;
            },
          },
        ]}
        // Employees and contractors view their projects and track time; editing, archiving and
        // deleting are for roles that see every project (#681).
        onEditRow={
          canAddProject
            ? (p) =>
                navigate({
                  to: "/projects/$projectId/edit",
                  params: (pp) => ({ ...pp, projectId: p.sourceId }),
                })
            : undefined
        }
        onDuplicateRow={canAddProject ? duplicateProject : undefined}
        onArchiveRow={canAddProject ? archiveProject : undefined}
        onDeleteRow={
          canAddProject
            ? async (p) => {
                if (
                  !window.confirm(
                    `Delete project "${p.title ?? "Untitled"}"? You can restore it later from the deleted view.`,
                  )
                )
                  return;
                try {
                  await delProject.mutateAsync(p.sourceId);
                  toast(`Deleted "${p.title}"`, "success");
                } catch (err) {
                  toast(
                    `Could not delete project: ${err instanceof Error ? err.message : String(err)}`,
                    "error",
                  );
                }
              }
            : undefined
        }
        onBulkDelete={
          canAddProject
            ? async (rows) => {
                if (
                  !window.confirm(
                    `Delete ${rows.length} project(s)? You can restore them later from the deleted view.`,
                  )
                )
                  return;
                const results = await Promise.allSettled(
                  rows.map((p) => delProject.mutateAsync(p.sourceId)),
                );
                const failed = results.filter((r) => r.status === "rejected").length;
                if (failed)
                  toast(`Deleted ${rows.length - failed} project(s); ${failed} failed`, "error");
                else toast(`Deleted ${rows.length} project(s)`, "success");
              }
            : undefined
        }
        getVisibilityState={projectTableVisibility}
        onBulkRestore={
          canAddProject
            ? async (rows) => {
                for (const p of rows) await restoreProject(p);
              }
            : undefined
        }
        moreRowActions={[
          {
            label: "Restore",
            icon: <RotateCcw size={14} />,
            isVisible: (p) => canAddProject && projectTableVisibility(p) !== 0,
            onClick: restoreProject,
          },
          {
            label: "Log Time",
            icon: <Clock size={14} />,
            isVisible: (p) => projectTableVisibility(p) === 0,
            onClick: openLogTime,
          },
          {
            label: "Generate Invoice",
            icon: <FilePlus size={14} />,
            // Roles with Invoices, and a project's own manager.
            isVisible: (p) =>
              projectTableVisibility(p) === 0 &&
              (canCreateInvoices || (!!currentUser.id && projectManagerId(p) === currentUser.id)),
            onClick: generateInvoice,
          },
        ]}
        loading={projects.isLoading}
        loadError={projects.data ? undefined : projects.error}
        onRetry={() => void projects.refetch()}
        emptyMessage="No projects yet. Use “Create New” to start your first project."
      />

      {/* Quick Log Time Modal */}
      {logTimeProject && (
        <ModalBackdrop
          style={{
            position: "fixed",
            inset: 0,
            background: "var(--scrim)",
            display: "grid",
            placeItems: "center",
            zIndex: 100,
          }}
          onClose={() => setLogTimeProject(null)}
        >
          <DialogBox
            className="card pad"
            onClose={() => setLogTimeProject(null)}
            style={{ width: 460, maxWidth: "calc(100vw - 32px)" }}
          >
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                marginBottom: 16,
              }}
            >
              <h3 style={{ margin: 0, fontSize: 18 }}>Log Time — {logTimeProject.title}</h3>
              <button type="button" className="icon-btn" onClick={() => setLogTimeProject(null)}>
                <X size={16} />
              </button>
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
              <div className="field">
                <label>Date</label>
                <DatePicker aria-label="Date" value={logDate} onChange={(v) => setLogDate(v)} />
              </div>
              <div className="field">
                <label htmlFor="project-log-duration">Duration</label>
                <input
                  id="project-log-duration"
                  className="input"
                  value={logDuration}
                  onChange={(e) => setLogDuration(e.target.value)}
                  placeholder="H:MM"
                />
              </div>
              {timeLog.canPick ? (
                <TeamMemberSelect
                  id="project-log-member"
                  style={{ gridColumn: "1 / -1" }}
                  value={logMemberId || currentUser.id}
                  onChange={setLogMemberId}
                  members={timeLog.members}
                  currentUserId={currentUser.id}
                />
              ) : null}
              <div className="field" style={{ gridColumn: "1 / -1" }}>
                <label htmlFor="project-log-service">Service</label>
                <select
                  id="project-log-service"
                  className="select"
                  value={logServiceId}
                  onChange={(e) => setLogServiceId(e.target.value)}
                >
                  <option value="">
                    {(services.data ?? []).length === 0 ? "No services yet" : "No service"}
                  </option>
                  {servicesForProject(services.data ?? [], logTimeProject, logServiceId).map(
                    (s) => (
                      <option key={s.sourceId} value={s.sourceId}>
                        {s.title ?? s.sourceId}
                      </option>
                    ),
                  )}
                </select>
              </div>
              <div className="field" style={{ gridColumn: "1 / -1" }}>
                <label htmlFor="project-log-note">Note</label>
                <textarea
                  id="project-log-note"
                  className="input"
                  style={{ height: 72, padding: 10 }}
                  placeholder="What did you work on?"
                  value={logNote}
                  onChange={(e) => setLogNote(e.target.value)}
                />
              </div>
            </div>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                marginTop: 16,
              }}
            >
              <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                <input
                  type="checkbox"
                  className="ui-checkbox"
                  checked={logBillable}
                  onChange={(e) => setLogBillable(e.target.checked)}
                />
                <span>Billable</span>
              </label>
              <div style={{ display: "flex", gap: 8 }}>
                <button type="button" className="btn" onClick={() => setLogTimeProject(null)}>
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn primary"
                  onClick={handleSaveQuickLogTime}
                  disabled={createTimeEntry.isPending}
                >
                  Save Entry
                </button>
              </div>
            </div>
          </DialogBox>
        </ModalBackdrop>
      )}
      {reviewProject && (
        <GenerateInvoiceModal
          onClose={() => setReviewProject(null)}
          baseCurrency={baseCurrency}
          project={{
            sourceId: String(reviewProject.sourceId),
            title: reviewProject.title ?? "",
            clientSourceId: projectClientId(reviewProject),
          }}
          refreshKey={projects.dataUpdatedAt}
        />
      )}
    </>
  );
}

type ServiceAmount = { unbilledAmount: number; unratedSeconds: number; billedAmount: number };

/** Services & Rates → Amount: the service's unbilled amount, with what was billed under it. */
function ServiceAmountCell({
  amount,
  flat,
  unbilledSeconds,
  currency,
}: {
  amount: ServiceAmount | undefined;
  flat: boolean;
  unbilledSeconds: number;
  currency: string;
}) {
  const billed = amount?.billedAmount ?? 0;
  const unbilled = flat
    ? "Flat rate"
    : (amount?.unratedSeconds ?? 0) > 0 && !(amount?.unbilledAmount ?? 0)
      ? "Rate not set"
      : unbilledSeconds > 0 || (amount?.unbilledAmount ?? 0) > 0
        ? `${money(amount?.unbilledAmount ?? 0, currency)} unbilled`
        : "—";
  return (
    <StackedCell
      primary={<span style={{ fontWeight: 600 }}>{unbilled}</span>}
      secondary={billed > 0 ? `${money(billed, currency)} billed` : undefined}
    />
  );
}

export function ProjectDetailPage() {
  const w = useEstimateWording();
  const { projectId } = useParams({ from: "/projects/$projectId" });
  const navigate = useNavigate();
  const toast = useToast();
  const { data, isLoading } = useResource<GenericRow>("projects", projectId);
  // Only this project's records (#492).
  const timeEntries = useResourceList<GenericRow>("timeEntries", undefined, {
    list: { projectSourceId: projectId },
  });
  const invoices = useResourceList<InvoiceRow>("invoices", undefined, {
    list: { projectSourceId: projectId },
  });
  const expenses = useExpenses({ projectSourceId: projectId });
  const servicesList = useResourceList<GenericRow>("services");
  const estimates = useResourceList<EstimateRow>("estimates", undefined, {
    list: { projectSourceId: projectId },
  });
  const projectClient = usePickedClient(data?.data ? projectClientId(data.data) : undefined);
  const projectFiles = useDocumentAttachments("project", projectId);
  const can = useCanRequest();
  const canReviewInvoice = useCanReviewTimeInvoice();
  const [reviewOpen, setReviewOpen] = useState(false);

  const createTimeEntry = useCreateResource("timeEntries");
  const deleteTimeEntry = useDeleteResource("timeEntries");
  const mayDeleteEntry = useMayDeleteTimeEntry();
  const createProject = useCreateResource("projects");
  const updateProject = useUpdateResource("projects");
  const delProject = useDeleteResource("projects");
  const today = useToday();
  const baseCurrency = useBaseCurrency();
  const internalLabel = useInternalLabel();
  const currentUser = useCurrentUser();
  const timeLog = useTimeLogMembers();
  const userNames = useUserNameMap();
  const invoicing = useProjectInvoicing({
    services: servicesList.data,
    baseCurrency,
    today,
    toast,
  });

  const [activeTab, setActiveTab] = useState<
    "time" | "services" | "invoices" | "estimates" | "expenses" | "files" | "discussion" | "reports"
  >("time");
  // Services & Rates → a service's row opens the project's time for that service only.
  const [serviceFilter, setServiceFilter] = useState<string | null>(null);
  const weekStart = useBusinessProfile().timeWeekStart ?? 0;
  const [showNewEntry, setShowNewEntry] = useState(false);
  const [newDate, setNewDate] = useState("");
  const [newMemberId, setNewMemberId] = useState("");
  const [showTeamModal, setShowTeamModal] = useState(false);
  const [showRatesModal, setShowRatesModal] = useState(false);
  const [showBudgetsModal, setShowBudgetsModal] = useState(false);
  // Assigning team members edits their team member records: owners and admins.
  const sessionPerms = useSession().state?.permissions;
  const canManageTeam =
    sessionPerms?.modules.teamMembers === true &&
    sessionPerms.capabilities.canEditTeamRoles === true;
  // Team rates in another currency than the project bills in aren't used (#756): say so.
  const teamRates = useProjectTeamRates(projectId, canManageTeam);
  const foreignRates = (teamRates.data?.rows ?? []).filter((r) => r.billableCurrencyMismatch);
  const [newServiceId, setNewServiceId] = useState("");
  const [newNote, setNewNote] = useState("");
  const [newDuration, setNewDuration] = useState("");
  const [newBillable, setNewBillable] = useState(true);

  const serviceNameById = useMemo(() => {
    const m = new Map<string, string>();
    for (const s of servicesList.data ?? []) {
      m.set(String(s.sourceId), s.title ?? String(s.sourceId));
    }
    return m;
  }, [servicesList.data]);

  if (isLoading) return <Loading />;
  if (!data?.data) return <PageHeader title="Project not found" />;

  const project = data.data;
  const r = projRaw(project);
  const clientId = projectClientId(project);
  const currency = projectClient?.currencyCode || baseCurrency;
  const resolvedClientName =
    projectIsInternal(project) || !clientId
      ? internalLabel
      : (projectClient?.name ?? (project.clientName || "Unknown client"));
  const pmId = projectManagerId(project);
  // The project manager and the members assigned to the project, names only (sent by the server).
  const projectTeam = Array.isArray(project.team) ? project.team : [];
  const managerName =
    (pmId && userNames.get(pmId)) ||
    (r.project_manager_name ? String(r.project_manager_name) : "") ||
    memberDisplayName(userNames, currentUser, pmId, project.projectManagerName);

  const effectiveProjectId = String(project.sourceId || projectId);
  const projTimes = (timeEntries.data ?? []).filter(
    (t) => entryProjectId(t) === effectiveProjectId,
  );

  const statsMap = computeProjectStatsMap([project]);
  const stats = statsMap.get(String(project.sourceId)) ?? {
    loggedSeconds: 0,
    loggedHours: 0,
    budgetSeconds: 0,
    budgetHours: null,
    unbilledSeconds: 0,
    unbilledAmount: 0,
    billedSeconds: 0,
    entryCount: 0,
  };

  const serviceBudgets = projectServiceBudgets(project);
  // The project's own services (FreshBooks: added on the project), else every service.
  const pickedServiceIds = projectServiceIds(project);
  const rawServiceById = new Map(
    (Array.isArray(r.services) ? (r.services as Array<Record<string, unknown>>) : []).map((s) => [
      String(s.id),
      s,
    ]),
  );
  const projectServices: Array<{ id: number | string; name: string; billable?: boolean }> =
    pickedServiceIds.length > 0
      ? pickedServiceIds.map((id) => ({
          id,
          name:
            serviceNameById.get(id) ||
            String(rawServiceById.get(id)?.name ?? "") ||
            `Service ${id}`,
          billable: rawServiceById.get(id)?.billable !== false,
        }))
      : servicesForProject(servicesList.data ?? [], project).map((s) => ({
          id: s.sourceId,
          name: s.title ?? s.sourceId,
          billable: true,
        }));
  const serviceTime = timeByService(projTimes);
  // Each service's unbilled and billed amounts, valued on the server (#609).
  const serviceAmounts = ((project as unknown as { serviceAmounts?: unknown }).serviceAmounts ??
    {}) as Record<string, ServiceAmount>;
  const shownTimes =
    serviceFilter === null
      ? projTimes
      : projTimes.filter((t) => entryServiceId(t) === serviceFilter);
  const serviceFilterName =
    serviceFilter === null
      ? ""
      : serviceFilter === ""
        ? "No service"
        : (serviceNameById.get(serviceFilter) ?? `Service ${serviceFilter}`);
  // Members who see only their assigned projects (employees, contractors) view them and track
  // time; their settings are for owners, admins, managers and the project's own manager (#681).
  const changesSettings =
    can("POST", "/api/resources/projects") || (!!currentUser.id && pmId === currentUser.id);
  const canEditServices =
    changesSettings &&
    can("PUT", `/api/resources/projects/${String(project.sourceId || projectId)}`);

  // Only invoices billed from this project's time (or explicitly linked to the project).
  const projInvoiceIds = new Set(
    projTimes
      .map((t) => String(t.invoiceSourceId ?? (t.rawJson as Raw)?.invoice_id ?? ""))
      .filter(Boolean),
  );
  const projInvoices = (invoices.data ?? []).filter(
    (inv) =>
      projInvoiceIds.has(String(inv.sourceId)) ||
      String((inv.rawJson as Raw)?.project_id ?? "") === effectiveProjectId,
  );

  // Estimates converted to (or assigned to) this project.
  const projEstimates = (estimates.data ?? []).filter(
    (est) =>
      String((est as unknown as { projectSourceId?: string | null }).projectSourceId ?? "") ===
        effectiveProjectId && Number((est as unknown as Raw).visibilityState ?? 0) !== 1,
  );
  const showEstimates = can("GET", "/api/resources/estimates");
  const clientAccess = Boolean((project as unknown as { clientAccess?: boolean }).clientAccess);

  // /api/expenses returns raw table rows: the project is in the project_source_id column.
  const projExpenses = (expenses.data ?? []).filter((exp) => {
    const pid = (exp as { project_source_id?: string | null }).project_source_id;
    return Boolean(effectiveProjectId) && String(pid ?? "") === effectiveProjectId;
  });

  // Each invoice in its own currency (#682), the project's currency first.
  const billedByCurrency = projectBilledByCurrency(project, currency);
  const isFlatRate = projectIsFlatRate(project);
  const rateOrPrice = isFlatRate ? projectFixedPrice(project) : projectHourlyRate(project);
  const billingMethod = String(
    (project as unknown as { billingMethod?: string | null }).billingMethod ??
      r.billing_method ??
      (isFlatRate ? "flat_rate" : "hourly_rate"),
  );
  const description = projectDescription(project);
  const dueDate = projectDueDate(project);
  // Archived (2) and deleted (1) projects take no new time (#343): restore them first.
  const visibility = projectTableVisibility(project);
  const canEditProject =
    changesSettings && can("PUT", `/api/resources/projects/${effectiveProjectId}`);
  const canDeleteProject =
    changesSettings && can("DELETE", `/api/resources/projects/${effectiveProjectId}`);
  const canDuplicateProject = can("POST", "/api/resources/projects");

  const openExpense = (exp: ExpenseRow) => {
    const id = String(exp.sourceId ?? exp.source_id ?? "");
    if (id) navigate({ to: "/expenses/$expenseId", params: (pp) => ({ ...pp, expenseId: id }) });
  };

  // Duplicate, Archive / Restore and Delete on the project itself, as on the Projects list (#343).
  const duplicateThisProject = async () => {
    try {
      const copy = (await createProject.mutateAsync({
        title: `${project.title ?? "Project"} (Copy)`,
        description,
        clientSourceId: projectIsInternal(project) ? null : clientId || null,
        internal: projectIsInternal(project),
        projectType: isFlatRate ? "fixed_price" : "hourly_rate",
        billingMethod:
          (project as unknown as { billingMethod?: string | null }).billingMethod ?? undefined,
        fixedPriceAmount: projectFixedPrice(project) || undefined,
        rateAmount: projectHourlyRate(project) || undefined,
        budget: projectBudgetSeconds(project) || undefined,
        dueDate: dueDate || undefined,
        // The server copies the expense markup, service budgets, team and team rates (#615).
        duplicateOf: effectiveProjectId,
        serviceIds: projectServiceIds(project),
      })) as { data?: { sourceId?: string } } | undefined;
      toast(`Duplicated "${project.title}"`, "success");
      // Opens the copy, so it's clear the click worked (#684).
      const copyId = copy?.data?.sourceId;
      if (copyId)
        navigate({
          to: "/projects/$projectId",
          params: (pp) => ({ ...pp, projectId: String(copyId) }),
        });
    } catch (err) {
      toast(
        `Could not duplicate project: ${err instanceof Error ? err.message : String(err)}`,
        "error",
      );
    }
  };
  const setProjectVisibility = async (visibilityState: 0 | 2) => {
    try {
      await updateProject.mutateAsync({ sourceId: effectiveProjectId, body: { visibilityState } });
      toast(`${visibilityState === 0 ? "Restored" : "Archived"} "${project.title}"`, "success");
    } catch (err) {
      toast(
        `Could not ${visibilityState === 0 ? "restore" : "archive"} project: ${err instanceof Error ? err.message : String(err)}`,
        "error",
      );
    }
  };
  const deleteThisProject = async () => {
    if (
      !window.confirm(
        `Delete project "${project.title ?? "Untitled"}"? You can restore it later from the deleted view.`,
      )
    )
      return;
    try {
      await delProject.mutateAsync(effectiveProjectId);
      toast(`Deleted "${project.title}"`, "success");
      navigate({ to: "/projects" });
    } catch (err) {
      toast(
        `Could not delete project: ${err instanceof Error ? err.message : String(err)}`,
        "error",
      );
    }
  };

  const handleAddInlineTime = async () => {
    const sec = parseDurationInput(newDuration);
    if (sec <= 0) {
      toast("Enter a duration greater than zero (e.g. 1:30)", "error");
      return;
    }
    const date = newDate || today;
    try {
      await createTimeEntry.mutateAsync({
        clientSourceId: clientId || null,
        projectSourceId: effectiveProjectId,
        serviceSourceId: newServiceId || null,
        duration: sec,
        note: newNote,
        billable: newBillable,
        billed: false,
        isLogged: true,
        identitySourceId: (timeLog.canPick && newMemberId) || currentUser.id || null,
        startedAt: `${date}T12:00:00`,
      });
    } catch (err) {
      toast(`Could not log time: ${err instanceof Error ? err.message : String(err)}`, "error");
      return;
    }
    toast(`Logged ${formatDuration(sec)} to ${project.title}`, "success");
    setNewNote("");
    setNewDuration("");
    setShowNewEntry(false);
  };

  // Roles with Invoices, and this project's manager (FreshBooks: a project manager generates
  // invoices for their project). A manager without Invoices stays here: the draft is for an owner
  // or admin to review and send.
  const canInvoice =
    can("POST", "/api/resources/invoices") || Boolean(pmId && pmId === currentUser.id);
  const handleGenerateInvoice = async () => {
    if (canReviewInvoice && clientId && !projectIsInternal(project)) {
      setReviewOpen(true);
      return;
    }
    const invId = await invoicing.generate(project, projTimes);
    if (!invId) return;
    if (can("GET", `/api/resources/invoices/${invId}`)) {
      navigate({ to: "/invoices/$invoiceId", params: (pp) => ({ ...pp, invoiceId: invId }) });
    } else {
      toast("An owner or admin can review and send the draft invoice.", "default");
    }
  };

  // FreshBooks' overview: unbilled expenses and the days until the project is due (#343).
  const unbilledExpenseRows = projExpenses.filter(
    (e) =>
      isUnbilledBillableExpense(e as unknown as ProjectExpenseRow) &&
      String(e.currency_code || e.currencyCode || currency).toUpperCase() ===
        currency.toUpperCase(),
  );
  const unbilledExpenseTotal = unbilledExpenseRows.reduce(
    (sum, e) => addMoney(sum, expenseBilledAmount(e as unknown as ProjectExpenseRow, currency)),
    0,
  );
  // Reports → Profitability: the project's expenses in its currency (as billed to the client).
  const projExpensesInCurrency = projExpenses.filter(
    (e) =>
      String(e.currency_code || e.currencyCode || currency).toUpperCase() ===
      currency.toUpperCase(),
  );
  const projExpenseTotal = projExpensesInCurrency.reduce(
    (sum, e) => addMoney(sum, Number(e.amount ?? 0) || 0),
    0,
  );
  const projExpenseCount = projExpensesInCurrency.length;
  const daysUntilDue = dueDate ? daysBetween(today, String(dueDate).slice(0, 10)) : null;

  const hasBudget = stats.budgetHours !== null && stats.budgetHours > 0;
  const overBudget = hasBudget && stats.loggedHours > (stats.budgetHours ?? 0);

  return (
    <>
      <PageHeader
        title={project.title ?? "Project"}
        description={
          managerName
            ? `${resolvedClientName} · Project Manager: ${managerName}`
            : resolvedClientName
        }
        back={
          <button className="back-link" onClick={() => navigate({ to: "/projects" })}>
            <ArrowLeft size={15} /> Projects
          </button>
        }
        actions={
          <>
            {visibility === 0 ? (
              <button
                type="button"
                className="btn"
                onClick={() => {
                  setActiveTab("time");
                  setNewDate((d) => d || today);
                  // Flat-rate time starts Non-Billable: the flat price bills the project (#343).
                  if (!showNewEntry) setNewBillable(!isFlatRate);
                  setShowNewEntry(true);
                }}
              >
                <Clock size={15} /> Log Time
              </button>
            ) : null}
            {canDuplicateProject ? (
              <button
                type="button"
                className="btn"
                onClick={duplicateThisProject}
                disabled={createProject.isPending}
              >
                Duplicate
              </button>
            ) : null}
            {canEditProject ? (
              visibility === 0 ? (
                <button
                  type="button"
                  className="btn"
                  onClick={() => void setProjectVisibility(2)}
                  disabled={updateProject.isPending}
                >
                  Archive
                </button>
              ) : (
                <button
                  type="button"
                  className="btn"
                  onClick={() => void setProjectVisibility(0)}
                  disabled={updateProject.isPending}
                >
                  <RotateCcw size={15} /> Restore
                </button>
              )
            ) : null}
            {canDeleteProject && visibility !== 1 ? (
              <button
                type="button"
                className="btn danger"
                onClick={() => void deleteThisProject()}
                disabled={delProject.isPending}
              >
                <Trash2 size={15} /> Delete
              </button>
            ) : null}
            {canEditProject ? (
              <button
                type="button"
                className="btn"
                onClick={() =>
                  navigate({
                    to: "/projects/$projectId/edit",
                    params: (p) => ({ ...p, projectId }),
                  })
                }
              >
                <Edit2 size={15} /> Edit Project
              </button>
            ) : null}
            {canInvoice ? (
              <button
                type="button"
                className="btn primary"
                onClick={handleGenerateInvoice}
                disabled={invoicing.busy}
              >
                <FilePlus size={15} /> Generate Invoice
              </button>
            ) : null}
          </>
        }
      />

      {/* Project Overview KPI Cards */}
      <div className="grid cols-4 mb">
        <div className="card stat-card">
          <div className="label">Hours Logged vs. Budget</div>
          <div
            className="value"
            style={{
              fontSize: 22,
              color: overBudget ? "var(--red)" : "var(--ui-navy)",
              marginTop: 6,
            }}
          >
            {hasBudget
              ? `${stats.loggedHours} of ${stats.budgetHours} hrs`
              : `${stats.loggedHours} hrs`}
          </div>
          <div style={{ marginTop: 8 }}>
            <HoursProgressBar stats={stats} />
          </div>
        </div>

        <div className="card stat-card">
          <div className="label">Unbilled Time</div>
          <div className="value" style={{ fontSize: 22, marginTop: 6 }}>
            {formatDuration(stats.unbilledSeconds)}
          </div>
          <div className="detail" style={{ marginTop: 6 }}>
            {isFlatRate ? "Flat rate" : `${money(stats.unbilledAmount, currency)} unbilled`} ·{" "}
            {formatDuration(stats.billedSeconds)} billed
          </div>
          <div className="detail" style={{ marginTop: 2 }}>
            Unbilled expenses: {money(unbilledExpenseTotal, currency)}
            {unbilledExpenseRows.length ? ` (${unbilledExpenseRows.length})` : ""}
          </div>
        </div>

        <div className="card stat-card">
          <div className="label">Billed Amount</div>
          <div className="value" style={{ fontSize: 22, marginTop: 6 }}>
            {billedByCurrency.length
              ? billedByCurrency.map((b) => money(b.amount, b.currency)).join(" + ")
              : money(0, currency)}
          </div>
          <div style={{ marginTop: 8 }}>
            <StatusBadge status={billedStatusLabel(r.billed_status)} />
          </div>
        </div>

        <div className="card stat-card">
          <div className="label">Billing Method & Rate</div>
          <div className="value" style={{ fontSize: 20, color: "var(--ui-navy)", marginTop: 6 }}>
            {isFlatRate
              ? rateOrPrice > 0
                ? `${money(rateOrPrice, currency)} flat`
                : "Flat rate"
              : normalizeBillingMethod(billingMethod) === "project_rate" && rateOrPrice > 0
                ? `${money(rateOrPrice, currency)}/hr`
                : billingMethodLabel(billingMethod)}
          </div>
          {!isFlatRate && (
            <div className="detail" style={{ marginTop: 2 }}>
              {billingMethodLabel(billingMethod)}
            </div>
          )}
          <div
            className="detail"
            style={{ marginTop: 6, display: "flex", alignItems: "center", gap: 6 }}
          >
            <User size={13} /> {managerName ? `${managerName} · ` : ""}
            {dueDate
              ? `Due ${formatDate(dueDate)}${
                  daysUntilDue === null || Number.isNaN(daysUntilDue)
                    ? ""
                    : daysUntilDue > 0
                      ? ` · ${daysUntilDue} day${daysUntilDue === 1 ? "" : "s"} left`
                      : daysUntilDue === 0
                        ? " · due today"
                        : ` · ${-daysUntilDue} day${daysUntilDue === -1 ? "" : "s"} overdue`
                }`
              : "Ongoing"}
          </div>
        </div>
      </div>

      {projectTeam.length || canManageTeam ? (
        <section className="card pad mb" aria-label="Project team">
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              gap: 8,
              marginBottom: 6,
            }}
          >
            <h2 style={{ margin: 0, fontSize: 17 }}>Team</h2>
            {canManageTeam ? (
              <div style={{ display: "flex", gap: 6 }}>
                <button type="button" className="btn sm" onClick={() => setShowRatesModal(true)}>
                  Team Rates
                </button>
                <button type="button" className="btn sm" onClick={() => setShowTeamModal(true)}>
                  <Users size={14} /> Manage Team
                </button>
              </div>
            ) : null}
          </div>
          <p className="muted" style={{ margin: 0 }}>
            {projectTeam.length
              ? projectTeam.map((m) => m.name).join(", ")
              : "No team members on this project yet."}
          </p>
          {foreignRates.length ? (
            <p role="alert" style={{ margin: "6px 0 0", fontSize: 13, color: "var(--danger)" }}>
              {foreignRates.map((r) => r.name).join(", ")}
              {foreignRates.length === 1 ? " has a rate" : " have rates"} in{" "}
              {foreignRates[0].billableCurrency}, but this project bills in{" "}
              {teamRates.data?.currency}. Rates aren&apos;t converted, so{" "}
              {foreignRates.length === 1 ? "it isn't" : "they aren't"} used: set{" "}
              {foreignRates.length === 1 ? "it" : "them"} in Team Rates.
            </p>
          ) : null}
        </section>
      ) : null}
      {showRatesModal ? (
        <ProjectTeamRatesModal
          projectId={String(project.sourceId)}
          projectTitle={project.title ?? "Project"}
          currency={baseCurrency}
          onClose={() => setShowRatesModal(false)}
        />
      ) : null}
      {showBudgetsModal ? (
        <ServiceBudgetsModal
          project={project}
          services={projectServices.map((s) => ({ id: String(s.id), name: s.name }))}
          saving={updateProject.isPending}
          onClose={() => setShowBudgetsModal(false)}
          onSave={async (serviceBudgets) => {
            try {
              await updateProject.mutateAsync({
                sourceId: effectiveProjectId,
                body: { serviceBudgets },
              });
              toast("Service budgets saved", "success");
              setShowBudgetsModal(false);
            } catch (err) {
              toast(err instanceof Error ? err.message : "Service budgets not saved", "error");
            }
          }}
        />
      ) : null}
      {showTeamModal ? (
        <ProjectTeamModal
          projectId={String(project.sourceId)}
          projectTitle={project.title ?? "Project"}
          projectManagerId={pmId}
          onClose={() => setShowTeamModal(false)}
        />
      ) : null}

      <HoursLoggedChart entries={projTimes} weekStart={weekStart} />

      {description ? (
        <section className="card pad mb">
          <h2 style={{ marginTop: 0, marginBottom: 6, fontSize: 17 }}>Project Description</h2>
          <p className="muted" style={{ margin: 0 }}>
            {description}
          </p>
        </section>
      ) : null}

      {/* The agreements linked to this project (#478); nothing for members without Estimates. */}
      <LinkedAgreements
        filter={{ projectSourceId: effectiveProjectId }}
        style={{ marginTop: 0, marginBottom: 18 }}
      />

      <FolderSubTabs
        value={activeTab}
        onChange={setActiveTab}
        tabs={[
          { value: "time", label: "Time Entries", count: projTimes.length },
          { value: "services", label: "Services & Rates", count: projectServices.length },
          { value: "invoices", label: "Invoices", count: projInvoices.length },
          ...(showEstimates
            ? [{ value: "estimates" as const, label: w("Estimates"), count: projEstimates.length }]
            : []),
          { value: "expenses", label: "Expenses", count: projExpenses.length },
          { value: "files", label: "Files", count: projectFiles.data?.length ?? 0 },
          { value: "discussion", label: "Discussion" },
          { value: "reports", label: "Reports" },
        ]}
      />

      {activeTab === "time" && (
        <section className="card">
          <div className="card-head">
            <h2>
              Time Entries ({shownTimes.length})
              {serviceFilter !== null ? ` · ${serviceFilterName}` : ""}
            </h2>
            {visibility === 0 ? (
              <div className="actions">
                <button
                  type="button"
                  className="btn sm primary"
                  onClick={() => {
                    setNewDate((d) => d || today);
                    if (!showNewEntry) setNewBillable(!isFlatRate);
                    setShowNewEntry((v) => !v);
                  }}
                >
                  <Plus size={14} /> New Time Entry
                </button>
              </div>
            ) : null}
          </div>

          {showNewEntry && visibility === 0 && (
            <div
              style={{
                padding: 16,
                background: "var(--surface-subtle)",
                borderBottom: "1px solid var(--border)",
                display: "grid",
                gridTemplateColumns: `${timeLog.canPick ? "180px " : ""}140px 180px 1fr 110px auto auto`,
                gap: 10,
                alignItems: "end",
              }}
            >
              {timeLog.canPick ? (
                <TeamMemberSelect
                  id="project-new-entry-member"
                  value={newMemberId || currentUser.id}
                  onChange={setNewMemberId}
                  members={timeLog.members}
                  currentUserId={currentUser.id}
                />
              ) : null}
              <div className="field">
                <label>Date</label>
                <DatePicker aria-label="Date" value={newDate} onChange={(v) => setNewDate(v)} />
              </div>
              <div className="field">
                <label htmlFor="project-new-entry-service">Service</label>
                <select
                  id="project-new-entry-service"
                  className="select"
                  value={newServiceId}
                  onChange={(e) => setNewServiceId(e.target.value)}
                >
                  <option value="">No service</option>
                  {projectServices.map((s) => (
                    <option key={String(s.id)} value={String(s.id)}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label htmlFor="project-new-entry-note">Note</label>
                <input
                  id="project-new-entry-note"
                  className="input"
                  placeholder="Add a description of your work…"
                  value={newNote}
                  onChange={(e) => setNewNote(e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="project-new-entry-duration">Duration</label>
                <input
                  id="project-new-entry-duration"
                  className="input"
                  value={newDuration}
                  onChange={(e) => setNewDuration(e.target.value)}
                  placeholder="H:MM"
                />
              </div>
              <label
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 6,
                  height: 36,
                  fontSize: 13,
                }}
              >
                <input
                  type="checkbox"
                  className="ui-checkbox"
                  checked={newBillable}
                  onChange={(e) => setNewBillable(e.target.checked)}
                />
                Billable
              </label>
              <div style={{ display: "flex", gap: 6 }}>
                <button
                  type="button"
                  className="btn primary sm"
                  style={{ height: 36 }}
                  onClick={handleAddInlineTime}
                  disabled={createTimeEntry.isPending}
                >
                  Save
                </button>
                <button
                  type="button"
                  className="btn sm"
                  style={{ height: 36 }}
                  onClick={() => setShowNewEntry(false)}
                >
                  Cancel
                </button>
              </div>
            </div>
          )}

          {serviceFilter !== null ? (
            <div
              role="status"
              style={{
                padding: "8px 16px",
                display: "flex",
                gap: 8,
                alignItems: "center",
                borderBottom: "1px solid var(--border)",
                fontSize: 13,
              }}
            >
              Showing time logged to {serviceFilterName} only.
              <button type="button" className="btn sm ghost" onClick={() => setServiceFilter(null)}>
                Show all time
              </button>
            </div>
          ) : null}

          {shownTimes.length ? (
            <div className="table-wrap">
              <table className="tbl">
                <thead>
                  <tr>
                    <th>Team Member / Date</th>
                    <th>Service / Note</th>
                    <th className="num">Duration</th>
                    <th>Status</th>
                    <th style={{ width: 60 }}>
                      <span className="sr-only">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {shownTimes.map((t) => {
                    const tr = (t.rawJson ?? {}) as Raw;
                    const sid = entryServiceId(t);
                    const svcName =
                      (tr.service_name as string) ||
                      (sid ? serviceNameById.get(sid) : undefined) ||
                      "No service";
                    const dur = entrySeconds(t);
                    const isBilled = entryIsBilled(t);
                    const isBillable = entryIsBillable(t);
                    const memberId = entryIdentityId(t);
                    const member = memberDisplayName(
                      userNames,
                      currentUser,
                      memberId,
                      t.memberName,
                    );
                    return (
                      <tr key={t.sourceId}>
                        <td>
                          <StackedCell primary={member} secondary={formatDate(entryDate(t))} />
                        </td>
                        <td>
                          <StackedCell primary={svcName} secondary={entryNote(t) || "No note"} />
                        </td>
                        <td className="num" style={{ fontWeight: 600 }}>
                          {formatDuration(dur)}
                        </td>
                        <td>
                          <StatusBadge
                            status={isBilled ? "Billed" : isBillable ? "Unbilled" : "Non-Billable"}
                          />
                        </td>
                        <td className="num">
                          {timeEntryRights(can, isBilled, mayDeleteEntry(t)).canDelete ? (
                            <button
                              type="button"
                              className="btn ghost sm"
                              title="Delete time entry"
                              onClick={async () => {
                                if (!window.confirm("Delete this time entry?")) return;
                                try {
                                  await deleteTimeEntry.mutateAsync(t.sourceId);
                                  toast("Time entry deleted", "success");
                                } catch (err) {
                                  toast(
                                    `Could not delete entry: ${err instanceof Error ? err.message : String(err)}`,
                                    "error",
                                  );
                                }
                              }}
                            >
                              <Trash2 size={14} />
                            </button>
                          ) : null}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <EmptyState message="No time entries logged for this project yet." />
          )}
        </section>
      )}

      {activeTab === "services" && (
        <section className="card">
          <div className="card-head">
            <h2>Project Services & Rates ({projectServices.length})</h2>
            {(canEditProject && projectServices.length) || (canEditServices && visibility !== 1) ? (
              <div className="actions">
                {canEditProject && projectServices.length ? (
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() => setShowBudgetsModal(true)}
                  >
                    Set Hour Budgets
                  </button>
                ) : null}
                {canEditServices && visibility !== 1 ? (
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() =>
                      navigate({
                        to: "/projects/$projectId/edit",
                        params: (p) => ({ ...p, projectId }),
                      })
                    }
                  >
                    <Edit2 size={14} /> Add or Remove Services
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
          {pickedServiceIds.length === 0 ? (
            <p className="muted" style={{ padding: "0 16px", margin: "0 0 8px", fontSize: 13 }}>
              No services picked for this project, so time can be logged to any service.
            </p>
          ) : null}
          <div className="table-wrap">
            <table className="tbl">
              <thead>
                <tr>
                  <th scope="col">Service Name</th>
                  <th scope="col">Billable</th>
                  <th scope="col" className="num">
                    Hours Logged
                  </th>
                  <th scope="col" className="num">
                    Unbilled Hours
                  </th>
                  <th scope="col" className="num">
                    Amount
                  </th>
                  <th scope="col">
                    <span className="sr-only">Time entries</span>
                  </th>
                  <th scope="col" className="num">
                    Budget
                  </th>
                </tr>
              </thead>
              <tbody>
                {[
                  ...projectServices,
                  // Time logged to no service, or to a service no longer on the project.
                  ...[...serviceTime.keys()]
                    .filter((id) => !projectServices.some((svc) => String(svc.id) === id))
                    .map((id) => ({
                      id,
                      name: id ? (serviceNameById.get(id) ?? `Service ${id}`) : "No service",
                      billable: undefined as boolean | undefined,
                    })),
                ].map((svc) => {
                  const id = String(svc.id);
                  const t = serviceTime.get(id);
                  return (
                    <tr key={id || "none"} style={{ cursor: "default" }}>
                      <td className="cell-main">{svc.name}</td>
                      <td>
                        {svc.billable === undefined ? (
                          <span className="muted">—</span>
                        ) : (
                          <StatusBadge
                            status={svc.billable !== false ? "Billable" : "Non-Billable"}
                          />
                        )}
                      </td>
                      <td className="num" style={{ fontWeight: 600 }}>
                        {formatDuration(t?.loggedSeconds ?? 0)}
                      </td>
                      <td className="num">{formatDuration(t?.unbilledSeconds ?? 0)}</td>
                      <td className="num">
                        <ServiceAmountCell
                          amount={serviceAmounts[id]}
                          flat={isFlatRate}
                          unbilledSeconds={t?.unbilledSeconds ?? 0}
                          currency={currency}
                        />
                      </td>
                      <td className="num">
                        {t?.entries ? (
                          <button
                            type="button"
                            className="btn sm ghost"
                            onClick={() => {
                              setServiceFilter(id);
                              setActiveTab("time");
                            }}
                          >
                            View {t.entries} time entr{t.entries === 1 ? "y" : "ies"}
                            <span className="sr-only"> for {svc.name}</span>
                          </button>
                        ) : null}
                      </td>
                      <td className="num">
                        {serviceBudgets[String(svc.id)] ? (
                          <span
                            style={
                              (t?.loggedSeconds ?? 0) / 3600 > serviceBudgets[String(svc.id)]
                                ? { color: "var(--danger)", fontWeight: 600 }
                                : undefined
                            }
                          >
                            {hoursOf(t?.loggedSeconds ?? 0)} of {serviceBudgets[String(svc.id)]} hrs
                          </span>
                        ) : (
                          <span className="muted">—</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {activeTab === "invoices" && (
        <section className="card">
          <div className="card-head">
            <h2>Project Invoices ({projInvoices.length})</h2>
            <div className="actions">
              {canInvoice ? (
                <button
                  type="button"
                  className="btn sm primary"
                  onClick={handleGenerateInvoice}
                  disabled={invoicing.busy}
                >
                  <FilePlus size={14} /> Generate Invoice
                </button>
              ) : null}
            </div>
          </div>
          {projInvoices.length ? (
            <div className="table-wrap">
              <table className="tbl">
                <thead>
                  <tr>
                    <th>Invoice #</th>
                    <th>Issue Date</th>
                    <th>Status</th>
                    <th className="num">Amount</th>
                  </tr>
                </thead>
                <tbody>
                  {projInvoices.map((inv) => (
                    <tr
                      key={inv.sourceId}
                      onClick={() =>
                        navigate({
                          to: "/invoices/$invoiceId",
                          params: (pp) => ({ ...pp, invoiceId: inv.sourceId }),
                        })
                      }
                    >
                      <td className="cell-main">{inv.invoiceNumber ?? inv.sourceId}</td>
                      <td>{formatDate(inv.createDate)}</td>
                      <td>
                        {/* As on the Invoices list: Draft, Sent, Viewed, Overdue, Paid (#684). */}
                        <StatusBadge status={invoiceBadgeLabel(inv, today)} />
                      </td>
                      <td className="num" style={{ fontWeight: 600 }}>
                        {money(inv.amount, inv.currencyCode || undefined)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <EmptyState message="No invoices linked to this project yet." />
          )}
        </section>
      )}

      {activeTab === "estimates" && (
        <section className="card">
          <div className="card-head">
            <h2>
              {w("Estimates")} ({projEstimates.length})
            </h2>
          </div>
          {projEstimates.length ? (
            <div className="table-wrap">
              <table className="tbl">
                <thead>
                  <tr>
                    <th>{w("Estimate")}</th>
                    <th>Date</th>
                    <th>Status</th>
                    <th className="num">Amount</th>
                  </tr>
                </thead>
                <tbody>
                  {projEstimates.map((est) => (
                    <tr
                      key={est.sourceId}
                      onClick={() =>
                        navigate({
                          to: "/estimates/$estimateId",
                          params: (pp) => ({ ...pp, estimateId: est.sourceId }),
                        })
                      }
                    >
                      <td>{est.estimateNumber ?? est.sourceId}</td>
                      <td>{formatDate(est.createDate)}</td>
                      <td>
                        <StatusBadge status={titleCase(String(est.uiStatus ?? est.status ?? ""))} />
                      </td>
                      <td className="num" style={{ fontWeight: 600 }}>
                        {money(est.amount, est.currencyCode || currency)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <EmptyState
              message={w(
                "No estimates yet. Convert an estimate to this project from the estimate's More Actions menu.",
              )}
            />
          )}
        </section>
      )}

      {activeTab === "reports" && (
        <ProjectReports
          projectId={effectiveProjectId}
          entries={projTimes}
          memberName={(id, t) => memberDisplayName(userNames, currentUser, id, t.memberName)}
          serviceName={(id, t) =>
            id
              ? String(((t.rawJson ?? {}) as Raw).service_name ?? "") ||
                serviceNameById.get(id) ||
                `Service ${id}`
              : "No service"
          }
          currency={currency}
          billedByCurrency={billedByCurrency}
          expenseTotal={projExpenseTotal}
          expenseCount={projExpenseCount}
        />
      )}

      {activeTab === "files" && (
        <DocumentAttachments kind="project" sourceId={effectiveProjectId} />
      )}

      {activeTab === "discussion" && (
        <DocumentComments
          kind="project"
          sourceId={effectiveProjectId}
          clientAccess={clientAccess && !projectIsInternal(project) && Boolean(clientId)}
        />
      )}

      {activeTab === "expenses" && (
        <section className="card">
          <div className="card-head">
            <h2>Project Expenses ({projExpenses.length})</h2>
            <div className="actions">
              <button
                type="button"
                className="btn sm primary"
                onClick={() =>
                  navigate({
                    to: "/expenses/new",
                    search: {
                      projectId: effectiveProjectId,
                      ...(clientId && !projectIsInternal(project) ? { clientId } : {}),
                    },
                  })
                }
              >
                <Plus size={14} /> New Expense
              </button>
            </div>
          </div>
          {projExpenses.length ? (
            <div className="table-wrap">
              <table className="tbl">
                <thead>
                  <tr>
                    <th>Date</th>
                    <th>Merchant / Category</th>
                    <th>Notes</th>
                    <th className="num">Amount</th>
                  </tr>
                </thead>
                <tbody>
                  {projExpenses.map((exp, idx) => (
                    <tr
                      key={exp.sourceId ?? exp.source_id ?? String(idx)}
                      className="clickable"
                      style={{ cursor: "pointer" }}
                      tabIndex={0}
                      onClick={() => openExpense(exp)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") openExpense(exp);
                      }}
                    >
                      <td>{formatDate(exp.date)}</td>
                      <td>
                        <StackedCell
                          primary={exp.vendor ?? "Expense"}
                          secondary={exp.category_name ?? "General"}
                        />
                      </td>
                      <td className="muted">{exp.notes || "—"}</td>
                      <td className="num" style={{ fontWeight: 600 }}>
                        {money(exp.amount, exp.currencyCode || exp.currency_code || undefined)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <EmptyState message="No expenses rebilled to this project yet." />
          )}
        </section>
      )}
      {reviewOpen && clientId && (
        <GenerateInvoiceModal
          onClose={() => setReviewOpen(false)}
          baseCurrency={baseCurrency}
          project={{
            sourceId: String(project.sourceId),
            title: project.title ?? "",
            clientSourceId: clientId,
          }}
          refreshKey={timeEntries.dataUpdatedAt}
        />
      )}
    </>
  );
}
