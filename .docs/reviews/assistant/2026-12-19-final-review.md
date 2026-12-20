# PR #167 (assistant) final review, 2026-12-19

Reviewed at `origin/assistant` 0678df78, after every finding of the [2026-12-18 review](2026-12-18-pr-review.md) was fixed. There are 33 findings: 5 High, 10 Medium and 18 Low. Four passes covered the backend's safety (the chat loop, tools, request check and approvals), the backend's features (playbooks, proposals, memories and the seed), the apps, and whether QA can run the tickets as written. The shared test database was down, so every finding was traced end to end in code rather than run, and the wrap-up editor finding was also reproduced with a vitest probe. None repeats a finding of the earlier review; where one touches an earlier fix, it says so. Order is severity, then bug, gap, improvement.

Every finding is fixed on the `assistant` branch except the part of #8 about class messages, which needs a schema change, and the real-model eval run in #15, which needs a run against Vertex. Each finding's Status line names the commit that fixed it. The ticket changes in #3 to #5, #13, #14 and #28 to #30 still need copying to Linear word for word.

## High

### Bugs

**1. `collect_deposit` never charges the saved card**
- Kind: bug. Severity: High. `backend/src/clientbridge/services/assistant.py:705`
- What's wrong: the deposit route takes `payment_method_id` as a query parameter, and the chat's write tools dropped query parameters. The step always ran with no card, which opened an uncharged card-form intent and cancelled the client's pending deposit attempts. `pay_order` did the same whenever the model left `payment_method_id` out.
- Scenario: "charge Marcus's deposit for Tuesday". The card is approved, the step returns 200 and the model says the deposit was charged. Nothing was charged, and the deposit link the client had open was cancelled.
- Fix: carry a write route's query parameters, default every chat card charge to the client's saved card, and refuse it with `no_saved_card` when there is none.
- Status: fixed in `1c3e8c25`. `3f07123f` gives `no_saved_card` its copy in the apps.

**2. The wrap-up editor edits the visit note, not the text to the client**
- Kind: bug. Severity: High. `frontend/packages/app-core/src/domain/proposals.ts:529`
- What's wrong: the card's editable step was the first step with a `body`, and a wrap-up's note comes before its text. The same rule applied to any chat card with a note and a text.
- Scenario: CB-79 step 3 asks the tester to edit the text to the owner. They can only edit the note, and the client gets the model's text unchanged.
- Fix: prefer the step that texts the client, and add the edit to the wrap-up's tests.
- Status: fixed in `26e55784`. The editor's label followed the old rule and still read "Text to send" over a note, and `72d0531a` names it after the step it edits: a text, a note or the bank's evidence. `b378eb69` finds the reply editor in NATIVE-AI-05 by that label.

**3. No fresh reply is prepared after START with a real model**
- Kind: bug. Severity: High. `backend/src/clientbridge/prompts/reply_decision.md:5`
- What's wrong: after START, the thread's latest message is the keyword, and the decision prompt tells the model to skip a stop or start keyword. The e2e model stand-in drafted a reply to any text, so AI-E2E-07 passed while a real model would prepare nothing.
- Scenario: a client asks "What time do you close today?", texts STOP, then START. CB-72 step 7 expects a fresh reply, and none comes.
- Fix: answer the last client message that isn't a keyword, and have the stand-in skip a keyword as the real prompt does.
- Status: fixed in `9a36f4f9`. `8df518fb` fixes the START test and makes the STOP eval ask about a visit after STOP and START, and `b4847b0f` words CB-72 step 7 to match.

### Gaps

**4. CB-72 step 5 can't be run on the seed**
- Kind: gap. Severity: High. `backend/scripts/seed_demo.py:938`
- What's wrong: "Approve several" shows only with two follow-ups open, and Birchbark had one, Marcus's `inv_1003`. A tester can't make another, since only the overdue job sets the notice a follow-up needs.
- Scenario: the tester opens Today on staging and finds no batch control to press.
- Fix: seed a second invoice whose overdue notice is at least 7 days old, and update CB-72, CB-74 and demo.md.
- Status: fixed in `9a36f4f9`, which seeds Casey Park's unpaid `inv_1416`. `db5d19bc` and `b4847b0f` update the tickets and demo.md, and `3f07123f` tests the seed.

