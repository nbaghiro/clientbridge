import { useCallback, useEffect, useRef, useState } from "react";

import { type ApiLike, type Attempt, failedCode, failureMessage, sendAttempt } from "../api";
import { formatDate, parseTimestamp, useBusinessZone } from "../datetime";
import { formatMoney } from "../format";
import { useAsyncAction, useBusinessQuery as useQuery, useRemote } from "../hooks";
import { strings } from "../strings";
import type { Intent, NoticeTone } from "../ui";
import { useBusinessId } from "./business";

type PlanTier = "premium" | "team";
export type PlanInterval = "month" | "year";
type PlanAccess = "trial" | "active" | "past_due" | "lapsed";
type PlanLapse = "trial_ended" | "payment_failed" | "plan_ended";

interface PlanPrice {
    plan: PlanTier | null;
    interval: PlanInterval;
    amount_cents: number;
}

interface PlanState {
    access: PlanAccess;
    plan: PlanTier | null;
    plan_status: string;
    trial_ends_at: string;
    managed: boolean;
    interval: PlanInterval | null;
    seats: number;
    seat_cap: number | null;
    current_period_end: string | null;
    ends_at: string | null;
    lapse: PlanLapse | null;
    currency: string;
    prices: PlanPrice[];
}

const DAY_MS = 86_400_000;
// the shell warns the owner this many days before the trial ends
const TRIAL_WARNING_DAYS = 3;
// Checkout carries the trial only while this much of it is left (plans.py), and bills at once after
const TRIAL_CARRY_MS = 48 * 3_600_000;
const CHECKOUT_CHECKS = 30;
const CHECKOUT_CHECK_MS = 2000;
const PLAN_TIERS: readonly PlanTier[] = ["premium", "team"];

const p = strings.plans;

const STATUS: Record<PlanAccess, () => string> = {
    trial: () => p.status.trial,
    active: () => p.status.active,
    past_due: () => p.status.past_due,
    lapsed: () => p.status.lapsed,
};

/** What the business may do now; mirrors the server's plan_access. */
export function planAccess(status: string, trialEndsAt: Date, now: Date): PlanAccess {
    if (status === "trialing") return now < trialEndsAt ? "trial" : "lapsed";
    if (status === "active" || status === "past_due") return status;
    return "lapsed";
}

/** When billing starts if the owner chooses a plan now. */
export function trialDetail(trialEndsAt: Date, now: Date, zone: string): string {
    const date = formatDate(trialEndsAt, zone);
    return trialEndsAt.getTime() - now.getTime() >= TRIAL_CARRY_MS
        ? p.trialBody(date)
        : p.trialBodyBillsNow(date);
}

/** Whole days left in the trial, counting a part day as one. */
export function trialDaysLeft(trialEndsAt: Date, now: Date): number {
    return Math.max(0, Math.ceil((trialEndsAt.getTime() - now.getTime()) / DAY_MS));
}

const PLAN_SQL = "SELECT plan, plan_status, trial_ends_at FROM businesses LIMIT 1";

interface PlanRow {
    plan: string | null;
    plan_status: string | null;
    trial_ends_at: string | null;
}

/** The synced plan state, which every device reads offline; null until the row syncs. */
function usePlanAccess(): { access: PlanAccess; daysLeft: number } | null {
    const row = useQuery<PlanRow>(PLAN_SQL).data[0];
    if (row?.plan_status === null || row?.plan_status === undefined) return null;
    if (row.trial_ends_at === null) return null;
    const ends = parseTimestamp(row.trial_ends_at);
    const now = new Date();
    return { access: planAccess(row.plan_status, ends, now), daysLeft: trialDaysLeft(ends, now) };
}

interface PlanNotice {
    tone: NoticeTone;
    message: string;
    // the owner's way to the plan page; others only see the state
    action: string | null;
}

/** The shell's plan banner: paused or past due for everyone, a closing trial for the owner. */
export function planNotice(
    state: { access: PlanAccess; daysLeft: number } | null,
    role: string | null,
): PlanNotice | null {
    if (state === null) return null;
    const owner = role === "owner";
    if (state.access === "lapsed")
        return { tone: "danger", message: p.noticeLapsed, action: owner ? p.noticeChoose : null };
    if (state.access === "past_due")
        return { tone: "danger", message: p.noticePastDue, action: owner ? p.noticeFix : null };
    if (state.access === "trial" && owner && state.daysLeft <= TRIAL_WARNING_DAYS)
        return { tone: "info", message: p.noticeTrial(state.daysLeft), action: p.noticeChoose };
    return null;
}

export function usePlanNotice(role: string | null): PlanNotice | null {
    return planNotice(usePlanAccess(), role);
}

interface PlanTierView {
    plan: PlanTier;
    name: string;
    summary: string;
    price: string;
    // the struck-through cost of a year paid monthly, shown only on a discounted yearly price
    anchor: string | null;
    anchorLabel: string | null;
    saving: string | null;
    staff: string;
    current: boolean;
    // null when the business has nothing to buy, as on a complimentary plan
    action: string | null;
}

