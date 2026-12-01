import { historyStart } from "@clientbridge/sync";

import { useBusinessQuery as useQuery } from "../hooks";

import { useMemo, useRef, useState } from "react";

import {
    type ApiLike,
    type Attempt,
    attemptKey,
    failedCode,
    failedDetail,
    failureMessage,
} from "../api";
import {
    dateKey,
    formatDate,
    formatMonthYear,
    formatShortDay,
    formatTime,
    parseTimestamp,
    relativeDay,
    zonedDate,
    useBusinessZone,
} from "../datetime";
import {
    blankToNull,
    formatList,
    formatMoney,
    formatParts,
    formatPhone,
    normalizePhone,
    phoneDigits,
    BUSINESS_CURRENCY,
} from "../format";
import { isConnectionFailure, useAsyncAction, useNow, useRemote, useSyncedDraft } from "../hooks";
import type { Load } from "../hooks";
import { type IconName, SUBJECT_ICON } from "../icons";
import { strings } from "../strings";
import type { Intent, SelectOption, TimelineEntry } from "../ui";
import { personMedia } from "./files";
import { utcSql } from "../datetime";
import { TEXTS_STOPPED_SQL } from "./broadcasts";
import { type MembershipPhase, membershipPhase } from "./entitlements";
import { clientValueSql, invoiceStatusSql } from "./ledger";
import {
    type SavedCardRow,
    canBeDefault,
    detachCard,
    isChargeable,
    isDefaultMethod,
    isMandate,
    mandateStatusIntent,
    purchaseHeldSql,
    savedCardLabel,
    setDefaultCard,
} from "./payments";
import {
    CLIENT_SUBJECTS_SQL,
    type EquipmentLine,
    type SubjectAlert,
    type SubjectDbRow,
    type SubjectField,
    type SubjectKind,
    type SubjectRow,
    kindWord,
    equipmentLines,
    leadField,
    NAME_MAX,
    nameTooLong,
    subjectAlerts,
    subjectKindOf,
    subjectSummary,
    subjectTemperament,
    toSubject,
    useSubjectKind,
} from "./subjects";
import { expectArrival, useArrival, useReplicaLoad } from "./sync";
import { staffNameSql } from "./staff";

const s = strings.clients;

// Active clients for pickers (booking, sale, invoice, message): archived ones are left out.
export interface ClientRow {
    id: string;
    name: string;
    phone: string | null;
    status: string;
    lifetime_value_cents: number | null;
    tags: string[];
    subjectNames: string[];
}

export const CLIENTS_SQL = `
SELECT c.id, c.name, c.phone, c.status, c.tags, ${clientValueSql("c.id")} AS lifetime_value_cents,
       (SELECT json_group_array(sj.name) FROM subjects sj
          WHERE sj.client_id = c.id AND sj.deleted_at IS NULL) AS subject_names
FROM clients c WHERE c.status = 'active' ORDER BY c.name COLLATE NOCASE`;

type ClientDbRow = Omit<ClientRow, "tags" | "subjectNames"> & {
    tags: string | null;
    subject_names: string | null;
};

export function useClients(): ClientRow[] {
    const { data } = useQuery<ClientDbRow>(CLIENTS_SQL);
    return useMemo(
        () =>
            data.map(({ subject_names, ...c }) => ({
                ...c,
                tags: parseTags(c.tags),
                subjectNames: parseTags(subject_names),
            })),
        [data],
    );
}

/** A client in a picker, found by the same name, phone, subject and tag search as the client list. */
export function clientOption(c: ClientRow, photo: string | null): SelectOption<string> {
    return {
        key: c.id,
        label: c.name,
        media: personMedia(c.name, null, photo),
        match: (q) => clientMatches(c, q),
    };
}

export function filterClients(rows: ClientRow[], q: string): ClientRow[] {
    if (fold(q) === "") return rows;
    return rows.filter((c) => clientMatches(c, q));
}

export function createClient(
    api: ApiLike,
    input: { name: string; phone?: string | null },
): Promise<{ id: string }> {
    return api
        .post<{ id: string }>("/v1/clients", {
            name: input.name.trim(),
            phone: normalizePhone(input.phone),
        })
        .then(expectClient);
}

const clientArrival = (id: string): string => `client:${id}`;

function expectClient(created: { id: string }): { id: string } {
    expectArrival(clientArrival(created.id), (current) => current > 0);
    return created;
}

/** A Postgres text[] synced as JSON text; an unreadable value reads as no tags. */
export function parseTags(raw: string | null): string[] {
    if (raw === null || raw === "") return [];
    try {
        const parsed: unknown = JSON.parse(raw);
        return Array.isArray(parsed)
            ? parsed.filter((t): t is string => typeof t === "string")
            : [];
    } catch {
        return raw
            .replace(/^\{|\}$/g, "")
            .split(",")
            .map((t) => t.replace(/^"|"$/g, "").trim())
            .filter((t) => t !== "");
    }
}

export const fold = (v: string): string =>
    v.normalize("NFD").replace(/[̀-ͯ]/g, "").trim().toLowerCase();

/** Client search: name, subject or tag without case or accents, or any phone format. */
export function clientMatches(
    client: {
        name: string;
        phone: string | null;
        subjectNames?: readonly string[];
        tags?: readonly string[];
    },
    q: string,
): boolean {
    const t = fold(q);
    if (t === "") return true;
    // only a query that reads as a number searches phones, so digits in a name don't
    const digits = /^[\d\s+().-]+$/.test(q.trim()) ? phoneDigits(q) : "";
    return (
        fold(client.name).includes(t) ||
        (digits.length >= 3 && phoneDigits(client.phone).includes(digits)) ||
        (client.subjectNames ?? []).some((name) => fold(name).includes(t)) ||
        (client.tags ?? []).some((tag) => fold(tag).includes(t))
    );
}

const nextVisitSql = (clientExpr: string): string => `(SELECT s.starts_at FROM bookings b
    JOIN slots s ON s.id = b.slot_id
    WHERE b.client_id = ${clientExpr} AND b.deleted_at IS NULL AND b.status IN ('pending', 'confirmed')
      AND ${utcSql("s.ends_at")} > datetime(?1)
    ORDER BY ${utcSql("s.starts_at")} LIMIT 1)`;

const DIRECTORY_SELECT = `
SELECT c.id, c.name, c.phone, c.status, c.tags, c.archived_at,
       c.created_at, ${clientValueSql("c.id")} AS lifetime_value_cents,
       (SELECT json_group_array(sj.name) FROM subjects sj
          WHERE sj.client_id = c.id AND sj.deleted_at IS NULL) AS subject_names,
       ${nextVisitSql("c.id")} AS next_visit_at,
       (SELECT SUM(a.balance_cents) FROM accounts a WHERE a.owner_type = 'client'
          AND a.owner_id = c.id AND a.category = 'receivable'
          AND a.currency = '${BUSINESS_CURRENCY}') AS balance_cents
FROM clients c`;

export const CLIENT_DIRECTORY_SQL = `${DIRECTORY_SELECT} ORDER BY c.name COLLATE NOCASE`;

export const CLIENT_SQL = `${DIRECTORY_SELECT} WHERE c.id = ?2`;

interface DirectoryRow {
    id: string;
    name: string;
    phone: string | null;
    status: string;
    tags: string | null;
    archived_at: string | null;
    created_at: string;
    lifetime_value_cents: number | null;
    subject_names: string | null;
    next_visit_at: string | null;
    balance_cents: number | null;
}

export interface ClientListRow {
    id: string;
    name: string;
    phone: string | null;
    phoneLabel: string;
    archived: boolean;
    archivedAt: Date | null;
    tags: string[];
    subjectNames: string[];
    subjects: string;
    next: Date | null;
    balanceCents: number;
    lifetimeCents: number | null;
    since: Date;
}

function toListRow(r: DirectoryRow): ClientListRow {
    const subjectNames = parseTags(r.subject_names);
    return {
        id: r.id,
        name: r.name,
        phone: r.phone,
        phoneLabel: formatPhone(r.phone),
        archived: r.status !== "active",
        archivedAt: r.archived_at === null ? null : parseTimestamp(r.archived_at),
        tags: parseTags(r.tags),
        subjectNames,
        subjects: formatList(subjectNames, "unit"),
        next: r.next_visit_at === null ? null : parseTimestamp(r.next_visit_at),
        balanceCents: r.balance_cents ?? 0,
        lifetimeCents: r.lifetime_value_cents,
        since: parseTimestamp(r.created_at),
    };
}

export type ClientSegment = "active" | "archived";

interface ClientDirectory {
    load: Load;
    all: ClientListRow[];
    rows: ClientListRow[];
    segment: ClientSegment;
    setSegment: (s: ClientSegment) => void;
    q: string;
    setQ: (q: string) => void;
    counts: Record<ClientSegment, number>;
}

