import { useBusinessQuery as useQuery } from "../hooks";
import { usePeoplePhotos } from "./files";
import { afterReview } from "./previews";

import { useMemo, useRef, useState } from "react";

import { type Load, useAsyncAction } from "../hooks";
import { type ApiLike, type Attempt, attemptKey, failureMessage, newIdempotencyKey } from "../api";
import {
    formatDate,
    formatMonthDay,
    parseTimestamp,
    readDate,
    useBusinessZone,
    utcSql,
} from "../datetime";
import {
    formatMoney,
    formatMoneyShort,
    formatParts,
    formatPhone,
    normalizePhone,
    parseCents,
    BUSINESS_CURRENCY,
} from "../format";
import type { IconName } from "../icons";
import type { DocTotalLine, Intent, SelectOption, TimelineEntry } from "../ui";
import { strings } from "../strings";
import { docRates, priceDoc } from "./billing";
import {
    GIFT_MAX_CENTS,
    GIFT_MIN_CENTS,
    giftAmounts,
    giftItems,
    giftRangeLabel,
    packageOfferings,
    subscriptionPlans,
    useCatalogItems,
} from "./catalog";
import { type Checkout, type CheckoutMethod, NEW_CARD, useCheckout } from "./checkout";
import { clientOption, packageBalance, useClients } from "./clients";
import { ownedLiabilitySql, sessionsUsedSql } from "./ledger";
import { cardNoun, checkoutMethods, purchaseHeldSql, useSavedCards } from "./payments";
import { CLIENT_SUBJECTS_SQL, type SubjectDbRow, kindWord, useSubjectKind } from "./subjects";
import { useReplicaLoad } from "./sync";
import { asTaxClass, useTaxSetup } from "./taxes";

export interface PackageRow {
    id: string;
    client_id: string;
    item_id: string;
    item_name: string | null;
    subject_name: string | null;
    sessions_total: number;
    sessions_used: number;
    status: string;
}

// the nightly sweep expires what lapsed, so until then a lapsed row reads as expired here
const lapsedSql = (alias: string): string =>
    `(${alias}.expires_at IS NOT NULL AND ${utcSql(`${alias}.expires_at`)} <= datetime('now'))`;

export const CLIENT_PACKAGES_SQL = `
SELECT p.id, p.client_id, p.item_id, i.name AS item_name, sj.name AS subject_name,
       p.sessions_total, ${sessionsUsedSql("p.id")} AS sessions_used,
       CASE WHEN p.status = 'active' AND ${lapsedSql("p")} THEN 'expired'
            WHEN p.status = 'active' AND ${purchaseHeldSql("p")} THEN 'disputed'
            ELSE p.status END AS status
FROM packages p LEFT JOIN items i ON i.id = p.item_id
LEFT JOIN subjects sj ON sj.id = p.subject_id
WHERE p.client_id = ? ORDER BY p.created_at DESC`;

export function useClientPackages(clientId: string): PackageRow[] {
    return useQuery<PackageRow>(CLIENT_PACKAGES_SQL, [clientId]).data;
}

export function packageStatusIntent(status: string): Intent {
    switch (status) {
        case "active":
            return "success";
        case "pending":
            return "accent";
        case "expired":
            return "danger";
        case "disputed":
            return "warning";
        default:
            return "neutral"; // used, canceled
    }
}

export function sessionsRemaining(pkg: PackageRow): number {
    return Math.max(0, pkg.sessions_total - pkg.sessions_used);
}

/** A session can be drawn down only from an active package with sessions left. */
export function canConsume(pkg: PackageRow): boolean {
    return pkg.status === "active" && pkg.sessions_used < pkg.sessions_total;
}

export function consumeSession(
    api: ApiLike,
    packageId: string,
    idempotencyKey: string,
): Promise<PackageRow> {
    return api.post<PackageRow>(`/v1/packages/${packageId}/consume`, {}, { idempotencyKey });
}

export function usePackageConsumption(api: ApiLike, packageId: string) {
    const action = useAsyncAction();
    const attempt = useRef<Attempt | null>(null);
    return {
        busy: action.busy,
        error: action.error,
        consume: () => {
            const key = attemptKey(attempt, packageId);
            action.run(
                async () => {
                    await consumeSession(api, packageId, key);
                    attempt.current = null;
                },
                { errorMessage: (e) => failureMessage(e, strings.clients.consumeSessionError) },
            );
        },
    };
}

export interface SubscriptionRow {
    id: string;
    client_id: string;
    item_id: string;
    item_name: string | null;
    status: string;
    current_period_end: string | null;
    ends_at: string | null;
    payment_method_id: string | null;
}

export const CLIENT_SUBSCRIPTIONS_SQL = `
SELECT s.id, s.client_id, s.item_id, i.name AS item_name, s.status,
       s.current_period_end, s.ends_at, s.payment_method_id
FROM subscriptions s LEFT JOIN items i ON i.id = s.item_id
WHERE s.client_id = ? ORDER BY s.created_at DESC`;

export function useClientSubscriptions(clientId: string): SubscriptionRow[] {
    return useQuery<SubscriptionRow>(CLIENT_SUBSCRIPTIONS_SQL, [clientId]).data;
}

