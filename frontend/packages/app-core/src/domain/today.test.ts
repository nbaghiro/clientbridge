import { describe, expect, it } from "vitest";

import { formatMonthDay, parseTimestamp, relativeDayTime } from "../datetime";
import { formatList, formatParts } from "../format";
import { strings } from "../strings";
import { type Proposal, type ProposalRow, buildProposal } from "./proposals";
import {
    arrivalWords,
    buildAgenda,
    coveredSubjects,
    disputeAttention,
    ownerAttention,
    proposalAttention,
    staffAttention,
    firstRunLayout,
    greeting,
    requestAttention,
    visitAction,
    visitActionLabel,
} from "./today";

const ZONE = "America/Vancouver";

const row = (over: Record<string, unknown>) => ({
    slot_id: "ss_1",
    starts_at: "2026-10-06T16:00:00Z",
    ends_at: "2026-10-06T17:00:00Z",
    staff_id: "st_owner",
    capacity: 1,
    item_name: "Full Groom",
    item_kind: "service",
    item_color: "#3F5E80",
    item_image_file_id: null,
    item_price_cents: 8000,
    booking_id: "bk_1",
    booking_status: "confirmed",
    price_cents: 7500,
    addons_cents: 0,
    client_id: "cl_ann",
    client_name: "Ann Lee",
    client_phone: null,
    subject_name: null,
    subject_attributes: null,
    deposit_amount_cents: 2000,
    deposit_status: "collected",
    departed_at: null,
    checked_in_at: null,
    staff_name: "Hannah Wong",
    staff_title: null,
    staff_role: "owner",
    staff_color: null,
    ...over,
});

describe("buildAgenda", () => {
    const now = new Date("2026-10-06T16:30:00Z");

    it("marks what is done, in progress and next, in time order", () => {
        const agenda = buildAgenda(
            [
                row({
                    slot_id: "ss_3",
                    booking_id: "bk_3",
                    starts_at: "2026-10-06T20:00:00Z",
                    ends_at: "2026-10-06T21:00:00Z",
                }),
                row({
                    slot_id: "ss_0",
                    booking_id: "bk_0",
                    starts_at: "2026-10-06T14:00:00Z",
                    ends_at: "2026-10-06T15:00:00Z",
                }),
                row({}),
                row({
                    slot_id: "ss_2",
                    booking_id: "bk_2",
                    starts_at: "2026-10-06T18:00:00Z",
                    ends_at: "2026-10-06T19:00:00Z",
                    checked_in_at: "2026-10-06T16:20:00Z",
                }),
            ],
            now,
            ZONE,
        );
        expect(agenda.map((a) => [a.id, a.state])).toEqual([
            ["bk_0", "done"],
            ["bk_1", "now"],
            ["bk_2", "next"],
            ["bk_3", "later"],
        ]);
        expect(agenda[2]?.checkedIn).toBe(true);
        expect(agenda[2]?.minutesAway).toBe(90);
        expect(agenda[1]?.depositPaidCents).toBe(2000);
        expect(agenda[1]?.priceCents).toBe(7500);
    });

    it("prices a visit with the add-ons it is billed with", () => {
        const [visit] = buildAgenda([row({ addons_cents: 4500 })], now, ZONE);
        expect(visit?.priceCents).toBe(7500 + 4500);
    });

    it("folds a class into one row priced by its seats", () => {
        const seat = { slot_id: "ss_c", capacity: 6, item_kind: "class", item_name: "Puppy class" };
        const agenda = buildAgenda(
            [
                row({ ...seat, booking_id: "bk_a", price_cents: 3000 }),
                row({ ...seat, booking_id: "bk_b", price_cents: 3000, addons_cents: 800 }),
            ],
            now,
            ZONE,
        );
        expect(agenda).toHaveLength(1);
        expect(agenda[0]).toMatchObject({
            id: "ss_c",
            isClass: true,
            clientName: "Puppy class",
            serviceName: "2 of 6 booked",
            priceCents: 6800,
            bookingId: null,
        });
        const only = agenda[0];
        expect(only === undefined ? undefined : visitAction(only)).toBeNull();
    });

    it("keeps a no-show out of the queue and offers checkout once checked in", () => {
        const [noShow, later] = buildAgenda(
            [
                row({ booking_status: "no_show", starts_at: "2026-10-06T16:10:00Z" }),
                row({
                    slot_id: "ss_9",
                    booking_id: "bk_9",
                    starts_at: "2026-10-06T19:00:00Z",
                    ends_at: "2026-10-06T20:00:00Z",
                    checked_in_at: "2026-10-06T16:00:00Z",
                }),
            ],
            now,
            ZONE,
        );
        expect(noShow?.state).toBe("no_show");
        expect(noShow === undefined ? undefined : visitAction(noShow)).toBeNull();
        expect(later === undefined ? undefined : visitAction(later)).toBe("checkout");
    });
});

