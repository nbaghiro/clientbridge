// @vitest-environment happy-dom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ApiLike } from "../api";
import { strings } from "../strings";
import { type BookingActions, type ScheduleEvent, useBookingActions } from "./bookings";

afterEach(cleanup);

const replica = vi.hoisted((): { heldCents: number | null } => ({ heldCents: null }));

vi.mock("../hooks", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../hooks")>()),
    useBusinessQuery: (sql: string) => ({
        data:
            sql.includes("a.category = 'deposit'") && replica.heldCents !== null
                ? [{ cents: replica.heldCents }]
                : [],
        isLoading: false,
        error: null,
    }),
}));

afterEach(() => {
    replica.heldCents = null;
});

const s = strings.bookings;
const NOW = new Date("2026-10-13T17:00:00Z");

const visit = (status: string, depositDispute: string | null = null): ScheduleEvent =>
    ({
        bookingId: "bk_1",
        status,
        start: new Date("2026-10-20T17:00:00Z"),
        depositRequired: true,
        depositStatus: "collected",
        depositAmountCents: 2750,
        depositDispute,
    }) as unknown as ScheduleEvent;

function api(patch: ApiLike["patch"]): ApiLike {
    return { get: vi.fn(), getText: vi.fn(), post: vi.fn(), patch, delete: vi.fn() };
}

it("waits for this device to hear of an approval before offering the visit's next actions", async () => {
    const patch = vi.fn().mockResolvedValue({});
    const { result, rerender } = renderHook<BookingActions, { event: ScheduleEvent | null }>(
        ({ event }) => useBookingActions(api(patch), event, NOW),
        { initialProps: { event: visit("pending") } },
    );
    expect(result.current.canApprove).toBe(true);
    act(() => {
        result.current.run("approve");
    });
    await waitFor(() => {
        expect(result.current.settling).toBe(s.settling);
    });
    expect(patch).toHaveBeenCalledWith("/v1/bookings/bk_1", { status: "confirmed" });
    expect(result.current.canApprove || result.current.canDecline).toBe(false);

    rerender({ event: visit("confirmed") });

    expect(result.current.settling).toBeNull();
    expect(result.current.canCancel).toBe(true);
});

it("says a declined request is done once it leaves this device's schedule", async () => {
    const patch = vi.fn().mockResolvedValue({});
    const { result, rerender } = renderHook<BookingActions, { event: ScheduleEvent | null }>(
        ({ event }) => useBookingActions(api(patch), event, NOW),
        { initialProps: { event: visit("pending") } },
    );
    expect(result.current.declineNote).toBe(s.declineRefund("$27.50"));
    act(() => {
        result.current.run("decline");
    });
    await waitFor(() => {
        expect(result.current.settling).toBe(s.settling);
    });
    expect(patch).toHaveBeenCalledWith("/v1/bookings/bk_1", { status: "canceled" });

    rerender({ event: null });

    expect(result.current.outcome).toBe(s.declinedDone);
});

it("says a staff cancel keeps only what the visit's bill left of the deposit", () => {
    const patch = vi.fn().mockResolvedValue({});
    const whole = renderHook(() => useBookingActions(api(patch), visit("confirmed"), NOW));
    expect(whole.result.current.cancelNote).toBe(s.cancelKept("$27.50"));
    replica.heldCents = 1250;
    const rest = renderHook(() => useBookingActions(api(patch), visit("confirmed"), NOW));
    expect(rest.result.current.cancelNote).toBe(s.cancelKept("$12.50"));
});

it("says a deposit the client's bank disputes is left to the dispute, not kept or refunded", () => {
    replica.heldCents = 1250;
    const patch = vi.fn().mockResolvedValue({});
    const open = renderHook(() =>
        useBookingActions(api(patch), visit("pending", "under_review"), NOW),
    );
    expect(open.result.current.cancelNote).toBe(s.depositDisputed("$27.50"));
    expect(open.result.current.declineNote).toBe(s.depositDisputed("$27.50"));
    expect(open.result.current.noShowNote).toBe(s.depositDisputed("$27.50"));
    const lost = renderHook(() => useBookingActions(api(patch), visit("pending", "lost"), NOW));
    expect(lost.result.current.cancelNote).toBe(s.depositDisputeLost("$27.50"));
    expect(lost.result.current.declineNote).toBe(s.depositDisputeLost("$27.50"));
    expect(lost.result.current.noShowNote).toBe(s.depositDisputeLost("$27.50"));
    const won = renderHook(() => useBookingActions(api(patch), visit("pending", "won"), NOW));
    expect(won.result.current.declineNote).toBe(s.declineRefund("$27.50"));
});
