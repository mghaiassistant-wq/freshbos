import { moneyDecimals } from "../../shared/money";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, ReactNode } from "react";
import { Check, ChevronDown, Upload } from "lucide-react";
import { defaultCurrency, defaultLocale } from "../lib/format";
import { DecimalInput } from "./decimal-input";

export function useOutside(open: boolean, close: () => void) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const h = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) close();
    };
    document.addEventListener("mousedown", h);
    return () => document.removeEventListener("mousedown", h);
  }, [open, close]);
  return ref;
}

export type Option = {
  value: string;
  label: string;
  group?: string;
  sublabel?: string;
  id?: string;
};

/**
 * Keyboard support shared by Select and Combobox (WAI-ARIA listbox pattern):
 * ArrowDown/ArrowUp/Enter/Space open the list from the trigger; inside it, arrows/Home/End move,
 * Enter picks, Escape or Tab closes. Focus returns to the trigger after a pick or Escape.
 */
export function useListboxKeys<T>({
  open,
  setOpen,
  items,
  onPick,
  selectedIndex,
}: {
  open: boolean;
  setOpen: (v: boolean) => void;
  items: T[];
  onPick: (item: T) => void;
  selectedIndex: number;
}) {
  const [active, setActive] = useState(-1);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (open) setActive(selectedIndex >= 0 ? selectedIndex : items.length > 0 ? 0 : -1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (active >= items.length) setActive(items.length - 1);
  }, [items.length, active]);

  useEffect(() => {
    if (!open || active < 0) return;
    listRef.current
      ?.querySelector<HTMLElement>(`[data-idx="${active}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [open, active]);

  const close = (refocus: boolean) => {
    setOpen(false);
    if (refocus) triggerRef.current?.focus();
  };

  const onKeyDown = (e: ReactKeyboardEvent) => {
    if (!open) {
      if (
        e.target === triggerRef.current &&
        ["ArrowDown", "ArrowUp", "Enter", " "].includes(e.key)
      ) {
        e.preventDefault();
        setOpen(true);
      }
      return;
    }
    switch (e.key) {
      case "ArrowDown":
        e.preventDefault();
        setActive((i) => Math.min(items.length - 1, i + 1));
        break;
      case "ArrowUp":
        e.preventDefault();
        setActive((i) => Math.max(0, i - 1));
        break;
      case "Home":
        e.preventDefault();
        setActive(0);
        break;
      case "End":
        e.preventDefault();
        setActive(items.length - 1);
        break;
      case "Enter":
        e.preventDefault();
        if (active >= 0 && items[active] !== undefined) {
          onPick(items[active]);
          close(true);
        }
        break;
      case "Escape":
        e.preventDefault();
        e.stopPropagation();
        close(true);
        break;
      case "Tab":
        close(false);
        break;
    }
  };

  return { active, setActive, triggerRef, listRef, onKeyDown };
}

let listboxCounter = 0;
export function useListboxId() {
  const [id] = useState(() => `lb-${++listboxCounter}`);
  return id;
}

// ---------------- Select (styled dropdown) ----------------
export function Select({
  value,
  options,
  onChange,
  placeholder = "Select…",
  searchable,
}: {
  value: string;
  options: Option[];
  onChange: (v: string) => void;
  placeholder?: string;
  searchable?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const ref = useOutside(open, () => setOpen(false));
  const selected = options.find((o) => o.value === value);
  const listId = useListboxId();

  const filtered = useMemo(() => {
    if (!q) return options;
    const s = q.toLowerCase();
    return options.filter(
      (o) => o.label.toLowerCase().includes(s) || o.sublabel?.toLowerCase().includes(s),
    );
  }, [options, q]);

  const grouped = useMemo(() => {
    const m = new Map<string, Array<{ o: Option; idx: number }>>();
    filtered.forEach((o, idx) => {
      const g = o.group ?? "";
      if (!m.has(g)) m.set(g, []);
      m.get(g)!.push({ o, idx });
    });
    return m;
  }, [filtered]);

  const pick = (o: Option) => {
    onChange(o.value);
    setOpen(false);
    setQ("");
  };

  const kb = useListboxKeys({
    open,
    setOpen,
    items: filtered,
    onPick: pick,
    selectedIndex: filtered.findIndex((o) => o.value === value),
  });

  // Without a search box, move focus into the list so arrow keys work right away.
  useEffect(() => {
    if (open && !searchable) kb.listRef.current?.focus();
  }, [open, searchable, kb.listRef]);

  return (
    <div className="ctl" ref={ref} onKeyDown={kb.onKeyDown}>
      <button
        type="button"
        ref={kb.triggerRef}
        className={`ctl-trigger ${open ? "open" : ""}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        onClick={() => setOpen(!open)}
      >
        <span className={`val ${selected ? "" : "placeholder"}`}>
          {selected ? selected.label : placeholder}
        </span>
        <ChevronDown size={16} className="chev" aria-hidden="true" />
      </button>
      {open && (
        <div className="ctl-pop">
          {searchable && (
            <div className="ctl-search">
              <input
                autoFocus
                value={q}
                onChange={(e) => setQ(e.target.value)}
                placeholder="Search…"
                aria-label="Search options"
                aria-controls={listId}
                aria-activedescendant={kb.active >= 0 ? `${listId}-${kb.active}` : undefined}
              />
            </div>
          )}
          <div
            id={listId}
            role="listbox"
            ref={kb.listRef}
            tabIndex={-1}
            aria-activedescendant={kb.active >= 0 ? `${listId}-${kb.active}` : undefined}
            style={{ outline: "none" }}
          >
            {filtered.length === 0 && <div className="ctl-empty">No matches</div>}
            {Array.from(grouped.entries()).map(([g, opts]) => (
              <div key={g} role={g ? "group" : undefined} aria-label={g || undefined}>
                {g && (
                  <div className="ctl-group" aria-hidden="true">
                    {g}
                  </div>
                )}
                {opts.map(({ o, idx }) => (
                  <div
                    key={o.value}
                    id={`${listId}-${idx}`}
                    data-idx={idx}
                    role="option"
                    aria-selected={o.value === value}
                    className={`ctl-opt ${o.value === value ? "selected" : ""} ${idx === kb.active ? "active" : ""}`}
                    onMouseEnter={() => kb.setActive(idx)}
                    onClick={() => pick(o)}
                  >
                    <span>
                      {o.label}
                      {o.sublabel && (
                        <span className="faint" style={{ marginLeft: 6, fontSize: 12 }}>
                          {o.sublabel}
                        </span>
                      )}
                    </span>
                    {o.value === value && <Check size={15} className="check" aria-hidden="true" />}
                  </div>
                ))}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

// ---------------- Combobox (type-ahead) ----------------
const CREATE_ITEM = { value: "__create__", label: "" } as const;

export function Combobox({
  value,
  options,
  onChange,
  placeholder = "Select…",
  createLabel,
  onCreate,
}: {
  value: string;
  options: Option[];
  onChange: (v: string) => void;
  placeholder?: string;
  createLabel?: string;
  onCreate?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const ref = useOutside(open, () => setOpen(false));
  const selected = options.find((o) => o.value === value);
  const listId = useListboxId();
  const filtered = useMemo(() => {
    if (!q) return options;
    const s = q.toLowerCase();
    return options.filter((o) => o.label.toLowerCase().includes(s));
  }, [options, q]);
  const canCreate = Boolean(createLabel && onCreate);
  const items: Array<Option | typeof CREATE_ITEM> = canCreate
    ? [...filtered, CREATE_ITEM]
    : filtered;

  const pick = (o: Option | typeof CREATE_ITEM) => {
    setOpen(false);
    setQ("");
    if (o === CREATE_ITEM) onCreate?.();
    else onChange(o.value);
  };

  const kb = useListboxKeys({
    open,
    setOpen,
    items,
    onPick: pick,
    selectedIndex: filtered.findIndex((o) => o.value === value),
  });

  return (
    <div className="ctl" ref={ref} onKeyDown={kb.onKeyDown}>
      <button
        type="button"
        ref={kb.triggerRef}
        className={`ctl-trigger ${open ? "open" : ""}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        onClick={() => setOpen(!open)}
      >
        <span className={`val ${selected ? "" : "placeholder"}`}>
          {selected ? selected.label : placeholder}
        </span>
        <ChevronDown size={16} className="chev" aria-hidden="true" />
      </button>
      {open && (
        <div className="ctl-pop">
          <div className="ctl-search">
            <input
              autoFocus
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Search…"
              role="combobox"
              aria-expanded
              aria-autocomplete="list"
              aria-controls={listId}
              aria-activedescendant={kb.active >= 0 ? `${listId}-${kb.active}` : undefined}
            />
          </div>
          <div id={listId} role="listbox" ref={kb.listRef}>
            {filtered.length === 0 && <div className="ctl-empty">No matches</div>}
            {filtered.map((o, idx) => (
              <div
                key={o.value}
                id={`${listId}-${idx}`}
                data-idx={idx}
                role="option"
                aria-selected={o.value === value}
                className={`ctl-opt ${o.value === value ? "selected" : ""} ${idx === kb.active ? "active" : ""}`}
                onMouseEnter={() => kb.setActive(idx)}
                onClick={() => pick(o)}
              >
                <span>{o.label}</span>
                {o.value === value && <Check size={15} className="check" aria-hidden="true" />}
              </div>
            ))}
            {canCreate && (
              <div
                id={`${listId}-${filtered.length}`}
                data-idx={filtered.length}
                role="option"
                aria-selected={false}
                className={`ctl-opt ${kb.active === filtered.length ? "active" : ""}`}
                style={{ color: "var(--accent)", fontWeight: 600 }}
                onMouseEnter={() => kb.setActive(filtered.length)}
                onClick={() => pick(CREATE_ITEM)}
              >
                + {createLabel}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

// ---------------- FreeTextCombobox (editable type-ahead) ----------------
export function filterFreeTextOptions(options: Option[], query: string, filtering: boolean) {
  const s = filtering ? query.trim().toLowerCase() : "";
  if (!s) return options;
  return options.filter(
    (o) =>
      o.label.toLowerCase().includes(s) ||
      o.value.toLowerCase().includes(s) ||
      o.sublabel?.toLowerCase().includes(s),
  );
}

export function handleFreeTextKey<T>(
  e: {
    key: string;
    keyCode?: number;
    nativeEvent?: { isComposing?: boolean };
    preventDefault: () => void;
    stopPropagation: () => void;
  },
  s: {
    open: boolean;
    active: number;
    items: T[];
    selectedIndex: number;
    setOpen: (v: boolean) => void;
    setActive: (v: number) => void;
    onPick: (item: T) => void;
  },
) {
  if (e.nativeEvent?.isComposing || e.keyCode === 229) return;
  const n = s.items.length;
  if (!s.open) {
    if (n === 0 || (e.key !== "ArrowDown" && e.key !== "ArrowUp")) return;
    e.preventDefault();
    s.setOpen(true);
    s.setActive(e.key === "ArrowUp" ? n - 1 : s.selectedIndex >= 0 ? s.selectedIndex : 0);
    return;
  }
  if (e.key === "ArrowDown") {
    e.preventDefault();
    s.setActive(s.active < 0 ? 0 : Math.min(n - 1, s.active + 1));
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    s.setActive(s.active < 0 ? n - 1 : s.active === 0 ? -1 : s.active - 1);
  } else if ((e.key === "Home" || e.key === "End") && s.active >= 0) {
    e.preventDefault();
    s.setActive(e.key === "Home" ? 0 : n - 1);
  } else if (e.key === "Enter") {
    e.preventDefault();
    s.setOpen(false);
    s.setActive(-1);
    if (s.active >= 0 && s.items[s.active] !== undefined) s.onPick(s.items[s.active]);
  } else if (e.key === "Escape") {
    e.preventDefault();
    e.stopPropagation();
    s.setOpen(false);
    s.setActive(-1);
  } else if (e.key === "Tab") {
    s.setOpen(false);
    s.setActive(-1);
  }
}

export function FreeTextCombobox(props: {
  value: string;
  options: Option[];
  onChange: (v: string) => void;
  onPick?: (option: Option) => void;
  selectedId?: string;
  placeholder?: string;
  id?: string;
  ariaLabel?: string;
  style?: CSSProperties;
  inputStyle?: CSSProperties;
  autoFocus?: boolean;
}) {
  const { value, options, onChange, onPick, selectedId, ariaLabel } = props;
  const [open, setOpen] = useState(false);
  const [filtering, setFiltering] = useState(false);
  const [active, setActive] = useState(-1);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const listId = useListboxId();
  const close = () => {
    setOpen(false);
    setFiltering(false);
  };
  const ref = useOutside(open, close);

  const filtered = useMemo(
    () => filterFreeTextOptions(options, value, filtering),
    [options, value, filtering],
  );
  const showList = open && filtered.length > 0;
  const trimmed = value.trim().toLowerCase();
  const selectedIndex =
    selectedId !== undefined
      ? filtered.findIndex((o) => o.id === selectedId)
      : trimmed
        ? filtered.findIndex((o) => o.value.trim().toLowerCase() === trimmed)
        : -1;

  useEffect(() => {
    if (!showList) setActive(-1);
    else if (active >= filtered.length) setActive(filtered.length - 1);
    else if (active >= 0)
      listRef.current
        ?.querySelector<HTMLElement>(`[data-idx="${active}"]`)
        ?.scrollIntoView({ block: "nearest" });
  }, [showList, active, filtered.length]);

  const pick = (o: Option) => {
    close();
    if (onPick) onPick(o);
    else onChange(o.value);
    inputRef.current?.focus();
  };

  return (
    <div
      className="ctl"
      style={props.style}
      ref={ref}
      onBlur={(e) => {
        if (!ref.current?.contains(e.relatedTarget as Node | null)) close();
      }}
    >
      <div className={`ctl-combo ${options.length > 0 ? "has-options" : ""}`}>
        <input
          ref={inputRef}
          id={props.id}
          type="text"
          className="input"
          style={props.inputStyle}
          value={value}
          placeholder={props.placeholder}
          autoComplete="off"
          autoFocus={props.autoFocus}
          role="combobox"
          aria-label={ariaLabel}
          aria-autocomplete="list"
          aria-expanded={showList}
          aria-controls={showList ? listId : undefined}
          aria-activedescendant={showList && active >= 0 ? `${listId}-${active}` : undefined}
          onClick={() => {
            if (options.length === 0 || open) return;
            setFiltering(
              Boolean(trimmed) && !options.some((o) => o.value.trim().toLowerCase() === trimmed),
            );
            setOpen(true);
          }}
          onChange={(e) => {
            setFiltering(true);
            setOpen(true);
            setActive(-1);
            onChange(e.target.value);
          }}
          onKeyDown={(e) =>
            handleFreeTextKey(e, {
              open: showList,
              active,
              items: filtered,
              selectedIndex,
              setOpen,
              setActive,
              onPick: pick,
            })
          }
        />
        {options.length > 0 && (
          <button
            type="button"
            tabIndex={-1}
            className={`ctl-combo-btn ${showList ? "open" : ""}`}
            aria-label={showList ? "Hide suggestions" : "Show suggestions"}
            aria-expanded={showList}
            aria-controls={showList ? listId : undefined}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              inputRef.current?.focus();
              if (showList) close();
              else {
                setFiltering(false);
                setOpen(true);
              }
            }}
          >
            <ChevronDown size={15} className="chev" aria-hidden="true" />
          </button>
        )}
      </div>
      {showList && (
        <div
          id={listId}
          role="listbox"
          aria-label={ariaLabel ? `${ariaLabel} suggestions` : "Suggestions"}
          className="ctl-pop"
          ref={listRef}
        >
          {filtered.map((o, idx) => (
            <div
              key={o.id ?? `${o.value}\0${idx}`}
              id={`${listId}-${idx}`}
              data-idx={idx}
              role="option"
              aria-selected={idx === selectedIndex}
              className={`ctl-opt ${idx === selectedIndex ? "selected" : ""} ${idx === active ? "active" : ""}`}
              onMouseDown={(e) => e.preventDefault()}
              onMouseEnter={() => setActive(idx)}
              onClick={() => pick(o)}
            >
              <span className="ctl-opt-text">
                <span>{o.label}</span>
                {o.sublabel && <span className="ctl-opt-sub">{o.sublabel}</span>}
              </span>
              {idx === selectedIndex && <Check size={15} className="check" aria-hidden="true" />}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ---------------- Toggle ----------------
/**
 * On/off switch. Its accessible name is the visible `label`, else `ariaLabel`, else the surrounding
 * <Field> label (form-bits wires that up).
 */
export function Toggle({
  checked,
  onChange,
  label,
  ariaLabel,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label?: ReactNode;
  ariaLabel?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={!label && ariaLabel ? ariaLabel : undefined}
      className={`switch ${checked ? "on" : ""}`}
      onClick={() => onChange(!checked)}
    >
      <span className="track" aria-hidden="true">
        <span className="knob" />
      </span>
      {label && <span>{label}</span>}
    </button>
  );
}

// ---------------- File button ----------------
/**
 * A file picker that looks like the app's buttons (the bank-statement import's): a hidden file input
 * opened by a "Choose file" button, with the chosen file's name beside it unless the form shows it
 * itself (`showName={false}`, with `describedBy` naming that note). A file dropped on it is a pick too.
 */
export function FileButton({
  id,
  accept,
  onFile,
  text = "Choose file",
  showName = true,
  labelledBy,
  describedBy,
}: {
  id?: string;
  accept: string;
  onFile: (file: File | undefined) => void;
  text?: string;
  showName?: boolean;
  /** The visible label's id: the button is named by it and its own text (WCAG 2.5.3, label in name). */
  labelledBy?: string;
  describedBy?: string;
}) {
  const input = useRef<HTMLInputElement>(null);
  const ownId = useId();
  const buttonId = id ?? ownId;
  const nameId = `${ownId}-name`;
  const [name, setName] = useState("");
  function pick(file: File | undefined) {
    setName(file?.name ?? "");
    onFile(file);
  }
  return (
    <div
      style={{ display: "flex", gap: 8, alignItems: "center", minWidth: 0 }}
      // Without this, a file dropped here opens in the tab in place of the page and the form is lost.
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        const file = e.dataTransfer.files[0];
        if (file) pick(file);
      }}
    >
      <input
        ref={input}
        type="file"
        accept={accept}
        hidden
        onChange={(e) => {
          pick(e.target.files?.[0]);
          // Cleared, so choosing the same file again still fires change.
          e.target.value = "";
        }}
      />
      <button
        id={buttonId}
        type="button"
        className="btn sm"
        aria-labelledby={labelledBy ? `${labelledBy} ${buttonId}` : undefined}
        aria-describedby={showName ? nameId : describedBy}
        onClick={() => input.current?.click()}
      >
        <Upload size={14} aria-hidden="true" /> {text}
      </button>
      {showName ? (
        <span id={nameId} className="muted" style={{ fontSize: 12.5, overflowWrap: "anywhere" }}>
          {name || "No file chosen"}
        </span>
      ) : null}
    </div>
  );
}

// ---------------- Money input ----------------
/**
 * The symbol shown in a money field: the short one ("$") for the business's own currency, and an
 * unambiguous one ("CA$", "US$") for any other, so a CAD amount in a USD business isn't shown as "$".
 */
export function currencySymbol(
  currency: string,
  home: string = defaultCurrency(),
  locale: string = defaultLocale(),
): string {
  const own = currency.toUpperCase() === (home || "").toUpperCase();
  try {
    const part = new Intl.NumberFormat(locale, {
      style: "currency",
      currency,
      currencyDisplay: own ? "narrowSymbol" : "symbol",
    })
      .formatToParts(0)
      .find((p) => p.type === "currency");
    return part?.value ?? currency;
  } catch {
    return currency;
  }
}
/**
 * A money amount with the currency symbol in front: a DecimalInput (no "e" notation, no scroll-wheel
 * changes) capped at 999,999,999.99 like the server (src/shared/money.ts moneyAmountProblem).
 * Positive only unless `allowNegative` (an opening balance, a statement balance). Takes the decimals
 * the currency keeps unless `maxDecimals` says otherwise (a unit price): none in JPY or UGX.
 * Left, the amount is formatted after the symbol ("1,234.50"); focused, it is a plain number (#663).
 */
export function MoneyInput({
  value,
  onChange,
  currency,
  placeholder,
  allowNegative,
  maxDecimals,
  ariaLabel,
  id,
  disabled,
  keepRefusedPaste,
  onRefusedChange,
}: {
  value: string;
  onChange: (v: string) => void;
  currency?: string;
  placeholder?: string;
  allowNegative?: boolean;
  maxDecimals?: number;
  ariaLabel?: string;
  id?: string;
  disabled?: boolean;
  /** See DecimalInput: a pasted 75.555 stays in the field, refused (#701). */
  keepRefusedPaste?: boolean;
  onRefusedChange?: (reason: string | null) => void;
}) {
  const code = currency || defaultCurrency();
  const decimals = maxDecimals ?? moneyDecimals(code);
  return (
    <div className="money-input">
      <span className="cur">{currencySymbol(currency || defaultCurrency())}</span>
      <DecimalInput
        id={id}
        aria-label={ariaLabel}
        disabled={disabled}
        allowNegative={allowNegative}
        maxDecimals={decimals}
        currency={code}
        hideCurrencySymbol
        value={value}
        placeholder={placeholder ?? (decimals === 0 ? "0" : "0.00")}
        keepRefusedPaste={keepRefusedPaste}
        onRefusedChange={onRefusedChange}
        onValueChange={(_, text) => onChange(text)}
      />
    </div>
  );
}

// ---------------- Date picker ----------------
// The shared date field lives in date-input.tsx (#504).
export { CalendarButton, DatePicker, parseTypedDate } from "./date-input";
