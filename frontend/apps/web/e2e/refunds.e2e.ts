import { randomUUID } from "node:crypto";
import { formatMoney, strings } from "@clientbridge/app-core/public";
import { expect, type Page, test } from "@playwright/test";
import { type InvoiceFixture, billingAction, createInvoice, openInvoice } from "./support/billing";
import { connectUrl } from "./support/business";
import { select } from "./support/db";
import { bookingApi } from "./support/bookings";
import {
    createCashRefundFixture,
    disputeAlerts,
    expectCashRefunds,
    expectCreditNotes,
    openRefund,
    refundEvidence,
} from "./support/refunds";
import { navigate, signIn } from "./support/session";

const s = strings.refunds;

test("REF-E2E-01 cash partial refund and remainder issue exact tax credit notes", async ({
    page,
    browser,
}, testInfo) => {
    await signIn(page);
    const fixture = await createCashRefundFixture(page);
    const before = await refundEvidence(fixture.invoiceId);
    expectCashRefunds(before, fixture, 0);
    let panel = await openRefund(page, fixture);
    await expect(panel).toContainText(s.byHandNote);
    await panel.getByRole("button", { name: s.part, exact: true }).click();
    await panel.getByRole("textbox", { name: s.amount, exact: true }).fill("112.01");
    await expect(
        panel.getByRole("button", { name: s.refundButton(formatMoney(11200, "CAD")), exact: true }),
    ).toBeDisabled();
    expect(await refundEvidence(fixture.invoiceId)).toEqual(before);
    await panel.getByRole("textbox", { name: s.amount, exact: true }).fill("56.00");
    for (const amount of [5000, 250, 350])
        await expect(panel.getByText(formatMoney(amount, "CAD"), { exact: true })).toBeVisible();
    await expect(panel.getByText("GST", { exact: true })).toBeVisible();
    await expect(panel.getByText("PST", { exact: true })).toBeVisible();
    await panel.getByRole("switch", { name: s.notify, exact: true }).uncheck();
    const refundLabel = s.refundButton(formatMoney(5600, "CAD"));
    await panel.getByRole("button", { name: refundLabel, exact: true }).click();
    const confirm = page.getByRole("dialog", {
        name: s.confirmTitle(formatMoney(5600, "CAD")),
        exact: true,
    });
    await expect(confirm).toContainText(`CN-${String(fixture.number)}-1`);
    await confirm.getByRole("button", { name: strings.common.cancel, exact: true }).click();
    expect(await refundEvidence(fixture.invoiceId)).toEqual(before);

    const path = `/v1/payments/${fixture.paymentId}/refund`;
    const firstResponse = page.waitForResponse(
        (response) =>
            new URL(response.url()).pathname === path && response.request().method() === "POST",
    );
    await panel.getByRole("button", { name: refundLabel, exact: true }).click();
    await confirm.getByRole("button", { name: refundLabel, exact: true }).click();
    const first = await firstResponse;
    expect(first.status(), await first.text()).toBe(200);
    expect(await first.json()).toMatchObject({
        status: "succeeded",
        credit_note: `CN-${String(fixture.number)}-1`,
    });
    const partial = await refundEvidence(fixture.invoiceId);
    expectCashRefunds(partial, fixture, 1);
    // the confirmation outlasts the replica catching up with the refund
    await expect(panel).toContainText(s.statusLabel.partly_refunded, { timeout: 60_000 });
    await expect(panel).toContainText(
        s.refundedDone(formatMoney(5600, "CAD"), `CN-${String(fixture.number)}-1`),
    );
    await openInvoice(page, {
        id: fixture.invoiceId,
        name: fixture.client.name,
        phone: fixture.client.phone,
    });
    await expect(
        page
            .getByRole("dialog")
            .getByText(strings.billing.statusLabel.paid, { exact: true })
            .first(),
    ).toBeVisible();
    await page.reload();
    panel = await openRefund(page, fixture);
    await expect(panel).toContainText(s.statusLabel.partly_refunded);
    await panel.getByRole("button", { name: s.part, exact: true }).click();
    await panel.getByRole("textbox", { name: s.amount, exact: true }).fill("56.01");
    await expect(panel.getByRole("button", { name: refundLabel, exact: true })).toBeDisabled();
    const rejected = await page.request.post(`${bookingApi()}${path}`, {
        headers: { Origin: new URL(page.url()).origin, "Idempotency-Key": randomUUID() },
        data: { amount_cents: 5601, notify: false },
    });
    expect(rejected.status()).toBe(409);
    expect(await refundEvidence(fixture.invoiceId)).toEqual(partial);
    await panel
        .getByRole("button", { name: s.full(formatMoney(5600, "CAD")), exact: true })
        .click();
    await panel.getByRole("switch", { name: s.notify, exact: true }).uncheck();
    const remainderResponse = page.waitForResponse(
        (response) =>
            new URL(response.url()).pathname === path && response.request().method() === "POST",
    );
    await panel.getByRole("button", { name: refundLabel, exact: true }).click();
    await expect(confirm).toContainText(`CN-${String(fixture.number)}-2`);
    await confirm.getByRole("button", { name: refundLabel, exact: true }).click();
    const remainder = await remainderResponse;
    expect(remainder.status(), await remainder.text()).toBe(200);
    expect(await remainder.json()).toMatchObject({
        status: "succeeded",
        credit_note: `CN-${String(fixture.number)}-2`,
    });
    const final = await refundEvidence(fixture.invoiceId);
    expectCashRefunds(final, fixture, 2);
    await openInvoice(page, {
        id: fixture.invoiceId,
        name: fixture.client.name,
        phone: fixture.client.phone,
    });
    const record = page.getByRole("dialog");
    await expect(
        record.getByText(strings.billing.statusLabel.refunded, { exact: true }).first(),
    ).toBeVisible();
    for (const n of [1, 2])
        await expect(
            record.getByText(
                strings.billing.creditNote(`CN-${String(fixture.number)}-${String(n)}`),
                {
                    exact: true,
                },
            ),
        ).toBeVisible();
    await expect(
        record.getByRole("button", { name: strings.billing.refund, exact: true }),
    ).toHaveCount(0);
    await expect(
        record.getByRole("region", { name: strings.billing.preview, exact: true }),
    ).toContainText(strings.printing.refundedStamp);
    const [doc] = await select<{ pay_token: string; business: string }>`
        SELECT i.pay_token, b.name AS business FROM invoices i
        JOIN businesses b ON b.id = i.business_id WHERE i.id = ${fixture.invoiceId}`;
    if (doc === undefined) throw new Error("the invoice has no pay link");
    const client = await browser.newPage();
    try {
        await client.goto(connectUrl("pay", `i/${doc.pay_token}`));
        const main = client.getByRole("main");
        await expect(main).toContainText(strings.publicPay.closedTitle, { timeout: 60_000 });
        await expect(main).toContainText(strings.publicPay.refundedBody(doc.business));
        await expect(main).toContainText(strings.printing.refundedStamp);
        for (const n of [1, 2])
            await expect(main).toContainText(`CN-${String(fixture.number)}-${String(n)}`);
    } finally {
        await client.close();
    }
    await page.reload();
    panel = await openRefund(page, fixture);
    await expect(panel).toContainText(s.statusLabel.refunded);
    await expect(
        panel.getByRole("button", { name: s.refundButton(formatMoney(0, "CAD")), exact: true }),
    ).toHaveCount(0);
    await expectCreditNotes(page, fixture);
    const observer = await browser.newContext({ baseURL: new URL(page.url()).origin });
    try {
        const other = await observer.newPage();
        await signIn(other);
        await expectCreditNotes(other, fixture);
        await other.reload();
        await expectCreditNotes(other, fixture);
        await expect(await openRefund(other, fixture)).toContainText(s.statusLabel.refunded);
        expect(await refundEvidence(fixture.invoiceId)).toEqual(final);
        await testInfo.attach("cash-refund-credit-notes", {
            body: JSON.stringify(final),
            contentType: "application/json",
        });
    } finally {
        await observer.close();
    }
});

