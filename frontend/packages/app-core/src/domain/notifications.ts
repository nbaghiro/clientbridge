import { useBusinessQuery as useQuery } from "../hooks";

import { useMemo, useState } from "react";

import type { ApiLike } from "../api";
import {
    addDays,
    parseTimestamp,
    relativeDayTime,
    stampLabel,
    startOfDay,
    utcSql,
    useBusinessZone,
} from "../datetime";
import { formatMoney, BUSINESS_CURRENCY } from "../format";
import { type Load, useNow } from "../hooks";
import type { IconName } from "../icons";
import { strings } from "../strings";
import type { Intent } from "../ui";
import type { Viewer } from "./auth";
import { awaitingDepositSql, requestAtSql } from "./bookings";
import { invoiceStatusSql } from "./ledger";
import type { ShellTarget } from "./navigation";
import { canManagePayments } from "./payments";
import { useDeviceList, useDevicePref, useReplicaLoad } from "./sync";

export type DevicePlatform = "ios" | "android" | "web";

export function registerDevice(
    api: ApiLike,
    token: string,
    platform: DevicePlatform,
): Promise<unknown> {
    return api.post("/v1/devices/register", { token, platform });
}

export function unregisterDevice(api: ApiLike, token: string): Promise<unknown> {
    return api.post("/v1/devices/unregister", { token });
}

/** Where a tapped push leads: a client's message to its thread, a dispute to its case. */
export function pushLink(data: unknown): { target: ShellTarget; refId: string | null } | null {
    if (typeof data !== "object" || data === null) return null;
    const fields = data as Record<string, unknown>;
    const id = (key: string): string | null => {
        const value = fields[key];
        return typeof value === "string" && value !== "" ? value : null;
    };
    switch (fields.type) {
        case "message": {
            const thread = id("thread_id");
            return thread === null ? null : { target: "inbox", refId: thread };
        }
        case "dispute":
            return { target: "disputes", refId: id("payment_id") };
        default:
            return null;
    }
}

type NotificationKind =
    | "payment"
    | "deposit"
    | "refund"
    | "refund_failed"
    | "refund_disputed"
    | "order_new"
    | "booking_new"
    | "booking_request"
    | "booking_canceled"
    | "booking_moved"
    | "message"
    | "invoice_overdue";

interface FeedRow {
    id: string;
    kind: NotificationKind;
    at: string;
    client_id: string | null;
    client_name: string | null;
    amount_cents: number | null;
    item_name: string | null;
    number: number | null;
    body: string | null;
    ref_id: string;
    starts_at: string | null;
}

const since = (column: string): string => `${utcSql(column)} >= datetime(?)`;

// Derived from synced rows, so each member only sees what their sync bucket holds. Eight `since` params.
export const NOTIFICATION_FEED_SQL = `
SELECT 'pay-' || p.id AS id,
       CASE p.kind WHEN 'refund' THEN 'refund' WHEN 'deposit' THEN 'deposit' ELSE 'payment' END AS kind,
       COALESCE(p.paid_at, p.created_at) AS at, p.client_id, c.name AS client_name,
       p.amount_cents, NULL AS item_name, NULL AS number, NULL AS body,
       p.id AS ref_id, NULL AS starts_at
FROM payments p LEFT JOIN clients c ON c.id = p.client_id LEFT JOIN orders o ON o.id = p.order_id
WHERE p.status = 'succeeded' AND ${since("COALESCE(p.paid_at, p.created_at)")}
  AND (p.kind <> 'payment' OR COALESCE(o.source, '') <> 'online')
UNION ALL
SELECT 'rff-' || p.id,
       CASE WHEN pp.dispute_status IN ('needs_response', 'under_review', 'lost')
            THEN 'refund_disputed' ELSE 'refund_failed' END,
       p.updated_at, p.client_id, c.name, p.amount_cents, NULL, NULL, NULL, p.parent_payment_id, NULL
FROM payments p LEFT JOIN clients c ON c.id = p.client_id
LEFT JOIN payments pp ON pp.id = p.parent_payment_id
WHERE p.kind = 'refund' AND p.status IN ('failed', 'canceled') AND ${since("p.updated_at")}
UNION ALL
SELECT 'ord-' || o.id, 'order_new', o.paid_at, o.client_id, c.name, NULL, NULL, o.number,
       NULL, o.id, NULL
FROM orders o LEFT JOIN clients c ON c.id = o.client_id
WHERE o.source = 'online' AND o.pickup_status IS NOT NULL AND o.paid_at IS NOT NULL
  AND ${since("o.paid_at")}
UNION ALL
SELECT 'bk-' || b.id,
       CASE WHEN b.status = 'pending' OR (b.status = 'canceled' AND b.confirmed_at IS NULL)
            THEN 'booking_request' ELSE 'booking_new' END,
       ${requestAtSql}, b.client_id, c.name, NULL, i.name, NULL, NULL, b.id, s.starts_at
FROM bookings b JOIN slots s ON s.id = b.slot_id JOIN items i ON i.id = s.item_id
LEFT JOIN clients c ON c.id = b.client_id
WHERE b.source = 'online' AND b.deleted_at IS NULL AND ${since(requestAtSql)}
  AND NOT ${awaitingDepositSql}
UNION ALL
SELECT 'bkc-' || b.id, 'booking_canceled', b.canceled_at, b.client_id, c.name, NULL, i.name, NULL,
       NULL, b.id, s.starts_at
FROM bookings b JOIN slots s ON s.id = b.slot_id JOIN items i ON i.id = s.item_id
LEFT JOIN clients c ON c.id = b.client_id
WHERE b.status = 'canceled' AND b.canceled_at IS NOT NULL AND ${since("b.canceled_at")}
UNION ALL
SELECT 'bkm-' || b.id || '-' || b.rescheduled_at, 'booking_moved', b.rescheduled_at, b.client_id,
       c.name, NULL, i.name, NULL, NULL, b.id, s.starts_at
FROM bookings b JOIN slots s ON s.id = b.slot_id JOIN items i ON i.id = s.item_id
LEFT JOIN clients c ON c.id = b.client_id
WHERE b.rescheduled_at IS NOT NULL AND b.deleted_at IS NULL AND ${since("b.rescheduled_at")}
UNION ALL
SELECT 'msg-' || m.id, 'message', m.created_at, t.client_id, c.name, NULL, NULL, NULL, m.body,
       m.thread_id, NULL
FROM messages m JOIN threads t ON t.id = m.thread_id LEFT JOIN clients c ON c.id = t.client_id
WHERE m.direction = 'in' AND ${since("m.created_at")}
UNION ALL
SELECT 'inv-' || i.id, 'invoice_overdue', i.overdue_notified_at, i.client_id, c.name, NULL, NULL,
       i.number, NULL, i.id, NULL
FROM invoices i LEFT JOIN clients c ON c.id = i.client_id
WHERE i.overdue_notified_at IS NOT NULL AND ${invoiceStatusSql("i")} = 'overdue'
  AND ${since("i.overdue_notified_at")}`;

