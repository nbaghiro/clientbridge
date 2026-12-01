// @vitest-environment happy-dom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { strings } from "../strings";
import { longDate } from "./printing";
import { type PublicEstimate, usePublicEstimatePage } from "./publicEstimate";

afterEach(cleanup);

const line = (id: string, optional: boolean, selected: boolean, tax: number) => ({
    id,
    description: id,
    quantity: 1,
    unit_amount_cents: 10000,
    amount_cents: 10000,
    tax_codes: ["GST"],
    optional,
    selected,
    tax_cents: tax,
    tax_by_code: { GST: tax },
});

// two $100 lines, the second optional, 10% off the estimate and 5% GST
const sent: PublicEstimate = {
    number: 4,
    business_name: "Birch Studio",
    brand: { logo_url: null, primary: null, tagline: null },
    address: {
        unit: null,
        street_number: null,
        street_name: null,
        city: null,
        province: null,
        postal_code: null,
    },
    phone: null,
    contact_email: null,
    gst_hst_number: null,
    qst_number: null,
    client_name: "Ann",
    status: "sent",
    currency: "CAD",
    timezone: "America/Vancouver",
    subtotal_cents: 9000,
    tax_total_cents: 450,
    total_cents: 9450,
    issued_at: null,
    valid_until: null,
    notes: null,
    decline_reason: null,
    discount_cents: 1000,
    discount_reason: null,
    lines: [line("base", false, false, 450), line("addon", true, false, 500)],
    taxes: [{ code: "GST", rate_bps: 500, base_cents: 9000, cents: 450 }],
};

const quoted: PublicEstimate = {
    ...sent,
    subtotal_cents: 18000,
    tax_total_cents: 900,
    total_cents: 18900,
    discount_cents: 2000,
    lines: [line("base", false, false, 450), line("addon", true, true, 450)],
    taxes: [{ code: "GST", rate_bps: 500, base_cents: 18000, cents: 900 }],
};

it("shows and accepts the total the server quotes for the ticked add-on", async () => {
    let answer: (estimate: PublicEstimate) => void = () => undefined;
    const quote = vi.fn(
        () =>
            new Promise<PublicEstimate>((resolve) => {
                answer = resolve;
            }),
    );
    const accept = vi.fn().mockResolvedValue({ ...quoted, status: "accepted" });
    const client = {
        getEstimate: vi.fn().mockResolvedValue(sent),
        quote,
        accept,
        decline: vi.fn(),
    };
    const { result } = renderHook(() => usePublicEstimatePage(client, "tok"));
    await waitFor(() => {
        expect(result.current.status).toBe("open");
    });
    expect(result.current.totalCents).toBe(9450);
    expect(quote).not.toHaveBeenCalled();

    act(() => {
        result.current.toggle("addon");
    });
    await waitFor(() => {
        expect(quote).toHaveBeenCalledWith("tok", ["addon"]);
    });
    expect(result.current.busy).toBe(true);
    act(() => {
        result.current.accept();
    });
    expect(accept).not.toHaveBeenCalled();

    act(() => {
        answer(quoted);
    });
    await waitFor(() => {
        expect(result.current.totalCents).toBe(18900);
    });
    expect(result.current.busy).toBe(false);
    expect(result.current.totals.map((t) => [t.key, t.cents])).toEqual([
        ["gross", 20000],
        ["docDisc", 2000],
        ["subtotal", 18000],
        ["GST", 900],
        ["total", 18900],
    ]);
    act(() => {
        result.current.accept();
    });
    await waitFor(() => {
        expect(result.current.status).toBe("accepted");
    });
    expect(accept).toHaveBeenCalledWith("tok", ["addon"], 18900);
});

it("shows a converted estimate as an invoice to come and offers nothing more to accept", async () => {
    const client = {
        getEstimate: vi.fn().mockResolvedValue({
            ...sent,
            status: "converted",
            valid_until: "2026-10-27",
        }),
        quote: vi.fn(),
        accept: vi.fn(),
        decline: vi.fn(),
    };
    const { result } = renderHook(() => usePublicEstimatePage(client, "tok"));
    await waitFor(() => {
        expect(result.current.status).toBe("converted");
    });
    const printed = result.current.printed("https://pay.test/e/tok", "#000");
    expect([printed?.instructions, printed?.payUrl]).toEqual([[], null]);
    expect(printed?.labels.howToPay).toBe(strings.printing.howToAccept);
});

