import { type ChangeCardProps, type ChangeStep, strings } from "@clientbridge/app-core/public";
import { INTENT_COLORS, cssVar } from "@clientbridge/tokens";

import { Icon } from "./Icon";
import { IconBadge } from "./IconBadge";
import { type WebProps, cx } from "./props";

const STATE_ICON = { pending: null, running: "clock", done: "check", failed: "x" } as const;
const STATE_TONE = {
    pending: "",
    running: "text-muted",
    done: "text-success",
    failed: "text-danger",
};
const stateLabel = (state: ChangeStep["state"]): string | null =>
    state === "done"
        ? strings.ui.stepDone
        : state === "failed"
          ? strings.ui.stepFailed
          : state === "running"
            ? strings.ui.stepRunning
            : null;

function Step({ step }: { step: ChangeStep }) {
    const mark = STATE_ICON[step.state];
    const label = stateLabel(step.state);
    return (
        <li className="flex items-start gap-3 py-2.5">
            <IconBadge
                icon={step.icon}
                intent={
                    step.state === "failed"
                        ? "danger"
                        : step.state === "done"
                          ? "success"
                          : "neutral"
                }
                size="sm"
            />
            <div className="min-w-0 flex-1">
                <p className="flex items-center gap-1.5 text-sm font-medium text-ink">
                    {/* once a step has a state, the status names it, as mobile announces it */}
                    <span className="min-w-0 flex-1" aria-hidden={label !== null}>
                        {step.title}
                    </span>
                    <span role="status" className={STATE_TONE[step.state]}>
                        {mark === null ? null : <Icon name={mark} size={15} />}
                        {label === null ? null : (
                            <span className="sr-only">
                                {strings.ui.stepState(step.title, label)}
                            </span>
                        )}
                    </span>
                </p>
                {step.text !== null ? (
                    <p className="mt-1.5 whitespace-pre-wrap rounded-md border border-line-soft bg-bg px-3 py-2 text-sm leading-relaxed text-ink [overflow-wrap:anywhere]">
                        {step.text}
                    </p>
                ) : null}
                {step.error !== null ? (
                    <p role="alert" className="mt-1 text-xs text-danger">
                        {step.error}
                    </p>
                ) : null}
            </div>
        </li>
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
    className,
}: WebProps<ChangeCardProps>) {
    const tone = INTENT_COLORS[intent];
    return (
        <section
            aria-label={title}
            className={cx("overflow-hidden rounded-lg border border-line bg-surface", className)}
        >
            <div className="h-1" style={{ backgroundColor: cssVar(tone.line) }} />
            <div className="space-y-3 px-4 py-3.5">
                <div>
                    <p className="flex items-center gap-1.5 text-xs font-medium text-muted">
                        <Icon name="sparkle" size={13} />
                        {label}
                    </p>
                    <h3 className="mt-1 font-display text-base font-bold text-ink">{title}</h3>
                    {detail !== undefined ? (
                        <p className="mt-1 text-sm text-ink-soft">{detail}</p>
                    ) : null}
                </div>
                {status !== undefined ? (
                    <p
                        role="status"
                        className="rounded-md px-3 py-2 text-sm"
                        style={{ backgroundColor: cssVar(tone.soft), color: cssVar(tone.ink) }}
                    >
                        {status}
                    </p>
                ) : null}
                {steps.length > 0 ? (
                    <ol className="divide-y divide-line-soft">
                        {steps.map((step) => (
                            <Step key={step.key} step={step} />
                        ))}
                    </ol>
                ) : null}
                {children}
                {actions !== undefined ? (
                    <div className="flex flex-wrap items-center gap-2">{actions}</div>
                ) : null}
            </div>
            {footer !== undefined ? (
                <div className="border-t border-line-soft bg-bg/50 px-4 py-2.5 text-xs text-muted">
                    {footer}
                </div>
            ) : null}
        </section>
    );
}
