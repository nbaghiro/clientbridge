// @vitest-environment happy-dom
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import type { ApiLike } from "../api";
import { CALENDAR, formatMonthDay } from "../datetime";
import { strings } from "../strings";
import {
    ASSISTANT_SQL,
    MEMORIES_SQL,
    type RecordLink,
    type TurnEvent,
    WRAP_UP_VISIT_SQL,
    applyEvent,
    canWrapUp,
    chatSuggestions,
    entriesFrom,
    looksLikeAsk,
    memoryProblem,
    parseTurnEvent,
    recordLink,
    spendMeter,
    toolLabel,
    turnEvents,
    turnNotice,
    useAssistant,
    useAssistantSettings,
    useChat,
    useConversations,
    useMemories,
    useWrapUp,
} from "./assistant";
import { type ProposalOut, isLive } from "./proposals";

let connected = true;
let rows: Record<string, unknown[]> = {};

vi.mock("../hooks", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../hooks")>()),
    useBusinessQuery: (sql: string) => ({ data: rows[sql] ?? [], isLoading: false }),
}));

vi.mock("../datetime", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../datetime")>()),
    useBusinessZone: () => "America/Vancouver",
}));

vi.mock("./sync", async (importOriginal) => ({
    ...(await importOriginal<typeof import("./sync")>()),
    useOnline: () => connected,
}));

const encoder = new TextEncoder();

/** A response body that hands over the chunks in order, then ends or breaks. */
function body(chunks: string[], end: "close" | "error" = "close"): ReadableStream<Uint8Array> {
    let i = 0;
    return new ReadableStream({
        pull(controller) {
            const chunk = chunks[i++];
            if (chunk !== undefined) controller.enqueue(encoder.encode(chunk));
            else if (end === "close") controller.close();
            else controller.error(new TypeError("network connection was lost"));
        },
    });
}

