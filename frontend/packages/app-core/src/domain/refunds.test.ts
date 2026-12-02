import { describe, expect, it } from "vitest";

import { formatDate, zonedDate } from "../datetime";
import { strings } from "../strings";
import { disputeView, leftToRefund, partLabel, refundState } from "./refunds";

const ZONE = "America/Vancouver";

const s = strings.refunds;

type PaymentRow = Parameters<typeof refundState>[0];
type DisputeRow = Parameters<typeof disputeView>[0];

const payment = (amount: number, refunded: number): PaymentRow => ({
    id: "pay_1",
    client_id: "cl_1",
    client_name: "Ann",
    client_phone: "+12505550100",
    kind: "payment",
    method: "card",
    provider: "stripe",
    amount_cents: amount,
    paid_at: "2026-10-01T12:00:00Z",
    created_at: "2026-10-01T12:00:00Z",
    invoice_number: 7,
    charge_name: null,
    order_number: null,
    booking_id: null,
    gift_code: null,
    package_name: null,
    refunded_cents: refunded,
    fee_cents: 175,
    dispute_status: null,
    dispute_respond_by: null,
});

describe("refunds", () => {
    it("reads paid, partly refunded and refunded from what has gone back", () => {
        expect(refundState(payment(5000, 0))).toBe("paid");
        expect(refundState(payment(5000, -1))).toBe("paid");
        expect(refundState(payment(5000, 1))).toBe("partly_refunded");
        expect(refundState(payment(5000, 4999))).toBe("partly_refunded");
        expect(refundState(payment(5000, 5000))).toBe("refunded");
        expect(refundState(payment(5000, 6000))).toBe("refunded");
    });

    it("puts a dispute or bank inquiry ahead of paid, and leaves nothing to refund once lost", () => {
        const respondBy = "2026-10-20T12:00:00Z";
        const disputed = (status: string | null, by: string | null = respondBy) => ({
            ...payment(5000, 1000),
            dispute_status: status,
            dispute_respond_by: by,
        });
        expect(refundState(disputed(null))).toBe("inquiry");
        expect(refundState(disputed("needs_response"))).toBe("disputed");
        expect(refundState(disputed("under_review"))).toBe("disputed");
        expect(refundState(disputed("lost"))).toBe("dispute_lost");
        expect(refundState(disputed("won"))).toBe("partly_refunded");
        expect(refundState(disputed(null, null))).toBe("partly_refunded");
        expect(leftToRefund(disputed("needs_response"))).toBe(4000);
        expect(leftToRefund(disputed("lost"))).toBe(0);
        expect(s.statusLabel.dispute_lost).not.toBe(s.statusLabel.paid);
    });

    it("names each ledger part a refund reverses", () => {
        expect(partLabel({ category: "tax", code: "GST", cents: 50 })).toBe(s.part_tax("GST"));
        expect(partLabel({ category: "deferred", code: "", cents: 1 })).toBe(s.part_deferred);
        expect(partLabel({ category: "gift_card", code: "", cents: 1 })).toBe(s.part_gift_card);
        expect(partLabel({ category: "deposit", code: "", cents: 1 })).toBe(s.part_deposit);
        expect(partLabel({ category: "staff_cost", code: "", cents: 1 })).toBe(s.part_tip);
        expect(partLabel({ category: "revenue", code: "", cents: 1 })).toBe(s.part_revenue);
        expect(partLabel({ category: "anything", code: "", cents: 1 })).toBe(s.part_revenue);
    });
});

