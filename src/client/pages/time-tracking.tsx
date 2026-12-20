import { useCallback, useMemo, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Calendar,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock,
  Copy,
  Download,
  FilePlus,
  Pencil,
  Play,
  Plus,
  Sparkles,
  Trash2,
} from "lucide-react";
import {
  apiGet,
  apiSend,
  useCreateResource,
  useDeleteResource,
  useResourceList,
  useUpdateResource,
} from "../lib/api";
import type { GenericRow, InvoiceRow, Raw } from "../lib/api";
import { useClientNames } from "../lib/client-picker";
import { ClientPicker } from "../components/client-picker";
import {
  ListTable as DataTable,
  OnboardingBanner,
  SegmentedPillSwitch,
  StackedCell,
  openFloatingTimer,
} from "../components/kit";
import type { ListColumn, ListServerQuery } from "../components/kit";
import { dayTimeTotals } from "../../shared/time-entry-list";
import type { TimeEntryListRow } from "../../shared/time-entry-list";
import { LoadError, Loading, StatusBadge, useMenuDismiss } from "../components/ui";
import { useToast } from "../components/toast";
import { exportCsv } from "../lib/csv";
import { defaultLocale, formatDate, formatDuration } from "../lib/format";
import { useBusinessProfile, useToday } from "../lib/business";
import { FEEDBACK_URL } from "../../shared/app-info";
import { projectsForClient } from "./ops/projects";
import { GenerateInvoiceModal } from "./ops/generate-invoice-modal";
import { useCanRequest } from "../lib/can";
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
import { useSession } from "../lib/session";
import { useNewDocumentClientId } from "../lib/new-document-search";
import {
  clockString,
  entryStartMinutes,
  parseDurationInput,
  startEndToEntry,
} from "../../shared/time-entry-times";
import { isFlatRateProject } from "../../shared/time-rates";
import { servicesForProject } from "./ops/project-services";
import { CalendarButton, DatePicker } from "../components/date-input";

type ViewMode = "Day" | "Week" | "Month" | "All";

/** Short weekday names in the business locale, from the week's first day (0 = Sunday). */
function localDayNames(weekStart = 0): string[] {
  const fmt = new Intl.DateTimeFormat(defaultLocale() || undefined, { weekday: "short" });
  // 2023-01-01 was a Sunday.
  return Array.from({ length: 7 }, (_, i) => fmt.format(new Date(2023, 0, 1 + weekStart + i)));
}

function entryRaw(e: GenericRow): Raw {
  return (e.rawJson ?? {}) as Raw;
}

/** Time-entry list rows carry first-class columns in addition to the generic resource fields. */
type TimeEntryCols = {
  identitySourceId?: string | null;
  serviceSourceId?: string | null;
  duration?: number | null;
  billed?: boolean | number | null;
  billable?: boolean | number | null;
  note?: string | null;
};

function entryCols(e: GenericRow): TimeEntryCols {
  return e as unknown as TimeEntryCols;
}

function entryProjectId(e: GenericRow): string {
  const r = entryRaw(e);
  return String(e.projectSourceId ?? r.project_id ?? "");
}

function entryClientId(e: GenericRow): string {
  const r = entryRaw(e);
  return String(e.clientSourceId ?? r.client_id ?? "");
}

function entryServiceId(e: GenericRow): string {
  const r = entryRaw(e);
  return String(entryCols(e).serviceSourceId ?? r.service_id ?? "");
}

function entryIdentityId(e: GenericRow): string {
  const r = entryRaw(e);
  return String(entryCols(e).identitySourceId ?? r.identity_id ?? "");
}

function entryIsBilled(e: GenericRow): boolean {
  const r = entryRaw(e);
  return Boolean(entryCols(e).billed ?? r.billed) || e.status === "billed";
}

/** Time applied to a retainer: billed by the retainer's fee, not on an invoice, so still editable. */
function entryOnRetainer(e: GenericRow): boolean {
  const r = entryRaw(e);
  const row = e as Raw;
  return Boolean(row.retainerId ?? r.retainer_id) && !(row.invoiceSourceId ?? r.invoice_id);
}

/** Billed on an invoice (or by hand): locked against edits and deletes. */
function entryIsLocked(e: GenericRow): boolean {
  return entryIsBilled(e) && !entryOnRetainer(e);
}

/** "Apply to retainer" for an entry being edited: on unless it was turned off. */
function entryAppliesToRetainer(e: GenericRow): boolean {
  return entryOnRetainer(e) || entryRaw(e).apply_to_retainer !== false;
}

function entryIsBillable(e: GenericRow): boolean {
  const r = entryRaw(e);
  const b = entryCols(e).billable ?? r.billable;
  return b !== false && b !== 0 && e.status !== "non-billable";
}

function entryNote(e: GenericRow): string {
  const r = entryRaw(e);
  return String(entryCols(e).note ?? r.note ?? "");
}

function entryDateISO(e: GenericRow): string {
  const r = entryRaw(e);
  const raw = String(
    r.local_started_at ?? r.started_at ?? e.startDate ?? e.issueDate ?? r.created_at ?? "",
  );
  return raw.slice(0, 10);
}

/** An entry's start, in minutes after midnight in the business timezone (null if it has none). */
function entryStartMin(e: GenericRow, timeZone: string): number | null {
  const r = entryRaw(e);
  return entryStartMinutes(
    String(r.started_at ?? e.startDate ?? r.local_started_at ?? ""),
    timeZone,
  );
}

/** "9:30 AM" (in the business locale) for minutes after midnight. */
function formatClock(minutes: number): string {
  const m = ((Math.round(minutes) % 1440) + 1440) % 1440;
  return new Date(2000, 0, 1, Math.floor(m / 60), m % 60).toLocaleTimeString(
    defaultLocale() || undefined,
    { hour: "numeric", minute: "2-digit" },
  );
}

function entryDurationSec(e: GenericRow): number {
  const r = entryRaw(e);
  return Number(entryCols(e).duration ?? r.duration ?? e.amount ?? 0) || 0;
}

/**
 * "H:MM", to the nearest minute, so a day's cells and the week or month total they add up to agree
 * (cutting the seconds showed 72:58 of cells under a 72:59 total). Time under a minute that was
 * logged shows as 0:01, never 0:00.
 */
