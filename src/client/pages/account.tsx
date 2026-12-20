/**
 * My Account (#290): what belongs to you, whichever business you're in: your name, email, password
 * and two-factor sign-in, your API tokens and connected apps, and your businesses (leave one, or
 * answer an invitation). Everything else under Settings belongs to the business.
 */
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { ProfileSection } from "./settings";
import { apiSend, errorMessage } from "../lib/api";
import { useBusinessActions, useMyBusinesses } from "../lib/businesses";

export function AccountPage() {
  const qc = useQueryClient();
  const businesses = useMyBusinesses();
  const actions = useBusinessActions();
  const [error, setError] = useState<string | null>(null);
  const [verified, setVerified] = useState<string | null>(null);
  // The link from "Confirm your email address" (needed to join another business).
  useEffect(() => {
    const token = new URLSearchParams(window.location.search).get("verify");
    if (!token) return;
    window.history.replaceState(null, "", "/account");
    // The same link confirms a new sign-in email (My Account): the change happens now.
    apiSend<{ emailChanged?: boolean; email?: string }>("/api/auth/verify-email", "POST", { token })
      .then((res) => {
        if (res?.emailChanged) {
          setVerified(`Your sign-in email is now ${res.email}.`);
          void qc.invalidateQueries();
        } else setVerified("Your email address is confirmed. You can accept invitations now.");
      })
      .catch((err) => setError(errorMessage(err)));
  }, [qc]);
  const run = (fn: () => Promise<void>) => () => {
    setError(null);
    fn().catch((err) => setError(errorMessage(err)));
  };
  return (
    <div style={{ display: "grid", gap: 20, maxWidth: 820 }}>
      <div>
        <h1 style={{ margin: 0, fontSize: 22 }}>My Account</h1>
        <p className="muted" style={{ margin: "2px 0 0", fontSize: 13.5 }}>
          Your sign-in, for every business you belong to.
        </p>
      </div>
      {verified ? (
        <div className="notice" role="status">
          {verified}
        </div>
      ) : null}
      <ProfileSection />
      <section className="card" style={{ padding: 20, display: "grid", gap: 10 }}>
        <h2 style={{ margin: 0, fontSize: 16 }}>API tokens and connected apps</h2>
        <p className="muted" style={{ margin: 0, fontSize: 13.5 }}>
          Each token and connected app works in one business.
        </p>
        <Link to="/settings/mcp" className="btn btn-secondary" style={{ justifySelf: "start" }}>
          AI Assistants &amp; MCP
        </Link>
      </section>
      <section className="card" style={{ padding: 20, display: "grid", gap: 10 }}>
        <h2 style={{ margin: 0, fontSize: 16 }}>Your businesses</h2>
        {error ? (
          <div className="notice warn" role="alert">
            {error}
          </div>
        ) : null}
        {(businesses.data?.data ?? []).map((b) => (
          <div
            key={b.businessId}
            style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}
          >
            <div style={{ minWidth: 0 }}>
              <div style={{ fontWeight: 600 }}>{b.name || "Untitled business"}</div>
              <div className="muted" style={{ fontSize: 12.5 }}>
                {b.status === "invited" ? "Invited" : b.roleLabel || "Member"}
                {b.current ? " · this business" : ""}
              </div>
            </div>
            <span style={{ marginLeft: "auto", display: "flex", gap: 6 }}>
              {b.status === "invited" ? (
                <>
                  <button type="button" className="btn sm" onClick={run(() => actions.accept(b))}>
                    Accept
                  </button>
                  <button
                    type="button"
                    className="btn ghost sm"
                    onClick={run(() => actions.decline(b))}
                  >
                    Decline
                  </button>
                </>
              ) : (
                <>
                  {!b.current ? (
                    <button type="button" className="btn sm" onClick={() => actions.open(b)}>
                      Open
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="btn ghost sm"
                    onClick={run(async () => {
                      if (
                        !window.confirm(
                          `Leave ${b.name || "this business"}? You'll need a new invitation to join again.`,
                        )
                      )
                        return;
                      await actions.leave(b);
                      if (b.current) window.location.assign("/account");
                    })}
                  >
                    Leave
                  </button>
                </>
              )}
            </span>
          </div>
        ))}
      </section>
    </div>
  );
}
