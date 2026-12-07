import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const phone = vi.hoisted(() => ({
    os: "ios",
    granted: true,
    asked: 0,
    tokens: 0,
    offline: false,
    order: [] as string[],
    channels: [] as unknown[],
    tapped: [] as unknown[],
    cleared: 0,
    resume: [] as ((state: string) => void)[],
    forget: undefined as (() => void) | undefined,
    business: "bz_1",
    businesses: ["bz_1", "bz_2"],
    chosen: [] as string[],
    tasksCleared: 0,
    upkeep: true,
    noUpkeep: false,
}));

// the hooks run once, as on mount; the app remounts the shell for each business
vi.mock("react", async (importOriginal) => ({
    ...(await importOriginal<typeof import("react")>()),
    useEffect: (effect: () => (() => void) | undefined) => {
        phone.forget = effect();
    },
}));
vi.mock("react-native", () => ({
    AppState: {
        addEventListener: (_: string, listener: (state: string) => void) => {
            phone.resume.push(listener);
            return {
                remove: () => {
                    phone.resume = phone.resume.filter((l) => l !== listener);
                },
            };
        },
    },
    Platform: {
        get OS() {
            return phone.os;
        },
    },
}));
vi.mock("expo-notifications", () => ({
    AndroidImportance: { HIGH: 6 },
    DEFAULT_ACTION_IDENTIFIER: "open",
    setNotificationHandler: () => undefined,
    setNotificationChannelAsync: (...channel: unknown[]) => {
        phone.channels.push(channel);
        return Promise.resolve(null);
    },
    requestPermissionsAsync: () => {
        phone.asked += 1;
        return Promise.resolve({ granted: phone.granted });
    },
    getPermissionsAsync: () => Promise.resolve({ granted: phone.granted }),
    getExpoPushTokenAsync: () => {
        phone.tokens += 1;
        phone.order.push("token");
        return Promise.resolve({ data: "ExpoToken" });
    },
    setAutoServerRegistrationEnabledAsync: (enabled: boolean) => {
        phone.upkeep = enabled;
        return phone.noUpkeep ? Promise.reject(new Error("unavailable")) : Promise.resolve();
    },
    unregisterForNotificationsAsync: () => {
        phone.order.push("silenced");
        return Promise.resolve();
    },
    useLastNotificationResponse: () => phone.tapped.at(-1),
    clearLastNotificationResponse: () => {
        phone.cleared += 1;
    },
}));
vi.mock("@clientbridge/app-core", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@clientbridge/app-core")>()),
    clearTasks: () => {
        phone.tasksCleared += 1;
    },
    useBusinessReach: () => ({
        of: (id: string | null) =>
            id === null || id === phone.business
                ? "open"
                : phone.businesses.includes(id)
                  ? "other"
                  : "none",
        choose: (id: string) => {
            phone.chosen.push(id);
        },
    }),
}));
vi.mock("./config", () => ({ easProjectId: "project" }));
vi.mock("./api", () => ({
    api: {
        post: (path: string) => {
            phone.order.push(path);
            return phone.offline ? Promise.reject(new Error("offline")) : Promise.resolve({});
        },
    },
}));

const REGISTER = "/v1/devices/register";
const UNREGISTER = "/v1/devices/unregister";
const settled = () => new Promise((done) => setTimeout(done, 0));

async function fresh() {
    vi.resetModules();
    return import("./push");
}

const resumed = async (): Promise<void> => {
    for (const listener of phone.resume) listener("active");
    await settled();
};
const inAnyOrder = (steps: string[]): string[] => [...steps].sort();
const sent = (path: string): number => phone.order.filter((p) => p === path).length;

// the first import transforms all of app-core, which can outlast one test's time on a busy runner
beforeAll(async () => {
    await import("./push");
}, 60_000);

beforeEach(() => {
    Object.assign(phone, {
        os: "ios",
        granted: true,
        asked: 0,
        tokens: 0,
        offline: false,
        order: [],
        channels: [],
        tapped: [],
        cleared: 0,
        resume: [],
        business: "bz_1",
        chosen: [],
        tasksCleared: 0,
        businesses: ["bz_1", "bz_2"],
        upkeep: true,
        noUpkeep: false,
    });
});

