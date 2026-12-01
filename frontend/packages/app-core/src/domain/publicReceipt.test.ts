// @vitest-environment happy-dom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { formatList } from "../format";
import { strings } from "../strings";
import {
    type PublicReceipt,
    type VisitReceipt,
    printedSaleReceipt,
    printedVisitReceipt,
    publicReceiptTotals,
    usePublicReceipt,
    useVisitReceipt,
} from "./publicReceipt";

afterEach(cleanup);

const r = strings.publicReceipt;

function receipt(extra: Partial<PublicReceipt> = {}): PublicReceipt {
    return {
        number: 42,
        business_name: "Birch Studio",
        brand: { logo_url: null, primary: null, tagline: null },
        timezone: "America/Vancouver",
        gst_hst_number: null,
        qst_number: null,
        client_name: "Ann",
        served_by: ["Amy"],
        status: "paid",
        currency: "CAD",
        created_at: "2026-10-07T16:00:00Z",
        lines: [],
        discount_cents: 2380,
        discount_reason: "Loyalty",
        subtotal_cents: 12420,
        taxes: [{ code: "GST", rate_bps: 500, base_cents: 12420, cents: 621 }],
        tax_total_cents: 621,
        total_cents: 13041,
        tip_cents: 1500,
        payments: [
            { kind: "deposit", method: null, amount_cents: 2750, tip_cents: 0, at: null },
            { kind: "payment", method: "card", amount_cents: 11791, tip_cents: 1500, at: null },
            { kind: "refund", method: "card", amount_cents: 2000, tip_cents: 0, at: null },
            { kind: "payment", method: "barter", amount_cents: 1, tip_cents: 0, at: null },
        ],
        ...extra,
    };
}

describe("publicReceiptTotals", () => {
    it("shows the discount, tax, an untaxed tip in the total, and refunds as negative", () => {
        expect(publicReceiptTotals(receipt())).toEqual([
            { key: "gross", label: strings.billing.itemsTotal, cents: 14800, kind: "subtotal" },
            {
                key: "docDisc",
                label: strings.billing.docDiscount,
                cents: 2380,
                kind: "credit",
                hint: "Loyalty",
            },
            { key: "subtotal", label: r.subtotal, cents: 12420, kind: "subtotal" },
            {
                key: "GST",
                label: "GST 5%",
                cents: 621,
                kind: "tax",
            },
            { key: "tip", label: r.tip, cents: 1500, kind: "subtotal", hint: r.tipNoTax },
            { key: "total", label: r.total, cents: 14541, kind: "total" },
            { key: "pay-0", label: r.deposit, cents: 2750, kind: "credit" },
            { key: "pay-1", label: r.method.card, cents: 11791, kind: "credit" },
            { key: "pay-2", label: r.refund, cents: -2000, kind: "credit" },
            { key: "pay-3", label: r.method.other, cents: 1, kind: "credit" },
        ]);
    });

    it("takes a line's own discount off below the items", () => {
        const discounted = receipt({
            discount_cents: 0,
            subtotal_cents: 4320,
            lines: [
                {
                    description: "Oatmeal shampoo",
                    quantity: 2,
                    unit_amount_cents: 2400,
                    amount_cents: 4320,
                    tax_codes: ["GST"],
                    discount_cents: 480,
                },
            ],
        });
        expect(
            publicReceiptTotals(discounted)
                .slice(0, 3)
                .map((t) => [t.key, t.cents]),
        ).toEqual([
            ["gross", 4800],
            ["lineDisc", 480],
            ["subtotal", 4320],
        ]);
        expect(printedSaleReceipt(discounted, "#000").lines[0]?.amountCents).toBe(4800);
    });

    it("only says a tip carries no tax when the receipt charged tax", () => {
        const tip = (over: Parameters<typeof receipt>[0]) =>
            publicReceiptTotals(receipt({ tip_cents: 500, ...over })).find((t) => t.key === "tip");
        expect(tip({})?.hint).toBe(strings.publicReceipt.tipNoTax);
        expect(tip({ taxes: [] })?.hint).toBeUndefined();
    });

    it("leaves out a zero discount and a zero tip", () => {
        const totals = publicReceiptTotals(
            receipt({ discount_cents: 0, tip_cents: 0, taxes: [], payments: [] }),
        );
        expect(totals.map((t) => [t.key, t.cents])).toEqual([
            ["subtotal", 12420],
            ["total", 13041],
        ]);
        expect(totals[0]?.hint).toBeUndefined();
    });
});

