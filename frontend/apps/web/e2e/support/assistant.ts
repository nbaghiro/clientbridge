import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { strings } from "@clientbridge/app-core/public";
import { demoPerson } from "@clientbridge/config/e2e/demo";
import { runSetting, runUrl } from "@clientbridge/config/e2e/run";
import {
    expect,
    type APIRequestContext,
    type Browser,
    type Locator,
    type Page,
} from "@playwright/test";
import { newAccount } from "./auth";
import { textingNumber } from "./business";
import { select } from "./db";
import { acceptInvite } from "./hours";
import { ownBusiness, type OwnedBusiness } from "./plans";

const a = strings.assistant;

/** Runs a product-code action from backend/e2e/actions.py and returns what it printed. */
export async function backendAction(...args: string[]): Promise<string> {
    const { stdout } = await promisify(execFile)(
        "uv",
        ["run", "python", "-m", "e2e.actions", ...args],
        {
            cwd: fileURLToPath(new URL("../../../../../backend", import.meta.url)),
            timeout: 120_000,
        },
    );
    return stdout;
}

export function apiUrl(): string {
    return runUrl("VITE_API_URL");
}

export function writeHeaders(page: Page): Record<string, string> {
    return { Origin: new URL(page.url()).origin, "Idempotency-Key": randomUUID() };
}

export interface AssistantBusiness extends OwnedBusiness {
    number: string;
    ownerStaffId: string;
    ownerUserId: string;
}

/** Opens the owner's working hours every day from 09:00 to 17:00, so open times exist. */
async function openEveryDay(page: Page, businessId: string, staffId: string, revision: number) {
    const response = await page.request.post(`${apiUrl()}/v1/hours/${staffId}/week`, {
        headers: { Origin: new URL(page.url()).origin },
        data: {
            request: {
                version: 2,
                business_id: businessId,
                device_id: randomUUID(),
                operation_id: randomUUID(),
                created_at: new Date().toISOString(),
            },
            expected_revision: revision,
            days: Array.from({ length: 7 }, (_, weekday) => ({
                weekday,
                available: true,
                start_time: "09:00",
                end_time: "17:00",
            })),
        },
    });
    expect(response.status(), await response.text()).toBe(200);
}

/** A business of the case's own, so the assistant never prepares work for another suite's records. */
export async function assistantBusiness(
    page: Page,
    request: APIRequestContext,
    { on = true }: { on?: boolean } = {},
): Promise<AssistantBusiness> {
    const business = await ownBusiness(page, request, `${demoPerson(randomUUID())} Studio`);
    return assistantFor(page, business, { on });
}

/** Gives a business the owner already opened a texting number, open hours and the assistant. */
export async function assistantFor(
    page: Page,
    business: OwnedBusiness,
    { on = true }: { on?: boolean } = {},
): Promise<AssistantBusiness> {
    await textingNumber(business.id);
    const [row] = await select<{
        sms_number: string;
        staff_id: string;
        user_id: string;
        hours_revision: number;
    }>`
        SELECT b.sms_number, s.id AS staff_id, s.user_id, s.hours_revision
        FROM businesses b JOIN staff s ON s.business_id = b.id AND s.role = 'owner'
        WHERE b.id = ${business.id}`;
    if (row === undefined) throw new Error("the case's business has no owner");
    await openEveryDay(page, business.id, row.staff_id, row.hours_revision);
    if (on) await setAssistant(page, business.id, true);
    return {
        ...business,
        number: row.sms_number,
        ownerStaffId: row.staff_id,
        ownerUserId: row.user_id,
    };
}

/** The owner turns the assistant on or off through the API, then the page loads it fresh. */
async function setAssistant(page: Page, businessId: string, on: boolean): Promise<void> {
    const response = await page.request.patch(`${apiUrl()}/v1/business`, {
        headers: writeHeaders(page),
        data: { assistant_enabled: on },
    });
    expect(response.status(), await response.text()).toBe(200);
    expect(await assistantEnabled(businessId)).toBe(on);
    await page.reload();
    await expect(page).toHaveURL(/\/today$/, { timeout: 60_000 });
    // the business menu's link, found by where it goes so an en-XA page matches too
    await expect(page.locator('aside a[href="/setup/business"]').first()).toBeVisible({
        timeout: 60_000,
    });
}

export async function assistantEnabled(businessId: string): Promise<boolean | undefined> {
    const [row] = await select<{ assistant_enabled: boolean }>`
        SELECT assistant_enabled FROM businesses WHERE id = ${businessId}`;
    return row?.assistant_enabled;
}

export interface Member {
    page: Page;
    staffId: string;
    userId: string;
    name: string;
    close: () => Promise<void>;
}

/** Invites a member with `role` and signs them in on a browser context of their own. */
export async function joinMember(
    owner: Page,
    browser: Browser,
    request: APIRequestContext,
    role: "staff" | "admin",
): Promise<Member> {
    const account = { ...newAccount(`assistant-${role}`), name: demoPerson(randomUUID()) };
    const invited = await owner.request.post(`${apiUrl()}/v1/staff/invites`, {
        headers: writeHeaders(owner),
        data: { email: account.email, role },
    });
    expect(invited.status(), await invited.text()).toBe(201);
    const { invite_token } = (await invited.json()) as { invite_token: string };
    const context = await browser.newContext({ baseURL: new URL(owner.url()).origin });
    const page = await context.newPage();
    const staffId = await acceptInvite(page, request, invite_token, account);
    const [row] = await select<{ user_id: string }>`
        SELECT user_id FROM staff WHERE id = ${staffId}`;
    if (row === undefined) throw new Error("the member has no staff row");
    return {
        page,
        staffId,
        userId: row.user_id,
        name: account.name,
        close: () => context.close(),
    };
}

