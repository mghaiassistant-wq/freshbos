// The services a project uses (New/Edit Project), and the default services new projects start
// with (Settings → Time Tracking). FreshBooks: add or remove a project's services.
import { useId, useState } from "react";
import type { GenericRow } from "../../lib/api";

export function ServicesChecklist({
  legend,
  hint,
  services,
  value,
  onChange,
  emptyLabel = "None selected",
}: {
  emptyLabel?: string;
  legend: string;
  hint?: string;
  services: GenericRow[];
  value: string[];
  onChange: (ids: string[]) => void;
}) {
  const ids = { hint: useId(), search: useId() };
  const [search, setSearch] = useState("");
  const picked = new Set(value);
  const q = search.trim().toLowerCase();
  const shown = q
    ? services.filter((s) =>
        String(s.title ?? s.sourceId)
          .toLowerCase()
          .includes(q),
      )
    : services;
  const setAll = (on: boolean) => {
    const next = new Set(picked);
    for (const s of shown) {
      if (on) next.add(String(s.sourceId));
      else next.delete(String(s.sourceId));
    }
    onChange([...next]);
  };
  return (
    <fieldset
      className="field"
      style={{ gridColumn: "1 / -1", border: 0, padding: 0, margin: 0, minWidth: 0 }}
      aria-describedby={hint ? ids.hint : undefined}
    >
      <legend style={{ fontWeight: 600, fontSize: 13, padding: 0, marginBottom: 4 }}>
        {legend}
      </legend>
      {hint ? (
        <p id={ids.hint} className="muted" style={{ fontSize: 12.5, margin: "0 0 8px" }}>
          {hint}
        </p>
      ) : null}
      {services.length === 0 ? (
        <p className="muted" style={{ fontSize: 13, margin: 0 }}>
          No services yet. Add them under Items &amp; Services.
        </p>
      ) : (
        <>
          <div style={{ display: "flex", gap: 6, alignItems: "center", marginBottom: 8 }}>
            {services.length > 8 ? (
              <>
                <label htmlFor={ids.search} className="sr-only">
                  Search services
                </label>
                <input
                  id={ids.search}
                  type="search"
                  className="input"
                  placeholder="Search services"
                  style={{ maxWidth: 240 }}
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
              </>
            ) : null}
            <button type="button" className="btn sm" onClick={() => setAll(true)}>
              Select All
            </button>
            <button
              type="button"
              className="btn sm"
              disabled={!shown.some((s) => picked.has(String(s.sourceId)))}
              onClick={() => setAll(false)}
            >
              Clear
            </button>
            <span className="muted" style={{ fontSize: 12.5 }} aria-live="polite">
              {picked.size ? `${picked.size} selected` : emptyLabel}
            </span>
          </div>
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fill, minmax(200px, 1fr))",
              gap: 6,
              maxHeight: 220,
              overflowY: "auto",
            }}
          >
            {shown.map((s) => {
              const id = String(s.sourceId);
              return (
                <label
                  key={id}
                  style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13.5 }}
                >
                  <input
                    type="checkbox"
                    checked={picked.has(id)}
                    onChange={(e) =>
                      onChange(e.target.checked ? [...value, id] : value.filter((v) => v !== id))
                    }
                  />
                  <span>{s.title ?? id}</span>
                </label>
              );
            })}
          </div>
        </>
      )}
    </fieldset>
  );
}
