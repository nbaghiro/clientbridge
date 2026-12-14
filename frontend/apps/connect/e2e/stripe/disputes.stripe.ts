import { expect, test, type Page } from "@playwright/test";
import { formatMoney, formatPhone, strings } from "@clientbridge/app-core/public";
import { demoId, runPort } from "@clientbridge/config/e2e/run";
import { apiUrl, forgetProposals, writeHeaders } from "../../../web/e2e/support/assistant";
import {
    approveIn,
    draftOf,
    prepared,
    proposalsAbout,
    proposalsOf,
    reviewFromToday,
} from "../../../web/e2e/support/proposals";
import { openInvoice } from "../../../web/e2e/support/billing";
import { openBooking } from "../../../web/e2e/support/bookings";
import { createClient } from "../../../web/e2e/support/clients";
import { redeemGift } from "../../../web/e2e/support/entitlements";
import { disputeAlerts } from "../../../web/e2e/support/refunds";
import { signIn } from "../../../web/e2e/support/session";
import { issueStripeInvoice } from "./support/bridge";
import { depositEvidence, linkStripeDepositInvoice } from "./support/depositContract";
import { collectDepositUi, invoiceVisitUi } from "./support/deposit";
import {
    DISPUTE_CARD,
    INQUIRY_CARD,
    categoryTotals,
    clientMoney,
    expectDisputeListed,
    expectLedgerMatchesStripe,
    expectRefundBlocked,
    expectRefundOpen,
    giftCard,
    manageLink,
    payLabel,
    press,
    refundPartUi,
    registerPurchaser,
    sellGiftCardByCard,
    startedDepositVisit,
    stripeDispute,
    webhookRows,
} from "./support/disputes";
import {
    cardFrame,
    enterStripeCard,
    openRegisteredStripeInvoice,
    settledStripeInvoice,
    submitStripeCard,
} from "./support/provider";
import { payInvoiceByLink } from "./support/wallet";

const web = (): string => `http://localhost:${String(runPort("WEB_E2E_PORT"))}`;

async function sendVisitInvoice(page: Page, invoice: { id: string; name: string; phone: string }) {
    await openInvoice(page, invoice);
    await page.getByRole("button", { name: strings.billing.sendInvoice, exact: true }).click();
    const review = page
        .getByRole("dialog")
        .filter({ has: page.getByRole("heading", { name: strings.previews.title, exact: true }) });
    await expect(
        review.getByText(formatPhone(invoice.phone), { exact: false }).first(),
    ).toBeVisible();
    const pending = page.waitForResponse(
        (r) =>
            new URL(r.url()).pathname === `/v1/invoices/${invoice.id}/send` &&
            r.request().method() === "POST",
    );
    await review.getByRole("button", { name: strings.billing.sendInvoice, exact: true }).click();
    const response = await pending;
    expect(response.status(), await response.text()).toBe(200);
    expect(await response.json()).toMatchObject({ status: "sent", balance_cents: 11200 });
}

