// @vitest-environment happy-dom
import { act, renderHook } from "@testing-library/react";
import { type ReactNode, createElement } from "react";
import { describe, expect, it, vi } from "vitest";

import type { ApiLike } from "../api";
import { formatDayTime, formatMonthDay, formatWeekdayTime, parseTimestamp } from "../datetime";
import { formatParts } from "../format";
import { strings } from "../strings";
import {
    AssistantAvailableContext,
    type Proposal,
    type ProposalOut,
    type ProposalRow,
    PROPOSALS_SQL,
    approvalSummary,
    batchable,
    buildProposal,
    changeCard,
    changeSteps,
    chatProposal,
    goneStale,
    isLive,
    listProposals,
    parseSteps,
    runFailure,
    snoozeChoices,
    useApproveMany,
    answerRoom,
    useProposalReview,
    useProposals,
} from "./proposals";

const ZONE = "America/Vancouver";
const NOW = new Date("2026-10-13T17:00:00Z");
const NAMES = {
    clients: new Map([["cl_ann", "Ann Lee"]]),
    items: new Map([["it_balm", "Paw Balm"]]),
};

let connected = true;

const assistant =
    (available: boolean) =>
    ({ children }: { children: ReactNode }) =>
        createElement(AssistantAvailableContext.Provider, { value: available }, children);
let replicaRows: ProposalRow[] = [];

vi.mock("../hooks", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../hooks")>()),
    useBusinessQuery: (sql: string) => ({
        data: sql === PROPOSALS_SQL ? replicaRows : [],
        isLoading: false,
    }),
}));

vi.mock("../datetime", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../datetime")>()),
    useBusinessZone: () => "America/Vancouver",
}));

vi.mock("./sync", async (importOriginal) => ({
    ...(await importOriginal<typeof import("./sync")>()),
    useOnline: () => connected,
}));

const reply = (body = "Yes, we have Saturday at 10.") =>
    JSON.stringify([
        { route: "POST /v1/messages", body: { client_id: "cl_ann", body }, result: null },
    ]);

function row(over: Partial<ProposalRow> = {}): ProposalRow {
    return {
        id: "prp_1",
        subject_type: "thread",
        subject_id: "th_1",
        status: "open",
        steps: reply(),
        snoozed_until: null,
        decided_by: null,
        decided_by_name: null,
        created_at: "2026-10-13T16:00:00Z",
        updated_at: "2026-10-13T16:00:00Z",
        subject_found: "th_1",
        client_id: "cl_ann",
        client_name: "Ann Lee",
        invoice_number: null,
        invoice_due_at: null,
        overdue_notified_at: null,
        invoice_owed_cents: 0,
        invoice_currency: null,
        payment_cents: null,
        payment_currency: null,
        dispute_respond_by: null,
        subject_updated_at: null,
        last_message_at: "2026-10-13T15:30:00Z",
        last_inbound_at: "2026-10-13T15:30:00Z",
        last_inbound_body: "Any time Saturday?",
        visit_id: null,
        visit_checked_in_at: null,
        visit_completed_at: null,
        receipt_invoice_id: null,
        receipt_number: null,
        agreement_id: null,
        client_thread_id: null,
        next_visit_at: null,
        ...over,
    };
}

const build = (over: Partial<ProposalRow> = {}, now = NOW): Proposal =>
    buildProposal(row(over), NAMES, now, ZONE);

const followUp: Partial<ProposalRow> = {
    id: "prp_inv",
    subject_type: "invoice",
    subject_id: "inv_1003",
    subject_found: "inv_1003",
    steps: JSON.stringify([{ route: "POST /v1/invoices/inv_1003/remind", body: {}, result: null }]),
    invoice_number: 1003,
    invoice_due_at: "2026-10-02T07:00:00Z",
    overdue_notified_at: "2026-10-03T16:00:00Z",
    invoice_owed_cents: 12000,
    invoice_currency: "CAD",
    subject_updated_at: "2026-10-03T16:00:00Z",
};

function out(over: Partial<ProposalOut> = {}): ProposalOut {
    return {
        id: "prp_1",
        subject_type: "thread",
        subject_id: "th_1",
        conversation_id: null,
        status: "open",
        steps: [{ route: "POST /v1/messages", body: { client_id: "cl_ann", body: "Hi" } }],
        snoozed_until: null,
        decided_by: null,
        created_at: "2026-10-13T16:00:00Z",
        updated_at: "2026-10-13T16:00:00Z",
        source: "reply",
        expires_at: null,
        stale: false,
        failed: false,
        snoozed: false,
        ...over,
    };
}

