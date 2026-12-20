// "Start importing from" for connecting a bank, Reconnect and statement imports (#286).
import { useState } from "react";
import { Field } from "../../components/form-bits";
import { DatePicker, Select } from "../../components/inputs";
import { useToday } from "../../lib/business";
import { importFromForPreset } from "../../../shared/bank-import-from";
import type { ImportFromPreset } from "../../../shared/bank-import-from";

const PRESETS: Array<{ value: ImportFromPreset; label: string }> = [
  { value: "all", label: "Everything the bank sends" },
  { value: "today", label: "Today" },
  { value: "month", label: "Start of this month" },
  { value: "year", label: "Start of this year" },
  { value: "custom", label: "Custom date…" },
];

/**
 * Picks how far back to import, as FreshBooks asks when a bank is connected (Today, This month, This
 * year or Custom). `value` is the start date (YYYY-MM-DD) or null for everything.
 */
export function ImportFromField({
  value,
  onChange,
  label = "Start importing from",
  hint,
}: {
  value: string | null;
  onChange: (date: string | null) => void;
  label?: string;
  hint?: string;
}) {
  const today = useToday();
  const [preset, setPreset] = useState<ImportFromPreset>(value ? "custom" : "all");
  const [custom, setCustom] = useState(value ?? "");

  const choose = (next: ImportFromPreset) => {
    setPreset(next);
    if (next === "custom") {
      const date = custom || value || today;
      setCustom(date);
      onChange(date);
    } else onChange(importFromForPreset(next, today));
  };

  return (
    <Field
      label={label}
      hint={
        hint ??
        (value
          ? `Transactions dated before ${value} aren't imported.`
          : "Imports all the history the bank provides (often 90 days).")
      }
    >
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <div style={{ minWidth: 220, flex: 1 }}>
          <Select
            value={preset}
            options={PRESETS}
            onChange={(v) => choose(v as ImportFromPreset)}
          />
        </div>
        {preset === "custom" ? (
          <div style={{ minWidth: 160 }}>
            <DatePicker
              aria-label={`${label}: date`}
              value={custom}
              onChange={(v) => {
                setCustom(v);
                onChange(v || null);
              }}
            />
          </div>
        ) : null}
      </div>
    </Field>
  );
}
