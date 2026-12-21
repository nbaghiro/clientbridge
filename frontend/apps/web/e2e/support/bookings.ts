import { randomInt, randomUUID } from "node:crypto";
import {
    addDays,
    addMonths,
    combineDayAndTime,
    formatFullDate,
    formatMonthYear,
    formatTime,
    strings,
} from "@clientbridge/app-core/public";
import { demoPerson } from "@clientbridge/config/e2e/demo";
import { expect, type Locator, type Page } from "@playwright/test";

import { freshPhone } from "./auth";
import { select } from "./db";
import { requireLocalMail } from "./evidence";
import { navigate } from "./session";
import { runEmail, runUrl } from "@clientbridge/config/e2e/run";

export interface BookingFixture {
    clientId: string;
    clientName: string;
    clientPhone: string;
    itemId: string;
    itemName: string;
    staffId: string;
    staffName: string;
    zone: string;
}

export interface BookingRecord {
    id: string;
    status: string;
    staff_id: string;
    starts_at: string;
    ends_at: string;
}

export function bookingApi(): string {
    const base = runUrl("VITE_API_URL");
    if (!["localhost", "127.0.0.1"].includes(new URL(base).hostname)) {
        throw new Error("Booking fixtures require a local API and SMTP sink");
    }
    return base;
}

export async function createBookingFixture(
    page: Page,
    overrides: Record<string, unknown> = {},
    ownerEmail = runEmail("hannah@birchbark.example"),
): Promise<BookingFixture> {
    requireLocalMail();
    const api = bookingApi();
    const run = randomUUID();
    const clientName = demoPerson(run);
    const clientPhone = freshPhone();
    const itemName = `Coat care for ${clientName}`;
    const headers = { Origin: new URL(page.url()).origin, "Idempotency-Key": randomUUID() };
    const team = await page.request.get(`${api}/v1/staff/team`);
    expect(team.status()).toBe(200);
    const { members } = (await team.json()) as {
        members: { id: string; email: string; name: string; status: string }[];
    };
    const staff = members.find((member) => member.email === ownerEmail);
    expect(staff?.status).toBe("active");
    if (!staff) throw new Error(`The owner ${ownerEmail} is missing`);
    const client = await page.request.post(`${api}/v1/clients`, {
        headers,
        data: { name: clientName, phone: clientPhone },
    });
    expect(client.status(), await client.text()).toBe(201);
    const item = await page.request.post(`${api}/v1/items`, {
        headers,
        data: {
            kind: "service",
            name: itemName,
            duration_min: 30,
            price_cents: 1000,
            deposit_type: "none",
            online_bookable: false,
            ...overrides,
        },
    });
    expect(item.status(), await item.text()).toBe(201);
    return {
        clientId: ((await client.json()) as { id: string }).id,
        clientName,
        clientPhone,
        itemId: ((await item.json()) as { id: string }).id,
        itemName,
        staffId: staff.id,
        staffName: staff.name,
        zone: "America/Vancouver",
    };
}

export async function fillBookingComposer(page: Page, fixture: BookingFixture): Promise<void> {
    await navigate(page, "/schedule?new=1");
    const form = page.getByRole("form", { name: strings.bookings.composerTitle });
    await form.getByRole("searchbox").fill(fixture.clientName);
    await form
        .getByRole("button")
        .filter({ has: page.getByText(fixture.clientName, { exact: true }) })
        .click();
    await form
        .getByRole("combobox", { name: strings.bookings.composerService })
        .fill(fixture.itemName);
    const service = page.locator(`[role="option"][data-value="${fixture.itemId}"]`);
    await expect(service.getByText(fixture.itemName, { exact: true })).toBeVisible();
    await service.click();
    const staff = form.getByRole("group", { name: strings.bookings.composerWith, exact: true });
    const name = fixture.staffName.split(" ")[0] ?? fixture.staffName;
    await staff
        .getByRole("button", { name, exact: true })
        .or(staff.getByRole("button", { name: `${name} ${strings.bookings.busy}`, exact: true }))
        .click();
    await form.getByRole("switch", { name: strings.bookings.composerConfirm }).uncheck();
}