const money = (cents: number): string => formatMoney(cents, "CAD");

/** The owner's emails a payment's dispute sent, by notice; the backend tests cover the push. */
async function ownerMail(paymentId: string): Promise<string[]> {
    return (await disputeAlerts(paymentId))
        .filter((x) => x.channel === "email")
        .map((x) => x.notice);
}

/** The disputed invoice's own record: its status, whether it still offers a refund, and its history. */
async function expectDisputedInvoice(
    page: Page,
    invoice: InvoiceFixture,
    status: string,
    history: string,
    refundable: boolean,
): Promise<void> {
    await openInvoice(page, invoice);
    const record = page.getByRole("dialog").first();
    await expect(record.getByText(status, { exact: true }).first()).toBeVisible();
    await expect(record.getByText(history, { exact: true })).toBeVisible({ timeout: 60_000 });
    await expect(
        record.getByRole("button", { name: strings.billing.refund, exact: true }),
    ).toHaveCount(refundable ? 1 : 0);
}

/** The dispute's panel on Refunds > Disputes, opened from its row. */
async function openDispute(page: Page, client: string, cents: number) {
    await navigate(page, "/payments/refunds?view=disputes");
    await page.getByRole("button").filter({ hasText: client }).first().click({ timeout: 60_000 });
    return page.getByRole("complementary", { name: s.disputeTitle(money(cents)), exact: true });
}

