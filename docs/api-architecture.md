# API architecture

Freshbos is one Cloudflare Worker built with TanStack Start. The web app and
the API are both Start routes. The books live in one SQLite-backed Durable
Object. Sign-in identity lives in a second one, the directory.

```
browser ──HTTP──▶ Worker (src/server.ts, TanStack Start)
                   ├─ UI routes      src/routes/app/*.tsx   → HTML shell, React renders in the browser
                   └─ API routes     src/routes/api/**/*.ts → server handlers
                                         │  callDb(request, "domain.op", input)
                                         ▼  one Workers RPC call
                     FreshbosDatabaseDO.call(op, input, meta)   src/server/runtime/database-do.ts
                         executeOp(): session → access/RBAC → zod input → op.run(ctx, input)
                         ops registry: src/server/ops/index.ts
                         repositories/services (synchronous SQLite via src/db/d1-adapter.ts)
                                         │  who is this? (only when a credential was sent)
                                         ▼  Workers RPC
                     FreshbosDirectoryDO.invoke(method, args)   src/server/directory/directory-do.ts
                         users, passwords, two-factor, sessions, personal access tokens,
                         OAuth (connected apps), businesses and memberships
```

The directory answers who a request is and whether they belong to the business.
The business decides what its member may do: role, module permissions and
own-records scoping. A request runs only when both agree. The business object
drives every exchange through `services.identity`
(`src/server/directory/identity.ts`), and the Worker never calls the directory
itself. Better Auth (`/api/auth/*`, two-factor, the OAuth provider for MCP) runs
in the directory. The business records the audit events it returns.

Each business has its own database object. Business #1 lives in `primary`, and
another business lives in `business:<id>`. `src/server/business-routing.ts`
picks the object from the request:

- **Public links:** the token's prefix (`<business id>.<random>`).
- **Checkout links and the client portal:** `?business=`.
- **Staff requests:** the `X-Freshbos-Business` header, then `?business=`, then
  the `freshbos_business` cookie.
- **Nothing named:** business #1. Every link made before there were several
  businesses still works.

An unknown id answers 404. The exception is the `freshbos_business` cookie, which only
remembers the business opened last: if that business is gone, or the person no longer belongs to
it, the cookie is ignored and cleared, and the request goes to business #1. Signing in, the
session check and signing out always answer, whatever business a tab names. Business #1 can be
named by its own id too; `GET /api/businesses` gives it as `businessId`. The object checks the id again. Someone signed in who
isn't a member of that business gets 403. Another business's R2 objects live
under `b/<business id>/` (`businessBucketKey` in `src/server/file-storage.ts`).

Someone who already has a login is invited without a second one: the invitation
waits in their business menu. Accepting it needs a confirmed sign-in email. If
theirs isn't confirmed yet, Accept emails them a link, sent with the inviting
business's email settings, and they accept again after opening it. A business
with no email set up can't send that link, so the check stays and both sides are
told: the owner sees "needs email set up" with a link to Settings → Email when
inviting, and the person's Accept says the install can't send email yet and to
ask the owner to set it up (`email_not_configured`). Someone whose email is
already confirmed (from a password reset email, or confirmed before) can accept
without email.

On its first start, a business copies the sign-in data that older versions kept
in its own database to the directory, keeping every id, so nobody is signed out
and connected apps keep working. Its own identity tables are then left as they
were, for a rollback. A backup download writes the directory's current data
into them first, so backup files stay complete.

Why this shape:

- The repositories and services are synchronous (better-sqlite3 style). They
  can only run where the database is: inside the Durable Object. Route
  handlers never touch the database directly.
- One request = one RPC. The session check, the permission check and the
  operation all happen inside that call, so there are no extra round trips and
  no window between "checked" and "done".
- Ops are plain functions `(ctx, input) => result`. They know nothing about
  HTTP, so they are easy to test against an in-memory SQLite database (see
  `src/server/ops/execute.test.ts`).

## Files

| Path                                    | What it is                                                                                                              |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `src/server.ts`                         | Worker entry (`entrypoint` in `cloudflare.config.ts`). Start's request handler, plus the exported Durable Object class. |
| `src/routes/route-config.ts`            | The route list. UI routes are listed explicitly; `src/routes/api` is mounted at `/api` as file routes.                  |
| `src/routes/__root.tsx`                 | HTML shell (rendered on the server) and the app root (`ssr: false`: pages render in the browser).                       |
| `src/routes/app/*.tsx`                  | Thin UI route files that render pages from `src/client/pages`.                                                          |
| `src/routes/api/**`                     | API server routes.                                                                                                      |
| `src/server/rpc.ts`                     | `apiHandlers`, `callDb`, `callOp`, `readJson`, `ApiError`, response helpers.                                            |
| `src/server/ops/`                       | The ops: `types.ts` (definitions), `index.ts` (registry), `execute.ts` (runner), one module per domain.                 |
| `src/server/runtime/database-do.ts`     | `FreshbosDatabaseDO`: opens SQLite, runs migrations, exposes `call()`.                                                  |
| `src/server/runtime/env.ts`             | Worker vars/secrets, validated with zod on first use.                                                                   |
| `src/server/storage/r2-file-storage.ts` | File storage on the `FILES` R2 bucket.                                                                                  |

