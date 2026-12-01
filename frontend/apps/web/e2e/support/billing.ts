import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { demoPerson } from "@clientbridge/config/e2e/demo";
import {
    type PostalParts,
    addressLines,
    formatCredit,
    formatMoney,
    formatPhone,
    registrationLine,
    strings,
    taxRateLabel,
} from "@clientbridge/app-core/public";
import { expect, type Page, type Locator } from "@playwright/test";
import { requireLocalMail } from "./evidence";
import { navigate } from "./session";
import { demoId, runUrl } from "@clientbridge/config/e2e/run";
import { freshPhone, type Text, textsTo } from "./auth";
import { select } from "./db";

/** Picks which records a Payments list shows, from its Show dropdown. */
export async function showOnly(page: Page, option: RegExp): Promise<void> {
    const show = strings.ui.listShow;
    await page.getByRole("main").getByRole("combobox", { name: show, exact: true }).click();
    await page.getByRole("listbox", { name: show }).getByRole("option", { name: option }).click();
}

export interface InvoiceFixture {
    id: string;
    phone: string;
    name: string;
}

export async function createInvoice(page: Page): Promise<InvoiceFixture> {
    requireLocalMail();
    const run = randomUUID();
    const name = demoPerson(run);
    const phone = freshPhone();
    const api = runUrl("VITE_API_URL");
    if (!["localhost", "127.0.0.1"].includes(new URL(api).hostname)) {
        throw new Error("The billing pilot requires a local API and SMTP sink");
    }
    const clientResponse = await page.request.post(`${api}/v1/clients`, {
        data: { name, phone },
        headers: { "Idempotency-Key": randomUUID(), Origin: new URL(page.url()).origin },
    });
    expect(clientResponse.status(), await clientResponse.text()).toBe(201);
    const client = (await clientResponse.json()) as { id: string };
    const response = await page.request.post(`${api}/v1/invoices`, {
        data: {
            client_id: client.id,
            lines: [
                {
                    description: "Paw care consultation",
                    quantity: 1,
                    unit_amount_cents: 1000,
                    tax_class: "exempt",
                },
            ],
            notes: "Thank you for trusting Birch & Bark with your pet’s care.",
            send: true,
        },
        headers: { "Idempotency-Key": randomUUID(), Origin: new URL(page.url()).origin },
    });
    expect(response.status(), await response.text()).toBe(201);
    const invoice = (await response.json()) as {
        id: string;
        total_cents: number;
        balance_cents: number;
    };
    expect(invoice.total_cents).toBe(1000);
    expect(invoice.balance_cents).toBe(1000);
    return { id: invoice.id, phone, name };
}

export async function openInvoice(page: Page, invoice: InvoiceFixture): Promise<void> {
    await navigate(page, `/payments/invoices?open=${invoice.id}`);
    await expect(
        page.getByRole("dialog").getByText(invoice.name, { exact: true }).first(),
    ).toBeVisible({ timeout: 60_000 });
}

export async function recordCash(page: Page, amount: string): Promise<void> {
    await page.getByRole("button", { name: strings.billing.recordPayment, exact: true }).click();
    await expect(
        page.getByRole("checkbox", { name: strings.billing.rec.sendReceipt }),
    ).toBeChecked();
    await page
        .getByRole("button", { name: strings.billing.rec.record(amount), exact: true })
        .click();
    await expect(page.getByText(strings.billing.rec.doneTitle, { exact: true })).toBeVisible();
    await page.getByRole("button", { name: strings.common.done, exact: true }).click();
}

export async function expectPaid(page: Page): Promise<void> {
    const dialog = page.getByRole("dialog");
    await expect(
        dialog.getByText(strings.billing.statusLabel.paid, { exact: true }).first(),
    ).toBeVisible();
    await expect(
        dialog.getByRole("button", { name: strings.billing.recordPayment, exact: true }),
    ).toHaveCount(0);
}

/** The record-payment form that opens inside an invoice's drawer. */
export function paymentDrawer(page: Page): Locator {
    return page.getByRole("region", { name: strings.billing.rec.title, exact: true });
}

const TENDER = {
    cash: () => strings.billing.rec.cash,
    etransfer: () => strings.billing.rec.etransfer,
    cheque: () => strings.billing.rec.cheque,
};

