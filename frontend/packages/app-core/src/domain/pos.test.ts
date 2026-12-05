// @vitest-environment happy-dom
import { act, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

import type { ApiLike } from "../api";
import { BusinessZoneContext } from "../datetime";
import { strings } from "../strings";
import { BUSINESS_CURRENCY, formatMoney } from "../format";
import { allocate, discountCents, withMemberDiscount } from "./billing";
import { ratesOn } from "./taxes";
import {
    discountFrom,
    discountLabel,
    nextPickupStatus,
    paidWith,
    pickupOrder,
    previewDiscount,
    issuedSale,
    priceSale,
    type CheckoutVisit,
    type OrderOut,
    type SaleLine,
    saleStatus,
    saleTotalLines,
    tipBody,
    tipCentsFor,
    tipShares,
    useDiscountEditor,
    useSale,
    useTerminalConnection,
    useVisitCover,
} from "./pos";
import { saleNumber } from "./printing";

vi.mock("../hooks", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../hooks")>()),
    useBusinessQuery: () => ({ data: [] }),
}));

const ZONE = "America/Vancouver";

describe("the pickup queue", () => {
    const now = new Date("2026-10-06T16:00:00Z");
    const order = {
        id: "ord_1",
        client_id: "cl_1",
        client_name: null,
        phone: "+12505550201",
        pickup_status: "ready" as const,
        total_cents: 4800,
        created_at: "2026-10-03T16:00:00Z",
        ready_at: "2026-10-05T17:00:00Z",
        picked_up_at: null,
    };
    const lines = [
        {
            id: "ln_1",
            order_id: "ord_1",
            item_id: "it_1",
            description: "Brush",
            quantity: 2,
            unit_amount_cents: 2400,
            item_color: null,
        },
        {
            id: "ln_2",
            order_id: "ord_2",
            item_id: "it_2",
            description: "Other",
            quantity: 1,
            unit_amount_cents: 100,
            item_color: null,
        },
    ];

    it("moves an order forward only", () => {
        expect(nextPickupStatus("unfulfilled")).toBe("preparing");
        expect(nextPickupStatus("preparing")).toBe("ready");
        expect(nextPickupStatus("ready")).toBe("picked_up");
        expect(nextPickupStatus("picked_up")).toBeNull();
    });

    it("shapes an order for the board: its lines, contact and how long it has waited", () => {
        const view = pickupOrder(order, lines, now, ZONE);
        expect(view).toMatchObject({
            clientName: "Guest",
            statusLabel: "Ready",
            intent: "accent",
            itemsLabel: "2 items",
            total: "$48.00",
            contact: "(250) 555-0201",
            waiting: "Waiting 1 day",
        });
        expect(view.lines.map((l) => l.name)).toEqual(["Brush"]);
        expect(view.when).toMatch(/^Ready since Yesterday/);
    });
});

const RATES = ratesOn("BC", "2026-07-01");

function line(
    key: string,
    cents: number,
    taxClass: string,
    extra: Partial<SaleLine> = {},
): SaleLine {
    return {
        key,
        itemId: key,
        kind: "service",
        description: key,
        unitAmountCents: cents,
        quantity: 1,
        taxClass,
        staffId: null,
        bookingId: null,
        color: null,
        imageFileId: null,
        discount: null,
        ...extra,
    };
}

describe("allocate", () => {
    it("splits whole cents by weight, largest remainder first, and always adds up", () => {
        expect(allocate(500, [6750, 2400])).toEqual([369, 131]);
        expect(allocate(1298, [6381, 2269])).toEqual([958, 340]);
        expect(allocate(100, [1, 1, 1])).toEqual([34, 33, 33]);
        expect(allocate(0, [5, 5])).toEqual([0, 0]);
        expect(allocate(10, [0, 0])).toEqual([0, 0]);
    });
});

