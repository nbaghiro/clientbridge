import { useBusinessQuery as useQuery } from "../hooks";

import { useEffect, useMemo, useRef, useState } from "react";

import { type ApiLike, type Attempt, attemptKey, failureMessage } from "../api";
import {
    addDays,
    combineDayAndTime,
    dateKey,
    daysUntil,
    formatDateTime,
    parseTimestamp,
    stampLabel,
    useBusinessZone,
} from "../datetime";
import {
    blankToNull,
    formatAmountInput,
    formatList,
    formatMoney,
    formatNumber,
    formatParts,
    parseCents,
    parseNumber,
    BUSINESS_CURRENCY,
} from "../format";
import { isConnectionFailure, useAsyncAction } from "../hooks";
import { strings } from "../strings";
import type {
    DocTotalLine,
    Intent,
    PrintedDoc,
    PrintedDocLine,
    PrintedDocTax,
    TimelineEntry,
} from "../ui";
import { invoiceStatusSql, settledSql, subjectNetSql } from "./ledger";
import { afterReview, outgoing } from "./previews";
import { taxOptions } from "./catalog";
import { mediaUrl } from "./files";
import {
    type PaymentRow,
    disputeBarsRefund,
    invoiceBalanceKey,
    payLinkUrl,
    useInvoicePayments,
} from "./payments";
import {
    type Letterhead,
    type PostalParts,
    addressLines,
    discountReason,
    MEMBER_DISCOUNT_REASON,
    longDate,
    printedDoc,
    shortDate,
    taxList,
    taxName,
    taxRateLabel,
} from "./printing";
import { type Arrival, useArrival, useReplicaLoad } from "./sync";
import {
    asTaxClass,
    type DocRate,
    type ItemTaxClass,
    lineTax,
    ratesOn,
    useTaxSetup,
} from "./taxes";
import type { Load } from "../hooks";

const s = strings.billing;

// a dropped connection may have reached the server, so only a refusal means nothing changed
function actionFailure(e: unknown): string {
    return isConnectionFailure(e) ? s.actionUnconfirmed : failureMessage(e, s.actionError);
}
const p = strings.printing;

export interface InvoiceRow {
    id: string;
    client_id: string;
    client_name: string | null;
    client_phone: string | null;
    number: number | null;
    charge_name: string | null;
    status: string;
    subtotal_cents: number | null;
    tax_total_cents: number | null;
    total_cents: number | null;
    balance_cents: number | null;
    paid_cents: number | null;
    due_once_sent_cents: number | null;
    // tips the client added on top, which the invoice total and its balance leave out
    tip_cents: number;
    currency: string;
    issued_at: string | null;
    due_at: string | null;
    paid_at: string | null;
    voided_at: string | null;
    pay_token: string | null;
    notes: string | null;
    discount_kind: string | null;
    discount_value: number | null;
    discount_reason: string | null;
    created_at: string;
}

interface EstimateRow {
    id: string;
    client_id: string;
    client_name: string | null;
    number: number | null;
    status: string;
    subtotal_cents: number | null;
    tax_total_cents: number | null;
    total_cents: number | null;
    valid_until: string | null;
    accepted_at: string | null;
    declined_at: string | null;
    decline_reason: string | null;
    view_token: string | null;
    converted_invoice_id: string | null;
    converted_number: number | null;
    notes: string | null;
    discount_kind: string | null;
    discount_value: number | null;
    discount_reason: string | null;
    created_at: string;
    // the live visit booked from this estimate, if the replica holds it
    booking_id: string | null;
    booking_starts_at: string | null;
}

interface LineRow {
    id: string;
    item_id: string | null;
    booking_id: string | null;
    staff_id: string | null;
    description: string;
    quantity: number;
    unit_amount_cents: number;
    amount_cents: number;
    tax_amount_cents: number;
    tax_class: string;
    optional: number | null;
    selected: number | null;
    position: number;
    discount_kind?: string | null;
    discount_value?: number | null;
    discount_reason?: string | null;
    discount_cents?: number | null;
    sale_discount_cents?: number | null;
}

interface DocDiscounts {
    lineCents: number;
    docCents: number;
    reason: string | null | undefined;
}

/** What a document's counted lines took off, line discounts apart from the document's own. */
function storedDiscounts(
    lines: readonly LineRow[],
    reason: string | null,
    counted: (line: LineRow) => boolean = () => true,
): DocDiscounts {
    const kept = lines.filter(counted);
    return {
        lineCents: kept.reduce((sum, l) => sum + (l.discount_cents ?? 0), 0),
        docCents: kept.reduce((sum, l) => sum + (l.sale_discount_cents ?? 0), 0),
        reason,
    };
}

/** The rows that take a document from its items to its subtotal, shown only when something was taken off. */
function discountTotals(subtotalCents: number, d: DocDiscounts): DocTotalLine[] {
    if (d.lineCents + d.docCents <= 0) return [];
    return [
        {
            key: "gross",
            label: s.itemsTotal,
            cents: subtotalCents + d.lineCents + d.docCents,
            kind: "subtotal",
        },
        ...(d.lineCents > 0
            ? [
                  {
                      key: "lineDisc",
                      label: s.lineDiscounts,
                      cents: d.lineCents,
                      kind: "credit" as const,
                  },
              ]
            : []),
        ...(d.docCents > 0
            ? [
                  {
                      key: "docDisc",
                      label: s.docDiscount,
                      cents: d.docCents,
                      kind: "credit" as const,
                      hint: discountReason(d.reason) ?? undefined,
                  },
              ]
            : []),
    ];
}

// a tip's staff_cost contra, less what refunds and lost disputes returned (tip journals excluded)
function netTipSql(where: string): string {
    return `COALESCE((SELECT -SUM(te.amount_cents) FROM entries te
        JOIN accounts ta ON ta.id = te.account_id
        WHERE ta.category = 'staff_cost' AND te.event <> 'tip' AND ${settledSql("te")}
          AND ${where}), 0)`;
}

/** What an issued invoice with no number charged for: a membership period names its plan. */
export function chargeNameSql(invoice: string): string {
    return `(SELECT cl.description FROM lines cl WHERE cl.invoice_id = ${invoice}.id
        AND ${invoice}.number IS NULL AND ${invoice}.issued_at IS NOT NULL
        ORDER BY cl.position LIMIT 1)`;
}

const INVOICE_SELECT = `
SELECT i.id, i.client_id, c.name AS client_name, c.phone AS client_phone,
       i.number, ${chargeNameSql("i")} AS charge_name, ${invoiceStatusSql("i")} AS status,
       i.subtotal_cents, i.tax_total_cents, i.total_cents,
       CASE WHEN i.status = 'draft' THEN i.total_cents
            ELSE COALESCE(${subjectNetSql("receivable", "invoice", "i.id")}, 0) END AS balance_cents,
       CASE WHEN i.status = 'draft' THEN 0
            ELSE i.total_cents - COALESCE(${subjectNetSql("receivable", "invoice", "i.id")}, 0)
       END AS paid_cents,
       CASE WHEN i.status = 'draft' THEN MAX(0, i.total_cents - COALESCE((
            SELECT -SUM(${subjectNetSql("deposit", "booking", "db.id")}) FROM bookings db
            WHERE db.deposit_status = 'collected'
              AND db.id IN (SELECT dl.booking_id FROM lines dl WHERE dl.invoice_id = i.id)), 0))
       END AS due_once_sent_cents,
       (SELECT MAX(pe.occurred_at) FROM entries pe JOIN accounts pa ON pa.id = pe.account_id
        WHERE pa.category = 'receivable' AND pe.subject_type = 'invoice' AND pe.subject_id = i.id
          AND pe.amount_cents < 0 AND ${settledSql("pe")}) AS paid_at,
       ${netTipSql("te.subject_type = 'invoice' AND te.subject_id = i.id")} AS tip_cents,
       i.currency, i.issued_at, i.due_at, i.voided_at, i.pay_token, i.notes,
       i.discount_kind, i.discount_value, i.discount_reason, i.created_at
FROM invoices i
LEFT JOIN clients c ON c.id = i.client_id`;

export const INVOICES_SQL = `${INVOICE_SELECT}
ORDER BY COALESCE(i.issued_at, i.created_at) DESC, i.number DESC`;

export const INVOICE_SQL = `${INVOICE_SELECT} WHERE i.id = ?`;

export const ESTIMATES_SQL = `
SELECT e.id, e.client_id, c.name AS client_name,
       e.number,
       CASE WHEN e.status = 'sent' AND e.valid_until < ? THEN 'expired'
            ELSE e.status END AS status,
       e.subtotal_cents, e.tax_total_cents, e.total_cents, e.valid_until, e.accepted_at,
       e.declined_at, e.decline_reason, e.view_token, e.converted_invoice_id,
       ci.number AS converted_number, e.notes, e.discount_kind, e.discount_value,
       e.discount_reason, e.created_at,
       b.id AS booking_id, b.starts_at AS booking_starts_at
FROM estimates e
LEFT JOIN clients c ON c.id = e.client_id
LEFT JOIN invoices ci ON ci.id = e.converted_invoice_id
LEFT JOIN bookings b ON b.id = (
    SELECT lb.id FROM bookings lb
    WHERE lb.estimate_id = e.id AND lb.status != 'canceled' AND lb.deleted_at IS NULL
    ORDER BY lb.starts_at LIMIT 1)
ORDER BY e.created_at DESC`;

