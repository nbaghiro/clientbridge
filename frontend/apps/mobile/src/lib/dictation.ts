import { strings } from "@clientbridge/app-core";
import { ExpoSpeechRecognitionModule, useSpeechRecognitionEvent } from "expo-speech-recognition";
import { useEffect, useRef, useState } from "react";
import { AppState, Platform } from "react-native";

const a = strings.assistant;

// before Android 13 the recognizer can fall back to a network service, whatever the phone reports
const onDevice = (): boolean =>
    ExpoSpeechRecognitionModule.supportsOnDeviceRecognition() &&
    (Platform.OS !== "android" || Platform.Version >= 33);

const join = (...parts: string[]): string =>
    parts
        .map((part) => part.trim())
        .filter((part) => part !== "")
        .join(" ");

/** Dictation into the transcript: what the phone hears is added after what's already there. */
export function useDictation(transcript: string, setTranscript: (text: string) => void) {
    const [listening, setListening] = useState(false);
    const [problem, setProblem] = useState<string | null>(null);
    const before = useRef("");
    const heard = useRef("");
    useSpeechRecognitionEvent("start", () => {
        setListening(true);
    });
    useSpeechRecognitionEvent("end", () => {
        setListening(false);
    });
    useSpeechRecognitionEvent("result", (event) => {
        const said = event.results[0]?.transcript ?? "";
        if (event.isFinal) {
            heard.current = join(heard.current, said);
            setTranscript(join(before.current, heard.current));
        } else {
            setTranscript(join(before.current, heard.current, said));
        }
    });
    useSpeechRecognitionEvent("error", (event) => {
        setListening(false);
        if (event.error === "not-allowed") setProblem(a.wrapUp.micDenied);
        else if (event.error !== "no-speech" && event.error !== "aborted")
            setProblem(a.wrapUp.unavailable);
    });
    // the native session outlives the sheet, so closing it or leaving the app turns the mic off
    useEffect(() => {
        const away = AppState.addEventListener("change", (state) => {
            if (state !== "active") ExpoSpeechRecognitionModule.abort();
        });
        return () => {
            away.remove();
            ExpoSpeechRecognitionModule.abort();
        };
    }, []);
    return {
        listening,
        problem,
        start: () => {
            setProblem(null);
            if (!ExpoSpeechRecognitionModule.isRecognitionAvailable()) {
                setProblem(a.wrapUp.unavailable);
                return;
            }
            if (!onDevice()) {
                setProblem(a.wrapUp.notOnDevice);
                return;
            }
            ExpoSpeechRecognitionModule.requestPermissionsAsync()
                .then((permission) => {
                    if (!permission.granted) {
                        setProblem(a.wrapUp.micDenied);
                        return;
                    }
                    before.current = transcript;
                    heard.current = "";
                    ExpoSpeechRecognitionModule.start({
                        requiresOnDeviceRecognition: true,
                        interimResults: true,
                        continuous: true,
                        addsPunctuation: true,
                    });
                })
                .catch(() => {
                    setProblem(a.wrapUp.unavailable);
                });
        },
        stop: () => {
            ExpoSpeechRecognitionModule.stop();
        },
    };
}