describe("a prepared reply", () => {
    it("says what was prepared and why, with the draft and the records it used", () => {
        const p = build();
        expect(p.kind).toBe("reply");
        expect(p.title).toBe(strings.proposals.replyTitle("Ann Lee"));
        expect(p.detail).toBe("Yes, we have Saturday at 10.");
        expect(p.reason).toContain("Ann Lee");
        expect(p.draft).toBe("Yes, we have Saturday at 10.");
        expect(p.draftStep).toBe(0);
        expect(p.intent).toBe("accent");
        expect(p.sources.map((s) => [s.target, s.refId])).toEqual([
            ["message", "cl_ann"],
            ["client", "cl_ann"],
        ]);
        expect(p.steps).toEqual([
            {
                key: "0",
                icon: "message",
                title: strings.proposals.step.text("Ann Lee"),
                text: "Yes, we have Saturday at 10.",
                state: "pending",
                error: null,
            },
        ]);
        expect(p.stale).toBe(false);
    });

    it("goes stale once a newer message arrives in the thread", () => {
        expect(build({ last_message_at: "2026-10-13T16:30:00Z" }).stale).toBe(true);
    });

    it("expires three days after it was made", () => {
        expect(build({}, new Date("2026-10-16T15:59:00Z")).stale).toBe(false);
        expect(build({}, new Date("2026-10-16T16:00:00Z")).stale).toBe(true);
    });

    it("counts a step as started only once it succeeded or runs, as the server does", () => {
        const withResult = (result: object) =>
            build({
                last_message_at: "2026-10-13T16:30:00Z",
                steps: JSON.stringify([
                    {
                        route: "POST /v1/messages",
                        body: { client_id: "cl_ann", body: "Hi" },
                        result,
                    },
                ]),
            });
        const failed = withResult({ status: 409, error: "dispute_closed" });
        expect(failed.started).toBe(false);
        expect(failed.stale).toBe(true);
        expect(failed.failed).toBe(true);
        expect(failed.intent).toBe("danger");
        expect(failed.draftStep).toBe(0);
        expect(failed.steps[0]?.error).toBe(strings.api.disputeClosed);
        const sent = withResult({ status: 201 });
        expect(sent.started).toBe(true);
        expect(sent.stale).toBe(false);
        expect(sent.draftStep).toBeNull();
    });

    it("keeps a failed draft editable while the thread is unchanged", () => {
        const failed = build({
            steps: JSON.stringify([
                {
                    route: "POST /v1/messages",
                    body: { client_id: "cl_ann", body: "Hi" },
                    result: { status: 409, error: "dispute_closed" },
                },
            ]),
        });
        expect(failed.stale).toBe(false);
        expect(failed.failed).toBe(true);
        expect(failed.draftStep).toBe(0);
        expect(isLive(failed)).toBe(true);
    });

    it("shows a running step as in progress until its run's lock lapses, then as failed", () => {
        const running = (updated_at: string) =>
            build({
                updated_at,
                last_message_at: "2026-10-13T16:30:00Z",
                steps: JSON.stringify([
                    {
                        route: "POST /v1/messages",
                        body: { client_id: "cl_ann", body: "Hi" },
                        result: { running: true },
                    },
                ]),
            });
        const recent = running("2026-10-13T16:58:01Z");
        expect(recent.started).toBe(true);
        expect(recent.stale).toBe(false);
        expect(recent.failed).toBe(false);
        expect(recent.draftStep).toBeNull();
        expect(recent.steps[0]?.state).toBe("running");
        expect(recent.running).toBe(true);
        expect(recent.steps[0]?.error).toBeNull();
        const left = running("2026-10-13T16:58:00Z");
        expect(left.stale).toBe(false);
        expect(left.failed).toBe(true);
        expect(left.running).toBe(false);
        expect(isLive(left)).toBe(true);
        expect(left.steps[0]?.state).toBe("failed");
        expect(left.steps[0]?.error).toBe(strings.proposals.stepFailed);
    });

    it("asks the owner a question when the reply needs a fact, with an empty answer", () => {
        const p = build({
            steps: JSON.stringify([
                {
                    route: "POST /v1/notes",
                    body: { parent_type: "business", parent_id: "bz_1", body: "" },
                    question: "Do you groom in the rain?",
                },
            ]),
        });
        expect(p.kind).toBe("question");
        expect(p.question).toBe("Do you groom in the rain?");
        expect(p.detail).toBe("Do you groom in the rain?");
        expect(p.draft).toBe("");
        expect(p.steps[0]?.title).toBe(strings.proposals.step.rememberBusiness);
    });
});

