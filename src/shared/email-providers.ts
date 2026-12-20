/** The ways Freshbos sends email (Settings → Email). Plain data, safe for client and server. */
export type EmailProvider = "smtp" | "cloudflare" | "resend" | "postmark";

/** Short names, for status text such as "Configured (Cloudflare Email Service)". */
export const EMAIL_PROVIDER_NAMES: Record<EmailProvider, string> = {
  smtp: "SMTP",
  cloudflare: "Cloudflare Email Service",
  resend: "Resend",
  postmark: "Postmark",
};

/** The provider's name, or "Email" for a value that isn't one. */
export function emailProviderName(value: unknown): string {
  return typeof value === "string" && Object.hasOwn(EMAIL_PROVIDER_NAMES, value)
    ? EMAIL_PROVIDER_NAMES[value as EmailProvider]
    : "Email";
}
