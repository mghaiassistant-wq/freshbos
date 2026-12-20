/**
 * Payment terms picker (#735): Due on receipt, Net 7 … Net 90, or a custom number of days. With
 * `defaultLabel`, an empty value means "use the business's terms" (a client's own terms).
 */
import { useState } from "react";
import {
  MAX_PAYMENT_TERMS_DAYS,
  normalizePaymentTermsDays,
  PAYMENT_TERMS_CHOICES,
  paymentTermsLabel,
} from "../../shared/invoice-terms";
import { DecimalInput } from "./decimal-input";
import { Select } from "./inputs";

const CUSTOM = "custom";

export function PaymentTermsField({
  value,
  onChange,
  defaultLabel,
  label = "Payment terms",
}: {
  /** Days as text, or "" for the default (only with `defaultLabel`). */
  value: string;
  onChange: (value: string) => void;
  /** E.g. "Business default (Net 30)": offered first, as "". */
  defaultLabel?: string;
  label?: string;
}) {
  const days = normalizePaymentTermsDays(value);
  const preset = days !== null && (PAYMENT_TERMS_CHOICES as readonly number[]).includes(days);
  const [custom, setCustom] = useState(value.trim() !== "" && !preset);
  const options = [
    ...(defaultLabel ? [{ value: "", label: defaultLabel }] : []),
    ...PAYMENT_TERMS_CHOICES.map((d) => ({ value: String(d), label: paymentTermsLabel(d) })),
    { value: CUSTOM, label: "Custom number of days" },
  ];
  const selected = custom ? CUSTOM : value.trim() === "" && defaultLabel ? "" : String(days ?? "");
  return (
    <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
      <div style={{ minWidth: 220, flex: 1 }}>
        <Select
          value={selected}
          options={options}
          onChange={(v) => {
            if (v === CUSTOM) {
              setCustom(true);
              if (value.trim() === "") onChange("30");
              return;
            }
            setCustom(false);
            onChange(v);
          }}
        />
      </div>
      {custom ? (
        <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 13 }}>
          <DecimalInput
            className="input"
            maxDecimals={0}
            maxIntegerDigits={3}
            style={{ width: 90 }}
            aria-label={`${label}: days (0 to ${MAX_PAYMENT_TERMS_DAYS})`}
            value={value}
            onValueChange={(_, text) => onChange(text)}
          />
          days after the issue date
        </label>
      ) : null}
    </div>
  );
}