export type MembershipPhase = "renews" | "ends" | "ended" | "failed" | "paused";

/** Where a membership stands and the day that goes with it: renewing, ending, ended, behind or paused. */
export function membershipPhase(m: {
    status: string;
    current_period_end: string | null;
    ends_at: string | null;
}): { phase: MembershipPhase; at: string | null } {
    if (m.status === "canceled") return { phase: "ended", at: m.ends_at };
    if (m.status === "past_due") return { phase: "failed", at: null };
    if (m.status === "paused") return { phase: "paused", at: null };
    if (m.ends_at !== null) return { phase: "ends", at: m.ends_at };
    return { phase: "renews", at: m.current_period_end };
}

/** When a membership next charges, ends or ended, or that its last charge failed. */
export function subscriptionTiming(sub: SubscriptionRow, zone: string): string | null {
    const { phase, at } = membershipPhase(sub);
    if (phase === "failed") return strings.entitlements.pastDueNote;
    if (phase === "paused" || at === null) return null;
    const date = formatDate(parseTimestamp(at), zone);
    if (phase === "ended") return strings.clients.subscriptionEnded(date);
    return phase === "ends"
        ? strings.clients.subscriptionEnds(date)
        : strings.clients.nextCharge(date);
}

export function entitlementStatusLabel(status: string): string {
    return strings.entitlements.statusLabel[status] ?? status;
}

export function subscriptionStatusIntent(status: string): Intent {
    switch (status) {
        case "active":
            return "success";
        case "past_due":
            return "danger";
        case "paused":
            return "warning";
        default:
            return "neutral"; // canceled
    }
}

/** Live (still-billing) subscriptions can be canceled; a canceled one is terminal. */
function isCancelable(status: string): boolean {
    return status !== "canceled";
}

function cancelSubscription(api: ApiLike, id: string): Promise<{ id: string; status: string }> {
    return api.post<{ id: string; status: string }>(`/v1/subscriptions/${id}/cancel`, {});
}

// best effort: an intent left open is canceled by the hourly sweep a day later anyway
function cancelPurchase(api: ApiLike, paymentId: string): Promise<unknown> {
    return api.post(
        `/v1/payments/${paymentId}/cancel`,
        {},
        { idempotencyKey: newIdempotencyKey() },
    );
}

interface SubscriptionCancel {
    cancelable: boolean;
    cancel: () => void;
    busy: boolean;
    error: string | null;
}

/** Cancelling a membership from the wallet; a failure stops showing once the row syncs canceled. */
export function useSubscriptionCancel(
    api: ApiLike,
    sub: { id: string; status: string },
): SubscriptionCancel {
    const { busy, error, run } = useAsyncAction();
    const cancelable = isCancelable(sub.status);
    return {
        cancelable,
        cancel: () => {
            run(() => cancelSubscription(api, sub.id), {
                errorMessage: strings.clients.cancelSubscriptionError,
            });
        },
        busy,
        // a lost response can leave an error behind a cancel that went through
        error: cancelable ? error : null,
    };
}

interface GiftCardRedeemResult {
    id: string;
    code: string;
    initial_cents: number;
    balance_cents: number;
    status: string;
}

function redeemGiftCard(
    api: ApiLike,
    input: { code: string; amount_cents: number },
    idempotencyKey: string,
): Promise<GiftCardRedeemResult> {
    return api.post<GiftCardRedeemResult>("/v1/gift-cards/redeem", input, { idempotencyKey });
}

interface GiftCardRedeemForm {
    code: string;
    setCode: (v: string) => void;
    amount: string;
    setAmount: (v: string) => void;
    busy: boolean;
    error: string | null;
    // What the last redemption took and left, until the desk types the next one.
    done: string | null;
    submit: () => void;
}

export function useGiftCardRedeemForm(api: ApiLike): GiftCardRedeemForm {
    const [code, setCodeState] = useState("");
    const [amount, setAmountState] = useState("");
    const [done, setDone] = useState<string | null>(null);
    const { busy, error, setError, run } = useAsyncAction();
    // One key per redeem attempt, kept through retries so a timed-out redeem isn't drawn twice.
    const keyRef = useRef<Attempt | null>(null);
    const setCode = (v: string): void => {
        keyRef.current = null;
        setDone(null);
        setCodeState(v);
    };
    const setAmount = (v: string): void => {
        keyRef.current = null;
        setDone(null);
        setAmountState(v);
    };

    const submit = (): void => {
        setDone(null);
        if (code.trim() === "") {
            setError(strings.entitlements.giftCards.enterCode);
            return;
        }
        const cents = parseCents(amount, BUSINESS_CURRENCY) ?? NaN;
        if (!Number.isFinite(cents) || cents <= 0) {
            setError(strings.entitlements.giftCards.enterRedeemAmount);
            return;
        }
        const input = { code: code.trim().toUpperCase(), amount_cents: cents };
        const key = attemptKey(keyRef, input);
        run(
            async () => {
                const card = await redeemGiftCard(api, input, key);
                keyRef.current = null;
                setCodeState("");
                setAmountState("");
                setDone(
                    strings.entitlements.giftCards.redeemed(
                        formatMoney(cents, BUSINESS_CURRENCY),
                        card.code,
                        formatMoney(card.balance_cents, BUSINESS_CURRENCY),
                    ),
                );
            },
            {
                errorMessage: (e) => failureMessage(e, strings.entitlements.giftCards.redeemError),
            },
        );
    };

    return { code, setCode, amount, setAmount, busy, error, done, submit };
}