## Adding an endpoint

Example: `GET /api/taxes/:id`.

### 1. Write the op

Put it in the module for its domain under `src/server/ops/` (create one if
needed). Business logic belongs in repositories/services; the op only adapts
input and output.

```ts
// src/server/ops/taxes.ts
import { z } from "zod";
import { getResource } from "../repositories/resources";
import { defineOp, OpError } from "./types";

export const GetTaxInput = z.object({ id: z.string().min(1).max(100) });

export const getTax = defineOp({
  access: "session", // "public" | "session" | "admin"
  input: GetTaxInput, // validated again inside the DO
  run: ({ db }, { id }) => {
    const tax = getResource(db, "taxes", id);
    if (!tax) throw new OpError(404, "Tax not found");
    return { data: tax };
  },
});
```

`ctx` gives you `db` (Drizzle), `sqlite`, `storage` (R2), `env` (config),
`services.recordEvent`, `session` (the signed-in member or null), `request`
(method, URL, IP, user agent), and response helpers: `setStatus(201)`,
`appendHeader`, `startSession(member)`, `setSessionCookie`,
`clearSessionCookie`.

Access:

- `public`: anyone. `ctx.session` is still filled in when there is a valid session.
- `session`: needs a signed-in, active member, and runs the same RBAC check as
  the rest of the API (`checkApiEndpointPermission` with the real HTTP method
  and path). Do extra checks (e.g. "owner or admin only") inside `run`.
- `admin`: needs `Authorization: Bearer <ADMIN_SEED_TOKEN>`; 404 when no
  token is configured.

Errors: throw `OpError(status, message, details?)`. A `ZodError` becomes 400.
Errors with a numeric `status` (such as `EmailNotConfiguredError`, 503) keep
it. Anything else is a 500, with the message hidden in production. Errors
never cross the RPC boundary as exceptions; `executeOp` turns them into
`{ ok: false, status, error }`.

### 2. Register it

```ts
// src/server/ops/index.ts
import * as taxes from "./taxes";

export const ops = {
  // ...
  "taxes.get": taxes.getTax,
};
```

### 3. Add the route file

The file path is the URL (`$id` is a path param, `$` alone is a splat).

```ts
// src/routes/api/taxes/$id.ts
import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../server/rpc";

export const Route = createFileRoute("/api/taxes/$id")({
  server: {
    handlers: apiHandlers({
      GET: ({ request, params }) => callDb(request, "taxes.get", { id: params.id }),
    }),
  },
});
```

For a JSON body, validate in the route with the op's schema so bad input is
rejected before the RPC: `callDb(request, "x.create", await readJson(request, CreateXInput))`.
`readJson` enforces a 1 MB limit (pass a larger limit for uploads).

`apiHandlers` adds what every API route needs: `X-Content-Type-Options:
nosniff`, `Referrer-Policy`, `Cache-Control: no-store` (unless you set one),
the CSRF origin check for cookie-authenticated `POST`/`PUT`/`PATCH`/`DELETE`,
CORS for `ALLOWED_ORIGINS` (including preflight), a JSON 405 for unhandled
methods, and a JSON error for anything thrown (`throw new ApiError(400, "...")`).

`pnpm run dev` regenerates `src/routeTree.gen.ts` when you add a route file.
Commit the regenerated file.

### 4. Test it

Add a case to an `*.test.ts` next to the op using an in-memory database (see
`src/server/ops/execute.test.ts`), and, for user-facing flows, a check in
`scripts/smoke.mjs`.

## Responses that aren't JSON

Use `callOp(request, op, input)` to get the raw `OpResult` and build the
`Response` yourself (PDFs, files, redirects). Binary data can be returned from
an op as a `Uint8Array`; Workers RPC transfers it. For files in R2 that don't
need the database (e.g. `/api/admin/seed-r2/$`), use `env.FILES` from
`cloudflare:workers` in the route handler, and serve stored files with
`fileResponseHeaders()` from `src/server/file-storage.ts`.

One RPC argument or result is capped at 32 MiB. Anything that can grow past
that must not come back from one op call:

