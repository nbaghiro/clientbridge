import { randomUUID } from "node:crypto";
import { strings } from "@clientbridge/app-core/public";
import { runEmail } from "@clientbridge/config/e2e/run";
import { expect, type Page } from "@playwright/test";
import { patchBusiness } from "../../../../web/e2e/support/business";
import { apiBase, headers } from "../../../../web/e2e/support/messaging";
import { ownBusiness } from "../../../../web/e2e/support/plans";
import { navigate } from "../../../../web/e2e/support/session";
import { stripeHarness } from "./disputes";

const p = strings.plans;
const DAY = 86_400;

export interface PlanEvidence {
    business: {
        plan: string | null;
        plan_status: string;
        stripe_account_id: string | null;
        stripe_subscription_id: string | null;
    };
    subscriptions: {
        id: string;
        status: string;
        cancel_at: number | null;
        card: string | null;
        items: { key: string; interval: string; quantity: number }[];
    }[];
    invoices: {
        id: string;
        status: string;
        billing_reason: string;
        subtotal: number;
        total: number;
        amount_paid: number;
        tax: number;
        attempt_count: number;
        subscription: string;
    }[];
}

export function planEvidence(businessId: string): Promise<PlanEvidence> {
    return stripeHarness<PlanEvidence>(["plans", "evidence", businessId]);
}

export async function advancePlanClock(businessId: string, days: number): Promise<void> {
    const moved = await stripeHarness<{ frozen_time: number }>(
        ["plans", "advance", businessId, "--seconds", String(days * DAY)],
        600_000,
    );
    expect(moved.frozen_time).toBeGreaterThan(0);
}

/** How many times Stripe changed each plan subscription's items, read from its update events. */
export async function planItemChanges(businessId: string): Promise<Record<string, number>> {
    return (
        await stripeHarness<{ changes: Record<string, number> }>(["plans", "changes", businessId])
    ).changes;
}

export function declinePlanCard(businessId: string): Promise<{ subscription: string }> {
    return stripeHarness<{ subscription: string }>(["plans", "decline", businessId]);
}

/** A new owner's business on its trial, with the address plans are taxed by and no Stripe account. */
export async function addressedBusiness(page: Page, name: string) {
    const business = await ownBusiness(page, page.request, name);
    const address = await patchBusiness(page, {
        street_number: "1450",
        street_name: "Fort Street",
        city: "Victoria",
        province: "BC",
        postal_code: "V8S 1Z1",
        legal_phone: "(250) 555-0142",
    });
    expect(address.status(), await address.text()).toBe(200);
    return business;
}

/** The same, with its plan billed by an account on a test clock. */
export async function trialBusiness(page: Page, name: string) {
    const business = await addressedBusiness(page, name);
    const fixture = await stripeHarness<{ business: string; clock: string; account: string }>([
        "plans",
        "register",
        business.id,
    ]);
    expect(fixture).toMatchObject({
        business: business.id,
        clock: expect.stringMatching(/^clock_/),
    });
    return { ...business, clock: fixture.clock, account: fixture.account };
}

/** Hands the run the account the app made itself, so its cleanup closes it. */
export async function adoptPlanAccount(businessId: string): Promise<string> {
    const fixture = await stripeHarness<{ business: string; account: string }>([
        "plans",
        "adopt",
        businessId,
    ]);
    expect(fixture).toMatchObject({
        business: businessId,
        account: expect.stringMatching(/^acct_/),
    });
    return fixture.account;
}

