# Contributing to Freshbos

Thanks for helping. Bug reports, fixes and features are all welcome.

## Getting started

```sh
pnpm install
pnpm run dev       # cf dev: app + API + Durable Object in workerd on :5173
```

You need Node.js 22.23+, 24.22+ or 26.12+ (what the `cf` CLI supports; see
`.nvmrc`). Use pnpm: the repository has only a `pnpm-lock.yaml`, and
`packageManager` in `package.json` pins the pnpm version. Your global pnpm must be 11.28.4 or newer to start the pinned
version; older ones (10.x) fail with `ENOEXEC`. Run `pnpm self-update`, or as
a one-off `sh ~/Library/pnpm/.tools/pnpm/12.29.0/bin/pnpm install`. The toolchain is
[Vite+](https://viteplus.dev): the scripts run its `vp` CLI from
`node_modules`, so installing `vp` globally is optional. Cloudflare tooling is
the `cf` CLI (`pnpm exec cf`) with `cloudflare.config.ts`; there is no Wrangler
config.

Code is formatted with `pnpm run fmt` (oxfmt) and checked with `pnpm run check`
(format, lint and types). `pnpm install` generates the Worker types and sets up
a pre-commit hook that runs `vp check --fix` on staged files. To skip it,
commit with `--no-verify` or set `VP_GIT_HOOKS=0`. The hook is set through
`core.hooksPath`, so hooks in `.git/hooks` no longer run.

GitHub's blame view skips the commit that formatted the codebase
(`.git-blame-ignore-revs`). To skip it locally too, run
`git config blame.ignoreRevsFile .git-blame-ignore-revs`.

Freshbos runs only on Cloudflare Workers. Code under `src/server`,
`src/routes` and `src/db` (except tests and `src/db/node-sqlite.ts`) must work
in the Workers runtime: no `fs`, `net`, `process.env` or native modules.
Configuration comes from the Worker env (`src/server/runtime/env.ts`). The
Node-only command-line tools live in `src/scripts` and read `.env` through
`src/scripts/lib/config.ts`.

New API endpoints are TanStack Start server routes that call an op in the
database Durable Object. Follow [docs/api-architecture.md](docs/api-architecture.md).

Schema changes go in `src/db/migrations.ts` (a new versioned migration), plus
`src/db/schema-sql.ts` and `src/db/schema.ts`; `migrations.test.ts` checks that
they stay in sync. The Durable Object applies migrations on first use.

## Demo data and smoke test

To try the app with data in it, fill an empty install with fictional demo
data (a business, clients, a year of invoices, payments, estimates, expenses, a
project with time entries and a team invite). It uses the public API only and
refuses to run on an install that is already set up:

```sh
FRESHBOS_PERSIST_DIR=/tmp/fb-demo pnpm run dev   # a throwaway, empty database
pnpm run seed:demo http://localhost:5173         # prints the demo login
```

Set `SEED_DEMO_PASSWORD` to choose the demo password, and `SETUP_TOKEN` if the
install asks for one. The README screenshots are taken from that data.

`pnpm run smoke http://localhost:5173` runs an end-to-end smoke test against
a running instance with an empty database (`FRESHBOS_PERSIST_DIR=/tmp/fb pnpm
run dev` gives you a throwaway one). CI (`.github/workflows/ci.yml`) runs
`pnpm run check` (Worker types, then `vp check`), tests, the build,
`cf deploy --dry-run --prebuilt` and the smoke test against both `cf dev` and
`vp preview`, and in a separate job the end-to-end browser tests (below).

Worker types are generated from `cloudflare.config.ts` into
`.cloudflare/types/` (git-ignored). `pnpm run check` and `pnpm run dev`
regenerate them; after changing bindings you can also run
`pnpm run cf-typegen`.

## Tests

Tests use [Vitest](https://vitest.dev) through `vp test` and live next to the
code as `*.test.ts` (configured in `vite.config.ts`). `pnpm test` must pass on
a fresh clone: a test may not need a running server, network access, a
FreshBooks account or your local database. Create what a test needs in an
in-memory SQLite database, with neutral fixtures (`owner@example.com`,
generated IDs).

`src/shared/no-personal-data.test.ts` scans every tracked file and fails on
real people's or businesses' names, FreshBooks account IDs, and email
addresses outside `example.com` / `example.org`. Its denylist is stored as
hashes; the file explains how to add a term.

## End-to-end browser tests

`e2e/` holds [Playwright](https://playwright.dev) tests that drive the real app in Chromium: first-run
setup and sign-in, clients, invoices (discounts and compound tax), sending, the client portal and
e-signatures, payments, refunds and credits, expenses with receipts, bills, time to invoice,
recurring templates, reports against hand-computed numbers, roles, the lock date, edit conflicts
and a 390px mobile pass. CI runs them on every pull request in their own job.

```sh
pnpm exec playwright install chromium   # once: the browser Playwright drives
pnpm run e2e                            # builds, starts a throwaway server, runs everything
pnpm run e2e e2e/invoices.spec.ts       # one file
pnpm run e2e -g "lock date"             # tests whose title matches
pnpm run e2e --ui                       # Playwright's UI mode, to watch and debug
```

The run builds the app and serves it with `vp preview` (workerd, the Durable Object and local R2)
on port 4391 with an empty database in a temporary folder, removed afterwards. Stop any other
`vp preview` of this checkout first: Vite allows one per project. `E2E_PORT` picks another port,
`E2E_WORKERS` the number of parallel browsers (2 locally, 4 in CI), and `E2E_BASE_URL` points the
suite at a server you started yourself (it must start with an empty database, as `pnpm run smoke`
needs).

How the suite is laid out:

- `e2e/global.setup.ts` runs first-run setup through the UI and saves the owner's session. Every
  other spec reuses it, makes its own uniquely named records (through the public API, like
  `scripts/seed-demo.mjs`, or through the UI when the UI is what it tests) and runs in parallel.
- Reports are business-wide, so `accounting.spec.ts` posts in its own past year (2019 and earlier)
  and runs serially with the lock date test, which locks 2020.
- Email goes through the local Cloudflare Email Service simulation, which saves each message under
  `.cloudflare/tmp/email` instead of sending it. PayPal and Plaid aren't configured, so nothing
  reaches them.
- Stripe is a fake: `scripts/mock-stripe.mjs`, started on the next port (4392, or `E2E_STRIPE_PORT`).
  The test build points the Worker at it with `STRIPE_API_BASE_URL` (which only a development Worker
  honours, so that build runs with `ENVIRONMENT=development`) and test keys. Its hosted Checkout page
  pays and sends the signed webhook; `GET /__mock/state` shows what it holds. `stripe.spec.ts` covers
  paying online and refunding through Stripe, `stripe-autopay.spec.ts` AutoPay, saved cards, Charge
  Card, dashboard refunds and a missed webhook, `stripe-retry.spec.ts` Retry payment after a decline,
  AutoPay's automatic retry 24 hours later, and Charge Card's card field (a stand-in for Stripe.js; helpers in `e2e/stripe-helpers.ts`). With `E2E_BASE_URL`, set `E2E_MOCK_STRIPE_URL` to the
  mock your server uses, or those specs are skipped.
- Background work that is hours away: `POST /api/system/run-alarm` (owner, development Worker only;
  a production Worker answers 404) makes the scheduled AutoPay retries due now
  (`?invoiceSourceId=` for one invoice's) and runs the Durable Object alarm now.
- On failure, the HTML report (`playwright-report/`) and the traces and screenshots
  (`test-results/`) say what happened: `pnpm exec playwright show-report` opens them. CI uploads
  both as the `playwright-report` artifact.

Prefer roles and labels (`getByRole`, `getByLabel`) over CSS selectors, and keep new data
fictional (`Acme Inc.`, `@example.com`).

## Worker size budget

CI runs `pnpm run size` after the build. It runs `cf deploy --dry-run --prebuilt`,
prints the Worker upload size, and fails when it is over budget:

| Measure                                    | Budget  |
| ------------------------------------------ | ------- |
| Compressed (`gzip:` in the dry-run output) | 2.5 MiB |
| Uncompressed (`Total Upload:`)             | 10 MiB  |

Cloudflare's hard limit is 64 MiB uncompressed on every plan (the 3 MB
compressed Free-plan limit was removed in September 2026, see
[Workers limits](https://developers.cloudflare.com/workers/platform/limits/#worker-size)),
but every byte is parsed when the Worker starts, which has a 1 second limit. The
budget keeps plenty of room under both.

If a change goes over budget, find what grew before raising the budget. The
server build is minified with source maps (`vite.config.ts`), so read the maps
in `.cloudflare/output/v1/workers/default/bundle` to see which packages take the
space. Prefer a smaller library, a narrower entry point (for example
`better-auth/minimal`) or a plain `fetch` call over adding a large SDK. A
dynamic `import()` keeps a library off the startup path but still counts toward
the upload.

## Performance at scale

Freshbos has to stay fast for a busy business after several years, or a big
FreshBooks import: hundreds of clients and tens of thousands of invoices,
payments, expenses and time entries in one Durable Object. Cloudflare's
[Durable Object limits](https://developers.cloudflare.com/durable-objects/platform/limits/)
that matter here:

| Limit                              | Value                                          |
| ---------------------------------- | ---------------------------------------------- |
| CPU per request or alarm           | 30 s (default)                                 |
| Memory per isolate                 | 128 MB                                         |
| One RPC call's arguments or result | 32 MiB                                         |
| Bound parameters per SQL statement | 100 (`src/db/sql-lists.ts`, enforced in tests) |

Rules that keep it fast:

- Look rows up through an index. A `WHERE` on a new column needs an index (a
  new migration; `src/db/migrations.test.ts` checks the query plans).
- Read only the columns you use. `db.select()` parses every JSON column
  (`raw_json` is most of a row), which costs seconds over tens of thousands of rows.
- Page lists in SQL (`listPageFromSql` in `src/server/repositories/resources.ts`).
  A list without a `limit` is streamed a page at a time (`callDbList` in
  `src/server/rpc.ts`), never returned from one call.
- Reports and the dashboard build the ledger once per request
  (`src/server/repositories/request-cache.ts`), as a scoped view that never
  holds every line; summed views are kept between requests until the books change.
- Alarm steps handle a batch and ask for the next alarm a second later
  (`REMINDER_INVOICES_PER_RUN`, `RECURRING_PROFILES_PER_RUN`).

To measure, fill a throwaway database with fictional data and time the API on
local workerd:

```sh
pnpm run seed:scale                  # .scale-db: 500 clients, 20k invoices, ~37k payments,
                                     # 30k expenses, 50k time entries, 10k bank transactions,
                                     # 2k bills, 2k estimates, ~50k audit events (about a minute)
pnpm run bench:scale                 # starts cf dev on it and times every list, report and export
pnpm run bench:scale -- --only report --runs 3
```

`--scale 0.1` seeds a tenth of that. The benchmark exits non-zero when a median
is over its budget:

| Request                                                                     | Budget (median) |
| --------------------------------------------------------------------------- | --------------- |
| A list page (`?limit=50`), a record, a search                               | 500 ms          |
| A list page with its filters, cards and totals (`/api/invoices/list`)       | 1.5 s           |
| A report (1 or 5 years, cash or accrual), the dashboard, a PDF, a statement | 3 s             |
| A whole list (no `limit`), streamed                                         | 8 s             |
| The backup download (the whole database as SQL)                             | 60 s            |

Memory: `pnpm run bench:memory` runs every report and the dashboard on a copy of
that database, each in its own Node process with its heap capped at 128 MB (the
Durable Object's limit). One that needs more crashes and fails the run, as does
one that still holds more than 64 MB when it finishes. Reports stay bounded
because each reads a scoped ledger (`LedgerScope` in
`src/server/repositories/ledger.ts`): only the lines it reads, with lines it
only totals summed as they are posted.

Run it before and after a change to a list, a report, the dashboard or an alarm
step, and put both timings in the pull request. `src/server/ops/large-books.test.ts`
covers the paging and streaming in CI.

## Before opening a pull request

- `pnpm run check`, `pnpm test` and `pnpm run build` all pass, and
  `pnpm run smoke` passes against `pnpm run dev` with an empty database. For changes to a flow
  the end-to-end tests cover, run the matching `pnpm run e2e e2e/<file>.spec.ts` too.
- Each pull request makes one logical change. Mention the issue it fixes
  (`Fixes #123`).
- New pages and features must work on an empty database, with no FreshBooks
  import and no optional services configured.
- Never hardcode a locale, currency, timezone or tax rate. Read them from the
  business profile.
- Never commit real data: no customer names, emails, addresses, tax numbers or
  amounts in code, fixtures or screenshots. Use neutral placeholders such as
  `Acme Inc.` and `jane@example.com`.
- For screenshots, start from an empty install and run `pnpm run seed:demo`
  (see the README's Development section): it fills the app with fictional data.
- A feature that needs an external service (email, Stripe, Plaid) must say
  clearly when that service is not configured. It must never fake success.

## Reporting security issues

Do not open a public issue for vulnerabilities. Use GitHub's "Report a
vulnerability" (private security advisory) on the repository instead.