afterEach(() => {
    vi.useRealTimers();
    phone.forget?.();
    phone.forget = undefined;
});

describe("registering for pushes", () => {
    it("waits for a business, then registers once", async () => {
        const push = await fresh();
        push.usePushRegistration(false);
        await settled();
        expect(phone.order).toEqual([]);
        push.usePushRegistration(true);
        await settled();
        expect(sent(REGISTER)).toBe(1);
        await resumed();
        expect(sent(REGISTER)).toBe(1);
        expect(phone.channels).toEqual([]);
    });

    it("creates the banner channel on Android that pushes name", async () => {
        phone.os = "android";
        const push = await fresh();
        push.usePushRegistration(true);
        await settled();
        expect(phone.channels).toEqual([
            ["alerts", { name: "Bookings, messages and payments", importance: 6 }],
        ]);
    });

    it("tries again when the app comes back after a first try offline", async () => {
        phone.offline = true;
        const push = await fresh();
        push.usePushRegistration(true);
        await settled();
        phone.offline = false;
        await resumed();
        expect(sent(REGISTER)).toBe(2);
        await resumed();
        expect(sent(REGISTER)).toBe(2);
    });

    it("registers once notifications are allowed in Settings, without asking again", async () => {
        phone.granted = false;
        const push = await fresh();
        push.usePushRegistration(true);
        await settled();
        await resumed();
        expect(sent(REGISTER)).toBe(0);
        phone.granted = true;
        await resumed();
        expect(sent(REGISTER)).toBe(1);
        expect(phone.asked).toBe(1);
    });

    it("registers again for another business", async () => {
        const push = await fresh();
        push.usePushRegistration(true);
        await settled();
        phone.forget?.();
        push.usePushRegistration(true);
        await settled();
        expect(sent(REGISTER)).toBe(2);
    });

    it("drops a registration the business changed under, and the next one counts", async () => {
        const push = await fresh();
        push.usePushRegistration(true);
        phone.forget?.();
        push.usePushRegistration(true);
        await settled();
        expect(sent(REGISTER)).toBe(1);
        await resumed();
        expect(sent(REGISTER)).toBe(1);
    });
});

describe("a new password", () => {
    it("registers this phone again, since the server forgot all of its person's", async () => {
        const push = await fresh();
        push.usePushRegistration(true);
        await settled();
        push.registerAgain();
        await settled();
        expect(sent(REGISTER)).toBe(2);
        await resumed();
        expect(sent(REGISTER)).toBe(2);
    });

    it("tries again when the app comes back if that registration failed", async () => {
        const push = await fresh();
        push.usePushRegistration(true);
        await settled();
        phone.offline = true;
        push.registerAgain();
        await settled();
        phone.offline = false;
        await resumed();
        expect(sent(REGISTER)).toBe(3);
    });
});

describe("signing out", () => {
    it("tells the server and takes the phone off the push service", async () => {
        const push = await fresh();
        push.usePushRegistration(true);
        await settled();
        await push.unregisterFromPush();
        await settled();
        expect(inAnyOrder(phone.order.slice(2))).toEqual([UNREGISTER, "silenced"]);
    });

    it("stops Expo putting a signed-out phone back on the service at its next launch", async () => {
        const push = await fresh();
        push.silencePush();
        expect(phone.upkeep).toBe(false);
        await settled();
        expect(phone.order).toEqual(["silenced"]);
        phone.noUpkeep = true;
        push.silencePush();
        await settled();
        expect(phone.order).toEqual(["silenced", "silenced"]);
    });

    it("takes the phone off the push service even offline or never registered", async () => {
        const push = await fresh();
        await push.unregisterFromPush();
        await settled();
        expect(phone.order).toEqual(["silenced"]);
        push.usePushRegistration(true);
        await settled();
        phone.offline = true;
        await push.unregisterFromPush();
        await settled();
        expect(phone.order.slice(1, 3)).toEqual(["token", REGISTER]);
        expect(inAnyOrder(phone.order.slice(3))).toEqual([UNREGISTER, "silenced"]);
    });

    it("registers nothing once the session ended under it", async () => {
        const push = await fresh();
        push.usePushRegistration(true);
        push.silencePush();
        await settled();
        expect(sent(REGISTER)).toBe(0);
    });

    it("turns Expo's upkeep back on at the next sign-in", async () => {
        const push = await fresh();
        push.silencePush();
        await settled();
        expect(phone.upkeep).toBe(false);
        push.usePushRegistration(true);
        await settled();
        expect(phone.upkeep).toBe(true);
        expect(sent(REGISTER)).toBe(1);
    });

    it("registers even when Expo's upkeep can't be turned back on", async () => {
        phone.noUpkeep = true;
        const push = await fresh();
        push.usePushRegistration(true);
        await settled();
        expect(sent(REGISTER)).toBe(1);
    });

    it("registers the next sign-in after a session ended elsewhere", async () => {
        const push = await fresh();
        push.usePushRegistration(true);
        await settled();
        push.silencePush();
        phone.forget?.();
        push.usePushRegistration(true);
        await settled();
        expect(phone.order).toEqual(["token", REGISTER, "silenced", "token", REGISTER]);
    });
});

