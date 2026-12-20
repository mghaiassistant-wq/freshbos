// Settings → "Send test error": shown only to the owner, and only when the operator set SENTRY_DSN.
import { useState } from "react";
import { apiSend, errorMessage } from "../../lib/api";
import { errorTrackingConfigured, sendClientTestError } from "../../lib/error-tracking";
import { useSession } from "../../lib/session";

export function ErrorTrackingTest() {
  const session = useSession();
  const [state, setState] = useState<"idle" | "sending" | "sent" | "failed">("idle");
  const [detail, setDetail] = useState("");
  if (session.state?.permissions.role !== "owner" || !errorTrackingConfigured()) return null;

  const send = async () => {
    setState("sending");
    try {
      const server = await apiSend<{ eventId: string }>("/api/system/error-tracking-test", "POST");
      const browser = await sendClientTestError();
      setDetail(`Server event ${server.eventId}${browser ? `, browser event ${browser}` : ""}`);
      setState("sent");
    } catch (err) {
      setDetail(errorMessage(err));
      setState("failed");
    }
  };

  return (
    <p style={{ marginTop: 12, fontSize: 12.5, color: "var(--text-muted)" }}>
      Error tracking (Sentry) is on.{" "}
      <button
        type="button"
        className="btn ghost"
        style={{ padding: "2px 8px", fontSize: 12.5 }}
        onClick={() => void send()}
        disabled={state === "sending"}
      >
        {state === "sending" ? "Sending…" : "Send test error"}
      </button>{" "}
      {state === "sent" ? `Sent. Look for it in your Sentry project (${detail}).` : null}
      {state === "failed" ? `Couldn't send it: ${detail}` : null}
    </p>
  );
}
