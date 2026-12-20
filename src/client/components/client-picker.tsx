/**
 * Dropdowns for large books (#492): they search on the server as you type instead of listing every
 * record, and show the chosen record by id. ClientPicker searches clients (GET /api/clients/pick);
 * AsyncPicker is the same control for any search. Same look and keyboard support as Combobox
 * (src/client/components/inputs.tsx, #417/#440): arrows, Home/End, Enter picks, Escape or Tab
 * closes, focus goes back to the trigger.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { Check, ChevronDown } from "lucide-react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { apiGet } from "../lib/api";
import type { InvoiceRow } from "../lib/api";
import { defaultCurrency, money } from "../lib/format";
import { useClientSearch, usePickedClient } from "../lib/client-picker";
import type { PickedClient } from "../lib/client-picker";
import { useDebouncedValue } from "../lib/use-debounced-value";
import { useListboxId, useListboxKeys, useOutside } from "./inputs";
import type { Option } from "./inputs";

/** A search result: its value, label, an optional second line, and the record. */
export type PickerHit<T> = { value: string; label: string; sublabel?: string; item: T };

type Item<T> =
  | { kind: "option"; value: string; label: string }
  | { kind: "hit"; value: string; label: string; sublabel?: string; item: T }
  | { kind: "create"; value: "__create__"; label: string };

type PickerProps<T> = {
  /** The chosen value (a record's id, or one of `options`' values; "" for none). */
  value: string;
  /** The picked value, with the record when a search result was picked. */
  onChange: (value: string, item?: T) => void;
  placeholder?: string;
  /** Fixed choices listed before the results ("All clients", "No client"…). */
  options?: Option[];
  createLabel?: string;
  onCreate?: () => void;
  ariaLabel?: string;
  /** The trigger's id (for a <label htmlFor>). */
  id?: string;
  disabled?: boolean;
};

/**
 * The rows a picker lists: the fixed options matching the search, then the search results, then
 * "create". With no search, the chosen record (`selected`) leads the list when it isn't among the
 * results (they are only the first page), so reopening the picker highlights it (#505).
 */
export function pickerItems<T>({
  options,
  hits,
  q,
  value,
  selected,
  create,
}: {
  options: Option[];
  hits: PickerHit<T>[];
  q: string;
  value: string;
  selected?: PickerHit<T>;
  create: boolean;
}): Item<T>[] {
  const s = q.trim().toLowerCase();
  const list: Item<T>[] = options
    .filter((o) => !s || o.label.toLowerCase().includes(s))
    .map((o) => ({ kind: "option", value: o.value, label: o.label }));
  const listed = (v: string) => list.some((i) => i.value === v) || hits.some((h) => h.value === v);
  if (!s && value && selected?.value === value && !listed(value))
    list.push({ kind: "hit", ...selected });
  for (const h of hits) list.push({ kind: "hit", ...h });
  if (create) list.push({ kind: "create", value: "__create__", label: "" });
  return list;
}

/**
 * A type-ahead dropdown over a server search. It reports the (debounced) search and whether it is
 * open through `onSearch`; the owner searches and passes back `hits`. `selected` is the chosen
 * record (read by id): it names the value when it isn't among the hits, and leads the list.
 */
