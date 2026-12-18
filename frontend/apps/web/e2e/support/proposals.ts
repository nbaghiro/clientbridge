import { strings } from "@clientbridge/app-core/public";
import { demoPerson } from "@clientbridge/config/e2e/demo";
import { randomUUID } from "node:crypto";
import { expect, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import {
    apiUrl,
    backendAction,
    runPlaybooks,
    writeHeaders,
    type AssistantBusiness,
} from "./assistant";
import { freshPhone } from "./auth";
import { bookFreeVisit, createBookingFixture } from "./bookings";
import { inboundText } from "./communication";
import { select } from "./db";
import { deliveredTexts } from "./messaging";
import { navigate } from "./session";

const p = strings.proposals;

export interface CaseClient {
    id: string;
    name: string;
    phone: string;
}

export async function newClient(page: Page): Promise<CaseClient> {
    const name = demoPerson(randomUUID());
    const phone = freshPhone();
    const response = await page.request.post(`${apiUrl()}/v1/clients`, {
        headers: writeHeaders(page),
        data: { name, phone },
    });
    expect(response.status(), await response.text()).toBe(201);
    return { id: ((await response.json()) as { id: string }).id, name, phone };
}

/** The client texts the business's number; returns the thread the text landed in. */
export async function clientTexts(
    request: APIRequestContext,
    business: AssistantBusiness,
    client: CaseClient,
    body: string,
): Promise<string> {
    const sent = await inboundText(request, { from: client.phone, to: business.number, body });
    expect(sent.status).toBe(200);
    let thread: string | undefined;
    await expect
        .poll(
            async () => {
                const [row] = await select<{ id: string }>`
                    SELECT t.id FROM threads t JOIN messages m ON m.thread_id = t.id
                    WHERE t.client_id = ${client.id} AND m.provider_ref = ${sent.sid}`;
                thread = row?.id;
                return thread;
            },
            { timeout: 30_000 },
        )
        .toBeDefined();
    return thread ?? "";
}

interface StepRow {
    route: string;
    body: Record<string, unknown>;
    question?: string | null;
    result?: { status: number; id?: string | null; error?: string } | null;
}

export interface ProposalRow {
    id: string;
    status: string;
    subject_type: string | null;
    subject_id: string | null;
    conversation_id: string | null;
    decided_by: string | null;
    snoozed_until: Date | null;
    steps: StepRow[];
}

/** Every proposal about one record, oldest first. */
export function proposalsAbout(subjectId: string): Promise<ProposalRow[]> {
    return select<ProposalRow>`
        SELECT id, status, subject_type, subject_id, conversation_id, decided_by,
               snoozed_until, steps
        FROM proposals WHERE subject_id = ${subjectId} ORDER BY created_at, id`;
}

export function proposalsOf(businessId: string): Promise<ProposalRow[]> {
    return select<ProposalRow>`
        SELECT id, status, subject_type, subject_id, conversation_id, decided_by,
               snoozed_until, steps
        FROM proposals WHERE business_id = ${businessId} ORDER BY created_at, id`;
}

/** Runs the playbooks for one record until an open proposal about it exists, and returns it. */
export async function prepared(business: string, subjectId: string): Promise<ProposalRow> {
    let found: ProposalRow | undefined;
    await expect
        .poll(
            async () => {
                found = (await proposalsAbout(subjectId)).find((row) => row.status === "open");
                if (found === undefined) await runPlaybooks(business, subjectId);
                return found?.id;
            },
            { timeout: 90_000, intervals: [1_000, 2_000, 5_000] },
        )
        .toBeDefined();
    if (found === undefined) throw new Error("nothing was prepared");
    return found;
}

/** The text a reply proposal would send. */
export function draftOf(proposal: ProposalRow): string {
    const text = proposal.steps[0]?.body.body;
    if (typeof text !== "string") throw new Error("the proposal has no text to send");
    return text;
}

export function todayPanel(page: Page): Locator {
    // the innermost section holding the heading is the panel itself
    return page
        .locator("section")
        .filter({ has: page.getByRole("heading", { name: strings.today.needsYou, exact: true }) })
        .last();
}

export function todayRow(page: Page, title: string): Locator {
    return todayPanel(page).getByRole("button").filter({ hasText: title });
}

/** Opens the prepared work's review from Today. */
export async function reviewFromToday(page: Page, title: string): Promise<Locator> {
    await navigate(page, "/today");
    await todayRow(page, title).click({ timeout: 60_000 });
    const drawer = reviewDrawer(page, title);
    await expect(drawer).toBeVisible();
    return drawer;
}

export function reviewDrawer(page: Page, title: string): Locator {
    return page.getByRole("dialog", { name: title, exact: true });
}

/** Approves in the review drawer and returns the API's answer. */
export async function approveIn(page: Page, drawer: Locator, proposalId: string) {
    const approved = page.waitForResponse(
        (response) =>
            new URL(response.url()).pathname === `/v1/proposals/${proposalId}/approve` &&
            response.request().method() === "POST",
    );
    await drawer.getByRole("button", { name: p.approve, exact: true }).click();
    return approved;
}

/** The texts the client got whose words are exactly `body`. */
export async function textsSaying(
    request: APIRequestContext,
    phone: string,
    body: string,
): Promise<number> {
    return (await deliveredTexts(request, phone)).filter((text) => text.text === body).length;
}

/** Outbound messages the business sent the client with exactly these words. */
export async function sentMessages(clientId: string, body: string): Promise<number> {
    const rows = await select<{ id: string }>`
        SELECT m.id FROM messages m JOIN threads t ON t.id = m.thread_id
        WHERE t.client_id = ${clientId} AND m.direction = 'out' AND m.body = ${body}`;
    return rows.length;
}

export interface CaseInvoice {
    id: string;
    number: number;
    client: CaseClient;
}

/** A sent $10.00 invoice to the client, a new one of the case's business unless given. */
export async function sentInvoice(page: Page, given?: CaseClient): Promise<CaseInvoice> {
    const client = given ?? (await newClient(page));
    const response = await page.request.post(`${apiUrl()}/v1/invoices`, {
        headers: writeHeaders(page),
        data: {
            client_id: client.id,
            lines: [
                {
                    description: "Coat care",
                    quantity: 1,
                    unit_amount_cents: 1000,
                    tax_class: "exempt",
                },
            ],
            send: true,
        },
    });
    expect(response.status(), await response.text()).toBe(201);
    const invoice = (await response.json()) as { id: string; number: number };
    return { id: invoice.id, number: invoice.number, client };
}

/** A new client of the case's business, booked with its owner `days` from today. */
export async function bookedClient(
    page: Page,
    business: AssistantBusiness,
    days: number,
): Promise<{ client: CaseClient; bookingId: string; service: string }> {
    const fixture = {
        ...(await createBookingFixture(page, {}, business.account.email)),
        zone: business.timezone,
    };
    const visit = await bookFreeVisit(page, fixture, business.ownerStaffId, [days]);
    return {
        client: { id: fixture.clientId, name: fixture.clientName, phone: fixture.clientPhone },
        bookingId: visit.id,
        service: fixture.itemName,
    };
}

/** Invoices a visit from its booking and sends the invoice, as the visit's Invoice button does. */
export async function invoicedVisit(
    page: Page,
    bookingId: string,
    client: CaseClient,
): Promise<CaseInvoice> {
    const drafted = await page.request.post(`${apiUrl()}/v1/invoices/from-booking/${bookingId}`, {
        headers: writeHeaders(page),
    });
    expect(drafted.status(), await drafted.text()).toBe(201);
    const { id } = (await drafted.json()) as { id: string };
    const sent = await page.request.post(`${apiUrl()}/v1/invoices/${id}/send`, {
        headers: writeHeaders(page),
    });
    expect(sent.status(), await sent.text()).toBe(200);
    const invoice = (await sent.json()) as { id: string; number: number };
    return { id: invoice.id, number: invoice.number, client };
}

/** Checks the client in for the visit and then completes it, as the visit's buttons do. */
export async function checkedInAndOut(page: Page, bookingId: string): Promise<void> {
    const checkedIn = await page.request.post(`${apiUrl()}/v1/bookings/${bookingId}/check-in`, {
        headers: writeHeaders(page),
    });
    expect(checkedIn.status(), await checkedIn.text()).toBe(200);
    const completed = await page.request.patch(`${apiUrl()}/v1/bookings/${bookingId}`, {
        headers: writeHeaders(page),
        data: { status: "completed", notify: false },
    });
    expect(completed.status(), await completed.text()).toBe(200);
}

/** The business sends the client an agreement and the client signs it from their link. */
export async function signedAgreement(
    page: Page,
    request: APIRequestContext,
    client: CaseClient,
): Promise<string> {
    const contract = await page.request.post(`${apiUrl()}/v1/contracts`, {
        headers: writeHeaders(page),
        data: { name: "Grooming terms", body: "We groom with care.\nPickup by 6 pm." },
    });
    expect(contract.status(), await contract.text()).toBe(201);
    const { id: contractId } = (await contract.json()) as { id: string };
    const sent = await page.request.post(`${apiUrl()}/v1/contracts/send`, {
        headers: writeHeaders(page),
        data: { contract_id: contractId, client_id: client.id },
    });
    expect(sent.status(), await sent.text()).toBe(201);
    const signature = (await sent.json()) as { id: string; token: string };
    const signed = await request.post(`${apiUrl()}/contract/${signature.token}/sign`, {
        data: { version: 1, typed_name: client.name, strokes: null, agreed: true },
    });
    expect(signed.status(), await signed.text()).toBe(200);
    return signature.id;
}

/** Makes a case invoice `days` late, its automatic overdue notice sent that day. */
export async function makeOverdue(invoiceId: string, days: number): Promise<void> {
    await backendAction("invoice-overdue", invoiceId, String(days));
}

/** Pays a case invoice by card, then the bank disputes it, as the lane's absent Stripe would. */
export async function disputedPayment(invoiceId: string): Promise<string> {
    const paid = JSON.parse(await backendAction("billing", "dispute-card-paid", invoiceId)) as {
        payment: string;
    };
    const escalated = JSON.parse(await backendAction("billing", "dispute-escalate", invoiceId)) as {
        dispute_status: string | null;
    };
    expect(escalated.dispute_status).toBe("needs_response");
    return paid.payment;
}

/** Audited reminders on an invoice, which a follow-up's approval sends. */
export async function reminders(invoiceId: string): Promise<number> {
    const rows = await select<{ id: string }>`
        SELECT id FROM audits WHERE entity_id = ${invoiceId} AND action = 'invoice.remind'`;
    return rows.length;
}

/** Opens a client's conversation in Inbox. */
export async function openThread(page: Page, client: CaseClient): Promise<void> {
    await navigate(page, "/inbox");
    await page.getByRole("searchbox").fill(client.name);
    await page
        .getByRole("navigation", { name: strings.messaging.title, exact: true })
        .getByRole("button")
        .filter({ has: page.getByText(client.name, { exact: true }) })
        .click({ timeout: 60_000 });
    await expect(page.getByRole("heading", { name: client.name, exact: true })).toBeVisible();
}