function visit(extra: Partial<VisitReceipt> = {}): VisitReceipt {
    return {
        ...receipt(),
        address: {
            unit: null,
            street_number: "1250",
            street_name: "Main St",
            city: "Victoria",
            province: "BC",
            postal_code: "V8W 1A1",
        },
        phone: "+12505550142",
        source: "invoice",
        service: "Massage, 60 min",
        visit_at: "2026-10-07T16:00:00Z",
        practitioner: "Amy Chen",
        practitioner_title: "RMT · Reg. 12345",
        served_by: ["Amy Chen"],
        ...extra,
    };
}

describe("printedVisitReceipt", () => {
    const p = strings.printing;

    it("prints the invoice number, the practitioner and the business address", () => {
        const doc = printedVisitReceipt(visit(), "#000");
        expect([doc.kind, doc.number]).toEqual(["receipt", "42"]);
        expect(doc.meta).toEqual([
            { label: p.forInvoice, value: "42" },
            { label: p.practitioner, value: "Amy Chen · RMT · Reg. 12345" },
            { label: p.serviceDate, value: "October 7, 2026" },
            { label: p.service, value: "Massage, 60 min" },
        ]);
        expect(doc.business.address).toEqual(["1250 Main St", "Victoria, BC, V8W 1A1"]);
        expect(doc.business.phone).toBe("(250) 555-0142");
        expect(doc.headline.cents).toBe(2750 + 11791 - 2000 + 1);
        expect(doc.stamp).toBe(p.paidStamp);
    });

    it("names the rest of the crew after the practitioner", () => {
        const doc = printedVisitReceipt(
            visit({ served_by: ["Amy Chen", "Priya Shah", "Diego Ruiz"] }),
            "#000",
        );
        expect(doc.meta[2]).toEqual({
            label: p.assistedBy,
            value: formatList(["Priya Shah", "Diego Ruiz"], "unit"),
        });
        expect(printedVisitReceipt(visit({ served_by: ["Amy Chen"] }), "#000").meta).toHaveLength(
            4,
        );
    });

    it("numbers a desk sale's receipt as the sale and leaves out a missing practitioner", () => {
        const doc = printedVisitReceipt(
            visit({ source: "sale", practitioner: null, practitioner_title: null, status: "open" }),
            "#000",
        );
        expect(doc.number).toBe("S-42");
        expect(doc.meta[0]).toEqual({ label: p.forSale, value: "S-42" });
        expect(doc.meta[1]?.value).toBe("");
        expect(doc.stamp).toBeNull();
    });
});

describe("printedSaleReceipt", () => {
    const p = strings.printing;

    it("numbers the sale, dates it and names who served", () => {
        const doc = printedSaleReceipt(receipt({ served_by: ["Amy", "Priya"] }), "#000");
        expect([doc.kind, doc.number]).toEqual(["receipt", "S-42"]);
        expect(doc.meta).toEqual([
            { label: p.forSale, value: "S-42" },
            { label: p.issued, value: "October 7, 2026" },
            { label: p.servedBy, value: formatList(["Amy", "Priya"], "unit") },
        ]);
    });

    it("leaves out who served when nobody is named", () => {
        const doc = printedSaleReceipt(receipt({ served_by: [] }), "#000");
        expect(doc.meta.map((m) => m.label)).toEqual([p.forSale, p.issued]);
    });
});

