import { clippedText, englishCopy } from "@clientbridge/config/e2e/pseudo";
import { expect, test } from "@playwright/test";

import { randomUUID } from "node:crypto";
import { strings } from "@clientbridge/app-core/public";
import { demoPerson } from "@clientbridge/config/e2e/demo";
import { apiUrl, assistantFor, runPlaybooks, writeHeaders } from "./support/assistant";
import { newAccount } from "./support/auth";
import { signUp } from "./support/business";
import { clientTexts, draftOf, newClient, prepared } from "./support/proposals";
import { clientMessageCopy } from "./support/pseudo";
import { demoId, runEmail, runPort } from "@clientbridge/config/e2e/run";

const AMELIE = demoId("cl_amelie");
const PAGES = [
    "/today",
    "/schedule",
    "/clients",
    `/clients/${AMELIE}/history`,
    "/setup/business",
    "/setup/security",
    "/payments/invoices",
];

test("key pages read every text from the en-XA catalog", async ({ page }) => {
    await page.goto("/");
    await expect(page.locator("html")).toHaveAttribute("lang", "en-XA");
    await page.fill('input[type="email"]', runEmail("hannah@birchbark.example"));
    await page.fill('input[type="password"]', "demo1234");
    await page.locator('button[type="submit"]').first().click();
    await expect(page).toHaveURL(/\/today$/, { timeout: 60_000 });
    // The replica needs a moment to sync before the pages have rows.
    await page.waitForTimeout(6000);
    const historyMessageCopy = await clientMessageCopy(AMELIE);
    const found: Record<string, string[]> = {};
    const record = async (where: string): Promise<void> => {
        const data =
            where === `/clients/${AMELIE}/history` ? historyMessageCopy : new Set<string>();
        const english = await englishCopy(page, "body", data);
        const clipped = (await clippedText(page)).map((t) => `clipped: ${t}`);
        if (english.length + clipped.length > 0) found[where] = [...english, ...clipped];
    };
    for (const path of PAGES) {
        await page.evaluate((to) => {
            history.pushState({}, "", to);
            dispatchEvent(new PopStateEvent("popstate"));
        }, path);
        await expect(page.locator("main h1").first()).toBeVisible();
        await page.waitForTimeout(500);
        await record(path);
    }
    // The last page is the invoice list; its first row opens an invoice.
    await page.locator("main button.block").first().click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await record("/payments/invoices, an invoice");
    expect(found).toEqual({});
});

test("the assistant's review drawer, chat with a change card and settings read every text from the en-XA catalog", async ({
    page,
    browser,
    request,
}) => {
    test.setTimeout(360_000);
    // the API takes credentials only from the en-XA build here, so the English build just signs up
    const english = await browser.newContext({
        baseURL: `http://localhost:${String(runPort("WEB_E2E_PORT"))}`,
    });
    const signup = await english.newPage();
    const account = { ...newAccount("team-owner"), name: demoPerson(randomUUID()) };
    await signUp(signup, request, account);
    await expect(
        signup.getByRole("heading", { name: strings.auth.verifyDone, exact: true }),
    ).toBeVisible({ timeout: 30_000 });
    await english.close();

    await page.goto("/");
    await expect(page.locator("html")).toHaveAttribute("lang", "en-XA");
    await page.fill('input[type="email"]', account.email);
    await page.fill('input[type="password"]', account.password);
    await page.locator('button[type="submit"]').first().click();
    await expect(page.locator('input[type="password"]')).toHaveCount(0, { timeout: 60_000 });
    const name = `${demoPerson(randomUUID())} Studio`;
    const opened = await page.request.post(`${apiUrl()}/v1/onboarding`, {
        headers: writeHeaders(page),
        data: { name, slug: slugOf(name), province: "BC", subject: null, timezone: null },
    });
    expect(opened.status(), await opened.text()).toBe(201);
    const created = (await opened.json()) as { id: string; slug: string; timezone: string };
    const business = await assistantFor(page, {
        account,
        id: created.id,
        slug: created.slug,
        name,
        timezone: created.timezone,
    });
    const client = await newClient(page);
    const thread = await clientTexts(request, business, client, "Is Saturday still free?");
    const proposal = await prepared(business.id, thread);
    await runPlaybooks(business.id);
    const question = "Remember that we close early on Fridays";
    const data = new Set([
        business.name,
        client.name,
        draftOf(proposal),
        "Is Saturday still free?",
        question,
        "We close early on Fridays.",
    ]);
    const found: Record<string, string[]> = {};
    const record = async (where: string, scope: string): Promise<void> => {
        const copy = await englishCopy(page, scope, data);
        const clipped = (await clippedText(page, scope)).map((t) => `clipped: ${t}`);
        if (copy.length + clipped.length > 0) found[where] = [...copy, ...clipped];
    };
    const go = (to: string) =>
        page.evaluate((path) => {
            history.pushState({}, "", path);
            dispatchEvent(new PopStateEvent("popstate"));
        }, to);

    await page.goto("/");
    await expect(page).toHaveURL(/\/today$/, { timeout: 60_000 });
    await page
        .locator("main section button")
        .filter({ hasText: client.name })
        .first()
        .click({ timeout: 60_000 });
    await expect(page.getByRole("dialog")).toBeVisible();
    await record("review drawer", '[role="dialog"]');
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);

    await page.keyboard.press("ControlOrMeta+k");
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.keyboard.type(question);
    await page
        .getByRole("dialog")
        .getByRole("button")
        .filter({ hasText: question })
        .first()
        .click();
    const chat = page.getByRole("dialog");
    await expect(chat.getByRole("region")).toBeVisible({ timeout: 90_000 });
    await record("chat with a change card", '[role="dialog"]');
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);

    await go("/setup/business");
    await expect(page.locator("#assistant")).toBeVisible({ timeout: 60_000 });
    await page.locator("#assistant").scrollIntoViewIfNeeded();
    await record("assistant settings", "#assistant");
    expect(found).toEqual({});
});

function slugOf(name: string): string {
    return name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "");
}
