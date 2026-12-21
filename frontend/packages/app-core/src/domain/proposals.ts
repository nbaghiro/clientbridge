import { createContext, useContext, useMemo, useState } from "react";

import { type ApiLike, failureMessage } from "../api";
import {
    addDays,
    combineDayAndTime,
    daysUntil,
    formatDayTime,
    formatMonthDay,
    formatWeekdayTime,
    parseTimestamp,
    relativeDayTime,
    useBusinessZone,
    utcSql,
} from "../datetime";
import { BUSINESS_CURRENCY, formatMoney, formatParts } from "../format";
import { useAsyncAction, useBusinessQuery as useQuery, useNow } from "../hooks";
import type { IconName } from "../icons";
import { strings } from "../strings";
import type { ChangeCardProps, ChangeStep, Intent } from "../ui";
import { subjectNetSql } from "./ledger";
import { markThreadRead } from "./messaging";
import type { ShellTarget } from "./navigation";
import { useOnline } from "./sync";

type Schemas = import("@clientbridge/api-client").components["schemas"];
export type ProposalOut = Schemas["ProposalOut"];
type ApprovalOut = Schemas["ApprovalOut"];

type ProposalKind = "reply" | "question" | "follow_up" | "dispute_evidence" | "chat";
type ProposalStatus = ProposalOut["status"];
type SubjectType = NonNullable<ProposalOut["subject_type"]>;

// a memory's length on the server; an answered question is kept as one, with its question
export const MEMORY_CHARS = 300;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
// how long a playbook's proposal stays useful; dispute evidence lasts until the bank's date
const LIFETIMES: Partial<Record<ProposalKind, number>> = {
    reply: 3 * DAY,
    question: 3 * DAY,
    follow_up: 7 * DAY,
};

// Playbook proposals with their subject's facts and visit; ?1 is now, for the client's next visit.
export const PROPOSALS_SQL = `
SELECT p.id, p.subject_type, p.subject_id, p.status, p.steps, p.snoozed_until, p.decided_by,
       u.name AS decided_by_name, p.created_at, p.updated_at,
       CASE p.subject_type
            WHEN 'thread' THEN t.id WHEN 'invoice' THEN i.id WHEN 'payment' THEN pay.id
            WHEN 'booking' THEN b.id WHEN 'client' THEN sc.id END AS subject_found,
       c.id AS client_id, c.name AS client_name,
       i.number AS invoice_number, i.due_at AS invoice_due_at, i.overdue_notified_at,
       COALESCE(${subjectNetSql("receivable", "invoice", "i.id")}, 0) AS invoice_owed_cents,
       i.currency AS invoice_currency,
       pay.amount_cents AS payment_cents, pay.currency AS payment_currency,
       pay.dispute_respond_by,
       CASE p.subject_type
            WHEN 'invoice' THEN i.updated_at WHEN 'payment' THEN pay.updated_at
            WHEN 'booking' THEN b.updated_at WHEN 'client' THEN sc.updated_at END
           AS subject_updated_at,
       (SELECT MAX(m.created_at) FROM messages m
        WHERE m.thread_id = t.id AND m.broadcast_id IS NULL AND m.slot_id IS NULL)
           AS last_message_at,
       (SELECT m.created_at FROM messages m WHERE m.thread_id = t.id AND m.direction = 'in'
        ORDER BY m.created_at DESC LIMIT 1) AS last_inbound_at,
       (SELECT m.body FROM messages m WHERE m.thread_id = t.id AND m.direction = 'in'
        ORDER BY m.created_at DESC LIMIT 1) AS last_inbound_body,
       v.id AS visit_id, v.checked_in_at AS visit_checked_in_at,
       v.completed_at AS visit_completed_at,
       pay.invoice_id AS receipt_invoice_id, pi.number AS receipt_number,
       (SELECT sg.id FROM signatures sg WHERE sg.client_id = c.id AND sg.status = 'signed'
        ORDER BY sg.signed_at DESC LIMIT 1) AS agreement_id,
       (SELECT th.id FROM threads th WHERE th.client_id = c.id LIMIT 1) AS client_thread_id,
       (SELECT nv.starts_at FROM bookings nv
        WHERE nv.client_id = c.id AND nv.deleted_at IS NULL AND nv.status IN ('pending', 'confirmed')
          AND ${utcSql("nv.starts_at")} > datetime(?1)
        ORDER BY ${utcSql("nv.starts_at")} LIMIT 1) AS next_visit_at
FROM proposals p
LEFT JOIN threads t ON p.subject_type = 'thread' AND t.id = p.subject_id
LEFT JOIN invoices i ON p.subject_type = 'invoice' AND i.id = p.subject_id
LEFT JOIN payments pay ON p.subject_type = 'payment' AND pay.id = p.subject_id
LEFT JOIN bookings b ON p.subject_type = 'booking' AND b.id = p.subject_id AND b.deleted_at IS NULL
LEFT JOIN clients sc ON p.subject_type = 'client' AND sc.id = p.subject_id
    AND sc.deleted_at IS NULL
LEFT JOIN clients c ON c.id = COALESCE(t.client_id, i.client_id, pay.client_id, b.client_id, sc.id)
LEFT JOIN invoices pi ON pi.id = pay.invoice_id
LEFT JOIN bookings v ON v.deleted_at IS NULL AND v.id = COALESCE(b.id, pay.booking_id,
    (SELECT vb.id FROM bookings vb WHERE vb.deleted_at IS NULL
        AND vb.invoice_id = COALESCE(i.id, pay.invoice_id)
        ORDER BY ${utcSql("vb.starts_at")} LIMIT 1))
LEFT JOIN users u ON u.id = p.decided_by
WHERE p.conversation_id IS NULL
ORDER BY p.created_at`;