test("STR-E02 a part refund made during an inquiry is canceled when it escalates, staff are told, and the disputed payment takes no other refund", async ({
    browser,
}, info) => {
    test.setTimeout(420_000);
    const ownerContext = await browser.newContext({ baseURL: web() });
    const customerContext = await browser.newContext();
    try {
        const owner = await ownerContext.newPage();
        const customer = await customerContext.newPage();
        await signIn(owner);
        const fixture = await issueStripeInvoice(owner);
        const { payment } = await openRegisteredStripeInvoice(
            customer,
            fixture.invoice,
            fixture.url,
        );
        await enterStripeCard(payment, INQUIRY_CARD);
        await submitStripeCard(customer, info);
        const settled = await settledStripeInvoice(
            customer,
            customer.request,
            fixture.invoice,
            info,
        );
        const paymentId = settled.payments[0]?.id;
        const intentId = settled.stripe[0]?.id;
        if (!paymentId || !intentId) throw new Error("the settled card payment is missing");
        const paid = { client: fixture.client, paymentId };

        // an inquiry moves no money, so the payment can still be refunded in part
        const inquiry = await stripeDispute("show", intentId);
        expect(inquiry.disputes).toEqual([
            expect.objectContaining({ status: "warning_needs_response", amount: 2000 }),
        ]);
        expect((await clientMoney(fixture.client.id)).payments[0]?.dispute_status).toBeNull();
        await refundPartUi(owner, paid, 500);
        await expect
            .poll(async () => {
                const money = await clientMoney(fixture.client.id);
                return money.payments.map((p) => [p.kind, p.status, p.amount_cents]);
            })
            .toEqual([
                ["payment", "succeeded", 2000],
                ["refund", "succeeded", 500],
            ]);
        const refunded = await clientMoney(fixture.client.id);
        expect(categoryTotals(refunded.entries)).toMatchObject({
            revenue: -1500,
            stripe: inquiry.net_cents - 500,
        });

        // Stripe fails a refund still pending at the network when its inquiry escalates
        expect((await stripeDispute("escalate", intentId)).disputes).toEqual([
            expect.objectContaining({ status: "needs_response", amount: 2000 }),
        ]);
        await expect
            .poll(async () => (await stripeDispute("show", intentId)).refunds[0]?.status, {
                timeout: 60_000,
            })
            .toBe("failed");
        let escalated = await stripeDispute("show", intentId);
        let disputed = await clientMoney(fixture.client.id);
        expect(escalated.refunds).toEqual([
            expect.objectContaining({
                amount: 500,
                status: "failed",
                failure_reason: "charge_for_pending_refund_disputed",
            }),
        ]);
        // Stripe books the dispute's withdrawal after the refund fails, so both sides are reread
        await expect
            .poll(
                async () => {
                    escalated = await stripeDispute("show", intentId);
                    disputed = await clientMoney(fixture.client.id);
                    return {
                        payments: disputed.payments.map((p) => [
                            p.kind,
                            p.status,
                            p.dispute_status,
                        ]),
                        unmatched:
                            (categoryTotals(disputed.entries).stripe ?? 0) - escalated.net_cents,
                    };
                },
                { timeout: 90_000 },
            )
            .toEqual({
                payments: [
                    ["payment", "succeeded", "needs_response"],
                    ["refund", "canceled", null],
                ],
                unmatched: 0,
            });
        expectLedgerMatchesStripe(disputed.entries, escalated);
        // the dispute canceled the refund, so staff are told so and the client is not texted
        const refundId = disputed.payments.find((p) => p.kind === "refund")?.id ?? "";
        await expect
            .poll(async () => {
                const alerts = await disputeAlerts(refundId);
                return {
                    notices: [...new Set(alerts.map((a) => a.notice))],
                    email: alerts.some((a) => a.channel === "email"),
                    sms: alerts.filter((a) => a.channel === "sms").length,
                };
            })
            .toEqual({ notices: ["refund_disputed"], email: true, sms: 0 });
        await expectRefundBlocked(owner, paid);
        await expectDisputeListed(owner, fixture.client, "needs_response");

        // Stripe's sandbox may not withdraw this escalation, so a backend test covers its loss
        await info.attach("str-e02", {
            body: JSON.stringify({ inquiry, escalated, ledger: disputed }, null, 2),
            contentType: "application/json",
        });
    } finally {
        await customerContext.close();
        await ownerContext.close();
    }
});

