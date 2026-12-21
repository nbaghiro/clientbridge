import { type ChangeCardProps, type ChangeStep, strings } from "@clientbridge/app-core";
import { INTENT_COLORS } from "@clientbridge/tokens";
import { theme } from "@clientbridge/tokens/native";
import { useEffect, useRef } from "react";
import { AccessibilityInfo, StyleSheet, Text, View } from "react-native";

import { Icon } from "./Icon";
import { IconBadge } from "./IconBadge";
import type { NativeProps } from "./props";

const c = theme.colors;

function StepRow({ step }: { step: ChangeStep }) {
    const mark =
        step.state === "done"
            ? { name: "check" as const, color: c.okFg, label: strings.ui.stepDone }
            : step.state === "failed"
              ? { name: "alert" as const, color: c.danFg, label: strings.ui.stepFailed }
              : step.state === "running"
                ? { name: "clock" as const, color: c.muted, label: strings.ui.stepRunning }
                : { name: step.icon, color: c.inkSoft, label: undefined };
    const shown = useRef(step.state);
    useEffect(() => {
        if (shown.current === step.state) return;
        shown.current = step.state;
        if (mark.label !== undefined)
            AccessibilityInfo.announceForAccessibility(
                strings.ui.stepState(step.title, mark.label),
            );
    }, [step.state, step.title, mark.label]);
    return (
        <View style={styles.step}>
            <View style={styles.stepIcon}>
                <Icon name={mark.name} size={18} color={mark.color} label={mark.label} />
            </View>
            <View style={styles.stepMain}>
                <Text style={styles.stepTitle}>{step.title}</Text>
                {step.text !== null ? <Text style={styles.quote}>{step.text}</Text> : null}
                {step.error !== null ? (
                    <Text style={styles.error} accessibilityRole="alert">
                        {step.error}
                    </Text>
                ) : null}
            </View>
        </View>
    );
}

export function ChangeCard({
    title,
    label,
    detail,
    status,
    intent,
    steps,
    children,
    actions,
    footer,
    style,
}: NativeProps<ChangeCardProps>) {
    const tone = INTENT_COLORS[intent];
    return (
        <View style={[styles.card, style]}>
            <View style={styles.head}>
                <IconBadge icon="sparkle" intent={intent} size="sm" />
                <View style={styles.headText}>
                    <Text style={styles.title}>{title}</Text>
                    <Text style={styles.label}>{label}</Text>
                </View>
            </View>
            {detail !== undefined ? <Text style={styles.detail}>{detail}</Text> : null}
            {status !== undefined ? (
                <View style={[styles.status, { backgroundColor: c[tone.soft] }]}>
                    <Text style={[styles.statusText, { color: c[tone.ink] }]}>{status}</Text>
                </View>
            ) : null}
            <View style={styles.steps}>
                {steps.map((step) => (
                    <StepRow key={step.key} step={step} />
                ))}
            </View>
            {children}
            {actions !== undefined ? <View style={styles.actions}>{actions}</View> : null}
            {footer !== undefined ? (
                <View style={styles.footer}>
                    {typeof footer === "string" ? (
                        <Text style={styles.footerText}>{footer}</Text>
                    ) : (
                        footer
                    )}
                </View>
            ) : null}
        </View>
    );
}

const styles = StyleSheet.create({
    card: {
        backgroundColor: c.surface,
        borderColor: c.border,
        borderWidth: theme.borderWidth,
        borderRadius: theme.radius,
        padding: 16,
        gap: 12,
    },
    head: { flexDirection: "row", alignItems: "center", gap: 10 },
    headText: { flex: 1 },
    title: { color: c.ink, fontFamily: theme.fonts.ui, fontSize: 16, fontWeight: "700" },
    label: { color: c.muted, fontFamily: theme.fonts.ui, fontSize: 12, marginTop: 2 },
    detail: { color: c.inkSoft, fontFamily: theme.fonts.ui, fontSize: 14, lineHeight: 20 },
    status: { borderRadius: theme.radius, paddingHorizontal: 12, paddingVertical: 10 },
    statusText: { fontFamily: theme.fonts.ui, fontSize: 13, lineHeight: 18 },
    steps: { gap: 10 },
    step: { flexDirection: "row", gap: 10 },
    stepIcon: { width: 22, alignItems: "center", paddingTop: 1 },
    stepMain: { flex: 1, gap: 6 },
    stepTitle: { color: c.ink, fontFamily: theme.fonts.ui, fontSize: 14, fontWeight: "600" },
    quote: {
        color: c.ink,
        fontFamily: theme.fonts.ui,
        fontSize: 14,
        lineHeight: 20,
        backgroundColor: c.bg,
        borderRadius: theme.radius,
        paddingHorizontal: 12,
        paddingVertical: 10,
    },
    error: { color: c.danFg, fontFamily: theme.fonts.ui, fontSize: 13, lineHeight: 18 },
    actions: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
    footer: { borderTopColor: c.border, borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 10 },
    footerText: { color: c.muted, fontFamily: theme.fonts.ui, fontSize: 12 },
});
