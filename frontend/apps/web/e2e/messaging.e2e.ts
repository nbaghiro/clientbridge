import {
    strings,
    addDays,
    combineDayAndTime,
    formatDate,
    formatPhone,
} from "@clientbridge/app-core/public";
import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";
import {
    careMessage,
    composeMessage,
    expectText,
    expectMessageCommitted,
    expectConversation,
    expectMessageReplica,
    messageEvidence,
    messageFixture,
    renumber,
    BIRCHBARK_SMS,
    CEDAR_SMS,
    apiBase,
    broadcastEvidence,
    cancelScheduledBroadcast,
    clientOutreach,
    createContact,
    deliveredTexts,
    deliveryRows,
    failNextText,
    headers,
    postInboundSms,
    scheduleBroadcast,
    webhookRows,
    type Contact,
} from "./support/messaging";
import { signIn, navigate } from "./support/session";
import { csvRows } from "./support/reports";
import { assignNumber, operatorConsole, runPhone } from "./support/admin";
import { newBusiness, patchBusiness, textingNumber } from "./support/business";
import { clientCommand, editClient, openClient } from "./support/clients";
import { fictionalPhone, freshPhone, textsTo } from "./support/auth";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { demoId, runEmail } from "@clientbridge/config/e2e/run";
import { demoPerson } from "@clientbridge/config/e2e/demo";

const s = strings.messaging;
for (const retry of [false, true]) {
    test(
        retry
            ? "MSG-E2E-02 retry after committed text response loss sends once"
            : "MSG-E2E-01 blank input is rejected and a composed text persists across replicas",
        async ({ page, browser }, testInfo) => {
            await signIn(page);
            const client = await messageFixture(page);
            const dialog = await composeMessage(page, client);
            const input = dialog.getByRole("textbox", { name: s.newMessageTitle, exact: true });
            const submit = dialog.getByRole("button", { name: s.sendMessage, exact: true });
            if (!retry) {
                await input.fill("   ");
                await submit.click();
                await expect(dialog.getByText(s.writeMessage, { exact: true })).toBeVisible();
                expect(await messageEvidence(client.id)).toEqual({
                    threads: [],
                    messages: [],
                    deliveries: [],
                    audits: [],
                });
                expect(await textsTo(page.request, client.phone)).toEqual([]);
            }
            await input.fill(careMessage);
            const keys: (string | undefined)[] = [];
            const bodies: (string | null)[] = [];
            if (retry) {
                await page.route("**/v1/messages", async (route) => {
                    keys.push(route.request().headers()["idempotency-key"]);
                    bodies.push(route.request().postData());
                    const actual = await route.fetch();
                    expect(actual.status(), await actual.text()).toBe(200);
                    if (keys.length === 1) await route.abort("connectionreset");
                    else await route.fulfill({ response: actual });
                });
            }
            await submit.click();
            if (retry) {
                await expect(dialog.getByText(s.sendError, { exact: true })).toBeVisible();
                const committed = await expectMessageCommitted(client);
                const textId = await expectText(page.request, client.phone);
                await submit.click();
                await expect(dialog).toBeHidden();
                expect(keys).toHaveLength(2);
                expect(keys[0]).toBeTruthy();
                expect(keys[1]).toBe(keys[0]);
                expect(bodies[1]).toBe(bodies[0]);
                expect(await messageEvidence(client.id)).toEqual(committed);
                expect(await expectText(page.request, client.phone)).toBe(textId);
            } else await expect(dialog).toBeHidden();
            const evidence = await expectMessageCommitted(client);
            await expectText(page.request, client.phone);
            const observer = await browser.newContext({
                baseURL: new URL(page.url()).origin,
                viewport: { width: 1440, height: 900 },
            });
            try {
                const other = await observer.newPage();
                await signIn(other);
                await expectMessageReplica(other, client);
                await other.reload();
                await expectMessageReplica(other, client);
                await page.reload();
                await expectMessageReplica(page, client);
                expect(await messageEvidence(client.id)).toEqual(evidence);
                await expectText(page.request, client.phone);
                await testInfo.attach("committed-message", {
                    body: JSON.stringify(evidence),
                    contentType: "application/json",
                });
            } finally {
                await observer.close();
            }
        },
    );
}

test("MSG-E2E-03 a message the provider refused keeps its draft and a retry sends it once", async ({
    page,
}) => {
    await signIn(page);
    const client = await messageFixture(page);
    // a number set aside for fiction, which the dev text transport refuses like a carrier
    const refused = fictionalPhone();
    await renumber(page, client, refused);
    const dialog = await composeMessage(page, client);
    const input = dialog.getByRole("textbox", { name: s.newMessageTitle, exact: true });
    const submit = dialog.getByRole("button", { name: s.sendMessage, exact: true });
    const sends: { key: string | undefined; status: number; body: { status: string } }[] = [];
    page.on("response", async (response) => {
        if (new URL(response.url()).pathname !== "/v1/messages") return;
        sends.push({
            key: response.request().headers()["idempotency-key"],
            status: response.status(),
            body: (await response.json()) as { status: string },
        });
    });
    await input.fill(careMessage);
    await submit.click();
    await expect(dialog.getByText(s.notDelivered, { exact: true })).toBeVisible();
    await expect(input).toHaveValue(careMessage);
    await expect.poll(() => sends.length).toBe(1);
    expect(sends[0]?.status).toBe(200);
    expect(sends[0]?.body.status).toBe("failed");
    const failed = await messageEvidence(client.id);
    expect(failed.messages.map((m) => [m.body, m.status])).toEqual([[careMessage, "failed"]]);
    expect(failed.audits.map((a) => a.action)).toEqual(["message.send"]);
    expect(await textsTo(page.request, refused)).toEqual([]);

    await renumber(page, client, client.phone);
    await submit.click();
    await expect(dialog).toBeHidden();
    await expect.poll(() => sends.length).toBe(2);
    expect(sends[1]?.body.status).toBe("sent");
    expect(sends[1]?.key).toBeTruthy();
    expect(sends[1]?.key).not.toBe(sends[0]?.key);
    const evidence = await messageEvidence(client.id);
    expect(evidence.messages.map((m) => [m.body, m.status])).toEqual([
        [careMessage, "failed"],
        [careMessage, "sent"],
    ]);
    expect(evidence.threads).toHaveLength(1);
    await expectText(page.request, client.phone);
    await expectConversation(page, client, [s.thread.status.failed, s.thread.status.sent]);
    await page.reload();
    await expectConversation(page, client, [s.thread.status.failed, s.thread.status.sent]);
    expect(await messageEvidence(client.id)).toEqual(evidence);
});