test("STR-E03 a gift card spent during an inquiry is held once it escalates, and losing the dispute gives back only what the card still holds", async ({
    browser,
}, info) => {
    test.setTimeout(420_000);
    const ownerContext = await browser.newContext({ baseURL: web() });
    try {
        const owner = await ownerContext.newPage();
        await signIn(owner);
        const client = await createClient(owner);
        await registerPurchaser(client.id);
        await sellGiftCardByCard(owner, client, 2000, INQUIRY_CARD);
        await expect
            .poll(
                async () => {
                    const money = await clientMoney(client.id);
                    return money.payments.map((p) => [p.kind, p.status]);
                },
                { timeout: 90_000 },
            )
            .toEqual([["payment", "succeeded"]]);
        const sold = await clientMoney(client.id);
        const intentId = sold.payments[0]?.provider_ref;
        if (!intentId) throw new Error("the gift card payment has no intent");
        await expect
            .poll(async () => (await stripeDispute("show", intentId)).disputes, {
                timeout: 90_000,
            })
            .toEqual([expect.objectContaining({ status: "warning_needs_response", amount: 2000 })]);
        const card = await giftCard(client.id);
        expect(card).toMatchObject({ status: "active", balance_cents: 2000 });

        // an inquiry moves no money and holds nothing, so the card is spent before any dispute opens
        await redeemGift(owner, card.code, 800, { leftCents: 1200 });
        await expect.poll(async () => (await giftCard(client.id)).balance_cents).toBe(1200);
        expect((await clientMoney(client.id)).payments[0]?.dispute_status).toBeNull();

        expect((await stripeDispute("escalate", intentId)).disputes).toEqual([
            expect.objectContaining({ status: "needs_response", amount: 2000 }),
        ]);
        let opened = await stripeDispute("show", intentId);
        let disputed = await clientMoney(client.id);
        // Stripe books the withdrawal a moment after the escalation, so both sides are reread
        await expect
            .poll(
                async () => {
                    opened = await stripeDispute("show", intentId);
                    disputed = await clientMoney(client.id);
                    return {
                        dispute: disputed.payments[0]?.dispute_status,
                        unmatched:
                            (categoryTotals(disputed.entries).stripe ?? 0) - opened.net_cents,
                    };
                },
                { timeout: 90_000 },
            )
            .toEqual({ dispute: "needs_response", unmatched: 0 });
        expectLedgerMatchesStripe(disputed.entries, opened);
        // the escalated dispute holds what is left on the card
        await redeemGift(owner, card.code, 100, {
            status: 409,
            refused: strings.api.giftCardUnusable("disputed"),
        });
        expect(await giftCard(client.id)).toMatchObject({ status: "active", balance_cents: 1200 });

        const lost = await stripeDispute("lose", intentId);
        expect(lost.disputes).toEqual([expect.objectContaining({ status: "lost" })]);
        await expect
            .poll(async () => (await giftCard(client.id)).status, { timeout: 90_000 })
            .toBe("void");
        const final = await clientMoney(client.id);
        expect(final.payments[0]?.dispute_status).toBe("lost");
        expect(await giftCard(client.id)).toMatchObject({ status: "void", balance_cents: 0 });
        expectLedgerMatchesStripe(final.entries, lost);
        const totals = categoryTotals(final.entries);
        expect(totals.gift_card ?? 0).toBe(0);
        expect(totals.receivable ?? 0).toBe(0);
        // the $8 already spent stays earned; the dispute took it back, so it is a loss
        expect(totals.revenue).toBe(-800);
        expect(totals.loss).toBe(800);
        await expectDisputeListed(owner, client, "lost");
        await info.attach("str-e03", {
            body: JSON.stringify({ opened, lost, ledger: final }, null, 2),
            contentType: "application/json",
        });
    } finally {
        await ownerContext.close();
    }
});