describe("disputeView", () => {
    const now = zonedDate(2026, 10, 7, 12, 0, ZONE);
    const respondBy = zonedDate(2026, 10, 10, 18, 0, ZONE).toISOString();
    const dispute = (extra: Partial<DisputeRow> = {}): DisputeRow => ({
        id: "pay_web",
        client_name: "Ben",
        method: "card",
        amount_cents: 4800,
        paid_at: null,
        created_at: "2026-10-01T12:00:00Z",
        dispute_status: "needs_response",
        dispute_reason: "fraudulent",
        dispute_respond_by: respondBy,
        invoice_number: null,
        charge_name: null,
        order_number: 42,
        gift_code: null,
        package_name: null,
        booking_id: null,
        withdrawn_cents: 0,
        returned_cents: 0,
        fee_cents: 1500,
        canceled_refund_cents: 0,
        opened_at: null,
        ...extra,
    });

    it("counts the days left to respond and holds the charge plus the fee", () => {
        const view = disputeView(dispute(), now, ZONE);
        expect(view).toMatchObject({
            open: true,
            subject: s.subject.sale(42),
            statusLabel: s.disputeStatus.needs_response,
            intent: "danger",
            reason: s.disputeReasons.fraudulent,
            deadline: s.respondBy(formatDate(new Date(respondBy), ZONE), 3),
        });
        expect(view.held.map((h) => [h.key, h.cents])).toEqual([
            ["withdrawn", 4800],
            ["fee", 1500],
            ["held", 6300],
        ]);
        expect(view.facts.map((f) => f.value)).toEqual([
            s.disputeReasons.fraudulent,
            `${s.method.card} · $48.00`,
            s.subject.sale(42),
        ]);
        const opened = disputeView(dispute({ opened_at: "2026-10-02T19:00:00Z" }), now, ZONE);
        expect(opened.facts.at(-1)).toEqual({
            label: s.opened,
            value: formatDate(new Date("2026-10-02T19:00:00Z"), ZONE),
        });
    });

    it("names a walk-in sale's client and a membership charge by its plan", () => {
        expect(disputeView(dispute({ client_name: null }), now, ZONE)).toMatchObject({
            client: strings.pos.desk.walkIn,
            subject: s.subject.sale(42),
        });
        const membership = dispute({ order_number: null, charge_name: "Monthly Care" });
        expect(disputeView(membership, now, ZONE)).toMatchObject({
            client: "Ben",
            subject: "Monthly Care",
        });
    });

    it("never counts a passed deadline below zero days", () => {
        const late = disputeView(
            dispute({ dispute_respond_by: zonedDate(2026, 10, 1, 9, 0, ZONE).toISOString() }),
            now,
            ZONE,
        );
        expect(late.deadline).toBe(
            s.respondBy(formatDate(zonedDate(2026, 10, 1, 9, 0, ZONE), ZONE), 0),
        );
    });

    it("uses what the bank withdrew, and closes won and lost disputes", () => {
        const won = disputeView(
            dispute({
                dispute_status: "won",
                withdrawn_cents: 4000,
                returned_cents: 4000,
                dispute_reason: null,
            }),
            now,
            ZONE,
        );
        expect(won).toMatchObject({
            open: false,
            intent: "success",
            deadline: s.wonNote,
            reason: s.disputeReasons.general,
        });
        expect(won.held.map((h) => [h.label, h.cents])).toEqual([
            [s.returned, 4000],
            [s.disputeFeeKept, 1500],
            [s.taken, 1500],
        ]);
        const unbooked = disputeView(dispute({ dispute_status: "won" }), now, ZONE);
        expect(unbooked.held.map((h) => [h.label, h.cents])).toEqual([
            [s.disputeFeeKept, 1500],
            [s.taken, 1500],
        ]);
        const lost = disputeView(dispute({ dispute_status: "lost" }), now, ZONE);
        expect(lost).toMatchObject({ open: false, intent: "neutral", deadline: s.lostNote });
        expect(lost.held.map((h) => [h.label, h.cents])).toEqual([
            [s.withdrawn, 4800],
            [s.disputeFee, 1500],
            [s.taken, 6300],
        ]);
        expect(disputeView(dispute({ dispute_status: "under_review" }), now, ZONE)).toMatchObject({
            open: true,
            intent: "warning",
            deadline: s.reviewNote,
        });
    });

    it("keeps the money a closed dispute gave back out of what it took", () => {
        const reinstated = dispute({
            dispute_status: "lost",
            withdrawn_cents: 4800,
            returned_cents: 1000,
        });
        expect(disputeView(reinstated, now, ZONE).held.map((h) => [h.key, h.cents])).toEqual([
            ["withdrawn", 4800],
            ["returned", 1000],
            ["fee", 1500],
            ["taken", 5300],
        ]);
        const feeBack = dispute({
            dispute_status: "won",
            withdrawn_cents: 4800,
            returned_cents: 4800,
            fee_cents: 0,
        });
        expect(disputeView(feeBack, now, ZONE).held.map((h) => [h.key, h.cents])).toEqual([
            ["returned", 4800],
            ["taken", 0],
        ]);
    });

    it("shows a bank inquiry as open, with its answer-by date and no money held", () => {
        const view = disputeView(dispute({ dispute_status: "inquiry", fee_cents: 0 }), now, ZONE);
        expect(view).toMatchObject({
            open: true,
            statusLabel: s.disputeStatus.inquiry,
            intent: "warning",
            deadline: s.respondBy(formatDate(new Date(respondBy), ZONE), 3),
            deadlineTone: "danger",
            note: s.inquiryNote,
            held: [],
        });
        expect(disputeView(dispute(), now, ZONE).note).toBeNull();
    });

    it("tells staff not to pay back a refund the open dispute canceled", () => {
        const canceled = dispute({ canceled_refund_cents: 2000 });
        expect(disputeView(canceled, now, ZONE).note).toBe(s.refundCanceledNote("$20.00"));
        const asked = dispute({ canceled_refund_cents: 2000, dispute_status: "inquiry" });
        expect(disputeView(asked, now, ZONE).note).toBe(s.refundCanceledNote("$20.00"));
        const lost = dispute({ canceled_refund_cents: 2000, dispute_status: "lost" });
        expect(disputeView(lost, now, ZONE).note).toBeNull();
    });
});
