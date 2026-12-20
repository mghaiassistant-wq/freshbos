/**
 * Recurring expense schedule fields and API hooks, shared by the New Expense form ("Make Recurring")
 * and the Recurring Expenses pages. Matches FreshBooks' expense settings: Next Expense Date, How Often
 * (Weekly, Monthly, Yearly or Custom) and How Many? (Infinite, or a number of expenses).
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Field } from "../components/form-bits";
import { DatePicker, Select } from "../components/inputs";
import { apiGet, apiSend } from "../lib/api";
import { DecimalInput } from "../components/decimal-input";

export type RecurringExpense = {
  sourceId: string;
  status: "active" | "paused" | "completed" | string;
  frequency: string;
  startDate: string | null;
  nextDate: string | null;
  endDate: string | null;
  occurrences: number;
  totalOccurrences: number;
  staffSourceId: string | null;
  staffName: string | null;
  vendor: string | null;
  categorySourceId: string | null;
  categoryName: string | null;
  amount: string | null;
  currencyCode: string | null;
  template: Record<string, unknown> | null;
  imported: boolean;
  lastError: string | null;
  expenseCount: number;
  lastExpenseDate: string | null;
};

export type ScheduleValues = {
  /** "w" | "m" | "y" | "custom" */
  preset: string;
  customCount: string;
  customUnit: "d" | "w" | "m" | "y";
  nextDate: string;
  howMany: "infinite" | "count" | "until";
  count: string;
  endDate: string;
};

const PRESETS = ["w", "m", "y"];
const UNIT_LABELS: Record<string, [string, string]> = {
  d: ["day", "days"],
  w: ["week", "weeks"],
  m: ["month", "months"],
  y: ["year", "years"],
};

function parseCode(code: string): { count: number; unit: "d" | "w" | "m" | "y" } {
  const m = /^(\d*)([dwmy])$/i.exec(code.trim());
  if (!m) return { count: 1, unit: "m" };
  return { count: Number(m[1] || 1), unit: m[2].toLowerCase() as "d" | "w" | "m" | "y" };
}

/** "Weekly", "Monthly", "Yearly", or "Every 3 months". */
export function frequencyLabel(code: string): string {
  const { count, unit } = parseCode(code);
  if (count === 1) {
    if (unit === "d") return "Daily";
    if (unit === "w") return "Weekly";
    if (unit === "m") return "Monthly";
    return "Yearly";
  }
  return `Every ${count} ${UNIT_LABELS[unit][1]}`;
}

export function emptySchedule(today: string): ScheduleValues {
  return {
    preset: "m",
    customCount: "2",
    customUnit: "w",
    nextDate: today,
    howMany: "infinite",
    count: "12",
    endDate: "",
  };
}

export function scheduleFromTemplate(r: RecurringExpense, today: string): ScheduleValues {
  const { count, unit } = parseCode(r.frequency);
  const preset = count === 1 && PRESETS.includes(unit) ? unit : "custom";
  // "How Many?" counts what's left, like FreshBooks' "N remaining".
  const remaining = r.totalOccurrences > 0 ? Math.max(r.totalOccurrences - r.occurrences, 0) : 0;
  return {
    preset,
    customCount: String(count),
    customUnit: unit,
    nextDate: r.nextDate ?? today,
    howMany: r.totalOccurrences > 0 ? "count" : r.endDate ? "until" : "infinite",
    // A finished schedule has 0 left: an unchanged save must not add one more (#313).
    count: String(r.totalOccurrences > 0 ? remaining : 1),
    endDate: r.endDate ?? "",
  };
}

/** The frequency code to send ("m", "2w", ...). */
export function scheduleFrequency(s: ScheduleValues): string {
  if (s.preset !== "custom") return s.preset;
  const n = Math.max(1, Math.min(366, Math.round(Number(s.customCount) || 1)));
  return `${n === 1 ? "" : n}${s.customUnit}`;
}

/**
 * A schedule from a stored frequency code ("m", "2w", "3m"...), next date and counts. "How Many?"
 * counts what's left, like FreshBooks' "N remaining".
 */