describe("a prepared follow-up and dispute evidence", () => {
    it("names the invoice, what is owed and when the automatic notice went out", () => {
        const p = build(followUp);
        expect(p.kind).toBe("follow_up");
        expect(p.intent).toBe("warning");
        expect(p.title).toBe(strings.proposals.followUpTitle(1003));
        expect(p.detail).toBe(strings.proposals.followUpDetail("Ann Lee", "$120.00", 11));
        expect(p.reason).toBe(
            strings.proposals.followUpReason(
                1003,
                11,
                "$120.00",
                formatMonthDay(parseTimestamp("2026-10-03T16:00:00Z"), ZONE),
            ),
        );
        expect(p.steps[0]?.title).toBe(strings.proposals.step.remind);
        expect(p.draftStep).toBeNull();
    });

    it("adds the client's next visit when it is within a week, and opens the invoiced visit", () => {
        const soon = "2026-10-15T18:00:00Z";
        const p = build({ ...followUp, next_visit_at: soon, visit_id: "bk_1" });
        expect(p.detail).toBe(
            formatParts([
                strings.proposals.followUpDetail("Ann Lee", "$120.00", 11),
                strings.proposals.followUpNextVisit(formatWeekdayTime(new Date(soon), ZONE)),
            ]),
        );
        expect(p.bookingId).toBe("bk_1");
        expect(p.sources.map((s) => s.key)).toEqual(["invoice", "visit", "client"]);
        expect(build({ ...followUp, next_visit_at: "2026-10-20T18:00:00Z" }).detail).toBe(
            strings.proposals.followUpDetail("Ann Lee", "$120.00", 11),
        );
    });

    it("goes stale when the invoice changes, such as a payment, after it was made", () => {
        expect(build({ ...followUp, subject_updated_at: "2026-10-13T16:10:00Z" }).stale).toBe(true);
        expect(build({ ...followUp, subject_found: null }).stale).toBe(true);
    });

    it("lasts until the bank's date for dispute evidence", () => {
        const evidence: Partial<ProposalRow> = {
            subject_type: "payment",
            subject_id: "pay_1",
            subject_found: "pay_1",
            steps: JSON.stringify([
                {
                    route: "POST /v1/payments/pay_1/dispute-evidence",
                    body: { body: "Ann booked and attended." },
                },
            ]),
            payment_cents: 8000,
            payment_currency: "CAD",
            dispute_respond_by: "2026-10-20T06:59:00Z",
            subject_updated_at: "2026-10-12T00:00:00Z",
        };
        const p = build(evidence);
        expect(p.kind).toBe("dispute_evidence");
        expect(p.intent).toBe("danger");
        expect(p.expiresAt?.toISOString()).toBe("2026-10-20T06:59:00.000Z");
        expect(p.draft).toBe("Ann booked and attended.");
        expect(p.sources[0]).toMatchObject({ target: "disputes", refId: "pay_1" });
        expect(build(evidence, new Date("2026-10-20T07:00:00Z")).stale).toBe(true);

        const full = build({
            ...evidence,
            visit_id: "bk_1",
            visit_checked_in_at: "2026-10-01T17:00:00Z",
            visit_completed_at: "2026-10-01T18:00:00Z",
            agreement_id: "sig_1",
            client_thread_id: "th_1",
            receipt_invoice_id: "inv_1001",
            receipt_number: 1001,
        });
        const at = (iso: string): string => formatDayTime(new Date(iso), ZONE);
        expect(full.sources.map((s) => [s.label, s.target, s.refId])).toEqual([
            [strings.proposals.sources.dispute, "disputes", "pay_1"],
            [strings.proposals.sources.visit, "booking", "bk_1"],
            [
                strings.proposals.sources.checkInOut(
                    at("2026-10-01T17:00:00Z"),
                    at("2026-10-01T18:00:00Z"),
                ),
                "booking",
                "bk_1",
            ],
            [strings.proposals.sources.agreement, "agreement", "sig_1"],
            [strings.proposals.sources.texts, "message", "cl_ann"],
            [strings.proposals.sources.receipt(1001), "invoice", "inv_1001"],
            ["Ann Lee", "client", "cl_ann"],
        ]);
        expect(
            build({ ...evidence, visit_id: "bk_1", visit_checked_in_at: "2026-10-01T17:00:00Z" })
                .sources[2]?.label,
        ).toBe(strings.proposals.sources.checkedIn(at("2026-10-01T17:00:00Z")));
    });

    it("says who approved a decided proposal and when", () => {
        const p = build({
            ...followUp,
            status: "approved",
            decided_by_name: "Hannah Wong",
            updated_at: "2026-10-12T18:00:00Z",
        });
        expect(p.approvedBy).toBe(
            strings.proposals.approvedBy(
                "Hannah Wong",
                formatMonthDay(parseTimestamp("2026-10-12T18:00:00Z"), ZONE),
            ),
        );
        expect(p.stale).toBe(false);
    });
});

