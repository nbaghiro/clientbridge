// @vitest-environment happy-dom
import type { CommonPowerSyncDatabase } from "@powersync/common";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApiLike } from "../api";
import { strings } from "../strings";
import {
    INBOX_SQL,
    type InboxThread,
    MessageDrafts,
    resolveInboxTarget,
    segmentNote,
    textLengthError,
    textsLabel,
    useConversation,
    useInbox,
    useMarkThreadRead,
    useNewMessage,
    useThreadComposer,
} from "./messaging";
import { useReplicaSession } from "./sync";

let inboxRows = [
    { id: "th_ann", client_name: "Ann Lee", unread_count: 2, last_body: "Running late" },
    { id: "th_bo", client_name: "Bo Diaz", unread_count: 1, last_body: "See you then" },
    { id: "th_cy", client_name: "Cy Park", unread_count: 0, last_body: "Thanks Ann" },
].map((r) => ({
    ...r,
    client_id: `cl_${r.id}`,
    created_at: "2026-10-01T12:00:00Z",
    status: "open",
    phone: null,
    last_message_at: null,
    subject_names: null,
}));

vi.mock("../hooks", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../hooks")>()),
    useBusinessQuery: (sql: string) => ({
        data: sql === INBOX_SQL ? inboxRows : [],
    }),
}));

vi.mock("../datetime", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../datetime")>()),
    useBusinessZone: () => "America/Toronto",
}));

vi.mock("./sync", async (importOriginal) => ({
    ...(await importOriginal<typeof import("./sync")>()),
    useReplicaLoad: () => ({ state: "ready" }),
}));

const threads = [
    { id: "thread-1", client_id: "client-1" },
    { id: "thread-3", client_id: "client-3" },
];

describe("inbox navigation", () => {
    it("opens the notification's exact thread", () => {
        expect(resolveInboxTarget(threads, { threadId: "thread-3", clientId: "client-3" })).toEqual(
            {
                threadId: "thread-3",
                clientId: null,
            },
        );
    });
    it("opens the client's most recent conversation", () => {
        expect(resolveInboxTarget(threads, { clientId: "client-1" })).toEqual({
            threadId: "thread-1",
            clientId: null,
        });
    });
    it("prefills a new draft only after no existing client conversation is found", () => {
        expect(resolveInboxTarget(threads, { clientId: "client-2" })).toEqual({
            threadId: null,
            clientId: "client-2",
        });
        expect(resolveInboxTarget([], { clientId: "client-2" })).toEqual({
            threadId: null,
            clientId: "client-2",
        });
    });
    it("waits for a notification's thread to sync, never opening a draft or another one", () => {
        expect(resolveInboxTarget(threads, { threadId: "unsynced", clientId: "client-1" })).toEqual(
            {
                threadId: "unsynced",
                clientId: null,
            },
        );
        expect(resolveInboxTarget(threads, {})).toEqual({ threadId: null, clientId: null });
    });
});

afterEach(cleanup);

/** A send held open until the test answers it, with a result or a failure. */
function heldPost() {
    const answers: ((answer: unknown) => void)[] = [];
    const post = vi.fn().mockImplementation(
        () =>
            new Promise((resolve, reject) => {
                answers.push((answer) => {
                    if (answer instanceof Error) reject(answer);
                    else resolve(answer);
                });
            }),
    );
    const settle = async (call: number, answer: unknown): Promise<void> => {
        answers[call]?.(answer);
        await Promise.resolve();
    };
    return { post, settle };
}

function renderComposer(api: ApiLike, drafts = new MessageDrafts(), clientId = "cl_1") {
    return renderHook(() => useThreadComposer(api, clientId, drafts));
}

const thread: InboxThread = {
    id: "th_1",
    client_id: "cl_1",
    status: "open",
    created_at: new Date().toISOString(),
    client_name: "Pat",
    phone: null,
    last_message_at: null,
    unread_count: 0,
    last_body: null,
    subject_names: null,
    title: "Pat",
    ago: "",
    subjects: [],
    textsOff: false,
};

