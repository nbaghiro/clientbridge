import { formatMoney, strings } from "@clientbridge/app-core/public";
import { expect, test, type Locator, type Page, type Request } from "@playwright/test";
import { paymentEvidence } from "./support/evidence";
import {
    composeDocument,
    createDocumentClient,
    documentEvidence,
    fillDocumentLine,
    openDocument,
    saveDocument,
} from "./support/billing";
import { textInbox, textsTo } from "./support/auth";
import { bookFreeVisit, createBookingFixture, dragCard } from "./support/bookings";
import { sendToClient } from "./support/documents";
import { type Preview, deliveredTexts, expectDelivered, expectPreview } from "./support/messaging";
import { movePickup, paidPickupOrder } from "./support/pos";
import { navigate, signIn } from "./support/session";
import { apiCall } from "./support/visit";
import { runEmail } from "@clientbridge/config/e2e/run";

const escape = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function reviewDialog(page: Page): Locator {
    return page.getByRole("dialog").filter({
        has: page.getByRole("heading", { name: strings.previews.title, exact: true }),
    });
}

function previewLoaded(page: Page, path: string) {
    return page.waitForResponse(
        (response) =>
            new URL(response.url()).pathname === path && response.request().method() === "GET",
    );
}

async function reviewSend(
    page: Page,
    action: string,
    previewPath: string,
): Promise<{ review: Locator; preview: Preview }> {
    const loaded = previewLoaded(page, previewPath);
    await page.getByRole("button", { name: action, exact: true }).click();
    const review = reviewDialog(page);
    return { review, preview: await expectPreview(review, await loaded) };
}

