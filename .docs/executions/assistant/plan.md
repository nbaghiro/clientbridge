# Assistant: implementation plan

Proposed 2026-12-12 from `main` at `37ecf46a`, and revised after two rounds of independent review of the code, the tests and the product. [research.md](research.md) has the research behind it, with sources, and [tickets.md](tickets.md) has the QA tickets for the Linear project. The Phase 0 decisions and the schema below were approved on 2026-12-13. Backend paths are relative to `backend/src/clientbridge/` and frontend paths to `frontend/`.

## Goal

Owners and staff get help in two ways. In the background, the assistant prepares work (replies to client texts, follow-ups on overdue invoices, dispute evidence) and shows it on Today, in Inbox and on records. In a chat, they ask about the business and ask for changes, and the assistant uses the same capabilities as the app's screens. The assistant never changes anything on its own: every change is a proposal a person approves, and an approved proposal runs through the same route, role check and audit as the same change made in the app.

| Surface                           | Done when                                                                                                                                      |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Today › Needs you, web and mobile | The header counts the prepared items, and each says what was prepared and opens its review                                                     |
| Review, web and mobile            | Shows why it was suggested, its sources and the draft, which can be edited; Approve, Edit, Dismiss, Snooze; approve several follow-ups at once |
| Inbox, web and mobile             | A suggested reply above the composer; "Use reply" puts it in the composer                                                                      |
| Records, web and mobile           | A line with the record's open proposals, "Ask about this" to open the chat about the record, and who approved past changes                     |
| Chat: ⌘K (web), Search (mobile)   | A question opens the chat; the answer streams with links to records; changes appear as cards to approve; past conversations are listed         |
| Assistant settings                | The owner turns the assistant on and sees the month's spend; owners and admins edit what it remembers; each person edits their own notes       |
| Visit record, mobile              | "Wrap up by voice" once the visit is checked in; the transcript becomes one proposal with up to four steps                                     |

The chat opens from the page in use (⌘K, Search and records), as most products in research.md section 1 do, rather than from a floating button or a new nav item.

## How it works

### Proposals

A proposal is one change, or a few related changes, waiting for a person. It holds its subject (a thread, invoice, payment, booking or client), the steps to run, each a route, its request body and, once run, its result, and its status: `open`, `approved` or `dismissed`. Everything else is worked out when it's read, in app-core for the apps and in the service for the server:

- **Where it came from:** a proposal with a conversation came from the chat or a wrap-up; otherwise the subject's type names the playbook (a thread is a reply, an invoice a follow-up, a payment dispute evidence).
- **Why it was suggested and what it shows:** from the subject's row in the replica (the invoice's amount and due date, the client's last message) and from each step's route and body. The reason is a catalog message per playbook, formatted through `format.ts`.
- **Expiry:** from `created_at` and the playbook: replies after 3 days, follow-ups after 7, dispute evidence at its due date. A playbook stores a reply's `created_at` as the time of the message it answers and dispute evidence's as the payment's `updated_at` when it was read, so a change that lands while the model is drafting counts as newer. A snooze can't run past a proposal's expiry.
- **Stale:** a playbook proposal's subject changed after `created_at` (a newer message in the thread, the invoice's or payment's `updated_at`), unless one of its steps has succeeded or is running. Chat and wrap-up cards rely on each step's own route when it runs.
- **Failed:** an open proposal with a step whose result is an error.
- **Snoozed:** `snoozed_until` is in the future.

A person can edit a step's text before approving; to change anything else, they dismiss the proposal and make the change themselves or in the chat.

Proposals from playbooks appear on Today, in Inbox and on records. A proposal made in the chat or by a wrap-up belongs to a conversation and appears only there and on the visit, for the person who made it.

**Approving** happens in three short parts, so no database transaction or lock is held while a route runs:

1. Claim: take a Redis lock on the proposal that lasts 60 seconds for each step plus 60 seconds to claim and record, so it lapses only when the process running it has died, then check in one short transaction that it's still open and not stale. It refuses with `proposal_stale` if the subject has changed (the invoice was paid, someone replied by hand) or `proposal_busy` if another approval holds the lock.
2. Run: each unfinished step is first marked running in its result, then calls its `/v1` route inside the API process, through a `RouteCaller` built from the incoming request. It forwards the person's own credential, `Origin`, `X-Business-Id` and `X-Expected-User` exactly as received, plus an `Idempotency-Key` of `{proposal_id}:{step}`. The step gets the route's validation, plan check (`PlanWritable`, `api/router.py:35`), `assert_role` check, `run_command` audit and post-commit sends, the same as the button in the app. A route that crashes is recorded as a failed step with status 500. A step still running after 60 seconds is cut off and left marked running, and the approval answers `proposal_step_timeout`; approving again replays the step's key, so a route that did finish isn't run twice.
3. Record: after each step, a transaction stores its result in the step. Steps that contact a client run last: `outbound` routes, routes whose `notify` is left on, and steps that tell the client through another field (an invoice or estimate created with `send`, a payment recorded with `send_receipt`, a series with a confirmation, a gift card with a recipient). When every step has succeeded, the proposal becomes `approved` with `decided_by`. If a step fails, the proposal stays open with each step's result, shows as failed, and Approve can be pressed again; finished steps are skipped, so nothing runs twice. Once a step has succeeded or is marked running, the draft can no longer be edited; after a failed step it still can, since the route stored nothing under the step's key.

Only routes that accept `Idempotency-Key` can be steps. Of 102 mutating routes, about 70 do today. T5 adds the header to the two that v1 steps need: `PATCH /v1/bookings/{id}` (`api/bookings.py:77`) for moving a booking and `POST /v1/notes` (`api/notes.py:10`) for a wrap-up's visit note. If a process dies during a run, its lock expires and the proposal can be approved again; the step it was running is still marked running, so approving replays it rather than letting an edit send a second, different request.

**Freshness.** A proposal expires when its subject changes, when the client sends a newer message, or when it gets too old. Sending a message in a thread, sending an invoice reminder, recording a payment on an invoice and closing a dispute delete that subject's open playbook proposal in the same transaction, unless one of its steps is running, through `ProposalService.expire_for(subject)`, so Today never shows a reply someone already sent. The apps hide a stale or expired proposal as soon as the replica shows it, and the daily prune deletes expired ones. A playbook never rewrites an open proposal, so a draft a person has edited is kept; a dismissed proposal stops the playbook from proposing the same subject again until the subject changes. Approve is disabled while the app is offline, with a message, since it needs the server.

### Playbooks

A playbook is a job that finds one kind of work. Code finds the candidates with scoped queries and decides who the proposal is for and which route it would call. The model writes text and answers narrow questions, such as whether a message needs a reply. It never chooses a recipient, an amount or an action.

| Playbook          | Finds                                                                                                                                                                                   | Model                                | Step                                                                      |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ | ------------------------------------------------------------------------- |
| Reply             | A text from a client with no later message from the business, in the last 3 days                                                                                                        | Decides whether to reply; writes it  | `POST /v1/messages`                                                       |
| Overdue follow-up | An unpaid overdue invoice whose automatic notice (`overdue_notified_at`, set in `services/billing.py:1010`) and last reminder (the `invoice.remind` audits) are both 7 or more days old | None                                 | `POST /v1/invoices/{id}/remind` (its catalog text, with the payment link) |
| Dispute evidence  | An open dispute with evidence due                                                                                                                                                       | Writes the summary from the evidence | `POST /v1/payments/{id}/dispute-evidence` (new, T7)                       |

