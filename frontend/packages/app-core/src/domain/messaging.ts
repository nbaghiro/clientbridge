import { historyStart } from "@clientbridge/sync";
import { usePeoplePhotos } from "./files";
import { clientOwedSql } from "./ledger";

import { useBusinessQuery as useQuery } from "../hooks";

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import { type ApiLike, type Attempt, attemptKey, failedCode, failureMessage } from "../api";
import {
    formatDate,
    formatDateTime,
    formatRelativeTime,
    formatTime,
    formatWeekdayTime,
    parseTimestamp,
    relativeDay,
    sameDay,
    useBusinessZone,
    utcSql,
} from "../datetime";
import { BUSINESS_CURRENCY, formatParts, formatPhone } from "../format";
import { isConnectionFailure, type Load, useAsyncAction } from "../hooks";
import { strings } from "../strings";
import type { Intent, SelectOption } from "../ui";
import { type MarketingConsent, consentFor, smsSegments, useConsents } from "./broadcasts";
import { clientOption, mergeById, useClients } from "./clients";
import { staffNameSql } from "./staff";
import { onSessionEnd, useReplicaLoad } from "./sync";

type Schemas = import("@clientbridge/api-client").components["schemas"];

const m = strings.messaging;
// TextBody in the backend's schemas/messaging.py, which counts code points after trimming
const TEXT_MAX_LENGTH = 1000;

// past this many billed segments a composer says how many texts a message will send as
const SEGMENT_WARNING = 3;

/** How many texts a long message will go out as, or null while it fits in a few. */
export function segmentNote(body: string): string | null {
    const { segments } = smsSegments(body.trim());
    return segments > SEGMENT_WARNING ? m.manyTexts(segments) : null;
}

/** Why a text is too long to send, or null when the server will take it. */
export function textLengthError(body: string): string | null {
    const count = Array.from(body.trim()).length;
    return count > TEXT_MAX_LENGTH ? m.tooLong(TEXT_MAX_LENGTH, count) : null;
}

interface ThreadRow {
    id: string;
    client_id: string;
    last_message_at: string | null;
    unread_count: number;
    status: string;
    client_name: string | null;
    last_body: string | null;
}

export const THREADS_SQL = `
SELECT t.id, t.client_id,
       (SELECT MAX(m.created_at) FROM messages m WHERE m.thread_id = t.id) AS last_message_at,
       (SELECT COUNT(*) FROM messages m
        WHERE m.thread_id = t.id AND m.direction = 'in' AND m.status != 'read') AS unread_count,
       t.status,
       c.name AS client_name,
       (SELECT m.body FROM messages m WHERE m.thread_id = t.id ORDER BY m.created_at DESC LIMIT 1)
           AS last_body
FROM threads t
LEFT JOIN clients c ON c.id = t.client_id
ORDER BY last_message_at DESC`;

/** LEFT join so a deleted client's threads still list. */
export function useThreads(): ThreadRow[] {
    return useQuery<ThreadRow>(THREADS_SQL).data;
}

export const INBOX_SQL = `
SELECT t.id, t.client_id, t.status, t.created_at, c.name AS client_name, c.phone,
       (SELECT MAX(m.created_at) FROM messages m WHERE m.thread_id = t.id) AS last_message_at,
       (SELECT COUNT(*) FROM messages m
        WHERE m.thread_id = t.id AND m.direction = 'in' AND m.status != 'read') AS unread_count,
       (SELECT m.body FROM messages m WHERE m.thread_id = t.id ORDER BY m.created_at DESC LIMIT 1)
           AS last_body,
       (SELECT GROUP_CONCAT(s.name, ', ') FROM subjects s
          WHERE s.client_id = t.client_id AND s.deleted_at IS NULL)
           AS subject_names
FROM threads t
LEFT JOIN clients c ON c.id = t.client_id
ORDER BY last_message_at DESC`;

export const CONVERSATION_SQL = `
SELECT m.id, m.direction, m.body, m.status, m.created_at, ${staffNameSql("st")} AS author
FROM messages m LEFT JOIN staff st ON st.user_id = m.sent_by
WHERE m.thread_id = ? ORDER BY m.created_at`;

