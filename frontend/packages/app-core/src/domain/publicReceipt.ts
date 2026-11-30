import { useCallback, useState } from "react";

import { formatList, formatParts, formatPhone } from "../format";
import { useAsyncAction } from "../hooks";
import { strings } from "../strings";
import type { DocTotalLine, PrintedDoc, PrintedDocLine } from "../ui";
import {
    type PublicDocLine,
    type PublicDocTax,
    publicDiscounts,
    publicDocLines,
    publicDocTaxes,
} from "./publicPay";
import {
    type PostalParts,
    discountTotals,
    longDate,
    printedDoc,
    publicAddressLines,
    saleNumber,
} from "./printing";
import { type PublicBrand, usePublicResource } from "./publicResource";
import { failedCode, failureMessage, refusal } from "../api";

interface PublicReceiptPayment {
    kind: "payment" | "deposit" | "refund";
    method: string | null;
    amount_cents: number;
    tip_cents: number;
    at: string | null;
}

export interface PublicReceipt {
    number: number | null;
    business_name: string;
    brand: PublicBrand;
    address?: Partial<PostalParts>;
    phone?: string | null;
    gst_hst_number: string | null;
    qst_number: string | null;
    client_name: string | null;
    served_by: string[];
    status: string;
    currency: string;
    timezone: string;
    created_at: string;
    lines: PublicDocLine[];
    discount_cents: number;
    discount_reason: string | null;
    subtotal_cents: number;
    taxes: PublicDocTax[];
    tax_total_cents: number;
    total_cents: number;
    tip_cents: number;
    payments: PublicReceiptPayment[];
}

/** A visit's receipt for an insurer, numbered as the invoice or sale it was paid on. */
export interface VisitReceipt extends PublicReceipt {
    source: "invoice" | "sale";
    service: string;
    visit_at: string;
    practitioner: string | null;
    practitioner_title: string | null;
}

/** A visit's receipt as staff open it, with the link that opens it for the client. */
export interface BookingReceipt extends VisitReceipt {
    link: string | null;
}

interface PublicReceiptClient {
    getReceipt: (token: string) => Promise<PublicReceipt>;
    getVisitReceipt: (manageToken: string) => Promise<VisitReceipt>;
    getSaleVisitReceipt: (token: string, visitId: string) => Promise<VisitReceipt>;
}

export function createPublicReceiptClient(baseUrl: string): PublicReceiptClient {
    const get = async <T>(path: string): Promise<T> => {
        const res = await fetch(`${baseUrl}${path}`);
        if (!res.ok) throw await refusal(res);
        return (await res.json()) as T;
    };
    return {
        getReceipt: (token) => get<PublicReceipt>(`/receipt/${encodeURIComponent(token)}`),
        getVisitReceipt: (token) =>
            get<VisitReceipt>(`/manage/${encodeURIComponent(token)}/receipt`),
        getSaleVisitReceipt: (token, visitId) =>
            get<VisitReceipt>(
                `/receipt/${encodeURIComponent(token)}/visits/${encodeURIComponent(visitId)}`,
            ),
    };
}

function amountPaid(receipt: PublicReceipt): number {
    return receipt.payments.reduce(
        (n, p) => n + (p.kind === "refund" ? -p.amount_cents : p.amount_cents),
        0,
    );
}

function printedReceipt(
    receipt: PublicReceipt,
    number: string | null,
    meta: readonly { label: string; value: string }[],
    fallbackColor: string,
): PrintedDoc {
    const pr = strings.printing;
    return printedDoc(
        {
            kind: "receipt",
            currency: receipt.currency,
            number,
            partyName: receipt.client_name ?? "",
            meta,
            lines: publicDocLines(receipt.lines),
            taxes: publicDocTaxes(receipt.taxes),
            totals: publicReceiptTotals(receipt),
            headline: { label: pr.amountPaid, cents: amountPaid(receipt) },
            stamp: receipt.status === "paid" ? pr.paidStamp : null,
        },
        {
            name: receipt.business_name,
            avatarUrl: receipt.brand.logo_url,
            tagline: receipt.brand.tagline,
            brandColor: receipt.brand.primary,
            email: null,
            gstHstNumber: receipt.gst_hst_number,
            qstNumber: receipt.qst_number,
            address: publicAddressLines(receipt.address),
            phone: receipt.phone ?? null,
        },
        fallbackColor,
    );
}

/** A desk sale's receipt as a printed page: the sale's lines and payments, and who served. */
export function printedSaleReceipt(receipt: PublicReceipt, fallbackColor: string): PrintedDoc {
    const pr = strings.printing;
    const number = receipt.number === null ? null : saleNumber(receipt.number);
    return printedReceipt(
        receipt,
        number,
        [
            { label: pr.forSale, value: number ?? "" },
            { label: pr.issued, value: longDate(receipt.created_at, receipt.timezone) },
            ...(receipt.served_by.length === 0
                ? []
                : [{ label: pr.servedBy, value: formatList(receipt.served_by, "unit") }]),
        ],
        fallbackColor,
    );
}