export const MY_CLIENTS_SQL =
    "SELECT DISTINCT client_id FROM bookings WHERE staff_id = ? AND deleted_at IS NULL";

type NotificationCategory = "bookings" | "payments" | "messages";

const META: Record<
    NotificationKind,
    {
        category: NotificationCategory;
        icon: IconName;
        intent: Intent;
        link: ShellTarget;
        // the link opens this row's own record
        withId?: true;
    }
> = {
    payment: { category: "payments", icon: "dollar", intent: "success", link: "payments" },
    deposit: { category: "payments", icon: "dollar", intent: "success", link: "schedule" },
    refund: { category: "payments", icon: "refresh", intent: "neutral", link: "payments" },
    refund_failed: {
        category: "payments",
        icon: "alert",
        intent: "danger",
        link: "refunds",
        withId: true,
    },
    refund_disputed: {
        category: "payments",
        icon: "shield",
        intent: "danger",
        link: "disputes",
        withId: true,
    },
    order_new: { category: "payments", icon: "bag", intent: "accent", link: "orders" },
    booking_new: {
        category: "bookings",
        icon: "calendar",
        intent: "accent",
        link: "booking",
        withId: true,
    },
    booking_request: {
        category: "bookings",
        icon: "calendar",
        intent: "warning",
        link: "booking",
        withId: true,
    },
    booking_canceled: {
        category: "bookings",
        icon: "calendar",
        intent: "neutral",
        link: "schedule",
    },
    booking_moved: {
        category: "bookings",
        icon: "calendar",
        intent: "accent",
        link: "booking",
        withId: true,
    },
    message: { category: "messages", icon: "inbox", intent: "accent", link: "inbox" },
    invoice_overdue: {
        category: "payments",
        icon: "receipt",
        intent: "danger",
        link: "invoice",
        withId: true,
    },
};

interface NotificationItem {
    id: string;
    kind: NotificationKind;
    category: NotificationCategory;
    icon: IconName;
    intent: Intent;
    title: string;
    body: string;
    when: string;
    at: Date;
    read: boolean;
    link: ShellTarget;
    refId: string;
    linkId: string | null;
}

interface NotificationGroup {
    key: "today" | "yesterday" | "earlier";
    label: string;
    items: NotificationItem[];
}

