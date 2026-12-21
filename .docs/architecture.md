# Clientbridge — Architecture

The canonical description of **how the system is built**: stack, structure, the data model, sync, and
authorization. For _how we build it_ (the gate, testing, conventions) see [engineering.md](engineering.md);
for _what's left_ see the launch stories and the after-launch list in
[launch-readiness.md](launch-readiness.md).

Clientbridge is a **local-first, all-in-one business OS** for solo and small service providers —
bookings, clients, catalog, invoicing, payments, messaging, forms, reviews, staff payout-splits — with
Canadian tax built in. All user-facing copy is centralized in one place. The customer-facing layer
(booking, pay, forms, contracts) is branded **Connect**.

---

## Stack

| Layer        | Choice                                                                                                                                        |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Backend      | **Python 3.14** · uv · **FastAPI** · async **SQLAlchemy** · **Alembic**                                                                       |
| Database     | **PostgreSQL 16** (logical WAL for sync)                                                                                                      |
| Jobs         | **arq** on Redis                                                                                                                              |
| Web          | **React + Vite + Tailwind** (provider/admin app)                                                                                              |
| Mobile       | **React Native (Expo)** (provider/admin app)                                                                                                  |
| Customer     | **React + Vite** (Connect — public, PowerSync-free, embeddable)                                                                               |
| Offline sync | **PowerSync** — on-device SQLite (web WASM on IndexedDB, or OPFS in WebKit when it grants sync access · Expo op-sqlite), WAL server-push, per-business Sync Streams; writes through FastAPI |
| Payments     | **Stripe Connect** (Accounts v2 merchants, direct charges) + PAD/EFT                                                                          |
| Repo         | **Polyglot monorepo** — backend (uv) + frontend (pnpm + turbo), one root Makefile                                                             |

The toolchain pins Python **3.14** (via `.python-version`) while ruff targets 3.12 for
lint-compatibility and pyright checks against 3.14. The `pyproject` floor is `>=3.12`.

---

## The 5 surfaces

**Every capability is exactly one of five surfaces. Choosing the surface is the main design decision per
feature.** The rule: a **server-only invariant** — uniqueness/numbering, capacity/conflict, money,
secrets, cross-tenant — must be a **command**, never unvalidated replica CRUD.

| #   | Surface              | What it is                                                                                                                                  | Auth                                                          | Examples                                          |
| --- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- | ------------------------------------------------- |
| 1   | **Sync-read**        | PowerSync streams each device its authorized rows into local SQLite                                                                         | Sync Streams                                                  | calendar, clients, invoices on-device             |
| 2   | **Offline command**  | Local-only durable intent → typed `/v1` command → authoritative replication                                                                 | Auth session + service role/tenant checks + expected revision | edit working hours                                |
| 3   | **Command / RPC**    | FastAPI `POST/PATCH/DELETE` under `/v1/*`, wrapped in `run_command` (atomic + audited + idempotent) → writes Postgres → flows back via sync | Auth session + role                                           | book a slot, issue an invoice, take a payment     |
| 4   | **Webhook / public** | inbound provider callbacks + unauthenticated public pages                                                                                   | signature / token / slug                                      | Stripe/SMS/email webhooks; book/pay/form/contract |
| 5   | **Job**              | arq background work on Redis                                                                                                                | system                                                        | reminders, reap-unpaid, broadcasts, overdue sweep |

**Decision rule** — where does a new operation go?

- An edit must survive offline use → **offline command (2)** with explicit replay, conflict and recovery semantics.
- Needs a server-only invariant (uniqueness/numbering, capacity/conflict, money, secrets, cross-tenant) → **command (3)**.
- A third party initiates it → **webhook (4)**.
- Time-based or async → **job (5)**.

This is why _"create a booking" is a command (`POST /v1/bookings`), not an offline edit of the replica_: the
capacity/conflict check must be atomic and server-authoritative. The resulting row then syncs back to
every device for free. The same logic makes invoice numbering, payments, and broadcasts commands.

---

## Monorepo layout

Clean Python↔TS boundary, crossed **only** by generated bridges (see _The generated bridges_ below).
Two toolchains (uv + pnpm), one root Makefile.

```
clientbridge/
├── Makefile · docker-compose.yml · .env.example        root orchestration + local infra
├── backend/            ── Python · uv · FastAPI ──
│   ├── migrations/versions/    Alembic (one baseline + linear increments)
│   ├── scripts/                seed_demo · gen_sync_schema · export_openapi
│   ├── tests/                  integration suite + contract/ + e2e/
│   ├── e2e/                    setup actions and checks the browser e2e cases call (leased merchant, namespaces)
│   └── src/clientbridge/
│       ├── main.py             FastAPI app factory (ASGI entry)
│       ├── core/               command · scoping · deps · config · security · db · errors · ids · ratelimit…
│       ├── models/             SQLAlchemy — one file per domain (+ base)
│       ├── schemas/            Pydantic DTOs — one file per concept
│       ├── services/           business logic — one file per concept
│       ├── api/                router.py (mounts /v1) · one router file per concept · public.py · webhooks.py · admin.py (/admin/v1)
│       ├── sync/               auth.py (token/JWKS)
│       ├── integrations/       identity · kratos · stripe · resend · twilio · expo · s3 · google_business · jobs · http
│       └── tasks/              worker.py: the arq cron schedule
├── frontend/           ── TypeScript · pnpm + turbo ──
│   ├── apps/
│   │   ├── web/        React + Vite · provider/admin · :8700
│   │   ├── mobile/     Expo RN · provider/admin · :8707
│   │   ├── connect/    public customer app · PowerSync-free · :8709
│   │   ├── site/       marketing site · static prerender · :8710
│   │   └── admin/      platform admin console at admin.D · :8711
│   └── packages/
│       ├── app-core/   shared view-model hooks + strings + icons + UI prop contracts (ui.ts)
│       ├── ui/         shared components: src/web (DOM, web + Connect) · src/mobile (React Native)
│       ├── sync/       PowerSync AppSchema + backend connector
│       ├── api-client/ generated OpenAPI types + session (cookie/token) + auth flow client (Kratos)
│       ├── tokens/     Pewter design system → Tailwind theme + RN theme
│       └── config/     shared eslint/prettier, the copy lint rules and the e2e helpers (axe, focus, hover, en-XA)
├── infra/powersync/    powersync.yaml (local) · powersync.deployed.yaml (staging, production) · sync-rules.yaml (read authz)
├── infra/auth/         the auth service (Kratos): kratos.yml · identity schema · Google mapper · courier and password-hook bodies
├── infra/pulumi/       the Pulumi program for staging and production: cloud/ · kubernetes/ · providers
└── .docs/              architecture · engineering · launch-readiness · demo · operations · payments, plus reviews/ · explorations/ · executions/ · company/
```

---

## Backend — layer-first, one file per concept

Flow: **`api` (thin router, never queries) → `schemas` (DTOs) → `services` (logic, owns the transaction) →
`models`.** `models/` is grouped by domain, because tables cluster that way (twelve domains: `business · clients ·
catalog · scheduling · billing · payments · ledger · messaging · documents · reviews · platform ·
returning`). Every other
layer holds one file per concept, with the same plain plural name in each layer and no suffix:
`api/bookings.py` → `schemas/bookings.py` → `services/bookings.py`, including its job bodies (`run_reminders`). A
concept with no API or DTOs simply has no file in that layer (`services/lines.py`). Closely related
concepts share one umbrella file: `entitlements` holds packages, subscriptions and gift cards (prepaid
things sold through their own checkout and held as a liability), and `bookings` holds working hours,
open slots and recurring series. Their tables stay separate.

### The request flow

```
HTTP → api/…  → schemas/ (DTO)  → services/ (logic + txn)  → core/scoping · command  → models/  → Postgres  → WAL  → PowerSync  → device
```

Routers are thin: they resolve dependencies, construct a `Service(db, principal, …)`, call one method with
the validated DTO (threading the `Idempotency-Key` header for mutations), and return a response schema.
**All querying and the transaction live in the service.** A raised `AppError` renders as `{error, message}`
with the subclass's HTTP status, and a request that fails validation as `invalid_request` with a 422. The
`error` code is the contract: it is stable, and clients map it (with the status) to a catalog message. The
`message` is English text for logs and developers and is never rendered.

### The cross-cutting core (`core/`)

| File            | Responsibility                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `command.py`    | **The command wrapper.** `run_command(db, principal, *, action, run, response_model, idempotency_key)` — replays a stored response for a repeated key, stages `Command.record(...)` audit rows, then commits mutation + audit + idempotency key as **one atomic unit** (rollback on any error). Money/uniqueness/cross-tenant mutations go through it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `scoping.py`    | **The one place the tenant filter lives.** `scoped(Model, business_id, soft_delete=…)` + `scoped_update`/`scoped_delete`. Services **never** hand-write a `business_id` filter.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `deps.py`       | DI hub — DB session, adapter aliases (`EmailDep`, `GatewayDep`, `IdentityDep`…), the auth chain (`current_identity` asks the auth service who the session is, `current_user` links the local user, `current_principal` re-derives business/role from the DB every request, honoring `X-Business-Id`), and role gates (`assert_role`, `is_manager`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `config.py`     | Pydantic-settings and the origin lists: `app_origins()` (only `WEB_BASE_URL`; credentialed CORS and the cookie Origin check) and `CORS_ALLOW_ORIGINS` (Connect's `book.`, `pay.` and `shop.` hosts, without credentials, through `core/cors.py`), with `allowed_origin_regex()` adding every business page from `BUSINESS_PAGE_URL`. `ENV` is `dev`, `staging` or `prod`; `BASE_DOMAIN` (`clientbridge.ca`, `staging.clientbridge.ca`) derives every public URL that is not set: the API at `api.` with the auth service under `/auth`, the web app at `app.`, business pages at `<slug>.`, booking at `book.`, the shop at `shop.`, Pay at `pay.`. **Fails closed outside dev:** the API, worker and migrate step refuse to boot when a required setting or secret is missing or disagrees with `BASE_DOMAIN`; the list is in [operations](operations.md#plain-settings). |
| `deployment.py` | What a deployed environment derives from `BASE_DOMAIN`, with no imports beyond the standard library so the Pulumi program reuses it: `public_urls` (the API settings), `auth_env` (the auth service's environment over `kratos.yml`), `powersync_env` (PowerSync's for `powersync.deployed.yaml`), the session cookie name and the secret variable names each service needs.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `security.py`   | SHA-256 opaque-token hashing (invites) · the PowerSync token (HS256 or RS256 + a JWKS endpoint for prod).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `ids.py`        | Prefixed-ULID PKs (`bz_…`, `bk_…`), time-sortable.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `errors.py`     | `AppError` taxonomy → HTTP status (`NotFound` 404, `Conflict` 409, `CardDeclined` 402, `TooManyRequests` 429…).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `ratelimit.py`  | Limits for the public groups (the site contact form, pay, form, contract, booking, which the shop and returning-client checks share, and invite preview): 30 requests a minute from one address each, 1000 with `ENV=dev`. The booking page's reads (its services, profile, next openings, days, slots, programs, shop and pickup days, the manage link's view, receipt, photos, days and slots, and a shop order's status) count in a separate `booking-read` group of 120 a minute, because a visitor comparing days and staff reads times on every change; booking, the waitlist, orders, the manage link's changes, payment setup and the returning-client checks stay at 30. Outside `ENV=dev`, `allow_action` counts in Redis with a fixed window per scope and key (`INCR`, then `PEXPIRE` on the first hit), so every API process shares the count, and answers 503 when Redis fails; with `ENV=dev` the in-process `RateLimiter` counts instead. The same function backs `connect_refresh_limiter` (6 reads of the account from Stripe a minute per business, past which a refresh answers with the stored status; `services/payments.py`), the auth email cap (see _Identity_) and the admin email lab's `_send_limit` (5 test sends a minute per operator, `services/admin.py`). The address is the `X-Forwarded-For` entry `TRUSTED_PROXY_HOPS` from the right (2 behind Google's load balancer, 0 locally, where the socket peer is used), so a client cannot pick its own key; the contract signer IP comes from the same function. |
| `logs.py`       | Logging, configured once at startup by the API lifespan and the worker's `on_startup`: INFO and above to stdout, plain text with `ENV=dev` and one JSON object per line otherwise (`time`, `level`, `severity`, `logger`, `message`, `exception` and any `extra` fields). `RequestLog` writes one line per request with the method, the route template (so public tokens stay out of the logs), the status and the duration, in place of uvicorn's access log.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `db.py`         | Async engine + `SessionLocal` + the `Base` model metadata.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `clock.py`      | The one source of the current time: `now()` and `today(zone)` for product logic, `wall()` only for external clocks (the auth service, PowerSync tokens, webhook signatures); tests and the seed freeze it. |
| `mirrors.py`    | `Mirror`, the base for schemas that copy a table, and `mirror_errors()`, which `test_integrity` runs (see _Conventions_). |
| `policies.py`   | `TABLE_POLICIES`: every table's scope (tenant, identity, routing or operational), tenant key and owning domain; `table_policy_errors` fails when a table has no policy or its columns disagree with it. |
| `locale.py`     | The backend's locale entry point: `locale_for(...)`, `message` and `plural` over `en_CA.po`, and Babel's `format_money` and `format_day_and_time` in the business zone (see _Locale and time zones_). |
| `zones.py`      | The supported Canadian zones and their offsets, read from the pinned `tzdata` package; the only module that reads zone data. |
| `cors.py`       | `SplitCors`: credentialed CORS for the staff web app's origin, and CORS without credentials for Connect's hosts and business pages. |
| `phones.py`     | E.164 normalization (`e164`), the reserved 555-0100 to 555-0199 range, and `same_phone` for matching a stored number in SQL. |
| `emails.py`     | Email address normalization and the reserved test domains (`example.com`, `.test`, `.invalid`…). |
| `uploads.py`    | A 256 KiB request body cap on the hours week command (413 `upload_too_large`). |
| `caching.py`    | `NoStoreByDefault`: every response gets `Cache-Control: no-store` unless its route set its own, so a browser can't replay a cached `/v1/me`. |
| `namespaces.py` | An e2e run's namespace, dev only: ids end in it, and a run's worker sees only rows whose business id carries it. |

### Role gates

A gate lives in the service method that does the work, via `assert_role(self.principal, …)`, because the
same services also run from jobs and public flows. Services whose every method is owner/admin (reports)
gate once in their constructor; others gate per method (POS order-create is staff, void is
admin). `is_manager(role)` checks a bare role string where a method branches on the role instead of
refusing, most often to let members act on their own rows and managers on anyone's; eight services use it
(bookings, files, hours, notes, notifications, reviews, staff and visit records). Never a hand-written role
tuple check.

### External services

Every external dependency is an **adapter interface (`typing.Protocol`) + a prod implementation + a `get_*()`
dependency** that tests override with a recording fake — so the boundary is covered without the network.
The adapters live in `integrations/`, one file per provider so they read apart from our own services:
`stripe.py` (Stripe Connect + Terminal), `resend.py` (email, the SMTP transport for Mailpit in dev, and the Svix check on the delivery webhook), `twilio.py` (SMS, and the dev transport that mails texts to Mailpit), `expo.py` (push), `identity.py`
(the auth service's interface: `Identity`, `Credential`, `IdentityProvider`) with `kratos.py` (its Ory Kratos implementation and `get_identity_provider`), `s3.py` (S3; RustFS locally), `google_business.py` (the Google Business Profile API, the KMS secret store and the Redis OAuth handoff store), `llm.py` (the language model interface and each business's spend) with `gemini.py` (Vertex AI), `locks.py` and `turns.py` (the Redis locks for approvals, playbook claims and chat turns) and `jobs.py` (`get_jobs`, which hands the worker a job to start now instead of at the next cron tick). `http.py` holds the one shared `httpx` client per event loop that Resend, Twilio, Expo and Google use.

### Email design

Email is Clientbridge's own mail (sign-in codes, invites, trial notices, alerts to a business's team);
clients are reached by text only. Every email goes out as plain text and as HTML from one layout,
`core/email_layout.py`: a table-based page with inline styles (so Gmail, Outlook and Apple Mail keep it), light
only like the site and the apps, with the logo over the site's contour lines, an eyebrow, a heading,
paragraphs, and an optional code box, button, note and footer. Each email builder in `services/notifications.py`
returns a `Notice` (subject, the plain text and the `EmailView` the HTML shows), and each text to a client is a
plain string, with all copy in `en_CA.po`. The header and contour PNGs are bundled in
`backend/src/clientbridge/email_assets/` and attached inline with Content-ID references by both Resend and
SMTP. Only images used by a message are attached, so the art does not depend on the marketing site.
The waitlist confirmation is the one exception: the marketing site's server sends it, so `make gen-waitlist-email`
writes it to `apps/site/server/waitlist-email.json` with the images the site's build serves at `/email/`.
Previewing and test-sending the sample emails is covered in [engineering](engineering.md#email-delivery-resend).

### Deliveries

Payment settlement, refunds, booking creation, form sends, trial reminders, admin tests and every
outbound client message (one-to-one, class and broadcast) persist notification intent in `deliveries`
before commit; no provider is called inside a command's transaction. After the commit a request sends at
most one of its deliveries itself, the confirmation the person is waiting for, and enqueues the worker's
`send_deliveries` job for the rest, so a staff removal or a series cancel answers without waiting on one
provider call per visit. Webhooks send none inline. A client's online cancel leaves the seat notice it frees, and anything else past its one inline send, for the next scheduled sweep without waking the worker, so a STOP that arrives in between still keeps the seat notice from going. The worker also sweeps due deliveries every minute,
which covers a lost enqueue. It claims work with a lease, sends after commit, and fences completion
against callbacks. Known connection failures retry; uncertain acceptance or an expired in-flight lease
becomes `ambiguous` and is not blindly resent. An outbound message's `status` follows its delivery:
`sent` once accepted, `failed` when refused or unconfirmed, `delivered` from the provider's callback,
and `queued` only while a retry is pending, so the synced inbox shows what happened. The send's own answer
adds `unconfirmed`, so the composer asks staff to check before sending an ambiguous text again. Admin email
history distinguishes provider acceptance from delivery.
A push goes out as one delivery per 100 phones, the most Expo takes at once, so a retry repeats none of
the others. Expo's tickets answer at once and its receipts a quarter of an hour later, which a
`push_receipts` delivery queued by the send asks for, again after a failure or while one is missing, up to
an hour; a phone either reports `DeviceNotRegistered` is dropped from `devices`, unless it registered again
since, and any other refusal is logged. A phone Expo asks to be sent to later (`MessageRateExceeded`) gets
the push again alone, up to three times. A push carries the subject a tap opens
(`pushLink` in app-core) and reaches whoever may see it: a payment's amount goes to managers, a visit to
whoever leads it (a program, any of its days) and the managers but not its helpers, whose bell holds no visit of
theirs, a message or an online order (without its price) to everyone. It goes to
every phone of those people whichever business the app has open, and names its business, so the tap
switches to that one first. A phone
registers when a business opens and, if that failed, whenever the app comes back; signing out, or a
session ended elsewhere, also takes it off the push service, and a new password, saved or recovered anywhere,
drops all of the person's phones from `devices` (the auth service's hook, below); the app that saved it
registers its own phone again.
SMS uses the business's unique `sms_number` for outbound identity and inbound routing; a retired number
cannot be reassigned to another business. Public abuse controls use Redis outside development.

