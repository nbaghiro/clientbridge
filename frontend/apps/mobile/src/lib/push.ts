import {
    type DevicePlatform,
    PUSH_CHANNEL,
    type ShellTarget,
    clearTasks,
    pushLink,
    registerDevice,
    strings,
    unregisterDevice,
    useBusinessReach,
} from "@clientbridge/app-core";
import * as Notifications from "expo-notifications";
import { useEffect } from "react";
import { AppState, Platform } from "react-native";

import { api } from "./api";
import { easProjectId } from "./config";

Notifications.setNotificationHandler({
    handleNotification: () =>
        Promise.resolve({
            shouldShowBanner: true,
            shouldShowList: true,
            shouldPlaySound: true,
            shouldSetBadge: false,
        }),
});

function devicePlatform(): DevicePlatform {
    if (Platform.OS === "ios") return "ios";
    if (Platform.OS === "android") return "android";
    return "web";
}

let token: string | null = null;
// whether the server has this phone for its person, so a failed registration is tried again
let registered = false;
// a registration still going when the business changes or the session ends no longer counts
let turn = 0;
let silenced: Promise<unknown> = Promise.resolve();

async function registerForPush(prompt: boolean): Promise<void> {
    const mine = turn;
    try {
        await silenced;
        // without a channel of its own, Android shows the alert quietly and never as a banner
        if (Platform.OS === "android")
            await Notifications.setNotificationChannelAsync(PUSH_CHANNEL, {
                name: strings.notifications.channel,
                importance: Notifications.AndroidImportance.HIGH,
            });
        const { granted } = prompt
            ? await Notifications.requestPermissionsAsync()
            : await Notifications.getPermissionsAsync();
        if (!granted) return;
        // a sign-out turned Expo's own upkeep off, and it stays off across launches until this
        await Notifications.setAutoServerRegistrationEnabledAsync(true).catch(() => undefined);
        const { data } = await Notifications.getExpoPushTokenAsync(
            easProjectId ? { projectId: easProjectId } : undefined,
        );
        if (mine !== turn) return;
        token = data;
        await registerDevice(api, data, devicePlatform());
        if (mine === turn) registered = true;
    } catch {
        // Best-effort: denied permission, Expo Go or a network error must never block app start.
    }
}

/** Keeps this phone registered to its person, again after a first try offline or unallowed. */
export function usePushRegistration(ready: boolean): void {
    useEffect(() => {
        // Not before a business exists, when nothing yet explains why it would notify anyone.
        if (!ready) return;
        turn += 1;
        registered = false;
        registerForPush(true).catch(() => undefined);
        const listener = AppState.addEventListener("change", (state) => {
            if (state === "active" && !registered) registerForPush(false).catch(() => undefined);
        });
        return () => {
            listener.remove();
        };
    }, [ready]);
}

/** Puts this phone back after a new password, which made the server forget all of its person's. */
export function registerAgain(): void {
    registered = false;
    registerForPush(false).catch(() => undefined);
}

/** Stops this phone receiving pushes, even when the server can't be told that it signed out. */
export function silencePush(): void {
    turn += 1;
    token = null;
    registered = false;
    // left on, Expo's own upkeep would put a signed-out phone back on the service at its next launch
    silenced = Notifications.setAutoServerRegistrationEnabledAsync(false)
        .catch(() => undefined)
        .then(() => Notifications.unregisterForNotificationsAsync())
        .catch(() => undefined);
}

/** Stops pushes to this device on sign-out; best-effort, so signing out never waits on it. */
export async function unregisterFromPush(): Promise<void> {
    const known = token;
    silencePush();
    if (known === null) return;
    try {
        await unregisterDevice(api, known);
    } catch {
        // The push service reports the phone gone, and the server then forgets it.
    }
}

// a team just joined may still be syncing when its first push is tapped
const TAP_WAIT_MS = 30_000;
let held: { tap: unknown; until: number } | null = null;
// the tap last answered, and whether that was by switching to its business or opening it
let answered: { tap: unknown; reach: string } | null = null;

/** Opens what a tapped push is about, in its own business, including the tap that launched the app. */
export function usePushTaps(open: (target: ShellTarget, refId: string | null) => void): void {
    const response = Notifications.useLastNotificationResponse();
    const business = useBusinessReach();
    useEffect(() => {
        if (response?.actionIdentifier !== Notifications.DEFAULT_ACTION_IDENTIFIER)
            return undefined;
        const link = pushLink(response.notification.request.content.data);
        const reach = business.of(link?.businessId ?? null);
        if (reach === "none") {
            if (held?.tap !== response) held = { tap: response, until: Date.now() + TAP_WAIT_MS };
            const timer = setTimeout(
                () => {
                    Notifications.clearLastNotificationResponse();
                },
                Math.max(0, held.until - Date.now()),
            );
            return () => {
                clearTimeout(timer);
            };
        }
        if (answered?.tap === response && answered.reach === reach) return undefined;
        answered = { tap: response, reach };
        if (reach === "other" && link?.businessId) {
            // the shell starts again in that business and finds this tap still waiting
            clearTasks();
            business.choose(link.businessId);
            return undefined;
        }
        Notifications.clearLastNotificationResponse();
        if (link !== null) open(link.target, link.refId);
        return undefined;
    }, [response, open, business]);
}