/** The client list: Active and Archived, searched by name, phone, subject or tag. */
export function useClientDirectory(): ClientDirectory {
    const now = useNow().toISOString();
    const query = useQuery<DirectoryRow>(CLIENT_DIRECTORY_SQL, [now]);
    const all = useMemo(() => query.data.map(toListRow), [query.data]);
    const load = useReplicaLoad([query], all.length === 0);
    const [segment, setSegment] = useState<ClientSegment>("active");
    const [q, setQ] = useState("");
    const rows = useMemo(
        () => all.filter((c) => (segment === "archived") === c.archived && clientMatches(c, q)),
        [all, segment, q],
    );
    const counts = {
        active: all.filter((c) => !c.archived).length,
        archived: all.filter((c) => c.archived).length,
    };
    return { load, all, rows, segment, setSegment, q, setQ, counts };
}

interface TagCount {
    tag: string;
    count: number;
}

/** Every tag in use, most used first, so the same tag isn't spelled three ways. */
function tagDirectory(rows: readonly ClientListRow[]): TagCount[] {
    const map = new Map<string, number>();
    for (const row of rows) for (const t of row.tags) map.set(t, (map.get(t) ?? 0) + 1);
    return [...map.entries()]
        .map(([tag, count]) => ({ tag, count }))
        .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
}

const cleanTag = (t: string): string => t.trim().toLowerCase().replace(/\s+/g, " ");
export const CLIENT_TAG_MAX = 100;
// the API's ClientIds takes at most this many clients in one bulk write
export const CLIENT_BULK_MAX = 1000;

export const CLIENT_VISITS_SQL = `
SELECT b.id, b.status, b.subject_id, b.staff_id, b.deposit_amount_cents, b.deposit_status,
       s.starts_at, s.ends_at, i.name AS item_name, i.color AS item_color,
       sj.name AS subject_name, ${staffNameSql("st")} AS staff_name,
       (b.status = 'canceled' AND b.confirmed_at IS NULL AND s.capacity > 1
          AND ${utcSql("b.canceled_at")} >= ${utcSql("s.ends_at")}) AS waitlist_closed
FROM bookings b
JOIN slots s ON s.id = b.slot_id
LEFT JOIN items i ON i.id = s.item_id
LEFT JOIN subjects sj ON sj.id = b.subject_id
LEFT JOIN staff st ON st.id = b.staff_id
WHERE b.client_id = ? AND b.deleted_at IS NULL
ORDER BY ${utcSql("s.starts_at")} DESC`;

export interface VisitRow {
    id: string;
    status: string;
    subject_id: string | null;
    staff_id: string | null;
    deposit_amount_cents: number | null;
    deposit_status: string | null;
    starts_at: string;
    ends_at: string;
    item_name: string | null;
    item_color: string | null;
    subject_name: string | null;
    staff_name: string | null;
    waitlist_closed: number | null;
}

interface ClientVisit {
    id: string;
    status: string;
    subjectId: string | null;
    start: Date;
    end: Date;
    service: string;
    /** The subject the visit is for, named even after it was removed. */
    subjectName: string | null;
    /** The service and the subject's name, as history lists a visit. */
    title: string;
    color: string | null;
    staffName: string | null;
    depositCents: number;
    depositStatus: string;
    waitlistClosed: boolean;
}

function toVisit(r: VisitRow): ClientVisit {
    return {
        id: r.id,
        status: r.status,
        subjectId: r.subject_id,
        start: parseTimestamp(r.starts_at),
        end: parseTimestamp(r.ends_at),
        service: r.item_name ?? "",
        subjectName: r.subject_name,
        title:
            r.subject_name === null
                ? (r.item_name ?? "")
                : s.history.visit(r.item_name ?? "", r.subject_name),
        color: r.item_color,
        staffName: r.staff_name,
        depositCents: r.deposit_amount_cents ?? 0,
        depositStatus: r.deposit_status ?? "none",
        waitlistClosed: r.waitlist_closed === 1,
    };
}

// Booked and not finished yet, so a visit under way still counts as coming up.
function isAhead(v: ClientVisit, now: Date = new Date()): boolean {
    return v.end > now && (v.status === "confirmed" || v.status === "pending");
}

/** In progress for a visit under way, else the deposit state when the service takes one. */
export function visitPill(
    v: ClientVisit,
    now: Date = new Date(),
): { label: string; intent: Intent } | null {
    if (v.start <= now) return { label: s.record.inProgress, intent: "accent" };
    if (v.depositCents <= 0) return null;
    const paid = v.depositStatus === "collected" || v.depositStatus === "applied";
    const amount = formatMoney(v.depositCents, BUSINESS_CURRENCY);
    return paid
        ? { label: s.record.depositPaid(amount), intent: "success" }
        : { label: s.record.depositDue(amount), intent: "warning" };
}

export const CLIENT_NOTES_SQL = `
SELECT n.id, n.parent_type, n.parent_id, n.body, n.pinned, n.created_by, n.created_at,
       st.id AS author_staff_id, ${staffNameSql("st")} AS author_name, sj.name AS subject_name
FROM notes n
LEFT JOIN subjects sj ON n.parent_type = 'subject' AND sj.id = n.parent_id
LEFT JOIN staff st ON st.user_id = n.created_by
WHERE (n.parent_type = 'client' AND n.parent_id = ?)
   OR (n.parent_type = 'subject' AND sj.client_id = ? AND sj.deleted_at IS NULL)
ORDER BY n.pinned DESC, n.created_at DESC`;

interface NoteDbRow {
    id: string;
    parent_type: string;
    parent_id: string;
    body: string;
    pinned: number | null;
    created_by: string | null;
    created_at: string;
    author_staff_id: string | null;
    author_name: string | null;
    subject_name: string | null;
}

export interface ClientNote {
    id: string;
    body: string;
    pinned: boolean;
    at: Date;
    author: string;
    subjectName: string | null;
    subjectId: string | null;
    mine: boolean;
}

function toNote(r: NoteDbRow, viewerStaffId: string | null): ClientNote {
    const mine = viewerStaffId !== null && r.author_staff_id === viewerStaffId;
    return {
        id: r.id,
        body: r.body,
        pinned: r.pinned === 1,
        at: parseTimestamp(r.created_at),
        author: mine ? s.history.you : (r.author_name ?? s.history.teammate),
        subjectName: r.subject_name,
        subjectId: r.parent_type === "subject" ? r.parent_id : null,
        mine,
    };
}

// A STOP holds for the number until it replies START, whatever staff record.
export const CLIENT_TEXTS_STOPPED_SQL = `
SELECT created_at FROM (${TEXTS_STOPPED_SQL}) WHERE client_id = ? LIMIT 1`;

export const NUMBER_REPLY_SQL = `
SELECT status, created_at FROM consents
WHERE phone = ? AND source = 'reply'
ORDER BY created_at DESC, id DESC LIMIT 1`;

function stoppedNote(createdAt: string, zone: string): string {
    return s.record.textsStopped(formatDate(parseTimestamp(createdAt), zone));
}

/** "Texts stopped" with the day the client's number replied STOP, or null. */
function useTextsStopped(clientId: string): string | null {
    const zone = useBusinessZone();
    const stop = useQuery<{ created_at: string }>(CLIENT_TEXTS_STOPPED_SQL, [clientId]).data[0];
    return stop === undefined ? null : stoppedNote(stop.created_at, zone);
}

/** The same for a number as typed, so a new or changed phone shows its own STOP. */
function useNumberStopped(number: string | null): string | null {
    const zone = useBusinessZone();
    const reply = useQuery<{ status: string; created_at: string }>(NUMBER_REPLY_SQL, [number ?? ""])
        .data[0];
    return reply?.status === "withdrawn" ? stoppedNote(reply.created_at, zone) : null;
}

export const CLIENT_METHODS_SQL = `
SELECT pm.id, pm.client_id, pm.method, pm.brand, pm.last4, pm.preferred, pm.mandate_status,
       pm.exp_month, pm.exp_year, pm.holder_name, pm.bank_name, pm.created_at,
       (SELECT group_concat(i.name, ', ') FROM subscriptions sb LEFT JOIN items i ON i.id = sb.item_id
          WHERE sb.payment_method_id = pm.id AND sb.status IN ('active', 'past_due', 'paused')) AS pays
FROM payment_methods pm
WHERE pm.client_id = ?
ORDER BY pm.preferred DESC, pm.created_at`;

const CLIENT_STATUS_SQL = `SELECT status FROM clients WHERE id = ?`;

interface MethodDbRow extends SavedCardRow {
    exp_month: number | null;
    exp_year: number | null;
    holder_name: string | null;
    bank_name: string | null;
    created_at: string;
    pays: string | null;
}

/** A package's balance, led by the subject it belongs to when it isn't shared. */
export function packageBalance(subjectName: string | null, balance: string): string {
    return subjectName === null ? balance : strings.entitlements.forSubject(subjectName, balance);
}

export const LIVE_MEMBERS_SQL = `
SELECT DISTINCT client_id FROM subscriptions WHERE status <> 'canceled'`;

/** Clients whose membership still renews or runs out a paid period, which an archive ends. */
function useLiveMembers(): ReadonlySet<string> {
    const { data } = useQuery<{ client_id: string }>(LIVE_MEMBERS_SQL);
    return new Set(data.map((r) => r.client_id));
}