describe("earlier messages", () => {
    it("are not offered for a thread that began within the history this device keeps", () => {
        const { result } = renderHook(() => useConversation(apiWith(vi.fn()), thread));
        expect(result.current.earlier.show).toBe(false);
    });

    it("are offered for an older thread until the server says there are none left", async () => {
        const get = vi.fn(() => Promise.resolve({ messages: [], more: false }));
        const api = { ...apiWith(vi.fn()), get } as unknown as ApiLike;
        const old = { ...thread, created_at: "2020-01-01T00:00:00Z" };
        const { result } = renderHook(() => useConversation(api, old));
        expect(result.current.earlier.show).toBe(true);
        act(() => {
            result.current.earlier.load();
        });
        await waitFor(() => {
            expect(result.current.earlier.show).toBe(false);
        });
        expect(get).toHaveBeenCalledOnce();
    });

    it("are offered again once a merge moves the thread's start before the device's history", () => {
        const { result, rerender } = renderHook(
            ({ t }: { t: InboxThread }) => useConversation(apiWith(vi.fn()), t),
            { initialProps: { t: thread } },
        );
        expect(result.current.earlier.show).toBe(false);
        rerender({ t: { ...thread, created_at: "2020-01-01T00:00:00Z" } });
        expect(result.current.earlier.show).toBe(true);
    });
});

describe("inbox unread count", () => {
    it("counts only the unread conversations the search matches", () => {
        const { result } = renderHook(() => useInbox());
        expect(result.current.unread).toBe(2);
        act(() => {
            result.current.setQ("ann");
        });
        expect(result.current.filtered.map((t) => t.id)).toEqual(["th_ann", "th_cy"]);
        expect(result.current.unread).toBe(1);
        act(() => {
            result.current.setQ("nobody");
        });
        expect(result.current.unread).toBe(0);
    });

    it("keeps the same count under the unread filter", () => {
        const { result } = renderHook(() => useInbox());
        act(() => {
            result.current.setQ("ann");
            result.current.setFilter("unread");
        });
        expect(result.current.unread).toBe(1);
    });
});

function apiWith(post: ApiLike["post"]): ApiLike {
    return { get: vi.fn(), getText: vi.fn(), post, patch: vi.fn(), delete: vi.fn() };
}

it("retries a message with the same key after an ambiguous transport failure", async () => {
    const post = vi
        .fn()
        .mockRejectedValueOnce(new TypeError("lost response"))
        .mockResolvedValue({ status: "sent" });
    const api = apiWith(post);
    const { result } = renderComposer(api);
    act(() => {
        result.current.setBody("Hello");
    });
    act(() => {
        result.current.submit();
    });
    await waitFor(() => {
        expect(result.current.error).not.toBeNull();
    });
    act(() => {
        result.current.submit();
    });
    await waitFor(() => {
        expect(result.current.body).toBe("");
    });
    expect(post.mock.calls[1]).toEqual(post.mock.calls[0]);
    act(() => {
        result.current.setBody("Hello");
    });
    act(() => {
        result.current.submit();
    });
    await waitFor(() => {
        expect(post).toHaveBeenCalledTimes(3);
    });
    expect(post.mock.calls[2]?.[2]).not.toEqual(post.mock.calls[0]?.[2]);
});

it("keeps the draft and says so when the provider refused the message", async () => {
    const post = vi
        .fn()
        .mockResolvedValueOnce({ status: "failed" })
        .mockResolvedValue({ status: "sent" });
    const { result } = renderComposer(apiWith(post));
    act(() => {
        result.current.setBody("Hello");
    });
    act(() => {
        result.current.submit();
    });
    await waitFor(() => {
        expect(result.current.error).toBe(strings.messaging.notDelivered);
    });
    expect(result.current.body).toBe("Hello");
    act(() => {
        result.current.submit();
    });
    await waitFor(() => {
        expect(result.current.body).toBe("");
    });
    expect(result.current.error).toBeNull();
    expect(post).toHaveBeenCalledTimes(2);
    expect(post.mock.calls[1]?.[2]).not.toEqual(post.mock.calls[0]?.[2]);
});