// The names a step's body refers to by id: its client and catalog items.
export const STEP_NAMES_SQL = `
SELECT 'client' AS kind, id, name FROM clients
UNION ALL SELECT 'item' AS kind, id, name FROM items`;

export interface ProposalRow {
    id: string;
    subject_type: string | null;
    subject_id: string | null;
    status: string;
    steps: string;
    snoozed_until: string | null;
    decided_by: string | null;
    decided_by_name: string | null;
    created_at: string;
    updated_at: string;
    subject_found: string | null;
    client_id: string | null;
    client_name: string | null;
    invoice_number: number | null;
    invoice_due_at: string | null;
    overdue_notified_at: string | null;
    invoice_owed_cents: number;
    invoice_currency: string | null;
    payment_cents: number | null;
    payment_currency: string | null;
    dispute_respond_by: string | null;
    subject_updated_at: string | null;
    last_message_at: string | null;
    last_inbound_at: string | null;
    last_inbound_body: string | null;
    visit_id: string | null;
    visit_checked_in_at: string | null;
    visit_completed_at: string | null;
    receipt_invoice_id: string | null;
    receipt_number: number | null;
    agreement_id: string | null;
    client_thread_id: string | null;
    next_visit_at: string | null;
}

export interface StepNames {
    clients: ReadonlyMap<string, string>;
    items: ReadonlyMap<string, string>;
}

const NO_NAMES: StepNames = { clients: new Map(), items: new Map() };

