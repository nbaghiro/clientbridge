// @vitest-environment happy-dom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
    dateKey,
    deviceZone,
    formatFullDate,
    formatTime,
    formatTimeRange,
    formatWeekday,
    formatZoneName,
    setDeviceZone,
    zonedDate,
} from "../datetime";
import { formatParts } from "../format";
import { strings } from "../strings";
import {
    usePublicBookingFlow,
    addsLabel,
    extraMinutes,
    useManageBooking,
    bookingFailure,
    detailErrors,
    draftDay,
    groupSlots,
    horizonDay,
    bookedEntries,
    icsFor,
    mapsUrl,
    toStrip,
    visitAddress,
    visitWeekFrom,
    whenLabel,
    whenTitle,
    zoneNote,
} from "./publicBooking";

const ZONE = "America/Vancouver";

const s = strings.publicBooking;

const at = (day: number, h: number, m = 0): Date => zonedDate(2026, 10, day, h, m, ZONE);
const slot = (d: Date, staff: string | null = null, waitlist = false) => ({
    starts_at: d.toISOString(),
    ends_at: new Date(d.getTime() + 3_600_000).toISOString(),
    staff_id: staff,
    waitlist,
});

describe("open times", () => {
    it("groups times into morning, afternoon and evening, dropping empty parts", () => {
        const groups = groupSlots(
            [slot(at(7, 9)), slot(at(7, 11, 59)), slot(at(7, 17)), slot(at(7, 20, 30))],
            ZONE,
            (id) => `Staff ${id}`,
        );
        expect(groups.map((g) => [g.label, g.slots.length])).toEqual([
            [s.morning, 2],
            [s.evening, 2],
        ]);
        expect(groups[0]?.slots[0]).toEqual({
            key: at(7, 9).toISOString(),
            label: formatTime(at(7, 9), ZONE),
        });
        expect(groups.map((g) => g.label)).not.toContain(s.afternoon);
        expect(groupSlots([], ZONE, undefined)).toEqual([]);
    });

    it("hints who a time is with when the page names staff", () => {
        const [afternoon] = groupSlots(
            [slot(at(7, 12), "st_amy"), slot(at(7, 16, 59))],
            ZONE,
            (id) => (id === "st_amy" ? "Amy" : ""),
        );
        expect(afternoon?.label).toBe(s.afternoon);
        expect(afternoon?.slots.map((x) => x.hint)).toEqual(["Amy", undefined]);
    });

    it("marks a full class time as a waitlist to join, in place of who it's with", () => {
        const [morning] = groupSlots(
            [slot(at(7, 9), "st_amy"), slot(at(7, 10), "st_amy", true)],
            ZONE,
            () => "Amy",
        );
        expect(morning?.slots.map((x) => x.hint)).toEqual(["Amy", s.waitlistHint]);
    });

    it("builds a week strip with busy levels, closures and days before today disabled", () => {
        const strip = toStrip(
            [
                { date: "2026-10-05", count: 5, waitlist: 0, closed: false, reason: null },
                { date: "2026-10-06", count: 0, waitlist: 0, closed: false, reason: null },
                { date: "2026-10-07", count: 3, waitlist: 0, closed: false, reason: null },
                { date: "2026-10-08", count: 0, waitlist: 1, closed: false, reason: null },
                { date: "2026-10-09", count: 10, waitlist: 0, closed: false, reason: null },
                { date: "2026-10-10", count: 0, waitlist: 0, closed: true, reason: "Holiday" },
            ],
            "2026-10-05",
            "2026-10-06",
            ZONE,
        );
        expect(strip.map((d) => [d.key, d.busy, d.closed, d.disabled, d.isToday])).toEqual([
            ["2026-10-05", 2, false, true, false],
            ["2026-10-06", 0, false, true, true],
            ["2026-10-07", 1, false, false, false],
            ["2026-10-08", 0, false, false, false],
            ["2026-10-09", 3, false, false, false],
            ["2026-10-10", 0, true, false, false],
            ["2026-10-11", 0, false, false, false],
        ]);
        expect(strip[2]).toMatchObject({ weekday: formatWeekday(at(7, 0), ZONE), day: "7" });
        expect(toStrip(null, "2026-12-29", "2026-12-01", ZONE).map((d) => d.key)).toEqual([
            "2026-12-29",
            "2026-12-30",
            "2026-12-31",
            "2027-01-01",
            "2027-01-02",
            "2027-01-03",
            "2027-01-04",
        ]);
    });

    it("says when a visit is, naming today and tomorrow", () => {
        const today = dateKey(at(7, 0), ZONE);
        expect(whenLabel(at(7, 14).toISOString(), today, ZONE)).toBe(
            s.at(s.today, formatTime(at(7, 14), ZONE)),
        );
        expect(whenLabel(at(8, 9).toISOString(), today, ZONE)).toBe(
            s.at(s.tomorrow, formatTime(at(8, 9), ZONE)),
        );
        const later = whenLabel(at(12, 9).toISOString(), today, ZONE);
        expect(later).toContain("October 12");
        expect(later.endsWith(formatTime(at(12, 9), ZONE))).toBe(true);
    });
});