describe("priceSale", () => {
    const groom = line("groom", 7500, "federal_only", {
        staffId: "st_diego",
        discount: { kind: "percent", value: 10, reason: "Loyalty" },
    });
    const shampoo = line("shampoo", 2400, "standard", { kind: "product", staffId: "st_owner" });

    it("takes line discounts, shares the sale discount by value and taxes each line on its net", () => {
        const sale = priceSale(
            [groom, shampoo],
            { kind: "amount", value: 500, reason: "Wait" },
            RATES,
            true,
            { kind: "percent", pct: 15 },
            1875,
        );
        expect(sale.lines.map((l) => l.netCents)).toEqual([6381, 2269]);
        expect(sale.totals.subtotalCents).toBe(8650);
        expect(sale.totals.taxes.map((t) => [t.code, t.cents])).toEqual([
            ["GST", 432],
            ["PST", 159],
        ]);
        expect(sale.totals.tipCents).toBe(1298);
        expect(sale.totals.totalCents).toBe(8650 + 591 + 1298);
        expect(sale.totals.dueCents).toBe(8650 + 591 + 1298 - 1875);
        expect(saleTotalLines(sale.totals).map((r) => r.key)).toEqual([
            "gross",
            "lineDisc",
            "saleDisc",
            "subtotal",
            "GST",
            "PST",
            "tip",
            "total",
            "deposit",
            "due",
        ]);
        expect(
            tipShares(sale.lines, sale.totals.tipCents, "byService", null, [], {}).map((t) => [
                t.staffId,
                t.cents,
            ]),
        ).toEqual([
            ["st_diego", 958],
            ["st_owner", 340],
        ]);
        expect(tipShares(sale.lines, 1298, "one", "st_priya", [], {}).map((t) => t.cents)).toEqual([
            1298,
        ]);
    });

    it("shares a visit's part of the tip evenly with its crew, as the server does", () => {
        const visit = line("visit", 10000, "federal_only", {
            staffId: "st_diego",
            bookingId: "bk_crew",
        });
        const sale = priceSale([visit, shampoo], null, RATES, true, { kind: "percent", pct: 20 });
        const crews = { bk_crew: { leadId: "st_diego", helperIds: ["st_priya"] } };
        expect(
            tipShares(sale.lines, 2001, "byService", null, [], crews).map((t) => [
                t.staffId,
                t.cents,
            ]),
        ).toEqual([
            ["st_diego", 807],
            ["st_priya", 807],
            ["st_owner", 387],
        ]);
        const unstaffed = { ...sale.lines[0], staffId: null } as (typeof sale.lines)[number];
        expect(
            tipShares([unstaffed], 1000, "byService", null, [], crews).map((t) => t.cents),
        ).toEqual([500, 500]);
        const reassigned = { bk_crew: { leadId: "st_alex", helperIds: ["st_priya"] } };
        expect(
            tipShares(sale.lines, 2000, "byService", null, [], reassigned).map((t) => t.staffId),
        ).toEqual(["st_diego", "st_owner"]);
    });

    it("names who gets the tip only when the desk picks one person", () => {
        expect(tipBody(1500, "byService", "st_diego")).toEqual({
            tip_cents: 1500,
            tip_split: null,
        });
        expect(tipBody(1500, "one", "st_priya")).toEqual({
            tip_cents: 1500,
            tip_split: [{ staff_id: "st_priya", cents: 1500 }],
        });
        expect(tipBody(1500, "one", null)).toEqual({ tip_cents: 1500, tip_split: null });
        expect(tipBody(0, "one", "st_priya")).toEqual({ tip_cents: 0, tip_split: null });
    });

    it("collects no tax for a small supplier and caps an amount discount at the line", () => {
        const sale = priceSale(
            [
                line("a", 1000, "standard", {
                    discount: { kind: "amount", value: 5000, reason: null },
                }),
            ],
            null,
            RATES,
            false,
            { kind: "none" },
        );
        expect([sale.totals.subtotalCents, sale.totals.taxCents]).toEqual([0, 0]);
        expect(discountCents(999, { kind: "percent", value: 50, reason: null })).toBe(500);
    });

    it("previews what a discount takes off and its tax change", () => {
        const preview = previewDiscount([groom, shampoo], null, RATES, true, {
            scope: "sale",
            lineKeys: [],
            discount: { kind: "percent", value: 20, reason: "x" },
        });
        expect(preview.offCents).toBeGreaterThan(0);
        expect(preview.taxChangeCents).toBeLessThan(0);
        const cleared = previewDiscount([groom], null, RATES, true, {
            scope: "lines",
            lineKeys: ["groom"],
            discount: null,
        });
        expect([cleared.offCents, cleared.taxChangeCents]).toEqual([-750, 37]);
    });
});

