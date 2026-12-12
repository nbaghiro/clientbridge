# Assistant: implementation plan

Proposed 2026-12-12 from `main` at `37ecf46a`. The product direction comes from a local design lab that ran the real web and mobile apps on demo data. Nothing here is approved yet: the Phase 0 decisions and the schema change in Phase 2 each need explicit approval first (CLAUDE.md). Backend paths are relative to `backend/src/clientbridge/` and frontend paths to `frontend/`.

## Goal

The assistant prepares work in the background and shows it where people already look. It never acts on its own. Each change it suggests is a proposal that a person approves, edits, dismisses or snoozes. An approved proposal runs through the same service method, role check and audit as the same change made by hand.

| Surface                           | Done when                                                                                                |
| --------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Today › Needs you, web and mobile | The header shows how many items are ready; each prepared item says what was prepared and opens a review  |
| Review, web and mobile            | Shows why, the evidence, the draft (editable) and what it was built from; Approve, Edit, Dismiss, Snooze |
| Inbox, web and mobile             | A suggested reply above the composer; "Use reply" puts it in the composer                                |
| Client record, web and mobile     | One line listing the open proposals for that client, opening the review                                  |
| ⌘K (web) and Search (mobile)      | A question offers "Ask"; the answer opens in a drawer on web and a full-screen sheet on mobile           |
| Visit record, mobile              | "Wrap up by voice" once the visit is checked in; the transcript becomes one proposal with its steps      |

The lab also tried a floating button, a chat page and a daily brief. They didn't fit the existing web and mobile layouts and are out of scope.

## How it works

**Code finds the work and the model writes it.** A playbook is a job that looks for one kind of work. Code finds the candidates with ordinary scoped queries, such as an unanswered text, an overdue invoice or a dispute with evidence due. Code also decides who the proposal is for and what action it would take. The model only writes the text (a reply, a reminder, an evidence summary) and answers narrow questions such as whether a message needs a reply. It never picks a recipient, an amount or an action, so a model mistake is limited to wording that the reviewer can see and fix.

**A proposal is a synced row.** It holds the action to run, the action's arguments, the draft and the records it was built from. Approving it is a command: `services/proposals.py` checks the arguments, including any edits, against the action's existing request schema and calls the existing service method as the person approving. Role checks (`assert_role` in each service), `run_command` audits and idempotency keys apply unchanged, so there is no second permission path. Money moves only through actions whose service methods already limit them to owners and admins.

**Ask is a short tool loop.** Ask sends the question to the model with a fixed set of tools. Read tools call existing service read methods as the person asking. Write tools don't change anything: they create a proposal that appears in the answer and is approved the same way. The server keeps no conversation state; the app sends the earlier questions and answers with each new question.

**No subagents.** A playbook is one or two model calls over facts code has already collected, and Ask is a single loop of up to four tool rounds. Neither has a task that needs more than one agent.

### The model interface

`integrations/llm.py` holds the interface and its provider-neutral types, and `integrations/gemini.py` implements it with Gemini on Vertex AI. This follows the existing adapters (`EmailSender` in `integrations/resend.py:43`, `SmsSender` in `integrations/twilio.py:30`). The interface gets its own file because a second provider is expected.

```python
class LanguageModel(Protocol):
    async def generate(self, request: Generation) -> Generated: ...
```

- `Generation`: the tier (`fast` or `deep`), the system text, the turns (text, tool calls, tool results), the tools (name, description and a JSON Schema from a Pydantic model), an optional output schema and a token limit.
- `Generated`: the text, tool calls or parsed output, the stop reason, and token usage.
- `get_language_model()` reads the provider from `settings.assistant_provider` and the model ID for each tier from `settings.assistant_models`. When no provider is set it returns `None`, and the apps hide every assistant surface.

To switch to Claude later, add `integrations/anthropic.py` with the same `generate`, add one branch to `get_language_model()` and change the model IDs in settings. Prompts, tools, playbooks, proposals and the apps stay the same as long as three rules hold:

1. Prompts use no provider-specific syntax.
2. Tool and output schemas use only the JSON Schema features both providers accept; each adapter converts or removes the rest.
3. The eval suite (Phase 9) runs against whichever provider is set, so a switch is measured before it ships.

Tests use `FakeLanguageModel` in `backend/tests/llm.py`, which returns scripted results like the existing Google Business fakes. CI never calls a real model.

### Checking drafts against the facts

In the lab, early drafts included facts that weren't in the demo data, such as how long a client had been coming and the date a card failed. Two rules prevent that here:

- Code builds the "why" line and the source list from the candidate, using catalog strings and the formatters, so they contain only real data.
- Every amount, date, time and count in a model-written draft must appear in the facts the playbook gave the model. A draft that fails is generated once more, then dropped and logged.

### Keeping proposals current

Each proposal records its subject (a thread, invoice, payment or booking) and a fingerprint of the facts it was built from. On every run, a playbook marks a proposal `expired` when its candidate no longer qualifies (the invoice was paid, or someone replied by hand), and rebuilds it when the fingerprint changed. Approve checks the candidate again and refuses a stale proposal with the code `proposal_stale`. A partial unique index allows only one open proposal per playbook and subject.

## Phase 0: decisions

| #    | Decision           | Recommendation and evidence                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ---- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0.1  | Provider and API   | Gemini on Vertex AI through the `google-genai` SDK. The platform already runs on Google Cloud, so the API and worker service accounts can call it with no new API key. Google's [Vertex AI data governance page](https://docs.cloud.google.com/vertex-ai/generative-ai/docs/data-governance) says customer data isn't used to train its models, and describes the steps for zero data retention (turn off caching for the project and opt out of abuse logging). Do both. |
| 0.2  | Region             | The database runs in `us-east1` (`infra/pulumi/Pulumi.cloud.yaml:4`). Check whether the chosen Gemini model is served in `northamerica-northeast1` (Montréal). If it is, use it, so client data sent to the model stays in Canada; if not, use `us-east1`.                                                                                                                                                                                                                |
| 0.3  | Models             | One Flash-tier model for both tiers in v1, to keep Ask fast and cheap. The `deep` tier lets Ask move to a Pro-tier model with a settings change. Pin exact model IDs, never a "latest" alias, so a provider update can't change behaviour without a review. Choose the IDs and record their prices from the [Vertex AI pricing page](https://cloud.google.com/vertex-ai/generative-ai/pricing) when work starts.                                                          |
| 0.4  | v1 playbooks       | Text replies, overdue invoice reminders and dispute evidence in the background, and visit wrap-up on demand. Booking-request approvals, failed-card follow-ups and win-back messages use the same parts and come after v1.                                                                                                                                                                                                                                                |
| 0.5  | Dispute evidence   | There is no way to submit evidence today: the code only reads `evidence_details.due_by` from Stripe (`services/payments.py:2545`), and no route or gateway method sends evidence. Add `POST /v1/payments/{payment_id}/dispute-evidence` for owners and admins, over a new `PaymentGateway.submit_dispute_evidence`, so approving the proposal submits it. Without it, the proposal could only link to Stripe.                                                             |
| 0.6  | Client record line | Show that client's open proposals, not a generated summary. A summary costs a model call each time a record opens and doesn't give the person anything to approve.                                                                                                                                                                                                                                                                                                        |
| 0.7  | Voice              | Transcribe on the phone with `expo-speech-recognition`, using on-device recognition where the OS supports it, and send only the text. Audio stays on the phone, and the live transcript needs on-device recognition anyway. It adds a native module, so it needs a new development build and store build.                                                                                                                                                                 |
| 0.8  | Who gets it        | Businesses on a paid plan, with an owner setting to turn it off. A lapsed plan loses it along with the other paid features.                                                                                                                                                                                                                                                                                                                                               |
| 0.9  | Cost limit         | A monthly token budget per business, counted in Redis and checked before every call. Over budget, playbooks wait for the next month and Ask says so. Start at 10 million tokens a month, about three times the estimate below.                                                                                                                                                                                                                                            |
| 0.10 | Logging            | Log usage only: business, user, kind, playbook, model, tokens, time taken, result and proposal ID, as structured logs. Don't store prompt or response text. The proposal keeps its draft and sources, which is enough to explain it. No new table.                                                                                                                                                                                                                        |
| 0.11 | Rollout            | Leave `assistant_provider` unset in production until the final walk (10.5), the same way `google_business_enabled` (`core/config.py:82`) holds Google reviews back. Each wave merges to `main` behind it.                                                                                                                                                                                                                                                                 |

### Usage estimate

These are planning numbers, to be replaced by real usage logs after the pilot. A busy small business might get 20 background proposals a day at about 4,000 input and 300 output tokens each, and ask 10 questions a day at about 3 rounds of 5,000 input tokens. That comes to about 6 million input tokens and under 1 million output tokens a month. Multiply by the per-token prices recorded in 0.3 for the monthly cost per business, and write the result in `operations.md`.

### Privacy (PIPEDA)