export async function pickBookingDay(page: Page, date: Date, zone: string): Promise<void> {
    await page.getByRole("button", { name: strings.bookings.composerDate, exact: true }).click();
    // the picker opens on the month already chosen, which may be before or after the target
    const picker = page.getByRole("dialog", { name: strings.bookings.composerDate, exact: true });
    const grid = picker.getByRole("grid");
    await expect(grid).toBeVisible();
    const shown = await grid.getAttribute("aria-label");
    const ahead = Array.from({ length: 25 }, (_, i) => i - 12).find(
        (months) => formatMonthYear(addMonths(date, months, zone), zone) === shown,
    );
    if (ahead === undefined) throw new Error(`The date picker shows ${String(shown)}`);
    const step = ahead > 0 ? strings.ui.previousMonth : strings.ui.nextMonth;
    for (let month = 0; month < Math.abs(ahead); month++) {
        await picker.getByRole("button", { name: step, exact: true }).click();
    }
    await expect(grid).toHaveAccessibleName(formatMonthYear(date, zone));
    await grid.getByRole("gridcell", { name: formatFullDate(date, zone), exact: true }).click();
}

export async function pickBookingTime(
    page: Page,
    day: Date,
    time: string,
    zone: string,
): Promise<void> {
    const option = page.getByRole("option", {
        name: formatTime(combineDayAndTime(day, time, zone), zone),
        exact: true,
    });
    // a re-render after the last pick, such as a busy warning, can close the list as it opens
    await expect(async () => {
        await page.getByRole("combobox", { name: strings.bookings.composerTime }).click();
        await expect(option).toBeVisible({ timeout: 2_000 });
    }).toPass();
    await option.click();
}

async function staffBooked(fixture: BookingFixture, start: Date): Promise<boolean> {
    const rows = await select<{ id: string }>`
        SELECT b.id FROM bookings b
        JOIN slots s ON s.id = b.slot_id
        JOIN items i ON i.id = ${fixture.itemId}
        WHERE s.staff_id = ${fixture.staffId}
          AND b.deleted_at IS NULL
          AND b.status NOT IN ('canceled', 'waitlisted')
          AND s.status <> 'canceled'
          AND s.starts_at < ${start.toISOString()}::timestamptz + i.duration_min * interval '1 minute'
          AND s.ends_at > ${start.toISOString()}::timestamptz
        LIMIT 1`;
    return rows.length > 0;
}

function shuffled<T>(items: readonly T[]): T[] {
    const out = [...items];
    for (let i = out.length - 1; i > 0; i--) {
        const j = randomInt(0, i + 1);
        [out[i], out[j]] = [out[j] as T, out[i] as T];
    }
    return out;
}

export async function chooseFreeBookingTime(page: Page, fixture: BookingFixture): Promise<void> {
    const submit = page.getByRole("button", { name: strings.bookings.composerBook, exact: true });
    // cases running side by side book the same owner, so each walks the window in its own order
    for (const offset of shuffled([14, 15, 16, 17, 18, 19, 20])) {
        const day = addDays(new Date(), offset, fixture.zone);
        await pickBookingDay(page, day, fixture.zone);
        for (const time of shuffled(["10:00", "11:00", "13:00", "14:00", "15:00"])) {
            await pickBookingTime(page, day, time, fixture.zone);
            // the replica may not hold every visit yet, so the server's calendar decides too
            const start = combineDayAndTime(day, time, fixture.zone);
            if ((await submit.isEnabled()) && !(await staffBooked(fixture, start))) return;
        }
    }
    throw new Error("No free owner appointment found in the fixture window");
}

export async function openBooking(
    page: Page,
    fixture: BookingFixture,
    id: string,
    heading = fixture.clientName,
): Promise<void> {
    await navigate(page, `/schedule?open=${id}`);
    await expect(page.getByRole("heading", { name: heading, exact: true })).toBeVisible({
        timeout: 60_000,
    });
    await expect(page.getByText(fixture.itemName, { exact: true }).first()).toBeVisible();
}