test("BILL-DOC-04 the send preview shows word for word the invoice and reminder texts that arrive", async ({
    page,
}, testInfo) => {
    await signIn(page);
    const client = await createDocumentClient(page);
    const editor = await composeDocument(page, client, "invoice");
    await fillDocumentLine(page, editor, 0, "Deshedding treatment", "1", "40.00", "standard");
    const draft = await saveDocument(page, editor, "invoice");
    // CAD40 plus 5% GST and 7% PST
    expect(draft).toMatchObject({ status: "draft", number: null, total_cents: 4480 });
    await editor.getByRole("button", { name: strings.common.close, exact: true }).click();
    await openDocument(page, client, "invoice", draft.id);
    const sending = await reviewSend(
        page,
        strings.billing.sendInvoice,
        `/v1/previews/invoices/${draft.id}/send`,
    );
    const sendPreview = sending.preview;
    expect(sendPreview.recipient).toBe(client.name);
    expect(sendPreview.text?.to).toBe(client.phone);
    const promised = /^Invoice #(\d+) from /.exec(sendPreview.text?.body ?? "");
    expect(promised).not.toBeNull();
    expect((await documentEvidence("invoice", draft.id)).document).toMatchObject({
        status: "draft",
        number: null,
    });
    expect(await textsTo(page.request, client.phone)).toEqual([]);
    const sent = page.waitForResponse(
        (response) =>
            response.url().endsWith(`/v1/invoices/${draft.id}/send`) &&
            response.request().method() === "POST",
    );
    await sending.review
        .getByRole("button", { name: strings.billing.sendInvoice, exact: true })
        .click();
    const sentResponse = await sent;
    expect(sentResponse.status(), await sentResponse.text()).toBe(200);
    const issued = (await sentResponse.json()) as { number: number; status: string };
    expect(issued.status).toBe("sent");
    // the preview names the next free number; a parallel case on the business can issue it first
    expect(issued.number).toBeGreaterThanOrEqual(Number(promised?.[1]));
    await expect
        .poll(async () => (await textsTo(page.request, client.phone)).length, {
            timeout: 30_000,
        })
        .toBe(1);
    const [invoiceText] = await deliveredTexts(page.request, client.phone);
    expect(invoiceText?.to).toEqual([textInbox(client.phone)]);
    // a draft's pay link is minted only when it goes out, so the preview holds its place
    const [before, after, ...rest] = (sendPreview.text?.body ?? "")
        .replace(`#${promised?.[1] ?? ""} `, `#${String(issued.number)} `)
        .split("…");
    expect(rest).toEqual([]);
    expect(before).toContain(formatMoney(4480, "CAD"));
    expect(invoiceText?.text).toMatch(
        new RegExp(`^${escape(before ?? "")}[A-Za-z0-9_-]{16,}${escape(after ?? "")}$`),
    );

    await openDocument(page, client, "invoice", draft.id);
    const canceled = await reviewSend(
        page,
        strings.billing.remind,
        `/v1/previews/invoices/${draft.id}/remind`,
    );
    await canceled.review.getByRole("button", { name: strings.common.cancel, exact: true }).click();
    await expect(canceled.review).toBeHidden();
    const reminding = await reviewSend(
        page,
        strings.billing.remind,
        `/v1/previews/invoices/${draft.id}/remind`,
    );
    const remindPreview = reminding.preview;
    expect(remindPreview.text).toEqual({
        to: client.phone,
        body: expect.stringContaining(`invoice #${String(issued.number)}`),
    });
    expect(remindPreview.text?.body).toContain(formatMoney(4480, "CAD"));
    expect(remindPreview.text?.body).not.toContain("…");
    expect(await textsTo(page.request, client.phone)).toHaveLength(1);
    const reminded = page.waitForResponse(
        (response) =>
            response.url().endsWith(`/v1/invoices/${draft.id}/remind`) &&
            response.request().method() === "POST",
    );
    await reminding.review
        .getByRole("button", { name: strings.previews.sendReminder, exact: true })
        .click();
    expect((await reminded).status()).toBe(200);
    await expect
        .poll(async () => (await textsTo(page.request, client.phone)).length, {
            timeout: 30_000,
        })
        .toBe(2);
    const delivered = await deliveredTexts(page.request, client.phone);
    expect(delivered).toEqual([
        invoiceText,
        {
            id: expect.any(String),
            to: [textInbox(client.phone)],
            text: remindPreview.text?.body,
        },
    ]);
    // the reminder carries the same pay link the invoice text minted
    const link = /https?:\/\/\S+\/i\/[A-Za-z0-9_-]+/.exec(invoiceText?.text ?? "")?.[0];
    expect(link).toBeTruthy();
    expect(delivered[1]?.text).toContain(link);
    const ledger = await paymentEvidence(draft.id);
    expect(ledger.payments).toEqual([]);
    expect(ledger.deliveries).toEqual([]);
    expect((await documentEvidence("invoice", draft.id)).document).toMatchObject({
        status: "sent",
        number: issued.number,
    });
    await testInfo.attach("previews-and-texts", {
        body: JSON.stringify({ sendPreview, remindPreview, delivered }),
        contentType: "application/json",
    });
});