describe("icsFor", () => {
    it("writes one escaped event on the business's clock, with its zone and CRLF line endings", () => {
        const ics = icsFor([
            {
                uid: "bk_01J.birch-studio",
                title: "Groom, wash; trim\\",
                starts_at: "2026-10-07 17:00:00+00",
                ends_at: "2026-10-07T18:30:00Z",
                location: "Birch Studio, Victoria",
                zone: ZONE,
            },
        ]);
        const lines = ics.split("\r\n");
        expect(lines).toHaveLength(20);
        expect(lines.slice(0, 11)).toEqual([
            "BEGIN:VCALENDAR",
            "VERSION:2.0",
            "PRODID:-//Clientbridge//Booking//EN",
            "BEGIN:VTIMEZONE",
            `TZID:${ZONE}`,
            "BEGIN:STANDARD",
            "DTSTART:19700101T000000",
            "TZOFFSETFROM:-0700",
            "TZOFFSETTO:-0700",
            "END:STANDARD",
            "END:VTIMEZONE",
        ]);
        expect(lines[11]).toBe("BEGIN:VEVENT");
        expect(lines[12]).toBe("UID:bk_01J.birch-studio@clientbridge.ca");
        expect(lines[13]).toMatch(/^DTSTAMP:\d{8}T\d{6}Z$/);
        expect(lines.slice(14)).toEqual([
            `DTSTART;TZID=${ZONE}:20261007T100000`,
            `DTEND;TZID=${ZONE}:20261007T113000`,
            "SUMMARY:Groom\\, wash\\; trim\\\\",
            "LOCATION:Birch Studio\\, Victoria",
            "END:VEVENT",
            "END:VCALENDAR",
        ]);
    });

    it("keeps each day of a program on its own clock across a daylight saving change", () => {
        const toronto = "America/Toronto";
        const day = (uid: string, starts: string, ends: string) => ({
            uid,
            title: "Camp",
            starts_at: starts,
            ends_at: ends,
            location: "Birch",
            zone: toronto,
        });
        const lines = icsFor([
            day("bk_1.birch", "2026-10-30T18:00:00Z", "2026-10-30T19:00:00Z"),
            day("bk_2.birch", "2026-11-02T19:00:00Z", "2026-11-02T20:00:00Z"),
        ]).split("\r\n");
        expect(lines.filter((l) => l.startsWith("TZOFFSET"))).toEqual([
            "TZOFFSETFROM:-0400",
            "TZOFFSETTO:-0400",
            "TZOFFSETFROM:-0400",
            "TZOFFSETTO:-0500",
        ]);
        expect(lines.filter((l) => l.startsWith("DTSTART;"))).toEqual([
            `DTSTART;TZID=${toronto}:20261030T140000`,
            `DTSTART;TZID=${toronto}:20261102T140000`,
        ]);
    });

    it("escapes line breaks so a multi-line field stays on one content line", () => {
        const ics = icsFor([
            {
                uid: "bk_1.birch",
                title: "Groom",
                starts_at: "2026-10-07T17:00:00Z",
                ends_at: "2026-10-07T18:00:00Z",
                location: "12 Main St\r\nUnit 4\nVictoria, BC",
                zone: ZONE,
            },
        ]);
        expect(ics.split("\r\n")).toContain("LOCATION:12 Main St\\nUnit 4\\nVictoria\\, BC");
    });

    it("gives each visit its own UID, even two of the same service at the same time", () => {
        const visit = {
            title: "Groom",
            starts_at: "2026-10-07T17:00:00Z",
            ends_at: "2026-10-07T18:00:00Z",
            location: "Birch",
            zone: ZONE,
        };
        const uid = (ics: string): string | undefined =>
            ics.split("\r\n").find((l) => l.startsWith("UID:"));
        const a = uid(icsFor([{ ...visit, uid: "bk_1.birch" }]));
        const b = uid(icsFor([{ ...visit, uid: "bk_2.birch" }]));
        const c = uid(icsFor([{ ...visit, uid: "bk_1.fjord" }]));
        expect(new Set([a, b, c]).size).toBe(3);
    });

    it("writes one event for each day of a program enrolment", () => {
        const days = [
            {
                booking_id: "bk_1",
                starts_at: "2027-03-02T18:00:00Z",
                ends_at: "2027-03-02T19:00:00Z",
            },
            {
                booking_id: "bk_2",
                starts_at: "2027-03-03T18:00:00Z",
                ends_at: "2027-03-03T19:00:00Z",
            },
            {
                booking_id: "bk_3",
                starts_at: "2027-03-04T18:00:00Z",
                ends_at: "2027-03-04T19:00:00Z",
            },
        ];
        const visit = { slug: "birch", title: "Camp", location: "Birch", zone: ZONE };
        const first = { starts_at: "2027-03-02T18:00:00Z", ends_at: "2027-03-02T19:00:00Z" };
        const entries = bookedEntries({ booking_id: "bk_1", days }, first, visit);
        const lines = icsFor(entries).split("\r\n");
        expect(lines.filter((l) => l === "BEGIN:VEVENT")).toHaveLength(3);
        expect(lines.filter((l) => l.startsWith("UID:"))).toEqual([
            "UID:bk_1.birch@clientbridge.ca",
            "UID:bk_2.birch@clientbridge.ca",
            "UID:bk_3.birch@clientbridge.ca",
        ]);
        expect(lines.filter((l) => l.startsWith("DTSTART;"))).toEqual([
            `DTSTART;TZID=${ZONE}:20270302T110000`,
            `DTSTART;TZID=${ZONE}:20270303T110000`,
            `DTSTART;TZID=${ZONE}:20270304T110000`,
        ]);
        const slot = { starts_at: "2026-10-07T17:00:00Z", ends_at: "2026-10-07T18:00:00Z" };
        expect(bookedEntries({ booking_id: "bk_9" }, slot, visit)).toEqual([
            { uid: "bk_9.birch", title: "Camp", location: "Birch", zone: ZONE, ...slot },
        ]);
    });
});

describe("the business zone on public pages", () => {
    it("names the zone only for a visitor whose clock reads another one", () => {
        const machine = deviceZone();
        try {
            setDeviceZone(ZONE);
            expect(zoneNote(ZONE)).toBeNull();
            expect(zoneNote("Asia/Tokyo")).toBe(s.timesIn(formatZoneName("Asia/Tokyo")));
            setDeviceZone("Asia/Tokyo");
            expect(zoneNote(ZONE)).toBe(s.timesIn(formatZoneName(ZONE)));
        } finally {
            setDeviceZone(machine);
        }
    });

    it("starts a line with a capitalised day", () => {
        const today = dateKey(at(7, 9), ZONE);
        expect(whenTitle(at(7, 14).toISOString(), today, ZONE)).toBe(
            s.at(strings.common.today, formatTime(at(7, 14), ZONE)),
        );
        expect(whenLabel(at(8, 9).toISOString(), today, ZONE)).toBe(
            s.at(s.tomorrow, formatTime(at(8, 9), ZONE)),
        );
    });
});

describe("booking a time", () => {
    it("restores a saved time on its day in the business zone", () => {
        expect(draftDay("2026-10-08T02:30:00.000Z", ZONE)).toBe("2026-10-07");
        expect(draftDay("2026-10-08T02:30:00Z", "Asia/Tokyo")).toBe("2026-10-08");
        expect(draftDay("not a time", ZONE)).toBeNull();
    });

    it("stops the week strip at the booking horizon, and opens a move on the visit's week", () => {
        expect(horizonDay("2026-10-07", 30, ZONE)).toBe("2026-11-06");
        expect(horizonDay("2026-10-07", undefined, ZONE)).toBeNull();
        expect(visitWeekFrom(at(21, 10), "2026-10-07", ZONE)).toBe("2026-10-19");
        expect(visitWeekFrom(at(8, 10), "2026-10-07", ZONE)).toBe("2026-10-07");
    });

    it("tells a lost connection from a time someone else just took", () => {
        expect(bookingFailure(new TypeError("Failed to fetch"), s.bookError)).toBe(
            s.connectionError,
        );
        const refused = Object.assign(new Error("409"), { status: 409, code: "slot_unavailable" });
        expect(bookingFailure(refused, s.bookError)).toBe(s.slotTaken);
        const overlap = Object.assign(new Error("409"), { status: 409, code: "conflict" });
        expect(bookingFailure(overlap, s.bookError)).toBe(s.slotTaken);
        const paused = Object.assign(new Error("409"), {
            status: 409,
            code: "business_unavailable",
        });
        expect(bookingFailure(paused, s.bookError)).toBe(strings.api.businessUnavailable);
        const other = Object.assign(new Error("422"), { status: 422, code: "unprocessable" });
        expect(bookingFailure(other, s.bookError)).toBe(s.bookError);
        const reused = Object.assign(new Error("422"), {
            status: 422,
            code: "idempotency_key_reused",
        });
        expect(bookingFailure(reused, s.bookError)).toBe(strings.api.idempotencyKeyReused);
    });
});

afterEach(cleanup);