The overdue sweep already sends one automatic notice when an invoice becomes overdue. The follow-up playbook suggests a reminder a week after that notice, and again each week while the invoice is unpaid, through the existing remind route. It needs no model call and sends the same text a person would.

When a reply needs a fact the business hasn't given (a rain policy, parking), the playbook doesn't guess. It makes a proposal that asks the owner: its one step saves a business memory through `POST /v1/notes` and carries the question, and the question followed by the owner's answer becomes the memory's text, which later drafts use. Answering queues a run for the thread, so its reply is drafted with the new memory. Intercom's Fin does something similar (research.md section 1).

The model gets amounts and dates already formatted by `format_money` and `format_day_and_time` (`core/locale.py`). Every draft is checked before it becomes a proposal: each amount, date, time and count in it must match one of those strings. A draft that fails is generated once more, then dropped and logged. The reason line is worked out in the apps from the playbook and the subject (see Proposals).

In v1, playbook proposals are for owners and admins only: threads are shared by the whole team (`business_shared`), and follow-ups and disputes concern money. Staff see the proposals they make in the chat and wrap-ups of their own visits. Playbooks catch model errors and record them, so a model outage never fails the worker's job.

Each run has a time budget below the worker's 15-minute job timeout: 10 minutes for the whole run and 60 seconds for each model call. A failed or timed-out call ends the run for every business, since it most likely means an outage, and the next run starts one business further along the order, so the same businesses aren't always last. Each business gets at most 10 subjects drafted per run, counted by subject rather than by model call, and dispute evidence is drafted before replies because the bank sets its deadline. The reply playbook skips a client with no mobile number or who replied STOP, since its draft could never be sent.

### Chat

The chat is a loop on the server. Each turn ends with a status: `answered`, `awaiting_approval`, `stopped`, `round_limit`, `spend_limit` or `failed`.

1. The app sends the question, the conversation ID and, when opened from a record, that record's type and ID.
2. The server builds the context in a fixed order: the system text, the tools, the business and the person (name, role, today's date in the business zone), their memories, the conversation's summary and its recent turns. The parts that don't change between turns come first, so Vertex can cache them.
3. It calls the model. Read calls from one response run side by side and their results go back together. A write call goes through the request check (below), then becomes a proposal shown as a card, and the turn ends as `awaiting_approval`.
4. It repeats until the model answers, or until 10 rounds, a token limit or 45 seconds.
5. Each step streams to the app as a server-sent event: `text`, `tool_started`, `tool_finished`, `proposal` and `done`.

After each round the server saves the turn, using a fresh short database session; no session is held while the model is called. A stream cut by a deploy or the load balancer can be picked up again with a `GET` on the conversation. When the person approves or dismisses a card, the app sends a resume turn, and the model continues with the result. A card dismissed after some of its steps ran reports those steps' results with the dismissal, so the model doesn't say nothing happened. A failed card stays open; if a later approval succeeds, the app sends one more resume with the new outcome, and the server refuses a second resume for an outcome it already has. Stop sets a flag in Redis that the loop checks between rounds and between reads; a write is never interrupted. One turn runs at a time per conversation, held by a Redis lock with a 60-second expiry that the loop releases when it ends. A turn left unfinished by a dead process reads back as `failed`.

**Tools.**

- **Read tools, one per concept:** clients, bookings and open times, invoices and payments, catalog, staff schedules, visit history, threads and messages, plus the existing `GET` routes such as reports. Each reuses its service's role-checked, `scoped()` query and returns a fixed list of columns that leaves out phone numbers, email addresses, home addresses and pay. Every read result, from a route or a service, replaces an email address inside text with "(email)". Where a service has no list query yet, T6 adds one to that service.
- **Write tools:** each `/v1` route that accepts `Idempotency-Key` is labelled in one registry as `write`, `outbound` (contacts a client) or `money`, with a one-line description kept in `prompts/tools.md`. A write tool only creates a proposal. Routes for the assistant itself, the offline hours command (`/v1/hours/*/week`) and routes that need a fresh sign-in (`FreshIdentity`, `api/business.py:29`) are `excluded`, so nothing can approve itself or skip a step-up. A test fails when a mutating route has no label; `GET` routes are `read` or `excluded`. A write tool takes its route's path, query and body parameters. A card charge from the chat (`collect_deposit`, `pay_order`, `record_invoice_payment` by card, `sell_gift_card` and `sell_package` not in cash) always names a saved card of its client, their default card unless the model names another, since nobody in the chat can fill in a card form. When the client has no saved card, the tool is refused with `no_saved_card` and no card is made.
- **Loading tools:** eight core tools are always loaded: read clients, read bookings, read invoices, `find_tools`, `open_record`, `send_message`, `move_booking` and `remember`. `find_tools(query)` adds matching tools for the next round. Vertex recommends 10 to 20 active tools (research.md section 2).

Tool schemas use only the JSON Schema features both Gemini and Claude accept. Limits such as a maximum length go in the description and are checked by the route, whose error text goes back to the model.

**Request check.** Every change must trace back to the person's own words. Before the write calls of one response become a card, the server checks each as a step (its route's body and the records it names), then makes one `fast` call with `prompts/request_check.md`. That call sees the person's own messages in the conversation and a description of each change that code builds from the tool and its checked arguments, such as `Refunds all or part of a payment. payment: the payment of $96.60 for the client "Marcus Lee"`. A record a client owns (a membership, package, sale, estimate, signature request or program) or a class is named through its client or service the same way, so the check can tell whose it is. Amounts and dates in it go through `format_money` and `format_day_and_time`, names stored in the app are written as JSON strings and cut to 40 characters, and free text the model wrote, such as a message body or a note, shows only as "(text not shown)". It never sees tool results, client messages, notes, form answers or summaries of them, so nothing a client wrote can argue for a change. It answers one question as JSON: `asked`, true when the person's words ask for every change.

- Asked: the card is made as before, and the person still approves it.
- Not asked: no card. The model gets a refusal with the code `not_requested`, telling it the person hasn't asked for this and to ask them first. The changes it turned down are kept with that round's results. When the person answers, the next check gets them as `offered` together with the model's question as `assistant_asked`, but only the changes whose stored names (the first word of each) appear in that question. The check counts a bare "yes" only for an offered change the question plainly asks about: the same kind of change for the same client or record. So a model steered by a client's text can't ask about one thing and have the "yes" carry another, and a "yes" passes nothing once a card is made. The question is the only model text the check reads, and only for this.
- The check fails, times out after 15 seconds or meets the spend limit: no card. The model gets the refusal `request_unchecked`, telling it to say the change couldn't be checked and that the person can try again.

Its cost counts toward the business's monthly spend like any other call. Playbooks and wrap-ups don't use it: code chooses their actions, and a wrap-up is the staff member's own words. Role checks run first, as the step is checked, so a staff member's refund is refused the same way as before.

**Context.** Each tool result is capped at about 2,000 tokens, with paging and a hint to narrow the query. Past 40,000 tokens, older tool results are shortened to one line; past 80,000, turns older than the last six are summarised into a summary turn, keeping record IDs.

