/**
 * `?email=send` (an invoice or estimate) or `?email=thanks&payment=<id>` (an invoice) on a page:
 * a notification's follow-up ("Follow-up" #570, "Send a thank you" #629) asks the page to open its
 * email dialog. Read once, then
 * taken off the address so a reload doesn't open it again.
 */
import { useEffect, useState } from "react";
import { useNavigate, useSearch } from "@tanstack/react-router";

export type EmailRequest = { kind: "send" } | { kind: "thanks"; paymentSourceId: string };

export function useEmailRequest(ready: boolean): [EmailRequest | null, () => void] {
  const search = useSearch({ strict: false }) as Record<string, unknown>;
  const navigate = useNavigate();
  const [request, setRequest] = useState<EmailRequest | null>(null);
  // The router parses ?payment=185 as a number: accept either (#704).
  const payment =
    typeof search.payment === "string" || typeof search.payment === "number"
      ? String(search.payment)
      : "";
  const asked: EmailRequest | null =
    search.email === "send"
      ? { kind: "send" }
      : search.email === "thanks" && payment
        ? { kind: "thanks", paymentSourceId: payment }
        : null;
  const key = asked ? `${asked.kind}:${payment}` : "";
  useEffect(() => {
    if (!ready || !asked) return;
    setRequest(asked);
    const { email: _drop, payment: _payment, ...rest } = search;
    void navigate({ to: ".", search: rest as never, replace: true });
  }, [ready, key]); // eslint-disable-line react-hooks/exhaustive-deps
  return [request, () => setRequest(null)];
}