/** Sets the business's model spend this month, as its calls would have added it up. */
export async function setSpend(business: string, cents: number): Promise<void> {
    await backendAction("spend", business, String(cents));
}

type ModelFault = "amount" | "call" | "answer" | "429" | "500" | "slow";

/** Makes the stand-in model answer the next calls whose request holds `token` with a fault. */
export async function queueModelFault(
    token: string,
    fault: ModelFault,
    options: {
        count?: number;
        tool?: string;
        arguments?: Record<string, unknown>;
        seconds?: number;
    } = {},
): Promise<void> {
    const args = ["model-fault", token, fault, "--count", String(options.count ?? 1)];
    if (options.tool !== undefined) args.push("--tool", options.tool);
    if (options.arguments !== undefined)
        args.push("--arguments", JSON.stringify(options.arguments));
    if (options.seconds !== undefined) args.push("--seconds", String(options.seconds));
    await backendAction(...args);
}

/** A token only this case's requests hold, so a queued fault reaches no other case. */
export function caseToken(): string {
    return `case${randomUUID().replaceAll("-", "").slice(0, 16)}`;
}

/** Runs the business's playbooks now, as the worker's schedule would, for one subject or all. */
export async function runPlaybooks(business: string, subject?: string): Promise<void> {
    await backendAction(
        "playbooks",
        business,
        ...(subject === undefined ? [] : ["--subject", subject]),
    );
}

/** Deletes the business's playbook proposals except those named, once a case has lent it the assistant. */
export async function forgetProposals(business: string, keep: readonly string[]): Promise<void> {
    await backendAction("forget-proposals", business, ...keep.flatMap((id) => ["--keep", id]));
}

export function chatDrawer(page: Page): Locator {
    return page.getByRole("dialog", { name: a.title, exact: true });
}

/** Opens ⌘K, pressing again if the shell was still loading and missed the key. */
export async function openPalette(page: Page): Promise<Locator> {
    const palette = page.getByRole("dialog");
    await expect(async () => {
        await page.keyboard.press("ControlOrMeta+k");
        await expect(palette.getByText(strings.search.jumpTo)).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 60_000 });
    return palette;
}

/** Asks from ⌘K, which opens the chat with the question asked. */
export async function askFromPalette(page: Page, question: string): Promise<Locator> {
    const palette = await openPalette(page);
    await page.keyboard.type(question);
    await palette
        .getByRole("button")
        .filter({ hasText: a.askTitle })
        .first()
        .click({ timeout: 60_000 });
    const chat = chatDrawer(page);
    await expect(chat.getByText(question, { exact: true })).toBeVisible();
    return chat;
}

/** Asks a further question in an open chat. */
export async function askInChat(
    chat: Locator,
    question: string,
    placeholder = a.chat.placeholder,
): Promise<void> {
    await chat.getByPlaceholder(placeholder, { exact: true }).fill(question);
    await chat.getByRole("button", { name: a.chat.send, exact: true }).click();
    await expect(chat.getByText(question, { exact: true })).toBeVisible();
}

/** Waits for the turn in progress to end, Ask showing again in place of Stop. */
export async function turnEnded(chat: Locator): Promise<void> {
    await expect(chat.getByRole("button", { name: a.chat.stop, exact: true })).toHaveCount(0, {
        timeout: 90_000,
    });
}

export interface ConversationRow {
    id: string;
    user_id: string;
    status: string | null;
    turns: { kind: string; text?: string; status?: string; parts?: unknown[] }[];
}

/** The person's conversations in the business, newest first, read straight from the database. */
export async function conversationsOf(
    businessId: string,
    userId: string,
): Promise<ConversationRow[]> {
    return select<ConversationRow>`
        SELECT id, user_id, turns->-1->>'status' AS status, turns FROM conversations
        WHERE business_id = ${businessId} AND user_id = ${userId}
        ORDER BY created_at DESC, id DESC`;
}

export interface MemoryRow {
    id: string;
    parent_type: string;
    parent_id: string;
    body: string;
}

export function memoriesOf(businessId: string): Promise<MemoryRow[]> {
    return select<MemoryRow>`
        SELECT id, parent_type, parent_id, body FROM notes
        WHERE business_id = ${businessId} AND parent_type IN ('business', 'user')
        ORDER BY created_at, id`;
}

/** Writes a business memory through the API, as the owner adds one. */
export async function addMemory(page: Page, businessId: string, body: string): Promise<void> {
    const response = await page.request.post(`${apiUrl()}/v1/notes`, {
        headers: writeHeaders(page),
        data: { parent_type: "business", parent_id: businessId, body },
    });
    expect(response.status(), await response.text()).toBe(201);
}

// stands in for each value of a catalog message that `pattern` matches loosely
export const ANY = "\u0000";

/** A pattern for catalog text built with ANY in place of values the case can't know exactly. */
export function pattern(text: string): RegExp {
    const escaped = text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(escaped.replaceAll(ANY, ".+"));
}

/** Waits until the stand-in model has taken every call the case queued for its token. */
export async function faultsTaken(token: string): Promise<void> {
    const queued = join(runSetting("E2E_MODEL_FAULTS"), token);
    await expect.poll(() => existsSync(queued), { timeout: 90_000 }).toBe(false);
}
