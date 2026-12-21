import { useEffect, useMemo, useRef, useState } from "react";

import { type ApiLike, type Attempt, attemptKey, failedCode, failureMessage } from "../api";
import {
    CALENDAR,
    dateKey,
    formatMonthDay,
    parseTimestamp,
    relativeDayTime,
    useBusinessZone,
} from "../datetime";
import { formatMoney } from "../format";
import {
    type Remote,
    isConnectionFailure,
    useAsyncAction,
    useBusinessQuery as useQuery,
    useRemote,
} from "../hooks";
import { strings } from "../strings";
import type { Intent } from "../ui";
import { type Viewer, isManager } from "./auth";
import type { ShellTarget } from "./navigation";
import {
    MEMORY_CHARS,
    type Proposal,
    type ProposalLink,
    type ProposalOut,
    type ProposalReview,
    type StepNames,
    chatProposal,
    useProposalReview,
    useStepNames,
} from "./proposals";
import { useOnline } from "./sync";

type Schemas = import("@clientbridge/api-client").components["schemas"];
export type TurnEvent = Schemas["TurnEvents"];
export type RecordLink = Schemas["RecordLink"];
type ConversationOut = Schemas["ConversationOut"];
type ConversationSummary = Schemas["ConversationSummary"];
type ConversationStatus = NonNullable<ConversationSummary["status"]>;
type SpendOut = Schemas["SpendOut"];

// The spend limit is in US dollars, as Google bills it.
const SPEND_CURRENCY = "USD";
const MEMORY_LIMITS = { business: 50, personal: 20 } as const;
// a dropped stream is read back from the conversation, checking this often while the turn runs
const RECOVER_MS = 2000;
const RECOVER_TRIES = 30;
const ME_RETRY_MS = 2000;
const ME_RETRY_MAX_MS = 60_000;

const isRecord = (v: unknown): v is Record<string, unknown> =>
    v !== null && typeof v === "object" && !Array.isArray(v);

export const ASSISTANT_SQL = "SELECT id, assistant_enabled FROM businesses LIMIT 1";

interface AssistantAvailability {
    businessId: string | null;
    // offered to this business: a provider is set and the plan is live
    offered: boolean;
    // the owner turned it on
    enabled: boolean;
    // both, so its surfaces show
    available: boolean;
    me: Remote<{ assistant_businesses: string[] }>;
}

/** Whether the assistant shows for the current business: offered by the server and turned on by the owner. */
export function useAssistant(api: ApiLike): AssistantAvailability {
    const row = useQuery<{ id: string; assistant_enabled: number | null }>(ASSISTANT_SQL).data[0];
    const businessId = row?.id ?? null;
    const me = useRemote(
        () => api.get<{ assistant_businesses: string[] }>("/v1/me"),
        businessId ?? "",
    );
    const online = useOnline();
    const failures = useRef(0);
    const { reload, error: meError } = me;
    useEffect(() => {
        if (meError === null || !online) {
            failures.current = 0;
            return;
        }
        const wait = Math.min(ME_RETRY_MAX_MS, ME_RETRY_MS * 2 ** failures.current);
        const timer = setTimeout(() => {
            failures.current += 1;
            reload().catch(() => undefined);
        }, wait);
        return () => {
            clearTimeout(timer);
        };
    }, [meError, online, reload]);
    const offered =
        businessId !== null && (me.data?.assistant_businesses ?? []).includes(businessId);
    const enabled = row?.assistant_enabled === 1;
    return { businessId, offered, enabled, available: offered && enabled, me };
}

interface SpendMeter {
    label: string;
    detail: string;
    // spent over the limit, from 0 to 1
    fraction: number;
    intent: Intent;
}

/** The first day of the next month, when the business's spend count starts again. */
function spendResetsOn(month: string): Date {
    const [year = 1970, m = 1] = month.split("-").map(Number);
    return new Date(Date.UTC(year, m, 1));
}

export function spendMeter(spend: SpendOut): SpendMeter {
    const t = strings.assistant.settings;
    const fraction =
        spend.limit_cents <= 0 ? 1 : Math.min(1, spend.spent_cents / spend.limit_cents);
    return {
        label: t.spend(
            formatMoney(spend.spent_cents, SPEND_CURRENCY),
            formatMoney(spend.limit_cents, SPEND_CURRENCY),
        ),
        detail: t.spendResets(formatMonthDay(spendResetsOn(spend.month), CALENDAR)),
        fraction,
        intent: fraction >= 1 ? "danger" : fraction >= 0.8 ? "warning" : "accent",
    };
}