it("says when a failed text may have gone out, and what stops one, with the draft kept", async () => {
    const refused = (code: string) => Object.assign(new Error(code), { status: 409, code });
    const post = vi
        .fn()
        .mockResolvedValueOnce({ status: "failed", unconfirmed: true })
        .mockRejectedValueOnce(refused("texts_stopped"))
        .mockRejectedValueOnce(refused("sms_unassigned"));
    const { result } = renderComposer(apiWith(post));
    act(() => {
        result.current.setBody("Hello");
    });
    for (const message of [
        strings.messaging.unconfirmed,
        strings.messaging.smsBlockedNew,
        strings.api.noTextingNumber,
    ]) {
        act(() => {
            result.current.submit();
        });
        await waitFor(() => {
            expect(result.current.error).toBe(message);
        });
        expect(result.current.body).toBe("Hello");
    }
    act(() => {
        result.current.setBody("Hello again");
    });
    expect(result.current.error).toBeNull();
});

describe("drafts", () => {
    it("come back with the conversation and retry with the key they were first sent with", async () => {
        const drafts = new MessageDrafts();
        const post = vi
            .fn()
            .mockRejectedValueOnce(new TypeError("lost response"))
            .mockResolvedValue({ status: "sent", unconfirmed: false });
        const composer = (clientId: string) => renderComposer(apiWith(post), drafts, clientId);
        const first = composer("cl_1");
        act(() => {
            first.result.current.setBody("Hello");
        });
        act(() => {
            first.result.current.submit();
        });
        await waitFor(() => {
            expect(first.result.current.error).toBe(strings.messaging.sendError);
        });
        first.unmount();
        expect(composer("cl_2").result.current.body).toBe("");
        const back = composer("cl_1");
        expect(back.result.current.body).toBe("Hello");
        act(() => {
            back.result.current.submit();
        });
        await waitFor(() => {
            expect(back.result.current.body).toBe("");
        });
        expect(post.mock.calls[1]).toEqual(post.mock.calls[0]);
        back.unmount();
        expect(composer("cl_1").result.current.body).toBe("");
    });

    it("show as sending to a composer opened mid-send, and it gets the failure and the words", async () => {
        const drafts = new MessageDrafts();
        const { post, settle } = heldPost();
        const left = renderComposer(apiWith(post), drafts);
        act(() => {
            left.result.current.setBody("Hello");
        });
        act(() => {
            left.result.current.submit();
        });
        left.unmount();
        const back = renderComposer(apiWith(post), drafts);
        expect(back.result.current).toMatchObject({ body: "Hello", busy: true });
        act(() => {
            back.result.current.submit();
        });
        expect(post).toHaveBeenCalledTimes(1);
        await act(() => settle(0, new TypeError("lost response")));
        expect(back.result.current).toMatchObject({
            body: "Hello",
            busy: false,
            error: strings.messaging.sendError,
        });
        act(() => {
            back.result.current.submit();
        });
        expect(post.mock.calls[1]).toEqual(post.mock.calls[0]);
        await act(() => settle(1, { status: "sent", unconfirmed: false }));
        expect(back.result.current).toMatchObject({ body: "", busy: false, error: null });
    });

    it("keep the warning that a text may have gone out until they change", async () => {
        const drafts = new MessageDrafts();
        const post = vi.fn().mockResolvedValue({ status: "failed", unconfirmed: true });
        const left = renderComposer(apiWith(post), drafts);
        act(() => {
            left.result.current.setBody("Hello");
        });
        act(() => {
            left.result.current.submit();
        });
        await waitFor(() => {
            expect(left.result.current.error).toBe(strings.messaging.unconfirmed);
        });
        left.unmount();
        const back = renderComposer(apiWith(post), drafts);
        expect(back.result.current).toMatchObject({
            body: "Hello",
            error: strings.messaging.unconfirmed,
        });
        act(() => {
            back.result.current.setBody("Did you get my text?");
        });
        expect(back.result.current.error).toBeNull();
    });

    it("take a second send while the first is out only to another client, each with its own key", async () => {
        const drafts = new MessageDrafts();
        const { post, settle } = heldPost();
        const send = (clientId: string, body: string) => {
            const view = renderComposer(apiWith(post), drafts, clientId);
            act(() => {
                view.result.current.setBody(body);
            });
            act(() => {
                view.result.current.submit();
            });
            return view;
        };
        send("cl_1", "First").unmount();
        const second = send("cl_2", "Second");
        await act(() => settle(0, { status: "sent", unconfirmed: false }));
        await act(() => settle(1, new TypeError("lost response")));
        act(() => {
            second.result.current.submit();
        });
        expect(post.mock.calls[2]).toEqual(post.mock.calls[1]);
    });

    it("follow a client merged into another, but not over words already written there", () => {
        const drafts = new MessageDrafts();
        const write = (clientId: string, body: string) => {
            drafts.change(drafts.entry(clientId), { body });
        };
        write("cl_gone", "Hello");
        drafts.move("cl_gone", "cl_kept");
        expect(drafts.entry("cl_kept").draft.body).toBe("Hello");
        write("cl_other", "Never mind");
        drafts.move("cl_other", "cl_kept");
        expect(drafts.entry("cl_kept").draft.body).toBe("Hello");
        drafts.move("cl_unwritten", "cl_kept");
        expect(drafts.entry("cl_kept").draft.body).toBe("Hello");
    });

    it("and their warnings are gone once the session ends, by sign-out or by the server", async () => {
        let signedOut: () => void = () => undefined;
        const options = {
            restore: () => Promise.resolve({} as CommonPowerSyncDatabase),
            pause: () => Promise.resolve(),
            discard: () => Promise.resolve(),
            clearCredentials: () => Promise.resolve(),
            subscribe: (handler: () => void) => {
                signedOut = handler;
            },
        };
        const { result } = renderHook(() => ({
            session: useReplicaSession(options),
            inbox: useInbox(),
        }));
        const write = () => {
            const drafts = result.current.inbox.drafts;
            drafts.change(drafts.entry("cl_left"), {
                body: "Hello",
                error: strings.messaging.unconfirmed,
            });
        };
        const left = () => result.current.inbox.drafts.entry("cl_left").draft;
        write();
        await act(async () => {
            result.current.session.discard();
            await Promise.resolve();
        });
        expect(left()).toMatchObject({ body: "", error: null });
        write();
        await act(async () => {
            signedOut();
            await Promise.resolve();
        });
        expect(left()).toMatchObject({ body: "", error: null });
    });

    it("move when the inbox shows their thread under the client kept in a merge", () => {
        const view = renderHook(() => useInbox());
        const drafts = view.result.current.drafts;
        drafts.change(drafts.entry("cl_th_ann"), { body: "Hello" });
        const [ann] = inboxRows;
        if (ann === undefined) throw new Error("no thread");
        try {
            inboxRows = [{ ...ann, client_id: "cl_kept" }, ...inboxRows.slice(1)];
            view.rerender();
            expect(drafts.entry("cl_kept").draft.body).toBe("Hello");
            expect(drafts.entry("cl_th_ann").draft.body).toBe("");
        } finally {
            inboxRows = [ann, ...inboxRows.slice(1)];
        }
    });
});