export const LINES_SQL = `
SELECT id, item_id, booking_id, staff_id, description, quantity, unit_amount_cents, amount_cents,
       tax_amount_cents, tax_class, optional, selected, position, discount_kind, discount_value,
       discount_reason, discount_cents, sale_discount_cents
FROM lines WHERE ? IN (invoice_id, estimate_id) ORDER BY position`;

// Per-code tax is on an issued invoice's journal; a draft's is worked out from its lines.
export const TAX_BY_CODE_SQL = `
SELECT a.code AS code, -SUM(e.amount_cents) AS cents
FROM entries e JOIN accounts a ON a.id = e.account_id
WHERE a.category = 'tax' AND e.ref = ?
GROUP BY a.code ORDER BY a.code`;

// a dispute's receivable legs say when the bank opened it and how it ended, for the history
export const INVOICE_CREDITS_SQL = `
SELECT e.id,
       CASE WHEN e.ref LIKE 'dispute:%:lost' THEN 'dispute_lost'
            WHEN e.ref LIKE 'dispute:%:won' THEN 'dispute_won' ELSE e.event END AS event,
       -e.amount_cents + CASE WHEN e.event = 'payment' THEN ${netTipSql(
           `te.source_type = 'payment' AND (te.source_id = p.id OR te.source_id IN
              (SELECT rp.id FROM payments rp WHERE rp.parent_payment_id = p.id))`,
       )} ELSE 0 END AS cents,
       e.occurred_at, p.method,
       EXISTS (SELECT 1 FROM entries r WHERE r.ref = e.ref || ':reversal') AS reversed
FROM entries e
JOIN accounts a ON a.id = e.account_id
LEFT JOIN payments p ON e.source_type = 'payment' AND p.id = e.source_id
WHERE a.category = 'receivable' AND e.subject_type = 'invoice' AND e.subject_id = ?
  AND ((e.amount_cents < 0 AND e.event IN ('payment', 'application'))
    OR (e.amount_cents > 0 AND e.event = 'reversal' AND e.ref LIKE 'application:%')
    OR e.event = 'dispute')
ORDER BY e.occurred_at, e.id`;

export const LETTERHEAD_SQL = `
SELECT name, brand, billing_email, gst_hst_number, qst_number,
       unit, street_number, street_name, city, province, postal_code, legal_phone
FROM businesses LIMIT 1`;

interface CreditRow {
    id: string;
    event: string;
    cents: number;
    occurred_at: string | null;
    method: string | null;
    reversed: number;
}

interface LetterheadRow extends PostalParts {
    name: string | null;
    brand: string | null;
    billing_email: string | null;
    gst_hst_number: string | null;
    qst_number: string | null;
    legal_phone: string | null;
}

export function useInvoices(): InvoiceRow[] {
    return useQuery<InvoiceRow>(INVOICES_SQL).data;
}

function useEstimates(): EstimateRow[] {
    const today = dateKey(new Date(), useBusinessZone());
    return useQuery<EstimateRow>(ESTIMATES_SQL, [today]).data;
}

function useLines(parentId: string): LineRow[] | null {
    const query = useQuery<LineRow>(LINES_SQL, [parentId]);
    return query.isLoading ? null : query.data;
}

function brandField(brand: string | null, key: string): string | null {
    if (brand === null) return null;
    try {
        const value = (JSON.parse(brand) as Record<string, unknown>)[key];
        return typeof value === "string" && value.trim() !== "" ? value : null;
    } catch {
        return null;
    }
}

// `loaded` stays false until the business row is read, so nothing prints a blank letterhead
export function useLetterhead(apiBaseUrl: string): Letterhead & { loaded: boolean } {
    const row = useQuery<LetterheadRow>(LETTERHEAD_SQL).data[0];
    return {
        loaded: row !== undefined,
        name: row?.name ?? "",
        avatarUrl: mediaUrl(apiBaseUrl, brandField(row?.brand ?? null, "logo_file_id")),
        tagline: brandField(row?.brand ?? null, "tagline"),
        brandColor: brandField(row?.brand ?? null, "primary"),
        email: row?.billing_email ?? null,
        gstHstNumber: row?.gst_hst_number ?? null,
        qstNumber: row?.qst_number ?? null,
        address: row === undefined ? [] : addressLines(row),
        phone: row?.legal_phone ?? null,
    };
}

export function docRates(rates: readonly DocRate[], registered: boolean): DocRate[] {
    return registered ? [...rates] : [];
}

/** A draft's rates are today's; an issued document's are its issue day's, registered if any line was taxed. */
export function documentRates(
    tax: { province: string | null; rates: readonly DocRate[]; registered: boolean },
    lines: readonly { tax_amount_cents: number | null }[],
    issuedAt: Date | null,
    zone: string,
): DocRate[] {
    if (issuedAt === null) return docRates(tax.rates, tax.registered);
    const registered = lines.some((l) => (l.tax_amount_cents ?? 0) > 0);
    return docRates(ratesOn(tax.province, dateKey(issuedAt, zone)), registered);
}

interface PricedLine {
    amountCents: number;
    taxClass: ItemTaxClass;
    included: boolean;
}

interface DocPricing {
    lines: {
        taxByCode: Record<string, number>;
        taxCents: number;
        baseCents: number;
        codes: string[];
    }[];
    taxes: PrintedDocTax[];
    subtotalCents: number;
    taxCents: number;
    totalCents: number;
}

export type DiscountKind = "percent" | "amount";

// value is a whole percent (10) or cents (500), as the server stores it.
export interface SaleDiscount {
    kind: DiscountKind;
    value: number;
    reason: string | null;
}

// the best member discount among a client's active memberships, on retail lines
export const MEMBER_DISCOUNT_SQL = `
SELECT MAX(i.member_discount_bps) AS bps FROM subscriptions su JOIN items i ON i.id = su.item_id
WHERE su.client_id = ? AND su.status = 'active' AND i.member_discount_bps > 0`;
export const RETAIL_ITEMS_SQL = "SELECT id FROM items WHERE kind = 'product'";

/** The previous lines when no line changed, so an effect that applies a rule doesn't render again. */
export function unchangedOr<T>(before: T[], after: T[]): T[] {
    return after.every((item, i) => item === before[i]) ? before : after;
}

/** The member discount as a line discount, named so the receipt says what it is. */
export function memberDiscount(bps: number): SaleDiscount {
    return { kind: "percent", value: bps / 100, reason: MEMBER_DISCOUNT_REASON };
}

/** A retail line takes the member discount; one staff cleared or gave for another reason keeps its own. */
export function withMemberDiscount<L extends { discount: SaleDiscount | null }>(
    line: L,
    retail: boolean,
    bps: number | null,
): L {
    const member = line.discount?.reason === MEMBER_DISCOUNT_REASON;
    if (!retail || (line.discount !== null && !member)) return line;
    if (bps === null) return member ? { ...line, discount: null } : line;
    return { ...line, discount: memberDiscount(bps) };
}

/** Split `total` in whole cents by weight, largest remainder first, so the parts always add up. */
export function allocate(total: number, weights: readonly number[]): number[] {
    const sum = weights.reduce((a, b) => a + b, 0);
    if (total === 0 || sum <= 0) return weights.map(() => 0);
    const parts = weights.map((w) => Math.floor((total * w) / sum));
    const order = weights
        .map((w, i) => ({ i, r: (total * w) % sum }))
        .sort((a, b) => b.r - a.r || a.i - b.i);
    let left = total - parts.reduce((a, b) => a + b, 0);
    for (const { i } of order) {
        if (left <= 0) break;
        parts[i] = (parts[i] ?? 0) + 1;
        left -= 1;
    }
    return parts;
}

/** What a discount takes off `baseCents`, never more than the base (percent rounds half up). */
export function discountCents(baseCents: number, discount: SaleDiscount | null): number {
    if (discount === null || baseCents <= 0) return 0;
    const off =
        discount.kind === "percent"
            ? Math.floor((baseCents * discount.value * 2 + 100) / 200)
            : discount.value;
    return Math.min(baseCents, Math.max(0, off));
}

/** Tax per line and per code over the included lines, as the server works it out. */
export function priceDoc(
    lines: readonly PricedLine[],
    rates: readonly DocRate[],
    inclusive = false,
): DocPricing {
    const priced = lines.map((l) => {
        const taxByCode = lineTax(l.amountCents, l.taxClass, rates, inclusive);
        const taxCents = Object.values(taxByCode).reduce((a, b) => a + b, 0);
        const baseCents = inclusive ? l.amountCents - taxCents : l.amountCents;
        return { taxByCode, taxCents, baseCents, codes: Object.keys(taxByCode) };
    });
    const kept = lines.map((l, i) => ({ l, t: priced[i] })).filter((x) => x.l.included);
    const taxes: PrintedDocTax[] = rates
        .map((r) => {
            const on = kept.filter((x) => x.t !== undefined && r.code in x.t.taxByCode);
            return {
                code: r.code,
                label: taxRateLabel(r.code, r.ppm / 100),
                baseCents: on.reduce((sum, x) => sum + (x.t?.baseCents ?? 0), 0),
                cents: on.reduce((sum, x) => sum + (x.t?.taxByCode[r.code] ?? 0), 0),
            };
        })
        .filter((t) => t.cents !== 0);
    const subtotalCents = kept.reduce((sum, x) => sum + (x.t?.baseCents ?? 0), 0);
    const taxCents = taxes.reduce((sum, t) => sum + t.cents, 0);
    return { lines: priced, taxes, subtotalCents, taxCents, totalCents: subtotalCents + taxCents };
}

