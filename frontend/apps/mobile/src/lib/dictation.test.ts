import { strings } from "@clientbridge/app-core";
import { beforeEach, describe, expect, it, vi } from "vitest";

const phone = vi.hoisted(() => ({
    onDevice: true,
    os: "ios",
    version: 18,
    started: [] as Record<string, unknown>[],
    aborted: 0,
    problem: null as string | null,
    appState: [] as ((state: string) => void)[],
    unmount: undefined as (() => void) | undefined,
}));

// the hook runs once, as on mount, outside a renderer
vi.mock("react", async (importOriginal) => ({
    ...(await importOriginal<typeof import("react")>()),
    useState: (initial: unknown) => [
        initial,
        (next: unknown) => {
            if (typeof next === "string" || next === null) phone.problem = next;
        },
    ],
    useRef: (initial: unknown) => ({ current: initial }),
    useEffect: (effect: () => (() => void) | undefined) => {
        phone.unmount = effect();
    },
}));
vi.mock("react-native", () => ({
    Platform: {
        get OS() {
            return phone.os;
        },
        get Version() {
            return phone.version;
        },
    },
    AppState: {
        addEventListener: (_: string, listener: (state: string) => void) => {
            phone.appState.push(listener);
            return {
                remove: () => {
                    phone.appState = phone.appState.filter((l) => l !== listener);
                },
            };
        },
    },
}));
vi.mock("expo-speech-recognition", () => ({
    useSpeechRecognitionEvent: () => undefined,
    ExpoSpeechRecognitionModule: {
        isRecognitionAvailable: () => true,
        supportsOnDeviceRecognition: () => phone.onDevice,
        requestPermissionsAsync: () => Promise.resolve({ granted: true }),
        start: (options: Record<string, unknown>) => {
            phone.started.push(options);
        },
        stop: () => undefined,
        abort: () => {
            phone.aborted += 1;
        },
    },
}));

const settled = () => new Promise((done) => setTimeout(done, 0));

async function dictation() {
    const { useDictation } = await import("./dictation");
    return useDictation("", () => undefined);
}

describe("dictating a wrap-up", () => {
    beforeEach(() => {
        phone.onDevice = true;
        phone.os = "ios";
        phone.version = 18;
        phone.started = [];
        phone.aborted = 0;
        phone.problem = null;
        phone.appState = [];
    });

    it("transcribes only on the phone", async () => {
        (await dictation()).start();
        await settled();
        expect(phone.started).toHaveLength(1);
        expect(phone.started[0]?.requiresOnDeviceRecognition).toBe(true);
    });

    it("offers typing instead where the phone would send the audio away", async () => {
        phone.onDevice = false;
        (await dictation()).start();
        await settled();
        expect(phone.started).toHaveLength(0);
        expect(phone.problem).toBe(strings.assistant.wrapUp.notOnDevice);
    });

    it("needs Android 13 or later, where the phone's own recognizer is the one that runs", async () => {
        phone.os = "android";
        phone.version = 32;
        (await dictation()).start();
        await settled();
        expect(phone.started).toHaveLength(0);
        expect(phone.problem).toBe(strings.assistant.wrapUp.notOnDevice);
        phone.version = 33;
        phone.problem = null;
        (await dictation()).start();
        await settled();
        expect(phone.started).toHaveLength(1);
        expect(phone.problem).toBeNull();
    });

    it("turns the microphone off when the app leaves the screen or the sheet closes", async () => {
        await dictation();
        for (const listener of phone.appState) listener("background");
        expect(phone.aborted).toBe(1);
        phone.unmount?.();
        expect(phone.aborted).toBe(2);
        expect(phone.appState).toHaveLength(0);
    });
});
