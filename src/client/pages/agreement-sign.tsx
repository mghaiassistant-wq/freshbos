// The signing page for agreements (#361): /sign/:token, one private link per signer. Public: it only
// calls /api/public/agreements/:token, in the agreement's language (src/shared/agreement-i18n.ts).
// The client portal shows the same page at /portal/agreements/:id (#408), through
// /api/portal/agreements/:id, which signs as the signed-in address (read only if it isn't a signer).
import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useParams } from "@tanstack/react-router";
import { agreementTranslator } from "../../shared/agreement-i18n";
import { documentTranslator } from "../../shared/document-i18n";
import { DocumentStatusBanner } from "../components/kit";
import { RichTextView } from "../components/kit/RichText";
import { SignaturePad, signatureProblem } from "../components/signature-pad";
import type { SignatureValue } from "../components/signature-pad";
import { Loading } from "../components/ui";
import { PortalShell } from "./public-portal";
import {
  businessToCompany,
  PublicFetchError,
  publicGet,
  publicPost,
} from "./documents/portal-data";

type SignerStatus = "pending" | "waiting" | "sent" | "viewed" | "signed" | "declined";

type PublicAgreement = {
  agreement: {
    number: string;
    title: string;
    contentHtml: string;
    contentHash: string | null;
    status: string;
    effectiveDate: string | null;
    expiresOn: string | null;
    completedAt: string | null;
    signingOrder: boolean;
    requiresCountersign: boolean;
    language: string;
    locale: string;
    clientName: string | null;
    intact: boolean;
    hasSignedPdf: boolean;
    countersignedBy: string | null;
  };
  business: { name: string; email: string; phone: string; address: string };
  signers: Array<{
    position: number;
    name: string;
    status: SignerStatus;
    signedAt: string | null;
    isYou: boolean;
  }>;
  /** Null in the client portal for an address that isn't one of the signers (read only). */
  you: {
    name: string;
    status: SignerStatus;
    signedAt: string | null;
    canSign: boolean;
    yourTurn: boolean;
  } | null;
};

function fmtDate(locale: string, iso: string | null | undefined): string {
  if (!iso) return "";
  const d = /^\d{4}-\d{2}-\d{2}$/.test(iso) ? new Date(`${iso}T00:00:00Z`) : new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat(locale, {
      year: "numeric",
      month: "long",
      day: "numeric",
      timeZone: /^\d{4}-\d{2}-\d{2}$/.test(iso) ? "UTC" : undefined,
    }).format(d);
  } catch {
    return iso.slice(0, 10);
  }
}

export function AgreementSignPage() {
  const { token = "" } = useParams({ strict: false }) as { token?: string };
  return (
    <AgreementSigning url={token ? `/api/public/agreements/${encodeURIComponent(token)}` : ""} />
  );
}

/** An agreement in the client portal (/portal/agreements/:agreementId). */
export function PortalAgreementPage() {
  const { agreementId = "" } = useParams({ strict: false }) as { agreementId?: string };
  return (
    <AgreementSigning
      portal
      url={agreementId ? `/api/portal/agreements/${encodeURIComponent(agreementId)}` : ""}
    />
  );
}

