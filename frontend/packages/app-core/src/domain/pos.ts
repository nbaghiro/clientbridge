import { isManager } from "./auth";
import { useBusinessQuery as useQuery } from "../hooks";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
    addDays,
    dateKey,
    daysUntil,
    formatTimeRange,
    parseTimestamp,
    relativeDay,
    relativeDayTime,
    startOfDay,
    useBusinessZone,
} from "../datetime";
import {
    formatAmountInput,
    formatCredit,
    formatList,
    formatMoney,
    formatNumber,
    formatParts,
    formatPercent,
    formatPhone,
    normalizePhone,
    parseCents,
    parseNumber,
    phoneDigits,
    BUSINESS_CURRENCY,
} from "../format";
import { type Load, useAsyncAction, useLoad, useRemote } from "../hooks";
import { strings } from "../strings";
import { type ApiLike, type Attempt, attemptKey, failureMessage } from "../api";
import type { ConfirmOptions, DocTotalLine, Intent, PrintedDocTax } from "../ui";
import {
    type DiscountKind,
    type SaleDiscount,
    allocate,
    discountCents,
    docRates,
    issuedTaxes,
    MEMBER_DISCOUNT_SQL,
    priceDoc,
    invoiceLabel,
    unchangedOr,
    withMemberDiscount,
} from "./billing";
import { afterReview, outgoing } from "./previews";
import { utcBeforeSql, utcFromSql, utcSql } from "../datetime";
import { type VisitCrew, visitCrew } from "./bookings";
import { TEXTS_STOPPED_SQL } from "./broadcasts";
import type { IconName } from "../icons";
import { type ItemRow, ITEMS_SQL, sellableItems, stockState } from "./catalog";
import { type Checkout, NEW_CARD, useCheckout } from "./checkout";
import { parseTags } from "./clients";
import { giftCardAppliedSql, orderStatusSql } from "./ledger";
import {
    canManagePayments,
    disputeBarsRefund,
    purchaseHeldSql,
    type SavedCardRow,
    savedCardLabel,
} from "./payments";
import { discountReason, saleNumber } from "./printing";
import { staffName, staffNameSql } from "./staff";
import { useReplicaLoad } from "./sync";
import { asTaxClass, type DocRate, ratesOn, useTaxSetup } from "./taxes";

interface CheckoutResult {
    order_id: string;
    client_secret: string;
    payment_id: string;
}

interface TerminalConnection {
    tokenProvider: () => Promise<string>;
    locationId: string | null;
}

/** Null until the first connection token arrives with the business's Terminal location. */
export function useTerminalConnection(api: ApiLike): TerminalConnection {
    const [locationId, setLocationId] = useState<string | null>(null);
    const tokenProvider = useCallback(
        () =>
            api
                .post<{
                    secret: string;
                    location_id?: string | null;
                }>("/v1/terminal/connection-token", {})
                .then((r) => {
                    if (r.location_id) setLocationId(r.location_id);
                    return r.secret;
                }),
        [api],
    );
    return { tokenProvider, locationId };
}

// A paid online order moves unfulfilled -> ready -> picked_up; cancelling is a refund, not a status.
type PickupStatus = "unfulfilled" | "preparing" | "ready" | "picked_up";

const PICKUP_FLOW: PickupStatus[] = ["unfulfilled", "preparing", "ready", "picked_up"];

function isPickupStatus(status: string | null): status is PickupStatus {
    return (
        status === "unfulfilled" ||
        status === "preparing" ||
        status === "ready" ||
        status === "picked_up"
    );
}

const STATUS: Record<PickupStatus, { label: string; intent: Intent; empty: string }> = {
    unfulfilled: {
        get label() {
            return strings.pos.pickup.toPack;
        },
        intent: "warning",
        get empty() {
            return strings.pos.pickup.emptyToPack;
        },
    },
    preparing: {
        get label() {
            return strings.publicOrder.preparing;
        },
        intent: "accent",
        get empty() {
            return strings.publicOrder.emptyPreparing;
        },
    },
    ready: {
        get label() {
            return strings.pos.pickup.ready;
        },
        intent: "accent",
        get empty() {
            return strings.pos.pickup.emptyReady;
        },
    },
    picked_up: {
        get label() {
            return strings.pos.pickup.pickedUp;
        },
        intent: "success",
        get empty() {
            return strings.pos.pickup.emptyPickedUp;
        },
    },
};

export function nextPickupStatus(s: PickupStatus): PickupStatus | null {
    return s === "unfulfilled"
        ? "preparing"
        : s === "preparing"
          ? "ready"
          : s === "ready"
            ? "picked_up"
            : null;
}

/** The client is told when an order is ready; nothing is sent when it is picked up. */
function setPickupStatus(
    api: ApiLike,
    orderId: string,
    status: Exclude<PickupStatus, "unfulfilled">,
): Promise<unknown> {
    return api.post(`/v1/orders/${orderId}/pickup`, { status });
}

export const PICKUP_ORDERS_SQL = `
SELECT o.id, o.number, o.client_id, c.name AS client_name, c.phone, o.pickup_status,
       o.total_cents, o.created_at, o.ready_at, o.picked_up_at, o.pickup_from, o.pickup_to, o.note, o.notify_sms
FROM orders o LEFT JOIN clients c ON c.id = o.client_id
WHERE o.source = 'online' AND o.pickup_status IS NOT NULL
ORDER BY o.created_at DESC`;

export const PICKUP_LINES_SQL = `
SELECT l.id, l.order_id, l.item_id, l.description, l.quantity, l.unit_amount_cents,
       i.color AS item_color
FROM lines l JOIN orders o ON o.id = l.order_id LEFT JOIN items i ON i.id = l.item_id
WHERE o.source = 'online' AND o.pickup_status IS NOT NULL
ORDER BY l.order_id, l.position`;

interface PickupRow {
    pickup_from?: string | null;
    pickup_to?: string | null;
    note?: string | null;
    notify_sms?: number;
    id: string;
    number?: number | null;
    client_id: string | null;
    client_name: string | null;
    phone: string | null;
    pickup_status: PickupStatus;
    total_cents: number | null;
    created_at: string;
    ready_at: string | null;
    picked_up_at: string | null;
}

interface PickupLineRow {
    id: string;
    order_id: string;
    item_id: string | null;
    description: string;
    quantity: number;
    unit_amount_cents: number;
    item_color: string | null;
}

interface PickupLine {
    id: string;
    itemId: string | null;
    name: string;
    quantity: number;
    unitCents: number;
    color: string | null;
}

interface PickupOrder {
    note: string | null;
    id: string;
    number: string;
    clientId: string | null;
    clientName: string;
    status: PickupStatus;
    statusLabel: string;
    intent: Intent;
    lines: PickupLine[];
    itemsLabel: string;
    total: string;
    contact: string;
    phone: string | null;
    texts: boolean;
    // Placed, ready since or picked up at, whichever is latest.
    when: string;
    waiting: string;
}

function pickupWhen(
    status: PickupStatus,
    at: { created_at: string; ready_at: string | null; picked_up_at: string | null },
    now: Date,
    zone: string,
): string {
    const p = strings.pos.pickup;
    return status === "picked_up" && at.picked_up_at !== null
        ? p.pickedAt(relativeDayTime(parseTimestamp(at.picked_up_at), zone, now))
        : status === "ready" && at.ready_at !== null
          ? p.readySince(relativeDayTime(parseTimestamp(at.ready_at), zone, now))
          : p.placed(relativeDayTime(parseTimestamp(at.created_at), zone, now));
}

function pickupWindow(
    from: string | null | undefined,
    to: string | null | undefined,
    zone: string,
    now: Date,
): string | null {
    if (!from) return null;
    const start = parseTimestamp(from);
    return strings.publicShop.pickupWindowAt(
        to
            ? strings.common.dayAndTime(
                  relativeDay(start, zone, "short", now),
                  formatTimeRange(start, parseTimestamp(to), zone),
              )
            : relativeDayTime(start, zone, now),
    );
}

export function pickupOrder(
    row: PickupRow,
    lines: PickupLineRow[],
    now: Date,
    zone: string,
    stopped: ReadonlySet<string> = new Set(),
): PickupOrder {
    const status = row.pickup_status;
    const p = strings.pos.pickup;
    const since = parseTimestamp(
        status === "ready" && row.ready_at !== null ? row.ready_at : row.created_at,
    );
    const mine = lines.filter((l) => l.order_id === row.id);
    return {
        id: row.id,
        number: saleNumber(row.number ?? null),
        clientId: row.client_id,
        clientName: row.client_name ?? p.guest,
        status,
        note:
            formatParts([pickupWindow(row.pickup_from, row.pickup_to, zone, now), row.note]) ||
            null,
        statusLabel: STATUS[status].label,
        intent: STATUS[status].intent,
        lines: mine.map((l) => ({
            id: l.id,
            itemId: l.item_id,
            name: l.description,
            quantity: l.quantity,
            unitCents: l.unit_amount_cents,
            color: l.item_color,
        })),
        itemsLabel: p.items(mine.reduce((n, l) => n + l.quantity, 0)),
        total: row.total_cents === null ? "" : formatMoney(row.total_cents, BUSINESS_CURRENCY),
        contact: row.phone === null ? "" : formatPhone(row.phone),
        phone: row.phone,
        // the server skips the text without a mobile number it can send to, or after a STOP reply
        texts:
            row.notify_sms !== 0 &&
            normalizePhone(row.phone) !== null &&
            !(row.client_id !== null && stopped.has(row.client_id)),
        when: pickupWhen(status, row, now, zone),
        waiting: p.waiting(Math.max(0, -daysUntil(since, zone, now))),
    };
}

interface PickupQueue {
    load: Load;
    q: string;
    setQ: (q: string) => void;
    status: PickupStatus;
    setStatus: (s: PickupStatus) => void;
    all: PickupOrder[];
    segments: { key: PickupStatus; label: string; count: number }[];
    columns: {
        key: PickupStatus;
        label: string;
        intent: Intent;
        orders: PickupOrder[];
        empty: string;
    }[];
    list: PickupOrder[];
    selected: PickupOrder | null;
    select: (id: string | null) => void;
    advance: (id: string, onDone?: () => void) => void;
    // A step the server allows from here, e.g. straight to picked up from to pack.
    move: (id: string, status: PickupStatus, onDone?: () => void) => void;
    busyId: string | null;
    error: string | null;
}

/** The shared pickup queue: to pack, ready and picked up, worked from the front desk board. */
function usePickupOrders(api: ApiLike): PickupQueue {
    const [now] = useState(() => new Date());
    const zone = useBusinessZone();
    const orders = useQuery<PickupRow>(PICKUP_ORDERS_SQL);
    const lines = useQuery<PickupLineRow>(PICKUP_LINES_SQL);
    const stops = useQuery<{ client_id: string }>(TEXTS_STOPPED_SQL);
    const [q, setQ] = useState("");
    const [status, setStatus] = useState<PickupStatus>("unfulfilled");
    const [selectedId, select] = useState<string | null>(null);
    const [busyId, setBusyId] = useState<string | null>(null);
    const { error, run } = useAsyncAction();
    const all = useMemo(() => {
        const stopped = new Set(stops.data.map((stop) => stop.client_id));
        return orders.data.map((o) => pickupOrder(o, lines.data, now, zone, stopped));
    }, [orders.data, lines.data, stops.data, now, zone]);
    const t = q.trim().toLowerCase();
    const match = (o: PickupOrder): boolean =>
        t === "" ||
        [o.clientName, ...o.lines.map((l) => l.name)].some((v) => v.toLowerCase().includes(t));
    const load = useReplicaLoad([orders, lines], all.length === 0);
    const move = (id: string, to: PickupStatus, onDone?: () => void): void => {
        if (to === "unfulfilled") return;
        setBusyId(id);
        run(() => setPickupStatus(api, id, to), {
            onSuccess: () => {
                setBusyId(null);
                onDone?.();
            },
            errorMessage: strings.pos.pickup.error,
        });
    };
    return {
        load,
        q,
        setQ,
        status,
        setStatus,
        all,
        segments: PICKUP_FLOW.map((k) => ({
            key: k,
            label: STATUS[k].label,
            count: all.filter((o) => o.status === k).length,
        })),
        columns: PICKUP_FLOW.map((k) => ({
            key: k,
            label: STATUS[k].label,
            intent: STATUS[k].intent,
            orders: all.filter((o) => o.status === k && match(o)),
            empty: STATUS[k].empty,
        })),
        list: all.filter((o) => o.status === status && match(o)),
        selected: all.find((o) => o.id === selectedId) ?? null,
        select,
        advance: (id, onDone) => {
            const order = all.find((o) => o.id === id);
            const next = order === undefined ? null : nextPickupStatus(order.status);
            if (next !== null) move(id, next, onDone);
        },
        move,
        busyId: error === null ? busyId : null,
        error,
    };
}

const d = strings.pos.desk;

type TipChoice =
    { kind: "none" } | { kind: "percent"; pct: number } | { kind: "custom"; cents: number };

export interface SaleLine {
    key: string;
    itemId: string | null;
    kind: string;
    description: string;
    unitAmountCents: number;
    quantity: number;
    taxClass: string;
    staffId: string | null;
    bookingId: string | null;
    color: string | null;
    imageFileId: string | null;
    discount: SaleDiscount | null;
}