it.each([
    ["Hello and bring the leash", "and bring the leash", null],
    ["Hello", "", null],
    ["  Hello  ", "", null],
    ["", "", null],
    ["And one more thing", "And one more thing", strings.messaging.editedWhileSending],
    ["Hi and bring the leash", "Hi and bring the leash", strings.messaging.editedWhileSending],
])(
    "leaves only unsent words when the box reads %j as a text goes out",
    async (box, left, error) => {
        const { post, settle } = heldPost();
        const { result } = renderComposer(apiWith(post));
        act(() => {
            result.current.setBody("Hello ");
        });
        act(() => {
            result.current.submit();
        });
        act(() => {
            result.current.setBody(box);
        });
        await act(() => settle(0, { status: "sent", unconfirmed: false }));
        expect(result.current).toMatchObject({ body: left, busy: false, error });
    },
);

describe("a new message", () => {
    it("keeps its draft and warning when closed and reopened, and shares them with the conversation", async () => {
        const drafts = new MessageDrafts();
        const post = vi
            .fn()
            .mockResolvedValueOnce({ status: "failed", unconfirmed: true })
            .mockRejectedValueOnce(new TypeError("lost response"))
            .mockResolvedValue({ status: "sent", unconfirmed: false });
        const onSent = vi.fn();
        const open = () => renderHook(() => useNewMessage(apiWith(post), onSent, "cl_new", drafts));
        const first = open();
        act(() => {
            first.result.current.setBody("Your kit is packed");
        });
        act(() => {
            first.result.current.submit();
        });
        await waitFor(() => {
            expect(first.result.current.error).toBe(strings.messaging.unconfirmed);
        });
        first.unmount();
        const again = open();
        expect(again.result.current).toMatchObject({
            body: "Your kit is packed",
            error: strings.messaging.unconfirmed,
        });
        expect(renderComposer(apiWith(post), drafts, "cl_new").result.current).toMatchObject({
            body: "Your kit is packed",
            error: strings.messaging.unconfirmed,
        });
        act(() => {
            again.result.current.submit();
        });
        await waitFor(() => {
            expect(again.result.current.error).toBe(strings.messaging.sendError);
        });
        again.unmount();
        const last = open();
        act(() => {
            last.result.current.submit();
        });
        await waitFor(() => {
            expect(last.result.current.body).toBe("");
        });
        expect(post.mock.calls[2]).toEqual(post.mock.calls[1]);
        expect(onSent).toHaveBeenCalledTimes(1);
        expect(onSent).toHaveBeenCalledWith({ clientId: "cl_new", name: "" });
    });

    it("takes words written before a client is picked to that client, but not over their own", () => {
        const drafts = new MessageDrafts();
        drafts.change(drafts.entry("cl_written"), { body: "Already here" });
        const { result } = renderHook(() => useNewMessage(apiWith(vi.fn()), vi.fn(), "", drafts));
        act(() => {
            result.current.submit();
        });
        expect(result.current.error).toBe(strings.messaging.selectClient);
        act(() => {
            result.current.setBody("See you at ten");
        });
        act(() => {
            result.current.setClientId("cl_picked");
        });
        expect(result.current).toMatchObject({ body: "See you at ten", error: null });
        act(() => {
            result.current.setClientId("cl_written");
        });
        expect(result.current.body).toBe("Already here");
        expect(drafts.entry("cl_picked").draft.body).toBe("See you at ten");
    });
});