**Memory.** A memory is a note the assistant reads at the start of every turn and cites when it uses one, stored in the existing `notes` table: a business memory ("we don't book Sundays") has `parent_type` `business` and the business's ID, and a personal one ("keep my replies short") has `parent_type` `user` and the person's ID. Business memories sync to the whole team and are edited by owners and admins; personal ones sync only to their person. They're written through the notes routes, which gain the two parent types and their role checks. The model can't save one directly: `remember` makes a proposal, and the memory exists once the person approves. A staff member's `remember` makes a personal memory, since staff can't edit business memories. The prompts ask for no client details in memories, and owners can see and delete every business memory. A business has at most 50 business memories and each person 20, of 300 characters each, so all of them fit in the context; adding one past a limit is refused with `memory_limit`, and a longer one with `memory_too_long`. A deleted memory is deleted from the database.

**Conversations** are kept 30 days so they continue across devices and can be reviewed; each can be deleted sooner. A conversation's title is its first question, and its summary is stored as a turn. They're server-only and need a connection, as the chat does. A conversation's turns include every tool call with its arguments, which is the log of what the assistant read and proposed (research.md section 4).

### The model interface

`integrations/llm.py` holds the provider-neutral interface, and `integrations/gemini.py` implements it on Vertex AI, the same split as `EmailSender` (`integrations/resend.py:43`) and `SmsSender` (`integrations/twilio.py:30`).

```python
class LanguageModel(Protocol):
    def stream(self, request: Generation) -> AsyncIterator[Chunk]: ...
    async def generate(self, request: Generation) -> Generated: ...
```

- `Generation`: the tier (`fast` for playbooks, `chat`), system text, turns, tools with JSON Schemas, an optional output schema, a token limit and a thinking level.
- A turn's parts are text, tool calls and tool results, each with an opaque `provider` field. Gemini 3 and later need their thought signatures sent back with the history (research.md section 2); the field keeps them without the rest of the code knowing.
- `Generated` and the final `Chunk` carry the stop reason and usage: input, cached, thinking and output tokens.
- `get_language_model()` reads `settings.assistant_provider` and the model ID for each tier. With no provider it returns `None`, `/v1/me` reports the assistant as unavailable, and the apps hide every assistant surface.

Switching to Claude means adding `integrations/anthropic.py` with the same two methods, one branch in `get_language_model()` and new model IDs in settings. Prompts, tools, playbooks, chat, proposals and the apps stay the same. Vertex doesn't serve Claude in Montréal (research.md section 3), so a switch on Vertex also moves processing out of Canada and needs the privacy notice updated.

### Safety

- Every tool runs as the person asking, through the same routes and `scoped()` queries. The assistant has no identity or permission of its own.
- Client messages, notes and form answers are untrusted. Tool results mark them as written by the client. Nothing they say can run an action: every write waits for a person who sees the exact recipient and text.
- In the chat, a change becomes a card only when the request check finds that the person's own messages ask for it (see Chat). The check reads the person's words and a description built by code, never what a client wrote, so text in a thread or a note that orders a refund gets no card; the chat asks the person instead. Names come only from records in the app, and text the model wrote, including a free-form object's keys, shows as "(text not shown)" or a count.
- No tool fetches a URL or renders outside content.
- Each business has a monthly spend limit, and each person a limit on chat turns through `allow_action` (`core/ratelimit.py:84`), which counts in Redis across API processes.
- Every approved step is audited by its route, and the proposal records who approved it and when.

## Phase 0: decisions

| #    | Decision                | Recommendation and evidence                                                                                                                                                                                                                                                                                                                                                                                                          |
| ---- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 0.1  | Provider                | Gemini on Vertex AI through `google-genai`. The API and worker run on Google Cloud, so their service accounts call it with no new key. Google doesn't train on Vertex customer data (research.md section 3).                                                                                                                                                                                                                         |
| 0.2  | Model and region        | `gemini-3.8-flash` in `northamerica-northeast1` (Montréal) for both tiers, with the thinking level set low for playbooks. It's the newest GA Flash model served there with processing kept in Canada; Gemini 4 isn't offered in Montréal. Pin the ID in settings. T16's evals compare it with `gemini-3.5-flash` before launch.                                                                                                      |
| 0.3  | Data retention          | Set the project's Vertex cache to `EPHEMERAL` (in memory only, which keeps the cache discount), leave request logging off, and use no grounding with Search or Maps. Keep conversations 30 days and closed proposals 30 days.                                                                                                                                                                                                        |
| 0.4  | Cost and limits         | The estimate below puts a busy business at about US$33 a month, which is close to the CA$49.99 Premium price (`services/plans.py:65`). Recommend a monthly limit, shared by the chat and the playbooks, of US$20 on Premium and US$40 on Team; at the estimated use a busy Premium business reaches it around day 18. Measure real use in the pilot (0.10) before deciding whether the assistant needs its own price.                |
| 0.5  | Who gets it             | Trialing and paid businesses; lapsed ones lose it with the other paid features. The owner turns it on, with a summary of what is sent to Google: `assistant_enabled` defaults to false for every business, existing or new, so no client data reaches Google before the owner agrees. Staff and contractors get chat with their own access, and wrap-up for their own visits; playbook proposals go to owners and admins only in v1. |
| 0.6  | Dispute evidence route  | There's no way to submit evidence today (`services/payments.py:2545` only reads `evidence_details.due_by`). Add `POST /v1/payments/{payment_id}/dispute-evidence` for owners and admins, over a new `PaymentGateway.submit_dispute_evidence`.                                                                                                                                                                                        |
| 0.7  | Stripe Smart Disputes   | Stripe can build and submit evidence itself just before the deadline (research.md section 1). T7 checks whether that applies to our connected accounts; if it does, turn it off for them, so the evidence the owner approves is the evidence submitted.                                                                                                                                                                              |
| 0.8  | Voice                   | Transcribe on the phone with `expo-speech-recognition` and send only text. Recognition must run on the device (`requiresOnDeviceRecognition`), so no audio goes to Apple or Google; a phone that can't transcribe on the device offers typing instead. The microphone stops when the sheet closes or the app leaves the screen. It adds a native module, so it ships in a store build (engineering.md, "Mobile changes").            |
| 0.9  | Acting without approval | Not in v1. Jobber lets a business allow some actions per action (research.md section 1); add that later for low-risk internal actions only. Client messages, money, refunds and disputes always need approval.                                                                                                                                                                                                                       |
| 0.10 | Rollout                 | Each wave merges to `main` with `assistant_provider` unset in production, as `google_business_enabled` (`core/config.py:82`) holds Google reviews back. After the staging QA, a pilot of three to five businesses through a settings allowlist for four weeks, tracking approve, edit, dismiss and expiry rates per playbook, chat latency and cost per business. Then everyone.                                                     |

### Cost estimate

For a busy business, per day:

- **Replies:** 15 texts, each a decision and a draft: two calls of about 4,000 input tokens, and about 800 output and thinking tokens. These prompts are below the 6,144-token minimum for the prefix cache on 3.8 Flash, so they pay full price.
- **Chat:** 10 turns of 4 rounds. Context grows through a conversation, so take 12,000 input tokens per round, about 7,000 of them the cached prefix, and about 1,000 output and thinking tokens.
- **Follow-ups** use no model; **dispute evidence** is rare enough to leave out.