interface SalePricedLine extends SaleLine {
    grossCents: number;
    lineDiscountCents: number;
    saleDiscountShareCents: number;
    netCents: number;
    taxCents: number;
}

interface SaleTotals {
    grossCents: number;
    lineDiscountCents: number;
    saleDiscountCents: number;
    discountCents: number;
    subtotalCents: number;
    taxes: PrintedDocTax[];
    taxCents: number;
    tipCents: number;
    totalCents: number;
    depositCents: number;
    giftCardCents: number;
    dueCents: number;
}

interface PricedSale {
    lines: SalePricedLine[];
    totals: SaleTotals;
}

const TIP_PRESETS = [15, 18, 20] as const;

export function discountLabel(discount: SaleDiscount): string {
    return discount.kind === "percent"
        ? `${String(discount.value)}%`
        : formatMoney(discount.value, BUSINESS_CURRENCY);
}

/** A tip is worked out on the price before tax and never carries tax. */
export function tipCentsFor(tip: TipChoice, subtotalCents: number): number {
    if (tip.kind === "percent") return Math.round((subtotalCents * tip.pct) / 100);
    if (tip.kind === "custom") return Math.max(0, tip.cents);
    return 0;
}

/** Line discounts, then the sale discount shared by value, then tax per line on the net, as the server does. */
export function priceSale(
    lines: readonly SaleLine[],
    saleDiscount: SaleDiscount | null,
    rates: readonly DocRate[],
    registered: boolean,
    tip: TipChoice,
    depositCents = 0,
    giftCardCents = 0,
): PricedSale {
    const gross = lines.map((l) => Math.round(l.unitAmountCents * l.quantity));
    const lineOff = lines.map((l, i) => discountCents(gross[i] ?? 0, l.discount));
    const bases = gross.map((g, i) => g - (lineOff[i] ?? 0));
    const saleOff = discountCents(
        bases.reduce((a, b) => a + b, 0),
        saleDiscount,
    );
    const shares = allocate(saleOff, bases);
    const net = bases.map((b, i) => b - (shares[i] ?? 0));
    const doc = priceDoc(
        lines.map((l, i) => ({
            amountCents: net[i] ?? 0,
            taxClass: asTaxClass(l.taxClass),
            included: true,
        })),
        docRates(rates, registered),
    );
    const priced = lines.map((l, i) => ({
        ...l,
        grossCents: gross[i] ?? 0,
        lineDiscountCents: lineOff[i] ?? 0,
        saleDiscountShareCents: shares[i] ?? 0,
        netCents: net[i] ?? 0,
        taxCents: doc.lines[i]?.taxCents ?? 0,
    }));
    const lineDiscountCents = lineOff.reduce((a, b) => a + b, 0);
    const tipCents = tipCentsFor(tip, doc.subtotalCents);
    const totalCents = doc.totalCents + tipCents;
    const deposit = Math.min(depositCents, doc.totalCents);
    const gift = Math.min(giftCardCents, totalCents - deposit);
    return {
        lines: priced,
        totals: {
            grossCents: gross.reduce((a, b) => a + b, 0),
            lineDiscountCents,
            saleDiscountCents: saleOff,
            discountCents: lineDiscountCents + saleOff,
            subtotalCents: doc.subtotalCents,
            taxes: doc.taxes,
            taxCents: doc.taxCents,
            tipCents,
            totalCents,
            depositCents: deposit,
            giftCardCents: gift,
            dueCents: Math.max(0, totalCents - deposit - gift),
        },
    };
}

interface IssuedTotals {
    subtotalCents: number;
    taxCents: number;
    totalCents: number;
}

/** A completed sale as issued: fixed line tax and journal tax by code, labelled at its own day's rates. */
export function issuedSale(
    lines: readonly (SaleLine & { taxAmountCents: number | null })[],
    saleDiscount: SaleDiscount | null,
    rates: readonly DocRate[],
    tipCents: number,
    journal: readonly { code: string; cents: number }[],
    issued: IssuedTotals,
): PricedSale {
    const registered = lines.some((l) => (l.taxAmountCents ?? 0) > 0);
    const priced = priceSale(lines, saleDiscount, rates, registered, {
        kind: "custom",
        cents: tipCents,
    });
    const taxes = issuedTaxes(priced.totals, journal);
    const totalCents = issued.totalCents + tipCents;
    return {
        lines: priced.lines.map((l, i) => ({
            ...l,
            taxCents: lines[i]?.taxAmountCents ?? l.taxCents,
        })),
        totals: {
            ...priced.totals,
            subtotalCents: issued.subtotalCents,
            taxes,
            taxCents: issued.taxCents,
            totalCents,
            depositCents: 0,
            giftCardCents: 0,
            dueCents: totalCents,
        },
    };
}

/** The DocTotals rows for a sale, top to bottom; discounts and the deposit print as credits. */
export function saleTotalLines(
    t: SaleTotals,
    opts: { saleDiscountReason?: string | null; showTip?: boolean } = {},
): DocTotalLine[] {
    const rows: DocTotalLine[] = [];
    if (t.discountCents > 0) {
        rows.push({ key: "gross", label: d.itemsTotal, cents: t.grossCents, kind: "subtotal" });
        if (t.lineDiscountCents > 0)
            rows.push({
                key: "lineDisc",
                label: d.lineDiscounts,
                cents: t.lineDiscountCents,
                kind: "credit",
            });
        if (t.saleDiscountCents > 0)
            rows.push({
                key: "saleDisc",
                label: d.saleDiscount,
                cents: t.saleDiscountCents,
                kind: "credit",
                hint: discountReason(opts.saleDiscountReason) ?? undefined,
            });
    }
    rows.push({ key: "subtotal", label: d.subtotal, cents: t.subtotalCents, kind: "subtotal" });
    for (const tax of t.taxes)
        rows.push({ key: tax.code, label: tax.label, cents: tax.cents, kind: "tax" });
    if (opts.showTip === true || t.tipCents > 0)
        rows.push({
            key: "tip",
            label: d.tip,
            cents: t.tipCents,
            kind: "subtotal",
            ...(t.taxes.length > 0 ? { hint: d.tipNoTax } : {}),
        });
    rows.push({
        key: "total",
        label: d.total,
        cents: t.totalCents,
        kind: t.depositCents > 0 || t.giftCardCents > 0 ? "total" : "balance",
    });
    if (t.depositCents > 0)
        rows.push({ key: "deposit", label: d.depositPaid, cents: t.depositCents, kind: "credit" });
    if (t.giftCardCents > 0)
        rows.push({ key: "gift", label: d.giftCardPaid, cents: t.giftCardCents, kind: "credit" });
    if (t.depositCents > 0 || t.giftCardCents > 0)
        rows.push({ key: "due", label: d.dueNow, cents: t.dueCents, kind: "balance" });
    return rows;
}

interface DiscountPreview {
    before: SaleTotals;
    after: SaleTotals;
    offCents: number;
    taxChangeCents: number;
}

/** What a discount would do before it's applied: on the whole sale, or on the chosen lines. */
export function previewDiscount(
    lines: readonly SaleLine[],
    saleDiscount: SaleDiscount | null,
    rates: readonly DocRate[],
    registered: boolean,
    change: { scope: "sale" | "lines"; lineKeys: readonly string[]; discount: SaleDiscount | null },
): DiscountPreview {
    const before = priceSale(lines, saleDiscount, rates, registered, { kind: "none" }).totals;
    const next = lines.map((l) =>
        change.scope === "lines" && change.lineKeys.includes(l.key)
            ? { ...l, discount: change.discount }
            : l,
    );
    const after = priceSale(
        next,
        change.scope === "sale" ? change.discount : saleDiscount,
        rates,
        registered,
        { kind: "none" },
    ).totals;
    return {
        before,
        after,
        offCents: after.discountCents - before.discountCents,
        taxChangeCents: after.taxCents - before.taxCents,
    };
}

function discountPreview(offCents: number, baseCents: number, taxed: boolean): string | null {
    if (offCents <= 0) return null;
    const off = formatMoney(offCents, BUSINESS_CURRENCY);
    const after = formatMoney(baseCents - offCents, BUSINESS_CURRENCY);
    return taxed ? d.discountPreview(off, after) : d.discountPreviewNoTax(off, after);
}

export interface DiscountEditor {
    kind: DiscountKind;
    setKind: (k: DiscountKind) => void;
    value: string;
    setValue: (v: string) => void;
    reason: string;
    setReason: (r: string) => void;
    reasons: readonly string[];
    draft: SaleDiscount | null;
    preview: string | null;
    error: string | null;
    apply: () => SaleDiscount | null;
}

/** The discount form: percent or amount, a reason, and what it takes off `baseCents`. */
export function useDiscountEditor(
    initial: SaleDiscount | null,
    baseCents: number,
    taxed: boolean,
): DiscountEditor {
    const [kind, setKindState] = useState<DiscountKind>(initial?.kind ?? "percent");
    const [value, setValueState] = useState(
        initial === null
            ? ""
            : initial.kind === "percent"
              ? formatNumber(initial.value, { useGrouping: false })
              : formatAmountInput(initial.value, BUSINESS_CURRENCY),
    );
    const [reason, setReason] = useState(initial?.reason ?? "");
    const [error, setError] = useState<string | null>(null);
    const n =
        kind === "percent"
            ? (parseNumber(value.replace("%", "")) ?? NaN)
            : (parseCents(value, BUSINESS_CURRENCY) ?? NaN) / 100;
    const draft: SaleDiscount | null =
        value.trim() === "" || !Number.isFinite(n) || n <= 0
            ? null
            : {
                  kind,
                  value: kind === "percent" ? Math.round(n) : Math.round(n * 100),
                  reason: reason.trim() === "" ? null : reason.trim(),
              };
    return {
        kind,
        setKind: (k) => {
            setError(null);
            setKindState(k);
        },
        value,
        setValue: (v) => {
            setError(null);
            setValueState(v);
        },
        reason,
        setReason,
        reasons: d.reasons,
        draft,
        preview: discountPreview(discountCents(baseCents, draft), baseCents, taxed),
        error,
        apply: () => {
            const problem =
                draft === null
                    ? d.discountInvalid(formatPercent(0.1), formatMoney(500, BUSINESS_CURRENCY))
                    : draft.kind === "percent" && draft.value > 100
                      ? d.discountPercentMax(formatPercent(1))
                      : draft.kind === "amount" && draft.value > baseCents
                        ? d.discountTooBig(formatMoney(baseCents, BUSINESS_CURRENCY))
                        : draft.reason === null
                          ? d.discountReasonRequired
                          : null;
            setError(problem);
            return problem === null ? draft : null;
        },
    };
}

type SalePhase = "cart" | "pay" | "paid";
type SalePayMethod = "tap" | "saved" | "card" | "cash";
type TipSplitMode = "byService" | "one";
type ReceiptOutcome = "texted" | "skipped";

interface TipShare {
    staffId: string;
    name: string;
    color: string | null;
    cents: number;
}

interface SaleStaffRow {
    id: string;
    name: string | null;
    title: string | null;
    role: string;
    color: string | null;
}

export const SALE_STAFF_SQL = `
SELECT id, ${staffNameSql("staff")} AS name, title, role, color FROM staff WHERE status = 'active'
ORDER BY name COLLATE NOCASE`;

/** Who worked a line and their part of it: its member, or the visit's crew in even shares. */
function workerShares(line: SalePricedLine, crew: VisitCrew | undefined): [string, number][] {
    const lead = line.staffId ?? crew?.leadId ?? null;
    if (lead === null) return [];
    if (crew?.leadId !== lead) return [[lead, line.netCents]];
    const ids = [lead, ...crew.helperIds.filter((id) => id !== lead)];
    const parts = allocate(
        line.netCents,
        ids.map(() => 1),
    );
    return ids.map((id, i) => [id, parts[i] ?? 0]);
}

/** The crew of each visit on a ticket, leaving out one that can't be read. */
async function crewsOf(
    api: ApiLike,
    bookingIds: readonly string[],
): Promise<Record<string, VisitCrew>> {
    const read = await Promise.all(
        bookingIds.map((id) => visitCrew(api, id).catch((): VisitCrew | null => null)),
    );
    return Object.fromEntries(
        bookingIds.flatMap((id, i) => {
            const crew = read[i];
            return crew === null || crew === undefined ? [] : [[id, crew]];
        }),
    );
}

/** Each visit's crew, read again when a tip is added or cleared, so a retry or a new helper shows. */
function useVisitCrews(
    api: ApiLike,
    bookingIds: readonly string[],
    tipped: boolean,
): { crews: Record<string, VisitCrew>; unread: boolean } {
    const [crews, setCrews] = useState<Record<string, VisitCrew>>({});
    const remote = useRemote(
        () => crewsOf(api, bookingIds),
        `${bookingIds.join(",")}|${tipped ? "tip" : "none"}`,
    );
    useEffect(() => {
        const read = remote.data;
        if (read !== null && Object.keys(read).length > 0) setCrews((c) => ({ ...c, ...read }));
    }, [remote.data]);
    return { crews, unread: bookingIds.some((id) => !(id in crews)) };
}