interface AssistantSettings {
    offered: boolean;
    enabled: boolean;
    // only the owner turns it on or off; everyone else sees the switch as it is
    canTurnOn: boolean;
    setEnabled: (enabled: boolean) => void;
    busy: boolean;
    error: string | null;
    // what is sent to Google, where it's processed and what is kept
    about: string[];
    spend: SpendMeter | null;
    spendError: string | null;
}

/** The settings section: the owner's switch, what it sends and the month's spend for owners and admins. */
export function useAssistantSettings(
    api: ApiLike,
    viewer: Viewer | null,
    assistant: Pick<AssistantAvailability, "offered" | "enabled">,
): AssistantSettings {
    const t = strings.assistant.settings;
    const role = viewer?.role ?? null;
    const [pending, setPending] = useState<boolean | null>(null);
    const { busy, error, run } = useAsyncAction();
    const showSpend = isManager(role) && assistant.offered && assistant.enabled;
    const spend = useRemote(
        () => (showSpend ? api.get<SpendOut>("/v1/assistant/spend") : Promise.resolve(null)),
        String(showSpend),
    );
    useEffect(() => {
        if (pending === assistant.enabled) setPending(null);
    }, [pending, assistant.enabled]);
    return {
        offered: assistant.offered,
        enabled: pending ?? assistant.enabled,
        canTurnOn: role === "owner",
        setEnabled: (enabled) => {
            if (role !== "owner") return;
            run(
                async () => {
                    setPending(enabled);
                    try {
                        await api.patch("/v1/business", { assistant_enabled: enabled });
                    } catch (failure) {
                        setPending(null);
                        throw failure;
                    }
                },
                { errorMessage: t.saveError },
            );
        },
        busy,
        error,
        about: [t.aboutSent, t.aboutWhere, t.aboutKept, t.aboutApproval],
        spend: spend.data === null ? null : spendMeter(spend.data),
        spendError: spend.error === null ? null : t.spendError,
    };
}

export const MEMORIES_SQL = `
SELECT id, parent_type, parent_id, body, created_at FROM notes
WHERE parent_type IN ('business', 'user') ORDER BY created_at`;

type MemoryScope = "business" | "personal";

interface Memory {
    id: string;
    scope: MemoryScope;
    text: string;
    canEdit: boolean;
}

interface Memories {
    business: Memory[];
    personal: Memory[];
    // staff read the business's memories; owners and admins edit them
    canEditBusiness: boolean;
    businessCount: string;
    personalCount: string;
    maxLength: number;
    add: (scope: MemoryScope, text: string, done?: () => void) => void;
    update: (id: string, text: string, done?: () => void) => void;
    remove: (id: string) => void;
    busy: boolean;
    error: string | null;
    offline: boolean;
}

/** A memory's text as typed, or the catalog's reason it can't be saved. */
export function memoryProblem(text: string): string | null {
    const trimmed = text.trim();
    if (trimmed === "") return strings.assistant.memories.empty;
    if (trimmed.length > MEMORY_CHARS) return strings.assistant.memories.tooLong(MEMORY_CHARS);
    return null;
}

/** What the assistant remembers: the business's notes for the whole team and the person's own. */
export function useMemories(
    api: ApiLike,
    userId: string | null,
    viewer: Viewer | null,
    businessId: string | null,
): Memories {
    const m = strings.assistant.memories;
    const offline = !useOnline();
    const rows = useQuery<{ id: string; parent_type: string; parent_id: string; body: string }>(
        MEMORIES_SQL,
    ).data;
    const { busy, error, setError, run } = useAsyncAction();
    const manager = isManager(viewer?.role ?? null);
    const business = rows
        .filter((r) => r.parent_type === "business")
        .map((r) => ({ id: r.id, scope: "business" as const, text: r.body, canEdit: manager }));
    const personal = rows
        .filter((r) => r.parent_type === "user" && r.parent_id === userId)
        .map((r) => ({ id: r.id, scope: "personal" as const, text: r.body, canEdit: true }));
    const check = (text: string): boolean => {
        const problem = offline ? m.offline : memoryProblem(text);
        setError(problem);
        return problem === null;
    };
    return {
        business,
        personal,
        canEditBusiness: manager,
        businessCount: m.count(business.length, MEMORY_LIMITS.business),
        personalCount: m.count(personal.length, MEMORY_LIMITS.personal),
        maxLength: MEMORY_CHARS,
        add: (scope, text, done) => {
            if (!check(text)) return;
            const parentId = scope === "business" ? businessId : userId;
            if (parentId === null) return;
            run(
                () =>
                    api.post("/v1/notes", {
                        parent_type: scope === "business" ? "business" : "user",
                        parent_id: parentId,
                        body: text.trim(),
                    }),
                { onSuccess: () => done?.(), errorMessage: m.saveError },
            );
        },
        update: (id, text, done) => {
            if (!check(text)) return;
            run(() => api.patch(`/v1/notes/${id}`, { body: text.trim() }), {
                onSuccess: () => done?.(),
                errorMessage: m.saveError,
            });
        },
        remove: (id) => {
            if (offline) {
                setError(m.offline);
                return;
            }
            run(() => api.delete(`/v1/notes/${id}`), { errorMessage: m.deleteError });
        },
        busy,
        error,
        offline,
    };
}