export async function committedVisits(
    page: Page,
    fixture: BookingFixture,
): Promise<BookingRecord[]> {
    const response = await page.request.get(`${bookingApi()}/v1/bookings/visits`, {
        params: {
            client_id: fixture.clientId,
            before: addDays(new Date(), 60, fixture.zone).toISOString(),
        },
    });
    expect(response.status(), await response.text()).toBe(200);
    const body = (await response.json()) as { visits: BookingRecord[]; more: boolean };
    expect(body.more).toBe(false);
    return body.visits;
}

export async function createBookingThroughUi(
    page: Page,
    fixture: BookingFixture,
): Promise<BookingRecord> {
    await fillBookingComposer(page, fixture);
    await chooseFreeBookingTime(page, fixture);
    const created = page.waitForResponse(
        (response) =>
            new URL(response.url()).pathname === "/v1/bookings" &&
            response.request().method() === "POST",
    );
    await page.getByRole("button", { name: strings.bookings.composerBook, exact: true }).click();
    const response = await created;
    expect(response.status(), await response.text()).toBe(201);
    return (await response.json()) as BookingRecord;
}

/** Books the fixture's client with a member at the first free working time on the given days. */
export async function bookFreeVisit(
    page: Page,
    fixture: BookingFixture,
    staffId: string,
    days: readonly number[],
    times: readonly string[] = ["10:00", "11:00", "13:00", "14:00", "15:00"],
): Promise<BookingRecord & { offset: number }> {
    for (const offset of days) {
        const day = addDays(new Date(), offset, fixture.zone);
        for (const time of times) {
            const response = await page.request.post(`${bookingApi()}/v1/bookings`, {
                headers: { Origin: new URL(page.url()).origin, "Idempotency-Key": randomUUID() },
                data: {
                    client_id: fixture.clientId,
                    item_id: fixture.itemId,
                    staff_id: staffId,
                    starts_at: combineDayAndTime(day, time, fixture.zone).toISOString(),
                    notify: false,
                },
            });
            if (response.status() === 201)
                return { ...((await response.json()) as BookingRecord), offset };
            expect(response.status(), await response.text()).toBe(409);
        }
    }
    throw new Error("No free working time found for the member on those days");
}

export async function cancelOwnedBooking(page: Page, bookingId: string): Promise<void> {
    const response = await page.request.patch(`${bookingApi()}/v1/bookings/${bookingId}`, {
        headers: { Origin: new URL(page.url()).origin },
        data: { status: "canceled", notify: false },
    });
    expect(response.status(), await response.text()).toBe(200);
    expect(await response.json()).toMatchObject({ id: bookingId, status: "canceled" });
}

/** Drags a calendar card down by `rows` of its own height once the calendar has stopped moving it. */
export async function dragCard(page: Page, card: Locator, rows: number): Promise<void> {
    await card.scrollIntoViewIfNeeded();
    await expect(card).toBeInViewport();
    await expect
        .poll(() =>
            card.evaluate(
                (el) =>
                    new Promise<boolean>((resolve) => {
                        const before = el.getBoundingClientRect();
                        requestAnimationFrame(() => {
                            requestAnimationFrame(() => {
                                const after = el.getBoundingClientRect();
                                resolve(
                                    before.x === after.x &&
                                        before.y === after.y &&
                                        before.width === after.width &&
                                        before.height === after.height,
                                );
                            });
                        });
                    }),
            ),
        )
        .toBe(true);
    const box = await card.boundingBox();
    if (box === null) throw new Error("the card isn't on the calendar");
    // a third of the way down stays clear of the resize handle at the card's foot
    const [x, y] = [box.x + box.width / 2, box.y + box.height / 3];
    const onCard = await card.evaluate(
        (el, [px, py]) => el.contains(document.elementFromPoint(px, py)),
        [x, y] as const,
    );
    expect(onCard, "the drag starts on the card, not on the empty grid").toBe(true);
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x, y + rows * box.height, { steps: 8 });
    await page.mouse.up();
}