/** Who did each line gets the tip by line value, unless the desk gives it all to one person. */
export function tipShares(
    lines: readonly SalePricedLine[],
    tipCents: number,
    mode: TipSplitMode,
    tipTo: string | null,
    staff: readonly SaleStaffRow[],
    crews: Readonly<Record<string, VisitCrew>>,
): TipShare[] {
    const who = (id: string): SaleStaffRow | undefined => staff.find((s) => s.id === id);
    const share = (id: string, cents: number): TipShare => {
        const row = who(id);
        return {
            staffId: id,
            name: row === undefined ? d.noStaff : staffName(row),
            color: row?.color ?? null,
            cents,
        };
    };
    if (tipCents <= 0) return [];
    if (mode === "one" && tipTo !== null) return [share(tipTo, tipCents)];
    const weights = new Map<string, number>();
    for (const line of lines) {
        const crew = line.bookingId === null ? undefined : crews[line.bookingId];
        for (const [id, cents] of workerShares(line, crew)) {
            if (cents > 0) weights.set(id, (weights.get(id) ?? 0) + cents);
        }
    }
    const ids = [...weights.keys()];
    const parts = allocate(tipCents, [...weights.values()]);
    return ids.map((id, i) => share(id, parts[i] ?? 0));
}

export interface OrderOut {
    id: string;
    number: number | null;
    client_id: string | null;
    status: string;
    total_cents: number;
    subtotal_cents: number;
    tax_total_cents: number;
    deposit_cents: number;
    gift_card_cents: number;
    due_cents: number;
    discount_cents: number;
    note: string | null;
    created_at?: string;
    discount: SaleDiscount | null;
    lines: {
        id: string;
        description: string;
        quantity: number;
        unit_amount_cents: number;
        item_id: string | null;
        booking_id: string | null;
        tax_class: string;
        staff_id: string | null;
        discount: SaleDiscount | null;
    }[];
}

interface CashResult {
    payment_id: string;
    amount_cents: number;
    tip_cents: number;
    change_cents: number;
}

function saleBody(t: {
    clientId: string | null;
    lines: readonly SaleLine[];
    saleDiscount: SaleDiscount | null;
    note?: string | null | undefined;
}): Record<string, unknown> {
    return {
        client_id: t.clientId,
        discount: t.saleDiscount,
        note: t.note ?? null,
        lines: t.lines.map((l) => ({
            description: l.description,
            quantity: l.quantity,
            unit_amount_cents: l.unitAmountCents,
            item_id: l.itemId,
            booking_id: l.bookingId,
            tax_class: asTaxClass(l.taxClass),
            staff_id: l.staffId,
            discount: l.discount,
        })),
    };
}

function saveSale(
    api: ApiLike,
    orderId: string | null,
    body: Record<string, unknown>,
    idempotencyKey: string,
): Promise<OrderOut> {
    return orderId === null
        ? api.post<OrderOut>("/v1/orders", body, { idempotencyKey })
        : api.patch<OrderOut>(`/v1/orders/${orderId}`, body);
}

// Unless one person is picked, the server splits the tip itself, since it sees every visit's crew.
export function tipBody(
    cents: number,
    mode: TipSplitMode,
    tipTo: string | null,
): Record<string, unknown> {
    return {
        tip_cents: cents,
        tip_split:
            cents > 0 && mode === "one" && tipTo !== null ? [{ staff_id: tipTo, cents }] : null,
    };
}

interface SaleLineView {
    key: string;
    title: string;
    meta: string;
    tag: { label: string; intent: Intent } | null;
    cents: number;
    originalCents: number | null;
    // Products take a quantity; a booked visit or a service is one.
    quantity: number | null;
    // a visit's add-on stays with the visit: comp it with a 100% discount instead
    removable: boolean;
    grossCents: number;
    imageFileId: string | null;
    color: string | null;
}

interface SaleClient {
    id: string;
    name: string;
    detail: string;
    phone: string | null;
}

export interface SaleTicket {
    number: string;
    lines: SalePricedLine[];
    views: SaleLineView[];
    client: SaleClient | null;
    savedCardLabel: string | null;
    totals: SaleTotals;
    totalLines: DocTotalLine[];
    isEmpty: boolean;
    itemCount: number;
    clientId: string | null;
    setClientId: (id: string | null) => void;
    addItem: (item: ItemRow) => void;
    addVisit: (visit: CheckoutVisit) => void;
    hasVisit: (bookingId: string) => boolean;
    setQuantity: (key: string, quantity: number) => void;
    removeLine: (key: string) => void;
    setLineStaff: (key: string, staffId: string | null) => void;
    setLineDiscount: (key: string, discount: SaleDiscount | null) => void;
    saleDiscount: SaleDiscount | null;
    setSaleDiscount: (discount: SaleDiscount | null) => void;
    tip: TipChoice;
    setTip: (tip: TipChoice) => void;
    tipKey: string;
    tipNote: string;
    tipOptions: { key: string; label: string; hint: string }[];
    tipShares: TipShare[];
    // why no split is listed: no one set on the services, or a crew not read yet
    tipSplitNote: string | null;
    tipMode: TipSplitMode;
    setTipMode: (m: TipSplitMode) => void;
    tipTo: string | null;
    setTipTo: (staffId: string) => void;
    tipStaff: { key: string; label: string }[];
    phase: SalePhase;
    setPhase: (phase: SalePhase) => void;
    method: SalePayMethod;
    setMethod: (m: SalePayMethod) => void;
    payOptions: { key: SalePayMethod; label: string; hint: string; disabled: boolean }[];
    cashGiven: string;
    setCashGiven: (v: string) => void;
    changeCents: number | null;
    // the tax rates have synced; until then the ticket can be built but not charged
    ratesReady: boolean;
    canCharge: boolean;
    // Saves the ticket, then charges: cash at once, a card through `checkout`, Tap to Pay on a reader.
    charge: (m?: SalePayMethod) => void;
    checkout: Checkout;
    terminal: { orderId: string; clientSecret: string } | null;
    // stops an unfinished card or Tap to Pay charge, so the sale can change or take cash
    cancelCheckout: () => void;
    markPaid: () => void;
    busy: boolean;
    error: string | null;
    receipt: SaleReceiptForm;
    giftCard: SaleGiftCard;
    // the first visit on the ticket, which Book next starts from
    visitId: string | null;
    // a manager can bill a named client's ticket as an invoice instead of taking payment now
    canInvoice: boolean;
    sendAsInvoice: () => void;
    invoiced: string | null;
    // how the paid ticket was settled, as the receipt sentence names it
    paidWith: string;
    paidCents: number;
    changeGiven: number | null;
    hold: (note?: string) => void;
    held: string | null;
    resume: (order: OrderOut, items: readonly ItemRow[]) => void;
    newSale: () => void;
    clear: () => void;
}

/** How a paid ticket names its method in a sentence: the card on file, card, cash or gift card. */
export function paidWith(
    byGiftCard: boolean,
    method: SalePayMethod,
    savedCard: string | null,
): string {
    if (byGiftCard) return d.paidByGiftCard;
    if (method === "saved" && savedCard !== null) return savedCard;
    return method === "cash" ? d.paidByCash : d.paidByCard;
}

/** How a ticket line reads: who did it, its discount as a tag, and the price after it. */
function saleLineView(l: SalePricedLine, staff: string | null): SaleLineView {
    const after = l.grossCents - l.lineDiscountCents;
    return {
        key: l.key,
        title: l.description,
        meta: formatParts([
            staff === null ? null : d.servedBy(staff),
            l.bookingId === null ? null : d.fromBooking,
            l.kind === "product" || l.quantity === 1
                ? null
                : d.each(formatMoney(l.unitAmountCents, BUSINESS_CURRENCY)),
        ]),
        tag:
            l.discount === null
                ? null
                : {
                      label: formatParts([
                          discountLabel(l.discount),
                          discountReason(l.discount.reason),
                      ]),
                      intent: "success",
                  },
        cents: after,
        originalCents: l.lineDiscountCents > 0 ? l.grossCents : null,
        quantity: l.kind === "product" && l.bookingId === null ? l.quantity : null,
        removable: !bookedAddon(l),
        grossCents: l.grossCents,
        imageFileId: l.imageFileId,
        color: l.color,
    };
}

function bookedAddon(line: Pick<SaleLine, "kind" | "bookingId">): boolean {
    return line.kind === "product" && line.bookingId !== null;
}

interface SaleGiftCard {
    code: string;
    setCode: (v: string) => void;
    apply: () => void;
    busy: boolean;
    error: string | null;
}

interface SaleReceiptForm {
    phone: string;
    setPhone: (v: string) => void;
    sent: ReceiptOutcome | null;
    send: () => void;
    skip: () => void;
    busy: boolean;
    error: string | null;
}

let saleSeq = 0;
const nextKey = (): string => `sl${String((saleSeq += 1))}`;

function lineFromItem(item: ItemRow, extra: Partial<SaleLine> = {}): SaleLine {
    return {
        key: nextKey(),
        itemId: item.id,
        kind: item.kind,
        description: item.name,
        unitAmountCents: item.price_cents ?? 0,
        quantity: 1,
        taxClass: item.tax_class,
        staffId: null,
        bookingId: null,
        color: item.color,
        imageFileId: item.image_file_id,
        discount: null,
        ...extra,
    };
}

interface SaleClientRow {
    id: string;
    name: string;
    phone: string | null;
}

export const SALE_CLIENT_SQL = "SELECT id, name, phone FROM clients WHERE id = ?";
export const SALE_CARDS_SQL = `
SELECT id, client_id, method, brand, last4, preferred, mandate_status FROM payment_methods
WHERE client_id = ? AND method = 'card' ORDER BY preferred DESC, created_at DESC`;