it("prints an unpicked add-on as offered while the estimate is open, and only the picked ones once it is answered", async () => {
    const printedLines = async (estimate: PublicEstimate) => {
        const client = {
            getEstimate: vi.fn().mockResolvedValue(estimate),
            quote: vi.fn(),
            accept: vi.fn(),
            decline: vi.fn(),
        };
        const { result, unmount } = renderHook(() => usePublicEstimatePage(client, "tok"));
        await waitFor(() => {
            expect(result.current.estimate).not.toBeNull();
        });
        const lines = result.current
            .printed("https://pay.test/e/tok", "#000")
            ?.lines.map((l) => [l.description, l.offered]);
        unmount();
        return lines;
    };
    expect(await printedLines(sent)).toEqual([
        ["base", false],
        ["addon", true],
    ]);
    expect(await printedLines({ ...sent, status: "accepted" })).toEqual([["base", false]]);
    expect(
        await printedLines({
            ...sent,
            status: "accepted",
            lines: [line("base", false, false, 450), line("addon", true, true, 500)],
        }),
    ).toEqual([
        ["base", false],
        ["addon", false],
    ]);
});

it("takes off the discounts of counted lines only, printing every line at its price", async () => {
    const estimate = {
        ...sent,
        discount_cents: 0,
        subtotal_cents: 9000,
        lines: [
            { ...line("base", false, false, 450), amount_cents: 9000, discount_cents: 1000 },
            { ...line("addon", true, false, 450), amount_cents: 9000, discount_cents: 1000 },
        ],
    };
    const client = {
        getEstimate: vi.fn().mockResolvedValue(estimate),
        quote: vi.fn(),
        accept: vi.fn(),
        decline: vi.fn(),
    };
    const { result } = renderHook(() => usePublicEstimatePage(client, "tok"));
    await waitFor(() => {
        expect(result.current.status).toBe("open");
    });
    expect(result.current.totals.slice(0, 3).map((t) => [t.label, t.cents])).toEqual([
        [strings.billing.itemsTotal, 10000],
        [strings.billing.lineDiscounts, 1000],
        [strings.publicEstimate.subtotal, 9000],
    ]);
    const printed = result.current.printed("https://pay.test/e/tok", "#000");
    expect(printed?.lines.map((l) => [l.description, l.amountCents])).toEqual([
        ["base", 10000],
        ["addon", 10000],
    ]);
});

it("prints where to accept online and the date to accept by, with the business's address and phone, while the estimate is open", async () => {
    const client = {
        getEstimate: vi.fn().mockResolvedValue({
            ...sent,
            valid_until: "2026-10-27",
            address: {
                ...sent.address,
                street_number: "1207",
                street_name: "Government Street",
                city: "Victoria",
            },
            phone: "+12505550110",
        }),
        quote: vi.fn(),
        accept: vi.fn(),
        decline: vi.fn(),
    };
    const { result } = renderHook(() => usePublicEstimatePage(client, "tok"));
    await waitFor(() => {
        expect(result.current.status).toBe("open");
    });
    const printed = result.current.printed("https://pay.test/e/tok", "#000");
    expect([printed?.payUrl, printed?.instructions]).toEqual([
        "https://pay.test/e/tok",
        [
            strings.printing.acceptOnline("https://pay.test/e/tok"),
            strings.printing.acceptBy(longDate("2026-10-27", "America/Vancouver")),
        ],
    ]);
    expect([printed?.business.address, printed?.business.phone]).toEqual([
        ["1207 Government Street", "Victoria"],
        "(250) 555-0110",
    ]);
});

it("shows the estimate as an invoice when the business converted it while the page was open", async () => {
    const answered = Object.assign(new Error("POST → 409"), {
        status: 409,
        code: "estimate_answered",
    });
    const client = {
        getEstimate: vi
            .fn()
            .mockResolvedValueOnce(sent)
            .mockResolvedValueOnce({ ...sent, status: "converted" }),
        quote: vi.fn(),
        accept: vi.fn().mockRejectedValue(answered),
        decline: vi.fn().mockRejectedValue(answered),
    };
    const { result } = renderHook(() => usePublicEstimatePage(client, "tok"));
    await waitFor(() => {
        expect(result.current.status).toBe("open");
    });
    act(() => {
        result.current.accept();
    });
    await waitFor(() => {
        expect(result.current.status).toBe("converted");
    });
    expect(result.current.error).toBeNull();
    expect(client.getEstimate).toHaveBeenCalledTimes(2);
});

it("shows where the estimate stands when a ticked add-on can no longer be quoted", async () => {
    const client = {
        getEstimate: vi
            .fn()
            .mockResolvedValueOnce(sent)
            .mockResolvedValueOnce({ ...sent, status: "declined" }),
        quote: vi
            .fn()
            .mockRejectedValue(
                Object.assign(new Error("GET → 409"), { status: 409, code: "estimate_answered" }),
            ),
        accept: vi.fn(),
        decline: vi.fn(),
    };
    const { result } = renderHook(() => usePublicEstimatePage(client, "tok"));
    await waitFor(() => {
        expect(result.current.status).toBe("open");
    });
    act(() => {
        result.current.toggle("addon");
    });
    await waitFor(() => {
        expect(result.current.status).toBe("declined");
    });
    expect(result.current.error).toBeNull();
});