// The client beside a thread: contact, subjects, what they owe and their next visit after `?`.
export const INBOX_CLIENT_SQL = `
SELECT c.id, c.name, c.phone, c.status,
       (SELECT GROUP_CONCAT(s.name, ', ') FROM subjects s
          WHERE s.client_id = c.id AND s.deleted_at IS NULL) AS subject_names,
       ${clientOwedSql("c.id", BUSINESS_CURRENCY)} AS balance_cents,
       (SELECT sl.starts_at FROM bookings b JOIN slots sl ON sl.id = b.slot_id
        WHERE b.client_id = c.id AND b.status IN ('pending', 'confirmed') AND ${utcSql("sl.starts_at")} > datetime(?)
        ORDER BY ${utcSql("sl.starts_at")} LIMIT 1) AS next_at,
       (SELECT i.name FROM bookings b JOIN slots sl ON sl.id = b.slot_id
        JOIN items i ON i.id = sl.item_id
        WHERE b.client_id = c.id AND b.status IN ('pending', 'confirmed') AND ${utcSql("sl.starts_at")} > datetime(?)
        ORDER BY ${utcSql("sl.starts_at")} LIMIT 1) AS next_service
FROM clients c WHERE c.id = ?`;

interface InboxRow {
    id: string;
    client_id: string;
    status: string;
    created_at: string;
    client_name: string | null;
    phone: string | null;
    last_message_at: string | null;
    unread_count: number;
    last_body: string | null;
    subject_names: string | null;
}

export interface InboxThread extends InboxRow {
    title: string;
    ago: string;
    subjects: string[];
    // The client's number replied STOP: texts are blocked until it replies START.
    textsOff: boolean;
}

/** A named conversation opens even before it syncs; a client's opens, or starts as a new message. */
export function resolveInboxTarget(
    threads: readonly Pick<InboxThread, "id" | "client_id">[],
    target: { threadId?: string | undefined; clientId?: string | undefined },
): { threadId: string | null; clientId: string | null } {
    if (target.threadId !== undefined) return { threadId: target.threadId, clientId: null };
    const thread = threads.find((item) => item.client_id === target.clientId);
    return {
        threadId: thread?.id ?? null,
        clientId: thread === undefined ? (target.clientId ?? null) : null,
    };
}

type InboxFilter = "all" | "unread";

export const INBOX_FILTERS: { key: InboxFilter; label: string }[] = [
    {
        key: "all",
        get label() {
            return m.filters.all;
        },
    },
    {
        key: "unread",
        get label() {
            return m.filters.unread;
        },
    },
];

export function quickReplies(): { key: string; label: string; text: string }[] {
    return m.quickReplyOptions.map((q, i) => ({ key: String(i), label: q.label, text: q.text }));
}

interface Draft {
    body: string;
    sending: boolean;
    error: string | null;
}

interface DraftEntry {
    draft: Draft;
    attempt: { current: Attempt | null };
}

/** What is being written to each client, its send and its failure, whichever composer is open. */
export class MessageDrafts {
    private readonly entries = new Map<string, DraftEntry>();
    private readonly listeners = new Set<() => void>();

    readonly subscribe = (listener: () => void): (() => void) => {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    };

    entry(clientId: string): DraftEntry {
        const entry = this.entries.get(clientId) ?? {
            draft: { body: "", sending: false, error: null },
            attempt: { current: null },
        };
        this.entries.set(clientId, entry);
        return entry;
    }

    change(entry: DraftEntry, change: Partial<Draft>): void {
        entry.draft = { ...entry.draft, ...change };
        this.notify();
    }

    /** Follows a client merged into another, unless something is already written to that one. */
    move(from: string, to: string): void {
        const moved = this.entries.get(from);
        if (moved === undefined || this.entry(to).draft.body !== "") return;
        this.entries.set(to, moved);
        this.entries.delete(from);
        this.notify();
    }

    /** Takes words written before a recipient was picked, or to the wrong one, to the client picked. */
    carry(from: string, to: string): void {
        const source = this.entries.get(from);
        if (from === to || source === undefined || source.draft.sending) return;
        if (source.attempt.current !== null || this.entry(to).draft.body !== "") return;
        this.change(this.entry(to), { body: source.draft.body, error: null });
        this.entries.delete(from);
    }

    clear(): void {
        this.entries.clear();
        this.notify();
    }

    private notify(): void {
        for (const listener of this.listeners) listener();
    }
}

/** One store for the whole app, so a draft waits for its client in every composer that writes to them. */
const messageDrafts = new MessageDrafts();
onSessionEnd(() => {
    messageDrafts.clear();
});