### Jobs (`tasks/`)

`tasks/worker.py` is the schedule only: one-line arq cron wrappers that open a session and call a `run_*`
function in the concept's service, evaluated in UTC. Jobs aren't tenant-scoped: each row resolves its own
business (and through it the time zone and `locale_for(...)` its text renders in), and each is idempotent
via a status or timestamp marker. Every job, its schedule and what a failed run means are listed in
[operations](operations.md#jobs).

`GET /health` is the liveness check and touches nothing, and `GET /ready` (`services/health.py`) answers 503
when the database doesn't answer `SELECT 1`; Redis is left out of readiness. The probes and alerts are in
[operations](operations.md#health-checks-and-alerts).

---

## The data model

**49 tables** across the 13 domains (each has a policy in `core/policies.py` `TABLE_POLICIES`); credentials and sessions live in the auth service's own database. Stripe Connect custodies funds and pays out; a double-entry ledger (`accounts` + `entries`)
records every money movement and is the only place money balances are stored. The SQLAlchemy models in
`backend/src/clientbridge/models/` are the exact-DDL source of truth; the migrations in
`migrations/versions/` start from one baseline (squashed before launch) with increments after it.

### Conventions

- **PKs:** prefixed-ULID strings, minted in-app (`core/ids.new_id`) — sortable, safe to expose, debuggable.
- **Tenancy:** `business_id` (indexed) on every business-scoped row. `businesses` is the top entity
  (business/location **and** billing entity). `users` are global
  logins; `staff` link a user↔business with a `role`.
- **Foreign keys:** each foreign-key column has an index that starts with it, because deleting a parent
  row looks up its children with `WHERE col = $1`, which an index led by `business_id` can't serve.
- **Money:** integer **cents** (`BigInteger`) + `currency char(3) default 'CAD'`. No floats.
- **Enums:** `text` + a named `CHECK` constraint (via `enum_check`) — easy to evolve by drop+recreate.
  Each vocabulary is a `Literal` alias in its model file; the column's `Mapped[...]`, the `CHECK` and the
  API schemas all use that alias, so a value is added in one place.
- **API shapes:** schemas that copy a table subclass `core/mirrors.Mirror` and name the model they mirror.
  `mirror_errors()` (run by `test_integrity`) checks that every field named after a column carries the
  column's type or a narrower one: a subset of its vocabulary, a dropped `None`, a structured model for
  a JSON column, or an optional wrapper for partial input. Fields computed from the ledger under a
  column's name (an invoice's `status`) are listed in `derived`.
- **Timestamps:** `created_at`/`updated_at` (`timestamptz`, default `now()`); status + key lifecycle
  timestamps; `created_by` where used.
- **Soft-delete:** `deleted_at` on **`clients`**, **`subjects`** and **`bookings`** only; everything else hard-deletes or
  status-lapses.
- **No `relationship()`** on any model → the unit-of-work can't FK-order inserts, so services **flush the
  parent before its FK children** (the seed hand-orders inserts for the same reason). One FK cycle
  (`bookings → packages → payments → bookings`) is broken with `use_alter=True`.
- **JSONB** for lightweight config (brand, custom_fields, attributes, audience, answers, changes,
  requirements); **never** for queried business data.
- **Concurrency invariants live in SQL:** GiST exclusion constraints stop double-booking a staff
  member or a room or piece of equipment; partial-unique indexes enforce business rules (one active/paused subscription per client+item,
  one invitation per booking enforced by the service).
- **Lock order for scheduling writes:** the business's hours lock (`lock_hours`), then members' advisory
  locks in id order (`lock_staff`), then every resource the visit may take (`lock_resources`), then booking
  rows in id order (`lock_bookings`) and slots, so concurrent writers never deadlock.

### ID prefixes

Prefixes predate the table renames and are kept so existing ids stay valid; the table each one lands in is
shown after it.
`bz_`businesses `us_`users `st_`staff · `cl_`clients `sj_`subjects `nt_`notes `cns_`consents · `it_`items `pkg_`packages
`sub_`subscriptions `gc_`gift_cards `stk_`inventory · `ses_`slots `bk_`bookings `bka_`addons `av_`hours
`sch_`recurrences `rs_`resources · `inv_`invoices `est_`estimates `ord_`orders `ln_`lines · `pay_`payments
`pm_`payment_methods `psl_`payment_setup_links `acc_`accounts `ent_`entries `jrn_`journal `prun_`pay runs (an id in the pay journals' `meta`, not a table) · `th_`threads `msg_`messages `dlv_`deliveries `bro_`broadcasts
· `frm_`forms `ff_`fields `fr_`responses `vr_`visit_records (rows moved from responses keep `fr_`) `con_`contracts `sig_`signatures · `rrq_`review requests (preserved historical invitation IDs remain unchanged) `gbc_`google_business_connections `gbo_`google_business_operations
· `prp_`proposals `cnv_`conversations · `fl_`files `aud_`audits `wh_`webhooks `dvt_`devices `nrd_`notification_reads `idk_`commands `sur_`sync_receipts · `rtc_`returning_challenges

### Tables by domain

**business (3)** — `businesses` (all Stripe-Connect/KYC mirror fields + Canadian tax fields + `slug` + brand
JSONB + `subject`, what a booking names besides the client: pet, student, property, site or vehicle, NULL when the
business books only the client), `users` (one per auth identity via unique `identity_id`; `email` copied from the auth service, `last_seen_at`), `staff` (user↔business, `role`
owner/admin/staff/contractor, payout config `payee`/`rate_type` with the rate in `rate_bps` (percent) or
`rate_cents` (fixed or hourly), one membership per user per business, pending invites via
`status=invited` + hashed `invite_token`).

**clients (4)** — `clients` _(soft-del)_ (`tags[]`, `status`, `custom_fields`, `stripe_customer_id`), `subjects` _(soft-del)_ (no kind of their own: the business's `subject` says what they are, and
`attributes` JSONB holds that kind's details, validated per kind in `schemas/subjects.py` with unknown keys kept;
after the business changes kind, clients read a subject as the kind its details belong to, so a pet keeps showing as a
pet), `notes` (polymorphic
`parent_type`/`parent_id` over client/subject/booking, plus business and user for the assistant's
memories, `created_by`), `consents` (one row per change to a
client's marketing consent, with its `source` and the `phone` it was recorded for; the newest row holds,
and the newest STOP or START reply from a phone decides whether that number gets texts. A START only lifts the
STOP: it doesn't count as a yes to offers, so the STOP stays the client's newest answer until they agree again. A reply from a
phone no client holds is kept with no `client_id`).
A phone number belongs to one live client per business (`uq_clients_business_phone`, archived clients
included, merged ones not).

**catalog (5)** — `items` (**one table drives the whole catalog** via `kind` service/class/product/package/
subscription/gift — duration, capacity, deposit, recurrence, session_count, `stripe_price_id`, and
`staff_ids` for who offers a service or class, and `resource_ids` for the pool of rooms or equipment it needs one of; see _Visit flow_ for the membership and package perks), `packages`
(client's package: `sessions_total` and status, and `subject_id` when it belongs to one of the client's
subjects, so it covers only that subject's visits, refused with 422 `package_other_subject`; null shares it;
sessions used is the count of its consumption journals), `subscriptions` (recurring: status, period,
`provider_ref`; partial-unique one active/paused per client+item), `gift_cards` (`code` unique per business,
`initial_cents`; the spendable balance is the card's own ledger account, and an active card with nothing
left reads as redeemed), `inventory` (one signed stock movement per row, `reason` sale/refund/restock/correction, keyed
by line and reason; `items.stock_on_hand` is the running total).

**scheduling (6)** — `slots` (the calendar event: capacity-bearing block; appointment = capacity 1, class
= capacity N; seats taken are counted from its live bookings; `recurrence_id`; `resource_id`, the room or equipment it holds), `resources` (rooms and equipment by `name`, unique per business in any case, and `active`; turning one off keeps its visits and offers it for nothing new), `bookings` _(soft-del)_ (client↔slot via `slot_id`; denormalized
`staff_id`; status pending→confirmed→completed/canceled/no_show, or waitlisted on a full class (a seat freed before the session starts goes to the earliest sign-up waiting, and the overnight job closes what is left once the class ends; `waitlisted_at`, when they joined the line, kept once seated or let go); `source`; deposit terms (the deposit's
state is derived from the ledger, and a deposit is due when `deposit_amount_cents > 0`); `reminded_at`;
`departed_at`, set once by `POST /v1/bookings/{id}/depart` ("On my way", which texts the client), and
`checked_in_at`, the client arriving or, for a property, site or vehicle business, the member arriving),
`hours` (per-staff working hours: `basis` recurring weekday or one-off date, `available`; `basis`
exception is time off for one member, or a closure for everyone when `staff_id` is null, with
`starts_at`/`ends_at` and a `reason`, written only through `/v1/time-off`), `recurrences` (recurrence rule with `frequency` day/week/month, the same words
items use, and `monthly_by` date or weekday → expands to slots/bookings; dates can be skipped or shifted
when booking, and `PATCH /v1/recurrences/{id}` moves one, the following or all upcoming visits while
`/cancel` ends the series and refunds paid deposits; a recurrence with no client is a class schedule, see Programs), `addons` (products added to a visit, by the client when booking or
by staff through `POST /v1/bookings/{id}/addons`; they join the visit's invoice, and a product's `duration_min` lengthens
a one-to-one visit by its minutes times the quantity).

**billing (4)** — `invoices` (per-business unique `number`, stored status draft/sent/void, document totals
subtotal/tax/total fixed at issue, `pay_token`, `overdue_notified_at`; what is owed is the invoice's
receivable in the ledger, and partial/paid/refunded/overdue and the paid time are read from it, through
`ledger.invoice_status_expr()` on the server and `invoiceStatusSql` on the device), `estimates`
(accept/decline/convert → invoice; a sent estimate past `valid_until` reads as expired and a converted
one reads as converted, neither stored; its client answers a sent estimate once from the link, and a late
answer is refused with 409 `estimate_answered`; staff answer a sent one, or switch an accepted or declined
one to the other answer, until it is converted, and the latest answer clears the other's time and reason; an
accepted, unconverted estimate can be booked, its chosen product lines joining the visit as `addons` at the
quoted unit price, through `estimate_id` on `POST /v1/bookings`, owner or admin only, while the visit's
service is charged at its catalog price and the estimate's document discount stays on the estimate; the
booking keeps `bookings.estimate_id`, and while a live (not canceled, not deleted) booking holds the
estimate a second one is refused with 409 `estimate_booked`, declining it is refused, and converting it to an
invoice is refused with 409 `estimate_on_visit`, since its products are billed on the visit), `orders`
(POS/Terminal sale; stored status open/void, paid/refunded read from the ledger the same way),
`lines` (three nullable foreign keys `estimate_id`/`invoice_id`/`order_id` with a CHECK that exactly one
is set; `item_id`/`booking_id`, `tax_amount_cents`).

**payments (3)** — `payments` (payment attempts and Stripe objects: `kind` payment/deposit/refund; status;
unique `provider_ref` = one row per Stripe object; a payment can have several refunds, one row per Stripe
refund, each with `parent_payment_id`; a payment targets at most one invoice or one order),
`payment_methods` (saved card/PAD, `method` card/bank_eft, the same spelling as `payments.method`;
`preferred` marks the card charged off-session), server-only `payment_setup_links` (a hashed, expiring link a client
opens on `pay.D/setup` to authorize a bank account (PAD), with its SetupIntent and mandate).

**ledger (2)** — `accounts` (one per owner × category × code × currency: owners are a business, client, staff
member, the platform, a gift card or a package; categories are cash (`stripe`/`bank`/`cash`), `transit` (a payout on its way to the bank), `receivable`,
liabilities (`tax` per GST/HST/PST/QST code, `gift_card`, `deposit`, `deferred`, `payable` per
pending/approved stage), income (`revenue`, `fee_revenue`) and expenses (`processing_fee`, `platform_fee`,
`staff_cost`, `loss` for money lost twice to a refund and a dispute), and `itc` (input tax credits claimed on a tax return); a cached `balance_cents` that only the trigger on `entries` writes), `entries` (append-only legs grouped by `journal_id`; signed
`amount_cents`, debit positive; `event` = what happened; `source_*` = what caused it; `subject_*` = the entity it
belongs to; `ref` + `leg` unique = idempotency; the account's owner is copied on for sync slicing).

**messaging (4)** — `threads` (unique per business+client; the last message time and the unread
count, inbound messages not yet `read`, are read from `messages`), `messages` (direction in/out,
`broadcast_id`, `slot_id` for a class message, `attachments`; neither a broadcast nor a class message counts as a reply), `broadcasts` (audience JSONB + `scheduled_at`), and server-only `deliveries` (immutable typed payload, stable key, current transport state and fenced worker claim).

**documents (6)** — `forms`, `fields` (`input` is one of 16 field types), `responses` (public-link token,
`answers`, immutable issued `definition`, and optional submitted `signature` JSONB; every response is
a client's, with a token), server-only `visit_records` (what staff write on a booking with a form sent
by hand: `definition`, `answers` and the author in `signature`; final, read only by its author or a
manager, and audited as `visit_record.read` on each read), `contracts` (template), `signatures` (public-link token; snapshots `signed_body` + captures
`ip`; dates a decline in `declined_at`; links a signature image file).

**reviews (3)** — `review_requests` preserves invitation history. `google_business_connections`
stores an encrypted refresh token and one selected Google location per business; `google_business_operations`
stores encrypted, owner-authored reply intent and bounded execution state. Both Google tables are server-only.
Google review content is fetched online and is not a SQL/PowerSync replica. OAuth handoff state is short-lived
in Redis; KMS encryption binds credentials and drafts to their business and record identity.

Owners/admins connect, select a location, read reviews and explicitly publish/edit/delete their public replies.
Reply operations persist before Google writes and reconcile uncertain outcomes by reading back. Disconnect
clears local credentials, cancels operations and stops new invitations. Google replies and reviews remain on Google.

Invitations resolve the linked location's Google review URL and enqueue delivery transactionally. A business-scoped
lock serializes manual and automatic requests. A client gets at most one request in 30 days; the morning job skips
archived clients and businesses with `review_requests_enabled` turned off. A text STOP is still enforced.
Invitation history is not evidence of delivery or a review. No internal feedback collection, moderation or
reviewer-to-client matching exists.

The Google connection ships behind `GOOGLE_BUSINESS_ENABLED` (off by default). It counts as on only when the
OAuth client, the KMS key and the redirect URI are also set; while it's off, the connect and review commands
answer 503 `google_not_configured`, no review request goes out (a manual one is refused with 409
`google_reconnect_required`), queued reply operations wait, and the Reviews screen says Google reviews are coming soon. Verification against real Google accounts waits on
Google's approval of API access. Setup is in [operations](operations.md#google-business-profile).

**platform (7)** — `files` (S3 key, `purpose` logo/image/photo/signature/attachment), `audits` (activity
feed, written only by the app; server-only), `webhooks` (inbound provider events, `event` = the provider's event name;
**not** business-scoped — routed during processing; a Stripe event's `payload` is cleared once it is
processed and kept on a failed row; server-only), `devices` (Expo push tokens, each its person's across every team they are on; server-only),
`notification_reads` (what one member has read in the bell; synced to that member alone), `commands`
(unique per business+scope+key — backs `run_command` replay; server-only), `sync_receipts` (one per
user+device+operation for the hours outbox: payload hash and result, so a replayed upload returns the
original answer; server-only).

**assistant (2)**: `proposals` (a change waiting for a person: subject, steps with each one's route, body
and result, status, `snoozed_until`, `decided_by`; open playbook proposals sync to owners and admins) and
server-only `conversations` (a person's chat, its turns appended as JSON). See [The assistant](#the-assistant).

**returning (1)**: `returning_challenges` (a returning client's texted code on the public pages: hashed
destination, code and session, attempts and expiry; server-only).

> **Note on tax:** there is **no `tax_rates` table** (dropped). Rates are effective-dated rows per province in
> `services/tax.py` and derived from `businesses.province`; the tax engine (also `services/tax.py`)
> is pure and golden-tested. See _Tax_ below.

### Polymorphic patterns

`lines` one FK per document (estimate/invoice/order, exactly one set) · `payments` nullable over invoice/booking/order + `kind`/
`method` · `items.kind` = whole catalog · `slots` = every calendar block · `staff` = staff +
invites · `entries.subject_type`/`source_type` = any money event on any entity · `notes`/`files`/`responses`/
`signatures` `parent_type` and `audits.entity_type` generalize the rest. `kind` is used only on `items`
and `payments`; other discriminators carry a name that says what they mean (`hours.basis`,
`fields.input`, `payment_methods.method`, `entries.event`, `webhooks.event`, `accounts.category`,
`files.purpose`).

---

## Sync (PowerSync)

**Engine: PowerSync**, self-hosted next to Postgres. Topology = **PowerSync reads the Postgres WAL
directly**; **writes always go through FastAPI** (server-authoritative). It gives real offline SQLite on
both web (WASM) and Expo RN (op-sqlite), WAL-driven server-initiated push and per-business partial
replication, with no Node service of our own.

```
 Expo (op-sqlite) ─┐                            ┌── logical replication (WAL) ──┐
 Web (WASM)        ─┤── WebSocket (read sync) ─► PowerSync Service ◄────────────┤ Postgres (source of truth)
       ▲ reads local SQLite (offline-first)      (Sync Streams keyed by           │
       │                                           business_id + role, from token) │
       └── local-only hours outbox ─► FastAPI /v1/hours/{staff}/week─┘ writes
```

- **Reads** are governed by **Sync Streams** + the PowerSync token's `sub`; FastAPI is _not_ in the read loop. The on-device
  SQLite already holds only the rows this user may see, so the client never filters for _security_ — it just
  queries its local DB. Reactive `useQuery(sql)` re-runs on any sync push or local write.
- **Hours writes** persist proposals separately from canonical rows in a local-only outbox. The typed week command validates authorization, seven weekdays and the expected revision atomically with its replay receipt. Other writes use their existing online commands.
- **Server-initiated push:** _any_ write that hits Postgres — a Stripe webhook, a cron job, another
  staff member's action — flows back out via the WAL automatically, sub-second, to the relevant devices.
- **Hours conflicts** reject stale revisions and preserve the proposal for explicit review. The editor offers apply-again against a fresh revision or discard. Money creation remains backend/webhook-only.
- **History window.** Messages, slots and bookings sync for the past 12 months and the next 24, by UTC month. The replica controller subscribes the three history streams with those months before it connects, so the first sync includes them. The controller refreshes this window every minute while active, including after a suspended timer resumes. Calendar reads subscribe to their requested months and wait for all three streams before treating an empty result as available. Confirmed month coverage is stored locally with a conservative 23-hour lifetime; unavailable offline dates are shown explicitly. A month that leaves the window is unsubscribed and its rows leave the device when the 24-hour TTL ends. Older history is read from the API while online: `GET /v1/bookings/visits` (a client's older visits, plus the count and date of completed ones on the first page) and `GET /v1/threads/{id}/messages`. The client timeline pages each source that began before the window and hides entries older than the newest point a still-paging source has reached, so it shows no gaps; offline it shows the device's own older notes and money instead. Money tables (invoices, payments, accounts, entries) sync in full, so balances and invoice status stay correct offline. Streams cannot use the current time, so each windowed row needs its own timestamp; bookings carry `starts_at`, a copy of the slot start that `move_slot` keeps in step.
- **Device query planning.** PowerSync stores each table as JSON behind a view and indexes JSON expressions. Replica indexes are the model indexes without a leading `business_id`, because a device reads one business at a time. The controller runs `PRAGMA optimize=0x10002` after the first sync, because without statistics SQLite prefers the `business_id` index. SQLite ignores a replica index on the right side of a LEFT JOIN, so a one-to-many join goes through the parent's id (`slotBookingsJoin`).

### Database roles and replication

`scripts/db_access.py` creates five roles (the fifth, `auth`, owns the `auth` database) and is run by `make up` and `make migrate`. `clientbridge_migrator` owns the application database and its schema and runs Alembic and the demo seed (`MIGRATION_DATABASE_URL`). `clientbridge_api` has data access without DDL (`DATABASE_URL`). `powersync_source` has `REPLICATION` and `SELECT` on synced tables only. `powersync_storage_owner` owns the `powersync_storage` database. The `powersync` publication lists the synced tables with column lists, generated from the stream config: the columns devices receive, the columns the stream filters and CTEs read, and each primary key (`published_columns()` in `scripts/gen_sync_schema.py`). Users' other columns, receipts, commands, audits and webhooks never reach the replication service, and changes to a token or secret column on a synced table never enter the replication stream. Every published column is one devices receive. The grant stays table-level, because PowerSync 1.26.1 snapshots a table with `SELECT *`, which column grants would refuse; so an initial snapshot copies whole rows of synced tables into PowerSync's storage until those rows next change. Visit records live in their own table, outside the publication and the grant, so their text never reaches it. The auth service has its own `auth` database and role. `make replication-health` fails when PowerSync is not ready, its slot is inactive, retained WAL exceeds 1 GiB or replay lag exceeds 60 seconds, and reports each business's bucket count, operations and bytes in PowerSync's storage, what a new device of that business downloads before compaction.

### Attachments

`POST /v1/files` creates a pending row and a presigned upload URL under `uploads/`. Every upload declares its size, and no file may exceed 10 MB (422 `file_too_large`, the public form's upload included); the URL signs that size and the content type, so storage takes only those bytes, and the cap is checked once, here. A logo, image or photo must declare PNG, JPEG or WebP (422 `file_type_unsupported`), because SVG can carry script and an HTML file would be a web page on our link; the web app draws an SVG logo to a PNG in the browser before uploading it, and `/media` serves nothing else. After the upload, `POST /v1/files/{id}/complete` (or the public form's `/upload/{file_id}/complete`, through the same `confirm_upload`) checks that the stored size is the declared one, copies the object to its final key outside `uploads/`, so a later PUT to the same URL can't change what is served. For a picture it then checks the copy's first bytes really are one of those types (`file_type_unsupported`) and records the type they show, on the row and as the copy's stored Content-Type, since a phone's picker can re-encode a photo and keep the original's file type. It sets `uploaded_at` last. A missing object returns 409 `upload_missing`, and a different size returns 422. Readers ignore rows without `uploaded_at`: public media, item images, the logo, form answers and the replica queries. `prune_pending_files` removes pending rows older than 24 hours together with their objects, and the bucket deletes anything under `uploads/` after a day, including the upload a completed file was copied from. File metadata syncs, but bytes do not; an image that cannot load falls back to its initial.

### Device storage

The web replica is a wa-sqlite file in IndexedDB (`IDBBatchAtomicVFS`) in Chromium and Firefox, and in the origin private file system (`OPFSCoopSyncVFS`) in WebKit (`replicaStorage`, passed to PowerSync in `apps/web/src/lib/powersync.ts`). WebKit moved to OPFS because its IndexedDB path stalled inside wa-sqlite when a reloaded page reopened the replica, which the app can't work around, and PowerSync recommends `OPFSCoopSyncVFS` for Safari. Before opening in WebKit, a probe worker (`opfsProbe.ts`) checks that OPFS grants a sync access handle; a refusal, as in a private window, keeps the replica in IndexedDB. `frontend/package.json` overrides `@journeyapps/wa-sqlite` to 2.0.10, past the 2.0.7 that `@powersync/web` 2.5.0 pins, for its IndexedDB and OPFS fixes. Replicas are named per user and deployment and refuse a database that belongs to another account. When the API says the session is gone, the shell shows sign-in and keeps the data and pending work for the same account; sign-out clears them.

Web caches only build assets and the app shell for offline launches, never API responses, and asks the browser to keep its storage persistent. Playwright's WebKit can't load a service-worker page while offline, so the two offline reload cases (XB-E2E-05 and OFF-E2E-01) carry `@no-webkit` and `WEBKIT_EXCLUDED` in `backend/e2e/results.py` leaves them out of WebKit's required cases; Chromium and Firefox still run them. Offline session restoration needs a server verification within the past seven days; this is a local access policy, not protection against someone editing browser storage. Neither platform encrypts the database at the application level: browser storage doesn't protect against a script on the same origin, mobile relies on the platform's file protection and keeps the session token in SecureStore, and on web the session is an HttpOnly cookie.

Sign-out deletes an OPFS replica's files through `removeReplicaFiles` only while it holds the file's lock, so it never removes a file another tab has open; names that couldn't be removed wait on a `cb_replica_trash` list for a later start. Replicas of accounts that never signed out on the browser stay, since they may hold unsent edits.

Several tabs share one replica. In Chromium and Firefox one shared worker syncs for every tab; with multi-tab sync off (WebKit and mobile browsers) one tab holds PowerSync's sync lock and another takes over when it closes. A tab that pauses or closes its replica hands the sync on (`@clientbridge/sync/tabs`) under a Web Lock, so sync stops only when the last tab leaves. Each web tab keeps its own `business_selection` row. A known limit: in Firefox the shared worker keeps the HTTP connection of every sync stream it restarts, so against an HTTP/1.1 sync endpoint, as on the test tier, sync stops after six restarts until every tab of the origin closes.

WebKit can keep a page's Web Locks after a script navigates it away (WebKit bug 316904), which would leave the next page's OPFS open waiting forever. Every full-page navigation in the web app therefore goes through `leave()`, which closes an OPFS replica first, and an eslint rule rejects other `location` navigations in `apps/web/src`. If the replica still hasn't opened after 20 seconds, the controller abandons the open and the shell shows `sync.openStuckTitle` with Try again; when a dead page kept the lock, only quitting the browser releases it, and the message says so.

### `/sync/token` + JWKS (`sync/auth.py`)

Exchanges an auth session (cookie or `X-Session-Token`) for a short-lived PowerSync token whose `sub` is `users.id`; serves the RS256 JWKS at `/sync/keys`. Development uses HS256 with the static key in `infra/powersync/powersync.yaml`. Staging and production use RS256 (`POWERSYNC_USE_RS256=true`, `POWERSYNC_KID`, `POWERSYNC_PRIVATE_KEY_PEM`) and read `infra/powersync/powersync.deployed.yaml`, whose `jwks_uri` is the API's `/sync/keys` over the cluster network and which accepts no static key. PowerSync's `!env` substitution has no defaults and cannot switch the `client_auth` block, so the two environments need two files; `test_sync_signing` keeps their shared lines equal.

### The hours write path

`POST /v1/hours/{staff_id}/week` is the single recurring-week mutation. Owners/admins may edit any active member in their business; other members may edit only themselves. Each operation includes a device/operation identity, business, creation time, expected revision and all seven weekdays. The service serializes replacement, keeps row IDs stable, increments `staff.hours_revision`, and commits the replay receipt with the write. The same identity and payload replay the original result; changed payloads or stale revisions fail. Existing split-day schedules are rejected for explicit review, never flattened silently.

### The client (`packages/sync`)

`schema.ts` is generated from explicit sync projections. The connector exchanges live session credentials at `/sync/token`; PowerSync downloads canonical data. `hours_outbox`, `device_prefs` and `business_selection` (the business each web tab has open) are local-only tables. The outbox coalesces unattempted changes, freezes attempted payloads, backs off transient failures, and blocks only successors of a rejected staff-week. Accepted proposals are displayed as awaiting updated data, separately from unsent or rejected work. They remain pending until their revision is observed in the replica. If the target disappears, an authenticated read checks access; only a definitive 403/404 retires the accepted proposal. Rejected work and dependent unsent edits can be discarded with confirmation from either platform’s sync banner, even when the original staff editor is inaccessible. Transient failures keep retrying without an attention-required classification. The developer overlay reports queue counts, oldest pending timestamp and the last measured server-acknowledgement-to-replica delay; the latter is retained in local device preferences. Pausing authentication cancels uploads without deleting intent; explicit discard clears the account-scoped replica. A week that waited out a lost connection goes again as soon as the connection returns rather than after its backoff, and a 402 `plan_required` holds the week for 15 minutes at a time instead of rejecting it. Nothing writes to synced tables; if something does, `uploadData` reports the write and drops it, so the next checkpoint restores the server's row instead of PowerSync holding every download behind it. The server takes a device time ahead of its own as now, so a fast clock can't strand a week, and keeps receipts a day past the 90-day retry horizon.

Direct writes to synchronized tables are programming errors. There is no generic CRUD endpoint or old-client fallback. Receipts, commands, webhooks and audits remain server-only.

---

## Identity (the auth service)

The auth service is self-hosted Ory Kratos. It is named `auth` wherever it runs (the compose service,
workload, database and role, `AUTH_*` settings, `infra/auth/`); Kratos is named only in the backend
adapter (`integrations/kratos.py`), the api-client's flow client (`identity.ts`) and files in Kratos's
format, so another provider replaces those and keeps the rest. The API depends on `IdentityProvider`
(`integrations/identity.py`), and its contract speaks of a second factor, never of Kratos's assurance
levels. The auth hooks in app-core still read Kratos's flow shapes (nodes and message ids); moving them
behind a provider-neutral contract is _Auth provider independence_ under After launch in launch-readiness.

The auth service (`infra/auth/`, public :8713, admin :8714) owns credentials, sessions, email
verification, recovery, Google sign-in, second factors (TOTP, backup codes, WebAuthn on web) and the
settings flow. The apps drive its self-service flows directly with their own screens (app-core
`useAuthForm`, `useRecoveryForm`, `useVerificationForm`, `useSecuritySettings`): web uses browser
flows and an HttpOnly session cookie; mobile uses native flows and keeps
the session token in SecureStore. The auth service makes and checks every emailed code, but its courier hands each
message to `POST /webhooks/auth-email` (shared `AUTH_EMAIL_HOOK_SECRET`, shaped by
`infra/auth/courier.jsonnet`), which words it in `notifications.py` and sends it through `EmailSender`;
a non-2xx reply makes it retry. After a new password is saved or an account is recovered, a web hook with the
same secret posts the identity to `POST /webhooks/auth-password` (shaped by `infra/auth/password.jsonnet`),
which forgets that person's push devices.

- **API edge** — `current_identity` sends the session to `/sessions/whoami` (30 s in-process cache;
  `/v1/me`, onboarding and invite accept read it fresh, so a just-verified email or a step-up counts at
  once; `/v1/me` also provisions from that fresh read, so a relink lands on the first retry). It extends sessions nearing expiry, best effort, and refuses any session signed in more than
  `SESSION_MAX_AGE_DAYS` (90) ago, ending it in the auth service too so the next sign-in starts fresh. No session is 401 `unauthenticated`; a missing second factor is
  401 `second_factor_required` (the apps step up instead of signing out); the auth service unreachable is 503, never a
  sign-out.
- **Origins** — only the staff web app (`WEB_BASE_URL`) gets credentialed CORS, and cookie-authenticated
  writes must carry its `Origin`; every origin's access is listed in [operations](operations.md#cors).
- **Provisioning** — the first authenticated request creates the `users` row for the identity
  (`AuthService.provision`), and later ones copy email/name changes and a throttled `last_seen_at`.
- **Required verification** — signing in does not need a verified email; opening a business and
  accepting an invite do. An invite joins only an identity that has verified the invited address.
- **Replica binding** — the apps send `X-Expected-User` from the replica; a different signed-in user
  is 401 `session_changed`, so one account's sync never writes into another's replica.
- **Removal** — removing a staff member ends that membership only; the next request for that business
  is 403, and the person stays signed in for any other business.
- **Relinking** — if an identity is deleted in the auth service and the person signs up again with the same,
  verified email, the existing `users` row moves to the new identity; otherwise the email stays 409.
  The apps treat that 409 as a held session (app-core `checkSession`): the verify screen with a
  sign-out, never the sign-in screen, which would find the live session and loop.
- **Invite tokens** — the emailed link carries the token once; the web app keeps it in session
  storage (never in a URL again) through sign-up, verification and Google, and the page sends
  `Referrer-Policy: no-referrer`. The preview is a rate-limited `POST`.
- **Password changes** — changing or resetting a password revokes every other session of that
  identity (the `revoke_active_sessions` hook on settings and recovery in `kratos.yml`).
- **Deployed** — the auth service's public API is routed under the API host at `api.<base>/auth`, so its
  session cookie is the host-only `__Host-cb_session`; the hosts, settings and in-cluster addresses are in
  [operations](operations.md#environments-and-hosts), and `scripts.verify_kratos` runs the pinned Kratos
  with the deployed environment and the Kratos contract against it.
- **Rate limits** — Kratos OSS has no login lockout, so Cloud Armor throttles the auth service's
  `/auth/self-service/*` paths per address at the gateway and answers 429, at the per-minute rates in
  `gateway.AUTH_RULES` (CB-1). Guessing spread over many addresses is not stopped. A browser can't read
  that 429 across origins, so it shows `auth.unavailable`; a phone shows `auth.tooManyAttempts`.
  `send_auth_email` also caps auth mail at 10 an hour for each recipient and template
  (`auth_email_hourly_limit`), whoever asks for it, and answers the courier as if the rest were sent.
  Counting by template means a flood of recovery requests can't hold back the same person's verification
  or sign-up code. The count uses one form of the address (trimmed, lowercased, without a `+tag`, and without dots for Gmail), so
  spellings of one inbox share it; mail still goes to the address as given. A send that fails gives its
  count back, so the courier's retries during an outage don't use up the cap, and a Redis outage lifts
  the cap rather than stopping sign-ups and resets.
- **Not built in** — the admin API must stay on the private network.
- **Clients**: the API holds no passwords, sessions or reset tokens; the only token it signs is the
  short-lived PowerSync JWT. Clients **book without an account** (name and phone on the public page); a
  returning client proves the phone with a texted code (`returning_challenges`), and a future portal would
  link a client to a login via `clients.user_id`. A number gets three codes per 15 minutes (`codes_limited`)
  and a code five tries (`code_locked`, even for the right code after that); a code the provider never took
  doesn't count (`sms_failed`), while one it refused for the number itself does (`sms_refused`), and so
  does one whose reply was lost after the request went out, since that text may have been sent. The proof
  lasts 30 minutes, ends early when the client is archived (`returning_expired`), and the page drops it once
  the contact is edited.

## Authorization & visibility

Reads and writes are authorized by **different** mechanisms. The sync stream reads the WAL and _bypasses_
Postgres RLS, so read policy lives in the **Sync Streams**, not the DB. Writes are authorized in FastAPI.

### User tiers & provider roles

| Tier               | Modeled as                                  | Scope                                       |
| ------------------ | ------------------------------------------- | ------------------------------------------- |
| **Provider team**  | `staff.role` on a `users` row               | their business(es), role-scoped             |
| **Client**         | `clients.user_id` (optional, future portal) | only their own relationship with a business |
| **Platform admin** | an identity in `PLATFORM_ADMIN_IDENTITY_IDS` | cross-tenant, online only (see _Platform admin_) |

Provider roles (`staff.role`): **owner** (everything incl. billing/ownership) · **admin** (all except
billing/ownership) · **staff** (own work only, no financials) · **contractor** (own work + own earnings;
currently same perms as staff).

### Visibility — the employee model (default)

| Data                                                           | owner / admin       | staff       |
| -------------------------------------------------------------- | ------------------- | ----------- |
| Own calendar (slots/bookings/hours)                            | ✅ all members      | ✅ own only |
| Shared client book (clients, catalog, forms, contracts, files) | ✅                  | ✅          |
| Own earnings (their own `payable` account + entries)           | ✅ all              | ✅ own      |
| Financials (invoices, payments, the ledger, others' pay)       | ✅                  | ❌          |
| Inbox: one-to-one messages                                     | ✅                  | ✅          |
| Broadcasts and reviews                                         | ✅                  | ❌          |
| Settings / billing / staff management                          | owner (+ admin ops) | ❌          |

### Enforcement — the sync streams (`infra/powersync/sync-rules.yaml`)

Five auto-subscribed streams and three history streams implement the read model (owner-sees-workers'-activity is carried by
`bookings.staff_id` and the ledger's `owner_type`/`owner_id`; the `audits` trail is server-only):

- **`business_shared`** (every active member): the catalog, rooms and equipment, packages and subscriptions, the client book, forms,
  fields, contracts, files and threads. Gift cards sync only in `business_full`.
- **`staff_limited`** (staff and contractors): the business row without its tax numbers and billing
  email, but with its legal address and phone so every member's printed documents carry the
  letterhead, the team without pay rates or payee flags, and the pickup queue: paid online orders and their
  `for_pickup` lines, without prices. Owner/admin read all three from `business_full` with
  more columns, so a row never reaches one device with two different column sets. No bucket syncs
  `invite_token` or the Stripe verification fields. Both streams also carry `users.id` and
  `users.name`, and nothing else from `users`, for every user with a staff row in the business,
  including removed members, since a member's name lives only on their account and past visits still
  show it.
- **`staff_self`** (per staff, sliced by `staff_id`) — a member's **own** addons, hours and recurrences,
  their own staff `accounts` and `entries` (earnings), and what they have read in the bell
  (`notification_reads`). The bell keeps marks on the device first and sends them with
  `POST /v1/notifications/read`, again when the connection returns; the server only adds to them, so a
  repeat or a device that was offline takes nothing back.
- **`user_self`** (every active member): their own personal assistant memories (`notes` with
  `parent_type` `user` and their user ID), which leave `business_shared`.
- **`business_full`** (owner/admin only) — **all** members' addons, hours and recurrences, all financials
  (including the whole ledger), review requests, broadcasts, form responses and signatures, and open
  playbook proposals. Visit records stay on the server.
- **`history_shared`**, **`history_self`**, **`history_full`**: messages for every member, a member's own
  slots and bookings, and every member's slots and bookings and decided playbook proposals for
  owner/admin, each limited to the months
  the device subscribes (see the history window above).

`business_shared` also carries `subjects` (pets, students, properties, sites or vehicles, as the business's `subject` says,
removed ones included so past and booked visits still name them; lists of a client's subjects skip them),
`notes` and closures (hours rows with no `staff_id`), so every member's calendar can name the subject and
the day the business is shut;
`recurrences` follow their member like slots do.

Device read scope: staff = `business_shared` + `staff_limited` + `staff_self` + `user_self` +
`history_shared` + `history_self` · owner/admin = `business_shared` + `staff_self` + `user_self` +
`business_full` + all three history streams. `tests/fixtures/sync_projections.json` is the reviewed column list per stream with each stream's
CTEs and `WHERE` clauses, and `test_sync_projections` fails when a stream adds a column, changes a filter
or a CTE, or sends pay, tax or billing columns to staff. Role checks in the CTEs name the roles they admit
(`role = 'owner' OR role = 'admin'`), so a role added later reaches no stream until it is added there.
Writes
are authorized separately by typed services. Postgres RLS is an optional future
defense-in-depth for the API, not the sync filter.

---

## Platform admin

Clientbridge's own operators use a separate console, `frontend/apps/admin` (Vite and React with the shared
`@clientbridge/ui` web components, :8711 locally, `admin.D` deployed). It isn't part of any business's
navigation and opens no replica: every screen reads the API online, in pages of 50.

- **Access**: the routes live under `/admin/v1` (`api/admin.py` → `services/admin.py`), and every one
  depends on `PlatformIdentity` (`core/deps.py`): a fresh `whoami` that skips the session cache, a verified
  email, and an identity id listed in `PLATFORM_ADMIN_IDENTITY_IDS`, or else 403 `platform_access_required`.
  `DEV_PLATFORM_ADMIN_IDENTITY_IDS` adds the local demo operator only with `ENV=dev`. No business role
  grants access, and there is no grants table. Who is listed, and how to add someone, is in
  [operations](operations.md#platform-admins).
- **Sign-in**: the console mounts only after `GET /admin/v1/session` succeeds. A signed-out visitor goes to
  the web app's `/admin-login` (`AdminLogin.tsx`) and comes back to the configured admin origin; an account
  that isn't listed sees access denied. The console checks again on focus and every minute.
- **What it does**: find businesses, users and clients; investigate a payment with its refunds, ledger legs
  and a link to it in the Stripe Dashboard; read the audit activity across businesses or for one client;
  see webhook processing and the database's migration revision against the code's; and preview the sample
  emails (`services/email_samples.py`, the same builders production uses) and send one as a marked `[TEST]`
  through the delivery queue, at most 5 a minute per operator. Its few writes are commands through
  `run_command`, each audited: assigning a business's SMS number, changing its edition (`subject`), and
  acknowledging a ledger drift finding from reconciliation.

---

## Domain models

### Public media

Business logos and catalog item images are `files` rows (`parent_type` business/item, `purpose` logo/image)
uploaded by an owner or admin. `GET /media/{file_id}` serves only those two kinds, by redirecting to a
short-lived presigned S3 URL, so they have stable links for the public pages and the apps. Only files whose
upload was completed are served. Every other
file stays behind auth. The brand stores `logo_file_id` and `cover_file_id`; `public_brand` turns them into media URLs, so a change of API address never leaves a stale link.

Job photos are `files` rows on a booking (`parent_type` booking, `purpose` photo, image types only). The
member on the booking or a manager can add one, and `GET /v1/files/{id}/link` returns a presigned download
URL to the same people. The booking detail on web and mobile lists them, and the subject's card on the
client record shows the latest photos from its visits.

People photos are `files` rows on a client or a user (`parent_type` client/user, `purpose` photo, image
types only), scoped to one business like every file. Any member can set a client's photo; a member sets
their own, and an owner or admin sets anyone's on the team. Completing an upload deletes the photo it
replaces, so each person has one, and `DELETE /v1/files/photos/{parent_type}/{parent_id}` clears it. The
rows sync with the other files, and `usePeoplePhotos` turns them into presigned links for every avatar. A
client photo is never public: the client sees only their own, beside the greeting on the manage link of a
visit staff booked (`client_photo_url`, served by `GET /manage/{token}/photos/{file_id}`; an online
booking proves only a phone number, so its link shows none) and beside Welcome back once a text-code
sign-in has verified them (`photo_url` on the returning profile, a short-lived presigned link).
A user's photo is served from `/media/{file_id}`, and appears as
`photo_url` on `PublicStaff`, only while that member is active, bookable online and on the profile's
`public_staff_ids`.

### Payments — Stripe Connect custody

Each business has one Accounts v2 connected account; clients have Customers inside that account.
Direct charges, refunds, memberships, Terminal and payouts use Stripe, while our ledger records their
financial effects. Available/pending balances and payout status come from Stripe; recovery and
transaction-level reconciliation repair recognized missing outcomes and flag unexplained differences.

See [Payments and Stripe](payments.md) for account ownership, product flows, fees, onboarding, payout
schedules, webhook recovery, setup and QA.

### Platform billing

Clientbridge plan subscriptions live on the platform account and use the business's Accounts v2
account as their billing customer. They are separate from client memberships and do not post to the
merchant ledger. See [Platform billing](payments.md#platform-billing) for trials, plans, seats, tax,
Checkout, the Billing Portal and access rules.

### Ledger: double-entry, append-only (`services/ledger.py`)

Every money movement is a **journal**: two or more `entries` legs that sum to zero per currency. A
deferred constraint trigger rejects an unbalanced journal at commit and another trigger rejects any UPDATE
or DELETE, so corrections are always reversing journals (`ledger.reverse`). `ledger.post` is the only
writer: it is idempotent on `ref` (a Stripe object id or a natural key such as `invoice:{id}`), creates
accounts on first use and locks the affected account rows in id order. An `AFTER INSERT` trigger on
`entries` keeps each account's cached `balance_cents`, and a trigger on `accounts` rejects any other write
to it.

The ledger stays in Postgres rather than a dedicated ledger engine: the database already enforces balanced,
append-only, idempotent journals, and the post shares one transaction with the payment status, the audit
row, the idempotency row and the stock movement, which a separate engine could not join. Stripe custodies
the funds, so the ledger is the book of record, not the authority on whether money moves.

What posts, and where:

| Event                                    | Hook                                                                                                                     | Legs                                                                                                                                                                                                                               |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Invoice issued / voided                  | `billing.send_invoice` / `void_invoice`                                                                                  | client receivable + / revenue − / tax(code) − ; void reverses                                                                                                                                                                      |
| Payment settled                          | `payments._settle_payment` (Stripe webhook), `record_invoice_payment` (by hand), recurring `invoice.payment_succeeded`   | cash + / what it paid for −: invoice receivable, order revenue + tax, booking deposit, package deferred + tax, gift card liability                                                                                                 |
| Fees                                     | same, from the charge's balance transaction (`gateway.get_payment_fees`)                                                 | processing fee + / platform fee + / Stripe − ; platform Stripe + / fee revenue −                                                                                                                                                   |
| Refund (full or partial)                 | `refund_payment`, `refund.created` / `refund.updated` (one refund row per Stripe refund)                                 | cash − / the original credit legs unwound pro rata (a credit note; fees stay with Stripe and the platform, except a refund we start for an expired or out-of-stock order, which returns the platform fee as `fee_return:<refund>`) |
| Refund failed after it succeeded         | `refund.updated` or `refund.failed` (`ledger.reverse_refund`)                                                            | the refund journal reversed; a deposit's forfeit taken back by the refund is forfeited again                                                                                                                                       |
| Dispute opened / won                     | `charge.dispute.created`, `.updated` or `.funds_withdrawn` (an escalated inquiry) / `.closed` won or `.funds_reinstated` | Stripe − / payer receivable + (+ dispute fee); won reverses, with the fee returned from the reinstating balance transaction                                                                                                        |
| Dispute lost                             | `charge.dispute.closed` lost (`ledger.lose_dispute`)                                                                     | receivable cleared and the sale unwound pro rata like a refund (a write-off), capped at what the sale and any gift card or package still hold; the rest to `loss`; the document reads refunded                                     |
| Stripe payout                            | `payout.created` / `payout.paid` (which also books the creation if it was missed) / `payout.failed` or `payout.canceled` | created: transit + / Stripe − ; paid, dated at arrival: bank + / transit − ; failed or canceled reverses whichever exist                                                                                                           |
| Gift card redeemed                       | `entitlements.redeem_gift_card`                                                                                          | gift card liability + / revenue −                                                                                                                                                                                                  |
| Package session used                     | `entitlements.consume_session`                                                                                           | deferred + / revenue − (the last session takes the remainder)                                                                                                                                                                      |
| Gift card or package expired             | `entitlements.run_expiry_sweeps` (`ledger.post_breakage`)                                                                | gift card liability or deferred + / revenue − (breakage on the unused balance)                                                                                                                                                     |
| Tax return filed                         | `POST /v1/payments/remittances` (`remittances`)                                                                          | tax(code) + per code owed for the period / itc − for the credits claimed / bank − for the rest ; the period and `itc_cents` are in the journal's `meta`; more refunded than collected files as a claim (bank +); a period partly filed by returns inside it files each day range they leave as its own return, the credits against the earliest first; a later journal dated into days a return covers keeps its day except for the tax legs a filed return covers, which are dated when it posts so the next return carries them (`ledger._filed_codes`)                                                                              |
| Deposit forfeited                        | no-show in `bookings` (or settlement after it)                                                                           | deposit + / revenue − ; a refund or lost dispute takes the forfeit back first                                                                                                                                                      |
| Deposit applied                          | invoice sent with the booking on a line, or the deposit settling after that (`bookings.apply_deposit`)                   | deposit + / client receivable − ; a void, a refund or a lost dispute of the deposit reverses it                                                                                                                                    |
| Staff earning accrued / approved / paid  | `earnings` (document fully paid, package cover, `/v1/earnings/approve`, `/v1/earnings/pay`)                              | staff cost + / payable(pending) − ; pending → approved ; approved → bank, the run and the last day of work in the pay's `meta`                                                                                                     |
| Staff earning approval or payment undone | `/v1/earnings/unapprove`, `/v1/earnings/unpay`                                                                           | the stage journal reversed under `<stage>:<earning>:<n>:undo`, dated when it's undone                                                                                                                                              |
| Staff earning clawed back                | refund or failed refund of its document or package (`earnings.claw_back`, `claw_back_package`)                           | staff cost − / payable(pending) + for the refunded share, or back when a refund fails                                                                                                                                              |
| Staff adjustment                         | `/v1/earnings/adjustments`                                                                                               | staff cost ± / payable(pending) ∓ ; then approved and paid like an earning                                                                                                                                                         |

An earning accrues once per booking and member: a paid document's booked service and custom lines are grouped by
the line's `staff_id`, or the booking's member and its crew in even shares when the line names none or names the
lead, and each group earns at that member's rate under
the ref `earning:<booking>:<staff>:<n>`, where `n` counts that member's earlier journals on the booking. A journal
is found by its subject and the member's payable leg, so one posted under an older ref still counts. A visit a
package covers accrues the same way when it's covered, on the session's share of the package price.

Every other line, a line without a booking or a booked product such as an add-on, earns for its `staff_id` (else
the visit's member, else a sale's seller, else on an invoice that bills one visit that visit's member) under
`earning:line:<line>:<n>`, with the document as subject: service and custom lines at the service rate (percent of the
line; a fixed rate only on a catalog service or class, once per line; hourly needs a visit), product lines on an
invoice at the retail rate, and entitlements nothing. So a product added to a visit's invoice earns that visit's
member the retail rate, a service added to it never earns the visit's member a second fixed rate, and an invoice of
several visits leaves a line without a member unearned. A sale's
products earn its seller's retail commission instead, under `earning:order:<order>:<n>` with the order as both
source and subject.

Each accrual's `meta` carries what a member's own replica needs to show it, since it holds no documents: the
basis, the rate, the base it was earned on, a label, the client and, for a visit or a line sold at one, when the
work was done, so a pay through a day covers a visit's products with its work.

An earning's status counts its stage journals, each found by `source = ("journal", <earning>)`: approvals and
payments net of their `:undo` reversals, and `earning:<earning>:reversal` for a reversed one. A refund reverses a
pending earning when its document is fully refunded; otherwise `claw_back` holds back the refunded share (the
document's revenue still booked over the revenue first booked) as a pending negative earning under
`earning:<earning>:clawback:<n>`, and a failed refund posts it back. Each sync keeps the earning's open clawbacks
equal to the refunded share and posts only when that changes. A refunded package claws back the visits it covered
the same way, on the share of its deferred revenue refunded, and never reverses them. Adjustments are earnings
with basis `adjustment`, a reason and the member as subject.

A pay moves the rows it names in one run, approving any still pending on the way, and settles with them the
member's open clawbacks and returned tips whose earning or tip is paid, reversed or in the same run. A run that
would pay a member less than nothing is refused; one that nets to nothing settles refunded work. Every move
locks the members' staff rows in id order, then the rows' subjects in sorted order. An undone payment keeps its
run's id, so the run's CSV nets it out, and undoes the corrections paid with it in the same run. A refund
that fails cancels its returned tips that no pay has settled.
An admin can't approve, pay or adjust their own pay; only the owner can.

Derived from the ledger rather than stored: an invoice's and order's balance and amount paid, gift card
balances, package deferred revenue, client lifetime value, staff earnings and their status, tax payable per code, today's revenue, and Stripe
payout journal amounts. Current payout status is read from Stripe (see [payouts](payments.md#payouts-and-schedules)). A booking's `deposit_status` (none/pending/collected/applied/forfeited/refunded) is a lifecycle column set
as the ledger books the deposit, because staff replicas do not sync the business ledger; the amount stays
in the ledger. Reports (income, GST/HST/PST/QST, T4A) and the dashboard read entries and account balances.
`payments.run_reconcile_payments` (the hourly `reconcile_ledger` job) reconciles each connected account's new balance
transactions by source and its Stripe balance against the ledger, and records any drift in `audits` (see
[reconciliation](payments.md#reconciliation)).

### Tax

GST/HST/PST/QST computed per **province** at the **line level** (QST at exact 9.975%, half-up rounding).
The business stores registration numbers; small-supplier mode (`tax_registered=false`) collects nothing.
`tax_registered_on`, when set, is the day registration took effect: a supply before that day in the
business time zone is untaxed (`services/business.registered_on`).
The engine (`services/tax.py`) is pure and golden-tested; rates are rows of (province, code, rate,
valid_from) in the same file (no table), and a supply is taxed at the rows in force on its date in the
business time zone. Devices read the same rows from the generated `app-core/src/taxRates.ts` (`make
gen-taxes`), so offline previews price tax without the network, and `taxes.cases.json` holds backend
results that the device engine must reproduce. Once a document is issued its tax is fixed: settlement,
receipts and the pay and receipt pages read each line's stored `tax_amount_cents` and split it by code at
the rates in force on the issue date (`tax.issued_tax`), never from current settings; a package's tax is
backed out of the amount paid when its price has changed since the sale. A subscription item's Stripe
Price carries the item's tax class and is checked against the current tax-inclusive amount and interval
each time a subscription starts; when they differ a new Price replaces the cached one for new
subscriptions, and active subscriptions keep the Price they started on. Each item carries a tax class (`standard` charges every component,
`federal_only` only the GST or HST, `exempt` nothing), copied onto each line when it is created, so a later
change to the item does not alter issued documents. Which services carry PST in BC, Saskatchewan and
Manitoba still needs an accountant's confirmation before defaults are set.

What hasn't fixed its tax yet follows the settings: draft invoices, estimates that are still open (not
converted, not past `valid_until`) and held tickets with no live payment or gift card credit
(`billing.reprice_open_documents`). They are re-priced when the business's province, time zone or
registration changes, when a held ticket is charged or takes a gift card, and by
`billing.run_reprice_open_documents` (the `reprice_open_documents` job) at local midnight for businesses
whose registration date or a rate starts that day.

### Selling products

Products are catalog items of kind `product` and sell through the same order, line, tax and ledger path as
services: point-of-sale orders (Tap to Pay on mobile, card on web through `POST /v1/orders/{id}/pay`),
invoice lines, the online shop and booking add-ons. Only services and classes can be booked online; gift
cards, packages and subscriptions are refused as plain lines and sell through their own checkout so the
entitlement and its liability are created.

- **Stock** is optional per product (`track_stock`, `stock_on_hand`, `low_stock_at`). Every change is a row
  in `inventory` (sale, refund, restock, correction) keyed by line and reason, so a repeated webhook can't move
  stock twice; `stock_on_hand` is the cached total. Selling below zero is allowed at the till; the online
  shop refuses an order larger than the stock.
- **Online stock holds** are derived from existing order and invoice lines and live payments, excluding lines
  already represented by sale movements. Item locks serialize competing checkouts. Cancelled intents
  release holds; a stock correction or a late payment after an order expires causes a recorded, keyed refund.
  Selling below zero in person still works when it doesn't take another checkout's hold.
- **Retail commission:** a paid sale accrues an earning for its staff member at `staff.retail_rate_bps` on the
  product lines before tax, using the same earning journals as bookings.
- **Staff pay:** owners and admins approve, pay and undo from Payments → Staff pay, by row or by pay run; every
  other member sees their own entries there as My pay. Paid rows are grouped by run, with a statement (printed on
  web, shared as text on mobile) and the run's CSV. The T4A lists everything paid in the calendar year to each
  member but the owner, with tips apart, and the staff pay CSV lists each payment in a period, an undo on the day
  it was made.
- **Online shop:** products marked `sell_online` are listed at `shop.D/<slug>` on Connect, and staff share that link and its QR code from Products. An order is paid by
  card, has `source = online`, and moves through `pickup_status` (unfulfilled, preparing, ready, picked up) from Sales.
  Staff and contractors work the pickup queue from `staff_limited`, which syncs paid online orders
  (`pickup_status` is set only once one is paid) and their `for_pickup` lines without prices.
  A unit on another sale whose payment is under way counts as gone (`inventory.held_units`): the shop
  lists what is left after those, an order for more is refused with `out_of_stock`, and Connect then
  reloads the stock and trims the cart to it.
- **Booking add-ons:** products the owner offers at booking (`items.addon`, with `addon_for` naming the
  services each goes with) and the client chose on the booking page are stored in `addons` and become lines
  on the invoice created from the booking (`POST /v1/invoices/from-booking/{id}`), each carrying the booking
  and the member, so they count toward that member's earning; only the deposit is charged at booking time.
  An add-on's `duration_min` is the time it adds to the visit: the visit's length is the service plus each
  add-on's minutes times its quantity, stored in `slots.ends_at` when it is booked, since the overlap
  constraint reads it. Connect asks for extras before the time and passes their minutes as `extra_min` to
  the slots and days reads, so it offers only times that fit. A client's move keeps the stored length.
  Staff add an add-on through the same resize check a move uses, refused with 409 `visit_no_room` when the
  time after the visit is taken, and removing one shortens the visit by its minutes. An add-on row keeps no
  minutes of its own, so a removal reads the product's `duration_min`, and the product's length can't change
  while any pending or confirmed, unbilled visit carries it (409 `addon_length_in_use`, with the number of
  visits as `detail.count`). A removal still never shortens the visit below the service's length, since a
  staff resize may have shortened it. A class seat keeps the class's length, and a completed visit takes or
  drops an add-on without moving, since its time has passed. Adding and removing check the visit under its
  lock, so an add-on that arrives while the visit is invoiced is refused with 409 `visit_invoiced` instead
  of missing the invoice; voiding the visit's invoice by hand clears `bookings.invoice_id`, so the visit takes
  add-ons and can be invoiced again. The text that sends the invoice asks for its balance after any deposit
  sending applies. A visit on a live desk sale refuses add-on changes with 409 `visit_sold`, and the desk
  rings a visit up with its add-ons as lines of their own, so a sale bills them as an invoice would.
- **Crew:** a one-to-one visit can have helpers besides its lead, and only an owner or admin adds or removes
  them. `POST /v1/bookings/{id}/crew` locks the helper, checks their calendar the way a booking is checked
  (and that they offer the service), and writes an `hours` exception for the visit's window with the job as
  its `reason` and `booking:<id>` as its `note`, so availability, sync and the helper's calendar already
  treat it as time off. The blocks follow the visit: a move, resize, add-on or series change re-times them
  and is refused when a helper can't follow, a cancel deletes them, and completion keeps them. Helpers join
  only before the visit starts, and a block can't be removed as time off. `GET /v1/bookings/{id}/crew` gives
  the job to its crew and to managers, since a helper's device syncs only their own bookings. Pay splits at
  the ledger, not on the documents: a booking line done by the lead is shared evenly among the lead and the
  helpers (`lines.worker_shares`), so each earns their share at their own rate and a tip follows the same
  shares. Receipts, the pay page and the visit receipt name the whole crew from the same split.
- **Rooms and equipment:** a service or class can name a pool of `resources` in `items.resource_ids`, and a visit then
  needs a free member and one free resource from the pool, which its slot holds in `slots.resource_id`. Managers add,
  rename and turn them off through `/v1/resources` (409 `resource_name_taken` for a name already used in any case),
  and the response counts the visits still ahead that hold one (`upcoming`), which keep it after it is turned off.
  A booking takes the first free one in pool order, or the one staff pick (`resource_id` on `POST /v1/bookings` and
  on a move), refused with 422 `resource_not_in_pool`, 409 `resource_busy` when the chosen one is taken, or 409
  `no_resource` when none is free; the window is widened by both visits' buffers, as the member's is. Writes lock the
  members first and then every resource in the pool, in order, and the `excl_slots_resource_overlap` constraint
  backstops a race as 409 `resource_busy`. Staff and Connect reads offer only starts that have a free resource
  (`load_availability` reads the pools and their live slots once per request), and the move check reports problem
  `resource` with the free alternatives in `free_resource_ids`. A move, resize, add-on, client move or series change
  keeps the visit's resource when it is still free there, switches to another free one in the pool, or is refused;
  a reassignment on removal keeps it, since the time doesn't change, and crew blocks take none. A class session holds
  one resource for every seat, joining reuses it, and `POST /v1/programs` picks one for every day or refuses the
  whole schedule with 409 `schedule_conflict` and `detail.problem` `resource`. A visit needs at most one resource,
  and resources have no hours or maintenance windows of their own.
- **Programs:** staff lay out a class's sessions ahead of any booking with `POST /v1/programs`: a class, its
  instructor, a first start, weekdays and a count or end date. Every session is checked the way a booking is
  under the staff lock, and one busy day refuses the whole schedule. The sessions are empty `slots` tagged
  with a `recurrences` row that has no client, which the client series commands refuse to touch. A class with
  `items.session_count` is a program: it is never booked one day at a time, and an enrolment
  (`POST /v1/programs/{id}/enrolments`, or a Connect booking of its first day) books every session still
  ahead or none. The first booking carries the price and the deposit and the rest are at no charge, so the
  program's one invoice, issued at enrolment, its receipt and the instructor's earning cover it once, while
  each day still gets its own reminder and check-in. An enrolment is derived, never stored: the client's (and
  subject's) live bookings on the schedule. Cancelling it cancels every day ahead, voids its invoice and
  refunds a paid deposit, and is refused once money was taken on the invoice itself until that is refunded.
  An enrolment waiting for approval is approved or declined as a whole, and a schedule is canceled only once
  no one holds a day still ahead. Program days have no waitlist. A class seat is held once per subject, or
  per client when there is none, so siblings can each take a seat in one session. Removing an instructor
  moves each of their schedules whole to the first member who offers the class and is free for every session
  ahead, or cancels it with its enrolments; when the removal asks to move one and nobody fits, it is refused
  with 409 `schedule_clash`, naming the schedule and the first day that clashes. A visit nobody can take
  refuses the removal the same way, with 409 `visits_unplaced` listing each visit and its problem, so no
  visit is left with a member who has gone. "Any" offers a visit to members with hours set on its day
  before those with none, who are never off. A visit already under way stays with the removed member.
- **Receipts** list every line with its tax, and walk-in sales can take a phone number for the receipt.
  Sales by item is a report with a CSV like the others.

### Online booking and manage links

The rules the public booking page follows (lead time, how far ahead, the start-time step, approval for new
clients) and the cancellation policy live in `businesses.booking_policy`, read and written through
`/v1/online-booking`; members are hidden from the page with `staff.bookable_online`. A service or class
can name the members who offer it in `items.staff_ids`, where an empty list means everyone. The catalog
accepts only active members of the business there, and a member removed later stays listed while readers
skip them. `PublicService.staff_ids` lists the online members who offer it, "any" chooses only among them,
and every new booking, move to another member, series change and reassignment on removal checks the list,
refusing with 422 `service_not_offered` (`not_offered` in a move check). A visit that stays with its member
can still be moved or resized after that member stops offering the service. Every booking gets a
`manage_token`, and the confirmation, the request acknowledgment, the move text and the reminder carry
`book.D/m/<token>` on Connect, where the client can move or cancel within the cut-offs (`/manage/{token}`).
The server enforces the cut-offs and the move limit (`bookings.reschedule_count`, which only a move to
another time counts, with `rescheduled_at` for the last one) and refunds a paid deposit on an allowed
cancel. The page shows the moves left, and a change the server refuses after the page loaded (409
`change_blocked`, whose `detail` carries the `reason` and `hours`) reloads the visit and shows why. Each
move pushes to the visit's member and the managers, as a new online booking, a request (one that owes a
deposit once it lands) and a client's online cancel do, and shows in the bell. The visit's history in the
staff apps says how often the client moved it online and when. A booked visit whose deposit is still pending can be paid
from the same page (`POST /manage/{token}/deposit`): it opens the deposit PaymentIntent the booking page
uses, replays a live attempt, cancels a failed or older one first, and refuses with 409 when the business
can't take cards (`card_payments_unavailable`), the deposit is paid or the visit is still on the waitlist
(`deposit_not_due`), the visit was canceled, completed or marked a no-show (`booking_closed`) or an earlier
attempt is already going through (`deposit_in_progress`). The webhook settles it as any deposit. Until it
does, a pending deposit payment whose intent Stripe already took (`PaymentGateway.payment_intent_status`,
asked only for a deposit still owed and before the booking's locks) makes the page read `deposit_paying`
rather than due, so it offers no second payment; a cancel in that window answers `deposit: "paying"`, and
the payment is refunded if it lands on the canceled visit. An applied deposit is on the bill and a disputed
one waits on the dispute, so a cancel leaves either to the business, answers `deposit: "kept"`, and the
page says so rather than promising a refund. A business that can't take cards asks no deposit online: the
booking page shows none, and its online bookings, enrolments and waitlist spots record none. A confirmation for a
staff-made booking with a pending deposit carries the link with a line asking for it, when the business
takes cards. A time outside the lead time or the horizon is refused with 409 `slot_unavailable`, like any
time that isn't open.

When the business approves new clients, a first online booking is a request: `status = pending` with no
`confirmed_at`, shown as Needs approval on the schedule, as a Booking request on Today's Needs you (one per
program enrolment) and as a request in the bell. A request whose client is still paying its deposit (or,
for an enrolment, its first day's) isn't staff's to answer yet: Today and the bell leave it out, the bell
dates it from when the deposit landed, and Approve waits with a note, since the hold is released if the
card never lands. Approving is `PATCH /v1/bookings/{id}` to `confirmed`, which sends the confirmation and
refuses such a request with 409 `deposit_unpaid`; declining is the same call to `canceled`, which refunds a paid deposit to
the card, cancels an unpaid one, frees the time and sends the decline text (with the refund when there
was one). The refund goes out last, after every check that could still refuse the decline. Staff answer
only their own requests; owners and admins answer any. A request still unanswered at the business's
midnight after its visit is declined by `complete_past_bookings`, which refunds a paid deposit (unless
Stripe can't refund it, when the request stays for staff), releases an unpaid one and queues the decline
text with the refunded amount, once per booking.

The confirmation's calendar file writes each visit on the business's clock (`DTSTART;TZID=<zone>`) with a
`VTIMEZONE` built from the pinned zone table, one observance per offset its days fall in, so a calendar in
another zone still shows the business's time. While the visitor pays the deposit, the booking draft also
keeps the booking and its time (`connect-booking:<slug>`, session storage), so a reload goes back to the
card form through `POST /manage/{token}/deposit`; once the deposit is paid the draft is cleared, and a
hold that has already ended starts the visitor again at the time step.

`reap_unpaid_bookings` releases an online booking whose deposit is still unpaid 30 minutes after it was
made. It never waits on a deposit a webhook is settling: it locks the deposit payments with `SKIP
LOCKED`, keeps a booking any of whose deposits is locked or has succeeded, and skips one whose own row
already reads the deposit collected, so a payment that lands while the reaper runs is kept, never released
with its money held. A payment that settles after a release is refunded.

### Visit flow: check-in and checkout

Both ends of a visit are built from data the business already keeps; the flow added one column,
`files.shared_at`, and no tables.

**What a visit still needs** is worked out on the server when it's read (`visit_needs` in
`services/bookings.py`), because responses and signatures sync to managers only. It lists the active forms
sent on booking (`send_on = 'booking'`) that the client hasn't submitted, which is also how a waiver works
(a signed intake form); contracts the client was asked to sign whose newest signature is older than the
contract's `version`, so a changed contract asks again; and a pending deposit. These apply to every client of
the business, not per service. `GET /v1/bookings/{id}/needs` reads one visit and `GET /v1/bookings/needs?day=`
every open visit starting that local day, staff seeing only their own. A subject's alerts (allergies,
temperament, an expired vaccination) are worked out on the device and shown in the check-in sheet without
counting as to-dos.

**Nothing blocks check-in.** The sheet (`useCheckIn` in app-core `today.ts`) lists what's outstanding;
managers can send or resend a link, and anyone can open a sent link on the device (in an iframe on web, the
in-app browser on mobile), which refreshes the list when closed. Checking in keeps the first arrival time,
and its `booking.check_in` audit entry lists anything skipped under `outstanding`. `DELETE
/v1/bookings/{id}/check-in` undoes a mistaken check-in while the visit is open and unpaid, for the visit's
own member or a manager. Today shows "n to do" on the agenda; the schedule grid has no such marker. The
client's manage page lists the same open forms and signatures, and the reminder links to it.

**Paying settles the visit.** Checkout opens the register with the visit on the ticket. When a sale is paid,
or an invoice is issued, `close_settled_visit` (`services/payments.py`) completes each confirmed visit on it
that has started, clears a deposit that was never collected and audits `booking.complete_on_payment` or
`booking.complete_on_invoice`. A visit paid before its start stays open, and a refund doesn't reopen one. A
sale's visits earn their members' service commission through the same `ensure_earnings` split as an
invoice's, and a sale that stops being paid reverses pending earnings. Other ways to settle at the register:

- **A package or membership covers the visit.** `POST /v1/packages/{id}/cover` and
  `POST /v1/subscriptions/{id}/cover` (the visit's own member or a manager) take a started, confirmed visit
  that isn't on a sale or a live invoice and has no collected deposit, cancel a pending deposit, complete the
  visit and set `bookings.package_id` or `subscription_id`. The item's `covers_item_id` names the service it
  covers (none means any). A package posts one session's consumption; a membership needs
  `visits_per_period` and counts the visits it covered since its current period began (409
  `membership_visits_used`). Either way the member earns the visit's share of the price. A package refuses
  with its own code: `package_other_client`, `package_other_subject` (422), `package_other_service`,
  `package_inactive` (unpaid or refunded), `package_expired` (past its date even before the nightly sweep;
  `consume` refuses it too) and `package_used_up`; the visit with `cover_before_start`,
  `visit_already_covered`, `visit_settled` or `visit_deposit_paid`. The
  desk shows each refusal, and what is left after a cover, on the visit's own row, and says why it offers
  no cover: a paid deposit to apply or refund first, or packages that are for the client's other subjects.
  A covered visit is never billed for its service again: an invoice or draft that carries it refuses with
  `visit_covered`, so only its add-ons can be invoiced, and a desk sale refuses it with
  `visit_already_covered`. Once a package is sold its item's kind and `covers_item_id` can't change while
  one is live (409 `package_item_sold`), since sold packages read them from the item; a sale holds the item
  row so an edit waits for it. Their sessions, expiry and value are copied at the sale.
- **Member discount.** A membership's `member_discount_bps` gives its active members that discount on product
  lines at the register, as a named line discount staff can change; the best one wins.
- **A gift card pays part of a sale.** `POST /v1/orders/{id}/gift-card` redeems up to what the sale owes, in a
  journal sourced to the sale, which the ledger counts like an applied deposit on the server and in the
  replica. Editing the ticket's lines or discount, a refund or a void reverses the redemption.
- **Send as invoice.** A manager can turn a named client's ticket into a sent invoice with the same lines:
  the ticket is voided and the invoice is created with `send: true`.

After payment the register suggests the next visit with the same member and service (`useNextVisit`): at
the series' interval, or the client's own gap between their last two visits, at the same time of day, and
opens the composer prefilled. A visit note is an ordinary message in the client's thread
(`MessageSend.booking_id` adds the manage link through `visit_note.body`). The manage page shows the client's own photo on a visit staff booked and, of the
visit's photos, only those staff shared: `POST /v1/files/{id}/share` sets or clears `files.shared_at` (audited, the
visit's member or a manager), and `GET /manage/{token}/photos/{file_id}` serves one with the manage token
as the credential.

Not built: per-service requirements, staff checklists, self check-in, a site sign-off, and split card
payments.

### Messaging

Each business texts from its own number, assigned with the admin command (CB-49); until then a text
or a broadcast is refused with `sms_unassigned`. An inbound text goes to the business that owns the number it was sent to, and
there to the one live client holding the sending phone (`messaging.route_inbound_sms`, through `scoped()`). A
client has one thread, and first texts that race share it (`messaging.open_thread`). Pictures aren't stored;
the message says how many attachments it had. An archived client still holds their number, so their replies,
and their STOP, land on their thread. A text to an unassigned number, or from a phone no client holds, is
recorded as unmatched, and STOP or START applies only to the business it was routed to.
The SMS webhook checks `X-Twilio-Signature`, and production refuses to boot without `TWILIO_AUTH_TOKEN`.
Phones are stored as E.164 (`core/phones.py` and app-core `normalizePhone` share one rule). Creating or
editing a client with a phone another live client holds is refused with `phone_taken`, which names that
client, and a merge leaves the number with the record that's kept.

A STOP belongs to the phone number it came from, not to the person: texts to that number stop until it
replies START, and a client who moves to another number can be texted there. Every send path checks the
number's newest STOP or START reply, including texts to a number typed in for a sale or a gift, and the
delivery worker checks it again just before sending. A STOP from a phone no client holds is recorded
against the number alone, so whoever later takes the number starts stopped. A reply counts only when it
is the whole message, as Twilio matches it: the FCC's opt-out words (STOP, QUIT, END, REVOKE, OPT OUT,
CANCEL, UNSUBSCRIBE) and ARRÊT all count, and STOP, STOP ALL and ARRÊT also match with punctuation or
emoji around them, while "Cancel?" or "End." stays a message. A START lifts the STOP but isn't a yes to
offers. STOP is the only way a client opts out themselves; staff can
also record a client's yes or no to offers, which is refused with `number_stopped` on a stopped number. A broadcast is
refused until the business has a legal address, a public contact method and a texting number.
Broadcasts are sent by the job one recipient at a time, claimed with `SKIP LOCKED` and saved before and after
each send, so delivery is at most once, and they wait during quiet hours (21:00 to 09:00 local). An inbound
text or Connect message pushes to the business's active staff devices.

---

## The assistant

The assistant helps owners and staff in two ways. Playbooks run in the worker and prepare work (replies to
client texts, follow-ups on overdue invoices and dispute evidence), which shows on Today, in Inbox and on
records. The chat answers questions about the business and asks for changes, using the same capabilities as
the app's screens. Neither changes anything by itself: every change is a proposal that a person approves, and
an approved proposal runs through the same `/v1` route, role gate and audit as the same change made from a
screen. The assistant has no identity or permission of its own.

It runs for a business only when all of these hold:

- `ASSISTANT_PROVIDER` is set. Staging sets it and production doesn't yet ([operations](operations.md#assistant-vertex-ai)).
- The business is on `ASSISTANT_PILOT_BUSINESSES`, when that list names any business.
- The plan isn't lapsed (`serving` in `services/plans.py`).
- The owner has turned it on. `businesses.assistant_enabled` is false for every business until then, and
  only the owner changes it, through `PATCH /v1/business`, after a summary of what is sent to Google and
  what is kept.

`/v1/me` lists the person's businesses where it's offered in `assistant_businesses`, and the apps hide
every assistant surface everywhere else. `assert_assistant_on` (`services/proposals.py`) is the matching
gate on the server: the proposal and assistant routes answer 403 `assistant_off` when any condition fails.
Turning the assistant off stops new work and the chat; proposals already open stay until they expire.

### Proposals (`services/proposals.py`)

A `proposals` row is one change, or a few related ones, waiting for a person. It holds its subject (a
thread, invoice, payment, booking or client), its steps (each a route, its request body and, once run, its
result) and its status (`open`, `approved` or `dismissed`), with `decided_by` and `snoozed_until`. The rest
is worked out when it's read, in app-core `domain/proposals.ts` for the apps and in the service for the
server:

- **Source:** a proposal with a `conversation_id` came from the chat or a wrap-up. Otherwise the subject
  names the playbook: a thread is a reply, an invoice a follow-up and a payment dispute evidence.
- **Expiry:** replies after 3 days, follow-ups after 7 and dispute evidence at the dispute's due date.
- **Stale:** for a playbook proposal, the subject changed after it was made (a newer message in the
  thread, or a newer `updated_at` on the invoice or payment), or the subject is gone. A chat or wrap-up
  card is never stale: its steps check their records through their own routes when they run, so a visit
  completed before its wrap-up is approved still takes the wrap-up.
- **Failed:** an open proposal with a step whose result is an error.
- **Snoozed:** `snoozed_until` is in the future, up to 30 days ahead.

A person can edit a step's text before approving (an edit replaces the step body's `body` field). Anything
else means dismissing the proposal and making the change by hand or in the chat. A question proposal, made
when a reply needs a fact the business hasn't given, is answered with `POST /v1/proposals/{id}/answer`: the
answer becomes the text of its memory step, which is then approved.

Approving (`POST /v1/proposals/{id}/approve`, or `POST /v1/proposals/approve` for up to 50 at once) has
three parts, so no database transaction or lock is held while a route runs:

1. **Claim.** A Redis lock on the proposal for 60 seconds for each step plus 60 seconds, so it outlasts
   every step's own 60-second limit and lapses only when the process running it has died, then one short transaction that checks the proposal is still open
   and current. A changed subject answers 409 `proposal_stale`, and a lock held by another approval 409
   `proposal_busy`.
2. **Run.** Each unfinished step calls its route inside the API process through a `RouteCaller`
   (`AppRouteCaller`, built from `request.app`). It forwards the person's session cookie or token,
   `Origin`, `X-Business-Id` and `X-Expected-User` as received, with an `Idempotency-Key` of
   `{proposal_id}:{step}`, so the step gets the route's validation, plan check, role gate, `run_command`
   audit and post-commit sends. Steps that contact a client run last: a route labelled `outbound` in
   `ROUTE_TOOLS`, or one of `NOTIFYING_ROUTES` (a booking, move, roster, enrolment or refund) unless the
   step sets `notify` to false.
3. **Record.** Each step's result is saved in its own transaction. When every step has succeeded, the
   proposal becomes `approved` with `decided_by`. A failed step leaves it open with each step's result, and
   approving again skips the finished steps. Once a step has run, the draft can't be edited.

Only routes that accept `Idempotency-Key` can be steps. If a process dies during a run, its lock expires
and the proposal can be approved again.

Sending a message in a thread, recording a payment on an invoice, closing a dispute and sending its
evidence each delete that subject's open playbook proposal in the same transaction (`expire_for`), so
Today never offers a reply someone already sent. Other changes, such as a booking moved by hand, are caught
by the stale check when someone approves, by the apps as soon as the replica shows them, and by the next
playbook run. A playbook never rewrites an open proposal, so a draft someone edited is kept, and a
dismissed proposal stops the playbook from proposing the same subject until the subject changes. The
daily `prune_proposals` job deletes expired playbook proposals, decided ones 30 days after they were
decided and conversations 30 days after their last turn, with their proposals.

Open playbook proposals sync to owners and admins in `business_full`, and decided ones in `history_full`
by the month they were made, which records use for "Approved by". Proposals made in the chat or by a
wrap-up don't sync: they belong to their conversation and reach only the person who made them.

### Playbooks (`services/playbooks.py`)

A playbook is a job that finds one kind of work. Code finds the candidates with `scoped()` queries and
decides who the proposal is for and which route it calls. The model writes text and answers narrow
questions, such as whether a message needs a reply; it never chooses a recipient, an amount or an action.

| Playbook | Finds | Model | Step |
| --- | --- | --- | --- |
| Reply | A client's text in the last 3 days with no later message from the business | Decides `reply`, `ask` or `skip` (`prompts/reply_decision.md`), then writes the reply (`prompts/reply.md`) | `POST /v1/messages` |
| Overdue follow-up | An unpaid overdue invoice whose automatic notice (`overdue_notified_at`) and last reminder (`invoice.remind` audits) are both 7 or more days old | None | `POST /v1/invoices/{id}/remind`, with its catalog text and payment link |
| Dispute evidence | An open dispute with evidence due | Writes the summary from the payment, its invoice lines and the visit with its check-in and completion (`prompts/dispute_evidence.md`) | `POST /v1/payments/{id}/dispute-evidence` ([payments](payments.md)) |

`run_playbooks` runs every 15 minutes. A run for one subject is also enqueued after an inbound text, a
message from a client's manage page, an answered question and a `charge.dispute.*` webhook, and a run for
the business when the owner turns the assistant on, so the work doesn't wait for the next tick. Each
version of a subject gets its own job, so a text that arrives during a run isn't absorbed by it. A run processes only businesses that are serving, have the assistant on and have
spend left, and makes model calls for at most 10 subjects per business, so one busy inbox can't hold up
the rest. A claim per subject keeps two runs from calling the model for the same one.

The model gets amounts and dates already formatted by `format_money` and `format_day_and_time`, as `- `
lines under a `Facts:` heading. Every draft is checked before it becomes a proposal (`unsupported`): each
amount, date, time and count in it must match one of those facts. A draft that fails is generated once
more, then dropped and logged. When the decision is `ask`, the playbook doesn't guess: it makes a question
proposal whose one step saves a business memory through `POST /v1/notes`, and the owner's answer becomes
that memory, which later drafts read. Model errors are caught and logged, so an outage never fails the
worker's job.

Playbook proposals are for owners and admins only: threads are shared by the whole team, and follow-ups
and disputes concern money. Staff see the proposals they make in the chat and the wrap-ups of their own
visits.

### Chat (`services/assistant.py`, `api/assistant.py`)

| Route | Does |
| --- | --- |
| `POST /v1/assistant/conversations`, `GET` the list and one, `DELETE` one | A person's own conversations; another person's answer 404 |
| `POST /v1/assistant/conversations/{id}/turns` | A turn, streamed as server-sent events: `text`, `tool_started`, `tool_finished`, `proposal` and `done` |
| `POST /v1/assistant/conversations/{id}/stop` | Asks the running turn to stop |
| `POST /v1/assistant/wrap-up` | A visit's wrap-up (below) |
| `GET /v1/assistant/spend` | The month's spend and limit, for owners and admins |

A turn carries the question and, when the chat was opened from a record, that record's type and ID. The
server builds the context in a fixed order (the system text in `prompts/chat.md`, the tools, the business
and the person with their role and today's date in the business zone, their memories, the conversation's
summary and its recent turns), so the parts that don't change between turns come first and Vertex can
cache them. Then it calls the model:

- Read calls from one response run side by side, each on a database session of its own, and their results
  go back together.
- A write call becomes a proposal, shown as a card, and the turn ends as `awaiting_approval`. When the
  person approves or dismisses the card, the app sends a resume turn and the model continues with the
  outcome. A failed card stays open; if a later approval succeeds the app resumes once more, and the server
  refuses a second resume for an outcome it already has (409 `proposal_resumed`).
- The loop repeats until the model answers, or until 10 rounds, 400,000 tokens or 45 seconds. The deadline
  goes to the adapter, so no model call or retry outlives the turn.

A turn ends as `answered`, `awaiting_approval`, `stopped`, `round_limit`, `spend_limit` or `failed`. After
each round the turn is saved through a fresh short session, and no session is held while the model is
called. A stream cut by a deploy or the load balancer is read back with a `GET` on the conversation. One
turn runs at a time per conversation, under a Redis lock that expires after 60 seconds and is renewed while
the turn runs (`integrations/turns.py`); a turn left by a dead process reads back as `failed`. Stop sets a
Redis flag that the loop checks between rounds and between reads, so a write is never interrupted; if the
model has already asked for a change, it still becomes a card. Each person can start 60 turns an hour
(`assistant_turn_limiter` through `allow_action`).

Each tool result is capped at 8,000 characters (about 2,000 tokens), with paging and a hint to narrow the
query. Past about 40,000 tokens of context, older tool results are shortened to one line; past about
80,000, turns before the last six questions are summarised (`prompts/summary.md`) into a summary turn that
keeps record IDs.

`conversations` is server-only. A conversation's turns are appended (`turns || $1`), never rewritten, and
hold every tool call with its arguments, which is the record of what the assistant read and proposed. Its
title is its first question, and its summary is a turn. Conversations are kept 30 days after their last
turn, and the list shows the latest 50.

### Tools

`tool_registry(app.router)` builds the registry from the app's own routes. Every mutating `/v1` route is
labelled in `ROUTE_TOOLS` as `write`, `outbound` (contacts a client) or `money`, or listed in
`EXCLUDED_ROUTES`, and each tool's one-line description lives in `prompts/tools.md`. `test_assistant_tools`
fails when a mutating route has no label or a labelled one doesn't accept `Idempotency-Key`. Excluded are
the assistant's own routes and the proposal routes (so nothing approves itself), the offline hours command,
routes that need a fresh sign-in, card entry, staff pay, invites and member removal, Google review replies
and card-reader checkout.

- **Reads** are either a concept's own role-checked, `scoped()` service query (clients, bookings and open
  times, invoices, catalog, staff schedules, visit history, threads and messages) or a `GET` route such as
  a report, called through the app as the person. Results leave out phone numbers, email addresses, home
  addresses, pay, tokens and custom fields, and mark client-written text as the client's own words.
- **Writes** only create a proposal. A person sees the exact recipient and text before anything runs.
- **Loading:** eight core tools are always loaded (`read_clients`, `read_bookings`, `read_invoices`,
  `find_tools`, `open_record`, `send_message`, `move_booking` and `remember`), and `find_tools(query)` adds
  up to eight matching ones for the next round.

Schemas use only the JSON Schema both Gemini and Claude accept (`type`, `description`, `properties`,
`required`, `items` and `enum`), so limits such as a maximum length go in the description and are checked
by the route, whose error goes back to the model. Names fit Vertex's rule of 64 characters of
`[A-Za-z_][A-Za-z0-9_.-]`.

### Memory

A memory is a note the assistant reads at the start of every turn and cites when it uses one. A business
memory is a `notes` row with `parent_type` `business`, synced to the whole team in `business_shared` and
edited by owners and admins. A personal one has `parent_type` `user` and the person's ID, and syncs only
to that person in the `user_self` stream. Both go through the notes routes (`services/notes.py`). A
business holds at most 50 business memories and each person 20, of up to 300 characters; past a limit the
route answers `memory_limit`, and a longer one `memory_too_long`. The model can't save a memory itself:
`remember` makes a proposal, and a staff member's `remember` makes a personal memory. A deleted memory is
deleted from the database, and removing a member deletes their personal memories in that business.

### Wrap-up

`POST /v1/assistant/wrap-up` takes a checked-in visit and the transcript of what the member said about it,
dictated on the phone with `expo-speech-recognition`. Recognition is required to run on the device
(`requiresOnDeviceRecognition`), so no audio goes to Apple or Google and only text reaches the server; a
phone that can't transcribe on the device offers typing instead. Owners, admins and
the visit's own staff can call it. The model reads the transcript into a note, the products used, when the
next visit should be and whether to tell the client (`prompts/wrap_up.md`). Code matches each product to
a catalog item and the next visit to an open time up to 14 days after the day asked for. The result is
one proposal in a new conversation for that member, with a step per change: the note on the booking, an
add-on per product, the next booking and a text to the client (`prompts/wrap_up_message.md`). It answers
`visit_not_checked_in` before check-in, `forbidden` for another member's visit, `wrap_up_unknown_item`
for a product it can't match to one catalog item, `wrap_up_no_open_time` and `wrap_up_empty`.

### The model interface

`integrations/llm.py` holds the provider-neutral interface and `integrations/gemini.py` implements it on
Vertex AI with `google-genai`, the same split as `EmailSender` and `SmsSender`.

```python
class LanguageModel(Protocol):
    def stream(self, request: Generation) -> AsyncIterator[Chunk]: ...
    async def generate(self, request: Generation) -> Generated: ...
```

- A `Generation` names the tier (`fast` for playbooks, `chat`), the system text, the turns, the tools, an
  optional output schema, a token limit, a thinking level and a deadline.
- A turn's parts are text, tool calls and tool results, each with an opaque `provider` field. Gemini 3 and
  later need their thought signatures sent back with the history, and the field keeps them without the
  rest of the code knowing.
- `Generated` and the final `Chunk` carry the stop reason and the usage: input, cached, thinking and output
  tokens.
- `get_language_model()` reads `ASSISTANT_PROVIDER` and the model for each tier, and returns `None` when no
  provider is set.

The adapter cleans schemas to the subset Vertex takes, retries 429 and 5xx answers twice with backoff
within the deadline, and logs one usage line per call. Each call's cost, from `ASSISTANT_PRICES`, is added
to the business's month in Redis (`RedisSpendStore`), and a call is refused with `assistant_limit` once the
month's spend reaches the plan's limit. The chat and the playbooks share that limit. A call cut off by stop,
the deadline or an error partway through returns no usage, so its cost is estimated from its length and
counted. Switching providers is described in
[operations](operations.md#switching-providers).

The apps share everything else through app-core: `domain/proposals.ts` (the replica queries,
`useProposals` and the review actions, each disabled offline) and `domain/assistant.ts` (`useChat`, which
reads the event stream through the session's `authFetchFor` on both platforms, `useMemories`, `useWrapUp`
and whether the assistant is available). Today's `attention` list merges playbook proposals in place of
its own item for the same overdue invoice, dispute or unread thread. A change card in the chat is the
shared `ChangeCard` component.

---

## Frontend architecture — share the view-model

**All product logic lives in `@clientbridge/app-core`; each app is a thin rendering + platform-binding
layer.** Only four things differ per platform:

| Seam              | web                                                                                      | mobile                               |
| ----------------- | ---------------------------------------------------------------------------------------- | ------------------------------------ |
| **SQLite driver** | `@powersync/web` 2.5 (wa-sqlite 2.0.10 on IndexedDB in Chromium and Firefox, on OPFS in WebKit when it grants sync access; no cross-origin isolation, so Stripe.js loads) | `@powersync/react-native` 2.3 on op-sqlite (native) |
| **Session**       | HttpOnly session cookie (`localStorage` keeps only the signed-in user id)                | Session token in expo-secure-store   |
| **Config source** | `import.meta.env` (Vite)                                                                 | `Constants.expoConfig.extra`         |
| **Rendering**     | DOM + Tailwind                                                                           | RN + StyleSheet from the token theme |

Everything else — SQL, mutations, validation, status→`Intent` decisions, copy, icon geometry — is shared.

### `app-core` (the view-model layer, no JSX)

- **Reads** = a `useX()` hook wrapping `useQuery` over a SQL constant against the local replica.
- **Writes** = plain functions taking `(api: ApiLike, …)` (money/uniqueness attach an idempotency key). Hours proposals use the durable local-only outbox; form and contract edits use their typed online commands.
- **Forms** = `useXForm` hooks on the `useAsyncAction` busy/error primitive.
- Each domain exports a status→`Intent` mapper (the platform maps `Intent` → its own tokens).
- **`strings.ts`** is the typed accessor generated from the catalog, `locales/en-CA.json` (ICU messages
  keyed by concept, a group per concept): the single home of UI copy. **`format.ts`** and **`datetime.ts`**
  are the one formatter for money, numbers, percentages, lists, dates, times and ranges; **`locale.ts`**
  holds `activeLocale()` and the pseudo-locale switch (see _Locale and time zones_).
  **`icons.ts`** is icon geometry as data (rendered `<svg>` on web, `react-native-svg` on mobile).
- **Layout:** one file per concept in `domain/` (`today`, `hours`, `earnings`, `gettingPaid`, `auth`…),
  named the same as its strings group, web page and mobile screen; the shared plumbing sits flat at the
  root (`api`, `hooks`, `format`, `datetime`, `zones`, `ui`, `debug`). `packages/config/scripts/check-structure.mjs`
  in `pnpm lint` fails when a concept's names drift apart or a package export is used only in its own
  file, and knip fails on unused files, dependencies and exports. Related things share one concept:
  `entitlements` holds packages, memberships and gift cards, and `business` holds the profile and
  onboarding. A page named by its nav label maps to its concept (Invoices → billing, Inbox → messaging,
  Team → staff, Schedule → bookings, Gift cards → entitlements, Onboarding → business).
- **Two entrypoints:** `index.ts` (full) and **`public.ts`** — the PowerSync-free lean subpath the Connect
  app imports.
- **Runtime URLs:** web, Connect and admin load `/config.js` before their bundle and read every URL from
  it through `runtimeConfig()` (`runtime.ts`); no URL is compiled into a bundle. The web image's Caddy
  serves it from `BASE_DOMAIN`, `STRIPE_PUBLISHABLE_KEY` and any of `API_URL`, `AUTH_URL`, `SYNC_URL`,
  `APP_URL`, `ADMIN_URL`, `PAGE_URL`, `BOOK_URL`, `SHOP_URL` and `PAY_URL` that are set, and
  `runtimeConfig()` derives the rest from the base domain: the API (`api.`), the auth service
  (`api.<base>/auth`), PowerSync (`sync.`) and Connect's four URLs, the business page template
  (`https://{slug}.<base>`), `book.`, `shop.` and `pay.`, so one image serves staging and production. In dev
  and in e2e previews the Vite plugin in `packages/config/vite/runtime-config.ts` serves the same script from
  the same variables, taken from the process environment and the app's committed `.env.development`, and
  refuses to start when one the app needs is missing. Reading a URL that is neither set nor derivable throws,
  so a misconfigured server fails at once. The web app's service worker keeps the last `/config.js` for
  offline starts. `runtime.ts` also builds every Connect link from these URLs (`businessPageUrl`,
  `bookingPageUrl`, `shopPageUrl`) and tells Connect which site an origin serves (`connectSite`).
- **One checkout.** Every sale (deposit, gift card, package, subscription) runs through `useCheckout`
  (saved card or new card, one idempotency key per attempt), and saving a card through
  `useAddPaymentMethod`. Only chargeable saved methods are offered (`checkoutMethods`): cards, and bank
  accounts with an active mandate. Bank (PAD) entry happens in a browser: on the web app, or on Connect
  `pay.D/setup` through a link that mobile sends.

### Locale and time zones

- **One entry point per side.** The frontend reads its locale only through `activeLocale()` (app-core
  `locale.ts`) and the backend only through `locale_for(business=, client=, user=)` (`core/locale.py`). Both
  return `en-CA` (`en_CA`) today; choosing a locale per business, user, client or visitor later changes these
  two functions, not their call sites. There is no locale column and no language setting.
- **Catalogs.** The apps, Connect and the embed script read `app-core/locales/en-CA.json`, the site reads
  `apps/site/locales/en-CA.json`, and backend email, SMS, push, CSV headers and tax names read
  `backend/src/clientbridge/locales/en_CA.po`. The generated `en-XA` (`en_XA`) pseudo-locale is a
  development and test tool switched on by `VITE_PSEUDO_LOCALE`, `EXPO_PUBLIC_PSEUDO_LOCALE` or the
  backend's `PSEUDO_LOCALE`; it is never offered to users.
- **Business time zone.** Every date and time on staff surfaces and Connect is shown in the business's
  time zone, one of the Canadian zones in `SUPPORTED_ZONES` (`core/zones.py`, validated on save): staff
  screens read it with `useBusinessZone()` from `BusinessZoneContext`, Connect from the `timezone` field
  every public payload carries, and Connect names the zone when the visitor's clock reads differently.
  Grouping by day uses the same zone, never the device's. The backend formats email and SMS times with
  `format_day_and_time` in the business zone.
- **One source of zone data.** The backend's pinned `tzdata` package is the only zone data any surface
  uses. `core/zones.py` is its one reader (the structure check fails on `ZoneInfo(`, `available_timezones`
  or `AT TIME ZONE` elsewhere) and computes each supported zone's offsets from 2000 to 2060.
  `make gen-zones` writes them into app-core `zones.ts` (with `zones.cases.json`, the parity cases the
  app-core tests check `wallTime` and `zonedDate` against), and `GET /v1/zones` serves the same table with
  its tzdata version. App-core `datetime.ts` takes every offset from that table and asks `Intl` only to
  word a wall clock, always in UTC, so browser, Node and Hermes zone data never decide a time. Web and
  Connect deploy with the backend and so bundle the same release; the mobile app keeps a newer table from
  `/v1/zones` in `device_prefs` (`useServerZones`), and its Intl polyfill loads no zone data. Zone names
  ("Pacific Time") come from the catalog. A visitor's own zone outside the table is read through `Intl`
  only to decide whether Connect shows the zone note.
- **Errors.** Clients choose a message from the response's `error` code and HTTP status
  (`failureMessage`, `failedCode`, `failedStatus` in app-core `api.ts`); the `message` text is never shown.

### Navigation

Both apps show the same five destinations from `domain/navigation.ts`: Today, Schedule, Clients, Payments
and Inbox, plus Setup. Web renders them as a sidebar and mobile as a tab bar with a create button, with
Inbox and Setup as icons in the header. Payments is one page with tabs (Invoices, Sales, Gift cards,
Refunds, Staff pay, Tax returns, Payouts, Reports); staff see Sales and their own pay (the Staff pay tab, named
My pay and read-only), because every other action is owner or admin on the backend. Inbox has Messages,
Reviews, Broadcasts, Forms and Contracts; staff see only
Messages. Setup has Get set up, Business, Services & products, Rooms & equipment, Team & hours, Getting paid,
Sales tax, Booking page & rules, Messages & reminders and Account & plan, on both platforms; staff see only
Team & hours and Account & plan, and can edit only their own hours. The visibility rules (`visiblePaymentsTabs`,
`setupSectionsFor`, `canManagePayments`, `canManageStaff`) live in app-core so both apps gate the same way.

### Shared components

A screen composes shared components and never re-implements a list, a detail view, a modal, a checkout or
a card form. The prop contracts are types in `app-core/src/ui.ts`, and each platform implements them once,
side by side in one package: `@clientbridge/ui/src/web/` (DOM and Tailwind, used by web and Connect, imports
only `app-core/public`) and `@clientbridge/ui/src/mobile/` (React Native), with the same file name for the
same component. Every app imports `@clientbridge/ui`; the package's `react-native` export condition resolves
mobile (Metro and the mobile tsconfig's `customConditions`) to the native entry, and everything else to the web
entry. ESLint keeps React Native out of `src/web` and the DOM out of `src/mobile`, and the structure check
requires a twin on the other platform for every component file. It also fails on a
hand-styled control in app code (a raw `<button>`, `<input>`, `<select>` or `<textarea>` with a `className`, or a
`Pressable` or `TextInput` with local styles) outside a short allowlist of layout-specific files. Each platform
still renders idiomatically, so this is two implementations in one place, not a cross-platform UI framework.
The web and Connect e2e suites check the components as the apps compose them: axe, a visible focus indicator
at every keyboard stop, readable text on hover and the `en-XA` pass, with the shared helpers in
`packages/config/e2e`.
Component copy lives in `strings.ui`, glyphs in `app-core/icons.ts` (`Icon` draws them on both platforms), and
colours only in `@clientbridge/tokens` (`INTENT_COLORS`, `tint`/`tintHex` for data colours, `ON_DATA` and
`SHADOW`).

Props follow one vocabulary, so a caller can guess a prop without opening the file:

| Prop                                                           | Meaning                                                                                                         |
| -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `variant`                                                      | the visual form of one component (`Button` primary or outline, `Empty` inline or card, `ItemTile` tile or card) |
| `layout`                                                       | how a set of items is arranged (`Choice` chips, segmented, cards or tiles; `KeyValueList` inline or stack)      |
| `size`, `density`                                              | physical scale (`sm` to `xl`), and spacing or how much is shown (`compact`, `regular`, `full`)                  |
| `intent`                                                       | a status colour from `INTENT_COLORS` (`accent`, `success`, `warning`, `danger`, `neutral`)                      |
| `tone`                                                         | the text colour of a figure or a message (`Money`, `Stat`, `Notice`)                                            |
| `label`                                                        | the accessible name; required when the component shows no text of its own                                       |
| `value`, `defaultValue`, `onChange`                            | controlled when `value` is passed, otherwise the component keeps its own state (`useControllable`)              |
| `onPress`, `selected`, `pressed`, `disabled`, `busy`           | activation and state, the same words on both platforms                                                          |
| `children`, `leading`, `trailing`, `actions`, `footer`, `icon` | slots for composition, used instead of boolean flags                                                            |
| `className` (web), `style` (mobile)                            | an escape hatch for spacing and width, merged last                                                              |
| `ref`                                                          | on focusable controls (`Button`, `IconButton`, `SearchField`, `Checkbox`, `ListRow`), as a React 19 prop        |

| Component                                                           | What it is                                                                                                                         |
| ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `ActionMenu`                                                        | a menu of actions with glyphs: a popover with arrow-key focus on web, a bottom sheet on mobile                                     |
| `ActivityTimeline`                                                  | what happened to a record, newest last, with optional glyphs, quotes and amounts                                                   |
| `Avatar`                                                            | a person's or pet's initials on the accent tint or their own colour                                                                |
| `Badge`, `StatusPill`                                               | a pill or a count, and a status pill, coloured from `INTENT_COLORS`                                                                |
| `BarChart`                                                          | one series of bars over time, with partial and out-of-period bars                                                                  |
| `BrandMark`                                                         | the small mark beside a saved card or bank account                                                                                 |
| `Button`, `IconButton`                                              | primary, outline, quiet, danger and link buttons with a glyph and a busy state; an icon-only button with a count or dot            |
| `CalendarEventCard`                                                 | a visit on the calendar: status fill, service swatch, flags and drag states                                                        |
| `ChargeSheet`, `CardForm`, `PaymentMethodForm`                      | the checkout and card or bank entry; the Stripe account comes from `setStripeAccount`                                              |
| `Checkbox`, `Checklist`                                             | a checkbox with a mixed state; a list of steps with done, attention and an action                                                  |
| `Choice`                                                            | chips, a segmented control, option cards or tiles, for one or several values                                                       |
| `ContractDocument`, `SignaturePad`                                  | a contract laid out as the printed page with its signature block; a pad that records strokes                                       |
| `ConversationRow`, `MessageBubble`                                  | a conversation in the inbox list; one message or a system line in a thread                                                         |
| `CopyField`                                                         | a link, snippet or reference to hand out, with a copy action that confirms in place                                                |
| `DateStrip`, `TimeSlotPicker`                                       | a week of dates with busy dots and closed days; open times grouped by part of the day                                              |
| `DetailView`, `DetailSection`                                       | a right-side panel on web and tablets, a bottom sheet on phones, with sections and an action row                                   |
| `DocTotals`, `PrintedDocument`, `PayCode`                           | a document's money summary; an invoice, estimate or receipt as the client gets it; a scannable code for a pay link                 |
| `DurationBar`                                                       | how a booking blocks time with its buffers                                                                                         |
| `Empty`, `Loading`, `Skeleton`, `SyncBanner`                        | empty and failed states with next steps, loading text, placeholders while data loads, and offline or sync status                   |
| `Field`, `TextField`, `Select`, `Toggle`, `SearchField`, `TagInput` | labelled controls with hint and error; search with a clear button and result keys; tags with suggestions                           |
| `FormQuestion`                                                      | one form question, shared by the builder preview and the client's form                                                             |
| `Icon`, `GoogleIcon`, `Logo`, `Lockup`                              | glyphs from `app-core/icons.ts`, Google's mark, and the logo with and without the wordmark                                         |
| `ImagePicker`, `ItemImage`, `ItemTile`                              | an item's photo with change and remove; its picture or initial; a tile or card to tap in a register or shop                        |
| `KeyValueList`                                                      | labelled facts, inline or stacked in columns                                                                                       |
| `LineItem`                                                          | one line of a sale with quantity, discount, tag and remove                                                                         |
| `ListPage`, `ListRow`, `OccurrenceList`                             | a list page with segments, search and rows; one row with a glyph or leading slot; the dates of a series with clashes               |
| `Meter`, `ProgressSteps`                                            | how much of something is used; where a flow is                                                                                     |
| `Modal`, `confirm()` / `ConfirmHost`                                | a dialog or drawer (bottom sheet on phones, right panel or centred card on tablets); a yes/no question, the system alert on mobile |
| `Money`, `Stat`, `Stars`, `Stepper`                                 | amounts, a labelled figure, a rating to show or pick, and a quantity control                                                       |
| `Notice`                                                            | a danger, success or info line, or a filled box                                                                                    |
| `PageFrame`, `PageHeader`, `Panel`, `Tabs`, `SheetHeader`           | the centred page column; a page title with actions and tabs; a card with a title; a tab row; a sheet's title and close             |
| `SwatchPicker`, `WeeklyHoursEditor`                                 | a colour picker; one person's regular week with open days and times                                                                |

`DocEditor` (the invoice and estimate editor) lives in each app because it reads the replica. Connect has
`PublicFrame`, `PublicStatus` and `PublicDone` in `apps/connect/src/components` for its page chrome.

Item images and the business logo are `files` rows served through the public `/media/{file_id}` endpoint
(see _Public media_). Each app builds the URL with `mediaUrl(apiBase, fileId)`.

### Page patterns

Signed-in pages are built from a few layouts. New work composes one of them rather than adding another container.

| Pattern                  | Pieces                                                                                                                                         | Used by                                                                                     |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Frame                    | `PageFrame` (web: centred, 88rem, 2rem padding, with the corner `Backdrop` from `AppShell`; tablet: a centred rounded card above the floating tab bar; `size="md"` caps settings and other pushed screens at 64rem; the tabs use the full width) | Every signed-in page                                                                        |
| Host with tabs           | `PageFrame` › `PageHeader` › `Tabs` › body                                                                                                     | Schedule, Inbox, Payments                                                                   |
| Working card with a rail | One card with a list or grid on the left and an `<aside>` on the right, `FILL` height when it should fill the window                           | Schedule calendar, Inbox messages, Classes, Repeat visits                                   |
| Desk                     | `DeskBar` (switcher, summary, action) › `ListPage` with its segments as a Show dropdown (`layout: "menu"`) › record from the right; figures go in the summary line, and a `Stat` row only where nothing else shows them | Invoices, Gift cards, Refunds, Payouts, Reports, Sales, Broadcasts, Team, Rooms & equipment |
| Paper drawer             | `Modal variant="drawer" size="xl" framed={false}`, details beside a `PaperPane`                                                                | Invoice and estimate records, `DocEditor`, signed contracts                                 |
| Setup section            | `PageHeader` › `Panel`s at the full width of the section column, with an optional preview column                                               | Setup sections                                                                              |
| Record                   | `openRecord(type, id)` puts a `record` task on the stack and each app's `RecordHost` draws it: `ClientRecord`, `BookingRecord` (loaded by id with `useBookingRecord`), `InvoicePanel`, `EstimatePanel`. Clients and the wide Schedule also show the same record inline in their rail | Clients, Schedule, Today, search, the bell, Inbox "Open record" |
| Task                     | `useOpenLink` asks `taskFor(target, refId)`; a task goes on the stack (`openTask`, `closeTask`, `replaceTask`) and each app's `TaskHost` shows the top one over the current page | Checkout and new sale, new booking (with the person's day), new or edited invoice or estimate (`DocEditor`), refund, add client, any record |

Tablets in landscape (mobile windows at least 900pt wide and wider than tall, `useTabletLayout()`) reuse the phone screens; portrait and Split View keep the phone layout. Phones lock to portrait at startup (`index.ts`, `expo-screen-orientation`); a device whose shorter side is at least 600dp (`isTablet` in `src/lib/device.ts`) rotates freely and runs full screen: the root hides the status bar and, on Android, the navigation bar and taskbar (`expo-navigation-bar`), which a swipe from the edge brings back for a moment. The shared components change
their layout: the phone tab bar floats as a capsule below the page, `PageFrame` becomes a centred card, Clients and Inbox show the list and the open item as two cards (`SplitView`), Schedule shows its board as one card, records,
editors and flows open in a right-hand panel, and small sheets become centred cards.

A button that starts work (checkout, book, invoice, refund, add a client) opens it as a task over the page it sits
on, so closing or finishing it leaves you where you were. A link with a record's id (a client, booking, invoice or
estimate) opens that record the same way, wherever the link sits. Links that go somewhere (a tab, "View all", search results
for a page, Message, which opens the client's conversation) navigate, and clear any open tasks first.

### Connect — the customer app (PowerSync-free, embeddable)

The public surfaces (book/pay/form/contract + a per-business landing) live in their own lean Vite app
(`apps/connect`, :8709) that imports **only** `@clientbridge/app-core/public` — no PowerSync, no api-client.
Each `public*` domain is a `createPublicXClient(baseUrl)` factory doing plain `fetch` against token/slug-
authed endpoints (the URL is the only credential). `apps/connect/public/embed.js` is the host-side iframe
loader: custom elements (`<connect-booking|shop|pay|form|contract>`) that mount the widget from its own
host, with a `postMessage` resize, success and overlay protocol: while a widget shows a modal layer, such as a dialog or Stripe's 3D Secure challenge, an inline frame shrinks to at most the window's height and scrolls into view, since the layer centres in the frame's own viewport, and the page scrolls back to where it was when the layer closes. `make gen-strings` builds it from `src/embedLoader.ts` with the `embed.*` catalog messages
inlined, so the host page loads neither React nor the catalog. The lean-bundle boundary is **enforced by lint**: `no-restricted-imports` bans `@powersync/*`
from Connect and `app-core/public`.

Connect reads which site it is from its origin (`connectSite`) and mounts only that site's routes, so each
page has one address:

| Site       | Pages                                                                                         |
| ---------- | --------------------------------------------------------------------------------------------- |
| `<slug>.D` | The business's public page: about, services, team, hours and contact                          |
| `book.D`   | `/<slug>` booking, `/m/<token>` visit, `/form/<token>`, `/contract/<token>`                  |
| `shop.D`   | `/<slug>` and `/<slug>/checkout`, `/order/<token>`                                            |
| `pay.D`    | `/i/<token>` invoice, `/e/<token>` estimate, `/r/<token>` receipt, `/setup` bank account      |

Links between sites are absolute, built from the runtime URLs, and the business navigation on every page
links back to the business page. In development every `*.localhost` name reaches the Vite server on its own
port (`book.localhost:8709`, `birchbark.localhost:8709`), so the same routing runs locally and in e2e.

The slug is the business page's subdomain: 3 to 40 lowercase letters, digits or dashes, starting and ending
with a letter or digit, and not one of the reserved names in `services/business.py` (environment hosts,
mail records, Connect's root paths, anything containing `clientbridge`). `assert_public_slug` checks it at
onboarding and when an owner or admin changes it in Business settings, and the unique index answers a
taken slug with 409 `slug_taken`. A change is audited (`business.slug`) and updates the Stripe account's
business website; links already shared stop working.

### Marketing site (`apps/site`)

The public website is its own app in the same workspace, built with the same stack (Vite, React 19,
Tailwind 4, TypeScript strict) and deployed apart from the web app, on its own subdomain. It is a static
build: `scripts/prerender.ts` renders every route in `src/routes.tsx` to its own HTML file, so pages need no
JavaScript beyond a few inline lines that close the phone menu after a tap, and the only shipped asset besides
HTML is one CSS file and the fonts. It shares the Pewter theme
through `@clientbridge/tokens` and the logo through `@clientbridge/ui`, so the site and the apps cannot drift
apart visually.

- **Copy and data:** all copy lives in the site catalog, `locales/en-CA.json`, read through its generated
  `src/strings.ts` and formatted with the app-core formatter; `src/content/` keeps structural data (icons,
  photo names, routes) keyed by id. The demo figures in the laptop and phone mocks come from one
  `content/demo.ts`.
- **Links out:** `VITE_SITE_URL`, `VITE_APP_URL` and `VITE_PAGE_URL` set where the site, the web app and
  the business pages live (production: the main domain, `app.` and `https://{slug}.<base>`), and
  `VITE_DEMO_NAMESPACE` points the demo links at an e2e run's copies of the demo businesses. "Sign in" and
  "Start free" go to the web app, "See the demo business" to Birchbark's business page. The pages ship no JavaScript beyond the
  phone menu's few inline lines, so these are fixed at build time and `/config.js` does not reach them.
- **Waitlist build:** before the app is deployed, `VITE_WAITLIST=1` builds a site with no link to the app
  or the demo: every call to action goes to `/waitlist`, whose form posts to `server/` (a small Node server
  that also serves the build). It adds the address to a Resend segment and answers with the thanks or retry
  page, with a hidden spam field and a per-address limit. `render.yaml` on the `site-waitlist` branch deploys
  it to Render; that branch is `main` plus its Render config.
- **Contact form:** `/contact` emails the message to `CONTACT_TO` with the sender as reply-to. The waitlist
  build's server handles it itself; in the full deploy the web image's Caddy proxies `POST /contact` to the
  API's `/contact` route (`api/site.py`, `CONTACT_UPSTREAM`), which sends through `EmailSender` and is rate
  limited like the other public groups.
- **Images:** `scripts/images.ts` encodes the stock photos to AVIF, WebP and JPEG at three widths with sharp;
  pages render them with `<picture>`, `srcset` and fixed dimensions. Fonts are self-hosted (no third-party
  requests).
- **Search and sharing:** per-page title, description and canonical URL; Open Graph and Twitter tags with a
  share image drawn per page at build time (satori and resvg); `sitemap.xml`, a web manifest,
  and Organization and SoftwareApplication structured data on the home page. The build ships no
  `robots.txt`: the web server answers it per environment and allows indexing only in production.

## The generated bridges (Python ↔ TS — generate, don't share)

No source is shared between the ecosystems. Everything that must agree is **generated** from a single
source, with a **CI drift gate** that fails if the committed output diverges.

| Bridge            | Source of truth                       | Generated into                             | Command                |
| ----------------- | ------------------------------------- | ------------------------------------------ | ---------------------- |
| **Sync schema**   | SQLAlchemy models + `sync-rules.yaml` | `packages/sync/src/schema.ts`              | `make gen-sync-schema` |
| **API client**    | FastAPI OpenAPI                       | `packages/api-client/src/generated.ts`     | `make gen-api`         |
| **Design tokens** | `packages/tokens/src/themes.css`      | `packages/tokens/src/themes.ts`            | `make gen-themes`      |
| **Zones**         | `tzdata` through `core/zones.py`      | app-core `zones.ts`, `zones.cases.json`    | `make gen-zones`       |
| **Tax rates**     | `services/tax.py`                     | app-core `taxRates.ts`, `taxes.cases.json` | `make gen-taxes`       |

The copy catalogs are generated the same way within each side (`make gen-strings`, `make gen-messages`), as is the waitlist confirmation email (`make gen-waitlist-email`, from the backend's email builder into `apps/site/server/waitlist-email.json`), and `make codegen-check` covers all eight.

`api-client`'s `session.ts` sends the session cookie (web) or session token (mobile), signs out only when
the API answers 401 so a network failure does not wipe the replica, asks for a step-up on `second_factor_required`,
and injects the session-store seam.
`tokens` feeds both platforms from one source: web via CSS variables + a Tailwind v4 @theme (tailwind.css), mobile via
materialized JS values (`@clientbridge/tokens/native`).