const EVENT_TYPES: ReadonlySet<string> = new Set([
    "text",
    "tool_started",
    "tool_finished",
    "proposal",
    "done",
]);

/** One server-sent event's block, as the turn route writes it; anything else is skipped. */
export function parseTurnEvent(block: string): TurnEvent | null {
    const data = block
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n");
    if (data === "") return null;
    try {
        const value: unknown = JSON.parse(data);
        return isRecord(value) && typeof value.type === "string" && EVENT_TYPES.has(value.type)
            ? (value as TurnEvent)
            : null;
    } catch {
        return null;
    }
}

/** The turn's events as they arrive; it ends when the stream does, with or without a done event. */
export async function* turnEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<TurnEvent> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true }).replaceAll("\r\n", "\n");
            let end = buffer.indexOf("\n\n");
            while (end >= 0) {
                const event = parseTurnEvent(buffer.slice(0, end));
                buffer = buffer.slice(end + 2);
                if (event !== null) yield event;
                end = buffer.indexOf("\n\n");
            }
        }
        const last = parseTurnEvent(buffer + decoder.decode());
        if (last !== null) yield last;
    } finally {
        reader.releaseLock();
    }
}

type RawEntry =
    | { kind: "question"; key: string; text: string }
    // closed once its turn is done, so a later turn's words start a new answer
    | { kind: "answer"; key: string; text: string; closed?: boolean }
    | {
          kind: "tool";
          key: string;
          name: string;
          state: "running" | "done" | "refused";
          error: string | null;
          record: RecordLink | null;
      }
    | { kind: "card"; key: string; out: ProposalOut }
    | { kind: "notice"; key: string; status: ConversationStatus };

type ChatEntry =
    | { kind: "question"; key: string; text: string }
    | { kind: "answer"; key: string; text: string; label: string }
    | {
          kind: "tool";
          key: string;
          label: string;
          state: "running" | "done" | "refused";
          detail: string | null;
          link: ProposalLink | null;
      }
    | { kind: "card"; key: string; proposal: Proposal }
    | { kind: "notice"; key: string; text: string; intent: Intent };

/** Adds one event to the conversation shown: text joins the answer, a tool or card takes its place. */
export function applyEvent(list: readonly RawEntry[], event: TurnEvent): RawEntry[] {
    switch (event.type) {
        case "text": {
            const last = list.at(-1);
            if (last?.kind === "answer" && last.closed !== true)
                return [...list.slice(0, -1), { ...last, text: last.text + event.text }];
            return [...list, { kind: "answer", key: `a${String(list.length)}`, text: event.text }];
        }
        case "tool_started":
            return [
                ...list,
                {
                    kind: "tool",
                    key: `t-${event.call_id}`,
                    name: event.name,
                    state: "running",
                    error: null,
                    record: null,
                },
            ];
        case "tool_finished": {
            const finished: RawEntry = {
                kind: "tool",
                key: `t-${event.call_id}`,
                name: event.name,
                state: event.refused ? "refused" : "done",
                error: event.error ?? null,
                record: event.record ?? null,
            };
            const at = list.findIndex((e) => e.key === finished.key);
            return at < 0 ? [...list, finished] : list.map((e, i) => (i === at ? finished : e));
        }
        case "proposal":
            return withCard(list, event.proposal);
        case "done": {
            const closed = list.map((e) => (e.kind === "answer" ? { ...e, closed: true } : e));
            return !NOTICED.has(event.status)
                ? closed
                : [
                      ...closed,
                      { kind: "notice", key: `n${String(list.length)}`, status: event.status },
                  ];
        }
    }
}

