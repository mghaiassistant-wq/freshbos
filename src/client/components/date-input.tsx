/**
 * The one date field (#504): a labelled text box that shows and takes dates in the business's
 * number and date format (06/30/2026 in en-US, 30/06/2026 in en-GB; #544) or as YYYY-MM-DD, and a
 * "Choose date" button that opens a calendar. Values in and out are always YYYY-MM-DD.
 *
 * Chrome's `<input type="date">` exposes its year, month and day parts with names of their own, so
 * a labelled native date input is read as "Year Year" or "Month Month" by screen readers, and the
 * parts' order follows the browser's locale rather than the business's. This field is a plain text
 * box with one name (its label), so a screen reader says the label once, and the person types the
 * date in the business's order, the same order it is shown in.
 *
 * Every keystroke that makes a whole date (written the way the field shows dates, or YYYY-MM-DD)
 * reports it. Leaving the field (or Enter) tidies "6/5/2026" or "2026/6/5" into the business's
 * format. A date that can't exist ("02/30/2026") or isn't a date is refused, the way the API
 * refuses it (src/shared/iso-date.ts): the field goes back to the date it holds, says why under the
 * field (role="alert", and it describes the field), and stays invalid until the next edit, so the
 * date saved is always the date shown.
 */
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent } from "react";
import { Calendar as CalIcon, ChevronLeft, ChevronRight } from "lucide-react";
import { fieldDateFormat, fieldDateProblem, parseFieldDate } from "../../shared/field-date-format";
import type { FieldDateFormat } from "../../shared/field-date-format";
import { isRealIsoDate } from "../../shared/iso-date";
import { defaultDateFormat, defaultLocale } from "../lib/format";
import { withDescription } from "./decimal-input";

// useLayoutEffect warns during SSR; the attributes it sets only matter in the browser.
const useIsoLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

/** The business's date format (Date Format, or its locale's), which date fields show and take. */
function businessDateFormat(): FieldDateFormat {
  return fieldDateFormat(defaultLocale(), defaultDateFormat());
}

/**
 * A typed date (in the business's format, or YYYY-MM-DD / YYYY/M/D) as YYYY-MM-DD when it is a
 * real calendar date, else null.
 */
export function parseTypedDate(text: string, fmt = businessDateFormat()): string | null {
  return parseFieldDate(text, fmt);
}

/** Why typed text isn't a date the field can take, or null when it is one (or is empty). */
export function typedDateProblem(text: string, fmt = businessDateFormat()): string | null {
  return fieldDateProblem(text, fmt);
}

/** True when `text` is a whole date as typed: YYYY-MM-DD, or exactly how the field shows it. */
function wholeDate(text: string, fmt: FieldDateFormat): string | null {
  const t = text.trim();
  if (isRealIsoDate(t)) return t;
  const parsed = parseFieldDate(t, fmt);
  return parsed && fmt.format(parsed) === t ? parsed : null;
}

/** First day of the week for a locale (0 = Sunday … 6 = Saturday), from Intl week info when the browser has it. */
function weekStartFor(locale: string): number {
  try {
    const loc = new Intl.Locale(locale) as Intl.Locale & {
      getWeekInfo?: () => { firstDay: number };
      weekInfo?: { firstDay: number };
    };
    const info = loc.getWeekInfo?.() ?? loc.weekInfo;
    if (info?.firstDay) return info.firstDay % 7; // Intl uses 1 = Monday … 7 = Sunday
  } catch {
    // fall through
  }
  // No week info (older Firefox): Sunday-start regions are the minority, so only use Sunday for them.
  const region = (() => {
    try {
      return new Intl.Locale(locale).maximize().region ?? "";
    } catch {
      return "";
    }
  })();
  return ["US", "CA", "MX", "BR", "JP", "KR", "TW", "IL", "PH", "ZA", "SA", "IN", "AU"].includes(
    region,
  )
    ? 0
    : 1;
}

function fmt(d: Date) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function dateOf(iso: string): Date {
  return new Date(`${iso}T00:00:00`);
}

function addDays(iso: string, days: number): string {
  const d = dateOf(iso);
  d.setDate(d.getDate() + days);
  return fmt(d);
}

/**
 * The calendar: month and year menus, the previous / next month buttons, and a grid of days.
 * The days are one Tab stop: arrow keys move a day or a week, Page Up / Page Down a month, Home /
 * End the start or end of the week, Enter or Space picks. Escape closes (handled by the caller).
 */
