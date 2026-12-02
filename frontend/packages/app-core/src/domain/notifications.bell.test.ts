// @vitest-environment happy-dom
import { act, renderHook } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ApiLike } from "../api";
import { BusinessZoneContext } from "../datetime";
import { NOTIFICATION_FEED_SQL, READ_MARKS_SQL, useNotifications } from "./notifications";

interface Feed {
    rows: Record<string, unknown>[];
    marks: Record<string, unknown>[];
    prefs: Record<string, string | null>;
    connected: boolean;
}
const feed = vi.hoisted((): Feed => ({ rows: [], marks: [], prefs: {}, connected: true }));
const post = vi.fn<(path: string, body: unknown) => Promise<unknown>>();
const api = { post } as Pick<ApiLike, "post"> as ApiLike;

vi.mock("../hooks", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../hooks")>()),
    useBusinessQuery: (sql: string) => ({
        data: sql === NOTIFICATION_FEED_SQL ? feed.rows : sql === READ_MARKS_SQL ? feed.marks : [],
        isLoading: false,
        error: null,
    }),
}));

vi.mock("./sync", async (importOriginal) => ({
    ...(await importOriginal<typeof import("./sync")>()),
    useReplicaLoad: () => ({ state: "ready", retry: () => undefined }),
    useSyncStatus: () => ({ connected: feed.connected }),
    useDeviceList: (key: string) => [
        JSON.parse(feed.prefs[key] ?? "[]") as string[],
        (next: string[]) => {
            feed.prefs[key] = JSON.stringify(next);
        },
    ],
    useDevicePref: (key: string) => [
        feed.prefs[key] ?? null,
        (value: string | null) => {
            feed.prefs[key] = value;
        },
    ],
}));

beforeEach(() => {
    Object.assign(feed, { rows: [], marks: [], prefs: {}, connected: true });
    // the marks already sent outlive a case, so each case is another member's
    member += 1;
    owner = { staffId: `st_owner_${String(member)}`, role: "owner" };
    post.mockReset().mockResolvedValue({});
});

afterEach(() => {
    vi.useRealTimers();
});

const readKey = (): string => `notifications.read:${owner.staffId}`;
let member = 0;
let owner = { staffId: "st_owner", role: "owner" };
const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(BusinessZoneContext.Provider, { value: "America/Vancouver" }, children);

describe("the bell", () => {
    it("shows what syncs after the shell opened, though the shell stays mounted", () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        const opened = new Date("2026-11-10T17:00:00Z");
        vi.setSystemTime(opened);
        feed.rows = [];
        const { result, rerender } = renderHook(() => useNotifications(api, owner), { wrapper });
        expect(result.current.groups).toEqual([]);
        vi.setSystemTime(new Date(opened.getTime() + 5 * 60_000));
        feed.rows = [
            {
                id: "rff-pay_r",
                kind: "refund_failed",
                at: new Date(opened.getTime() + 2 * 60_000).toISOString(),
                client_id: "cl_1",
                client_name: "Ann",
                amount_cents: 1000,
                item_name: null,
                number: null,
                body: null,
                ref_id: "pay_1",
                starts_at: null,
            },
        ];
        rerender();
        const items = result.current.groups.flatMap((g) => g.items);
        expect(items.map((n) => [n.kind, n.link, n.linkId, n.read])).toEqual([
            ["refund_failed", "refunds", "pay_1", false],
        ]);
        expect(result.current.unread).toBe(1);
    });

    it("opens a message row on its client's conversation and a visit row on the visit", () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        const now = new Date("2026-11-10T17:00:00Z");
        vi.setSystemTime(now);
        const row = {
            at: new Date(now.getTime() - 60_000).toISOString(),
            client_id: "cl_1",
            client_name: "Ann",
            amount_cents: null,
            item_name: "Cut",
            number: null,
            body: "Hi",
            starts_at: null,
        };
        feed.rows = [
            { ...row, id: "msg-ms_1", kind: "message", ref_id: "th_1" },
            { ...row, id: "bk-bk_1", kind: "booking_new", ref_id: "bk_1" },
        ];
        const { result } = renderHook(() => useNotifications(api, owner), { wrapper });
        const items = result.current.groups.flatMap((g) => g.items);
        expect(items.map((n) => [n.kind, n.link, n.linkId])).toEqual([
            ["message", "message", "cl_1"],
            ["booking_new", "booking", "bk_1"],
        ]);
    });
});