function rateNote(rates: readonly DocRate[]): string {
    return rates.length === 0
        ? s.noTaxNote
        : s.taxNote(
              formatList(
                  rates.map((r) => taxRateLabel(r.code, r.ppm / 100)),
                  "unit",
              ),
          );
}

type InvoiceStatus = "draft" | "sent" | "partial" | "overdue" | "paid" | "refunded" | "void";

function invoiceIntent(status: string): Intent {
    switch (status) {
        case "paid":
            return "success";
        case "sent":
            return "accent";
        case "partial":
            return "warning";
        case "overdue":
            return "danger";
        default:
            return "neutral";
    }
}

function estimateStatusIntent(status: string): Intent {
    switch (status) {
        case "accepted":
        case "converted":
            return "success";
        case "sent":
            return "accent";
        case "declined":
            return "danger";
        case "expired":
            return "warning";
        default:
            return "neutral";
    }
}

/** Days past due for an unpaid sent invoice; 0 when it isn't late. */
export function daysOverdue(row: InvoiceRow, zone: string, now: Date = new Date()): number {
    if (row.due_at === null || (row.balance_cents ?? 0) <= 0) return 0;
    if (!["sent", "partial", "overdue"].includes(row.status)) return 0;
    return Math.max(0, -daysUntil(parseTimestamp(row.due_at), zone, now));
}

/** The status a person reads: a sent invoice past its due date is overdue the day after. */
export function invoiceStatus(
    row: InvoiceRow,
    zone: string,
    now: Date = new Date(),
): InvoiceStatus {
    const late = daysOverdue(row, zone, now) > 0;
    if (row.status === "sent" && late) return "overdue";
    return (
        ["draft", "sent", "partial", "overdue", "paid", "refunded", "void"].includes(row.status)
            ? row.status
            : "sent"
    ) as InvoiceStatus;
}

function dueLabel(row: InvoiceRow, status: InvoiceStatus, now: Date, zone: string): string {
    if (status === "draft") return s.notSent;
    if (status === "void") return s.voidedOn(shortDate(row.voided_at ?? row.created_at, zone));
    if (status === "paid" || status === "refunded") return s.paidOn(shortDate(row.paid_at, zone));
    const late = daysOverdue(row, zone, now);
    if (late > 0) return s.overdueBy(late);
    if (row.due_at === null) return "";
    return daysUntil(parseTimestamp(row.due_at), zone, now) === 0
        ? s.dueToday
        : s.dueOn(shortDate(row.due_at, zone));
}

export function invoiceLabel(number: number | null): string {
    return number === null ? s.draftInvoice : s.invoiceNo(number);
}

function estimateLabel(number: number | null): string {
    return number === null ? s.draftEstimate : s.estimateNo(number);
}

export type InvoiceSegment = "all" | "open" | "overdue" | "draft" | "paid" | "void";
const SEGMENTS: InvoiceSegment[] = ["all", "open", "overdue", "draft", "paid", "void"];

interface InvoiceListRow {
    row: InvoiceRow;
    status: InvoiceStatus;
    statusLabel: string;
    intent: Intent;
    number: string;
    issuedLabel: string;
    dueLabel: string;
    late: boolean;
    totalCents: number;
}

function inSegment(seg: InvoiceSegment, r: InvoiceListRow): boolean {
    switch (seg) {
        case "all":
            return r.status !== "void";
        case "open":
            return ["sent", "partial", "overdue"].includes(r.status);
        case "overdue":
            return r.late;
        case "draft":
            return r.status === "draft";
        case "paid":
            return r.status === "paid" || r.status === "refunded";
        case "void":
            return r.status === "void";
    }
}

export function listRow(row: InvoiceRow, zone: string, now: Date = new Date()): InvoiceListRow {
    const status = invoiceStatus(row, zone, now);
    return {
        row,
        status,
        statusLabel: s.statusLabel[status],
        intent: invoiceIntent(status),
        number: row.number === null ? (row.charge_name ?? s.dash) : s.number(row.number),
        issuedLabel: row.issued_at === null ? s.dash : shortDate(row.issued_at, zone),
        dueLabel: dueLabel(row, status, now, zone),
        late: daysOverdue(row, zone, now) > 0,
        totalCents: (row.total_cents ?? 0) + row.tip_cents,
    };
}

interface InvoiceStats {
    outstandingCents: number;
    overdueCents: number;
}

export function invoiceStats(rows: readonly InvoiceListRow[]): InvoiceStats {
    const balance = (xs: InvoiceListRow[]): number =>
        xs.reduce((a, r) => a + (r.row.balance_cents ?? 0), 0);
    return {
        outstandingCents: balance(rows.filter((r) => inSegment("open", r))),
        overdueCents: balance(rows.filter((r) => r.late)),
    };
}