interface StepData {
    route: string;
    body: Record<string, unknown>;
    result: { status?: unknown; error?: unknown; running?: unknown } | null;
    question: string | null;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
    v !== null && typeof v === "object" && !Array.isArray(v);

/** The stored steps, from the replica's JSON text or an API response. */
export function parseSteps(raw: string | readonly unknown[]): StepData[] {
    let list: unknown = raw;
    if (typeof raw === "string") {
        try {
            list = JSON.parse(raw);
        } catch {
            return [];
        }
    }
    if (!Array.isArray(list)) return [];
    return list.filter(isRecord).map((s) => ({
        route: typeof s.route === "string" ? s.route : "",
        body: isRecord(s.body) ? s.body : {},
        result: isRecord(s.result) ? s.result : null,
        question: typeof s.question === "string" ? s.question : null,
    }));
}

const succeeded = (step: StepData): boolean =>
    typeof step.result?.status === "number" && step.result.status < 400;
const running = (step: StepData): boolean => step.result?.running === true;
// as the server counts it: a step that had an effect, or may have; a refused one didn't
const ran = (step: StepData): boolean => succeeded(step) || running(step);
// a running step is in progress until its run's lock lapses, then approving again finishes it
const errored = (step: StepData, lapsed = false): boolean =>
    step.result !== null && !succeeded(step) && (lapsed || !running(step));
const STEP_SECONDS = 60;
const RECORD_SECONDS = 60;

/** The server's rule: a step still running after its run's lock ran out was left by a run that died. */
function abandoned(steps: readonly StepData[], updatedAt: Date, now: Date): boolean {
    const held = (steps.length * STEP_SECONDS + RECORD_SECONDS) * 1000;
    return steps.some(running) && updatedAt.getTime() + held <= now.getTime();
}
const textOf = (step: StepData): string | null =>
    typeof step.body.body === "string" ? step.body.body : null;
// the step that texts the client is the one to edit, ahead of a note on the same card
function draftIndex(steps: readonly StepData[]): number {
    const editable = (s: StepData): boolean => textOf(s) !== null || s.question !== null;
    const text = steps.findIndex((s) => editable(s) && s.route === "POST /v1/messages");
    return text >= 0 ? text : steps.findIndex(editable);
}
/** The editor's name, from what its step writes: a text, a note or the bank's evidence. */
function editorLabel(step: StepData | undefined): string {
    const p = strings.proposals;
    if (step?.route === "POST /v1/notes") return p.noteLabel;
    if (step?.route.endsWith("/dispute-evidence") === true) return p.evidenceLabel;
    return p.draftLabel;
}
const idIn = (body: Record<string, unknown>, key: string): string | null =>
    typeof body[key] === "string" ? body[key] : null;

/** The catalog's reason a step was refused, from the error code its route returned. */
function stepError(step: StepData, lapsed = false): string | null {
    if (step.result === null || !errored(step, lapsed)) return null;
    const code = typeof step.result.error === "string" ? step.result.error : null;
    return failureMessage({ code }, strings.proposals.stepFailed);
}

function stepTitle(
    step: StepData,
    names: StepNames,
    zone: string,
): { icon: IconName; title: string } {
    const s = strings.proposals.step;
    const [method = "", path = ""] = step.route.split(" ");
    const client =
        names.clients.get(idIn(step.body, "client_id") ?? "") ?? strings.proposals.aClient;
    const startsAt = idIn(step.body, "starts_at");
    const when = startsAt === null ? null : formatDayTime(parseTimestamp(startsAt), zone);
    if (method === "POST" && path === "/v1/messages")
        return { icon: "message", title: s.text(client) };
    if (path.endsWith("/remind")) return { icon: "receipt", title: s.remind };
    if (path.endsWith("/dispute-evidence")) return { icon: "shield", title: s.evidence };
    if (method === "POST" && path === "/v1/notes") {
        const parent = idIn(step.body, "parent_type");
        if (parent === "business") return { icon: "note", title: s.rememberBusiness };
        if (parent === "user") return { icon: "note", title: s.rememberPersonal };
        if (parent === "booking") return { icon: "note", title: s.visitNote };
        return { icon: "note", title: s.note };
    }
    if (method === "POST" && path.endsWith("/addons")) {
        const item = names.items.get(idIn(step.body, "item_id") ?? "") ?? s.someItem;
        const quantity = typeof step.body.quantity === "number" ? step.body.quantity : 1;
        return { icon: "bag", title: s.addon(item, quantity) };
    }
    if (method === "POST" && path === "/v1/bookings") {
        return when === null
            ? { icon: "calendar", title: s.bookSoon(client) }
            : { icon: "calendar", title: s.book(client, when) };
    }
    if (method === "PATCH" && path.startsWith("/v1/bookings/")) {
        if (step.body.status === "canceled") return { icon: "calendar", title: s.cancel };
        if (when !== null) return { icon: "calendar", title: s.move(when) };
        return { icon: "calendar", title: s.changeVisit };
    }
    return { icon: "edit", title: s.other };
}

/** Each step as the card shows it: what it does, its words and, once run, how it went. */
export function changeSteps(
    steps: readonly StepData[],
    names: StepNames,
    zone: string,
    lapsed = false,
): ChangeStep[] {
    return steps.map((step, i) => ({
        key: String(i),
        ...stepTitle(step, names, zone),
        text: step.question ?? textOf(step),
        state: succeeded(step)
            ? "done"
            : errored(step, lapsed)
              ? "failed"
              : running(step)
                ? "running"
                : "pending",
        error: stepError(step, lapsed),
    }));
}

export interface ProposalLink {
    key: string;
    label: string;
    target: ShellTarget;
    refId: string;
}

export interface Proposal {
    id: string;
    kind: ProposalKind;
    status: ProposalStatus;
    subjectType: SubjectType | null;
    subjectId: string | null;
    clientId: string | null;
    // the visit it concerns: the subject itself, the payment's or the invoice's
    bookingId: string | null;
    title: string;
    // what was prepared, for a row on Today or a record
    detail: string;
    // why it was suggested, from the subject's facts
    reason: string | null;
    intent: Intent;
    icon: IconName;
    steps: ChangeStep[];
    // the step whose words can be edited before approving, while nothing has run
    draftStep: number | null;
    draft: string | null;
    draftLabel: string;
    question: string | null;
    sources: ProposalLink[];
    createdAt: Date;
    expiresAt: Date | null;
    snoozedUntil: Date | null;
    snoozed: boolean;
    // the subject changed after it was prepared, or it's past its time
    stale: boolean;
    failed: boolean;
    started: boolean;
    // a run is under way here or on another device, so it can't be decided until it ends
    running: boolean;
    // "Approved by Hannah on Oct 12" once a person approved it
    approvedBy: string | null;
    snoozeLabel: string | null;
}

const STATUSES: readonly ProposalStatus[] = ["open", "approved", "dismissed"];
const SUBJECT_TYPES: readonly string[] = ["thread", "invoice", "payment", "booking", "client"];
const asSubject = (value: string | null): SubjectType | null =>
    value !== null && SUBJECT_TYPES.includes(value) ? (value as SubjectType) : null;

function kindOf(subject: SubjectType | null, steps: readonly StepData[]): ProposalKind {
    if (steps.some((s) => s.question !== null)) return "question";
    if (subject === "invoice") return "follow_up";
    if (subject === "payment") return "dispute_evidence";
    return "reply";
}

const later = (value: string | null, than: Date): boolean =>
    value !== null && parseTimestamp(value).getTime() > than.getTime();

/** What the app shows for each kind of proposal: its colour, glyph and the record it opens. */
function proposalIntent(p: Pick<Proposal, "kind" | "failed" | "stale">): Intent {
    if (p.failed) return "danger";
    if (p.stale) return "neutral";
    if (p.kind === "dispute_evidence") return "danger";
    if (p.kind === "follow_up") return "warning";
    return "accent";
}

const KIND_ICON: Record<ProposalKind, IconName> = {
    reply: "message",
    question: "message",
    follow_up: "receipt",
    dispute_evidence: "shield",
    chat: "sparkle",
};

/** A playbook proposal from the replica, worked out as the server works it out: kind, expiry, staleness. */
export function buildProposal(
    row: ProposalRow,
    names: StepNames,
    now: Date,
    zone: string,
): Proposal {
    const p = strings.proposals;
    const steps = parseSteps(row.steps);
    const subjectType = asSubject(row.subject_type);
    const kind = kindOf(subjectType, steps);
    const createdAt = parseTimestamp(row.created_at);
    const client = row.client_name ?? p.aClient;
    const lifetime = LIFETIMES[kind];
    const expiresAt =
        lifetime !== undefined
            ? new Date(createdAt.getTime() + lifetime)
            : row.dispute_respond_by === null
              ? null
              : parseTimestamp(row.dispute_respond_by);
    const started = steps.some(ran);
    const changed =
        subjectType === "thread"
            ? later(row.last_message_at, createdAt)
            : row.subject_found === null || later(row.subject_updated_at, createdAt);
    const expired = expiresAt !== null && expiresAt.getTime() <= now.getTime();
    const open = row.status === "open";
    const stale = open && !started && (changed || expired);
    const left = abandoned(steps, parseTimestamp(row.updated_at), now);
    const failed = open && steps.some((step) => errored(step, left));
    const snoozedUntil = row.snoozed_until === null ? null : parseTimestamp(row.snoozed_until);
    const snoozed = snoozedUntil !== null && snoozedUntil.getTime() > now.getTime();
    const editable = draftIndex(steps);
    const draftStep = editable < 0 || started || !open ? null : editable;
    const question = steps.find((s) => s.question !== null)?.question ?? null;
    const owed = formatMoney(row.invoice_owed_cents, row.invoice_currency ?? BUSINESS_CURRENCY);
    const disputed = formatMoney(row.payment_cents, row.payment_currency ?? BUSINESS_CURRENCY);
    const dueBy = row.dispute_respond_by === null ? null : parseTimestamp(row.dispute_respond_by);
    const late =
        row.invoice_due_at === null
            ? 0
            : Math.max(0, -daysUntil(parseTimestamp(row.invoice_due_at), zone, now));
    const number = row.invoice_number ?? 0;
    const firstText = steps.map(textOf).find((t) => t !== null) ?? null;
    const nextVisit = row.next_visit_at === null ? null : parseTimestamp(row.next_visit_at);
    const visitSoon =
        nextVisit !== null &&
        nextVisit.getTime() > now.getTime() &&
        nextVisit.getTime() <= now.getTime() + 7 * DAY;
    const copy: Record<ProposalKind, { title: string; detail: string; reason: string | null }> = {
        reply: {
            title: p.replyTitle(client),
            detail: firstText ?? "",
            reason:
                row.last_inbound_at === null
                    ? null
                    : p.replyReason(
                          client,
                          relativeDayTime(parseTimestamp(row.last_inbound_at), zone, now),
                      ),
        },
        question: {
            title: p.questionTitle(client),
            detail: question ?? "",
            reason: p.questionReason(client),
        },
        follow_up: {
            title: p.followUpTitle(number),
            detail: formatParts([
                p.followUpDetail(client, owed, late),
                visitSoon && p.followUpNextVisit(formatWeekdayTime(nextVisit, zone)),
            ]),
            reason:
                row.overdue_notified_at === null
                    ? p.followUpReasonNoNotice(number, late, owed)
                    : p.followUpReason(
                          number,
                          late,
                          owed,
                          formatMonthDay(parseTimestamp(row.overdue_notified_at), zone),
                      ),
        },
        dispute_evidence: {
            title: p.evidenceTitle(client),
            detail:
                dueBy === null ? disputed : p.evidenceDetail(disputed, formatMonthDay(dueBy, zone)),
            reason:
                dueBy === null
                    ? p.evidenceReasonNoDate(client, disputed)
                    : p.evidenceReason(client, disputed, formatMonthDay(dueBy, zone)),
        },
        chat: { title: p.chatTitle, detail: "", reason: null },
    };
    const view = {
        id: row.id,
        kind,
        status: STATUSES.find((st) => st === row.status) ?? "open",
        subjectType,
        subjectId: row.subject_id,
        clientId: row.client_id,
        bookingId: row.visit_id,
        ...copy[kind],
        icon: KIND_ICON[kind],
        steps: changeSteps(steps, names, zone, left),
        draftStep,
        draft:
            draftStep === null
                ? null
                : kind === "question"
                  ? ""
                  : textOf(steps[draftStep] ?? EMPTY_STEP),
        draftLabel: editorLabel(draftStep === null ? undefined : steps[draftStep]),
        question,
        sources: proposalSources(row, kind, zone),
        createdAt,
        expiresAt,
        snoozedUntil,
        snoozed,
        stale,
        failed,
        started,
        running: open && !left && steps.some(running),
        approvedBy:
            row.status === "approved"
                ? p.approvedBy(
                      row.decided_by_name ?? p.aTeamMember,
                      formatMonthDay(parseTimestamp(row.updated_at), zone),
                  )
                : null,
        snoozeLabel: snoozed ? p.snoozedUntil(formatWeekdayTime(snoozedUntil, zone)) : null,
    };
    return { ...view, intent: proposalIntent(view) };
}

/** The records a proposal was prepared from, dispute evidence's in full; each opens. */
function proposalSources(row: ProposalRow, kind: ProposalKind, zone: string): ProposalLink[] {
    const p = strings.proposals.sources;
    const out: ProposalLink[] = [];
    const subject = row.subject_found;
    const evidence = kind === "dispute_evidence";
    if (subject !== null && row.subject_type === "payment")
        out.push({ key: "payment", label: p.dispute, target: "disputes", refId: subject });
    if (subject !== null && row.subject_type === "invoice")
        out.push({
            key: "invoice",
            label: p.invoice(row.invoice_number ?? 0),
            target: "invoice",
            refId: subject,
        });
    if (row.visit_id !== null) {
        out.push({ key: "visit", label: p.visit, target: "booking", refId: row.visit_id });
        const checkedIn =
            row.visit_checked_in_at === null ? null : parseTimestamp(row.visit_checked_in_at);
        const completed =
            row.visit_completed_at === null ? null : parseTimestamp(row.visit_completed_at);
        if (evidence && checkedIn !== null)
            out.push({
                key: "check",
                label:
                    completed === null
                        ? p.checkedIn(formatDayTime(checkedIn, zone))
                        : p.checkInOut(
                              formatDayTime(checkedIn, zone),
                              formatDayTime(completed, zone),
                          ),
                target: "booking",
                refId: row.visit_id,
            });
    }
    if (evidence && row.agreement_id !== null)
        out.push({
            key: "agreement",
            label: p.agreement,
            target: "agreement",
            refId: row.agreement_id,
        });
    if (
        row.client_id !== null &&
        (row.subject_type === "thread"
            ? subject !== null
            : evidence && row.client_thread_id !== null)
    )
        out.push({ key: "texts", label: p.texts, target: "message", refId: row.client_id });
    if (evidence && row.receipt_invoice_id !== null)
        out.push({
            key: "receipt",
            label: p.receipt(row.receipt_number ?? 0),
            target: "invoice",
            refId: row.receipt_invoice_id,
        });
    if (row.client_id !== null)
        out.push({
            key: "client",
            label: row.client_name ?? strings.proposals.aClient,
            target: "client",
            refId: row.client_id,
        });
    return out;
}

/** A conversation's proposal, from the API: a chat change card or a wrap-up. */
export function chatProposal(out: ProposalOut, names: StepNames, zone: string): Proposal {
    const steps = parseSteps(out.steps);
    const started = steps.some(ran);
    const editable = draftIndex(steps);
    const draftStep = editable < 0 || started || out.status !== "open" ? null : editable;
    const view = {
        id: out.id,
        kind: "chat" as const,
        status: out.status,
        subjectType: out.subject_type ?? null,
        subjectId: out.subject_id ?? null,
        clientId: null,
        bookingId: out.subject_type === "booking" ? (out.subject_id ?? null) : null,
        title: strings.proposals.chatTitle,
        detail: "",
        reason: null,
        icon: KIND_ICON.chat,
        steps: changeSteps(steps, names, zone, out.failed),
        draftStep,
        draft: draftStep === null ? null : textOf(steps[draftStep] ?? EMPTY_STEP),
        draftLabel: editorLabel(draftStep === null ? undefined : steps[draftStep]),
        question: null,
        sources: [],
        createdAt: parseTimestamp(out.created_at),
        expiresAt: out.expires_at === null ? null : parseTimestamp(out.expires_at),
        snoozedUntil: null,
        snoozed: false,
        stale: out.stale,
        failed: out.failed,
        started,
        running: out.status === "open" && !out.failed && steps.some(running),
        approvedBy: null,
        snoozeLabel: null,
    };
    return { ...view, intent: proposalIntent(view) };
}

const EMPTY_STEP: StepData = { route: "", body: {}, result: null, question: null };

/** A proposal's state as one line above its steps, or none while it can still run as prepared. */
function proposalStatus(p: Proposal): string | null {
    const s = strings.proposals;
    if (p.status === "approved") return s.statusApproved;
    if (p.status === "dismissed") return s.statusDismissed;
    if (p.failed) return s.statusFailed;
    if (p.running) return s.statusRunning;
    if (p.stale) return s.statusStale;
    return null;
}

/** Whether a card can be decided now; a failed run stays open, so Approve can be pressed again. */
export function isLive(p: Proposal): boolean {
    return p.status === "open" && !p.stale && !p.running;
}

/** A proposal that left the replica's lists while open in a review: replied to, paid or decided elsewhere. */
export function goneStale(p: Proposal): Proposal {
    return { ...p, stale: true, intent: "neutral" };
}

/** The shared card's props for a proposal; while its editor shows, the draft step's words are left out. */
export function changeCard(p: Proposal, view: { editing?: boolean } = {}): ChangeCardProps {
    const hideDraft = view.editing === true && p.kind !== "question" && p.draftStep !== null;
    return {
        title: p.title,
        label: strings.proposals.writtenByAssistant,
        detail: p.reason ?? undefined,
        status: proposalStatus(p) ?? undefined,
        intent: p.intent,
        steps: hideDraft
            ? p.steps.map((step, i) => (i === p.draftStep ? { ...step, text: null } : step))
            : p.steps,
    };
}

type ProposalScope =
    | { kind: "today" }
    | { kind: "thread"; id: string }
    | { kind: "client" | "booking" | "invoice" | "payment"; id: string };

function inScope(p: Proposal, scope: ProposalScope): boolean {
    switch (scope.kind) {
        case "today":
            return true;
        case "client":
            return p.clientId === scope.id;
        case "booking":
            return p.bookingId === scope.id;
        default:
            return p.subjectType === scope.kind && p.subjectId === scope.id;
    }
}

interface ProposalList {
    // waiting for a person: open, current and not snoozed
    open: Proposal[];
    snoozed: Proposal[];
    // approved past changes, newest first, for "Approved by" on a record
    approved: Proposal[];
    // the record's line, such as "2 changes prepared", or none
    line: string | null;
    isLoading: boolean;
}

/** Sorts the replica's proposals for a scope: what's waiting, what's snoozed and what was approved. */
export function listProposals(all: readonly Proposal[], scope: ProposalScope): ProposalList {
    const mine = all.filter((p) => inScope(p, scope));
    const current = mine.filter((p) => p.status === "open" && !p.stale);
    const open = current.filter((p) => !p.snoozed);
    return {
        open,
        snoozed: current
            .filter((p) => p.snoozed)
            .sort((a, b) => (a.snoozedUntil?.getTime() ?? 0) - (b.snoozedUntil?.getTime() ?? 0)),
        approved: mine
            .filter((p) => p.status === "approved")
            .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()),
        line: open.length === 0 ? null : strings.proposals.recordLine(open.length),
        isLoading: false,
    };
}