test("BILL-DOC-20 a lost estimate send response reads as unconfirmed, then shows sent and texts once", async ({
    page,
}, testInfo) => {
    await signIn(page);
    const client = await createDocumentClient(page);
    const editor = await composeDocument(page, client, "estimate");
    await fillDocumentLine(page, editor, 0, "Deshedding treatment", "1", "40.00", "standard");
    const draft = await saveDocument(page, editor, "estimate");
    // CAD40 plus 5% GST and 7% PST
    expect(draft).toMatchObject({ status: "draft", number: null, total_cents: 4480 });
    await editor.getByRole("button", { name: strings.common.close, exact: true }).click();
    await openDocument(page, client, "estimate", draft.id);
    const keys: (string | undefined)[] = [];
    const sent: Request[] = [];
    await page.route(`**/v1/estimates/${draft.id}/send`, async (route) => {
        keys.push(route.request().headers()["idempotency-key"]);
        sent.push(route.request());
        await route.abort("connectionreset");
    });
    const { review } = await reviewSend(
        page,
        strings.billing.sendEstimate,
        `/v1/previews/estimates/${draft.id}/send`,
    );
    await review.getByRole("button", { name: strings.billing.sendEstimate, exact: true }).click();

    const unconfirmed = page.getByText(strings.billing.actionUnconfirmed, { exact: true });
    await expect(unconfirmed).toBeVisible();
    expect((await documentEvidence("estimate", draft.id)).document).toMatchObject({
        status: "draft",
        number: null,
    });
    // the notice clears once the replica shows the send, so the send lands only after it shows
    const [lost] = sent;
    if (lost === undefined) throw new Error("the send never left the browser");
    const landed = await page.request.fetch(lost, {
        headers: { ...lost.headers(), origin: new URL(page.url()).origin },
    });
    expect(landed.status(), await landed.text()).toBe(200);
    const committed = (await documentEvidence("estimate", draft.id)).document;
    expect(committed).toMatchObject({ status: "sent", number: expect.any(Number) });
    // the replica brings the send down, so the panel shows it without a retry
    await expect(page.getByText(strings.billing.event.sent, { exact: true })).toBeVisible({
        timeout: 30_000,
    });
    await expect(unconfirmed).toHaveCount(0);
    await expect(
        page.getByRole("button", { name: strings.billing.sendEstimate, exact: true }),
    ).toHaveCount(0);
    expect(keys).toHaveLength(1);
    expect(keys[0]).toBeTruthy();
    expect((await documentEvidence("estimate", draft.id)).document).toEqual(committed);
    await expect
        .poll(async () => (await textsTo(page.request, client.phone)).length, {
            timeout: 30_000,
        })
        .toBe(1);
    const delivered = await deliveredTexts(page.request, client.phone);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.text).toContain(`#${String(committed.number)}`);
    await testInfo.attach("estimate-send", {
        body: JSON.stringify({ keys, committed, delivered }),
        contentType: "application/json",
    });
});