export function AsyncPicker<T>({
  value,
  onChange,
  placeholder = "Select…",
  options = [],
  createLabel,
  onCreate,
  ariaLabel,
  id,
  disabled,
  hits,
  fetching = false,
  onSearch,
  selected,
  searchLabel = "Search",
}: PickerProps<T> & {
  hits: PickerHit<T>[];
  fetching?: boolean;
  onSearch: (q: string, open: boolean) => void;
  selected?: PickerHit<T>;
  searchLabel?: string;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const ref = useOutside(open, () => setOpen(false));
  const listId = useListboxId();
  const search = useDebouncedValue(q, 200);
  useEffect(() => onSearch(search, open), [onSearch, search, open]);
  const results = { hits, fetching };
  const fixed = options.find((o) => o.value === value);
  const label =
    fixed?.label ??
    results.hits.find((h) => h.value === value)?.label ??
    (selected?.value === value ? selected.label : undefined) ??
    (value ? "…" : "");

  const create = Boolean(createLabel && onCreate);
  const items = useMemo(
    () => pickerItems({ options, hits: results.hits, q, value, selected, create }),
    [options, results.hits, q, value, selected, create],
  );

  const pick = (item: Item<T>) => {
    setOpen(false);
    setQ("");
    if (item.kind === "create") onCreate?.();
    else if (item.kind === "hit") onChange(item.value, item.item);
    else onChange(item.value);
  };
  const kb = useListboxKeys({
    open,
    setOpen,
    items,
    onPick: pick,
    selectedIndex: items.findIndex((i) => i.kind !== "create" && i.value === value),
  });
  const choices = items.filter((i) => i.kind !== "create").length;
  const loading = results.fetching && results.hits.length === 0;

  return (
    <div className="ctl" ref={ref} onKeyDown={kb.onKeyDown}>
      <button
        type="button"
        ref={kb.triggerRef}
        className={`ctl-trigger ${open ? "open" : ""}`}
        // A select-only combobox (WAI-ARIA APG): it names its value and opens a listbox.
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-label={ariaLabel}
        id={id}
        disabled={disabled}
        onClick={() => setOpen(!open)}
      >
        <span className={`val ${label ? "" : "placeholder"}`}>{label || placeholder}</span>
        <ChevronDown size={16} className="chev" aria-hidden="true" />
      </button>
      {open && (
        <div className="ctl-pop">
          <div className="ctl-search">
            <input
              autoFocus
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder={`${searchLabel}…`}
              role="combobox"
              aria-label={searchLabel}
              aria-expanded
              aria-autocomplete="list"
              aria-controls={listId}
              aria-activedescendant={kb.active >= 0 ? `${listId}-${kb.active}` : undefined}
            />
          </div>
          <div id={listId} role="listbox" ref={kb.listRef} aria-busy={results.fetching}>
            {choices === 0 && (
              <div className="ctl-empty" role="status">
                {loading ? "Searching…" : "No matches"}
              </div>
            )}
            {items.map((item, idx) =>
              item.kind === "create" ? (
                <div
                  key="__create__"
                  id={`${listId}-${idx}`}
                  data-idx={idx}
                  role="option"
                  aria-selected={false}
                  className={`ctl-opt ${kb.active === idx ? "active" : ""}`}
                  style={{ color: "var(--accent)", fontWeight: 600 }}
                  onMouseEnter={() => kb.setActive(idx)}
                  onClick={() => pick(item)}
                >
                  + {createLabel}
                </div>
              ) : (
                <div
                  key={`${item.kind}:${item.value}`}
                  id={`${listId}-${idx}`}
                  data-idx={idx}
                  role="option"
                  aria-selected={item.value === value}
                  className={`ctl-opt ${item.value === value ? "selected" : ""} ${idx === kb.active ? "active" : ""}`}
                  onMouseEnter={() => kb.setActive(idx)}
                  onClick={() => pick(item)}
                >
                  <span>
                    {item.label}
                    {item.kind === "hit" && item.sublabel && (
                      <span className="faint" style={{ marginLeft: 6, fontSize: 12 }}>
                        {item.sublabel}
                      </span>
                    )}
                  </span>
                  {item.value === value && <Check size={15} className="check" aria-hidden="true" />}
                </div>
              ),
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/** The client dropdown: searches clients on the server (GET /api/clients/pick). */
export function ClientPicker({
  value,
  placeholder = "Select a client…",
  includeArchived,
  limit = 20,
  ...rest
}: PickerProps<PickedClient> & {
  /** Archived clients too (a filter over older records). */
  includeArchived?: boolean;
  limit?: number;
}) {
  const [search, setSearch] = useState({ q: "", open: false });
  const onSearch = useCallback((q: string, open: boolean) => setSearch({ q, open }), []);
  const found = useClientSearch(search.q, { enabled: search.open, limit, includeArchived });
  const chosen = usePickedClient(
    value && !(rest.options ?? []).some((o) => o.value === value) ? value : undefined,
  );
  const hits = useMemo(
    () =>
      (found.data ?? []).map((c) => ({
        value: c.sourceId,
        label: c.name,
        sublabel: c.email && c.email !== c.name ? c.email : undefined,
        item: c,
      })),
    [found.data],
  );
  const chosenHit = useMemo(
    () =>
      chosen
        ? {
            value: chosen.sourceId,
            label: chosen.name,
            sublabel: chosen.email && chosen.email !== chosen.name ? chosen.email : undefined,
            item: chosen,
          }
        : undefined,
    [chosen],
  );
  return (
    <AsyncPicker<PickedClient>
      {...rest}
      value={value}
      placeholder={placeholder}
      hits={hits}
      fetching={found.isFetching}
      onSearch={onSearch}
      selected={chosenHit}
      searchLabel="Search clients"
    />
  );
}

/** An invoice as the owed-invoice picker lists it. */
export type OwedInvoice = InvoiceRow;

/**
 * Pick an invoice still owed on (record a payment, apply a credit): searched on the server
 * (GET /api/invoices/list?owed=1&q=), never every invoice. `clientSourceId` keeps it to one client's.
 */
export function OwedInvoicePicker({
  value,
  selected,
  clientSourceId,
  currencyCode,
  placeholder = "Select an outstanding invoice…",
  label = (i) =>
    `${i.invoiceNumber ?? i.sourceId} — ${money(i.outstanding, i.currencyCode ?? defaultCurrency())} due`,
  ...rest
}: PickerProps<OwedInvoice> & {
  /** The chosen invoice (its label while the list is closed). */
  selected?: OwedInvoice;
  clientSourceId?: string;
  currencyCode?: string;
  label?: (invoice: OwedInvoice) => string;
}) {
  const [search, setSearch] = useState({ q: "", open: false });
  const onSearch = useCallback((q: string, open: boolean) => setSearch({ q, open }), []);
  const found = useQuery({
    queryKey: ["resources", "invoices", "owed-pick", search.q, clientSourceId, currencyCode],
    enabled: search.open,
    queryFn: () => {
      const qs = new URLSearchParams({ owed: "1", limit: "20" });
      if (search.q) qs.set("q", search.q);
      if (clientSourceId) qs.set("client", clientSourceId);
      if (currencyCode) qs.set("currency", currencyCode);
      return apiGet<{ data: { rows: OwedInvoice[] } }>(`/api/invoices/list?${qs}`).then(
        (r) => r.data.rows,
      );
    },
    placeholderData: keepPreviousData,
  });
  const hits = useMemo(
    () => (found.data ?? []).map((i) => ({ value: i.sourceId, label: label(i), item: i })),
    [found.data, label],
  );
  const selectedHit = useMemo(
    () =>
      selected ? { value: selected.sourceId, label: label(selected), item: selected } : undefined,
    [selected, label],
  );
  return (
    <AsyncPicker<OwedInvoice>
      {...rest}
      value={value}
      placeholder={placeholder}
      hits={hits}
      fetching={found.isFetching}
      onSearch={onSearch}
      selected={selectedHit}
      searchLabel="Search invoices"
    />
  );
}