describe("sale discounts, tips and status", () => {
    it("reads a stored discount only when its kind and value make sense", () => {
        expect(discountFrom("percent", 10, "Loyalty")).toEqual({
            kind: "percent",
            value: 10,
            reason: "Loyalty",
        });
        expect(discountFrom("amount", 500, null)).toEqual({
            kind: "amount",
            value: 500,
            reason: null,
        });
        expect(discountFrom("amount", 0, null)).toBeNull();
        expect(discountFrom("amount", -100, null)).toBeNull();
        expect(discountFrom("percent", null, null)).toBeNull();
        expect(discountFrom("bogus", 10, null)).toBeNull();
        expect(discountFrom(null, 10, null)).toBeNull();
    });

    it("labels a percent as a whole percentage and an amount as money", () => {
        expect(discountLabel({ kind: "percent", value: 15, reason: null })).toBe("15%");
        expect(discountLabel({ kind: "amount", value: 1250, reason: null })).toBe("$12.50");
        expect(discountLabel({ kind: "amount", value: 5, reason: null })).toBe("$0.05");
    });

    it("works a tip out on the pre-tax subtotal, rounding half cents up", () => {
        expect(tipCentsFor({ kind: "percent", pct: 15 }, 8650)).toBe(1298);
        expect(tipCentsFor({ kind: "percent", pct: 18 }, 1000)).toBe(180);
        expect(tipCentsFor({ kind: "percent", pct: 20 }, 0)).toBe(0);
        expect(tipCentsFor({ kind: "custom", cents: 300 }, 8650)).toBe(300);
        expect(tipCentsFor({ kind: "custom", cents: -50 }, 8650)).toBe(0);
        expect(tipCentsFor({ kind: "none" }, 8650)).toBe(0);
    });

    it("numbers a sale and reads its status off the ledger status and refunds", () => {
        expect(saleNumber(42)).toBe("S-42");
        expect(saleNumber(1044)).toBe("S-1044");
        expect(saleNumber(null)).toBe("");
        const sale = (status: string, refunded_cents = 0, dispute_lost = 0) =>
            saleStatus({ status, refunded_cents, dispute_lost });
        expect(sale("paid")).toBe("paid");
        expect(sale("paid", 1)).toBe("partly_refunded");
        expect(sale("refunded", 4800)).toBe("refunded");
        expect(sale("refunded", 0, 1)).toBe("dispute_lost");
        expect(sale("paid", 1, 1)).toBe("dispute_lost");
        expect(sale("void")).toBe("void");
        expect(sale("open")).toBe("open");
        expect(sale("unknown")).toBe("open");
    });
});

describe("issuedSale", () => {
    it("shows a completed sale as issued, whatever today's rates are", () => {
        // sold in Nova Scotia on March 31, 2025, at 15% HST; the rate is 14% now
        const sold = ratesOn("NS", "2025-03-31");
        const groom = { ...line("groom", 10000, "standard"), taxAmountCents: 1500 };
        const sale = issuedSale([groom], null, sold, 200, [{ code: "HST", cents: 1500 }], {
            subtotalCents: 10000,
            taxCents: 1500,
            totalCents: 11500,
        });
        expect(sale.lines.map((l) => l.taxCents)).toEqual([1500]);
        expect(sale.totals.taxes.map((t) => [t.label, t.cents])).toEqual([["HST 15%", 1500]]);
        expect(sale.totals.taxCents).toBe(1500);
        expect(sale.totals.totalCents).toBe(11500 + 200);
        expect(sale.totals.dueCents).toBe(sale.totals.totalCents);
    });

    it("reads a small supplier's untaxed sale as untaxed", () => {
        const groom = { ...line("groom", 10000, "standard"), taxAmountCents: 0 };
        const sale = issuedSale([groom], null, ratesOn("BC", "2026-10-13"), 0, [], {
            subtotalCents: 10000,
            taxCents: 0,
            totalCents: 10000,
        });
        expect(sale.totals.taxes).toEqual([]);
        expect(sale.totals.totalCents).toBe(10000);
    });
});