const ZONE = "America/Vancouver";
const cedar = { email: runEmail("owner@cedarcoast.example"), password: "demo1234" };
const diego = { email: runEmail("diego@birchbark.example"), password: "demo1234" };

async function signedInContext(browser: Browser, origin: string, as?: typeof cedar) {
    const context = await browser.newContext({
        baseURL: origin,
        viewport: { width: 1440, height: 900 },
    });
    const page = await context.newPage();
    await signIn(page, as);
    return { context, page };
}

async function openConversation(page: Page, contact: Contact, filter: "all" | "unread") {
    await navigate(page, "/today");
    await navigate(page, "/inbox");
    await page
        .getByRole("group", { name: s.filterLabel, exact: true })
        .getByRole("button", { name: s.filters[filter], exact: true })
        .click();
    await page.getByRole("searchbox").fill(contact.name);
    return conversationRow(page, contact);
}

test("MSG-E2E-10 a text sent from the composer and its signed reply share one thread, read on every device", async ({
    page,
    browser,
}) => {
    await signIn(page);
    const contact = await createContact(page);
    expect(await clientOutreach(contact.id)).toEqual({ threads: [], messages: [], consents: [] });
    const outgoing = `Hi ${contact.name.split(" ")[0] ?? ""}, Maple is ready for pickup at 3.`;
    await navigate(page, "/inbox");
    await page.getByRole("button", { name: s.newShort, exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("combobox", { name: s.clientLabel, exact: true }).fill(contact.name);
    await page.locator(`[role="option"][data-value="${contact.id}"]`).click({ timeout: 60_000 });
    await dialog.getByRole("textbox", { name: s.newMessageTitle, exact: true }).fill(outgoing);
    const sent = page.waitForResponse(
        (r) => new URL(r.url()).pathname === "/v1/messages" && r.request().method() === "POST",
    );
    await dialog.getByRole("button", { name: s.sendMessage, exact: true }).click();
    const response = await sent;
    expect(response.status(), await response.text()).toBe(200);
    expect(await response.json()).toMatchObject({ status: "sent" });
    await expect(dialog).toBeHidden();
    const afterSend = await clientOutreach(contact.id);
    expect(afterSend.threads).toEqual([
        {
            id: expect.any(String),
            business_id: demoId("bz_birchbark"),
            client_id: contact.id,
            status: "open",
        },
    ]);
    const thread = afterSend.threads[0]?.id;
    expect(afterSend.messages).toEqual([
        {
            id: expect.any(String),
            business_id: demoId("bz_birchbark"),
            client_id: contact.id,
            direction: "out",
            body: outgoing,
            status: "sent",
            provider_ref: null,
            sent_by: demoId("us_dev"),
            broadcast_id: null,
        },
    ]);

    const reply = "Thanks! I'll be there at 3.";
    const inbound = await postInboundSms(page.request, {
        from: contact.phone,
        to: BIRCHBARK_SMS,
        body: reply,
    });
    expect(inbound.response.status()).toBe(200);
    const replied = await clientOutreach(contact.id);
    expect(replied.threads.map((t) => t.id)).toEqual([thread]);
    expect(replied.messages.slice(1)).toEqual([
        {
            id: expect.any(String),
            business_id: demoId("bz_birchbark"),
            client_id: contact.id,
            direction: "in",
            body: reply,
            status: "delivered",
            provider_ref: inbound.sid,
            sent_by: null,
            broadcast_id: null,
        },
    ]);
    expect(replied.consents).toEqual([]);
    expect(await webhookRows(`twilio_${inbound.sid ?? ""}`)).toEqual([
        {
            id: `twilio_${inbound.sid ?? ""}`,
            provider: "twilio",
            event: "sms.inbound",
            status: "processed",
            payload: {
                from: contact.phone,
                to: BIRCHBARK_SMS,
                matched: true,
                business_id: demoId("bz_birchbark"),
                opt_out: false,
            },
        },
    ]);

    const second = await signedInContext(browser, new URL(page.url()).origin);
    const cedarOwner = await signedInContext(browser, new URL(page.url()).origin, cedar);
    try {
        const unreadHere = await openConversation(page, contact, "unread");
        await expect(unreadHere).toHaveCount(1, { timeout: 60_000 });
        await expect(unreadHere.getByText("1", { exact: true })).toBeVisible();
        const unreadThere = await openConversation(second.page, contact, "unread");
        await expect(unreadThere).toHaveCount(1, { timeout: 60_000 });
        const reading = second.page.waitForResponse(
            (r) =>
                new URL(r.url()).pathname === `/v1/threads/${thread ?? ""}/read` &&
                r.request().method() === "POST",
        );
        await unreadThere.click();
        expect((await reading).status()).toBe(200);
        const log = second.page.locator('[aria-live="polite"]');
        await expect(log.getByText(outgoing, { exact: true })).toHaveCount(1);
        await expect(log.getByText(reply, { exact: true })).toHaveCount(1);
        const read = await clientOutreach(contact.id);
        expect(read.messages.map((m) => [m.direction, m.status])).toEqual([
            ["out", "sent"],
            ["in", "read"],
        ]);
        for (const device of [page, second.page]) {
            await device.reload();
            await expect(await openConversation(device, contact, "unread")).toHaveCount(0, {
                timeout: 60_000,
            });
            await expect(device.getByText(s.noThreadsFiltered, { exact: true })).toBeVisible();
            const row = await openConversation(device, contact, "all");
            await row.click({ timeout: 60_000 });
            const conversation = device.locator('[aria-live="polite"]');
            await expect(conversation.getByText(outgoing, { exact: true })).toHaveCount(1);
            await expect(conversation.getByText(reply, { exact: true })).toHaveCount(1);
        }
        await expect(await openConversation(cedarOwner.page, contact, "all")).toHaveCount(0);
        const foreign = await cedarOwner.page.request.get(
            `${apiBase()}/v1/threads/${thread ?? ""}/messages`,
            { params: { before: new Date().toISOString() } },
        );
        expect(foreign.status()).toBe(404);
        expect(await clientOutreach(contact.id)).toEqual(read);
    } finally {
        await second.context.close();
        await cedarOwner.context.close();
    }
});

test("MSG-E2E-11 inbound texts route only to the number's business and unsigned or repeated ones change nothing", async ({
    page,
    browser,
}) => {
    await signIn(page);
    const shared = freshPhone();
    const ours = await createContact(page, { phone: shared });
    const cedarOwner = await signedInContext(browser, new URL(page.url()).origin, cedar);
    try {
        const theirs = await createContact(cedarOwner.page, { phone: shared });
        const twin = freshPhone();
        const first = await createContact(page, { phone: twin });
        const second = await page.request.post(`${apiBase()}/v1/clients`, {
            data: { name: demoPerson(randomUUID()), phone: twin },
            headers: headers(page),
        });
        expect(second.status(), await second.text()).toBe(409);
        expect(await second.json()).toMatchObject({
            error: "phone_taken",
            detail: { client_id: first.id },
        });
        const ids = [ours.id, theirs.id, first.id];
        const empty = await clientOutreach(...ids);
        expect(empty).toEqual({ threads: [], messages: [], consents: [] });

        const refused: string[] = [];
        for (const signing of ["wrong", "missing"] as const) {
            const attempt = await postInboundSms(
                page.request,
                { from: shared, to: BIRCHBARK_SMS, body: "STOP" },
                signing,
            );
            expect(attempt.response.status()).toBe(401);
            refused.push(`twilio_${attempt.sid ?? ""}`);
        }
        const unsent = await postInboundSms(page.request, {
            from: shared,
            to: BIRCHBARK_SMS,
            body: "STOP",
            sid: null,
        });
        expect(unsent.response.status()).toBe(400);
        expect(await webhookRows(...refused)).toEqual([]);
        expect(await clientOutreach(...ids)).toEqual(empty);

        const unknown = await postInboundSms(page.request, {
            from: shared,
            to: "+12365550191",
            body: "Is anyone there?",
        });
        expect(unknown.response.status()).toBe(200);
        const stop = await postInboundSms(page.request, {
            from: twin,
            to: BIRCHBARK_SMS,
            body: "STOP",
        });
        expect(stop.response.status()).toBe(200);
        const stopped = await clientOutreach(first.id);
        expect(stopped.threads.map((t) => t.client_id)).toEqual([first.id]);
        expect(stopped.messages.map((m) => [m.client_id, m.direction, m.body])).toEqual([
            [first.id, "in", "STOP"],
        ]);
        expect(stopped.consents.map((c) => [c.client_id, c.source, c.status])).toEqual([
            [first.id, "reply", "withdrawn"],
        ]);
        expect(await clientOutreach(ours.id, theirs.id)).toEqual(empty);
        const inbound = (sid: string | null, to: string, optOut: boolean, from: string) => ({
            id: `twilio_${sid ?? ""}`,
            provider: "twilio",
            event: "sms.inbound",
            status: "processed",
            payload: { from, to, matched: false, business_id: null, opt_out: optOut },
        });
        const matched = inbound(stop.sid, BIRCHBARK_SMS, true, twin);
        expect(
            await webhookRows(`twilio_${unknown.sid ?? ""}`, `twilio_${stop.sid ?? ""}`),
        ).toEqual(
            [
                inbound(unknown.sid, "+12365550191", false, shared),
                {
                    ...matched,
                    payload: {
                        ...matched.payload,
                        matched: true,
                        business_id: demoId("bz_birchbark"),
                    },
                },
            ].sort((a, b) => a.id.localeCompare(b.id)),
        );

        const sid = `SM${randomUUID().replaceAll("-", "")}`;
        const toUs = { from: shared, to: BIRCHBARK_SMS, body: "Running five minutes late", sid };
        expect((await postInboundSms(page.request, toUs)).response.status()).toBe(200);
        const routed = await clientOutreach(ours.id, theirs.id);
        expect(routed.threads.map((t) => [t.business_id, t.client_id])).toEqual([
            [demoId("bz_birchbark"), ours.id],
        ]);
        expect(
            routed.messages.map((m) => [m.business_id, m.client_id, m.direction, m.body]),
        ).toEqual([[demoId("bz_birchbark"), ours.id, "in", toUs.body]]);
        const replay = await postInboundSms(page.request, { ...toUs, body: "STOP" });
        expect(replay.response.status()).toBe(200);
        expect(await clientOutreach(ours.id, theirs.id)).toEqual(routed);

        const toThem = await postInboundSms(page.request, {
            from: shared,
            to: CEDAR_SMS,
            body: "Can Biscuit's walk move to noon?",
        });
        expect(toThem.response.status()).toBe(200);
        const both = await clientOutreach(ours.id, theirs.id);
        expect(both.threads.map((t) => [t.business_id, t.client_id]).sort()).toEqual(
            [
                [demoId("bz_birchbark"), ours.id],
                [demoId("bz_demo_second"), theirs.id],
            ].sort(),
        );
        expect(both.messages.filter((m) => m.client_id === theirs.id).map((m) => m.body)).toEqual([
            "Can Biscuit's walk move to noon?",
        ]);
        expect(both.consents).toEqual([]);

        const row = await openConversation(page, ours, "all");
        await row.click({ timeout: 60_000 });
        const log = page.locator('[aria-live="polite"]');
        await expect(log.getByText(toUs.body, { exact: true })).toHaveCount(1);
        await expect(
            log.getByText("Can Biscuit's walk move to noon?", { exact: true }),
        ).toHaveCount(0);
        await expect(page.getByText(s.textsOffShort, { exact: true })).toHaveCount(0);
        const theirRow = await openConversation(cedarOwner.page, theirs, "all");
        await theirRow.click({ timeout: 60_000 });
        const theirLog = cedarOwner.page.locator('[aria-live="polite"]');
        await expect(
            theirLog.getByText("Can Biscuit's walk move to noon?", { exact: true }),
        ).toHaveCount(1);
        await expect(theirLog.getByText(toUs.body, { exact: true })).toHaveCount(0);
        await expect(await openConversation(page, first, "all")).toHaveCount(1);
        const checkIn = () =>
            page.request.post(`${apiBase()}/v1/messages`, {
                data: { client_id: first.id, body: "Checking in" },
                headers: headers(page),
            });
        expect((await checkIn()).status()).toBe(409);
        const restart = await postInboundSms(page.request, {
            from: twin,
            to: BIRCHBARK_SMS,
            body: "START",
        });
        expect(restart.response.status()).toBe(200);
        const send = await checkIn();
        expect(send.status(), await send.text()).toBe(200);
    } finally {
        await cedarOwner.context.close();
    }
});

test("MSG-E2E-13 staff message and read like everyone, while broadcasts, cancels, exports and foreign records stay closed", async ({
    page,
    browser,
}) => {
    await signIn(page);
    const origin = new URL(page.url()).origin;
    const contact = await createContact(page);
    const noon = combineDayAndTime(addDays(new Date(), 1, ZONE), "12:00", ZONE);
    const scheduled = await page.request.post(`${apiBase()}/v1/broadcasts`, {
        data: {
            name: "Holiday hours",
            body: "We're closed on the holiday Monday.",
            audience: { tags: [`audience-${randomUUID()}`] },
            scheduled_at: noon.toISOString(),
        },
        headers: headers(page),
    });
    expect(scheduled.status(), await scheduled.text()).toBe(200);
    const broadcast = (await scheduled.json()) as { id: string; status: string };
    expect(broadcast.status).toBe("scheduled");
    const staff = await signedInContext(browser, origin, diego);
    const admin = await signedInContext(browser, origin, {
        email: runEmail("admin@birchbark.example"),
        password: "demo1234",
    });
    const cedarOwner = await signedInContext(browser, origin, cedar);
    try {
        const foreign = await createContact(cedarOwner.page);
        const foreignSend = await cedarOwner.page.request.post(`${apiBase()}/v1/messages`, {
            data: { client_id: foreign.id, body: "See you Thursday." },
            headers: headers(cedarOwner.page),
        });
        expect(foreignSend.status(), await foreignSend.text()).toBe(200);
        const foreignBefore = await clientOutreach(foreign.id);
        const foreignThread = foreignBefore.threads[0]?.id ?? "";

        await navigate(staff.page, "/inbox");
        await expect(
            staff.page.getByRole("tab", { name: strings.navigation.inboxSegments.broadcasts }),
        ).toHaveCount(0);
        const dialog = await composeMessage(staff.page, contact);
        await dialog
            .getByRole("textbox", { name: s.newMessageTitle, exact: true })
            .fill(careMessage);
        await dialog.getByRole("button", { name: s.sendMessage, exact: true }).click();
        await expect(dialog).toBeHidden();
        const own = await clientOutreach(contact.id);
        expect(own.messages.map((m) => [m.direction, m.status, m.sent_by])).toEqual([
            ["out", "sent", demoId("us_diego")],
        ]);
        const row = await openConversation(staff.page, contact, "all");
        await row.click({ timeout: 60_000 });
        await expect(
            staff.page.locator('[aria-live="polite"]').getByText(careMessage, { exact: true }),
        ).toHaveCount(1);
        const ownThread = own.threads[0]?.id ?? "";
        const history = await staff.page.request.get(
            `${apiBase()}/v1/threads/${ownThread}/messages`,
            { params: { before: new Date(Date.now() + 60_000).toISOString() } },
        );
        expect(history.status()).toBe(200);
        expect(((await history.json()) as { messages: { body: string }[] }).messages).toEqual([
            expect.objectContaining({ body: careMessage, author: "Diego Ramirez" }),
        ]);

        const refusals = [
            await staff.page.request.post(`${apiBase()}/v1/broadcasts`, {
                data: { name: "Staff offer", body: "Half off", audience: {} },
                headers: headers(staff.page),
            }),
            await staff.page.request.post(`${apiBase()}/v1/broadcasts/${broadcast.id}/cancel`, {
                headers: headers(staff.page),
            }),
            await staff.page.request.post(`${apiBase()}/v1/consents/export`, {
                headers: headers(staff.page),
            }),
        ];
        expect(refusals.map((r) => r.status())).toEqual([403, 403, 403]);
        const foreignRefusals = [
            await staff.page.request.post(`${apiBase()}/v1/messages`, {
                data: { client_id: foreign.id, body: "Wrong business" },
                headers: headers(staff.page),
            }),
            await staff.page.request.post(`${apiBase()}/v1/threads/${foreignThread}/read`, {
                headers: headers(staff.page),
            }),
            await staff.page.request.get(`${apiBase()}/v1/threads/${foreignThread}/messages`, {
                params: { before: new Date().toISOString() },
            }),
            await staff.page.request.post(`${apiBase()}/v1/broadcasts/${broadcast.id}/cancel`, {
                headers: headers(cedarOwner.page),
            }),
        ];
        expect(foreignRefusals.map((r) => r.status())).toEqual([404, 404, 404, 403]);
        const crossCancel = await cedarOwner.page.request.post(
            `${apiBase()}/v1/broadcasts/${broadcast.id}/cancel`,
            { headers: headers(cedarOwner.page) },
        );
        expect(crossCancel.status()).toBe(404);
        expect(await clientOutreach(foreign.id)).toEqual(foreignBefore);
        expect((await broadcastEvidence(broadcast.id)).broadcasts.map((b) => b.status)).toEqual([
            "scheduled",
        ]);

        const exported = await admin.page.request.post(`${apiBase()}/v1/consents/export`, {
            headers: headers(admin.page),
        });
        expect(exported.status(), await exported.text()).toBe(200);
        const canceled = await admin.page.request.post(
            `${apiBase()}/v1/broadcasts/${broadcast.id}/cancel`,
            { headers: headers(admin.page) },
        );
        expect(canceled.status(), await canceled.text()).toBe(200);
        const final = await broadcastEvidence(broadcast.id);
        expect(final.broadcasts.map((b) => [b.status, b.recipient_count])).toEqual([
            ["canceled", 0],
        ]);
        expect(final.messages).toEqual([]);
        expect(final.audits.map((a) => [a.action, a.performed_by])).toEqual([
            ["broadcast.send", demoId("us_dev")],
            ["broadcast.cancel", expect.any(String)],
        ]);
        expect(final.audits[1]?.performed_by).not.toBe(demoId("us_dev"));
    } finally {
        await staff.context.close();
        await admin.context.close();
        await cedarOwner.context.close();
    }
});

test("MSG-E2E-18 two devices' first texts to a client and the client's own first text share one thread", async ({
    page,
    browser,
}) => {
    await signIn(page);
    const client = await messageFixture(page);
    const other = await signedInContext(browser, new URL(page.url()).origin, diego);
    try {
        const devices = [
            { page, body: "Maple is ready whenever you are." },
            { page: other.page, body: "We close at five today." },
        ];
        // both texts are held until the second one leaves, so they reach the server together
        let held = 0;
        let release: () => void = () => undefined;
        const together = new Promise<void>((resolve) => {
            release = resolve;
        });
        const statuses: number[] = [];
        for (const device of devices) {
            await device.page.route("**/v1/messages", async (route) => {
                if (++held === devices.length) release();
                await together;
                const response = await route.fetch();
                statuses.push(response.status());
                await route.fulfill({ response });
            });
        }
        const replying = together.then(() =>
            postInboundSms(page.request, {
                from: client.phone,
                to: BIRCHBARK_SMS,
                body: "Is she ready?",
            }),
        );
        const dialogs = [];
        for (const device of devices) {
            const dialog = await composeMessage(device.page, client);
            await dialog
                .getByRole("textbox", { name: s.newMessageTitle, exact: true })
                .fill(device.body);
            dialogs.push(dialog);
        }
        for (const dialog of dialogs)
            await dialog.getByRole("button", { name: s.sendMessage, exact: true }).click();
        for (const dialog of dialogs) await expect(dialog).toBeHidden();
        expect((await replying).response.status()).toBe(200);
        expect(statuses).toEqual([200, 200]);

        const outreach = await clientOutreach(client.id);
        expect(outreach.threads.map((t) => t.client_id)).toEqual([client.id]);
        expect(outreach.messages.map((m) => [m.direction, m.body, m.sent_by]).sort()).toEqual(
            [
                ["in", "Is she ready?", null],
                ["out", "Maple is ready whenever you are.", demoId("us_dev")],
                ["out", "We close at five today.", demoId("us_diego")],
            ].sort(),
        );
        await expect
            .poll(async () =>
                (await deliveredTexts(page.request, client.phone)).map((text) => text.text).sort(),
            )
            .toEqual(devices.map((device) => device.body).sort());
        for (const device of devices) {
            const row = await openConversation(device.page, client, "all");
            await row.click({ timeout: 60_000 });
            const log = device.page.locator('[aria-live="polite"]');
            for (const message of outreach.messages)
                await expect(log.getByText(message.body ?? "", { exact: true })).toHaveCount(1);
        }
    } finally {
        await other.context.close();
    }
});

test("MSG-E2E-23 a text the carrier defers is retried once and arrives once, while one it never confirms is kept but not sent again", async ({
    page,
}) => {
    test.setTimeout(300_000);
    await signIn(page);
    const lost = await messageFixture(page);
    failNextText(lost.phone, "lose");
    const unconfirmed = await composeMessage(page, lost);
    await unconfirmed
        .getByRole("textbox", { name: s.newMessageTitle, exact: true })
        .fill(careMessage);
    await unconfirmed.getByRole("button", { name: s.sendMessage, exact: true }).click();
    await expect(unconfirmed.getByText(s.unconfirmed, { exact: true })).toBeVisible();
    await expect(
        unconfirmed.getByRole("textbox", { name: s.newMessageTitle, exact: true }),
    ).toHaveValue(careMessage);
    const ambiguous = await messageEvidence(lost.id);
    expect(ambiguous.messages.map((m) => m.status)).toEqual(["failed"]);
    expect(ambiguous.deliveries.map((d) => d.state)).toEqual(["ambiguous"]);
    const arrived = await expectText(page.request, lost.phone);
    await unconfirmed.getByRole("button", { name: s.cancel, exact: true }).click();

    const deferred = await messageFixture(page);
    failNextText(deferred.phone, "defer");
    const dialog = await composeMessage(page, deferred);
    await dialog.getByRole("textbox", { name: s.newMessageTitle, exact: true }).fill(careMessage);
    await dialog.getByRole("button", { name: s.sendMessage, exact: true }).click();
    await expect(dialog).toBeHidden();
    const waiting = await messageEvidence(deferred.id);
    expect(waiting.messages.map((m) => m.status)).toEqual(["queued"]);
    expect(waiting.deliveries.map((d) => d.state)).toEqual(["queued"]);
    expect(await textsTo(page.request, deferred.phone)).toEqual([]);
    await expectConversation(page, deferred, [s.thread.status.queued]);

    // the worker sweeps once a minute, and a deferred text waits a minute first
    await expect
        .poll(async () => (await messageEvidence(deferred.id)).deliveries.map((d) => d.state), {
            timeout: 180_000,
        })
        .toEqual(["accepted"]);
    expect((await messageEvidence(deferred.id)).messages.map((m) => m.status)).toEqual(["sent"]);
    await expectText(page.request, deferred.phone);
    await expectConversation(page, deferred, [s.thread.status.sent]);
    expect(await messageEvidence(lost.id)).toEqual(ambiguous);
    expect(await expectText(page.request, lost.phone)).toBe(arrived);
});

// another case's conversation would be marked read by opening it, so a case moves to one of its own
async function ownConversation(page: Page) {
    const client = await messageFixture(page);
    const { response } = await postInboundSms(page.request, {
        from: client.phone,
        to: BIRCHBARK_SMS,
        body: "Are you open on Saturday?",
    });
    expect(response.status()).toBe(200);
    return client;
}

function conversationRow(page: Page, client: { name: string }) {
    return page
        .getByRole("navigation", { name: s.title, exact: true })
        .getByRole("button")
        .filter({ has: page.getByText(client.name, { exact: true }) });
}

test("MSG-E2E-25 a refused first text keeps its draft and its reason in the conversation it opens, and drafts wait while staff move between conversations", async ({
    page,
}) => {
    await signIn(page);
    const client = await messageFixture(page);
    const reply = page.getByRole("textbox", { name: s.replyPlaceholder, exact: true });
    const send = page.getByRole("button", { name: s.send, exact: true });
    const log = page.locator('[aria-live="polite"]');
    const refused = fictionalPhone();
    await renumber(page, client, refused);
    await page.goto(`/inbox?open=${client.id}`);
    await expect(page.getByText(s.noMessagesYet(client.name), { exact: true })).toBeVisible({
        timeout: 60_000,
    });
    await reply.fill(careMessage);
    await send.click();
    await expect(page.getByText(s.notDelivered, { exact: true })).toBeVisible();
    await expect(log.getByText(careMessage, { exact: true })).toBeVisible();
    await expect(page.getByText(s.notDelivered, { exact: true })).toBeVisible();
    await expect(reply).toHaveValue(careMessage);

    await renumber(page, client, client.phone);
    await send.click();
    await expect(reply).toHaveValue("");
    await expect(page.getByText(s.notDelivered, { exact: true })).toHaveCount(0);
    expect((await messageEvidence(client.id)).messages.map((m) => m.status)).toEqual([
        "failed",
        "sent",
    ]);
    await expectText(page.request, client.phone);
    expect(await textsTo(page.request, refused)).toEqual([]);

    const typed = "Maple's harness is at the front desk.";
    const [canned] = s.quickReplyOptions;
    await reply.fill(typed);
    await page.getByRole("button", { name: canned.label, exact: true }).click();
    const both = `${typed} ${canned.text}`;
    await expect(reply).toHaveValue(both);
    const other = await ownConversation(page);
    await conversationRow(page, other).click({ timeout: 60_000 });
    await expect(reply).toHaveValue("");
    await conversationRow(page, client).click({ timeout: 60_000 });
    await expect(reply).toHaveValue(both);
});

test("MSG-E2E-28 a text still sending when staff leave its conversation shows there when they return, with its failure, the words added to it and a warning when it wasn't confirmed", async ({
    page,
}) => {
    await signIn(page);
    const client = await ownConversation(page);
    const other = await ownConversation(page);
    await (await openConversation(page, client, "all")).click({ timeout: 60_000 });
    await page.getByRole("searchbox").fill("");
    const reply = page.getByRole("textbox", { name: s.replyPlaceholder, exact: true });
    const send = page.getByRole("button", { name: s.send, exact: true });
    const sending = page.getByRole("button", { name: s.sending, exact: true });
    const leaveAndReturn = async () => {
        await conversationRow(page, other).click({ timeout: 60_000 });
        await expect(reply).toHaveValue("");
        await conversationRow(page, client).click();
    };
    // the first request is held, then lost before it reaches the server; the rest go through
    let drop: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
        drop = resolve;
    });
    await page.route(
        "**/v1/messages",
        async (route) => {
            await held;
            await route.abort("connectionreset");
        },
        { times: 1 },
    );
    await reply.fill(careMessage);
    await send.click();
    await leaveAndReturn();
    await expect(reply).toHaveValue(careMessage);
    await expect(sending).toBeVisible();
    drop();
    await expect(page.getByText(s.sendError, { exact: true })).toBeVisible();
    await expect(reply).toHaveValue(careMessage);

    let answer: () => void = () => undefined;
    const answered = new Promise<void>((resolve) => {
        answer = resolve;
    });
    await page.route(
        "**/v1/messages",
        async (route) => {
            const response = await route.fetch();
            await answered;
            await route.fulfill({ response });
        },
        { times: 1 },
    );
    await send.click();
    await reply.fill(`${careMessage} Bring the leash.`);
    answer();
    await expect(reply).toHaveValue("Bring the leash.");
    await expectText(page.request, client.phone);

    failNextText(client.phone, "lose");
    await send.click();
    await expect(page.getByText(s.unconfirmed, { exact: true })).toBeVisible();
    await leaveAndReturn();
    await expect(reply).toHaveValue("Bring the leash.");
    await expect(page.getByText(s.unconfirmed, { exact: true })).toBeVisible();
    expect(
        (await messageEvidence(client.id)).messages
            .filter((m) => m.direction === "out")
            .map((m) => [m.body, m.status]),
    ).toEqual([
        [careMessage, "sent"],
        ["Bring the leash.", "failed"],
    ]);
    await expect
        .poll(async () =>
            (await deliveredTexts(page.request, client.phone)).map((text) => text.text).sort(),
        )
        .toEqual(["Bring the leash.", careMessage].sort());
});