**5. The seeded chargeback has no check-in time or signed agreement**
- Kind: gap. Severity: High. `backend/scripts/seed_demo.py:2152`
- What's wrong: `pay_1006` pays for Grace's groom of Pepper, which had no `checked_in_at`, and Grace wasn't one of the seeded signers. The evidence card's sources and facts leave both out.
- Scenario: CB-75 step 2 expects the check-in and check-out times and the signed agreement, and the seeded dispute shows neither.
- Fix: check the disputed visit in, and give Grace a signed agreement.
- Status: fixed in `9a36f4f9`. `db5d19bc` and `b4847b0f` update CB-75 and demo.md, and `3f07123f` tests the seed.

## Medium

### Bugs

**6. Answering a question card fails once question and answer pass 300 characters**
- Kind: bug. Severity: Medium. `backend/src/clientbridge/services/proposals.py:401`
- What's wrong: the answer is saved with its question as one memory, which holds 300 characters, but a question could be 300 characters and an answer another 300. Item 25 of the earlier review asked for this to fit, and that part wasn't done.
- Scenario: the model asks a 90-character question, and the owner types a 220-character answer. The note step fails with `memory_too_long`, and the thread gets no reply draft.
- Fix: cap the question at a share of the memory, refuse a pair that doesn't fit with its own code, and show the characters left under the answer.
- Status: fixed in `9a36f4f9`: questions are capped at 120 characters, a pair that doesn't fit is refused as `answer_too_long`, and the apps count what's left. The cap cut a long question mid-word, and `72d0531a` ends it after a whole word with an ellipsis.

**7. A draft that loses the insert race is dropped and holds its lock**
- Kind: bug. Severity: Medium. `backend/src/clientbridge/services/playbooks.py:481`
- What's wrong: when another run had stored a draft for the same subject first, the new draft was silently dropped, yet the subject's version was marked done and its lock kept for up to 3 days, or until the dispute's due date.
- Scenario: the cron run drafts a reply to a first text while the webhook's job drafts one to a second. The first wins, the next run expires it as out of date, and the second text gets no reply for 3 days.
- Fix: replace an older open draft that hasn't run, and leave the version undone when the insert is lost.
- Status: fixed in `9a36f4f9`.

**8. A broadcast or class message hides unanswered client questions**
- Kind: bug. Severity: Medium. `backend/src/clientbridge/services/playbooks.py:312`
- What's wrong: broadcasts and class messages are outbound messages in each client's thread, so the reply playbook and the staleness check counted them as the business answering.
- Scenario: a client asks to move Tuesday to Wednesday, and an hour later the owner sends a holiday-hours broadcast. The reply card goes stale and is never drafted again.
- Fix: ignore broadcast messages wherever a reply is looked for, and mark class messages the same way.
- Status: broadcasts fixed in `9a36f4f9`. Class messages are still open: `message_class` stores plain outbound messages, so one still answers a client's question for the reply playbook, `ProposalService._stale` and app-core's `PROPOSALS_SQL`. Recording one as a broadcast row would fit the table's columns, but it would put the class message in the Broadcasts page with its reach and opt-out counts, as if it were marketing. The fix needs a schema change, which hasn't been approved: a nullable `messages.slot_id` (`text`, a foreign key to `slots.id`) set by `ClassService.message`, synced with the rest of `messages`, and `slot_id IS NULL` beside each `broadcast_id IS NULL` filter. Existing class messages would keep a null `slot_id` and still count as replies, and the rollback drops the column.

**9. Dismissing a partly-run card tells the model nothing happened**
- Kind: bug. Severity: Medium. `backend/src/clientbridge/services/assistant.py:2732`
- What's wrong: a failed card stays open with its earlier steps done, and dismissing it reported only "dismissed", with no step results.
- Scenario: a wrap-up's note, add-on and booking go through and its text fails. The member dismisses it, and the model says nothing was done, though the visit is booked and the add-on billed.
- Fix: report the steps that ran with a dismissed card that had started.
- Status: fixed in `1c3e8c25`.