export const CLIENT_PLANS_SQL = `
SELECT 'package' AS kind, p.id, i.name AS item_name, p.status, p.sessions_total,
       (SELECT COUNT(DISTINCT le.journal_id) FROM entries le WHERE le.event = 'consumption'
          AND le.subject_type = 'package' AND le.subject_id = p.id) AS sessions_used,
       NULL AS renews_at, NULL AS ends_at, sj.name AS subject_name, ${purchaseHeldSql("p")} AS held
FROM packages p LEFT JOIN items i ON i.id = p.item_id
LEFT JOIN subjects sj ON sj.id = p.subject_id
WHERE p.client_id = ? AND p.status IN ('active', 'pending')
UNION ALL
SELECT 'subscription' AS kind, sb.id, i.name AS item_name, sb.status, NULL, NULL,
       sb.current_period_end AS renews_at, sb.ends_at, NULL, 0
FROM subscriptions sb LEFT JOIN items i ON i.id = sb.item_id
WHERE sb.client_id = ? AND sb.status IN ('active', 'past_due', 'paused')`;

interface PlanDbRow {
    kind: "package" | "subscription";
    id: string;
    item_name: string | null;
    status: string;
    sessions_total: number | null;
    sessions_used: number | null;
    renews_at: string | null;
    ends_at: string | null;
    subject_name: string | null;
    held: number;
}

interface ClientPlan {
    id: string;
    name: string;
    detail: string;
}

function toPlan(r: PlanDbRow, zone: string): ClientPlan {
    const name = r.item_name ?? (r.kind === "package" ? s.packageFallback : s.subscriptionFallback);
    if (r.kind === "package") {
        const total = r.sessions_total ?? 0;
        return {
            id: r.id,
            name,
            detail: formatParts([
                packageBalance(
                    r.subject_name,
                    s.sessionsLeftShort(Math.max(0, total - (r.sessions_used ?? 0)), total),
                ),
                r.held === 1 ? strings.entitlements.statusLabel.disputed : null,
            ]),
        };
    }
    const { phase, at } = membershipPhase({
        status: r.status,
        current_period_end: r.renews_at,
        ends_at: r.ends_at,
    });
    return { id: r.id, name, detail: planTiming(phase, at, zone) };
}

function planTiming(phase: MembershipPhase, at: string | null, zone: string): string {
    if (phase === "failed") return strings.entitlements.retrying;
    if (phase === "paused") return strings.entitlements.statusLabel.paused;
    if (at === null) return "";
    const day = formatDate(parseTimestamp(at), zone);
    return phase === "ends" ? s.record.ends(day) : phase === "renews" ? s.record.renews(day) : "";
}

/** Archives or restores a client, from the editor or their record. */
export function useClientLifecycle(
    api: ApiLike,
    clientId: string | null,
): { archive: () => void; restore: () => void; busy: boolean; error: string | null } {
    const { busy, error, run } = useAsyncAction();
    const attempt = useRef<Attempt | null>(null);
    const act = (path: "archive" | "restore", message: string): void => {
        if (clientId === null) return;
        const key = attemptKey(attempt, [clientId, path]);
        run(() => api.post(`/v1/clients/${clientId}/${path}`, {}, { idempotencyKey: key }), {
            errorMessage: message,
            onSuccess: () => {
                attempt.current = null;
            },
        });
    };
    return {
        busy,
        error,
        archive: () => {
            act("archive", s.edit.archiveError);
        },
        restore: () => {
            act("restore", s.edit.restoreError);
        },
    };
}

export interface ClientDetail {
    client: ClientListRow;
    subjects: SubjectRow[];
    notes: ClientNote[];
    upcoming: ClientVisit[];
    lastVisitAt: Date | null;
    visits: number;
    methods: SavedCardRow[];
    plans: ClientPlan[];
    textsStopped: string | null;
    offersDeclined: string | null;
}

interface EarlierVisits {
    before: string;
    completed: number | null;
    last_completed_at: string | null;
}

// Visits before the device's history window; null offline, when the record counts only the window.
function useEarlierVisits(api: ApiLike, clientId: string): EarlierVisits | null {
    const params = new URLSearchParams({
        client_id: clientId,
        before: historyStart().toISOString(),
        limit: "1",
    });
    return useRemote(
        () =>
            clientId === ""
                ? Promise.resolve(null)
                : api
                      .get<EarlierVisits>(`/v1/bookings/visits?${params.toString()}`)
                      .then((result) => ({ ...result, before: params.get("before") ?? "" })),
        `${clientId}:${params.toString()}`,
    ).data;
}

/** One client's record: facts, subjects, what is booked, notes and how they pay. */
export function useClientRecord(
    api: ApiLike,
    clientId: string | null,
    viewerStaffId: string | null = null,
): { load: Load; record: ClientDetail | null } {
    const id = clientId ?? "";
    const earlier = useEarlierVisits(api, id);
    const now = useNow().toISOString();
    const client = useQuery<DirectoryRow>(CLIENT_SQL, [now, id]);
    const visits = useQuery<VisitRow>(CLIENT_VISITS_SQL, [id]);
    const subjects = useQuery<SubjectDbRow>(CLIENT_SUBJECTS_SQL, [id]);
    const notes = useQuery<NoteDbRow>(CLIENT_NOTES_SQL, [id, id]);
    const methods = useQuery<SavedCardRow>(CLIENT_METHODS_SQL, [id]);
    const plans = useQuery<PlanDbRow>(CLIENT_PLANS_SQL, [id, id]);
    const textsStopped = useTextsStopped(id);
    const consent = useQuery<ConsentDbRow>(CLIENT_CONSENT_SQL, [id]).data[0];
    const zone = useBusinessZone();
    const offersDeclined =
        consent?.status === "withdrawn" && textsStopped === null
            ? s.record.offersDeclined(formatDate(parseTimestamp(consent.created_at), zone))
            : null;
    const row = client.data[0];
    const replica = useReplicaLoad([client, visits, subjects, notes], row === undefined);
    // a record opened as soon as it was created reaches the replica a moment later
    const arrival = useArrival(id === "" ? null : clientArrival(id), row === undefined ? 0 : 1);
    const load: Load =
        arrival === "arriving" && replica.state === "empty"
            ? { ...replica, state: "loading" }
            : replica;
    const record = useMemo(() => {
        if (row === undefined) return null;
        const now = new Date();
        const all = visits.data.map(toVisit);
        const done = all.filter(
            (v) =>
                v.status === "completed" &&
                (earlier === null || v.start >= parseTimestamp(earlier.before)),
        );
        return {
            client: toListRow(row),
            subjects: subjects.data.map(toSubject),
            notes: notes.data.map((n) => toNote(n, viewerStaffId)),
            upcoming: all.filter((v) => isAhead(v, now)).reverse(),
            lastVisitAt:
                done[0]?.start ??
                (earlier?.last_completed_at == null
                    ? null
                    : parseTimestamp(earlier.last_completed_at)),
            visits: done.length + (earlier?.completed ?? 0),
            methods: methods.data,
            plans: plans.data.map((p) => toPlan(p, zone)),
            textsStopped,
            offersDeclined,
        };
    }, [
        textsStopped,
        offersDeclined,
        zone,
        row,
        visits.data,
        subjects.data,
        notes.data,
        methods.data,
        plans.data,
        viewerStaffId,
        earlier,
    ]);
    return { load, record };
}

export interface DuplicateMatch {
    client: ClientListRow;
    // A number belongs to one client, so this one can't be saved until it changes.
    phoneTaken: boolean;
}

/** Existing clients holding the phone being typed, then any with the exact name. */
function findDuplicates(
    draft: { name: string; phone: string },
    rows: readonly ClientListRow[],
    exceptId: string | null,
): DuplicateMatch[] {
    const phone = normalizePhone(draft.phone);
    const name = fold(draft.name);
    const others = rows.filter((c) => c.id !== exceptId);
    return [
        ...others
            .filter((c) => phone !== null && normalizePhone(c.phone) === phone)
            .map((c) => ({ client: c, phoneTaken: true })),
        ...others
            .filter((c) => name.length > 3 && fold(c.name) === name)
            .map((c) => ({ client: c, phoneTaken: false })),
    ];
}

/** The client a refused save named as already holding the phone, for as long as it is typed. */
function takenMatch(
    taken: { phone: string; clientId: string } | null,
    phone: string,
    rows: readonly ClientListRow[],
): DuplicateMatch | null {
    if (taken?.phone !== normalizePhone(phone)) return null;
    const holder = rows.find((c) => c.id === taken.clientId);
    return holder === undefined ? null : { client: holder, phoneTaken: true };
}

interface ClientDraft {
    name: string;
    phone: string;
    tags: string[];
    consent: boolean;
    subjectName: string;
    subjectDetail: string;
}

type DraftErrors = Partial<Record<"name" | "phone" | "contact" | "subject", string>>;

