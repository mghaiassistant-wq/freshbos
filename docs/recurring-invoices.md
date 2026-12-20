# Recurring invoices

Recurring templates bill a client on a schedule, like FreshBooks recurring templates. Find them under **Invoices → Recurring Templates**.

Templates open in the invoice editor, as in FreshBooks: the lines (with items, taxes and descriptions), discount, notes, terms, PO number, currency and online payments are the invoice each issue date creates. **Recurring Template Settings** in the editor's side panel hold the schedule. Start one with **New Recurring Template**, **Create New… → Recurring Template** on the dashboard, **+** on a client's Recurring Templates tab, or **Make Recurring** on an invoice (or its duplicate), which starts from that invoice's client and lines. On a new invoice, the **Make Recurring** switch in the side panel saves a template instead of a single invoice.

Each template has:

- **Lines, taxes and a discount**, like any invoice. Use `::month::`, `::quarter::`, `::year::` and `::day::` in the lines, notes or terms to name the period. Offsets work too: `::month+1::`, `::quarter-1::`, `::year-1::`. They are filled in from each invoice's issue date, so "Hosting for ::month:: ::year::" becomes "Hosting for January 2027", and "Support for ::quarter::" on an invoice issued in June becomes "Support for Q2". Saving a template without changing its lines never re-prices it. Through the API, an `amount` without `lines` re-prices only a template with one untaxed line and no discount; other templates refuse it, so the invoices always add up to what the template shows.
- **How often:** weekly, monthly, yearly, or custom: every 1 to 366 days, weeks, months or years. Monthly and yearly templates keep their day of the month and clamp to short months: a template on the 31st bills on Feb 28.
- **A next issue date.** Early that morning (in the business time zone) the invoice is created, and the date moves on by the frequency. A new template whose next issue date is today creates its first invoice right away.
- **What happens to each invoice:** either it's emailed to the client automatically (with the PDF attached if you choose) and marked sent, or it's saved as a draft for you to review and send.
- **How many:** infinite, or a number of invoices (the template is then marked completed).
- **Payment due:** the number of days after issue that each invoice is due (30 by default).
- **Currency:** the client's currency, as on a new invoice, unless you pick another.
- **Online payments:** on by default. Turn it off and the template's invoices have no Pay button (and no AutoPay), like turning off online payments on a single invoice.
- **Email to the client:** when invoices are emailed, the template can have its own **To** and **Cc** (tick the client's contacts, or type addresses), **Subject** and **Message**. Empty fields use the client's email and the invoice email in Settings → Email. The message can use the email merge fields (`{{invoice_number}}`, `{{amount_due}}`, …) and the date placeholders, and the pay link is added to it.
- **Unbilled time and expenses:** like FreshBooks' unbilled time and expenses line on a recurring template, each invoice can pull in the client's billable time and/or expenses that aren't billed yet, up to its issue date. Time is listed detailed (a line per entry), grouped (per project and service) or simple (per project), at the usual rates; expenses in another currency are left off. Each invoice marks what it bills, so nothing is billed twice. A template with only this line makes a $0 invoice when nothing is unbilled, already paid and never emailed or charged, as FreshBooks does.

**View Invoices** (in a template's row actions, or the link in the editor's settings) lists the invoices the template made, older ones included.

**Archive** moves a template to the archived list. As in FreshBooks, an archived template still makes invoices while it's Active: pause it to stop billing. **Delete** stops it for good and moves it to the deleted list. **Restore** brings either back.

**Generate Invoice Now** issues an invoice immediately, dated today, and handles it the way the template says: it's emailed (or saved as a draft) and, with AutoPay on, charged to the client's saved card. If today is the template's next issue date, this is that invoice and the date moves on. Otherwise the schedule is left as it is, and a missed earlier date is still issued.

## Good to know

- **Email must be set up** (Settings → Email) for automatic sending. Without it, invoices are still created as drafts, and the failure is recorded so you can send them yourself.
- **No duplicates.** Each template and issue date is recorded before anything is created or sent, so a retry never bills or emails twice.
- **No past dates.** As in FreshBooks, an Active template's next issue date must be today or later: the editor, the API and the MCP tools all refuse a past date. A template keeps a past date it already has (its scheduled run failed and is retried), and resuming a paused template moves it on to its first date on or after today.
- **Catch-up.** If issue dates were missed (for example, the scheduled run couldn't happen), every missed invoice is created, but only the most recent one is emailed. A client never gets a burst of emails.
- **Locked books.** A missed date on or before the lock date (Settings → Accounting) is skipped, not back-dated into the closed period, as FreshBooks refuses anything dated on or before its lock date. The schedule still moves on, and a skipped date doesn't count toward the number of invoices. Retainers follow the same rule for missed periods. You get one notification listing every template and date skipped in that run (recurring invoices, retainers and recurring expenses together).
- **Pausing.** Use **Pause** in a template's row actions (or set the status to Paused) to stop issuing; **Resume** sets it back to Active from the next issue date. Pausing changes nothing else on the template.
- **Moving from FreshBooks.** Imported templates arrive **Paused**, with FreshBooks' next issue date when it has one, so nothing is billed by both apps. When you're ready to move a client over, turn off their template in FreshBooks, then set the template to Active in Freshbos. A later re-import never changes a template you've set to Active. Templates archived in FreshBooks are in the archived list, marked **Archived**: FreshBooks keeps generating archived templates, so Freshbos issues them when you set them to Active, the same as any other.

## Charging a saved card or bank account automatically

Like FreshBooks AutoPay, a template can charge the client's saved card or bank account each time it issues an invoice. Tick **Charge the client's saved card automatically** on the template. Stripe must be set up first (Settings → Payments, and the webhook events listed in the [Stripe configuration](configuration.md#stripe)).

**How the card or bank account gets saved.** The FreshBooks import can't bring payment details. If you used FreshBooks Payments, Stripe can copy the saved cards to your own Stripe account, and **Settings → Payments → Link saved cards from Stripe** links them to your clients ([Moving saved cards from FreshBooks Payments](moving-saved-cards-from-freshbooks.md)). Otherwise each client saves theirs once. While any of a client's templates has auto-bill on (Active or Paused), paying one of their invoices with **Pay now** also saves the card or bank account in Stripe for later charges. Stripe's checkout page tells the client it will be kept for future payments, and for a bank account it asks them to accept a debit mandate. The client's page in Freshbos then shows it (for example "Visa ending 4242, expires 04/30" or "Bank account ending 6789") with a **Remove** button.

Bank accounts work like FreshBooks' bank transfer AutoPay: ACH in the US, pre-authorized debit (PAD) in Canada and SEPA Direct Debit in Europe. Turn the ones you want on in your Stripe dashboard (Settings → Payment methods); Checkout offers them when the invoice's currency allows (USD for ACH, CAD or USD for PAD, EUR for SEPA). A PAD mandate is set up for sporadic debits, one per invoice. It is a business mandate for a client with an organization name and a personal one for an individual.

**What happens on the issue date.**

1. The invoice is created and the saved card or bank account is charged for it right away.
2. The invoice is emailed (or, for templates that make drafts, marked sent, because it has been charged).
3. Stripe confirms the charge through the webhook, and the payment is recorded on the invoice.

Until Stripe confirms, the client's invoice page says their card is being charged (or their bank account debited) and has no Pay button, so they can't pay twice. A bank debit takes a few business days to clear: the invoice stays pending until Stripe says it succeeded or failed, and the invoice page shows **AutoPay: … is being debited**.

**When a charge doesn't go through.** FreshBooks retries a failed recurring payment once, within 24 hours, and Freshbos does the same ([FreshBooks: How do recurring payments work?](https://support.freshbooks.com/hc/en-us/articles/115003957327)):

1. The card is declined, or a bank debit fails days later (insufficient funds, closed account). Nothing is charged. The client is emailed (**Failed Payment to** your business) and the invoice shows **AutoPay failed** with when it will be tried again. The client can still pay with the invoice's link meanwhile.
2. 24 hours later the same card or bank account is charged again.
3. If that fails too, the invoice is **declined**: retries stop, you and the client are emailed, and the invoice goes on with its usual pay link. Owners and admins can use **Retry payment** on the invoice to charge it again.

A charge is never retried when the bank wants the client to confirm the payment (they need to pay with the link), or when Stripe couldn't be reached and it isn't known whether the charge went through (check Stripe first). Before a retry charges anything it makes sure nothing is paid twice: the invoice must still have something due, the earlier charge must not have gone through (it is canceled in Stripe so it can't later), and a checkout the client opened for the invoice is closed first, or stops the retry if they already paid with it.

When the client has no saved card or bank account yet, you get a notification and the invoice goes out with its pay link; paying it online saves the card or bank account for next time. To have one on file before the first invoice, click **Request card details** under the AutoPay checkbox (or on the client's page): the client is emailed a link to add a card or bank account in their client account, and nothing is charged until the template bills them. See [Card on file without a payment](configuration.md#card-on-file-without-a-payment).

The client emails go out in the client's language. Edit them in **Settings → Email → Email templates → Failed automatic payment**: its merge fields include `{{payment_method}}`, `{{reason}}`, `{{retry_date}}` and `{{next_step}}`, which is the translated sentence saying what happens next. Turn them off in **Settings → Notifications → Emails to clients**.

**Good to know.**

- Only one card or bank account is kept per client. Paying online again replaces it.
- **Remove** also removes it from the client's Stripe customer. A card you delete in Stripe is forgotten by Freshbos too, and so is a bank account whose debit mandate the client revokes.
- When issue dates were missed, only the most recent invoice is charged, the same rule as email.
- **Generate Invoice Now** charges the card too, like a scheduled invoice.
- Templates imported from FreshBooks keep their auto-bill setting. Their clients save a card the first time they pay a Freshbos invoice online.