export function scheduleFromCode(
  frequency: string | null | undefined,
  nextDate: string | null | undefined,
  today: string,
  occurrences = 0,
  totalOccurrences = 0,
): ScheduleValues {
  const { count, unit } = parseCode(String(frequency || "m"));
  const preset = count === 1 && PRESETS.includes(unit) ? unit : "custom";
  const remaining = totalOccurrences > 0 ? Math.max(totalOccurrences - occurrences, 0) : 0;
  return {
    preset,
    customCount: String(count),
    customUnit: unit,
    nextDate: nextDate || today,
    howMany: totalOccurrences > 0 ? "count" : "infinite",
    // A completed template has 0 left: an unchanged save must not add one more invoice (#313).
    count: String(totalOccurrences > 0 ? remaining : 1),
    endDate: "",
  };
}

/** What's wrong with the schedule, or null. */
export function scheduleProblem(
  s: ScheduleValues,
  noun: "expense" | "invoice" = "expense",
  /** How many the template has made: one that has made some may have 0 left (it's finished). */
  alreadyCreated = 0,
): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s.nextDate))
    return noun === "invoice" ? "Choose the next issue date." : "Choose the next expense date.";
  if (s.preset === "custom") {
    const n = Number(s.customCount);
    if (!Number.isInteger(n) || n < 1 || n > 366)
      return "Repeat every 1 to 366 days, weeks, months or years.";
  }
  if (s.howMany === "count") {
    const n = Number(s.count);
    const min = alreadyCreated > 0 ? 0 : 1;
    if (!Number.isInteger(n) || n < min || n > 1000)
      return `Create between ${min} and 1000 ${noun}s.`;
  }
  if (s.howMany === "until") {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s.endDate)) return "Choose the last date.";
    if (s.endDate < s.nextDate) return "The last date must be on or after the next expense date.";
  }
  return null;
}

/**
 * The schedule fields of the API body. `alreadyCreated` is how many the template has made: "How
 * Many?" counts what's left, so the stored total is both together.
 */
export function schedulePayload(s: ScheduleValues, alreadyCreated = 0) {
  return {
    frequency: scheduleFrequency(s),
    nextDate: s.nextDate,
    totalOccurrences: s.howMany === "count" ? alreadyCreated + Math.round(Number(s.count)) : 0,
    endDate: s.howMany === "until" ? s.endDate : null,
  };
}