describe("tapping a push", () => {
    const tap = (data: unknown, action = "open") => ({
        actionIdentifier: action,
        notification: { request: { content: { data } } },
    });

    it("opens what it is about and is answered once", async () => {
        const push = await fresh();
        const open = vi.fn();
        phone.tapped.push(tap({ type: "booking", booking_id: "bk_1" }));
        push.usePushTaps(open);
        expect(open.mock.calls).toEqual([["booking", "bk_1"]]);
        expect(phone.cleared).toBe(1);
    });

    it("only opens the app for a push that names nothing, and ignores other actions", async () => {
        const push = await fresh();
        const open = vi.fn();
        phone.tapped.push(tap({ type: "unknown" }));
        push.usePushTaps(open);
        phone.tapped.push(tap({ type: "booking", booking_id: "bk_1" }, "dismiss"));
        push.usePushTaps(open);
        expect(open).not.toHaveBeenCalled();
        expect(phone.cleared).toBe(1);
    });

    it("switches to the business it is about, then opens it there", async () => {
        const push = await fresh();
        const open = vi.fn();
        phone.tapped.push(tap({ type: "booking", booking_id: "bk_2", business_id: "bz_2" }));
        push.usePushTaps(open);
        push.usePushTaps(open);
        expect(phone.chosen).toEqual(["bz_2"]);
        expect(phone.tasksCleared).toBe(1);
        expect(open).not.toHaveBeenCalled();
        expect(phone.cleared).toBe(0);
        phone.business = "bz_2";
        push.usePushTaps(open);
        push.usePushTaps(open);
        expect(open.mock.calls).toEqual([["booking", "bk_2"]]);
        expect(phone.cleared).toBe(1);
    });

    it("opens nothing of a business its person has left", async () => {
        vi.useFakeTimers();
        const push = await fresh();
        const open = vi.fn();
        phone.tapped.push(tap({ type: "booking", booking_id: "bk_9", business_id: "bz_9" }));
        push.usePushTaps(open);
        vi.advanceTimersByTime(20_000);
        phone.forget?.();
        // a later render keeps the first wait
        push.usePushTaps(open);
        expect(phone.cleared).toBe(0);
        vi.advanceTimersByTime(10_000);
        expect([phone.chosen, open.mock.calls, phone.cleared]).toEqual([[], [], 1]);
    });

    it("waits for a business just joined to sync, then switches to it", async () => {
        vi.useFakeTimers();
        const push = await fresh();
        const open = vi.fn();
        phone.businesses = ["bz_1"];
        phone.tapped.push(tap({ type: "booking", booking_id: "bk_2", business_id: "bz_2" }));
        push.usePushTaps(open);
        expect([phone.chosen, phone.cleared]).toEqual([[], 0]);
        phone.forget?.();
        phone.businesses = ["bz_1", "bz_2"];
        push.usePushTaps(open);
        expect(phone.chosen).toEqual(["bz_2"]);
        vi.advanceTimersByTime(60_000);
        expect(phone.cleared).toBe(0);
    });
});
