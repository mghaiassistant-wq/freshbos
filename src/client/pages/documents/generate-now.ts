// The toast for a recurring template's "Generate Invoice Now" (src/server/recurring/recurring.ts generateNow).

export type GenerateNowResult = {
  invoiceSourceId?: string | null;
  sent?: boolean;
  sendError?: string | null;
  autoBill?: { status: string; reason?: string; message?: string } | null;
  /** An unbilled-only template found nothing to bill: the invoice is zero and already paid. */
  settledAtZero?: boolean;
};

/** What "Generate Invoice Now" did, delivered as the template says: emailed or a draft, and charged. */
export function generateNowMessage(res: GenerateNowResult): {
  message: string;
  tone: "success" | "error";
} {
  const charged = res.autoBill?.status === "charging";
  const chargeFailed = res.autoBill?.status === "failed";
  if (res.settledAtZero)
    return {
      message:
        "Nothing was unbilled, so the invoice came to zero and was marked paid. It wasn't emailed or charged.",
      tone: "success",
    };
  const parts = [
    res.sent
      ? "Generated the invoice and emailed it to the client"
      : res.sendError
        ? `Generated the invoice, but it couldn't be emailed (${res.sendError}). It's a draft for you to send`
        : charged
          ? "Generated the invoice"
          : "Generated a draft invoice from the template",
  ];
  if (charged) parts.push("charging the client's saved card");
  if (chargeFailed)
    parts.push(`the card charge failed: ${res.autoBill?.message ?? "unknown error"}`);
  return {
    // Stripe's message ends with its own full stop: not "declined.." (#766).
    message: `${parts.join("; ").replace(/[.!?]+$/, "")}.`,
    tone: res.sendError || chargeFailed ? "error" : "success",
  };
}