it("shows a failed availability load and retries without presenting it as an empty week", async () => {
    const client: Parameters<typeof usePublicBookingFlow>[0] = {
        getServices: vi.fn().mockResolvedValue({
            business_name: "Demo",
            brand: { logo_url: null, primary: null, tagline: null },
            services: [
                {
                    id: "service",
                    name: "Visit",
                    description: null,
                    duration_min: 60,
                    price_cents: 1000,
                    currency: "CAD",
                    deposit_required: false,
                    deposit_amount_cents: 0,
                    taxable: true,
                    image_url: null,
                    kind: "service",
                    category: null,
                    color: null,
                    staff_ids: [],
                },
            ],
            staff: [],
            addons: [],
            stripe_account_id: null,
            slug: "demo",
            now: "2026-10-13T17:00:00Z",
            timezone: ZONE,
            policy: null,
            subject: null,
        }),
        getDays: vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue([]),
        getSlots: vi.fn().mockResolvedValue([]),
        book: vi.fn(),
        joinWaitlist: vi.fn(),
        getPrograms: vi.fn().mockResolvedValue([]),
        payDeposit: vi.fn(),
    };
    const { result } = renderHook(() =>
        usePublicBookingFlow(client, "demo", { itemId: "service" }),
    );
    await waitFor(() => {
        expect(result.current.slotsError).toBe(true);
    });
    act(() => {
        result.current.retrySlots();
    });
    await waitFor(() => {
        expect(client.getDays).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
        expect(result.current.slotsError).toBe(false);
    });
});

it("asks for extras before the time and looks for times long enough for them", async () => {
    const mount = {
        id: "mount",
        name: "Second mount",
        price_cents: 5000,
        currency: "CAD",
        taxable: true,
        image_url: null,
        description: null,
        in_stock: true,
        addon_for: [],
        duration_min: 30,
    };
    const client: Parameters<typeof usePublicBookingFlow>[0] = {
        getServices: vi.fn().mockResolvedValue({
            business_name: "Demo",
            brand: { logo_url: null, primary: null, tagline: null },
            services: [
                {
                    id: "service",
                    name: "Install",
                    description: null,
                    duration_min: 120,
                    price_cents: 10000,
                    currency: "CAD",
                    deposit_required: false,
                    deposit_amount_cents: 0,
                    taxable: true,
                    image_url: null,
                    kind: "service",
                    category: null,
                    color: null,
                    staff_ids: [],
                },
            ],
            staff: [],
            addons: [mount],
            stripe_account_id: null,
            slug: "demo",
            now: "2026-10-13T17:00:00Z",
            timezone: ZONE,
            policy: null,
            subject: null,
        }),
        getDays: vi.fn().mockResolvedValue([]),
        getSlots: vi.fn().mockResolvedValue([]),
        book: vi.fn(),
        joinWaitlist: vi.fn(),
        getPrograms: vi.fn().mockResolvedValue([]),
        payDeposit: vi.fn(),
    };
    const { result } = renderHook(() => usePublicBookingFlow(client, "demo"));
    await waitFor(() => {
        expect(result.current.page).not.toBeNull();
    });
    act(() => {
        result.current.setService("service");
    });
    expect(result.current.step).toBe("extras");
    expect(result.current.steps.map((x) => x.key)).toEqual([
        "service",
        "extras",
        "time",
        "details",
    ]);
    expect(result.current.visitMinutes).toBe(120);
    act(() => {
        result.current.toggleAddon("mount");
    });
    await waitFor(() => {
        expect(client.getDays).toHaveBeenLastCalledWith(
            "demo",
            expect.objectContaining({ extraMin: 30 }),
        );
    });
    expect(result.current.visitMinutes).toBe(150);
    expect(result.current.barLabel).toBe(
        formatParts([result.current.service?.name ?? "", s.hoursMinutes(2, 30)]),
    );
    expect(addsLabel(mount)).toBe(s.addsTime(s.minutes(30)));
    expect(extraMinutes([mount], { mount: 2 }, "service")).toBe(60);
    expect(extraMinutes([mount], { mount: 2 }, "class")).toBe(0);
    const linked = renderHook(() =>
        usePublicBookingFlow(client, "demo", { itemId: "service" }),
    ).result;
    await waitFor(() => {
        expect(linked.current.step).toBe("extras");
    });
});

async function refusedBooking(code: string) {
    const opening = slot(at(14, 10), "member");
    const client: Parameters<typeof usePublicBookingFlow>[0] = {
        getServices: vi.fn().mockResolvedValue({
            business_name: "Demo",
            brand: { logo_url: null, primary: null, tagline: null },
            services: [
                {
                    id: "service",
                    name: "Visit",
                    description: null,
                    duration_min: 60,
                    price_cents: 1000,
                    currency: "CAD",
                    deposit_required: false,
                    deposit_amount_cents: 0,
                    taxable: true,
                    image_url: null,
                    kind: "service",
                    category: null,
                    color: null,
                    staff_ids: ["member"],
                },
            ],
            staff: [{ id: "member", name: "Sam", title: null, color: null, photo_url: null }],
            addons: [],
            stripe_account_id: null,
            slug: "demo",
            now: "2026-10-13T17:00:00Z",
            timezone: ZONE,
            policy: null,
            subject: null,
        }),
        getDays: vi
            .fn()
            .mockResolvedValue([
                { date: "2026-10-14", count: 1, closed: false, waitlist: 0, reason: null },
            ]),
        getSlots: vi.fn().mockResolvedValue([opening]),
        book: vi
            .fn()
            .mockRejectedValueOnce(Object.assign(new Error("refused"), { status: 409, code }))
            .mockResolvedValue({
                booking_id: "booking",
                status: "confirmed",
                deposit_client_secret: null,
                stripe_account_id: null,
                manage_token: "manage",
                deposit_cents: 0,
            }),
        joinWaitlist: vi.fn(),
        getPrograms: vi.fn().mockResolvedValue([]),
        payDeposit: vi.fn(),
    };
    const { result } = renderHook(() =>
        usePublicBookingFlow(client, "demo", {
            itemId: "service",
            staffId: "member",
            startsAt: opening.starts_at,
        }),
    );
    await waitFor(() => {
        expect(result.current.slot).toEqual(opening);
    });
    act(() => {
        result.current.next();
        result.current.fields.setName("Sam Chen");
        result.current.fields.setPhone("+16045550140");
    });
    expect(result.current.step).toBe("details");
    const slotsBefore = vi.mocked(client.getSlots).mock.calls.length;
    act(() => {
        result.current.next();
    });
    return { client, opening, result, slotsBefore };
}

it.each(["slot_unavailable", "conflict"])("refreshes occupied times (%s)", async (code) => {
    const { client, result, slotsBefore } = await refusedBooking(code);
    await waitFor(() => {
        expect(result.current.error).toBe(s.slotTaken);
    });
    expect(result.current.step).toBe("time");
    expect(result.current.startsAt).toBe("");
    await waitFor(() => {
        expect(vi.mocked(client.getSlots).mock.calls.length).toBeGreaterThan(slotsBefore);
    });
});

it("keeps the chosen time beside a paused business's refusal, since no other would do", async () => {
    const { client, opening, result, slotsBefore } = await refusedBooking("business_unavailable");
    await waitFor(() => {
        expect(result.current.error).toBe(strings.api.businessUnavailable);
    });
    expect(result.current.step).toBe("details");
    expect(result.current.startsAt).toBe(opening.starts_at);
    expect(client.getSlots).toHaveBeenCalledTimes(slotsBefore);
});