function searchInvoices<T extends { row: { client_name: string | null; number: number | null } }>(
    rows: readonly T[],
    q: string,
): T[] {
    const t = q.trim().toLowerCase().replace(/^#/, "");
    if (!t) return [...rows];
    return rows.filter(
        (r) =>
            (r.row.client_name ?? "").toLowerCase().includes(t) ||
            (r.row.number !== null && String(r.row.number).includes(t)),
    );
}

interface InvoiceDesk {
    load: Load;
    segment: InvoiceSegment;
    setSegment: (s: InvoiceSegment) => void;
    segments: { key: InvoiceSegment; label: string }[];
    q: string;
    setQ: (q: string) => void;
    rows: InvoiceListRow[];
    summary: string | undefined;
    overdue: string | undefined;
    emptyMessage: string;
    nothingYet: boolean;
}

/** Invoices with the money summary, segment counts (void left out of All) and search. */
export function useInvoiceDesk(initialSegment: InvoiceSegment = "all"): InvoiceDesk {
    const query = useQuery<InvoiceRow>(INVOICES_SQL);
    const [segment, setSegment] = useState<InvoiceSegment>(initialSegment);
    const [q, setQ] = useState("");
    const zone = useBusinessZone();
    const all = useMemo(() => query.data.map((r) => listRow(r, zone)), [query.data, zone]);
    const load = useReplicaLoad([query], all.length === 0);
    const rows = useMemo(
        () =>
            searchInvoices(
                all.filter((r) => inSegment(segment, r)),
                q,
            ),
        [all, segment, q],
    );
    const stats = invoiceStats(all);
    const counted = all.filter((r) => r.status !== "void");
    return {
        load,
        segment,
        setSegment,
        segments: SEGMENTS.map((key) => {
            const n = all.filter((r) => inSegment(key, r)).length;
            const label = s.segments[key];
            return { key, label: key !== "all" && n > 0 ? s.segmentCount(label, n) : label };
        }),
        q,
        setQ,
        rows,
        summary:
            load.state === "ready"
                ? s.summary(counted.length, formatMoney(stats.outstandingCents, BUSINESS_CURRENCY))
                : undefined,
        overdue:
            load.state === "ready" && stats.overdueCents > 0
                ? s.overdueAmount(formatMoney(stats.overdueCents, BUSINESS_CURRENCY))
                : undefined,
        emptyMessage: q !== "" ? s.emptySearch : s.emptySegment(s.segments[segment]),
        nothingYet: all.length === 0,
    };
}

interface DocPaymentView {
    id: string;
    kind: string;
    label: string;
    detail: string;
    amountCents: number;
    pending: boolean;
    refund: boolean;
    refundable: boolean;
    payment: PaymentRow;
}

export interface InvoiceRecord {
    row: InvoiceRow;
    title: string;
    status: InvoiceStatus;
    statusLabel: string;
    intent: Intent;
    lines: PrintedDocLine[];
    lineDetail: (line: PrintedDocLine) => string;
    taxes: PrintedDocTax[];
    totals: DocTotalLine[];
    balanceCents: number;
    currency: string;
    zone: string;
    // a just-recorded payment whose new balance has not reached this device yet
    settling: Arrival;
    facts: { label: string; value: string }[];
    payments: DocPaymentView[];
    timeline: TimelineEntry[];
    payUrl: string | null;
    // the client's page for the invoice, which still shows it once paid; payUrl is only for paying
    pageUrl: string | null;
    dueLabel: string;
    canEdit: boolean;
    canSend: boolean;
    canRemind: boolean;
    canRecord: boolean;
    canVoid: boolean;
    rateNote: string;
}

function methodLabel(method: string | null): string {
    return s.method[method ?? "other"] ?? s.method.other;
}

/** Lines at their price before discounts, which the totals then take off below the items. */
function docLines(lines: readonly LineRow[], pricing: DocPricing): PrintedDocLine[] {
    return lines.map((l, i) => ({
        id: l.id,
        description: l.description,
        subject: null,
        quantity: l.quantity,
        unitCents: l.unit_amount_cents,
        amountCents: l.amount_cents + (l.discount_cents ?? 0) + (l.sale_discount_cents ?? 0),
        taxCodes: pricing.lines[i]?.codes ?? [],
    }));
}

function lineDetail(line: PrintedDocLine, currency: string): string {
    const parts = [s.qtyTimes(line.quantity, formatMoney(line.unitCents, currency))];
    if (line.taxCodes.length > 0) parts.push(taxList(line.taxCodes.map(taxName)));
    return formatParts(parts);
}

export function issuedTaxes(
    pricing: Pick<DocPricing, "taxes">,
    journal: readonly { code: string; cents: number }[],
): PrintedDocTax[] {
    if (journal.length === 0) return pricing.taxes;
    return journal
        .filter((t) => t.cents !== 0)
        .map((t) => {
            const computed = pricing.taxes.find((x) => x.code === t.code);
            return {
                code: t.code,
                label: computed?.label ?? taxName(t.code),
                baseCents: computed?.baseCents ?? 0,
                cents: t.cents,
            };
        });
}

function creditLabel(c: CreditRow, currency: string): string {
    const amount = formatMoney(Math.abs(c.cents), currency);
    switch (c.event) {
        case "reversal":
            return s.event.depositReturned(amount);
        case "application":
            return s.event.depositApplied(amount);
        case "dispute":
            return s.event.disputed(amount);
        case "dispute_won":
            return s.event.disputeWon(amount);
        case "dispute_lost":
            return s.event.disputeLost(amount);
        default:
            return s.event.payment(amount, methodLabel(c.method));
    }
}

export function useInvoiceRecord(id: string | null, payBase: string): InvoiceRecord | null {
    const row = useQuery<InvoiceRow>(INVOICE_SQL, [id ?? ""]).data[0] ?? null;
    const lines = useQuery<LineRow>(LINES_SQL, [id ?? ""]).data;
    const journal = useQuery<{ code: string; cents: number }>(TAX_BY_CODE_SQL, [
        id === null ? "" : `invoice:${id}`,
    ]).data;
    const entries = useQuery<CreditRow>(INVOICE_CREDITS_SQL, [id ?? ""]).data;
    const payments = useInvoicePayments(id ?? "");
    const tax = useTaxSetup();
    const zone = useBusinessZone();
    const settling = useArrival(
        id === null ? null : invoiceBalanceKey(id),
        row?.balance_cents ?? 0,
    );
    if (row === null) return null;
    const now = new Date();
    const status = invoiceStatus(row, zone, now);
    const currency = row.currency;
    const issuedAt =
        row.status === "draft" ? null : parseTimestamp(row.issued_at ?? row.created_at);
    const rates = documentRates(tax, lines, issuedAt, zone);
    const pricing = priceDoc(
        lines.map((l) => ({
            amountCents: l.amount_cents,
            taxClass: asTaxClass(l.tax_class),
            included: true,
        })),
        rates,
    );
    const draft = row.status === "draft";
    const taxes = draft ? pricing.taxes : issuedTaxes(pricing, journal);
    const balanceCents = row.balance_cents ?? 0;
    // a deposit refunded after it was applied no longer pays the invoice down
    const credits = entries.filter(
        (c) => (c.event === "payment" || c.event === "application") && c.reversed === 0,
    );
    const totals: DocTotalLine[] = [
        ...discountTotals(row.subtotal_cents ?? 0, storedDiscounts(lines, row.discount_reason)),
        { key: "subtotal", label: s.subtotal, cents: row.subtotal_cents ?? 0, kind: "subtotal" },
        ...taxes.map((t): DocTotalLine => ({
            key: t.code,
            label: t.label,
            cents: t.cents,
            kind: "tax",
        })),
        ...(row.tip_cents > 0
            ? [{ key: "tip", label: s.tip, cents: row.tip_cents, kind: "tax" } as const]
            : []),
        {
            key: "total",
            label: s.total,
            cents: (row.total_cents ?? 0) + row.tip_cents,
            kind: "total",
        },
        ...credits.map((c): DocTotalLine => ({
            key: c.id,
            label:
                c.event === "application"
                    ? s.depositApplied
                    : s.paymentOn(methodLabel(c.method), shortDate(c.occurred_at, zone)),
            cents: c.cents,
            kind: "credit",
        })),
    ];
    const refunds = payments.filter((pm) => pm.kind === "refund" && pm.status === "succeeded");
    const dueOnceSent = row.due_once_sent_cents ?? row.total_cents ?? 0;
    // a draft shows the visit deposit that sending it applies, so its balance matches the text
    if (draft && dueOnceSent < (row.total_cents ?? 0))
        totals.push(
            {
                key: "held",
                label: s.depositHeld,
                cents: (row.total_cents ?? 0) - dueOnceSent,
                kind: "credit",
            },
            { key: "balance", label: s.balanceDue, cents: dueOnceSent, kind: "balance" },
        );
    if (!draft)
        totals.push({ key: "balance", label: s.balanceDue, cents: balanceCents, kind: "balance" });
    for (const r of refunds)
        totals.push({
            key: r.id,
            label: s.refundedOn(r.credit_note ?? "", shortDate(r.paid_at ?? r.created_at, zone)),
            cents: r.amount_cents,
            kind: "subtotal",
        });
    const refundedOf = (id: string): number =>
        refunds.filter((r) => r.parent_payment_id === id).reduce((n, r) => n + r.amount_cents, 0);
    // the server takes no other refund on a payment while one is still processing
    const processing = (id: string): boolean =>
        payments.some((r) => r.parent_payment_id === id && r.status === "pending");

    const paymentViews: DocPaymentView[] = payments
        .filter((pm) => pm.status !== "failed" && pm.status !== "canceled")
        .map((pm) => ({
            id: pm.id,
            kind: pm.kind,
            label:
                pm.kind !== "refund"
                    ? methodLabel(pm.method)
                    : pm.credit_note === null
                      ? s.refundBadge
                      : s.creditNote(pm.credit_note),
            detail: formatParts([
                shortDate(pm.paid_at ?? pm.created_at, zone),
                pm.reference,
                pm.status === "pending" ? s.paymentPending : null,
            ]),
            amountCents: pm.amount_cents,
            pending: pm.status === "pending",
            refund: pm.kind === "refund",
            refundable:
                pm.kind !== "refund" &&
                pm.status === "succeeded" &&
                !disputeBarsRefund(pm.dispute_status) &&
                !processing(pm.id) &&
                refundedOf(pm.id) < pm.amount_cents,
            payment: pm,
        }));

    const timeline: TimelineEntry[] = [
        {
            key: "created",
            label: s.event.created,
            at: stampLabel(parseTimestamp(row.created_at), zone, now),
            intent: "neutral",
        },
    ];
    if (row.issued_at !== null)
        timeline.push({
            key: "sent",
            // a membership renewal is charged to the saved card, never sent
            label: row.charge_name === null ? s.event.sent : s.event.issued,
            at: stampLabel(parseTimestamp(row.issued_at), zone, now),
            intent: "accent",
        });
    const voidedAt = row.voided_at === null ? null : parseTimestamp(row.voided_at).getTime();
    // voiding takes every deposit back off, which the void entry already says
    const voidedOff = (c: CreditRow): boolean =>
        c.event === "reversal" &&
        voidedAt !== null &&
        (c.occurred_at === null || parseTimestamp(c.occurred_at).getTime() >= voidedAt);
    for (const c of entries.filter((x) => !voidedOff(x)))
        timeline.push({
            key: `c-${c.id}`,
            label: creditLabel(c, currency),
            at: c.occurred_at === null ? "" : stampLabel(parseTimestamp(c.occurred_at), zone, now),
            intent:
                c.event === "reversal" || c.event === "dispute" || c.event === "dispute_lost"
                    ? "danger"
                    : "success",
        });
    for (const pm of payments.filter((x) => x.kind === "refund" && x.status === "succeeded"))
        timeline.push({
            key: `r-${pm.id}`,
            label: s.event.refund(formatMoney(pm.amount_cents, currency)),
            at: stampLabel(parseTimestamp(pm.paid_at ?? pm.created_at), zone, now),
            intent: "danger",
        });
    if (row.voided_at !== null)
        timeline.push({
            key: "void",
            label: s.event.voided,
            at: stampLabel(parseTimestamp(row.voided_at), zone, now),
            intent: "danger",
        });

    const open = ["sent", "partial", "overdue"].includes(status);
    return {
        row,
        title: row.charge_name ?? invoiceLabel(row.number),
        status,
        statusLabel: s.statusLabel[status],
        intent: invoiceIntent(status),
        lines: docLines(lines, pricing),
        lineDetail: (line) => lineDetail(line, currency),
        taxes,
        totals,
        balanceCents,
        currency,
        zone,
        settling,
        facts: [
            {
                label: s.balanceDue,
                value: formatMoney(draft ? dueOnceSent : balanceCents, currency),
            },
            {
                label: s.colIssued,
                value: row.issued_at === null ? s.notSent : shortDate(row.issued_at, zone),
            },
            { label: s.colDue, value: row.due_at === null ? s.dash : shortDate(row.due_at, zone) },
        ],
        payments: paymentViews,
        timeline,
        payUrl: row.pay_token !== null && open ? payLinkUrl(payBase, row.pay_token) : null,
        pageUrl: row.pay_token !== null ? payLinkUrl(payBase, row.pay_token) : null,
        dueLabel: dueLabel(row, status, now, zone),
        canEdit: draft,
        canSend: draft,
        canRemind: open,
        canRecord: open && balanceCents > 0 && settling !== "arriving",
        // a deposit goes back to its visit on void, and the server refuses a payment in progress
        canVoid:
            draft ||
            (status !== "void" &&
                status !== "paid" &&
                status !== "refunded" &&
                !credits.some((c) => c.event === "payment")),
        rateNote: rateNote(rates),
    };
}

interface InvoiceActions {
    busy: boolean;
    error: string | null;
    notice: string | null;
    dismiss: () => void;
    send: (rec: InvoiceRecord) => void;
    remind: (rec: InvoiceRecord) => void;
    voidIt: (rec: InvoiceRecord) => void;
}

/** Send, remind and void; `status` is the invoice's as the replica shows it, so a refusal clears once it changes. */
export function useInvoiceActions(api: ApiLike, status: string | null): InvoiceActions {
    const { busy, error, setError, run } = useAsyncAction();
    const [notice, setNotice] = useState<string | null>(null);
    const attempt = useRef<Attempt | null>(null);
    const shown = useRef(status);
    useEffect(() => {
        if (shown.current === status) return;
        shown.current = status;
        setError(null);
    }, [status, setError]);
    const act = (path: string, message: (res: { number: number | null }) => string): void => {
        setNotice(null);
        const idempotencyKey = attemptKey(attempt, path);
        run(
            async () => {
                const res = await api.post<{ number: number | null }>(path, {}, { idempotencyKey });
                attempt.current = null;
                setNotice(message(res));
            },
            { errorMessage: actionFailure },
        );
    };
    return {
        busy,
        error,
        notice,
        dismiss: () => {
            setNotice(null);
            setError(null);
        },
        send: (rec) => {
            afterReview(
                {
                    title: strings.previews.title,
                    confirmLabel:
                        rec.row.status === "draft" ? s.sendInvoice : strings.previews.sendAgain,
                    load: outgoing.invoiceSend(api, rec.row.id),
                    document: { kind: "invoice", id: rec.row.id },
                },
                () => {
                    act(`/v1/invoices/${rec.row.id}/send`, (res) =>
                        s.invoiceSentTo(res.number ?? 0, rec.row.client_name ?? ""),
                    );
                },
            );
        },
        remind: (rec) => {
            afterReview(
                {
                    title: strings.previews.title,
                    confirmLabel: strings.previews.sendReminder,
                    load: outgoing.invoiceRemind(api, rec.row.id),
                    document: { kind: "invoice", id: rec.row.id },
                },
                () => {
                    act(`/v1/invoices/${rec.row.id}/remind`, () =>
                        s.reminderSentTo(rec.row.client_name ?? ""),
                    );
                },
            );
        },
        voidIt: (rec) => {
            act(`/v1/invoices/${rec.row.id}/void`, () => s.invoiceVoided(rec.title));
        },
    };
}

export function printedInvoice(
    rec: InvoiceRecord,
    letterhead: Letterhead,
    fallbackColor: string,
): PrintedDoc {
    const r = rec.row;
    const paid = rec.status === "paid" || rec.status === "refunded";
    return printedDoc(
        {
            kind: "invoice",
            currency: rec.currency,
            number: r.number === null ? null : String(r.number),
            reference: r.charge_name,
            partyName: r.client_name ?? "",
            meta: [
                {
                    label: r.number === null && r.charge_name !== null ? p.plan : p.invoiceNumber,
                    value:
                        r.number === null ? (r.charge_name ?? p.draftNumber) : s.number(r.number),
                },
                {
                    label: p.issued,
                    value: r.issued_at === null ? s.notSent : longDate(r.issued_at, rec.zone),
                },
                { label: p.due, value: r.due_at === null ? s.dash : longDate(r.due_at, rec.zone) },
            ],
            lines: rec.lines,
            taxes: rec.taxes,
            totals: rec.totals,
            headline: {
                label: s.balanceDue,
                cents: rec.status === "draft" ? (r.total_cents ?? 0) : rec.balanceCents,
            },
            stamp: rec.status === "refunded" ? p.refundedStamp : paid ? p.paidStamp : null,
            payUrl: paid ? null : rec.payUrl,
            instructions: paid || rec.payUrl === null ? [] : [p.payOnline(rec.payUrl)],
            message: r.notes,
        },
        letterhead,
        fallbackColor,
    );
}

export type EstimateSegment = "all" | "draft" | "sent" | "accepted" | "closed";
const ESTIMATE_SEGMENTS: EstimateSegment[] = ["all", "draft", "sent", "accepted", "closed"];

interface EstimateListRow {
    row: EstimateRow;
    status: string;
    statusLabel: string;
    intent: Intent;
    number: string;
    validLabel: string;
}

function estimateShown(row: EstimateRow): string {
    return row.converted_invoice_id !== null ? "converted" : row.status;
}

function validLabel(row: EstimateRow, status: string, now: Date, zone: string): string {
    if (status === "converted")
        return s.convertedTo(
            row.converted_number === null ? s.dash : s.number(row.converted_number),
        );
    if (status === "accepted") return s.acceptedOn(shortDate(row.accepted_at, zone));
    if (status === "declined") return s.declinedOn(shortDate(row.declined_at, zone));
    if (row.valid_until === null) return s.notSent;
    if (status === "expired") return s.expiredOn(shortDate(row.valid_until, zone));
    const left = daysUntil(combineDayAndTime(row.valid_until, "23:59", zone), zone, now);
    return status === "sent" && left <= 7
        ? s.expiresIn(Math.max(0, left))
        : s.validUntil(shortDate(row.valid_until, zone));
}

function estimateListRow(row: EstimateRow, now: Date, zone: string): EstimateListRow {
    const status = estimateShown(row);
    return {
        row,
        status,
        statusLabel: s.estimateStatus[status] ?? status,
        intent: estimateStatusIntent(status),
        number: row.number === null ? s.dash : s.number(row.number),
        validLabel: validLabel(row, status, now, zone),
    };
}

function inEstimateSegment(seg: EstimateSegment, r: EstimateListRow): boolean {
    switch (seg) {
        case "all":
            return true;
        case "draft":
            return r.status === "draft";
        case "sent":
            return r.status === "sent";
        case "accepted":
            return r.status === "accepted";
        case "closed":
            return ["converted", "declined", "expired"].includes(r.status);
    }
}

interface EstimateDesk {
    load: Load;
    segment: EstimateSegment;
    setSegment: (s: EstimateSegment) => void;
    segments: { key: EstimateSegment; label: string }[];
    q: string;
    setQ: (q: string) => void;
    rows: EstimateListRow[];
    summary: string | undefined;
    emptyMessage: string;
    nothingYet: boolean;
}

export function useEstimateDesk(): EstimateDesk {
    const zone = useBusinessZone();
    const query = useQuery<EstimateRow>(ESTIMATES_SQL, [dateKey(new Date(), zone)]);
    const [segment, setSegment] = useState<EstimateSegment>("all");
    const [q, setQ] = useState("");
    const all = useMemo(
        () => query.data.map((r) => estimateListRow(r, new Date(), zone)),
        [query.data, zone],
    );
    const load = useReplicaLoad([query], all.length === 0);
    const rows = useMemo(
        () =>
            searchInvoices(
                all.filter((r) => inEstimateSegment(segment, r)),
                q,
            ),
        [all, segment, q],
    );
    const waiting = all
        .filter((r) => r.status === "sent")
        .reduce((a, r) => a + (r.row.total_cents ?? 0), 0);
    return {
        load,
        segment,
        setSegment,
        segments: ESTIMATE_SEGMENTS.map((key) => {
            const n = all.filter((r) => inEstimateSegment(key, r)).length;
            const label = s.estimateSegments[key];
            return { key, label: key !== "all" && n > 0 ? s.segmentCount(label, n) : label };
        }),
        q,
        setQ,
        rows,
        summary:
            load.state === "ready"
                ? s.estimatesSummary(all.length, formatMoney(waiting, BUSINESS_CURRENCY))
                : undefined,
        emptyMessage:
            q !== "" ? s.emptySearch : s.emptyEstimateSegment(s.estimateSegments[segment]),
        nothingYet: all.length === 0,
    };
}

interface EstimateLineView extends PrintedDocLine {
    optional: boolean;
    selected: boolean;
    note: string | null;
}

export interface EstimateRecord {
    row: EstimateRow;
    title: string;
    status: string;
    statusLabel: string;
    intent: Intent;
    validLabel: string;
    // what validLabel answers: its date while open, its outcome once answered, converted or expired
    validTitle: string;
    lines: EstimateLineView[];
    lineDetail: (line: PrintedDocLine) => string;
    taxes: PrintedDocTax[];
    totals: DocTotalLine[];
    timeline: TimelineEntry[];
    acceptUrl: string | null;
    zone: string;
    canEdit: boolean;
    canSend: boolean;
    canAccept: boolean;
    canDecline: boolean;
    canConvert: boolean;
    // why Convert is hidden while a booked visit bills the estimate's products
    convertNote: string | null;
    canBook: boolean;
    booked: { id: string; when: string } | null;
    rateNote: string;
}

/** Staff answer a sent estimate or change its answer until it converts; a booked one stays accepted. */
export function estimateCanAnswer(
    status: string,
    row: Pick<EstimateRow, "booking_id">,
): { accept: boolean; decline: boolean } {
    return {
        accept: status === "sent" || status === "declined",
        decline: status === "sent" || (status === "accepted" && row.booking_id === null),
    };
}

/** An accepted estimate is booked once; canceling that visit frees it to be booked again. */
export function estimateCanBook(
    status: string,
    row: Pick<EstimateRow, "converted_invoice_id" | "booking_id">,
): boolean {
    return status === "accepted" && row.converted_invoice_id === null && row.booking_id === null;
}

/** A sent or accepted estimate converts once, and not while a booked visit bills its products. */
export function estimateCanConvert(
    status: string,
    row: Pick<EstimateRow, "converted_invoice_id" | "booking_id">,
): boolean {
    return estimateConvertible(status, row) && row.booking_id === null;
}

function estimateConvertible(
    status: string,
    row: Pick<EstimateRow, "converted_invoice_id">,
): boolean {
    return (status === "sent" || status === "accepted") && row.converted_invoice_id === null;
}

/** An open estimate is quoted at today's rates, so its totals come from that pricing. */
export function estimateTotals(
    row: Pick<EstimateRow, "accepted_at" | "subtotal_cents" | "total_cents">,
    pricing: Pick<DocPricing, "taxes" | "subtotalCents" | "totalCents">,
    discounts: DocDiscounts,
): DocTotalLine[] {
    const open = row.accepted_at === null;
    const subtotalCents = open ? pricing.subtotalCents : (row.subtotal_cents ?? 0);
    return [
        ...discountTotals(subtotalCents, discounts),
        {
            key: "subtotal",
            label: s.subtotal,
            cents: subtotalCents,
            kind: "subtotal",
        },
        ...pricing.taxes.map((t): DocTotalLine => ({
            key: t.code,
            label: t.label,
            cents: t.cents,
            kind: "tax",
        })),
        {
            key: "total",
            label: s.total,
            cents: open ? pricing.totalCents : (row.total_cents ?? 0),
            kind: "total",
        },
    ];
}

function estimateLinkUrl(base: string, token: string): string {
    return `${base.replace(/\/+$/, "")}/e/${encodeURIComponent(token)}`;
}

export function useEstimateRecord(id: string | null, payBase: string): EstimateRecord | null {
    const zone = useBusinessZone();
    const estimates = useQuery<EstimateRow>(ESTIMATES_SQL, [dateKey(new Date(), zone)]).data;
    const lines = useQuery<LineRow>(LINES_SQL, [id ?? ""]).data;
    const tax = useTaxSetup();
    const row = estimates.find((e) => e.id === id) ?? null;
    if (row === null) return null;
    const now = new Date();
    const view = estimateListRow(row, now, zone);
    // an open estimate is quoted at today's rates; an accepted one keeps its acceptance rates
    const accepted = row.accepted_at === null ? null : parseTimestamp(row.accepted_at);
    const rates = documentRates(tax, lines, accepted, zone);
    const included = (l: LineRow): boolean => l.optional !== 1 || l.selected === 1;
    const pricing = priceDoc(
        lines.map((l) => ({
            amountCents: l.amount_cents,
            taxClass: asTaxClass(l.tax_class),
            included: included(l),
        })),
        rates,
    );
    const answered = row.status === "accepted" || row.converted_invoice_id !== null;
    const timeline: TimelineEntry[] = [
        {
            key: "created",
            label: s.event.created,
            at: stampLabel(parseTimestamp(row.created_at), zone, now),
            intent: "neutral",
        },
    ];
    if (row.number !== null)
        timeline.push({ key: "sent", label: s.event.sent, at: "", intent: "accent" });
    if (row.accepted_at !== null)
        timeline.push({
            key: "accepted",
            label: s.event.accepted,
            at: stampLabel(parseTimestamp(row.accepted_at), zone, now),
            intent: "success",
        });
    if (row.declined_at !== null)
        timeline.push({
            key: "declined",
            label: s.event.declined,
            at: stampLabel(parseTimestamp(row.declined_at), zone, now),
            intent: "danger",
            quote: row.decline_reason ?? undefined,
        });
    if (row.converted_number !== null)
        timeline.push({
            key: "converted",
            label: s.event.converted(s.number(row.converted_number)),
            at: "",
            intent: "success",
        });
    return {
        row,
        title: estimateLabel(row.number),
        status: view.status,
        statusLabel: view.statusLabel,
        intent: view.intent,
        validLabel: view.validLabel,
        validTitle: view.status === "draft" || view.status === "sent" ? s.colValid : s.colStatus,
        lines: docLines(lines, pricing).map((l, i) => {
            const src = lines[i];
            const optional = src?.optional === 1;
            const selected = src?.selected === 1;
            return {
                ...l,
                optional,
                selected,
                note: !optional
                    ? null
                    : answered
                      ? selected
                          ? s.addOnPicked
                          : s.addOnNotPicked
                      : s.addOnOffered,
            };
        }),
        lineDetail: (line) => lineDetail(line, BUSINESS_CURRENCY),
        zone,
        taxes: pricing.taxes,
        totals: estimateTotals(row, pricing, storedDiscounts(lines, row.discount_reason, included)),
        timeline,
        acceptUrl: row.view_token !== null ? estimateLinkUrl(payBase, row.view_token) : null,
        canEdit: view.status === "draft" || view.status === "sent",
        canSend: view.status === "draft",
        canAccept: estimateCanAnswer(view.status, row).accept,
        canDecline: estimateCanAnswer(view.status, row).decline,
        canConvert: estimateCanConvert(view.status, row),
        convertNote:
            estimateConvertible(view.status, row) && row.booking_id !== null
                ? s.convertOnVisit
                : null,
        canBook: estimateCanBook(view.status, row),
        booked:
            row.booking_id === null || row.booking_starts_at === null
                ? null
                : {
                      id: row.booking_id,
                      when: formatDateTime(parseTimestamp(row.booking_starts_at), zone),
                  },
        rateNote: rateNote(rates),
    };
}

interface EstimateActions {
    busy: boolean;
    error: string | null;
    notice: string | null;
    dismiss: () => void;
    send: (rec: EstimateRecord) => void;
    accept: (rec: EstimateRecord) => void;
    decline: (rec: EstimateRecord) => void;
    convert: (rec: EstimateRecord, onDone?: (invoiceId: string) => void) => void;
}

/** `status` is the estimate's as the replica shows it, so a lost answer clears once its change lands. */
export function useEstimateActions(api: ApiLike, status: string | null): EstimateActions {
    const { busy, error, setError, run } = useAsyncAction();
    const [notice, setNotice] = useState<string | null>(null);
    const convertKey = useRef<Attempt | null>(null);
    const sendKey = useRef<Attempt | null>(null);
    // the status a request whose answer was lost leads to
    const awaited = useRef<string | null>(null);
    useEffect(() => {
        if (awaited.current === null || awaited.current !== status) return;
        awaited.current = null;
        setError(null);
    }, [status, error, setError]);
    const act = <T>(
        lands: string,
        call: () => Promise<T>,
        message: (res: T) => string,
        done?: (res: T) => void,
    ): void => {
        setNotice(null);
        run(
            async () => {
                const res = await call();
                setNotice(message(res));
                done?.(res);
            },
            {
                errorMessage: (e) => {
                    awaited.current = isConnectionFailure(e) ? lands : null;
                    return actionFailure(e);
                },
            },
        );
    };
    return {
        busy,
        error,
        notice,
        dismiss: () => {
            setNotice(null);
            setError(null);
        },
        send: (rec) => {
            afterReview(
                {
                    title: strings.previews.title,
                    confirmLabel: s.sendEstimate,
                    load: outgoing.estimateSend(api, rec.row.id),
                    document: { kind: "estimate", id: rec.row.id },
                },
                () => {
                    const idempotencyKey = attemptKey(sendKey, rec.row.id);
                    act(
                        "sent",
                        () =>
                            api.post<{ number: number | null }>(
                                `/v1/estimates/${rec.row.id}/send`,
                                {},
                                { idempotencyKey },
                            ),
                        (res) => s.estimateSentTo(res.number ?? 0, rec.row.client_name ?? ""),
                        () => {
                            sendKey.current = null;
                        },
                    );
                },
            );
        },
        accept: (rec) => {
            afterReview(
                {
                    title: s.review.acceptTitle(rec.title),
                    message: s.review.answerBody,
                    confirmLabel: s.review.accept,
                },
                () => {
                    act(
                        "accepted",
                        () => api.post(`/v1/estimates/${rec.row.id}/accept`, {}),
                        () => s.estimateMarkedAccepted(rec.title),
                    );
                },
            );
        },
        decline: (rec) => {
            afterReview(
                {
                    title: s.review.declineTitle(rec.title),
                    message: s.review.answerBody,
                    confirmLabel: s.review.decline,
                },
                () => {
                    act(
                        "declined",
                        () => api.post(`/v1/estimates/${rec.row.id}/decline`, {}),
                        () => s.estimateMarkedDeclined(rec.title),
                    );
                },
            );
        },
        convert: (rec, onDone) => {
            const key = attemptKey(convertKey, rec.row.id);
            act(
                "converted",
                () =>
                    api.post<{ id: string }>(
                        `/v1/estimates/${rec.row.id}/convert`,
                        {},
                        { idempotencyKey: key },
                    ),
                () => s.convertedDraft,
                (res) => {
                    convertKey.current = null;
                    onDone?.(res.id);
                },
            );
        },
    };
}

export function printedEstimate(
    rec: EstimateRecord,
    letterhead: Letterhead,
    fallbackColor: string,
): PrintedDoc {
    const r = rec.row;
    // once answered, converted or expired there is nothing left for the client to accept
    const open = rec.status === "draft" || rec.status === "sent";
    const acceptUrl = open ? rec.acceptUrl : null;
    return printedDoc(
        {
            kind: "estimate",
            currency: BUSINESS_CURRENCY,
            number: r.number === null ? null : String(r.number),
            partyName: r.client_name ?? "",
            meta: [
                {
                    label: p.estimateNumber,
                    value: r.number === null ? p.draftNumber : s.number(r.number),
                },
                { label: p.issued, value: longDate(r.created_at, rec.zone) },
                {
                    label: p.validUntil,
                    value: r.valid_until === null ? s.dash : longDate(r.valid_until, rec.zone),
                },
            ],
            // an open estimate still offers its unpicked add-ons; once answered only the picked ones count
            lines: rec.lines.flatMap((l) => {
                const offered = l.optional && !l.selected;
                return offered && !open ? [] : [{ ...l, offered }];
            }),
            taxes: rec.taxes,
            totals: rec.totals,
            headline: { label: p.estimateTotal, cents: r.total_cents ?? 0 },
            payUrl: acceptUrl,
            instructions: [
                ...(acceptUrl !== null ? [p.acceptOnline(acceptUrl)] : []),
                ...(open && r.valid_until !== null
                    ? [p.acceptBy(longDate(r.valid_until, rec.zone))]
                    : []),
            ],
            message: r.notes,
        },
        letterhead,
        fallbackColor,
    );
}

export type DocTerms = "receipt" | "d7" | "d14" | "d30";
const TERM_DAYS: Record<DocTerms, number> = { receipt: 0, d7: 7, d14: 14, d30: 30 };
const DOC_TERMS: DocTerms[] = ["receipt", "d7", "d14", "d30"];
const ESTIMATE_TERMS: DocTerms[] = ["d7", "d14", "d30"];

interface DraftLine {
    description: string;
    quantity: string;
    unit: string;
    itemId: string | null;
    // the visit and member a line was billed for, kept so an edit can't detach them
    bookingId: string | null;
    staffId: string | null;
    taxClass: ItemTaxClass;
    optional: boolean;
    discount: SaleDiscount | null;
}

interface ComposerLine extends DraftLine {
    key: string;
    grossCents: number;
    amountCents: number;
    taxCodes: string[];
    error: string | null;
}

/** An existing draft opened for editing: its client stays fixed, everything else is editable. */
export interface DocDraft {
    id: string;
    number: number | null;
    clientId: string;
    notes: string;
    discount: SaleDiscount | null;
    lines: DraftLine[];
}

export function storedDiscount(
    l: Pick<LineRow, "discount_kind" | "discount_value" | "discount_reason">,
): SaleDiscount | null {
    const kind = l.discount_kind;
    const value = l.discount_value ?? null;
    if ((kind !== "percent" && kind !== "amount") || value === null || value <= 0) return null;
    return { kind, value, reason: l.discount_reason ?? null };
}

export function docDraft(row: InvoiceRow | EstimateRow, lines: readonly LineRow[]): DocDraft {
    return {
        id: row.id,
        number: row.number,
        clientId: row.client_id,
        notes: row.notes ?? "",
        discount: storedDiscount(row),
        lines: lines.map((l) => ({
            description: l.description,
            quantity: formatNumber(l.quantity, { useGrouping: false }),
            unit: formatAmountInput(l.unit_amount_cents, BUSINESS_CURRENCY),
            itemId: l.item_id,
            bookingId: l.booking_id,
            staffId: l.staff_id,
            taxClass: asTaxClass(l.tax_class),
            optional: l.optional === 1,
            discount: storedDiscount(l),
        })),
    };
}

/** A saved invoice or estimate as an editor draft, or null until its row and lines load. */
export function useDocDraft(kind: "invoice" | "estimate", id: string): DocDraft | null {
    const invoices = useInvoices();
    const estimates = useEstimates();
    const lines = useLines(id);
    const row =
        kind === "invoice" ? invoices.find((r) => r.id === id) : estimates.find((r) => r.id === id);
    return row === undefined || lines === null ? null : docDraft(row, lines);
}

let lineSeq = 0;
const keyed = (line: DraftLine): DraftLine & { key: string } => ({
    ...line,
    key: `l${String((lineSeq += 1))}`,
});
const blankLine = (): DraftLine & { key: string } =>
    keyed({
        description: "",
        quantity: "1",
        unit: "",
        itemId: null,
        bookingId: null,
        staffId: null,
        taxClass: "standard",
        optional: false,
        discount: null,
    });

const qtyOf = (l: DraftLine): number => parseNumber(l.quantity) ?? 0;
const unitOf = (l: DraftLine): number => parseCents(l.unit, BUSINESS_CURRENCY) ?? 0;
const isBlank = (l: DraftLine): boolean => l.description.trim() === "" && l.unit.trim() === "";

interface DocComposer {
    kind: "invoice" | "estimate";
    editing: boolean;
    title: string;
    clientId: string;
    setClientId: (id: string) => void;
    lines: ComposerLine[];
    setLine: (key: string, patch: Partial<DraftLine>) => void;
    addLine: () => void;
    removeLine: (key: string) => void;
    setLineDiscount: (key: string, discount: SaleDiscount | null) => void;
    docDiscount: SaleDiscount | null;
    setDocDiscount: (discount: SaleDiscount | null) => void;
    discountBaseCents: number;
    taxed: boolean;
    addCatalogItem: (item: {
        id: string;
        kind: string;
        name: string;
        price_cents: number | null;
        tax_class: string;
    }) => void;
    terms: DocTerms;
    setTerms: (t: DocTerms) => void;
    termOptions: { key: DocTerms; label: string }[];
    taxClassOptions: { key: string; label: string }[];
    message: string;
    setMessage: (v: string) => void;
    pricing: DocPricing;
    totals: DocTotalLine[];
    rateNote: string;
    dirty: boolean;
    clientError: string | null;
    linesError: string | null;
    busy: boolean;
    sending: boolean;
    error: string | null;
    saved: string | null;
    sent: string | null;
    saveDraft: () => void;
    send: () => void;
    startOver: () => void;
    preview: (
        client: { name: string | null } | null,
        letterhead: Letterhead,
        fallbackColor: string,
    ) => PrintedDoc;
}

/** The invoice and estimate composer: lines with their tax class, live totals, save or send in one call. */
export function useDocComposer(
    api: ApiLike,
    kind: "invoice" | "estimate",
    draft?: DocDraft,
): DocComposer {
    const [clientId, setClientId] = useState(draft?.clientId ?? "");
    const [lines, setLines] = useState(() => (draft !== undefined ? draft.lines.map(keyed) : []));
    const memberBps =
        useQuery<{ bps: number | null }>(MEMBER_DISCOUNT_SQL, [clientId]).data[0]?.bps ?? null;
    const retailKey = useQuery<{ id: string }>(RETAIL_ITEMS_SQL)
        .data.map((r) => r.id)
        .join(",");
    // a draft opens as it was saved; the discount follows a client chosen here
    const clientChosen = useRef(false);
    useEffect(() => {
        if (!clientChosen.current) return;
        const retail = new Set(retailKey.split(","));
        setLines((ls) =>
            unchangedOr(
                ls,
                ls.map((l) =>
                    withMemberDiscount(l, l.itemId !== null && retail.has(l.itemId), memberBps),
                ),
            ),
        );
    }, [memberBps, retailKey]);
    const [message, setMessage] = useState(draft?.notes ?? "");
    const [docDiscount, setDocDiscountState] = useState<SaleDiscount | null>(
        draft?.discount ?? null,
    );
    const [docDiscountTouched, setDocDiscountTouched] = useState(false);
    const [chosenTerms, setTerms] = useState<DocTerms>("d14");
    // an invoice switched to an estimate can't keep the pay-now term, which only invoices offer
    const terms = kind === "estimate" && chosenTerms === "receipt" ? "d14" : chosenTerms;
    const [attempted, setAttempted] = useState(false);
    const [dirty, setDirty] = useState(false);
    const [saved, setSaved] = useState<string | null>(null);
    const [sent, setSent] = useState<string | null>(null);
    const [docId, setDocId] = useState<string | null>(draft?.id ?? null);
    const save = useAsyncAction();
    const sendAction = useAsyncAction();
    const keyRef = useRef<Attempt | null>(null);
    const sendKey = useRef<Attempt | null>(null);
    const tax = useTaxSetup();
    const zone = useBusinessZone();
    const rates = docRates(tax.rates, tax.registered);

    const touch = (): void => {
        setDirty(true);
        setSaved(null);
        keyRef.current = null;
    };
    // an invoice bills every line, so a line ticked optional before switching kind still counts
    const optional = (l: DraftLine): boolean => kind === "estimate" && l.optional;
    const gross = lines.map((l) => Math.round(qtyOf(l) * unitOf(l)));
    const lineOff = lines.map((l, i) => discountCents(gross[i] ?? 0, l.discount));
    const bases = gross.map((g, i) => g - (lineOff[i] ?? 0));
    const counted = lines.map((l) => !isBlank(l) && !optional(l));
    const docBase = bases.reduce((sum, v, i) => sum + (counted[i] === true ? v : 0), 0);
    const docOff = discountCents(docBase, docDiscount);
    const shares = allocate(
        docOff,
        bases.map((v, i) => (counted[i] === true ? v : 0)),
    );
    const net = bases.map((v, i) => v - (shares[i] ?? 0));
    const pricing = priceDoc(
        lines.map((l, i) => ({
            amountCents: net[i] ?? 0,
            taxClass: l.taxClass,
            included: counted[i] === true,
        })),
        rates,
    );
    const composerLines: ComposerLine[] = lines.map((l, i) => {
        const incomplete =
            !isBlank(l) && (l.description.trim() === "" || unitOf(l) <= 0 || qtyOf(l) <= 0);
        return {
            ...l,
            grossCents: gross[i] ?? 0,
            amountCents: net[i] ?? 0,
            taxCodes: pricing.lines[i]?.codes ?? [],
            error: attempted && incomplete ? s.lineIncomplete : null,
        };
    });
    const filled = lines.filter((l) => !isBlank(l));
    const valid =
        clientId !== "" &&
        filled.some((l) => !optional(l)) &&
        !composerLines.some(
            (l) => !isBlank(l) && (l.description.trim() === "" || l.grossCents <= 0),
        );

    const body = (): Record<string, unknown> => {
        const due = addDays(new Date(), TERM_DAYS[terms], zone);
        return {
            ...(draft === undefined && docId === null ? { client_id: clientId } : {}),
            lines: filled.map((l) => ({
                description: l.description.trim(),
                quantity: qtyOf(l),
                unit_amount_cents: unitOf(l),
                item_id: l.itemId,
                booking_id: l.bookingId,
                staff_id: l.staffId,
                tax_class: l.taxClass,
                discount: l.discount,
                ...(kind === "estimate" ? { optional: l.optional } : {}),
            })),
            ...(docDiscountTouched || docId === null ? { discount: docDiscount } : {}),
            notes: blankToNull(message),
            ...(kind === "invoice"
                ? { due_at: due.toISOString() }
                : { valid_until: due.toISOString().slice(0, 10) }),
        };
    };
    const path = kind === "invoice" ? "/v1/invoices" : "/v1/estimates";

    const saveDraft = (): void => {
        setAttempted(true);
        if (!valid) return;
        const key = attemptKey(keyRef, [path, body()]);
        save.run(
            async () => {
                if (docId !== null) {
                    await api.patch(`${path}/${docId}`, body());
                } else {
                    const created = await api.post<{ id: string }>(path, body(), {
                        idempotencyKey: key,
                    });
                    setDocId(created.id);
                }
                setDirty(false);
                setSaved(s.draftSaved);
            },
            { errorMessage: s.saveError },
        );
    };

    const send = (): void => {
        setAttempted(true);
        if (!valid) return;
        const key = attemptKey(keyRef, [path, body()]);
        const deliver = (id: string): void => {
            const idempotencyKey = attemptKey(sendKey, [path, id]);
            sendAction.run(
                async () => {
                    await api.post(`${path}/${id}/send`, {}, { idempotencyKey });
                    sendKey.current = null;
                    setSent(s.sentTitle(s.doc.kinds[kind]));
                },
                { errorMessage: s.sendError },
            );
        };
        sendAction.run(
            async () => {
                let id = docId;
                if (id === null) {
                    id = (await api.post<{ id: string }>(path, body(), { idempotencyKey: key })).id;
                    setDocId(id);
                } else {
                    await api.patch(`${path}/${id}`, body());
                }
                setDirty(false);
                const saved = id;
                afterReview(
                    {
                        title: strings.previews.title,
                        confirmLabel: kind === "invoice" ? s.sendInvoice : s.sendEstimate,
                        load:
                            kind === "invoice"
                                ? outgoing.invoiceSend(api, saved)
                                : outgoing.estimateSend(api, saved),
                    },
                    () => {
                        deliver(saved);
                    },
                );
            },
            { errorMessage: s.sendError },
        );
    };

    const lineDiscountCents = lineOff.reduce((sum, v, i) => sum + (counted[i] === true ? v : 0), 0);
    const totals: DocTotalLine[] = [
        ...discountTotals(pricing.subtotalCents, {
            lineCents: lineDiscountCents,
            docCents: docOff,
            reason: docDiscount?.reason,
        }),
        { key: "subtotal", label: s.subtotal, cents: pricing.subtotalCents, kind: "subtotal" },
        ...pricing.taxes.map((t): DocTotalLine => ({
            key: t.code,
            label: t.label,
            cents: t.cents,
            kind: "tax",
        })),
        { key: "total", label: s.total, cents: pricing.totalCents, kind: "total" },
    ];
    const termOptions = (kind === "estimate" ? ESTIMATE_TERMS : DOC_TERMS).map((key) => ({
        key,
        label: s.terms[key],
    }));

    return {
        kind,
        editing: draft !== undefined,
        title:
            kind === "invoice"
                ? draft?.number != null
                    ? s.invoiceNo(draft.number)
                    : draft !== undefined
                      ? s.draftInvoice
                      : s.newInvoice
                : draft?.number != null
                  ? s.estimateNo(draft.number)
                  : draft !== undefined
                    ? s.draftEstimate
                    : s.newEstimate,
        clientId,
        setClientId: (id) => {
            touch();
            clientChosen.current = true;
            setClientId(id);
        },
        lines: composerLines,
        setLine: (key, patch) => {
            touch();
            setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)));
        },
        addLine: () => {
            touch();
            setLines((ls) => [...ls, blankLine()]);
        },
        removeLine: (key) => {
            touch();
            setLines((ls) => ls.filter((l) => l.key !== key));
        },
        setLineDiscount: (key, discount) => {
            touch();
            setLines((ls) => ls.map((l) => (l.key === key ? { ...l, discount } : l)));
        },
        docDiscount,
        setDocDiscount: (discount) => {
            touch();
            setDocDiscountTouched(true);
            setDocDiscountState(discount);
        },
        discountBaseCents: docBase,
        taxed: pricing.taxes.length > 0,
        addCatalogItem: (item) => {
            touch();
            const line = keyed({
                description: item.name,
                quantity: "1",
                unit: formatAmountInput(item.price_cents ?? 0, BUSINESS_CURRENCY),
                itemId: item.id,
                bookingId: null,
                staffId: null,
                taxClass: asTaxClass(item.tax_class),
                optional: false,
                discount:
                    item.kind === "product" && memberBps !== null
                        ? memberDiscount(memberBps)
                        : null,
            });
            setLines((ls) => {
                const last = ls.at(-1);
                return last !== undefined && isBlank(last)
                    ? [...ls.slice(0, -1), line]
                    : [...ls, line];
            });
        },
        terms,
        setTerms: (t) => {
            touch();
            setTerms(t);
        },
        termOptions,
        taxClassOptions: taxOptions(tax.rates),
        message,
        setMessage: (v) => {
            touch();
            setMessage(v);
        },
        pricing,
        totals,
        rateNote: rateNote(rates),
        dirty,
        clientError: attempted && clientId === "" ? s.needClient : null,
        linesError: attempted && !filled.some((l) => !optional(l)) ? s.needLine : null,
        busy: save.busy,
        sending: sendAction.busy,
        error: save.error ?? sendAction.error,
        saved,
        sent,
        saveDraft,
        send,
        startOver: () => {
            setSent(null);
            setSaved(null);
            setAttempted(false);
            setDirty(false);
            setDocId(null);
            setClientId("");
            setMessage("");
            setDocDiscountState(null);
            setDocDiscountTouched(false);
            setLines([]);
            keyRef.current = null;
        },
        preview: (client, letterhead, fallbackColor) => {
            const estimate = kind === "estimate";
            const until = addDays(new Date(), TERM_DAYS[terms], zone).toISOString();
            const shown = composerLines.filter((l) => !isBlank(l) && l.grossCents > 0);
            const number = draft?.number != null ? String(draft.number) : null;
            return printedDoc(
                {
                    kind,
                    currency: BUSINESS_CURRENCY,
                    number,
                    partyName: client?.name ?? s.chooseClient,
                    meta: [
                        {
                            label: estimate ? p.estimateNumber : p.invoiceNumber,
                            value: number ?? p.draftNumber,
                        },
                        { label: p.issued, value: longDate(new Date().toISOString(), zone) },
                        { label: estimate ? p.validUntil : p.due, value: longDate(until, zone) },
                    ],
                    lines: shown.map((l) => ({
                        id: l.key,
                        description: l.description,
                        subject: null,
                        quantity: qtyOf(l),
                        unitCents: unitOf(l),
                        amountCents: l.grossCents,
                        taxCodes: l.taxCodes,
                        offered: optional(l),
                    })),
                    taxes: pricing.taxes,
                    totals,
                    headline: {
                        label: estimate ? p.estimateTotal : s.balanceDue,
                        cents: pricing.totalCents,
                    },
                    instructions: estimate ? [p.acceptBy(longDate(until, zone))] : [],
                    message: blankToNull(message),
                },
                letterhead,
                fallbackColor,
            );
        },
    };
}