function DateCalendar({
  value,
  onPick,
  label,
}: {
  value: string;
  onPick: (iso: string) => void;
  label: string;
}) {
  const todayStr = fmt(new Date());
  const [focusDay, setFocusDay] = useState(() => (isRealIsoDate(value) ? value : todayStr));
  const view = dateOf(focusDay);
  const year = view.getFullYear();
  const month = view.getMonth();
  const locale = defaultLocale();
  const weekStart = useMemo(() => weekStartFor(locale), [locale]);
  const dow = useMemo(() => {
    const long = new Intl.DateTimeFormat(locale, { weekday: "long" });
    const narrow = new Intl.DateTimeFormat(locale, { weekday: "narrow" });
    // 2023-01-01 was a Sunday.
    return Array.from({ length: 7 }, (_, i) => {
      const d = new Date(2023, 0, 1 + ((weekStart + i) % 7));
      return { narrow: narrow.format(d), long: long.format(d) };
    });
  }, [locale, weekStart]);
  const monthNames = useMemo(
    () =>
      Array.from({ length: 12 }, (_, i) =>
        new Date(2023, i, 1).toLocaleDateString(locale, { month: "long" }),
      ),
    [locale],
  );
  const dayName = useMemo(() => new Intl.DateTimeFormat(locale, { dateStyle: "full" }), [locale]);
  // Month and year menus jump straight to any date (a lock date years back is two picks).
  const thisYear = new Date().getFullYear();
  const years: number[] = [];
  for (let y = Math.min(year, thisYear - 30); y <= Math.max(year, thisYear + 10); y++)
    years.push(y);

  /** The same day in another month, kept inside it (Jan 31 → Feb 28). */
  const inMonth = (y: number, m: number) => {
    const last = new Date(y, m + 1, 0).getDate();
    return fmt(new Date(y, m, Math.min(view.getDate(), last)));
  };

  const first = new Date(year, month, 1);
  const startDow = (first.getDay() - weekStart + 7) % 7;
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const cells: Array<{ d: Date; muted: boolean }> = [];
  for (let i = 0; i < startDow; i++)
    cells.push({ d: new Date(year, month, i - startDow + 1), muted: true });
  for (let i = 1; i <= daysInMonth; i++) cells.push({ d: new Date(year, month, i), muted: false });
  while (cells.length % 7 !== 0)
    cells.push({
      d: new Date(year, month + 1, cells.length - startDow - daysInMonth + 1),
      muted: true,
    });
  const weeks: Array<typeof cells> = [];
  for (let i = 0; i < cells.length; i += 7) weeks.push(cells.slice(i, i + 7));

  // Keyboard moves within the grid keep focus on the focused day.
  const grid = useRef<HTMLTableElement>(null);
  const moved = useRef(false);
  useEffect(() => {
    if (!moved.current) return;
    moved.current = false;
    grid.current?.querySelector<HTMLButtonElement>(`[data-day="${focusDay}"]`)?.focus();
  }, [focusDay]);

  const onGridKey = (e: ReactKeyboardEvent) => {
    const col = (dateOf(focusDay).getDay() - weekStart + 7) % 7;
    const next: Record<string, () => string> = {
      ArrowLeft: () => addDays(focusDay, -1),
      ArrowRight: () => addDays(focusDay, 1),
      ArrowUp: () => addDays(focusDay, -7),
      ArrowDown: () => addDays(focusDay, 7),
      Home: () => addDays(focusDay, -col),
      End: () => addDays(focusDay, 6 - col),
      PageUp: () => (e.shiftKey ? inMonth(year - 1, month) : inMonth(year, month - 1)),
      PageDown: () => (e.shiftKey ? inMonth(year + 1, month) : inMonth(year, month + 1)),
    };
    const go = next[e.key];
    if (!go) return;
    e.preventDefault();
    moved.current = true;
    setFocusDay(go());
  };

  return (
    <div className="cal">
      <div className="cal-head">
        <button
          type="button"
          className="cal-nav"
          aria-label="Previous month"
          onClick={() => setFocusDay(inMonth(year, month - 1))}
        >
          <ChevronLeft size={16} aria-hidden="true" />
        </button>
        <span className="m">
          <select
            className="cal-select"
            aria-label="Month"
            value={month}
            onChange={(e) => setFocusDay(inMonth(year, Number(e.target.value)))}
          >
            {monthNames.map((name, i) => (
              <option key={name} value={i}>
                {name}
              </option>
            ))}
          </select>
          <select
            className="cal-select"
            aria-label="Year"
            value={year}
            onChange={(e) => setFocusDay(inMonth(Number(e.target.value), month))}
          >
            {years.map((y) => (
              <option key={y} value={y}>
                {y}
              </option>
            ))}
          </select>
        </span>
        <button
          type="button"
          className="cal-nav"
          aria-label="Next month"
          onClick={() => setFocusDay(inMonth(year, month + 1))}
        >
          <ChevronRight size={16} aria-hidden="true" />
        </button>
      </div>
      <table className="cal-grid" role="grid" aria-label={label} ref={grid} onKeyDown={onGridKey}>
        <thead>
          <tr>
            {dow.map((d) => (
              <th key={d.long} className="cal-dow" scope="col" abbr={d.long}>
                {d.narrow}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {weeks.map((week) => (
            <tr key={fmt(week[0].d)}>
              {week.map((c) => {
                const ds = fmt(c.d);
                return (
                  <td key={ds}>
                    <button
                      type="button"
                      data-day={ds}
                      tabIndex={ds === focusDay ? 0 : -1}
                      aria-label={dayName.format(c.d)}
                      aria-pressed={ds === value}
                      aria-current={ds === todayStr ? "date" : undefined}
                      className={`cal-day ${c.muted ? "muted" : ""} ${ds === todayStr ? "today" : ""} ${ds === value ? "sel" : ""}`}
                      onClick={() => onPick(ds)}
                    >
                      {c.d.getDate()}
                    </button>
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * A "Choose date" button with the calendar under it. The calendar opens on the chosen date (else
 * today) with focus on that day; picking a day or Escape closes it and focus goes back to the button.
 * Clicking outside closes it too.
 */
export function CalendarButton({
  value,
  onChange,
  label = "Choose date",
  disabled,
  className = "cal-btn",
  iconSize = 15,
}: {
  value: string;
  onChange: (iso: string) => void;
  /** The button's accessible name (and the calendar's). */
  label?: string;
  disabled?: boolean;
  className?: string;
  iconSize?: number;
}) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLSpanElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const popId = useId();

  useEffect(() => {
    if (!open) return;
    const outside = (e: MouseEvent) => {
      if (anchor.current && !anchor.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", outside);
    // Focus the chosen (or today's) day once the calendar is on the page.
    anchor.current?.querySelector<HTMLButtonElement>('.cal-day[tabindex="0"]')?.focus();
    return () => document.removeEventListener("mousedown", outside);
  }, [open]);

  const close = () => {
    setOpen(false);
    button.current?.focus();
  };

  return (
    <span className="cal-anchor" ref={anchor}>
      <button
        ref={button}
        type="button"
        className={className}
        aria-label={label}
        title={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? popId : undefined}
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
      >
        <CalIcon size={iconSize} aria-hidden="true" />
      </button>
      {open && (
        <div
          id={popId}
          className="ctl-pop cal-pop"
          role="dialog"
          aria-label={label}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              // Close the calendar only, not a dialog it's in.
              e.preventDefault();
              e.stopPropagation();
              close();
            }
          }}
        >
          <DateCalendar
            value={value}
            label={label}
            onPick={(iso) => {
              onChange(iso);
              close();
            }}
          />
        </div>
      )}
    </span>
  );
}

export type DatePickerProps = {
  /** The date as YYYY-MM-DD, or "" for none. */
  value: string;
  /** Called with a real YYYY-MM-DD date, or "" when the field is cleared. */
  onChange: (value: string) => void;
  placeholder?: string;
  id?: string;
  "aria-label"?: string;
  "aria-labelledby"?: string;
  /** Set by a caller that checks the date itself (a due date before the issue date). */
  "aria-invalid"?: boolean;
  "aria-describedby"?: string;
  disabled?: boolean;
  required?: boolean;
  /** Extra class for the text box (it is always `.input`). */
  className?: string;
  /** Style for the text box (height, font size in a compact layout). */
  style?: CSSProperties;
  /** The calendar button's name (default "Choose date"). */
  calendarLabel?: string;
};

/**
 * The shared date field: a text box for a date in the business's format and a calendar button. Put it in a `Field` (or
 * give it an `id` its `<label>` points at, or an `aria-label`): the text box is the labelled
 * control, so a Field's hint and error describe it and its error marks it invalid (#443).
 */
export function DatePicker({
  value,
  onChange,
  placeholder,
  id,
  "aria-label": ariaLabel,
  "aria-labelledby": ariaLabelledby,
  "aria-invalid": ariaInvalid,
  "aria-describedby": ariaDescribedby,
  disabled,
  required,
  className,
  style,
  calendarLabel = "Choose date",
}: DatePickerProps) {
  const current = value ?? "";
  const fmt = businessDateFormat();
  const shown = (iso: string) => (iso ? fmt.format(iso) : "");
  const [text, setText] = useState(() => shown(current));
  // Why the last typed text was refused: said under the field until the next edit.
  const [problem, setProblem] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const problemId = useId();

  // A new value from outside (a picked day, a reset form) replaces the text; the value this field
  // just reported doesn't, so "2026-01-05" stays as typed until the field is left. When the
  // business's format arrives (or changes), a field that isn't being typed in is rewritten in it.
  useEffect(() => {
    setText((t) => {
      const typed = t.trim() ? parseFieldDate(t, fmt) : "";
      if (typed === current)
        return typeof document !== "undefined" && document.activeElement === input.current
          ? t
          : shown(current);
      setProblem(null);
      input.current?.setCustomValidity("");
      return shown(current);
    });
    // `shown` follows `fmt`, which is keyed by its locale and date format.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current, fmt.locale, fmt.dateFormat]);

  // After every render: describe the field by the refusal while there is one, and keep an
  // aria-invalid that a surrounding Field set (React drops it when `problem` clears).
  useIsoLayoutEffect(() => {
    const el = input.current;
    if (!el) return;
    const described = withDescription(el.getAttribute("aria-describedby"), problemId, !!problem);
    if (described) el.setAttribute("aria-describedby", described);
    else el.removeAttribute("aria-describedby");
    if (el.dataset.fieldInvalid) el.setAttribute("aria-invalid", "true");
  });

  const clearProblem = () => {
    if (!problem) return;
    setProblem(null);
    input.current?.setCustomValidity("");
  };

  /** Leaving the field or Enter: tidy a real date, refuse anything else. */
  const commit = () => {
    const t = text.trim();
    if (!t) return;
    const parsed = parseFieldDate(t, fmt);
    if (parsed) {
      if (shown(parsed) !== text) setText(shown(parsed));
      if (parsed !== current) onChange(parsed);
      return;
    }
    const why = fieldDateProblem(t, fmt) ?? "";
    const kept = current ? ` It's still ${shown(current)}.` : "";
    const message = `${why}${kept}`;
    setProblem(message);
    input.current?.setCustomValidity(message);
    setText(shown(current));
  };

  return (
    <div className="date-input">
      <span className="date-input-box">
        <input
          ref={input}
          id={id}
          type="text"
          inputMode="numeric"
          autoComplete="off"
          spellCheck={false}
          maxLength={20}
          className={`input ${className ?? ""}`}
          style={style}
          placeholder={placeholder ?? fmt.pattern}
          aria-label={ariaLabel}
          aria-labelledby={ariaLabelledby}
          aria-invalid={problem || ariaInvalid ? true : undefined}
          aria-describedby={ariaDescribedby}
          data-refused={problem ? "" : undefined}
          disabled={disabled}
          required={required}
          value={text}
          onFocus={clearProblem}
          onChange={(e) => {
            clearProblem();
            const t = e.target.value;
            setText(t);
            if (!t.trim()) {
              if (current) onChange("");
              return;
            }
            // Only a whole date is reported while typing: "2026-02-3" is on its way to
            // "2026-02-30", not February 3.
            const whole = wholeDate(t, fmt);
            if (whole && whole !== current) onChange(whole);
          }}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") commit();
          }}
        />
        <CalendarButton
          value={current}
          disabled={disabled}
          label={calendarLabel}
          onChange={(iso) => {
            clearProblem();
            setText(shown(iso));
            if (iso !== current) onChange(iso);
          }}
        />
      </span>
      {problem ? (
        <span className="decimal-refused" id={problemId} role="alert">
          {problem}
        </span>
      ) : null}
    </div>
  );
}
