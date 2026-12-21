import { AppSchema, businessQuery } from "@clientbridge/sync";
import initSqlJs, { type Database, type SqlValue } from "sql.js";
import { beforeEach, describe, expect, it } from "vitest";

import {
    clientOwedSql,
    clientValueSql,
    collectedSql,
    ownedLiabilitySql,
    subjectNetSql,
} from "./domain/ledger";
import * as core from "./index";

type Row = Record<string, SqlValue>;

const BIZ = "bz_1";
const TS = "2026-06-26T09:00:00Z";
const NOW_ISO = "2026-06-27T12:00:00Z";

let db: Database;

function insert(table: string, rows: Row[]): void {
    for (const row of rows) {
        const cols = Object.keys(row);
        db.run(
            `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
            cols.map((c) => row[c] ?? null),
        );
    }
}

function scoped(table: string, rows: Row[]): void {
    insert(
        table,
        rows.map((r) => ({ business_id: BIZ, created_at: TS, ...r })),
    );
}

function all(sql: string, params: SqlValue[] = []): Row[] {
    const stmt = db.prepare(businessQuery(sql));
    stmt.bind(params);
    const out: Row[] = [];
    while (stmt.step()) out.push(stmt.getAsObject());
    stmt.free();
    return out;
}

function value(expr: string): SqlValue {
    return all(`SELECT ${expr} AS v`)[0]?.v ?? null;
}

function pick(rows: Row[], ...keys: string[]): Row[] {
    return rows.map((r) => Object.fromEntries(keys.map((k) => [k, r[k] ?? null])));
}

let leg = 0;

/** One ledger journal: each leg is [account id, amount], booked against an optional subject. */
function journal(
    id: string,
    event: string,
    ref: string,
    legs: [string, number][],
    extra: Row = {},
): void {
    for (const [account, amount] of legs) {
        const owner = all("SELECT owner_type, owner_id FROM accounts WHERE id = ?", [account])[0];
        leg += 1;
        insert("entries", [
            {
                id: `en_${String(leg)}`,
                business_id: BIZ,
                journal_id: id,
                account_id: account,
                owner_type: owner?.owner_type ?? null,
                owner_id: owner?.owner_id ?? null,
                amount_cents: amount,
                currency: "CAD",
                event,
                ref,
                leg,
                meta: "{}",
                occurred_at: TS,
                created_at: TS,
                ...extra,
            },
        ]);
    }
}

function seed(): void {
    insert("business_selection", [{ id: "current", business_id: BIZ }]);
    insert("businesses", [
        {
            id: BIZ,
            name: "Birch Studio",
            timezone: "America/Vancouver",
            billing_email: "billing@birch.test",
            gst_hst_number: "123456789RT0001",
            qst_number: null,
            brand: "{}",
            stripe_account_id: "acct_1",
            tax_registered: 1,
            subject: "pet",
        },
    ]);
    scoped("staff", [
        {
            id: "st_owner",
            user_id: "us_owner",
            role: "owner",
            status: "active",
            title: "Owner",
            payee: 1,
            rate_type: "percent",
            rate_bps: 4000,
            retail_rate_bps: 1000,
        },
        {
            id: "st_amy",
            user_id: "us_amy",
            role: "staff",
            status: "active",
            title: "Groomer",
            payee: 1,
            rate_type: "hourly",
            rate_cents: 2250,
        },
        { id: "st_new", role: "staff", status: "invited", invite_email: "new@birch.test" },
    ]);
    scoped("clients", [
        { id: "cl_ann", name: "Ann", phone: "+16045550001", status: "active" },
        { id: "cl_ben", name: "ben", status: "active" },
    ]);
    scoped("items", [
        {
            id: "it_cut",
            kind: "service",
            name: "Cut",
            price_cents: 10000,
            active: 1,
            color: "#123",
        },
        {
            id: "it_soap",
            kind: "product",
            name: "Soap",
            price_cents: 2400,
            active: 1,
            track_stock: 1,
            stock_on_hand: 3,
        },
        { id: "it_pkg", kind: "package", name: "Five Cuts", price_cents: 45000, active: 1 },
        { id: "it_plan", kind: "subscription", name: "Plan", price_cents: 5000, active: 1 },
        { id: "it_old", kind: "service", name: "Archived", price_cents: 100, active: 0 },
    ]);
    scoped("files", [
        {
            id: "fl_old",
            parent_type: "item",
            parent_id: "it_cut",
            purpose: "image",
            uploaded_at: TS,
        },
        {
            id: "fl_new",
            parent_type: "item",
            parent_id: "it_cut",
            purpose: "image",
            created_at: "2026-06-27T00:00:00Z",
            uploaded_at: "2026-06-27T00:00:00Z",
        },
        {
            id: "fl_pending",
            parent_type: "item",
            parent_id: "it_cut",
            purpose: "image",
            created_at: "2026-06-28T00:00:00Z",
        },
    ]);
    scoped("slots", [
        {
            id: "ss_1",
            item_id: "it_cut",
            staff_id: "st_owner",
            starts_at: "2026-06-26 10:00:00+00",
            ends_at: "2026-06-26 11:00:00+00",
            capacity: 1,
            status: "scheduled",
        },
        {
            id: "ss_2",
            item_id: "it_cut",
            staff_id: "st_owner",
            starts_at: "2026-06-26T12:00:00Z",
            ends_at: "2026-06-26T13:00:00Z",
            capacity: 1,
            status: "canceled",
        },
        {
            id: "ss_3",
            item_id: "it_cut",
            staff_id: "st_amy",
            starts_at: "2026-06-27T09:00:00Z",
            ends_at: "2026-06-27T10:00:00Z",
            capacity: 4,
            status: "scheduled",
        },
        {
            id: "ss_4",
            item_id: "it_cut",
            staff_id: "st_owner",
            starts_at: "2026-07-10T09:00:00Z",
            ends_at: "2026-07-10T10:00:00Z",
            capacity: 1,
            status: "scheduled",
        },
    ]);
    scoped("bookings", [
        {
            id: "bk_1",
            slot_id: "ss_1",
            staff_id: "st_owner",
            client_id: "cl_ann",
            invoice_id: "inv_1",
            status: "completed",
            source: "online",
            price_cents: 10000,
            deposit_amount_cents: 2750,
            deposit_status: "collected",
        },
        {
            id: "bk_4",
            slot_id: "ss_4",
            staff_id: "st_owner",
            client_id: "cl_ben",
            status: "confirmed",
            source: "manual",
            price_cents: 10000,
            deposit_amount_cents: 0,
            deposit_status: "none",
        },
    ]);
    scoped("addons", [
        {
            id: "ba_1",
            booking_id: "bk_1",
            item_id: "it_soap",
            description: "Soap",
            quantity: 1,
            unit_amount_cents: 2400,
        },
    ]);
    scoped("invoices", [
        {
            id: "inv_1",
            client_id: "cl_ann",
            number: 7,
            status: "sent",
            currency: "CAD",
            subtotal_cents: 10000,
            tax_total_cents: 1200,
            total_cents: 11200,
            issued_at: "2026-06-26T12:00:00Z",
            pay_token: "tok_1",
        },
        {
            id: "inv_2",
            client_id: "cl_ben",
            number: null,
            status: "draft",
            currency: "CAD",
            subtotal_cents: 5000,
            tax_total_cents: 0,
            total_cents: 5000,
            created_at: "2026-06-20T09:00:00Z",
        },
        {
            id: "inv_3",
            client_id: "cl_ben",
            number: 6,
            status: "sent",
            currency: "CAD",
            subtotal_cents: 2000,
            tax_total_cents: 0,
            total_cents: 2000,
            issued_at: "2026-06-21T09:00:00Z",
        },
    ]);
    scoped("estimates", [
        {
            id: "est_1",
            client_id: "cl_ben",
            number: 3,
            status: "accepted",
            subtotal_cents: 8000,
            tax_total_cents: 960,
            total_cents: 8960,
            valid_until: "2026-07-31",
        },
    ]);
    scoped("orders", [
        {
            id: "ord_open",
            client_id: "cl_ann",
            staff_id: "st_owner",
            status: "open",
            currency: "CAD",
            subtotal_cents: 3000,
            tax_total_cents: 0,
            total_cents: 3000,
            source: "pos",
        },
        {
            id: "ord_gift",
            client_id: "cl_ann",
            staff_id: "st_owner",
            status: "open",
            currency: "CAD",
            subtotal_cents: 3000,
            tax_total_cents: 0,
            total_cents: 3000,
            source: "pos",
        },
        {
            id: "ord_web",
            client_id: "cl_ben",
            staff_id: "st_owner",
            status: "open",
            currency: "CAD",
            subtotal_cents: 4800,
            tax_total_cents: 0,
            total_cents: 4800,
            source: "online",
            pickup_status: "ready",
            paid_at: "2026-06-24T09:00:00Z",
        },
        {
            id: "ord_gone",
            client_id: "cl_ben",
            staff_id: "st_owner",
            status: "open",
            currency: "CAD",
            subtotal_cents: 100,
            tax_total_cents: 0,
            total_cents: 100,
            source: "online",
            pickup_status: "picked_up",
            paid_at: "2026-06-23T08:00:00Z",
        },
    ]);
    scoped("lines", [
        {
            id: "ln_1",
            invoice_id: "inv_1",
            description: "Cut",
            item_id: "it_cut",
            booking_id: "bk_1",
            quantity: 1,
            unit_amount_cents: 10000,
            amount_cents: 10000,
            tax_amount_cents: 1200,
            position: 0,
        },
        {
            id: "ln_2",
            estimate_id: "est_1",
            description: "Quote",
            quantity: 2,
            unit_amount_cents: 4000,
            amount_cents: 8000,
            tax_amount_cents: 960,
            position: 0,
        },
        {
            id: "ln_3",
            order_id: "ord_web",
            description: "Soap",
            item_id: "it_soap",
            quantity: 2,
            unit_amount_cents: 2400,
            amount_cents: 4800,
            tax_amount_cents: 0,
            position: 0,
        },
    ]);
    scoped("payments", [
        {
            id: "pay_1",
            client_id: "cl_ann",
            kind: "payment",
            invoice_id: "inv_1",
            amount_cents: 5000,
            currency: "CAD",
            method: "card",
            provider: "stripe",
            status: "succeeded",
            paid_at: "2026-06-26T13:00:00Z",
        },
        {
            id: "pay_r1",
            client_id: "cl_ann",
            kind: "refund",
            reason: "duplicate",
            credit_note: "CN-7-1",
            parent_payment_id: "pay_1",
            invoice_id: "inv_1",
            amount_cents: 1000,
            currency: "CAD",
            method: "card",
            provider: "stripe",
            status: "succeeded",
            paid_at: "2026-06-26T14:00:00Z",
        },
        {
            id: "pay_dep",
            client_id: "cl_ann",
            kind: "deposit",
            booking_id: "bk_1",
            amount_cents: 2750,
            currency: "CAD",
            method: "card",
            provider: "stripe",
            status: "succeeded",
            paid_at: "2026-06-25T09:00:00Z",
        },
        {
            id: "pay_3",
            client_id: "cl_ben",
            kind: "payment",
            invoice_id: "inv_3",
            reference: "CA2000ET",
            amount_cents: 2000,
            currency: "CAD",
            method: "etransfer",
            provider: "manual",
            status: "succeeded",
            paid_at: "2026-06-21T10:00:00Z",
        },
        {
            id: "pay_web",
            client_id: "cl_ben",
            kind: "payment",
            dispute_status: "needs_response",
            dispute_reason: "fraudulent",
            dispute_respond_by: "2026-07-06T00:00:00Z",
            order_id: "ord_web",
            amount_cents: 4800,
            currency: "CAD",
            method: "card",
            provider: "stripe",
            status: "succeeded",
            paid_at: "2026-06-24T09:00:00Z",
        },
        {
            id: "pay_wait",
            client_id: "cl_ann",
            kind: "payment",
            invoice_id: "inv_1",
            amount_cents: 6200,
            currency: "CAD",
            method: "card",
            provider: "stripe",
            status: "pending",
        },
    ]);
    scoped("payment_methods", [
        {
            id: "pm_old",
            client_id: "cl_ann",
            method: "card",
            brand: "Visa",
            last4: "4242",
            preferred: 0,
            mandate_status: "none",
        },
        {
            id: "pm_main",
            client_id: "cl_ann",
            method: "card",
            brand: "Visa",
            last4: "1111",
            preferred: 1,
            mandate_status: "none",
            created_at: "2026-06-27T00:00:00Z",
        },
    ]);
    scoped("packages", [
        {
            id: "pk_1",
            client_id: "cl_ann",
            item_id: "it_pkg",
            sessions_total: 5,
            status: "active",
        },
    ]);
    scoped("gift_cards", [
        {
            id: "gc_1",
            code: "GIFTAAAA",
            initial_cents: 5000,
            status: "active",
            recipient: "a@x",
            purchaser_client_id: "cl_ann",
        },
        {
            id: "gc_2",
            code: "GIFTBBBB",
            initial_cents: 1000,
            status: "active",
            created_at: "2026-06-20T09:00:00Z",
        },
    ]);
    scoped("subscriptions", [
        {
            id: "sub_1",
            client_id: "cl_ann",
            item_id: "it_plan",
            status: "active",
            current_period_end: "2026-07-01T00:00:00Z",
            payment_method_id: "pm_main",
        },
    ]);
    scoped("threads", [
        {
            id: "th_1",
            client_id: "cl_ann",
            status: "open",
        },
    ]);
    scoped("messages", [
        {
            id: "m_1",
            thread_id: "th_1",
            direction: "out",
            body: "Hi Ann",
            status: "sent",
            created_at: "2026-06-26T10:00:00Z",
        },
        {
            id: "m_2",
            thread_id: "th_1",
            direction: "in",
            body: "Hello",
            status: "received",
            created_at: "2026-06-26T10:30:00Z",
        },
        {
            id: "m_3",
            thread_id: "th_1",
            direction: "in",
            body: "See you soon",
            status: "received",
            created_at: "2026-06-26T11:00:00Z",
        },
    ]);
    scoped("review_requests", [
        {
            id: "rrq_1",
            client_id: "cl_ann",
            booking_id: "bk_1",
            requested_at: "2026-06-26T12:00:00Z",
        },
        { id: "rrq_2", client_id: "cl_ann", requested_at: "2026-06-25T12:00:00Z" },
    ]);
    scoped("forms", [
        { id: "frm_b", name: "beta", require_signature: 0, active: 1 },
        { id: "frm_a", name: "Alpha", require_signature: 1, active: 1 },
        { id: "frm_z", name: "Zeta", require_signature: 0, active: 0 },
    ]);
    scoped("fields", [
        { id: "ff_2", form_id: "frm_a", input: "text", name: "b", label: "B", position: 1 },
        { id: "ff_1", form_id: "frm_a", input: "rating", name: "a", label: "A", position: 0 },
    ]);
    scoped("contracts", [{ id: "con_1", name: "Waiver", body: "I agree", version: 2, active: 1 }]);
    scoped("hours", [
        {
            id: "av_1",
            staff_id: "st_amy",
            basis: "recurring",
            weekday: 1,
            start_time: "09:00:00",
            end_time: "17:00:00",
            available: 1,
        },
        { id: "av_2", staff_id: "st_amy", basis: "date", date: "2026-07-01", available: 0 },
    ]);

    const account = (id: string, ownerType: string, ownerId: string, category: string, code = "") =>
        ({ id, owner_type: ownerType, owner_id: ownerId, category, code, currency: "CAD" }) as Row;
    scoped("accounts", [
        account("a_recv", "client", "cl_ann", "receivable"),
        account("a_recv_ben", "client", "cl_ben", "receivable"),
        account("a_rev", "business", BIZ, "revenue"),
        account("a_gst", "business", BIZ, "tax", "GST"),
        account("a_pst", "business", BIZ, "tax", "PST"),
        account("a_stripe", "business", BIZ, "stripe"),
        account("a_bank", "business", BIZ, "bank"),
        account("a_transit", "business", BIZ, "transit"),
        account("a_deposit", "business", BIZ, "deposit"),
        account("a_cost", "business", BIZ, "staff_cost"),
        account("a_fee", "business", BIZ, "processing_fee"),
        account("a_pay_owner", "staff", "st_owner", "payable", "pending"),
        account("a_pay_amy", "staff", "st_amy", "payable", "pending"),
        { ...account("a_gc1", "gift_card", "gc_1", "gift_card"), balance_cents: -3000 },
        { ...account("a_gc2", "gift_card", "gc_2", "gift_card"), balance_cents: 0 },
        account("a_pkg", "package", "pk_1", "deferred"),
    ]);
    const on = (type: string, id: string, source?: string): Row => ({
        subject_type: type,
        subject_id: id,
        ...(source ? { source_type: "payment", source_id: source } : {}),
    });
    journal(
        "j_inv1",
        "invoice",
        "invoice:inv_1",
        [
            ["a_recv", 11200],
            ["a_rev", -10000],
            ["a_gst", -500],
            ["a_pst", -700],
        ],
        on("invoice", "inv_1"),
    );
    journal(
        "j_pay1",
        "payment",
        "payment:pay_1",
        [
            ["a_stripe", 5000],
            ["a_recv", -5000],
        ],
        on("invoice", "inv_1", "pay_1"),
    );
    journal(
        "j_fee1",
        "fee",
        "fee:pay_1",
        [
            ["a_fee", 175],
            ["a_stripe", -175],
        ],
        { source_type: "payment", source_id: "pay_1" },
    );
    journal(
        "j_ref1",
        "refund",
        "refund:pay_r1",
        [
            ["a_stripe", -1000],
            ["a_rev", 1000],
        ],
        on("invoice", "inv_1", "pay_r1"),
    );
    journal(
        "j_dep",
        "payment",
        "payment:pay_dep",
        [
            ["a_stripe", 2750],
            ["a_deposit", -2750],
        ],
        on("booking", "bk_1", "pay_dep"),
    );
    journal(
        "j_inv3",
        "invoice",
        "invoice:inv_3",
        [
            ["a_recv_ben", 2000],
            ["a_rev", -2000],
        ],
        on("invoice", "inv_3"),
    );
    journal(
        "j_pay3",
        "payment",
        "payment:pay_3",
        [
            ["a_bank", 2000],
            ["a_recv_ben", -2000],
        ],
        on("invoice", "inv_3", "pay_3"),
    );
    journal(
        "j_gone",
        "payment",
        "payment:pay_gone",
        [
            ["a_stripe", 100],
            ["a_rev", -100],
        ],
        on("order", "ord_gone", "pay_gone"),
    );
    journal(
        "j_gift",
        "redemption",
        "redemption:gc_1:ord_gift:3000",
        [
            ["a_gc1", 3000],
            ["a_rev", -3000],
        ],
        { ...on("gift_card", "gc_1"), source_type: "order", source_id: "ord_gift" },
    );
    journal(
        "j_web",
        "payment",
        "payment:pay_web",
        [
            ["a_stripe", 4800],
            ["a_rev", -4800],
        ],
        on("order", "ord_web", "pay_web"),
    );
    for (const [n, used] of [
        ["1", 1],
        ["2", 2],
    ] as const) {
        journal(
            `j_use${n}`,
            "consumption",
            `consumption:pk_1:${String(used)}`,
            [
                ["a_pkg", 9000],
                ["a_rev", -9000],
            ],
            on("package", "pk_1"),
        );
    }
    const earning = (id: string, payee: string, amount: number, subject: Row, meta = {}) => {
        journal(
            id,
            "earning",
            `earning:${id}`,
            [
                ["a_cost", amount],
                [payee, -amount],
            ],
            { ...subject, meta: JSON.stringify(meta) },
        );
    };
    earning("j_e_pending", "a_pay_amy", 900, on("order", "ord_web"));
    journal(
        "j_tip",
        "tip",
        "tip:pay_web:st_amy",
        [
            ["a_cost", 300],
            ["a_pay_amy", -300],
        ],
        {
            ...on("order", "ord_web", "pay_web"),
            meta: JSON.stringify({ basis: "tip", client_id: "cl_ben" }),
        },
    );
    earning("j_e_approved", "a_pay_owner", 4000, on("booking", "bk_1"));
    earning("j_e_paid", "a_pay_owner", 1500, on("booking", "bk_4"), {
        basis: "percent",
        rate: 4000,
        base: 3750,
        label: "Groom",
        client_id: "cl_ben",
        worked_at: "2026-06-20T14:00:00+00:00",
    });
    earning("j_e_back", "a_pay_owner", -500, on("booking", "bk_4"), {
        basis: "clawback",
        of: "j_e_paid",
    });
    earning("j_e_repaid", "a_pay_owner", 100, on("booking", "bk_1"));
    earning("j_e_reversed", "a_pay_amy", 700, on("booking", "bk_4"));
    const stage = (id: string, event: string, ref: string, of: string, extra: Row = {}) => {
        journal(id, event, ref, [["a_pay_owner", 0]], {
            source_type: "journal",
            source_id: of,
            ...extra,
        });
    };
    earning("j_e_undone", "a_pay_owner", 200, on("booking", "bk_1"));
    earning("j_e_unpaid", "a_pay_owner", 300, on("booking", "bk_1"));
    stage("j_appr1", "approval", "approval:j_e_approved:0", "j_e_approved");
    stage("j_appr2", "approval", "approval:j_e_paid:0", "j_e_paid");
    stage("j_staffpay", "staff_payment", "staff_payment:j_e_paid:0", "j_e_paid", {
        meta: JSON.stringify({ run: "prun_1", through: "2026-06-19" }),
    });
    stage("j_appr5", "approval", "approval:j_e_repaid:0", "j_e_repaid");
    stage("j_pay5", "staff_payment", "staff_payment:j_e_repaid:0", "j_e_repaid", {
        occurred_at: "2026-06-21T00:00:00Z",
        meta: JSON.stringify({ run: "prun_old" }),
    });
    stage("j_pay5u", "staff_payment", "staff_payment:j_e_repaid:0:undo", "j_e_repaid", {
        occurred_at: "2026-06-22T00:00:00Z",
    });
    stage("j_pay6", "staff_payment", "staff_payment:j_e_repaid:1", "j_e_repaid", {
        occurred_at: "2026-06-23T00:00:00Z",
        meta: JSON.stringify({ run: "prun_new" }),
    });
    stage("j_appr3", "approval", "approval:j_e_undone:0", "j_e_undone");
    stage("j_appr3u", "approval", "approval:j_e_undone:0:undo", "j_e_undone");
    stage("j_appr4", "approval", "approval:j_e_unpaid:0", "j_e_unpaid");
    stage("j_pay4", "staff_payment", "staff_payment:j_e_unpaid:0", "j_e_unpaid");
    stage("j_pay4u", "staff_payment", "staff_payment:j_e_unpaid:0:undo", "j_e_unpaid");
    journal(
        "j_rev",
        "reversal",
        "earning:j_e_reversed:reversal",
        [
            ["a_cost", -700],
            ["a_pay_amy", 700],
        ],
        { source_type: "journal", source_id: "j_e_reversed" },
    );
    const payout = (id: string, ref: string, legs: [string, number][], at: string): void => {
        journal(id, ref.endsWith(":failed") ? "reversal" : "payout", ref, legs, {
            occurred_at: at,
        });
    };
    payout(
        "j_po1",
        "payout:po_1",
        [
            ["a_transit", 40000],
            ["a_stripe", -40000],
        ],
        "2026-06-24T00:00:00Z",
    );
    payout(
        "j_po1p",
        "payout:po_1:paid",
        [
            ["a_bank", 40000],
            ["a_transit", -40000],
        ],
        "2026-06-25T00:00:00Z",
    );
    payout(
        "j_po2",
        "payout:po_2",
        [
            ["a_transit", 9000],
            ["a_stripe", -9000],
        ],
        "2026-06-25T00:00:00Z",
    );
    payout(
        "j_po2f",
        "payout:po_2:failed",
        [
            ["a_transit", -9000],
            ["a_stripe", 9000],
        ],
        "2026-06-25T01:00:00Z",
    );
    payout(
        "j_po3",
        "payout:po_3",
        [
            ["a_transit", 7000],
            ["a_stripe", -7000],
        ],
        "2026-06-26T00:00:00Z",
    );
    payout(
        "j_po4",
        "payout:po_4",
        [
            ["a_transit", 3000],
            ["a_stripe", -3000],
        ],
        "2026-06-20T00:00:00Z",
    );
    payout(
        "j_po4p",
        "payout:po_4:paid",
        [
            ["a_bank", 3000],
            ["a_transit", -3000],
        ],
        "2026-06-22T00:00:00Z",
    );
    payout(
        "j_po4f",
        "payout:po_4:failed",
        [
            ["a_transit", -3000],
            ["a_stripe", 3000],
        ],
        "2026-06-23T00:00:00Z",
    );
    payout(
        "j_po4pf",
        "payout:po_4:paid:failed",
        [
            ["a_bank", -3000],
            ["a_transit", 3000],
        ],
        "2026-06-23T00:00:00Z",
    );
    journal("j_remit", "remittance", "remittance:2026-01-01:2026-03-31", [["a_bank", -1200]], {
        meta: JSON.stringify({ start: "2026-01-01", end: "2026-03-31" }),
    });
}

function scheduleRows(): void {
    db.run("DELETE FROM subjects WHERE id IN ('sj_rex', 'sj_gone')");
    db.run("DELETE FROM notes WHERE id IN ('nt_1', 'nt_2', 'nt_3', 'nt_4')");
    db.run("DELETE FROM bookings WHERE id = 'bk_future'");
    db.run("DELETE FROM slots WHERE id = 'ss_future'");
    insert("users", [{ id: "us_cara", name: "Cara" }]);
    scoped("staff", [{ id: "st_cara", user_id: "us_cara", role: "staff", status: "active" }]);
    scoped("subjects", [
        {
            id: "sj_rex",
            client_id: "cl_ann",
            name: "Rex",
            attributes: '{"breed":"Lab"}',
        },
    ]);
    scoped("recurrences", [
        {
            id: "sch_1",
            item_id: "it_cut",
            staff_id: "st_cara",
            client_id: "cl_ann",
            frequency: "week",
            interval: 2,
            count: 3,
            status: "active",
        },
    ]);
    scoped("slots", [
        {
            id: "ss_c1",
            item_id: "it_cut",
            staff_id: "st_cara",
            recurrence_id: "sch_1",
            starts_at: "2027-01-05T17:00:00Z",
            ends_at: "2027-01-05T18:00:00Z",
            capacity: 1,
            status: "scheduled",
        },
        {
            id: "ss_c2",
            item_id: "it_cut",
            staff_id: "st_cara",
            recurrence_id: "sch_1",
            starts_at: "2027-01-19T17:00:00Z",
            ends_at: "2027-01-19T18:00:00Z",
            capacity: 1,
            status: "scheduled",
        },
        {
            id: "ss_k",
            item_id: "it_cut",
            staff_id: "st_cara",
            starts_at: "2027-01-06T17:00:00Z",
            ends_at: "2027-01-06T18:00:00Z",
            capacity: 2,
            status: "scheduled",
        },
    ]);
    scoped("bookings", [
        {
            id: "bk_c1",
            slot_id: "ss_c1",
            staff_id: "st_cara",
            client_id: "cl_ann",
            subject_id: "sj_rex",
            status: "confirmed",
            source: "online",
            deposit_amount_cents: 0,
            deposit_status: "none",
            reminded_at: "2027-01-04T17:00:00Z",
            reschedule_count: 2,
            rescheduled_at: "2027-01-03T09:00:00Z",
        },
        {
            id: "bk_c2",
            slot_id: "ss_c2",
            staff_id: "st_cara",
            client_id: "cl_ann",
            status: "completed",
            source: "manual",
            deposit_status: "none",
        },
        {
            id: "bk_k1",
            slot_id: "ss_k",
            staff_id: "st_cara",
            client_id: "cl_ann",
            subject_id: "sj_rex",
            status: "confirmed",
            source: "manual",
            deposit_status: "pending",
        },
        {
            id: "bk_k2",
            slot_id: "ss_k",
            staff_id: "st_cara",
            client_id: "cl_ben",
            status: "waitlisted",
            source: "manual",
            deposit_status: "none",
        },
    ]);
    scoped("notes", [
        { id: "nt_b", parent_type: "booking", parent_id: "bk_c1", body: "Nervous" },
        {
            id: "nt_c",
            parent_type: "client",
            parent_id: "cl_ann",
            body: "Likes mornings",
            pinned: 1,
        },
        { id: "nt_quiet", parent_type: "client", parent_id: "cl_ann", body: "Paid cash once" },
        {
            id: "nt_rex",
            parent_type: "subject",
            parent_id: "sj_rex",
            body: "Pulls on the lead",
            pinned: 1,
            created_at: "2026-06-27T09:00:00Z",
        },
        { id: "nt_rex_quiet", parent_type: "subject", parent_id: "sj_rex", body: "Blue towel" },
    ]);
    scoped("hours", [
        {
            id: "av_c1",
            staff_id: "st_cara",
            basis: "recurring",
            weekday: 1,
            start_time: "09:00:00",
            end_time: "12:00:00",
            available: 1,
        },
        {
            id: "av_c2",
            staff_id: "st_cara",
            basis: "recurring",
            weekday: 1,
            start_time: "13:00:00",
            end_time: "17:00:00",
            available: 1,
        },
        {
            id: "av_off",
            staff_id: "st_cara",
            basis: "exception",
            starts_at: "2027-01-12T08:00:00Z",
            ends_at: "2027-01-13T08:00:00Z",
            reason: "Vet",
            available: 0,
        },
        {
            id: "av_shut",
            staff_id: null,
            basis: "exception",
            starts_at: "2027-01-01T08:00:00Z",
            ends_at: "2027-01-02T08:00:00Z",
            reason: "New Year",
            available: 0,
        },
    ]);
}

beforeEach(async () => {
    const SQL = await initSqlJs();
    db = new SQL.Database();
    for (const table of AppSchema.tables) {
        const cols = table.columns.map((c) => `"${c.name}" ${c.type ?? "TEXT"}`).join(", ");
        db.run(`CREATE TABLE ${table.name} (id TEXT PRIMARY KEY, ${cols})`);
    }
    seed();
});

const SQL_COVERED = new Set<string>();

function run(name: keyof typeof core, params: SqlValue[] = []): Row[] {
    const sql = core[name];
    expect(typeof sql).toBe("string");
    SQL_COVERED.add(name);
    return all(sql as string, params);
}

describe("app-core SQL against the replica schema", () => {
    it("reads an accepted estimate's client, its first bookable service and its chosen products for booking", () => {
        scoped("items", [
            { id: "it_trim", kind: "service", name: "Trim", price_cents: 4000, active: 1 },
        ]);
        scoped("lines", [
            {
                id: "ln_e0",
                estimate_id: "est_1",
                description: "Trim, if wanted",
                item_id: "it_trim",
                quantity: 1,
                optional: 1,
                selected: 0,
                position: -2,
            },
            {
                id: "ln_eo",
                estimate_id: "est_1",
                description: "Old style cut",
                item_id: "it_old",
                quantity: 1,
                position: -1,
            },
            {
                id: "ln_e1",
                estimate_id: "est_1",
                description: "Soap",
                item_id: "it_soap",
                quantity: 2,
                position: 0,
            },
            { id: "ln_e2", estimate_id: "est_1", description: "Labour", quantity: 3, position: 1 },
            {
                id: "ln_e3",
                estimate_id: "est_1",
                description: "Cut",
                item_id: "it_cut",
                quantity: 1,
                position: 2,
            },
            {
                id: "ln_e4",
                estimate_id: "est_1",
                description: "Extra soap",
                item_id: "it_soap",
                quantity: 1,
                optional: 1,
                selected: 0,
                position: 3,
            },
            {
                id: "ln_e5",
                estimate_id: "est_1",
                description: "Big soap",
                item_id: "it_soap",
                quantity: 1,
                optional: 1,
                selected: 1,
                position: 4,
            },
        ]);
        expect(run("ESTIMATE_BOOKING_SQL", ["est_1"])).toEqual([
            { client_id: "cl_ben", number: 3, item_id: "it_cut" },
        ]);
        expect(run("ESTIMATE_PRODUCTS_SQL", ["est_1"]).map((r) => r.id)).toEqual([
            "ln_e1",
            "ln_e5",
        ]);
        db.run("UPDATE estimates SET status = 'sent' WHERE id = 'est_1'");
        expect(run("ESTIMATE_BOOKING_SQL", ["est_1"])).toEqual([]);
    });

    it("names the live visit booked from an estimate, and frees it once that visit is canceled", () => {
        const booking = (): Row[] => pick(run("ESTIMATES_SQL"), "id", "booking_id");
        expect(booking()).toEqual([{ id: "est_1", booking_id: null }]);
        db.run("UPDATE bookings SET estimate_id = 'est_1' WHERE id = 'bk_4'");
        expect(booking()).toEqual([{ id: "est_1", booking_id: "bk_4" }]);
        expect(run("ESTIMATE_BOOKING_SQL", ["est_1"])).toEqual([]);
        db.run("UPDATE bookings SET status = 'canceled' WHERE id = 'bk_4'");
        expect(booking()).toEqual([{ id: "est_1", booking_id: null }]);
        expect(run("ESTIMATE_BOOKING_SQL", ["est_1"])).toEqual([
            { client_id: "cl_ben", number: 3, item_id: null },
        ]);
    });

    it("reads the business address from its brand", () => {
        expect(run("BUSINESS_ADDRESS_SQL")).toEqual([{ address: null }]);
        db.run(`UPDATE businesses SET brand = '{"address": "880 Douglas St"}'`);
        expect(run("BUSINESS_ADDRESS_SQL")).toEqual([{ address: "880 Douglas St" }]);
    });

    it("lists a visit's uploaded photos and its subject's latest photos", () => {
        db.run("UPDATE bookings SET subject_id = 'sj_site' WHERE id = 'bk_1'");
        scoped("files", [
            {
                id: "fl_before",
                parent_type: "booking",
                parent_id: "bk_1",
                purpose: "photo",
                uploaded_at: TS,
            },
            {
                id: "fl_after",
                parent_type: "booking",
                parent_id: "bk_1",
                purpose: "photo",
                created_at: "2026-06-26T10:00:00Z",
                uploaded_at: "2026-06-26T10:00:00Z",
            },
            { id: "fl_unsent", parent_type: "booking", parent_id: "bk_1", purpose: "photo" },
            {
                id: "fl_other",
                parent_type: "booking",
                parent_id: "bk_4",
                purpose: "photo",
                uploaded_at: TS,
            },
        ]);
        expect(run("BOOKING_PHOTOS_SQL", ["bk_1"]).map((r) => r.id)).toEqual([
            "fl_before",
            "fl_after",
        ]);
        expect(run("SUBJECT_PHOTOS_SQL", ["sj_site"]).map((r) => r.id)).toEqual([
            "fl_after",
            "fl_before",
        ]);
    });

    it("lists people's uploaded photos with the staff row of a user on this business", () => {
        insert("staff", [
            { id: "st_elsewhere", business_id: "bz_2", user_id: "us_owner", created_at: TS },
        ]);
        scoped("files", [
            {
                id: "fl_face",
                parent_type: "client",
                parent_id: "cl_ann",
                purpose: "photo",
                uploaded_at: TS,
            },
            {
                id: "fl_me",
                parent_type: "user",
                parent_id: "us_owner",
                purpose: "photo",
                uploaded_at: TS,
            },
            { id: "fl_face_pending", parent_type: "client", parent_id: "cl_ann", purpose: "photo" },
            {
                id: "fl_pet",
                parent_type: "subject",
                parent_id: "sj_site",
                purpose: "photo",
                uploaded_at: TS,
            },
        ]);
        insert("files", [
            {
                id: "fl_other_business",
                business_id: "bz_2",
                parent_type: "user",
                parent_id: "us_owner",
                purpose: "photo",
                uploaded_at: TS,
                created_at: TS,
            },
        ]);
        expect(pick(run("PEOPLE_PHOTOS_SQL"), "id", "staff_id")).toEqual([
            { id: "fl_face", staff_id: null },
            { id: "fl_me", staff_id: "st_owner" },
        ]);
    });

    it("keeps visits longer than a week in an overlapping schedule window", () => {
        db.run(
            "UPDATE slots SET starts_at = '2026-06-01 10:00:00+00', ends_at = '2026-06-30 10:00:00+00' WHERE id = 'ss_1'",
        );
        const rows = all(`SELECT s.id FROM slots s WHERE ${core.slotOverlapSql("?1", "?2")}`, [
            "2026-06-26T00:00:00Z",
            "2026-06-27T00:00:00Z",
        ]);
        expect(rows.map((r) => r.id)).toContain("ss_1");
    });

    it("finds an upcoming inbox visit later on the same UTC day", () => {
        db.run("UPDATE bookings SET status = 'confirmed' WHERE id = 'bk_1'");
        const now = "2026-06-26T09:00:00Z";
        expect(run("INBOX_CLIENT_SQL", [now, now, "cl_ann"])[0]?.next_at).toBe(
            "2026-06-26 10:00:00+00",
        );
    });

    it("lists invoices with their ledger balance and status", () => {
        expect(pick(run("INVOICES_SQL"), "id", "client_name", "status", "balance_cents")).toEqual([
            { id: "inv_1", client_name: "Ann", status: "partial", balance_cents: 6200 },
            { id: "inv_3", client_name: "ben", status: "paid", balance_cents: 0 },
            { id: "inv_2", client_name: "ben", status: "draft", balance_cents: 5000 },
        ]);
    });

    it("takes a visit's held deposit off what a draft will ask for once sent", () => {
        const due = () => pick(run("INVOICE_SQL", ["inv_2"]), "due_once_sent_cents")[0];
        expect(due()).toEqual({ due_once_sent_cents: 5000 });
        scoped("lines", [
            {
                id: "ln_draft_visit",
                invoice_id: "inv_2",
                description: "Cut",
                booking_id: "bk_1",
                quantity: 1,
                unit_amount_cents: 5000,
                amount_cents: 5000,
                position: 0,
            },
        ]);
        expect(due()).toEqual({ due_once_sent_cents: 2250 });
        db.run("UPDATE bookings SET deposit_status = 'refunded' WHERE id = 'bk_1'");
        expect(due()).toEqual({ due_once_sent_cents: 5000 });
        expect(pick(run("INVOICE_SQL", ["inv_1"]), "due_once_sent_cents")).toEqual([
            { due_once_sent_cents: null },
        ]);
    });

    it("names an issued unnumbered invoice after its plan, but not a voided draft", () => {
        scoped("invoices", [
            {
                id: "inv_renewal",
                client_id: "cl_ann",
                status: "sent",
                total_cents: 5250,
                issued_at: "2026-06-01T00:00:00Z",
            },
            { id: "inv_voided_draft", client_id: "cl_ann", status: "void", total_cents: 4000 },
        ]);
        scoped(
            "lines",
            ["inv_renewal", "inv_voided_draft"].map((invoice, i) => ({
                id: `ln_named${String(i)}`,
                invoice_id: invoice,
                description: i === 0 ? "Monthly Daycare" : "Nail trim",
                quantity: 1,
                unit_amount_cents: 5000,
                amount_cents: 5000,
                position: 0,
            })),
        );
        const name = (id: string) => pick(run("INVOICE_SQL", [id]), "charge_name")[0];
        expect(name("inv_renewal")).toEqual({ charge_name: "Monthly Daycare" });
        expect(name("inv_voided_draft")).toEqual({ charge_name: null });
        expect(name("inv_2")).toEqual({ charge_name: null });
    });

    it("reads amount paid, client value and balances through the ledger builders", () => {
        expect(value(collectedSql("invoice", "'inv_1'"))).toBe(4000);
        expect(value(collectedSql("invoice", "'inv_2'"))).toBe(0);
        expect(value(collectedSql("order", "'ord_web'"))).toBe(4800);
        expect(value(subjectNetSql("receivable", "invoice", "'inv_1'"))).toBe(6200);
        expect(value(subjectNetSql("deposit", "booking", "'bk_1'"))).toBe(-2750);
        expect(value(clientValueSql("'cl_ann'"))).toBe(6750);
        expect(value(clientValueSql("'cl_ben'"))).toBe(6800);
        expect(value(ownedLiabilitySql("gift_card", "gift_card", "'gc_1'"))).toBe(3000);
        expect(value(ownedLiabilitySql("gift_card", "gift_card", "'gc_none'"))).toBe(0);
    });

    it("follows a dispute from the ledger: only the lost journal reads the sale as refunded", () => {
        const onInv3: Row = {
            subject_type: "invoice",
            subject_id: "inv_3",
            source_type: "payment",
            source_id: "pay_3",
        };
        const disputed = (status: string | null) => {
            db.run("UPDATE payments SET dispute_status = ? WHERE id = 'pay_3'", [status]);
        };
        const inv3 = () => pick(run("INVOICE_SQL", ["inv_3"]), "status", "balance_cents")[0];
        // the server keeps an account's balance as the sum of its entries
        const owed = () => {
            db.run(`UPDATE accounts SET balance_cents = (SELECT COALESCE(SUM(e.amount_cents), 0)
                FROM entries e WHERE e.account_id = accounts.id) WHERE id = 'a_recv_ben'`);
            return value(clientOwedSql("'cl_ben'", "CAD"));
        };
        const owedBefore = owed();
        journal(
            "j_dp3",
            "dispute",
            "dispute:dp_3",
            [
                ["a_stripe", -2000],
                ["a_recv_ben", 2000],
            ],
            onInv3,
        );
        disputed("needs_response");
        expect(inv3()).toEqual({ status: "paid", balance_cents: 0 });
        // the bank's open case is not a debt the client owes the business
        expect(owed()).toBe(owedBefore);
        expect(value("(SELECT balance_cents FROM accounts WHERE id = 'a_recv_ben')")).toBe(
            Number(owedBefore) + 2000,
        );
        expect(value(collectedSql("invoice", "'inv_3'"))).toBe(2000);
        expect(value(clientValueSql("'cl_ben'"))).toBe(6800);
        disputed("lost");
        expect(inv3()).toEqual({ status: "paid", balance_cents: 0 });
        journal(
            "j_dp3_lost",
            "dispute",
            "dispute:dp_3:lost",
            [
                ["a_recv_ben", -2000],
                ["a_rev", 2000],
            ],
            onInv3,
        );
        disputed("under_review");
        expect(inv3()).toEqual({ status: "refunded", balance_cents: 0 });
        expect(
            pick(run("INVOICE_CREDITS_SQL", ["inv_3"]), "event", "cents").filter((c) =>
                String(c.event).startsWith("dispute"),
            ),
        ).toEqual([
            { event: "dispute", cents: -2000 },
            { event: "dispute_lost", cents: 2000 },
        ]);
        expect(value(collectedSql("invoice", "'inv_3'"))).toBe(0);
        expect(value(clientValueSql("'cl_ben'"))).toBe(4800);
        expect(owed()).toBe(owedBefore);
        db.run("DELETE FROM entries WHERE journal_id IN ('j_dp3', 'j_dp3_lost')");
        db.run("UPDATE accounts SET balance_cents = NULL WHERE id = 'a_recv_ben'");
        disputed(null);
        expect(inv3()).toEqual({ status: "paid", balance_cents: 0 });
    });

    it("lists estimates, document lines and per-code tax", () => {
        expect(pick(run("ESTIMATES_SQL"), "id", "client_name", "status")).toEqual([
            { id: "est_1", client_name: "ben", status: "accepted" },
        ]);
        expect(run("LINES_SQL", ["inv_1"]).map((r) => r.id)).toEqual(["ln_1"]);
        expect(run("LINES_SQL", ["est_1"]).map((r) => r.id)).toEqual(["ln_2"]);
        expect(run("TAX_BY_CODE_SQL", ["invoice:inv_1"])).toEqual([
            { code: "GST", cents: 500 },
            { code: "PST", cents: 700 },
        ]);
    });

    it("reads what paid an invoice down and the business letterhead", () => {
        expect(pick(run("INVOICE_CREDITS_SQL", ["inv_1"]), "event", "cents", "method")).toEqual([
            { event: "payment", cents: 5000, method: "card" },
        ]);
        expect(run("INVOICE_CREDITS_SQL", ["inv_2"])).toEqual([]);
        db.run(
            "UPDATE businesses SET street_number = '1250', province = 'BC', legal_phone = ? WHERE id = ?",
            ["+16045550142", BIZ],
        );
        expect(
            pick(
                run("LETTERHEAD_SQL"),
                "name",
                "billing_email",
                "gst_hst_number",
                "street_number",
                "province",
                "legal_phone",
            ),
        ).toEqual([
            {
                name: "Birch Studio",
                billing_email: "billing@birch.test",
                gst_hst_number: "123456789RT0001",
                street_number: "1250",
                province: "BC",
                legal_phone: "+16045550142",
            },
        ]);
        expect(pick(run("INVOICES_SQL"), "id", "paid_cents", "paid_at")).toEqual([
            { id: "inv_1", paid_cents: 5000, paid_at: TS },
            { id: "inv_3", paid_cents: 2000, paid_at: TS },
            { id: "inv_2", paid_cents: 0, paid_at: null },
        ]);
        const on1 = (source: string): Row => ({
            subject_type: "invoice",
            subject_id: "inv_1",
            source_type: "payment",
            source_id: source,
        });
        const tipped = () => ({
            invoice: pick(run("INVOICE_SQL", ["inv_1"]), "total_cents", "tip_cents"),
            credits: pick(run("INVOICE_CREDITS_SQL", ["inv_1"]), "cents"),
        });
        db.run("UPDATE payments SET tip_cents = 800 WHERE id = 'pay_1'");
        journal("j_tipc", "payment", "payment:pay_1:tip", [["a_cost", -800]], on1("pay_1"));
        journal(
            "j_tip",
            "tip",
            "tip:pay_1:st_amy",
            [
                ["a_cost", 800],
                ["a_pay_amy", -800],
            ],
            on1("pay_1"),
        );
        expect(tipped()).toEqual({
            invoice: [{ total_cents: 11200, tip_cents: 800 }],
            credits: [{ cents: 5800 }],
        });
        journal("j_tipr", "refund", "refund:pay_r1:tip", [["a_cost", 800]], on1("pay_r1"));
        journal(
            "j_tipb",
            "tip",
            "tip:pay_r1:st_amy",
            [
                ["a_cost", -800],
                ["a_pay_amy", 800],
            ],
            on1("pay_r1"),
        );
        expect(tipped()).toEqual({
            invoice: [{ total_cents: 11200, tip_cents: 0 }],
            credits: [{ cents: 5000 }],
        });
        db.run("DELETE FROM entries WHERE journal_id IN ('j_tipc', 'j_tip', 'j_tipr', 'j_tipb')");
        db.run("UPDATE payments SET tip_cents = 0");
        const list = run("INVOICES_SQL").find((r) => r.id === "inv_3");
        expect(run("INVOICE_SQL", ["inv_3"])).toEqual([list]);
        expect(run("INVOICE_SQL", ["inv_missing"])).toEqual([]);
    });

    it("lists rooms by name and carries the room a visit holds and its service's pool", () => {
        scoped("resources", [
            { id: "rs_b", name: "room B", active: 1 },
            { id: "rs_a", name: "Room A", active: 0 },
        ]);
        db.run("UPDATE items SET resource_ids = '[\"rs_a\",\"rs_b\"]' WHERE id = 'it_cut'");
        db.run("UPDATE slots SET resource_id = 'rs_b' WHERE id = 'ss_1'");
        expect(pick(run("RESOURCES_SQL"), "id", "name", "active")).toEqual([
            { id: "rs_a", name: "Room A", active: 0 },
            { id: "rs_b", name: "room B", active: 1 },
        ]);
        const range = ["2026-06-28T00:00:00.000Z", "2026-06-26T00:00:00.000Z"];
        const visit = run("EVENTS_SQL", range).find((r) => r.slot_id === "ss_1");
        expect(visit).toMatchObject({
            resource_id: "rs_b",
            item_resource_ids: '["rs_a","rs_b"]',
        });
    });

    it("reads one visit by booking id and a class session by slot id", () => {
        expect(pick(run("BOOKING_EVENT_SQL", ["bk_1"]), "slot_id", "booking_id")).toEqual([
            { slot_id: "ss_1", booking_id: "bk_1" },
        ]);
        expect(pick(run("BOOKING_EVENT_SQL", ["ss_3"]), "slot_id", "booking_id")).toEqual([
            { slot_id: "ss_3", booking_id: null },
        ]);
        expect(run("BOOKING_EVENT_SQL", ["bk_none"])).toEqual([]);
    });

    it("gives a visit its deposit's open or lost dispute, and nothing once won", () => {
        const dispute = () => run("BOOKING_EVENT_SQL", ["bk_1"])[0]?.deposit_dispute;
        expect(dispute()).toBeNull();
        for (const status of ["needs_response", "under_review", "lost"]) {
            db.run("UPDATE payments SET dispute_status = ? WHERE id = 'pay_dep'", [status]);
            expect(dispute()).toBe(status);
        }
        db.run("UPDATE payments SET dispute_status = 'won' WHERE id = 'pay_dep'");
        expect(dispute()).toBeNull();
        db.run("UPDATE payments SET dispute_status = NULL WHERE id = 'pay_dep'");
    });

    it("lists clients by name with their lifetime value", () => {
        expect(pick(run("CLIENTS_SQL"), "id", "lifetime_value_cents")).toEqual([
            { id: "cl_ann", lifetime_value_cents: 6750 },
            { id: "cl_ben", lifetime_value_cents: 6800 },
        ]);
    });

    it("shows calendar events in range with their deposit state", () => {
        const range = ["2026-06-28T00:00:00.000Z", "2026-06-26T00:00:00.000Z"];
        const events = run("EVENTS_SQL", range);
        expect(
            pick(
                events,
                "slot_id",
                "booking_id",
                "booked_count",
                "deposit_amount_cents",
                "deposit_status",
                "client_name",
            ),
        ).toEqual([
            {
                slot_id: "ss_1",
                booking_id: "bk_1",
                booked_count: 1,
                deposit_amount_cents: 2750,
                deposit_status: "collected",
                client_name: "Ann",
            },
            {
                slot_id: "ss_3",
                booking_id: null,
                booked_count: 0,
                deposit_amount_cents: null,
                deposit_status: null,
                client_name: null,
            },
        ]);
        expect(
            pick(
                events,
                "starts_at",
                "ends_at",
                "item_price",
                "item_color",
                "booking_price",
                "capacity",
                "addon_count",
                "addons_cents",
            ),
        ).toEqual([
            {
                starts_at: "2026-06-26 10:00:00+00",
                ends_at: "2026-06-26 11:00:00+00",
                item_price: 10000,
                item_color: "#123",
                booking_price: 10000,
                capacity: 1,
                addon_count: 1,
                addons_cents: 2400,
            },
            {
                starts_at: "2026-06-27T09:00:00Z",
                ends_at: "2026-06-27T10:00:00Z",
                item_price: 10000,
                item_color: "#123",
                booking_price: null,
                capacity: 4,
                addon_count: 0,
                addons_cents: 0,
            },
        ]);
        expect(pick(events, "seat_addons_cents")).toEqual([
            { seat_addons_cents: 0 },
            { seat_addons_cents: 0 },
        ]);
        // a class session counts the add-ons its live seats carry
        const seat = (id: string, status: string) => ({
            id,
            slot_id: "ss_3",
            staff_id: "st_amy",
            client_id: "cl_ben",
            status,
            source: "manual",
            price_cents: 5000,
            deposit_amount_cents: 0,
            deposit_status: "none",
        });
        scoped("bookings", [seat("bk_seat", "confirmed"), seat("bk_gone", "canceled")]);
        scoped(
            "addons",
            ["bk_seat", "bk_gone"].map((id) => ({
                id: `ba_${id}`,
                booking_id: id,
                item_id: "it_soap",
                description: "Soap",
                quantity: 2,
                unit_amount_cents: 1200,
            })),
        );
        expect(pick(run("EVENTS_SQL", range), "slot_id", "seat_addons_cents")).toEqual([
            { slot_id: "ss_1", seat_addons_cents: 0 },
            { slot_id: "ss_3", seat_addons_cents: 2400 },
        ]);
        db.run("DELETE FROM addons WHERE booking_id IN ('bk_seat', 'bk_gone')");
        db.run("DELETE FROM bookings WHERE id IN ('bk_seat', 'bk_gone')");
        expect(run("ADDONS_SQL", ["bk_1"]).map((r) => r.id)).toEqual(["ba_1"]);
        expect(run("BOOKING_INVOICE_SQL", ["bk_1"])).toEqual([
            { invoice_id: "inv_1", order_id: null, covered: 0, sold: 0 },
        ]);
        db.run("UPDATE bookings SET package_id = 'pk_1' WHERE id = 'bk_1'");
        expect(pick(run("BOOKING_INVOICE_SQL", ["bk_1"]), "covered")).toEqual([{ covered: 1 }]);
        db.run("UPDATE bookings SET package_id = NULL, order_id = 'ord_open' WHERE id = 'bk_1'");
        expect(pick(run("BOOKING_INVOICE_SQL", ["bk_1"]), "sold")).toEqual([{ sold: 1 }]);
        db.run("UPDATE orders SET status = 'void' WHERE id = 'ord_open'");
        expect(pick(run("BOOKING_INVOICE_SQL", ["bk_1"]), "sold")).toEqual([{ sold: 0 }]);
        db.run("UPDATE orders SET status = 'open' WHERE id = 'ord_open'");
        db.run("UPDATE bookings SET order_id = NULL WHERE id = 'bk_1'");
    });

    it("derives each earning's status from its journals, tips included", () => {
        expect(pick(run("ALL_EARNINGS_SQL"), "id", "status", "amount_cents", "kind")).toEqual([
            { id: "j_e_pending", status: "pending", amount_cents: 900, kind: "earning" },
            { id: "j_tip", status: "pending", amount_cents: 300, kind: "tip" },
            { id: "j_e_back", status: "pending", amount_cents: -500, kind: "earning" },
            { id: "j_e_undone", status: "pending", amount_cents: 200, kind: "earning" },
            { id: "j_e_approved", status: "approved", amount_cents: 4000, kind: "earning" },
            { id: "j_e_unpaid", status: "approved", amount_cents: 300, kind: "earning" },
            { id: "j_e_repaid", status: "paid", amount_cents: 100, kind: "earning" },
            { id: "j_e_reversed", status: "reversed", amount_cents: 700, kind: "earning" },
            { id: "j_e_paid", status: "paid", amount_cents: 1500, kind: "earning" },
        ]);
        expect(pick(run("ALL_EARNINGS_SQL"), "id", "client_name", "paid_at")[1]).toEqual({
            id: "j_tip",
            client_name: "ben",
            paid_at: null,
        });
    });

    it("reads an earning's context from its own meta, as a member's replica holds no documents", () => {
        const byId = new Map(run("ALL_EARNINGS_SQL").map((r) => [r.id, r]));
        expect(byId.get("j_e_paid")).toMatchObject({
            label: "Groom",
            client_name: "ben",
            base: 3750,
            rate: 4000,
            worked_at: "2026-06-20T14:00:00+00:00",
            run: "prun_1",
            through: "2026-06-19",
        });
        expect(byId.get("j_e_back")).toMatchObject({
            basis: "clawback",
            of_id: "j_e_paid",
            label: "Groom",
            client_name: "ben",
        });
        expect(byId.get("j_e_repaid")).toMatchObject({
            paid_at: "2026-06-23T00:00:00Z",
            run: "prun_new",
        });
        expect(run("PAYEES_SQL").map((r) => r.id)).toEqual(["st_amy", "st_owner"]);
    });

    it("totals all deposits independently of payout history pagination", () => {
        expect(run("DEPOSITS_SINCE_SQL", ["2026-06-01T00:00:00.000Z"])).toEqual([{ cents: 40000 }]);
        for (let index = 0; index < 30; index += 1) {
            journal(`j_extra_${index}`, "payout", `payout:po_extra_${index}`, [["a_bank", 100]], {
                occurred_at: "2026-06-26T00:00:00Z",
            });
        }
        expect(run("DEPOSITS_SINCE_SQL", ["2026-06-01T00:00:00.000Z"])).toEqual([{ cents: 43000 }]);
        expect(run("DEPOSITS_SINCE_SQL", ["2026-07-01T00:00:00.000Z"])).toEqual([{ cents: 0 }]);
    });

    it("counts a payout as deposited when it arrives, never while in transit or after failing", () => {
        expect(run("DEPOSITS_SINCE_SQL", ["2026-06-25T00:00:00.000Z"])).toEqual([{ cents: 40000 }]);
        expect(run("DEPOSITS_SINCE_SQL", ["2026-06-25T00:00:01.000Z"])).toEqual([{ cents: 0 }]);
        expect(run("DEPOSITS_SINCE_SQL", ["2026-06-20T00:00:00.000Z"])).toEqual([{ cents: 40000 }]);
    });

    it("feeds today's payments and the payouts", () => {
        expect(run("TODAY_PAYMENTS_SQL", ["2026-06-26T00:00:00.000Z"])).toEqual([
            { id: "pay_1", kind: "payment" },
            { id: "pay_r1", kind: "refund" },
        ]);
        expect(pick(run("TODAY_TAX_SQL"), "id")).toEqual([{ id: "a_gst" }, { id: "a_pst" }]);
        expect(run("TODAY_RETURNS_SQL")).toEqual([{ journal_id: "j_remit" }]);
        expect(run("FEES_SINCE_SQL", ["2026-06-01T00:00:00.000Z"])).toEqual([{ cents: 175 }]);
        expect(run("FEES_SINCE_SQL", ["2026-07-01T00:00:00.000Z"])).toEqual([{ cents: 0 }]);
        expect(run("STRIPE_BALANCE_SQL")).toEqual([{ cents: 0 }]);
        const charges = run("CARD_CHARGES_SQL", ["2026-06-20T00:00:00.000Z"]);
        expect(
            pick(charges, "id", "fee_cents", "refunded_cents", "invoice_number", "client_name")[0],
        ).toEqual({
            id: "pay_1",
            fee_cents: 175,
            refunded_cents: 1000,
            invoice_number: 7,
            client_name: "Ann",
        });
        expect(charges.map((c) => c.id)).not.toContain("pay_3");
        db.run("UPDATE payments SET status = 'failed' WHERE id = 'pay_1'");
        const unread = run("CARD_CHARGES_SQL", ["2026-06-20T00:00:00.000Z"]).map((c) => c.id);
        db.run("UPDATE payments SET status = 'succeeded' WHERE id = 'pay_1'");
        expect(unread).not.toContain("pay_1");
    });

    it("lists threads with unread counts and their messages", () => {
        expect(pick(run("THREADS_SQL"), "id", "unread_count", "last_body", "client_name")).toEqual([
            { id: "th_1", unread_count: 2, last_body: "See you soon", client_name: "Ann" },
        ]);
        expect(run("CONVERSATION_SQL", ["th_1"]).map((r) => r.id)).toEqual(["m_1", "m_2", "m_3"]);
        expect(pick(run("INBOX_SQL"), "id", "unread_count", "subject_names")).toEqual([
            { id: "th_1", unread_count: 2, subject_names: null },
        ]);
        expect(
            pick(
                run("INBOX_CLIENT_SQL", ["2026-01-01", "2026-01-01", "cl_ann"]),
                "id",
                "balance_cents",
            ),
        ).toEqual([{ id: "cl_ann", balance_cents: null }]);
    });

    it("shows a client's package, subscription, saved cards and invoice payments", () => {
        expect(
            pick(run("CLIENT_PACKAGES_SQL", ["cl_ann"]), "id", "sessions_used", "item_name"),
        ).toEqual([{ id: "pk_1", sessions_used: 2, item_name: "Five Cuts" }]);
        expect(pick(run("CLIENT_SUBSCRIPTIONS_SQL", ["cl_ann"]), "id", "item_name")).toEqual([
            { id: "sub_1", item_name: "Plan" },
        ]);
        expect(run("SAVED_CARDS_SQL", ["cl_ann"]).map((r) => r.id)).toEqual(["pm_main", "pm_old"]);
        expect(pick(run("INVOICE_PAYMENTS_SQL", ["inv_1"]), "id", "kind", "status")).toEqual([
            { id: "pay_1", kind: "payment", status: "succeeded" },
            { id: "pay_r1", kind: "refund", status: "succeeded" },
            { id: "pay_wait", kind: "payment", status: "pending" },
        ]);
    });

    it("lists a client's wallet with what is still owed", () => {
        expect(run("WALLET_HOLDERS_SQL").map((r) => r.id)).toEqual(["cl_ann"]);
        expect(pick(run("WALLET_CLIENT_SQL", ["cl_ann"]), "name")).toEqual([{ name: "Ann" }]);
        expect(
            pick(
                run("WALLET_SQL", ["cl_ann"]),
                "kind",
                "id",
                "sessions_used",
                "balance_cents",
                "method_last4",
                "deferred_paid_cents",
            ),
        ).toEqual([
            {
                kind: "package",
                id: "pk_1",
                sessions_used: 2,
                balance_cents: 0,
                method_last4: null,
                deferred_paid_cents: null,
            },
            {
                kind: "membership",
                id: "sub_1",
                sessions_used: null,
                balance_cents: null,
                method_last4: "1111",
                deferred_paid_cents: null,
            },
            {
                kind: "gift_card",
                id: "gc_1",
                sessions_used: null,
                balance_cents: 3000,
                method_last4: null,
                deferred_paid_cents: null,
            },
        ]);
        expect(pick(run("ENTITLEMENT_HISTORY_SQL", ["package", "pk_1"]), "event", "cents")).toEqual(
            [
                { event: "consumption", cents: 9000 },
                { event: "consumption", cents: 9000 },
            ],
        );
    });

    it("names a gift card's lost dispute in its history, without the fee or funds handed back", () => {
        const onCard = { subject_type: "gift_card", subject_id: "gc_1" };
        journal(
            "j_gd",
            "dispute",
            "dispute:du_g",
            [
                ["a_stripe", -3000],
                ["a_recv_ben", 3000],
            ],
            onCard,
        );
        journal(
            "j_gdf",
            "fee",
            "dispute_fee:du_g",
            [
                ["a_fee", 1500],
                ["a_stripe", -1500],
            ],
            onCard,
        );
        journal(
            "j_gdl",
            "dispute",
            "dispute:du_g:lost",
            [
                ["a_gc1", 3000],
                ["a_recv_ben", -3000],
            ],
            onCard,
        );
        journal(
            "j_gdr",
            "dispute",
            "dispute:du_g:reinstated",
            [
                ["a_stripe", 500],
                ["a_fee", -500],
            ],
            onCard,
        );
        const history = pick(
            run("ENTITLEMENT_HISTORY_SQL", ["gift_card", "gc_1"]),
            "event",
            "cents",
        );
        expect(history.filter((h) => String(h.event).startsWith("dispute"))).toEqual([
            { event: "dispute", cents: 0 },
            { event: "dispute_lost", cents: 3000 },
        ]);
        expect(history.map((h) => h.event)).not.toContain("fee");
        db.run("DELETE FROM entries WHERE journal_id IN ('j_gd', 'j_gdf', 'j_gdl', 'j_gdr')");
    });

    it("leads a gift card's history with its sale, even when the dispute on it was booked first", () => {
        const onCard = { subject_type: "gift_card", subject_id: "gc_2" };
        journal(
            "j_g2d",
            "dispute",
            "dispute:du_g2",
            [
                ["a_stripe", -2000],
                ["a_recv_ben", 2000],
            ],
            {
                ...onCard,
                occurred_at: "2026-06-26T08:00:00Z",
            },
        );
        journal(
            "j_g2p",
            "payment",
            "payment:pay_g2",
            [
                ["a_stripe", 2000],
                ["a_gc2", -2000],
            ],
            onCard,
        );
        const events = run("ENTITLEMENT_HISTORY_SQL", ["gift_card", "gc_2"]).map((h) => h.event);
        expect(events).toEqual(["payment", "dispute"]);
        db.run("DELETE FROM entries WHERE journal_id IN ('j_g2d', 'j_g2p')");
    });

    it("gives a membership its end and what its last renewal charged, ignoring numbered, void and earlier memberships' invoices", () => {
        const membership = (): Row[] =>
            pick(
                run("WALLET_SQL", ["cl_ann"]).filter((r) => r.kind === "membership"),
                "expires_at",
                "paid_cents",
            );
        expect(membership()).toEqual([{ expires_at: null, paid_cents: null }]);
        scoped("invoices", [
            {
                id: "inv_m1",
                client_id: "cl_ann",
                status: "sent",
                total_cents: 5600,
                issued_at: "2026-05-01T00:00:00Z",
            },
            {
                id: "inv_m2",
                client_id: "cl_ann",
                status: "sent",
                total_cents: 5250,
                issued_at: "2026-06-01T00:00:00Z",
            },
            {
                id: "inv_m3",
                client_id: "cl_ann",
                number: 9,
                status: "sent",
                total_cents: 9900,
                issued_at: "2026-06-20T00:00:00Z",
            },
            {
                id: "inv_m4",
                client_id: "cl_ann",
                status: "void",
                total_cents: 1000,
                issued_at: "2026-06-25T00:00:00Z",
            },
            {
                id: "inv_m5",
                client_id: "cl_ann",
                status: "sent",
                total_cents: 7700,
                issued_at: "2026-06-28T00:00:00Z",
                created_at: "2026-06-26 08:59:59.5+00",
            },
        ]);
        scoped(
            "lines",
            ["inv_m1", "inv_m2", "inv_m3", "inv_m4", "inv_m5"].map((invoice, i) => ({
                id: `ln_m${String(i)}`,
                invoice_id: invoice,
                description: "Plan",
                item_id: "it_plan",
                quantity: 1,
                unit_amount_cents: 5000,
                amount_cents: 5000,
                position: 0,
            })),
        );
        db.run("UPDATE subscriptions SET ends_at = '2026-07-01T00:00:00Z' WHERE id = 'sub_1'");
        expect(membership()).toEqual([{ expires_at: "2026-07-01T00:00:00Z", paid_cents: 5250 }]);
        expect(run("LIVE_MEMBERS_SQL")).toEqual([{ client_id: "cl_ann" }]);
        db.run("UPDATE subscriptions SET status = 'canceled' WHERE id = 'sub_1'");
        expect(run("LIVE_MEMBERS_SQL")).toEqual([]);
        db.run("UPDATE subscriptions SET status = 'active' WHERE id = 'sub_1'");
        expect(pick(run("CLIENT_SUBSCRIPTIONS_SQL", ["cl_ann"]), "id", "ends_at")).toEqual([
            { id: "sub_1", ends_at: "2026-07-01T00:00:00Z" },
        ]);
        expect(
            pick(
                run("CLIENT_PLANS_SQL", ["cl_ann", "cl_ann"]).filter(
                    (r) => r.kind === "subscription",
                ),
                "renews_at",
                "ends_at",
            ),
        ).toEqual([{ renews_at: "2026-07-01T00:00:00Z", ends_at: "2026-07-01T00:00:00Z" }]);
    });

    it("reads a package or gift card past its date as lapsed before the sweep expires it", () => {
        const lapsed = (): Row[] => pick(run("WALLET_SQL", ["cl_ann"]), "id", "status", "lapsed");
        expect(lapsed()).toEqual([
            { id: "pk_1", status: "active", lapsed: 0 },
            { id: "sub_1", status: "active", lapsed: 0 },
            { id: "gc_1", status: "active", lapsed: 0 },
        ]);
        db.run("UPDATE packages SET expires_at = '2026-01-02T00:00:00Z' WHERE id = 'pk_1'");
        db.run("UPDATE gift_cards SET expires_at = '2026-01-02T00:00:00+00' WHERE id = 'gc_1'");
        expect(lapsed()).toEqual([
            { id: "pk_1", status: "active", lapsed: 1 },
            { id: "sub_1", status: "active", lapsed: 0 },
            { id: "gc_1", status: "active", lapsed: 1 },
        ]);
        expect(pick(run("CLIENT_PACKAGES_SQL", ["cl_ann"]), "id", "status")).toEqual([
            { id: "pk_1", status: "expired" },
        ]);
        db.run("UPDATE packages SET expires_at = NULL WHERE id = 'pk_1'");
        db.run("UPDATE gift_cards SET expires_at = NULL WHERE id = 'gc_1'");
    });

    it("holds a package or gift card while the charge that bought it is disputed", () => {
        const before = value("(SELECT dispute_status FROM payments WHERE id = 'pay_3')");
        db.run("UPDATE packages SET payment_id = 'pay_3' WHERE id = 'pk_1'");
        db.run("UPDATE gift_cards SET payment_id = 'pay_3' WHERE id = 'gc_1'");
        const held = (): Row[] =>
            pick(
                run("WALLET_SQL", ["cl_ann"]).filter((r) => r.kind !== "membership"),
                "id",
                "held",
            );
        const status = (): unknown => run("CLIENT_PACKAGES_SQL", ["cl_ann"])[0]?.status;
        const plan = (): unknown =>
            run("CLIENT_PLANS_SQL", ["cl_ann", "cl_ann"]).find((r) => r.id === "pk_1")?.held;
        for (const open of ["needs_response", "under_review"]) {
            db.run("UPDATE payments SET dispute_status = ? WHERE id = 'pay_3'", [open]);
            expect(held()).toEqual([
                { id: "pk_1", held: 1 },
                { id: "gc_1", held: 1 },
            ]);
            expect([status(), plan()]).toEqual(["disputed", 1]);
        }
        // an inquiry moves no money, and a won dispute gives the purchase back
        for (const settled of [null, "won"]) {
            db.run("UPDATE payments SET dispute_status = ? WHERE id = 'pay_3'", [settled]);
            expect(held()).toEqual([
                { id: "pk_1", held: 0 },
                { id: "gc_1", held: 0 },
            ]);
            expect([status(), plan()]).toEqual(["active", 0]);
        }
        db.run("UPDATE payments SET dispute_status = ? WHERE id = 'pay_3'", [before]);
        db.run("UPDATE packages SET payment_id = NULL WHERE id = 'pk_1'");
        db.run("UPDATE gift_cards SET payment_id = NULL WHERE id = 'gc_1'");
    });

    it("lists every client's packages, plans and gift cards with the client's name", () => {
        const rows = run("ENTITLEMENTS_SQL");
        expect(rows.map((r) => r.id).sort()).toEqual(["gc_1", "gc_2", "pk_1", "sub_1"]);
        expect(
            pick(
                rows.filter((r) => r.client_id === "cl_ann"),
                "client_name",
            ),
        ).toEqual([{ client_name: "Ann" }, { client_name: "Ann" }, { client_name: "Ann" }]);
    });

    it("lists refundable payments, credit notes and disputes", () => {
        expect(
            pick(run("REFUNDABLE_PAYMENTS_SQL"), "id", "refunded_cents", "invoice_number"),
        ).toEqual([
            { id: "pay_1", refunded_cents: 1000, invoice_number: 7 },
            { id: "pay_dep", refunded_cents: 0, invoice_number: null },
            { id: "pay_web", refunded_cents: 0, invoice_number: null },
            { id: "pay_3", refunded_cents: 0, invoice_number: 6 },
        ]);
        expect(pick(run("REFUNDABLE_PAYMENT_SQL", ["pay_3"]), "id", "invoice_number")).toEqual([
            { id: "pay_3", invoice_number: 6 },
        ]);
        expect(run("REFUNDABLE_PAYMENT_SQL", ["pay_r1"])).toEqual([]);
        expect(pick(run("CREDIT_NOTES_SQL"), "credit_note", "client_name", "reason")).toEqual([
            { credit_note: "CN-7-1", client_name: "Ann", reason: "duplicate" },
        ]);
        expect(
            pick(
                run("DISPUTES_SQL"),
                "id",
                "dispute_status",
                "withdrawn_cents",
                "returned_cents",
                "fee_cents",
            ),
        ).toEqual([
            {
                id: "pay_web",
                dispute_status: "needs_response",
                withdrawn_cents: 0,
                returned_cents: 0,
                fee_cents: 0,
            },
        ]);
    });

    it("reads what a dispute withdrew, gave back and charged as its fee", () => {
        const onWeb = { source_type: "payment", source_id: "pay_web" };
        journal(
            "j_dw",
            "dispute",
            "dispute:du_w",
            [
                ["a_stripe", -4800],
                ["a_recv_ben", 4800],
            ],
            onWeb,
        );
        journal(
            "j_dwf",
            "fee",
            "dispute_fee:du_w",
            [
                ["a_fee", 1500],
                ["a_stripe", -1500],
            ],
            onWeb,
        );
        journal(
            "j_dww",
            "dispute",
            "dispute:du_w:won",
            [
                ["a_stripe", 4800],
                ["a_recv_ben", -4800],
            ],
            onWeb,
        );
        expect(
            pick(run("DISPUTES_SQL"), "id", "withdrawn_cents", "returned_cents", "fee_cents"),
        ).toEqual([
            { id: "pay_web", withdrawn_cents: 4800, returned_cents: 4800, fee_cents: 1500 },
        ]);
        db.run("DELETE FROM entries WHERE journal_id IN ('j_dw', 'j_dwf', 'j_dww')");
    });

    it("lists a bank inquiry with the disputes and on its payment", () => {
        db.run(
            "UPDATE payments SET dispute_respond_by = '2026-07-10T00:00:00Z' WHERE id = 'pay_3'",
        );
        expect(pick(run("DISPUTES_SQL"), "id", "dispute_status")).toEqual([
            { id: "pay_3", dispute_status: "inquiry" },
            { id: "pay_web", dispute_status: "needs_response" },
        ]);
        expect(pick(run("TODAY_DISPUTES_SQL"), "id", "dispute_status")).toEqual([
            { id: "pay_web", dispute_status: "needs_response" },
            { id: "pay_3", dispute_status: null },
        ]);
        db.run("UPDATE payments SET dispute_status = 'under_review' WHERE id = 'pay_web'");
        expect(pick(run("TODAY_DISPUTES_SQL"), "id")).toEqual([{ id: "pay_3" }]);
        db.run("UPDATE payments SET dispute_status = 'needs_response' WHERE id = 'pay_web'");
        expect(
            pick(
                run("REFUNDABLE_PAYMENTS_SQL").filter((r) => r.id === "pay_3"),
                "dispute_status",
                "dispute_respond_by",
            ),
        ).toEqual([{ dispute_status: null, dispute_respond_by: "2026-07-10T00:00:00Z" }]);
    });

    it("reads the front desk: today's visits, sales and one sale's record", () => {
        expect(
            run("SALE_STAFF_SQL")
                .map((r) => r.id)
                .sort(),
        ).toEqual(["st_amy", "st_owner"]);
        expect(run("SALE_CLIENT_SQL", ["cl_ann"])).toEqual([
            { id: "cl_ann", name: "Ann", phone: "+16045550001" },
        ]);
        expect(run("SALE_CARDS_SQL", ["cl_ben"])).toEqual([]);
        expect(run("SALE_CLIENT_NAMES_SQL").length).toBe(2);
        const day = ["2026-06-26T00:00:00.000Z", "2026-06-27T00:00:00.000Z"];
        expect(
            pick(
                run("CHECKOUT_QUEUE_SQL", day),
                "booking_id",
                "item_name",
                "deposit_status",
                "cover_package_id",
            ),
        ).toEqual([
            {
                booking_id: "bk_1",
                item_name: "Cut",
                deposit_status: "collected",
                cover_package_id: null,
            },
        ]);
        const [queued] = run("CHECKOUT_QUEUE_SQL", day);
        expect(JSON.parse(String(queued?.addons))).toEqual([
            expect.objectContaining({
                item_id: "it_soap",
                description: "Soap",
                quantity: 1,
                unit_amount_cents: 2400,
                staff_id: null,
            }),
        ]);
        const sales = pick(run("SALES_SQL"), "id", "status", "methods", "gift_card_cents");
        expect(sales.find((r) => r.id === "ord_gift")).toMatchObject({
            status: "paid",
            methods: null,
            gift_card_cents: 3000,
        });
        expect(sales.find((r) => r.id === "ord_web")).toMatchObject({
            status: "paid",
            methods: "card",
            gift_card_cents: 0,
        });
        expect(pick(run("SALE_GIFT_CARDS_SQL", ["ord_gift"]), "id", "event", "cents")).toEqual([
            { id: "j_gift", event: "redemption", cents: 3000 },
        ]);
        expect(pick(run("SALE_RECORD_SQL", ["ord_open"]), "id", "status", "client_name")).toEqual([
            { id: "ord_open", status: "open", client_name: "Ann" },
        ]);
        expect(pick(run("SALE_LINES_SQL", ["ord_web"]), "id")).toEqual([{ id: "ln_3" }]);
        expect(pick(run("SALE_PAYMENTS_SQL", ["ord_web"]), "id", "kind")).toEqual([
            { id: "pay_web", kind: "payment" },
        ]);
    });

    it("covers a visit with its subject's package before a shared one, never another's", () => {
        db.run(
            "UPDATE bookings SET status = 'confirmed', subject_id = 'sj_site' WHERE id = 'bk_1'",
        );
        scoped("packages", [
            {
                id: "pk_own",
                client_id: "cl_ann",
                item_id: "it_pkg",
                subject_id: "sj_site",
                sessions_total: 5,
                status: "active",
                created_at: "2026-07-01T00:00:00Z",
            },
            {
                id: "pk_sibling",
                client_id: "cl_ann",
                item_id: "it_pkg",
                subject_id: "sj_sibling",
                sessions_total: 5,
                status: "active",
                created_at: "2026-01-01T00:00:00Z",
            },
            {
                id: "pk_sibling_2",
                client_id: "cl_ann",
                item_id: "it_pkg",
                subject_id: "sj_sibling_2",
                sessions_total: 5,
                status: "active",
                created_at: "2026-02-01T00:00:00Z",
            },
        ]);
        scoped("subjects", [
            { id: "sj_sibling", client_id: "cl_ann", name: "Pip", attributes: "{}" },
            { id: "sj_sibling_2", client_id: "cl_ann", name: "Ace", attributes: "{}" },
        ]);
        const day = ["2026-06-26T00:00:00.000Z", "2026-06-27T00:00:00.000Z"];
        const cover = (): Row[] => pick(run("CHECKOUT_QUEUE_SQL", day), "cover_package_id");
        expect(cover()).toEqual([{ cover_package_id: "pk_own" }]);
        db.run("UPDATE packages SET status = 'used' WHERE id IN ('pk_own', 'pk_1')");
        const why = (): Row[] =>
            pick(run("CHECKOUT_QUEUE_SQL", day), "cover_package_id", "other_subject_names");
        expect(why()).toEqual([{ cover_package_id: null, other_subject_names: '["Ace","Pip"]' }]);
        db.run(
            "UPDATE packages SET expires_at = '2026-01-02T00:00:00Z' WHERE id IN ('pk_sibling', 'pk_sibling_2')",
        );
        expect(why()).toEqual([{ cover_package_id: null, other_subject_names: "[]" }]);
        db.run("UPDATE packages SET status = 'active' WHERE id = 'pk_1'");
        db.run("UPDATE bookings SET subject_id = NULL WHERE id = 'bk_1'");
        expect(cover()).toEqual([{ cover_package_id: "pk_1" }]);
        // a package on hold for a dispute isn't offered to cover the visit
        const paid = value("(SELECT dispute_status FROM payments WHERE id = 'pay_3')");
        db.run("UPDATE packages SET payment_id = 'pay_3' WHERE id = 'pk_1'");
        db.run("UPDATE payments SET dispute_status = 'needs_response' WHERE id = 'pay_3'");
        expect(cover()).toEqual([{ cover_package_id: null }]);
        db.run("UPDATE payments SET dispute_status = ? WHERE id = 'pay_3'", [paid]);
        db.run("UPDATE packages SET payment_id = NULL WHERE id = 'pk_1'");
        expect(pick(run("CLIENT_PACKAGES_SQL", ["cl_ann"]), "id", "subject_name")).toContainEqual({
            id: "pk_1",
            subject_name: null,
        });
        db.run("DELETE FROM packages WHERE id IN ('pk_own', 'pk_sibling', 'pk_sibling_2')");
        db.run("DELETE FROM subjects WHERE id IN ('sj_sibling', 'sj_sibling_2')");
        db.run("UPDATE bookings SET status = 'completed' WHERE id = 'bk_1'");
    });

    it("offers a membership's included visits and its member discount", () => {
        db.run("UPDATE bookings SET status = 'confirmed' WHERE id = 'bk_1'");
        scoped("items", [
            {
                id: "it_club",
                kind: "subscription",
                name: "Club",
                price_cents: 6000,
                visits_per_period: 2,
                member_discount_bps: 1000,
            },
            {
                id: "it_vip",
                kind: "subscription",
                name: "VIP",
                price_cents: 9000,
                member_discount_bps: 1500,
            },
        ]);
        scoped("subscriptions", [
            { id: "su_club", client_id: "cl_ann", item_id: "it_club", status: "active" },
            { id: "su_vip", client_id: "cl_ann", item_id: "it_vip", status: "past_due" },
        ]);
        const day = ["2026-06-26T00:00:00.000Z", "2026-06-27T00:00:00.000Z"];
        expect(pick(run("CHECKOUT_QUEUE_SQL", day), "cover_subscription_id")).toEqual([
            { cover_subscription_id: "su_club" },
        ]);
        // a lapsed membership gives no discount, so the active one's applies
        expect(run("MEMBER_DISCOUNT_SQL", ["cl_ann"])).toEqual([{ bps: 1000 }]);
        expect(run("MEMBER_DISCOUNT_SQL", ["cl_ben"])).toEqual([{ bps: null }]);
        expect(run("RETAIL_ITEMS_SQL").length).toBeGreaterThan(0);
        db.run("DELETE FROM subscriptions WHERE id IN ('su_club', 'su_vip')");
        db.run("DELETE FROM items WHERE id IN ('it_club', 'it_vip')");
        db.run("UPDATE bookings SET status = 'completed' WHERE id = 'bk_1'");
    });

    it("lists invitation history and Google settings", () => {
        expect(pick(run("REVIEW_REQUESTS_SQL"), "id", "client_name")).toEqual([
            { id: "rrq_1", client_name: "Ann" },
            { id: "rrq_2", client_name: "Ann" },
        ]);
    });

    it("suggests recent visits nobody has been asked about", () => {
        scoped("bookings", [
            {
                id: "bk_done",
                slot_id: "ss_3",
                staff_id: "st_amy",
                client_id: "cl_ben",
                status: "completed",
                source: "manual",
                price_cents: 5000,
                deposit_amount_cents: 0,
                deposit_status: "none",
                completed_at: "2026-06-27T10:00:00Z",
            },
        ]);
        expect(pick(run("REVIEW_SUGGESTIONS_SQL", ["2026-06-25"]), "client_id")).toEqual([
            { client_id: "cl_ben" },
        ]);
        expect(run("REVIEW_SUGGESTIONS_SQL", ["2026-06-28"])).toEqual([]);
        db.run("DELETE FROM bookings WHERE id = 'bk_done'");
    });

    it("reads the team, the viewer and staff pay", () => {
        expect(run("STAFF_SQL").map((r) => r.id)).toEqual(["st_owner", "st_amy"]);
        expect(run("CURRENT_VIEWER_SQL", ["us_amy"])).toEqual([{ id: "st_amy", role: "staff" }]);
        expect(
            pick(run("STAFF_PAY_SQL"), "id", "payee", "rate_type", "rate_bps", "rate_cents"),
        ).toEqual([
            { id: "st_owner", payee: 1, rate_type: "percent", rate_bps: 4000, rate_cents: null },
            { id: "st_amy", payee: 1, rate_type: "hourly", rate_bps: null, rate_cents: 2250 },
        ]);
    });

    it("reads the business row", () => {
        expect(run("BUSINESS_ID_SQL")).toEqual([{ id: BIZ }]);
        expect(pick(run("BUSINESS_SQL"), "id", "name", "billing_email")).toEqual([
            { id: BIZ, name: "Birch Studio", billing_email: "billing@birch.test" },
        ]);
        expect(run("STRIPE_ACCOUNT_SQL")).toEqual([{ stripe_account_id: "acct_1" }]);
    });

    it("lists the catalog with each item's newest image", () => {
        const items = pick(run("ITEMS_SQL"), "id", "image_file_id", "stock_on_hand");
        expect(items.map((r) => r.id)).toEqual([
            "it_cut",
            "it_pkg",
            "it_plan",
            "it_soap",
            "it_old",
        ]);
        expect(items[0]).toEqual({ id: "it_cut", image_file_id: "fl_new", stock_on_hand: null });
        expect(items[3]).toEqual({ id: "it_soap", image_file_id: null, stock_on_hand: 3 });
        expect(
            pick(run("ITEMS_SQL"), "id", "kind", "price_cents", "active", "track_stock"),
        ).toEqual([
            { id: "it_cut", kind: "service", price_cents: 10000, active: 1, track_stock: null },
            { id: "it_pkg", kind: "package", price_cents: 45000, active: 1, track_stock: null },
            {
                id: "it_plan",
                kind: "subscription",
                price_cents: 5000,
                active: 1,
                track_stock: null,
            },
            { id: "it_soap", kind: "product", price_cents: 2400, active: 1, track_stock: 1 },
            { id: "it_old", kind: "service", price_cents: 100, active: 0, track_stock: null },
        ]);
    });

    it("reads forms, contracts and weekly hours", () => {
        scoped("responses", [
            {
                id: "rs_1",
                form_id: "frm_a",
                client_id: "cl_ann",
                status: "submitted",
                submitted_at: TS,
                answers: "{}",
            },
            { id: "rs_2", form_id: "frm_a", client_id: "cl_ann", status: "draft", answers: "{}" },
        ]);
        expect(pick(run("CLIENT_FORMS_SQL", ["cl_ann"]), "id", "name")).toEqual([
            { id: "rs_1", name: "Alpha" },
        ]);
        db.run("UPDATE forms SET send_on = 'manual' WHERE id IN ('frm_a', 'frm_z')");
        db.run("UPDATE forms SET send_on = 'booking' WHERE id = 'frm_b'");
        expect(run("RECORD_FORMS_SQL").map((r) => r.id)).toEqual(["frm_a"]);
        expect(pick(run("FORM_LIBRARY_SQL"), "id", "field_count", "submitted", "waiting")).toEqual([
            { id: "frm_a", field_count: 2, submitted: 1, waiting: 1 },
            { id: "frm_b", field_count: 0, submitted: 0, waiting: 0 },
            { id: "frm_z", field_count: 0, submitted: 0, waiting: 0 },
        ]);
        expect(run("FORM_QUESTIONS_SQL", ["frm_a"]).map((r) => r.id)).toEqual(["ff_1", "ff_2"]);
        const [draft] = run("FORM_DRAFT_SQL", ["frm_a"]);
        expect(pick([draft ?? {}], "name", "require_signature")).toEqual([
            { name: "Alpha", require_signature: 1 },
        ]);
        expect(
            (JSON.parse(String(draft?.questions)) as { id: string; label: string }[]).map((q) => [
                q.id,
                q.label,
            ]),
        ).toEqual([
            ["ff_1", "A"],
            ["ff_2", "B"],
        ]);
        expect(JSON.parse(String(run("FORM_DRAFT_SQL", ["frm_b"])[0]?.questions))).toEqual([]);
        expect(run("FORM_DRAFT_SQL", ["frm_missing"])).toEqual([]);
        scoped("signatures", [
            {
                id: "sig_1",
                contract_id: "con_1",
                client_id: "cl_ann",
                status: "pending",
                token: "t1",
            },
        ]);
        expect(pick(run("SIGNATURES_SQL"), "id", "client_name", "status")).toEqual([
            { id: "sig_1", client_name: "Ann", status: "pending" },
        ]);
        expect(pick(run("CONTRACT_LIBRARY_SQL"), "id", "version")).toEqual([
            { id: "con_1", version: 2 },
        ]);
        expect(run("BUSINESS_NAME_SQL")).toEqual([{ name: "Birch Studio" }]);
        expect(run("SUBJECT_KIND_SQL")).toEqual([{ subject: "pet" }]);
        expect(run("RECURRING_HOURS_SQL", ["st_amy"])).toEqual([
            { weekday: 1, start_time: "09:00:00", end_time: "17:00:00", available: 1 },
        ]);
    });

    it("builds Today from the day's slots, hours and the client's last visit", () => {
        const day = ["2026-06-27T00:00:00.000Z", "2026-06-26T00:00:00.000Z"];
        expect(
            pick(
                run("AGENDA_SQL", day),
                "slot_id",
                "booking_id",
                "client_name",
                "staff_name",
                "deposit_status",
                "checked_in_at",
                "addons_cents",
            ),
        ).toEqual([
            {
                slot_id: "ss_1",
                booking_id: "bk_1",
                client_name: "Ann",
                staff_name: null,
                deposit_status: "collected",
                checked_in_at: null,
                addons_cents: 2400,
            },
        ]);
        expect(run("TODAY_HOURS_SQL", [1])).toEqual([
            { staff_id: "st_amy", start_time: "09:00:00", end_time: "17:00:00", available: 1 },
        ]);
        expect(run("CLIENT_LAST_VISIT_SQL", ["cl_ann", "2026-06-27T00:00:00.000Z"])).toEqual([
            { starts_at: "2026-06-26 10:00:00+00" },
        ]);
        expect(run("CLIENT_LAST_VISIT_SQL", ["cl_ann", "2026-06-26T00:00:00.000Z"])).toEqual([]);
    });

    it("lists online requests still ahead and waiting for an answer", () => {
        scoped("slots", [
            {
                id: "ss_req",
                item_id: "it_cut",
                staff_id: "st_amy",
                starts_at: "2026-07-11T17:00:00Z",
                ends_at: "2026-07-11T18:00:00Z",
                capacity: 1,
                status: "scheduled",
            },
        ]);
        const request = {
            staff_id: "st_amy",
            client_id: "cl_ben",
            status: "pending",
            source: "online",
            price_cents: 10000,
            deposit_amount_cents: 0,
            deposit_status: "none",
        };
        scoped("bookings", [
            { ...request, id: "bk_req", slot_id: "ss_req" },
            { ...request, id: "bk_past", slot_id: "ss_2" },
            { ...request, id: "bk_gone", slot_id: "ss_3", deleted_at: TS },
            {
                ...request,
                id: "bk_paying",
                slot_id: "ss_req",
                deposit_amount_cents: 2750,
                deposit_status: "pending",
            },
        ]);
        expect(
            pick(
                run("REQUESTS_SQL", ["2026-06-27T00:00:00.000Z"]),
                "booking_id",
                "staff_id",
                "client_name",
                "item_name",
            ),
        ).toEqual([
            { booking_id: "bk_req", staff_id: "st_amy", client_name: "ben", item_name: "Cut" },
        ]);
        const bell = run(
            "NOTIFICATION_FEED_SQL",
            Array<string>(8).fill("2026-06-24T00:00:00.000Z"),
        );
        expect(bell.find((r) => r.id === "bk-bk_req")?.kind).toBe("booking_request");
        expect(bell.find((r) => r.id === "bk-bk_1")?.kind).toBe("booking_new");
        // a client still on the card form hasn't asked yet
        expect(bell.find((r) => r.id === "bk-bk_paying")).toBeUndefined();
        db.run("UPDATE bookings SET deposit_status = 'collected' WHERE id = 'bk_paying'");
        expect(run("REQUESTS_SQL", ["2026-06-27T00:00:00.000Z"]).map((r) => r.booking_id)).toEqual([
            "bk_paying",
            "bk_req",
        ]);
        // it became a request when the deposit landed, so a bell opened before then shows it unread
        scoped("payments", [
            {
                id: "pay_hold",
                client_id: "cl_ben",
                kind: "deposit",
                booking_id: "bk_paying",
                amount_cents: 2750,
                currency: "CAD",
                method: "card",
                provider: "stripe",
                status: "succeeded",
                paid_at: "2026-06-25T09:00:00Z",
            },
        ]);
        expect(
            run("NOTIFICATION_FEED_SQL", Array<string>(8).fill("2026-06-24T00:00:00.000Z")).find(
                (r) => r.id === "bk-bk_paying",
            )?.at,
        ).toBe("2026-06-25T09:00:00Z");
        // a class enrolment is answered whole, so its later days wait on the first day's deposit
        scoped(
            "slots",
            (
                [
                    ["ss_e1", "2026-07-12T17:00:00Z"],
                    ["ss_e2", "2026-07-19T17:00:00Z"],
                ] as const
            ).map(([id, starts_at]) => ({
                id,
                item_id: "it_cut",
                staff_id: "st_amy",
                recurrence_id: "rc_class",
                starts_at,
                ends_at: starts_at,
                capacity: 1,
                status: "scheduled",
            })),
        );
        scoped("bookings", [
            {
                ...request,
                id: "bk_e1",
                slot_id: "ss_e1",
                deposit_amount_cents: 2000,
                deposit_status: "pending",
            },
            { ...request, id: "bk_e2", slot_id: "ss_e2" },
        ]);
        expect(run("REQUESTS_SQL", ["2026-06-27T00:00:00.000Z"]).map((r) => r.booking_id)).toEqual([
            "bk_paying",
            "bk_req",
        ]);
        expect(
            pick(run("BOOKING_EVENT_SQL", ["bk_e2"]), "booking_id", "awaiting_deposit_cents"),
        ).toEqual([{ booking_id: "bk_e2", awaiting_deposit_cents: 2000 }]);
        // a declined request arrived as a request, so the bell never calls it a new booking
        db.run(
            "UPDATE bookings SET status = 'canceled', canceled_at = '2026-06-27T10:00:00Z' WHERE id = 'bk_req'",
        );
        const declined = run(
            "NOTIFICATION_FEED_SQL",
            Array<string>(8).fill("2026-06-24T00:00:00.000Z"),
        );
        expect(declined.find((r) => r.id === "bk-bk_req")?.kind).toBe("booking_request");
        // each move the client makes from their link is its own bell item
        db.run("UPDATE bookings SET rescheduled_at = '2026-06-26T08:00:00Z' WHERE id = 'bk_1'");
        const moved = run(
            "NOTIFICATION_FEED_SQL",
            Array<string>(8).fill("2026-06-24T00:00:00.000Z"),
        ).filter((r) => r.kind === "booking_moved");
        expect(pick(moved, "id", "at", "ref_id")).toEqual([
            { id: "bkm-bk_1-2026-06-26T08:00:00Z", at: "2026-06-26T08:00:00Z", ref_id: "bk_1" },
        ]);
        // a place in a class line was never a booking, so the bell neither announces nor cancels it
        scoped("slots", [
            {
                id: "ss_line",
                item_id: "it_cut",
                staff_id: "st_amy",
                starts_at: "2026-07-13T17:00:00Z",
                ends_at: "2026-07-13T18:00:00Z",
                capacity: 6,
                status: "scheduled",
            },
        ]);
        const seat = { ...request, slot_id: "ss_line", canceled_at: "2026-06-27T11:00:00Z" };
        scoped("bookings", [
            {
                ...seat,
                id: "bk_line",
                status: "waitlisted",
                waitlisted_at: TS,
                canceled_at: null,
            },
            { ...seat, id: "bk_left", status: "canceled", waitlisted_at: TS },
            { ...seat, id: "bk_seat", status: "canceled", waitlisted_at: TS, confirmed_at: TS },
            // a request for a class seat was one for staff to answer, canceled or not
            { ...seat, id: "bk_asked", status: "canceled" },
        ]);
        const classes = run(
            "NOTIFICATION_FEED_SQL",
            Array<string>(8).fill("2026-06-24T00:00:00.000Z"),
        ).filter((r) => ["bk_line", "bk_left", "bk_seat", "bk_asked"].includes(String(r.ref_id)));
        expect(classes.map((r) => [r.id, r.kind]).sort()).toEqual([
            ["bk-bk_asked", "booking_request"],
            ["bk-bk_seat", "booking_new"],
            ["bkc-bk_asked", "booking_canceled"],
            ["bkc-bk_seat", "booking_canceled"],
        ]);
        db.run("UPDATE bookings SET status = 'confirmed', confirmed_at = ? WHERE id = 'bk_line'", [
            TS,
        ]);
        expect(
            run("NOTIFICATION_FEED_SQL", Array<string>(8).fill("2026-06-24T00:00:00.000Z")).find(
                (r) => r.id === "bk-bk_line",
            )?.kind,
        ).toBe("booking_new");
    });

    it("feeds the shell: the viewer, counts and setup progress", () => {
        expect(run("VIEWER_STAFF_SQL", ["st_amy"])).toEqual([
            { name: null, title: "Groomer", role: "staff", color: null },
        ]);
        expect(run("UNREAD_MESSAGES_SQL")).toEqual([{ n: 2 }]);
        expect(run("OVERDUE_INVOICES_SQL")).toEqual([{ n: 0 }]);
        expect(
            pick(run("SETUP_PROGRESS_SQL"), "services", "hours", "team", "stripe", "slug"),
        ).toEqual([{ services: 1, hours: 1, team: 3, stripe: 0, slug: null }]);
    });

    it("knows clients can book only with a service and hours", () => {
        expect(pick(run("SETUP_PROGRESS_SQL"), "services", "hours")).toEqual([
            { services: 1, hours: 1 },
        ]);
        db.run("DELETE FROM hours");
        expect(pick(run("SETUP_PROGRESS_SQL"), "services", "hours")).toEqual([
            { services: 1, hours: 0 },
        ]);
    });

    it("names members from their synced account and open invites by their email", () => {
        insert("users", [
            { id: "us_owner", name: "Hana" },
            { id: "us_other", name: "Elsewhere" },
        ]);
        insert("staff", [
            {
                id: "st_other",
                business_id: "bz_2",
                user_id: "us_other",
                role: "owner",
                status: "active",
                created_at: TS,
            },
        ]);
        const team = () => pick(run("TEAM_SQL"), "id", "name");
        expect(team()).toEqual([
            { id: "st_owner", name: "Hana" },
            { id: "st_amy", name: null },
            { id: "st_new", name: "new@birch.test" },
        ]);
        db.run("UPDATE users SET name = 'Hana Lee' WHERE id = 'us_owner'");
        expect(team()[0]).toEqual({ id: "st_owner", name: "Hana Lee" });
        expect(run("VIEWER_STAFF_SQL", ["st_owner"])[0]?.name).toBe("Hana Lee");
        const day = ["2026-06-27T00:00:00.000Z", "2026-06-26T00:00:00.000Z"];
        expect(pick(run("AGENDA_SQL", day), "slot_id", "staff_name")).toEqual([
            { slot_id: "ss_1", staff_name: "Hana Lee" },
        ]);
        expect(run("STAFF_SQL").map((r) => r.name)).not.toContain("Elsewhere");
    });

    it("derives the bell from synced rows since a date", () => {
        const since = Array<string>(8).fill("2026-06-24T00:00:00.000Z");
        scoped("payments", [
            {
                id: "pay_r2",
                client_id: "cl_ann",
                kind: "refund",
                credit_note: "CN-7-2",
                parent_payment_id: "pay_1",
                invoice_id: "inv_1",
                amount_cents: 500,
                currency: "CAD",
                method: "card",
                provider: "stripe",
                status: "failed",
                paid_at: "2026-06-26T15:00:00Z",
                updated_at: "2026-06-26T16:00:00Z",
            },
        ]);
        const feed = run("NOTIFICATION_FEED_SQL", since)
            .map((r) => `${String(r.kind)}:${String(r.id)}`)
            .sort();
        expect(feed).toEqual([
            "booking_new:bk-bk_1",
            "deposit:pay-pay_dep",
            "message:msg-m_2",
            "message:msg-m_3",
            "order_new:ord-ord_web",
            "payment:pay-pay_1",
            "refund:pay-pay_r1",
            "refund_failed:rff-pay_r2",
        ]);
        // a refund that failed is news when Stripe failed it, and opens the payment it was against
        expect(
            pick(
                run("NOTIFICATION_FEED_SQL", since).filter((r) => r.kind === "refund_failed"),
                "at",
                "ref_id",
                "amount_cents",
            ),
        ).toEqual([{ at: "2026-06-26T16:00:00Z", ref_id: "pay_1", amount_cents: 500 }]);
        // a refund the bank turned down stays a failure even while the payment is disputed
        db.run("UPDATE payments SET dispute_status = 'needs_response' WHERE id = 'pay_1'");
        expect(run("NOTIFICATION_FEED_SQL", since).find((r) => r.id === "rff-pay_r2")?.kind).toBe(
            "refund_failed",
        );
        // a refund the dispute canceled is stored canceled, and says the dispute took it
        for (const status of ["needs_response", "won"]) {
            db.run(`UPDATE payments SET dispute_status = '${status}' WHERE id = 'pay_1'`);
            db.run("UPDATE payments SET status = 'canceled' WHERE id = 'pay_r2'");
            expect(
                pick(
                    run("NOTIFICATION_FEED_SQL", since).filter((r) => r.id === "rff-pay_r2"),
                    "kind",
                    "ref_id",
                ),
            ).toEqual([{ kind: "refund_disputed", ref_id: "pay_1" }]);
        }
        db.run("UPDATE payments SET dispute_status = NULL WHERE id = 'pay_1'");
        db.run("UPDATE payments SET status = 'failed' WHERE id = 'pay_r2'");
        expect(run("NOTIFICATION_FEED_SQL", since).find((r) => r.id === "ord-ord_web")?.at).toBe(
            "2026-06-24T09:00:00Z",
        );
        expect(
            run("MY_CLIENTS_SQL", ["st_owner"])
                .map((r) => r.client_id)
                .sort(),
        ).toEqual(["cl_ann", "cl_ben"]);
        scoped("notification_reads", [
            { id: "nrd_1", staff_id: "st_owner", seen_at: TS, read_ids: '["bk-bk_1"]' },
        ]);
        expect(run("READ_MARKS_SQL", ["st_owner"])).toEqual([
            { seen_at: TS, read_ids: '["bk-bk_1"]' },
        ]);
        expect(run("READ_MARKS_SQL", ["st_cara"])).toEqual([]);
    });

    it("searches clients, upcoming bookings, invoices and active items", () => {
        expect(run("SEARCH_CLIENTS_SQL").map((r) => r.id)).toEqual(["cl_ann", "cl_ben"]);
        expect(
            pick(run("SEARCH_BOOKINGS_SQL", ["2026-07-01T00:00:00.000Z"]), "id", "client_name"),
        ).toEqual([{ id: "bk_4", client_name: "ben" }]);
        expect(pick(run("SEARCH_INVOICES_SQL"), "id", "status")).toEqual([
            { id: "inv_1", status: "partial" },
            { id: "inv_3", status: "paid" },
            { id: "inv_2", status: "draft" },
        ]);
        expect(run("SEARCH_ITEMS_SQL").map((r) => r.id)).not.toContain("it_old");
    });

    it("lists paid online orders for pickup with their lines", () => {
        const orders = pick(run("PICKUP_ORDERS_SQL"), "id", "pickup_status");
        expect(orders.sort((a, b) => String(a.id).localeCompare(String(b.id)))).toEqual([
            { id: "ord_gone", pickup_status: "picked_up" },
            { id: "ord_web", pickup_status: "ready" },
        ]);
        expect(run("OPEN_PICKUPS_SQL")).toEqual([{ n: 1 }]);
        expect(pick(run("PICKUP_LINES_SQL"), "id", "order_id")).toEqual([
            { id: "ln_3", order_id: "ord_web" },
        ]);
    });

    it("counts units sold on paid sales since a cutoff", () => {
        const cutoff = "2026-06-01T00:00:00.000Z";
        expect(run("UNITS_SOLD_SQL", [cutoff, cutoff])).toEqual([{ item_id: "it_soap", units: 2 }]);
        const later = "2026-07-01T00:00:00.000Z";
        expect(run("UNITS_SOLD_SQL", [later, later])).toEqual([]);
    });

    it("lists stock changes newest first with their cause and who", () => {
        scoped("inventory", [
            {
                id: "stk_1",
                item_id: "it_soap",
                reason: "restock",
                quantity: 6,
                note: "Coastal",
                created_by: "us_amy",
                created_at: "2026-06-20T09:00:00Z",
            },
            {
                id: "stk_2",
                item_id: "it_soap",
                line_id: "ln_3",
                reason: "sale",
                quantity: -2,
                created_at: "2026-06-24T09:00:00Z",
            },
        ]);
        expect(pick(run("STOCK_MOVES_SQL"), "id", "item_name", "order_source", "by_name")).toEqual([
            { id: "stk_2", item_name: "Soap", order_source: "online", by_name: "Owner" },
            { id: "stk_1", item_name: "Soap", order_source: null, by_name: "Groomer" },
        ]);
        expect(run("TAX_SETUP_SQL")).toEqual([
            { province: null, tax_registered: 1, tax_registered_on: null },
        ]);
    });

    it("reads a client's record: subjects, visits, notes, methods, plans and history", () => {
        scoped("slots", [
            {
                id: "ss_future",
                item_id: "it_cut",
                staff_id: "st_owner",
                starts_at: "2026-11-05T17:00:00Z",
                ends_at: "2026-11-05T18:00:00Z",
                capacity: 1,
                status: "scheduled",
            },
        ]);
        scoped("subjects", [
            { id: "sj_rex", client_id: "cl_ann", name: "Rex", attributes: "{}" },
            {
                id: "sj_gone",
                client_id: "cl_ann",
                name: "Old",
                attributes: "{}",
                deleted_at: TS,
            },
        ]);
        scoped("bookings", [
            {
                id: "bk_future",
                slot_id: "ss_future",
                staff_id: "st_owner",
                client_id: "cl_ann",
                subject_id: "sj_rex",
                status: "confirmed",
                source: "manual",
                price_cents: 10000,
            },
        ]);
        scoped("notes", [
            {
                id: "nt_1",
                parent_type: "client",
                parent_id: "cl_ann",
                body: "Likes mornings",
                pinned: 1,
                created_by: "us_owner",
            },
            { id: "nt_2", parent_type: "subject", parent_id: "sj_rex", body: "Muzzle", pinned: 0 },
            { id: "nt_4", parent_type: "subject", parent_id: "sj_gone", body: "Gone", pinned: 0 },
            { id: "nt_3", parent_type: "client", parent_id: "cl_ben", body: "Other", pinned: 0 },
        ]);
        scoped("consents", [
            {
                id: "cns_1",
                client_id: "cl_ann",
                status: "granted",
                source: "in_person",
                recorded_by: "us_owner",
            },
        ]);
        db.run("UPDATE clients SET tags = ? WHERE id = 'cl_ann'", ['["vip","regular"]']);

        const ann = run("CLIENT_SQL", [new Date().toISOString(), "cl_ann"])[0];
        expect(pick([ann ?? {}], "subject_names", "next_visit_at", "tags")).toEqual([
            {
                subject_names: '["Rex"]',
                next_visit_at: "2026-11-05T17:00:00Z",
                tags: '["vip","regular"]',
            },
        ]);
        const after = run("CLIENT_SQL", ["2026-11-05T18:00:01Z", "cl_ann"])[0];
        expect(pick([after ?? {}], "next_visit_at")).toEqual([{ next_visit_at: null }]);
        expect(run("CLIENT_DIRECTORY_SQL", [new Date().toISOString()]).map((r) => r.id)).toEqual([
            "cl_ann",
            "cl_ben",
        ]);
        expect(run("CLIENT_VISITS_SQL", ["cl_ann"]).map((r) => r.id)).toEqual([
            "bk_future",
            "bk_1",
        ]);
        expect(run("CLIENT_SUBJECTS_SQL", ["cl_ann"]).map((r) => r.id)).toEqual(["sj_rex"]);
        expect(
            pick(
                run("CLIENT_NOTES_SQL", ["cl_ann", "cl_ann"]),
                "id",
                "author_staff_id",
                "subject_name",
            ),
        ).toEqual([
            { id: "nt_1", author_staff_id: "st_owner", subject_name: null },
            { id: "nt_2", author_staff_id: null, subject_name: "Rex" },
        ]);
        expect(run("CLIENT_CONSENT_SQL", ["cl_ann"])).toEqual([
            {
                status: "granted",
                source: "in_person",
                created_at: TS,
                expires_at: null,
                recorded_by_name: null,
            },
        ]);
        expect(run("CLIENT_METHODS_SQL", ["cl_ann"]).map((r) => r.id)).toEqual([
            "pm_main",
            "pm_old",
        ]);
        expect(pick(run("CLIENT_PLANS_SQL", ["cl_ann", "cl_ann"]), "kind", "id")).toEqual([
            { kind: "package", id: "pk_1" },
            { kind: "subscription", id: "sub_1" },
        ]);
        expect(pick(run("CLIENT_INVOICES_SQL", ["cl_ann"]), "id", "status")).toEqual([
            { id: "inv_1", status: "partial" },
        ]);
        const byId = (a: Row, b: Row) => String(a.id).localeCompare(String(b.id));
        expect(run("CLIENT_PAYMENTS_SQL", ["cl_ann"]).sort(byId)).toEqual([
            { id: "pay_1", kind: "payment", amount_cents: 5000, at: "2026-06-26T13:00:00Z" },
            { id: "pay_dep", kind: "deposit", amount_cents: 2750, at: "2026-06-25T09:00:00Z" },
            { id: "pay_r1", kind: "refund", amount_cents: 1000, at: "2026-06-26T14:00:00Z" },
        ]);
        expect(
            run("CLIENT_PAYMENTS_SQL", ["cl_ben"])
                .map((r) => r.id)
                .sort(),
        ).toEqual(["pay_3", "pay_web"]);
        db.run("UPDATE payments SET status = 'failed' WHERE id = 'pay_dep'");
        const listed = run("CLIENT_PAYMENTS_SQL", ["cl_ann"]).map((r) => r.id);
        db.run("UPDATE payments SET status = 'succeeded' WHERE id = 'pay_dep'");
        expect(listed).not.toContain("pay_dep");
        expect(run("CLIENT_MESSAGES_SQL", ["cl_ann"]).every((r) => r.direction !== null)).toBe(
            true,
        );
        expect(run("CLIENT_HISTORY_SOURCES_SQL", ["cl_ann"]).map((r) => r.id)).toEqual([
            "th_1",
            "visits",
        ]);
        expect(run("CLIENT_HISTORY_SOURCES_SQL", ["cl_ben"]).map((r) => r.id)).toEqual(["visits"]);
        expect(
            pick(
                run("CLIENT_FOOTPRINT_SQL", ["cl_ann", "cl_ben"]),
                "id",
                "bookings",
                "subject_count",
                "notes",
            ),
        ).toEqual([
            { id: "cl_ann", bookings: 2, subject_count: 1, notes: 1 },
            { id: "cl_ben", bookings: 1, subject_count: 0, notes: 1 },
        ]);
        // a payment still in progress has no ledger account yet, and a merge must still wait for it
        db.run("DELETE FROM accounts WHERE owner_type = 'client' AND owner_id = 'cl_ben'");
        db.run("UPDATE payments SET status = 'pending' WHERE client_id = 'cl_ben'");
        expect(pick(run("CLIENT_FOOTPRINT_SQL", ["cl_ann", "cl_ben"]), "id", "money")).toEqual([
            { id: "cl_ann", money: 5 },
            { id: "cl_ben", money: 2 },
        ]);
        // a card attempt that failed or was canceled took no money and doesn't hold a merge back
        db.run("UPDATE payments SET status = 'failed' WHERE client_id = 'cl_ben'");
        expect(pick(run("CLIENT_FOOTPRINT_SQL", ["cl_ben", "cl_ben"]), "money")).toEqual([
            { money: 0 },
        ]);
    });

    it("reads tax settings, item tax classes, brand, the booking preview and the team", () => {
        db.run(
            "UPDATE businesses SET province = 'BC', slug = 'birch', pst_number = 'PST12345678', filing_frequency = 'quarterly'",
        );
        expect(run("TAX_SETTINGS_SQL")).toEqual([
            {
                province: "BC",
                tax_registered: 1,
                tax_registered_on: null,
                gst_hst_number: "123456789RT0001",
                pst_number: "PST12345678",
                filing_frequency: "quarterly",
                province_locked: 1,
            },
        ]);
        const locked = () => {
            const value = run("TAX_SETTINGS_SQL")[0]?.province_locked;
            expect(run("PROVINCE_LOCKED_SQL")[0]?.province_locked).toBe(value);
            return value;
        };
        db.run("SAVEPOINT untaxed");
        db.run(
            "DELETE FROM entries WHERE account_id IN (SELECT id FROM accounts WHERE category = 'tax')",
        );
        db.run("UPDATE lines SET tax_amount_cents = 0");
        expect(locked()).toBe(0);
        db.run("UPDATE lines SET tax_amount_cents = 100 WHERE id = 'ln_1'");
        db.run("UPDATE invoices SET status = 'draft' WHERE id = 'inv_1'");
        expect(locked()).toBe(0);
        db.run("UPDATE invoices SET status = 'void' WHERE id = 'inv_1'");
        expect(locked()).toBe(1);
        db.run("UPDATE lines SET tax_amount_cents = 0");
        db.run("UPDATE lines SET tax_amount_cents = 100 WHERE id = 'ln_3'");
        expect(locked()).toBe(1);
        db.run("UPDATE orders SET status = 'void' WHERE id = 'ord_web'");
        expect(locked()).toBe(0);
        db.run("ROLLBACK TO untaxed");
        db.run("RELEASE untaxed");
        expect(locked()).toBe(1);
        expect(run("TAXABLE_ITEMS_SQL")).toEqual([
            {
                id: "it_pkg",
                name: "Five Cuts",
                kind: "package",
                price_cents: 45000,
                tax_class: null,
            },
            { id: "it_soap", name: "Soap", kind: "product", price_cents: 2400, tax_class: null },
            { id: "it_cut", name: "Cut", kind: "service", price_cents: 10000, tax_class: null },
            {
                id: "it_plan",
                name: "Plan",
                kind: "subscription",
                price_cents: 5000,
                tax_class: null,
            },
        ]);
        expect(pick(run("BRAND_SQL"), "id", "slug", "province")).toEqual([
            { id: BIZ, slug: "birch", province: "BC" },
        ]);
        db.run("UPDATE items SET online_bookable = 1 WHERE id = 'it_cut'");
        expect(run("BOOKING_PREVIEW_SQL").map((r) => r.id)).toEqual(["it_cut"]);
        expect(pick(run("TEAM_SQL"), "id", "status")).toEqual([
            { id: "st_owner", status: "active" },
            { id: "st_amy", status: "active" },
            { id: "st_new", status: "invited" },
        ]);
        expect(
            pick(
                run("SETUP_PROGRESS_SQL"),
                "province",
                "tax_registered",
                "invites",
                "dismissed_at",
            ),
        ).toEqual([
            { province: "BC", tax_registered: 1, invites: "new@birch.test", dismissed_at: null },
        ]);
    });

    it("keeps device preferences in a local table", () => {
        insert("device_prefs", [{ id: "search.recent", value: '["ann"]' }]);
        expect(run("DEVICE_PREF_SQL", ["search.recent"])).toEqual([{ value: '["ann"]' }]);
    });

    it("reads consent, the broadcast audience and broadcast results", () => {
        const stopOrStart = (id: string, status: string) => ({
            id,
            client_id: "cl_ben",
            status,
            source: "reply",
            phone: "+16045550002",
        });
        scoped("consents", [
            {
                id: "cns_x1",
                client_id: "cl_ben",
                status: "granted",
                source: "form",
                created_at: "2026-06-01T00:00:00Z",
            },
            {
                id: "cns_x2",
                client_id: "cl_ben",
                status: "withdrawn",
                source: "in_person",
                created_at: "2026-06-26T10:15:00Z",
            },
        ]);
        expect(
            pick(
                run("LATEST_CONSENTS_SQL").filter((r) => r.client_id === "cl_ben"),
                "status",
            ),
        ).toEqual([{ status: "withdrawn" }]);
        scoped("consents", [
            { ...stopOrStart("cns_x3", "withdrawn"), created_at: "2026-06-27T08:00:00Z" },
            { ...stopOrStart("cns_x4", "granted"), created_at: "2026-06-28T08:00:00Z" },
        ]);
        // a START lifts the STOP but isn't a yes, so the STOP stays the newest answer to offers
        expect(
            pick(
                run("LATEST_CONSENTS_SQL").filter((r) => r.client_id === "cl_ben"),
                "status",
                "source",
            ),
        ).toEqual([{ status: "withdrawn", source: "reply" }]);
        expect(pick(run("CLIENT_CONSENT_SQL", ["cl_ben"]), "status", "source")).toEqual([
            { status: "withdrawn", source: "reply" },
        ]);
        db.run("DELETE FROM consents WHERE id IN ('cns_x3', 'cns_x4')");
        const reply = (id: string, client: string, status: string, at: string) => ({
            id,
            client_id: client,
            status,
            source: "reply",
            phone: "+16045550001",
            created_at: at,
        });
        scoped("consents", [
            reply("cns_s1", "cl_ann", "withdrawn", "2026-06-20T08:00:00Z"),
            {
                id: "cns_s2",
                client_id: "cl_ann",
                status: "granted",
                source: "in_person",
                created_at: "2026-06-21T08:00:00Z",
            },
        ]);
        expect(run("TEXTS_STOPPED_SQL")).toEqual([
            { client_id: "cl_ann", created_at: "2026-06-20T08:00:00Z" },
        ]);
        expect(run("CLIENT_TEXTS_STOPPED_SQL", ["cl_ann"])).toEqual([
            { created_at: "2026-06-20T08:00:00Z" },
        ]);
        expect(run("CLIENT_TEXTS_STOPPED_SQL", ["cl_ben"])).toEqual([]);
        // the editor reads the number as typed, newest reply first, whoever holds it
        expect(run("NUMBER_REPLY_SQL", ["+16045550001"])).toEqual([
            { status: "withdrawn", created_at: "2026-06-20T08:00:00Z" },
        ]);
        expect(run("NUMBER_REPLY_SQL", ["+16045550002"])).toEqual([]);
        scoped("consents", [reply("cns_s3", "cl_ann", "granted", "2026-06-22T08:00:00Z")]);
        expect(run("TEXTS_STOPPED_SQL")).toEqual([]);
        expect(run("CLIENT_TEXTS_STOPPED_SQL", ["cl_ann"])).toEqual([]);
        expect(pick(run("NUMBER_REPLY_SQL", ["+16045550001"]), "status")).toEqual([
            { status: "granted" },
        ]);
        scoped("consents", [reply("cns_s4", "cl_ann", "withdrawn", "2026-06-23T08:00:00Z")]);
        db.run("UPDATE clients SET phone = '+16045550009' WHERE id = 'cl_ann'");
        expect(run("TEXTS_STOPPED_SQL")).toEqual([]);
        db.run("DELETE FROM consents WHERE id IN ('cns_s1', 'cns_s2', 'cns_s3', 'cns_s4')");
        db.run("UPDATE clients SET phone = '+16045550001' WHERE id = 'cl_ann'");
    });

    it("holds a STOP from a number no client has for whoever takes it, under no client", () => {
        scoped("consents", [
            {
                id: "cns_n1",
                client_id: null,
                status: "withdrawn",
                source: "reply",
                phone: "+16045550077",
                created_at: "2026-06-20T08:00:00Z",
            },
        ]);
        expect(run("LATEST_CONSENTS_SQL").filter((r) => r.client_id === null)).toEqual([]);
        expect(run("NUMBER_REPLY_SQL", ["+16045550077"])).toEqual([
            { status: "withdrawn", created_at: "2026-06-20T08:00:00Z" },
        ]);
        expect(run("TEXTS_STOPPED_SQL").some((r) => r.client_id === "cl_ben")).toBe(false);
        db.run("UPDATE clients SET phone = '+16045550077' WHERE id = 'cl_ben'");
        expect(run("CLIENT_TEXTS_STOPPED_SQL", ["cl_ben"])).toEqual([
            { created_at: "2026-06-20T08:00:00Z" },
        ]);
        db.run("UPDATE clients SET phone = NULL WHERE id = 'cl_ben'");
        db.run("DELETE FROM consents WHERE id = 'cns_n1'");
    });

    it("matches a STOP to a client's number by its digits, as the server reads it", () => {
        const stop = (id: string, phone: string) => ({
            id,
            client_id: "cl_ann",
            status: "withdrawn",
            source: "reply",
            phone,
            created_at: "2026-06-20T08:00:00Z",
        });
        scoped("consents", [
            stop("cns_d1", "+16045550002"),
            stop("cns_d2", "+442079460958"),
            stop("cns_d3", "+5550003"),
        ]);
        const stopped = (phone: string | null): boolean => {
            db.run("UPDATE clients SET phone = ? WHERE id = 'cl_ben'", [phone]);
            return run("TEXTS_STOPPED_SQL").some((r) => r.client_id === "cl_ben");
        };
        for (const phone of [
            "+16045550002",
            "(604) 555-0002",
            " 1 604.555.0002",
            "+1 604 555 0002",
        ])
            expect(stopped(phone)).toBe(true);
        expect(stopped("+44 20 7946 0958")).toBe(true);
        for (const phone of ["555-0003", "6045550003", "+0 604 555 0002", "", null])
            expect(stopped(phone)).toBe(false);
        db.run("UPDATE clients SET phone = NULL WHERE id = 'cl_ben'");
        db.run("DELETE FROM consents WHERE id IN ('cns_d1', 'cns_d2', 'cns_d3')");
    });

    it("reads the broadcast audience and broadcast results", () => {
        expect(run("AUDIENCE_CLIENTS_SQL").map((r) => r.id)).toEqual(["cl_ann", "cl_ben"]);
        scoped("broadcasts", [
            {
                id: "bc_1",
                name: "Promo",
                body: "Sale",
                audience: '{"all":true}',
                status: "sent",
                recipient_count: 1,
                excluded_count: 1,
                created_at: "2026-06-26T09:30:00Z",
            },
        ]);
        scoped("messages", [
            {
                id: "m_bc",
                thread_id: "th_1",
                direction: "out",
                body: "Sale",
                status: "sent",
                broadcast_id: "bc_1",
                created_at: "2026-06-26T09:30:00Z",
            },
        ]);
        expect(
            pick(run("BROADCASTS_SQL"), "id", "delivered_count", "reply_count", "opt_out_count"),
        ).toEqual([{ id: "bc_1", delivered_count: 1, reply_count: 1, opt_out_count: 0 }]);
        db.run("DELETE FROM messages WHERE id = 'm_bc'");
        db.run("DELETE FROM consents WHERE id IN ('cns_x1', 'cns_x2')");
    });

    it("reads the schedule's people, subjects, hours, time off and series", () => {
        scheduleRows();
        const range = ["2027-01-07T00:00:00.000Z", "2027-01-05T00:00:00.000Z"];
        expect(
            pick(
                run("EVENTS_SQL", range),
                "slot_id",
                "booking_id",
                "subject_name",
                "recurrence_id",
                "booked_count",
                "note",
                "reschedule_count",
                "rescheduled_at",
            ),
        ).toEqual([
            {
                slot_id: "ss_c1",
                booking_id: "bk_c1",
                subject_name: "Rex",
                recurrence_id: "sch_1",
                booked_count: 1,
                note: "Nervous",
                reschedule_count: 2,
                rescheduled_at: "2027-01-03T09:00:00Z",
            },
            {
                slot_id: "ss_k",
                booking_id: null,
                subject_name: null,
                recurrence_id: null,
                booked_count: 1,
                note: null,
                reschedule_count: null,
                rescheduled_at: null,
            },
        ]);
        expect(run("WORKING_HOURS_SQL").filter((r) => r.staff_id === "st_cara")).toHaveLength(2);
        expect(
            run("AWAY_SQL", ["2027-02-01T00:00:00.000Z", "2026-12-31T00:00:00.000Z"]).map(
                (r) => r.id,
            ),
        ).toEqual(["av_shut", "av_off"]);
        expect(run("DETAIL_CLIENT_SQL", ["cl_ann"]).map((r) => r.name)).toEqual(["Ann"]);
        expect(run("DETAIL_SUBJECT_SQL", ["bk_c1"]).map((r) => r.name)).toEqual(["Rex"]);
        expect(
            pick(run("DETAIL_NOTES_SQL", ["bk_c1", "cl_ann"]), "id", "pinned", "subject_name"),
        ).toEqual([
            { id: "nt_rex", pinned: 1, subject_name: "Rex" },
            { id: "nt_c", pinned: 1, subject_name: null },
            { id: "nt_b", pinned: null, subject_name: null },
        ]);
        db.run("UPDATE subjects SET deleted_at = ? WHERE id = 'sj_rex'", [TS]);
        expect(run("DETAIL_NOTES_SQL", ["bk_c1", "cl_ann"]).map((r) => r.id)).toEqual([
            "nt_c",
            "nt_b",
        ]);
        db.run("UPDATE subjects SET deleted_at = NULL WHERE id = 'sj_rex'");
        expect(pick(run("DETAIL_SERIES_SQL", ["ss_c2"]), "id", "position")).toEqual([
            { id: "sch_1", position: 2 },
        ]);
        expect(pick(run("DETAIL_ROSTER_SQL", ["ss_k"]), "booking_id", "status")).toEqual([
            { booking_id: "bk_k1", status: "confirmed" },
            { booking_id: "bk_k2", status: "waitlisted" },
        ]);
        expect(pick(run("VISIT_STATS_SQL", ["cl_ann"]), "visits")).toEqual([{ visits: 2 }]);
        expect(run("CLIENT_SUBJECT_OPTIONS_SQL").map((r) => r.id)).toEqual(["sj_rex"]);
        expect(run("BOOKING_START_SQL", ["bk_c1"])).toEqual([
            { starts_at: "2027-01-05T17:00:00Z" },
        ]);
        expect(run("RECURRING_HOURS_SQL", ["st_cara"])).toHaveLength(2);
        expect(
            pick(
                run("SERIES_SQL"),
                "id",
                "item_name",
                "client_name",
                "frequency",
                "interval",
                "count",
                "until",
                "status",
            ),
        ).toEqual([
            {
                id: "sch_1",
                item_name: "Cut",
                client_name: "Ann",
                frequency: "week",
                interval: 2,
                count: 3,
                until: null,
                status: "active",
            },
        ]);
        const visits = run("SERIES_VISITS_SQL");
        expect(
            pick(visits, "slot_id", "recurrence_id", "booking_id", "status", "subject_name"),
        ).toEqual([
            {
                slot_id: "ss_c1",
                recurrence_id: "sch_1",
                booking_id: "bk_c1",
                status: "confirmed",
                subject_name: "Rex",
            },
            {
                slot_id: "ss_c2",
                recurrence_id: "sch_1",
                booking_id: "bk_c2",
                status: "completed",
                subject_name: null,
            },
        ]);
        expect(visits.filter((v) => v.status === "completed")).toHaveLength(1);
    });

    it("tells a waitlist the job closed apart from other canceled class bookings", () => {
        scoped("slots", [
            {
                id: "ss_w",
                item_id: "it_cut",
                staff_id: "st_owner",
                starts_at: "2026-09-01T18:00:00Z",
                ends_at: "2026-09-01T19:00:00Z",
                capacity: 2,
                status: "completed",
            },
        ]);
        const booking = (id: string, extra: Row): Row => ({
            id,
            slot_id: "ss_w",
            starts_at: "2026-09-01T18:00:00Z",
            client_id: "cl_ann",
            status: "canceled",
            deleted_at: null,
            ...extra,
        });
        scoped("bookings", [
            booking("bk_w_closed", { canceled_at: "2026-09-02T07:02:00Z" }),
            booking("bk_w_left", { canceled_at: "2026-08-30T12:00:00Z" }),
            booking("bk_w_seat", {
                confirmed_at: "2026-08-20T12:00:00Z",
                canceled_at: "2026-09-02T07:02:00Z",
            }),
        ]);
        const closed = run("CLIENT_VISITS_SQL", ["cl_ann"]).filter((r) =>
            String(r.id).startsWith("bk_w_"),
        );
        expect(pick(closed, "id", "waitlist_closed")).toEqual([
            { id: "bk_w_closed", waitlist_closed: 1 },
            { id: "bk_w_left", waitlist_closed: 0 },
            { id: "bk_w_seat", waitlist_closed: 0 },
        ]);
    });

    it("reads the services that need a room", () => {
        db.run("DELETE FROM items");
        scoped("items", [
            {
                id: "it_massage",
                kind: "service",
                name: "Massage",
                price_cents: 9000,
                currency: "CAD",
                active: 1,
                resource_ids: '["rs_room1"]',
            },
            {
                id: "it_old",
                kind: "service",
                name: "Old",
                price_cents: 9000,
                currency: "CAD",
                active: 0,
                resource_ids: '["rs_room1"]',
            },
            {
                id: "it_nail",
                kind: "service",
                name: "Nails",
                price_cents: 4000,
                currency: "CAD",
                active: 1,
                resource_ids: "[]",
            },
        ]);
        expect(run("RESOURCE_USERS_SQL")).toEqual([{ resource_id: "rs_room1", name: "Massage" }]);
    });

    it("knows whether the business offers classes", () => {
        expect(run("OFFERS_CLASSES_SQL")).toEqual([{ offers: 1 }]);
        db.run("DELETE FROM items");
        db.run("DELETE FROM slots");
        scoped("items", [
            { id: "it_cut", kind: "service", name: "Cut", price_cents: 4000, currency: "CAD" },
        ]);
        expect(run("OFFERS_CLASSES_SQL")).toEqual([{ offers: 0 }]);
        scoped("items", [
            { id: "it_yoga", kind: "class", name: "Yoga", price_cents: 2000, currency: "CAD" },
        ]);
        expect(run("OFFERS_CLASSES_SQL")).toEqual([{ offers: 1 }]);
    });

    it("reads programs, their days and who holds a seat, one per sibling", () => {
        scheduleRows();
        scoped("items", [
            {
                id: "it_camp",
                kind: "class",
                name: "Camp",
                price_cents: 30000,
                currency: "CAD",
                capacity: 4,
                session_count: 2,
                active: 1,
            },
        ]);
        scoped("subjects", [
            { id: "sj_luna", client_id: "cl_ann", name: "Luna", attributes: null },
        ]);
        scoped("recurrences", [
            {
                id: "sch_camp",
                item_id: "it_camp",
                staff_id: "st_cara",
                client_id: null,
                frequency: "week",
                interval: 1,
                count: 2,
                status: "active",
            },
        ]);
        const day = (id: string, date: string): Row => ({
            id,
            item_id: "it_camp",
            staff_id: "st_cara",
            recurrence_id: "sch_camp",
            starts_at: `${date}T14:00:00Z`,
            ends_at: `${date}T20:00:00Z`,
            capacity: 4,
            status: "scheduled",
        });
        scoped("slots", [day("ss_camp1", "2027-01-11"), day("ss_camp2", "2027-01-12")]);
        const seat = (id: string, slot: string, subject: string, price: number): Row => ({
            id,
            slot_id: slot,
            starts_at: slot === "ss_camp1" ? "2027-01-11T14:00:00Z" : "2027-01-12T14:00:00Z",
            staff_id: "st_cara",
            client_id: "cl_ann",
            subject_id: subject,
            status: "confirmed",
            source: "manual",
            price_cents: price,
            deposit_status: "none",
            deleted_at: null,
        });
        scoped("bookings", [
            seat("bk_camp_rex1", "ss_camp1", "sj_rex", 30000),
            seat("bk_camp_rex2", "ss_camp2", "sj_rex", 0),
            seat("bk_camp_luna1", "ss_camp1", "sj_luna", 30000),
        ]);
        expect(pick(run("PROGRAMS_SQL"), "id", "session_count")).toEqual([
            { id: "sch_camp", session_count: 2 },
        ]);
        expect(pick(run("PROGRAM_DAYS_SQL"), "slot_id", "recurrence_id")).toEqual([
            { slot_id: "ss_camp1", recurrence_id: "sch_camp" },
            { slot_id: "ss_camp2", recurrence_id: "sch_camp" },
        ]);
        expect(pick(run("PROGRAM_SEATS_SQL"), "booking_id", "subject_name")).toEqual([
            { booking_id: "bk_camp_luna1", subject_name: "Luna" },
            { booking_id: "bk_camp_rex1", subject_name: "Rex" },
            { booking_id: "bk_camp_rex2", subject_name: "Rex" },
        ]);
        expect(
            pick(
                run("CLASS_SESSIONS_SQL", ["2027-01-11T00:00:00.000Z", "2027-01-13T00:00:00.000Z"]),
                "slot_id",
                "program_id",
            ),
        ).toEqual([
            { slot_id: "ss_camp1", program_id: "sch_camp" },
            { slot_id: "ss_camp2", program_id: "sch_camp" },
        ]);
        expect(pick(run("CLASS_CLIENTS_SQL"), "id", "subject_name")).toEqual([
            { id: "cl_ann", subject_name: "Luna" },
            { id: "cl_ann", subject_name: "Rex" },
            { id: "cl_ben", subject_name: null },
        ]);
    });

    it("reads class rosters, reminders and add-on offers", () => {
        scheduleRows();
        expect(
            pick(
                run("CLASS_SESSIONS_SQL", ["2027-01-01T00:00:00.000Z", "2027-02-01T00:00:00.000Z"]),
                "slot_id",
                "capacity",
                "item_name",
            ),
        ).toEqual([{ slot_id: "ss_k", capacity: 2, item_name: "Cut" }]);
        expect(
            run("CLASS_SESSIONS_SQL", ["2027-01-07T00:00:00.000Z", "2027-02-01T00:00:00.000Z"]),
        ).toEqual([]);
        const roster = run("CLASS_ROSTER_SQL", [
            "2027-01-01T00:00:00.000Z",
            "2027-02-01T00:00:00.000Z",
        ]);
        expect(pick(roster, "booking_id", "slot_id", "status", "subject_name")).toEqual([
            { booking_id: "bk_k1", slot_id: "ss_k", status: "confirmed", subject_name: "Rex" },
            { booking_id: "bk_k2", slot_id: "ss_k", status: "waitlisted", subject_name: null },
        ]);
        expect(roster.filter((r) => r.status === "confirmed")).toHaveLength(1);
        expect(roster.filter((r) => r.status === "waitlisted")).toHaveLength(1);
        const pickups = JSON.stringify({ pickups: [{ name: "Ngozi Nwosu", relation: "Gran" }] });
        db.run("UPDATE subjects SET attributes = ? WHERE id = 'sj_rex'", [pickups]);
        const withPickups = run("CLASS_ROSTER_SQL", [
            "2027-01-01T00:00:00.000Z",
            "2027-02-01T00:00:00.000Z",
        ]);
        expect(pick(withPickups, "booking_id", "subject_attributes")).toEqual([
            { booking_id: "bk_k1", subject_attributes: pickups },
            { booking_id: "bk_k2", subject_attributes: null },
        ]);
        expect(
            pick(
                run("AGENDA_SQL", ["2027-01-06T00:00:00.000Z", "2027-01-05T00:00:00.000Z"]),
                "booking_id",
                "subject_attributes",
            ),
        ).toEqual([{ booking_id: "bk_c1", subject_attributes: pickups }]);
        expect(
            run("CLASS_ROSTER_SQL", ["2027-01-07T00:00:00.000Z", "2027-02-01T00:00:00.000Z"]),
        ).toEqual([]);
        expect(pick(run("CLASS_CLIENTS_SQL"), "id", "subject_name")).toEqual([
            { id: "cl_ann", subject_name: "Rex" },
            { id: "cl_ben", subject_name: null },
        ]);
        expect(run("REMINDERS_SENT_SQL", ["2027-01-01T00:00:00.000Z"])).toEqual([{ sent: 1 }]);
        insert("items", [
            {
                id: "it_brush",
                business_id: BIZ,
                kind: "product",
                name: "Brush",
                price_cents: 1500,
                active: 1,
                addon: 1,
                addon_for: '["it_cut"]',
                track_stock: 0,
            },
        ]);
        insert("addons", [
            {
                id: "ba_c1",
                business_id: BIZ,
                booking_id: "bk_c1",
                item_id: "it_brush",
                description: "Brush",
                quantity: 1,
                unit_amount_cents: 1500,
            },
        ]);
        expect(
            pick(run("ADDON_PRODUCTS_SQL", ["2026-01-01T00:00:00Z"]), "id", "addon", "attached"),
        ).toEqual([
            { id: "it_brush", addon: 1, attached: 1 },
            { id: "it_soap", addon: null, attached: 1 },
        ]);
        expect(run("ONLINE_BOOKINGS_SQL", ["2026-01-01T00:00:00Z"])).toEqual([{ n: 2 }]);
        expect(run("ADDON_SERVICES_SQL").map((r) => r.id)).toEqual(["it_cut"]);
        expect(run("ADDON_CHOICES_SQL")).toEqual([
            {
                id: "it_brush",
                name: "Brush",
                price_cents: 1500,
                duration_min: null,
                addon_for: '["it_cut"]',
            },
        ]);
    });

    it("totals a sale with line and sale discounts, a tip and a partial refund", () => {
        scoped("orders", [
            {
                id: "ord_disc",
                number: 42,
                client_id: "cl_ann",
                staff_id: "st_amy",
                status: "open",
                currency: "CAD",
                subtotal_cents: 14800,
                tax_total_cents: 0,
                total_cents: 12420,
                source: "pos",
                discount_kind: "percent",
                discount_value: 1000,
                discount_reason: "Loyalty",
                created_at: "2026-06-26T15:00:00Z",
            },
        ]);
        scoped("lines", [
            {
                id: "ln_d1",
                order_id: "ord_disc",
                description: "Cut",
                item_id: "it_cut",
                quantity: 1,
                unit_amount_cents: 10000,
                amount_cents: 10000,
                discount_cents: 1000,
                sale_discount_cents: 900,
                discount_kind: "amount",
                discount_value: 1000,
                discount_reason: "Regular",
                position: 0,
            },
            {
                id: "ln_d2",
                order_id: "ord_disc",
                description: "Soap",
                item_id: "it_soap",
                quantity: 2,
                unit_amount_cents: 2400,
                amount_cents: 4800,
                discount_cents: 0,
                sale_discount_cents: 480,
                position: 1,
            },
        ]);
        scoped("payments", [
            {
                id: "pay_d",
                client_id: "cl_ann",
                kind: "payment",
                order_id: "ord_disc",
                amount_cents: 13920,
                tip_cents: 1500,
                currency: "CAD",
                method: "card",
                provider: "stripe",
                status: "succeeded",
                paid_at: "2026-06-26T15:05:00Z",
            },
            {
                id: "pay_dr",
                client_id: "cl_ann",
                kind: "refund",
                parent_payment_id: "pay_d",
                order_id: "ord_disc",
                amount_cents: 2000,
                currency: "CAD",
                method: "card",
                provider: "stripe",
                status: "succeeded",
                paid_at: "2026-06-26T16:00:00Z",
            },
        ]);
        const sale = { subject_type: "order", subject_id: "ord_disc" };
        journal(
            "j_d",
            "payment",
            "payment:pay_d",
            [
                ["a_stripe", 13920],
                ["a_rev", -12420],
                ["a_pay_amy", -1500],
            ],
            { ...sale, source_type: "payment", source_id: "pay_d" },
        );
        journal(
            "j_dr",
            "refund",
            "refund:pay_dr",
            [
                ["a_stripe", -2000],
                ["a_rev", 2000],
            ],
            { ...sale, source_type: "payment", source_id: "pay_dr" },
        );

        const row = run("SALES_SQL").find((r) => r.id === "ord_disc");
        expect(
            pick(
                [row ?? {}],
                "status",
                "total_cents",
                "tip_cents",
                "discount_cents",
                "refunded_cents",
                "item_count",
                "methods",
                "summary",
                "client_name",
            ),
        ).toEqual([
            {
                status: "paid",
                total_cents: 12420,
                tip_cents: 1500,
                discount_cents: 2380,
                refunded_cents: 2000,
                item_count: 3,
                methods: "card",
                summary: "Cut, 2 × Soap",
                client_name: "Ann",
            },
        ]);
        expect(
            pick(
                run("SALE_RECORD_SQL", ["ord_disc"]),
                "number",
                "total_cents",
                "discount_kind",
                "discount_value",
                "discount_reason",
                "status",
            ),
        ).toEqual([
            {
                number: 42,
                total_cents: 12420,
                discount_kind: "percent",
                discount_value: 1000,
                discount_reason: "Loyalty",
                status: "paid",
            },
        ]);
        expect(
            pick(
                run("SALE_LINES_SQL", ["ord_disc"]),
                "id",
                "quantity",
                "amount_cents",
                "discount_kind",
                "discount_value",
                "item_kind",
            ),
        ).toEqual([
            {
                id: "ln_d1",
                quantity: 1,
                amount_cents: 10000,
                discount_kind: "amount",
                discount_value: 1000,
                item_kind: "service",
            },
            {
                id: "ln_d2",
                quantity: 2,
                amount_cents: 4800,
                discount_kind: null,
                discount_value: null,
                item_kind: "product",
            },
        ]);
        expect(
            pick(
                run("SALE_PAYMENTS_SQL", ["ord_disc"]),
                "id",
                "kind",
                "amount_cents",
                "tip_cents",
                "parent_payment_id",
            ),
        ).toEqual([
            {
                id: "pay_d",
                kind: "payment",
                amount_cents: 13920,
                tip_cents: 1500,
                parent_payment_id: null,
            },
            {
                id: "pay_dr",
                kind: "refund",
                amount_cents: 2000,
                tip_cents: null,
                parent_payment_id: "pay_d",
            },
        ]);

        db.run("DELETE FROM entries WHERE journal_id IN ('j_d', 'j_dr')");
        db.run("DELETE FROM payments WHERE id IN ('pay_d', 'pay_dr')");
        db.run("DELETE FROM lines WHERE order_id = 'ord_disc'");
        db.run("DELETE FROM orders WHERE id = 'ord_disc'");
        expect(run("SALES_SQL").map((r) => r.id)).not.toContain("ord_disc");
    });

    it("lists the stranded visits that are still live, in time order", () => {
        expect(run("STRANDED_SQL", [JSON.stringify(["bk_4", "bk_1", "bk_gone"])])).toEqual([
            {
                id: "bk_4",
                starts_at: "2026-07-10T09:00:00Z",
                ends_at: "2026-07-10T10:00:00Z",
                client_name: "ben",
            },
        ]);
        expect(run("STRANDED_SQL", ["[]"])).toEqual([]);
    });
});

describe("assistant queries", () => {
    const STEPS = JSON.stringify([{ route: "POST /v1/messages", body: {}, result: null }]);

    it("reads each playbook proposal with its subject's facts, and leaves out the chat's", () => {
        insert("users", [{ id: "us_owner", name: "Hannah" }]);
        scoped("proposals", [
            {
                id: "prp_reply",
                subject_type: "thread",
                subject_id: "th_1",
                status: "open",
                steps: STEPS,
                created_at: "2026-06-26T10:45:00Z",
            },
            {
                id: "prp_follow",
                subject_type: "invoice",
                subject_id: "inv_1",
                status: "approved",
                decided_by: "us_owner",
                steps: STEPS,
                created_at: "2026-06-27T09:00:00Z",
            },
            {
                id: "prp_chat",
                subject_type: "client",
                subject_id: "cl_ann",
                conversation_id: "cnv_1",
                status: "open",
                steps: STEPS,
                created_at: "2026-06-27T09:00:00Z",
            },
        ]);
        expect(
            pick(
                run("PROPOSALS_SQL", [NOW_ISO]),
                "id",
                "subject_found",
                "client_name",
                "last_message_at",
                "last_inbound_body",
                "invoice_number",
                "invoice_owed_cents",
                "decided_by_name",
            ),
        ).toEqual([
            {
                id: "prp_reply",
                subject_found: "th_1",
                client_name: "Ann",
                last_message_at: "2026-06-26T11:00:00Z",
                last_inbound_body: "See you soon",
                invoice_number: null,
                invoice_owed_cents: 0,
                decided_by_name: null,
            },
            {
                id: "prp_follow",
                subject_found: "inv_1",
                client_name: "Ann",
                last_message_at: null,
                last_inbound_body: null,
                invoice_number: 7,
                invoice_owed_cents: 6200,
                decided_by_name: "Hannah",
            },
        ]);
    });

    it("reads the visit, agreement, texts and receipt behind dispute evidence, and the next visit", () => {
        scoped("signatures", [
            {
                id: "sig_old",
                contract_id: "con_1",
                client_id: "cl_ann",
                status: "signed",
                signed_at: "2026-05-01T12:00:00Z",
            },
            {
                id: "sig_new",
                contract_id: "con_1",
                client_id: "cl_ann",
                status: "signed",
                signed_at: "2026-06-01T12:00:00Z",
            },
            { id: "sig_open", contract_id: "con_1", client_id: "cl_ann", status: "pending" },
        ]);
        db.run("UPDATE bookings SET checked_in_at = '2026-06-20T17:00:00Z' WHERE id = 'bk_1'");
        db.run("UPDATE bookings SET starts_at = '2026-06-30T17:00:00Z' WHERE id = 'bk_4'");
        db.run("UPDATE bookings SET client_id = 'cl_ann' WHERE id = 'bk_4'");
        scoped("proposals", [
            {
                id: "prp_evidence",
                subject_type: "payment",
                subject_id: "pay_1",
                status: "open",
                steps: STEPS,
                created_at: "2026-06-27T09:00:00Z",
            },
            {
                id: "prp_follow",
                subject_type: "invoice",
                subject_id: "inv_1",
                status: "open",
                steps: STEPS,
                created_at: "2026-06-27T10:00:00Z",
            },
        ]);
        const columns = [
            "id",
            "visit_id",
            "visit_checked_in_at",
            "receipt_invoice_id",
            "receipt_number",
            "agreement_id",
            "client_thread_id",
            "next_visit_at",
        ] as const;
        expect(pick(run("PROPOSALS_SQL", [NOW_ISO]), ...columns)).toEqual([
            {
                id: "prp_evidence",
                visit_id: "bk_1",
                visit_checked_in_at: "2026-06-20T17:00:00Z",
                receipt_invoice_id: "inv_1",
                receipt_number: 7,
                agreement_id: "sig_new",
                client_thread_id: "th_1",
                next_visit_at: "2026-06-30T17:00:00Z",
            },
            {
                id: "prp_follow",
                visit_id: "bk_1",
                visit_checked_in_at: "2026-06-20T17:00:00Z",
                receipt_invoice_id: null,
                receipt_number: null,
                agreement_id: "sig_new",
                client_thread_id: "th_1",
                next_visit_at: "2026-06-30T17:00:00Z",
            },
        ]);
        expect(run("PROPOSALS_SQL", ["2026-07-01T00:00:00Z"])[0]?.next_visit_at).toBeNull();
    });

    it("dates a reply's thread by its texts with the client, never by a broadcast", () => {
        scoped("proposals", [
            {
                id: "prp_reply",
                subject_type: "thread",
                subject_id: "th_1",
                status: "open",
                steps: STEPS,
                created_at: "2026-06-26T11:00:00Z",
            },
        ]);
        scoped("messages", [
            {
                id: "m_holiday",
                thread_id: "th_1",
                direction: "out",
                body: "Closed Monday",
                status: "sent",
                broadcast_id: "bc_1",
                created_at: "2026-06-26T12:00:00Z",
            },
        ]);
        expect(pick(run("PROPOSALS_SQL", [NOW_ISO]), "id", "last_message_at")).toEqual([
            { id: "prp_reply", last_message_at: "2026-06-26T11:00:00Z" },
        ]);
    });

    it("dates a reply's thread by its texts with the client, never by a class message", () => {
        scoped("proposals", [
            {
                id: "prp_reply",
                subject_type: "thread",
                subject_id: "th_1",
                status: "open",
                steps: STEPS,
                created_at: "2026-06-26T11:00:00Z",
            },
        ]);
        scoped("messages", [
            {
                id: "m_class",
                thread_id: "th_1",
                direction: "out",
                body: "Bring a mat",
                status: "sent",
                slot_id: "sl_1",
                created_at: "2026-06-26T12:00:00Z",
            },
        ]);
        expect(pick(run("PROPOSALS_SQL", [NOW_ISO]), "id", "last_message_at")).toEqual([
            { id: "prp_reply", last_message_at: "2026-06-26T11:00:00Z" },
        ]);
    });

    it("marks a proposal whose subject is gone", () => {
        scoped("proposals", [
            {
                id: "prp_gone",
                subject_type: "payment",
                subject_id: "pay_gone",
                status: "open",
                steps: STEPS,
            },
        ]);
        expect(pick(run("PROPOSALS_SQL", [NOW_ISO]), "id", "subject_found", "client_id")).toEqual([
            { id: "prp_gone", subject_found: null, client_id: null },
        ]);
    });

    it("names the clients and catalog items a step refers to", () => {
        const names = run("STEP_NAMES_SQL");
        expect(names).toContainEqual({ kind: "client", id: "cl_ann", name: "Ann" });
        expect(names).toContainEqual({ kind: "item", id: "it_cut", name: "Cut" });
    });

    it("places the threads and payments a chat links to", () => {
        const places = run("RECORD_PLACES_SQL", [JSON.stringify(["th_1", "pay_1", "th_gone"])]);
        expect(places).toEqual([
            { id: "th_1", client_id: "cl_ann", invoice_id: null, dispute_status: null },
            { id: "pay_1", client_id: "cl_ann", invoice_id: "inv_1", dispute_status: null },
        ]);
    });

    it("reads whether the owner turned the assistant on", () => {
        expect(run("ASSISTANT_SQL")).toEqual([{ id: BIZ, assistant_enabled: null }]);
        db.run("UPDATE businesses SET assistant_enabled = 1");
        expect(run("ASSISTANT_SQL")).toEqual([{ id: BIZ, assistant_enabled: 1 }]);
    });

    it("lists business and personal memories, and no record's notes", () => {
        scoped("notes", [
            { id: "nt_biz", parent_type: "business", parent_id: BIZ, body: "No Sundays" },
            { id: "nt_me", parent_type: "user", parent_id: "us_owner", body: "Keep it short" },
        ]);
        expect(pick(run("MEMORIES_SQL"), "id", "parent_type", "body")).toEqual([
            { id: "nt_biz", parent_type: "business", body: "No Sundays" },
            { id: "nt_me", parent_type: "user", body: "Keep it short" },
        ]);
    });

    it("reads a visit's check-in and its member for wrap-up", () => {
        db.run("UPDATE bookings SET checked_in_at = '2026-07-10T09:05:00Z' WHERE id = 'bk_4'");
        expect(run("WRAP_UP_VISIT_SQL", ["bk_4"])).toEqual([
            {
                id: "bk_4",
                staff_id: "st_owner",
                checked_in_at: "2026-07-10T09:05:00Z",
                status: "confirmed",
            },
        ]);
        db.run("UPDATE bookings SET deleted_at = '2026-07-10T10:00:00Z' WHERE id = 'bk_4'");
        expect(run("WRAP_UP_VISIT_SQL", ["bk_4"])).toEqual([]);
    });
});

it("runs every exported query in this file", ({ task }) => {
    const tests = task.file.tasks.flatMap((t) => (t.type === "suite" ? t.tasks : [t]));
    if (tests.some((test) => test.mode !== "run")) return; // a filtered run skips the check
    const exported = Object.keys(core).filter((k) => k.endsWith("_SQL"));
    expect(exported.filter((k) => !SQL_COVERED.has(k))).toEqual([]);
});