/** The names steps refer to, for the cards' titles. */
export function useStepNames(): StepNames {
    const rows = useQuery<{ kind: string; id: string; name: string | null }>(STEP_NAMES_SQL).data;
    return useMemo(() => {
        if (rows.length === 0) return NO_NAMES;
        const clients = new Map<string, string>();
        const items = new Map<string, string>();
        for (const r of rows) (r.kind === "client" ? clients : items).set(r.id, r.name ?? "");
        return { clients, items };
    }, [rows]);
}

/** Whether the assistant shows: each app provides it once from useAssistant; off until it does. */
export const AssistantAvailableContext = createContext(false);

export function useAssistantAvailable(): boolean {
    return useContext(AssistantAvailableContext);
}

const NOTHING: readonly Proposal[] = [];

/** The prepared work for Today, a thread or a record, rechecked each minute; none while the assistant is off. */
export function useProposals(scope: ProposalScope): ProposalList {
    const available = useAssistantAvailable();
    const zone = useBusinessZone();
    const now = useNow();
    const names = useStepNames();
    const query = useQuery<ProposalRow>(PROPOSALS_SQL, [now.toISOString()]);
    const rows = query.data;
    const all = useMemo(
        () => (available ? rows.map((r) => buildProposal(r, names, now, zone)) : NOTHING),
        [available, rows, names, now, zone],
    );
    return { ...listProposals(all, scope), isLoading: query.isLoading };
}