const managed = (extra: Record<string, unknown> = {}) => ({
    booking_id: "booking",
    business_name: "Demo",
    brand: { logo_url: null, primary: null, tagline: null },
    slug: "demo",
    client_name: "Pat",
    subject: null,
    subject_name: null,
    service: {
        id: "service",
        name: "Visit",
        description: null,
        duration_min: 60,
        price_cents: 1000,
        currency: "CAD",
        deposit_required: false,
        deposit_amount_cents: 0,
        taxable: true,
        image_url: null,
        kind: "service",
        category: null,
        color: null,
        staff_ids: [],
    },
    staff: { id: "staff", name: "Pat", title: null, color: null },
    starts_at: "2026-10-15T17:00:00Z",
    ends_at: "2026-10-15T18:00:00Z",
    status: "confirmed",
    deposit_cents: 0,
    deposit_status: "none",
    addons: [],
    reschedules_used: 0,
    policy: {
        self_service: true,
        cancel_cutoff_hours: 24,
        reschedule_cutoff_hours: 24,
        max_reschedules: 3,
    },
    now: "2026-10-13T17:00:00Z",
    timezone: ZONE,
    can_move: true,
    can_cancel: true,
    blocked: null,
    blocked_hours: null,
    waitlist_position: null,
    deposit_due: false,
    accepts_card: true,
    ...extra,
});

function manageClient(extra: Record<string, unknown> = {}): Parameters<typeof useManageBooking>[0] {
    return {
        getBooking: vi.fn().mockResolvedValue(managed(extra)),
        getDays: vi.fn().mockResolvedValue([]),
        getSlots: vi.fn().mockResolvedValue([]),
        message: vi.fn(),
        reschedule: vi.fn(),
        cancel: vi.fn(),
        payDeposit: vi.fn(),
    };
}

it("gives the managed visit its own length, add-ons included", async () => {
    const client = manageClient({
        ends_at: "2026-10-15T18:45:00Z",
        addons: [{ name: "Oven", quantity: 1, unit_cents: 4500 }],
    });
    const { result } = renderHook(() => useManageBooking(client, "token"));
    await waitFor(() => {
        expect(result.current.booking).not.toBeNull();
    });
    expect(result.current.visitMinutes).toBe(105);
});

it.each(["days", "slots"])("shows and retries a failed manage %s request", async (failed) => {
    const client = manageClient();
    const request = failed === "days" ? client.getDays : client.getSlots;
    vi.mocked(request).mockRejectedValueOnce(new Error("offline"));
    const { result } = renderHook(() => useManageBooking(client, "token"));
    await waitFor(() => {
        expect(result.current.booking).not.toBeNull();
    });
    act(() => {
        result.current.setMode("move");
    });
    await waitFor(() => {
        expect(result.current.slotsError).toBe(true);
    });
    act(() => {
        result.current.retrySlots();
    });
    await waitFor(() => {
        expect(request).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
        expect(result.current.slotsError).toBe(false);
    });
});

describe("a deposit due on the manage link", () => {
    const m = strings.publicManage;
    const due = { deposit_cents: 2000, deposit_status: "pending", deposit_due: true };

    it("opens the card payment and shows the deposit paid once it goes through", async () => {
        const client = manageClient(due);
        const intent = { client_secret: "pi_1_secret", stripe_account_id: "acct_1" };
        vi.mocked(client.payDeposit).mockResolvedValue(intent);
        const { result } = renderHook(() => useManageBooking(client, "token"));
        await waitFor(() => {
            expect(result.current.booking).not.toBeNull();
        });
        expect(result.current.canPayDeposit).toBe(true);
        expect(result.current.depositLine).toBe(m.depositDueBody(result.current.deposit));
        act(() => {
            result.current.payDeposit(true);
        });
        await waitFor(() => {
            expect(result.current.depositCard).toEqual(intent);
        });
        act(() => {
            result.current.depositPaid();
        });
        expect(result.current.depositCard).toBeNull();
        expect(result.current.hasDeposit).toBe(true);
        expect(result.current.canPayDeposit).toBe(false);
        expect(result.current.depositThanks).toBe(m.depositThanks(result.current.deposit));
    });

    it("shows the deposit paid when Stripe sends the client back, before its event lands", async () => {
        const client = manageClient(due);
        const { result } = renderHook(() =>
            useManageBooking(client, "token", { intent: "pi_1", status: "processing" }),
        );
        await waitFor(() => {
            expect(result.current.depositThanks).toBe(m.depositThanks(result.current.deposit));
        });
        expect(result.current.canPayDeposit).toBe(false);
        expect(result.current.hasDeposit).toBe(true);
    });

    it("says a redirect deposit failed and still offers to pay", async () => {
        const client = manageClient(due);
        const { result } = renderHook(() =>
            useManageBooking(client, "token", { intent: "pi_1", status: "failed" }),
        );
        await waitFor(() => {
            expect(result.current.depositError).toBe(strings.checkout.paymentFailed);
        });
        expect(result.current.canPayDeposit).toBe(true);
    });

    it("offers nothing to pay when the business takes no cards online", async () => {
        const client = manageClient({ ...due, accepts_card: false });
        const { result } = renderHook(() => useManageBooking(client, "token"));
        await waitFor(() => {
            expect(result.current.booking).not.toBeNull();
        });
        expect(result.current.depositDue).toBe(true);
        expect(result.current.canPayDeposit).toBe(false);
        expect(result.current.depositLine).toBe(m.depositOffline(result.current.deposit, "Demo"));
    });

    it("offers nothing to pay on a cancelled visit", async () => {
        const client = manageClient({ ...due, status: "canceled" });
        const { result } = renderHook(() => useManageBooking(client, "token"));
        await waitFor(() => {
            expect(result.current.booking).not.toBeNull();
        });
        expect(result.current.depositDue).toBe(false);
        expect(result.current.canPayDeposit).toBe(false);
    });

    it("words a refusal from its code and reloads the visit", async () => {
        const client = manageClient(due);
        vi.mocked(client.payDeposit).mockRejectedValue(
            Object.assign(new Error("refused"), { status: 409, code: "deposit_not_due" }),
        );
        const { result } = renderHook(() => useManageBooking(client, "token"));
        await waitFor(() => {
            expect(result.current.booking).not.toBeNull();
        });
        vi.mocked(client.getBooking).mockResolvedValue(
            managed({ deposit_cents: 2000, deposit_status: "collected" }),
        );
        act(() => {
            result.current.payDeposit(true);
        });
        await waitFor(() => {
            expect(result.current.depositError).toBe(strings.api.depositNotDue);
        });
        await waitFor(() => {
            expect(result.current.hasDeposit).toBe(true);
        });
        expect(result.current.depositCard).toBeNull();
    });

    it("explains a page without a card key instead of opening a payment", async () => {
        const client = manageClient(due);
        const { result } = renderHook(() => useManageBooking(client, "token"));
        await waitFor(() => {
            expect(result.current.booking).not.toBeNull();
        });
        act(() => {
            result.current.payDeposit(false);
        });
        expect(result.current.depositError).toBe(strings.publicPay.cardNotConfigured);
        expect(client.payDeposit).not.toHaveBeenCalled();
    });
});