describe("a visit at the client's place", () => {
    const now = new Date("2026-10-06T15:00:00Z");
    const [ahead] = buildAgenda([row({})], now, ZONE);
    const [onTheWay] = buildAgenda([row({ departed_at: "2026-10-06T15:40:00Z" })], now, ZONE);
    const [arrived] = buildAgenda(
        [row({ departed_at: "2026-10-06T15:40:00Z", checked_in_at: "2026-10-06T15:58:00Z" })],
        now,
        ZONE,
    );

    it("is set off for, then arrived at, then checked out", () => {
        expect(ahead && visitAction(ahead, "site")).toBe("depart");
        expect(onTheWay && visitAction(onTheWay, "site")).toBe("checkIn");
        expect(arrived && visitAction(arrived, "site")).toBe("checkout");
        expect(ahead && visitAction(ahead, "vehicle")).toBe("depart");
        expect(onTheWay && visitAction(onTheWay, "vehicle")).toBe("checkIn");
        expect(ahead && visitAction(ahead, "pet")).toBe("checkIn");
    });

    it("names arriving on site for a site business and checking in for the others", () => {
        expect(arrivalWords("site").done).toBe(strings.today.onSite);
        expect(visitActionLabel("checkIn", "site")).toBe(strings.today.arrive);
        expect(visitActionLabel("checkIn", "property")).toBe(strings.today.checkIn);
        expect(visitActionLabel("checkIn", "vehicle")).toBe(strings.today.checkIn);
        expect(visitActionLabel("depart", "site")).toBe(strings.today.depart);
    });
});

describe("requestAttention", () => {
    const now = parseTimestamp("2026-10-06T16:00:00Z");
    const request = (over: Record<string, unknown>) => ({
        booking_id: "bk_1",
        client_id: "cl_ann",
        staff_id: "st_owner",
        recurrence_id: null,
        starts_at: "2026-10-07T17:00:00Z",
        client_name: "Ann Lee",
        item_name: "Large Dog Groom",
        ...over,
    });

    it("lists each waiting request as a review that opens the visit", () => {
        const [item] = requestAttention([request({})], now, ZONE);
        expect(item).toEqual({
            key: "req-bk_1",
            intent: "warning",
            icon: "calendar",
            title: strings.today.attention.requestTitle,
            detail: strings.today.attention.requestDetail(
                "Ann Lee",
                "Large Dog Groom",
                relativeDayTime(parseTimestamp("2026-10-07T17:00:00Z"), ZONE, now),
            ),
            action: strings.today.attention.requestAction,
            act: "open",
            target: "booking",
            refId: "bk_1",
            proposalId: null,
        });
    });

    it("counts a program enrolment once, by its first day", () => {
        const days = [
            request({ booking_id: "bk_a", recurrence_id: "rc_camp" }),
            request({
                booking_id: "bk_b",
                recurrence_id: "rc_camp",
                starts_at: "2026-10-08T17:00:00Z",
            }),
            request({ booking_id: "bk_c", client_id: "cl_bo", recurrence_id: "rc_camp" }),
            request({ booking_id: "bk_d" }),
        ];
        expect(requestAttention(days, now, ZONE).map((a) => a.refId)).toEqual([
            "bk_a",
            "bk_c",
            "bk_d",
        ]);
    });
});

describe("greeting", () => {
    it("greets by the time of day and first name", () => {
        expect(greeting(9, "Hannah Wong")).toBe("Good morning, Hannah");
        expect(greeting(13, "Diego")).toBe("Good afternoon, Diego");
        expect(greeting(19, "")).toBe("Good evening");
    });
});