interface SnoozeChoice {
    key: "tomorrow" | "nextWeek";
    label: string;
    until: Date;
}

/** Tomorrow morning or a week out, at 9 a.m. in the business's time zone, while the card still lives. */
export function snoozeChoices(now: Date, zone: string, expiresAt: Date | null): SnoozeChoice[] {
    const s = strings.proposals;
    const at = (days: number): Date => combineDayAndTime(addDays(now, days, zone), "09:00", zone);
    const choices: SnoozeChoice[] = [
        { key: "tomorrow", label: s.snoozeTomorrow(formatWeekdayTime(at(1), zone)), until: at(1) },
        { key: "nextWeek", label: s.snoozeNextWeek(formatWeekdayTime(at(7), zone)), until: at(7) },
    ];
    return choices.filter((c) => expiresAt === null || c.until.getTime() < expiresAt.getTime());
}

export interface ProposalReview {
    // the draft or the answer, as the person has it
    text: string;
    setText: (text: string) => void;
    // an answer is kept with its question in one memory, so it gets what room is left
    maxLength: number | undefined;
    hint: string | undefined;
    edited: boolean;
    canEdit: boolean;
    offline: boolean;
    // why Approve is unavailable: offline, out of date
    note: string | null;
    busy: boolean;
    error: string | null;
    approveLabel: string;
    canApprove: boolean;
    approve: () => void;
    canDismiss: boolean;
    dismiss: () => void;
    canSnooze: boolean;
    snooze: (until: Date) => void;
    snoozeChoices: SnoozeChoice[];
    // set once the proposal is decided here, so the drawer or sheet can close
    outcome: "approved" | "dismissed" | "snoozed" | null;
    // the server's answer after a run, which carries each step's result
    result: ProposalOut | null;
}