test("MSG-E2E-22 the ready, moved, form and contract previews each match the text that arrives, word for word", async ({
    page,
}) => {
    test.setTimeout(240_000);
    await signIn(page);
    await test.step("an order is ready", async () => {
        const d = strings.pos.desk;
        const { order, client } = await paidPickupOrder(page);
        await movePickup(page, order, "preparing");
        await navigate(page, "/payments/sales?view=history");
        await page.getByRole("searchbox", { name: d.historySearch, exact: true }).fill(client.name);
        await page
            .getByRole("button")
            .filter({ hasText: client.name })
            .first()
            .click({ timeout: 60_000 });
        const { review, preview } = await reviewSend(
            page,
            d.markReady,
            `/v1/previews/orders/${order}/ready`,
        );
        expect(preview.text?.to).toBe(client.phone);
        expect(await textsTo(page.request, client.phone)).toEqual([]);
        await review.getByRole("button", { name: strings.previews.send, exact: true }).click();
        await expectDelivered(page.request, preview);
    });
    await test.step("a visit dragged to another time", async () => {
        const b = strings.bookings;
        const fixture = await createBookingFixture(page);
        // past the days the seed and the other cases book this member on
        const visit = await bookFreeVisit(page, fixture, fixture.staffId, [44, 45, 46, 47, 48]);
        await navigate(page, `/schedule?open=${visit.id}`);
        const panel = page.getByRole("heading", { name: fixture.clientName, exact: true });
        await expect(panel).toBeVisible({ timeout: 60_000 });
        await page.getByRole("button", { name: b.close, exact: true }).click();
        await expect(panel).toBeHidden();
        const loaded = previewLoaded(page, `/v1/previews/bookings/${visit.id}/rescheduled`);
        const review = page.getByRole("dialog").filter({
            has: page.getByRole("heading", {
                name: b.review.moveTitle(fixture.clientName),
                exact: true,
            }),
        });
        // a press the calendar takes before the card is draggable opens a new booking instead
        const draft = page.getByRole("form", { name: b.newBooking, exact: true });
        await expect(async () => {
            if (await draft.isVisible())
                await draft
                    .getByRole("button", { name: strings.common.cancel, exact: true })
                    .click();
            await dragCard(page, page.getByTestId(`event-${visit.id}`), 2);
            await expect(review).toBeVisible({ timeout: 10_000 });
        }).toPass({ timeout: 90_000 });
        const preview = await expectPreview(review, await loaded);
        expect(preview.text?.to).toBe(fixture.clientPhone);
        expect(await textsTo(page.request, fixture.clientPhone)).toEqual([]);
        await review.getByRole("button", { name: b.review.moveAndTell, exact: true }).click();
        await expectDelivered(page.request, preview);
    });
    await test.step("a form and a contract", async () => {
        const client = await createDocumentClient(page);
        const signer = await createDocumentClient(page);
        const formName = `Coat history for ${client.name}`;
        const contractName = `Grooming terms for ${signer.name}`;
        await apiCall(
            page,
            "POST",
            "/v1/forms",
            {
                name: formName,
                send_on: "manual",
                fields: [
                    {
                        input: "text",
                        label: "Any matting?",
                        required: false,
                        options: [],
                        help: null,
                    },
                ],
            },
            201,
        );
        await apiCall(
            page,
            "POST",
            "/v1/contracts",
            {
                name: contractName,
                body: "Please arrive ten minutes early.",
            },
            201,
        );
        await navigate(page, "/inbox?segment=forms");
        const main = page.getByRole("main");
        await main.getByText(formName, { exact: true }).click({ timeout: 60_000 });
        const form = await sendToClient(page, strings.forms.send, "/v1/forms/send", client);
        await expectDelivered(page.request, form.preview);
        await navigate(page, "/inbox?segment=contracts");
        await main.getByText(contractName, { exact: true }).click({ timeout: 60_000 });
        const contract = await sendToClient(
            page,
            strings.contracts.send,
            "/v1/contracts/send",
            signer,
        );
        await expectDelivered(page.request, contract.preview);
    });
    await test.step("a member on the way to a site", async () => {
        const northlight = runEmail("owner@northlight.example");
        await page.context().clearCookies();
        await signIn(page, { email: northlight, password: "demo1234" });
        const fixture = await createBookingFixture(page, {}, northlight);
        const visit = await bookFreeVisit(page, fixture, fixture.staffId, [23, 24, 25, 26, 27]);
        await navigate(page, `/schedule?open=${visit.id}`);
        await expect(
            page.getByRole("heading", { name: fixture.clientName, exact: true }),
        ).toBeVisible({ timeout: 60_000 });
        const { review, preview } = await reviewSend(
            page,
            strings.bookings.departAction,
            `/v1/previews/bookings/${visit.id}/departed`,
        );
        expect(preview.text?.to).toBe(fixture.clientPhone);
        expect(await textsTo(page.request, fixture.clientPhone)).toEqual([]);
        await review.getByRole("button", { name: strings.previews.send, exact: true }).click();
        await expectDelivered(page.request, preview);
    });
});

const r = strings.ui.review;
const p = strings.previews;

test("a reminder shows the message before it goes out, and cancelling sends nothing", async ({
    page,
}) => {
    test.setTimeout(180_000);
    const sends: string[] = [];
    page.on("request", (req) => {
        if (req.method() === "POST" && /\/v1\/invoices\/[^/]+\/(remind|send)$/.test(req.url()))
            sends.push(req.url());
    });
    await page.goto("/today");
    await page
        .getByRole("textbox", { name: strings.auth.email, exact: true })
        .fill(runEmail("hannah@birchbark.example"));
    await page.getByLabel(strings.auth.password, { exact: true }).fill("demo1234");
    await page.getByRole("button", { name: strings.auth.signIn, exact: true }).click();
    const main = page.getByRole("main");
    await main
        .getByRole("button", { name: strings.today.attention.overdueAction })
        .first()
        .click({ timeout: 60_000 });
    const sheet = page.getByRole("dialog");
    await expect(sheet.getByText(p.title)).toBeVisible();
    await expect(sheet.getByText(new RegExp(`^${r.textTo("").trim()}`))).toBeVisible();
    await expect(sheet.getByRole("button", { name: p.sendReminder })).toBeEnabled();
    await sheet.getByRole("button", { name: strings.common.cancel }).click();
    await expect(page.getByText(p.title)).toHaveCount(0);
    expect(sends).toEqual([]);
});