function withCard(list: readonly RawEntry[], out: ProposalOut): RawEntry[] {
    const key = `p-${out.id}`;
    const card: RawEntry = { kind: "card", key, out };
    return list.some((e) => e.key === key)
        ? list.map((e) => (e.key === key ? card : e))
        : [...list, card];
}

/** A saved conversation as the chat shows it, ending with how its last turn ended. */
export function entriesFrom(conversation: ConversationOut): RawEntry[] {
    const list: RawEntry[] = conversation.items.map((item, i) => {
        switch (item.kind) {
            case "question":
                return { kind: "question", key: `q${String(i)}`, text: item.text };
            case "answer":
                return { kind: "answer", key: `a${String(i)}`, text: item.text, closed: true };
            case "tool":
                return {
                    kind: "tool",
                    key: `t-${item.call_id}`,
                    name: item.name,
                    state: item.refused ? "refused" : "done",
                    error: item.error ?? null,
                    record: item.record ?? null,
                };
            default:
                return { kind: "card", key: `p-${item.proposal.id}`, out: item.proposal };
        }
    });
    const status = conversation.status;
    return status !== null && NOTICED.has(status)
        ? [...list, { kind: "notice", key: `n${String(list.length)}`, status }]
        : list;
}

const NOTICED: ReadonlySet<ConversationStatus> = new Set<ConversationStatus>([
    "stopped",
    "round_limit",
    "spend_limit",
    "failed",
]);

/** The line a turn ends with when it didn't simply answer; none for an answer or a card to decide. */
export function turnNotice(
    status: ConversationStatus,
    zone: string,
    now: Date = new Date(),
): string | null {
    const t = strings.assistant.chat;
    switch (status) {
        case "stopped":
            return t.stopped;
        case "round_limit":
            return t.roundLimit;
        case "spend_limit":
            // the server counts spend by the business's own month
            return t.spendLimit(
                formatMonthDay(spendResetsOn(dateKey(now, zone).slice(0, 7)), CALENDAR),
            );
        case "failed":
            return t.failed;
        default:
            return null;
    }
}

const READ_TOOLS: Record<string, () => string> = {
    read_clients: () => strings.assistant.tools.clients,
    read_bookings: () => strings.assistant.tools.bookings,
    read_open_times: () => strings.assistant.tools.openTimes,
    read_invoices: () => strings.assistant.tools.invoices,
    read_catalog: () => strings.assistant.tools.catalog,
    read_threads: () => strings.assistant.tools.threads,
    read_messages: () => strings.assistant.tools.threads,
    read_visit_history: () => strings.assistant.tools.visits,
    read_visit_records: () => strings.assistant.tools.visits,
    read_dashboard: () => strings.assistant.tools.reports,
    read_report_summary: () => strings.assistant.tools.reports,
    read_gst_hst: () => strings.assistant.tools.taxes,
    read_tax_filings: () => strings.assistant.tools.taxes,
    read_team: () => strings.assistant.tools.team,
    read_staff_hours: () => strings.assistant.tools.team,
    read_payouts: () => strings.assistant.tools.payouts,
};

/** What a tool step says in the chat while it runs and once it's finished. */
export function toolLabel(name: string, state: "running" | "done" | "refused"): string {
    const t = strings.assistant.tools;
    if (name === "find_tools") return state === "running" ? t.findingTools : t.foundTools;
    if (name === "open_record") return state === "refused" ? t.recordRefused : t.openedRecord;
    if (!name.startsWith("read_")) {
        if (state === "running") return t.preparing;
        return state === "refused" ? t.changeRefused : t.prepared;
    }
    const subject = READ_TOOLS[name]?.() ?? t.records;
    if (state === "running") return t.reading(subject);
    return state === "refused" ? t.readRefused(subject) : t.read(subject);
}

export const RECORD_PLACES_SQL = `
SELECT id, client_id, NULL AS invoice_id, NULL AS dispute_status FROM threads
WHERE id IN (SELECT value FROM json_each(?1))
UNION ALL
SELECT id, client_id, invoice_id, dispute_status FROM payments
WHERE id IN (SELECT value FROM json_each(?1))`;