test("STR-E04 a lost dispute takes back a forfeited deposit, and a deposit paid after its visit was settled is refunded", async ({
    browser,
}, info) => {
    test.setTimeout(480_000);
    const ownerContext = await browser.newContext({ baseURL: web() });
    const customerContext = await browser.newContext();
    try {
        const owner = await ownerContext.newPage();
        const customer = await customerContext.newPage();
        await signIn(owner);

        const kept = await startedDepositVisit(owner, false);
        await collectDepositUi(owner, kept, DISPUTE_CARD);
        await expect
            .poll(
                async () => {
                    const e = await depositEvidence(kept.fixture);
                    return [e.booking.deposit_status, e.provider.intents.map((p) => p.status)];
                },
                { timeout: 90_000 },
            )
            .toEqual(["collected", ["succeeded"]]);
        const deposit = (await depositEvidence(kept.fixture)).provider.intents[0];
        if (!deposit) throw new Error("the deposit intent is missing");
        const opened = await stripeDispute("show", deposit.id);
        expect(opened.disputes).toEqual([expect.objectContaining({ status: "needs_response" })]);

        await expect
            .poll(
                async () => (await clientMoney(kept.booking.clientId)).payments[0]?.dispute_status,
                {
                    timeout: 90_000,
                },
            )
            .toBe("needs_response");
        await openBooking(owner, kept.booking, kept.visit.id);
        const s = strings.bookings;
        await press(owner.getByRole("button", { name: s.markNoShow, exact: true }));
        // the open dispute, not the policy, decides where the deposit goes
        await expect(
            owner.getByText(s.depositDisputed(formatMoney(2000, "CAD")), { exact: true }),
        ).toBeVisible();
        await press(owner.getByRole("button", { name: s.confirmNoShow, exact: true }));
        await expect
            .poll(async () => (await depositEvidence(kept.fixture)).booking.deposit_status)
            .toBe("forfeited");
        const forfeited = await clientMoney(kept.booking.clientId);
        expect(categoryTotals(forfeited.entries).deposit ?? 0).toBe(0);

        const lost = await stripeDispute("lose", deposit.id);
        expect(lost.disputes).toEqual([expect.objectContaining({ status: "lost" })]);
        await expect
            .poll(async () => (await depositEvidence(kept.fixture)).booking.deposit_status, {
                timeout: 90_000,
            })
            .toBe("refunded");
        const final = await clientMoney(kept.booking.clientId);
        expect(final.payments[0]?.dispute_status).toBe("lost");
        expectLedgerMatchesStripe(final.entries, lost);
        const totals = categoryTotals(final.entries);
        // the forfeit is taken back, so the lost deposit leaves no sale, tax or held money behind
        for (const category of ["deposit", "revenue", "tax", "receivable", "loss"])
            expect([category, totals[category] ?? 0]).toEqual([category, 0]);

        const settled = await startedDepositVisit(owner, true);
        const link = await manageLink(settled.visit.id);
        await customer.goto(link);
        await customer
            .getByRole("button", { name: strings.publicManage.payDeposit, exact: true })
            .click();
        const frame = await cardFrame(customer);
        await expect
            .poll(async () => (await depositEvidence(settled.fixture)).provider.intents.length)
            .toBe(1);
        const invoice = await invoiceVisitUi(owner, settled);
        await linkStripeDepositInvoice(settled.fixture, invoice.id);
        await sendVisitInvoice(owner, invoice);
        await expect
            .poll(async () => (await depositEvidence(settled.fixture)).booking.deposit_status)
            .toBe("none");
        await enterStripeCard(frame, "4242424242424242");
        await press(customer.getByRole("button", { name: payLabel(2000), exact: true }));
        await expect
            .poll(
                async () => {
                    const e = await depositEvidence(settled.fixture);
                    return {
                        intents: e.provider.intents.map((p) => p.status),
                        refunds: e.provider.refunds.map((r) => [r.status, r.amount]),
                        payments: e.payments.map((p) => [p.kind, p.status, p.amount_cents]),
                    };
                },
                { timeout: 120_000 },
            )
            .toEqual({
                intents: ["succeeded"],
                refunds: [["succeeded", 2000]],
                payments: [
                    ["deposit", "succeeded", 2000],
                    ["refund", "succeeded", 2000],
                ],
            });
        const late = await depositEvidence(settled.fixture);
        // the late deposit never pays the settled visit's invoice
        expect(late.invoice).toMatchObject({ id: invoice.id, status: "sent", total_cents: 11200 });
        expect(late.entries.filter((e) => e.ref.startsWith("application:"))).toEqual([]);
        const held = late.entries
            .filter((e) => e.category === "deposit")
            .reduce((sum, e) => sum + e.amount_cents, 0);
        expect(held).toBe(0);
        await info.attach("str-e04", {
            body: JSON.stringify({ opened, lost, forfeitLedger: final, late }, null, 2),
            contentType: "application/json",
        });
    } finally {
        await customerContext.close();
        await ownerContext.close();
    }
});

/** Every dispute event Stripe sent for the charge reached the app and was handled. */
async function expectEventsHandled(events: { id: string; type: string }[]): Promise<void> {
    await expect
        .poll(async () => (await webhookRows(events.map((e) => e.id))).map((r) => r.status), {
            timeout: 90_000,
        })
        .toEqual(events.map(() => "processed"));
}