describe("changing a visit from the manage link", () => {
    const m = strings.publicManage;
    const loaded = async (extra: Record<string, unknown> = {}) => {
        const client = manageClient(extra);
        const hook = renderHook(() => useManageBooking(client, "token"));
        await waitFor(() => {
            expect(hook.result.current.booking).not.toBeNull();
        });
        return { client, result: hook.result };
    };

    it("counts down the moves left and says when they're used up", async () => {
        expect((await loaded({ reschedules_used: 1 })).result.current.movesLine).toBe(
            m.movesLeft(2),
        );
        const { result } = await loaded({
            reschedules_used: 3,
            can_move: false,
            blocked: "reschedule_limit",
        });
        expect(result.current.movesLine).toBe(m.blocked.reschedule_limit);
        expect(result.current.blocked).toBeNull();
    });

    it("still says the moves are used up when the cancel cut-off is the reason shown", async () => {
        const { result } = await loaded({
            reschedules_used: 3,
            can_move: false,
            can_cancel: false,
            blocked: "cutoff",
            blocked_hours: 24,
        });
        expect(result.current.movesLine).toBe(m.blocked.reschedule_limit);
        expect(result.current.blocked).toBe(m.blocked.cutoff(24));
    });

    it("shows a cancel refused after the page loaded with its reason and the fresh visit", async () => {
        const { client, result } = await loaded();
        vi.mocked(client.cancel).mockRejectedValue(
            Object.assign(new Error("refused"), { status: 409, code: "change_blocked" }),
        );
        vi.mocked(client.getBooking).mockResolvedValue(
            managed({ can_cancel: false, blocked: "cutoff", blocked_hours: 24 }),
        );
        act(() => {
            result.current.confirmCancel();
        });
        await waitFor(() => {
            expect(result.current.error).toBe(m.blocked.cutoff(24));
        });
        expect(result.current.canCancel).toBe(false);
        expect(result.current.mode).not.toBe("canceled");
    });

    it("shows a move refused for the limit as the limit, not as a taken time", async () => {
        const { client, result } = await loaded();
        vi.mocked(client.reschedule).mockRejectedValue(
            Object.assign(new Error("refused"), { status: 409, code: "change_blocked" }),
        );
        vi.mocked(client.getBooking).mockResolvedValue(
            managed({ reschedules_used: 3, can_move: false, blocked: "reschedule_limit" }),
        );
        act(() => {
            result.current.setPick("2026-10-16T17:00:00Z");
        });
        act(() => {
            result.current.confirmMove();
        });
        await waitFor(() => {
            expect(result.current.error).toBe(m.blocked.reschedule_limit);
        });
        expect(result.current.canMove).toBe(false);
    });

    it("says a paused business isn't taking the move, and looks for no other times", async () => {
        const { client, result } = await loaded();
        vi.mocked(client.reschedule).mockRejectedValue(
            Object.assign(new Error("refused"), { status: 409, code: "business_unavailable" }),
        );
        act(() => {
            result.current.setMode("move");
        });
        await waitFor(() => {
            expect(client.getSlots).toHaveBeenCalled();
        });
        act(() => {
            result.current.setPick("2026-10-16T17:00:00Z");
        });
        const searches = vi.mocked(client.getSlots).mock.calls.length;
        act(() => {
            result.current.confirmMove();
        });
        await waitFor(() => {
            expect(result.current.error).toBe(strings.api.businessUnavailable);
        });
        expect(result.current.mode).toBe("move");
        expect(client.getSlots).toHaveBeenCalledTimes(searches);
    });

    it("words a refused move from the refusal's reason, not the visit's first block", async () => {
        const { client, result } = await loaded();
        vi.mocked(client.reschedule).mockRejectedValue(
            Object.assign(new Error("refused"), {
                status: 409,
                code: "change_blocked",
                detail: { reason: "reschedule_limit", hours: null },
            }),
        );
        vi.mocked(client.getBooking).mockResolvedValue(
            managed({ can_move: false, can_cancel: false, blocked: "cutoff", blocked_hours: 48 }),
        );
        act(() => {
            result.current.setPick("2026-10-16T17:00:00Z");
        });
        act(() => {
            result.current.confirmMove();
        });
        await waitFor(() => {
            expect(result.current.error).toBe(m.blocked.reschedule_limit);
        });
        act(() => {
            result.current.confirmMove();
        });
        await waitFor(() => {
            expect(client.reschedule).toHaveBeenCalledTimes(2);
        });
        const [first, again] = vi.mocked(client.reschedule).mock.calls;
        expect(again?.[2]).not.toEqual(first?.[2]);
    });

    it("moves the picked day into a later week, onto its first open day", async () => {
        const { client, result } = await loaded();
        vi.mocked(client.getDays).mockResolvedValue([
            { date: "2026-10-22", count: 0, closed: true, waitlist: 0, reason: null },
            { date: "2026-10-23", count: 3, closed: false, waitlist: 0, reason: null },
        ]);
        act(() => {
            result.current.setMode("move");
        });
        const before = result.current.date;
        act(() => {
            result.current.nextWeek();
        });
        await waitFor(() => {
            expect(result.current.date).toBe("2026-10-23");
        });
        expect(before).not.toBe("2026-10-23");
    });

    it("mentions the deposit moving only when there is one", async () => {
        expect((await loaded()).result.current.movedBody("then")).toBe(m.movedBodyPlain("then"));
        const paid = await loaded({ deposit_cents: 2000, deposit_status: "collected" });
        expect(paid.result.current.movedBody("then")).toBe(m.movedBody("then"));
    });

    it("says a deposit already on its way is going through and offers no second payment", async () => {
        const { result } = await loaded({
            deposit_cents: 2000,
            deposit_status: "pending",
            deposit_due: false,
            deposit_paying: true,
        });
        expect(result.current.canPayDeposit).toBe(false);
        expect(result.current.depositPaidFact).toBe(false);
        expect(result.current.depositLine).toBe(m.depositPaying(result.current.deposit));
        expect(result.current.cancelOutcome).toBe(m.cancelRefund(result.current.deposit));
    });

    it("says the deposit was refunded once the visit is cancelled", async () => {
        const { client, result } = await loaded({
            deposit_cents: 2000,
            deposit_status: "collected",
        });
        vi.mocked(client.cancel).mockResolvedValue({ deposit: "refunded", refund_cents: 2000 });
        act(() => {
            result.current.confirmCancel();
        });
        await waitFor(() => {
            expect(result.current.mode).toBe("canceled");
        });
        expect(result.current.hasDeposit).toBe(false);
        expect(result.current.depositLine).toBe(m.depositRefunded(result.current.deposit));
    });

    it("says a refund still processing on a cancelled visit, not that the deposit is paid", async () => {
        const { result } = await loaded({
            status: "canceled",
            deposit_cents: 2000,
            deposit_status: "collected",
            refund_status: "pending",
            can_move: false,
            can_cancel: false,
        });
        expect(result.current.depositLine).toBe(m.canceledBody(result.current.deposit));
        expect(result.current.refundMessage).toBe(m.refundPending);
        expect(result.current.depositPaidFact).toBe(false);
    });

    it("says a refund failed on a cancelled visit, not that the deposit is paid", async () => {
        const { result } = await loaded({
            status: "canceled",
            deposit_cents: 2000,
            deposit_status: "collected",
            refund_status: "failed",
            can_move: false,
            can_cancel: false,
        });
        expect(result.current.depositLine).toBe(m.refundFailed);
        expect(result.current.depositPaidFact).toBe(false);
    });

    it("keeps saying a refund is processing right after a cancel answers it", async () => {
        const { client, result } = await loaded({
            deposit_cents: 2000,
            deposit_status: "collected",
        });
        vi.mocked(client.cancel).mockResolvedValue({ deposit: "pending", refund_cents: 0 });
        act(() => {
            result.current.confirmCancel();
        });
        await waitFor(() => {
            expect(result.current.mode).toBe("canceled");
        });
        expect(result.current.refundMessage).toBe(m.refundPending);
        expect(result.current.depositLine).toBe(m.canceledBody(result.current.deposit));
    });

    it("promises a refund only if a payment still going through at the cancel lands", async () => {
        const { client, result } = await loaded({
            deposit_cents: 2000,
            deposit_status: "pending",
            deposit_due: false,
            deposit_paying: true,
        });
        vi.mocked(client.cancel).mockResolvedValue({ deposit: "paying", refund_cents: 0 });
        act(() => {
            result.current.confirmCancel();
        });
        await waitFor(() => {
            expect(result.current.mode).toBe("canceled");
        });
        const paying = m.canceledPaying(result.current.deposit);
        expect(result.current.refundMessage).toBe(paying);
        expect(result.current.depositLine).toBe(paying);
        expect(result.current.depositPaying).toBe(false);
        const reloaded = await loaded({
            status: "canceled",
            deposit_cents: 2000,
            deposit_status: "none",
            deposit_paying: true,
            can_move: false,
            can_cancel: false,
        });
        expect(reloaded.result.current.depositLine).toBe(paying);
    });

    it("sends a client to the business for a deposit a cancel didn't refund", async () => {
        const { client, result } = await loaded({
            deposit_cents: 2000,
            deposit_status: "collected",
        });
        vi.mocked(client.cancel).mockResolvedValue({ deposit: "kept", refund_cents: 0 });
        act(() => {
            result.current.confirmCancel();
        });
        await waitFor(() => {
            expect(result.current.mode).toBe("canceled");
        });
        const kept = m.depositKept(result.current.deposit, "Demo");
        expect(result.current.refundMessage).toBe(kept);
        expect(result.current.depositLine).toBe(kept);
        const reloaded = await loaded({
            status: "canceled",
            deposit_cents: 2000,
            deposit_status: "collected",
            can_move: false,
            can_cancel: false,
        });
        expect(reloaded.result.current.depositLine).toBe(kept);
    });

    it("tells a client the business kept the deposit of a visit it canceled or marked missed", async () => {
        for (const status of ["canceled", "no_show"]) {
            const { result } = await loaded({
                status,
                deposit_cents: 2000,
                deposit_status: "forfeited",
                can_move: false,
                can_cancel: false,
            });
            const kept = m.depositForfeited(result.current.deposit, "Demo");
            expect(result.current.depositLine).toBe(kept);
            expect(result.current.depositLine).not.toBe(m.cancelNoDeposit);
        }
    });

    it("doesn't promise to refund a deposit already applied to the bill", async () => {
        const { result } = await loaded({ deposit_cents: 2000, deposit_status: "applied" });
        const applied = m.cancelApplied(result.current.deposit, "Demo");
        expect(result.current.cancelOutcome).toBe(applied);
        expect(result.current.depositLine).toBe(m.depositPaid(result.current.deposit));
        const canceled = await loaded({
            status: "canceled",
            deposit_cents: 2000,
            deposit_status: "applied",
            can_move: false,
            can_cancel: false,
        });
        expect(canceled.result.current.depositLine).toBe(applied);
        expect(canceled.result.current.refundMessage).toBe(applied);
    });

    it("labels a request the business hasn't confirmed and a visit that already happened", async () => {
        const request = await loaded({ status: "pending" });
        expect(request.result.current.labels.title).toBe(m.requestLabel);
        expect(request.result.current.requestLine).toBe(m.requestLine("Demo"));
        const past = await loaded({ status: "completed", can_move: false, can_cancel: false });
        expect(past.result.current.labels.title).toBe(m.pastLabel);
        expect(past.result.current.movesLine).toBeNull();
    });
});