interface RecordPlace {
    id: string;
    client_id: string | null;
    invoice_id: string | null;
    dispute_status: string | null;
}

type RecordPlaces = ReadonlyMap<string, RecordPlace>;

const NO_PLACES: RecordPlaces = new Map();

/** Where a linked record opens: a thread through its client, a payment through its dispute, invoice or client. */
function recordPlace(record: RecordLink, place: RecordPlace | undefined): [ShellTarget, string] {
    const client = place?.client_id ?? null;
    const invoice = place?.invoice_id ?? null;
    switch (record.type) {
        case "client":
        case "booking":
        case "invoice":
            return [record.type, record.id];
        case "thread":
            return client === null ? ["inbox", record.id] : ["message", client];
        case "payment":
            if ((place?.dispute_status ?? null) !== null) return ["disputes", record.id];
            if (invoice !== null) return ["invoice", invoice];
            return client === null ? ["payments", record.id] : ["client", client];
    }
}

/** A record an answer links to, named and placed from the replica where it can be. */
export function recordLink(
    record: RecordLink,
    names: StepNames,
    places: RecordPlaces = NO_PLACES,
): ProposalLink {
    const l = strings.assistant.links;
    const label = {
        client: names.clients.get(record.id) ?? l.client,
        booking: l.booking,
        invoice: l.invoice,
        payment: l.payment,
        thread: l.thread,
    }[record.type];
    const [target, refId] = recordPlace(record, places.get(record.id));
    return { key: `${record.type}-${record.id}`, label, target, refId };
}

/** The threads and payments a chat links to, read from the replica so their links open the right page. */
function useRecordPlaces(raw: readonly RawEntry[]): RecordPlaces {
    const ids = raw.flatMap((e) =>
        e.kind === "tool" &&
        e.record !== null &&
        (e.record.type === "thread" || e.record.type === "payment")
            ? [e.record.id]
            : [],
    );
    const rows = useQuery<RecordPlace>(RECORD_PLACES_SQL, [JSON.stringify(ids)]).data;
    return useMemo(() => new Map(rows.map((r) => [r.id, r])), [rows]);
}

function viewEntries(
    list: readonly RawEntry[],
    names: StepNames,
    places: RecordPlaces,
    zone: string,
): ChatEntry[] {
    const t = strings.assistant;
    return list.map((e): ChatEntry => {
        switch (e.kind) {
            case "question":
                return { ...e };
            case "answer":
                return {
                    kind: "answer",
                    key: e.key,
                    text: e.text,
                    label: t.chat.writtenByAssistant,
                };
            case "tool":
                return {
                    kind: "tool",
                    key: e.key,
                    label: toolLabel(e.name, e.state),
                    state: e.state,
                    detail:
                        e.state !== "refused"
                            ? null
                            : e.error === "forbidden"
                              ? t.tools.notAllowed
                              : failureMessage({ code: e.error }, t.tools.failed),
                    link: e.record === null ? null : recordLink(e.record, names, places),
                };
            case "card":
                return {
                    kind: "card",
                    key: e.key,
                    proposal: chatProposal(e.out, names, zone),
                };
            case "notice":
                return {
                    kind: "notice",
                    key: e.key,
                    text: turnNotice(e.status, zone) ?? "",
                    intent: e.status === "stopped" ? "neutral" : "warning",
                };
        }
    });
}

/** A refused turn request as the app reads every refusal: its status, code and detail. */
async function turnRefusal(res: Response): Promise<Error> {
    const body: unknown = await res.json().catch(() => null);
    return Object.assign(new Error(`turn refused with ${String(res.status)}`), {
        status: res.status,
        code: isRecord(body) && typeof body.error === "string" ? body.error : null,
        detail: isRecord(body) ? (body.detail ?? null) : null,
    });
}

// words that open a question or a request, rather than a record's name
const ASKING =
    /^(who|what|when|where|why|how|which|is|are|was|were|do|does|did|can|could|should|will|would|has|have|show|list|tell|find|move|send|text|remind|book|cancel|reschedule)\b/i;

/** Whether a ⌘K or Search query reads as a question, so the Ask row leads the results. */
export function looksLikeAsk(query: string): boolean {
    const q = query.trim();
    if (q === "") return false;
    return q.endsWith("?") || ASKING.test(q) || q.split(/\s+/).length >= 4;
}