- Send only what the task needs: names, dates, amounts and message text. Don't send phone numbers, email addresses, home addresses, payment method details or staff pay. The send action looks up contact details in code when the proposal is approved.
- Treat incoming client messages as untrusted. They can't trigger an action: background playbooks only have read tools, code chooses the action and the recipient, and every change waits for a person.
- Name Google as a processor for assistant features, and the region from 0.2, in the privacy policy and the business terms.
- The owner setting in 0.8 stops every model call for that business, in the background and in Ask.
- Store nothing beyond the proposal (0.10). The playbook job deletes dismissed and expired proposals after 30 days.

## Phase 1: the model interface

1.1 Settings in `core/config.py`: `assistant_provider` (`"gemini"` or unset), `assistant_models` (tier to model ID), `assistant_location` and `assistant_monthly_tokens`.

1.2 `integrations/llm.py`: `LanguageModel`, `Generation`, `Generated`, `Usage` and `get_language_model()`, plus the budget check (`spend(business_id, usage)` and `remaining(business_id)`) on the Redis the worker already uses.

1.3 `integrations/gemini.py`: `GeminiModel` over `google-genai`. It converts turns and tool calls in both directions, cleans JSON Schemas for Gemini, uses `response_schema` for structured output, retries 429 and 5xx responses with backoff, and writes one usage log per call.

1.4 `backend/tests/llm.py`: `FakeLanguageModel`, a queue of scripted results that records each request.

1.5 Infra in `infra/pulumi/`: enable `aiplatform.googleapis.com` in the cloud stack, grant `roles/aiplatform.user` to the API and worker service accounts, and set the settings per environment (on in staging, off in production).

1.6 Tests: unit tests for the Gemini conversion over recorded payloads. Nothing in CI calls Vertex.

## Phase 2: proposals

2.1 Schema, to be presented for approval with the exact DDL, data impact and rollback. One table in a new `models/assistant.py`:

| Column                       | Type                                                                                                     |
| ---------------------------- | -------------------------------------------------------------------------------------------------------- |
| `id`                         | `prop_` ULID                                                                                             |
| `business_id`                | scoped                                                                                                   |
| `playbook`                   | text CHECK: `reply`, `overdue`, `dispute`, `wrap_up`, `ask`                                              |
| `subject_type`, `subject_id` | what it's about: `thread`, `invoice`, `payment` or `booking`                                             |
| `client_id`                  | nullable; used by Inbox and the client record                                                            |
| `staff_id`                   | nullable; set when one staff member may see it (their thread or visit), otherwise owners and admins only |
| `status`                     | text CHECK: `open`, `snoozed`, `approved`, `dismissed`, `expired`, `failed`                              |
| `steps`                      | JSONB: a list of `{action, arguments, result}`                                                           |
| `draft`                      | text, nullable: the message or evidence text a person can edit                                           |
| `sources`                    | JSONB: a list of `{type, id}` the facts came from                                                        |
| `fingerprint`                | text                                                                                                     |
| `due_at`, `snoozed_until`    | timestamptz, nullable                                                                                    |
| `decided_by`, `decided_at`   | who approved or dismissed it, and when                                                                   |
| `created_at`, `updated_at`   |                                                                                                          |

A partial unique index on `(business_id, playbook, subject_type, subject_id)` where `status in ('open', 'snoozed')`. Owners and admins receive proposals through the `business_full` stream and staff through `staff_self` when `staff_id` is theirs (`infra/powersync/sync-rules.yaml:50`, `:63`); `fingerprint` doesn't sync. Then run `make gen-sync-schema` and review `sync_projections.json`.

2.2 `services/proposals.py`: the action list and `ProposalService` with `approve(id, edits)`, `dismiss(id)` and `snooze(id, until)`. Each action maps to an existing service method and the playbooks allowed to propose it:

| Action             | Service method                                              | Route today                     |
| ------------------ | ----------------------------------------------------------- | ------------------------------- |
| `send_message`     | `MessageService.send_message` (`services/messaging.py:449`) | `POST /v1/messages`             |
| `remind_invoice`   | `BillingService.remind_invoice` (`services/billing.py:189`) | `POST /v1/invoices/{id}/remind` |
| `submit_evidence`  | new, from 0.5                                               | new                             |
| `write_visit_note` | `VisitRecordService.write` (`services/visit_records.py:31`) | `POST /v1/visit-records`        |
| `add_addon`        | `BookingService.add_addon` (`services/bookings.py:1549`)    | `POST /v1/bookings/{id}/addons` |
| `book`             | `BookingService.create` (`services/bookings.py:841`)        | `POST /v1/bookings`             |
| `move_booking`     | `BookingService.patch` (`services/bookings.py:916`)         | `PATCH /v1/bookings/{id}`       |