test("REF-E2E-02 a bank inquiry and the dispute it becomes alert the owner and hold back refunds, and losing it reads refunded once", async ({
    page,
}) => {
    await signIn(page);
    const invoice = await createInvoice(page);
    const { payment } = await billingAction("dispute-card-paid", invoice.id);
    if (payment === undefined) throw new Error("the card payment is missing");
    const before = await refundEvidence(invoice.id);
    const a = strings.today.attention;

    await test.step("an inquiry moves no money, and Today opens it for an answer", async () => {
        await billingAction("dispute-inquiry", invoice.id);
        expect(await refundEvidence(invoice.id)).toEqual(before);
        expect(await ownerMail(payment)).toEqual(["dispute_inquiry"]);
        await navigate(page, "/today");
        const item = page
            .getByRole("main")
            .getByRole("button")
            .filter({ hasText: a.inquiryTitle })
            .filter({ hasText: invoice.name });
        await item.click({ timeout: 60_000 });
        // the link's params are spent, so a reload or a tab change doesn't jump back to Disputes
        await expect(page).toHaveURL(/\/payments\/refunds$/);
        const panel = page.getByRole("complementary", {
            name: s.disputeTitle(money(1000)),
            exact: true,
        });
        await expect(panel.getByText(s.inquiryNote, { exact: true })).toBeVisible();
        await expect(panel.getByText(s.opened, { exact: true })).toHaveCount(0);
        await expect(
            page.getByRole("tab", { name: new RegExp(`^${s.tabs.disputes}`) }),
        ).toHaveAttribute("aria-selected", "true");
    });

    await test.step("escalated, it holds the charge and fee, alerts again and blocks a refund", async () => {
        expect(await billingAction("dispute-escalate", invoice.id)).toMatchObject({
            dispute_status: "needs_response",
        });
        expect(await ownerMail(payment)).toEqual(["dispute_inquiry", "payment_disputed"]);
        await navigate(page, "/today");
        await expect(
            page.getByRole("main").getByRole("button").filter({ hasText: a.disputeTitle }).filter({
                hasText: invoice.name,
            }),
        ).toBeVisible({ timeout: 60_000 });
        const panel = await openDispute(page, invoice.name, 1000);
        await expect(panel.getByText(s.disputeStatus.needs_response).first()).toBeVisible();
        for (const label of [s.withdrawn, s.disputeFee, s.held])
            await expect(panel.getByText(label, { exact: true })).toBeVisible();
        await expect(panel.getByText(money(2500), { exact: true })).toBeVisible();
        await expectDisputedInvoice(
            page,
            invoice,
            strings.billing.statusLabel.paid,
            strings.billing.event.disputed(money(1000)),
            false,
        );
        const refund = await openRefund(page, { client: invoice, paymentId: payment });
        await expect(refund.getByText(s.blocked.payment_disputed, { exact: true })).toBeVisible({
            timeout: 60_000,
        });
    });

    await test.step("lost, the invoice reads refunded once and the dispute shows what it took", async () => {
        expect(await billingAction("dispute-lose", invoice.id)).toMatchObject({
            dispute_status: "lost",
        });
        await expectDisputedInvoice(
            page,
            invoice,
            strings.billing.statusLabel.refunded,
            strings.billing.event.disputeLost(money(1000)),
            false,
        );
        const lost = await refundEvidence(invoice.id);
        const revenue = lost.entries
            .filter((e) => e.category === "revenue")
            .reduce((n, e) => n + e.amount_cents, 0);
        expect(revenue).toBe(0);
        expect(
            lost.entries.filter((e) => e.event === "dispute" && e.category === "revenue"),
        ).toHaveLength(1);
        const panel = await openDispute(page, invoice.name, 1000);
        await expect(panel.getByText(s.lostNote, { exact: true })).toBeVisible();
        await expect(panel.getByText(s.taken, { exact: true })).toBeVisible();
        await expect(panel.getByText(money(2500), { exact: true })).toBeVisible();
        await navigate(page, "/today");
        await expect(page.getByText(strings.today.collected, { exact: true })).toBeVisible();
        await expect(
            page.getByRole("main").getByRole("button").filter({ hasText: a.disputeTitle }).filter({
                hasText: invoice.name,
            }),
        ).toHaveCount(0, { timeout: 60_000 });
    });
});

test("REF-E2E-03 a won dispute gives the charge back, keeps the invoice paid and leaves only Stripe's fee taken", async ({
    page,
}) => {
    await signIn(page);
    const invoice = await createInvoice(page);
    const { payment } = await billingAction("dispute-card-paid", invoice.id);
    if (payment === undefined) throw new Error("the card payment is missing");
    await billingAction("dispute-escalate", invoice.id);
    expect(await billingAction("dispute-win", invoice.id)).toMatchObject({ dispute_status: "won" });
    await expectDisputedInvoice(
        page,
        invoice,
        strings.billing.statusLabel.paid,
        strings.billing.event.disputeWon(money(1000)),
        true,
    );
    const panel = await openDispute(page, invoice.name, 1000);
    await expect(panel.getByText(s.wonNote, { exact: true })).toBeVisible();
    for (const label of [s.returned, s.disputeFeeKept, s.taken])
        await expect(panel.getByText(label, { exact: true })).toBeVisible();
    await expect(panel.getByText(s.held, { exact: true })).toHaveCount(0);
    const refund = await openRefund(page, { client: invoice, paymentId: payment });
    await expect(refund.getByRole("button", { name: s.part, exact: true })).toBeVisible({
        timeout: 60_000,
    });
});