describe("detailErrors", () => {
    const filled = {
        name: "Robin",
        phone: "+16045550143",
        subjectName: "",
        subjectAddress: "",
    };

    it("keeps a name within what the booking page accepts", () => {
        expect(detailErrors({ ...filled, name: "R".repeat(200) }, null, false).name).toBeNull();
        expect(detailErrors({ ...filled, name: "R".repeat(201) }, null, false).name).toBe(
            s.nameTooLong(200),
        );
    });

    it("asks for the subject only when the business books one", () => {
        expect(detailErrors(filled, null, false).subject).toBeNull();
        expect(detailErrors(filled, "pet", false).subject).toBe(s.subjectRequired("pet"));
        expect(detailErrors({ ...filled, subjectName: "Pepper" }, "pet", false).subject).toBeNull();
    });

    it("keeps a pet's name within what the booking page accepts", () => {
        const named = (subjectName: string) => ({ ...filled, subjectName });
        expect(detailErrors(named("P".repeat(200)), "pet", false).subject).toBeNull();
        expect(detailErrors(named("P".repeat(201)), "pet", false).subject).toBe(
            strings.subjects.tooLong(200),
        );
    });

    it("asks a property business for a new property's address", () => {
        const named = { ...filled, subjectName: "Cottage" };
        expect(detailErrors(named, "property", false).address).toBe(s.addressRequired("property"));
        expect(detailErrors(named, "site", false).address).toBe(s.addressRequired("site"));
        expect(detailErrors(named, "vehicle", false).address).toBe(s.addressRequired("vehicle"));
        expect(detailErrors(named, "property", true).address).toBeNull();
        expect(detailErrors(named, "student", false).address).toBeNull();
        expect(
            detailErrors({ ...named, subjectAddress: "4 Elm Rd" }, "property", false).address,
        ).toBeNull();
    });
});

describe("visitAddress", () => {
    it("goes to a property's or site's own address, else the business's", () => {
        expect(visitAddress("site", { address: " 880 Douglas St " }, "1 Main St")).toBe(
            "880 Douglas St",
        );
        expect(visitAddress("property", { address: "" }, "1 Main St")).toBe("1 Main St");
        expect(visitAddress("pet", { address: "880 Douglas St" }, "1 Main St")).toBe("1 Main St");
        expect(visitAddress("site", null, null)).toBeNull();
        expect(visitAddress("vehicle", { address: "1200 Fort St" }, "1 Main St")).toBe(
            "1200 Fort St",
        );
        expect(mapsUrl("880 Douglas St, Victoria")).toBe(
            "https://www.google.com/maps/search/?api=1&query=880%20Douglas%20St%2C%20Victoria",
        );
    });
});