interface InboxView {
    load: Load;
    threads: InboxThread[];
    filtered: InboxThread[];
    filter: InboxFilter;
    setFilter: (f: InboxFilter) => void;
    q: string;
    setQ: (q: string) => void;
    unread: number;
    drafts: MessageDrafts;
}

export function useInbox(): InboxView {
    const rows = useQuery<InboxRow>(INBOX_SQL);
    const consents = useConsents();
    const zone = useBusinessZone();
    const [filter, setFilter] = useState<InboxFilter>("all");
    const [q, setQ] = useState("");
    const drafts = messageDrafts;
    const owners = useRef(new Map<string, string>());
    useEffect(() => {
        for (const row of rows.data) {
            const owner = owners.current.get(row.id);
            if (owner !== undefined && owner !== row.client_id) drafts.move(owner, row.client_id);
            owners.current.set(row.id, row.client_id);
        }
    }, [rows.data, drafts]);
    const threads = useMemo(() => {
        const now = new Date();
        return rows.data.map((t) => ({
            ...t,
            title: t.client_name ?? formatPhone(t.phone),
            ago: t.last_message_at === null ? "" : formatRelativeTime(t.last_message_at, zone, now),
            subjects: t.subject_names === null ? [] : t.subject_names.split(", "),
            textsOff: consents.stopped.has(t.client_id),
        }));
    }, [rows.data, consents.stopped, zone]);
    const filtered = useMemo(() => {
        const term = q.trim().toLowerCase();
        return threads.filter(
            (t) =>
                (filter === "all" || t.unread_count > 0) &&
                (term === "" ||
                    [t.title, t.last_body ?? "", ...t.subjects].some((v) =>
                        v.toLowerCase().includes(term),
                    )),
        );
    }, [threads, filter, q]);
    return {
        load: useReplicaLoad([rows], rows.data.length === 0),
        threads,
        filtered,
        filter,
        setFilter,
        q,
        setQ,
        unread: filtered.filter((t) => t.unread_count > 0).length,
        drafts,
    };
}

interface ConversationRow {
    id: string;
    direction: string;
    body: string | null;
    status: string;
    created_at: string;
    author: string | null;
}

interface ThreadItem {
    id: string;
    direction: "in" | "out";
    body: string;
    meta: string;
    failed: boolean;
}

interface ClientContextRow {
    id: string;
    name: string;
    phone: string | null;
    status: string;
    subject_names: string | null;
    balance_cents: number | null;
    next_at: string | null;
    next_service: string | null;
}

export interface Conversation {
    days: { label: string; items: ThreadItem[] }[];
    client: ClientContextRow | null;
    consent: MarketingConsent;
    nextVisit: string | null;
    // messages older than this device keeps, fetched page by page while online
    earlier: { show: boolean; busy: boolean; error: string | null; load: () => void };
}

interface ConversationPage {
    messages: ConversationRow[];
    more: boolean;
}

const MESSAGE_STATUS: Record<string, string> = {
    get delivered() {
        return m.thread.status.delivered;
    },
    get sent() {
        return m.thread.status.sent;
    },
    get read() {
        return m.thread.status.delivered;
    },
    get failed() {
        return m.thread.status.failed;
    },
    get queued() {
        return m.thread.status.queued;
    },
};

/** "Today, 2:30 p.m." or "Fri 9:00 a.m." for a visit in the coming week, else the date. */
function visitWhen(d: Date, now: Date, zone: string): string {
    if (sameDay(d, now, zone))
        return strings.common.dayAndTime(strings.common.today, formatTime(d, zone));
    return d.getTime() - now.getTime() < 6 * 86_400_000
        ? formatWeekdayTime(d, zone)
        : formatDateTime(d, zone);
}