describe("usePublicReceipt", () => {
    const p = strings.printing;
    const refused = (code: string): Error =>
        Object.assign(new Error(code), { status: code === "not_found" ? 404 : 409, code });
    const clientWith = (visitReceipt: () => Promise<VisitReceipt>) => ({
        getReceipt: vi.fn(() => Promise.resolve(receipt())),
        getVisitReceipt: vi.fn(),
        getSaleVisitReceipt: vi.fn(visitReceipt),
    });
    const labels = (page: ReturnType<typeof usePublicReceipt>) =>
        page.printed("#000")?.meta.map((m) => m.label);

    it("prints the sale when its link names no visit", async () => {
        const client = clientWith(() => Promise.resolve(visit({ source: "sale" })));
        const { result } = renderHook(() => usePublicReceipt(client, "tok", null));
        expect(result.current.printed("#000")).toBeNull();
        await waitFor(() => {
            expect(result.current.status).toBe("ready");
        });
        expect(client.getSaleVisitReceipt).not.toHaveBeenCalled();
        expect(labels(result.current)).toEqual([p.forSale, p.issued, p.servedBy]);
    });

    it("prints the visit its link names, as staff print it", async () => {
        const client = clientWith(() => Promise.resolve(visit({ source: "sale" })));
        const { result } = renderHook(() => usePublicReceipt(client, "tok", "bk_1"));
        await waitFor(() => {
            expect(result.current.status).toBe("ready");
        });
        expect(client.getSaleVisitReceipt).toHaveBeenCalledWith("tok", "bk_1");
        expect(result.current.printed("#000")).toEqual(
            printedVisitReceipt(visit({ source: "sale" }), "#000"),
        );
    });

    it.each(["visit_not_held", "visit_not_billed", "visit_unpaid", "visit_billed_elsewhere"])(
        "falls back to the sale when the visit has no receipt of its own (%s)",
        async (code) => {
            const client = clientWith(() => Promise.reject(refused(code)));
            const { result } = renderHook(() => usePublicReceipt(client, "tok", "bk_1"));
            await waitFor(() => {
                expect(result.current.status).toBe("ready");
            });
            expect(labels(result.current)).toEqual([p.forSale, p.issued, p.servedBy]);
        },
    );

    it("keeps any other refusal of the visit instead of showing the sale", async () => {
        const client = clientWith(() => Promise.reject(refused("visit_invoiced")));
        const { result } = renderHook(() => usePublicReceipt(client, "tok", "bk_1"));
        await waitFor(() => {
            expect(result.current.status).toBe("error");
        });
        expect(client.getReceipt).not.toHaveBeenCalled();
    });

    it("reads as not found when the visit isn't on the sale", async () => {
        const client = clientWith(() => Promise.reject(refused("not_found")));
        const { result } = renderHook(() => usePublicReceipt(client, "tok", "bk_1"));
        await waitFor(() => {
            expect(result.current.status).toBe("not-found");
        });
        expect(client.getReceipt).not.toHaveBeenCalled();
    });
});

describe("useVisitReceipt", () => {
    it("keeps the link staff share with the receipt, and drops it on close", async () => {
        const link = "https://book.test/m/tok";
        const { result } = renderHook(() =>
            useVisitReceipt(() => Promise.resolve({ ...visit(), link }), "#000"),
        );
        act(() => {
            result.current.open();
        });
        await waitFor(() => {
            expect(result.current.doc?.number).toBe("42");
        });
        expect(result.current.link).toBe(link);
        act(() => {
            result.current.close();
        });
        expect([result.current.doc, result.current.link]).toEqual([null, null]);
    });

    it("has no link for the receipt a client opens from their own page", async () => {
        const { result } = renderHook(() =>
            useVisitReceipt(() => Promise.resolve(visit()), "#000"),
        );
        act(() => {
            result.current.open();
        });
        await waitFor(() => {
            expect(result.current.doc).not.toBeNull();
        });
        expect(result.current.link).toBeNull();
    });
});