/** The agreement behind `url` (its API: GET, /viewed, /sign, /decline, /pdf). */
function AgreementSigning({ url, portal = false }: { url: string; portal?: boolean }) {
  const qc = useQueryClient();
  const q = useQuery({
    enabled: Boolean(url),
    queryKey: ["public-agreement", url],
    queryFn: () => publicGet<{ data: PublicAgreement }>(url).then((r) => r.data),
    retry: false,
    // Always asked afresh, never kept after leaving the page: a signer's status changes, and a
    // portal session can end (Back after signing out must not show the agreement from memory).
    staleTime: 0,
    gcTime: 0,
  });
  // In the portal, the session says the client's language and the business, for the error page.
  const session = useQuery({
    enabled: portal && q.isError,
    queryKey: ["portal-session"],
    queryFn: () =>
      publicGet<{ business?: Record<string, unknown>; documentLocale?: { language?: string } }>(
        "/api/portal/session",
      ),
    retry: false,
    staleTime: 0,
    gcTime: 0,
  });
  // A page restored from the back/forward cache reloads, so it checks the session again.
  useEffect(() => {
    const onShow = (e: PageTransitionEvent) => {
      if (e.persisted) window.location.reload();
    };
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, []);
  const data = q.data;
  const t = useMemo(() => agreementTranslator(data?.agreement.language), [data]);
  const [signature, setSignature] = useState<SignatureValue>({
    type: "typed",
    text: "",
    image: null,
  });
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  /** What the error is about, for aria-invalid and focus. */
  const [errorFor, setErrorFor] = useState<"name" | "drawing" | "consent" | null>(null);
  const [declining, setDeclining] = useState(false);
  const [reason, setReason] = useState("");
  const viewed = useRef(false);
  const nameRef = useRef<HTMLInputElement>(null);
  const consentRef = useRef<HTMLInputElement>(null);
  const reasonRef = useRef<HTMLTextAreaElement>(null);
  const statusRef = useRef<HTMLDivElement>(null);
  // Opening the decline form moves focus to its reason field.
  useEffect(() => {
    if (declining) reasonRef.current?.focus();
  }, [declining]);
  const language = data?.agreement.language;

  // The whole page is in the agreement's language, so screen readers read it with the right rules.
  useEffect(() => {
    if (!language || typeof document === "undefined") return;
    const root = document.documentElement;
    const before = root.lang;
    root.lang = language;
    return () => {
      root.lang = before;
    };
  }, [language]);

  useEffect(() => {
    const name = data?.you?.name;
    if (name && !signature.text) setSignature((s) => (s.text ? s : { ...s, text: name }));
    if (data && !viewed.current && data.you?.canSign) {
      viewed.current = true;
      void publicPost(`${url}/viewed`, {});
    }
  }, [data, signature.text, url]);

  if (!url || q.isError) {
    // The portal session ended: back to the sign-in page.
    if (portal && q.error instanceof PublicFetchError && q.error.status === 401) {
      window.location.assign("/portal");
      return <Loading />;
    }
    const notFound = q.error instanceof PublicFetchError && q.error.status === 404;
    // In the portal, the page is in the signed-in client's language, under the business's name.
    const language = portal ? session.data?.documentLocale?.language : undefined;
    const en = agreementTranslator(language ?? "en");
    if (portal && session.isLoading) return <Loading />;
    return (
      <PortalShell
        company={portal ? businessToCompany(session.data?.business) : undefined}
        t={documentTranslator(language ?? "en")}
      >
        <div
          className="card pad"
          style={{ textAlign: "center", padding: "48px 32px", maxWidth: 560, margin: "48px auto" }}
        >
          <h1 style={{ marginTop: 0, fontSize: 22 }}>
            {notFound || !url ? en("notFound") : en("signError")}
          </h1>
          {portal ? (
            <a className="btn" href="/portal">
              {documentTranslator(language ?? "en")("backToAccount")}
            </a>
          ) : (
            <p className="muted">{en("notFoundHint")}</p>
          )}
        </div>
      </PortalShell>
    );
  }
  if (q.isLoading || !data) return <Loading />;

  const { agreement, business, signers, you } = data;
  const locale = agreement.locale;
  const reload = () => qc.invalidateQueries({ queryKey: ["public-agreement", url] });
  const dt = documentTranslator(agreement.language);

  const fail = (message: string, about: "name" | "drawing" | "consent" | null) => {
    setError(message);
    setErrorFor(about);
    if (about === "name") nameRef.current?.focus();
    if (about === "consent") consentRef.current?.focus();
  };
  // After signing or declining the form goes away: focus moves to the new status, not the page.
  const focusStatus = () => requestAnimationFrame(() => statusRef.current?.focus());

  const sign = async () => {
    setError("");
    setErrorFor(null);
    const problem = signatureProblem(signature);
    if (problem)
      return fail(
        problem === "name" ? t("nameRequired") : t("drawEmpty"),
        problem === "name" ? "name" : "drawing",
      );
    if (!consent) return fail(t("consentRequired"), "consent");
    setBusy(true);
    try {
      const res = await publicPost<{ code?: string }>(`${url}/sign`, {
        signature: {
          type: signature.type,
          text: signature.text,
          ...(signature.type === "drawn" ? { image: signature.image } : {}),
        },
        consent: true,
        contentHash: agreement.contentHash,
      });
      if (!res.ok) {
        setError(
          res.data.code === "content_changed"
            ? t("changedError", { business: business.name })
            : res.data.error || t("signError"),
        );
        return;
      }
      await reload();
      focusStatus();
    } catch {
      setError(t("signError"));
    } finally {
      setBusy(false);
    }
  };

  const decline = async () => {
    setBusy(true);
    setError("");
    // try/finally like sign(): a network error must not leave the buttons disabled (#523).
    try {
      const res = await publicPost(`${url}/decline`, { reason });
      if (!res.ok) {
        setError(res.data.error || t("signError"));
        return;
      }
      setDeclining(false);
      await reload();
      focusStatus();
    } catch {
      setError(t("signError"));
    } finally {
      setBusy(false);
    }
  };

  const status = agreement.status;
  const banner = (() => {
    if (!agreement.intact)
      return { tone: "overdue", text: t("changedError", { business: business.name }) };
    if (status === "completed")
      return {
        tone: "paid",
        text: t("completed", { date: fmtDate(locale, agreement.completedAt) }),
      };
    if (status === "voided")
      return { tone: "overdue", text: t("voided", { business: business.name }) };
    if (status === "expired")
      return {
        tone: "overdue",
        text: t("expired", { date: fmtDate(locale, agreement.expiresOn) }),
      };
    if (status === "declined")
      return {
        tone: "overdue",
        text: you?.status === "declined" ? t("declinedByYou") : t("declined"),
      };
    if (status === "awaiting_countersign")
      return { tone: "sent", text: t("awaitingCountersign", { business: business.name }) };
    if (!you) return { tone: "sent", text: dt("agreementViewOnly") };
    if (you.status === "signed")
      return {
        tone: "paid",
        text: `${t("signedThanks", { date: fmtDate(locale, you.signedAt) })} ${t("waitingForOthers")}`,
      };
    if (!you.yourTurn) return { tone: "sent", text: t("notYourTurn") };
    return {
      tone: "sent",
      text: agreement.expiresOn
        ? `${t("reviewAndSign")} · ${t("signBy", { date: fmtDate(locale, agreement.expiresOn) })}`
        : t("reviewAndSign"),
    };
  })();

  const statusText = (s: PublicAgreement["signers"][number]) => {
    if (s.status === "signed") return t("statusSigned", { date: fmtDate(locale, s.signedAt) });
    if (s.status === "declined") return t("statusDeclined");
    if (s.status === "viewed") return t("statusViewed");
    if (s.status === "waiting" || s.status === "pending") return t("statusWaiting");
    return t("statusSent");
  };

  return (
    <PortalShell
      company={{
        name: business.name,
        email: business.email,
        phone: business.phone,
        street: "",
        cityProvincePostal: "",
        country: "",
      }}
      title={`${agreement.title} · ${business.name}`}
      t={documentTranslator(agreement.language)}
      ownHeading
      actions={
        <>
          {portal ? (
            <a className="btn" href="/portal">
              {dt("backToAccount")}
            </a>
          ) : null}
          {/* The portal offers the signed PDF only. */}
          {!portal || status === "completed" ? (
            <a className="btn" href={`${url}/pdf`}>
              {status === "completed" ? t("downloadSigned") : t("downloadPdf")}
            </a>
          ) : null}
          <button type="button" className="btn" onClick={() => window.print()}>
            {t("print")}
          </button>
        </>
      }
    >
      <div lang={agreement.language}>
        <div
          ref={statusRef}
          tabIndex={-1}
          className="no-print"
          style={{ marginBottom: 14, outline: "none" }}
          role="status"
        >
          <DocumentStatusBanner status={banner.tone} message={banner.text} />
        </div>
        <article className="card pad" style={{ padding: "32px 36px" }}>
          <div className="muted" style={{ fontSize: 13 }}>
            {t("agreementNo", { number: agreement.number })} ·{" "}
            {t("from", { business: business.name })}
          </div>
          <h1 style={{ margin: "6px 0 4px", fontSize: 24 }}>{agreement.title}</h1>
          <div className="muted" style={{ fontSize: 13, marginBottom: 18 }}>
            {[
              agreement.clientName
                ? t("labelValue", { label: t("preparedFor"), value: agreement.clientName })
                : "",
              agreement.effectiveDate
                ? t("labelValue", {
                    label: t("effectiveDate"),
                    value: fmtDate(locale, agreement.effectiveDate),
                  })
                : "",
            ]
              .filter(Boolean)
              .join(" · ")}
          </div>
          <RichTextView
            html={agreement.contentHtml}
            imageSrc={(fileId) => `${url}/images/${encodeURIComponent(fileId)}`}
          />
        </article>

        <section className="card pad" style={{ marginTop: 16 }} aria-labelledby="signers-heading">
          <h2 id="signers-heading" style={{ fontSize: 16, marginTop: 0 }}>
            {t("signers")}
          </h2>
          <ol style={{ margin: 0, paddingLeft: 20, display: "grid", gap: 6 }}>
            {signers.map((s) => (
              <li key={s.position}>
                <strong>{s.name}</strong>
                {s.isYou ? ` (${t("you")})` : ""} · <span className="muted">{statusText(s)}</span>
              </li>
            ))}
            {agreement.countersignedBy ? (
              <li>
                <strong>{agreement.countersignedBy}</strong> ·{" "}
                <span className="muted">{t("countersignedBy", { business: business.name })}</span>
              </li>
            ) : null}
          </ol>
        </section>

        {you?.canSign ? (
          <section
            className="card pad no-print"
            style={{ marginTop: 16, marginBottom: 32 }}
            aria-labelledby="sign-heading"
          >
            <h2 id="sign-heading" style={{ fontSize: 16, marginTop: 0 }}>
              {t("yourSignature")}
            </h2>
            <SignaturePad
              value={signature}
              onChange={setSignature}
              invalid={errorFor === "name" || errorFor === "drawing" ? errorFor : null}
              errorId="sign-error"
              nameRef={nameRef}
              labels={{
                typeTab: t("typeTab"),
                drawTab: t("drawTab"),
                typeLabel: t("typeLabel"),
                drawLabel: t("drawLabel"),
                drawHint: t("drawHint"),
                clear: t("clear"),
              }}
            />
            <label
              style={{
                display: "flex",
                gap: 8,
                alignItems: "flex-start",
                marginTop: 14,
                fontSize: 13.5,
              }}
            >
              <input
                ref={consentRef}
                type="checkbox"
                checked={consent}
                aria-invalid={errorFor === "consent" || undefined}
                aria-describedby={errorFor === "consent" ? "sign-error" : undefined}
                onChange={(e) => setConsent(e.target.checked)}
                style={{ marginTop: 3 }}
              />
              <span>{t("consent")}</span>
            </label>
            {error ? (
              <div
                id="sign-error"
                role="alert"
                style={{ color: "var(--danger-text)", marginTop: 10, fontSize: 13.5 }}
              >
                {error}
              </div>
            ) : null}
            <div style={{ display: "flex", gap: 8, marginTop: 14, flexWrap: "wrap" }}>
              <button
                type="button"
                className="btn primary"
                disabled={busy}
                onClick={() => void sign()}
              >
                {busy ? t("signing") : t("sign")}
              </button>
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() => setDeclining((v) => !v)}
              >
                {t("decline")}
              </button>
            </div>
            {declining ? (
              <div style={{ marginTop: 14, display: "grid", gap: 8 }}>
                <label htmlFor="decline-reason" style={{ fontWeight: 600, fontSize: 13 }}>
                  {t("declineReason")}
                </label>
                <textarea
                  ref={reasonRef}
                  id="decline-reason"
                  className="input"
                  rows={3}
                  maxLength={1000}
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                />
                <div style={{ display: "flex", gap: 8 }}>
                  <button
                    type="button"
                    className="btn danger"
                    disabled={busy}
                    onClick={() => void decline()}
                  >
                    {t("declineConfirm")}
                  </button>
                  <button type="button" className="btn" onClick={() => setDeclining(false)}>
                    {t("cancel")}
                  </button>
                </div>
              </div>
            ) : null}
          </section>
        ) : null}
      </div>
    </PortalShell>
  );
}