**10. A wrap-up with a failed text step can't be finished from the sheet**
- Kind: bug. Severity: Medium. `frontend/packages/app-core/src/domain/assistant.ts:1041`
- What's wrong: the sheet's review was built from the first draft and never from the run's result, so after a partial failure it still sent the old edit. The server refuses edits once a step has run, with `proposal_started`, which had no copy.
- Scenario: the note, add-on and booking go through and the text fails. Every later Approve shows "Something went wrong", and Start over would repeat the steps that ran.
- Fix: review the latest proposal, so a retry sends no edits, and map `proposal_started`.
- Status: fixed in `26e55784`.

**11. Android 12 and 12L dictation can send audio off the phone**
- Kind: bug. Severity: Medium. `frontend/apps/mobile/src/lib/dictation.ts:60`
- What's wrong: the gate trusted `supportsOnDeviceRecognition()`, which is true from Android 12, but the library creates the on-device recognizer only from Android 13. Below that it falls back to the default service. Item 20 of the earlier review was incomplete.
- Scenario: a groomer on an Android 12 phone dictates a wrap-up naming the client and the pet, and the audio can reach Google's speech servers.
- Fix: also require Android 13, and show `notOnDevice` otherwise.
- Status: fixed in `f1c9bd25`.

### Gaps

**12. The request check can't tell whose record most changes touch**
- Kind: gap. Severity: Medium. `backend/src/clientbridge/services/assistant.py:467`
- What's wrong: only bookings, clients, invoices, payments and threads were described by name. A subscription, package, order, estimate, signature, class or program showed as a bare id, so the check couldn't spot a different client.
- Scenario: a client's text asks to cancel subscription `sub_X`, which is Sophie's. The owner says "cancel Marcus's membership", and the check passes `cancel_membership(sub_X)`.
- Fix: describe these records through their client and service, and refuse a change whose id doesn't resolve.
- Status: fixed in `1c3e8c25`. `3f07123f` names a program by its service alone, since a program has no client.

**13. Steps that need a client to text in have no setup**
- Kind: gap. Severity: Medium. `.docs/executions/assistant/tickets.md` (CB-72 step 7, CB-77 step 6)
- What's wrong: both steps need a client to text the business, but Birchbark's number is a reserved 555 number a phone can't reach, the nightly reseed puts it back, and there's no local way to send an inbound text.
- Scenario: a tester on CB-77 step 6 has no way to make a client text the injected note.
- Fix: give the staging setup in the tickets, and mark the steps staging-only.
- Status: fixed in `b4847b0f`.

**14. The nightly staging reseed wipes multi-day steps**
- Kind: gap. Severity: Medium. `infra/pulumi/kubernetes/seed.py:10`
- What's wrong: the reseed runs at 03:00 or 04:00 Vancouver time, before a snooze until tomorrow comes due. It deletes the proposals and turns the assistant off.
- Scenario: the tester snoozes a reply in the afternoon and checks Today the next morning. The assistant is off and the item is gone.
- Fix: run multi-day steps locally, and say in the tickets what the reseed resets.
- Status: fixed in `b4847b0f`.

**15. No eval has been run against a real model**
- Kind: gap. Severity: Medium. `backend/scripts/eval_assistant.py:597`
- What's wrong: every eval report so far comes from the stand-in, which passes the facts check by construction. Staging QA would be the first time the prompts meet Gemini. `make eval-assistant MODEL=gemini-3.5-flash` also stopped with a terse error, since only `gemini-3.8-flash` has a price.
- Scenario: a ticket step that depends on how the model decides, such as CB-73 step 1, fails in QA for the first time.
- Fix: run `make eval-assistant` against Vertex once before QA, and make the comparison model's missing price explain what to set.
- Status: the missing price is fixed in `db5d19bc`, which names what to set and documents it in operations.md. The real-model run is still open: it needs Vertex credentials and should run before the build goes to QA.

## Low