/** Messages grouped by day; outbound ones carry who sent them, or Automatic for the system. */
export function useConversation(api: ApiLike, thread: InboxThread): Conversation {
    const now = useMemo(() => new Date(), []);
    const zone = useBusinessZone();
    const iso = now.toISOString();
    const local = useQuery<ConversationRow>(CONVERSATION_SQL, [thread.id]).data;
    // a thread opens with its first message, so one newer than this device's history is all here
    const reachesBack = parseTimestamp(thread.created_at) < historyStart(now);
    // a merge can move the thread's start earlier, which reopens the history to fetch
    const from = `${thread.id} ${thread.created_at}`;
    const [older, setOlder] = useState<{ from: string; rows: ConversationRow[]; more: boolean }>({
        from,
        rows: [],
        more: reachesBack,
    });
    const earlier = older.from === from ? older : { rows: [], more: reachesBack };
    const fetching = useAsyncAction();
    const loadEarlier = (): void => {
        const oldest = earlier.rows[0] ?? local[0];
        const params = new URLSearchParams({
            before: oldest?.created_at.replace(" ", "T") ?? historyStart(now).toISOString(),
        });
        if (earlier.rows[0] !== undefined) params.set("before_id", earlier.rows[0].id);
        fetching.run(
            async () => {
                const page = await api.get<ConversationPage>(
                    `/v1/threads/${thread.id}/messages?${params.toString()}`,
                );
                const known = new Set(local.map((r) => r.id));
                setOlder({
                    from,
                    rows: [
                        ...page.messages.filter((r) => !known.has(r.id)).reverse(),
                        ...earlier.rows,
                    ],
                    more: page.more,
                });
            },
            {
                errorMessage: (error) =>
                    isConnectionFailure(error) ? m.thread.earlierOffline : m.thread.earlierFailed,
            },
        );
    };
    const rows = useMemo(
        () =>
            mergeById(earlier.rows, local).sort(
                (a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id),
            ),
        [earlier.rows, local],
    );
    const client =
        useQuery<ClientContextRow>(INBOX_CLIENT_SQL, [iso, iso, thread.client_id]).data[0] ?? null;
    const consents = useConsents();
    const days = useMemo(() => {
        const out: Conversation["days"] = [];
        for (const r of rows) {
            const d = parseTimestamp(r.created_at);
            const label = relativeDay(d, zone, "long");
            const author = r.author === null ? m.thread.automatic : r.author.split(" ")[0];
            const meta =
                r.direction === "out"
                    ? formatParts([formatTime(d, zone), author, MESSAGE_STATUS[r.status] ?? null])
                    : formatTime(d, zone);
            const item: ThreadItem = {
                id: r.id,
                direction: r.direction === "in" ? "in" : "out",
                body: r.body ?? "",
                meta,
                failed: r.status === "failed",
            };
            const last = out[out.length - 1];
            if (last?.label === label) last.items.push(item);
            else out.push({ label, items: [item] });
        }
        return out;
    }, [rows, zone]);
    return {
        days,
        client,
        consent: consentFor(consents.map, thread.client_id),
        nextVisit:
            client?.next_at === null || client === null
                ? null
                : formatParts([
                      client.next_service,
                      visitWhen(parseTimestamp(client.next_at), now, zone),
                  ]),
        earlier: {
            show: earlier.more,
            busy: fetching.busy,
            error: fetching.error,
            load: loadEarlier,
        },
    };
}

export function consentDetail(c: MarketingConsent, zone: string): string | null {
    const b = strings.broadcasts;
    if (c.state === "implied" && c.expiresAt !== null)
        return m.consentImpliedUntil(formatDate(parseTimestamp(c.expiresAt), zone));
    if (c.source !== null && c.at !== null)
        return b.consentSource(
            b.sources[c.source] ?? c.source,
            formatDate(parseTimestamp(c.at), zone),
        );
    return null;
}

/** Whether texts to the client can go out, which a STOP decides and consent to offers doesn't. */
export function textsLabel(
    client: { phone: string | null } | null,
    stopped: boolean,
): { label: string; intent: Intent } | null {
    if (stopped) return { label: m.textsState.off, intent: "danger" };
    if (client === null) return null;
    return client.phone === null
        ? { label: m.textsState.noNumber, intent: "neutral" }
        : { label: m.textsState.on, intent: "success" };
}

export function consentLabel(c: MarketingConsent): { label: string; intent: Intent } {
    switch (c.state) {
        case "express":
            return { label: m.consentState.express, intent: "success" };
        case "implied":
            return { label: m.consentState.implied, intent: "accent" };
        case "opted_out":
            return { label: m.consentState.opted_out, intent: "danger" };
        default:
            return { label: m.consentState.none, intent: "neutral" };
    }
}

export function markThreadRead(api: ApiLike, threadId: string): Promise<unknown> {
    return api.post(`/v1/threads/${threadId}/read`, {});
}

const READ_RETRY_MS = 15_000;