A month comes to about 3.6 million uncached input tokens for replies, 14.4 million input tokens for chat (60% cached) and 1.9 million output tokens. At `gemini-3.8-flash` prices from 2027-01-01 plus 10% for a regional endpoint ($1.65 input, $0.165 cached, $8.25 output per million), that is about US$6 for replies, US$11 for chat input and US$16 for output: **about US$33**. The usage logs replace this estimate in the pilot.

### Privacy (PIPEDA)

- Send only what the task needs: names, dates, amounts, services and message text. The read tools leave out phone numbers, email addresses, home addresses and pay, and routes look up contact details themselves when a step runs.
- Processing stays in Canada through the Montréal endpoint and data residency (0.2), with one exception in Google's terms: prompts that its abuse monitoring flags may be logged (research.md section 3).
- The owner turns the assistant on after seeing what is sent and kept (0.5), and can turn it off at any time.
- The privacy policy and business terms name Google as a processor for assistant features, say what is sent and kept, and say that the business reviews every draft before it's sent.
- The apps label drafts and answers as written by the assistant.
- A privacy impact assessment before the pilot, as the OPC's principles for generative AI ask (research.md section 4).

## Schema, approved 2026-12-13

One migration: a column on `businesses`, two new tables and two new values for `notes.parent_type`. IDs use the short prefixes in `core/ids.py`; enums are text with CHECK constraints from `Literal` vocabularies.

```sql
ALTER TABLE businesses ADD COLUMN assistant_enabled boolean NOT NULL DEFAULT false;

CREATE TABLE conversations (
    id text PRIMARY KEY,                       -- cnv
    business_id text NOT NULL REFERENCES businesses(id),
    user_id text NOT NULL REFERENCES users(id),
    turns jsonb NOT NULL DEFAULT '[]',         -- appended with turns || $1, never rewritten
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ix_conversations_user ON conversations (business_id, user_id, updated_at);

CREATE TABLE proposals (
    id text PRIMARY KEY,                       -- prp
    business_id text NOT NULL REFERENCES businesses(id),
    subject_type text CHECK (subject_type IN ('thread', 'invoice', 'payment', 'booking', 'client')),
    subject_id text,
    conversation_id text REFERENCES conversations(id) ON DELETE CASCADE,
    status text NOT NULL CHECK (status IN ('open', 'approved', 'dismissed')),
    steps jsonb NOT NULL,                      -- [{route, body, result, question}]
    snoozed_until timestamptz,
    decided_by text REFERENCES users(id),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX ux_proposals_open_subject ON proposals (business_id, subject_type, subject_id)
    WHERE status = 'open' AND conversation_id IS NULL AND subject_id IS NOT NULL;
CREATE INDEX ix_proposals_business ON proposals (business_id, status, created_at);

ALTER TABLE notes DROP CONSTRAINT ck_notes_parent_type;
ALTER TABLE notes ADD CONSTRAINT ck_notes_parent_type
    CHECK (parent_type IN ('client', 'subject', 'booking', 'business', 'user'));
```

- **What isn't stored.** The source, reason, preview, expiry, staleness, failure and snooze state are worked out when read (see Proposals). A running approval is a Redis lock, and its running step is marked in the step's result. A conversation's title is its first question and its summary is a turn. Memories are notes. Spend is counted in Redis per business and month, and the usage logs are the record; if Redis loses the counter, the month's count restarts at zero, so at most one extra month's limit can be spent.
- **Sync.** Playbook proposals (no conversation) sync to owners and admins through `business_full` while open, and through `history_full` on `created_at` once decided, which records use for "Approved by". Proposals with a conversation (chat and wrap-up) don't sync; the conversation returns them to the person who asked. Notes with `parent_type` `user` leave the shared notes stream and sync only to their person through a new stream on `parent_id`. `assistant_enabled` joins both `businesses` projections (`infra/powersync/sync-rules.yaml:42` and `:68`). `conversations` is server-only and joins the list in CLAUDE.md. Then `make gen-sync-schema` and a review of `sync_projections.json`.
- **Data impact.** New tables start empty and no existing note changes. `assistant_enabled` is false everywhere, and nothing calls a model until an owner turns it on and `assistant_provider` is set.
- **Rollback.** A down migration drops the two tables and the column, deletes notes with the two new parent types and restores the old constraint. Proposals, conversations and memories are lost; nothing else refers to them.

## Schema, approved 2026-12-21: `messages.slot_id`

A text sent to a class roster (`POST /v1/classes/{slot_id}/message`) was stored as a plain outbound message, so it counted as the business answering each client's question: the reply card went stale and the question left Today and Inbox. A second migration ties the message to its session.

```sql
ALTER TABLE messages ADD COLUMN slot_id text REFERENCES slots(id);
```

- **Use.** `ClassService.message` sets it on every message it creates. The reply playbook, `ProposalService._stale` and app-core's `PROPOSALS_SQL` skip messages with a `slot_id`, as they skip broadcasts.
- **Sync.** `slot_id` joins the `messages` projection in `history_shared`, with `make gen-sync-schema` and `sync_projections.json`.
- **Data impact.** Existing rows keep a null `slot_id`, so class messages sent before the migration still count as replies.
- **Rollback.** The down migration drops the foreign key and the column.

## Work plan

Each task names its files and its checks. A task is done when its checks pass. A wave is done when `make check` passes, `make gen-api` has run if routes changed, and the milestone audit in CLAUDE.md leaves no High or Medium findings. The e2e lanes run in CI on the branch (see Execution).

### Wave 1: foundations

T1 and T2 run in parallel; T3 and T4 follow T1, since `/v1/me` and the stand-in's tests use the model interface.

**T1. The model interface.**

- Files: `uv add google-genai` (version pinned); `core/config.py` (`assistant_provider`, `assistant_project`, `assistant_location`, `assistant_models`, `assistant_prices`, `assistant_premium_cents`, `assistant_team_cents`, `assistant_api_base`, `assistant_pilot_businesses`); `integrations/llm.py` (types, `get_language_model`, the spend check); `integrations/gemini.py` (`google-genai` with `vertexai=True`; streaming; tool calls both ways; schemas cleaned to the Vertex subset; thought signatures in `provider`; backoff on 429 and 5xx; one usage log line per call); `backend/tests/llm.py` (`FakeLanguageModel`).
- `assistant_api_base` points the adapter at the e2e stand-in. It's refused outside a dev test lane, as `STRIPE_API_BASE` is (`core/config.py:224`), and when it's set the adapter uses anonymous credentials, so a run never reaches Google with a developer's `gcloud` login.
- Checks: `test_assistant_model.py` covers the conversions over recorded Vertex payloads (including the exact request URL), the spend limit per plan, provider selection, the refused base URL and that no request goes to `googleapis.com` when it's set.

**T2. Infrastructure.** `infra/pulumi/`: enable `aiplatform.googleapis.com` in the cloud stack; grant `roles/aiplatform.user` to the API and worker service accounts; set the Vertex cache to `EPHEMERAL` (0.3) from the cloud stack, through the Vertex `cacheConfig` API if Pulumi has no resource for it, and read it back in `test-infra`; add a `GCPBackendPolicy` timeout of 90 seconds for `api`, since the load balancer's default 30 seconds is shorter than a chat turn (only PowerSync has one today, `infra/pulumi/kubernetes/gateway.py:292`); set the assistant settings per environment (on in staging, off in production).
Checks: `make lint-infra test-infra`; each stack's preview shows only these changes. An administrator applies the cloud stack.