it("adds a quick reply to typed words and swaps it for another quick reply", () => {
    const { result } = renderComposer(apiWith(vi.fn()));
    const [first, second] = strings.messaging.quickReplyOptions;
    const choose = (key: string) => {
        act(() => {
            result.current.quickReply(key);
        });
    };
    choose("0");
    choose("1");
    expect(result.current.body).toBe(second.text);
    act(() => {
        result.current.setBody("See you soon. ");
    });
    choose("0");
    expect(result.current.body).toBe(`See you soon. ${first.text}`);
    choose("1");
    expect(result.current.body).toBe(`See you soon. ${second.text}`);
});

it("marks a thread read again once the connection is back, but not after a refusal", async () => {
    vi.useFakeTimers();
    const post = vi
        .fn()
        .mockRejectedValueOnce(new TypeError("offline"))
        .mockRejectedValueOnce(Object.assign(new Error("gone"), { status: 404 }))
        .mockResolvedValue({});
    const unread = { id: "th_1", unread_count: 1, last_message_at: "2026-10-13T16:00:00Z" };
    const { unmount } = renderHook(() => {
        useMarkThreadRead(apiWith(post), unread);
    });
    for (let i = 0; i < 4; i++) await vi.advanceTimersByTimeAsync(20_000);
    expect(post).toHaveBeenCalledTimes(2);
    expect(post.mock.calls.map(([path]: unknown[]) => path)).toEqual([
        "/v1/threads/th_1/read",
        "/v1/threads/th_1/read",
    ]);
    unmount();
    vi.useRealTimers();
});