/** Records a manual payment in the invoice's drawer, for part of the balance when given. */
export async function recordPayment(
    page: Page,
    method: keyof typeof TENDER,
    label: string,
    part?: string,
    reference?: string,
): Promise<string> {
    const r = strings.billing.rec;
    await page.getByRole("button", { name: strings.billing.recordPayment, exact: true }).click();
    const dialog = paymentDrawer(page);
    await dialog
        .getByRole("group", { name: r.howPaid, exact: true })
        .getByRole("button")
        .filter({ hasText: TENDER[method]() })
        .click();
    if (reference !== undefined)
        await dialog
            // the label carries an "(optional)" hint after the field's name
            .getByRole("textbox", { name: method === "cheque" ? r.chequeNo : r.reference })
            .fill(reference);
    if (part !== undefined) {
        await dialog
            .getByRole("group", { name: r.amount, exact: true })
            .getByRole("button", { name: r.partial, exact: true })
            .click();
        await dialog.getByRole("textbox", { name: r.amount, exact: true }).fill(part);
    }
    await dialog.getByRole("button", { name: r.record(label), exact: true }).click();
    await expect(dialog.getByText(r.doneTitle, { exact: true })).toBeVisible();
    const summary = await dialog.innerText();
    await dialog.getByRole("button", { name: strings.common.done, exact: true }).click();
    return summary;
}

export interface DocumentClient {
    id: string;
    name: string;
    phone: string;
}

export interface DocumentRecord {
    id: string;
    client_id: string;
    status: string;
    subtotal_cents: number;
    tax_total_cents: number;
    total_cents: number;
    number: number | null;
    notes: string | null;
    converted_invoice_id?: string | null;
}

interface DocumentLine {
    description: string;
    quantity: number;
    unit_amount_cents: number;
    amount_cents: number;
    tax_amount_cents: number;
    discount_cents: number;
    sale_discount_cents: number;
    tax_class: string;
    optional: boolean;
    selected: boolean;
    booking_id: string | null;
    staff_id: string | null;
}

export interface DocumentEvidence {
    document: DocumentRecord;
    lines: DocumentLine[];
    siblings: { id: string; status: string }[];
    bookings: { id: string; status: string; deposit_status: string; invoice_id: string | null }[];
}

function invoiceEvidence(id: string) {
    return Promise.all([
        select<{ data: DocumentRecord }>`
            SELECT to_jsonb(d) - 'pay_token' - 'view_token' AS data FROM invoices d
            WHERE id = ${id}`,
        select<{ data: DocumentLine }>`
            SELECT to_jsonb(l) AS data FROM lines l WHERE invoice_id = ${id} ORDER BY position`,
        select<DocumentEvidence["siblings"][number]>`
            SELECT id, status FROM invoices
            WHERE client_id = (SELECT client_id FROM invoices WHERE id = ${id}) ORDER BY id`,
        select<DocumentEvidence["bookings"][number]>`
            SELECT id, status, deposit_status, invoice_id FROM bookings
            WHERE id IN (SELECT booking_id FROM lines WHERE invoice_id = ${id})
                OR invoice_id = ${id}
            ORDER BY id`,
    ]);
}

function estimateEvidence(id: string) {
    return Promise.all([
        select<{ data: DocumentRecord }>`
            SELECT to_jsonb(d) - 'pay_token' - 'view_token' AS data FROM estimates d
            WHERE id = ${id}`,
        select<{ data: DocumentLine }>`
            SELECT to_jsonb(l) AS data FROM lines l WHERE estimate_id = ${id} ORDER BY position`,
        select<DocumentEvidence["siblings"][number]>`
            SELECT id, status FROM estimates
            WHERE client_id = (SELECT client_id FROM estimates WHERE id = ${id}) ORDER BY id`,
        select<DocumentEvidence["bookings"][number]>`
            SELECT id, status, deposit_status, invoice_id FROM bookings
            WHERE id IN (SELECT booking_id FROM lines WHERE estimate_id = ${id}) ORDER BY id`,
    ]);
}

export async function documentEvidence(
    kind: "invoice" | "estimate",
    id: string,
): Promise<DocumentEvidence> {
    const [documents, lines, siblings, bookings] = await (kind === "invoice"
        ? invoiceEvidence(id)
        : estimateEvidence(id));
    const [document] = documents;
    if (documents.length !== 1 || document === undefined)
        throw new Error(`expected exactly one ${kind} ${id}`);
    return { document: document.data, lines: lines.map((row) => row.data), siblings, bookings };
}