describe("listing proposals", () => {
    const all = [
        build(),
        build({ ...followUp, id: "prp_snoozed", snoozed_until: "2026-10-14T16:00:00Z" }),
        build({ ...followUp, id: "prp_done", status: "approved" }),
        build({ id: "prp_stale", subject_id: "th_2", last_message_at: "2026-10-13T16:30:00Z" }),
    ];

    it("splits Today's open work from snoozed, and hides stale and decided proposals", () => {
        const today = listProposals(all, { kind: "today" });
        expect(today.open.map((p) => p.id)).toEqual(["prp_1"]);
        expect(today.snoozed.map((p) => p.id)).toEqual(["prp_snoozed"]);
        expect(today.snoozed[0]?.snoozeLabel).toBe(
            strings.proposals.snoozedUntil(
                formatWeekdayTime(new Date("2026-10-14T16:00:00Z"), ZONE),
            ),
        );
        expect(today.line).toBe(strings.proposals.recordLine(1));
    });

    it("scopes to a thread, an invoice and a client's records", () => {
        expect(listProposals(all, { kind: "thread", id: "th_1" }).open.map((p) => p.id)).toEqual([
            "prp_1",
        ]);
        const invoice = listProposals(all, { kind: "invoice", id: "inv_1003" });
        expect(invoice.open).toEqual([]);
        expect(invoice.approved.map((p) => p.id)).toEqual(["prp_done"]);
        expect(listProposals(all, { kind: "client", id: "cl_ann" }).line).toBe(
            strings.proposals.recordLine(1),
        );
        expect(listProposals(all, { kind: "client", id: "cl_other" }).line).toBeNull();
    });

    it("lists a follow-up on the visit its invoice billed", () => {
        const billed = build({ ...followUp, id: "prp_billed", visit_id: "bk_1" });
        const visit = listProposals([...all, billed], { kind: "booking", id: "bk_1" });
        expect(visit.open.map((p) => p.id)).toEqual(["prp_billed"]);
        expect(listProposals(all, { kind: "booking", id: "bk_1" }).line).toBeNull();
    });

    it("reads the replica through useProposals while the assistant is on", () => {
        replicaRows = [row(), row({ ...followUp })];
        const { result } = renderHook(() => useProposals({ kind: "today" }), {
            wrapper: assistant(true),
        });
        expect(result.current.open.map((p) => p.kind)).toEqual(["reply", "follow_up"]);
        replicaRows = [];
    });

    it("shows no prepared work while the assistant is off, though the replica still has it", () => {
        replicaRows = [row(), row({ ...followUp, status: "approved" }), row({ id: "prp_later" })];
        for (const wrapper of [assistant(false), undefined]) {
            const { result } = renderHook(() => useProposals({ kind: "today" }), { wrapper });
            expect(result.current).toMatchObject({ open: [], snoozed: [], approved: [] });
            expect(result.current.line).toBeNull();
        }
        replicaRows = [];
    });
});

