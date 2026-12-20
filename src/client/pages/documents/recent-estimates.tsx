// New Estimate → Create from Recent… (FreshBooks): pick one of the latest estimates, and a new
// estimate opens in the editor prefilled from it (src/client/pages/forms.tsx, EstimateFormPage).
// Also the estimate list's Download PDF.
import { useQuery } from "@tanstack/react-query";
import { tabUrl } from "../../lib/tab-business";
import { Modal } from "../../components/form-bits";
import { Loading } from "../../components/ui";
import { apiGet, clientNameMap } from "../../lib/api";
import type { EstimateRow } from "../../lib/api";
import { useClientsByIds } from "../../lib/client-picker";
import { useEstimateWording } from "../../lib/estimate-wording";
import { defaultCurrency, formatDate, moneyWithCode } from "../../lib/format";
import { amt } from "../forms";
import { errorMessage } from "./states";

/** How many recent estimates Create from Recent… offers. */
export const RECENT_ESTIMATES = 10;

export function CreateFromRecentModal({
  onPick,
  onClose,
}: {
  onPick: (estimate: EstimateRow) => void;
  onClose: () => void;
}) {
  const recent = useQuery({
    queryKey: ["estimates", "recent", RECENT_ESTIMATES],
    queryFn: () =>
      apiGet<{ data: EstimateRow[] }>(`/api/estimates/recent?limit=${RECENT_ESTIMATES}`),
    gcTime: 0,
  });
  const rows = recent.data?.data ?? [];
  const clients = useClientsByIds(rows.map((e) => e.clientSourceId));
  const names = clientNameMap(clients.data);
  const w = useEstimateWording();
  return (
    <Modal
      title="Create from Recent"
      onClose={onClose}
      footer={
        <button className="btn" onClick={onClose}>
          Cancel
        </button>
      }
    >
      <p className="muted" style={{ marginTop: 0 }}>
        {w(
          "Start a new estimate from one of your latest. It opens in the editor with a new number and today's date.",
        )}
      </p>
      {recent.isLoading ? (
        <Loading />
      ) : recent.error ? (
        <p className="error">
          {w("Couldn't load your recent estimates")}: {errorMessage(recent.error)}
        </p>
      ) : rows.length === 0 ? (
        <p className="muted">{w("No estimates yet.")}</p>
      ) : (
        <ul className="recent-estimates" style={{ listStyle: "none", margin: 0, padding: 0 }}>
          {rows.map((e) => (
            <li key={e.sourceId}>
              <button
                type="button"
                className="btn ghost"
                style={{
                  display: "flex",
                  width: "100%",
                  justifyContent: "space-between",
                  gap: 12,
                  textAlign: "left",
                }}
                onClick={() => onPick(e)}
              >
                <span>
                  <strong>{names.get(e.clientSourceId ?? "") ?? "No client"}</strong>
                  <span className="muted">
                    {" "}
                    · {e.estimateNumber ?? e.sourceId}
                    {e.createDate ? ` · ${formatDate(e.createDate)}` : ""}
                  </span>
                </span>
                <span>{moneyWithCode(amt(e.amount), e.currencyCode ?? defaultCurrency())}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </Modal>
  );
}

/** Downloads an estimate's PDF (the same endpoint as the estimate's page). */
export function downloadEstimatePdf(e: Pick<EstimateRow, "sourceId" | "estimateNumber">) {
  const a = document.createElement("a");
  a.href = tabUrl(`/api/estimates/${encodeURIComponent(e.sourceId)}/pdf?download=1`);
  a.download = `Estimate-${e.estimateNumber ?? e.sourceId}.pdf`;
  document.body.appendChild(a);
  a.click();
  a.remove();
}