/** The register: lines, discounts, tip, payment and receipt in one view-model for web and mobile. */
export function useSale(
    api: ApiLike,
    opts: { viewerStaffId?: string | null; platform: "web" | "mobile"; role?: string | null },
): SaleTicket {
    const { rates, registered, ready: ratesReady } = useTaxSetup();
    const staffRows = useQuery<SaleStaffRow>(SALE_STAFF_SQL).data;
    const [lines, setLines] = useState<SaleLine[]>([]);
    const [clientId, setClientIdState] = useState<string | null>(null);
    const [saleDiscount, setSaleDiscountState] = useState<SaleDiscount | null>(null);
    const [tip, setTipState] = useState<TipChoice>({ kind: "none" });
    const [deposits, setDeposits] = useState<Record<string, number>>({});
    const [phase, setPhaseState] = useState<SalePhase>("cart");
    const [chosen, setChosen] = useState<SalePayMethod | null>(null);
    const [cashGiven, setCashGivenState] = useState("");
    const [tipMode, setTipMode] = useState<TipSplitMode>("byService");
    const [tipToChoice, setTipTo] = useState<string | null>(null);
    const [order, setOrder] = useState<OrderOut | null>(null);
    const [terminal, setTerminal] = useState<{ orderId: string; clientSecret: string } | null>(
        null,
    );
    const [paidCents, setPaidCents] = useState(0);
    const [changeGiven, setChangeGiven] = useState<number | null>(null);
    const [held, setHeld] = useState<string | null>(null);
    const [sent, setSent] = useState<ReceiptOutcome | null>(null);
    const [giftCode, setGiftCode] = useState("");
    const [invoiced, setInvoiced] = useState<string | null>(null);
    const invoiceAttempt = useRef<Attempt | null>(null);
    const [giftCents, setGiftCents] = useState(0);
    const [giftPaid, setGiftPaid] = useState(false);
    const giftAttempt = useRef<Attempt | null>(null);
    const giftAction = useAsyncAction();
    const client = useQuery<SaleClientRow>(SALE_CLIENT_SQL, [clientId ?? ""]).data[0] ?? null;
    const memberBps =
        useQuery<{ bps: number | null }>(MEMBER_DISCOUNT_SQL, [clientId ?? ""]).data[0]?.bps ??
        null;
    // a held sale resumes as it was saved; the discount follows a client chosen here
    const clientChosen = useRef(false);
    useEffect(() => {
        if (!clientChosen.current) return;
        setLines((ls) =>
            unchangedOr(
                ls,
                ls.map((l) => withMemberDiscount(l, l.kind === "product", memberBps)),
            ),
        );
    }, [memberBps]);
    const cards = useQuery<SavedCardRow>(SALE_CARDS_SQL, [clientId ?? ""]).data;
    const [phone, setPhone] = useState("");
    const keyRef = useRef<Attempt | null>(null);
    const paymentAttempt = useRef<Attempt | null>(null);
    const savedAttempt = useRef<{ body: string; order: OrderOut } | null>(null);
    const { busy, error, setError, run } = useAsyncAction();
    const receiptAction = useAsyncAction();

    const depositCents = Object.values(deposits).reduce((a, b) => a + b, 0);
    const priced = useMemo(
        () => priceSale(lines, saleDiscount, rates, registered, tip, depositCents, giftCents),
        [lines, saleDiscount, rates, registered, tip, depositCents, giftCents],
    );
    const t = priced.totals;
    const saved = cards[0] ?? null;
    const web = opts.platform === "web";
    const method: SalePayMethod = chosen ?? (saved !== null ? "saved" : web ? "card" : "tap");
    const cash = parseCents(cashGiven, BUSINESS_CURRENCY);
    const servedIds = [
        ...new Set(priced.lines.flatMap((l) => (l.staffId === null ? [] : [l.staffId]))),
    ];
    const tipTo = tipToChoice ?? servedIds[0] ?? opts.viewerStaffId ?? null;
    const visitIds = [
        ...new Set(lines.flatMap((l) => (l.bookingId === null ? [] : [l.bookingId]))),
    ];
    const visits = useVisitCrews(api, visitIds, t.tipCents > 0);
    // until every visit's crew is read the desk can't show its split; the server still makes it
    const splitUnknown = (tipMode === "byService" || tipTo === null) && visits.unread;
    const shares = splitUnknown
        ? []
        : tipShares(priced.lines, t.tipCents, tipMode, tipTo, staffRows, visits.crews);

    const markPaid = (): void => {
        keyRef.current = null;
        setPhaseState("paid");
    };
    const checkout = useCheckout(markPaid, { defaultMethod: saved?.id ?? NEW_CARD });

    const edit = (fn: (ls: SaleLine[]) => SaleLine[]): void => {
        keyRef.current = null;
        setError(null);
        setInvoiced(null);
        setLines(fn);
    };

    const reset = (): void => {
        keyRef.current = null;
        paymentAttempt.current = null;
        savedAttempt.current = null;
        setLines([]);
        setClientIdState(null);
        setSaleDiscountState(null);
        setTipState({ kind: "none" });
        setDeposits({});
        setGiftCode("");
        setGiftCents(0);
        setGiftPaid(false);
        setInvoiced(null);
        giftAttempt.current = null;
        giftAction.setError(null);
        setPhaseState("cart");
        setChosen(null);
        setCashGivenState("");
        setTipTo(null);
        setTipMode("byService");
        setOrder(null);
        setTerminal(null);
        setSent(null);
        setPhone("");
        setPaidCents(0);
        setChangeGiven(null);
        setError(null);
    };

    const save = async (note?: string | null): Promise<OrderOut> => {
        const body = saleBody({ clientId, lines, saleDiscount, note });
        const fingerprint = JSON.stringify(body);
        if (savedAttempt.current?.body === fingerprint) return savedAttempt.current.order;
        const out = await saveSale(
            api,
            order?.id ?? null,
            body,
            attemptKey(keyRef, [order?.id ?? null, body]),
        );
        savedAttempt.current = { body: fingerprint, order: out };
        setOrder(out);
        setGiftCents(out.gift_card_cents);
        return out;
    };

    const charge = (m?: SalePayMethod): void => {
        const use = m ?? method;
        if (m !== undefined) setChosen(m);
        if (lines.length === 0) {
            setError(d.addItemFirst);
            return;
        }
        if (use === "cash" && (cash === null || cash < t.dueCents)) {
            setError(d.cashShort(formatMoney(t.dueCents, BUSINESS_CURRENCY)));
            return;
        }
        const tipPart = tipBody(t.tipCents, tipMode, tipTo);
        run(
            async () => {
                const saved_ = await save();
                const amount = saved_.due_cents + t.tipCents;
                if (use === "cash") {
                    const out = await api.post<CashResult>(
                        `/v1/orders/${saved_.id}/cash`,
                        { ...tipPart, tendered_cents: cash ?? 0 },
                        {
                            idempotencyKey: attemptKey(paymentAttempt, [
                                saved_.id,
                                use,
                                tipPart,
                                cash,
                            ]),
                        },
                    );
                    setPaidCents(out.amount_cents);
                    setChangeGiven(out.change_cents);
                    markPaid();
                    return;
                }
                if (use === "tap") {
                    const out = await api.post<CheckoutResult>(
                        `/v1/orders/${saved_.id}/checkout`,
                        tipPart,
                        {
                            idempotencyKey: attemptKey(paymentAttempt, [
                                saved_.id,
                                use,
                                tipPart,
                                cash,
                            ]),
                        },
                    );
                    setPaidCents(amount);
                    setTerminal({ orderId: saved_.id, clientSecret: out.client_secret });
                    return;
                }
                setPaidCents(amount);
                checkout.pay(
                    ({ paymentMethodId, idempotencyKey }) =>
                        api.post<CheckoutResult>(
                            `/v1/orders/${saved_.id}/pay`,
                            { ...tipPart, payment_method_id: paymentMethodId ?? null },
                            { idempotencyKey },
                        ),
                    d.payError,
                    { orderId: saved_.id, tipPart },
                );
            },
            { errorMessage: (e) => failureMessage(e, d.chargeError) },
        );
    };

    const cancelCheckout = (): void => {
        const orderId = terminal?.orderId ?? order?.id ?? null;
        const close = (): void => {
            paymentAttempt.current = null;
            checkout.cancel();
            setTerminal(null);
            setPaidCents(0);
        };
        if (orderId === null) {
            close();
            return;
        }
        run(
            async () => {
                try {
                    await api.post(`/v1/orders/${orderId}/checkout/cancel`, {});
                } catch (e) {
                    checkout.setError(failureMessage(e, d.cancelCheckoutError));
                    throw e;
                }
                close();
            },
            { errorMessage: (e) => failureMessage(e, d.cancelCheckoutError) },
        );
    };

    const staffOf = (id: string | null): string | null => {
        const row = id === null ? undefined : staffRows.find((r) => r.id === id);
        return row === undefined ? null : staffName(row);
    };
    return {
        number: saleNumber(order?.number ?? null),
        lines: priced.lines,
        views: priced.lines.map((l) => saleLineView(l, staffOf(l.staffId))),
        client:
            client === null
                ? null
                : {
                      id: client.id,
                      name: client.name,
                      detail: formatPhone(client.phone),
                      phone: client.phone,
                  },
        savedCardLabel: saved === null ? null : savedCardLabel(saved),
        totals: t,
        totalLines: saleTotalLines(t, { saleDiscountReason: saleDiscount?.reason ?? null }),
        isEmpty: lines.length === 0,
        itemCount: lines.reduce((n, l) => n + l.quantity, 0),
        clientId,
        setClientId: (id) => {
            keyRef.current = null;
            setInvoiced(null);
            clientChosen.current = true;
            setClientIdState(id);
            setChosen(null);
        },
        addItem: (item) => {
            edit((ls) => {
                const fresh = withMemberDiscount(
                    lineFromItem(item, { staffId: null }),
                    item.kind === "product",
                    memberBps,
                );
                const same = ls.find(
                    (l) =>
                        l.itemId === item.id &&
                        l.bookingId === null &&
                        JSON.stringify(l.discount) === JSON.stringify(fresh.discount),
                );
                if (same !== undefined && item.kind === "product")
                    return ls.map((l) =>
                        l.key === same.key ? { ...l, quantity: l.quantity + 1 } : l,
                    );
                return [...ls, fresh];
            });
        },
        addVisit: (visit) => {
            if (lines.some((l) => l.bookingId === visit.bookingId)) return;
            edit((ls) => [...ls, visit.line, ...visit.addonLines]);
            if (clientId === null) {
                clientChosen.current = true;
                setClientIdState(visit.clientId);
            }
            if (visit.depositCents > 0)
                setDeposits((m) => ({ ...m, [visit.bookingId]: visit.depositCents }));
        },
        hasVisit: (bookingId) => lines.some((l) => l.bookingId === bookingId),
        setQuantity: (key, quantity) => {
            edit((ls) =>
                quantity <= 0
                    ? ls.filter((l) => l.key !== key)
                    : ls.map((l) => (l.key === key ? { ...l, quantity } : l)),
            );
        },
        removeLine: (key) => {
            const gone = lines.find((l) => l.key === key);
            if (gone === undefined || bookedAddon(gone)) return;
            // the visit's own line takes its add-ons and deposit off the ticket with it
            const visit = gone.kind === "product" ? null : gone.bookingId;
            edit((ls) =>
                ls.filter((l) => l.key !== key && (visit === null || l.bookingId !== visit)),
            );
            if (visit !== null)
                setDeposits((m) =>
                    Object.fromEntries(Object.entries(m).filter(([k]) => k !== visit)),
                );
        },
        setLineStaff: (key, staffId) => {
            edit((ls) => ls.map((l) => (l.key === key ? { ...l, staffId } : l)));
        },
        setLineDiscount: (key, discount) => {
            edit((ls) => ls.map((l) => (l.key === key ? { ...l, discount } : l)));
        },
        saleDiscount,
        setSaleDiscount: (discount) => {
            keyRef.current = null;
            setError(null);
            setSaleDiscountState(discount);
        },
        tip,
        setTip: (next) => {
            keyRef.current = null;
            setTipState(next);
        },
        tipKey: tip.kind === "percent" ? String(tip.pct) : tip.kind,
        tipNote:
            t.taxes.length > 0
                ? d.tipOn(formatMoney(t.subtotalCents, BUSINESS_CURRENCY))
                : d.tipOnNoTax(formatMoney(t.subtotalCents, BUSINESS_CURRENCY)),
        tipOptions: [
            ...TIP_PRESETS.map((pct) => ({
                key: String(pct),
                label: formatPercent(pct / 100),
                hint: formatMoney(
                    tipCentsFor({ kind: "percent", pct }, t.subtotalCents),
                    BUSINESS_CURRENCY,
                ),
            })),
            {
                key: "custom",
                label: d.tipCustom,
                hint:
                    tip.kind === "custom"
                        ? formatMoney(tip.cents, BUSINESS_CURRENCY)
                        : d.tipCustomHint,
            },
            { key: "none", label: d.tipNone, hint: formatMoney(0, BUSINESS_CURRENCY) },
        ],
        tipShares: shares,
        tipSplitNote: shares.length > 0 ? null : splitUnknown ? d.tipSplitAtCharge : d.tipNobody,
        tipMode,
        setTipMode,
        tipTo,
        setTipTo,
        tipStaff: staffRows.map((s) => ({ key: s.id, label: staffName(s) })),
        phase,
        setPhase: (p) => {
            setError(null);
            setPhaseState(p);
        },
        method,
        setMethod: (m) => {
            keyRef.current = null;
            setError(null);
            setChosen(m);
            if (m === "card") checkout.setMethod(NEW_CARD);
            if (m === "saved" && saved !== null) checkout.setMethod(saved.id);
        },
        payOptions: [
            {
                key: "tap",
                label: d.methodTap,
                hint: web ? d.methodTapWebHint : d.methodTapHint,
                disabled: web,
            },
            ...(saved !== null
                ? [
                      {
                          key: "saved" as const,
                          label: savedCardLabel(saved),
                          hint: d.methodSavedHint,
                          disabled: false,
                      },
                  ]
                : []),
            { key: "card", label: d.methodCard, hint: d.methodCardHint, disabled: false },
            { key: "cash", label: d.methodCash, hint: d.methodCashHint, disabled: false },
        ],
        cashGiven,
        setCashGiven: (v) => {
            setError(null);
            setCashGivenState(v);
        },
        changeCents: cash === null ? null : cash - t.dueCents,
        ratesReady,
        canCharge: lines.length > 0 && ratesReady,
        charge,
        // the card form's own cancel must also cancel the intent the server opened
        checkout: { ...checkout, cancel: cancelCheckout },
        terminal,
        cancelCheckout,
        markPaid,
        busy: busy || checkout.busy || giftAction.busy,
        error: error ?? checkout.error,
        paidCents,
        changeGiven,
        visitId: lines.find((l) => l.bookingId !== null)?.bookingId ?? null,
        paidWith: paidWith(
            phase === "paid" && giftPaid,
            method,
            saved === null ? null : savedCardLabel(saved),
        ),
        canInvoice:
            canManagePayments(opts.role ?? null) &&
            clientId !== null &&
            lines.length > 0 &&
            giftCents === 0,
        sendAsInvoice: () => {
            if (clientId === null || lines.length === 0) return;
            const body = { ...saleBody({ clientId, lines, saleDiscount }), send: true };
            const name = client?.name ?? "";
            const issue = (): void => {
                run(
                    async () => {
                        if (order !== null) {
                            await api.post(`/v1/orders/${order.id}/void`, {});
                            setOrder(null);
                            savedAttempt.current = null;
                            keyRef.current = null;
                        }
                        const out = await api.post<{ number: number | null }>(
                            "/v1/invoices",
                            body,
                            {
                                idempotencyKey: attemptKey(invoiceAttempt, body),
                            },
                        );
                        reset();
                        invoiceAttempt.current = null;
                        setInvoiced(d.invoicedNotice(invoiceLabel(out.number), name));
                    },
                    { errorMessage: (e) => failureMessage(e, d.invoiceError) },
                );
            };
            afterReview(
                {
                    title: strings.previews.title,
                    message: d.invoiceReviewBody(
                        name,
                        formatMoney(t.totalCents, BUSINESS_CURRENCY),
                    ),
                    confirmLabel: strings.billing.sendInvoice,
                },
                issue,
            );
        },
        invoiced,
        giftCard: {
            code: giftCode,
            setCode: (v) => {
                giftAction.setError(null);
                setGiftCode(v);
            },
            apply: () => {
                const code = giftCode.trim();
                if (code === "" || lines.length === 0 || busy || checkout.busy) return;
                if (t.tipCents > 0) {
                    giftAction.setError(d.giftCardBeforeTip);
                    return;
                }
                // a sale that can't be saved never reached the card, so it isn't blamed on the card
                let saving = true;
                giftAction.run(
                    async () => {
                        const saved_ = await save();
                        saving = false;
                        const out = await api.post<OrderOut>(
                            `/v1/orders/${saved_.id}/gift-card`,
                            { code },
                            { idempotencyKey: attemptKey(giftAttempt, [saved_.id, code]) },
                        );
                        if (savedAttempt.current !== null)
                            savedAttempt.current = { ...savedAttempt.current, order: out };
                        setOrder(out);
                        setGiftCents(out.gift_card_cents);
                        setGiftCode("");
                        if (out.status === "paid") {
                            setGiftPaid(true);
                            setPaidCents(out.gift_card_cents);
                            setChosen(null);
                            markPaid();
                        }
                    },
                    {
                        errorMessage: (e) =>
                            failureMessage(e, saving ? d.saveError : d.giftCardError),
                    },
                );
            },
            busy: giftAction.busy,
            error: giftAction.error,
        },
        receipt: {
            phone: phone === "" ? formatPhone(client?.phone) : phone,
            setPhone,
            sent,
            skip: () => {
                setSent("skipped");
            },
            send: () => {
                if (order === null) {
                    setSent("skipped");
                    return;
                }
                const to = phone !== "" ? phone : (client?.phone ?? "");
                if (phoneDigits(to).length < 10) {
                    receiptAction.setError(d.receiptPhoneInvalid);
                    return;
                }
                receiptAction.run(
                    () => api.post(`/v1/orders/${order.id}/receipt`, { to: to.trim() }),
                    {
                        onSuccess: () => {
                            setSent("texted");
                        },
                        errorMessage: d.receiptError,
                    },
                );
            },
            busy: receiptAction.busy,
            error: receiptAction.error,
        },
        hold: (note) => {
            if (lines.length === 0) return;
            run(
                async () => {
                    const out = await save(note ?? null);
                    reset();
                    setHeld(d.heldNotice(saleNumber(out.number)));
                },
                { errorMessage: d.holdError },
            );
        },
        held,
        resume: (out, items) => {
            reset();
            setOrder(out);
            setClientIdState(out.client_id);
            setSaleDiscountState(out.discount);
            setLines(
                out.lines.map((l) => {
                    const item = items.find((i) => i.id === l.item_id);
                    return {
                        key: nextKey(),
                        itemId: l.item_id,
                        kind: item?.kind ?? "service",
                        description: l.description,
                        unitAmountCents: l.unit_amount_cents,
                        quantity: l.quantity,
                        taxClass: l.tax_class,
                        staffId: l.staff_id,
                        bookingId: l.booking_id,
                        color: item?.color ?? null,
                        imageFileId: item?.image_file_id ?? null,
                        discount: l.discount,
                    };
                }),
            );
            if (out.deposit_cents > 0) setDeposits({ [out.id]: out.deposit_cents });
            setGiftCents(out.gift_card_cents);
            setPhaseState("pay");
        },
        newSale: () => {
            reset();
            setHeld(null);
        },
        clear: () => {
            edit(() => []);
            setDeposits({});
            setSaleDiscountState(null);
        },
    };
}

