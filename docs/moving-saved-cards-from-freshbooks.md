# Moving saved cards from FreshBooks Payments

If your clients saved cards with FreshBooks Payments (for AutoPay, or "save my card"
when paying), you don't have to ask them to enter the cards again. FreshBooks
Payments runs on Stripe, and Stripe can copy your customers and their saved
payment details into the Stripe account that Freshbos uses. Freshbos then links each
copied card to the right client.

Freshbos never sees a card number. The card data only moves between the two Stripe
accounts, inside Stripe.

This is Stripe's
[self-serve data copy](https://docs.stripe.com/get-started/data-migrations/pan-copy-self-serve).
The steps below follow Stripe's docs as of December 2026. Stripe's page is the
reference if anything has changed since.

## Overview

1. Set up your own Stripe account and connect it to Freshbos (Settings → Payments).
2. Ask for a copy: the FreshBooks Payments Stripe account (the **sender**) shares your
   customers with your own Stripe account (the **recipient**).
3. Accept the copy in your own Stripe account.
4. When it finishes, link the cards in Freshbos: **Settings → Payments → Link saved cards
   from Stripe**.
5. Move each client's recurring billing over: turn it off in FreshBooks, then turn it on in
   Freshbos.

## Before you start

- **Your own Stripe account.** It must be activated (Stripe asks for your business and
  bank details), and its secret key must be set in Freshbos under **Settings →
  Payments**. See [configuration](configuration.md).
- **Your recipient account ID.** In your own Stripe account, open
  [User settings](https://dashboard.stripe.com/settings/user). It starts with `acct_`.
  The sender needs this ID.
- **The sender account ID.** This is the ID of the Stripe account behind FreshBooks
  Payments. If you can sign in to that account's Stripe dashboard, it's in the same
  place.
- **Turn on the payment methods you need** in your own account
  ([Payment methods settings](https://dashboard.stripe.com/settings/payment_methods)).
  Cards are on by default. Turn on ACH or SEPA Direct Debit if you're copying bank
  accounts.

## 1. Share your customers (sender)

Only these people can share the data:

- the **account owner** of the sender account, or
- a member with the **Data Migration Specialist** role on it.

Nobody else can, including Freshbos. Which way you go depends on how your FreshBooks
Payments account is set up.

**A. You can sign in to the FreshBooks Payments Stripe dashboard as its owner.**

1. Go to **[Customers](https://dashboard.stripe.com/customers) → Copy customers**.
2. Choose **Copy all customers**. To copy only some customers, upload a CSV with one
   `cus_…` ID per line and no header row (**Upload from file**).
3. Enter your recipient `acct_` ID, click **Continue**, then click **Confirm**.

**B. You can't, or there's no Copy customers button.** FreshBooks Payments is a
[Stripe Connect platform](https://stripe.com/customers/freshbooks), so your account may
be a Connect account that FreshBooks controls. Then FreshBooks must share the data
for you. Contact FreshBooks support and ask them to share your customers with your
`acct_` ID through Stripe's data copy. Send them
[Stripe's page on copying into or out of a Connect account](https://docs.stripe.com/get-started/data-migrations/pan-copy-self-serve#copy-into-or-out-of-a-connect-account).
Their platform owner or Data Migration Specialist does it from the Connect page. If your
customers are stored on FreshBooks' platform account rather than yours, ask them for a
**partial** copy that contains only your customers.

If FreshBooks won't do it, Stripe's Data Migration team may be able to help. Use their
[contact form](https://support.stripe.com/contact/email?topic=migrations) while signed in
to Stripe. Under migration type, choose "Tell us about your other data migration use
case".

Before the copy is shared, ask for expired cards to be left out. If expired cards reach
your account and Stripe's Card Account Updater is on, Stripe may try to update them.
That can mean Card Account Updater fees on your account. Freshbos shows expired cards
in the link list but doesn't select them.

## 2. Accept the copy (recipient)

The **owner**, an **admin** or a **Data Migration Specialist** of your own Stripe
account does this:

1. In your own Stripe account, open **Customers**. A banner shows the pending copy
   request. Click **View request**, or go to
   [copy status → Received](https://dashboard.stripe.com/copy-status/received).
2. Click **Accept**.
   - **Copying bank accounts?** When you accept, Stripe asks you to confirm that you
     hold your customers' debit authorizations (mandates). If you don't confirm, Stripe
     skips the bank accounts.

Most copies finish within 72 hours. Copies of fewer than 10,000 customers usually take
a couple of hours. Track it on the [copy status](https://dashboard.stripe.com/copy-status)
page.

## What carries over

- **Customers, with the same IDs.** A customer keeps its `cus_…` ID. Stripe copies the
  whole Customer object, so its name, email and metadata come too.
- **Cards,** whether stored as payment methods, Card objects or Source objects.
- **US ACH bank accounts** and **SEPA Direct Debit** (as payment methods).
  - SEPA only copies when both accounts have the same SEPA creditor ID.
- **New IDs for payment methods.** Every card and bank account gets a new ID in your
  account.
  - Stripe puts a CSV that maps old IDs to new ones in **Documents** in your dashboard.
  - You don't need it for Freshbos: the link tool reads the new IDs from Stripe.

What doesn't carry over:

- **Canadian pre-authorized debit (PAD, `acss_debit`) bank accounts** and Bacs Direct
  Debit. These clients have to add their bank account again. In Freshbos, use
  **Request card details** on the client's page.
- Payment history, charges, invoices, subscriptions and events. Your invoices and
  payments come over through the [FreshBooks import](importing-from-freshbooks.md)
  instead.
- Guest customers (`gcus_…`) and deleted customers.

**It's a copy, not a move.** The cards stay in the FreshBooks Payments account too. So
FreshBooks keeps charging them as long as AutoPay or recurring templates are on there.
See [step 4](#4-move-recurring-billing-over).

## 3. Link the cards in Freshbos

Go to **Settings → Payments** and find **Link saved cards from Stripe** (owners and
admins). Click **Find saved cards in Stripe**. Freshbos reads your Stripe customers one
page at a time, so a large account takes a little while. Nothing is saved yet.

Freshbos matches each Stripe customer to a client:

1. **By client ID in the customer's metadata.** It looks for a metadata key such as
   `client_id`, `freshbooks_client_id` or `customer_id` whose value is a client's ID.
   Clients imported from FreshBooks keep their FreshBooks client ID.
2. **Otherwise by email.** The customer's email must match a client's email, or one of
   a client's contacts. Case doesn't matter.

Then it picks the card for each customer: the customer's default card. If there's no
default, it takes the newest card that hasn't expired.

The list shows every customer with its card, the client it matched and what will
happen:

| Status                                                    | What it means                                                                                                                                                                                                |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Ready to link**                                         | Selected for you.                                                                                                                                                                                            |
| **Several clients have this email**                       | Choose the client from the menu. The row is ticked, unless that client already has a saved card (see **Replaces** below).                                                                                    |
| **No client with this email**                             | Pick the client in the **Client** column (search by name). The row is ticked, unless that client already has a saved card (see **Replaces** below). Or add the email to the client and click **Look again**. |
| **Card expired**                                          | Not selected. Stripe would decline it. You can still tick it.                                                                                                                                                |
| **Replaces the client's …**                               | The client already has a saved card in Freshbos, whether it was matched or you picked it. Not selected. Tick the row to replace the saved card.                                                              |
| **Already linked** / **Already saved for another client** | Nothing to do.                                                                                                                                                                                               |

**Several Stripe customers for one client** (for example, the same email used twice):
only the newest customer is selected, because a Freshbos client has one saved payment
method.

**Currency.** Freshbos charges a client in their invoice's currency. If the Stripe
customer has a currency that differs from the client's, the list says so. Card
charges still work in any currency your Stripe account accepts, and Settings →
Payments warns you about clients in currencies it can't take.

Click **Link N saved cards**. Freshbos checks each card with Stripe again, then saves
it as the client's saved payment method: brand, last 4 digits and expiry, plus Stripe's
customer and card IDs. The client's page then shows it, like "Visa ending 4242".

Linking never charges anything and changes nothing in Stripe. If a linked card replaces
one the client already had, the old card stays in Stripe. You can run the tool again at
any time, for example after a second copy. Cards that are already linked are skipped.

## 4. Move recurring billing over

Once a client's card is linked, Freshbos can use it for:

- **AutoPay** on recurring invoices ([recurring invoices](recurring-invoices.md)),
- **Charge card** on an invoice (owners and admins),
- **Pay with saved card** in the client portal.

Recurring templates imported from FreshBooks arrive **Paused**, so nothing gets billed
twice. For each client:

1. In FreshBooks, turn off AutoPay or the recurring template for that client.
2. In Freshbos, open the client's recurring template, check that auto-bill is on, and set
   it to **Active**.

Don't set a template to Active while FreshBooks is still charging that client, or the
client gets billed by both.

## Edge cases

- **Bank accounts.** Freshbos charges a saved ACH or SEPA account with only its customer
  and payment method. Stripe then finds the account's active mandate (debit
  authorization) itself, so Freshbos doesn't need the mandate's ID. We checked this in
  Stripe test mode with an ACH account.
  - If Stripe has no mandate for a copied account, it refuses the debit. For example,
    you didn't confirm the mandates when you accepted the copy. Freshbos then says so on
    the invoice ("Stripe has no debit authorization…"), and nothing is charged.
    - The client's Failed Payment email asks them to add the bank account again from
      their client account.
    - Freshbos removes the saved bank account, as it does when a mandate is revoked. So
      later recurring invoices don't try to debit it again; they go out with their pay link.
    - You can also send **Request card details** to that client.
  - If the client revokes the mandate, Stripe's `mandate.updated` webhook names the bank
    account, and Freshbos removes it.
- **Cards from outside Europe, used from a European or UK account.** Off-session charges
  may be declined when the card wasn't saved with Strong Customer Authentication. Ask
  those clients to add their card again (**Request card details**).
- **India.** Stripe can't copy between an Indian Stripe account and an account outside
  India.
- **Deleted customers** can't be copied. A customer you delete in your own account isn't
  restored by a second copy.
- **Webhooks.** Make sure your Stripe webhook includes `payment_intent.succeeded`,
  `payment_intent.payment_failed`, `payment_method.detached` and `mandate.updated`.
  Without them, automatic charges aren't recorded and removed cards aren't noticed. See
  Settings → Payments.

If something here doesn't match what you see in Stripe or FreshBooks,
[open an issue](https://github.com/wesbos/freshbos/issues).