const w = strings.entitlements;

export type WalletKind = "package" | "membership" | "gift_card";

export const WALLET_HOLDERS_SQL = `
SELECT c.id, c.name FROM clients c
WHERE c.id IN (SELECT client_id FROM packages
               UNION SELECT client_id FROM subscriptions
               UNION SELECT purchaser_client_id FROM gift_cards
                     WHERE purchaser_client_id IS NOT NULL)
ORDER BY c.name COLLATE NOCASE`;

export const WALLET_CLIENT_SQL = `
SELECT c.id, c.name, c.phone FROM clients c WHERE c.id = ?`;

// Packages, plans and gift cards in one shape; each part takes its own owner filter.
const walletRows = (pkg: string, sub: string, gift: string): string => `
SELECT 'package' AS kind, p.id, p.client_id, i.name AS item_name, p.status, p.sessions_total,
       ${sessionsUsedSql("p.id")} AS sessions_used, p.expires_at, NULL AS code,
       NULL AS recipient, i.price_cents AS price_cents,
       ${ownedLiabilitySql("package", "deferred", "p.id")} AS balance_cents,
       NULL AS period_end, NULL AS method_brand, NULL AS method_last4, p.payment_id,
       pay.amount_cents AS paid_cents, p.created_at AS created_at, sj.name AS subject_name,
       (SELECT -SUM(de.amount_cents) FROM entries de JOIN accounts da ON da.id = de.account_id
        WHERE da.category = 'deferred' AND de.event = 'payment'
          AND de.subject_type = 'package' AND de.subject_id = p.id) AS deferred_paid_cents,
       ${lapsedSql("p")} AS lapsed, ${purchaseHeldSql("p")} AS held
FROM packages p LEFT JOIN items i ON i.id = p.item_id
LEFT JOIN payments pay ON pay.id = p.payment_id
LEFT JOIN subjects sj ON sj.id = p.subject_id
WHERE ${pkg}
UNION ALL
SELECT 'membership', s.id, s.client_id, i.name, s.status, NULL, NULL, s.ends_at, NULL, NULL,
       i.price_cents, NULL, s.current_period_end, pm.brand, pm.last4, NULL,
       (SELECT inv.total_cents FROM invoices inv JOIN lines l ON l.invoice_id = inv.id
        WHERE inv.client_id = s.client_id AND l.item_id = s.item_id AND inv.number IS NULL
          AND inv.status = 'sent' AND ${utcSql("inv.created_at")} >= ${utcSql("s.created_at")}
        ORDER BY inv.issued_at DESC LIMIT 1),
       s.created_at, NULL, NULL, 0, 0
FROM subscriptions s LEFT JOIN items i ON i.id = s.item_id
LEFT JOIN payment_methods pm ON pm.id = s.payment_method_id
WHERE ${sub}
UNION ALL
SELECT 'gift_card', g.id, g.purchaser_client_id, NULL, g.status, NULL, NULL, g.expires_at,
       g.code, g.recipient, g.initial_cents,
       ${ownedLiabilitySql("gift_card", "gift_card", "g.id")}, NULL, NULL, NULL,
       g.payment_id, pay.amount_cents, g.created_at, NULL, NULL, ${lapsedSql("g")},
       ${purchaseHeldSql("g")}
FROM gift_cards g LEFT JOIN payments pay ON pay.id = g.payment_id
WHERE ${gift}`;

export const WALLET_SQL = `${walletRows(
    "p.client_id = ?1",
    "s.client_id = ?1",
    "g.purchaser_client_id = ?1",
)}
ORDER BY created_at DESC`;

export const ENTITLEMENTS_SQL = `
SELECT w.*, c.name AS client_name FROM (${walletRows("1 = 1", "1 = 1", "1 = 1")}) w
LEFT JOIN clients c ON c.id = w.client_id
ORDER BY w.created_at DESC`;

interface WalletRow {
    kind: WalletKind;
    id: string;
    client_id: string | null;
    item_name: string | null;
    status: string;
    sessions_total: number | null;
    sessions_used: number | null;
    expires_at: string | null;
    code: string | null;
    recipient: string | null;
    price_cents: number | null;
    balance_cents: number | null;
    period_end: string | null;
    method_brand: string | null;
    method_last4: string | null;
    payment_id: string | null;
    paid_cents: number | null;
    created_at: string;
    subject_name: string | null;
    deferred_paid_cents: number | null;
    lapsed: number;
    held: number;
}

export const ENTITLEMENT_ICON: Record<WalletKind, IconName> = {
    package: "box",
    membership: "refresh",
    gift_card: "tag",
};

function walletStatus(r: WalletRow): string {
    if (r.kind === "gift_card" && r.status === "active" && (r.balance_cents ?? 0) <= 0)
        return "redeemed";
    if (r.status === "active" && r.lapsed === 1) return "expired";
    return r.status === "active" && r.held === 1 ? "disputed" : r.status;
}