function validateDraft(d: ClientDraft): DraftErrors {
    const e: DraftErrors = {};
    if (d.name.trim() === "") e.name = s.edit.nameRequired;
    else if (nameTooLong(d.name)) e.name = s.edit.nameTooLong(NAME_MAX);
    if (nameTooLong(d.subjectName)) e.subject = strings.subjects.tooLong(NAME_MAX);
    if (d.phone.trim() !== "" && normalizePhone(d.phone) === null) e.phone = s.edit.phoneInvalid;
    if (d.phone.trim() === "") e.contact = s.edit.contactRequired;
    return e;
}

export const CLIENT_CONSENT_SQL = `
SELECT cn.status, cn.source, cn.created_at, cn.expires_at, ${staffNameSql("st")} AS recorded_by_name
FROM consents cn LEFT JOIN staff st ON st.user_id = cn.recorded_by
WHERE cn.client_id = ? AND NOT (cn.source = 'reply' AND cn.status = 'granted')
ORDER BY cn.created_at DESC, cn.id DESC LIMIT 1`;

interface ConsentDbRow {
    status: string;
    source: string;
    created_at: string;
    expires_at: string | null;
    recorded_by_name: string | null;
}

// mirrors the server's allows_marketing, so the toggle shows whether offers go out now
function offersAllowed(row: ConsentDbRow | undefined): boolean {
    if (row === undefined || row.status === "withdrawn") return false;
    if (row.status !== "implied" || row.expires_at === null) return true;
    return parseTimestamp(row.expires_at) > new Date();
}

function consentNote(row: ConsentDbRow | undefined, zone: string): string | null {
    if (row === undefined) return null;
    const when = formatDate(parseTimestamp(row.created_at), zone);
    const who = row.recorded_by_name ?? s.history.teammate;
    const inPerson = row.source === "in_person";
    if (row.status === "granted")
        return inPerson
            ? s.edit.consentRecorded(when, who)
            : s.edit.consentAgreedBy(row.source, when);
    if (row.status === "withdrawn")
        return inPerson
            ? s.edit.consentDeclined(when, who)
            : s.edit.consentDeclinedBy(row.source, when);
    if (row.expires_at === null) return null;
    const expires = parseTimestamp(row.expires_at);
    return expires <= new Date() ? null : s.edit.consentImplied(formatDate(expires, zone));
}

export interface ClientEditor {
    mode: "add" | "edit";
    client: ClientListRow | null;
    draft: ClientDraft;
    set: <K extends keyof ClientDraft>(key: K, value: ClientDraft[K]) => void;
    errors: DraftErrors;
    duplicates: DuplicateMatch[];
    ignoreDuplicates: () => void;
    dirty: boolean;
    consentNote: string | null;
    textsStopped: string | null;
    consentLocked: boolean;
    archivedNote: string | null;
    archiveBody: string;
    busy: boolean;
    error: string | null;
    submit: () => void;
    archive: () => void;
    restore: () => void;
    tagSuggestions: TagCount[];
    firstSubject: { kind: SubjectKind; detail: SubjectField } | null;
}

const EMPTY_DRAFT: ClientDraft = {
    name: "",
    phone: "",
    tags: [],
    consent: false,
    subjectName: "",
    subjectDetail: "",
};

type ContactFields = Pick<ClientDraft, "name" | "phone" | "tags">;
const CONTACT_FIELDS: readonly string[] = ["name", "phone", "tags"];

function contactOf(client: { name: string; phone: string | null; tags: string[] }): ContactFields {
    return { name: client.name, phone: formatPhone(client.phone), tags: client.tags };
}

/** Add when `clientId` is null, edit otherwise. Errors show after the first submit. */
export function useClientEditor(
    api: ApiLike,
    directory: readonly ClientListRow[],
    clientId: string | null,
    onSaved: (id: string) => void,
): ClientEditor {
    const client = directory.find((c) => c.id === clientId) ?? null;
    const zone = useBusinessZone();
    const kind = useSubjectKind();
    const members = useLiveMembers();
    const consentRow = useQuery<ConsentDbRow>(CLIENT_CONSENT_SQL, [clientId ?? ""]).data[0];
    const agreed = offersAllowed(consentRow);
    // an edited record keeps only the fields touched, so a field synced in meanwhile shows through
    const synced = useSyncedDraft(client === null ? null : contactOf(client));
    const [added, setAdded] = useState<ClientDraft>(EMPTY_DRAFT);
    const [consent, setConsent] = useState<boolean | null>(null);
    const contact = { ...added, ...(synced.values ?? {}) };
    const textsStopped = useNumberStopped(normalizePhone(contact.phone));
    // only a START from the number lifts its STOP, so staff can't turn texts back on
    const consentLocked = textsStopped !== null;
    // a choice made before the STOP landed must not resurface once it lifts
    if (consentLocked && consent !== null) setConsent(null);
    const draft: ClientDraft = {
        ...contact,
        consent: consentLocked ? false : (consent ?? agreed),
    };
    const [tried, setTried] = useState(false);
    const [ignored, setIgnored] = useState(false);
    const [taken, setTaken] = useState<{ phone: string; clientId: string } | null>(null);
    const { busy, error, setError, run } = useAsyncAction();
    const lifecycle = useClientLifecycle(api, client?.id ?? null);
    const attempt = useRef<Attempt | null>(null);
    const set = <K extends keyof ClientDraft>(key: K, value: ClientDraft[K]): void => {
        if (key === "consent") {
            // iOS's Switch still fires while disabled
            if (!consentLocked) setConsent(value as boolean);
        } else if (client !== null && CONTACT_FIELDS.includes(key))
            synced.set(key as keyof ContactFields, value as ContactFields[keyof ContactFields]);
        else setAdded((d) => ({ ...d, [key]: value }));
        setError(null);
    };
    const consentChanged = !consentLocked && consent !== null && consent !== agreed;
    const contactChanged =
        client === null || synced.changes.name !== undefined || synced.changes.phone !== undefined;
    const found = contactChanged ? findDuplicates(draft, directory, clientId) : [];
    const refused = takenMatch(taken, draft.phone, directory);
    const duplicates = [
        ...(refused !== null && !found.some((m) => m.phoneTaken) ? [refused] : []),
        ...found.filter((m) => m.phoneTaken || !ignored),
    ];
    const dirty =
        consentChanged ||
        (client === null ? JSON.stringify(added) !== JSON.stringify(EMPTY_DRAFT) : synced.dirty);

    // a refusal naming a client this device knows shows as that match; any other stays an error
    const holdsPhone = (e: unknown, phone: string | null): boolean => {
        const holder = failedDetail(e).client_id;
        if (failedCode(e) !== "phone_taken" || phone === null || typeof holder !== "string")
            return false;
        setTaken({ phone, clientId: holder });
        return directory.some((c) => c.id === holder);
    };

    const submit = (): void => {
        setTried(true);
        if (Object.keys(validateDraft(draft)).length > 0) return;
        if (duplicates.some((m) => m.phoneTaken)) return;
        const body = {
            name: draft.name.trim(),
            phone: normalizePhone(draft.phone),
            tags: draft.tags,
        };
        const subjectName = draft.subjectName.trim();
        const write = async (): Promise<void> => {
            if (client === null) {
                const input = {
                    ...body,
                    marketing_consent: draft.consent,
                    subject:
                        kind === null || subjectName === ""
                            ? null
                            : {
                                  name: subjectName,
                                  attributes: {
                                      [leadField(kind).key]: blankToNull(draft.subjectDetail),
                                  },
                              },
                };
                const saved = expectClient(
                    await api.post<{ id: string }>("/v1/clients", input, {
                        idempotencyKey: attemptKey(attempt, input),
                    }),
                );
                attempt.current = null;
                onSaved(saved.id);
                return;
            }
            const sent = synced.changes;
            const input = {
                ...(sent.name === undefined ? {} : { name: body.name }),
                ...(sent.phone === undefined ? {} : { phone: body.phone }),
                ...(sent.tags === undefined ? {} : { tags: body.tags }),
                ...(consentChanged ? { marketing_consent: draft.consent } : {}),
            };
            const saved = await api.patch<{ name: string; phone: string | null; tags: string[] }>(
                `/v1/clients/${client.id}`,
                input,
                { idempotencyKey: attemptKey(attempt, [client.id, input]) },
            );
            attempt.current = null;
            synced.settle(sent, contactOf(saved));
            onSaved(client.id);
        };
        run(
            async () => {
                try {
                    await write();
                } catch (e) {
                    if (!holdsPhone(e, body.phone)) throw e;
                }
            },
            { errorMessage: (e) => failureMessage(e, s.edit.saveError) },
        );
    };

    const tags = tagDirectory(directory);
    return {
        mode: client === null ? "add" : "edit",
        client,
        draft,
        set,
        errors: tried ? validateDraft(draft) : {},
        duplicates,
        ignoreDuplicates: () => {
            setIgnored(true);
        },
        dirty,
        consentNote: consentNote(consentRow, zone),
        textsStopped,
        consentLocked,
        archivedNote:
            client?.archived === true
                ? client.archivedAt === null
                    ? s.edit.archivedNoDate
                    : s.edit.archivedBanner(formatDate(client.archivedAt, zone))
                : null,
        archiveBody:
            client !== null && members.has(client.id)
                ? s.edit.archiveBodyMember
                : s.edit.archiveBody,
        busy: busy || lifecycle.busy,
        error: error ?? lifecycle.error,
        submit,
        archive: lifecycle.archive,
        restore: lifecycle.restore,
        tagSuggestions: tags.filter((t) => !draft.tags.includes(t.tag)),
        firstSubject: client === null && kind !== null ? { kind, detail: leadField(kind) } : null,
    };
}

