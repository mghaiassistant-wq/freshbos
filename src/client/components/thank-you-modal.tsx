/**
 * "Send a thank you" for a payment (#629), from a payment notification: the payment thank-you
 * template (Settings → Email → Email templates) filled in for this payment, editable before it is
 * sent. No PDF; the email is filed under the payment. Server: src/server/ops/payment-thank-you.ts.
 */
import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Mail, X } from "lucide-react";
import { apiGet, apiSend, errorMessage } from "../lib/api";
import { DialogBox, ModalBackdrop } from "./form-bits";
import { Loading } from "./ui";
import { useToast } from "./toast";

type Draft = {
  to: string;
  subject: string;
  message: string;
  invoiceSourceId: string;
  emailConfigured: boolean;
};

export function ThankYouModal({
  paymentSourceId,
  onClose,
}: {
  paymentSourceId: string;
  onClose: () => void;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const url = `/api/payments/${encodeURIComponent(paymentSourceId)}/thank-you`;
  const draft = useQuery({
    queryKey: ["payments", paymentSourceId, "thank-you"],
    queryFn: async () => (await apiGet<{ data: Draft }>(url)).data,
    staleTime: 0,
  });
  const [to, setTo] = useState("");
  const [subject, setSubject] = useState("");
  const [message, setMessage] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!draft.data) return;
    setTo(draft.data.to);
    setSubject(draft.data.subject);
    setMessage(draft.data.message);
  }, [draft.data]);

  const send = async () => {
    setSending(true);
    setError(null);
    try {
      await apiSend(url, "POST", { to, subject, message });
      toast("Thank-you email sent", "success");
      await qc.invalidateQueries({ queryKey: ["resources", "sentEmails"] });
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSending(false);
    }
  };

  return (
    <ModalBackdrop className="modal-overlay" onClose={onClose}>
      <DialogBox onClose={onClose} style={{ width: 540 }}>
        <div className="modal-head">
          <div style={{ display: "flex", alignItems: "center", gap: 9 }}>
            <Mail size={18} style={{ color: "var(--accent)" }} />
            <h3>Send a thank you</h3>
          </div>
          <button type="button" className="icon-x" onClick={onClose} aria-label="Close">
            <X size={18} />
          </button>
        </div>
        {draft.isLoading ? (
          <div className="modal-body">
            <Loading />
          </div>
        ) : draft.isError ? (
          <div className="modal-body">
            <div className="auth-error" role="alert">
              Couldn't load the thank-you email: {errorMessage(draft.error)}
            </div>
          </div>
        ) : (
          <div className="modal-body" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            {draft.data && !draft.data.emailConfigured ? (
              <div className="auth-error" role="alert">
                Email isn't set up yet (Settings → Email), so this can't be sent.
              </div>
            ) : null}
            <div className="field">
              <label htmlFor="thank-you-to">To</label>
              <input
                id="thank-you-to"
                className="input"
                value={to}
                onChange={(e) => setTo(e.target.value)}
                placeholder="client@example.com"
              />
            </div>
            <div className="field">
              <label htmlFor="thank-you-subject">Subject</label>
              <input
                id="thank-you-subject"
                className="input"
                value={subject}
                onChange={(e) => setSubject(e.target.value)}
              />
            </div>
            <div className="field">
              <label htmlFor="thank-you-message">Message</label>
              <textarea
                id="thank-you-message"
                className="input"
                rows={9}
                value={message}
                onChange={(e) => setMessage(e.target.value)}
              />
              <span className="field-hint">
                {"{{link}}"} becomes the link to view the invoice. Change the wording for every
                client in Settings → Email → Email templates → Payment thank you.
              </span>
            </div>
            {error ? (
              <div className="auth-error" role="alert">
                {error}
              </div>
            ) : null}
          </div>
        )}
        <div className="modal-foot">
          <button type="button" className="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn"
            disabled={sending || !draft.data || !to.trim() || !subject.trim() || !message.trim()}
            onClick={send}
          >
            {sending ? "Sending…" : "Send"}
          </button>
        </div>
      </DialogBox>
    </ModalBackdrop>
  );
}