function entitlementIntent(status: string): Intent {
    switch (status) {
        case "active":
            return "success";
        case "pending":
        case "paused":
            return "accent";
        case "past_due":
            return "danger";
        case "expired":
        case "disputed":
            return "warning";
        default:
            return "neutral";
    }
}

export interface EntitlementSummary {
    row: WalletRow;
    title: string;
    kindLabel: string;
    status: string;
    statusLabel: string;
    intent: Intent;
    balanceLabel: string;
    meter: { value: number; max: number; units: boolean; detail: string } | null;
    valueCents: number;
    note: string | null;
}

const day = (iso: string, zone: string): string => formatDate(readDate(iso, zone), zone);

// membership rows: expires_at is the end, paid_cents what its last renewal charged
const membershipDates = (r: WalletRow): Parameters<typeof membershipPhase>[0] => ({
    status: r.status,
    current_period_end: r.period_end,
    ends_at: r.expires_at,
});

// a card on hold for a dispute is still owed to the client until the dispute is lost
const owed = (x: EntitlementSummary): boolean => x.status === "active" || x.status === "disputed";

function summarizeEntitlement(r: WalletRow, zone: string): EntitlementSummary {
    const status = walletStatus(r);
    const base = {
        row: r,
        kindLabel: w.kindNoun[r.kind],
        status,
        statusLabel: w.statusLabel[status] ?? status,
        intent: entitlementIntent(status),
    };
    if (r.kind === "package") {
        const total = r.sessions_total ?? 0;
        const used = r.sessions_used ?? 0;
        const left = status === "expired" || status === "canceled" ? 0 : Math.max(0, total - used);
        return {
            ...base,
            title: r.item_name ?? w.kindNoun.package,
            balanceLabel: packageBalance(r.subject_name, w.sessionsLeft(left, total)),
            meter: {
                value: left,
                max: Math.max(total, 1),
                units: true,
                detail: w.sessionsUsedOf(used, total),
            },
            valueCents: r.balance_cents ?? 0,
            note:
                status === "expired" && r.expires_at !== null
                    ? w.expired(day(r.expires_at, zone))
                    : left === 1 && status === "active"
                      ? w.lastSession
                      : r.expires_at !== null
                        ? w.expires(day(r.expires_at, zone))
                        : null,
        };
    }
    if (r.kind === "membership") {
        const card =
            r.method_last4 !== null
                ? strings.payments.savedCardLabel(cardNoun(r.method_brand), r.method_last4)
                : null;
        const { phase, at } = membershipPhase(membershipDates(r));
        const when = at === null ? "" : formatMonthDay(readDate(at, zone), zone);
        return {
            ...base,
            title: r.item_name ?? w.kindNoun.membership,
            balanceLabel:
                phase === "failed"
                    ? w.retrying
                    : phase === "paused" || at === null
                      ? ""
                      : phase === "ended"
                        ? w.ended(when)
                        : phase === "ends"
                          ? w.ends(when)
                          : w.renews(when),
            meter: null,
            valueCents: r.paid_cents ?? r.price_cents ?? 0,
            note: status === "past_due" ? w.pastDueNote : card,
        };
    }
    const initial = r.price_cents ?? 0;
    const balance = r.balance_cents ?? 0;
    return {
        ...base,
        title: r.code ?? w.kindNoun.gift_card,
        balanceLabel: w.moneyLeft(formatMoney(balance, BUSINESS_CURRENCY)),
        meter: {
            value: initial > 0 ? Math.round((balance / initial) * 100) : 0,
            max: 100,
            units: false,
            detail: w.ofAmount(formatMoney(initial, BUSINESS_CURRENCY)),
        },
        valueCents: balance,
        note:
            status === "expired" && r.expires_at !== null
                ? w.expired(day(r.expires_at, zone))
                : r.recipient !== null
                  ? w.forRecipient(formatPhone(r.recipient))
                  : null,
    };
}

interface WalletClient {
    id: string;
    name: string;
    phone: string | null;
}

interface EntitlementWallet {
    load: Load;
    holders: { key: string; label: string }[];
    clientId: string;
    setClientId: (id: string) => void;
    client: WalletClient | null;
    contact: string;
    summaries: EntitlementSummary[];
    totals: { deferredCents: number; giftCents: number; monthlyCents: number };
}

const KIND_ORDER: WalletKind[] = ["membership", "package", "gift_card"];