export const CLIENT_INVOICES_SQL = `
SELECT i.id, i.number, ${invoiceStatusSql("i")} AS status, i.total_cents,
       COALESCE(i.issued_at, i.created_at) AS at
FROM invoices i WHERE i.client_id = ?`;

export const CLIENT_PAYMENTS_SQL = `
SELECT p.id, p.kind, p.amount_cents, COALESCE(p.paid_at, p.created_at) AS at
FROM payments p WHERE p.client_id = ? AND p.status = 'succeeded'`;

export const CLIENT_MESSAGES_SQL = `
SELECT m.id, m.direction, m.body, m.created_at AS at
FROM messages m JOIN threads t ON t.id = m.thread_id
WHERE t.client_id = ? AND m.broadcast_id IS NULL`;

const VISITS_SOURCE = "visits";

// Older history's sources: each thread since it began, and visits since the client was added.
export const CLIENT_HISTORY_SOURCES_SQL = `
SELECT t.id, t.created_at FROM threads t WHERE t.client_id = ?1
UNION ALL SELECT '${VISITS_SOURCE}', c.created_at FROM clients c WHERE c.id = ?1`;

interface MessageRow {
    id: string;
    direction: string;
    body: string | null;
    at: string;
}

type Schemas = import("@clientbridge/api-client").components["schemas"];

// One paged read of history older than the device keeps: the visits, or one thread's messages.
interface OlderSource {
    // when the source began, so a merge that moves it earlier reads it again
    from: string;
    more: boolean;
    before: string;
    beforeId: string | null;
}

/** Entries older than the newest point a still-paging source has reached would leave gaps. */
export function historyHorizon(
    sources: readonly Pick<OlderSource, "more" | "before">[],
): Date | null {
    const open = sources.filter((x) => x.more).map((x) => parseTimestamp(x.before));
    return open.length === 0 ? null : new Date(Math.max(...open.map(Number)));
}

/** Rows by id, the device's copy winning over a page read from the server. */
export function mergeById<T extends { id: string }>(older: readonly T[], local: readonly T[]): T[] {
    return [...new Map([...older, ...local].map((row) => [row.id, row])).values()];
}

interface OlderHistory {
    clientId: string;
    visits: VisitRow[];
    messages: MessageRow[];
    sources: Record<string, OlderSource>;
    // the last read found no connection, so the device's own older entries show despite the gaps
    offline: boolean;
}

/** The sources that began before the device's history, each where its paging stopped. */
function olderSources(
    origins: readonly { id: string; created_at: string }[],
    start: Date,
    read: Record<string, OlderSource>,
): [string, OlderSource][] {
    const before = start.toISOString();
    return origins
        .filter((o) => parseTimestamp(o.created_at) < start)
        .map((o) => {
            const kept = read[o.id];
            return [
                o.id,
                kept?.from === o.created_at
                    ? kept
                    : { from: o.created_at, more: true, before, beforeId: null },
            ];
        });
}

async function readOlder(
    api: ApiLike,
    clientId: string,
    id: string,
    source: OlderSource,
): Promise<{ id: string; visits: VisitRow[]; messages: MessageRow[]; source: OlderSource }> {
    const params = new URLSearchParams({ before: source.before });
    if (source.beforeId !== null) params.set("before_id", source.beforeId);
    if (id === VISITS_SOURCE) {
        params.set("client_id", clientId);
        const page = await api.get<Schemas["VisitPage"]>(
            `/v1/bookings/visits?${params.toString()}`,
        );
        const last = page.visits[page.visits.length - 1];
        return {
            id,
            visits: page.visits.map((v) => ({ ...v, waitlist_closed: v.waitlist_closed ? 1 : 0 })),
            messages: [],
            source: {
                ...source,
                more: page.more,
                before: last?.starts_at ?? source.before,
                beforeId: last?.id ?? source.beforeId,
            },
        };
    }
    const page = await api.get<Schemas["ConversationPage"]>(
        `/v1/threads/${id}/messages?${params.toString()}`,
    );
    const last = page.messages[page.messages.length - 1];
    return {
        id,
        visits: [],
        messages: page.messages
            .filter((m) => m.broadcast_id === null)
            .map((m) => ({ id: m.id, direction: m.direction, body: m.body, at: m.created_at })),
        source: {
            ...source,
            more: page.more,
            before: last?.created_at ?? source.before,
            beforeId: last?.id ?? source.beforeId,
        },
    };
}

export type ClientHistoryFilter = "all" | "visits" | "money" | "messages" | "notes";

type HistoryKind = "visit" | "booked" | "invoice" | "payment" | "refund" | "message" | "note";

interface HistoryEntry {
    key: string;
    kind: HistoryKind;
    filter: Exclude<ClientHistoryFilter, "all">;
    at: Date;
    label: string;
    detail?: string | undefined;
    quote?: string | undefined;
    aside?: string | undefined;
    icon: IconName;
    intent: Intent;
}

const FILTER_OF: Record<HistoryKind, HistoryEntry["filter"]> = {
    visit: "visits",
    booked: "visits",
    invoice: "money",
    payment: "money",
    refund: "money",
    message: "messages",
    note: "notes",
};

const ICON_OF: Record<HistoryKind, IconName> = {
    visit: "checkCircle",
    booked: "calendar",
    invoice: "invoices",
    payment: "dollar",
    refund: "refresh",
    message: "inbox",
    note: "edit",
};

function entry(
    kind: HistoryKind,
    rest: Omit<HistoryEntry, "kind" | "filter" | "icon" | "intent"> & {
        intent?: Intent;
        icon?: IconName;
    },
): HistoryEntry {
    return {
        kind,
        filter: FILTER_OF[kind],
        icon: ICON_OF[kind],
        intent: rest.intent ?? "neutral",
        ...rest,
    };
}

/** The shared timeline's row for one history entry; the month heading carries the year. */
export function toTimeline(e: HistoryEntry, zone: string): TimelineEntry {
    return {
        key: e.key,
        label: e.label,
        detail: e.detail,
        at: formatParts([formatShortDay(e.at, zone), formatTime(e.at, zone)]),
        intent: e.intent,
        icon: e.icon,
        quote: e.quote,
        aside: e.aside,
    };
}

interface HistoryGroup {
    key: string;
    label: string;
    entries: HistoryEntry[];
}

export interface NoteComposer {
    open: boolean;
    show: () => void;
    cancel: () => void;
    body: string;
    setBody: (v: string) => void;
    pinned: boolean;
    setPinned: (v: boolean) => void;
    about: string;
    setAbout: (v: string) => void;
    busy: boolean;
    error: string | null;
    submit: () => void;
}

/** Note box: the client, which subject or which visit it is about, and whether it is pinned. */
export function useNoteComposer(
    api: ApiLike,
    target: { clientId: string } | { bookingId: string },
    onSaved?: () => void,
    initialAbout = "client",
): NoteComposer {
    const [open, setOpen] = useState(false);
    const [body, setBody] = useState("");
    const [pinned, setPinned] = useState(false);
    const [about, setAbout] = useState(initialAbout);
    const { busy, error, setError, run } = useAsyncAction();
    return {
        open,
        show: () => {
            setOpen(true);
        },
        cancel: () => {
            setOpen(false);
            setBody("");
            setPinned(false);
            setError(null);
        },
        body,
        setBody: (v) => {
            setBody(v);
            setError(null);
        },
        pinned,
        setPinned,
        about,
        setAbout,
        busy,
        error,
        submit: () => {
            if (body.trim() === "") {
                setError(s.history.noteRequired);
                return;
            }
            const parent =
                "bookingId" in target
                    ? { parent_type: "booking", parent_id: target.bookingId }
                    : about !== "client"
                      ? { parent_type: "subject", parent_id: about }
                      : { parent_type: "client", parent_id: target.clientId };
            run(
                async () => {
                    await api.post("/v1/notes", {
                        ...parent,
                        body: body.trim(),
                        pinned,
                    });
                    setBody("");
                    setPinned(false);
                    setOpen(false);
                    onSaved?.();
                },
                { errorMessage: s.history.noteError },
            );
        },
    };
}

interface NoteActions {
    busyId: string | null;
    error: string | null;
    togglePin: (note: ClientNote) => void;
    edit: (note: ClientNote, body: string) => void;
    remove: (note: ClientNote) => void;
}