test("STR-E24 a won dispute gives back the sale and books the fee as Stripe settles it, and an inquiry that closes without escalating books nothing", async ({
    browser,
}, info) => {
    test.setTimeout(480_000);
    const ownerContext = await browser.newContext({ baseURL: web() });
    const customerContext = await browser.newContext();
    try {
        const owner = await ownerContext.newPage();
        const customer = await customerContext.newPage();
        await signIn(owner);

        await test.step("a won dispute reverses the withdrawal", async () => {
            const client = await createClient(owner);
            const invoiceId = await payInvoiceByLink(owner, customer, client, DISPUTE_CARD, info);
            await expect
                .poll(
                    async () =>
                        (await clientMoney(client.id)).payments.map((p) => [
                            p.kind,
                            p.status,
                            p.dispute_status,
                        ]),
                    { timeout: 120_000 },
                )
                .toEqual([["payment", "succeeded", "needs_response"]]);
            const paymentId = (await clientMoney(client.id)).payments[0]?.id ?? "";
            const intentId = (await clientMoney(client.id)).payments[0]?.provider_ref ?? "";
            let opened = await stripeDispute("show", intentId);
            let disputed = await clientMoney(client.id);
            // Stripe books the withdrawal a moment after the dispute opens, so both sides are reread
            await expect
                .poll(
                    async () => {
                        opened = await stripeDispute("show", intentId);
                        disputed = await clientMoney(client.id);
                        return [
                            opened.transactions.map((row) => row.reporting_category).sort(),
                            (categoryTotals(disputed.entries).stripe ?? 0) - opened.net_cents,
                        ];
                    },
                    { timeout: 90_000 },
                )
                .toEqual([["charge", "dispute"], 0]);
            expect(opened.disputes).toEqual([
                expect.objectContaining({ status: "needs_response", amount: 2000 }),
            ]);
            expectLedgerMatchesStripe(disputed.entries, opened);
            await expectRefundBlocked(owner, { client, paymentId });

            const won = await stripeDispute("win", intentId);
            expect(won.disputes).toEqual([
                expect.objectContaining({ status: "won", amount: 2000 }),
            ]);
            await expect
                .poll(async () => (await clientMoney(client.id)).payments[0]?.dispute_status, {
                    timeout: 120_000,
                })
                .toBe("won");
            let settled = won;
            let final = await clientMoney(client.id);
            await expect
                .poll(
                    async () => {
                        settled = await stripeDispute("show", intentId);
                        final = await clientMoney(client.id);
                        return [
                            settled.transactions.map((row) => row.reporting_category).sort(),
                            (categoryTotals(final.entries).stripe ?? 0) - settled.net_cents,
                        ];
                    },
                    { timeout: 90_000 },
                )
                .toEqual([["charge", "dispute", "dispute_reversal"], 0]);
            await expectEventsHandled(settled.events);
            expectLedgerMatchesStripe(final.entries, settled);
            // Stripe gives back the whole disputed amount; whatever fee it keeps, the books keep too
            expect(
                settled.transactions
                    .filter((row) => row.reporting_category.startsWith("dispute"))
                    .map((row) => [row.reporting_category, row.amount]),
            ).toEqual([
                ["dispute", -2000],
                ["dispute_reversal", 2000],
            ]);
            const totals = categoryTotals(final.entries);
            expect(totals.revenue).toBe(-2000);
            for (const category of ["receivable", "loss"])
                expect([category, totals[category] ?? 0]).toEqual([category, 0]);
            await expectRefundOpen(owner, { client, paymentId });
            await expectDisputeListed(owner, client, "won");
            // the invoice stays paid, and its history says how the dispute ended
            await openInvoice(owner, { id: invoiceId, name: client.name, phone: client.phone });
            const record = owner.getByRole("dialog").first();
            await expect(
                record.getByText(strings.billing.statusLabel.paid, { exact: true }).first(),
            ).toBeVisible();
            await expect(
                record.getByText(strings.billing.event.disputeWon(formatMoney(2000, "CAD")), {
                    exact: true,
                }),
            ).toBeVisible({ timeout: 60_000 });
            await info.attach("str-e24-won", {
                body: JSON.stringify({ opened, settled, ledger: final }, null, 2),
                contentType: "application/json",
            });
        });

        await test.step("an inquiry that closes without escalating books nothing", async () => {
            const client = await createClient(owner);
            const invoiceId = await payInvoiceByLink(owner, customer, client, INQUIRY_CARD, info);
            await expect
                .poll(
                    async () =>
                        categoryTotals((await clientMoney(client.id)).entries).receivable ?? 0,
                    { timeout: 120_000 },
                )
                .toBe(0);
            const paid = await clientMoney(client.id);
            const paymentId = paid.payments[0]?.id ?? "";
            const intentId = paid.payments[0]?.provider_ref ?? "";
            await expect
                .poll(async () => (await stripeDispute("show", intentId)).disputes, {
                    timeout: 90_000,
                })
                .toEqual([
                    expect.objectContaining({ status: "warning_needs_response", amount: 2000 }),
                ]);
            const closed = await stripeDispute("close", intentId);
            expect(closed.disputes).toEqual([
                expect.objectContaining({ status: "warning_closed" }),
            ]);
            expect(closed.events.map((e) => e.type)).toContain("charge.dispute.closed");
            await expectEventsHandled(closed.events);
            const final = await clientMoney(client.id);
            expect(final.payments.map((p) => [p.kind, p.status, p.dispute_status])).toEqual([
                ["payment", "succeeded", null],
            ]);
            expect(new Set(final.entries.map((e) => e.ref))).toEqual(
                new Set([`invoice:${invoiceId}`, `payment:${paymentId}`, `fee:${paymentId}`]),
            );
            // an inquiry moves no money at Stripe either
            expect(closed.transactions.map((row) => row.reporting_category)).toEqual(["charge"]);
            expectLedgerMatchesStripe(final.entries, closed);
            await expectRefundOpen(owner, { client, paymentId });
            await info.attach("str-e24-inquiry", {
                body: JSON.stringify({ closed, ledger: final }, null, 2),
                contentType: "application/json",
            });
        });
    } finally {
        await customerContext.close();
        await ownerContext.close();
    }
});