export interface PlanView {
    phase: "loading" | "error" | "ready";
    refreshing: boolean;
    refresh: () => void;
    title: string;
    status: string;
    detail: string;
    intent: Intent;
    facts: { label: string; value: string }[];
    interval: PlanInterval;
    setInterval: (interval: PlanInterval) => void;
    intervals: { key: PlanInterval; label: string }[];
    tiers: PlanTierView[];
    taxNote: string;
    // Stripe bills a subscription: plan changes and the billing portal are available
    managed: boolean;
    choose: (plan: PlanTier) => void;
    manage: () => void;
    busy: boolean;
    error: string | null;
}

function centsOf(
    state: Pick<PlanState, "prices">,
    plan: PlanTier | null,
    interval: PlanInterval,
): number | null {
    return (
        state.prices.find((r) => r.plan === plan && r.interval === interval)?.amount_cents ?? null
    );
}

function priceOf(
    state: Pick<PlanState, "prices" | "currency">,
    plan: PlanTier | null,
    interval: PlanInterval,
): string {
    const cents = centsOf(state, plan, interval);
    return cents === null ? "" : formatMoney(cents, state.currency);
}

function yearAnchor(
    state: Pick<PlanState, "prices" | "currency">,
    plan: PlanTier,
    interval: PlanInterval,
): Pick<PlanTierView, "anchor" | "anchorLabel" | "saving"> {
    const month = centsOf(state, plan, "month");
    const year = centsOf(state, plan, "year");
    if (interval !== "year" || month === null || year === null || month * 12 <= year) {
        return { anchor: null, anchorLabel: null, saving: null };
    }
    const anchor = formatMoney(month * 12, state.currency);
    return { anchor, anchorLabel: p.anchorLabel(anchor), saving: p.yearSaving };
}

function tierName(plan: PlanTier): string {
    return plan === "premium" ? p.premium : p.team;
}

function switchLabel(
    state: Pick<PlanState, "plan" | "interval">,
    plan: PlanTier,
    interval: PlanInterval,
): string {
    if (state.plan !== plan || state.interval === interval) return p.switchTo(tierName(plan));
    return interval === "year" ? p.switchYearly : p.switchMonthly;
}

/** A live plan the owner canceled, which runs to its end and takes no change until that is undone. */
function isEnding(state: Pick<PlanState, "managed" | "ends_at">): boolean {
    return state.managed && state.ends_at !== null;
}

/** Both tiers at the chosen interval; a complimentary or ending plan has nothing to switch to. */
export function planTiers(
    state: Pick<
        PlanState,
        "access" | "plan" | "managed" | "interval" | "prices" | "currency" | "ends_at"
    >,
    interval: PlanInterval,
): PlanTierView[] {
    const complimentary =
        !state.managed && (state.access === "active" || state.access === "past_due");
    return PLAN_TIERS.map((plan) => ({
        plan,
        name: tierName(plan),
        summary: plan === "premium" ? p.premiumSummary : p.teamSummary,
        price:
            interval === "month"
                ? p.perMonth(priceOf(state, plan, "month"))
                : p.perYear(priceOf(state, plan, "year")),
        ...yearAnchor(state, plan, interval),
        staff: plan === "premium" ? p.premiumStaff(priceOf(state, null, "month")) : p.teamStaff,
        current:
            state.plan === plan &&
            (complimentary || (state.managed && state.interval === interval)),
        action:
            complimentary || isEnding(state)
                ? null
                : state.managed
                  ? switchLabel(state, plan, interval)
                  : p.choose(tierName(plan)),
    }));
}

function statusLabel(state: PlanState): string {
    return state.access === "active" && isEnding(state) ? p.status.ending : STATUS[state.access]();
}

const LAPSED: Record<PlanLapse, () => string> = {
    trial_ended: () => p.lapsedTrial,
    payment_failed: () => p.lapsedPayment,
    plan_ended: () => p.lapsedPlan,
};

/** The date that matters now: when the plan renews or ends, or when the one that lapsed ended. */
function planDate(state: PlanState, zone: string): { label: string; value: string } | null {
    const row = (label: string, at: string | null) =>
        at === null ? null : { label, value: formatDate(parseTimestamp(at), zone) };
    if (state.access === "lapsed")
        return state.lapse === "trial_ended"
            ? row(p.trialEndedLabel, state.trial_ends_at)
            : row(p.planEndedLabel, state.ends_at);
    if (!state.managed) return null;
    return state.ends_at === null
        ? row(p.renewsLabel, state.current_period_end)
        : row(p.endsLabel, state.ends_at);
}

/** The plan's state in words, with the facts beside it. */
export function headline(
    state: PlanState,
    zone: string,
    now: Date,
): Omit<
    PlanView,
    | "phase"
    | "status"
    | "refreshing"
    | "refresh"
    | "interval"
    | "setInterval"
    | "intervals"
    | "tiers"
    | "taxNote"
    | "managed"
    | "choose"
    | "manage"
    | "busy"
    | "error"