export function useNoteActions(api: ApiLike): NoteActions {
    const [busyId, setBusyId] = useState<string | null>(null);
    const { busy, error, run } = useAsyncAction();
    const act = (id: string, fn: () => Promise<unknown>): void => {
        setBusyId(id);
        run(fn, { errorMessage: s.history.noteChangeError });
    };
    return {
        busyId: busy ? busyId : null,
        error,
        togglePin: (n) => {
            act(n.id, () => api.patch(`/v1/notes/${n.id}`, { pinned: !n.pinned }));
        },
        edit: (n, body) => {
            if (body.trim() === "") return;
            act(n.id, () => api.patch(`/v1/notes/${n.id}`, { body: body.trim() }));
        },
        remove: (n) => {
            act(n.id, () => api.delete(`/v1/notes/${n.id}`));
        },
    };
}

export interface ClientHistory {
    load: Load;
    hasOlder: boolean;
    showOlder: () => void;
    // history older than the device keeps, read page by page while online
    older: { busy: boolean; error: string | null };
    emptyMessage: string;
    filter: ClientHistoryFilter;
    setFilter: (f: ClientHistoryFilter) => void;
    filters: { key: ClientHistoryFilter; label: string; hint: string }[];
    groups: HistoryGroup[];
    upcoming: HistoryEntry[];
    notes: ClientNote[];
    pinned: ClientNote[];
    subjects: SubjectRow[];
}

/** Every visit, invoice, payment, message, review and note for one client, newest first. */
export function useClientHistory(
    api: ApiLike,
    clientId: string,
    viewerStaffId: string | null,
): ClientHistory {
    const zone = useBusinessZone();
    const subjectKind = useSubjectKind();
    const localVisits = useQuery<VisitRow>(CLIENT_VISITS_SQL, [clientId]);
    const subjects = useQuery<SubjectDbRow>(CLIENT_SUBJECTS_SQL, [clientId]);
    const notes = useQuery<NoteDbRow>(CLIENT_NOTES_SQL, [clientId, clientId]);
    const invoices = useQuery<{
        id: string;
        number: number | null;
        status: string;
        total_cents: number;
        at: string;
    }>(CLIENT_INVOICES_SQL, [clientId]);
    const payments = useQuery<{ id: string; kind: string; amount_cents: number; at: string }>(
        CLIENT_PAYMENTS_SQL,
        [clientId],
    );
    const localMessages = useQuery<MessageRow>(CLIENT_MESSAGES_SQL, [clientId]);
    const origins = useQuery<{ id: string; created_at: string }>(CLIENT_HISTORY_SOURCES_SQL, [
        clientId,
    ]);
    const start = useMemo(() => historyStart(), []);
    const [olderState, setOlder] = useState<OlderHistory | null>(null);
    const older = olderState?.clientId === clientId ? olderState : null;
    const sources = useMemo(
        () => olderSources(origins.data, start, older?.sources ?? {}),
        [origins.data, start, older?.sources],
    );
    const fetching = useAsyncAction();
    const visitRows = useMemo(
        () => mergeById(older?.visits ?? [], localVisits.data),
        [older?.visits, localVisits.data],
    );
    const messageRows = useMemo(
        () => mergeById(older?.messages ?? [], localMessages.data),
        [older?.messages, localMessages.data],
    );
    const horizon = historyHorizon(sources.map(([, x]) => x));
    const offline = older?.offline === true;
    const [months, setMonths] = useState(3);
    const [filter, setFilter] = useState<ClientHistoryFilter>("all");
    const subjectRows = useMemo(() => subjects.data.map(toSubject), [subjects.data]);
    const noteRows = useMemo(
        () => notes.data.map((n) => toNote(n, viewerStaffId)),
        [notes.data, viewerStaffId],
    );

    const { all, upcoming } = useMemo(() => {
        const now = new Date();
        const out: HistoryEntry[] = [];
        const ahead: HistoryEntry[] = [];
        for (const v of visitRows.map(toVisit)) {
            const label = v.title;
            if (isAhead(v, now)) {
                ahead.push(
                    entry("booked", {
                        key: `up_${v.id}`,
                        at: v.start,
                        label,
                        detail: v.staffName ?? undefined,
                        intent: "accent",
                    }),
                );
                continue;
            }
            if (v.start > now) continue;
            const off = v.waitlistClosed
                ? s.history.waitlistClosed
                : v.status === "canceled"
                  ? s.history.canceled
                  : v.status === "no_show"
                    ? s.history.noShow
                    : null;
            out.push(
                entry("visit", {
                    icon: subjectKind === null ? "checkCircle" : SUBJECT_ICON[subjectKind],
                    key: v.id,
                    at: v.start,
                    label,
                    detail: formatParts([v.staffName, off]) || undefined,
                    intent:
                        v.status === "no_show"
                            ? "danger"
                            : v.status === "canceled"
                              ? "neutral"
                              : "accent",
                }),
            );
        }
        for (const i of invoices.data) {
            const label =
                i.status === "draft"
                    ? s.history.invoiceDrafted(String(i.number ?? ""))
                    : i.status === "void"
                      ? s.history.invoiceVoid(String(i.number ?? ""))
                      : s.history.invoiceSent(String(i.number ?? ""));
            out.push(
                entry("invoice", {
                    key: i.id,
                    at: parseTimestamp(i.at),
                    label,
                    detail: i.status === "overdue" ? s.history.overdue : undefined,
                    aside: formatMoney(i.total_cents, BUSINESS_CURRENCY),
                    intent: i.status === "overdue" ? "danger" : "neutral",
                }),
            );
        }
        for (const p of payments.data) {
            const refund = p.kind === "refund";
            out.push(
                entry(refund ? "refund" : "payment", {
                    key: p.id,
                    at: parseTimestamp(p.at),
                    label: refund
                        ? s.history.refundIssued
                        : p.kind === "deposit"
                          ? s.history.depositReceived
                          : s.history.paymentReceived,
                    aside: refund
                        ? `−${formatMoney(p.amount_cents, BUSINESS_CURRENCY)}`
                        : formatMoney(p.amount_cents, BUSINESS_CURRENCY),
                    intent: refund ? "warning" : "success",
                }),
            );
        }
        for (const m of messageRows) {
            const inbound = m.direction === "in";
            const label = inbound ? s.history.textReceived : s.history.textSent;
            out.push(
                entry("message", {
                    key: m.id,
                    at: parseTimestamp(m.at),
                    label,
                    quote: m.body ?? undefined,
                }),
            );
        }
        for (const n of noteRows)
            out.push(
                entry("note", {
                    key: n.id,
                    at: n.at,
                    label: n.pinned ? s.history.pinnedNote : s.history.note,
                    quote: n.body,
                    detail: formatParts([n.author, n.subjectName]),
                }),
            );
        return {
            all: out.sort((a, b) => +b.at - +a.at),
            upcoming: ahead.sort((a, b) => +a.at - +b.at),
        };
    }, [visitRows, invoices.data, payments.data, messageRows, noteRows]);

    const load = useReplicaLoad(
        [localVisits, notes, invoices, payments, localMessages],
        all.length + upcoming.length === 0 && horizon === null,
    );
    const known = horizon === null || offline ? all : all.filter((e) => e.at >= horizon);
    const shown = filter === "all" ? known : known.filter((e) => e.filter === filter);
    const groups: HistoryGroup[] = [];
    for (const e of shown) {
        const key = dateKey(e.at, zone).slice(0, 7);
        const group = groups.find((g) => g.key === key);
        if (group === undefined)
            groups.push({ key, label: formatMonthYear(e.at, zone), entries: [e] });
        else group.entries.push(e);
    }
    const count = (f: ClientHistoryFilter): number =>
        f === "all" ? known.length : known.filter((e) => e.filter === f).length;
    // the device keeps whole UTC months, so its window opens on a UTC month
    const quietSince = horizon === null || offline ? null : formatMonthYear(horizon, "UTC");
    const loadOlder = (): void => {
        // only the sources holding the horizon back; the rest already reach further
        const due = sources.filter(
            ([, x]) => x.more && parseTimestamp(x.before).getTime() === horizon?.getTime(),
        );
        const read = older ?? { clientId, visits: [], messages: [], sources: {}, offline: false };
        fetching.run(
            async () => {
                const settled = await Promise.allSettled(
                    due.map(([id, x]) => readOlder(api, clientId, id, x)),
                );
                const pages = settled.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
                const failed = settled.find((r) => r.status === "rejected");
                const offline = failed !== undefined && isConnectionFailure(failed.reason);
                setOlder({
                    clientId,
                    visits: mergeById(
                        read.visits,
                        pages.flatMap((p) => p.visits),
                    ),
                    messages: mergeById(
                        read.messages,
                        pages.flatMap((p) => p.messages),
                    ),
                    sources: {
                        ...Object.fromEntries(sources),
                        ...Object.fromEntries(pages.map((p) => [p.id, p.source])),
                    },
                    offline,
                });
                setMonths(Number.MAX_SAFE_INTEGER);
                if (failed !== undefined) throw failed.reason;
            },
            {
                errorMessage: (error) =>
                    isConnectionFailure(error) ? s.history.olderOffline : s.history.olderFailed,
            },
        );
    };
    const filters: { key: ClientHistoryFilter; label: string }[] = [
        { key: "all", label: s.history.filterAll },
        { key: "visits", label: s.history.filterVisits },
        { key: "money", label: s.history.filterMoney },
        { key: "messages", label: s.history.filterMessages },
        { key: "notes", label: s.history.filterNotes },
    ];

    return {
        load,
        hasOlder: groups.length > months || horizon !== null,
        showOlder: () => {
            if (groups.length > months) setMonths(groups.length);
            else loadOlder();
        },
        older: { busy: fetching.busy, error: fetching.error },
        emptyMessage:
            known.length > 0
                ? s.history.emptyFilter
                : quietSince === null
                  ? s.history.empty
                  : s.history.emptySince(quietSince),
        filter,
        setFilter,
        filters: filters.map((f) => ({ ...f, hint: String(count(f.key)) })),
        groups: groups.slice(0, months),
        upcoming,
        notes: noteRows,
        pinned: noteRows.filter((n) => n.pinned),
        subjects: subjectRows,
    };
}