type VisitState = "paid" | "onTicket" | "ready" | "inProgress" | "upcoming";

export const VISIT_STATE: Record<VisitState, { label: string; intent: Intent }> = {
    paid: {
        get label() {
            return d.visitPaid;
        },
        intent: "success",
    },
    onTicket: {
        get label() {
            return d.onTicket;
        },
        intent: "accent",
    },
    ready: {
        get label() {
            return d.visitReady;
        },
        intent: "warning",
    },
    inProgress: {
        get label() {
            return d.visitInProgress;
        },
        intent: "accent",
    },
    upcoming: {
        get label() {
            return d.visitUpcoming;
        },
        intent: "neutral",
    },
};

export const CHECKOUT_QUEUE_SQL = `
SELECT b.id AS booking_id, b.client_id, c.name AS client_name, b.staff_id, ${staffNameSql("st")} AS staff_name,
       st.title AS staff_title, st.role AS staff_role, st.color AS staff_color, s.starts_at, s.ends_at,
       b.price_cents, b.deposit_status, b.deposit_amount_cents, b.order_id, b.charged_at,
       s.item_id, i.name AS item_name, i.kind AS item_kind, i.tax_class, i.color AS item_color,
       i.price_cents AS item_price_cents, b.package_id, b.subscription_id,
       (SELECT su.id FROM subscriptions su JOIN items si ON si.id = su.item_id
        WHERE su.client_id = b.client_id AND su.status = 'active' AND b.status = 'confirmed'
          AND si.visits_per_period IS NOT NULL
          AND (si.covers_item_id IS NULL OR si.covers_item_id = s.item_id)
        ORDER BY su.created_at LIMIT 1) AS cover_subscription_id,
       (SELECT p.id FROM packages p JOIN items pi ON pi.id = p.item_id
        WHERE p.client_id = b.client_id AND p.status = 'active' AND b.status = 'confirmed'
          AND (pi.covers_item_id IS NULL OR pi.covers_item_id = s.item_id)
          AND (p.subject_id IS NULL OR p.subject_id = b.subject_id)
          AND (p.expires_at IS NULL OR ${utcSql("p.expires_at")} > datetime('now'))
          AND NOT ${purchaseHeldSql("p")}
        ORDER BY p.subject_id IS NULL, p.created_at LIMIT 1) AS cover_package_id,
       (SELECT json_group_array(name) FROM (
          SELECT DISTINCT sj.name FROM packages p JOIN items pi ON pi.id = p.item_id
          JOIN subjects sj ON sj.id = p.subject_id
          WHERE p.client_id = b.client_id AND p.status = 'active' AND b.status = 'confirmed'
            AND (pi.covers_item_id IS NULL OR pi.covers_item_id = s.item_id)
            AND p.subject_id IS NOT b.subject_id
            AND (p.expires_at IS NULL OR ${utcSql("p.expires_at")} > datetime('now'))
            AND NOT ${purchaseHeldSql("p")}
          ORDER BY sj.name)) AS other_subject_names,
       (SELECT json_group_array(json_object('item_id', a.item_id, 'description', a.description,
          'quantity', a.quantity, 'unit_amount_cents', a.unit_amount_cents, 'staff_id', a.staff_id,
          'tax_class', ai.tax_class, 'color', ai.color)) FROM (
          SELECT * FROM addons WHERE booking_id = b.id ORDER BY created_at, id) a
          LEFT JOIN items ai ON ai.id = a.item_id) AS addons
FROM bookings b JOIN slots s ON s.id = b.slot_id
LEFT JOIN clients c ON c.id = b.client_id LEFT JOIN items i ON i.id = s.item_id
LEFT JOIN staff st ON st.id = b.staff_id
WHERE b.deleted_at IS NULL AND b.status NOT IN ('canceled', 'no_show')
  AND ${utcFromSql("s.starts_at", "?1")} AND ${utcBeforeSql("s.starts_at", "?2")}
  AND ${utcSql("s.starts_at")} >= datetime(?1) AND ${utcSql("s.starts_at")} < datetime(?2)
ORDER BY s.starts_at`;

interface QueueRow {
    booking_id: string;
    client_id: string;
    client_name: string | null;
    staff_id: string | null;
    staff_name: string | null;
    staff_title: string | null;
    staff_role: string | null;
    staff_color: string | null;
    starts_at: string;
    ends_at: string;
    price_cents: number | null;
    deposit_status: string | null;
    deposit_amount_cents: number | null;
    order_id: string | null;
    charged_at: string | null;
    item_id: string | null;
    item_name: string | null;
    item_kind: string | null;
    tax_class: string | null;
    item_color: string | null;
    item_price_cents: number | null;
    package_id: string | null;
    subscription_id: string | null;
    cover_package_id: string | null;
    cover_subscription_id: string | null;
    other_subject_names: string | null;
    addons: string;
}

interface QueueAddon {
    item_id: string;
    description: string;
    quantity: number;
    unit_amount_cents: number;
    staff_id: string | null;
    tax_class: string | null;
    color: string | null;
}

/** What can settle a started visit instead of a sale: a package session or an included visit. */
interface VisitCover {
    via: "package" | "membership";
    id: string;
    label: string;
}

function visitCover(row: QueueRow): VisitCover | null {
    if (row.cover_package_id !== null)
        return { via: "package", id: row.cover_package_id, label: d.usePackage };
    if (row.cover_subscription_id !== null)
        return { via: "membership", id: row.cover_subscription_id, label: d.useMembership };
    return null;
}

export interface CheckoutVisit {
    bookingId: string;
    clientId: string;
    clientName: string;
    itemName: string;
    priceCents: number;
    staffId: string | null;
    staffName: string;
    staffColor: string | null;
    start: Date;
    end: Date;
    state: VisitState;
    depositCents: number;
    cover: VisitCover | null;
    // why the desk offers no cover: a paid deposit comes first, or the package is another subject's
    coverNote: string | null;
    line: SaleLine;
    // the visit's add-ons ride on its ticket, so a desk sale bills them with the service
    addonLines: SaleLine[];
}

function checkoutVisit(row: QueueRow, now: Date): CheckoutVisit {
    const start = parseTimestamp(row.starts_at);
    const end = parseTimestamp(row.ends_at);
    const state: VisitState =
        row.charged_at !== null || row.package_id !== null || row.subscription_id !== null
            ? "paid"
            : row.order_id !== null
              ? "onTicket"
              : end <= now
                ? "ready"
                : start <= now
                  ? "inProgress"
                  : "upcoming";
    const addons = JSON.parse(row.addons) as QueueAddon[];
    const price = row.price_cents ?? row.item_price_cents ?? 0;
    const offered = visitCover(row);
    const held = row.deposit_status === "collected" ? offered : null;
    const cover = held === null ? offered : null;
    const others = parseTags(row.other_subject_names);
    return {
        bookingId: row.booking_id,
        clientId: row.client_id,
        clientName: row.client_name ?? d.walkIn,
        itemName: row.item_name ?? "",
        priceCents: addons.reduce((n, a) => n + a.quantity * a.unit_amount_cents, price),
        staffId: row.staff_id,
        staffName:
            row.staff_role === null
                ? d.noStaff
                : staffName({ name: row.staff_name, title: row.staff_title, role: row.staff_role }),
        staffColor: row.staff_color,
        start,
        end,
        state,
        depositCents: row.deposit_status === "collected" ? (row.deposit_amount_cents ?? 0) : 0,
        cover,
        coverNote:
            held !== null
                ? d.coverAfterDeposit(held.via)
                : cover === null && others.length > 0
                  ? d.packageForOther(formatList(others), others.length)
                  : null,
        line: {
            key: nextKey(),
            itemId: row.item_id,
            kind: row.item_kind ?? "service",
            description: row.item_name ?? "",
            unitAmountCents: price,
            quantity: 1,
            taxClass: row.tax_class ?? "standard",
            staffId: row.staff_id,
            bookingId: row.booking_id,
            color: row.item_color,
            imageFileId: null,
            discount: null,
        },
        addonLines: addons.map((a) => ({
            key: nextKey(),
            itemId: a.item_id,
            kind: "product",
            description: a.description,
            unitAmountCents: a.unit_amount_cents,
            quantity: a.quantity,
            taxClass: a.tax_class ?? "standard",
            staffId: a.staff_id ?? row.staff_id,
            bookingId: row.booking_id,
            color: a.color,
            imageFileId: null,
            discount: null,
        })),
    };
}

const QUEUE_RANK: Record<VisitState, number> = {
    ready: 0,
    inProgress: 1,
    onTicket: 2,
    upcoming: 3,
    paid: 4,
};

interface CheckoutQueue {
    load: Load;
    visits: CheckoutVisit[];
    waiting: number;
}

/** Today's booked visits: ready to pay first, then in progress, later today, and paid last. */
export function useCheckoutQueue(): CheckoutQueue {
    const [now] = useState(() => new Date());
    const zone = useBusinessZone();
    const from = startOfDay(now, zone);
    const to = addDays(from, 1, zone);
    const rows = useQuery<QueueRow>(CHECKOUT_QUEUE_SQL, [from.toISOString(), to.toISOString()]);
    const visits = useMemo(
        () =>
            rows.data
                .map((r) => checkoutVisit(r, now))
                .sort((a, b) => QUEUE_RANK[a.state] - QUEUE_RANK[b.state] || +a.start - +b.start),
        [rows.data, now],
    );
    return {
        load: useReplicaLoad([rows], visits.length === 0),
        visits,
        waiting: visits.filter((v) => v.state === "ready" || v.state === "inProgress").length,
    };
}

/** Puts the visit a checkout link names on the ticket once, as soon as today's queue has it. */
export function useLinkedVisit(
    bookingId: string | null,
    queue: CheckoutQueue,
    addVisit: (visit: CheckoutVisit) => void,
): void {
    const taken = useRef<string | null>(null);
    const visit =
        bookingId === null ? undefined : queue.visits.find((v) => v.bookingId === bookingId);
    useEffect(() => {
        if (visit === undefined || taken.current === visit.bookingId) return;
        taken.current = visit.bookingId;
        if (visit.state !== "paid") addVisit(visit);
    }, [visit, addVisit]);
}