const sse = (event: TurnEvent): string =>
    `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;

async function collect(stream: ReadableStream<Uint8Array>): Promise<TurnEvent[]> {
    const out: TurnEvent[] = [];
    for await (const e of turnEvents(stream)) out.push(e);
    return out;
}

function proposal(over: Partial<ProposalOut> = {}): ProposalOut {
    return {
        id: "prp_1",
        subject_type: "booking",
        subject_id: "bk_1",
        conversation_id: "cnv_1",
        status: "open",
        steps: [
            { route: "PATCH /v1/bookings/bk_1", body: { starts_at: "2026-10-17T17:00:00Z" } },
            { route: "POST /v1/messages", body: { client_id: "cl_ann", body: "Moved to Sat." } },
        ],
        snoozed_until: null,
        decided_by: null,
        created_at: "2026-10-13T17:00:00Z",
        updated_at: "2026-10-13T17:00:00Z",
        source: "chat",
        expires_at: null,
        stale: false,
        failed: false,
        snoozed: false,
        ...over,
    };
}

describe("the event stream", () => {
    it("reads each event block, and skips what isn't a turn event", () => {
        expect(parseTurnEvent('event: text\ndata: {"type":"text","text":"Hi"}')).toEqual({
            type: "text",
            text: "Hi",
        });
        expect(parseTurnEvent('data: {"type":"other"}')).toBeNull();
        expect(parseTurnEvent("data: {not json")).toBeNull();
        expect(parseTurnEvent(": keep-alive")).toBeNull();
    });

    it("joins events split across chunks, in order, with Windows line ends", async () => {
        const all =
            sse({ type: "text", text: "Two invoices " }) +
            sse({ type: "text", text: "are overdue." });
        const events = await collect(
            body([all.slice(0, 17), all.slice(17, 60).replaceAll("\n", "\r\n"), all.slice(60)]),
        );
        expect(events).toEqual([
            { type: "text", text: "Two invoices " },
            { type: "text", text: "are overdue." },
        ]);
    });

    it("reads a last event that has no blank line after it", async () => {
        const done = `data: ${JSON.stringify({ type: "done", conversation_id: "c", status: "answered" })}`;
        expect(await collect(body([done]))).toEqual([
            { type: "done", conversation_id: "c", status: "answered" },
        ]);
    });

    it("hands over what arrived before a dropped connection, then fails", async () => {
        const seen: TurnEvent[] = [];
        await expect(async () => {
            for await (const e of turnEvents(body([sse({ type: "text", text: "Two" })], "error")))
                seen.push(e);
        }).rejects.toThrow(TypeError);
        expect(seen).toEqual([{ type: "text", text: "Two" }]);
    });
});

describe("the conversation shown", () => {
    it("joins text into one answer and replaces a running tool with its outcome", () => {
        const events: TurnEvent[] = [
            { type: "tool_started", call_id: "c1", name: "read_invoices" },
            {
                type: "tool_finished",
                call_id: "c1",
                name: "read_invoices",
                refused: false,
                record: { type: "invoice", id: "inv_1" },
            },
            { type: "text", text: "Invoice #1003 " },
            { type: "text", text: "is overdue." },
            { type: "proposal", proposal: proposal() },
            { type: "proposal", proposal: proposal({ status: "approved" }) },
            { type: "done", conversation_id: "cnv_1", status: "awaiting_approval" },
        ];
        const list = events.reduce(applyEvent, []);
        expect(list.map((e) => e.kind)).toEqual(["tool", "answer", "card"]);
        expect(list[0]).toMatchObject({ state: "done", record: { type: "invoice", id: "inv_1" } });
        expect(list[1]).toMatchObject({ text: "Invoice #1003 is overdue." });
        expect(list[2]).toMatchObject({ out: { status: "approved" } });
    });

    it("ends with a line when the turn stopped, hit a limit or failed", () => {
        const list = applyEvent([], { type: "done", conversation_id: "c", status: "stopped" });
        expect(list).toEqual([{ kind: "notice", key: "n0", status: "stopped" }]);
        expect(turnNotice("answered", CALENDAR)).toBeNull();
        expect(turnNotice("awaiting_approval", CALENDAR)).toBeNull();
        expect(turnNotice("failed", CALENDAR)).toBe(strings.assistant.chat.failed);
        expect(turnNotice("spend_limit", CALENDAR, new Date("2026-10-13T17:00:00Z"))).toBe(
            strings.assistant.chat.spendLimit(
                formatMonthDay(new Date("2026-11-01T00:00:00Z"), CALENDAR),
            ),
        );
    });

    it("names the business's own month when the spend limit is reached", () => {
        const eveningOfOct31 = new Date("2026-11-01T03:00:00Z");
        expect(turnNotice("spend_limit", "America/Vancouver", eveningOfOct31)).toBe(
            strings.assistant.chat.spendLimit(
                formatMonthDay(new Date("2026-11-01T00:00:00Z"), CALENDAR),
            ),
        );
        expect(
            turnNotice("spend_limit", "America/Vancouver", new Date("2026-11-01T08:00:00Z")),
        ).toBe(
            strings.assistant.chat.spendLimit(
                formatMonthDay(new Date("2026-12-01T00:00:00Z"), CALENDAR),
            ),
        );
    });

    it("rebuilds a saved conversation, ending with how its last turn ended", () => {
        const list = entriesFrom({
            id: "cnv_1",
            title: "Which invoices are overdue?",
            status: "round_limit",
            created_at: "2026-10-13T17:00:00Z",
            updated_at: "2026-10-13T17:00:00Z",
            items: [
                { kind: "question", text: "Which invoices are overdue?" },
                {
                    kind: "tool",
                    call_id: "c1",
                    name: "read_reports",
                    refused: true,
                    error: "forbidden",
                },
                { kind: "answer", text: "One." },
                { kind: "proposal", proposal: proposal() },
            ],
        });
        expect(list.map((e) => e.kind)).toEqual(["question", "tool", "answer", "card", "notice"]);
    });

    it("words each tool step for the person watching", () => {
        expect(toolLabel("read_invoices", "running")).toBe(
            strings.assistant.tools.reading(strings.assistant.tools.invoices),
        );
        expect(toolLabel("read_report_summary", "refused")).toBe(
            strings.assistant.tools.readRefused(strings.assistant.tools.reports),
        );
        expect(toolLabel("read_something_new", "done")).toBe(
            strings.assistant.tools.read(strings.assistant.tools.records),
        );
        expect(toolLabel("move_booking", "done")).toBe(strings.assistant.tools.prepared);
        expect(toolLabel("find_tools", "running")).toBe(strings.assistant.tools.findingTools);
    });

    it("links a record by its client's name where the device has it", () => {
        const names = { clients: new Map([["cl_ann", "Ann Lee"]]), items: new Map() };
        expect(recordLink({ type: "client", id: "cl_ann" }, names)).toEqual({
            key: "client-cl_ann",
            label: "Ann Lee",
            target: "client",
            refId: "cl_ann",
        });
        expect(recordLink({ type: "thread", id: "th_1" }, names).target).toBe("inbox");
    });

    it("opens a thread through its client and a payment where the app shows it", () => {
        const names = { clients: new Map(), items: new Map() };
        const place = (id: string, over: Record<string, string | null>) => ({
            id,
            client_id: "cl_ann",
            invoice_id: null,
            dispute_status: null,
            ...over,
        });
        const places = new Map([
            ["th_1", place("th_1", {})],
            ["pay_inv", place("pay_inv", { invoice_id: "inv_1" })],
            [
                "pay_dsp",
                place("pay_dsp", { invoice_id: "inv_1", dispute_status: "needs_response" }),
            ],
            ["pay_sale", place("pay_sale", {})],
        ]);
        const open = (type: RecordLink["type"], id: string) => {
            const link = recordLink({ type, id }, names, places);
            return [link.target, link.refId];
        };
        expect(open("thread", "th_1")).toEqual(["message", "cl_ann"]);
        expect(open("payment", "pay_inv")).toEqual(["invoice", "inv_1"]);
        expect(open("payment", "pay_dsp")).toEqual(["disputes", "pay_dsp"]);
        expect(open("payment", "pay_sale")).toEqual(["client", "cl_ann"]);
    });
});

describe("asking from search", () => {
    it.each([
        ["which invoices are overdue", true],
        ["Ann Lee?", true],
        ["move Rex to Saturday", true],
        ["rex nails trim done", true],
        ["Ann Lee", false],
        ["inv 1003", false],
        ["   ", false],
    ])("treats %j as a question: %s", (query, asks) => {
        expect(looksLikeAsk(query)).toBe(asks);
    });

    it("suggests questions about the business, or about the record it was opened from", () => {
        expect(chatSuggestions(null)).toContain(strings.assistant.suggestions.overdue);
        expect(chatSuggestions({ type: "client", id: "cl_1" })).toContain(
            strings.assistant.suggestions.clientLastVisit,
        );
    });
});

describe("settings, spend and memories", () => {
    it("shows the month's spend against its limit, in US dollars", () => {
        const meter = spendMeter({ month: "2026-10", spent_cents: 1650, limit_cents: 2000 });
        expect(meter.label).toBe(strings.assistant.settings.spend("US$16.50", "US$20.00"));
        expect(meter.detail).toBe(
            strings.assistant.settings.spendResets(
                formatMonthDay(new Date("2026-11-01T00:00:00Z"), CALENDAR),
            ),
        );
        expect(meter.fraction).toBeCloseTo(0.825);
        expect(meter.intent).toBe("warning");
        expect(
            spendMeter({ month: "2026-12", spent_cents: 2100, limit_cents: 2000 }),
        ).toMatchObject({
            fraction: 1,
            intent: "danger",
            detail: strings.assistant.settings.spendResets(
                formatMonthDay(new Date("2027-01-01T00:00:00Z"), CALENDAR),
            ),
        });
    });

    it("refuses an empty or too-long memory before sending it", () => {
        expect(memoryProblem("  ")).toBe(strings.assistant.memories.empty);
        expect(memoryProblem("x".repeat(301))).toBe(strings.assistant.memories.tooLong(300));
        expect(memoryProblem("We don't book Sundays")).toBeNull();
    });

    it("offers the assistant where the server offers it and the owner turned it on", async () => {
        rows = { [ASSISTANT_SQL]: [{ id: "bz_1", assistant_enabled: 1 }] };
        const get = vi.fn().mockResolvedValue({ assistant_businesses: ["bz_1"] });
        const { result } = renderHook(() => useAssistant({ get } as unknown as ApiLike));
        await waitFor(() => {
            expect(result.current.available).toBe(true);
        });
        rows = { [ASSISTANT_SQL]: [{ id: "bz_1", assistant_enabled: 0 }] };
        const off = renderHook(() => useAssistant({ get } as unknown as ApiLike));
        await waitFor(() => {
            expect(off.result.current.offered).toBe(true);
        });
        expect(off.result.current.available).toBe(false);
        rows = {};
    });

    it("asks the server again once back online when the first check failed", async () => {
        vi.useFakeTimers();
        onTestFinished(() => {
            vi.useRealTimers();
            connected = true;
            rows = {};
        });
        connected = false;
        rows = { [ASSISTANT_SQL]: [{ id: "bz_1", assistant_enabled: 1 }] };
        const get = vi
            .fn()
            .mockRejectedValueOnce(new TypeError("Network request failed"))
            .mockResolvedValue({ assistant_businesses: ["bz_1"] });
        const { result, rerender } = renderHook(() => useAssistant({ get } as unknown as ApiLike));
        await act(async () => {
            await vi.advanceTimersByTimeAsync(10_000);
        });
        expect(result.current.available).toBe(false);
        expect(get).toHaveBeenCalledTimes(1);
        connected = true;
        rerender();
        await act(async () => {
            await vi.advanceTimersByTimeAsync(2000);
        });
        expect(get).toHaveBeenCalledTimes(2);
        expect(result.current.available).toBe(true);
    });

    it("lets only the owner turn it on, and shows spend to owners and admins", async () => {
        const patch = vi.fn().mockResolvedValue({});
        const get = vi
            .fn()
            .mockResolvedValue({ month: "2026-10", spent_cents: 0, limit_cents: 2000 });
        const api = { get, patch } as unknown as ApiLike;
        const on = { offered: true, enabled: true };
        const owner = renderHook(() =>
            useAssistantSettings(api, { staffId: "st_1", role: "owner" }, on),
        );
        await waitFor(() => {
            expect(owner.result.current.spend?.fraction).toBe(0);
        });
        expect(get).toHaveBeenCalledWith("/v1/assistant/spend");
        act(() => {
            owner.result.current.setEnabled(false);
        });
        expect(patch).toHaveBeenCalledWith("/v1/business", { assistant_enabled: false });
        expect(owner.result.current.enabled).toBe(false);
        get.mockClear();
        patch.mockClear();
        const staff = renderHook(() =>
            useAssistantSettings(api, { staffId: "st_2", role: "staff" }, on),
        );
        expect(staff.result.current.canTurnOn).toBe(false);
        act(() => {
            staff.result.current.setEnabled(false);
        });
        expect(patch).not.toHaveBeenCalled();
        expect(get).not.toHaveBeenCalled();
        expect(staff.result.current.about).toHaveLength(4);
    });

    it("saves business memories for owners and personal ones for each person", async () => {
        rows = {
            [MEMORIES_SQL]: [
                { id: "nt_1", parent_type: "business", parent_id: "bz_1", body: "No Sundays" },
                { id: "nt_2", parent_type: "user", parent_id: "us_me", body: "Short replies" },
                { id: "nt_3", parent_type: "user", parent_id: "us_other", body: "Not mine" },
            ],
        };
        const post = vi.fn().mockResolvedValue({});
        const api = { post, patch: vi.fn(), delete: vi.fn() } as unknown as ApiLike;
        const staff = renderHook(() =>
            useMemories(api, "us_me", { staffId: "st_2", role: "staff" }, "bz_1"),
        );
        expect(staff.result.current.business.map((m) => m.canEdit)).toEqual([false]);
        expect(staff.result.current.personal.map((m) => m.id)).toEqual(["nt_2"]);
        expect(staff.result.current.personalCount).toBe(strings.assistant.memories.count(1, 20));
        await act(async () => {
            staff.result.current.add("personal", " Keep it short ");
            await Promise.resolve();
        });
        expect(post).toHaveBeenCalledWith("/v1/notes", {
            parent_type: "user",
            parent_id: "us_me",
            body: "Keep it short",
        });
        act(() => {
            staff.result.current.add("business", "x".repeat(301));
        });
        expect(staff.result.current.error).toBe(strings.assistant.memories.tooLong(300));
        const owner = renderHook(() =>
            useMemories(api, "us_owner", { staffId: "st_1", role: "owner" }, "bz_1"),
        );
        expect(owner.result.current.canEditBusiness).toBe(true);
        await act(async () => {
            owner.result.current.add("business", "We don't book Sundays");
            await Promise.resolve();
        });
        expect(post).toHaveBeenLastCalledWith("/v1/notes", {
            parent_type: "business",
            parent_id: "bz_1",
            body: "We don't book Sundays",
        });
        rows = {};
    });
});

/** A stream function that answers each turn with the next scripted response. */
function streams(...responses: (() => Response)[]) {
    return vi.fn().mockImplementation(() => {
        const next = responses.shift();
        return Promise.resolve(next === undefined ? new Response(null, { status: 500 }) : next());
    });
}

const ok = (stream: ReadableStream<Uint8Array>) => (): Response =>
    ({ ok: true, status: 200, body: stream }) as unknown as Response;

describe("the chat", () => {
    it("starts a conversation, streams the answer and its steps, and labels it", async () => {
        const post = vi.fn().mockResolvedValue({ id: "cnv_1" });
        const stream = streams(
            ok(
                body([
                    sse({ type: "tool_started", call_id: "c1", name: "read_invoices" }),
                    sse({
                        type: "tool_finished",
                        call_id: "c1",
                        name: "read_invoices",
                        refused: false,
                    }),
                    sse({ type: "text", text: "One invoice is overdue." }),
                    sse({ type: "done", conversation_id: "cnv_1", status: "answered" }),
                ]),
            ),
        );
        const api = { post, get: vi.fn() } as unknown as ApiLike;
        const { result } = renderHook(() =>
            useChat(api, stream, { record: { type: "client", id: "cl_ann" } }),
        );
        expect(result.current.suggestions).toContain(strings.assistant.suggestions.clientOwes);
        act(() => {
            result.current.setQuestion("Does Ann owe anything?");
        });
        act(() => {
            result.current.ask();
        });
        await waitFor(() => {
            expect(result.current.running).toBe(false);
        });
        expect(post).toHaveBeenCalledWith("/v1/assistant/conversations", {});
        expect(stream).toHaveBeenCalledWith(
            "/v1/assistant/conversations/cnv_1/turns",
            expect.objectContaining({
                method: "POST",
                body: JSON.stringify({
                    text: "Does Ann owe anything?",
                    record: { type: "client", id: "cl_ann" },
                }),
            }),
        );
        expect(result.current.conversationId).toBe("cnv_1");
        expect(result.current.entries.map((e) => e.kind)).toEqual(["question", "tool", "answer"]);
        expect(result.current.entries[2]).toMatchObject({
            text: "One invoice is overdue.",
            label: strings.assistant.chat.writtenByAssistant,
        });
        expect(result.current.suggestions).toEqual([]);
        expect(result.current.question).toBe("");
    });

    it("reads the conversation back when the stream drops before the turn ends", async () => {
        const get = vi.fn().mockResolvedValue({
            id: "cnv_1",
            title: "q",
            status: "answered",
            created_at: "2026-10-13T17:00:00Z",
            updated_at: "2026-10-13T17:00:00Z",
            items: [
                { kind: "question", text: "Which invoices are overdue?" },
                { kind: "answer", text: "Two invoices are overdue." },
            ],
        });
        const stream = streams(ok(body([sse({ type: "text", text: "Two" })], "error")));
        const api = { post: vi.fn(), get } as unknown as ApiLike;
        const { result } = renderHook(() => useChat(api, stream, { conversationId: "cnv_1" }));
        act(() => {
            result.current.ask("Which invoices are overdue?");
        });
        await waitFor(() => {
            expect(result.current.running).toBe(false);
        });
        expect(get).toHaveBeenCalledWith("/v1/assistant/conversations/cnv_1");
        expect(result.current.entries.map((e) => (e.kind === "answer" ? e.text : e.kind))).toEqual([
            "question",
            "Two invoices are overdue.",
        ]);
        expect(result.current.error).toBeNull();
    });

    it("says so when it can't read the conversation back either", async () => {
        const get = vi.fn().mockRejectedValue(new TypeError("offline"));
        const stream = streams(ok(body([], "error")));
        const api = { post: vi.fn(), get } as unknown as ApiLike;
        const { result } = renderHook(() => useChat(api, stream, { conversationId: "cnv_1" }));
        act(() => {
            result.current.ask("Hello?");
        });
        await waitFor(() => {
            expect(result.current.error).toBe(strings.assistant.chat.connectionLost);
        });
        get.mockResolvedValue({
            id: "cnv_1",
            title: "Hello?",
            status: "answered",
            created_at: "2026-10-13T17:00:00Z",
            updated_at: "2026-10-13T17:00:00Z",
            items: [{ kind: "answer", text: "Hi." }],
        });
        act(() => {
            result.current.reconnect();
        });
        await waitFor(() => {
            expect(result.current.entries).toHaveLength(1);
        });
        expect(result.current.error).toBeNull();
    });

    it("shows a refused turn by its code", async () => {
        const refused = () =>
            ({
                ok: false,
                status: 409,
                body: null,
                json: () => Promise.resolve({ error: "turn_busy" }),
            }) as unknown as Response;
        const api = { post: vi.fn(), get: vi.fn() } as unknown as ApiLike;
        const { result } = renderHook(() =>
            useChat(api, streams(refused), { conversationId: "cnv_1" }),
        );
        act(() => {
            result.current.ask("Again?");
        });
        await waitFor(() => {
            expect(result.current.error).toBe(strings.api.turnBusy);
        });
    });

    it("says the chat needs a connection when offline", () => {
        connected = false;
        const stream = vi.fn();
        const { result } = renderHook(() =>
            useChat({ post: vi.fn(), get: vi.fn() } as unknown as ApiLike, stream),
        );
        act(() => {
            result.current.ask("Anything?");
        });
        expect(result.current.error).toBe(strings.assistant.chat.offline);
        expect(stream).not.toHaveBeenCalled();
        connected = true;
    });

    it("approves a card with its edited text, then continues the turn from the outcome", async () => {
        const post = vi
            .fn()
            .mockImplementation((path: string) =>
                Promise.resolve(
                    path === "/v1/proposals/prp_1/approve"
                        ? proposal({ status: "approved" })
                        : { id: "cnv_1" },
                ),
            );
        const stream = streams(
            ok(
                body([
                    sse({ type: "proposal", proposal: proposal() }),
                    sse({ type: "done", conversation_id: "cnv_1", status: "awaiting_approval" }),
                ]),
            ),
            ok(
                body([
                    sse({ type: "text", text: "Done: moved and texted." }),
                    sse({ type: "done", conversation_id: "cnv_1", status: "answered" }),
                ]),
            ),
        );
        const api = { post, get: vi.fn() } as unknown as ApiLike;
        const { result } = renderHook(() => useChat(api, stream, { conversationId: "cnv_1" }));
        act(() => {
            result.current.ask("Move Rex to Saturday and text Ann");
        });
        await waitFor(() => {
            expect(result.current.entries.some((e) => e.kind === "card")).toBe(true);
        });
        await waitFor(() => {
            expect(result.current.running).toBe(false);
        });
        const card = result.current.entries.find((e) => e.kind === "card");
        expect(card?.kind === "card" ? card.proposal.draftStep : null).toBe(1);
        act(() => {
            result.current.approve("prp_1", "Rex is moved to Saturday at 10.");
        });
        await waitFor(() => {
            expect(result.current.entries.at(-1)).toMatchObject({
                text: "Done: moved and texted.",
            });
        });
        expect(post).toHaveBeenCalledWith("/v1/proposals/prp_1/approve", {
            edits: [{ step: 1, text: "Rex is moved to Saturday at 10." }],
        });
        expect(stream).toHaveBeenLastCalledWith(
            "/v1/assistant/conversations/cnv_1/turns",
            expect.objectContaining({ body: JSON.stringify({ proposal_id: "prp_1" }) }),
        );
        const decided = result.current.entries.find((e) => e.kind === "card");
        expect(decided?.kind === "card" ? decided.proposal.status : null).toBe("approved");
    });

    it("keeps a failed card open to approve again, and tells the model each new outcome once", async () => {
        const outcomes = [
            proposal({ failed: true }),
            proposal({ failed: true }),
            proposal({ status: "approved" }),
        ];
        const post = vi
            .fn()
            .mockImplementation((path: string) =>
                Promise.resolve(
                    path === "/v1/proposals/prp_1/approve" ? outcomes.shift() : { id: "cnv_1" },
                ),
            );
        const answered = (text: string) =>
            ok(
                body([
                    sse({ type: "text", text }),
                    sse({ type: "done", conversation_id: "cnv_1", status: "answered" }),
                ]),
            );
        const stream = streams(
            ok(
                body([
                    sse({ type: "proposal", proposal: proposal() }),
                    sse({ type: "done", conversation_id: "cnv_1", status: "awaiting_approval" }),
                ]),
            ),
            answered("The text didn't send."),
            answered("Sent on the second try."),
        );
        const api = { post, get: vi.fn() } as unknown as ApiLike;
        const { result } = renderHook(() => useChat(api, stream, { conversationId: "cnv_1" }));
        const card = () => {
            const entry = result.current.entries.find((e) => e.kind === "card");
            return entry?.kind === "card" ? entry.proposal : null;
        };
        const approve = async (resumes: number) => {
            act(() => {
                result.current.approve("prp_1");
            });
            await waitFor(() => {
                expect(result.current.cardBusy).toBeNull();
                expect(result.current.running).toBe(false);
                expect(stream).toHaveBeenCalledTimes(resumes + 1);
            });
        };
        act(() => {
            result.current.ask("Text Ann that Rex moved");
        });
        await waitFor(() => {
            expect(card()).not.toBeNull();
            expect(result.current.running).toBe(false);
        });
        await approve(1);
        const failed = card();
        expect(failed === null ? null : isLive(failed)).toBe(true);
        await approve(1);
        await approve(2);
        expect(stream).toHaveBeenLastCalledWith(
            "/v1/assistant/conversations/cnv_1/turns",
            expect.objectContaining({ body: JSON.stringify({ proposal_id: "prp_1" }) }),
        );
        expect(card()?.status).toBe("approved");
        expect(result.current.entries.at(-1)).toMatchObject({ text: "Sent on the second try." });
    });

    it("sends a card's outcome again after a refused resume, and keeps quiet once the server has it", async () => {
        const post = vi
            .fn()
            .mockImplementation((path: string) =>
                Promise.resolve(
                    path === "/v1/proposals/prp_1/approve"
                        ? proposal({ failed: true })
                        : { id: "cnv_1" },
                ),
            );
        const refusedWith = (status: number, error: string) => (): Response =>
            ({
                ok: false,
                status,
                body: null,
                json: () => Promise.resolve({ error }),
            }) as unknown as Response;
        const stream = streams(
            ok(
                body([
                    sse({ type: "proposal", proposal: proposal() }),
                    sse({ type: "done", conversation_id: "cnv_1", status: "awaiting_approval" }),
                ]),
            ),
            refusedWith(409, "turn_busy"),
            refusedWith(409, "proposal_resumed"),
        );
        const api = { post, get: vi.fn() } as unknown as ApiLike;
        const { result } = renderHook(() => useChat(api, stream, { conversationId: "cnv_1" }));
        act(() => {
            result.current.ask("Text Ann that Rex moved");
        });
        await waitFor(() => {
            expect(result.current.entries.some((e) => e.kind === "card")).toBe(true);
            expect(result.current.running).toBe(false);
        });
        act(() => {
            result.current.approve("prp_1");
        });
        await waitFor(() => {
            expect(result.current.error).toBe(strings.api.turnBusy);
            expect(result.current.running).toBe(false);
        });
        act(() => {
            result.current.approve("prp_1");
        });
        await waitFor(() => {
            expect(stream).toHaveBeenCalledTimes(3);
            expect(result.current.running).toBe(false);
        });
        expect(result.current.error).toBeNull();
    });

    it("asks the server to stop a running turn without cutting the stream", async () => {
        let finish: () => void = () => undefined;
        const held = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(encoder.encode(sse({ type: "text", text: "Working" })));
                finish = () => {
                    controller.enqueue(
                        encoder.encode(
                            sse({ type: "done", conversation_id: "cnv_1", status: "stopped" }),
                        ),
                    );
                    controller.close();
                };
            },
        });
        const post = vi.fn().mockResolvedValue(undefined);
        const api = { post, get: vi.fn() } as unknown as ApiLike;
        const { result } = renderHook(() =>
            useChat(api, streams(ok(held)), { conversationId: "cnv_1" }),
        );
        act(() => {
            result.current.ask("A long question");
        });
        await waitFor(() => {
            expect(result.current.entries).toHaveLength(2);
        });
        act(() => {
            result.current.stop();
        });
        expect(post).toHaveBeenCalledWith("/v1/assistant/conversations/cnv_1/stop", {});
        expect(result.current.stopping).toBe(true);
        act(() => {
            finish();
        });
        await waitFor(() => {
            expect(result.current.running).toBe(false);
        });
        expect(result.current.entries.at(-1)).toMatchObject({
            kind: "notice",
            text: strings.assistant.chat.stopped,
        });
    });

    it("sends a Stop pressed before the turn began once the server has begun it", async () => {
        let begin: (response: Response) => void = () => undefined;
        const stream = vi.fn().mockReturnValue(
            new Promise<Response>((resolve) => {
                begin = resolve;
            }),
        );
        const post = vi.fn().mockResolvedValue({ id: "cnv_1" });
        const api = { post, get: vi.fn() } as unknown as ApiLike;
        const { result } = renderHook(() => useChat(api, stream));
        act(() => {
            result.current.ask("A long question");
        });
        await waitFor(() => {
            expect(stream).toHaveBeenCalledTimes(1);
        });
        act(() => {
            result.current.stop();
        });
        expect(result.current.stopping).toBe(true);
        expect(post).not.toHaveBeenCalledWith("/v1/assistant/conversations/cnv_1/stop", {});
        act(() => {
            begin(ok(body([sse({ type: "done", conversation_id: "cnv_1", status: "stopped" })]))());
        });
        await waitFor(() => {
            expect(result.current.running).toBe(false);
        });
        expect(post).toHaveBeenCalledWith("/v1/assistant/conversations/cnv_1/stop", {});
    });

    it("lists past conversations and deletes one", async () => {
        const get = vi.fn().mockResolvedValue([
            {
                id: "cnv_1",
                title: null,
                status: "answered",
                created_at: "2026-10-13T16:00:00Z",
                updated_at: "2026-10-13T16:00:00Z",
            },
        ]);
        const del = vi.fn().mockResolvedValue(undefined);
        const api = { get, delete: del } as unknown as ApiLike;
        const chat = { conversationId: "cnv_2", restart: vi.fn() };
        const { result } = renderHook(() => useConversations(api, chat));
        await waitFor(() => {
            expect(result.current.items).toHaveLength(1);
        });
        expect(result.current.items[0]?.title).toBe(strings.assistant.history.untitled);
        await act(async () => {
            result.current.remove("cnv_1");
            await Promise.resolve();
        });
        expect(del).toHaveBeenCalledWith("/v1/assistant/conversations/cnv_1");
        expect(chat.restart).not.toHaveBeenCalled();
    });

    it("starts a new chat when the open conversation is deleted", async () => {
        const get = vi.fn().mockResolvedValue([]);
        const del = vi.fn().mockResolvedValue(undefined);
        const api = { get, delete: del } as unknown as ApiLike;
        const chat = { conversationId: "cnv_1", restart: vi.fn() };
        const { result } = renderHook(() => useConversations(api, chat));
        await act(async () => {
            result.current.remove("cnv_1");
            await Promise.resolve();
        });
        expect(chat.restart).toHaveBeenCalledTimes(1);
    });
});

describe("wrap-up", () => {
    const visit = {
        id: "bk_1",
        staff_id: "st_priya",
        checked_in_at: "2026-10-13T16:00:00Z",
        status: "confirmed",
    };

    it("is offered once the visit is checked in, to its member and to managers", () => {
        const priya = { staffId: "st_priya", role: "staff" };
        expect(canWrapUp(visit, priya)).toBe(true);
        expect(canWrapUp({ ...visit, checked_in_at: null }, priya)).toBe(false);
        expect(canWrapUp(visit, { staffId: "st_diego", role: "staff" })).toBe(false);
        expect(canWrapUp(visit, { staffId: "st_owner", role: "owner" })).toBe(true);
        expect(canWrapUp({ ...visit, status: "canceled" }, priya)).toBe(false);
        expect(canWrapUp(undefined, priya)).toBe(false);
    });

    it("turns the transcript into one card, sent once per attempt", async () => {
        rows = { [WRAP_UP_VISIT_SQL]: [visit] };
        const made = proposal({ id: "prp_wrap", subject_id: "bk_1" });
        const post = vi.fn().mockResolvedValue({
            id: "cnv_w",
            title: null,
            status: "awaiting_approval",
            created_at: "2026-10-13T17:00:00Z",
            updated_at: "2026-10-13T17:00:00Z",
            items: [{ kind: "proposal", proposal: made }],
        });
        const api = { post } as unknown as ApiLike;
        const { result } = renderHook(() =>
            useWrapUp(api, "bk_1", { staffId: "st_priya", role: "staff" }, true),
        );
        expect(result.current.offered).toBe(true);
        expect(result.current.canSubmit).toBe(false);
        act(() => {
            result.current.setTranscript("Cooper was great, book again in six weeks.");
        });
        await act(async () => {
            result.current.submit();
            await Promise.resolve();
        });
        expect(post).toHaveBeenCalledWith(
            "/v1/assistant/wrap-up",
            { booking_id: "bk_1", transcript: "Cooper was great, book again in six weeks." },
            { idempotencyKey: expect.any(String) as string },
        );
        expect(result.current.card?.id).toBe("prp_wrap");
        expect(result.current.card?.steps).toHaveLength(2);
        rows = {};
    });

    const wrapSteps = [
        { route: "POST /v1/notes", body: { parent_type: "booking", body: "Calm" } },
        { route: "POST /v1/bookings", body: { client_id: "cl_ann" } },
        { route: "POST /v1/messages", body: { client_id: "cl_ann", body: "See you soon." } },
    ];
    const conversation = (made: ProposalOut) => ({
        id: "cnv_w",
        title: null,
        status: "awaiting_approval",
        created_at: "2026-10-13T17:00:00Z",
        updated_at: "2026-10-13T17:00:00Z",
        items: [{ kind: "proposal", proposal: made }],
    });

    async function prepared(post: ReturnType<typeof vi.fn>) {
        rows = { [WRAP_UP_VISIT_SQL]: [visit] };
        const api = { post } as unknown as ApiLike;
        const hook = renderHook(() =>
            useWrapUp(api, "bk_1", { staffId: "st_priya", role: "staff" }, true),
        );
        act(() => {
            hook.result.current.setTranscript("Calm visit, book again and text her.");
        });
        await act(async () => {
            hook.result.current.submit();
            await Promise.resolve();
        });
        return hook;
    }

    it("edits the text to the client and approves it with the edit", async () => {
        const made = proposal({ id: "prp_wrap", steps: wrapSteps });
        const post = vi
            .fn()
            .mockResolvedValueOnce(conversation(made))
            .mockResolvedValueOnce({ ...made, status: "approved" });
        const { result } = await prepared(post);
        expect(result.current.canStartOver).toBe(true);
        expect(result.current.review.canEdit).toBe(true);
        expect(result.current.review.text).toBe("See you soon.");
        act(() => {
            result.current.review.setText("See you in six weeks.");
        });
        await act(async () => {
            result.current.review.approve();
            await Promise.resolve();
        });
        expect(post).toHaveBeenLastCalledWith("/v1/proposals/prp_wrap/approve", {
            edits: [{ step: 2, text: "See you in six weeks." }],
        });
        rows = {};
    });

    it("closes the editor once a step ran, so approving again finishes without the edit", async () => {
        const made = proposal({ id: "prp_wrap", steps: wrapSteps });
        const done = { status: 201 };
        const partly = {
            ...made,
            failed: true,
            steps: [
                { ...wrapSteps[0], result: done },
                { ...wrapSteps[1], result: done },
                { ...wrapSteps[2], result: { status: 502, error: "sms_failed" } },
            ],
        };
        const post = vi
            .fn()
            .mockResolvedValueOnce(conversation(made))
            .mockResolvedValueOnce(partly)
            .mockResolvedValueOnce({ ...partly, failed: false, status: "approved" });
        const { result } = await prepared(post);
        act(() => {
            result.current.review.setText("See you in six weeks.");
        });
        await act(async () => {
            result.current.review.approve();
            await Promise.resolve();
        });
        expect(result.current.card?.failed).toBe(true);
        expect(result.current.canStartOver).toBe(false);
        act(() => {
            result.current.reset();
        });
        expect(result.current.card?.id).toBe("prp_wrap");
        expect(result.current.card?.draftStep).toBeNull();
        expect(result.current.review.canEdit).toBe(false);
        expect(result.current.review.canApprove).toBe(true);
        await act(async () => {
            result.current.review.approve();
            await Promise.resolve();
        });
        expect(post).toHaveBeenLastCalledWith("/v1/proposals/prp_wrap/approve", { edits: [] });
        expect(result.current.review.outcome).toBe("approved");
        rows = {};
    });

    it("isn't offered while the assistant is off", () => {
        rows = { [WRAP_UP_VISIT_SQL]: [visit] };
        const { result } = renderHook(() =>
            useWrapUp({} as ApiLike, "bk_1", { staffId: "st_priya", role: "staff" }, false),
        );
        expect(result.current.offered).toBe(false);
        rows = {};
    });
});