> {
    const ends = parseTimestamp(state.trial_ends_at);
    const name = state.plan === null ? "" : tierName(state.plan);
    const facts = [{ label: p.seatsLabel, value: p.seats(state.seats) }];
    const date = planDate(state, zone);
    if (date !== null) facts.push(date);
    switch (state.access) {
        case "trial":
            return {
                title: p.trialTitle(trialDaysLeft(ends, now)),
                detail: trialDetail(ends, now, zone),
                intent: "accent",
                facts,
            };
        case "lapsed":
            return {
                title: LAPSED[state.lapse ?? "plan_ended"](),
                detail: p.lapsedBody,
                intent: "danger",
                facts,
            };
        case "past_due":
            return {
                title: p.pastDueTitle,
                detail: isEnding(state) && date !== null ? p.endingBody(date.value) : p.pastDueBody,
                intent: "warning",
                facts,
            };
        case "active":
            if (isEnding(state) && date !== null)
                return {
                    title: p.activeTitle(name),
                    detail: p.endingBody(date.value),
                    intent: "warning",
                    facts,
                };
            return {
                title: p.activeTitle(name),
                detail: state.managed ? p.activeBody : p.complimentary,
                intent: "success",
                facts,
            };
    }
}

/** The owner's plan page: the live plan from Stripe, both tiers and the Checkout and portal links. */
export function usePlan(
    api: ApiLike,
    open: (url: string) => Promise<void> = () => Promise.resolve(),
    returnedFromCheckout = false,
): PlanView {
    const zone = useBusinessZone();
    const businessId = useBusinessId();
    const remote = useRemote(() => api.get<PlanState>("/v1/plan"), businessId ?? "");
    const action = useAsyncAction();
    const [picked, setInterval] = useState<PlanInterval | null>(null);
    const attempt = useRef<Attempt | null>(null);
    const state = remote.data;
    const reload = remote.refresh;
    // Stable, because the Plans screen refreshes from a focus effect keyed on it.
    const refresh = useCallback((): void => {
        reload().catch(() => undefined);
    }, [reload]);
    // Checkout returns before Stripe's event marks the plan paid, so look again until it has
    const [checks, setChecks] = useState(returnedFromCheckout ? CHECKOUT_CHECKS : 0);
    const settled = state?.managed === true;
    useEffect(() => {
        if (checks === 0 || settled || remote.isLoading) return;
        const timer = setTimeout(() => {
            setChecks((left) => left - 1);
            refresh();
        }, CHECKOUT_CHECK_MS);
        return () => {
            clearTimeout(timer);
        };
    }, [checks, settled, remote.isLoading, refresh]);
    const interval = picked ?? state?.interval ?? "month";
    const managed = state?.managed ?? false;
    const choose = (plan: PlanTier): void => {
        const body = { plan, interval };
        const path = managed ? "/v1/plan/change" : "/v1/plan/checkout";
        const send = (key: string): Promise<{ url?: string }> =>
            api.post<{ url?: string }>(path, body, { idempotencyKey: key });
        if (managed) {
            action.run(() => sendAttempt(attempt, { path, body }, send), {
                onSuccess: refresh,
                errorMessage: (e) => {
                    // canceled since the page was read, so it still offered the switch
                    if (failedCode(e) === "plan_ending") refresh();
                    return failureMessage(e, p.changeError);
                },
            });
            return;
        }
        action.run(
            async () => {
                const { url } = await sendAttempt(attempt, { path, body }, send);
                if (url !== undefined) await open(url);
            },
            { errorMessage: (e) => failureMessage(e, p.checkoutError) },
        );
    };
    const manage = (): void => {
        action.run(
            async () => {
                await open((await api.post<{ url: string }>("/v1/plan/portal", {})).url);
            },
            { errorMessage: (e) => failureMessage(e, p.portalError) },
        );
    };
    const phase = state !== null ? "ready" : remote.error !== null ? "error" : "loading";
    const view =
        state === null
            ? { title: "", status: "", detail: "", intent: "neutral" as Intent, facts: [] }
            : { ...headline(state, zone, new Date()), status: statusLabel(state) };
    return {
        phase,
        refreshing: remote.isLoading,
        refresh,
        ...view,
        interval,
        setInterval,
        intervals: [
            { key: "month", label: p.monthly },
            { key: "year", label: p.yearly },
        ],
        tiers: state === null ? [] : planTiers(state, interval),
        taxNote: p.taxNote,
        managed,
        choose,
        manage,
        busy: action.busy,
        error: action.error,
    };
}

/** What one more team member costs the owner on Premium; empty on other plans or for admins. */
export function useSeatCost(api: ApiLike, role: string | null): string {
    const businessId = useBusinessId();
    const owner = role === "owner";
    const remote = useRemote(
        () => (owner ? api.get<PlanState>("/v1/plan") : Promise.resolve(null)),
        `${businessId ?? ""}:${String(owner)}`,
    );
    const state = remote.data;
    if (state?.plan !== "premium" || !state.managed) return "";
    return p.seatCost(priceOf(state, null, "month"));
}