export interface CoverOutcome {
    bookingId: string;
    tone: "success" | "danger";
    message: string;
}

interface VisitCovering {
    busy: string | null;
    outcomeFor: (bookingId: string) => CoverOutcome | null;
    // a started visit with a cover, until this desk has covered it
    canCover: (visit: CheckoutVisit) => boolean;
    // another visit's cover is in flight, so this one waits
    blocked: (bookingId: string) => boolean;
    // a visit just covered keeps its place, so its outcome shows where the desk pressed
    listed: (visits: CheckoutVisit[]) => CheckoutVisit[];
    cover: (visit: CheckoutVisit, onDone: () => void) => void;
}

/** Settles a started visit with the client's package or membership instead of ringing it up. */
export function useVisitCover(api: ApiLike): VisitCovering {
    const [target, setTarget] = useState<{ bookingId: string; was: VisitState } | null>(null);
    const [covered, setCovered] = useState<string | null>(null);
    const attempt = useRef<Attempt | null>(null);
    const action = useAsyncAction();
    const message = action.busy ? null : (action.error ?? covered);
    const outcome: CoverOutcome | null =
        target === null || message === null
            ? null
            : {
                  bookingId: target.bookingId,
                  tone: action.error === null ? "success" : "danger",
                  message,
              };
    return {
        busy: action.busy ? (target?.bookingId ?? null) : null,
        outcomeFor: (bookingId) => (outcome?.bookingId === bookingId ? outcome : null),
        canCover: (visit) =>
            visit.cover !== null &&
            (visit.state === "ready" || visit.state === "inProgress") &&
            !(outcome?.bookingId === visit.bookingId && outcome.tone === "success"),
        blocked: (bookingId) => action.busy && target?.bookingId !== bookingId,
        listed: (visits) => {
            const waiting = visits.filter((v) => v.state !== "paid");
            const settled = visits.find(
                (v) => v.state === "paid" && v.bookingId === outcome?.bookingId,
            );
            if (settled === undefined || target === null) return waiting;
            const rank = QUEUE_RANK[target.was];
            const at = waiting.findIndex(
                (v) =>
                    QUEUE_RANK[v.state] > rank ||
                    (QUEUE_RANK[v.state] === rank && v.start > settled.start),
            );
            return at < 0
                ? [...waiting, settled]
                : [...waiting.slice(0, at), settled, ...waiting.slice(at)];
        },
        cover: (visit, onDone) => {
            const by = visit.cover;
            if (by === null || action.busy) return;
            setTarget({ bookingId: visit.bookingId, was: visit.state });
            setCovered(null);
            const key = attemptKey(attempt, [visit.bookingId, by.via, by.id]);
            action.run(
                async () => {
                    if (by.via === "membership") {
                        await api.post(
                            `/v1/subscriptions/${by.id}/cover`,
                            { booking_id: visit.bookingId },
                            { idempotencyKey: key },
                        );
                        setCovered(d.coveredMembership);
                        return;
                    }
                    const left = await api.post<{ sessions_total: number; sessions_used: number }>(
                        `/v1/packages/${by.id}/cover`,
                        { booking_id: visit.bookingId },
                        { idempotencyKey: key },
                    );
                    setCovered(d.coveredPackage(left.sessions_total - left.sessions_used));
                },
                {
                    onSuccess: onDone,
                    errorMessage: (e) => failureMessage(e, d.coverError),
                },
            );
        },
    };
}

export type BoardColumn = "open" | "prepare" | "ready";

export interface BoardCard {
    id: string;
    number: string;
    clientName: string;
    lines: string[];
    total: string;
    since: string;
    note: string | null;
    column: BoardColumn;
    action: { label: string; tone: "primary" | "outline" };
}

interface HeldClientRow {
    id: string;
    name: string;
}

export const SALE_CLIENT_NAMES_SQL = "SELECT id, name FROM clients";

interface FrontDeskBoard {
    load: Load;
    isEmpty: boolean;
    held: OrderOut[];
    columns: {
        key: BoardColumn;
        title: string;
        hint: string;
        empty: string;
        cards: BoardCard[];
    }[];
    // Held sales open on the register (`onResume`); pickups move to their next step.
    advance: (id: string) => void;
    busyId: string | null;
    done: string | null;
    error: string | null;
    refresh: () => void;
}

const sinceText = (iso: string, now: Date): string => {
    const m = Math.max(0, Math.round((+now - +parseTimestamp(iso)) / 60000));
    return m < 60
        ? d.waitMinutes(m)
        : m < 1440
          ? d.waitHours(Math.floor(m / 60))
          : d.waitDays(Math.floor(m / 1440));
};

/** Held desk sales (from the server, so staff see them too) beside online pickups (from the replica). */
export function useFrontDeskBoard(
    api: ApiLike,
    onResume: (order: OrderOut) => void,
): FrontDeskBoard {
    const [now] = useState(() => new Date());
    const queue = usePickupOrders(api);
    const heldRemote = useRemote(() => api.get<OrderOut[]>("/v1/orders/held"));
    const names = useQuery<HeldClientRow>(SALE_CLIENT_NAMES_SQL).data;
    const [done, setDone] = useState<string | null>(null);
    const held = heldRemote.data ?? [];
    const nameOf = (id: string | null): string => names.find((c) => c.id === id)?.name ?? d.walkIn;
    const lineText = (q: number, name: string): string =>
        q > 1 ? strings.common.quantityOf(q, name) : name;
    const heldCards: BoardCard[] = held.map((o) => ({
        id: o.id,
        number: saleNumber(o.number),
        clientName: nameOf(o.client_id),
        lines: o.lines.map((l) => lineText(l.quantity, l.description)),
        total: formatMoney(o.total_cents, BUSINESS_CURRENCY),
        since: d.heldAt(d.ago(sinceText(o.created_at ?? now.toISOString(), now))),
        note: o.note,
        column: "open",
        action: { label: d.resumeSale, tone: "primary" },
    }));
    const pickups: BoardCard[] = queue.all
        .filter((o) => o.status !== "picked_up")
        .map((o) => {
            const column: BoardColumn =
                o.status === "unfulfilled" || o.status === "preparing" ? "prepare" : "ready";
            return {
                id: o.id,
                number: o.number,
                clientName: o.clientName,
                lines: o.lines.map((l) => lineText(l.quantity, l.name)),
                total: o.total,
                since: o.when,
                note: o.note,
                column,
                action:
                    o.status === "unfulfilled"
                        ? { label: strings.publicOrder.startPreparing, tone: "primary" }
                        : column === "prepare"
                          ? { label: d.markReady, tone: "primary" }
                          : { label: d.markPickedUp, tone: "outline" },
            };
        });
    const cards = [...heldCards, ...pickups];
    const col = (key: BoardColumn, title: string, hint: string, empty: string) => ({
        key,
        title,
        hint,
        empty,
        cards: cards.filter((c) => c.column === key),
    });
    const load = useLoad(
        [heldRemote, { isLoading: queue.load.state === "loading", error: null }],
        cards.length === 0,
    );
    return {
        load,
        isEmpty: cards.length === 0,
        held,
        columns: [
            col("open", d.openTickets, d.openTicketsHint, d.nothingOpen),
            col("prepare", d.toPrepare, d.toPrepareHint, d.nothingToPrepare),
            col("ready", d.readyForPickup, d.readyHint, d.nothingReady),
        ],
        advance: (id) => {
            const ticket = held.find((o) => o.id === id);
            if (ticket !== undefined) {
                setDone(null);
                onResume(ticket);
                return;
            }
            const card = pickups.find((c) => c.id === id);
            const pickup = queue.all.find((o) => o.id === id);
            if (card === undefined || pickup === undefined) return;
            const message =
                pickup.status === "unfulfilled"
                    ? strings.publicOrder.preparingStarted
                    : card.column === "prepare"
                      ? pickup.texts
                          ? d.markedReady(card.clientName)
                          : d.markedReadyNoText(card.clientName)
                      : d.markedPickedUp(card.clientName);
            setDone(null);
            queue.advance(id, () => {
                setDone(message);
            });
        },
        busyId: queue.busyId,
        done: queue.error === null ? done : null,
        error: queue.error,
        refresh: () => {
            heldRemote.refresh().catch(() => undefined);
        },
    };
}

type SaleStatus = "open" | "paid" | "partly_refunded" | "refunded" | "dispute_lost" | "void";

const DISPUTE_LOST_SQL = `EXISTS (SELECT 1 FROM payments p WHERE p.order_id = o.id
          AND p.kind = 'payment' AND p.dispute_status = 'lost')`;

export const SALES_SQL = `
SELECT o.id, o.number, o.client_id, c.name AS client_name, o.source, o.pickup_status, o.created_at,
       o.total_cents, o.staff_id, o.note, ${orderStatusSql("o")} AS status,
       COALESCE((SELECT SUM(p.tip_cents) FROM payments p
                 WHERE p.order_id = o.id AND p.kind = 'payment' AND p.status = 'succeeded'), 0) AS tip_cents,
       COALESCE((SELECT SUM(p.amount_cents) FROM payments p
                 WHERE p.order_id = o.id AND p.kind = 'refund' AND p.status = 'succeeded'), 0) AS refunded_cents,
       COALESCE((SELECT SUM(l.discount_cents + l.sale_discount_cents) FROM lines l
                 WHERE l.order_id = o.id), 0) AS discount_cents,
       ${giftCardAppliedSql("o.id")} AS gift_card_cents,
       ${DISPUTE_LOST_SQL} AS dispute_lost,
       (SELECT GROUP_CONCAT(DISTINCT p.method) FROM payments p WHERE p.order_id = o.id
          AND p.kind = 'payment' AND p.status = 'succeeded') AS methods,
       (SELECT GROUP_CONCAT(CASE WHEN l.quantity > 1 THEN CAST(l.quantity AS INTEGER) || ' × ' || l.description
                                 ELSE l.description END, ', ')
          FROM lines l WHERE l.order_id = o.id) AS summary,
       (SELECT SUM(l.quantity) FROM lines l WHERE l.order_id = o.id) AS item_count
FROM orders o LEFT JOIN clients c ON c.id = o.client_id
ORDER BY o.created_at DESC`;

interface SaleRow {
    id: string;
    number: number | null;
    client_id: string | null;
    client_name: string | null;
    source: string;
    pickup_status: string | null;
    created_at: string;
    total_cents: number;
    staff_id: string;
    note: string | null;
    status: string;
    tip_cents: number;
    refunded_cents: number;
    discount_cents: number;
    gift_card_cents: number;
    dispute_lost: number;
    methods: string | null;
    summary: string | null;
    item_count: number | null;
}

interface SaleSummary {
    id: string;
    number: string;
    at: Date;
    clientName: string;
    clientId: string | null;
    summary: string;
    itemCount: number;
    totalCents: number;
    tipCents: number;
    discountCents: number;
    refundedCents: number;
    status: SaleStatus;
    statusLabel: string;
    intent: Intent;
    source: "desk" | "online";
    methodLabel: string;
}

function saleStatusIntent(status: SaleStatus): Intent {
    switch (status) {
        case "paid":
            return "success";
        case "open":
            return "accent";
        case "void":
            return "neutral";
        default:
            return "warning";
    }
}

export function saleStatus(row: {
    status: string;
    refunded_cents: number;
    dispute_lost: number;
}): SaleStatus {
    // the bank took a lost dispute's money back, which is not a refund the business gave
    if (row.dispute_lost) return "dispute_lost";
    if (row.status === "paid" && row.refunded_cents > 0) return "partly_refunded";
    return row.status === "paid" || row.status === "refunded" || row.status === "void"
        ? row.status
        : "open";
}

/** Every way a sale was paid, gift card first, so a split sale names each tender. */
function saleTenders(
    row: Pick<SaleRow, "gift_card_cents" | "methods">,
    status: SaleStatus,
): string {
    const method = strings.publicReceipt.method;
    const tenders = [
        // a gift card that paid part of a sale still open hasn't settled it
        ...(row.gift_card_cents > 0 && status !== "open" ? [d.giftCardPaid] : []),
        ...(row.methods === null ? [] : row.methods.split(",")).map(
            (m) => method[m] ?? method.other,
        ),
    ];
    return tenders.length === 0 ? d.notPaid : formatList(tenders, "unit");
}

function saleSummary(row: SaleRow): SaleSummary {
    const status = saleStatus(row);
    return {
        id: row.id,
        number: saleNumber(row.number),
        at: parseTimestamp(row.created_at),
        clientName: row.client_name ?? d.walkIn,
        clientId: row.client_id,
        summary: row.summary ?? "",
        itemCount: row.item_count ?? 0,
        totalCents: row.total_cents + row.tip_cents,
        tipCents: row.tip_cents,
        discountCents: row.discount_cents,
        refundedCents: row.refunded_cents,
        status,
        statusLabel: d.status[status],
        intent: saleStatusIntent(status),
        source: row.source === "online" ? "online" : "desk",
        methodLabel: saleTenders(row, status),
    };
}

type SalesFilter = "all" | "desk" | "online" | "open" | "refunds";