describe("steps", () => {
    it("describes each route a step calls in plain words", () => {
        const steps = changeSteps(
            parseSteps([
                { route: "POST /v1/notes", body: { parent_type: "booking", body: "Calm" } },
                {
                    route: "POST /v1/bookings/bk_1/addons",
                    body: { item_id: "it_balm", quantity: 2 },
                },
                {
                    route: "POST /v1/bookings",
                    body: { client_id: "cl_ann", starts_at: "2026-11-24T18:00:00Z" },
                },
                { route: "PATCH /v1/bookings/bk_1", body: { starts_at: "2026-10-17T17:00:00Z" } },
                { route: "PATCH /v1/bookings/bk_1", body: { status: "canceled" } },
                { route: "POST /v1/notes", body: { parent_type: "user", body: "Short" } },
                { route: "DELETE /v1/clients/cl_1", body: {} },
            ]),
            NAMES,
            ZONE,
        );
        expect(steps.map((s) => s.icon)).toEqual([
            "note",
            "bag",
            "calendar",
            "calendar",
            "calendar",
            "note",
            "edit",
        ]);
        expect(steps[0]?.title).toBe(strings.proposals.step.visitNote);
        expect(steps[1]?.title).toBe(strings.proposals.step.addon("Paw Balm", 2));
        expect(steps[2]?.title).toContain("Ann Lee");
        expect(steps[4]?.title).toBe(strings.proposals.step.cancel);
        expect(steps[5]?.title).toBe(strings.proposals.step.rememberPersonal);
        expect(steps[6]?.title).toBe(strings.proposals.step.other);
    });

    it("reads nothing from steps that aren't a list", () => {
        expect(parseSteps("not json")).toEqual([]);
        expect(parseSteps("{}")).toEqual([]);
    });

    it("builds a chat card and the shared card props from it", () => {
        const p = chatProposal(
            out({ conversation_id: "cnv_1", source: "chat", subject_type: null, subject_id: null }),
            NAMES,
            ZONE,
        );
        expect(p.kind).toBe("chat");
        expect(p.draft).toBe("Hi");
        expect(changeCard(p)).toEqual({
            title: strings.proposals.chatTitle,
            label: strings.proposals.writtenByAssistant,
            detail: undefined,
            status: undefined,
            intent: "accent",
            steps: p.steps,
        });
        expect(changeCard(chatProposal(out({ status: "approved" }), NAMES, ZONE)).status).toBe(
            strings.proposals.statusApproved,
        );
    });

    it("leaves the draft's words out of its step while the editor shows", () => {
        const p = build();
        expect(p.draftStep).toBe(0);
        expect(changeCard(p).steps[0]?.text).toBe(p.draft);
        expect(changeCard(p, { editing: true }).steps[0]?.text).toBeNull();
        const question = build({
            steps: JSON.stringify([
                {
                    route: "POST /v1/messages",
                    body: { client_id: "cl_ann", body: "" },
                    question: "Which day suits?",
                    result: null,
                },
            ]),
        });
        expect(changeCard(question, { editing: true }).steps).toEqual(question.steps);
    });

    it("keeps a failed card live to approve again, but not a stale or decided one", () => {
        const failed = chatProposal(out({ failed: true }), NAMES, ZONE);
        expect(isLive(failed)).toBe(true);
        expect(isLive({ ...failed, stale: true })).toBe(false);
        expect(isLive(chatProposal(out({ status: "approved" }), NAMES, ZONE))).toBe(false);
    });

    it("shows a chat card's running step as failed once the server says the run died", () => {
        const steps = [
            {
                route: "POST /v1/messages",
                body: { client_id: "cl_ann", body: "Hi" },
                result: { running: true },
            },
        ];
        const now = chatProposal(out({ steps }), NAMES, ZONE);
        expect(now.started).toBe(true);
        expect(now.draftStep).toBeNull();
        expect(now.steps[0]?.state).toBe("running");
        const died = out({ steps, failed: true });
        expect(chatProposal(died, NAMES, ZONE).steps[0]?.state).toBe("failed");
        expect(runFailure(died)).toBe(strings.proposals.stepFailed);
    });

    it("edits a wrap-up's text to the client, not the note before it", () => {
        const wrapUp = out({
            conversation_id: "cnv_1",
            source: "chat",
            subject_type: "booking",
            subject_id: "bk_1",
            steps: [
                { route: "POST /v1/notes", body: { parent_type: "booking", body: "Calm" } },
                { route: "POST /v1/bookings/bk_1/addons", body: { item_id: "it_balm" } },
                { route: "POST /v1/bookings", body: { client_id: "cl_ann" } },
                { route: "POST /v1/messages", body: { client_id: "cl_ann", body: "See you!" } },
            ],
        });
        const p = chatProposal(wrapUp, NAMES, ZONE);
        expect(p.draftStep).toBe(3);
        expect(p.draft).toBe("See you!");
        const card = changeCard(p, { editing: true }).steps;
        expect(card.map((step) => step.text)).toEqual(["Calm", null, null, null]);
        const noteOnly = out({ steps: [{ route: "POST /v1/notes", body: { body: "Calm" } }] });
        expect(chatProposal(noteOnly, NAMES, ZONE).draftStep).toBe(0);
    });

    it("names the editor after the step it edits", () => {
        const one = (route: string) =>
            chatProposal(out({ steps: [{ route, body: { body: "Hi" } }] }), NAMES, ZONE).draftLabel;
        expect(one("POST /v1/messages")).toBe(strings.proposals.draftLabel);
        expect(one("POST /v1/notes")).toBe(strings.proposals.noteLabel);
        expect(one("POST /v1/payments/pay_1/dispute-evidence")).toBe(
            strings.proposals.evidenceLabel,
        );
    });

    it("shows a running card as running, and it can't be decided until the run ends", () => {
        const steps = [
            {
                route: "POST /v1/messages",
                body: { client_id: "cl_ann", body: "Hi" },
                result: { status: 201 },
            },
            {
                route: "POST /v1/bookings",
                body: { client_id: "cl_ann" },
                result: { running: true },
            },
        ];
        const now = chatProposal(out({ steps }), NAMES, ZONE);
        expect(now.running).toBe(true);
        expect(now.steps.map((step) => step.state)).toEqual(["done", "running"]);
        expect(changeCard(now).status).toBe(strings.proposals.statusRunning);
        expect(isLive(now)).toBe(false);
        expect(chatProposal(out({ steps, failed: true }), NAMES, ZONE).running).toBe(false);
        const playbook = build({
            steps: JSON.stringify(steps),
            updated_at: "2026-10-13T16:59:00Z",
        });
        expect(playbook.running).toBe(true);
        expect(isLive(playbook)).toBe(false);
        const left = build({ steps: JSON.stringify(steps), updated_at: "2026-10-13T16:00:00Z" });
        expect(left.running).toBe(false);
        expect(left.failed).toBe(true);
    });

    it("explains a run that left a step refused", () => {
        expect(runFailure(out())).toBeNull();
        expect(
            runFailure(
                out({
                    failed: true,
                    steps: [
                        {
                            route: "POST /v1/messages",
                            body: {},
                            result: { status: 409, error: "unknown_code" },
                        },
                    ],
                }),
            ),
        ).toBe(strings.proposals.stepFailed);
    });
});