export async function createDocumentClient(page: Page): Promise<DocumentClient> {
    requireLocalMail();
    const api = runUrl("VITE_API_URL");
    if (!["localhost", "127.0.0.1"].includes(new URL(api).hostname)) {
        throw new Error("Document fixtures require a local API and SMTP sink");
    }
    const run = randomUUID();
    const name = demoPerson(run);
    const phone = freshPhone();
    const response = await page.request.post(`${api}/v1/clients`, {
        headers: { Origin: new URL(page.url()).origin, "Idempotency-Key": randomUUID() },
        data: { name, phone },
    });
    expect(response.status(), await response.text()).toBe(201);
    return { id: ((await response.json()) as { id: string }).id, name, phone };
}

export async function composeDocument(
    page: Page,
    client: DocumentClient,
    kind: "invoice" | "estimate",
): Promise<Locator> {
    await navigate(page, `/payments/invoices?new=1${kind === "estimate" ? "&doc=estimates" : ""}`);
    const editor = page.getByRole("dialog").filter({
        has: page.getByRole("button", { name: strings.billing.saveDraft, exact: true }),
    });
    await editor
        .getByRole("combobox", { name: strings.billing.client, exact: true })
        .fill(client.name);
    await page
        .getByRole("option")
        .filter({ has: page.getByText(client.name, { exact: true }) })
        .click();
    return editor;
}

export async function fillDocumentLine(
    page: Page,
    editor: Locator,
    index: number,
    description: string,
    quantity: string,
    price: string,
    tax: "standard" | "federal_only" | "exempt",
    federal: "GST" | "HST" = "GST",
): Promise<void> {
    const descriptions = editor.getByRole("textbox", {
        name: strings.billing.description,
        exact: true,
    });
    // A new document starts with no lines, so the first custom line is added here.
    if ((await descriptions.count()) <= index)
        await editor
            .getByRole("button", { name: strings.billing.addCustomLine, exact: true })
            .click();
    await descriptions.nth(index).fill(description);
    await editor
        .getByRole("textbox", { name: strings.billing.qty, exact: true })
        .nth(index)
        .fill(quantity);
    await editor
        .getByRole("textbox", { name: strings.billing.price, exact: true })
        .nth(index)
        .fill(price);
    if (tax === "standard") return;
    await editor
        .getByRole("combobox", { name: strings.billing.taxClass, exact: true })
        .nth(index)
        .click();
    const label = tax === "exempt" ? strings.catalog.taxExempt : strings.catalog.taxOnly(federal);
    await page.getByRole("option", { name: label, exact: true }).click();
}

export async function applyPercentDiscount(scope: Locator, percent: string): Promise<void> {
    await scope
        .getByRole("textbox", { name: strings.pos.desk.percentOff, exact: true })
        .fill(percent);
    await scope
        .getByRole("textbox", { name: strings.pos.desk.otherReason, exact: true })
        .fill("Returning client courtesy");
    await scope.getByRole("button", { name: strings.pos.desk.applyDiscount, exact: true }).click();
}

export async function applyAmountDiscount(
    scope: Locator,
    amount: string,
    reason: string,
): Promise<void> {
    await scope.getByRole("button", { name: strings.pos.desk.amount, exact: true }).click();
    await scope
        .getByRole("textbox", { name: strings.pos.desk.amountOff, exact: true })
        .fill(amount);
    await scope
        .getByRole("textbox", { name: strings.pos.desk.otherReason, exact: true })
        .fill(reason);
    await scope.getByRole("button", { name: strings.pos.desk.applyDiscount, exact: true }).click();
}

/** Sends the open estimate from its record, past the review of the text. */
export async function sendEstimate(
    page: Page,
    id: string,
): Promise<DocumentRecord & { view_token: string }> {
    await page.getByRole("button", { name: strings.billing.sendEstimate, exact: true }).click();
    const review = page.getByRole("dialog").filter({
        has: page.getByRole("heading", { name: strings.previews.title, exact: true }),
    });
    const sent = page.waitForResponse(
        (r) => r.url().endsWith(`/estimates/${id}/send`) && r.request().method() === "POST",
    );
    await review.getByRole("button", { name: strings.billing.sendEstimate, exact: true }).click();
    const response = await sent;
    expect(response.status(), await response.text()).toBe(200);
    return (await response.json()) as DocumentRecord & { view_token: string };
}

/** Converts the open estimate from its record and returns the draft invoice. */
export async function convertEstimate(page: Page, id: string): Promise<DocumentRecord> {
    await page.getByRole("button", { name: strings.billing.convert, exact: true }).click();
    const converting = page.waitForResponse(
        (r) => r.url().endsWith(`/estimates/${id}/convert`) && r.request().method() === "POST",
    );
    await page
        .getByRole("dialog")
        .last()
        .getByRole("button", { name: strings.billing.convert, exact: true })
        .click();
    const response = await converting;
    expect(response.status(), await response.text()).toBe(201);
    return (await response.json()) as DocumentRecord;
}