test("AI-E2E-20 dispute evidence the owner approves reaches the bank's dispute in the Stripe sandbox", async ({
    browser,
}, info) => {
    test.setTimeout(480_000);
    const ownerContext = await browser.newContext({ baseURL: web() });
    const customerContext = await browser.newContext();
    const owner = await ownerContext.newPage();
    const customer = await customerContext.newPage();
    const assistant = async (on: boolean): Promise<void> => {
        const response = await owner.request.patch(`${apiUrl()}/v1/business`, {
            headers: writeHeaders(owner),
            data: { assistant_enabled: on },
        });
        expect(response.status(), await response.text()).toBe(200);
    };
    try {
        await signIn(owner);
        const client = await createClient(owner);
        await payInvoiceByLink(owner, customer, client, DISPUTE_CARD, info);
        await expect
            .poll(
                async () =>
                    (await clientMoney(client.id)).payments.map((p) => [p.kind, p.dispute_status]),
                { timeout: 120_000 },
            )
            .toEqual([["payment", "needs_response"]]);
        const [payment] = (await clientMoney(client.id)).payments;
        if (payment === undefined) throw new Error("the disputed payment is missing");

        // only the run's Birch & Bark holds the lane's Stripe account, and the lane runs one case at a time
        const business = demoId("bz_birchbark");
        let made: string | null = null;
        await assistant(true);
        try {
            const proposal = await prepared(business, payment.id);
            made = proposal.id;
            const summary = draftOf(proposal);
            await owner.reload();
            const drawer = await reviewFromToday(
                owner,
                strings.proposals.evidenceTitle(client.name),
            );
            await expect(drawer.getByText(summary, { exact: true })).toBeVisible();
            const approved = await approveIn(owner, drawer, proposal.id);
            expect(approved.status(), await approved.text()).toBe(200);
            await expect(drawer).toHaveCount(0);

            let sent = await stripeDispute("show", payment.provider_ref ?? "");
            await expect
                .poll(
                    async () => {
                        sent = await stripeDispute("show", payment.provider_ref ?? "");
                        return sent.disputes.map((d) => d.evidence);
                    },
                    { timeout: 90_000 },
                )
                .toEqual([summary]);
            expect((await proposalsAbout(payment.id)).map((row) => row.status)).toEqual([
                "approved",
            ]);
            await info.attach("ai-e2e-20", {
                body: JSON.stringify({ proposal, disputes: sent.disputes }, null, 2),
                contentType: "application/json",
            });
        } finally {
            await assistant(false);
            // turning it on prepared work for the whole business; later cases must not see it
            await forgetProposals(business, made === null ? [] : [made]);
        }
        const left = (await proposalsOf(business)).filter((row) => row.conversation_id === null);
        expect(left.map((row) => row.id)).toEqual([made]);
    } finally {
        await customerContext.close();
        await ownerContext.close();
    }
});
