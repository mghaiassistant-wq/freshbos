/**
 * Settings → Notifications (`/settings/notifications`): which notification emails are sent, as in
 * FreshBooks (Settings → Business Profile → Notifications). Each switch saves on its own.
 * The switches about your account's activity are your own (each owner and admin chooses theirs,
 * /api/notifications/preferences, #569); the emails to clients are business-wide (settings section
 * `notifications`). Server: src/server/notifications/notification-emails.ts.
 */
import { useEstimateWording } from "../lib/estimate-wording";
import { Link } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { apiGet, apiSend, errorMessage } from "../lib/api";
import { Loading } from "../components/ui";
import { Toggle } from "../components/inputs";
import { useToast } from "../components/toast";

type NotificationSettingsData = {
  enabled?: boolean;
  invoicePaid?: boolean;
  paymentFailed?: boolean;
  estimateAccepted?: boolean;
  agreementActivity?: boolean;
  recurringInvoiceSent?: boolean;
  invoiceDeliveryFailed?: boolean;
  invoiceViewed?: boolean;
  clientComment?: boolean;
  estimateComment?: boolean;
  projectComment?: boolean;
  bankConnectionBroken?: boolean;
  notViewed?: boolean;
  invoiceOverdue?: boolean;
  projectActivity?: boolean;
  clientPaymentReceipt?: boolean;
  clientPaymentFailed?: boolean;
  clientRefund?: boolean;
};
type Key = keyof NotificationSettingsData;

const DEFAULTS: Required<NotificationSettingsData> = {
  enabled: true,
  invoicePaid: true,
  paymentFailed: true,
  estimateAccepted: true,
  agreementActivity: true,
  recurringInvoiceSent: true,
  invoiceDeliveryFailed: true,
  invoiceViewed: false,
  clientComment: true,
  estimateComment: true,
  projectComment: true,
  bankConnectionBroken: true,
  notViewed: true,
  invoiceOverdue: true,
  projectActivity: true,
  clientPaymentReceipt: true,
  clientPaymentFailed: true,
  clientRefund: true,
};

/** Emails and pushes to you (your own switches), grouped as FreshBooks groups them. */
const OWNER_GROUPS: Array<{ title: string; items: Array<{ key: Key; label: string }> }> = [
  {
    title: "Invoices",
    items: [
      { key: "recurringInvoiceSent", label: "A recurring invoice is sent" },
      { key: "invoiceDeliveryFailed", label: "An invoice couldn't be delivered" },
      { key: "invoiceViewed", label: "A client views an invoice for the first time" },
      {
        key: "notViewed",
        label: "A client hasn't viewed an invoice or estimate a week after it was sent",
      },
      { key: "invoiceOverdue", label: "An invoice is overdue" },
    ],
  },
  {
    title: "Payments",
    items: [
      { key: "invoicePaid", label: "An online payment is received for an invoice" },
      {
        key: "paymentFailed",
        label:
          "A client's online payment, or a payment with a saved card or bank account, is declined",
      },
    ],
  },
  {
    title: "Estimates",
    items: [{ key: "estimateAccepted", label: "An estimate is accepted" }],
  },
  {
    title: "Agreements",
    items: [
      {
        key: "agreementActivity",
        label: "An agreement is signed, declined or needs your countersignature",
      },
    ],
  },
  {
    title: "Comments",
    items: [
      { key: "clientComment", label: "A client comments on an invoice" },
      { key: "estimateComment", label: "A client comments on an estimate" },
      { key: "projectComment", label: "A client posts in a project or shares a project file" },
    ],
  },
  {
    title: "Projects",
    items: [
      {
        key: "projectActivity",
        label: "You're added to a project, or someone posts in a project you're on",
      },
    ],
  },
  {
    title: "Banking",
    items: [
      {
        key: "bankConnectionBroken",
        label: "A bank connection stops working and needs to be reconnected",
      },
    ],
  },
];

const QUERY_KEY = ["settings", "section", "notifications"];
const MINE_KEY = ["notifications", "preferences"];

/** The emails to clients: business-wide. Every other switch is the signed-in member's own. */
const CLIENT_KEYS = new Set<Key>(["clientPaymentReceipt", "clientPaymentFailed", "clientRefund"]);