export async function saveDocument(
    page: Page,
    editor: Locator,
    kind: "invoice" | "estimate",
    id?: string,
): Promise<DocumentRecord> {
    const response = page.waitForResponse(
        (result) =>
            result.url().endsWith(`/v1/${kind}s${id === undefined ? "" : `/${id}`}`) &&
            result.request().method() === (id === undefined ? "POST" : "PATCH"),
    );
    await editor.getByRole("button", { name: strings.billing.saveDraft, exact: true }).click();
    const result = await response;
    expect(result.status(), await result.text()).toBe(id === undefined ? 201 : 200);
    await expect(editor.getByText(strings.billing.draftSaved, { exact: true })).toBeVisible();
    return (await result.json()) as DocumentRecord;
}

export async function openDocument(
    page: Page,
    client: DocumentClient,
    kind: "invoice" | "estimate",
    id: string,
): Promise<Locator> {
    await navigate(
        page,
        `/payments/invoices?open=${id}${kind === "estimate" ? "&doc=estimates" : ""}`,
    );
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByText(client.name, { exact: true }).first()).toBeVisible({
        timeout: 60_000,
    });
    return dialog;
}

export async function expectDocumentTotal(dialog: Locator, cents: number): Promise<void> {
    await expect(
        dialog.getByText(formatMoney(cents, "CAD"), { exact: true }).first(),
    ).toBeVisible();
}

export async function documentTexts(page: Page, client: DocumentClient): Promise<Text[]> {
    return textsTo(page.request, client.phone);
}

/** What each tax code owes after an invoice was issued, from its ledger legs. */
export async function taxLegs(invoiceId: string): Promise<Record<string, number>> {
    const rows = await select<{ code: string; cents: number }>`
        SELECT a.code, -sum(e.amount_cents)::int AS cents
        FROM entries e JOIN accounts a ON a.id = e.account_id
        WHERE e.subject_type = 'invoice' AND e.subject_id = ${invoiceId} AND a.category = 'tax'
        GROUP BY a.code`;
    return Object.fromEntries(rows.map((row) => [row.code, row.cents]));
}

/** Registers the business for tax through Setup > Sales tax. */
export async function registerForTax(page: Page, gst: string): Promise<void> {
    await navigate(page, "/setup/taxes");
    await page.getByText(strings.taxes.regYes, { exact: true }).click();
    await page.getByRole("textbox", { name: new RegExp(`^${strings.taxes.gst}`) }).fill(gst);
    await page.getByRole("button", { name: strings.taxes.save, exact: true }).click();
    await expect(page.getByText(strings.taxes.saved, { exact: true })).toBeVisible();
}

/** Issues an open draft from its dialog and returns the sent invoice. */
export async function sendDocument(
    page: Page,
    id: string,
): Promise<DocumentRecord & { pay_token: string }> {
    await page.getByRole("button", { name: strings.billing.sendInvoice, exact: true }).click();
    const review = page.getByRole("dialog").filter({
        has: page.getByRole("heading", { name: strings.previews.title, exact: true }),
    });
    const sent = page.waitForResponse(
        (r) => r.url().endsWith(`/invoices/${id}/send`) && r.request().method() === "POST",
    );
    await review.getByRole("button", { name: strings.billing.sendInvoice, exact: true }).click();
    const response = await sent;
    expect(response.status(), await response.text()).toBe(200);
    return (await response.json()) as DocumentRecord & { pay_token: string };
}

export type DisputeStep = "card-paid" | "inquiry" | "escalate" | "lose" | "win";

/** A product-code action on one invoice of the run's business: the overdue sweep, a held card payment, or a card payment the bank asks about, disputes and decides. */
export async function billingAction(
    action: "overdue-sweep" | "card-open" | "card-close" | `dispute-${DisputeStep}`,
    invoiceId: string,
): Promise<{ swept?: number; payment?: string; dispute_status?: string | null }> {
    const { stdout } = await promisify(execFile)(
        "uv",
        ["run", "python", "-m", "e2e.actions", "billing", action, invoiceId],
        {
            cwd: fileURLToPath(new URL("../../../../../backend", import.meta.url)),
            timeout: 60_000,
        },
    );
    return JSON.parse(stdout) as {
        swept?: number;
        payment?: string;
        dispute_status?: string | null;
    };
}