/** Chooses Premium on the plan page, which opens Stripe's hosted Checkout. */
export async function openPremiumCheckout(page: Page, interval: "month" | "year"): Promise<void> {
    await navigate(page, "/setup/security");
    await page
        .getByRole("group", { name: p.interval, exact: true })
        .getByRole("button", { name: interval === "month" ? p.monthly : p.yearly, exact: true })
        .click({ timeout: 60_000 });
    await page.getByRole("button", { name: p.choose(p.premium), exact: true }).click();
    await page.waitForURL(/^https:\/\/checkout\.stripe\.com\//, { timeout: 60_000 });
}

/** Pays the open Checkout with a test card and returns to the plan page. */
export async function payCheckout(page: Page): Promise<void> {
    const number = page.getByRole("textbox", { name: "Card number" });
    const choice = page.getByRole("button", { name: "Pay with card" });
    // Checkout shows the card form at once or behind its Card choice, depending on the session
    await expect(async () => {
        if (await choice.count()) await choice.dispatchEvent("click");
        await expect(number).toBeVisible({ timeout: 2000 });
    }).toPass({ timeout: 60_000 });
    // Checkout guesses the card's country from where the browser is
    const country = page.getByRole("combobox", { name: /Country/ });
    if (await country.isVisible()) await country.selectOption({ label: "Canada" });
    const link = page.getByRole("checkbox", { name: /Save my information/ });
    if ((await link.isVisible()) && (await link.isChecked())) await link.uncheck();
    const email = page.getByRole("textbox", { name: "Email" });
    if ((await email.isVisible()) && (await email.inputValue()) === "")
        await email.fill(runEmail(`plan-${randomUUID().slice(0, 8)}@example.ca`));
    await number.fill("4242424242424242");
    await page.getByRole("textbox", { name: "Expiration" }).fill("12 / 34");
    await page.getByRole("textbox", { name: "CVC" }).fill("123");
    await page.getByRole("textbox", { name: "Cardholder name" }).fill("Plan Owner");
    const postal = page.getByRole("textbox", { name: /Postal code|ZIP/ });
    if (await postal.isVisible()) {
        await postal.fill("V8S 1Z1");
        await expect(postal).toHaveValue("V8S 1Z1");
    }
    await page.getByTestId("hosted-payment-submit-button").click();
    await page.waitForURL(
        (url) => url.pathname === "/setup/security" && url.searchParams.get("checkout") === "done",
        { timeout: 120_000 },
    );
}

/** Chooses Premium and pays for it. */
export async function buyPremium(page: Page, interval: "month" | "year"): Promise<void> {
    await openPremiumCheckout(page, interval);
    await payCheckout(page);
}

export async function openPortal(page: Page): Promise<void> {
    await navigate(page, "/setup/security#plan");
    await page.getByRole("button", { name: p.manage, exact: true }).click({ timeout: 60_000 });
    await page.waitForURL(/^https:\/\/billing\.stripe\.com\//, { timeout: 60_000 });
}

export async function leavePortal(page: Page): Promise<void> {
    await page.getByRole("link", { name: /^Return to / }).click({ timeout: 60_000 });
    await page.waitForURL((url) => url.pathname === "/setup/security" && url.hash === "#plan", {
        timeout: 60_000,
    });
}

/** Adds a Mastercard in the open Billing Portal's wallet as the default card, which the plan charges. */
export async function addPortalCard(page: Page): Promise<void> {
    await page.getByRole("link", { name: "Wallet", exact: true }).click({ timeout: 60_000 });
    await page
        .getByRole("link", { name: "Add payment method", exact: true })
        .or(page.getByRole("button", { name: "Add payment method", exact: true }))
        .click({ timeout: 60_000 });
    const card = page.locator('iframe[title="Secure payment input frame"]').first().contentFrame();
    await card
        .getByRole("textbox", { name: /Card number/ })
        .fill("5555555555554444", { timeout: 60_000 });
    await card.getByRole("textbox", { name: /Expiration/ }).fill("12 / 34");
    await card.getByRole("textbox", { name: /Security code|CVC/ }).fill("123");
    await card.locator("#payment-countryInput").selectOption("CA");
    const postal = card.getByRole("textbox", { name: /Postal|ZIP/ });
    if (await postal.isVisible()) await postal.fill("V8S 1Z1");
    await page.getByRole("checkbox", { name: "Use as default payment method" }).check();
    // Link's offer can open under the pointer and take the first press
    await expect(async () => {
        await page
            .getByRole("button", { name: "Add payment method", exact: true })
            .click({ timeout: 5000 });
        await expect(page.getByText(/Mastercard/).first()).toBeVisible({ timeout: 20_000 });
    }).toPass({ timeout: 90_000 });
}

/** Cancels the plan in the open Billing Portal, for the end of its period. */
export async function cancelInPortal(page: Page): Promise<void> {
    await page.getByRole("link", { name: "Overview", exact: true }).click({ timeout: 60_000 });
    await page.getByTestId(/^overview-active-plan-sub_/).click({ timeout: 60_000 });
    await page
        .getByRole("button", { name: "Cancel plan", exact: true })
        .or(page.getByRole("link", { name: "Cancel plan", exact: true }))
        .click({ timeout: 60_000 });
    // the review page confirms with a second button of the same name
    await expect(
        page.getByRole("heading", { name: "Review your changes", exact: true }),
    ).toBeVisible({ timeout: 60_000 });
    await page.getByRole("button", { name: "Cancel plan", exact: true }).click({ timeout: 60_000 });
    await expect(page.getByText("Plan cancelled", { exact: true })).toBeVisible({
        timeout: 60_000,
    });
}

export function invite(page: Page, email: string) {
    return page.request.post(`${apiBase()}/v1/staff/invites`, {
        data: { email, role: "staff" },
        headers: headers(page),
    });
}

export function revokeInvite(page: Page, id: string) {
    return page.request.post(`${apiBase()}/v1/staff/invites/${id}/revoke`, {
        headers: headers(page),
    });
}