Approve runs the steps in order, each with the idempotency key `{proposal_id}:{index}`, so pressing Approve again after a failure skips the steps already done. Steps that message the client run last. If a step fails, the proposal becomes `failed` with each step's result, and it can be approved again.

2.3 `api/proposals.py` and `schemas/proposals.py`: `POST /v1/proposals/{id}/approve`, `/dismiss` and `/snooze`. There's no list route; the apps read proposals from the local replica.

2.4 Tests in `test_proposals.py`: the 4-part matrix for each command. Staff can't approve a proposal meant for owners and admins, or one meant for another staff member. An approved step has the same audits and role checks as calling its command directly. Stale and repeated approvals are covered.

2.5 `make gen-api`.

## Phase 3: playbooks

3.1 `services/assistant.py`: the playbook runner and `run_playbooks`, the job body. For each business that has the assistant on and budget left, it finds candidates, expires proposals that no longer qualify, collects facts, calls the model, checks the draft and writes proposals.

3.2 Prompts: one Markdown file per playbook in `clientbridge/prompts/`, plus `ask.md` and `wrap_up.md`, read once at import. They aren't Python strings because the backend structure check rejects capitalized sentences in code (`scripts/check_structure.py`, `prose_problems`). The check only scans `.py` files, so the folder needs no exception.

3.3 Replies: inbound texts from the last 7 days with no later outbound message. The model writes a reply based on the thread, the client's upcoming bookings and any forms still outstanding, or says that no reply is needed (for example, after "thanks!"). Inbound email isn't covered, because the app only receives texts today (`process_inbound_sms`, `services/messaging.py:337`).

3.4 Overdue: invoices marked overdue by `run_overdue_sweep` (`services/billing.py:975`) and not reminded in the last 7 days. The model writes the reminder and mentions a visit today or this week when there is one.

3.5 Disputes: open disputes with evidence due. Code collects the evidence (the booking, check-in and check-out times, the signed agreement, the messages and the receipt), and the model writes the summary sent to Stripe.

3.6 Triggers: `tasks/worker.py` runs `run_playbooks` every 15 minutes. The inbound text handler and the `charge.dispute.*` webhook events (`integrations/stripe.py:77`) also call `get_jobs().enqueue`, so a reply is usually ready within a minute.

3.7 Tests in `test_assistant_playbooks.py`: each playbook's candidates, expiry and rebuild against the seed; the draft check rejecting a made-up amount or date; the owner setting and the budget stopping all calls; and no facts from another business.

3.8 The dispute evidence command and gateway method from 0.5, with tests in `test_payments_disputes.py` and the Stripe fake.

## Phase 4: Ask

4.1 `AssistantService.ask(question, turns)` in `services/assistant.py` runs up to four tool rounds and returns `AskReply`, a list of blocks: text, entity rows (client, booking and invoice IDs that the apps render from the replica) and proposals (saved with `playbook = "ask"`).

4.2 The tools, also in `services/assistant.py`. Each tool has a name, a description, a Pydantic input model and a function that calls an existing service method as the person asking. v1 read tools: find clients, a client's summary, bookings in a date range, open times, outstanding invoices, revenue for a period and a thread's recent messages. The write tools are the actions in 2.2 and only create proposals.

4.3 `api/assistant.py`: `POST /v1/assistant/ask`, a plain request and response with no streaming in v1. That keeps it in the generated API client, and the apps show a working state while it runs. Rate limit it per user. `core/ratelimit.py` counts in memory per process, which is enough for one API instance and needs a shared store if the API runs more than one.

4.4 Tests in `test_assistant.py`: staff asking about revenue get the same refusal the reports route gives; the round limit; write tools only create proposals; the over-budget answer.

## Phase 5: wrap-up

5.1 `AssistantService.wrap_up(booking_id, transcript)`, allowed once the booking is checked in, for owners, admins and the staff on the visit. The model pulls out the visit note, add-ons, a rebooking and a message to the client. Code matches add-ons to catalog items and the rebooking to open times. The result is one proposal with up to four steps.

5.2 `POST /v1/assistant/wrap-up`, with tests in `test_assistant.py`: not checked in yet, another staff member's visit, an item not in the catalog, and the draft check on the message.

## Phase 6: shared app layer

6.1 `packages/app-core/src/domain/proposals.ts`: the replica queries; `useProposals` for Today, a thread and a client; status to intent; and `approveProposal`, `dismissProposal` and `snoozeProposal` taking `ApiLike`. `today.ts` merges open proposals into `attention` (`AttentionItem`, `domain/today.ts:252`): an item whose subject is already listed gains the proposal, and the rest are added as new items.