describe("snoozing and approving several", () => {
    it("offers tomorrow and next week at 9 a.m. in the business's zone", () => {
        const [tomorrow, week] = snoozeChoices(NOW, ZONE, null);
        expect(tomorrow?.until.toISOString()).toBe("2026-10-14T16:00:00.000Z");
        expect(week?.until.toISOString()).toBe("2026-10-20T16:00:00.000Z");
    });

    it("offers no snooze that would outlast the card", () => {
        const threeDays = new Date("2026-10-16T17:00:00Z");
        expect(snoozeChoices(NOW, ZONE, threeDays).map((c) => c.key)).toEqual(["tomorrow"]);
        const hourLeft = new Date("2026-10-13T18:00:00Z");
        expect(snoozeChoices(NOW, ZONE, hourLeft)).toEqual([]);
    });

    it("counts what a batch approval sent and what it couldn't", () => {
        const approved = { id: "a", proposal: out({ status: "approved" }) };
        expect(approvalSummary([approved, approved])).toBe(strings.proposals.approvedMany(2));
        expect(approvalSummary([approved, { id: "b", error: "proposal_stale" }])).toBe(
            strings.proposals.approvedSome(1, 1),
        );
    });

    it("leaves out of a batch a follow-up whose step already ran", () => {
        const failed = build({
            ...followUp,
            id: "prp_failed",
            steps: JSON.stringify([
                {
                    route: "POST /v1/invoices/inv_1003/remind",
                    body: {},
                    result: { status: 409, error: "invoice_paid" },
                },
            ]),
        });
        expect(batchable([failed, build(followUp), build()]).map((p) => p.id)).toEqual(["prp_inv"]);
    });

    it("approves the selected follow-ups once, even when pressed twice", async () => {
        let answer: (v: unknown) => void = () => undefined;
        const post = vi.fn().mockImplementation(
            () =>
                new Promise((resolve) => {
                    answer = resolve;
                }),
        );
        const api = { post } as unknown as ApiLike;
        const proposals = [build(followUp), build({ ...followUp, id: "prp_inv2" }), build()];
        const { result } = renderHook(() => useApproveMany(api, proposals));
        expect(result.current.candidates.map((p) => p.id)).toEqual(["prp_inv", "prp_inv2"]);
        act(() => {
            result.current.selectAll();
        });
        expect(result.current.approveLabel).toBe(strings.proposals.approveSelected(2));
        act(() => {
            result.current.approve();
            result.current.approve();
        });
        expect(post).toHaveBeenCalledTimes(1);
        expect(post).toHaveBeenCalledWith("/v1/proposals/approve", {
            ids: ["prp_inv", "prp_inv2"],
        });
        await act(async () => {
            answer([
                { id: "prp_inv", proposal: out({ status: "approved" }) },
                { id: "prp_inv2", proposal: out({ status: "approved" }) },
            ]);
            await Promise.resolve();
        });
        expect(result.current.summary).toBe(strings.proposals.approvedMany(2));
        expect(result.current.selected.size).toBe(0);
    });
});