function describeRow(row: FeedRow, zone: string): { title: string; body: string } {
    const n = strings.notifications.kinds;
    const client = row.client_name ?? strings.notifications.someone;
    const amount = formatMoney(row.amount_cents, BUSINESS_CURRENCY);
    const when = row.starts_at === null ? "" : relativeDayTime(parseTimestamp(row.starts_at), zone);
    switch (row.kind) {
        case "payment":
            return { title: n.payment, body: n.paymentBody(client, amount) };
        case "deposit":
            return { title: n.deposit, body: n.depositBody(client, amount) };
        case "refund":
            return { title: n.refund, body: n.refundBody(client, amount) };
        case "refund_failed":
            return { title: n.refundFailed, body: n.refundFailedBody(client, amount) };
        case "refund_disputed":
            return { title: n.refundDisputed, body: n.refundDisputedBody(client, amount) };
        case "order_new":
            return { title: n.orderNew, body: n.orderNewBody(client, row.number ?? 0) };
        case "booking_new":
            return { title: n.bookingNew, body: n.bookingBody(client, row.item_name ?? "", when) };
        case "booking_request":
            return {
                title: n.bookingRequest,
                body: n.bookingBody(client, row.item_name ?? "", when),
            };
        case "booking_canceled":
            return {
                title: n.bookingCanceled,
                body: n.bookingBody(client, row.item_name ?? "", when),
            };
        case "booking_moved":
            return {
                title: n.bookingMoved,
                body: n.bookingBody(client, row.item_name ?? "", when),
            };
        case "message":
            return { title: n.message(client), body: row.body ?? "" };
        default:
            return { title: n.overdue(row.number ?? 0), body: n.overdueBody(client) };
    }
}

function notificationItems(
    rows: FeedRow[],
    read: ReadonlySet<string>,
    seenAt: Date | null,
    now: Date,
    zone: string,
): NotificationItem[] {
    return rows
        .map((row) => {
            const at = parseTimestamp(row.at);
            const { withId, ...meta } = META[row.kind];
            return {
                id: row.id,
                kind: row.kind,
                ...meta,
                linkId: withId ? row.ref_id : null,
                ...describeRow(row, zone),
                when: stampLabel(at, zone, now),
                at,
                read: read.has(row.id) || (seenAt !== null && at <= seenAt),
                refId: row.ref_id,
            };
        })
        .filter((n) => n.at <= now)
        .sort((a, b) => b.at.getTime() - a.at.getTime());
}

export interface NotificationsView {
    load: Load;
    groups: NotificationGroup[];
    unread: number;
    filter: "all" | "unread";
    setFilter: (f: "all" | "unread") => void;
    markRead: (id: string) => void;
    markAllRead: () => void;
}

const FEED_DAYS = 7;

/** The bell: what happened in the last week, from this member's synced rows, read state per device. */
export function useNotifications(viewer: Viewer | null): NotificationsView {
    const clock = useNow();
    const zone = useBusinessZone();
    const from = addDays(startOfDay(clock, zone), -FEED_DAYS, zone).toISOString();
    const feed = useQuery<FeedRow>(NOTIFICATION_FEED_SQL, Array<string>(8).fill(from));
    const manager = canManagePayments(viewer?.role ?? null);
    const mine = useQuery<{ client_id: string }>(MY_CLIENTS_SQL, [viewer?.staffId ?? ""]).data;
    const [readIds, setReadIds] = useDeviceList("notifications.read", 200);
    const [seenRaw, setSeen] = useDevicePref("notifications.seenAt");
    const [filter, setFilter] = useState<"all" | "unread">("all");
    // the shell stays mounted all day, so what is new is measured against the latest sync
    const now = useMemo(() => new Date(), [feed.data, clock]);
    const items = useMemo(() => {
        const clients = new Set(mine.map((r) => r.client_id));
        const rows = manager
            ? feed.data
            : feed.data.filter((r) => r.kind !== "message" || clients.has(r.client_id ?? ""));
        // Before the first "mark all read" on this device, only the last day counts as new.
        const seen = seenRaw === null ? addDays(now, -1, zone) : new Date(seenRaw);
        return notificationItems(rows, new Set(readIds), seen, now, zone);
    }, [feed.data, mine, manager, readIds, seenRaw, now, zone]);
    const shown = filter === "all" ? items : items.filter((n) => !n.read);
    const today = startOfDay(now, zone).getTime();
    const yesterday = addDays(now, -1, zone).getTime();
    const bucket = (n: NotificationItem): NotificationGroup["key"] =>
        n.at.getTime() >= today ? "today" : n.at.getTime() >= yesterday ? "yesterday" : "earlier";
    const groups = (["today", "yesterday", "earlier"] as const)
        .map((key) => ({
            key,
            label: strings.notifications.groups[key],
            items: shown.filter((n) => bucket(n) === key),
        }))
        .filter((g) => g.items.length > 0);
    const load = useReplicaLoad([feed], items.length === 0);
    return {
        load,
        groups,
        unread: items.filter((n) => !n.read).length,
        filter,
        setFilter,
        markRead: (id) => {
            if (!readIds.includes(id)) setReadIds([id, ...readIds]);
        },
        markAllRead: () => {
            setSeen(new Date().toISOString());
            setReadIds([]);
        },
    };
}