/** One client's packages, plans and gift cards, with what the business still owes them. */
export function useEntitlementWallet(initialClientId: string | null = null): EntitlementWallet {
    const holdersQuery = useQuery<{ id: string; name: string }>(WALLET_HOLDERS_SQL);
    const [chosen, setClientId] = useState<string | null>(initialClientId);
    const clientId = chosen ?? holdersQuery.data[0]?.id ?? "";
    const rowsQuery = useQuery<WalletRow>(WALLET_SQL, [clientId]);
    const client = useQuery<WalletClient>(WALLET_CLIENT_SQL, [clientId]).data[0] ?? null;
    const load = useReplicaLoad([holdersQuery, rowsQuery], holdersQuery.data.length === 0);
    const zone = useBusinessZone();
    const summaries = useMemo(
        () =>
            rowsQuery.data
                .map((r) => summarizeEntitlement(r, zone))
                .sort(
                    (a, b) =>
                        KIND_ORDER.indexOf(a.row.kind) - KIND_ORDER.indexOf(b.row.kind) ||
                        Number(a.status !== "active") - Number(b.status !== "active"),
                ),
        [rowsQuery.data, zone],
    );
    const live = (x: EntitlementSummary): boolean =>
        x.status === "active" || x.status === "past_due";
    return {
        load,
        holders: holdersQuery.data.map((h) => ({ key: h.id, label: h.name })),
        clientId,
        setClientId,
        client,
        contact: client === null ? "" : formatPhone(client.phone),
        summaries,
        totals: {
            deferredCents: summaries
                .filter((x) => x.row.kind === "package")
                .reduce((sum, x) => sum + x.valueCents, 0),
            giftCents: summaries
                .filter((x) => x.row.kind === "gift_card" && owed(x))
                .reduce((sum, x) => sum + x.valueCents, 0),
            monthlyCents: summaries
                .filter((x) => x.row.kind === "membership" && live(x))
                .reduce((sum, x) => sum + x.valueCents, 0),
        },
    };
}

// a dispute's fee and funds Stripe hands back never move the balance; the sale leads even if booked later
export const ENTITLEMENT_HISTORY_SQL = `
SELECT e.journal_id,
       CASE WHEN e.ref LIKE 'dispute:%:lost' THEN 'dispute_lost'
            WHEN e.ref LIKE 'dispute:%:won' THEN 'dispute_won' ELSE e.event END AS event,
       MIN(e.occurred_at) AS at,
       SUM(CASE WHEN a.category IN ('deferred', 'gift_card') THEN e.amount_cents ELSE 0 END) AS cents
FROM entries e JOIN accounts a ON a.id = e.account_id
WHERE e.subject_type = ? AND e.subject_id = ? AND e.event <> 'fee'
  AND e.ref NOT LIKE 'dispute:%:reinstated%'
GROUP BY e.journal_id, e.ref, e.event ORDER BY e.event <> 'payment', at`;

interface HistoryRow {
    journal_id: string;
    event: string;
    at: string | null;
    cents: number;
}

export type EntitlementActionKey = "use" | "cancel" | "refund";

export interface EntitlementDetail {
    summary: EntitlementSummary;
    facts: { label: string; value: string }[];
    timeline: TimelineEntry[];
    ledgerNote: string;
    actions: EntitlementActionKey[];
    notYet: string | null;
    held: string | null;
    busy: boolean;
    error: string | null;
    run: (action: EntitlementActionKey) => void;
}

/** What the next session moves to revenue, as the server posts it: the last takes what's left. */
export function nextSessionCents(
    paidCents: number,
    balanceCents: number,
    total: number,
    used: number,
): number {
    if (used + 1 >= total) return balanceCents;
    return Math.min(balanceCents, Math.floor(paidCents / Math.max(1, total)));
}