/** Questions to start from: about the business, or about the record the chat was opened from. */
export function chatSuggestions(record: RecordLink | null): string[] {
    const s = strings.assistant.suggestions;
    switch (record?.type) {
        case "client":
            return [s.clientLastVisit, s.clientOwes, s.clientNext];
        case "booking":
            return [s.bookingBefore, s.bookingHistory];
        case "invoice":
            return [s.invoiceReminded, s.invoicePaid];
        case "payment":
        case "thread":
            return [s.clientOwes];
        default:
            return [s.overdue, s.tomorrow, s.lastWeek, s.quiet];
    }
}

type AuthFetch = (path: string, init?: RequestInit) => Promise<Response>;

interface ChatOptions {
    // the record "Ask about this" opened the chat from, sent with each question
    record?: RecordLink | null;
    conversationId?: string | null;
}

interface Chat {
    conversationId: string | null;
    entries: ChatEntry[];
    question: string;
    setQuestion: (text: string) => void;
    canAsk: boolean;
    ask: (text?: string) => void;
    running: boolean;
    stopping: boolean;
    stop: () => void;
    // approving or dismissing a card, then the turn continues from the outcome
    approve: (proposalId: string, text?: string) => void;
    dismiss: (proposalId: string) => void;
    cardBusy: string | null;
    open: (conversationId: string) => void;
    restart: () => void;
    // reads the conversation back after the connection dropped
    reconnect: () => void;
    error: string | null;
    offline: boolean;
    suggestions: string[];
    placeholder: string;
}

const wait = (ms: number): Promise<void> =>
    new Promise((resolve) => {
        setTimeout(resolve, ms);
    });