test("MSG-E2E-26 the contact panel tells texts from offers through a STOP and a START, and a picture message says what can't be shown", async ({
    page,
}) => {
    await signIn(page);
    const contact = await createContact(page, { consent: true });
    const text = (body: string, media?: number) =>
        postInboundSms(page.request, {
            from: contact.phone,
            to: BIRCHBARK_SMS,
            body,
            ...(media === undefined ? {} : { media }),
        });
    expect((await text("Here's Maple", 2)).response.status()).toBe(200);
    const row = await openConversation(page, contact, "all");
    await row.click({ timeout: 60_000 });
    await expect(
        page
            .locator('[aria-live="polite"]')
            .getByText("Here's Maple\n(Sent 2 attachments that can't be shown here)"),
    ).toBeVisible();
    const panel = page.getByRole("complementary", { name: s.details, exact: true });
    const standing = (label: string) =>
        panel.getByRole("listitem").filter({ has: page.getByText(label, { exact: true }) });
    const expectStanding = async (texts: string, offers: string) => {
        await expect(standing(s.consentTexts)).toContainText(texts, { timeout: 30_000 });
        await expect(standing(s.consentOffers)).toContainText(offers);
    };
    await expectStanding(s.textsState.on, s.consentState.express);

    expect((await text("STOP")).response.status()).toBe(200);
    await expectStanding(s.textsState.off, s.consentState.opted_out);
    const blocked = await page.request.post(`${apiBase()}/v1/messages`, {
        data: { client_id: contact.id, body: "Checking in" },
        headers: headers(page),
    });
    expect(blocked.status()).toBe(409);
    expect(await blocked.json()).toMatchObject({ error: "texts_stopped" });

    expect((await text("START")).response.status()).toBe(200);
    await expectStanding(s.textsState.on, s.consentState.opted_out);
    const reply = page.getByRole("textbox", { name: s.replyPlaceholder, exact: true });
    await reply.fill("Welcome back!");
    await page.getByRole("button", { name: s.send, exact: true }).click();
    await expect(reply).toHaveValue("");
    // the open conversation marks START read once it syncs, which can take as long as the panel above
    await expect
        .poll(
            async () =>
                (await clientOutreach(contact.id)).messages.map((m) => [
                    m.direction,
                    m.status,
                    m.body,
                ]),
            { timeout: 30_000 },
        )
        .toEqual([
            ["in", "read", "Here's Maple\n(Sent 2 attachments that can't be shown here)"],
            ["in", "read", "STOP"],
            ["in", "read", "START"],
            ["out", "sent", "Welcome back!"],
        ]);
});