/** One package, plan or gift card: facts, what happened to its money, and what staff can do next. */
export function useEntitlementDetail(
    api: ApiLike,
    summary: EntitlementSummary | null,
    openRefund: (paymentId: string) => void,
): EntitlementDetail | null {
    const r = summary?.row ?? null;
    const subjectType = r?.kind === "gift_card" ? "gift_card" : "package";
    const history = useQuery<HistoryRow>(ENTITLEMENT_HISTORY_SQL, [subjectType, r?.id ?? ""]).data;
    const { busy, error, run } = useAsyncAction();
    const keyRef = useRef<Attempt | null>(null);
    const zone = useBusinessZone();
    if (summary === null || r === null) return null;

    const facts: { label: string; value: string }[] = [];
    let ledgerNote: string = w.ledgerMembership;
    const actions: EntitlementActionKey[] = [];
    if (r.kind === "package") {
        const total = r.sessions_total ?? 1;
        const used = r.sessions_used ?? 0;
        const paid = r.deferred_paid_cents ?? 0;
        const share = Math.floor(paid / Math.max(1, total));
        const next = nextSessionCents(paid, r.balance_cents ?? 0, total, used);
        if (r.paid_cents !== null)
            facts.push({ label: w.factPaid, value: formatMoney(r.paid_cents, BUSINESS_CURRENCY) });
        facts.push({
            label: w.factDeferred,
            value: formatMoney(r.balance_cents, BUSINESS_CURRENCY),
        });
        if (summary.status === "active" && used < total)
            facts.push({ label: w.factNextSession, value: formatMoney(next, BUSINESS_CURRENCY) });
        if (r.expires_at !== null)
            facts.push({ label: w.factExpires, value: day(r.expires_at, zone) });
        ledgerNote = w.ledgerPackage(formatMoney(share, BUSINESS_CURRENCY));
        if (summary.status === "active" && used < total) actions.push("use");
        if (summary.status === "active" && used === 0 && r.payment_id !== null)
            actions.push("refund");
    } else if (r.kind === "membership") {
        if (summary.note !== null && summary.status !== "past_due")
            facts.push({ label: w.factPaid, value: summary.note });
        const { phase, at } = membershipPhase(membershipDates(r));
        if (at !== null && phase === "renews")
            facts.push({
                label: w.factNextCharge,
                value: formatParts([
                    day(at, zone),
                    r.paid_cents === null ? null : formatMoney(r.paid_cents, BUSINESS_CURRENCY),
                ]),
            });
        if (at !== null && (phase === "ends" || phase === "ended"))
            facts.push({
                label: phase === "ends" ? w.factEnds : w.factEnded,
                value: day(at, zone),
            });
        if (summary.status !== "canceled") actions.push("cancel");
    } else {
        facts.push({ label: w.factCode, value: r.code ?? "" });
        if (r.recipient !== null)
            facts.push({ label: w.factRecipient, value: formatPhone(r.recipient) });
        facts.push({
            label: w.factBalance,
            value: `${formatMoney(r.balance_cents, BUSINESS_CURRENCY)} ${w.ofAmount(formatMoney(r.price_cents, BUSINESS_CURRENCY))}`,
        });
        if (r.expires_at !== null)
            facts.push({ label: w.factExpires, value: day(r.expires_at, zone) });
        ledgerNote = w.ledgerGift;
        if (
            summary.status === "active" &&
            r.balance_cents === r.price_cents &&
            r.payment_id !== null
        )
            actions.push("refund");
    }
    facts.push({ label: w.factBought, value: day(r.created_at, zone) });

    return {
        summary,
        facts,
        ledgerNote,
        actions,
        notYet: r.kind === "membership" ? w.notYet : null,
        held: summary.status === "disputed" ? w.heldNote : null,
        timeline: history.map((h) => ({
            key: h.journal_id,
            label:
                h.cents !== 0
                    ? formatParts([
                          w.event[h.event] ?? h.event,
                          formatMoney(Math.abs(h.cents), BUSINESS_CURRENCY),
                      ])
                    : (w.event[h.event] ?? h.event),
            at: h.at === null ? "" : day(h.at, zone),
            intent: (h.event === "payment"
                ? "accent"
                : h.event === "consumption" || h.event === "redemption" || h.event === "dispute_won"
                  ? "success"
                  : h.event === "dispute" || h.event === "dispute_lost"
                    ? "danger"
                    : "neutral") satisfies Intent,
        })),
        busy,
        error,
        run: (action) => {
            if (action === "refund") {
                if (r.payment_id !== null) openRefund(r.payment_id);
                return;
            }
            const key = attemptKey(keyRef, [r.id, action]);
            const call =
                action === "use"
                    ? () => consumeSession(api, r.id, key)
                    : () => cancelSubscription(api, r.id);
            const go = (): void => {
                run(
                    async () => {
                        await call();
                        keyRef.current = null;
                    },
                    { errorMessage: (e) => failureMessage(e, w.actionError) },
                );
            };
            if (action !== "use") {
                go();
                return;
            }
            afterReview({ title: w.review.useTitle, confirmLabel: w.action.use }, go);
        },
    };
}

const CASH = "cash";
const SHARED = "shared";

const GIFT_PRESETS = ["25", "50", "75", "100"];

/** The amounts a gift card item suggests, or the defaults when it suggests none. */
export function giftPresets(item: Parameters<typeof giftAmounts>[0] | null): string[] {
    const suggested = item === null ? [] : giftAmounts(item);
    return suggested.length > 0 ? suggested.map((c) => String(c / 100)) : [...GIFT_PRESETS];
}

const GIFT_DEFAULT = "50";

/** The amount a new gift card sale starts at: $50 when it is offered, else the first suggestion. */
export function giftDefault(presets: readonly string[]): string {
    return presets.includes(GIFT_DEFAULT) ? GIFT_DEFAULT : (presets[0] ?? GIFT_DEFAULT);
}
const SALE_KINDS: WalletKind[] = ["package", "membership", "gift_card"];

export interface EntitlementSaleForm {
    kind: WalletKind;
    setKind: (k: WalletKind) => void;
    kinds: { key: WalletKind; label: string }[];
    items: { key: string; label: string; hint: string }[];
    noItems: string | null;
    itemId: string;
    setItemId: (id: string) => void;
    amount: string;
    setAmount: (v: string) => void;
    presets: { key: string; label: string }[];
    recipient: string;
    setRecipient: (v: string) => void;
    clientId: string;
    setClientId: (id: string) => void;
    clientOptions: SelectOption<string>[];
    // who a package is for: one of the client's subjects or shared; null when there's no choice
    subject: {
        label: string;
        hint: string;
        options: { key: string; label: string }[];
        value: string;
        pick: (key: string) => void;
    } | null;
    methods: CheckoutMethod[];
    checkout: Checkout;
    needsCard: boolean;
    lines: DocTotalLine[];
    totalCents: number;
    submitLabel: string;
    busyLabel: string;
    submit: () => void;
    sold: string | null;
    reset: () => void;
}