describe("useTerminalConnection", () => {
    it("takes the reader's location from the connection token, not the replica", async () => {
        const api: ApiLike = {
            get: <T>() => Promise.resolve({} as T),
            getText: () => Promise.resolve(""),
            post: <T>() => Promise.resolve({ secret: "pst_1", location_id: "tml_1" } as T),
            patch: <T>() => Promise.resolve({} as T),
            delete: <T>() => Promise.resolve({} as T),
        };
        const { result } = renderHook(() => useTerminalConnection(api));
        expect(result.current.locationId).toBeNull();
        let secret = "";
        await act(async () => {
            secret = await result.current.tokenProvider();
        });
        expect(secret).toBe("pst_1");
        expect(result.current.locationId).toBe("tml_1");
    });
});

describe("a visit on the desk ticket", () => {
    const wrapper = ({ children }: { children: ReactNode }) =>
        createElement(BusinessZoneContext.Provider, { value: ZONE }, children);
    const api: ApiLike = {
        get: <T>() => Promise.resolve([] as T),
        getText: () => Promise.resolve(""),
        post: <T>() => Promise.resolve({} as T),
        patch: <T>() => Promise.resolve({} as T),
        delete: <T>() => Promise.resolve({} as T),
    };
    const sold = (key: string, kind: string, cents: number): SaleLine => ({
        key,
        itemId: `it_${key}`,
        kind,
        description: key,
        unitAmountCents: cents,
        quantity: 1,
        taxClass: "standard",
        staffId: null,
        bookingId: "bk_1",
        color: null,
        imageFileId: null,
        discount: null,
    });
    const visit = {
        bookingId: "bk_1",
        clientId: "cl_ann",
        depositCents: 1000,
        line: sold("bath", "service", 4500),
        addonLines: [sold("shampoo", "product", 1200), sold("brush", "product", 800)],
    } as CheckoutVisit;

    it("rings up the visit with its add-ons, which stay on the ticket while the visit does", () => {
        const { result } = renderHook(() => useSale(api, { platform: "web" }), { wrapper });
        act(() => {
            result.current.addVisit(visit);
        });
        expect(result.current.lines.map((l) => l.key)).toEqual(["bath", "shampoo", "brush"]);
        expect(result.current.totals.depositCents).toBe(1000);
        expect(result.current.views.map((v) => [v.key, v.removable])).toEqual([
            ["bath", true],
            ["shampoo", false],
            ["brush", false],
        ]);
        act(() => {
            result.current.removeLine("shampoo");
        });
        expect(result.current.lines.map((l) => l.key)).toEqual(["bath", "shampoo", "brush"]);
    });

    it("takes the visit's add-ons and deposit off with the visit", () => {
        const { result } = renderHook(() => useSale(api, { platform: "web" }), { wrapper });
        act(() => {
            result.current.addVisit(visit);
        });
        act(() => {
            result.current.removeLine("bath");
        });
        expect(result.current.lines).toEqual([]);
        expect(result.current.hasVisit("bk_1")).toBe(false);
        expect(result.current.totals.depositCents).toBe(0);
    });
});