describe("the booking tax note", () => {
    const page = (extra: Record<string, unknown>, taxable = true) => ({
        getServices: vi.fn().mockResolvedValue({
            business_name: "Demo",
            brand: { logo_url: null, primary: null, tagline: null },
            services: [
                {
                    id: "service",
                    name: "Visit",
                    description: null,
                    duration_min: 60,
                    price_cents: 1000,
                    currency: "CAD",
                    deposit_required: false,
                    deposit_amount_cents: 0,
                    taxable,
                    image_url: null,
                    kind: "service",
                    category: null,
                    color: null,
                    staff_ids: [],
                },
            ],
            staff: [],
            addons: [],
            stripe_account_id: null,
            slug: "demo",
            now: "2026-10-13T17:00:00Z",
            timezone: "America/Vancouver",
            policy: null,
            charges_tax: true,
            tax_starts_on: null,
            subject: null,
            ...extra,
        }),
        getDays: vi.fn().mockResolvedValue([]),
        getSlots: vi.fn().mockResolvedValue([]),
        book: vi.fn(),
        joinWaitlist: vi.fn(),
        getPrograms: vi.fn().mockResolvedValue([]),
        payDeposit: vi.fn(),
    });
    const note = async (client: ReturnType<typeof page>): Promise<string | null> => {
        const { result } = renderHook(() =>
            usePublicBookingFlow(client, "demo", { itemId: "service" }),
        );
        await waitFor(() => {
            expect(result.current.page).not.toBeNull();
        });
        return result.current.taxNote;
    };

    it("shows only for a taxable visit from a registered business", async () => {
        expect(await note(page({}))).toBe(strings.publicBooking.taxNote);
        expect(await note(page({ charges_tax: false }))).toBeNull();
        expect(await note(page({}, false))).toBeNull();
    });

    it("follows the visit's day when registration starts later", async () => {
        const client = page({ tax_starts_on: "2026-11-01" });
        const opening = {
            starts_at: "2026-11-02T17:00:00Z",
            ends_at: "2026-11-02T18:00:00Z",
            staff_id: "st",
        };
        client.getSlots.mockResolvedValue([opening]);
        const { result } = renderHook(() =>
            usePublicBookingFlow(client, "demo", {
                itemId: "service",
                startsAt: opening.starts_at,
            }),
        );
        await waitFor(() => {
            expect(result.current.taxNote).toBe(strings.publicBooking.taxNote);
        });
        expect(await note(page({ tax_starts_on: "2026-10-01" }))).toBe(
            strings.publicBooking.taxNote,
        );
        expect(await note(page({ tax_starts_on: "2026-11-01" }))).toBeNull();
    });
});

describe("a reload on the deposit step", () => {
    const visit = { starts_at: "2026-10-15T17:00:00.000Z", ends_at: "2026-10-15T19:00:00.000Z" };
    const draft = {
        itemId: "groom",
        staffId: "member",
        startsAt: visit.starts_at,
        name: "Sam Chen",
        phone: "2505550140",
        held: JSON.stringify({
            result: {
                booking_id: "booking",
                status: "pending",
                manage_token: "manage",
                deposit_cents: 2750,
                deposit_client_secret: "pi_old_secret",
                stripe_account_id: "acct_1",
                waitlist_position: null,
            },
            slot: { ...visit, staff_id: "member" },
        }),
    };
    const storage = () => {
        const data = new Map([["connect-booking:demo", JSON.stringify(draft)]]);
        return {
            data,
            getItem: (k: string) => data.get(k) ?? null,
            setItem: (k: string, v: string) => {
                data.set(k, v);
            },
            removeItem: (k: string) => {
                data.delete(k);
            },
        };
    };
    const client = (
        payDeposit: Parameters<typeof usePublicBookingFlow>[0]["payDeposit"],
    ): Parameters<typeof usePublicBookingFlow>[0] => ({
        getServices: vi.fn().mockResolvedValue({
            business_name: "Demo",
            brand: { logo_url: null, primary: null, tagline: null },
            services: [
                {
                    id: "groom",
                    name: "Groom",
                    description: null,
                    duration_min: 120,
                    price_cents: 11000,
                    currency: "CAD",
                    deposit_required: true,
                    deposit_amount_cents: 2750,
                    taxable: true,
                    image_url: null,
                    kind: "service",
                    category: null,
                    color: null,
                    staff_ids: ["member"],
                },
            ],
            staff: [{ id: "member", name: "Sam", title: null, color: null, photo_url: null }],
            addons: [],
            stripe_account_id: "acct_1",
            slug: "demo",
            now: "2026-10-13T17:00:00Z",
            timezone: ZONE,
            policy: null,
            subject: null,
        }),
        getDays: vi.fn().mockResolvedValue([]),
        // the held visit's own time is taken now, so it is never offered again
        getSlots: vi.fn().mockResolvedValue([]),
        book: vi.fn(),
        joinWaitlist: vi.fn(),
        getPrograms: vi.fn().mockResolvedValue([]),
        payDeposit,
    });
    // the flow loads through the client it is given, so each render must pass the same one
    const mount = (
        api: Parameters<typeof usePublicBookingFlow>[0],
        kept: ReturnType<typeof storage> = storage(),
    ) => renderHook(() => usePublicBookingFlow(api, "demo", { storage: kept }));

    it("goes back to paying for the held visit with a fresh card form", async () => {
        const pay = vi
            .fn()
            .mockResolvedValue({ client_secret: "pi_fresh", stripe_account_id: "acct_1" });
        const { result } = mount(client(pay));
        await waitFor(() => {
            expect(result.current.result?.deposit_client_secret).toBe("pi_fresh");
        });
        expect(pay).toHaveBeenCalledWith("manage");
        expect(result.current.step).toBe("pay");
        expect(result.current.slot?.starts_at).toBe(visit.starts_at);
        expect(result.current.fields.name).toBe("Sam Chen");
    });

    it("shows the confirmation when Stripe sends the client back paid", async () => {
        const pay = vi.fn();
        const once = client(pay);
        const kept = storage();
        const { result } = renderHook(() =>
            usePublicBookingFlow(once, "demo", {
                storage: kept,
                returned: { intent: "pi_old", status: "succeeded" },
            }),
        );
        await waitFor(() => {
            expect(result.current.step).toBe("done");
        });
        expect(pay).not.toHaveBeenCalled();
        expect(result.current.slot?.starts_at).toBe(visit.starts_at);
    });

    it("shows the confirmation when the deposit went through before the reload", async () => {
        const paid = Object.assign(new Error("paid"), { status: 409, code: "deposit_not_due" });
        const { result } = mount(client(vi.fn().mockRejectedValue(paid)));
        await waitFor(() => {
            expect(result.current.step).toBe("done");
        });
    });

    it("shows the confirmation when the paid deposit is still settling after the reload", async () => {
        const settling = Object.assign(new Error("settling"), {
            status: 409,
            code: "deposit_in_progress",
        });
        const { result } = mount(client(vi.fn().mockRejectedValue(settling)));
        await waitFor(() => {
            expect(result.current.step).toBe("done");
        });
        expect(result.current.error).toBeNull();
    });

    it("says the hold ended and asks for a new time once the visit was released", async () => {
        const gone = Object.assign(new Error("gone"), { status: 404, code: "not_found" });
        const { result } = mount(client(vi.fn().mockRejectedValue(gone)));
        await waitFor(() => {
            expect(result.current.error).toBe(s.resumeFailed);
        });
        expect(result.current.step).toBe("time");
        expect(result.current.result).toBeNull();
        expect(result.current.fields.name).toBe("Sam Chen");
    });

    it("asks for a new time, never a paid confirmation, once staff or the reaper cancel the hold", async () => {
        const closed = Object.assign(new Error("closed"), { status: 409, code: "booking_closed" });
        const freed = client(vi.fn().mockRejectedValue(closed));
        freed.getSlots = vi
            .fn()
            .mockResolvedValue([{ ...visit, staff_id: "member", waitlist: false }]);
        const { result } = mount(freed);
        await waitFor(() => {
            expect(result.current.error).toBe(s.resumeFailed);
        });
        await waitFor(() => {
            expect(result.current.slots).toHaveLength(1);
        });
        expect(result.current.step).toBe("time");
        expect(result.current.slot).toBeNull();
        expect(result.current.result).toBeNull();
    });

    it("keeps the hold when the payment can't open for a reason that doesn't end the visit", async () => {
        const off = Object.assign(new Error("off"), {
            status: 409,
            code: "card_payments_unavailable",
        });
        const { result } = mount(client(vi.fn().mockRejectedValue(off)));
        await waitFor(() => {
            expect(result.current.error).toBe(s.resumeRetry);
        });
        expect(result.current.step).toBe("pay");
        expect(result.current.result?.manage_token).toBe("manage");
        expect(result.current.retryPay).not.toBeNull();
    });

    it("keeps the held visit on the payment step while the server is busy, and opens it on retry", async () => {
        const busy = Object.assign(new Error("busy"), { status: 429, code: "too_many_requests" });
        const pay = vi
            .fn()
            .mockRejectedValueOnce(busy)
            .mockResolvedValue({ client_secret: "pi_fresh", stripe_account_id: "acct_1" });
        const saved = storage();
        const stable = client(pay);
        const { result } = mount(stable, saved);
        await waitFor(() => {
            expect(result.current.error).toBe(s.resumeRetry);
        });
        expect(result.current.step).toBe("pay");
        expect(result.current.result?.manage_token).toBe("manage");
        expect(saved.getItem("connect-booking:demo")).toContain('"held"');
        act(() => {
            result.current.retryPay?.();
        });
        await waitFor(() => {
            expect(result.current.result?.deposit_client_secret).toBe("pi_fresh");
        });
        expect(pay).toHaveBeenCalledTimes(2);
        expect(result.current.error).toBeNull();
        expect(result.current.retryPay).toBeNull();
    });

    it("keeps nothing once the deposit is paid", async () => {
        const pay = vi
            .fn()
            .mockResolvedValue({ client_secret: "pi_fresh", stripe_account_id: "acct_1" });
        const saved = storage();
        const { result } = mount(client(pay), saved);
        await waitFor(() => {
            expect(result.current.result?.deposit_client_secret).toBe("pi_fresh");
        });
        act(() => {
            result.current.paid();
        });
        await waitFor(() => {
            expect(saved.data.has("connect-booking:demo")).toBe(false);
        });
    });
});