/** One sell form for packages, memberships and gift cards: cash, a saved card or a new card. */
export function useEntitlementSaleForm(
    api: ApiLike,
    opts: {
        kind?: WalletKind | undefined;
        clientId?: string | null | undefined;
        onDone?: (() => void) | undefined;
    } = {},
): EntitlementSaleForm {
    const photos = usePeoplePhotos();
    const catalog = useCatalogItems();
    const clients = useClients();
    const tax = useTaxSetup();
    const [kind, setKindState] = useState<WalletKind>(opts.kind ?? "package");
    const [itemId, setItemId] = useState("");
    const [typedAmount, setAmount] = useState<string | null>(null);
    const [recipient, setRecipient] = useState("");
    const [clientId, setClientId] = useState(opts.clientId ?? "");
    const [subjectId, setSubjectId] = useState(SHARED);
    const subjectKind = useSubjectKind();
    const subjects = useQuery<SubjectDbRow>(CLIENT_SUBJECTS_SQL, [clientId]).data;
    const forSubject = subjects.some((x) => x.id === subjectId) ? subjectId : SHARED;
    const [sold, setSold] = useState<string | null>(null);
    const cards = useSavedCards(clientId);
    const pool =
        kind === "package"
            ? packageOfferings(catalog)
            : kind === "membership"
              ? subscriptionPlans(catalog)
              : giftItems(catalog);
    const item = pool.find((i) => i.id === itemId) ?? pool[0] ?? null;
    const saved = checkoutMethods(cards);
    const methods: CheckoutMethod[] =
        kind === "membership" ? saved : [{ id: CASH, label: w.cash }, ...saved];
    const presets = giftPresets(kind === "gift_card" ? item : null);
    const amount = typedAmount ?? giftDefault(presets);
    const giftCents = parseCents(amount, BUSINESS_CURRENCY) ?? 0;
    const client = clients.find((c) => c.id === clientId) ?? null;
    const what =
        kind === "gift_card"
            ? w.giftCardAmount(formatMoney(giftCents, BUSINESS_CURRENCY))
            : (item?.name ?? "");
    const checkout = useCheckout(
        () => {
            setSold(w.doneBody(what, client?.name ?? ""));
            opts.onDone?.();
        },
        {
            allowNewCard: kind !== "membership",
            defaultMethod: methods[0]?.id ?? NEW_CARD,
            onAbandon: (paymentId) => {
                cancelPurchase(api, paymentId).catch(() => undefined);
            },
        },
    );

    const subtotal = kind === "gift_card" ? giftCents : (item?.price_cents ?? 0);
    const priced = priceDoc(
        kind === "gift_card"
            ? []
            : [{ amountCents: subtotal, taxClass: asTaxClass(item?.tax_class), included: true }],
        docRates(tax.rates, tax.registered),
    );
    const total = subtotal + priced.taxCents;
    const lines: DocTotalLine[] =
        kind === "gift_card"
            ? [
                  {
                      key: "subtotal",
                      label: w.kindNoun.gift_card,
                      cents: subtotal,
                      kind: "subtotal",
                  },
                  { key: "tax", label: w.noTax, cents: 0, kind: "tax" },
                  { key: "total", label: w.total, cents: total, kind: "total" },
              ]
            : [
                  { key: "subtotal", label: w.subtotal, cents: subtotal, kind: "subtotal" },
                  ...priced.taxes.map((t) => ({
                      key: t.code,
                      label: t.label,
                      cents: t.cents,
                      kind: "tax" as const,
                  })),
                  {
                      key: "total",
                      label: kind === "membership" ? w.perPeriodTotal : w.total,
                      cents: total,
                      kind: "total",
                  },
              ];

    const submit = (): void => {
        if (clientId === "") {
            checkout.setError(w.errClient);
            return;
        }
        if (kind === "gift_card" && (giftCents < GIFT_MIN_CENTS || giftCents > GIFT_MAX_CENTS)) {
            checkout.setError(
                w.errAmount(
                    formatMoneyShort(GIFT_MIN_CENTS, BUSINESS_CURRENCY),
                    formatMoneyShort(GIFT_MAX_CENTS, BUSINESS_CURRENCY),
                ),
            );
            return;
        }
        if (kind === "gift_card" && recipient.trim() !== "" && normalizePhone(recipient) === null) {
            checkout.setError(w.errRecipient);
            return;
        }
        if (kind !== "gift_card" && item === null) {
            checkout.setError(w.errItem);
            return;
        }
        if (kind === "membership" && saved.length === 0) {
            checkout.setError(w.membershipNeedsCard);
            return;
        }
        checkout.pay(
            ({ paymentMethodId, idempotencyKey }) => {
                const cash = paymentMethodId === CASH;
                const card = cash ? undefined : paymentMethodId;
                const opt = { idempotencyKey };
                if (kind === "gift_card")
                    return api.post<object>(
                        "/v1/gift-cards",
                        {
                            purchaser_client_id: clientId,
                            item_id: item?.id ?? null,
                            amount_cents: giftCents,
                            recipient: normalizePhone(recipient),
                            payment_method_id: card,
                            cash,
                        },
                        opt,
                    );
                const itemRef = item?.id ?? "";
                if (kind === "package")
                    return api.post<object>(
                        "/v1/packages",
                        {
                            client_id: clientId,
                            item_id: itemRef,
                            subject_id: forSubject === SHARED ? null : forSubject,
                            payment_method_id: card,
                            cash,
                        },
                        opt,
                    );
                return api.post<object>(
                    "/v1/subscriptions",
                    { client_id: clientId, item_id: itemRef, payment_method_id: card ?? "" },
                    opt,
                );
            },
            w.sellError,
            { kind, clientId, giftCents, recipient, itemId: item?.id ?? null, forSubject },
        );
    };

    return {
        kind,
        setKind: (k) => {
            setKindState(k);
            setItemId("");
            setAmount(null);
            checkout.setMethod(k === "membership" ? (saved[0]?.id ?? NEW_CARD) : CASH);
            checkout.setError(null);
        },
        kinds: SALE_KINDS.map((k) => ({ key: k, label: w.kindNoun[k] })),
        items: pool.map((i) => ({
            key: i.id,
            label: i.name,
            hint:
                i.kind === "gift"
                    ? giftRangeLabel()
                    : formatMoney(i.price_cents, BUSINESS_CURRENCY),
        })),
        noItems: kind !== "gift_card" && pool.length === 0 ? w.noItems(kind) : null,
        itemId: item?.id ?? "",
        setItemId: (id) => {
            setItemId(id);
            setAmount(null);
        },
        amount,
        setAmount,
        presets: presets.map((p) => ({
            key: p,
            label: formatMoneyShort(Math.round(Number(p) * 100), BUSINESS_CURRENCY),
        })),
        recipient,
        setRecipient,
        clientId,
        setClientId,
        clientOptions: clients.map((c) => clientOption(c, photos.client(c.id))),
        subject:
            kind !== "package" || subjectKind === null || subjects.length === 0
                ? null
                : {
                      label: strings.subjects.one(kindWord(subjectKind)),
                      hint: w.subjectHint(kindWord(subjectKind)),
                      options: [
                          ...subjects.map((x) => ({ key: x.id, label: x.name })),
                          { key: SHARED, label: w.subjectShared(kindWord(subjectKind)) },
                      ],
                      value: forSubject,
                      pick: setSubjectId,
                  },
        methods,
        checkout,
        needsCard: kind === "membership" && clientId !== "" && saved.length === 0,
        lines,
        totalCents: total,
        submitLabel:
            checkout.method === CASH
                ? w.record(formatMoney(total, BUSINESS_CURRENCY))
                : w.charge(formatMoney(total, BUSINESS_CURRENCY)),
        busyLabel: w.busy,
        submit,
        sold,
        reset: () => {
            setSold(null);
            setAmount(null);
            checkout.cancel();
        },
    };
}