describe("useVisitCover", () => {
    const visit = (
        bookingId: string,
        state: CheckoutVisit["state"],
        via: "package" | "membership" = "package",
        hour = 16,
    ): CheckoutVisit => ({
        bookingId,
        clientId: "cl_ann",
        clientName: "Ann",
        itemName: "Bath",
        priceCents: 4500,
        staffId: null,
        staffName: "Sam",
        staffColor: null,
        start: new Date(Date.UTC(2026, 9, 13, hour)),
        end: new Date(Date.UTC(2026, 9, 13, hour, 30)),
        state,
        depositCents: 0,
        cover: { via, id: via === "package" ? "pkg_1" : "sub_1", label: "Use" },
        coverNote: null,
        line: {
            key: bookingId,
            itemId: "it_bath",
            kind: "service",
            description: "Bath",
            unitAmountCents: 4500,
            quantity: 1,
            taxClass: "standard",
            staffId: null,
            bookingId,
            color: null,
            imageFileId: null,
            discount: null,
        },
        addonLines: [],
    });
    const recording = (reply: object) => {
        const sent: unknown[][] = [];
        const post = <T>(...args: unknown[]): Promise<T> => {
            sent.push(args);
            return Promise.resolve(reply as T);
        };
        return { sent, post };
    };
    const replying = (post: ApiLike["post"]): ApiLike => ({
        get: <T>() => Promise.resolve({} as T),
        getText: () => Promise.resolve(""),
        post,
        patch: <T>() => Promise.resolve({} as T),
        delete: <T>() => Promise.resolve({} as T),
    });

    it("says how many visits are left and keeps the covered visit where it was", async () => {
        const { sent, post } = recording({ sessions_total: 5, sessions_used: 3 });
        const onDone = vi.fn();
        const { result } = renderHook(() => useVisitCover(replying(post)));
        act(() => {
            result.current.cover(visit("bk_1", "ready", "package", 15), onDone);
        });
        await waitFor(() => {
            expect(result.current.outcomeFor("bk_1")).toEqual({
                bookingId: "bk_1",
                tone: "success",
                message: strings.pos.desk.coveredPackage(2),
            });
        });
        expect(sent).toEqual([
            [
                "/v1/packages/pkg_1/cover",
                { booking_id: "bk_1" },
                { idempotencyKey: expect.any(String) as string },
            ],
        ]);
        expect(onDone).toHaveBeenCalledOnce();
        expect(result.current.outcomeFor("bk_3")).toBeNull();
        // the replica still reads it ready until the cover syncs, but the desk offers it no more
        expect(result.current.canCover(visit("bk_1", "ready", "package", 15))).toBe(false);
        expect(result.current.canCover(visit("bk_3", "ready"))).toBe(true);
        expect(result.current.canCover(visit("bk_5", "upcoming"))).toBe(false);
        // the queue puts paid visits last; the one just covered keeps its place among the ready
        const listed = result.current.listed([
            visit("bk_0", "ready", "package", 14),
            visit("bk_3", "ready", "package", 16),
            visit("bk_5", "upcoming", "package", 18),
            visit("bk_1", "paid", "package", 15),
            visit("bk_2", "paid"),
        ]);
        expect(listed.map((v) => v.bookingId)).toEqual(["bk_0", "bk_1", "bk_3", "bk_5"]);
    });

    // a desk that lost the last session, and one that pressed on a visit another desk covered
    it.each<[string, () => string]>([
        ["package_used_up", () => strings.api.packageUsedUp],
        ["visit_already_covered", () => strings.api.visitAlreadyCovered],
    ])("puts a %s refusal in words on the visit that was tried", async (code, words) => {
        const refused = Object.assign(new Error("409"), { code });
        const { result } = renderHook(() => useVisitCover(replying(() => Promise.reject(refused))));
        const onDone = vi.fn();
        act(() => {
            result.current.cover(visit("bk_2", "ready"), onDone);
        });
        await waitFor(() => {
            expect(result.current.outcomeFor("bk_2")).toEqual({
                bookingId: "bk_2",
                tone: "danger",
                message: words(),
            });
        });
        expect(onDone).not.toHaveBeenCalled();
    });

    it("holds the other visits' covers back while one is in flight", async () => {
        let reply: (value: object) => void = () => undefined;
        const post = <T>(): Promise<T> =>
            new Promise<T>((resolve) => {
                reply = (value) => {
                    resolve(value as T);
                };
            });
        const { result } = renderHook(() => useVisitCover(replying(post)));
        expect(result.current.blocked("bk_3")).toBe(false);
        act(() => {
            result.current.cover(visit("bk_1", "ready"), () => undefined);
        });
        expect(result.current.blocked("bk_3")).toBe(true);
        expect(result.current.blocked("bk_1")).toBe(false);
        act(() => {
            reply({ sessions_total: 5, sessions_used: 1 });
        });
        await waitFor(() => {
            expect(result.current.blocked("bk_3")).toBe(false);
        });
    });

    it("names the membership when one covers the visit", async () => {
        const { sent, post } = recording({});
        const { result } = renderHook(() => useVisitCover(replying(post)));
        act(() => {
            result.current.cover(visit("bk_4", "inProgress", "membership"), () => undefined);
        });
        await waitFor(() => {
            expect(result.current.outcomeFor("bk_4")?.message).toBe(
                strings.pos.desk.coveredMembership,
            );
        });
        expect(sent.map((call) => call[0])).toEqual(["/v1/subscriptions/sub_1/cover"]);
    });
});