function formatHMM(seconds: number): string {
  const sec = Math.max(0, Math.round(seconds));
  const minutes = sec > 0 ? Math.max(1, Math.round(sec / 60)) : 0;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${h}:${String(m).padStart(2, "0")}`;
}

/** Strict duration parser: "" -> 0, "1:30" / "0:90" / "1.5" / "1h30m" -> seconds, else null. */
const parseDurationStrict = parseDurationInput;

function toISODate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function parseISODate(iso: string): Date {
  const [y, m, d] = iso.split("-").map(Number);
  if (!y || !m || !d) {
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12, 0, 0);
  }
  return new Date(y, m - 1, d, 12, 0, 0);
}

function addDays(iso: string, delta: number): string {
  const d = parseISODate(iso);
  d.setDate(d.getDate() + delta);
  return toISODate(d);
}

/** The week `anchorISO` falls in, from Settings → Time Tracking → Week starts on (0 = Sunday). */
function getWeekDays(
  anchorISO: string,
  weekStart = 0,
): Array<{
  iso: string;
  dayName: string;
  dayNum: number;
}> {
  const d = parseISODate(anchorISO);
  const back = (d.getDay() - weekStart + 7) % 7;
  const first = new Date(d);
  first.setDate(d.getDate() - back);
  const names = localDayNames(weekStart);

  return Array.from({ length: 7 }, (_, i) => {
    const cur = new Date(first);
    cur.setDate(first.getDate() + i);
    return {
      iso: toISODate(cur),
      dayName: names[i],
      dayNum: cur.getDate(),
    };
  });
}

function formatDayLabel(iso: string): string {
  const d = parseISODate(iso);
  return d.toLocaleDateString(defaultLocale() || undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
  });
}

/** A name the API sends with a time entry (its project's or client's), or null. */
function entryName(e: GenericRow, key: "projectName" | "clientName"): string | null {
  const v = (e as Raw)[key];
  return typeof v === "string" && v ? v : null;
}

/** The days a calendar can show around `date`: its month, and a week either side. */
function calendarWindow(date: string): { from: string; to: string } {
  const d = parseISODate(date);
  const first = new Date(d.getFullYear(), d.getMonth(), 1);
  const last = new Date(d.getFullYear(), d.getMonth() + 1, 0);
  first.setDate(first.getDate() - 7);
  last.setDate(last.getDate() + 7);
  return { from: toISODate(first), to: toISODate(last) };
}

type TimeEntriesSummary = {
  latestDate: string | null;
  latestBefore: string | null;
  memberIds: string[];
  hasEntries: boolean;
};

function timeEntriesUrl(params: Record<string, string | undefined>): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v) qs.set(k, v);
  return `/api/time-entries/list?${qs.toString()}`;
}

/** Every entry from `from` to `to`, whole (the member's only when `member` is set). */
function fetchTimeEntriesWindow(
  range: { from: string; to: string },
  member: string,
): Promise<GenericRow[]> {
  return apiGet<{ data: { rows: GenericRow[] } }>(
    timeEntriesUrl({ window: "1", from: range.from, to: range.to, member }),
  ).then((r) => r.data.rows);
}

function useTimeEntriesWindow(range: { from: string; to: string }, member: string) {
  return useQuery({
    // Under ["resources", "timeEntries"], so every time entry change refreshes it.
    queryKey: ["resources", "timeEntries", "window", range, member],
    queryFn: () => fetchTimeEntriesWindow(range, member),
    placeholderData: (previous) => previous,
  });
}

/**
 * True when the calendar views' entries failed to load and none are shown (#540). Entries already
 * on screen stay when a later refresh fails.
 */
export function windowLoadFailed(query: {
  data?: unknown;
  isError: boolean;
  isPlaceholderData?: boolean;
}): boolean {
  return query.isError && (!query.data || query.isPlaceholderData === true);
}

/**
 * True while the window's entries are loading, retries included: a failing load is retried twice
 * before it gives up, and until then the views say they're loading rather than show an empty day and
 * 0:00 totals (#660). That's also when the entries shown are the previous window's (placeholder
 * data, kept while another window loads): they don't cover the day picked.
 */
export function windowLoading(query: {
  data?: unknown;
  isError: boolean;
  isPlaceholderData?: boolean;
}): boolean {
  return !query.isError && (!query.data || query.isPlaceholderData === true);
}

function fetchTimeEntriesSummary(
  member: string,
  opts: { latestBefore?: string } = {},
): Promise<TimeEntriesSummary> {
  return apiGet<{ data: TimeEntriesSummary }>(
    timeEntriesUrl({ member, limit: "1", latestBefore: opts.latestBefore }),
  ).then((r) => r.data);
}

function useTimeEntriesSummary(member: string) {
  return useQuery({
    queryKey: ["resources", "timeEntries", "summary", member],
    queryFn: () => fetchTimeEntriesSummary(member),
  });
}

const TIME_SORT_KEYS = new Set(["date", "clientProject", "serviceNote", "durationStatus"]);

function timeTableParams(member: string, table: ListServerQuery | null) {
  return {
    member,
    q: table?.search,
    status: table?.filters.status,
    project: table?.filters.project,
    ...(table?.sortKey && TIME_SORT_KEYS.has(table.sortKey)
      ? { sort: table.sortKey, dir: table.sortDir === 1 ? "asc" : "desc" }
      : {}),
  };
}

function useTimeEntriesPage(member: string, table: ListServerQuery | null) {
  return useQuery({
    queryKey: ["resources", "timeEntries", "page", member, table],
    enabled: table !== null,
    queryFn: () =>
      apiGet<{ data: TimeEntriesSummary & { rows: GenericRow[]; total: number } }>(
        timeEntriesUrl({
          ...timeTableParams(member, table),
          offset: String(((table?.page ?? 1) - 1) * (table?.pageSize ?? 30)),
          limit: String(table?.pageSize ?? 30),
        }),
      ).then((r) => r.data),
    placeholderData: (previous) => previous,
  });
}

/** Every matching entry, as the few fields the server lists (Select all, the CSV export). */
function fetchAllTimeEntries(
  member: string,
  table: ListServerQuery | null = null,
): Promise<TimeEntryListRow[]> {
  return apiGet<{ data: { rows: TimeEntryListRow[] } }>(
    timeEntriesUrl({ ...timeTableParams(member, table), all: "1" }),
  ).then((r) => r.data.rows);
}

/** A listed entry (a few fields) as the row bulk actions take. */
function listRowAsEntry(r: TimeEntryListRow): GenericRow {
  return {
    sourceId: r.sourceId,
    identitySourceId: r.identitySourceId,
    clientSourceId: r.clientSourceId,
    projectSourceId: r.projectSourceId,
    serviceSourceId: r.serviceSourceId,
    note: r.note,
    duration: r.duration,
    billed: r.billed,
    billable: r.billable,
    startedAt: r.date,
  } as unknown as GenericRow;
}

export function TimeTrackingPage() {
  const navigate = useNavigate();
  const toast = useToast();

  const projectsQuery = useResourceList<GenericRow>("projects");
  const servicesQuery = useResourceList<GenericRow>("services");
  const retainersQuery = useResourceList<GenericRow>("retainers");

  const createEntry = useCreateResource("timeEntries");
  const updateEntry = useUpdateResource("timeEntries");
  const deleteEntry = useDeleteResource("timeEntries");
  const can = useCanRequest();
  const createInvoice = useCreateResource<InvoiceRow>("invoices");
  const qc = useQueryClient();

  const today = useToday();
  const business = useBusinessProfile();
  const baseCurrency = useBaseCurrency();
  const internalLabel = useInternalLabel();
  const currentUser = useCurrentUser();
  const userNames = useUserNameMap();
  const timeLog = useTimeLogMembers();
  const startEndMode = business.timeEntryFormat === "startEnd";
  const weekStart = business.timeWeekStart ?? 0;

  const [view, setView] = useState<ViewMode>("Day");
  // Follows "today" in the business timezone until the user picks another date.
  const [pickedDate, setPickedDate] = useState<string | null>(null);
  const selectedDate = pickedDate ?? today;
  const setSelectedDate = useCallback(
    (v: string | ((d: string) => string)) =>
      setPickedDate((prev) => (typeof v === "function" ? v(prev ?? today) : v)),
    [today],
  );
  /** "" = all team members, otherwise a user/identity source id. */
  const [memberFilter, setMemberFilter] = useState<string>("");
  // Entries come from the server, never every entry of large books: the calendars read the days
  // around the selected date, the All list a page at a time, and a summary says the latest day.
  const windowRange = useMemo(() => calendarWindow(selectedDate), [selectedDate]);
  const entriesQuery = useTimeEntriesWindow(windowRange, memberFilter);
  const summaryQuery = useTimeEntriesSummary(memberFilter);
  // The Day, Week and Month views show the failed load with Retry, like the All tab, instead of an
  // empty day and 0:00 totals (#540).
  const windowFailed = windowLoadFailed(entriesQuery);
  const windowPending = windowLoading(entriesQuery);
  const retryWindow = () => void entriesQuery.refetch();
  /** A total, or "—" while the entries it adds up are loading or couldn't be loaded. */
  const totalText = (sec: number) => (windowFailed || windowPending ? "—" : formatHMM(sec));
  const [allTable, setAllTable] = useState<ListServerQuery | null>(null);
  const listQuery = useTimeEntriesPage(memberFilter, allTable);
  const [moreActionsOpen, setMoreActionsOpen] = useState(false);
  const moreActionsMenuRef = useMenuDismiss(moreActionsOpen, () => setMoreActionsOpen(false));

  // Inline "+ New Entry" form in Day/Month view. "Log Time" from a client's page
  // (?clientId=) opens it with that client.
  const presetClientId = useNewDocumentClientId();
  const [showInlineNew, setShowInlineNew] = useState(Boolean(presetClientId));
  const [newClientId, setNewClientId] = useState(presetClientId ?? "");
  const [newProjectId, setNewProjectId] = useState("");
  const [newServiceId, setNewServiceId] = useState("");
  const [newNote, setNewNote] = useState("");
  const [newDuration, setNewDuration] = useState("");
  // Settings → Time Tracking → Track time as "Start and end times": the form asks for both (HH:MM).
  const [newStart, setNewStart] = useState("");
  const [newEnd, setNewEnd] = useState("");
  /** The start/end an edited entry opened with, so an untouched pair doesn't rewrite its duration. */
  const [editStartEnd, setEditStartEnd] = useState("");
  /** The date of the entry being edited (YYYY-MM-DD); the server keeps its time of day. */
  const [editDate, setEditDate] = useState("");
  const [newBillable, setNewBillable] = useState(Boolean(presetClientId));
  /** Team member the entry is logged for ("" = the default below). Only owners, admins and managers pick. */
  const [newMemberId, setNewMemberId] = useState("");
  const [newApplyToRetainer, setNewApplyToRetainer] = useState(true);
  // The same form edits an existing entry in place of its Day view row.
  const [editingEntryId, setEditingEntryId] = useState<string | null>(null);

  // Extra custom rows added in Week matrix view
  const [customWeekRows, setCustomWeekRows] = useState<
    Array<{ projectId: string; clientId: string; serviceId: string }>
  >([]);
  const [weekCellDrafts, setWeekCellDrafts] = useState<Record<string, string>>({});
  const [showAddRow, setShowAddRow] = useState(false);
  const [addRowProjectId, setAddRowProjectId] = useState("");
  const [addRowClientId, setAddRowClientId] = useState("");
  const [addRowServiceId, setAddRowServiceId] = useState("");

  // Generate Invoice Modal state. The dashboard's Unbilled Time card links here with
  // ?generate=1 to open it straight away (#352).
  const routeSearch = useSearch({ strict: false }) as Record<string, unknown>;
  const generateParam = routeSearch.generate;
  // ?generate=1&clientId=…: the modal opens with that client picked (#565).
  const generateClientId =
    typeof routeSearch.clientId === "string" ? routeSearch.clientId : undefined;
  const canInvoiceAtOpen = useSession().state?.permissions.modules.invoices === true;
  const [showGenerateModal, setShowGenerateModal] = useState(
    () =>
      canInvoiceAtOpen && (generateParam === 1 || generateParam === "1" || generateParam === true),
  );
  /** Entries picked in the All view: the modal bills exactly these. */
  const [genSelectedIds, setGenSelectedIds] = useState<string[] | null>(null);
  const [copyingWeek, setCopyingWeek] = useState(false);

  // The names of the clients on screen only (the pickers search clients on the server, #492).
  const cMap = useClientNames(
    useMemo(
      () =>
        [...(entriesQuery.data ?? []), ...(listQuery.data?.rows ?? [])].map((e) =>
          String((e as Raw).clientSourceId ?? (e as Raw).projectClientSourceId ?? ""),
        ),
      [entriesQuery.data, listQuery.data],
    ),
  );

  const projectMap = useMemo(() => {
    const m = new Map<string, GenericRow>();
    for (const p of projectsQuery.data ?? []) {
      m.set(String(p.sourceId), p);
    }
    return m;
  }, [projectsQuery.data]);

  const serviceMap = useMemo(() => {
    const m = new Map<string, string>();
    for (const s of servicesQuery.data ?? []) {
      m.set(String(s.sourceId), s.title ?? String(s.sourceId));
    }
    return m;
  }, [servicesQuery.data]);

  // The days around the selected date (the member's only, when one is picked).
  const allEntries = useMemo(() => entriesQuery.data ?? [], [entriesQuery.data]);

  const resolveMemberName = (e: GenericRow): string => {
    const id = entryIdentityId(e);
    return memberDisplayName(userNames, currentUser, id, e.memberName);
  };

  // FreshBooks lists every team member under "Hours Logged By" (not only those who logged time),
  // plus anyone whose time is listed (a former member).
  const memberOptions = useMemo(() => {
    const ids = new Map<string, unknown>();
    for (const m of timeLog.members) ids.set(m.id, m.name);
    for (const e of allEntries) {
      const id = entryIdentityId(e);
      if (id && !ids.get(id)) ids.set(id, e.memberName);
    }
    for (const id of summaryQuery.data?.memberIds ?? []) if (!ids.has(id)) ids.set(id, undefined);
    return Array.from(ids)
      .map(([id, serverName]) => ({
        id,
        name: memberDisplayName(userNames, currentUser, id, serverName),
      }))
      .map((m) => ({ ...m, name: m.name || `User ${m.id}` }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [
    allEntries,
    summaryQuery.data?.memberIds,
    timeLog.members,
    userNames,
    currentUser.id,
    currentUser.name,
  ]);

  // New entries go to the member picked in "Hours Logged By" (as in FreshBooks), else to you.
  const defaultMemberId =
    timeLog.canPick && memberFilter && timeLog.members.some((m) => m.id === memberFilter)
      ? memberFilter
      : currentUser.id;
  const entryMemberId = (timeLog.canPick && newMemberId) || defaultMemberId;

  const filteredByMember = useMemo(() => {
    if (!memberFilter) return allEntries;
    return allEntries.filter((e) => entryIdentityId(e) === memberFilter);
  }, [allEntries, memberFilter]);

  const latestEntryDate = summaryQuery.data?.latestDate ?? "";

  // Map ISO date -> entries on that day
  const entriesByDate = useMemo(() => {
    const map = new Map<string, GenericRow[]>();
    for (const e of filteredByMember) {
      const iso = entryDateISO(e);
      if (!iso) continue;
      const list = map.get(iso) ?? [];
      list.push(e);
      map.set(iso, list);
    }
    return map;
  }, [filteredByMember]);

  const projectById = (pid: string) => (pid ? projectMap.get(pid) : undefined);

  const projectClientId = (pid: string): string => {
    const proj = projectMap.get(pid);
    const projRawObj = (proj?.rawJson ?? {}) as Raw;
    return String(proj?.clientSourceId ?? projRawObj.client_id ?? "");
  };

  /**
   * FreshBooks: time for an internal client (none) or on a flat-rate project starts Non-Billable;
   * client time on an hourly project starts Billable. The checkbox can still change it.
   */
  const defaultBillable = (clientId: string, projectId: string): boolean => {
    const proj = projectId ? projectMap.get(projectId) : undefined;
    if (
      proj &&
      (isFlatRateProject(proj as { projectType?: string | null }) || (proj as Raw).internal)
    )
      return false;
    return Boolean(clientId || (projectId ? projectClientId(projectId) : ""));
  };

  /**
   * The retainer time for this client/project on `date` would draw down, or null (the control is
   * hidden then). Same rule as the server (src/server/repositories/retainer-usage.ts): a project's
   * time applies only when the project is set to; otherwise the client's active retainer.
   */
  const retainerFor = (clientId: string, projectId: string, date: string): GenericRow | null => {
    const live = (r: GenericRow | undefined) =>
      r &&
      Number((r as Raw).visibilityState ?? 0) === 0 &&
      String(r.status ?? "active").toLowerCase() === "active" &&
      (!r.startDate || String(r.startDate).slice(0, 10) <= date);
    const all = retainersQuery.data ?? [];
    if (projectId) {
      const proj = projectMap.get(projectId);
      if (proj) {
        const rid = String((proj as Raw).retainerId ?? "");
        const r = rid ? all.find((x) => x.sourceId === rid) : undefined;
        return live(r) ? r! : null;
      }
    }
    if (!clientId) return null;
    return all.find((r) => String(r.clientSourceId ?? "") === clientId && live(r)) ?? null;
  };

  const entryEffectiveClientId = (e: GenericRow): string =>
    entryClientId(e) ||
    projectClientId(entryProjectId(e)) ||
    String((e as Raw).projectClientSourceId ?? "");

  const resolveClientName = (e: GenericRow): string => {
    const r = entryRaw(e);
    const proj = projectMap.get(entryProjectId(e));
    const projRawObj = (proj?.rawJson ?? {}) as Raw;
    if (r.internal || projRawObj.internal) return internalLabel;
    if ((e as Raw).projectInternal) return internalLabel;
    const cid = entryEffectiveClientId(e);
    if (!cid) return internalLabel;
    // The API names the client on the entry too, for a project no longer in the member's list.
    return cMap.get(cid) ?? entryName(e, "clientName") ?? "Unknown client";
  };

  const resolveProjectName = (e: GenericRow): string => {
    const pid = entryProjectId(e);
    if (!pid) return "No project";
    return projectMap.get(pid)?.title ?? entryName(e, "projectName") ?? "Unknown project";
  };

  const resolveServiceName = (e: GenericRow): string => {
    const r = entryRaw(e);
    if (r.service_name) return String(r.service_name);
    const sid = entryServiceId(e);
    if (!sid) return "No service";
    return serviceMap.get(sid) ?? "Unknown service";
  };

  const weekDays = useMemo(() => getWeekDays(selectedDate, weekStart), [selectedDate, weekStart]);

  const weekTotalSec = useMemo(() => {
    return weekDays.reduce((sum, wd) => {
      const dayEntries = entriesByDate.get(wd.iso) ?? [];
      return sum + dayEntries.reduce((s, e) => s + entryDurationSec(e), 0);
    }, 0);
  }, [weekDays, entriesByDate]);

  const dayEntries = useMemo(
    () => entriesByDate.get(selectedDate) ?? [],
    [entriesByDate, selectedDate],
  );

  const dayTotalSec = useMemo(
    () => dayEntries.reduce((s, e) => s + entryDurationSec(e), 0),
    [dayEntries],
  );

  /** Asks before a day goes past 24 hours of logged time (likely a typo). */
  const confirmDayTotal = (dayISO: string, addSec: number, excludeIds: string[] = []): boolean => {
    const others = (entriesByDate.get(dayISO) ?? [])
      .filter((e) => !excludeIds.includes(e.sourceId))
      .reduce((sum, e) => sum + entryDurationSec(e), 0);
    const total = others + addSec;
    if (total <= 24 * 3600) return true;
    return window.confirm(
      `That makes ${formatHMM(total)} logged on ${formatDayLabel(dayISO)}, more than 24 hours. Save anyway?`,
    );
  };

  const shiftDate = (dir: -1 | 1) => {
    if (view === "Day") {
      setSelectedDate((d) => addDays(d, dir));
    } else if (view === "Week") {
      setSelectedDate((d) => addDays(d, dir * 7));
    } else if (view === "Month") {
      const dt = parseISODate(selectedDate);
      dt.setMonth(dt.getMonth() + dir);
      setSelectedDate(toISODate(dt));
    }
  };

  const jumpToLatestEntry = () => {
    if (!latestEntryDate) {
      toast("No time entries logged yet");
      return;
    }
    setSelectedDate(latestEntryDate);
  };

  const handleCreateInlineEntry = async () => {
    const span = startEndMode ? startEndToEntry(selectedDate, newStart, newEnd) : null;
    if (span && "error" in span) {
      toast(span.error, "error");
      return;
    }
    const sec = span ? span.duration : parseDurationStrict(newDuration);
    if (sec === null || sec <= 0) {
      toast("Enter a duration greater than zero (e.g. 1:30)", "error");
      return;
    }
    const effectiveClient = newClientId || (newProjectId ? projectClientId(newProjectId) : "");
    if (!confirmDayTotal(selectedDate, sec)) return;

    try {
      await createEntry.mutateAsync({
        clientSourceId: effectiveClient || null,
        projectSourceId: newProjectId || null,
        serviceSourceId: newServiceId || null,
        note: newNote,
        duration: sec,
        billable: newBillable,
        billed: false,
        ...(newBillable && retainerFor(effectiveClient, newProjectId, selectedDate)
          ? { applyToRetainer: newApplyToRetainer }
          : {}),
        isLogged: true,
        identitySourceId: entryMemberId || null,
        ...(span
          ? { date: selectedDate, startTime: newStart, endTime: newEnd }
          : { startedAt: `${selectedDate}T12:00:00` }),
      });
    } catch (err) {
      toast(
        `Could not save time entry: ${err instanceof Error ? err.message : String(err)}`,
        "error",
      );
      return;
    }
    toast(`Logged ${formatHMM(sec)} on ${formatDayLabel(selectedDate)}`, "success");
    setNewNote("");
    setNewDuration("");
    setNewStart("");
    setNewEnd("");
    setShowInlineNew(false);
  };

  const clearEntryForm = () => {
    setNewClientId("");
    setNewProjectId("");
    setNewServiceId("");
    setNewNote("");
    setNewDuration("");
    setNewStart("");
    setNewEnd("");
    setEditStartEnd("");
    setNewBillable(false);
    setNewApplyToRetainer(true);
    setNewMemberId("");
  };

  const toggleInlineNew = () => {
    if (editingEntryId) {
      setEditingEntryId(null);
      clearEntryForm();
      setShowInlineNew(true);
      return;
    }
    setShowInlineNew((v) => !v);
  };

  const mayDelete = useMayDeleteTimeEntry();
  const rightsOf = (e: GenericRow) => timeEntryRights(can, entryIsLocked(e), mayDelete(e));
  const startEditEntry = (e: GenericRow) => {
    if (entryIsLocked(e)) {
      toast("This entry is on an invoice, so it can't be edited.", "error");
      return;
    }
    if (!rightsOf(e).canEdit) return;
    const date = entryDateISO(e);
    if (date) setSelectedDate(date);
    setView("Day");
    setShowInlineNew(false);
    setEditingEntryId(e.sourceId);
    setNewClientId(entryClientId(e));
    setNewProjectId(entryProjectId(e));
    setNewServiceId(entryServiceId(e));
    setNewNote(entryNote(e));
    setNewDuration(formatHMM(entryDurationSec(e)));
    const startMin = entryStartMin(e, business.timezone);
    const start = startMin === null ? "" : clockString(startMin);
    const end = startMin === null ? "" : clockString(startMin + entryDurationSec(e) / 60);
    setNewStart(start);
    setNewEnd(end);
    setEditStartEnd(`${start}-${end}`);
    setNewBillable(entryIsBillable(e));
    setNewApplyToRetainer(entryAppliesToRetainer(e));
    setNewMemberId(entryIdentityId(e));
    setEditDate(date ?? "");
  };

  /** Timer on a logged entry (FreshBooks: "Start Timer Today" / "Resume Timer on [Day]"). */
  const [playMenuFor, setPlayMenuFor] = useState<string | null>(null);
  // Only one row's menu is open at a time, so the open row's wrapper takes this ref: Escape
  // closes it and refocuses its button, arrow keys move between its items.
  const playMenuRef = useMenuDismiss<HTMLSpanElement>(playMenuFor !== null, () =>
    setPlayMenuFor(null),
  );
  const canResume = (e: GenericRow) => !entryIsBilled(e) && rightsOf(e).canEdit;
  const timerFromEntry = (e: GenericRow, resume: boolean) => {
    setPlayMenuFor(null);
    const projectId = entryProjectId(e);
    const preset = {
      // The project's client now, if it moved since this time was logged (#682).
      clientSourceId: (projectId && projectClientId(projectId)) || entryClientId(e),
      projectSourceId: projectId,
      serviceSourceId: entryServiceId(e),
      note: entryNote(e),
      billable: entryIsBillable(e),
    };
    openFloatingTimer(
      true,
      resume && canResume(e)
        ? {
            ...preset,
            resumeEntryId: e.sourceId,
            resumeLabel: formatDayLabel(entryDateISO(e)),
            elapsedSec: entryDurationSec(e),
          }
        : preset,
    );
  };
  const onPlayEntry = (e: GenericRow) => {
    // Today's own unbilled time resumes; older time asks whether to resume it or start today.
    if (entryDateISO(e) === today && canResume(e)) return timerFromEntry(e, true);
    if (!canResume(e)) return timerFromEntry(e, false);
    setPlayMenuFor((cur) => (cur === e.sourceId ? null : e.sourceId));
  };

  const cancelEditEntry = () => {
    setEditingEntryId(null);
    clearEntryForm();
  };

  const handleSaveEditedEntry = async () => {
    const entry = [...allEntries, ...(listQuery.data?.rows ?? [])].find(
      (e) => e.sourceId === editingEntryId,
    );
    if (!entry) return cancelEditEntry();
    // Start and end times: only sent when changed, so an untouched entry keeps its exact duration.
    const spanChanged = startEndMode && `${newStart}-${newEnd}` !== editStartEnd;
    if (spanChanged) {
      const span = startEndToEntry(editDate || entryDateISO(entry), newStart, newEnd);
      if ("error" in span) {
        toast(span.error, "error");
        return;
      }
    }
    const sec = parseDurationStrict(newDuration);
    if (!startEndMode && (sec === null || sec <= 0)) {
      toast("Enter a duration greater than zero (e.g. 1:30)", "error");
      return;
    }
    const effectiveClient = newClientId || (newProjectId ? projectClientId(newProjectId) : "");
    // The form shows whole minutes; resending an untouched H:MM would drop the entry's seconds.
    const durationChanged =
      !startEndMode && newDuration.trim() !== formatHMM(entryDurationSec(entry));
    const dateChanged = Boolean(editDate) && editDate !== entryDateISO(entry);

    try {
      await updateEntry.mutateAsync({
        sourceId: entry.sourceId,
        body: {
          clientSourceId: effectiveClient || null,
          projectSourceId: newProjectId || null,
          serviceSourceId: newServiceId || null,
          note: newNote,
          billable: newBillable,
          ...(timeLog.canPick && newMemberId && newMemberId !== entryIdentityId(entry)
            ? { identitySourceId: newMemberId }
            : {}),
          ...(newBillable &&
          retainerFor(
            effectiveClient,
            newProjectId,
            (dateChanged && editDate) || entryDateISO(entry),
          )
            ? { applyToRetainer: newApplyToRetainer }
            : {}),
          ...(durationChanged ? { duration: sec } : {}),
          ...(spanChanged
            ? { date: editDate || entryDateISO(entry), startTime: newStart, endTime: newEnd }
            : dateChanged
              ? { date: editDate }
              : {}),
        },
      });
    } catch (err) {
      toast(
        `Could not update time entry: ${err instanceof Error ? err.message : String(err)}`,
        "error",
      );
      return;
    }
    toast("Time entry updated", "success");
    if (dateChanged) setSelectedDate(editDate);
    cancelEditEntry();
  };

  const renderEntryForm = (opts: {
    onSave: () => void;
    onCancel: () => void;
    saving: boolean;
    style?: CSSProperties;
  }) => (
    <div
      className="card pad"
      style={{
        margin: "6px 0 12px",
        background: "var(--surface-subtle)",
        display: "grid",
        gridTemplateColumns: `repeat(${timeLog.canPick ? 4 : 3}, minmax(0, 1fr)) minmax(0, 1.4fr) ${editingEntryId ? "140px " : ""}${startEndMode ? "110px 110px" : "90px"} auto auto`,
        gap: 10,
        alignItems: "end",
        ...opts.style,
      }}
    >
      {timeLog.canPick ? (
        <TeamMemberSelect
          id="time-entry-member"
          value={entryMemberId}
          onChange={setNewMemberId}
          members={timeLog.members}
          currentUserId={currentUser.id}
          fallbackName={memberDisplayName(userNames, currentUser, entryMemberId)}
        />
      ) : null}
      <div className="field">
        <label htmlFor="time-entry-client">Client</label>
        <ClientPicker
          id="time-entry-client"
          value={newClientId}
          options={[{ value: "", label: internalLabel }]}
          onChange={(cid) => {
            setNewClientId(cid);
            // A project of another client no longer fits.
            const keepProject = !(cid && newProjectId && projectClientId(newProjectId) !== cid);
            if (!keepProject) setNewProjectId("");
            setNewBillable(defaultBillable(cid, keepProject ? newProjectId : ""));
          }}
        />
      </div>
      <div className="field">
        <label htmlFor="time-entry-project">Project</label>
        <select
          id="time-entry-project"
          className="select"
          value={newProjectId}
          onChange={(e) => {
            setNewProjectId(e.target.value);
            setNewBillable(defaultBillable(newClientId, e.target.value));
          }}
        >
          <option value="">No project</option>
          {projectsForClient(projectsQuery.data ?? [], newClientId).map((p) => (
            <option key={p.sourceId} value={p.sourceId}>
              {p.title ?? p.sourceId}
            </option>
          ))}
        </select>
      </div>
      <div className="field">
        <label htmlFor="time-entry-service">Service</label>
        <select
          id="time-entry-service"
          className="select"
          value={newServiceId}
          onChange={(e) => setNewServiceId(e.target.value)}
        >
          <option value="">
            {(servicesQuery.data ?? []).length === 0 ? "No services yet" : "No service"}
          </option>
          {servicesForProject(
            servicesQuery.data ?? [],
            projectById(newProjectId),
            newServiceId,
          ).map((s) => (
            <option key={s.sourceId} value={s.sourceId}>
              {s.title ?? s.sourceId}
            </option>
          ))}
        </select>
      </div>
      <div className="field">
        <label htmlFor="time-entry-note">Note</label>
        <input
          id="time-entry-note"
          className="input"
          placeholder="Add a note…"
          value={newNote}
          onChange={(e) => setNewNote(e.target.value)}
        />
      </div>
      {editingEntryId ? (
        <div className="field">
          <label htmlFor="time-entry-date">Date</label>
          <DatePicker id="time-entry-date" value={editDate} onChange={(v) => setEditDate(v)} />
        </div>
      ) : null}
      {startEndMode ? (
        <>
          <div className="field">
            <label htmlFor="time-entry-start">Start</label>
            <input
              id="time-entry-start"
              type="time"
              className="input"
              value={newStart}
              onChange={(e) => setNewStart(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="time-entry-end">End</label>
            <input
              id="time-entry-end"
              type="time"
              className="input"
              value={newEnd}
              onChange={(e) => setNewEnd(e.target.value)}
            />
          </div>
        </>
      ) : (
        <div className="field">
          <label htmlFor="time-entry-duration">Time (H:MM)</label>
          <input
            id="time-entry-duration"
            className="input"
            value={newDuration}
            onChange={(e) => setNewDuration(e.target.value)}
            placeholder="H:MM"
            title="1:30, 1.5 or 1h30m"
          />
        </div>
      )}
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", columnGap: 10 }}>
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
        {newBillable &&
          retainerFor(
            newClientId || (newProjectId ? projectClientId(newProjectId) : ""),
            newProjectId,
            (editingEntryId && editDate) || selectedDate,
          ) && (
            <label
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
                height: 36,
                fontSize: 13,
              }}
              title="Draws down the client's retainer hours instead of billing this time hourly"
            >
              <input
                type="checkbox"
                className="ui-checkbox"
                checked={newApplyToRetainer}
                onChange={(e) => setNewApplyToRetainer(e.target.checked)}
              />
              Apply to retainer
            </label>
          )}
      </div>
      <div style={{ display: "flex", gap: 6 }}>
        <button
          type="button"
          className="btn primary sm"
          style={{ height: 36 }}
          onClick={opts.onSave}
          disabled={opts.saving}
        >
          Save
        </button>
        <button type="button" className="btn sm" style={{ height: 36 }} onClick={opts.onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );

  const handleExportCsv = async () => {
    // Every entry (the member's, when one is picked), as the few fields the server lists.
    const every = await fetchAllTimeEntries(memberFilter);
    exportCsv(
      "time-entries",
      every.map((e) => ({
        date: e.date,
        teamMember: memberDisplayName(userNames, currentUser, e.identitySourceId, undefined),
        client: e.clientName || internalLabel,
        project: e.projectName,
        service: e.serviceName,
        note: e.note,
        durationHMM: formatHMM(e.duration),
        hoursDecimal: (e.duration / 3600).toFixed(2),
        status: e.billed ? "Billed" : e.billable ? "Unbilled" : "Non-Billable",
      })),
    );
    toast(`Exported ${every.length} time entries to CSV`, "success");
  };

  // ---------- Week Matrix Rows ----------
  const weekMatrixRows = useMemo(() => {
    const keyMap = new Map<
      string,
      {
        rowId: string;
        projectId: string;
        clientId: string;
        serviceId: string;
        byDaySec: Record<string, number>;
        entriesByDay: Record<string, GenericRow[]>;
      }
    >();

    // Include any entries from the current week
    for (const wd of weekDays) {
      const list = entriesByDate.get(wd.iso) ?? [];
      for (const e of list) {
        const pid = entryProjectId(e);
        const cid = entryEffectiveClientId(e);
        const sid = entryServiceId(e);
        const key = `${pid}::${cid}::${sid}`;
        let item = keyMap.get(key);
        if (!item) {
          item = {
            rowId: key,
            projectId: pid,
            clientId: cid,
            serviceId: sid,
            byDaySec: {},
            entriesByDay: {},
          };
          keyMap.set(key, item);
        }
        item.byDaySec[wd.iso] = (item.byDaySec[wd.iso] ?? 0) + entryDurationSec(e);
        item.entriesByDay[wd.iso] = [...(item.entriesByDay[wd.iso] ?? []), e];
      }
    }

    // Include rows the user added with "Add Row"
    for (const cr of customWeekRows) {
      const key = `${cr.projectId}::${cr.clientId}::${cr.serviceId}`;
      if (!keyMap.has(key)) {
        keyMap.set(key, {
          rowId: key,
          projectId: cr.projectId,
          clientId: cr.clientId,
          serviceId: cr.serviceId,
          byDaySec: {},
          entriesByDay: {},
        });
      }
    }

    return Array.from(keyMap.values());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [weekDays, entriesByDate, customWeekRows, projectMap]);

  const handleWeekCellCommit = async (
    row: (typeof weekMatrixRows)[number],
    dayISO: string,
    rawText: string,
  ) => {
    const cellKey = `${row.rowId}::${dayISO}`;
    const clearDraft = () =>
      setWeekCellDrafts((prev) => {
        const next = { ...prev };
        delete next[cellKey];
        return next;
      });
    const newSec = parseDurationStrict(rawText);
    if (newSec === null) {
      toast(
        `"${rawText}" is not a valid duration. Use h:mm (e.g. 1:30) or hours (e.g. 1.5).`,
        "error",
      );
      clearDraft();
      return;
    }
    const existing = row.entriesByDay[dayISO] ?? [];
    const currentSec = row.byDaySec[dayISO] ?? 0;
    if (newSec === currentSec) {
      clearDraft();
      return;
    }
    if (existing.length > 1) {
      // A cell that sums several entries can't be edited as one value.
      toast("This day has several entries. Open the day and click an entry to edit it.", "error");
      clearDraft();
      return;
    }

    try {
      if (existing.length === 1) {
        const first = existing[0];
        if (newSec <= 0) {
          if (
            !window.confirm(
              `Delete the ${formatHMM(currentSec)} entry on ${formatDayLabel(dayISO)}?`,
            )
          ) {
            clearDraft();
            return;
          }
          await deleteEntry.mutateAsync(first.sourceId);
          toast(`Deleted entry on ${formatDayLabel(dayISO)}`, "success");
        } else {
          if (!confirmDayTotal(dayISO, newSec, [first.sourceId])) {
            clearDraft();
            return;
          }
          await updateEntry.mutateAsync({ sourceId: first.sourceId, body: { duration: newSec } });
          toast(`Updated ${formatDayLabel(dayISO)} to ${formatHMM(newSec)}`, "success");
        }
      } else if (newSec > 0) {
        if (!confirmDayTotal(dayISO, newSec)) {
          clearDraft();
          return;
        }
        await createEntry.mutateAsync({
          clientSourceId: row.clientId || null,
          projectSourceId: row.projectId || null,
          serviceSourceId: row.serviceId || null,
          duration: newSec,
          // Client work is billable; internal time (no client) and flat-rate projects are not.
          billable: defaultBillable(row.clientId, row.projectId),
          billed: false,
          isLogged: true,
          note: "",
          // The member the timesheet shows ("Hours Logged By"), else you: as the Day form does.
          identitySourceId: defaultMemberId || null,
          startedAt: `${dayISO}T12:00:00`,
        });
        toast(`Logged ${formatHMM(newSec)} on ${formatDayLabel(dayISO)}`, "success");
      }
      clearDraft();
    } catch (err) {
      toast(`Could not save time: ${err instanceof Error ? err.message : String(err)}`, "error");
    }
  };

  /** Week view → Copy Previous Week: the server logs last week's time again in this (empty) week. */
  const handleCopyPreviousWeek = async () => {
    const who = memberFilter && memberFilter !== currentUser.id ? memberFilter : "";
    setCopyingWeek(true);
    try {
      const res = await apiSend<{ ok: boolean; copied?: number; skipped?: number; error?: string }>(
        "/api/resources/timeEntries/all/actions/copy_previous_week",
        "POST",
        { weekStart: weekDays[0].iso, ...(who ? { identitySourceId: who } : {}) },
      );
      await qc.invalidateQueries({ queryKey: ["resources"] });
      const n = res.copied ?? 0;
      toast(
        `Copied ${n} time ${n === 1 ? "entry" : "entries"} from the previous week` +
          (res.skipped
            ? ` (${res.skipped} on projects you're no longer assigned to were left out)`
            : ""),
        "success",
      );
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setCopyingWeek(false);
    }
  };

  /**
   * FreshBooks: "Copy over all rows from the most recent timesheet": the rows (client, project,
   * service) of the latest earlier week with time, even weeks ago, added here blank to fill in.
   */
  const handleCopyLastTimesheetRows = async () => {
    const thisWeek = weekDays[0].iso;
    // The member's latest day with time before this week, and that week's entries (the server).
    const latest =
      (await fetchTimeEntriesSummary(memberFilter, { latestBefore: thisWeek })).latestBefore ?? "";
    if (!latest) {
      toast("There's no earlier timesheet to copy rows from", "error");
      return;
    }
    const weekOf = getWeekDays(latest, weekStart);
    const days = new Set(weekOf.map((d) => d.iso));
    const rows = new Map<string, { projectId: string; clientId: string; serviceId: string }>();
    const weekEntries = await fetchTimeEntriesWindow(
      { from: weekOf[0].iso, to: weekOf[weekOf.length - 1].iso },
      memberFilter,
    );
    for (const e of weekEntries) {
      if (!days.has(entryDateISO(e))) continue;
      const row = {
        projectId: entryProjectId(e),
        clientId: entryEffectiveClientId(e),
        serviceId: entryServiceId(e),
      };
      rows.set(`${row.projectId}::${row.clientId}::${row.serviceId}`, row);
    }
    setCustomWeekRows((prev) => {
      const have = new Set(prev.map((r) => `${r.projectId}::${r.clientId}::${r.serviceId}`));
      return [
        ...prev,
        ...Array.from(rows.entries())
          .filter(([k]) => !have.has(k))
          .map(([, r]) => r),
      ];
    });
    toast(
      `Copied ${rows.size} ${rows.size === 1 ? "row" : "rows"} from the week of ${formatDayLabel(getWeekDays(latest, weekStart)[0].iso)}`,
      "success",
    );
  };

  // ---------- Month Calendar Grid ----------
  const monthCalendar = useMemo(() => {
    const dt = parseISODate(selectedDate);
    const year = dt.getFullYear();
    const month = dt.getMonth();
    const firstOfMonth = new Date(year, month, 1, 12, 0, 0);
    const startOffset = (firstOfMonth.getDay() - weekStart + 7) % 7;
    const gridStart = new Date(year, month, 1 - startOffset, 12, 0, 0);

    const cells: Array<{
      iso: string;
      dayNum: number;
      inMonth: boolean;
      entries: GenericRow[];
      totalSec: number;
      billedSec: number;
      unbilledSec: number;
    }> = [];

    // Whole weeks: 5 or 6 rows, so a 31-day month starting late in the week keeps its last days.
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const cellCount = Math.ceil((startOffset + daysInMonth) / 7) * 7;
    for (let i = 0; i < cellCount; i++) {
      const cur = new Date(gridStart);
      cur.setDate(gridStart.getDate() + i);
      const iso = toISODate(cur);
      const list = entriesByDate.get(iso) ?? [];
      const { totalSec, billedSec, unbilledSec } = dayTimeTotals(
        list.map((e) => ({
          seconds: entryDurationSec(e),
          billed: entryIsBilled(e),
          billable: entryIsBillable(e),
        })),
      );
      cells.push({
        iso,
        dayNum: cur.getDate(),
        inMonth: cur.getMonth() === month,
        entries: list,
        totalSec,
        billedSec,
        unbilledSec,
      });
    }

    return {
      monthLabel: dt.toLocaleDateString(business.locale || undefined, {
        month: "long",
        year: "numeric",
      }),
      cells,
      monthTotalSec: cells.filter((c) => c.inMonth).reduce((sum, c) => sum + c.totalSec, 0),
    };
  }, [selectedDate, entriesByDate, business.locale, weekStart]);

  // ---------- All View Columns ----------
  const allColumns: ListColumn<GenericRow>[] = [
    {
      key: "date",
      header: "Team Member",
      subHeader: "Date",
      sortable: true,
      sortValue: (e) => entryDateISO(e),
      render: (e) => (
        <StackedCell primary={resolveMemberName(e)} secondary={formatDate(entryDateISO(e))} />
      ),
    },
    {
      key: "clientProject",
      header: "Client",
      subHeader: "Project",
      sortable: true,
      // Client, then project, as the server sorts it (sortTimeEntryList).
      sortValue: (e) =>
        `${resolveClientName(e).toLowerCase()}\u0000${resolveProjectName(e).toLowerCase()}`,
      render: (e) => (
        <StackedCell primary={resolveClientName(e)} secondary={resolveProjectName(e)} primaryHref />
      ),
    },
    {
      key: "serviceNote",
      header: "Service",
      subHeader: "Note",
      sortable: true,
      sortValue: (e) => resolveServiceName(e).toLowerCase(),
      render: (e) => (
        <StackedCell primary={resolveServiceName(e)} secondary={entryNote(e) || "—"} />
      ),
    },
    {
      key: "durationStatus",
      header: "Time",
      subHeader: "Status",
      num: true,
      sortable: true,
      sortValue: (e) => entryDurationSec(e),
      render: (e) => {
        const dur = entryDurationSec(e);
        const isBilled = entryIsBilled(e);
        const isBillable = entryIsBillable(e);
        const statusText = isBilled ? "Billed" : isBillable ? "Unbilled" : "Non-Billable";
        return (
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              alignItems: "flex-end",
              gap: 4,
            }}
          >
            <span
              style={{
                fontWeight: 600,
                color: "var(--ui-navy)",
                fontSize: 14,
                fontVariantNumeric: "tabular-nums",
              }}
            >
              {formatHMM(dur)}
            </span>
            <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <StatusBadge status={statusText} />
              {e.invoiceSourceId && (
                <button
                  type="button"
                  className="ui-onboard-cta"
                  style={{ fontSize: 11.5 }}
                  onClick={(ev) => {
                    ev.stopPropagation();
                    navigate({
                      to: "/invoices/$invoiceId",
                      params: (pp) => ({ ...pp, invoiceId: String(e.invoiceSourceId) }),
                    });
                  }}
                >
                  #{e.invoiceSourceId}
                </button>
              )}
            </div>
          </div>
        );
      },
    },
  ];

  // Generate Invoice (pages/ops/generate-invoice-modal.tsx): choose a client, then review the
  // unbilled time and expenses. Creating an invoice needs the Invoices module (employees and
  // contractors don't have it).
  const canInvoice = useSession().state?.permissions.modules.invoices === true;
  const openGenerateModal = (selectedIds?: string[]) => {
    if (!canInvoice) {
      toast(
        "Your role can't create invoices. Ask an owner or admin to invoice this time.",
        "error",
      );
      return;
    }
    setGenSelectedIds(selectedIds && selectedIds.length > 0 ? selectedIds : null);
    setShowGenerateModal(true);
  };

  return (
    <>
      {/* Header */}
      <div className="page-head" style={{ borderBottom: 0, marginBottom: 6, paddingBottom: 0 }}>
        <div>
          <h1>Time Tracking</h1>
        </div>
        <div className="actions" style={{ gap: 16 }}>
          <div ref={moreActionsMenuRef} className="dropdown" style={{ position: "relative" }}>
            <button
              type="button"
              style={{
                border: 0,
                background: "transparent",
                color: "var(--ui-navy)",
                fontWeight: 700,
                fontSize: 16,
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
                cursor: "pointer",
              }}
              aria-expanded={moreActionsOpen}
              onClick={() => setMoreActionsOpen((v) => !v)}
            >
              <span>More Actions</span>
              <ChevronDown size={17} style={{ color: "var(--accent)" }} />
            </button>
            {moreActionsOpen && (
              <div className="menu" onClick={() => setMoreActionsOpen(false)}>
                <button type="button" onClick={handleExportCsv}>
                  <Download size={15} /> Export Time Entries (CSV)
                </button>
                <button type="button" onClick={() => openFloatingTimer(false)}>
                  <Clock size={15} /> Open Floating Timer
                </button>
                {latestEntryDate && (
                  <button type="button" onClick={jumpToLatestEntry}>
                    <Sparkles size={15} /> Jump to Latest Entry
                  </button>
                )}
              </div>
            )}
          </div>

          {canInvoice ? (
            <button type="button" className="btn primary" onClick={() => openGenerateModal()}>
              Generate Invoice
            </button>
          ) : null}
        </div>
      </div>

      {/* Centered Segmented Pill Switch: Day | Week | Month | All */}
      <SegmentedPillSwitch<ViewMode>
        options={["Day", "Week", "Month", "All"]}
        value={view}
        onChange={setView}
      />

      {/* 3-Column Illustrated Onboarding Banner */}
      <OnboardingBanner
        storageKey="time-tracking-v1"
        headline="Track Your Time and Get Paid For Every Minute"
        columns={[
          {
            illustration: "timer-clock",
            title: "Get Paid for All Your Time",
            description: "You can track time with the timer, or by logging time manually.",
            ctaLabel: "Start a Timer",
            onCtaClick: () => openFloatingTimer(true),
          },
          {
            illustration: "timer-convert",
            title: "Convert Time into Invoices",
            description: "Accurately bill your clients for the time you've worked.",
            ctaLabel: "Generate an Invoice",
            onCtaClick: () => openGenerateModal(),
          },
          {
            illustration: "timer-multi",
            title: "Track Everything for Everyone",
            description: "Don't miss a billable moment by staying on top of billable hours.",
            ctaLabel: "View All Entries",
            onCtaClick: () => setView("All"),
          },
        ]}
      />

      {/* Date Navigation & Team Member Filter (shown in Day, Week, Month views) */}
      {view !== "All" && (
        <div
          style={{
            display: "flex",
            alignItems: "flex-end",
            justifyContent: "space-between",
            gap: 16,
            marginBottom: 14,
            flexWrap: "wrap",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
            <button
              type="button"
              className="icon-btn"
              style={{ width: 28, height: 28 }}
              onClick={() => shiftDate(-1)}
              aria-label="Previous period"
            >
              <ChevronLeft size={18} />
            </button>
            <button
              type="button"
              className="icon-btn"
              style={{ width: 28, height: 28 }}
              onClick={() => shiftDate(1)}
              aria-label="Next period"
            >
              <ChevronRight size={18} />
            </button>

            <span
              style={{
                fontSize: 16,
                fontWeight: 500,
                color: "var(--ui-navy)",
                marginLeft: 2,
              }}
            >
              {view === "Month"
                ? monthCalendar.monthLabel
                : view === "Week"
                  ? `${formatDayLabel(weekDays[0].iso)} – ${formatDayLabel(weekDays[6].iso)}`
                  : formatDayLabel(selectedDate)}
            </span>

            <CalendarButton
              className="icon-btn"
              iconSize={16}
              label="Choose a date"
              value={selectedDate}
              onChange={setSelectedDate}
            />

            <button type="button" className="btn sm" onClick={() => setSelectedDate(today)}>
              Today
            </button>

            {latestEntryDate && latestEntryDate !== selectedDate && (
              <button
                type="button"
                className="btn sm"
                style={{
                  background: "var(--accent-soft)",
                  borderColor: "var(--accent-border)",
                  color: "var(--accent)",
                }}
                onClick={jumpToLatestEntry}
                title="Jump to the most recent day with logged time"
              >
                <Sparkles size={13} /> Jump to Latest Entry
              </button>
            )}
          </div>

          {memberOptions.length > 1 && (
            <div className="field" style={{ minWidth: 230 }}>
              <label style={{ fontSize: 12, fontWeight: 500, color: "var(--text-muted)" }}>
                Hours Logged By
              </label>
              <select
                className="select"
                aria-label="Hours logged by"
                value={memberFilter}
                onChange={(e) => setMemberFilter(e.target.value)}
              >
                <option value="">All Team Members</option>
                {memberOptions.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>
      )}

      {/* FreshBooks: "You are viewing [name]'s timesheet" when Hours Logged By is someone else. */}
      {view !== "All" && memberFilter && memberFilter !== currentUser.id && (
        <div
          className="card pad"
          role="status"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
            marginBottom: 14,
            background: "var(--accent-soft)",
            borderColor: "var(--accent-border)",
          }}
        >
          <span>
            You are viewing{" "}
            <strong>
              {memberOptions.find((m) => m.id === memberFilter)?.name ?? "a team member"}
            </strong>
            ’s timesheet.
          </span>
          <button type="button" className="btn sm" onClick={() => setMemberFilter(currentUser.id)}>
            View My Timesheet
          </button>
        </div>
      )}

      {/* ==================== 1. DAY VIEW ==================== */}
      {view === "Day" && (
        <section>
          {/* Connected 7-Column Week Strip + Total */}
          <div
            className="tt-week-strip"
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(7, minmax(0, 1fr)) 140px",
              border: "1px solid var(--border-strong)",
              borderRadius: 6,
              overflow: "hidden",
              background: "var(--surface-muted)",
              marginBottom: 16,
            }}
          >
            {weekDays.map((wd) => {
              const isSelected = wd.iso === selectedDate;
              const list = entriesByDate.get(wd.iso) ?? [];
              const sec = list.reduce((s, e) => s + entryDurationSec(e), 0);
              return (
                <button
                  key={wd.iso}
                  type="button"
                  onClick={() => setSelectedDate(wd.iso)}
                  style={{
                    border: 0,
                    borderRight: "1px solid var(--border-strong)",
                    background: isSelected ? "var(--accent-soft)" : "transparent",
                    padding: "8px 12px",
                    textAlign: "left",
                    cursor: "pointer",
                    display: "flex",
                    flexDirection: "column",
                    gap: 4,
                    transition: "background 0.12s",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 5, fontSize: 13.5 }}>
                    <strong style={{ color: "var(--ui-navy)" }}>{wd.dayName}</strong>
                    {isSelected ? (
                      <span
                        style={{
                          background: "var(--accent-solid)",
                          color: "#ffffff",
                          fontWeight: 700,
                          fontSize: 12,
                          padding: "1px 6px",
                          borderRadius: 4,
                          lineHeight: 1.25,
                        }}
                      >
                        {wd.dayNum}
                      </span>
                    ) : (
                      <span style={{ color: "var(--text-muted)" }}>{wd.dayNum}</span>
                    )}
                  </div>
                  <div
                    style={{
                      fontSize: 12.5,
                      color: sec > 0 ? "var(--ui-navy)" : "var(--text-muted)",
                      fontWeight: sec > 0 ? 600 : 400,
                    }}
                  >
                    {sec > 0 ? formatHMM(sec) : "—"}
                  </div>
                </button>
              );
            })}
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "flex-end",
                padding: "8px 14px",
                fontSize: 14,
                color: "var(--ui-navy)",
                fontWeight: 500,
              }}
            >
              Total: {totalText(weekTotalSec)}
            </div>
          </div>

          {/* Column Headers */}
          <div
            className="tt-day-head"
            style={{
              display: "grid",
              gridTemplateColumns: "220px 1fr 160px",
              padding: "8px 12px",
              borderBottom: "1px solid var(--border-strong)",
              fontSize: 12,
              color: "var(--text-muted)",
            }}
          >
            <div>
              Team Member / <strong style={{ color: "var(--ui-navy)" }}>Date ▲</strong>
            </div>
            <div>Client / Project / Service / Note</div>
            <div style={{ textAlign: "right" }}>Time / Status</div>
          </div>

          {/* Action Bar inside Table: Dashed [+ New Entry] + Bordered [▶ Start Timer] */}
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "1fr 180px",
              gap: 10,
              padding: "10px 6px",
            }}
          >
            <button
              type="button"
              className="ui-dashed-add-row"
              style={{ margin: 0, height: 38 }}
              onClick={toggleInlineNew}
            >
              <Plus size={16} />
              <span>New Entry</span>
            </button>
            <button
              type="button"
              className="btn"
              style={{
                height: 38,
                fontWeight: 700,
                color: "var(--ui-navy)",
                borderColor: "var(--control-border)",
              }}
              onClick={() => openFloatingTimer(true)}
            >
              <Play size={14} style={{ fill: "var(--text-muted)", color: "var(--text-muted)" }} />
              <span>Start Timer</span>
            </button>
          </div>

          {/* Inline Entry Creation Row */}
          {showInlineNew &&
            renderEntryForm({
              onSave: handleCreateInlineEntry,
              onCancel: () => setShowInlineNew(false),
              saving: createEntry.isPending,
            })}

          {/* Day Entries List */}
          {windowFailed && <LoadError what="time entries" onRetry={retryWindow} />}
          {windowPending && <Loading />}
          {!windowFailed && !windowPending && dayEntries.length === 0 && !showInlineNew && (
            <p className="muted" style={{ padding: "14px 12px", margin: 0 }}>
              {summaryQuery.data?.hasEntries === false
                ? "You haven't tracked any time yet. Click “New Entry” to log time, or start the timer."
                : `No time logged on ${formatDayLabel(selectedDate)}.`}
            </p>
          )}
          {dayEntries.length > 0 && (
            <table className="tbl tt-day-entries">
              <tbody>
                {dayEntries.map((e) => {
                  const dur = entryDurationSec(e);
                  const isBilled = entryIsBilled(e);
                  const isBillable = entryIsBillable(e);
                  const note = entryNote(e);
                  if (e.sourceId === editingEntryId) {
                    return (
                      <tr key={e.sourceId}>
                        <td colSpan={3} style={{ padding: 0 }}>
                          {renderEntryForm({
                            onSave: handleSaveEditedEntry,
                            onCancel: cancelEditEntry,
                            saving: updateEntry.isPending,
                            style: { margin: "6px 0" },
                          })}
                        </td>
                      </tr>
                    );
                  }
                  return (
                    <tr
                      key={e.sourceId}
                      tabIndex={0}
                      title={
                        entryIsLocked(e)
                          ? "On an invoice, so it can't be edited"
                          : rightsOf(e).canEdit
                            ? "Click to edit"
                            : undefined
                      }
                      style={{ cursor: rightsOf(e).canEdit ? "pointer" : "default" }}
                      onClick={() => startEditEntry(e)}
                      onKeyDown={(ev) => {
                        if (ev.key === "Enter" && ev.target === ev.currentTarget) startEditEntry(e);
                      }}
                    >
                      <td style={{ width: 220 }}>
                        <StackedCell
                          primary={resolveMemberName(e)}
                          secondary={formatDate(entryDateISO(e))}
                        />
                      </td>
                      <td>
                        <div style={{ fontWeight: 600, color: "var(--ui-navy)" }}>
                          {resolveClientName(e)} — {resolveProjectName(e)}
                        </div>
                        <div className="cell-sub">
                          <strong>{resolveServiceName(e)}</strong>
                          {note ? ` · ${note}` : ""}
                        </div>
                      </td>
                      <td className="num" style={{ width: 250 }}>
                        <div
                          style={{
                            display: "inline-flex",
                            alignItems: "center",
                            gap: 10,
                          }}
                        >
                          <div style={{ textAlign: "right" }}>
                            <div
                              style={{
                                fontWeight: 700,
                                fontSize: 14.5,
                                fontVariantNumeric: "tabular-nums",
                              }}
                            >
                              {formatHMM(dur)}
                            </div>
                            {startEndMode && entryStartMin(e, business.timezone) !== null ? (
                              <div className="cell-sub" style={{ whiteSpace: "nowrap" }}>
                                {formatClock(entryStartMin(e, business.timezone)!)} –{" "}
                                {formatClock(entryStartMin(e, business.timezone)! + dur / 60)}
                              </div>
                            ) : null}
                            <StatusBadge
                              status={
                                isBilled ? "Billed" : isBillable ? "Unbilled" : "Non-Billable"
                              }
                            />
                          </div>
                          <span
                            style={{ position: "relative", display: "inline-flex" }}
                            ref={playMenuFor === e.sourceId ? playMenuRef : undefined}
                          >
                            <button
                              type="button"
                              className="btn ghost sm"
                              aria-expanded={
                                // Older unbilled time opens a menu (Start Today / Resume).
                                canResume(e) && entryDateISO(e) !== today
                                  ? playMenuFor === e.sourceId
                                  : undefined
                              }
                              title={
                                entryDateISO(e) === today && canResume(e)
                                  ? "Resume Timer"
                                  : "Start Timer"
                              }
                              aria-label="Start or resume a timer for this entry"
                              onClick={(ev) => {
                                ev.stopPropagation();
                                onPlayEntry(e);
                              }}
                            >
                              <Play size={14} />
                            </button>
                            {playMenuFor === e.sourceId && (
                              <div
                                className="menu"
                                style={{ right: 0, top: "100%", minWidth: 210 }}
                                onClick={(ev) => ev.stopPropagation()}
                              >
                                <button type="button" onClick={() => timerFromEntry(e, false)}>
                                  <Play size={14} /> Start Timer Today
                                </button>
                                <button type="button" onClick={() => timerFromEntry(e, true)}>
                                  <Clock size={14} /> Resume Timer on{" "}
                                  {formatDayLabel(entryDateISO(e))}
                                </button>
                              </div>
                            )}
                          </span>
                          {rightsOf(e).canEdit ? (
                            <button
                              type="button"
                              className="btn ghost sm tt-row-edit"
                              title="Edit entry"
                              aria-label="Edit entry"
                              onClick={(ev) => {
                                ev.stopPropagation();
                                startEditEntry(e);
                              }}
                            >
                              <Pencil size={14} />
                            </button>
                          ) : null}
                          {rightsOf(e).canDelete ? (
                            <button
                              type="button"
                              className="btn ghost sm"
                              title="Delete entry"
                              onClick={async (ev) => {
                                ev.stopPropagation();
                                if (!window.confirm("Delete this time entry?")) return;
                                try {
                                  await deleteEntry.mutateAsync(e.sourceId);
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
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}

          {/* Gray Footer Bar: Daily Total: X:XX */}
          <div
            style={{
              background: "var(--surface-muted)",
              borderTop: "1px solid var(--border-strong)",
              borderBottom: "1px solid var(--border-strong)",
              padding: "12px 14px",
              textAlign: "right",
              fontSize: 14,
              color: "var(--ui-navy)",
              marginTop: 4,
            }}
          >
            Daily Total: {totalText(dayTotalSec)}
          </div>

          <div className="ui-share-feedback" style={{ marginTop: 40 }}>
            We’d like to hear your thoughts on how we can make Time Tracking better.{" "}
            <a href={FEEDBACK_URL} target="_blank" rel="noopener noreferrer">
              Share Feedback
            </a>
          </div>
        </section>
      )}

      {/* ==================== 2. WEEK VIEW ==================== */}
      {view === "Week" && (
        <section className="card">
          <div className="card-head">
            <h2>Weekly Timesheet</h2>
            <div className="actions">
              <button
                type="button"
                className="btn sm"
                onClick={handleCopyPreviousWeek}
                disabled={copyingWeek || weekTotalSec > 0}
                title={
                  weekTotalSec > 0
                    ? "This week already has time. Copy the previous week into an empty week."
                    : "Log the previous week's time again this week, row by row"
                }
              >
                <Copy size={14} /> Copy Previous Week
              </button>
              <button
                type="button"
                className="btn sm"
                onClick={handleCopyLastTimesheetRows}
                title="Add the rows of your most recent timesheet to this week, with no hours"
              >
                <Copy size={14} /> Copy Rows from Last Timesheet
              </button>
              <button type="button" className="btn sm" onClick={() => setShowAddRow((v) => !v)}>
                <Plus size={14} /> Add Row
              </button>
            </div>
          </div>

          {showAddRow && (
            <div
              className="pad"
              style={{
                display: "grid",
                gridTemplateColumns: "1fr 1fr 1fr auto",
                gap: 10,
                alignItems: "end",
                background: "var(--surface-subtle)",
                borderBottom: "1px solid var(--border)",
              }}
            >
              <div className="field">
                <label htmlFor="add-row-client">Client</label>
                <ClientPicker
                  id="add-row-client"
                  value={addRowClientId}
                  options={[{ value: "", label: internalLabel }]}
                  onChange={(cid) => {
                    setAddRowClientId(cid);
                    if (cid && addRowProjectId && projectClientId(addRowProjectId) !== cid)
                      setAddRowProjectId("");
                  }}
                />
              </div>
              <div className="field">
                <label htmlFor="add-row-project">Project</label>
                <select
                  id="add-row-project"
                  className="select"
                  value={addRowProjectId}
                  onChange={(e) => {
                    setAddRowProjectId(e.target.value);
                    const cid = e.target.value ? projectClientId(e.target.value) : "";
                    if (cid) setAddRowClientId(cid);
                  }}
                >
                  <option value="">No project</option>
                  {projectsForClient(projectsQuery.data ?? [], addRowClientId).map((p) => (
                    <option key={p.sourceId} value={p.sourceId}>
                      {p.title ?? p.sourceId}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label htmlFor="add-row-service">Service</label>
                <select
                  id="add-row-service"
                  className="select"
                  value={addRowServiceId}
                  onChange={(e) => setAddRowServiceId(e.target.value)}
                >
                  <option value="">No service</option>
                  {servicesForProject(
                    servicesQuery.data ?? [],
                    projectById(addRowProjectId),
                    addRowServiceId,
                  ).map((sv) => (
                    <option key={sv.sourceId} value={sv.sourceId}>
                      {sv.title ?? sv.sourceId}
                    </option>
                  ))}
                </select>
              </div>
              <div style={{ display: "flex", gap: 6 }}>
                <button
                  type="button"
                  className="btn primary sm"
                  style={{ height: 36 }}
                  onClick={() => {
                    setCustomWeekRows((prev) => [
                      ...prev,
                      {
                        projectId: addRowProjectId,
                        clientId: addRowClientId,
                        serviceId: addRowServiceId,
                      },
                    ]);
                    setShowAddRow(false);
                  }}
                >
                  Add
                </button>
                <button
                  type="button"
                  className="btn sm"
                  style={{ height: 36 }}
                  onClick={() => setShowAddRow(false)}
                >
                  Cancel
                </button>
              </div>
            </div>
          )}

          {/* Outside the wide table, so it shows in full on a phone (#660). */}
          {windowFailed && <LoadError what="time entries" onRetry={retryWindow} />}
          {windowPending && <Loading />}
          <div className="table-wrap">
            <table className="tbl">
              <thead>
                <tr>
                  <th style={{ minWidth: 190 }}>Client / Project / Service</th>
                  {weekDays.map((wd) => (
                    <th key={wd.iso} className="num" style={{ width: 82 }}>
                      <div>
                        <strong>{wd.dayName}</strong> {wd.dayNum}
                      </div>
                    </th>
                  ))}
                  <th className="num" style={{ width: 96 }}>
                    Row Total
                  </th>
                </tr>
              </thead>
              <tbody>
                {!windowFailed && !windowPending && weekMatrixRows.length === 0 && (
                  <tr>
                    <td colSpan={9} className="muted" style={{ padding: 18, textAlign: "center" }}>
                      No time logged this week. Use “Add Row” to pick a client, project and service,
                      then type hours into the days.
                    </td>
                  </tr>
                )}
                {weekMatrixRows.map((row) => {
                  const proj = row.projectId ? projectMap.get(row.projectId) : undefined;
                  const anyEntry = Object.values(row.entriesByDay).flat()[0];
                  const pName = row.projectId
                    ? (proj?.title ??
                      (anyEntry && entryName(anyEntry, "projectName")) ??
                      "Unknown project")
                    : "No project";
                  const cName = row.clientId
                    ? (cMap.get(row.clientId) ??
                      (anyEntry && entryName(anyEntry, "clientName")) ??
                      "Unknown client")
                    : internalLabel;
                  const sName = row.serviceId
                    ? (serviceMap.get(row.serviceId) ?? "Unknown service")
                    : "No service";
                  const rowTotalSec = weekDays.reduce(
                    (s, wd) => s + (row.byDaySec[wd.iso] ?? 0),
                    0,
                  );

                  return (
                    <tr key={row.rowId} style={{ cursor: "default" }}>
                      <td>
                        <StackedCell
                          primary={`${cName} — ${pName}`}
                          secondary={`Service: ${sName}`}
                        />
                      </td>
                      {weekDays.map((wd) => {
                        const cellKey = `${row.rowId}::${wd.iso}`;
                        const existingSec = row.byDaySec[wd.iso] ?? 0;
                        const multi = (row.entriesByDay[wd.iso] ?? []).length > 1;
                        const displayVal =
                          weekCellDrafts[cellKey] !== undefined
                            ? weekCellDrafts[cellKey]
                            : existingSec > 0
                              ? formatHMM(existingSec)
                              : "";
                        return (
                          <td key={wd.iso} className="num">
                            <input
                              className="input"
                              style={{
                                width: 64,
                                height: 32,
                                textAlign: "right",
                                padding: "0 8px",
                                fontVariantNumeric: "tabular-nums",
                                fontWeight: existingSec > 0 ? 600 : 400,
                              }}
                              placeholder="0:00"
                              value={displayVal}
                              readOnly={multi}
                              title={
                                multi
                                  ? "Several entries on this day: edit them in Day view"
                                  : undefined
                              }
                              onChange={(e) =>
                                setWeekCellDrafts((prev) => ({
                                  ...prev,
                                  [cellKey]: e.target.value,
                                }))
                              }
                              onBlur={(e) => {
                                void handleWeekCellCommit(row, wd.iso, e.target.value);
                              }}
                            />
                          </td>
                        );
                      })}
                      <td
                        className="num"
                        style={{
                          fontWeight: 700,
                          fontVariantNumeric: "tabular-nums",
                          verticalAlign: "middle",
                        }}
                      >
                        {formatHMM(rowTotalSec)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
              <tfoot>
                <tr style={{ background: "var(--surface-muted)", fontWeight: 700 }}>
                  <td style={{ padding: "12px" }}>Daily Column Totals</td>
                  {weekDays.map((wd) => {
                    const colSec = (entriesByDate.get(wd.iso) ?? []).reduce(
                      (s, e) => s + entryDurationSec(e),
                      0,
                    );
                    return (
                      <td
                        key={wd.iso}
                        className="num"
                        style={{ padding: "12px", fontVariantNumeric: "tabular-nums" }}
                      >
                        {totalText(colSec)}
                      </td>
                    );
                  })}
                  <td
                    className="num"
                    style={{
                      padding: "12px",
                      color: "var(--accent)",
                      fontVariantNumeric: "tabular-nums",
                    }}
                  >
                    {totalText(weekTotalSec)}
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>
        </section>
      )}

      {/* ==================== 3. MONTH VIEW ==================== */}
      {view === "Month" && (
        <section>
          {windowFailed && <LoadError what="time entries" onRetry={retryWindow} />}
          {windowPending && <Loading />}
          <div className="card" style={{ overflow: "hidden", marginBottom: 18 }}>
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(7, minmax(0, 1fr)) 96px",
                background: "var(--surface-muted)",
                borderBottom: "1px solid var(--border)",
              }}
            >
              {localDayNames(weekStart).map((dn) => (
                <div
                  key={dn}
                  style={{
                    padding: "10px 12px",
                    fontSize: 12.5,
                    fontWeight: 700,
                    color: "var(--ui-navy)",
                    borderRight: "1px solid var(--border)",
                  }}
                >
                  {dn}
                </div>
              ))}
              <div
                style={{
                  padding: "10px 12px",
                  fontSize: 12.5,
                  fontWeight: 700,
                  color: "var(--ui-navy)",
                  textAlign: "right",
                }}
              >
                Week
              </div>
            </div>

            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(7, minmax(0, 1fr)) 96px",
              }}
            >
              {monthCalendar.cells.map((cell, i) => {
                const isSelected = cell.iso === selectedDate;
                // FreshBooks' month view totals each week at the end of its row.
                const weekTotal =
                  i % 7 === 6
                    ? monthCalendar.cells
                        .slice(i - 6, i + 1)
                        .reduce((sum, c) => sum + c.totalSec, 0)
                    : null;
                return [
                  <button
                    key={cell.iso}
                    type="button"
                    onClick={() => setSelectedDate(cell.iso)}
                    style={{
                      minHeight: 98,
                      padding: 10,
                      border: 0,
                      borderRight: "1px solid var(--border)",
                      borderBottom: "1px solid var(--border)",
                      background: isSelected
                        ? "var(--accent-soft)"
                        : cell.inMonth
                          ? "var(--surface)"
                          : "var(--surface-subtle)",
                      textAlign: "left",
                      display: "flex",
                      flexDirection: "column",
                      justifyContent: "space-between",
                      cursor: "pointer",
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        width: "100%",
                      }}
                    >
                      <span
                        style={{
                          fontWeight: isSelected ? 700 : 500,
                          fontSize: 13,
                          color: isSelected
                            ? "#ffffff"
                            : cell.inMonth
                              ? "var(--ui-navy)"
                              : "var(--text-faint)",
                          background: isSelected ? "var(--accent-solid)" : "transparent",
                          borderRadius: 4,
                          padding: isSelected ? "1px 6px" : 0,
                        }}
                      >
                        {cell.dayNum}
                      </span>
                      {cell.totalSec > 0 && (
                        <span className="badge blue" style={{ minWidth: 0, padding: "1px 7px" }}>
                          {formatHMM(cell.totalSec)}
                        </span>
                      )}
                    </div>

                    {cell.totalSec > 0 && (
                      <div style={{ fontSize: 11, color: "var(--text-muted)", marginTop: 6 }}>
                        {cell.billedSec > 0 && (
                          <div style={{ color: "var(--green)", fontWeight: 600 }}>
                            Billed: {formatHMM(cell.billedSec)}
                          </div>
                        )}
                        {cell.unbilledSec > 0 && (
                          <div style={{ color: "var(--accent)", fontWeight: 600 }}>
                            Unbilled: {formatHMM(cell.unbilledSec)}
                          </div>
                        )}
                        <div
                          style={{
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                            marginTop: 2,
                          }}
                        >
                          {resolveProjectName(cell.entries[0])}
                        </div>
                      </div>
                    )}
                  </button>,
                  weekTotal !== null ? (
                    <div
                      key={`week-${cell.iso}`}
                      style={{
                        padding: 10,
                        borderBottom: "1px solid var(--border)",
                        background: "var(--surface-subtle)",
                        textAlign: "right",
                        fontSize: 13,
                        fontWeight: 600,
                        color: weekTotal > 0 ? "var(--ui-navy)" : "var(--text-muted)",
                        fontVariantNumeric: "tabular-nums",
                      }}
                      aria-label={`Week total ${formatHMM(weekTotal)}`}
                    >
                      {weekTotal > 0 ? formatHMM(weekTotal) : "—"}
                    </div>
                  ) : null,
                ];
              })}
            </div>
            <div
              style={{
                background: "var(--surface-muted)",
                borderTop: "1px solid var(--border)",
                padding: "12px 14px",
                textAlign: "right",
                fontSize: 14,
                color: "var(--ui-navy)",
              }}
            >
              Monthly Total: {totalText(monthCalendar.monthTotalSec)}
            </div>
          </div>

          {/* Selected Day Details Drawer inside Month View */}
          <div className="card pad">
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                marginBottom: 12,
              }}
            >
              <h3 style={{ margin: 0 }}>
                Entries for {formatDayLabel(selectedDate)} ({totalText(dayTotalSec)})
              </h3>
              <div style={{ display: "flex", gap: 8 }}>
                <button type="button" className="btn sm" onClick={toggleInlineNew}>
                  <Plus size={14} /> New Entry
                </button>
              </div>
            </div>
            {showInlineNew &&
              renderEntryForm({
                onSave: handleCreateInlineEntry,
                onCancel: () => setShowInlineNew(false),
                saving: createEntry.isPending,
              })}
            {dayEntries.length > 0 ? (
              <table className="tbl">
                <thead>
                  <tr>
                    <th>Client / Project</th>
                    <th>Service / Note</th>
                    <th className="num">Duration</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {dayEntries.map((e) => {
                    const isBilled = entryIsBilled(e);
                    const isBillable = entryIsBillable(e);
                    return (
                      <tr
                        key={e.sourceId}
                        title={
                          entryIsLocked(e)
                            ? "On an invoice, so it can't be edited"
                            : rightsOf(e).canEdit
                              ? "Click to edit"
                              : undefined
                        }
                        style={{ cursor: rightsOf(e).canEdit ? "pointer" : "default" }}
                        onClick={() => startEditEntry(e)}
                      >
                        <td>
                          {resolveClientName(e)} — <strong>{resolveProjectName(e)}</strong>
                        </td>
                        <td>
                          {resolveServiceName(e)} ·{" "}
                          <span className="muted">{entryNote(e) || "—"}</span>
                        </td>
                        <td className="num" style={{ fontWeight: 700 }}>
                          {formatHMM(entryDurationSec(e))}
                        </td>
                        <td>
                          <StatusBadge
                            status={isBilled ? "Billed" : isBillable ? "Unbilled" : "Non-Billable"}
                          />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            ) : windowFailed || windowPending ? null : (
              // A failed load is shown above with Retry, not as an empty day (#540).
              <p className="muted" style={{ margin: 0 }}>
                No entries logged on {formatDayLabel(selectedDate)}. Click “New Entry” to add one.
              </p>
            )}
          </div>
        </section>
      )}

      {/* ==================== 4. ALL VIEW ==================== */}
      {view === "All" && (
        <DataTable
          title="All Time Entries"
          resourceLabel="Time Entries"
          // Time entries are never archived, and Delete removes them for good (#342).
          showArchivedToggle={false}
          rows={listQuery.data?.rows ?? []}
          columns={allColumns}
          rowKey={(e) => e.sourceId}
          server={{
            total: listQuery.data?.total ?? 0,
            onQueryChange: setAllTable,
            filters: { member: memberFilter },
            selectAll: async () =>
              (await fetchAllTimeEntries(memberFilter, allTable)).map(listRowAsEntry),
          }}
          onRowClick={startEditEntry}
          onEditRow={(e) => startEditEntry(e)}
          searchPlaceholder="Search note, client, or project"
          dashedAddRow={{
            label: "New Time Entry",
            onClick: () => {
              setView("Day");
              setShowInlineNew(true);
            },
          }}
          filterFields={[
            {
              key: "status",
              label: "Billing Status",
              type: "select",
              options: ["Billed", "Unbilled", "Billable", "Non-Billable"],
              match: (e, val) => {
                const isBilled = entryIsBilled(e);
                const isBillable = entryIsBillable(e);
                if (val === "Billed") return isBilled;
                if (val === "Unbilled") return !isBilled && isBillable;
                if (val === "Billable") return isBillable;
                if (val === "Non-Billable") return !isBillable;
                return true;
              },
            },
            {
              key: "project",
              label: "Project",
              type: "select",
              options: (projectsQuery.data ?? []).map((p) => ({
                value: p.sourceId,
                label: p.title ?? p.sourceId,
              })),
              match: (e, val) => entryProjectId(e) === val,
            },
          ]}
          bulkActions={[
            {
              label: "Mark as Billed",
              icon: <CheckCircle2 size={13} />,
              onClick: async (selected, clear) => {
                const ids = selected.filter((e) => !entryIsBilled(e)).map((e) => e.sourceId);
                if (!ids.length) {
                  toast("The selected entries are already billed", "error");
                  return;
                }
                // One request: the server marks all of them or none (Non-Billable time can't be).
                try {
                  const res = await apiSend<{ ok: boolean; error?: string }>(
                    `/api/resources/timeEntries/${encodeURIComponent(ids[0])}/actions/mark_billed`,
                    "POST",
                    { timeEntryIds: ids },
                  );
                  if (!res.ok) throw new Error(res.error || "Couldn't mark the entries as billed");
                  toast(
                    `Marked ${ids.length} time ${ids.length === 1 ? "entry" : "entries"} as Billed`,
                    "success",
                  );
                } catch (err) {
                  toast(err instanceof Error ? err.message : String(err), "error");
                } finally {
                  await qc.invalidateQueries({ queryKey: ["resources"] });
                  clear();
                }
              },
            },
            {
              // Undo "Mark as Billed". Time on an invoice is released by removing it from the invoice.
              label: "Mark as Unbilled",
              icon: <CheckCircle2 size={13} />,
              onClick: async (selected, clear) => {
                const ids = selected.filter((e) => entryIsBilled(e)).map((e) => e.sourceId);
                if (!ids.length) {
                  toast("None of the selected entries are billed", "error");
                  return;
                }
                try {
                  const res = await apiSend<{ ok: boolean; error?: string }>(
                    `/api/resources/timeEntries/${encodeURIComponent(ids[0])}/actions/mark_unbilled`,
                    "POST",
                    { timeEntryIds: ids },
                  );
                  if (!res.ok)
                    throw new Error(res.error || "Couldn't mark the entries as unbilled");
                  toast(
                    `Marked ${ids.length} time ${ids.length === 1 ? "entry" : "entries"} as Unbilled`,
                    "success",
                  );
                } catch (err) {
                  toast(err instanceof Error ? err.message : String(err), "error");
                } finally {
                  await qc.invalidateQueries({ queryKey: ["resources"] });
                  clear();
                }
              },
            },
            {
              label: "Generate Invoice",
              icon: <FilePlus size={13} />,
              onClick: (selected, clear) => {
                // Bill exactly the selected entries.
                clear();
                openGenerateModal(selected.map((e) => e.sourceId));
              },
            },
            ...(can("DELETE", "/api/resources/timeEntries/_")
              ? [
                  {
                    label: "Delete",
                    icon: <Trash2 size={13} />,
                    danger: true,
                    onClick: async (selected: GenericRow[], clear: () => void) => {
                      const billed = selected.filter((e) => entryIsLocked(e)).length;
                      const others = selected.filter(
                        (e) => !entryIsLocked(e) && !mayDelete(e),
                      ).length;
                      const deletable = selected.filter((e) => rightsOf(e).canDelete);
                      if (deletable.length === 0) {
                        toast(
                          others
                            ? "You can only delete your own time entries."
                            : "Billed time can't be deleted. Remove it from its invoice first.",
                          "error",
                        );
                        return;
                      }
                      if (
                        !window.confirm(
                          `Delete ${deletable.length} time entries? This cannot be undone.${billed ? ` ${billed} billed ${billed === 1 ? "entry is" : "entries are"} kept.` : ""}`,
                        )
                      )
                        return;
                      let failed = 0;
                      for (const e of deletable) {
                        try {
                          await deleteEntry.mutateAsync(e.sourceId);
                        } catch {
                          failed++;
                        }
                      }
                      if (failed)
                        toast(
                          `${failed} of ${deletable.length} entries could not be deleted`,
                          "error",
                        );
                      else
                        toast(
                          `Deleted ${deletable.length} time entries${billed ? `; ${billed} billed kept` : ""}`,
                          "success",
                        );
                      clear();
                    },
                  },
                ]
              : []),
          ]}
          onDeleteRow={
            can("DELETE", "/api/resources/timeEntries/_")
              ? async (e) => {
                  if (!rightsOf(e).canDelete) {
                    toast(
                      entryIsLocked(e)
                        ? "This entry is on an invoice, so it can't be deleted."
                        : "You can only delete your own time entries.",
                      "error",
                    );
                    return;
                  }
                  if (!window.confirm("Delete this time entry?")) return;
                  try {
                    await deleteEntry.mutateAsync(e.sourceId);
                    toast("Time entry deleted", "success");
                  } catch (err) {
                    toast(
                      `Could not delete entry: ${err instanceof Error ? err.message : String(err)}`,
                      "error",
                    );
                  }
                }
              : undefined
          }
          loading={listQuery.isLoading}
          loadError={listQuery.data ? undefined : listQuery.error}
          onRetry={() => void listQuery.refetch()}
          emptyMessage="No time entries yet. Log time from Day view or start the timer."
        />
      )}

      {showGenerateModal && (
        <GenerateInvoiceModal
          onClose={() => {
            setShowGenerateModal(false);
            setGenSelectedIds(null);
          }}
          baseCurrency={baseCurrency}
          selectedIds={genSelectedIds}
          clientId={generateClientId}
          refreshKey={entriesQuery.dataUpdatedAt}
        />
      )}
    </>
  );
}