/** Marks the open thread read on open and as messages arrive, trying again once back online. */
export function useMarkThreadRead(
    api: ApiLike,
    thread: { id: string; unread_count: number; last_message_at: string | null },
): void {
    // a new text syncing with an older one's read leaves the count as it was
    useEffect(() => {
        if (thread.unread_count === 0) return undefined;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let open = true;
        const mark = (): void => {
            markThreadRead(api, thread.id).catch((failure: unknown) => {
                if (open && isConnectionFailure(failure)) timer = setTimeout(mark, READ_RETRY_MS);
            });
        };
        mark();
        return () => {
            open = false;
            clearTimeout(timer);
        };
    }, [api, thread.id, thread.unread_count, thread.last_message_at]);
}

class NotDelivered extends Error {
    constructor(readonly unconfirmed: boolean) {
        super();
    }
}

async function sendMessage(
    api: ApiLike,
    input: { client_id: string; body: string; booking_id?: string },
    attempt: { current: Attempt | null },
): Promise<void> {
    const sent = await api.post<Schemas["SentMessageOut"]>("/v1/messages", input, {
        idempotencyKey: attemptKey(attempt, input),
    });
    if (sent.status === "failed") {
        // the failed message is recorded, so trying again is a new message rather than a replay
        attempt.current = null;
        throw new NotDelivered(sent.unconfirmed);
    }
}

function sendFailure(e: unknown): string {
    if (e instanceof NotDelivered) return e.unconfirmed ? m.unconfirmed : m.notDelivered;
    // the shared reason offers a link to copy, which a conversation has none of
    if (failedCode(e) === "texts_stopped") return m.smsBlockedNew;
    return failureMessage(e, m.sendError);
}

export interface ThreadComposer {
    body: string;
    setBody: (v: string) => void;
    quickReply: (key: string) => void;
    busy: boolean;
    error: string | null;
    submit: () => void;
    segments: { chars: number; segments: number };
    // How many texts a long message will go out as; it still sends.
    segmentNote: string | null;
    smsBlocked: boolean;
    canSend: boolean;
}

/** Words added after a sending text belong to the next one; a draft changed mid-send stays with a warning. */
function afterSend(written: string, sent: string): Pick<Draft, "body" | "error"> {
    const typed = written.trimStart();
    if (typed.startsWith(sent)) return { body: typed.slice(sent.length).trimStart(), error: null };
    if (typed.trim() === "") return { body: "", error: null };
    return { body: written, error: m.editedWhileSending };
}

function startSend(
    api: ApiLike,
    drafts: MessageDrafts,
    clientId: string,
    onSent: (() => void) | undefined,
): void {
    const entry = drafts.entry(clientId);
    if (entry.draft.sending) return;
    const tooLong = textLengthError(entry.draft.body);
    if (tooLong !== null) {
        drafts.change(entry, { error: tooLong });
        return;
    }
    sendDraft(api, drafts, clientId, onSent).catch(() => undefined);
}

async function sendDraft(
    api: ApiLike,
    drafts: MessageDrafts,
    clientId: string,
    onSent: (() => void) | undefined,
): Promise<void> {
    const entry = drafts.entry(clientId);
    const body = entry.draft.body.trim();
    drafts.change(entry, { sending: true, error: null });
    try {
        await sendMessage(api, { client_id: clientId, body }, entry.attempt);
    } catch (failure) {
        drafts.change(entry, { sending: false, error: sendFailure(failure) });
        return;
    }
    entry.attempt.current = null;
    drafts.change(entry, { sending: false, ...afterSend(entry.draft.body, body) });
    onSent?.();
}

/** The typed words with the canned reply after them, in place of one already there. */
function withReply(body: string, key: string): string {
    const replies = quickReplies();
    const reply = replies.find((q) => q.key === key)?.text ?? "";
    const typed = body.trim();
    const canned = replies.find((q) => typed.endsWith(q.text))?.text ?? "";
    const own = typed.slice(0, typed.length - canned.length).trimEnd();
    return own === "" ? reply : strings.common.twoSentences(own, reply);
}