export interface WalletMethod {
    row: SavedCardRow;
    label: string;
    holder: string;
    bankName: string | null;
    status: { label: string; intent: Intent } | null;
    expiry: string | null;
    expiringSoon: boolean;
    isDefault: boolean;
    canBeDefault: boolean;
    pays: string[];
    added: string;
    note: string | null;
    /** The label with what tells two of the same card apart, for a screen reader. */
    name: string;
}

function walletMethod(row: MethodDbRow, now: Date, zone: string): WalletMethod {
    const mm = row.exp_month === null ? null : String(row.exp_month).padStart(2, "0");
    const yy = row.exp_year === null ? null : String(row.exp_year).slice(2);
    const lastDay =
        row.exp_month !== null && row.exp_year !== null
            ? zonedDate(row.exp_year, row.exp_month + 1, 0, 0, 0, zone)
            : null;
    const left = lastDay === null ? null : (lastDay.getTime() - now.getTime()) / 86_400_000;
    const bank = isMandate(row);
    const expiry =
        mm === null || yy === null || left === null
            ? null
            : left < 0
              ? s.wallet.expired(mm, yy)
              : left < 45
                ? s.wallet.expiresSoon(mm, yy)
                : s.wallet.expires(mm, yy);
    const added = s.wallet.added(formatDate(parseTimestamp(row.created_at), zone));
    const mandate: Record<string, string> = {
        active: s.wallet.mandateActive,
        pending: s.wallet.mandatePending,
        revoked: s.wallet.mandateRevoked,
    };
    return {
        row,
        label: savedCardLabel(row),
        holder: row.holder_name ?? "",
        bankName: row.bank_name,
        status: bank
            ? {
                  label: mandate[row.mandate_status] ?? row.mandate_status,
                  intent: mandateStatusIntent(row.mandate_status),
              }
            : null,
        expiry,
        expiringSoon: left !== null && left < 45,
        isDefault: isDefaultMethod(row),
        canBeDefault: canBeDefault(row),
        pays: row.pays === null ? [] : row.pays.split(", ").filter((p) => p !== ""),
        added,
        note: bank && row.mandate_status === "pending" ? s.wallet.mandatePendingNote : null,
        name: formatParts([savedCardLabel(row), expiry ?? row.bank_name, added]),
    };
}

export interface ClientWallet {
    load: Load;
    methods: WalletMethod[];
    expiring: WalletMethod | null;
    busyId: string | null;
    error: string | null;
    makeDefault: (id: string) => void;
    remove: (id: string) => void;
    removeMessage: (m: WalletMethod) => string;
    /** An archived client keeps what they have but takes on nothing new. */
    archived: boolean;
}

/** A client's saved cards and bank accounts with the details that cause problems: expiry, mandate, plans. */
export function useClientWallet(api: ApiLike, clientId: string): ClientWallet {
    const query = useQuery<MethodDbRow>(CLIENT_METHODS_SQL, [clientId]);
    const status = useQuery<{ status: string }>(CLIENT_STATUS_SQL, [clientId]).data[0]?.status;
    const zone = useBusinessZone();
    const methods = useMemo(() => {
        const now = new Date();
        return query.data.map((r) => walletMethod(r, now, zone));
    }, [query.data, zone]);
    const load = useReplicaLoad([query], methods.length === 0);
    const [busyId, setBusyId] = useState<string | null>(null);
    const { busy, error, run } = useAsyncAction();
    const act = (id: string, fn: () => Promise<unknown>, message: string): void => {
        setBusyId(id);
        run(fn, { errorMessage: (e) => failureMessage(e, message) });
    };
    return {
        load,
        methods,
        expiring: methods.find((m) => m.expiringSoon) ?? null,
        busyId: busy ? busyId : null,
        error,
        makeDefault: (id) => {
            act(id, () => setDefaultCard(api, id), s.wallet.defaultError);
        },
        remove: (id) => {
            act(id, () => detachCard(api, id), s.wallet.removeError);
        },
        removeMessage: (m) => {
            if (m.pays.length === 0) return s.wallet.removeBody;
            const plans = formatList(m.pays, "unit");
            const others = methods.filter((o) => o.row.id !== m.row.id && isChargeable(o.row));
            const next = others.find((o) => o.isDefault) ?? others.at(-1);
            return next === undefined
                ? s.wallet.removeBodyLast(plans)
                : s.wallet.removeBodyInUse(plans, next.label);
        },
        archived: status !== undefined && status !== "active",
    };
}

interface TagState {
    tag: string;
    count: number;
    on: number;
}

export interface ClientSelection {
    selected: string[];
    toggle: (id: string) => void;
    setAll: (ids: readonly string[]) => void;
    clear: () => void;
    isSelected: (id: string) => boolean;
    tagState: TagState[];
    pendingTags: Record<string, boolean>;
    toggleTag: (tag: string) => void;
    addTag: (tag: string) => void;
    apply: (onApplied?: () => void) => void;
    archive: () => void;
    archiveBody: string;
    busy: boolean;
    archiving: boolean;
    error: string | null;
    done: string | null;
    canMerge: boolean;
}

/** Multi-select over the list, with the tag state of the selection for a bulk tag editor. */
export function useClientSelection(api: ApiLike, rows: readonly ClientListRow[]): ClientSelection {
    const [selected, setSelected] = useState<string[]>([]);
    const [pending, setPending] = useState<Record<string, boolean>>({});
    const [extra, setExtra] = useState<string[]>([]);
    const [done, setDone] = useState<string | null>(null);
    const tagAttempt = useRef<Attempt | null>(null);
    const archiveAttempt = useRef<Attempt | null>(null);
    const tagging = useAsyncAction();
    const archiving = useAsyncAction();
    const members = useLiveMembers();
    const directory = tagDirectory(rows);
    const tagsById = new Map(rows.map((r) => [r.id, r.tags]));
    const tagsOf = (id: string): string[] => tagsById.get(id) ?? [];
    const names = [
        ...directory.map((t) => t.tag),
        ...extra.filter((t) => !directory.some((d) => d.tag === t)),
    ];
    const tagState = names.map((tag) => ({
        tag,
        count: directory.find((t) => t.tag === tag)?.count ?? 0,
        on: selected.filter((id) => tagsOf(id).includes(tag)).length,
    }));
    const reset = (message: string): void => {
        setSelected([]);
        setPending({});
        setExtra([]);
        setDone(message);
    };
    return {
        selected,
        toggle: (id) => {
            setDone(null);
            setSelected((x) => (x.includes(id) ? x.filter((y) => y !== id) : [...x, id]));
        },
        setAll: (ids) => {
            setDone(null);
            setSelected([...ids]);
        },
        clear: () => {
            setSelected([]);
            setPending({});
        },
        isSelected: (id) => selected.includes(id),
        tagState,
        pendingTags: pending,
        toggleTag: (tag) => {
            setPending((p) => {
                const current =
                    p[tag] ?? (tagState.find((t) => t.tag === tag)?.on ?? 0) === selected.length;
                return { ...p, [tag]: !current };
            });
        },
        addTag: (raw) => {
            const tag = cleanTag(raw);
            if (tag === "") return;
            if (!names.includes(tag)) setExtra((e) => [...e, tag]);
            setPending((p) => ({ ...p, [tag]: true }));
        },
        apply: (onApplied) => {
            const ids = selected;
            if (ids.length > CLIENT_BULK_MAX) {
                tagging.setError(s.tidy.tooMany(CLIENT_BULK_MAX));
                return;
            }
            const set = pending;
            const key = attemptKey(tagAttempt, { client_ids: ids, set });
            tagging.run(
                () =>
                    api.post("/v1/clients/tags", { client_ids: ids, set }, { idempotencyKey: key }),
                {
                    errorMessage: (e) => failureMessage(e, s.tidy.tagError),
                    onSuccess: () => {
                        tagAttempt.current = null;
                        reset(s.tidy.tagsUpdated(ids.length));
                        onApplied?.();
                    },
                },
            );
        },
        archive: () => {
            const ids = selected;
            if (ids.length > CLIENT_BULK_MAX) {
                archiving.setError(s.tidy.tooMany(CLIENT_BULK_MAX));
                return;
            }
            const key = attemptKey(archiveAttempt, { client_ids: ids });
            archiving.run(
                () => api.post("/v1/clients/archive", { client_ids: ids }, { idempotencyKey: key }),
                {
                    errorMessage: (e) => failureMessage(e, s.tidy.archiveError),
                    onSuccess: () => {
                        archiveAttempt.current = null;
                        reset(s.tidy.archived(ids.length));
                    },
                },
            );
        },
        archiveBody: selected.some((id) => members.has(id))
            ? s.tidy.archiveBodyMember
            : s.tidy.archiveBody,
        busy: tagging.busy,
        archiving: archiving.busy,
        error: tagging.error ?? archiving.error,
        done,
        canMerge: selected.length === 2,
    };
}