describe("a sale resumed from a held ticket", () => {
    const wrapper = ({ children }: { children: ReactNode }) =>
        createElement(BusinessZoneContext.Provider, { value: ZONE }, children);
    const held: OrderOut = {
        id: "ord_1",
        number: 12,
        client_id: null,
        status: "open",
        total_cents: 1000,
        subtotal_cents: 1000,
        tax_total_cents: 0,
        deposit_cents: 0,
        gift_card_cents: 0,
        due_cents: 1000,
        discount_cents: 0,
        note: null,
        discount: null,
        lines: [
            {
                id: "ln_1",
                description: "Latte",
                quantity: 1,
                unit_amount_cents: 1000,
                item_id: null,
                booking_id: null,
                tax_class: "standard",
                staff_id: null,
                discount: null,
            },
        ],
    };

    const crewVisit: OrderOut["lines"][number] = {
        id: "ln_2",
        description: "Groom",
        quantity: 1,
        unit_amount_cents: 1000,
        item_id: null,
        booking_id: "bk_crew",
        tax_class: "standard",
        staff_id: "st_diego",
        discount: null,
    };

    function saleApi(refusal: object | null): ApiLike & { posted: string[] } {
        const posted: string[] = [];
        return {
            posted,
            get: <T>() => Promise.resolve([] as T),
            getText: () => Promise.resolve(""),
            post: <T>(path: string) => {
                posted.push(path);
                return refusal === null
                    ? Promise.resolve(held as T)
                    : Promise.reject(Object.assign(new Error("refused"), refusal));
            },
            patch: <T>() => Promise.resolve({} as T),
            delete: <T>() => Promise.resolve({} as T),
        };
    }

    it("asks the server to cancel the sale's open checkout", async () => {
        const api = saleApi(null);
        const { result } = renderHook(() => useSale(api, { platform: "web" }), { wrapper });
        act(() => {
            result.current.resume(held, []);
        });
        await act(async () => {
            result.current.cancelCheckout();
            await Promise.resolve();
        });
        expect(api.posted).toEqual(["/v1/orders/ord_1/checkout/cancel"]);
        expect(result.current.terminal).toBeNull();
        expect(result.current.error).toBeNull();
    });

    it("cancels the open checkout on the server when the card form is canceled", async () => {
        const api = saleApi(null);
        const { result } = renderHook(() => useSale(api, { platform: "web" }), { wrapper });
        act(() => {
            result.current.resume(held, []);
        });
        await act(async () => {
            result.current.checkout.cancel();
            await Promise.resolve();
        });
        expect(api.posted).toEqual(["/v1/orders/ord_1/checkout/cancel"]);
        expect(result.current.checkout.clientSecret).toBeNull();
    });

    it("says so when the card already went through", async () => {
        const api = saleApi({ code: "checkout_paid" });
        const { result } = renderHook(() => useSale(api, { platform: "web" }), { wrapper });
        act(() => {
            result.current.resume(held, []);
        });
        await act(async () => {
            result.current.cancelCheckout();
            await Promise.resolve();
        });
        expect(result.current.error).toBe(strings.api.checkoutPaid);
        expect(result.current.checkout.error).toBe(strings.api.checkoutPaid);
    });

    it("closes a checkout that never reached the server without a request", () => {
        const api = saleApi(null);
        const { result } = renderHook(() => useSale(api, { platform: "web" }), { wrapper });
        act(() => {
            result.current.cancelCheckout();
        });
        expect(api.posted).toEqual([]);
    });

    it("leaves the tax wording out of the tip note when the sale charges none", () => {
        const { result } = renderHook(() => useSale(saleApi(null), { platform: "web" }), {
            wrapper,
        });
        act(() => {
            result.current.resume(held, []);
        });
        expect(result.current.tipNote).toBe(
            strings.pos.desk.tipOnNoTax(formatMoney(1000, BUSINESS_CURRENCY)),
        );
    });

    it("shows the crew's split once the crew is read, trying again when the tip changes", async () => {
        const crew = { lead_id: "st_diego", members: [{ staff_id: "st_priya", name: null }] };
        let reads = 0;
        const api: ApiLike = {
            ...saleApi(null),
            get: <T>() => {
                reads += 1;
                return reads === 1
                    ? Promise.reject(new Error("offline"))
                    : Promise.resolve(crew as T);
            },
        };
        const { result } = renderHook(() => useSale(api, { platform: "web" }), { wrapper });
        act(() => {
            result.current.resume({ ...held, lines: [crewVisit] }, []);
        });
        await waitFor(() => {
            expect(reads).toBe(1);
        });
        act(() => {
            result.current.setTip({ kind: "custom", cents: 1001 });
        });
        expect(result.current.tipShares).toEqual([]);
        await waitFor(() => {
            expect(result.current.tipShares.map((s) => [s.staffId, s.cents])).toEqual([
                ["st_diego", 501],
                ["st_priya", 500],
            ]);
        });
        expect(result.current.tipSplitNote).toBeNull();
    });

    it("reads the crew once for a tip however many keys it takes to type", async () => {
        const crew = { lead_id: "st_diego", members: [{ staff_id: "st_priya", name: null }] };
        let reads = 0;
        const api: ApiLike = {
            ...saleApi(null),
            get: <T>() => {
                reads += 1;
                return Promise.resolve(crew as T);
            },
        };
        const { result } = renderHook(() => useSale(api, { platform: "web" }), { wrapper });
        act(() => {
            result.current.resume({ ...held, lines: [crewVisit] }, []);
        });
        await waitFor(() => {
            expect(reads).toBe(1);
        });
        for (const cents of [100, 1200, 1250]) {
            act(() => {
                result.current.setTip({ kind: "custom", cents });
            });
        }
        await waitFor(() => {
            expect(result.current.tipShares.map((s) => [s.staffId, s.cents])).toEqual([
                ["st_diego", 625],
                ["st_priya", 625],
            ]);
        });
        expect(reads).toBe(2);
    });

    it("says the split comes at the charge while a visit's crew can't be read", async () => {
        const api: ApiLike = { ...saleApi(null), get: () => Promise.reject(new Error("offline")) };
        const { result } = renderHook(() => useSale(api, { platform: "web" }), { wrapper });
        act(() => {
            result.current.resume({ ...held, lines: [crewVisit] }, []);
            result.current.setTip({ kind: "custom", cents: 500 });
        });
        await act(async () => {
            await Promise.resolve();
        });
        expect(result.current.tipShares).toEqual([]);
        expect(result.current.tipSplitNote).toBe(strings.pos.desk.tipSplitAtCharge);
    });

    it("blames a gift card only for what the card refused, not for a sale that couldn't save", async () => {
        const fail = (refusal: object) =>
            Promise.reject(Object.assign(new Error("refused"), refusal));
        let saving: object | null = { code: "visit_on_sale", detail: { number: 27 } };
        const api: ApiLike = {
            ...saleApi({}),
            patch: <T>() => (saving === null ? Promise.resolve(held as T) : fail(saving)),
        };
        const { result } = renderHook(() => useSale(api, { platform: "web" }), { wrapper });
        const apply = async (code: string) => {
            act(() => {
                result.current.giftCard.setCode(code);
            });
            await act(async () => {
                result.current.giftCard.apply();
                await Promise.resolve();
            });
        };
        act(() => {
            result.current.resume({ ...held, lines: [{ ...crewVisit, booking_id: null }] }, []);
        });
        await apply("GIFT-1");
        expect(result.current.giftCard.error).toBe(strings.api.visitOnSale(27));
        saving = {};
        await apply("GIFT-2");
        expect(result.current.giftCard.error).toBe(strings.pos.desk.saveError);
        saving = null;
        await apply("GIFT-3");
        await waitFor(() => {
            expect(result.current.giftCard.error).toBe(strings.pos.desk.giftCardError);
        });
    });
});