export function RecurringScheduleFields({
  value,
  onChange,
  noun = "expense",
  allowUntil = true,
}: {
  value: ScheduleValues;
  onChange: (v: ScheduleValues) => void;
  /** What the schedule creates: "expense" (default) or "invoice". */
  noun?: "expense" | "invoice";
  /** Offer "Until a date" (recurring invoice templates stop after a number of invoices instead). */
  allowUntil?: boolean;
}) {
  const Noun = noun === "invoice" ? "Invoice" : "Expense";
  const set = <K extends keyof ScheduleValues>(k: K, v: ScheduleValues[K]) =>
    onChange({ ...value, [k]: v });
  return (
    <div className="form-grid">
      <Field label={noun === "invoice" ? "Next Issue Date" : "Next Expense Date"} required>
        <DatePicker value={value.nextDate} onChange={(v) => set("nextDate", v)} />
      </Field>
      <Field label="How Often">
        <Select
          value={value.preset}
          options={[
            { value: "w", label: "Weekly" },
            { value: "m", label: "Monthly" },
            { value: "y", label: "Yearly" },
            { value: "custom", label: "Custom" },
          ]}
          onChange={(v) => set("preset", v)}
        />
      </Field>
      {value.preset === "custom" && (
        <Field label="Repeat Every" full>
          <div style={{ display: "flex", gap: 8 }}>
            <DecimalInput
              className="input"
              maxDecimals={0}
              maxIntegerDigits={3}
              aria-label="Repeat every"
              style={{ width: 90 }}
              value={value.customCount}
              onValueChange={(_, text) => set("customCount", text)}
            />
            <div style={{ flex: 1 }}>
              <Select
                value={value.customUnit}
                options={(["d", "w", "m", "y"] as const).map((u) => ({
                  value: u,
                  label: UNIT_LABELS[u][1].replace(/^./, (c) => c.toUpperCase()),
                }))}
                onChange={(v) => set("customUnit", v as ScheduleValues["customUnit"])}
              />
            </div>
          </div>
        </Field>
      )}
      <Field label="How Many?">
        <Select
          value={value.howMany}
          options={[
            { value: "infinite", label: "Infinite" },
            { value: "count", label: `A number of ${noun}s` },
            ...(allowUntil ? [{ value: "until", label: "Until a date" }] : []),
          ]}
          onChange={(v) => set("howMany", v as ScheduleValues["howMany"])}
        />
      </Field>
      {value.howMany === "count" && (
        <Field label={`${Noun}s Remaining`}>
          <DecimalInput
            className="input"
            maxDecimals={0}
            maxIntegerDigits={4}
            value={value.count}
            onValueChange={(_, text) => set("count", text)}
          />
        </Field>
      )}
      {value.howMany === "until" && (
        <Field label={`Last ${Noun} Date`}>
          <DatePicker value={value.endDate} onChange={(v) => set("endDate", v)} />
        </Field>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------

const KEY = ["recurring-expenses"];

export function useRecurringExpenses() {
  return useQuery({
    queryKey: KEY,
    queryFn: () =>
      apiGet<{ data: RecurringExpense[] }>("/api/expenses/recurring").then((r) => r.data),
  });
}

export function useRecurringExpense(sourceId: string) {
  return useQuery({
    queryKey: [...KEY, sourceId],
    queryFn: () =>
      apiGet<{ data: RecurringExpense }>(
        `/api/expenses/recurring/${encodeURIComponent(sourceId)}`,
      ).then((r) => r.data),
  });
}

/**
 * When to look again after saving: a recurring expense due today (or earlier) is created by the
 * Durable Object alarm a couple of seconds after the save, so the lists refresh again then.
 */
export const REFRESH_AFTER_SAVE_MS = [3_000, 8_000];

/**
 * Runs `refresh` now and again after each delay, so a run the alarm makes within seconds shows up
 * without a reload. Returns a function that cancels the pending refreshes.
 */
export function refreshNowAndSoon(
  refresh: () => void,
  delays: number[] = REFRESH_AFTER_SAVE_MS,
  timers: Pick<typeof globalThis, "setTimeout" | "clearTimeout"> = globalThis,
): () => void {
  refresh();
  const pending = delays.map((ms) => timers.setTimeout(refresh, ms));
  return () => {
    for (const id of pending) timers.clearTimeout(id);
  };
}

function useInvalidate() {
  const qc = useQueryClient();
  return () => {
    refreshNowAndSoon(() => {
      qc.invalidateQueries({ queryKey: KEY });
      // A template due today creates its expense right away.
      qc.invalidateQueries({ queryKey: ["expenses"] });
    });
  };
}

export function useCreateRecurringExpense() {
  const invalidate = useInvalidate();
  return useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      apiSend<{ data: RecurringExpense }>("/api/expenses/recurring", "POST", body),
    onSuccess: invalidate,
  });
}

export function useUpdateRecurringExpense() {
  const invalidate = useInvalidate();
  return useMutation({
    mutationFn: ({ sourceId, body }: { sourceId: string; body: Record<string, unknown> }) =>
      apiSend<{ data: RecurringExpense }>(
        `/api/expenses/recurring/${encodeURIComponent(sourceId)}`,
        "PUT",
        body,
      ),
    onSuccess: invalidate,
  });
}

export function useDeleteRecurringExpense() {
  const invalidate = useInvalidate();
  return useMutation({
    mutationFn: (sourceId: string) =>
      apiSend(`/api/expenses/recurring/${encodeURIComponent(sourceId)}`, "DELETE"),
    onSuccess: invalidate,
  });
}

/** The expense body a template stores: the expense form's payload without one expense's own fields. */
export function templateFromExpensePayload(body: Record<string, unknown>): Record<string, unknown> {
  const { date: _date, receiptFileSourceId: _receipt, ...template } = body;
  return template;
}