describe("firstRunLayout", () => {
    const quiet = {
        collectedCents: 0,
        paymentCount: 0,
        awaitingCents: 0,
        awaitingCount: 0,
        setAsideCents: 0,
        filingDue: null,
        filingDays: null,
    };

    it("leads with the guide on a new account and hides the empty figures", () => {
        expect(firstRunLayout(0, quiet, { complete: false, dismissed: false })).toEqual({
            guide: true,
            money: false,
        });
    });

    it("keeps the usual Today once money is moving, even with setup left", () => {
        const open = { ...quiet, awaitingCents: 4500, awaitingCount: 1 };
        expect(firstRunLayout(0, open, { complete: false, dismissed: false })).toEqual({
            guide: false,
            money: true,
        });
    });

    it("keeps the usual Today with visits booked, setup finished or figures still loading", () => {
        expect(firstRunLayout(2, quiet, { complete: false, dismissed: false }).guide).toBe(false);
        expect(firstRunLayout(0, quiet, { complete: true, dismissed: false }).guide).toBe(false);
        expect(firstRunLayout(0, null, { complete: false, dismissed: false }).guide).toBe(false);
    });

    it("keeps the guide away once the owner hides the setup list", () => {
        expect(firstRunLayout(0, quiet, { complete: false, dismissed: true })).toEqual({
            guide: false,
            money: true,
        });
    });
});

describe("an agenda row's pickups", () => {
    const now = new Date("2026-10-06T16:30:00Z");
    const pickups = JSON.stringify({
        pickups: [{ name: "Ngozi Nwosu" }, { name: "Tobi Adeyemi" }],
    });

    it("names who may collect a student on a one-to-one visit", () => {
        const [visit] = buildAgenda([row({ subject_attributes: pickups })], now, ZONE, "student");
        expect(visit?.pickup).toBe(
            strings.subjects.pickup.mayBePickedUpBy(formatList(["Ngozi Nwosu", "Tobi Adeyemi"])),
        );
    });

    it("stays empty for a class, a pet or a student with no list", () => {
        const [cls] = buildAgenda(
            [row({ capacity: 4, item_kind: "class", subject_attributes: pickups })],
            now,
            ZONE,
            "student",
        );
        expect(cls?.pickup).toBeNull();
        const dog = JSON.stringify({ species: "dog", breed: "Beagle" });
        const [pet] = buildAgenda([row({ subject_attributes: dog })], now, ZONE, "pet");
        expect(pet?.pickup).toBeNull();
        expect(buildAgenda([row({})], now, ZONE, "student")[0]?.pickup).toBeNull();
    });

    it("still names them after the business stops booking students", () => {
        const [visit] = buildAgenda([row({ subject_attributes: pickups })], now, ZONE, "pet");
        expect(visit?.pickup).toBe(
            strings.subjects.pickup.mayBePickedUpBy(formatList(["Ngozi Nwosu", "Tobi Adeyemi"])),
        );
    });
});

describe("an agenda row's title", () => {
    const now = new Date("2026-10-06T16:30:00Z");

    it("names the subject before the client, and only the client without one", () => {
        const [pet] = buildAgenda([row({ subject_name: "Biscuit" })], now, ZONE, "pet");
        expect(pet?.title).toBe(formatParts(["Biscuit", "Ann Lee"]));
        expect(pet?.clientName).toBe("Ann Lee");
        expect(buildAgenda([row({})], now, ZONE, "pet")[0]?.title).toBe("Ann Lee");
    });
});

describe("disputes on Today", () => {
    it("asks for a response to each open dispute and unanswered inquiry, by the bank's date", () => {
        const due = "2026-12-06T00:59:59Z";
        const items = disputeAttention(
            [
                {
                    id: "pay_d",
                    client_name: "Grace Lin",
                    amount_cents: 7875,
                    dispute_status: "needs_response",
                    dispute_respond_by: due,
                },
                {
                    id: "pay_i",
                    client_name: null,
                    amount_cents: 2000,
                    dispute_status: null,
                    dispute_respond_by: due,
                },
            ],
            ZONE,
        );
        const a = strings.today.attention;
        const day = formatMonthDay(parseTimestamp(due), ZONE);
        expect(items).toEqual([
            {
                key: "dsp-pay_d",
                intent: "danger",
                icon: "shield",
                title: a.disputeTitle,
                detail: a.disputeDetail("Grace Lin", "$78.75", day),
                action: a.disputeAction,
                act: "open",
                target: "disputes",
                refId: "pay_d",
                proposalId: null,
            },
            expect.objectContaining({
                title: a.inquiryTitle,
                detail: a.disputeDetail(a.walkIn, "$20.00", day),
                refId: "pay_i",
            }),
        ]);
    });
});