describe("the member discount", () => {
    const line = (kind: string, discount: SaleLine["discount"] = null): SaleLine => ({
        key: `${kind}-${String(discount?.value ?? 0)}`,
        itemId: `it_${kind}`,
        kind,
        description: kind,
        unitAmountCents: 1000,
        quantity: 1,
        taxClass: "standard",
        staffId: null,
        bookingId: null,
        color: null,
        imageFileId: null,
        discount,
    });
    const member = { kind: "percent" as const, value: 10, reason: strings.pos.desk.memberDiscount };

    it("takes retail lines only, and keeps a discount staff gave for another reason", () => {
        const loyalty = { kind: "percent" as const, value: 20, reason: "Loyalty" };
        const out = [line("product"), line("service"), line("product", loyalty)].map((l) =>
            withMemberDiscount(l, l.kind === "product", 1000),
        );
        expect(out.map((l) => l.discount)).toEqual([member, null, loyalty]);
    });

    it("comes off when the sale's client has no membership", () => {
        expect(withMemberDiscount(line("product", member), true, null).discount).toBeNull();
    });
});

it("only says a tip carries no tax on a sale that charged tax", () => {
    const totals = {
        lineDiscountCents: 0,
        saleDiscountCents: 0,
        subtotalCents: 2000,
        taxes: [] as { code: string; label: string; baseCents: number; cents: number }[],
        taxCents: 0,
        tipCents: 300,
        totalCents: 2300,
        depositCents: 0,
        giftCardCents: 0,
        dueCents: 2300,
    } as unknown as Parameters<typeof saleTotalLines>[0];
    const tip = (t: typeof totals) => saleTotalLines(t).find((r) => r.key === "tip");
    expect(tip(totals)?.hint).toBeUndefined();
    const taxed = {
        ...totals,
        taxes: [{ code: "GST", label: "GST 5%", baseCents: 2000, cents: 100 }],
    };
    expect(tip(taxed)?.hint).toBe(strings.pos.desk.tipNoTax);
});