- Long lists: stream them with `callDbList` (pages of `LIST_PAGE_ROWS`). An op
  that drops rows after paging (permissions) answers `nextOffset`.
- ZIP downloads: the op returns only the list of entries; the route reads each
  file from `env.FILES` (or makes one small op call per file or PDF) and
  streams the archive with `zipDownloadResponse()` from
  `src/server/zip-download.ts` (Export Expense Receipts, the portal's bulk
  download).
- Big files (project files go up to 50 MB): the route streams them. Uploads
  send the raw file as the body; the route reads the first bytes, asks a
  `…UploadStart` op for a storage key (access, size, type), streams the body
  into `env.FILES` with its declared length, then calls `…UploadFinish`, which
  checks the stored size and records the file. Downloads ask a `…locate` op
  (access check, storage key) and stream the object from `env.FILES`, falling
  back to the bytes op for files kept in the database. See
  `src/server/project-file-upload.ts`.

## Cross-cutting rules and where they live

| Rule                                                                                                                                     | Where                                                                              |
| ---------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Security headers (`nosniff`, `Referrer-Policy: same-origin`, `Cache-Control: no-store` by default)                                       | `apiHandlers` in `src/server/rpc.ts`                                               |
| CSRF origin check on cookie-authenticated mutations; CORS for `ALLOWED_ORIGINS`                                                          | `apiHandlers`                                                                      |
| Body limits: 1 MB JSON, larger for uploads, bank imports and admin seeding                                                               | `readJson` / `readBodyBytes` in the route (`JSON_BODY_LIMIT`, `UPLOAD_BODY_LIMIT`) |
| Session lookup, sliding expiry (the cookie is re-sent when the session is refreshed), RBAC                                               | `executeOp` in `src/server/ops/execute.ts`                                         |
| Unknown `/api/*` paths: 401 without a session, JSON 404 with one                                                                         | `src/routes/api/$.ts` (op `system.notFound`)                                       |
| Housekeeping: expired sessions/tokens and old `app_events` are pruned when the Durable Object starts and again every 500 recorded events | `prepareDatabase` / `createServices` in `src/server/app-context.ts`                |

Better Auth's endpoints (`/api/auth/two-factor/*`, the OAuth consent) also check the `Origin` header of a cookie-authenticated `POST`: a script calling them must send `Origin: <your Freshbos address>`, as a browser does, or it gets a 403 that says so. Scripts and integrations should use a personal access token (`Authorization: Bearer fbos_…`, Settings → AI Assistants) with the REST API instead; push notification endpoints are for signed-in browsers only.

Changes made with a personal access token or over MCP are marked in Reports → Audit Log (`Jane Doe (via API token "…")`, `(via MCP: <app>)`): `executeOp` adds `via` to the events an op records.

No per-business state in module variables. Cloudflare can run several Durable Objects in one isolate, and they share its module globals. Anything that belongs to one database (its storage, a cached report, a setup code, a charge in flight) is kept with the database handle through `perDatabase()` (`src/server/runtime/per-database.ts`), or passed in. `src/server/module-state.test.ts` fails on new module-level mutable state that isn't on its allowlist, and `src/server/shared-isolate.test.ts` runs two businesses side by side.

## Testing routes in Node

`createTestApp()` (`src/server/test-utils.ts`) gives a test its own in-memory
SQLite database and a `request(method, path, body?)` helper that keeps the
session cookie between calls. Requests go through the real route files:
`src/server/start-test-harness.ts` matches the path against `src/routes/api/**`
(static segments, then `$param`, then the `$` splat, like the router), runs the
route's `apiHandlers` handler, and mocks `cloudflare:workers` so that
`callDb` runs `executeOp` in-process, with a structured clone on each side to
match Workers RPC, and the 32 MiB RPC size limit enforced (tests can lower it
with `backend.rpcLimitBytes`). Use it for anything that depends on the HTTP layer (CSRF,
status codes, headers, cookies); test pure op logic with `executeOp` directly
(`src/server/ops/execute.test.ts`).

## Recovering a locked-out owner

When nobody can sign in and email is not configured, set a password with the
admin token. The Worker must have the `ADMIN_SEED_TOKEN` secret (16+
characters; `/api/admin/*` answers 404 without it).

```sh
ADMIN_SEED_TOKEN=... pnpm run auth:set-password --email owner@example.com --url https://books.example.com
```

The script (`src/scripts/set-password.ts`) prompts for the new password (or
reads `FRESHBOS_NEW_PASSWORD`) and calls `POST /api/admin/set-password` with
`Authorization: Bearer <ADMIN_SEED_TOKEN>` and `{ identifier, password }`. The
op signs the user out everywhere and activates an invited member. `--url`
defaults to `APP_URL`, then `http://localhost:5173`.