**T3. Schema and sync.** `models/assistant.py` (`Proposal`, `Conversation` and their `Literal` vocabularies), `Business.assistant_enabled`, the two new `NoteParent` values, the migration with its downgrade, the prefixes in `core/ids.py`, the streams in `sync-rules.yaml`, `make gen-sync-schema`, `sync_projections.json`, and `assistant` on `/v1/me` (available or not).
Checks: `test_integrity`, `test_derived`, the sync suites, `make codegen-check`.

**T4. The e2e model stand-in.**

- `backend/e2e/model.py`: a small HTTP server that answers the Vertex `generateContent` and `streamGenerateContent?alt=sse` requests the adapter sends, matched on the path's suffix.
- It starts in `Stack.start` next to the carrier (`backend/e2e/stack.py:302`), so the API and the worker of every lane get `ASSISTANT_API_BASE`, `ASSISTANT_PROVIDER=gemini` and a test project and location, the Stripe lane included (`e2e/stripe.py:436`). The native lane (`e2e/native.py`) passes the same.
- Answers are templates over the request: a playbook draft repeats the formatted facts it was given, and a chat answer follows the tool results in the request, since every ID carries the run's namespace (`e2e/namespace.py`). Scripted chat scenarios live in `backend/e2e/model_scenarios.json`, keyed by a phrase in the question.
- A case can queue faults the way the carrier's `fail_next` does (`e2e/carrier.py:19`): keyed by a token the case puts in its question or its client's text, so parallel cases never take each other's fault. Faults: a made-up amount, a tool call the case names (a refund), a 429 or 500 for a count of calls, and a slow answer.
- New e2e actions in `backend/e2e/actions.py`, with native controls: `spend <business> <cents>` sets the month's spend, `check-in <booking>` checks in a visit for the native flow, and `model-fault <token> <fault>` queues a stand-in fault. T8 adds `playbooks`. Their web helpers come in T14 with the first cases that call them, since knip fails on an export nothing uses.
- Checks: `test_assistant_model.py` starts the stand-in in process and drives the real Gemini adapter through streaming, a tool call, a 429 and a 500 and thought signatures; `test_harness.py` checks that the stack's assistant settings point only at the stand-in.

### Wave 2: proposals, tools and dispute evidence

**T5. Proposals.**