/** The reply box for a client, with or without a thread yet; `drafts` keeps what isn't sent. */
export function useThreadComposer(
    api: ApiLike,
    clientId: string,
    drafts: MessageDrafts,
    onSent?: () => void,
): ThreadComposer {
    const consents = useConsents();
    const { body, sending, error } = useSyncExternalStore(
        drafts.subscribe,
        () => drafts.entry(clientId).draft,
    );
    const smsBlocked = consents.stopped.has(clientId);
    const canSend = !smsBlocked && body.trim().length > 0;
    const setBody = (text: string): void => {
        drafts.change(drafts.entry(clientId), { body: text, error: null });
    };
    return {
        body,
        setBody,
        quickReply: (key) => {
            setBody(withReply(body, key));
        },
        busy: sending,
        error,
        submit: () => {
            if (canSend) startSend(api, drafts, clientId, onSent);
        },
        segments: smsSegments(body),
        segmentNote: segmentNote(body),
        smsBlocked,
        canSend,
    };
}

interface NewMessage {
    clients: SelectOption<string>[];
    clientId: string;
    setClientId: (id: string) => void;
    body: string;
    setBody: (v: string) => void;
    smsBlocked: boolean;
    segments: { chars: number; segments: number };
    segmentNote: string | null;
    busy: boolean;
    error: string | null;
    submit: () => void;
}

/** A first text to a picked client, written into the same per-client draft as their conversation. */
export function useNewMessage(
    api: ApiLike,
    onSent: (sent: { clientId: string; name: string }) => void,
    initialClientId = "",
    drafts = messageDrafts,
): NewMessage {
    const photos = usePeoplePhotos();
    const clients = useClients();
    const consents = useConsents();
    const [clientId, setClientId] = useState(initialClientId);
    const { body, sending, error } = useSyncExternalStore(
        drafts.subscribe,
        () => drafts.entry(clientId).draft,
    );
    const smsBlocked = consents.stopped.has(clientId);
    const refuse = (message: string): void => {
        drafts.change(drafts.entry(clientId), { error: message });
    };
    return {
        clients: clients.map((c) => clientOption(c, photos.client(c.id))),
        clientId,
        setClientId: (id) => {
            drafts.carry(clientId, id);
            setClientId(id);
        },
        body,
        setBody: (text) => {
            drafts.change(drafts.entry(clientId), { body: text, error: null });
        },
        smsBlocked,
        segments: smsSegments(body),
        segmentNote: segmentNote(body),
        busy: sending,
        error,
        submit: () => {
            if (clientId === "") {
                refuse(m.selectClient);
                return;
            }
            if (body.trim() === "") {
                refuse(m.writeMessage);
                return;
            }
            if (smsBlocked) return;
            const name = clients.find((c) => c.id === clientId)?.name ?? "";
            startSend(api, drafts, clientId, () => {
                onSent({ clientId, name });
            });
        },
    };
}

const SHARED_PHOTOS_SQL = `
SELECT COUNT(*) AS n FROM files
WHERE parent_type = 'booking' AND parent_id = ? AND uploaded_at IS NOT NULL
  AND shared_at IS NOT NULL`;

interface VisitNote {
    body: string;
    segmentNote: string | null;
    sharedPhotos: number;
    setBody: (v: string) => void;
    busy: boolean;
    error: string | null;
    sent: boolean;
    submit: () => void;
}

/** A short note to the client on how a visit went, sent with the link to its page and photos. */
export function useVisitNote(
    api: ApiLike,
    clientId: string | null,
    bookingId: string | null,
): VisitNote {
    const sharedPhotos =
        useQuery<{ n: number }>(SHARED_PHOTOS_SQL, [bookingId ?? ""]).data[0]?.n ?? 0;
    const [body, setBody] = useState("");
    const [sent, setSent] = useState(false);
    const { busy, error, setError, run } = useAsyncAction();
    const attempt = useRef<Attempt | null>(null);
    return {
        body,
        segmentNote: segmentNote(body),
        sharedPhotos,
        setBody: (v) => {
            setError(null);
            setSent(false);
            setBody(v);
        },
        busy,
        error,
        sent,
        submit: () => {
            if (clientId === null || bookingId === null || body.trim() === "") return;
            const tooLong = textLengthError(body);
            if (tooLong !== null) {
                setError(tooLong);
                return;
            }
            run(
                () =>
                    sendMessage(
                        api,
                        { client_id: clientId, body: body.trim(), booking_id: bookingId },
                        attempt,
                    ),
                {
                    onSuccess: () => {
                        attempt.current = null;
                        setBody("");
                        setSent(true);
                    },
                    errorMessage: sendFailure,
                },
            );
        },
    };
}