describe("reviewing a proposal", () => {
    it("sends an edited draft as one edit and closes once approved", async () => {
        const post = vi.fn().mockResolvedValue(out({ status: "approved" }));
        const api = { post } as unknown as ApiLike;
        const p = build();
        const { result } = renderHook(() => useProposalReview(api, p));
        expect(result.current.text).toBe(p.draft);
        expect(result.current.canEdit).toBe(true);
        act(() => {
            result.current.setText("Saturday at 10 works. See you then!");
        });
        expect(result.current.edited).toBe(true);
        await act(async () => {
            result.current.approve();
            await Promise.resolve();
        });
        expect(post).toHaveBeenCalledWith("/v1/proposals/prp_1/approve", {
            edits: [{ step: 0, text: "Saturday at 10 works. See you then!" }],
        });
        expect(result.current.outcome).toBe("approved");
    });

    it("approves an unedited draft with no edits", async () => {
        const post = vi.fn().mockResolvedValue(out({ status: "approved" }));
        const { result } = renderHook(() =>
            useProposalReview({ post } as unknown as ApiLike, build()),
        );
        await act(async () => {
            result.current.approve();
            await Promise.resolve();
        });
        expect(post).toHaveBeenCalledWith("/v1/proposals/prp_1/approve", { edits: [] });
    });

    it("answers a question through the answer route", async () => {
        const post = vi.fn().mockResolvedValue(out({ status: "approved" }));
        const question = build({
            steps: JSON.stringify([
                { route: "POST /v1/notes", body: { body: "" }, question: "Rain policy?" },
            ]),
        });
        const { result } = renderHook(() =>
            useProposalReview({ post } as unknown as ApiLike, question),
        );
        expect(result.current.approveLabel).toBe(strings.proposals.answer);
        expect(result.current.canApprove).toBe(false);
        act(() => {
            result.current.setText("We groom in light rain.");
        });
        await act(async () => {
            result.current.approve();
            await Promise.resolve();
        });
        expect(post).toHaveBeenCalledWith("/v1/proposals/prp_1/answer", {
            text: "We groom in light rain.",
        });
    });

    it("keeps an answer within the room its question leaves in one memory", () => {
        const asked = "Q".repeat(149) + "?";
        const question = build({
            steps: JSON.stringify([
                { route: "POST /v1/notes", body: { body: "" }, question: asked },
            ]),
        });
        const { result } = renderHook(() =>
            useProposalReview({ post: vi.fn() } as unknown as ApiLike, question),
        );
        expect(answerRoom(asked)).toBe(149);
        expect(result.current.maxLength).toBe(149);
        expect(result.current.hint).toBe(strings.proposals.answerLeft(149));
        act(() => {
            result.current.setText("a".repeat(150));
        });
        expect(result.current.canApprove).toBe(false);
        act(() => {
            result.current.setText("a".repeat(149));
        });
        expect(result.current.hint).toBe(strings.proposals.answerLeft(0));
        expect(result.current.canApprove).toBe(true);
        const reply = renderHook(() =>
            useProposalReview({ post: vi.fn() } as unknown as ApiLike, build()),
        );
        expect(reply.result.current.maxLength).toBeUndefined();
    });

    it("can't approve, dismiss or snooze a card while another run is under way", () => {
        const running = build({
            steps: JSON.stringify([
                { route: "POST /v1/messages", body: { body: "Hi" }, result: { running: true } },
            ]),
            updated_at: "2026-10-13T16:59:00Z",
        });
        const { result } = renderHook(() =>
            useProposalReview({ post: vi.fn() } as unknown as ApiLike, running),
        );
        expect(result.current.canApprove).toBe(false);
        expect(result.current.canDismiss).toBe(false);
        expect(result.current.canSnooze).toBe(false);
    });

    it("can't approve a card that left the lists while open, and says it's out of date", () => {
        const gone = goneStale(build());
        expect(gone.intent).toBe("neutral");
        const { result } = renderHook(() =>
            useProposalReview({ post: vi.fn() } as unknown as ApiLike, gone),
        );
        expect(result.current.canApprove).toBe(false);
        expect(result.current.canEdit).toBe(false);
        expect(result.current.note).toBe(strings.proposals.statusStale);
    });

    it("shows the out-of-date refusal and stays open", async () => {
        const refused = Object.assign(new Error("409"), { status: 409, code: "proposal_stale" });
        const post = vi.fn().mockRejectedValue(refused);
        const { result } = renderHook(() =>
            useProposalReview({ post } as unknown as ApiLike, build()),
        );
        await act(async () => {
            result.current.approve();
            await Promise.resolve();
        });
        expect(result.current.error).toBe(strings.api.proposalStale);
        expect(result.current.outcome).toBeNull();
    });

    it("keeps a failed run open with the refused step's reason", async () => {
        const post = vi.fn().mockResolvedValue(
            out({
                failed: true,
                steps: [
                    {
                        route: "POST /v1/messages",
                        body: {},
                        result: { status: 409, error: "dispute_closed" },
                    },
                ],
            }),
        );
        const { result } = renderHook(() =>
            useProposalReview({ post } as unknown as ApiLike, build()),
        );
        await act(async () => {
            result.current.approve();
            await Promise.resolve();
        });
        expect(result.current.error).toBe(strings.api.disputeClosed);
        expect(result.current.outcome).toBeNull();
        expect(result.current.result?.failed).toBe(true);
    });

    it("dismisses and snoozes through their routes", async () => {
        const post = vi.fn().mockResolvedValue(out({ status: "dismissed" }));
        const { result } = renderHook(() =>
            useProposalReview({ post } as unknown as ApiLike, build()),
        );
        await act(async () => {
            result.current.dismiss();
            await Promise.resolve();
        });
        expect(result.current.outcome).toBe("dismissed");
        post.mockResolvedValue(out({ snoozed: true }));
        const until = new Date("2026-10-14T16:00:00Z");
        await act(async () => {
            result.current.snooze(until);
            await Promise.resolve();
        });
        expect(post).toHaveBeenLastCalledWith("/v1/proposals/prp_1/snooze", {
            until: until.toISOString(),
        });
        expect(result.current.outcome).toBe("snoozed");
    });

    it("marks the client's texts read once their reply is approved", async () => {
        const post = vi.fn().mockResolvedValue(out({ status: "approved" }));
        const { result } = renderHook(() =>
            useProposalReview({ post } as unknown as ApiLike, build()),
        );
        await act(async () => {
            result.current.approve();
            await Promise.resolve();
        });
        expect(post).toHaveBeenLastCalledWith("/v1/threads/th_1/read", {});
    });

    it("starts each new proposal from its own draft, not the last one's edit", () => {
        const post = vi.fn().mockResolvedValue(out());
        const api = { post } as unknown as ApiLike;
        const { result, rerender } = renderHook(({ p }) => useProposalReview(api, p), {
            initialProps: { p: build({ id: "prp_A" }) },
        });
        act(() => {
            result.current.setText("my edit of A");
        });
        rerender({ p: build({ id: "prp_B" }) });
        expect(result.current.edited).toBe(false);
        act(() => {
            result.current.approve();
        });
        expect(post).toHaveBeenCalledWith("/v1/proposals/prp_B/approve", { edits: [] });
    });

    it("disables approving offline, with the reason", () => {
        connected = false;
        const post = vi.fn();
        const { result } = renderHook(() =>
            useProposalReview({ post } as unknown as ApiLike, build()),
        );
        expect(result.current.canApprove).toBe(false);
        expect(result.current.canDismiss).toBe(false);
        expect(result.current.canSnooze).toBe(false);
        expect(result.current.note).toBe(strings.proposals.offline);
        act(() => {
            result.current.approve();
            result.current.dismiss();
        });
        expect(post).not.toHaveBeenCalled();
        connected = true;
    });

    it("offers only the snoozes that end before the card expires", () => {
        const { result } = renderHook(() =>
            useProposalReview({ post: vi.fn() } as unknown as ApiLike, build()),
        );
        expect(result.current.canDismiss).toBe(true);
        expect(result.current.canSnooze).toBe(true);
        expect(result.current.snoozeChoices.map((c) => c.key)).toEqual(["tomorrow"]);
    });

    it("can't approve a stale proposal", () => {
        const { result } = renderHook(() =>
            useProposalReview(
                { post: vi.fn() } as unknown as ApiLike,
                build({ last_message_at: "2026-10-13T16:30:00Z" }),
            ),
        );
        expect(result.current.canApprove).toBe(false);
        expect(result.current.canEdit).toBe(false);
        expect(result.current.note).toBe(strings.proposals.statusStale);
    });
});