export const CLIENT_FOOTPRINT_SQL = `
SELECT c.id,
       (SELECT COUNT(*) FROM bookings b WHERE b.client_id = c.id AND b.deleted_at IS NULL) AS bookings,
       (SELECT group_concat(sj.name, ', ') FROM subjects sj
          WHERE sj.client_id = c.id AND sj.deleted_at IS NULL) AS subject_names,
       (SELECT COUNT(*) FROM subjects sj WHERE sj.client_id = c.id AND sj.deleted_at IS NULL) AS subject_count,
       (SELECT COUNT(*) FROM messages m JOIN threads t ON t.id = m.thread_id WHERE t.client_id = c.id) AS messages,
       (SELECT COUNT(*) FROM notes n WHERE n.parent_type = 'client' AND n.parent_id = c.id) AS notes,
       (SELECT COUNT(*) FROM accounts a WHERE a.owner_type = 'client' AND a.owner_id = c.id)
         + (SELECT COUNT(*) FROM payments p
              WHERE p.client_id = c.id AND p.status IN ('pending', 'succeeded')) AS money,
       (SELECT COUNT(*) FROM payment_methods pm WHERE pm.client_id = c.id) AS methods
FROM clients c WHERE c.id IN (?, ?)`;

interface FootprintRow {
    id: string;
    bookings: number;
    subject_names: string | null;
    subject_count: number;
    messages: number;
    notes: number;
    money: number;
    methods: number;
}

type MergeField = "name" | "phone";
type Side = "a" | "b";

export interface ClientMerge {
    keep: Side;
    setKeep: (side: Side) => void;
    sides: Record<Side, { client: ClientListRow; hint: string }>;
    fields: { key: MergeField; label: string; a: string; b: string; chosen: Side; same: boolean }[];
    choose: (key: MergeField, side: Side) => void;
    moves: string[];
    blocked: string | null;
    keptName: string;
    goneName: string;
    busy: boolean;
    error: string | null;
    submit: () => void;
}

/** The kept record takes the chosen value per field; everything the other record holds moves over. */
export function useClientMerge(
    api: ApiLike,
    a: ClientListRow,
    b: ClientListRow,
    onMerged: (keptName: string) => void,
): ClientMerge {
    const attempt = useRef<Attempt | null>(null);
    const zone = useBusinessZone();
    const kind = useSubjectKind();
    const word = kindWord(kind);
    const [keep, setKeepRaw] = useState<Side>("a");
    const [picks, setPicks] = useState<Partial<Record<MergeField, Side>>>({});
    const { busy, error, setError, run } = useAsyncAction();
    const prints = useQuery<FootprintRow>(CLIENT_FOOTPRINT_SQL, [a.id, b.id]).data;
    const printOf = (id: string): FootprintRow | undefined => prints.find((p) => p.id === id);
    const value = (c: ClientListRow, k: MergeField): string =>
        k === "phone" ? formatPhone(c.phone) : c.name;
    const fields = (["name", "phone"] as const).map((k) => {
        const va = value(a, k);
        const vb = value(b, k);
        const kept = keep === "a" ? va : vb;
        const fallback: Side = kept === "" ? (keep === "a" ? "b" : "a") : keep;
        return {
            key: k,
            label: s.tidy.field[k],
            a: va,
            b: vb,
            chosen: picks[k] ?? fallback,
            same: va === vb,
        };
    });
    const gone = keep === "a" ? b : a;
    const kept = keep === "a" ? a : b;
    const f = printOf(gone.id);
    const moves =
        f === undefined
            ? []
            : [
                  f.bookings > 0 ? s.tidy.moves.bookings(f.bookings) : null,
                  f.subject_names !== null && f.subject_names !== ""
                      ? s.tidy.moves.subjects(word, f.subject_names)
                      : null,
                  f.messages > 0 ? s.tidy.moves.messages(f.messages) : null,
                  f.notes > 0 ? s.tidy.moves.notes(f.notes) : null,
              ].filter((x): x is string => x !== null);
    const blocked =
        f === undefined
            ? null
            : f.money > 0
              ? s.tidy.blockedMoney
              : f.methods > 0
                ? s.tidy.blockedMethods
                : null;
    const side = (c: ClientListRow): { client: ClientListRow; hint: string } => {
        const p = printOf(c.id);
        return {
            client: c,
            hint: formatParts([
                formatPhone(c.phone),
                s.tidy.created(formatDate(c.since, zone)),
                p === undefined
                    ? ""
                    : kind !== null && p.subject_count > 0
                      ? s.tidy.footprintWith(word, p.bookings, p.subject_count)
                      : s.tidy.footprint(p.bookings),
            ]),
        };
    };
    const nameField = fields[0];
    const keptName = nameField === undefined ? kept.name : nameField[nameField.chosen] || kept.name;
    return {
        keep,
        setKeep: (sd) => {
            setKeepRaw(sd);
            setPicks({});
            setError(null);
        },
        sides: { a: side(a), b: side(b) },
        fields,
        choose: (k, sd) => {
            setPicks((p) => ({ ...p, [k]: sd }));
        },
        moves,
        blocked,
        keptName,
        goneName: gone.name,
        busy,
        // once the device sees why the merge can't happen, that notice replaces the refusal
        error: blocked === null ? error : null,
        submit: () => {
            const key = attemptKey(attempt, [kept.id, gone.id, fields, keep]);
            run(
                () =>
                    api.post(
                        `/v1/clients/${kept.id}/merge`,
                        {
                            from_client_id: gone.id,
                            fields: Object.fromEntries(
                                fields.map((x) => [x.key, x.chosen === keep ? "kept" : "other"]),
                            ),
                        },
                        { idempotencyKey: key },
                    ),
                {
                    errorMessage: (e) => failureMessage(e, s.tidy.mergeError),
                    onSuccess: () => {
                        attempt.current = null;
                        onMerged(keptName);
                    },
                },
            );
        },
    };
}

/** "Today" or "Wed, Oct 8" for the list's next visit column. */
export function nextVisitLabel(next: Date | null, zone: string): string {
    return next === null ? s.record.noUpcoming : relativeDay(next, zone);
}

export interface SubjectCard {
    subject: SubjectRow;
    line: string;
    equipment: EquipmentLine[];
    temperament: { label: string; nervous: boolean } | null;
    alerts: SubjectAlert[];
    visits: number;
    lastVisit: Date | null;
    next: Date | null;
}

function subjectCard(
    kind: SubjectKind | null,
    subject: SubjectRow,
    visits: readonly ClientVisit[],
    zone: string,
    now: Date = new Date(),
): SubjectCard {
    const own = visits.filter((v) => v.subjectId === subject.id);
    const done = own.filter((v) => v.status === "completed");
    const ahead = own.filter((v) => isAhead(v, now)).sort((a, b) => +a.start - +b.start);
    return {
        subject,
        line: subjectSummary(kind, subject.attributes, zone, now),
        equipment:
            subjectKindOf(kind, subject.attributes) === "site"
                ? equipmentLines(subject.attributes, zone, now)
                : [],
        temperament: subjectTemperament(kind, subject.attributes),
        alerts: subjectAlerts(kind, subject.attributes, now, zone),
        visits: done.length,
        lastVisit: done[0]?.start ?? null,
        next: ahead[0]?.start ?? null,
    };
}

/** A client's subjects as cards: who or what they are, what to watch for and their visits. */
export function useSubjectCards(clientId: string): {
    load: Load;
    kind: SubjectKind | null;
    cards: SubjectCard[];
} {
    const kind = useSubjectKind();
    const subjects = useQuery<SubjectDbRow>(CLIENT_SUBJECTS_SQL, [clientId]);
    const visits = useQuery<VisitRow>(CLIENT_VISITS_SQL, [clientId]);
    const zone = useBusinessZone();
    const cards = useMemo(() => {
        const all = visits.data.map(toVisit);
        return subjects.data.map((r) => subjectCard(kind, toSubject(r), all, zone));
    }, [kind, subjects.data, visits.data, zone]);
    return { load: useReplicaLoad([subjects, visits], cards.length === 0), kind, cards };
}