describe("what is read on another device", () => {
    const now = new Date("2026-11-10T17:00:00Z");
    const ago = (minutes: number): string =>
        new Date(now.getTime() - minutes * 60_000).toISOString();
    const message = (id: string, minutes: number) => ({
        id,
        kind: "message",
        at: ago(minutes),
        client_id: "cl_1",
        client_name: "Ann",
        amount_cents: null,
        item_name: null,
        number: null,
        body: "Hi",
        ref_id: "th_1",
        starts_at: null,
    });
    const bell = () => renderHook(() => useNotifications(api, owner), { wrapper });
    const unread = (view: ReturnType<typeof bell>) =>
        view.result.current.groups
            .flatMap((g) => g.items)
            .filter((n) => !n.read)
            .map((n) => n.id);

    beforeEach(() => {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(now);
        feed.rows = [message("msg-new", 5), message("msg-mid", 30), message("msg-old", 60)];
    });

    it("reads as read here, whether opened there or marked all at once", () => {
        feed.marks = [{ seen_at: ago(60), read_ids: '["msg-new"]' }];
        expect(unread(bell())).toEqual(["msg-mid"]);
        expect(post).not.toHaveBeenCalled();
    });

    it("sends an opened one to the other devices once, and not again when they have it", () => {
        feed.prefs = { [readKey()]: '["msg-new","pay-of-another-business"]' };
        const view = bell();
        bell();
        expect(unread(view)).toEqual(["msg-mid", "msg-old"]);
        expect(post.mock.calls).toEqual([
            ["/v1/notifications/read", { read_ids: ["msg-new"], seen_at: null }],
        ]);
        post.mockClear();
        feed.marks = [{ seen_at: null, read_ids: '["msg-new"]' }];
        view.rerender();
        // the server let an older mark go for newer ones: it is not sent back and forth
        feed.marks = [{ seen_at: null, read_ids: "[]" }];
        view.rerender();
        expect(post).not.toHaveBeenCalled();
    });

    it("marks all read up to the newest one listed, whatever this device's clock says", () => {
        const view = bell();
        view.result.current.markAllRead();
        view.rerender();
        expect(unread(view)).toEqual([]);
        expect(post.mock.calls).toEqual([
            ["/v1/notifications/read", { read_ids: [], seen_at: ago(5) }],
        ]);
        feed.rows = [message("msg-next", 1), ...feed.rows];
        view.rerender();
        expect(unread(view)).toEqual(["msg-next"]);
    });

    it("keeps one business's marks from reading another's", () => {
        const view = bell();
        view.result.current.markAllRead();
        const other = renderHook(
            () => useNotifications(api, { staffId: "st_elsewhere", role: "owner" }),
            { wrapper },
        );
        expect(unread(other)).toEqual(["msg-new", "msg-mid", "msg-old"]);
        // one read there offline stays read when everything here is marked read
        feed.connected = false;
        other.result.current.markRead("msg-mid");
        other.rerender();
        view.rerender();
        view.result.current.markAllRead();
        other.rerender();
        expect(unread(other)).toEqual(["msg-new", "msg-old"]);
    });

    it("tries a failed mark again while the connection stays up, waiting longer each time", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(now);
        feed.prefs = { [readKey()]: '["msg-mid"]' };
        post.mockRejectedValue(Object.assign(new Error("down"), { status: 503 }));
        const view = bell();
        const first = bell();
        await vi.advanceTimersByTimeAsync(0);
        expect(post).toHaveBeenCalledTimes(1);
        // the bell that sent it has gone, and the one still showing tries again
        view.unmount();
        await act(() => vi.advanceTimersByTimeAsync(30_000));
        expect(post).toHaveBeenCalledTimes(2);
        await act(() => vi.advanceTimersByTimeAsync(30_000));
        expect(post).toHaveBeenCalledTimes(2);
        post.mockResolvedValue({});
        await act(() => vi.advanceTimersByTimeAsync(30_000));
        expect(post).toHaveBeenCalledTimes(3);
        await act(() => vi.advanceTimersByTimeAsync(600_000));
        expect(post).toHaveBeenCalledTimes(3);
        first.unmount();
    });

    it("doesn't repeat a mark the server refuses outright", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(now);
        feed.prefs = { [readKey()]: '["msg-mid"]' };
        post.mockRejectedValue(Object.assign(new Error("no"), { status: 422 }));
        bell();
        await act(() => vi.advanceTimersByTimeAsync(600_000));
        expect(post).toHaveBeenCalledTimes(1);
    });

    it("holds what was read offline until the connection is back, and tries a refusal again", async () => {
        feed.connected = false;
        feed.prefs = { [readKey()]: '["msg-mid"]' };
        const view = bell();
        expect(unread(view)).toEqual(["msg-new", "msg-old"]);
        expect(post).not.toHaveBeenCalled();
        post.mockRejectedValueOnce(new Error("offline"));
        feed.connected = true;
        view.rerender();
        expect(post).toHaveBeenCalledTimes(1);
        await new Promise((done) => setTimeout(done, 0));
        feed.connected = false;
        view.rerender();
        feed.connected = true;
        view.rerender();
        expect(post).toHaveBeenCalledTimes(2);
    });

    it("reads nothing from marks it can't parse", () => {
        feed.marks = [{ seen_at: null, read_ids: "{" }];
        expect(unread(bell())).toEqual(["msg-new", "msg-mid", "msg-old"]);
        feed.marks = [{ seen_at: null, read_ids: '{"msg-new":1}' }];
        expect(unread(bell())).toEqual(["msg-new", "msg-mid", "msg-old"]);
    });
});