/** Pays a visit's deposit or a desk order by card, as the lane's absent Stripe would confirm it. */
export async function cardPaid(
    kind: "deposit" | "pickup",
    id: string,
): Promise<Record<string, string | null>> {
    const { stdout } = await promisify(execFile)(
        "uv",
        ["run", "python", "-m", "e2e.actions", "card-paid", kind, id],
        {
            cwd: fileURLToPath(new URL("../../../../../backend", import.meta.url)),
            timeout: 60_000,
        },
    );
    return JSON.parse(stdout) as Record<string, string | null>;
}

/** A printed document's record as its public page and receipt endpoints return it. */
export interface PrintableRecord {
    number: number | null;
    source?: "invoice" | "sale";
    client_name: string | null;
    currency: string;
    total_cents: number;
    tip_cents?: number;
    subtotal_cents: number;
    discount_cents?: number;
    lines: {
        description: string;
        amount_cents: number;
        discount_cents?: number;
        optional?: boolean;
        selected?: boolean;
    }[];
    taxes: { code: string; rate_bps: number; cents: number }[];
}

/** What a printed copy must show of its record: who it's for, each line and tax, what came off, the total. */
export function printedRecord(record: PrintableRecord): { content: string[]; together: string[] } {
    const money = (cents: number): string => formatMoney(cents, record.currency);
    const total = money(record.total_cents + (record.tip_cents ?? 0));
    // an optional line counts only once chosen, as the app's totals count it
    const offLines = record.lines
        .filter((line) => line.optional !== true || line.selected === true)
        .reduce((sum, line) => sum + (line.discount_cents ?? 0), 0);
    const off = offLines + (record.discount_cents ?? 0);
    const labels = strings.billing;
    return {
        content: [
            record.client_name ?? "",
            ...record.lines.flatMap((line) => [
                line.description,
                money(line.amount_cents + (line.discount_cents ?? 0)),
            ]),
            ...(off > 0 ? [labels.itemsTotal, money(record.subtotal_cents + off)] : []),
            ...(offLines > 0
                ? [labels.lineDiscounts, formatCredit(offLines, record.currency)]
                : []),
            ...record.taxes.map((tax) => taxRateLabel(tax.code, tax.rate_bps)),
        ].filter((text) => text !== ""),
        together: [...record.taxes.map((tax) => money(tax.cents)), total],
    };
}

/** The run's Birchbark as its documents print it: the letterhead, and the closing lines. */
export async function printedLetterhead(): Promise<{ head: string[]; footer: string[] }> {
    const [business] = await select<
        PostalParts & {
            name: string;
            legal_phone: string | null;
            gst_hst_number: string | null;
            qst_number: string | null;
        }
    >`
        SELECT name, unit, street_number, street_name, city, province, postal_code, legal_phone,
            gst_hst_number, qst_number
        FROM businesses WHERE id = ${demoId("bz_birchbark")}`;
    if (business === undefined) throw new Error("the run's Birchbark is missing");
    const registration = registrationLine(business.gst_hst_number, business.qst_number);
    expect(registration).not.toBe("");
    return {
        head: [business.name, ...addressLines(business), formatPhone(business.legal_phone)],
        footer: [strings.printing.thanks, registration],
    };
}

/** A short document with a line discounted on its own and a description that wraps. */
export function discountedLines(): Record<string, unknown>[] {
    return [
        {
            description: "Full groom",
            quantity: 1,
            unit_amount_cents: 7500,
            tax_class: "standard",
        },
        {
            description: "Oatmeal shampoo",
            quantity: 2,
            unit_amount_cents: 2400,
            tax_class: "standard",
            discount: { kind: "percent", value: 10, reason: "Loyalty" },
        },
        {
            description:
                "Nail trim with a description long enough to wrap onto a second line inside the description column without being cut off",
            quantity: 1,
            unit_amount_cents: 1500,
            tax_class: "exempt",
        },
    ];
}

/** Enough lines, half of them taxed GST and PST and the rest exempt, to run an invoice past a page. */
export function longInvoiceLines(count: number): Record<string, unknown>[] {
    return Array.from({ length: count }, (_, i) => ({
        description: `Coat care visit ${String(i + 1)} with brushing and nail trim`,
        quantity: 1 + (i % 3),
        unit_amount_cents: 1000 + i * 125,
        tax_class: i % 2 === 0 ? "standard" : "exempt",
    }));
}