interface HistoryDay {
    key: string;
    label: string;
    totalCents: number;
    count: number;
    rows: SaleSummary[];
}

interface SalesHistory {
    load: Load;
    filter: SalesFilter;
    setFilter: (f: SalesFilter) => void;
    filters: { key: SalesFilter; label: string }[];
    q: string;
    setQ: (q: string) => void;
    days: HistoryDay[];
    empty: string;
    // Sales before tips: tips are owed to staff and reported apart.
    today: {
        salesCents: number;
        count: number;
        tipsCents: number;
        discountsCents: number;
        averageCents: number;
    };
}

// A refund gives back its share of the tip too, so what stays as sales shrinks in proportion.
function keptBeforeTip(r: SaleSummary): number {
    if (r.totalCents <= 0) return 0;
    const kept = Math.max(0, r.totalCents - r.refundedCents);
    return Math.round(((r.totalCents - r.tipCents) * kept) / r.totalCents);
}

// a lost dispute sent the money back through the client's bank, so it no longer counts either
const countsAsSale = (r: SaleSummary): boolean =>
    r.status !== "void" &&
    r.status !== "open" &&
    r.status !== "refunded" &&
    r.status !== "dispute_lost";

/** Every sale, newest first, grouped by day with the day's takings after refunds. */
export function useSalesHistory(): SalesHistory {
    const [now] = useState(() => new Date());
    const zone = useBusinessZone();
    const rows = useQuery<SaleRow>(SALES_SQL);
    const [filter, setFilter] = useState<SalesFilter>("all");
    const [q, setQ] = useState("");
    const all = useMemo(() => rows.data.map(saleSummary), [rows.data]);
    const days = useMemo(() => {
        const t = q.trim().toLowerCase();
        const keep = all.filter((r) => {
            if (filter === "desk" && r.source !== "desk") return false;
            if (filter === "online" && r.source !== "online") return false;
            if (filter === "open" && r.status !== "open") return false;
            if (filter === "refunds" && r.refundedCents === 0) return false;
            return (
                t === "" ||
                [r.number, r.clientName, r.summary].some((v) => v.toLowerCase().includes(t))
            );
        });
        const map = new Map<string, HistoryDay>();
        for (const r of keep) {
            const k = dateKey(r.at, zone);
            const day = map.get(k) ?? {
                key: k,
                label: relativeDay(r.at, zone, "long", now),
                totalCents: 0,
                count: 0,
                rows: [],
            };
            day.rows.push(r);
            if (countsAsSale(r)) {
                day.totalCents += Math.max(0, r.totalCents - r.refundedCents);
                day.count += 1;
            }
            map.set(k, day);
        }
        return [...map.values()];
    }, [all, filter, q, now]);
    const todays = all.filter((r) => dateKey(r.at, zone) === dateKey(now, zone) && countsAsSale(r));
    const salesCents = todays.reduce((n, r) => n + keptBeforeTip(r), 0);
    return {
        load: useReplicaLoad([rows], all.length === 0),
        filter,
        setFilter,
        filters: [
            { key: "all", label: d.filterAll },
            { key: "desk", label: d.filterDesk },
            { key: "online", label: d.filterOnline },
            { key: "open", label: d.filterOpen },
            { key: "refunds", label: d.filterRefunds },
        ],
        q,
        setQ,
        days,
        empty:
            q !== "" ? d.historyNoMatch : filter === "all" ? d.historyEmpty : d.historyFilterEmpty,
        today: {
            salesCents,
            count: todays.length,
            tipsCents: todays.reduce(
                (n, r) => n + Math.max(0, r.totalCents - r.refundedCents) - keptBeforeTip(r),
                0,
            ),
            discountsCents: todays.reduce((n, r) => n + r.discountCents, 0),
            averageCents: todays.length === 0 ? 0 : Math.round(salesCents / todays.length),
        },
    };
}

export const SALE_LINES_SQL = `
SELECT l.id, l.item_id, l.description, l.quantity, l.unit_amount_cents, l.amount_cents, l.tax_class,
       l.tax_amount_cents, l.staff_id, l.booking_id, l.discount_kind, l.discount_value, l.discount_reason,
       i.kind AS item_kind, i.color AS item_color,
       (SELECT f.id FROM files f WHERE f.parent_type = 'item' AND f.parent_id = l.item_id
          AND f.purpose = 'image' AND f.uploaded_at IS NOT NULL
          ORDER BY f.created_at DESC LIMIT 1) AS image_file_id
FROM lines l LEFT JOIN items i ON i.id = l.item_id
WHERE l.order_id = ? ORDER BY l.position`;

export const SALE_PAYMENTS_SQL = `
SELECT p.id, p.kind, p.method, p.amount_cents, p.tip_cents, p.tip_split, p.status, p.paid_at,
       p.credit_note, p.reason, p.tendered_cents, p.parent_payment_id, p.dispute_status
FROM payments p WHERE p.order_id = ? AND p.status IN ('succeeded', 'pending')
ORDER BY p.paid_at`;

// each gift card journal on a sale: a redemption that paid it, or a refund or void putting it back
export const SALE_GIFT_CARDS_SQL = `
SELECT e.journal_id AS id, e.event, SUM(e.amount_cents) AS cents, MIN(e.occurred_at) AS at
FROM entries e JOIN accounts a ON a.id = e.account_id
WHERE a.category = 'gift_card' AND e.source_type = 'order' AND e.source_id = ?
GROUP BY e.journal_id, e.event
ORDER BY at`;

interface SaleGiftCardRow {
    id: string;
    event: string;
    cents: number;
    at: string;
}

// a sale's tax is posted on the journal of each payment and gift card redemption that settled it
const SALE_TAX_BY_CODE_SQL = `
SELECT a.code AS code, -SUM(e.amount_cents) AS cents
FROM entries e JOIN accounts a ON a.id = e.account_id
WHERE a.category = 'tax'
  AND (e.ref IN (SELECT 'payment:' || p.id FROM payments p WHERE p.order_id = ?1 AND p.kind = 'payment')
       OR (e.event = 'redemption' AND e.source_type = 'order' AND e.source_id = ?1))
GROUP BY a.code ORDER BY a.code`;

export const SALE_RECORD_SQL = `
SELECT o.id, o.number, o.client_id, c.name AS client_name, c.phone AS client_phone,
       o.source, o.pickup_status, o.created_at, o.subtotal_cents, o.tax_total_cents, o.total_cents,
       o.staff_id, o.note,
       o.discount_kind, o.discount_value, o.discount_reason,
       o.receipt_phone, o.receipt_sent_at, o.ready_at, o.picked_up_at, o.pickup_from, o.pickup_to,
       ${orderStatusSql("o")} AS status, ${DISPUTE_LOST_SQL} AS dispute_lost
FROM orders o LEFT JOIN clients c ON c.id = o.client_id WHERE o.id = ?`;

interface SaleRecordRow {
    id: string;
    number: number | null;
    client_id: string | null;
    client_name: string | null;
    client_phone: string | null;
    source: string;
    pickup_status: string | null;
    created_at: string;
    subtotal_cents: number | null;
    tax_total_cents: number | null;
    total_cents: number;
    staff_id: string;
    note: string | null;
    discount_kind: string | null;
    discount_value: number | null;
    discount_reason: string | null;
    receipt_phone: string | null;
    receipt_sent_at: string | null;
    ready_at: string | null;
    picked_up_at: string | null;
    pickup_from: string | null;
    pickup_to: string | null;
    status: string;
    dispute_lost: number;
}

interface SaleLineRow {
    id: string;
    item_id: string | null;
    description: string;
    quantity: number;
    unit_amount_cents: number;
    amount_cents: number;
    tax_class: string;
    tax_amount_cents: number | null;
    staff_id: string | null;
    booking_id: string | null;
    discount_kind: string | null;
    discount_value: number | null;
    discount_reason: string | null;
    item_kind: string | null;
    item_color: string | null;
    image_file_id: string | null;
}

interface SalePaymentRow {
    id: string;
    kind: string;
    method: string;
    amount_cents: number;
    tip_cents: number | null;
    tip_split: string | null;
    status: string;
    paid_at: string | null;
    credit_note: string | null;
    reason: string | null;
    tendered_cents: number | null;
    parent_payment_id: string | null;
    dispute_status: string | null;
}

export function discountFrom(
    kind: string | null,
    value: number | null,
    reason: string | null,
): SaleDiscount | null {
    if ((kind !== "percent" && kind !== "amount") || value === null || value <= 0) return null;
    return { kind, value, reason };
}

function paymentIcon(kind: string, method: string): IconName {
    if (kind === "refund") return "refresh";
    if (method === "card") return "card";
    return method === "bank_eft" ? "bank" : "dollar";
}

type SaleActionKey =
    "preparing" | "receipt" | "refund" | "void" | "returnGift" | "resume" | "ready" | "pickedUp";

interface SaleDetail {
    id: string;
    number: string;
    clientName: string;
    clientId: string | null;
    clientPhone: string | null;
    status: SaleStatus;
    statusLabel: string;
    intent: Intent;
    source: "desk" | "online";
    at: Date;
    note: string | null;
    priced: PricedSale;
    totalLines: DocTotalLine[];
    origin: string;
    pickup: { label: string; intent: Intent; when: string; window: string | null } | null;
    payments: {
        id: string;
        label: string;
        detail: string;
        cents: number;
        amount: string;
        refund: boolean;
        icon: IconName;
    }[];
    tipShares: TipShare[];
    refundablePaymentId: string | null;
    receipt: string | null;
    actions: { key: SaleActionKey; label: string; tone: "primary" | "outline" | "danger" }[];
}