export type EntitlementSegment = "all" | WalletKind;
const SEGMENTS: EntitlementSegment[] = ["all", "gift_card", "package", "membership"];

export interface EntitlementDeskRow extends EntitlementSummary {
    clientName: string;
}

interface EntitlementDesk {
    load: Load;
    segment: EntitlementSegment;
    setSegment: (key: EntitlementSegment) => void;
    segments: { key: EntitlementSegment; label: string }[];
    q: string;
    setQ: (q: string) => void;
    rows: EntitlementDeskRow[];
    summary: string | undefined;
    emptyMessage: string;
}

/** Every client's packages, plans and gift cards in one list, with what the business still owes. */
export function useEntitlementDesk(): EntitlementDesk {
    const query = useQuery<WalletRow & { client_name: string | null }>(ENTITLEMENTS_SQL);
    const load = useReplicaLoad([query], query.data.length === 0);
    const zone = useBusinessZone();
    const [segment, setSegment] = useState<EntitlementSegment>("all");
    const [q, setQ] = useState("");
    const all = useMemo(
        () =>
            query.data.map((r) => ({
                ...summarizeEntitlement(r, zone),
                clientName: r.client_name ?? "",
            })),
        [query.data, zone],
    );
    const needle = q.trim().toLowerCase();
    const live = (x: EntitlementSummary): boolean =>
        x.status === "active" || x.status === "past_due";
    const money = (xs: EntitlementSummary[]): string =>
        formatMoney(
            xs.reduce((sum, x) => sum + x.valueCents, 0),
            BUSINESS_CURRENCY,
        );
    return {
        load,
        segment,
        setSegment,
        segments: SEGMENTS.map((key) => {
            const n = key === "all" ? all.length : all.filter((x) => x.row.kind === key).length;
            const label = w.segments[key];
            return { key, label: key !== "all" && n > 0 ? w.segmentCount(label, n) : label };
        }),
        q,
        setQ,
        rows: all.filter(
            (x) =>
                (segment === "all" || x.row.kind === segment) &&
                (needle === "" ||
                    [x.title, x.clientName, x.row.recipient ?? ""].some((v) =>
                        v.toLowerCase().includes(needle),
                    )),
        ),
        summary:
            load.state === "ready"
                ? w.deskSummary(
                      money(all.filter((x) => x.row.kind === "gift_card" && owed(x))),
                      money(all.filter((x) => x.row.kind === "package")),
                      money(all.filter((x) => x.row.kind === "membership" && live(x))),
                  )
                : undefined,
        emptyMessage: needle !== "" ? w.noMatch : w.emptySegment,
    };
}