export function NotificationSettings({ emailConfigured }: { emailConfigured: boolean }) {
  const w = useEstimateWording();
  const qc = useQueryClient();
  const toast = useToast();
  const query = useQuery({
    queryKey: QUERY_KEY,
    queryFn: () => apiGet<NotificationSettingsData>("/api/settings/notifications"),
  });
  const mine = useQuery({
    queryKey: MINE_KEY,
    queryFn: () => apiGet<{ settings: NotificationSettingsData }>("/api/notifications/preferences"),
  });
  if (query.isLoading || mine.isLoading) return <Loading />;
  // The estimate and project comment switches were one "client comments" switch before #353: until
  // they're set, they show (and follow) it, as the server reads them.
  const stored = query.data ?? {};
  const values = {
    ...DEFAULTS,
    ...stored,
    estimateComment: stored.estimateComment ?? stored.clientComment ?? true,
    projectComment: stored.projectComment ?? stored.clientComment ?? true,
    // Your own switches (the server already fills in the business-wide ones you never set).
    ...mine.data?.settings,
  };

  const update = async (key: Key, on: boolean) => {
    const own = !CLIENT_KEYS.has(key);
    const cacheKey = own ? MINE_KEY : QUERY_KEY;
    if (own) qc.setQueryData(MINE_KEY, { settings: { ...mine.data?.settings, [key]: on } });
    else qc.setQueryData(QUERY_KEY, { ...stored, [key]: on });
    try {
      await apiSend(own ? "/api/notifications/preferences" : "/api/settings/notifications", "PUT", {
        [key]: on,
      });
      toast("Notifications saved", "success");
    } catch (err) {
      toast(`Couldn't save: ${errorMessage(err)}`, "error");
    }
    await qc.invalidateQueries({ queryKey: cacheKey });
  };

  const row = (key: Key, label: string) => (
    <div
      key={key}
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 16,
        padding: "10px 0",
        borderBottom: "1px solid var(--border)",
      }}
    >
      <span style={{ fontSize: 13.5, color: "var(--text)" }}>{label}</span>
      <Toggle checked={values[key]} onChange={(v) => update(key, v)} />
    </div>
  );

  const heading = (title: string, desc?: string) => (
    <>
      <h3 style={{ fontSize: 16, fontWeight: 700, color: "var(--text)", margin: "0 0 4px" }}>
        {title}
      </h3>
      {desc ? (
        <p style={{ fontSize: 13, color: "var(--text-muted)", margin: "0 0 12px" }}>{desc}</p>
      ) : null}
    </>
  );

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 28 }}>
      {!emailConfigured && (
        <div
          role="status"
          style={{
            padding: "10px 14px",
            background: "var(--warning-bg)",
            border: "1px solid var(--warning-border)",
            borderRadius: 6,
            fontSize: 13.5,
            color: "var(--warning-text)",
          }}
        >
          Email isn't set up, so no notification emails are sent.{" "}
          <Link
            to="/settings/$section"
            params={{ section: "emails" }}
            style={{ color: "var(--accent)", fontWeight: 600 }}
          >
            Set up email
          </Link>
        </div>
      )}

      <section>
        {heading(
          "Email notifications",
          w(
            "Emails to you when something happens with your invoices, payments and estimates. These switches are yours: every owner and admin chooses their own. They also choose your push notifications (on a phone or browser where you turned them on in Your account), so they stay on to change even with all emails off.",
          ),
        )}
        {row("enabled", "Turn on/off all email notifications")}
        {!values.enabled ? (
          <p role="status" style={{ fontSize: 13, color: "var(--text-muted)", margin: "8px 0 0" }}>
            Notification emails are off. The switches below still choose your push notifications.
          </p>
        ) : null}
        {OWNER_GROUPS.map((group) => (
          <div key={group.title} style={{ marginTop: 18 }}>
            <div
              style={{
                fontSize: 12,
                fontWeight: 700,
                textTransform: "uppercase",
                letterSpacing: 0.4,
                color: "var(--text-muted)",
              }}
            >
              {w(group.title)}
            </div>
            {group.items.map((item) => row(item.key, w(item.label)))}
          </div>
        ))}
      </section>

      <section>
        {heading(
          "Emails to clients",
          "When you record a payment yourself, tick “Send client a payment notification email” to send a receipt. When you add or refund a credit, tick “Email the client”. Edit what these emails say in Settings → Email → Email templates.",
        )}
        {row(
          "clientPaymentReceipt",
          "Email clients a receipt when they pay an invoice online, with the amount and the balance left",
        )}
        {row(
          "clientPaymentFailed",
          "Email clients when an automatic payment fails, and when it will be tried again",
        )}
        {row(
          "clientRefund",
          "Email clients when an online payment is refunded (from Freshbos or in Stripe)",
        )}
      </section>
    </div>
  );
}

/**
 * Your account → Email notifications, for team members other than owners and admins (#571): their
 * projects' news by email (and push), and all emails on or off. Owners and admins choose theirs in
 * Settings → Notifications.
 */
export function TeamNotificationSettings() {
  const qc = useQueryClient();
  const toast = useToast();
  const mine = useQuery({
    queryKey: MINE_KEY,
    queryFn: () =>
      apiGet<{ ownerEvents: boolean; settings: NotificationSettingsData }>(
        "/api/notifications/preferences",
      ),
    meta: { silentError: true },
  });
  if (!mine.data || mine.data.ownerEvents) return null;
  const values = { ...DEFAULTS, ...mine.data.settings };
  const update = async (key: Key, on: boolean) => {
    qc.setQueryData(MINE_KEY, { ...mine.data, settings: { ...mine.data?.settings, [key]: on } });
    try {
      await apiSend("/api/notifications/preferences", "PUT", { [key]: on });
      toast("Notifications saved", "success");
    } catch (err) {
      toast(`Couldn't save: ${errorMessage(err)}`, "error");
    }
    await qc.invalidateQueries({ queryKey: MINE_KEY });
  };
  const line = (key: Key, label: string) => (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 16,
        padding: "8px 0",
      }}
    >
      <span style={{ fontSize: 13.5 }}>{label}</span>
      <Toggle checked={values[key]} onChange={(v) => update(key, v)} ariaLabel={label} />
    </div>
  );
  return (
    <div className="modal-body" style={{ borderTop: "1px solid var(--border)" }}>
      <h4 className="modal-section-title">Notifications</h4>
      {line(
        "projectActivity",
        "You're added to a project, or someone posts in a project you're on",
      )}
      {line("enabled", "Send these to me by email")}
    </div>
  );
}