/** The chat: asks, streams the answer and its steps, and continues after a card is decided. */
export function useChat(api: ApiLike, stream: AuthFetch, options: ChatOptions = {}): Chat {
    const t = strings.assistant.chat;
    const zone = useBusinessZone();
    const names = useStepNames();
    const offline = !useOnline();
    const record = options.record ?? null;
    const [raw, setRaw] = useState<RawEntry[]>([]);
    const [conversationId, setConversationId] = useState<string | null>(
        options.conversationId ?? null,
    );
    const current = useRef(conversationId);
    const [question, setQuestion] = useState("");
    const [running, setRunning] = useState(false);
    const [stopping, setStopping] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [cardBusy, setCardBusy] = useState<string | null>(null);
    // each outcome a card reached, sent once; a failed run that succeeds on a retry is sent again
    const resumed = useRef(new Set<string>());
    const busy = useRef(false);
    const controller = useRef<AbortController | null>(null);
    // a Stop pressed before the server has begun the turn is sent once it has
    const begun = useRef(false);
    const stopAsked = useRef(false);
    useEffect(
        () => () => {
            controller.current?.abort();
        },
        [],
    );

    const choose = (id: string | null): void => {
        current.current = id;
        setConversationId(id);
    };

    const recover = async (id: string): Promise<void> => {
        for (let i = 0; i < RECOVER_TRIES; i++) {
            const out = await api.get<ConversationOut>(`/v1/assistant/conversations/${id}`);
            if (current.current !== id) return;
            if (out.status !== "running") {
                setRaw(entriesFrom(out));
                return;
            }
            await wait(RECOVER_MS);
        }
        throw new Error("the turn is still running");
    };

    const sendStop = (id: string): void => {
        api.post(`/v1/assistant/conversations/${id}/stop`, {}).catch(() => {
            setStopping(false);
        });
    };

    const turn = async (body: Record<string, unknown>): Promise<void> => {
        let id = current.current;
        if (id === null) {
            const made = await api.post<ConversationSummary>("/v1/assistant/conversations", {});
            id = made.id;
            choose(id);
        }
        const abort = new AbortController();
        controller.current = abort;
        const res = await stream(`/v1/assistant/conversations/${id}/turns`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
            body: JSON.stringify(body),
            signal: abort.signal,
        });
        if (!res.ok) throw await turnRefusal(res);
        begun.current = true;
        if (stopAsked.current) sendStop(id);
        let finished = false;
        if (res.body !== null) {
            try {
                for await (const event of turnEvents(res.body)) {
                    if (current.current !== id) return;
                    setRaw((list) => applyEvent(list, event));
                    if (event.type === "done") finished = true;
                }
            } catch {
                // a dropped stream is read back from the conversation below
                if (abort.signal.aborted) return;
            }
        }
        if (!finished && !abort.signal.aborted) await recover(id);
    };

    const go = (body: Record<string, unknown>, outcome?: string): void => {
        if (busy.current) return;
        busy.current = true;
        begun.current = false;
        stopAsked.current = false;
        setRunning(true);
        setError(null);
        turn(body)
            .catch((failure: unknown) => {
                if (outcome !== undefined && !begun.current) {
                    // the server tells the model this outcome with the next question instead
                    resumed.current.delete(outcome);
                    if (failedCode(failure) === "proposal_resumed") return;
                }
                setError(
                    isConnectionFailure(failure)
                        ? t.connectionLost
                        : failureMessage(failure, t.failed),
                );
            })
            .finally(() => {
                busy.current = false;
                setRunning(false);
                setStopping(false);
            });
    };

    const decide = (proposalId: string, call: () => Promise<ProposalOut>): void => {
        if (offline || cardBusy !== null || busy.current) return;
        setCardBusy(proposalId);
        setError(null);
        call()
            .then((out) => {
                setRaw((list) => withCard(list, out));
                const outcome = out.status !== "open" ? out.status : out.failed ? "failed" : null;
                const key = `${proposalId}:${String(outcome)}`;
                if (outcome === null || resumed.current.has(key)) return;
                resumed.current.add(key);
                go({ proposal_id: proposalId }, key);
            })
            .catch((failure: unknown) => {
                setError(failureMessage(failure, strings.proposals.actionError));
            })
            .finally(() => {
                setCardBusy(null);
            });
    };

    const places = useRecordPlaces(raw);
    const entries = useMemo(
        () => viewEntries(raw, names, places, zone),
        [raw, names, places, zone],
    );
    const draftOf = (proposalId: string): string | null => {
        const card = entries.find((e) => e.kind === "card" && e.proposal.id === proposalId);
        return card?.kind === "card" ? card.proposal.draft : null;
    };

    return {
        conversationId,
        entries,
        question,
        setQuestion,
        canAsk: !running && !offline && question.trim() !== "",
        ask: (text) => {
            const q = (text ?? question).trim();
            if (q === "" || busy.current) return;
            if (offline) {
                setError(t.offline);
                return;
            }
            setQuestion("");
            setRaw((list) => [
                ...list,
                { kind: "question", key: `q${String(list.length)}`, text: q },
            ]);
            go(record === null ? { text: q } : { text: q, record });
        },
        running,
        stopping,
        stop: () => {
            if (!running || stopAsked.current) return;
            stopAsked.current = true;
            setStopping(true);
            const id = current.current;
            if (id !== null && begun.current) sendStop(id);
        },
        approve: (proposalId, text) => {
            const draft = draftOf(proposalId);
            const card = entries.find((e) => e.kind === "card" && e.proposal.id === proposalId);
            const step = card?.kind === "card" ? card.proposal.draftStep : null;
            const edited =
                text !== undefined && step !== null && text.trim() !== (draft ?? "").trim();
            decide(proposalId, () =>
                api.post<ProposalOut>(`/v1/proposals/${proposalId}/approve`, {
                    edits: edited ? [{ step, text: text.trim() }] : [],
                }),
            );
        },
        dismiss: (proposalId) => {
            decide(proposalId, () =>
                api.post<ProposalOut>(`/v1/proposals/${proposalId}/dismiss`, {}),
            );
        },
        cardBusy,
        open: (id) => {
            controller.current?.abort();
            choose(id);
            setRaw([]);
            resumed.current = new Set();
            setError(null);
            busy.current = true;
            setRunning(true);
            recover(id)
                .catch((failure: unknown) => {
                    setError(failureMessage(failure, t.loadError));
                })
                .finally(() => {
                    busy.current = false;
                    setRunning(false);
                });
        },
        restart: () => {
            controller.current?.abort();
            choose(null);
            setRaw([]);
            resumed.current = new Set();
            setError(null);
            setQuestion("");
        },
        reconnect: () => {
            const id = current.current;
            if (id === null) return;
            setError(null);
            recover(id).catch(() => {
                setError(t.connectionLost);
            });
        },
        error,
        offline,
        suggestions: raw.length === 0 ? chatSuggestions(record) : [],
        placeholder: record === null ? t.placeholder : t.placeholderRecord,
    };
}

interface ConversationListItem {
    id: string;
    title: string;
    when: string;
}

interface Conversations {
    items: ConversationListItem[];
    isLoading: boolean;
    error: string | null;
    reload: () => void;
    remove: (id: string) => void;
    busy: boolean;
}