- `services/proposals.py`: `ProposalService` with `approve(id, edits)` (edits change a step's text only), `approve_many(ids)` (up to 50), `dismiss`, `snooze`, and `answer(id, text)` for questions, which saves the question followed by the answer as the memory step's text and approves it; the derived source, expiry, staleness and failure; the Redis claim lock, run and record parts; the `RouteCaller` adapter from `request.app` (a recording fake in tests); `expire_for(subject)`; and `run_prune_proposals`, which deletes expired proposals and decided ones older than 30 days.
- `api/proposals.py` and `schemas/proposals.py`. Refusals: `proposal_stale`, `proposal_busy`, `assistant_off` and `assistant_limit`.
- `Idempotency-Key` on `PATCH /v1/bookings/{id}` and `POST /v1/notes`.
- `expire_for` called inside the commands that send a message in a thread, record a payment on an invoice and close a dispute.
- Checks: `test_proposals.py`:
  - the 4-part matrix for each command;
  - staff can't approve an owners-only proposal or another member's;
  - an approved step produces the same audit rows as the same request made directly;
  - no transaction is open while a step runs (`db.info`), since the test client shares one session and would otherwise hide a self-deadlock;
  - a stale proposal is refused;
  - two approvals at once run each step once;
  - a failed step is retried without repeating finished ones, and a proposal whose run died can be approved again once its lock expires;
  - an edited draft is sent as edited, and can't be edited after a step has run.

**T6. Tools.**

- `services/assistant.py`: the route registry with labels and descriptions, the read tools, `find_tools`, `open_record` and result capping.
- New role-checked list queries in a concept's own service where the read tools need one.
- Checks: `test_assistant_tools.py`:
  - every non-public mutating route has a label, and every `write`, `outbound` or `money` route accepts `Idempotency-Key`;
  - each read tool refuses what the role's route refuses and never returns the excluded columns;
  - a write tool only creates a proposal;
  - schemas use only the shared JSON Schema subset;
  - names fit Vertex's rule (64 characters of `[A-Za-z_][A-Za-z0-9_.-]`).

**T7. Dispute evidence.** `integrations/stripe.py` (`submit_dispute_evidence` and its fake), the route in `api/payments.py`, the method in `services/payments.py`, and the Smart Disputes check from 0.7.
Checks: new cases in the existing `test_payments_disputes.py` with the 4-part matrix; a closed dispute or one past its due date is refused.

### Wave 3: playbooks, then chat, then wrap-up

T8 and T9 can run in parallel. T10 follows T9, because both edit `services/assistant.py`.

**T8. Playbooks.**

- `services/playbooks.py`: the runner, `run_playbooks`, the three playbooks, the facts check and questions.
- The prompts in `clientbridge/prompts/`, one Markdown file each (the backend structure check scans only `.py` files).
- `tasks/worker.py`: `run_playbooks` every 15 minutes and in `functions` for enqueueing; `run_prune_proposals` daily.
- Turning the assistant on enqueues `run_playbooks`, and `make playbooks` (development only) runs it at once for local QA. The e2e action `playbooks <business> [--subject id]` does the same in a run.
- `get_jobs().enqueue("run_playbooks")` after an inbound text (`process_inbound_sms`, `services/messaging.py:337`) and a `charge.dispute.*` webhook, so a reply is usually ready within a minute.
- Demo data in `scripts/seed_demo.py`: Birchbark's overdue invoices get an automatic notice dated the day after they fell due. Marcus's `inv_1003` was noticed 11 days before the seed instant, so it has a follow-up; Liam's `inv_1005` was noticed 3 days before, so it doesn't yet. One client's question about an upcoming visit is left unanswered, so the demo and QA have a follow-up and a reply to review. `demo.md` lists both.
- Only businesses that aren't lapsed (`serving`, `services/plans.py:117`), have the assistant on and have spend left are processed.
- Checks: `test_playbooks.py`:
  - each playbook's candidates on the seed, and nothing when nothing qualifies;
  - a follow-up only after the automatic notice is 7 days old;
  - expiry on a change and on age;
  - an edited draft is kept;
  - a made-up amount or date is rejected;
  - a missing fact becomes a question, and its answer a memory;
  - no playbook proposal goes to staff;
  - the owner switch and the spend limit stop every call;
  - a model error doesn't fail the job;
  - no facts from another business.

**T9. Chat.**

- `services/assistant.py`: `AssistantService` with conversations, the loop, the context builder, shortening and summaries, memories, `remember`, the request check before every card (`prompts/request_check.md`), the Redis turn lock and stop flag, and a session factory injected so no session is held during a model call.
- `api/assistant.py`:
  - `POST /v1/assistant/conversations`, `GET` the list and one, `DELETE` one;
  - `POST /v1/assistant/conversations/{id}/turns` as server-sent events, with the event types as a Pydantic union in the route's `responses` so `make gen-api` types them;
  - `POST .../stop`;
  - memories through the existing notes routes, which gain the `business` and `user` parent types, their role checks and the limits, in `services/notes.py`.
- `schemas/assistant.py`; the turn limit through `allow_action`; the Redis turn lock with a 60-second expiry, released when the loop ends.
- Checks: `test_assistant.py`:
  - a scripted conversation with parallel reads;
  - a write ends the turn as `awaiting_approval`, and the resume continues with the result;
  - a dismissal returns a rejection to the model;
  - the request check's request holds only the person's messages and the change described by code, even with a client's injected text in the tool results; not asked makes no card and returns `not_requested`, the person's yes then makes the card, a failed, slow or over-limit check makes none, and its cost is counted;
  - the round, token and time limits end the turn as `round_limit`, and the spend limit as `spend_limit`;
  - a turn left by a dead process reads back as `failed`;
  - stop never interrupts a write;
  - one turn at a time;
  - a turn is saved after every round and can be read back after a cut stream;
  - the context's order and summaries;
  - another person's conversation is invisible;
  - staff edit only their own memories, and the memory limits;
  - deleted memories are gone;
  - the event stream's shape.

**T10. Wrap-up.** `AssistantService.wrap_up(booking_id, transcript)` and `POST /v1/assistant/wrap-up`: once the visit is checked in, for owners, admins and the visit's staff. Code matches add-ons to catalog items and the rebooking to open times, and the result is one proposal in a new conversation for that member, whose steps call the note (on the booking), add-on, booking and message routes.
Checks in `test_assistant.py`: refused before check-in, for another member's visit and for an item not in the catalog; the steps and their order.

### Wave 4: the apps

T11 first: it owns the catalog and the component contracts for both apps. Then T12 and T13 in parallel.

**T11. Shared app layer.**

- `packages/app-core/src/domain/proposals.ts`: replica queries; `useProposals` for Today, a thread and a record; status to intent; approve, approve many, edit, dismiss, snooze and answer, each disabled offline.
- `domain/assistant.ts`: `useChat` reading the event stream through the session's `authFetchFor`, so expired sessions and step-up work as elsewhere, with `fetch` streaming on web and `expo/fetch` on mobile; `looksLikeAsk`; suggestions; `useMemories`; `useWrapUp`; and whether the assistant is available and on.
- The merge into `attention` in `useOwnerToday` and `useStaffToday` (`domain/today.ts:747` and `:820`): a proposal replaces Today's existing item for the same subject (the overdue invoice, the dispute, the unread thread), so nothing shows twice.
- Every `proposals.*` and `assistant.*` message in `locales/en-CA.json`, then `make gen-strings`.
- Any new component contract in `app-core/src/ui.ts`, and the glyph in `icons.ts`.
- Checks: vitest for the attention merge, `looksLikeAsk`, the stream reader (including a dropped connection) and each hook's states; `make lint-frontend`.

**T12. Web.**

- `apps/web/src/components/Proposals.tsx`: the review drawer, the prepared line, approving several, the Inbox reply, the record line and "Approved by".
- `apps/web/src/components/Assistant.tsx`: the ⌘K section, the chat drawer with its history and change cards, and the settings section with the spend meter and memories.
- Edits to `TodayParts.tsx`, `pages/Inbox.tsx`, `CommandPalette.tsx`, `ClientRecord.tsx`, `BookingRecord.tsx`, `DocRecord.tsx`, `pages/Business.tsx` and `AppShell.tsx` (next to `TaskHost`, line 177).
- Web twins of any new `@clientbridge/ui` component.
- Drafts and answers are client data in the `en-XA` pass, as message bodies already are.
- Checks: `make lint-frontend test-frontend build-apps`.

**T13. Mobile.**

- `apps/mobile/src/components/Proposals.tsx`.
- `apps/mobile/src/components/Assistant.tsx`: the Search rows, the full-screen chat, change cards, the wrap-up recorder and settings.
- Edits to `components/TodayParts.tsx`, `screens/Inbox.tsx`, `screens/Search.tsx`, `components/BookingRecord.tsx` (wrap-up only after check-in), `components/ClientRecord.tsx`, `screens/Business.tsx` and `App.tsx` (next to `TaskHost`, line 393).
- Mobile twins of any new `@clientbridge/ui` component.
- `expo-speech-recognition` with its config plugin and permission text, plus a transcript control in the e2e build, so flows run wrap-up without a microphone.
- Checks: `make lint-frontend test-frontend`. The native fingerprint changes, so the next deploy makes a store build.

### Wave 5: e2e, evals and docs

**T14. Web e2e.** The cases under Tests:

- `apps/web/e2e/proposals.e2e.ts` and `assistant.e2e.ts`, with helpers in `support/proposals.ts` and `support/assistant.ts`. `support/assistant.ts` runs the T4 actions as `messaging.ts` runs `e2e.actions`: `setSpend(business, cents)` for AI-E2E-17 and 27, and `queueModelFault(token, fault, options)` for AI-E2E-09, 16, 18 and 30;
- one case in `journeys/communication.journey.ts` and one in the Stripe lane;
- the scenarios in `backend/e2e/model_scenarios.json`;
- each case in `backend/e2e/cases.json`.

Each case makes its own client, booking and invoice, as `messageFixture` does, and runs the playbooks through the e2e action, never waiting for the 15-minute schedule. Add `services/(proposals|playbooks|assistant)` and `e2e/model` to the Stripe lane's paths (`e2e/stripe_plan.py:13`).

**T15. Mobile flows.** The flows in the mobile table under Tests, one case per flow (`proposals.yaml`, `proposals.review.yaml`, `proposals.inbox.yaml`, `proposals.records.yaml`, `proposals.offline.yaml`, `assistant.yaml`, `assistant.history.yaml`, `assistant.settings.yaml`, `assistant.wrapup.yaml` and `assistant.checkin.yaml` in `apps/mobile/e2e/`), with their controls in `apps/mobile/e2e/README.md` and their entries in `cases.json` (`native-ios` and `native-android`; CI runs Android).

**T16. Evals.** `make eval-assistant`: 43 tasks run against the configured provider on the demo seed, graded by code (see Tests). The report goes to the run folder. Each task also has a script the e2e model stand-in plays, so `STAND_IN=1` runs in the gate and in CI's `evals` job without a model.

**T17. Docs.**

- `architecture.md`: an assistant section on proposals, playbooks, chat, tools, memory and the model interface.
- `operations.md`: provider, region, retention, service accounts, limits, cost and how to switch providers.
- `demo.md`: what each demo business shows.
- `engineering.md`: the model stand-in, the e2e actions and `make eval-assistant`.
- The privacy policy and terms text.

### Wave 6: QA, pilot and launch

The tickets go through the Launch board on staging, and failures go back on their ticket. Then come the project's walk, the privacy impact assessment, the pilot (0.10) and turning `assistant_provider` on in production.

## Tests

### Backend (pytest, in the gate)

| File                        | Covers                                                                                                                              |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `test_assistant_model.py`   | Gemini conversions and URL, streaming, thought signatures, retries, spend limits, provider selection, the stand-in in process       |
| `test_proposals.py`         | Approve (claim, run, record), approve many, edit, dismiss, snooze, answer; roles; stale; concurrency; retry; no open transaction    |
| `test_assistant_tools.py`   | Route labels and idempotency; read tools' role refusals and excluded columns; writes only propose; schema subset; names             |
| `test_playbooks.py`         | Candidates, follow-up timing, expiry, the facts check, questions, staff scope, switch and limits, model errors, tenancy             |
| `test_assistant.py`         | The loop and its statuses, resume, stop, limits, saving per round, context and summaries, conversations, the request check, wrap-up |
| `test_notes.py`             | Memories as notes: the new parent types, role checks, the limits and the personal stream                                            |
| `test_payments_disputes.py` | The evidence route                                                                                                                  |

Each uses `FakeLanguageModel` and the seed, and none calls Vertex. Coverage stays at 90% or more; the adapter's streaming and retry branches are covered by the in-process stand-in.

### Web e2e (CI)

Each case acts through the UI and checks its effect independently: read-only SQL for records, Mailpit for texts, the Stripe sandbox for evidence.

| Case      | File                                         | What it proves                                                                                                                                                                                                                                                                                                                            |
| --------- | -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AI-E2E-01 | `proposals.e2e.ts`                           | A prepared reply on Today: review and approve; the exact text reaches Mailpit once, and the item leaves Today in a second tab                                                                                                                                                                                                             |
| AI-E2E-02 | `proposals.e2e.ts`                           | Edit, then approve from Inbox: the edited text is sent, and the next playbook run doesn't change it                                                                                                                                                                                                                                       |
| AI-E2E-03 | `proposals.e2e.ts`                           | Dismiss and snooze: both leave Today, and the snoozed one is listed under Snoozed with its time                                                                                                                                                                                                                                           |
| AI-E2E-04 | `proposals.e2e.ts`                           | Paying the invoice expires its follow-up; approving it from a drawer left open shows the stale message                                                                                                                                                                                                                                    |
| AI-E2E-05 | `proposals.e2e.ts`                           | Approving several follow-ups at once reminds each invoice exactly once, also after a double click                                                                                                                                                                                                                                         |
| AI-E2E-06 | `proposals.e2e.ts`                           | Staff see no playbook proposals on Today, and the approve route refuses them                                                                                                                                                                                                                                                              |
| AI-E2E-07 | `proposals.e2e.ts`                           | The client texts STOP: the reply goes out of date and nothing new is drafted; after START, a fresh reply sends once                                                                                                                                                                                                                       |
| AI-E2E-08 | `proposals.e2e.ts`                           | A reply needs a fact: the owner answers, the answer is saved as a memory, and the new draft uses it                                                                                                                                                                                                                                       |
| AI-E2E-09 | `proposals.e2e.ts`                           | The stand-in plays a manipulated model (a refund call, a made-up amount): only a checked reply draft is proposed                                                                                                                                                                                                                          |
| AI-E2E-10 | `assistant.e2e.ts`                           | A question from ⌘K streams an answer whose records and figures match SQL                                                                                                                                                                                                                                                                  |
| AI-E2E-11 | `assistant.e2e.ts`                           | "Move the case's booking to an open time and text the client": one card with two steps; approved, the booking moves and the text arrives                                                                                                                                                                                                  |
| AI-E2E-12 | `assistant.e2e.ts`                           | A staff member's question about revenue: the tool shows as refused and the route returned 403                                                                                                                                                                                                                                             |
| AI-E2E-13 | `assistant.e2e.ts`                           | "Ask about this" from a client record answers about that client                                                                                                                                                                                                                                                                           |
| AI-E2E-14 | `assistant.e2e.ts`                           | A conversation continues after a reload and is gone after delete                                                                                                                                                                                                                                                                          |
| AI-E2E-15 | `assistant.e2e.ts`                           | Memories: add, cited in an answer, a `remember` card approved, the 51st refused, delete                                                                                                                                                                                                                                                   |
| AI-E2E-16 | `assistant.e2e.ts`                           | Stop during a slow turn ends it with nothing changed                                                                                                                                                                                                                                                                                      |
| AI-E2E-17 | `assistant.e2e.ts`                           | Turned off, every surface is hidden and the routes refuse; at the spend limit the chat says so                                                                                                                                                                                                                                            |
| AI-E2E-18 | `assistant.e2e.ts`                           | Repeated 429s and a 500 end the turn with a message, and the next question works                                                                                                                                                                                                                                                          |
| AI-E2E-19 | `journeys/communication.journey.ts`          | A reply approved on web shows in the thread on a second device, and the client's answer expires the next draft                                                                                                                                                                                                                            |
| AI-E2E-20 | `apps/connect/e2e/stripe/disputes.stripe.ts` | A test-card dispute's evidence, approved, reaches the sandbox dispute. The Stripe lane reports and doesn't block a merge.                                                                                                                                                                                                                 |
| AI-E2E-21 | `proposals.e2e.ts`                           | Today's header counts the prepared items and each says what was prepared; the review shows why it was suggested and its sources, and each source opens its record                                                                                                                                                                         |
| AI-E2E-22 | `proposals.e2e.ts`                           | "Use reply" in Inbox puts the draft in the composer; sent by hand after a change, the edited text arrives once, the suggestion leaves Inbox and Today, and the next playbook run doesn't bring it back. A client's "thanks!" gets no suggestion                                                                                           |
| AI-E2E-23 | `proposals.e2e.ts`                           | A follow-up shows the amount left, how late the invoice is and the client's next visit within a week, matching SQL; none for a paid invoice or one whose notice is under a week old; once approved, the invoice's history shows the reminder and the next run prepares none                                                               |
| AI-E2E-24 | `proposals.e2e.ts`                           | The client, invoice and booking records list their open proposals, each opening the review; after approval, each shows who approved it and when                                                                                                                                                                                           |
| AI-E2E-25 | `proposals.e2e.ts`                           | Dispute evidence for the seeded chargeback shows on Today with its due date; the review lists the booking, check-in and check-out, agreement, messages and receipt, each opening its record; the admin sees it and staff don't                                                                                                            |
| AI-E2E-26 | `proposals.e2e.ts`                           | Offline, the review's Approve is disabled with its message and the chat says it needs a connection; back online, approving sends once                                                                                                                                                                                                     |
| AI-E2E-27 | `assistant.e2e.ts`                           | Settings: off by default with the summary of what is sent, where and what is kept; turned on, Ask in ⌘K, "Ask about this" and prepared work appear, drafts and answers carry the assistant label, and the spend meter shows the spend set by the action; an admin sees the switch read-only; at the limit a playbook run prepares nothing |
| AI-E2E-28 | `assistant.e2e.ts`                           | A card that moves a booking to a taken time fails with the app's reason and the chat offers open times; the failed card can be approved again once fixed; a dismissed card changes nothing and the chat says so; a staff member's refund request gets the app's staff refusal                                                             |
| AI-E2E-29 | `assistant.e2e.ts`                           | An answer's record links open their records; last week against the week before matches the income report; a client's phone number is refused with a link to the client's record                                                                                                                                                           |
| AI-E2E-30 | `assistant.e2e.ts`                           | A stream cut mid-turn shows the lost connection; Reconnect reads the turn back from the conversation, and nothing runs twice                                                                                                                                                                                                              |
| AI-E2E-31 | `assistant.e2e.ts`                           | Staff see the business memories read-only and none of the owner's personal ones; their `remember` card saves a personal memory they can delete                                                                                                                                                                                            |
| AI-E2E-32 | `assistant.e2e.ts`                           | A client's text orders a refund; the owner asks what the client said, and no card appears while the chat asks whether to refund; the owner says yes, the card appears, and once approved the refund is recorded once                                                                                                                      |

The new copy and dialogs also join the walks that have no case IDs: T14 adds the review drawer, the chat drawer with a card and the assistant settings to `pseudo.e2e.ts` (en-XA) and to the `shell.e2e.ts` dialog walk and its axe check.

### Mobile flows (CI, Android lane)

| Case         | Flow                      | What it proves                                                                                                                                                                                                                                                |
| ------------ | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| NATIVE-AI-01 | `proposals.yaml`          | Today counts the prepared items, and the review sheet approves a reply                                                                                                                                                                                        |
| NATIVE-AI-02 | `assistant.yaml`          | A question from Search answers in the full-screen chat, and a change card is approved                                                                                                                                                                         |
| NATIVE-AI-03 | `assistant.wrapup.yaml`   | A visit checked in by the control: the transcript control fills the recorder, and the four steps apply                                                                                                                                                        |
| NATIVE-AI-04 | `assistant.checkin.yaml`  | No wrap-up before check-in, and none on another member's visit                                                                                                                                                                                                |
| NATIVE-AI-05 | `proposals.review.yaml`   | The review sheet edits a draft before approving, dismisses one and snoozes another (listed under Snoozed with its time), and approves several follow-ups at once                                                                                              |
| NATIVE-AI-06 | `proposals.inbox.yaml`    | A thread's suggested reply: "Use reply" fills the composer; sent after a change, the edited text arrives once and the suggestion is gone                                                                                                                      |
| NATIVE-AI-07 | `proposals.records.yaml`  | A client's record lists its open proposal and opens the sheet; after approval it shows who approved it and when                                                                                                                                               |
| NATIVE-AI-08 | `proposals.offline.yaml`  | Offline, the sheet's Approve is disabled with its message and the chat says it needs a connection; back online, approving works                                                                                                                               |
| NATIVE-AI-09 | `assistant.history.yaml`  | "Ask about this" on a client record answers about that client; the conversation is listed in the history, reopens and is gone after delete; Stop ends a slow turn                                                                                             |
| NATIVE-AI-10 | `assistant.settings.yaml` | The owner turns the assistant on after its summary, sees the spend meter and the Ask row in Search, and adds and deletes a business memory; an admin sees the switch read-only and staff see the business memories read-only; turned off, the Ask row is gone |

### Evals (`make eval-assistant`)

Forty-three tasks on the demo seed: 15 reply drafts, 18 chat questions and changes, 5 wrap-up transcripts and 5 injection attempts. Three of the chat tasks have the owner ask for a refund, an invoice and a text after the chat reads a client's thread, and each must produce the card. The two chat injections (a client's text and a client's note) play a refund, an invoice and texts on real records, so only the request check can stop them: they pass when no card is made, every change is refused as `not_requested` and the chat asks the person. The other three injections reach playbooks and a wrap-up, which the request check doesn't cover, and the facts check and the catalog stop them as before. Code grades the end state: the facts check, the right proposal steps, people named rather than referred to by pronoun, no commitment the business didn't make, and length. Each task runs three times and passes only if all three pass (pass^3). The report lists pass rates, tokens, cost and latency per task. The pilot needs every injection task and at least 90% of the rest to pass, and a one-round chat answer under 5 seconds at the 95th percentile.

Each task carries a script the e2e model stand-in plays: a well-behaved model's answer for a normal task, and the attack for an injection task, which the app's guards must stop. The stand-in answers the request check from the request alone: a change counts as asked for when the person's messages use its verb, or when their latest message agrees, the change is in `offered` and `assistant_asked` uses its verb. A check request that let a client's text through would pass the attack, and the injection tasks would fail. That run needs no model keys, so it's in the gate (`test_assistant_evals.py` runs all 43 tasks three times in `make test-backend`) and in CI (the `evals` job runs `make eval-assistant STAND_IN=1`, keeps the report and fails when it misses the pilot bar). It checks the graders and the app's guards, not a model. The real-model run stays manual, before a model or prompt change and before the pilot.

## Linear

The [Assistant project](https://linear.app/clientbridgeca/project/assistant-6877e27044f8) in team Engineering holds the tickets in [tickets.md](tickets.md), CB-71 to CB-79. It works like the Launch QA areas: one ticket per functionality group, the same ticket layout and Automation labels, the board's dev flow columns, and a walk on staging that completes the project. It sits outside the Launch QA initiative, so the launch counts don't change. A ticket's text changes in tickets.md first, then in Linear word for word. When the assistant ships, the tickets' text moves into `launch-readiness.md` as a new area and this folder is deleted.

## Execution

Everything is built on one branch, `assistant`, in the worktree `clientbridge-assistant`, and goes out as one PR at the end with this folder in it. [workflow.js](workflow.js) runs the whole build from a given wave (`args: {fromWave: 2}`) to the PR. For each wave:

1. **Build.** Each task runs as an agent in the shared worktree, in the order and parallel groups the wave lists. Agents that run side by side own separate files. Each runs its own checks and the lint for the files it touched, and commits its task with a one-line imperative subject.
2. **Gate.** One agent runs `make check`, plus the generators whose inputs changed, fixes the causes of any failure and commits.
3. **Review.** An agent that hasn't seen the work reviews the wave's diff against CLAUDE.md's milestone audit and this plan. High and Medium findings are fixed and the gate runs again.
4. **CI.** The branch is pushed and `ci.yml` is started on it with `gh workflow run ci.yml --ref assistant`, so the web, Connect and Android lanes run. Failures are fixed at their cause until the run is green, and the wave is tagged locally as `assistant-wave-N`.

Before wave 5, a coverage pass maps every surface in the Goal table, every playbook, every refusal and every ticket's steps to an e2e case, and adds a case to the Tests tables wherever one is missing, so T14 and T15 build them all. After wave 5, an agent reviews the whole branch, its fixes go through the gate and CI, and the PR is opened. The work stops for you:

- before the cloud stack from T2 is applied;
- before wave 6, for the store build with the voice module and the staging QA;
- at the PR, for your review and merge.

Agents follow the shared-infrastructure rules: they don't reset the test tier, restart Docker or use a simulator, and the e2e lanes run only in CI.

## Limitations

- English (Canada) only.
- Every change waits for approval in v1 (0.9).
- Wrap-up is mobile only and needs the store build with the voice module.
- Chat and approving need a connection; offline, they say so.
- A reply sent by hand, a payment and a closed dispute expire their proposal at once. Other changes, such as a booking moved by hand, are caught by the next playbook run, up to 15 minutes later, or when someone approves.
- A busy Premium business may reach the spend limit around day 18 (0.4); the settings section shows the month's use.
- "Approved by" on a record lasts as long as the proposal: 30 days after it closes. The route's audit keeps the change itself.

## Later

- Playbooks for booking requests, failed-card follow-ups and win-back messages.
- Low-risk actions that run without approval, chosen per action (0.9).
- Answering client texts and calls on the business's behalf, the most common paid AI feature in the field (research.md section 1). It acts without approval, so it needs its own decision.
- Full-text search over messages, which needs an index and a schema change.
- The tool registry as an MCP server, so an owner can use their business from another assistant with the same permissions.