it("marks a new text read when it syncs with an older one's read, leaving the count unchanged", () => {
    const post = vi.fn().mockResolvedValue({});
    const { rerender } = renderHook(
        (thread: { id: string; unread_count: number; last_message_at: string }) => {
            useMarkThreadRead(apiWith(post), thread);
        },
        { initialProps: { id: "th_1", unread_count: 1, last_message_at: "2026-10-13T16:00:00Z" } },
    );
    rerender({ id: "th_1", unread_count: 1, last_message_at: "2026-10-13T16:01:00Z" });
    expect(post).toHaveBeenCalledTimes(2);
});

it("tells a stopped number and a missing one from texts that can go out", () => {
    const state = strings.messaging.textsState;
    expect(textsLabel({ phone: "+12505550142" }, true)?.label).toBe(state.off);
    expect(textsLabel({ phone: "+12505550142" }, false)?.label).toBe(state.on);
    expect(textsLabel({ phone: null }, false)?.label).toBe(state.noNumber);
    expect(textsLabel(null, false)).toBeNull();
    expect(textsLabel(null, true)?.label).toBe(state.off);
});

it("refuses a text longer than the server takes, without sending it", () => {
    const post = vi.fn();
    const { result } = renderComposer(apiWith(post));
    act(() => {
        result.current.setBody("a".repeat(1001));
    });
    act(() => {
        result.current.submit();
    });
    expect(result.current.error).toBe(strings.messaging.tooLong(1000, 1001));
    expect(result.current.body).toHaveLength(1001);
    expect(post).not.toHaveBeenCalled();
});

it("counts an emoji as one character, as the server does", () => {
    expect(textLengthError(`  ${"🙂".repeat(1000)}  `)).toBeNull();
    expect(textLengthError("🙂".repeat(1001))).toBe(strings.messaging.tooLong(1000, 1001));
});

describe("long texts", () => {
    it("say how many texts a message sends as only past three", () => {
        expect(segmentNote("a".repeat(459))).toBeNull();
        expect(segmentNote(`  ${"a".repeat(459)}  `)).toBeNull();
        expect(segmentNote("a".repeat(460))).toBe(strings.messaging.manyTexts(4));
        expect(segmentNote("ê".repeat(202))).toBe(strings.messaging.manyTexts(4));
    });

    it("still send from the composer while the note shows", async () => {
        const post = vi.fn().mockResolvedValue({ status: "sent" });
        const api = { post } as unknown as ApiLike;
        const { result } = renderComposer(api);
        act(() => {
            result.current.setBody("a".repeat(600));
        });
        expect(result.current.segmentNote).toBe(strings.messaging.manyTexts(4));
        act(() => {
            result.current.submit();
        });
        await waitFor(() => {
            expect(post).toHaveBeenCalledTimes(1);
        });
    });
});
