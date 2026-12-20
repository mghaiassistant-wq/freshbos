// Settings → Expenses: how closely expenses are checked for duplicates (#301, #338). The same
// setting as Expenses → More Actions → Review Duplicates; it applies to the check before saving an
// expense, emailed receipts, bank lines, Import Expenses from CSV and the Review Duplicates list.
import { useSaveSettings, useSettingsSection } from "../../lib/api";
import { Loading } from "../../components/ui";
import { Field } from "../../components/form-bits";
import { Select } from "../../components/inputs";
import { useToast } from "../../components/toast";
import {
  DUPLICATE_SENSITIVITIES,
  normalizeSensitivity,
  SENSITIVITY_RULES,
} from "../../../shared/expense-duplicates";
import type { DuplicateSensitivity } from "../../../shared/expense-duplicates";

export const SENSITIVITY_OPTIONS = DUPLICATE_SENSITIVITIES.map((s) => ({
  value: s,
  label: s === "off" ? "Off" : SENSITIVITY_RULES[s].label,
}));

export function sensitivityDescription(s: DuplicateSensitivity): string {
  return s === "off" ? "Expenses aren't checked for duplicates." : SENSITIVITY_RULES[s].description;
}

export function ExpenseSettings() {
  const toast = useToast();
  const q = useSettingsSection<{ sensitivity?: DuplicateSensitivity }>("expenseDuplicates");
  const save = useSaveSettings("expenseDuplicates");
  if (q.isLoading) return <Loading />;
  const sensitivity = normalizeSensitivity(q.data?.sensitivity);
  return (
    <div>
      <h3 style={{ fontSize: 16, fontWeight: 700, color: "var(--text)", margin: "0 0 4px" }}>
        Duplicate Expenses
      </h3>
      <p style={{ fontSize: 13, color: "var(--text-muted)", margin: "0 0 14px" }}>
        Before an expense is saved (typed in, from a receipt, an emailed receipt, a bank line or a
        CSV import), it is checked against the expenses you already have, and likely duplicates are
        flagged with the reasons. Expenses → Review Duplicates lists the ones already in your books.
      </p>
      <div className="form-grid">
        <Field
          label="Duplicate detection sensitivity"
          full
          hint={sensitivityDescription(sensitivity)}
        >
          <Select
            value={sensitivity}
            options={SENSITIVITY_OPTIONS}
            onChange={async (v) => {
              try {
                await save.mutateAsync({ sensitivity: normalizeSensitivity(v) });
                toast("Duplicate detection sensitivity saved", "success");
              } catch (err) {
                toast(`Could not save the sensitivity: ${(err as Error).message}`, "error");
              }
            }}
          />
        </Field>
      </div>
    </div>
  );
}
