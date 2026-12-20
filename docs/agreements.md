# Agreements

Send a client a contract or agreement to sign online. Every signer gets their own private link. When everyone has signed, Freshbos stores a signed PDF with an audit trail page and emails it to all the signers.

FreshBooks doesn't have this. It can only e-sign proposals. Freshbos signs proposals too (Estimates → a proposal → the client accepts and signs). Agreements are standalone documents for everything else: service agreements, retainers, NDAs, change orders.

Agreements are under **Estimates → Agreements** in the sidebar.

## Writing an agreement

**New agreement** opens the editor:

- **Title and text.** Write in the rich-text editor: headings, bold, lists, links and images (**Insert image** uploads one, as in proposals). Signers see the images on their signing page, and the signed PDF draws them too. Only PNG and JPEG images can be inserted, because they're the formats the PDF can show; an agreement that still shows another image (a GIF or WebP from before) can't be sent until you replace it. Insert image asks for a short description (alt text) for screen readers.
- **Merge fields.** Type a field such as `{{client.name}}`, or click one in **Merge fields**. Fields are filled in when the agreement is sent, in the client's language and number format:

  | Field                                                             | What it becomes                                                                                                         |
  | ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
  | `{{client.name}}`, `{{client.contact}}`                           | The client's company name (or name), and their contact's name                                                           |
  | `{{client.email}}`, `{{client.address}}`                          | The client's email and address                                                                                          |
  | `{{business.name}}`, `{{business.email}}`, `{{business.address}}` | Your business details (Settings → Business)                                                                             |
  | `{{agreement.number}}`, `{{agreement.title}}`                     | The agreement's number (AGR-0001) and title                                                                             |
  | `{{agreement.amount}}`                                            | The amount you enter, with its currency                                                                                 |
  | `{{agreement.effective_date}}`, `{{agreement.expiry_date}}`       | The effective date and the sign-by date                                                                                 |
  | `{{project.name}}`                                                | The linked project's name                                                                                               |
  | `{{estimate.number}}`, `{{estimate.total}}`                       | The linked estimate's number and total                                                                                  |
  | `{{recurring.amount}}`, `{{recurring.frequency}}`                 | The linked recurring template's amount and frequency in words ("monthly", "every 2 weeks", in the agreement's language) |
  | `{{today}}`                                                       | The date it's sent                                                                                                      |

  A field that isn't on this list (a typo such as `{{client.nmae}}`) stops the agreement from being sent until it's fixed. A field with no value is left blank, and the agreement's page warns you first.

- **Templates.** Save text you reuse under **Agreements → Templates**, then pick it in **Start from a template**.
- **Signers.** Add the client's contacts with **Add the client's contacts**, or anyone by name and email (up to 10).
- **Signers sign in order.** Turn this on and only the first signer is emailed. Each next signer is emailed when the one before has signed. Otherwise everyone is emailed at once.
- **I countersign after the signers.** The agreement waits for your signature once every signer has signed.
- **Sign by.** After this date the agreement expires and can't be signed.
- **Remind signers every (days).** Signers who haven't signed get a reminder email this often, up to 5 times. Leave it empty for no reminders. **Send reminder** on the agreement's page sends one now: at most once an hour per signer (counting the invite), and reminders sent by hand don't use up the 5 automatic ones.
- **Language.** The language of the signing page, the emails and the PDF's own labels. It's the client's language unless you pick another. Your agreement text is never translated.
- **Linked to.** A client, project, estimate, recurring template and invoice. The project, estimate, recurring template and invoice must be the agreement's client's (a draft invoice with no client is fine).
- **When everyone has signed.** Either or both:
  - **Send the linked invoice.** The invoice must still be a draft. It's emailed to the client with its PDF and marked sent. For example: sign the retainer agreement, then the first invoice goes out.
  - **Activate the linked recurring template.** A paused template becomes active and starts from its next date on or after today.

**Save draft** keeps it as a draft. **Save and send** sends it.

