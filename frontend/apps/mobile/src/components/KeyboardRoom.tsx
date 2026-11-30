import { type ReactNode, useRef, useState } from "react";
import { KeyboardAvoidingView, StyleSheet, View } from "react-native";

/** Keeps its children above the keyboard wherever on the screen it sits, as on a tablet's split view. */
export function KeyboardRoom({ children }: { children: ReactNode }) {
    const room = useRef<View>(null);
    const [top, setTop] = useState(0);
    return (
        <View
            ref={room}
            style={styles.fill}
            onLayout={() => {
                room.current?.measureInWindow((_x, y) => {
                    setTop(y);
                });
            }}
        >
            {/* Android draws edge to edge, so its window doesn't make room for the keyboard either */}
            <KeyboardAvoidingView
                style={styles.fill}
                behavior="padding"
                keyboardVerticalOffset={top}
            >
                {children}
            </KeyboardAvoidingView>
        </View>
    );
}

const styles = StyleSheet.create({ fill: { flex: 1 } });