test("MSG-E2E-27 a business texts only once an operator assigns it a number of its own, and only from that number", async ({
    page,
    browser,
}) => {
    test.setTimeout(240_000);
    const business = await newBusiness(page, page.request, "texting-number");
    const contact = await createContact(page);
    await navigate(page, "/inbox");
    await page.getByRole("button", { name: s.newMessageTitle, exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("combobox", { name: s.clientLabel, exact: true }).fill(contact.name);
    await page.locator(`[role="option"][data-value="${contact.id}"]`).click({ timeout: 60_000 });
    const input = dialog.getByRole("textbox", { name: s.newMessageTitle, exact: true });
    const send = dialog.getByRole("button", { name: s.sendMessage, exact: true });
    await input.fill("Your first visit is booked.");
    await send.click();
    await expect(dialog.getByText(strings.api.noTextingNumber, { exact: true })).toBeVisible();
    await expect(input).toHaveValue("Your first visit is booked.");
    expect(await clientOutreach(contact.id)).toEqual({ threads: [], messages: [], consents: [] });

    const number = runPhone();
    const asOwner = await assignNumber(page, business.id, number);
    expect(asOwner.status()).toBe(403);
    const operatorPage = await operatorConsole(browser, "console");
    try {
        const taken = await assignNumber(operatorPage, business.id, BIRCHBARK_SMS);
        expect(taken.status()).toBe(409);
        expect(await taken.json()).toMatchObject({ error: "sms_number_unavailable" });
        const assigned = await assignNumber(operatorPage, business.id, number);
        expect(assigned.status(), await assigned.text()).toBe(200);
        expect(await assigned.json()).toMatchObject({ sms_number: number });

        await send.click();
        await expect(dialog).toBeHidden();
        const [message, ...more] = (await clientOutreach(contact.id)).messages;
        expect(more).toEqual([]);
        expect(message).toMatchObject({ status: "sent", body: "Your first visit is booked." });
        expect(await deliveryRows(`message:${message?.id ?? ""}`)).toEqual([
            expect.objectContaining({ state: "accepted", from_number: number }),
        ]);
        const inbound = (to: string, body: string) =>
            postInboundSms(page.request, { from: contact.phone, to, body });
        await inbound(number, "Thanks, see you then");
        await inbound(BIRCHBARK_SMS, "Wrong business");
        const unassigned = await assignNumber(operatorPage, business.id, null);
        expect(unassigned.status(), await unassigned.text()).toBe(200);
        await inbound(number, "Anyone there?");
        expect(
            (await clientOutreach(contact.id)).messages.map((m) => [m.direction, m.body]),
        ).toEqual([
            ["out", "Your first visit is booked."],
            ["in", "Thanks, see you then"],
        ]);
    } finally {
        await operatorPage.context().close();
    }
});

test("MSG-E2E-16 a broadcast scheduled from the composer counts its audience and a cancel leaves nobody messaged", async ({
    page,
}) => {
    await signIn(page);
    const code = randomUUID().slice(0, 6);
    const tag = `fall-${code}`;
    const agreed = [
        await createContact(page, { consent: true, tags: [tag] }),
        await createContact(page, { consent: true, tags: [tag] }),
    ];
    const unasked = await createContact(page, { tags: [tag] });
    const name = `Fall de-shed offer ${code}`;
    const scheduled = await scheduleBroadcast(page, {
        name,
        tag,
        body: "Book a de-shed this week and we'll add a free nail trim.",
        recipients: 2,
        matched: 3,
    });
    const tomorrow = combineDayAndTime(addDays(new Date(), 1, ZONE), "09:00", ZONE);
    expect(scheduled).toMatchObject({
        status: "scheduled",
        scheduled_at: expect.any(String),
        recipient_count: 2,
        excluded_count: 1,
    });
    expect(new Date(scheduled.scheduled_at ?? "").getTime()).toBe(tomorrow.getTime());
    const before = await broadcastEvidence(scheduled.id);
    expect(before.broadcasts).toEqual([
        {
            id: scheduled.id,
            business_id: demoId("bz_birchbark"),
            name,
            status: "scheduled",
            scheduled_at: expect.any(String),
            recipient_count: 2,
            excluded_count: 1,
        },
    ]);
    expect(before.messages).toEqual([]);

    const canceled = await cancelScheduledBroadcast(page, name);
    expect(canceled.status(), await canceled.text()).toBe(200);
    expect(await canceled.json()).toMatchObject({ id: scheduled.id, status: "canceled" });
    const again = await page.request.post(`${apiBase()}/v1/broadcasts/${scheduled.id}/cancel`, {
        headers: headers(page),
    });
    expect(again.status()).toBe(409);
    await page.reload();
    await navigate(page, "/inbox?segment=broadcasts");
    await expect(page.getByRole("button").filter({ hasText: name }).first()).toContainText(
        strings.broadcasts.status.canceled,
        { timeout: 60_000 },
    );
    const after = await broadcastEvidence(scheduled.id);
    expect(after.broadcasts.map((b) => [b.status, b.recipient_count, b.excluded_count])).toEqual([
        ["canceled", 2, 1],
    ]);
    expect(after.messages).toEqual([]);
    expect(after.audits.map((a) => [a.action, a.performed_by])).toEqual([
        ["broadcast.send", demoId("us_dev")],
        ["broadcast.cancel", demoId("us_dev")],
    ]);
    for (const contact of [...agreed, unasked]) {
        expect(await textsTo(page.request, contact.phone)).toEqual([]);
        expect((await clientOutreach(contact.id)).messages).toEqual([]);
    }
});

test("MSG-E2E-19 a no to offers shows with its date, a STOP stays with its number, and the consent export lists every change", async ({
    page,
}) => {
    test.setTimeout(300_000);
    await signIn(page);
    const c = strings.clients;
    const today = formatDate(new Date(), ZONE);
    const declining = await createContact(page, { consent: true });
    const mover = await createContact(page, { consent: true });
    const consentToggle = (editor: Locator) =>
        editor.getByRole("switch", { name: c.edit.consentLabel });
    const save = async (editor: Locator, id: string) => {
        const saving = clientCommand(page, `/${id}`, "PATCH");
        await editor.getByRole("button", { name: c.edit.save, exact: true }).click();
        expect((await saving).status()).toBe(200);
    };

    let editor = await editClient(page, declining);
    await expect(consentToggle(editor)).toBeChecked();
    await consentToggle(editor).uncheck();
    await save(editor, declining.id);
    const record = await openClient(page, declining);
    await expect(record.getByText(c.record.offersDeclined(today), { exact: true })).toBeVisible({
        timeout: 60_000,
    });
    editor = await editClient(page, declining);
    await expect(editor.getByText(c.edit.consentDeclined(today, "Hannah Wong"))).toBeVisible();
    await editor.getByRole("button", { name: strings.common.cancel, exact: true }).click();
    expect(
        (await clientOutreach(declining.id)).consents.map((row) => [row.status, row.source]),
    ).toEqual([
        ["granted", "in_person"],
        ["withdrawn", "in_person"],
    ]);

    const stop = await postInboundSms(page.request, {
        from: mover.phone,
        to: BIRCHBARK_SMS,
        body: "Stop.",
    });
    expect(stop.response.status()).toBe(200);
    editor = await editClient(page, mover);
    await expect(editor.getByText(c.record.textsStopped(today), { exact: true })).toBeVisible({
        timeout: 60_000,
    });
    await expect(consentToggle(editor)).toBeDisabled();
    const forced = await page.request.patch(`${apiBase()}/v1/clients/${mover.id}`, {
        data: { marketing_consent: true },
        headers: headers(page),
    });
    expect(forced.status()).toBe(409);
    expect(await forced.json()).toMatchObject({ error: "number_stopped" });

    const newPhone = freshPhone();
    await editor.getByRole("textbox", { name: c.edit.phoneLabel }).fill(formatPhone(newPhone));
    await expect(editor.getByText(c.record.textsStopped(today), { exact: true })).toHaveCount(0);
    await expect(consentToggle(editor)).toBeEnabled();
    await save(editor, mover.id);
    const moved = { ...mover, phone: newPhone };
    const movedRecord = await openClient(page, moved);
    await expect(movedRecord.getByText(c.record.textsStopped(today), { exact: true })).toHaveCount(
        0,
        { timeout: 60_000 },
    );
    const texted = await page.request.post(`${apiBase()}/v1/messages`, {
        data: { client_id: mover.id, body: "Your new number is all set." },
        headers: headers(page),
    });
    expect(texted.status(), await texted.text()).toBe(200);
    const heir = await createContact(page, { phone: mover.phone });
    await expect(
        (await openClient(page, heir)).getByText(c.record.textsStopped(today), { exact: true }),
    ).toBeVisible({ timeout: 60_000 });
    const blocked = await page.request.post(`${apiBase()}/v1/messages`, {
        data: { client_id: heir.id, body: "Hello" },
        headers: headers(page),
    });
    expect(blocked.status()).toBe(409);

    // a STOP from a number no client holds waits for whoever takes the number
    const stranger = freshPhone();
    const strangerStop = await postInboundSms(page.request, {
        from: stranger,
        to: BIRCHBARK_SMS,
        body: "STOP",
    });
    expect(strangerStop.response.status()).toBe(200);
    const agreeing = await page.request.post(`${apiBase()}/v1/clients`, {
        data: { name: demoPerson(randomUUID()), phone: stranger, marketing_consent: true },
        headers: headers(page),
    });
    expect(agreeing.status()).toBe(409);
    expect(await agreeing.json()).toMatchObject({ error: "number_stopped" });
    const newcomer = await createContact(page, { phone: stranger });
    await expect(
        (await openClient(page, newcomer)).getByText(c.record.textsStopped(today), {
            exact: true,
        }),
    ).toBeVisible({ timeout: 60_000 });

    await navigate(page, "/inbox?segment=broadcasts");
    const download = page.waitForEvent("download");
    await page.getByRole("button", { name: strings.broadcasts.exportLog, exact: true }).click();
    const file = await download;
    expect(file.suggestedFilename()).toMatch(/^consent-log-\d{4}-\d{2}-\d{2}\.csv$/);
    const rows = csvRows(readFileSync(await file.path(), "utf8"));
    const day = /^\d{4}-\d{2}-\d{2}T/;
    const of = (name: string, phone?: string) =>
        rows
            .filter((row) => row[0] === name && (phone === undefined || row[1] === phone))
            .map(([, phone, status, source, at]) => {
                expect(at).toMatch(day);
                return [phone, status, source];
            });
    expect(of(declining.name)).toEqual([
        [declining.phone, "granted", "in_person"],
        [declining.phone, "withdrawn", "in_person"],
    ]);
    expect(of(mover.name)).toEqual([
        [mover.phone, "granted", "in_person"],
        [mover.phone, "withdrawn", "reply"],
    ]);
    expect(of(heir.name)).toEqual([]);
    expect(of("", stranger)).toEqual([[stranger, "withdrawn", "reply"]]);
});

test("MSG-E2E-24 a business without a legal address, a way to reach it or a texting number is told why its broadcast is refused", async ({
    page,
}) => {
    test.setTimeout(240_000);
    const b = strings.broadcasts;
    const business = await newBusiness(page, page.request, "broadcast-identity");
    const tag = `first-${randomUUID().slice(0, 6)}`;
    await createContact(page, { consent: true, tags: [tag] });
    await navigate(page, "/inbox?segment=broadcasts");
    await page.getByRole("button", { name: b.newBroadcast, exact: true }).first().click();
    const composer = page.getByRole("dialog", { name: b.newBroadcast, exact: true });
    await composer.getByRole("textbox", { name: b.nameLabel }).fill(`Opening week ${tag}`);
    await composer
        .getByRole("button", { name: b.tagChip(tag, 1), exact: true })
        .click({ timeout: 60_000 });
    await composer.getByRole("textbox", { name: b.messageLabel }).fill("We're open for bookings.");
    const send = async () => {
        await composer.getByRole("button", { name: b.sendTo(1), exact: true }).click();
        const posted = page.waitForResponse(
            (r) =>
                new URL(r.url()).pathname === "/v1/broadcasts" && r.request().method() === "POST",
        );
        await page
            .getByRole("dialog", { name: b.confirmTitle(1), exact: true })
            .getByRole("button", { name: b.confirmSend, exact: true })
            .click();
        return posted;
    };

    const noAddress = await send();
    expect(noAddress.status()).toBe(422);
    expect(await noAddress.json()).toMatchObject({ error: "broadcast_address_missing" });
    await expect(composer.getByText(strings.api.broadcastAddressMissing)).toBeVisible();
    const address = await patchBusiness(page, {
        street_number: "455",
        street_name: "Granville Street",
        city: "Vancouver",
        postal_code: "V6C 1T1",
    });
    expect(address.status(), await address.text()).toBe(200);

    const noContact = await send();
    expect(noContact.status()).toBe(422);
    expect(await noContact.json()).toMatchObject({ error: "broadcast_contact_missing" });
    await expect(composer.getByText(strings.api.broadcastContactMissing)).toBeVisible();
    const contact = await patchBusiness(page, { legal_phone: "+16045550120" });
    expect(contact.status(), await contact.text()).toBe(200);

    const noNumber = await send();
    expect(noNumber.status()).toBe(409);
    expect(await noNumber.json()).toMatchObject({ error: "sms_unassigned" });
    await expect(composer.getByText(strings.api.noTextingNumber)).toBeVisible();
    await textingNumber(business.id);

    const accepted = await send();
    expect(accepted.status(), await accepted.text()).toBe(200);
    const queued = (await accepted.json()) as { status: string };
    await expect(
        page.getByRole("heading", {
            name: queued.status === "scheduled" ? b.queuedTitle : b.sentTitle,
            exact: true,
        }),
    ).toBeVisible();
});