describe("useDiscountEditor", () => {
    const d = strings.pos.desk;
    const money = (cents: number) => formatMoney(cents, BUSINESS_CURRENCY);

    it("says the amount left is before tax only when the sale is taxed", () => {
        const ten = { kind: "percent" as const, value: 10, reason: null };
        const taxed = renderHook(() => useDiscountEditor(ten, 5000, true));
        expect(taxed.result.current.preview).toBe(d.discountPreview(money(500), money(4500)));
        const untaxed = renderHook(() => useDiscountEditor(ten, 5000, false));
        expect(untaxed.result.current.preview).toBe(
            d.discountPreviewNoTax(money(500), money(4500)),
        );
        expect(renderHook(() => useDiscountEditor(null, 5000, false)).result.current.preview).toBe(
            null,
        );
    });
});

describe("the paid ticket's method", () => {
    const d = strings.pos.desk;

    it("names the method, never the option's label, and the saved card by name", () => {
        expect(paidWith(false, "card", null)).toBe(d.paidByCard);
        expect(paidWith(false, "tap", null)).toBe(d.paidByCard);
        expect(paidWith(false, "cash", null)).toBe(d.paidByCash);
        expect(paidWith(false, "saved", "Visa ···· 4242")).toBe("Visa ···· 4242");
        expect(paidWith(true, "cash", null)).toBe(d.paidByGiftCard);
        expect(paidWith(false, "card", null)).not.toBe(d.methodCard);
    });
});
