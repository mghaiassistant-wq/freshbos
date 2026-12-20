// The agreements linked to a client, estimate, invoice, recurring template or project (#361), for
// the links back from that record's page. Agreements sit with the Estimates module: members without
// it (or with no linked agreements) see nothing.
import { useQuery } from "@tanstack/react-query";
import type { CSSProperties } from "react";
import { AGREEMENT_STATUS_LABELS } from "../../shared/agreements";
import type { AgreementStatus } from "../../shared/agreements";
import { apiGet } from "../lib/api";
import { useCanRequest } from "../lib/can";
import { StatusBadge } from "./ui";

export type AgreementLink = {
  sourceId: string;
  agreementNumber: string;
  title: string;
  status: string;
  signersTotal: number;
  signersSigned: number;
  invoiceSourceId: string | null;
  onSignedSendInvoice?: boolean;
  onSignedActivateRecurring?: boolean;
};

export type AgreementLinkFilter =
  | { clientSourceId: string }
  | { estimateSourceId: string }
  | { invoiceSourceId: string }
  | { recurringProfileSourceId: string }
  | { projectSourceId: string };

/** The agreements linked to a record, or [] when there are none or the member can't see them. */
export function useLinkedAgreements(filter: AgreementLinkFilter | null) {
  const can = useCanRequest();
  const entry = filter ? Object.entries(filter)[0] : null;
  const allowed = can("GET", "/api/agreements");
  const q = useQuery({
    enabled: Boolean(allowed && entry?.[1]),
    queryKey: ["agreements", "linked", entry?.[0], entry?.[1]],
    queryFn: () =>
      apiGet<{ data: AgreementLink[] }>(
        `/api/agreements?${new URLSearchParams({ [entry![0]]: String(entry![1]) })}`,
      ).then((r) => r.data),
    retry: false,
  });
  return { allowed, rows: q.data ?? [], isLoading: q.isLoading && Boolean(allowed && entry?.[1]) };
}

/** A small card listing the linked agreements, each linking to its page. Renders nothing if none. */
export function LinkedAgreements({
  filter,
  title = "Agreements",
  showEmpty = false,
  note,
  style,
}: {
  filter: AgreementLinkFilter | null;
  /** Extra words for one agreement, e.g. "This invoice was sent when it was signed". */
  note?: (row: AgreementLink) => string | null;
  title?: string;
  /** Show "No agreements yet." instead of nothing (the client's Agreements tab). */
  showEmpty?: boolean;
  /** Overrides the card's spacing where it sits between other cards (the project page). */
  style?: CSSProperties;
}) {
  const { allowed, rows, isLoading } = useLinkedAgreements(filter);
  if (!allowed || isLoading) return null;
  if (rows.length === 0 && !showEmpty) return null;
  const headingId = `linked-agreements-${Object.keys(filter ?? {})[0] ?? "x"}`;
  return (
    <section
      className="card pad no-print"
      aria-labelledby={headingId}
      style={{ marginTop: 16, fontSize: 13.5, ...style }}
    >
      <h2 id={headingId} style={{ marginTop: 0, fontSize: 16 }}>
        {title}
      </h2>
      {rows.length === 0 ? (
        <p className="muted" style={{ margin: 0 }}>
          No agreements yet.
        </p>
      ) : (
        <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 8 }}>
          {rows.map((r) => (
            <li
              key={r.sourceId}
              style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}
            >
              <a href={`/agreements/${encodeURIComponent(r.sourceId)}`}>
                <strong>{r.agreementNumber}</strong> {r.title}
              </a>
              <StatusBadge
                status={AGREEMENT_STATUS_LABELS[r.status as AgreementStatus] ?? r.status}
              />
              {r.signersTotal ? (
                <span className="muted">
                  {r.signersSigned} of {r.signersTotal} signed
                </span>
              ) : null}
              {note?.(r) ? <span className="muted">· {note(r)}</span> : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