it("names each member's title beside them, and nothing beside anyone available or a blank title", async () => {
    const client: Parameters<typeof usePublicBookingFlow>[0] = {
        getServices: vi.fn().mockResolvedValue({
            business_name: "Demo",
            brand: { logo_url: null, primary: null, tagline: null },
            services: [
                {
                    id: "service",
                    name: "Visit",
                    description: null,
                    duration_min: 60,
                    price_cents: 1000,
                    currency: "CAD",
                    deposit_required: false,
                    deposit_amount_cents: 0,
                    taxable: true,
                    image_url: null,
                    kind: "service",
                    category: null,
                    color: null,
                    staff_ids: ["st_lead", "st_new", "st_blank"],
                },
            ],
            staff: [
                { id: "st_lead", name: "Ana Lead", title: "Senior Groomer", color: null },
                { id: "st_new", name: "Ben New", title: null, color: null },
                { id: "st_blank", name: "Cy Blank", title: "  ", color: null },
            ],
            addons: [],
            stripe_account_id: null,
            slug: "demo",
            now: "2026-10-13T17:00:00Z",
            timezone: ZONE,
            policy: null,
            subject: null,
        }),
        getDays: vi.fn().mockResolvedValue([]),
        getSlots: vi.fn().mockResolvedValue([]),
        book: vi.fn(),
        joinWaitlist: vi.fn(),
        getPrograms: vi.fn().mockResolvedValue([]),
        payDeposit: vi.fn(),
    };
    const { result } = renderHook(() =>
        usePublicBookingFlow(client, "demo", { itemId: "service" }),
    );
    await waitFor(() => {
        expect(result.current.staffOptions).toHaveLength(4);
    });
    expect(result.current.staffOptions.map((o) => [o.id, o.hint])).toEqual([
        ["any", undefined],
        ["st_lead", "Senior Groomer"],
        ["st_new", undefined],
        ["st_blank", undefined],
    ]);
});

it("titles a program by its whole run and daily hours, since every day is booked together", async () => {
    const days = [17, 18, 19].map((day) => ({
        starts_at: at(day, 16).toISOString(),
        ends_at: at(day, 17).toISOString(),
    }));
    const client: Parameters<typeof usePublicBookingFlow>[0] = {
        getServices: vi.fn().mockResolvedValue({
            business_name: "Demo",
            brand: { logo_url: null, primary: null, tagline: null },
            services: [
                {
                    id: "camp",
                    name: "Agility camp",
                    description: null,
                    duration_min: 60,
                    price_cents: 12000,
                    currency: "CAD",
                    deposit_required: false,
                    deposit_amount_cents: 0,
                    taxable: true,
                    image_url: null,
                    kind: "class",
                    category: null,
                    color: null,
                    staff_ids: [],
                    session_count: 3,
                },
            ],
            staff: [],
            addons: [],
            stripe_account_id: null,
            slug: "demo",
            now: "2026-10-13T17:00:00Z",
            timezone: ZONE,
            policy: null,
            subject: null,
        }),
        getDays: vi.fn().mockResolvedValue([]),
        getSlots: vi.fn().mockResolvedValue([]),
        book: vi.fn(),
        joinWaitlist: vi.fn(),
        getPrograms: vi
            .fn()
            .mockResolvedValue([
                { starts_at: days[0]?.starts_at, staff_id: "st_lead", days, seats_left: 6 },
            ]),
        payDeposit: vi.fn(),
    };
    const { result } = renderHook(() => usePublicBookingFlow(client, "demo", { itemId: "camp" }));
    await waitFor(() => {
        expect(result.current.programs).toHaveLength(1);
    });
    act(() => {
        result.current.pickSlot(at(17, 16).toISOString());
    });
    const run = s.programDates(formatFullDate(at(17, 16), ZONE), formatFullDate(at(19, 16), ZONE));
    expect(result.current.when).toBe(run);
    expect(result.current.whenTitle).toBe(
        formatParts([run, formatTimeRange(at(17, 16), at(17, 17), ZONE)]),
    );
});