6.2 `domain/assistant.ts`: `useAsk` (turns, sending state and blocks), `looksLikeAsk`, the suggested questions, `useWrapUp`, and whether the assistant is on for the business.

6.3 Copy: `proposals.*` and `assistant.*` in `locales/en-CA.json` (prepared lines, why lines per playbook, actions, states and errors), then `make gen-strings`. Model-written drafts are message content, like a typed message, and don't go in the catalog.

6.4 `icons.ts`: one glyph for prepared items.

6.5 Vitest for the merge into attention, `looksLikeAsk` and the hooks' states.

## Phase 7: web

7.1 `apps/web/src/components/Proposals.tsx`: the review drawer (`Modal` and `DetailView`), the prepared line, the Inbox suggested reply and the client record line.

7.2 `apps/web/src/components/Assistant.tsx`: the ⌘K section and the Ask drawer.

7.3 Changes to existing files: `TodayParts.tsx` (the attention list gains the prepared line and Review), `pages/Inbox.tsx`, `CommandPalette.tsx`, `ClientRecord.tsx` and `AppShell.tsx` (the drawer host next to `TaskHost`, line 177).

7.4 Build everything from `@clientbridge/ui` components. If the review needs a component that doesn't exist, add it as a web and mobile pair with its contract in `app-core/src/ui.ts`.

## Phase 8: mobile

8.1 `apps/mobile/src/components/Proposals.tsx`: the review sheet, the prepared line, the Inbox reply and the client record line.

8.2 `apps/mobile/src/components/Assistant.tsx`: the Search rows, the Ask sheet and the wrap-up recorder.

8.3 Changes to existing files: `components/TodayParts.tsx`, `screens/Inbox.tsx`, `screens/Search.tsx`, `components/BookingRecord.tsx` (wrap-up only after check-in), `components/ClientRecord.tsx` and `App.tsx` (next to `TaskHost`, line 393).

8.4 `expo-speech-recognition` with its config plugin and the microphone and speech recognition permission text, then a development build on the shared simulator.

## Phase 9: tests and evals

9.1 Web e2e and Maestro flows, in the files that "Where an e2e test goes" in `engineering.md` names, run on the shared test tier: approve a reply from Today, edit and approve from Inbox, dismiss, an Ask question that ends in an approved move, and wrap-up on a checked-in visit. The e2e stack uses `FakeLanguageModel` through a test-only provider value, so the results don't vary.

9.2 `make eval-assistant`: an opt-in suite, not part of the gate, that runs each playbook, Ask question and wrap-up transcript from the lab against the configured provider on the demo seed. It checks the draft rule, that people are named rather than referred to by pronoun, and length, and reports pass rates and token use. Run it before changing models or providers and before the final walk.

## Phase 10: docs and launch

10.1 `architecture.md`: an assistant section covering playbooks, proposals, Ask, the model interface and the action list. `operations.md`: the provider, region, service account roles, budget, cost and how to switch providers. `demo.md`: what each demo business shows.

10.2 The privacy policy and terms changes listed under Privacy.

10.3 Alerts on the model error rate and on businesses reaching their budget.

10.4 A new launch ticket, agreed first, because no current ticket covers the assistant. The text goes into `launch-readiness.md` first, then into Linear word for word.

10.5 The final walk on staging with a demo business on web and mobile, then set `assistant_provider` in production.

## Order of work

The milestone audit in CLAUDE.md runs at the end of each wave, before the next one starts.

| Wave | Work                                   | Needs               | Can run in parallel               |
| ---- | -------------------------------------- | ------------------- | --------------------------------- |
| 0    | Phase 0 decisions and schema approval  |                     |                                   |
| 1    | Phases 1 and 2                         | wave 0              | the model interface and proposals |
| 2    | Phases 3, 4 and 5, then `make gen-api` | wave 1              | playbooks, Ask and wrap-up        |
| 3    | Phases 6, 7 and 8                      | the API from wave 2 | web and mobile, after app-core    |
| 4    | Phases 9 and 10                        | wave 3              | e2e and docs                      |

All of it goes on one branch in a worktree, with one PR per wave merged behind the setting in 0.11. This folder gets a `progress.md` when work starts.

## Limitations

- English (Canada) only. Drafts follow the business's locale once the catalog has others.
- Nothing runs without approval in v1. Letting a business allow some low-risk actions to run on their own is a later decision. Money, refunds and dispute submissions will always need approval.
- Ask answers aren't streamed, so a question that needs several tool rounds shows a working state for a few seconds.
- Wrap-up is mobile only.