/** Past conversations, newest first; each can be deleted before its 30 days are up, the open one too. */
export function useConversations(
    api: ApiLike,
    chat: Pick<Chat, "conversationId" | "restart">,
): Conversations {
    const zone = useBusinessZone();
    const t = strings.assistant.history;
    const remote = useRemote(() => api.get<ConversationSummary[]>("/v1/assistant/conversations"));
    const { busy, error, run } = useAsyncAction();
    const now = new Date();
    return {
        items: (remote.data ?? []).map((c) => ({
            id: c.id,
            title: c.title ?? t.untitled,
            when: relativeDayTime(parseTimestamp(c.updated_at), zone, now),
        })),
        isLoading: remote.isLoading,
        error: error ?? (remote.error === null ? null : t.loadError),
        reload: () => {
            remote.reload().catch(() => undefined);
        },
        remove: (id) => {
            run(() => api.delete(`/v1/assistant/conversations/${id}`), {
                onSuccess: () => {
                    if (chat.conversationId === id) chat.restart();
                    remote.reload().catch(() => undefined);
                },
                errorMessage: t.deleteError,
            });
        },
        busy,
    };
}

export const WRAP_UP_VISIT_SQL = `
SELECT id, staff_id, checked_in_at, status FROM bookings WHERE id = ? AND deleted_at IS NULL`;

interface WrapUpVisit {
    id: string;
    staff_id: string | null;
    checked_in_at: string | null;
    status: string;
}

/** A visit is wrapped up once checked in, by an owner, an admin or the member doing it. */
export function canWrapUp(visit: WrapUpVisit | undefined, viewer: Viewer | null): boolean {
    if (visit === undefined || viewer === null) return false;
    if (visit.checked_in_at === null || visit.status === "canceled" || visit.status === "no_show")
        return false;
    return isManager(viewer.role) || visit.staff_id === viewer.staffId;
}

interface WrapUp {
    offered: boolean;
    transcript: string;
    setTranscript: (text: string) => void;
    canSubmit: boolean;
    submit: () => void;
    busy: boolean;
    error: string | null;
    // the one proposal the transcript became, to review and approve
    card: Proposal | null;
    review: ProposalReview;
    // once a step has run, starting over would repeat it, so only approve and dismiss stay
    canStartOver: boolean;
    reset: () => void;
}

/** "Wrap up by voice": the phone's transcript becomes one card with the note, add-ons, rebooking and text. */
export function useWrapUp(
    api: ApiLike,
    bookingId: string,
    viewer: Viewer | null,
    available: boolean,
): WrapUp {
    const t = strings.assistant.wrapUp;
    const zone = useBusinessZone();
    const names = useStepNames();
    const offline = !useOnline();
    const visit = useQuery<WrapUpVisit>(WRAP_UP_VISIT_SQL, [bookingId]).data[0];
    const [transcript, setTranscript] = useState("");
    const [out, setOut] = useState<ProposalOut | null>(null);
    const attempt = useRef<Attempt | null>(null);
    const { busy, error, setError, run } = useAsyncAction();
    const card = out === null ? null : chatProposal(out, names, zone);
    const review = useProposalReview(api, card);
    // after a run the card is the server's answer, so a step that ran closes the editor and isn't edited again
    if (review.result !== null && review.result !== out && review.result.id === out?.id)
        setOut(review.result);
    const canStartOver = card?.started !== true;
    return {
        offered: available && canWrapUp(visit, viewer),
        transcript,
        setTranscript,
        canSubmit: !busy && !offline && transcript.trim() !== "",
        submit: () => {
            const text = transcript.trim();
            if (text === "") return;
            if (offline) {
                setError(t.offline);
                return;
            }
            const request = { booking_id: bookingId, transcript: text };
            run(
                async () => {
                    const made = await api.post<ConversationOut>("/v1/assistant/wrap-up", request, {
                        idempotencyKey: attemptKey(attempt, request),
                    });
                    const item = made.items.find((i) => i.kind === "proposal");
                    setOut(item?.kind === "proposal" ? item.proposal : null);
                },
                { errorMessage: t.failed },
            );
        },
        busy,
        error,
        card,
        review,
        canStartOver,
        reset: () => {
            if (!canStartOver) return;
            setOut(null);
            setTranscript("");
            attempt.current = null;
        },
    };
}