/** How long an answer can be: the memory keeps the question, a space and then the answer. */
export function answerRoom(question: string): number {
    return Math.max(MEMORY_CHARS - question.length - 1, 0);
}

/** Why an approval run left the proposal open: the first refused step's reason. */
export function runFailure(out: ProposalOut): string | null {
    if (!out.failed) return null;
    const failed = parseSteps(out.steps).find((step) => errored(step, true));
    return failed === undefined ? null : stepError(failed, true);
}

/** The review drawer and sheet: edit the draft or answer the question, then approve, dismiss or snooze. */
export function useProposalReview(api: ApiLike, proposal: Proposal | null): ProposalReview {
    const zone = useBusinessZone();
    const offline = !useOnline();
    const [text, setText] = useState<string | null>(null);
    const [outcome, setOutcome] = useState<ProposalReview["outcome"]>(null);
    const [result, setResult] = useState<ProposalOut | null>(null);
    const { busy, error, setError, run } = useAsyncAction();
    const [reviewing, setReviewing] = useState(proposal?.id ?? null);
    if (reviewing !== (proposal?.id ?? null)) {
        setReviewing(proposal?.id ?? null);
        setText(null);
        setOutcome(null);
        setResult(null);
        setError(null);
    }
    const s = strings.proposals;
    const original = proposal?.draft ?? "";
    const current = text ?? original;
    const isQuestion = proposal?.kind === "question";
    const room = isQuestion ? answerRoom(proposal.question ?? "") : undefined;
    const fits = room === undefined || current.trim().length <= room;
    const edited = current.trim() !== original.trim();
    const live = proposal !== null && isLive(proposal);
    const note = offline ? s.offline : proposal?.stale === true ? s.statusStale : null;
    const id = proposal?.id ?? "";
    const choices = snoozeChoices(new Date(), zone, proposal?.expiresAt ?? null);
    const send = (call: () => Promise<ProposalOut>, next: ProposalReview["outcome"]): void => {
        if (proposal === null || offline) return;
        run(async () => {
            const out = await call();
            setResult(out);
            // the reply answers the client's texts, so they stop showing as unread on Today
            const thread = proposal.subjectType === "thread" ? proposal.subjectId : null;
            if (out.status === "approved" && thread !== null)
                markThreadRead(api, thread).catch(() => undefined);
            const failure = runFailure(out);
            if (failure !== null) setError(failure);
            else if (out.status !== "open" || next === "snoozed") setOutcome(next);
        });
    };
    return {
        text: current,
        setText,
        maxLength: room,
        hint:
            room === undefined
                ? undefined
                : s.answerLeft(Math.max(room - current.trim().length, 0)),
        edited,
        canEdit: live && proposal.draftStep !== null,
        offline,
        note,
        busy,
        error,
        approveLabel: isQuestion ? s.answer : s.approve,
        canApprove: live && !offline && !busy && fits && (!isQuestion || current.trim() !== ""),
        approve: () => {
            const step = proposal?.draftStep ?? null;
            if (isQuestion) {
                send(
                    () =>
                        api.post<ProposalOut>(`/v1/proposals/${id}/answer`, {
                            text: current.trim(),
                        }),
                    "approved",
                );
                return;
            }
            const edits = step !== null && edited ? [{ step, text: current.trim() }] : [];
            send(() => api.post<ProposalOut>(`/v1/proposals/${id}/approve`, { edits }), "approved");
        },
        canDismiss: proposal !== null && !proposal.running && !offline && !busy,
        dismiss: () => {
            send(() => api.post<ProposalOut>(`/v1/proposals/${id}/dismiss`, {}), "dismissed");
        },
        canSnooze: live && !offline && !busy && !proposal.stale && choices.length > 0,
        snooze: (until) => {
            send(
                () =>
                    api.post<ProposalOut>(`/v1/proposals/${id}/snooze`, {
                        until: until.toISOString(),
                    }),
                "snoozed",
            );
        },
        snoozeChoices: choices,
        outcome,
        result,
    };
}