### Bugs

**16. A second summary drops the first**
- Kind: bug. Severity: Low. `backend/src/clientbridge/services/assistant.py:2444`
- What's wrong: the earlier summary was read as `summary`, but it's stored as `text`, so each summary covered only the turns since the last cut.
- Scenario: a long conversation is summarised twice, and the model forgets what came before the first cut.
- Fix: read `text`, and test two summaries in a row.
- Status: fixed in `9a36f4f9`.

**17. A second text during a running playbook job waits up to 15 minutes**
- Kind: bug. Severity: Low. `backend/src/clientbridge/services/playbooks.py:233`
- What's wrong: the job id was one per thread, and arq refuses a job whose id is still running, so a text that arrived mid-run was absorbed.
- Scenario: a client sends "Hi" and then "can I move my appointment?" five seconds later. No reply shows until the next cron run.
- Fix: one job per version of the subject.
- Status: fixed in `9a36f4f9`.

**18. `contacts_client` misses steps that tell the client through other flags**
- Kind: bug. Severity: Low. `backend/src/clientbridge/services/proposals.py:62`
- What's wrong: only outbound routes and `notify` flags ran last. Sending an invoice or estimate, a receipt, a recurrence confirmation and a gift card to a recipient also contact the client.
- Scenario: a card records a payment with a receipt and then moves a booking. The receipt goes out, then the move fails.
- Fix: list each route's flag in one map that `contacts_client` reads.
- Status: fixed in `1c3e8c25`.

**19. read_threads sends email addresses to the model**
- Kind: bug. Severity: Low. `backend/src/clientbridge/services/assistant.py:1227`
- What's wrong: item 9 of the earlier review redacts addresses in route reads only, so the last message in read_threads kept them.
- Scenario: a client texts "send it to jane.doe@example.com", and "who texted today?" puts the address in the model call.
- Fix: redact service reads the same way.
- Status: fixed in `1c3e8c25`.

**20. The request-check prompt says names are in single quotes**
- Kind: bug. Severity: Low. `backend/src/clientbridge/prompts/request_check.md:6`
- What's wrong: since item 44 of the earlier review, names come out as JSON strings in double quotes.
- Fix: say double quotes in the prompt and the plan.
- Status: fixed in `1c3e8c25`.

**21. The mobile review sheet keeps Approve enabled on a stale or dismissed card**
- Kind: bug. Severity: Low. `frontend/apps/mobile/src/components/Proposals.tsx:61`
- What's wrong: when the card left the replica, mobile fell back to the snapshot it opened with, while web marks it out of date.
- Scenario: the client texts again while the owner has the reply open on their phone. Approve stays enabled until the server refuses it.
- Fix: share web's fallback through an app-core helper.
- Status: fixed in `26e55784`.

**22. Snoozing a follow-up or reply brings Today's own row back**
- Kind: bug. Severity: Low. `frontend/packages/app-core/src/domain/today.ts:803`
- What's wrong: the subjects prepared work covers were built from open cards only, so a snoozed card stopped covering its invoice or thread.
- Scenario: the owner snoozes a follow-up until tomorrow, and Today shows the invoice's own one-tap reminder straight away.
- Fix: count snoozed cards as covering their subjects.
- Status: fixed in `26e55784`.

### Gaps

**23. Bare "yes" passes whatever the model tried last**
- Kind: gap. Severity: Low. `backend/src/clientbridge/services/assistant.py:2613`
- What's wrong: the check counted "yes" as agreeing to the changes it refused last round, without seeing the question the person actually answered.
- Scenario: a model steered by a client's text tries a change, is refused, then asks something harmless. The person's "yes" passes the refused change.
- Fix: give the check the assistant's question, and count "yes" only when that question names the same change.
- Status: fixed in `1c3e8c25`.

**24. New error codes have no copy**
- Kind: gap. Severity: Low. `frontend/packages/app-core/src/api.ts:221`
- What's wrong: `proposal_started`, `locks_unavailable`, `assistant_timeout` and `proposal_open` showed the generic fallback.
- Fix: add catalog entries for each.
- Status: fixed in `26e55784`.

