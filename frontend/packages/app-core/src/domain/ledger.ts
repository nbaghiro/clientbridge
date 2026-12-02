// Money figures derived from the synced ledger; a replica without it (staff) reads NULL or zero.

const CASH_CATEGORIES = "('stripe', 'bank', 'cash')";

/** Net of one account category's legs booked against an entity, e.g. an invoice's receivable. */
export function subjectNetSql(category: string, subjectType: string, idExpr: string): string {
    return `(SELECT SUM(le.amount_cents) FROM entries le
        JOIN accounts la ON la.id = le.account_id
        WHERE la.category = '${category}' AND le.subject_type = '${subjectType}' AND le.subject_id = ${idExpr}
          AND ${settledSql("le")})`;
}

/** Dispute legs count against a document only once the dispute is lost. */
export function settledSql(alias: string): string {
    return `(${alias}.event <> 'dispute' OR EXISTS (SELECT 1 FROM entries sl
        WHERE sl.source_type = 'payment' AND sl.source_id = ${alias}.source_id
          AND sl.event = 'dispute' AND sl.ref LIKE 'dispute:%:lost'))`;
}

/** Cash collected for an entity, net of refunds and of lost disputes. */
export function collectedSql(subjectType: string, idExpr: string): string {
    return `COALESCE((SELECT SUM(le.amount_cents) FROM entries le
        JOIN accounts la ON la.id = le.account_id
        WHERE la.category IN ${CASH_CATEGORIES} AND le.event IN ('payment', 'refund', 'dispute')
          AND le.subject_type = '${subjectType}' AND le.subject_id = ${idExpr} AND ${settledSql("le")}), 0)`;
}

/** A client's lifetime value: cash collected on payments they made, net of refunds and lost disputes. */
export function clientValueSql(clientIdExpr: string): string {
    return `(SELECT SUM(le.amount_cents) FROM entries le
        JOIN accounts la ON la.id = le.account_id
        JOIN payments lp ON lp.id = le.source_id
        WHERE la.category IN ${CASH_CATEGORIES} AND le.event IN ('payment', 'refund', 'dispute')
          AND lp.client_id = ${clientIdExpr} AND ${settledSql("le")})`;
}

/** What a client still owes; an open dispute's receivable legs are the bank's case, not a debt. */
export function clientOwedSql(clientIdExpr: string, currency: string): string {
    return `((SELECT SUM(oa.balance_cents) FROM accounts oa WHERE oa.owner_type = 'client'
          AND oa.owner_id = ${clientIdExpr} AND oa.category = 'receivable'
          AND oa.currency = '${currency}')
      - COALESCE((SELECT SUM(de.amount_cents) FROM payments dp
          JOIN entries de ON de.source_type = 'payment' AND de.source_id = dp.id
          JOIN accounts da ON da.id = de.account_id
          WHERE dp.client_id = ${clientIdExpr} AND dp.dispute_status IN ('needs_response', 'under_review')
            AND de.event = 'dispute' AND da.category = 'receivable' AND da.currency = '${currency}'), 0))`;
}

/** The liability still owed on an entity's own account (a gift card's spendable balance). */
export function ownedLiabilitySql(ownerType: string, category: string, idExpr: string): string {
    return `COALESCE(-(SELECT la.balance_cents FROM accounts la
        WHERE la.owner_type = '${ownerType}' AND la.owner_id = ${idExpr} AND la.category = '${category}'), 0)`;
}

/** An invoice stores draft/sent/void; how far a sent one is paid is read off the ledger. */
export function invoiceStatusSql(alias: string): string {
    const paid = collectedSql("invoice", `${alias}.id`);
    const owed = `COALESCE(${subjectNetSql("receivable", "invoice", `${alias}.id`)}, 0)`;
    // a visit deposit applied to the invoice, and not taken back, pays part of it
    const applied = `COALESCE(-(SELECT SUM(le.amount_cents) FROM entries le
        JOIN accounts la ON la.id = le.account_id
        WHERE la.category = 'receivable' AND le.subject_type = 'invoice' AND le.subject_id = ${alias}.id
          AND le.ref LIKE 'application:%' AND ${settledSql("le")}), 0)`;
    return `CASE
        WHEN ${alias}.status IN ('draft', 'void') THEN ${alias}.status
        WHEN ${paid} <= 0 AND ${refundedSql("invoice", `${alias}.id`)} AND ${owed} <= 0 THEN 'refunded'
        WHEN ${owed} <= 0 THEN 'paid'
        WHEN ${alias}.overdue_notified_at IS NOT NULL THEN 'overdue'
        WHEN ${paid} > 0 OR ${applied} > 0 THEN 'partial'
        ELSE 'sent' END`;
}

/** Gift card balance spent on a sale, net of what a refund or void put back on the card. */
export function giftCardAppliedSql(idExpr: string): string {
    return `COALESCE((SELECT SUM(le.amount_cents) FROM entries le
        JOIN accounts la ON la.id = le.account_id
        WHERE la.category = 'gift_card' AND le.source_type = 'order' AND le.source_id = ${idExpr}), 0)`;
}

/** An order stores open/void; whether it is paid or refunded is read off the ledger. */
export function orderStatusSql(alias: string): string {
    const paid = collectedSql("order", `${alias}.id`);
    // a visit deposit the sale's payment applied counts toward it; its legs belong to the booking
    const covered = `(${paid} + COALESCE((SELECT SUM(le.amount_cents) FROM entries le
        JOIN accounts la ON la.id = le.account_id JOIN payments lp ON lp.id = le.source_id
        WHERE la.category = 'deposit' AND le.event = 'payment' AND le.source_type = 'payment'
          AND lp.order_id = ${alias}.id), 0) + ${giftCardAppliedSql(`${alias}.id`)})`;
    const refunded = refundedSql("order", `${alias}.id`);
    return `CASE
        WHEN ${alias}.status = 'void' THEN 'void'
        WHEN ${paid} <= 0 AND ${refunded} THEN 'refunded'
        WHEN ${covered} > 0 AND (${covered} >= ${alias}.total_cents OR ${refunded}) THEN 'paid'
        ELSE 'open' END`;
}

/** Sessions used on a package: one consumption journal each. */
export function sessionsUsedSql(idExpr: string): string {
    return `(SELECT COUNT(DISTINCT le.journal_id) FROM entries le
        WHERE le.event = 'consumption' AND le.subject_type = 'package' AND le.subject_id = ${idExpr})`;
}

function refundedSql(subjectType: string, idExpr: string): string {
    return `EXISTS (SELECT 1 FROM entries le JOIN accounts la ON la.id = le.account_id
        WHERE la.category IN ${CASH_CATEGORIES} AND le.event IN ('refund', 'dispute')
          AND le.subject_type = '${subjectType}' AND le.subject_id = ${idExpr} AND ${settledSql("le")})`;
}