interface ApproveMany {
    // the proposals that can be approved together: follow-ups with nothing to edit
    candidates: Proposal[];
    selected: ReadonlySet<string>;
    toggle: (id: string) => void;
    selectAll: () => void;
    clear: () => void;
    approveLabel: string;
    canApprove: boolean;
    approve: () => void;
    busy: boolean;
    error: string | null;
    // how the last run went, such as "3 reminders sent"
    summary: string | null;
}

/** How a batch approval went, counted from each proposal's own outcome. */
export function approvalSummary(results: readonly ApprovalOut[]): string {
    const sent = results.filter(
        (r) => (r.error ?? null) === null && r.proposal?.status === "approved",
    ).length;
    const failed = results.length - sent;
    return failed === 0
        ? strings.proposals.approvedMany(sent)
        : strings.proposals.approvedSome(sent, failed);
}

/** The follow-ups that can be approved together: open, current and not yet run or refused. */
export function batchable(proposals: readonly Proposal[]): Proposal[] {
    return proposals.filter(
        (p) => p.kind === "follow_up" && p.status === "open" && !p.stale && !p.started && !p.failed,
    );
}

/** Approving several follow-ups at once; a second press while one runs does nothing. */
export function useApproveMany(api: ApiLike, proposals: readonly Proposal[]): ApproveMany {
    const offline = !useOnline();
    const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
    const [summary, setSummary] = useState<string | null>(null);
    const { busy, error, run } = useAsyncAction();
    const candidates = useMemo(() => batchable(proposals), [proposals]);
    const chosen = candidates.filter((p) => selected.has(p.id)).map((p) => p.id);
    return {
        candidates,
        selected,
        toggle: (id) => {
            setSelected((now) => {
                const next = new Set(now);
                if (next.has(id)) next.delete(id);
                else next.add(id);
                return next;
            });
        },
        selectAll: () => {
            setSelected(new Set(candidates.map((p) => p.id)));
        },
        clear: () => {
            setSelected(new Set());
        },
        approveLabel: strings.proposals.approveSelected(chosen.length),
        canApprove: chosen.length > 0 && !busy && !offline,
        approve: () => {
            if (chosen.length === 0 || offline) return;
            let results: ApprovalOut[] = [];
            run(
                async () => {
                    results = await api.post<ApprovalOut[]>("/v1/proposals/approve", {
                        ids: chosen,
                    });
                },
                {
                    onSuccess: () => {
                        setSummary(approvalSummary(results));
                        setSelected(new Set());
                    },
                },
            );
        },
        busy,
        error: offline ? strings.proposals.offline : error,
        summary,
    };
}