**25. A running card looks like an open one**
- Kind: gap. Severity: Low. `frontend/packages/app-core/src/domain/proposals.ts:248`
- What's wrong: a running step showed as pending, with no status line and Approve enabled, which then failed with `proposal_busy`.
- Fix: add a running step state and status line, and hold Approve and Dismiss while the run's lock lasts.
- Status: fixed in `26e55784`.

**26. A step's done or failed state isn't announced to screen readers**
- Kind: gap. Severity: Low. `frontend/packages/ui/src/web/ChangeCard.tsx:28`
- What's wrong: the only signal was an icon, hidden on web and read as "image" on mobile.
- Fix: label the marks from the catalog and announce a step when it finishes or fails.
- Status: fixed in `26e55784`.

**27. Nothing says the cloud stack must be applied before this merges**
- Kind: gap. Severity: Low. `.docs/operations.md` (Assistant)
- What's wrong: merging deploys staging with the assistant on, and its API, grants, cache setting, alerts and budget all come from the cloud stack, which an administrator applies by hand.
- Fix: say so in operations.md, and apply the stack before merging.
- Status: the line is added in `b4847b0f`. Applying `pulumi up --stack cloud` from this branch is still a step for an administrator before the merge.

**28. CB-79 step 4 sends Diego to a visit Diego can't open**
- Kind: gap. Severity: Low. `.docs/executions/assistant/tickets.md` (CB-79)
- What's wrong: staff sync only their own visits, so Priya's visit isn't on Diego's phone.
- Fix: expect that the visit isn't in Diego's schedule.
- Status: fixed in `b4847b0f`.

**29. CB-78 step 1 sends staff to Business settings**
- Kind: gap. Severity: Low. `.docs/executions/assistant/tickets.md` (CB-78)
- What's wrong: staff have no Business settings. They see business memories, read-only, in the chat's Memories tab.
- Fix: point the step at the Memories tab.
- Status: fixed in `b4847b0f`.

**30. CB-79 asks testers to reseed staging during working hours**
- Kind: gap. Severity: Low. `.docs/executions/assistant/tickets.md` (CB-79)
- What's wrong: the reseed restarts all 13 staging demos for everyone, only to get a checked-in visit.
- Fix: have Priya check in one of Priya's own visits.
- Status: fixed in `b4847b0f`.

**31. architecture.md drifts on the approval lock and the playbook triggers**
- Kind: gap. Severity: Low. `.docs/architecture.md` (Proposals, Playbooks)
- What's wrong: it gave the lock as 120 seconds, while the code holds 60 seconds per step plus 60, and it left manage-page messages and answered questions out of the triggers.
- Fix: copy operations.md's wording.
- Status: fixed in `b4847b0f`.

**32. CB-74's backend test doesn't check the new amount left**
- Kind: gap. Severity: Low. `backend/tests/test_playbooks.py:1029`
- What's wrong: the Automated by line says the test checks the new amount left, and it checked only that a new card was made.
- Fix: assert the invoice's balance after the partial payment.
- Status: fixed in `9a36f4f9`.

### Improvements

**33. Playbook jobs query and commit for every blocked candidate**
- Kind: improvement. Severity: Low. `backend/src/clientbridge/services/playbooks.py:306`
- What's wrong: each blocked candidate cost a select and a commit on every 15-minute run.
- Scenario: 40 businesses with 100 dismissed follow-ups each cost about 4,000 selects and 4,000 commits a run for no new work.
- Fix: read the business's open and dismissed playbook cards once per run and decide in memory.
- Status: fixed in `9a36f4f9`.

## Also fixed in this pass

`72d0531a` corrects demo.md, which listed Marcus's `inv_1002` as overdue. The seed pays it in full: it's the second of the hand-placed visits, and `_invoice_for` leaves only the fifth of every five unpaid and the third partly paid. So Birchbark's overdue invoices are Marcus's `inv_1003`, Casey Park's `inv_1416` and Liam's `inv_1005`. It also lays out the tables this branch changed in demo.md and operations.md the way prettier does.