/** One sale with its maths, payments, tip shares and the actions its status allows. */
export function useSaleDetail(
    id: string | null,
    role: string | null,
): {
    load: Load;
    detail: SaleDetail | null;
} {
    const { province, rates, registered } = useTaxSetup();
    const zone = useBusinessZone();
    const staffRows = useQuery<SaleStaffRow>(SALE_STAFF_SQL).data;
    const journal = useQuery<{ code: string; cents: number }>(SALE_TAX_BY_CODE_SQL, [
        id ?? "",
    ]).data;
    const record = useQuery<SaleRecordRow>(SALE_RECORD_SQL, [id ?? ""]);
    const lineRows = useQuery<SaleLineRow>(SALE_LINES_SQL, [id ?? ""]);
    const payRows = useQuery<SalePaymentRow>(SALE_PAYMENTS_SQL, [id ?? ""]);
    const giftRows = useQuery<SaleGiftCardRow>(SALE_GIFT_CARDS_SQL, [id ?? ""]);
    const row = record.data[0] ?? null;
    const detail = useMemo((): SaleDetail | null => {
        if (row === null) return null;
        const lines: SaleLine[] = lineRows.data.map((l) => ({
            key: l.id,
            itemId: l.item_id,
            kind: l.item_kind ?? "service",
            description: l.description,
            unitAmountCents: l.unit_amount_cents,
            quantity: l.quantity,
            taxClass: l.tax_class,
            staffId: l.staff_id,
            bookingId: l.booking_id,
            color: l.item_color,
            imageFileId: l.image_file_id,
            discount: discountFrom(l.discount_kind, l.discount_value, l.discount_reason),
        }));
        const pays = payRows.data.filter((p) => p.status === "succeeded");
        const tip = pays
            .filter((p) => p.kind === "payment")
            .reduce((n, p) => n + (p.tip_cents ?? 0), 0);
        const refunded = pays
            .filter((p) => p.kind === "refund")
            .reduce((n, p) => n + p.amount_cents, 0);
        const saleDiscount = discountFrom(
            row.discount_kind,
            row.discount_value,
            row.discount_reason,
        );
        const status = saleStatus({
            status: row.status,
            refunded_cents: refunded,
            dispute_lost: row.dispute_lost,
        });
        const soldOn = dateKey(parseTimestamp(row.created_at), zone);
        const priced =
            status === "open"
                ? priceSale(lines, saleDiscount, rates, registered, { kind: "custom", cents: tip })
                : issuedSale(
                      lines.map((l, i) => ({
                          ...l,
                          taxAmountCents: lineRows.data[i]?.tax_amount_cents ?? null,
                      })),
                      saleDiscount,
                      ratesOn(province, soldOn),
                      tip,
                      journal,
                      {
                          subtotalCents: row.subtotal_cents ?? 0,
                          taxCents: row.tax_total_cents ?? 0,
                          totalCents: row.total_cents,
                      },
                  );
        const manager = isManager(role);
        const now = new Date();
        const lastPaid = [...pays].reverse().find((p) => p.kind === "payment") ?? null;
        const givenBack = (paymentId: string): number =>
            payRows.data
                .filter((p) => p.kind === "refund" && p.parent_payment_id === paymentId)
                .reduce((n, p) => n + p.amount_cents, 0);
        const refundable =
            [...pays]
                .reverse()
                .find(
                    (p) =>
                        p.kind === "payment" &&
                        !disputeBarsRefund(p.dispute_status) &&
                        givenBack(p.id) < p.amount_cents,
                ) ?? null;
        const splits: { staff_id: string; cents: number }[] =
            lastPaid?.tip_split != null
                ? ((JSON.parse(lastPaid.tip_split) as
                      { staff_id: string; cents: number }[] | null) ?? [])
                : [];
        const actions: SaleDetail["actions"] = [];
        if (status === "open" && row.source !== "online")
            actions.push({ key: "resume", label: d.resumeSale, tone: "primary" });
        if (row.pickup_status === "unfulfilled")
            actions.push({
                key: "preparing",
                label: strings.publicOrder.startPreparing,
                tone: "primary",
            });
        if (row.pickup_status === "preparing")
            actions.push({ key: "ready", label: d.markReady, tone: "primary" });
        if (row.pickup_status === "ready")
            actions.push({ key: "pickedUp", label: d.markPickedUp, tone: "primary" });
        if (status !== "open" && status !== "void")
            actions.push({ key: "receipt", label: d.resendReceipt, tone: "outline" });
        // gift cards paid this sale in full: there is no payment to refund, so it goes back to them
        const giftPaid = status === "paid" && lastPaid === null && row.source !== "online";
        if (
            manager &&
            (status === "paid" || status === "partly_refunded") &&
            !giftPaid &&
            refundable !== null
        )
            actions.push({ key: "refund", label: d.refund, tone: "outline" });
        if (manager && giftPaid)
            actions.push({ key: "returnGift", label: d.returnGiftSale, tone: "danger" });
        if (manager && status === "open")
            actions.push({ key: "void", label: d.voidSale, tone: "danger" });
        const staffOf = (sid: string): SaleStaffRow | undefined =>
            staffRows.find((s) => s.id === sid);
        const rung = staffOf(row.staff_id);
        const method = strings.publicReceipt.method;
        return {
            id: row.id,
            number: saleNumber(row.number),
            clientName: row.client_name ?? d.walkIn,
            clientId: row.client_id,
            clientPhone: row.receipt_phone ?? row.client_phone,
            status,
            statusLabel: d.status[status],
            intent: saleStatusIntent(status),
            source: row.source === "online" ? "online" : "desk",
            at: parseTimestamp(row.created_at),
            note: row.note,
            priced,
            totalLines: saleTotalLines(
                { ...priced.totals, depositCents: 0, dueCents: priced.totals.totalCents },
                { saleDiscountReason: saleDiscount?.reason ?? null },
            ),
            origin:
                row.source === "online"
                    ? d.placedOnline
                    : d.rungBy(rung === undefined ? d.noStaff : staffName(rung)),
            pickup: isPickupStatus(row.pickup_status)
                ? {
                      label: STATUS[row.pickup_status].label,
                      intent: STATUS[row.pickup_status].intent,
                      when: pickupWhen(row.pickup_status, row, now, zone),
                      window: pickupWindow(row.pickup_from, row.pickup_to, zone, now),
                  }
                : null,
            payments: [
                ...pays.map((p) => ({
                    id: p.id,
                    label:
                        p.kind === "refund"
                            ? p.credit_note === null
                                ? d.refunded(formatMoney(p.amount_cents, BUSINESS_CURRENCY))
                                : d.creditNote(p.credit_note)
                            : (method[p.method] ?? method.other),
                    at: p.paid_at,
                    cents: p.kind === "refund" ? -p.amount_cents : p.amount_cents,
                    refund: p.kind === "refund",
                    icon: paymentIcon(p.kind, p.method),
                })),
                ...giftRows.data.map((g) => ({
                    id: g.id,
                    label: g.cents < 0 ? d.giftCardReturned : d.giftCardPaid,
                    at: g.at,
                    cents: g.cents,
                    refund: g.cents < 0,
                    icon: g.cents < 0 ? ("refresh" as const) : ("tag" as const),
                })),
            ]
                .sort((a, b) => (a.at ?? "").localeCompare(b.at ?? ""))
                .map(({ at, ...p }) => ({
                    ...p,
                    detail: at === null ? "" : relativeDayTime(parseTimestamp(at), zone),
                    amount: p.refund
                        ? formatCredit(p.cents, BUSINESS_CURRENCY)
                        : formatMoney(p.cents, BUSINESS_CURRENCY),
                })),
            tipShares: splits.map((s) => {
                const who = staffOf(s.staff_id);
                return {
                    staffId: s.staff_id,
                    name: who === undefined ? d.noStaff : staffName(who),
                    color: who?.color ?? null,
                    cents: s.cents,
                };
            }),
            refundablePaymentId: refundable?.id ?? null,
            receipt: row.receipt_phone === null ? null : d.sentBy(formatPhone(row.receipt_phone)),
            actions,
        };
    }, [
        row,
        lineRows.data,
        payRows.data,
        giftRows.data,
        rates,
        registered,
        province,
        journal,
        zone,
        role,
        staffRows,
    ]);
    return { load: useReplicaLoad([record, lineRows, payRows, giftRows], row === null), detail };
}

interface SaleActions {
    run: (detail: SaleDetail, key: SaleActionKey) => void;
    busyKey: SaleActionKey | null;
    done: string | null;
    error: string | null;
    dismiss: () => void;
}

/** Resend, refund and void from a sale's panel; a refund opens the refund desk, void asks first. */
export function useSaleActions(
    api: ApiLike,
    confirmFn: (o: ConfirmOptions) => Promise<boolean>,
    onResume: (orderId: string) => void,
    onRefund: (paymentId: string) => void,
): SaleActions {
    const { busy, error, setError, run } = useAsyncAction();
    const [busyKey, setBusyKey] = useState<SaleActionKey | null>(null);
    const [done, setDone] = useState<string | null>(null);
    const ask = (options: ConfirmOptions, then: () => void): void => {
        confirmFn(options)
            .then((ok) => {
                if (ok) then();
            })
            .catch(() => undefined);
    };
    const go = (key: SaleActionKey, fn: () => Promise<unknown>, message: string): void => {
        setBusyKey(key);
        setDone(null);
        run(fn, {
            onSuccess: () => {
                setBusyKey(null);
                setDone(message);
            },
            errorMessage: d.actionError,
        });
    };
    return {
        run: (detail, key) => {
            if (key === "resume") {
                onResume(detail.id);
                return;
            }
            if (key === "preparing" || key === "ready" || key === "pickedUp") {
                const mark = (): void => {
                    go(
                        key,
                        () =>
                            api.post(`/v1/orders/${detail.id}/pickup`, {
                                status:
                                    key === "preparing"
                                        ? "preparing"
                                        : key === "ready"
                                          ? "ready"
                                          : "picked_up",
                            }),
                        key === "preparing"
                            ? strings.publicOrder.preparingStarted
                            : key === "ready"
                              ? d.markedReady(detail.clientName)
                              : d.markedPickedUp(detail.clientName),
                    );
                };
                if (key !== "ready") {
                    mark();
                    return;
                }
                afterReview(
                    {
                        title: strings.previews.title,
                        confirmLabel: strings.previews.send,
                        load: outgoing.orderReady(api, detail.id),
                    },
                    mark,
                );
                return;
            }
            if (key === "receipt") {
                const to = detail.clientPhone ?? "";
                afterReview(
                    {
                        title: strings.previews.title,
                        confirmLabel: strings.previews.send,
                        load: outgoing.orderReceipt(api, detail.id, to),
                    },
                    () => {
                        go(
                            key,
                            () => api.post(`/v1/orders/${detail.id}/receipt`, { to }),
                            d.receiptSent(formatPhone(to)),
                        );
                    },
                );
                return;
            }
            if (key === "refund" && detail.refundablePaymentId !== null) {
                onRefund(detail.refundablePaymentId);
                return;
            }
            if (key === "returnGift") {
                ask(
                    {
                        title: d.returnGiftTitle(detail.number),
                        message: d.returnGiftBody,
                        confirmLabel: d.returnGiftSale,
                        destructive: true,
                    },
                    () => {
                        go(
                            key,
                            () => api.post(`/v1/orders/${detail.id}/void`, {}),
                            d.returnGiftDone(detail.number),
                        );
                    },
                );
                return;
            }
            ask(
                {
                    title: d.voidTitle(detail.number),
                    message: d.voidBody,
                    confirmLabel: d.voidSale,
                    destructive: true,
                },
                () => {
                    go(
                        key,
                        () => api.post(`/v1/orders/${detail.id}/void`, {}),
                        d.voidDone(detail.number),
                    );
                },
            );
        },
        busyKey: busy ? busyKey : null,
        done,
        error,
        dismiss: () => {
            setDone(null);
            setError(null);
        },
    };
}

export interface DiscountSheet {
    scope: "sale" | "lines";
    setScope: (s: "sale" | "lines") => void;
    keys: string[];
    toggleKey: (key: string) => void;
    editor: DiscountEditor;
    preview: DiscountPreview;
    apply: () => boolean;
}

/** Scope, amount and reason with a before and after preview. */
export function useDiscountSheet(sale: SaleTicket): DiscountSheet {
    const { rates, registered } = useTaxSetup();
    const [scope, setScopeState] = useState<"sale" | "lines">("sale");
    const [keys, setKeys] = useState<string[]>([]);
    const base =
        scope === "sale"
            ? sale.totals.subtotalCents + sale.totals.saleDiscountCents
            : sale.lines.filter((l) => keys.includes(l.key)).reduce((n, l) => n + l.grossCents, 0);
    const editor = useDiscountEditor(
        scope === "sale" ? sale.saleDiscount : null,
        base,
        sale.totals.taxes.length > 0,
    );
    const preview = previewDiscount(sale.lines, sale.saleDiscount, rates, registered, {
        scope,
        lineKeys: keys,
        discount: editor.draft,
    });
    return {
        scope,
        setScope: setScopeState,
        keys,
        toggleKey: (k) => {
            setKeys((ks) => (ks.includes(k) ? ks.filter((x) => x !== k) : [...ks, k]));
        },
        editor,
        preview,
        apply: () => {
            const discount = editor.apply();
            if (discount === null) return false;
            if (scope === "lines" && keys.length === 0) return false;
            if (scope === "sale") sale.setSaleDiscount(discount);
            else for (const k of keys) sale.setLineDiscount(k, discount);
            return true;
        },
    };
}

type RegisterFilter = "retail" | "services" | "all";

interface RegisterCatalog {
    load: Load;
    filter: RegisterFilter;
    setFilter: (f: RegisterFilter) => void;
    filters: { key: RegisterFilter; label: string }[];
    q: string;
    setQ: (q: string) => void;
    items: ItemRow[];
    empty: string;
}

/** What a tile says under the name: minutes for a service, stock for a product. */
export function saleTileMeta(item: ItemRow): string {
    if (item.kind !== "product")
        return item.duration_min === null ? "" : d.minutes(item.duration_min);
    const state = stockState(item);
    if (state === "untracked") return d.notTracked;
    return state === "out" ? d.outOfStock : d.inStock(item.stock_on_hand ?? 0);
}

export function saleTileOut(item: ItemRow): boolean {
    return item.kind === "product" && stockState(item) === "out";
}

function inRegisterFilter(item: ItemRow, f: RegisterFilter): boolean {
    if (f === "retail") return item.kind === "product";
    if (f === "services") return item.kind !== "product";
    return true;
}

/** The add-ons and retail grid under today's visits, with a kind switch and search. */
export function useRegisterCatalog(): RegisterCatalog {
    const rows = useQuery<ItemRow>(ITEMS_SQL);
    const [picked, setFilter] = useState<RegisterFilter | null>(null);
    const [q, setQ] = useState("");
    const sellable = useMemo(() => sellableItems(rows.data), [rows.data]);
    const t = q.trim().toLowerCase();
    const count = (f: RegisterFilter): number =>
        sellable.filter((i) => inRegisterFilter(i, f)).length;
    // Retail first, unless the business sells no products yet.
    const filter = picked ?? (count("retail") > 0 ? "retail" : "all");
    const items = sellable.filter(
        (i) =>
            inRegisterFilter(i, filter) &&
            (t === "" ||
                [i.name, i.category ?? "", i.sku ?? ""].some((v) => v.toLowerCase().includes(t))),
    );
    return {
        load: useReplicaLoad([rows], sellable.length === 0),
        filter,
        setFilter,
        filters: [
            { key: "retail", label: strings.common.labelCount(d.catProducts, count("retail")) },
            {
                key: "services",
                label: strings.common.labelCount(d.catServices, count("services")),
            },
            { key: "all", label: strings.common.labelCount(d.catAll, count("all")) },
        ],
        q,
        setQ,
        items,
        empty: t === "" ? d.noItemsTitle : d.noResults,
    };
}

export type SalesView = "register" | "board" | "history";

export const OPEN_PICKUPS_SQL = `SELECT COUNT(*) AS n FROM orders
WHERE source = 'online' AND pickup_status IS NOT NULL AND pickup_status != 'picked_up'`;

/** The Sales tab's views; history reads paid sales from the ledger, which staff replicas don't hold. */
export function useSalesViews(
    role: string | null,
): { key: SalesView; label: string; count?: number }[] {
    const open = useQuery<{ n: number }>(OPEN_PICKUPS_SQL).data[0]?.n ?? 0;
    return [
        { key: "register", label: d.newSaleTitle },
        { key: "board", label: d.ordersTitle, count: open },
        ...(canManagePayments(role) ? [{ key: "history" as const, label: d.history }] : []),
    ];
}