describe("prepared work on Today", () => {
    const now = new Date("2026-10-13T17:00:00Z");
    const prepared = (over: Partial<ProposalRow>): Proposal =>
        buildProposal(
            {
                id: "prp_1",
                subject_type: "thread",
                subject_id: "th_ann",
                status: "open",
                steps: JSON.stringify([
                    { route: "POST /v1/messages", body: { client_id: "cl_ann", body: "Hi Ann" } },
                ]),
                snoozed_until: null,
                decided_by: null,
                decided_by_name: null,
                created_at: "2026-10-13T16:00:00Z",
                updated_at: "2026-10-13T16:00:00Z",
                subject_found: "th_ann",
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
                last_message_at: "2026-10-13T15:00:00Z",
                last_inbound_at: "2026-10-13T15:00:00Z",
                last_inbound_body: "Saturday?",
                visit_id: null,
                visit_checked_in_at: null,
                visit_completed_at: null,
                receipt_invoice_id: null,
                receipt_number: null,
                agreement_id: null,
                client_thread_id: null,
                next_visit_at: null,
                ...over,
            },
            { clients: new Map(), items: new Map() },
            now,
            ZONE,
        );
    const reply = prepared({});
    const followUp = prepared({
        id: "prp_inv",
        subject_type: "invoice",
        subject_id: "inv_1",
        subject_found: "inv_1",
        steps: JSON.stringify([{ route: "POST /v1/invoices/inv_1/remind", body: {} }]),
        invoice_number: 1003,
        invoice_due_at: "2026-10-02T07:00:00Z",
        invoice_owed_cents: 12000,
        subject_updated_at: "2026-10-03T00:00:00Z",
    });

    it("says what was prepared and opens its review, keeping the record it's about", () => {
        expect(proposalAttention([reply, followUp])).toEqual([
            {
                key: "prp-prp_1",
                intent: "accent",
                icon: "sparkle",
                title: reply.title,
                detail: "Hi Ann",
                action: strings.proposals.review,
                act: "open",
                target: "inbox",
                refId: "th_ann",
                proposalId: "prp_1",
            },
            expect.objectContaining({
                intent: "warning",
                target: "invoice",
                refId: "inv_1",
                proposalId: "prp_inv",
            }),
        ]);
    });

    const invoice = (id: string) => ({
        id,
        status: "overdue",
        number: 1003,
        client_name: "Ann Lee",
        balance_cents: 12000,
        total_cents: 12000,
        due_at: "2026-10-02T07:00:00Z",
    });
    const thread = (id: string, client: string) => ({
        id,
        client_id: client,
        client_name: client,
        unread_count: 1,
        last_message_at: null,
        status: "open",
        last_body: null,
    });
    const input = (covered: ReadonlySet<string>) =>
        ({
            covered,
            agenda: [],
            invoices: [invoice("inv_1"), invoice("inv_2")],
            threads: [thread("th_ann", "Ann Lee"), thread("th_bo", "Bo Diaz")],
            items: [],
            pendingEarnings: { count: 0, cents: 0 },
            filingDue: null,
            filingCents: 0,
            now,
            zone: ZONE,
        }) as unknown as Parameters<typeof ownerAttention>[0];

    it("replaces Today's own item for the same invoice and thread, so nothing shows twice", () => {
        const before = ownerAttention(input(new Set()));
        expect(before.map((a) => a.key)).toEqual(["inv-inv_1", "inv-inv_2", "unread"]);
        const after = ownerAttention(
            input(coveredSubjects({ open: [reply, followUp], snoozed: [] })),
        );
        expect(after.map((a) => a.key)).toEqual(["inv-inv_2", "unread"]);
        expect(after[1]?.title).toBe(strings.today.attention.unreadTitle(1));
        expect(after[1]?.detail).toBe(strings.today.attention.unreadDetail("Bo"));
        const all = ownerAttention(
            input(
                coveredSubjects({
                    open: [reply],
                    snoozed: [prepared({ id: "p2", subject_id: "th_bo" })],
                }),
            ),
        );
        expect(all.map((a) => a.key)).toEqual(["inv-inv_1", "inv-inv_2"]);
    });

    it("leaves a staff member's unread thread to its prepared reply", () => {
        const agenda = [{ clientId: "Ann Lee" }] as unknown as Parameters<typeof staffAttention>[0];
        const threads = [thread("th_ann", "Ann Lee")] as unknown as Parameters<
            typeof staffAttention
        >[1];
        expect(staffAttention(agenda, threads, new Set())).toHaveLength(1);
        expect(
            staffAttention(agenda, threads, coveredSubjects({ open: [], snoozed: [reply] })),
        ).toEqual([]);
    });
});