The linked client, estimate, invoice and recurring template pages list their agreements and link back to them (the client's **Agreements** tab). The Agreements list can be filtered by client.

## Sending and the signed text

Sending fills in the merge fields and fixes the text. After that it can't be edited. To change a sent agreement, **Void** it, then **Duplicate** it, change the copy and send that.

Freshbos takes a SHA-256 fingerprint of the sent title and text, including the bytes of every image in it, so replacing or deleting an image also counts as a change. The agreement's page shows it. Signing is refused if the stored text no longer matches the fingerprint, or if the signer's page showed a different text. The signed PDF shows the fingerprint, so anyone can check that the text everyone signed is the text in the PDF.

Signers get their link by email. Email has to be set up first (Settings → Email), and `APP_URL` has to be set. The link is private to the signer, so it isn't kept in the client's email history.

## Signing

The signer opens their link and reads the agreement. Then they sign:

- **Type**: their full name, the default. Signing works with the keyboard alone.
- **Draw**: with a mouse, finger or stylus. The drawn signature is kept with the typed name. A blank or tiny drawing (a dot) is refused.

They tick the box agreeing that their electronic signature is the legal equivalent of a handwritten one, then click **Sign**. Freshbos records the signature, the time, their IP address and their browser.

A signer can **Decline** instead, with an optional reason. The agreement is then declined for everyone. With **Signers sign in order** on, a signer can only decline once it's their turn, the same as signing.

## Countersigning

If **I countersign** is on, the agreement shows **Awaiting countersignature** once every signer has signed. An owner or admin opens it and clicks **Countersign**, then types or draws their signature.

## The signed PDF

When everyone has signed (and you have countersigned, if needed), the agreement is **Completed**:

- The signed PDF is made: the agreement, every signature, and an **Audit trail** page. The audit trail lists when it was created, sent, opened, signed, reminded and countersigned, with IP addresses and browsers, and the SHA-256 of the signed text. Times are in UTC.
- The PDF is stored in your R2 bucket with its own SHA-256. It's checked whenever it's downloaded. A stored file that changed is refused.
- Every signer is emailed the signed PDF.
- You download it with **Download signed PDF**. Signers download it from their link.

## Notifications and webhooks

Owners get an email and a push notification when a signer signs (while others still have to), when a signer declines (with their reason), when the agreement is waiting for your countersignature, and when it's completed (except to the owner who completed it by countersigning). Each links to the agreement. Turn them off in **Settings → Notifications → Agreements**.

[Webhooks](webhooks.md) can subscribe to `agreement.signed`, `agreement.declined` and `agreement.completed`.

## Voiding, expiry and deleting

- **Void** cancels an agreement that's out for signature. Signers who were sent it are told it was cancelled. The reason you give goes in the audit trail.
- An agreement **expires** at midnight at the end of its sign-by date, in your business's timezone (Settings → Business), if it hasn't been signed by then.
- You can delete drafts and agreements that were voided, declined or expired. Signed agreements can't be deleted.

## Permissions

| Role                             | Agreements                                                                                        |
| -------------------------------- | ------------------------------------------------------------------------------------------------- |
| Owner, Admin                     | Everything, including countersigning                                                              |
| Manager                          | Create, send, remind and void; not delete (no Delete records) or countersign                      |
| Accountant, Employee, Contractor | No access (they don't have the Estimates module), including agreement emails in the email history |

A custom role needs the Estimates module to see agreements, and **Create invoices** to create and send them. Deleting needs **Delete records**. A member who sees only some clients sees only those clients' agreements.

## Audit log and AI assistants

Every step is recorded in **Reports → Audit Log** (`agreements.sent`, `agreements.signed`, `agreements.completed` and so on).

AI assistants connected over [MCP](mcp.md) can read agreements: `list_agreements`, `get_agreement` (signers, status, fingerprint, audit trail) and `list_agreement_templates`.

## API

| Method and path                               | What it does                                                                                                                        |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/agreements`                         | List (`?status=`, `?clientSourceId=`, `?estimateSourceId=`, `?invoiceSourceId=`, `?recurringProfileSourceId=`, `?projectSourceId=`) |
| `POST /api/agreements`                        | Create a draft (optionally `templateSourceId`)                                                                                      |
| `GET`, `PUT`, `DELETE /api/agreements/:id`    | Read, change a draft, delete                                                                                                        |
| `POST /api/agreements/:id/send`               | Send for signature                                                                                                                  |
| `POST /api/agreements/:id/remind`             | Remind the signers whose turn it is                                                                                                 |
| `POST /api/agreements/:id/void`               | Void (`{ reason }`)                                                                                                                 |
| `POST /api/agreements/:id/countersign`        | Countersign (`{ signature, consent: true }`)                                                                                        |
| `POST /api/agreements/:id/duplicate`          | Copy into a new draft                                                                                                               |
| `GET /api/agreements/:id/pdf`                 | The signed PDF, or the PDF so far                                                                                                   |
| `GET`, `POST /api/agreements/templates`       | List and create templates                                                                                                           |
| `PUT`, `DELETE /api/agreements/templates/:id` | Change and delete a template                                                                                                        |

A signature is `{ "type": "typed", "text": "Full Name" }` or `{ "type": "drawn", "text": "Full Name", "image": "data:image/png;base64,…" }`.