/** The visit's receipt as a printed page: the document's lines and payments, with the practitioner. */
export function printedVisitReceipt(receipt: VisitReceipt, fallbackColor: string): PrintedDoc {
    const pr = strings.printing;
    const helpers = receipt.served_by.filter((name) => name !== receipt.practitioner);
    const number =
        receipt.number === null
            ? null
            : receipt.source === "sale"
              ? saleNumber(receipt.number)
              : String(receipt.number);
    return printedReceipt(
        receipt,
        number,
        [
            {
                label: receipt.source === "sale" ? pr.forSale : pr.forInvoice,
                value: number ?? "",
            },
            {
                label: pr.practitioner,
                value: formatParts([receipt.practitioner, receipt.practitioner_title]),
            },
            ...(helpers.length === 0
                ? []
                : [{ label: pr.assistedBy, value: formatList(helpers, "unit") }]),
            { label: pr.serviceDate, value: longDate(receipt.visit_at, receipt.timezone) },
            { label: pr.service, value: receipt.service },
        ],
        fallbackColor,
    );
}

export interface VisitReceiptView {
    doc: PrintedDoc | null;
    // where the client opens the receipt themselves; staff share it from a phone
    link: string | null;
    busy: boolean;
    error: string | null;
    open: () => void;
    close: () => void;
}

/** Fetches the visit's receipt on demand; a visit not billed or not yet paid says so. */
export function useVisitReceipt(
    fetchReceipt: () => Promise<VisitReceipt | BookingReceipt>,
    fallbackColor: string,
): VisitReceiptView {
    const [opened, setOpened] = useState<{ doc: PrintedDoc; link: string | null } | null>(null);
    const { busy, error, setError, run } = useAsyncAction();
    return {
        doc: opened?.doc ?? null,
        link: opened?.link ?? null,
        busy,
        error,
        open: () => {
            run(
                async () => {
                    const receipt = await fetchReceipt();
                    setOpened({
                        doc: printedVisitReceipt(receipt, fallbackColor),
                        link: "link" in receipt ? receipt.link : null,
                    });
                },
                { errorMessage: (e) => failureMessage(e, strings.publicReceipt.visitError) },
            );
        },
        close: () => {
            setOpened(null);
            setError(null);
        },
    };
}

/** The receipt's money summary: discounts, subtotal, tax per code, tip and what was paid. */
export function publicReceiptTotals(receipt: PublicReceipt): DocTotalLine[] {
    const r = strings.publicReceipt;
    const rows = discountTotals(
        receipt.subtotal_cents,
        publicDiscounts(receipt.lines, receipt.discount_cents, receipt.discount_reason),
    );
    rows.push({
        key: "subtotal",
        label: r.subtotal,
        cents: receipt.subtotal_cents,
        kind: "subtotal",
    });
    for (const t of publicDocTaxes(receipt.taxes))
        rows.push({ key: t.code, label: t.label, cents: t.cents, kind: "tax" });
    if (receipt.tip_cents > 0)
        rows.push({
            key: "tip",
            label: r.tip,
            cents: receipt.tip_cents,
            kind: "subtotal",
            ...(receipt.taxes.length > 0 ? { hint: r.tipNoTax } : {}),
        });
    rows.push({
        key: "total",
        label: r.total,
        cents: receipt.total_cents + receipt.tip_cents,
        kind: "total",
    });
    for (const [i, p] of receipt.payments.entries())
        rows.push({
            key: `pay-${String(i)}`,
            label:
                p.kind === "refund"
                    ? r.refund
                    : p.kind === "deposit"
                      ? r.deposit
                      : (r.method[p.method ?? "other"] ?? r.method.other),
            cents: p.kind === "refund" ? -p.amount_cents : p.amount_cents,
            kind: "credit",
        });
    return rows;
}

interface PublicReceiptPage {
    status: "loading" | "not-found" | "error" | "ready";
    receipt: PublicReceipt | null;
    printed: (fallbackColor: string) => PrintedDoc | null;
    lines: PrintedDocLine[];
    totals: DocTotalLine[];
    taxNumbers: string[];
    // The business's address lines and phone, under the receipt.
    businessLines: string[];
}

const VISIT_REFUSALS = new Set([
    "visit_not_held",
    "visit_not_billed",
    "visit_unpaid",
    "visit_billed_elsewhere",
]);

/** A client's receipt from its link; one shared for a visit shows and prints as that visit's receipt. */
export function usePublicReceipt(
    client: PublicReceiptClient,
    token: string,
    visitId: string | null,
): PublicReceiptPage {
    const load = useCallback(
        async (key: string): Promise<PublicReceipt | VisitReceipt> => {
            if (visitId === null) return client.getReceipt(key);
            try {
                return await client.getSaleVisitReceipt(key, visitId);
            } catch (e) {
                // the visit no longer has a receipt of its own, but what was paid still does
                if (!VISIT_REFUSALS.has(failedCode(e) ?? "")) throw e;
                return client.getReceipt(key);
            }
        },
        [client, visitId],
    );
    const { status, data } = usePublicResource(load, token);
    const r = strings.publicReceipt;
    return {
        status,
        receipt: data,
        printed: (fallbackColor) =>
            data === null
                ? null
                : "source" in data
                  ? printedVisitReceipt(data, fallbackColor)
                  : printedSaleReceipt(data, fallbackColor),
        lines: data === null ? [] : publicDocLines(data.lines),
        totals: data === null ? [] : publicReceiptTotals(data),
        taxNumbers:
            data === null
                ? []
                : [
                      ...(data.gst_hst_number === null ? [] : [r.gst(data.gst_hst_number)]),
                      ...(data.qst_number === null ? [] : [r.qst(data.qst_number)]),
                  ],
        businessLines:
            data === null
                ? []
                : [...publicAddressLines(data.address), formatPhone(data.phone)].filter(
                      (line) => line !== "",
                  ),
    };
}
