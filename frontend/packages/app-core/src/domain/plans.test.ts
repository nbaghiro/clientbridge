import { describe, expect, it } from "vitest";

import { formatDate } from "../datetime";
import { formatMoney } from "../format";
import { strings } from "../strings";
import { headline, planAccess, planNotice, planTiers, trialDaysLeft, trialDetail } from "./plans";

const p = strings.plans;
const NOW = new Date("2026-10-12T12:00:00Z");
const HOUR = 3_600_000;

describe("planAccess", () => {
    it("ends the trial at its last instant", () => {
        expect(planAccess("trialing", new Date(NOW.getTime() + 1), NOW)).toBe("trial");
        expect(planAccess("trialing", NOW, NOW)).toBe("lapsed");
    });

    it("keeps full access while active or past due", () => {
        expect(planAccess("active", NOW, NOW)).toBe("active");
        expect(planAccess("past_due", NOW, NOW)).toBe("past_due");
        expect(planAccess("lapsed", new Date(NOW.getTime() + HOUR), NOW)).toBe("lapsed");
    });
});

describe("trialDaysLeft", () => {
    it("counts a part day as a whole one and never goes below zero", () => {
        expect(trialDaysLeft(new Date(NOW.getTime() + 49 * HOUR), NOW)).toBe(3);
        expect(trialDaysLeft(new Date(NOW.getTime() + HOUR), NOW)).toBe(1);
        expect(trialDaysLeft(new Date(NOW.getTime() - HOUR), NOW)).toBe(0);
    });
});

describe("planNotice", () => {
    it("shows a paused business to everyone and the way out only to the owner", () => {
        expect(planNotice({ access: "lapsed", daysLeft: 0 }, "staff")).toEqual({
            tone: "danger",
            message: p.noticeLapsed,
            action: null,
        });
        expect(planNotice({ access: "lapsed", daysLeft: 0 }, "owner")?.action).toBe(p.noticeChoose);
        expect(planNotice({ access: "past_due", daysLeft: 0 }, "owner")?.action).toBe(p.noticeFix);
    });

    it("warns only the owner in the last three days of the trial", () => {
        expect(planNotice({ access: "trial", daysLeft: 3 }, "owner")?.message).toBe(
            p.noticeTrial(3),
        );
        expect(planNotice({ access: "trial", daysLeft: 4 }, "owner")).toBeNull();
        expect(planNotice({ access: "trial", daysLeft: 1 }, "admin")).toBeNull();
        expect(planNotice({ access: "active", daysLeft: 0 }, "owner")).toBeNull();
        expect(planNotice(null, "owner")).toBeNull();
    });
});

describe("trialDetail", () => {
    const zone = "America/Vancouver";

    it("defers billing to the trial's end only while Checkout can still carry it", () => {
        const carried = new Date(NOW.getTime() + 48 * HOUR);
        expect(trialDetail(carried, NOW, zone)).toBe(p.trialBody(formatDate(carried, zone)));
        const close = new Date(NOW.getTime() + 48 * HOUR - 1);
        expect(trialDetail(close, NOW, zone)).toBe(p.trialBodyBillsNow(formatDate(close, zone)));
    });
});

describe("headline", () => {
    const zone = "America/Vancouver";
    const state = {
        access: "active" as const,
        plan: "premium" as const,
        plan_status: "active",
        trial_ends_at: "2026-10-01T17:00:00Z",
        managed: true,
        interval: "month" as const,
        seats: 0,
        seat_cap: null,
        current_period_end: "2026-11-12T18:00:00Z",
        ends_at: null,
        lapse: null,
        currency: "CAD",
        prices: [],
    };
    const day = (at: string) => formatDate(new Date(at), zone);
    const dates = (view: ReturnType<typeof headline>) => view.facts.slice(1);

    it("names the renewal, or the end of a plan canceled in the portal", () => {
        expect(dates(headline(state, zone, NOW))).toEqual([
            { label: p.renewsLabel, value: day(state.current_period_end) },
        ]);
        const ending = { ...state, ends_at: "2026-11-01T18:00:00Z" };
        expect(dates(headline(ending, zone, NOW))).toEqual([
            { label: p.endsLabel, value: day(ending.ends_at) },
        ]);
        expect(dates(headline({ ...state, managed: false }, zone, NOW))).toEqual([]);
    });

    it("says a canceled plan ends and how to keep it", () => {
        const ending = headline({ ...state, ends_at: "2026-11-01T18:00:00Z" }, zone, NOW);
        expect(ending.detail).toBe(p.endingBody(day("2026-11-01T18:00:00Z")));
        expect(ending.intent).toBe("warning");
        expect(headline(state, zone, NOW).detail).toBe(p.activeBody);
        const behind = { ...state, access: "past_due" as const, ends_at: "2026-11-01T18:00:00Z" };
        const unpaid = headline(behind, zone, NOW);
        expect([unpaid.title, unpaid.detail]).toEqual([
            p.pastDueTitle,
            p.endingBody(day("2026-11-01T18:00:00Z")),
        ]);
        expect(planTiers(behind, "month").map((t) => t.action)).toEqual([null, null]);
        expect(headline({ ...behind, ends_at: null }, zone, NOW).detail).toBe(p.pastDueBody);
    });

    it("says why a paused business is paused and since when, never a renewal", () => {
        const paused = { ...state, access: "lapsed" as const, plan: null, managed: false };
        const trial = headline({ ...paused, lapse: "trial_ended" }, zone, NOW);
        expect([trial.title, trial.detail]).toEqual([p.lapsedTrial, p.lapsedBody]);
        expect(dates(trial)).toEqual([
            { label: p.trialEndedLabel, value: day(state.trial_ends_at) },
        ]);
        const ends_at = "2026-10-05T18:00:00Z";
        const unpaid = headline({ ...paused, lapse: "payment_failed", ends_at }, zone, NOW);
        expect(unpaid.title).toBe(p.lapsedPayment);
        expect(dates(unpaid)).toEqual([{ label: p.planEndedLabel, value: day(ends_at) }]);
        const ended = headline({ ...paused, lapse: "plan_ended" }, zone, NOW);
        expect(ended.title).toBe(p.lapsedPlan);
        expect(dates(ended)).toEqual([]);
    });
});

describe("planTiers", () => {
    const state = {
        access: "active" as const,
        plan: "team" as const,
        managed: false,
        interval: null,
        ends_at: null,
        currency: "CAD",
        prices: [
            { plan: "premium" as const, interval: "month" as const, amount_cents: 4999 },
            { plan: "team" as const, interval: "month" as const, amount_cents: 9999 },
            { plan: null, interval: "month" as const, amount_cents: 1000 },
        ],
    };

    it("offers nothing to choose on a complimentary plan and marks it current", () => {
        const tiers = planTiers(state, "month");
        expect(tiers.map((t) => [t.plan, t.current, t.action])).toEqual([
            ["premium", false, null],
            ["team", true, null],
        ]);
    });

    it("offers Checkout during a trial and a switch on a paid plan", () => {
        const trial = planTiers({ ...state, access: "trial", plan: null }, "month");
        expect(trial.map((t) => t.action)).toEqual([p.choose(p.premium), p.choose(p.team)]);
        const paid = planTiers({ ...state, managed: true, interval: "month" }, "month");
        expect(paid.map((t) => [t.current, t.action])).toEqual([
            [false, p.switchTo(p.premium)],
            [true, p.switchTo(p.team)],
        ]);
    });

    const yearly = {
        ...state,
        prices: [
            ...state.prices,
            { plan: "premium" as const, interval: "year" as const, amount_cents: 49990 },
            { plan: "team" as const, interval: "year" as const, amount_cents: 119988 },
        ],
    };

    it("offers the other billing period of the current tier by its name", () => {
        const paid = { ...yearly, plan: "premium" as const, managed: true };
        const toYear = planTiers({ ...paid, interval: "month" }, "year").map((t) => t.action);
        expect(toYear).toEqual([p.switchYearly, p.switchTo(p.team)]);
        const toMonth = planTiers({ ...paid, interval: "year" }, "month").map((t) => t.action);
        expect(toMonth).toEqual([p.switchMonthly, p.switchTo(p.team)]);
    });

    it("offers no switch on a plan that is ending, and marks the one it has", () => {
        const ending = {
            ...yearly,
            plan: "premium" as const,
            managed: true,
            interval: "year" as const,
            ends_at: "2026-11-01T18:00:00Z",
        };
        expect(planTiers(ending, "year").map((t) => [t.current, t.action])).toEqual([
            [true, null],
            [false, null],
        ]);
        expect(planTiers(ending, "month").map((t) => t.action)).toEqual([null, null]);
        const lapsed = { ...ending, access: "lapsed" as const, managed: false };
        expect(planTiers(lapsed, "year").map((t) => t.action)).toEqual([
            p.choose(p.premium),
            p.choose(p.team),
        ]);
    });

    it("strikes through a year paid monthly beside a discounted yearly price", () => {
        const [premium] = planTiers(yearly, "year");
        const anchor = formatMoney(59988, "CAD");
        expect(premium).toMatchObject({
            price: p.perYear(formatMoney(49990, "CAD")),
            anchor,
            anchorLabel: p.anchorLabel(anchor),
            saving: p.yearSaving,
        });
    });

    it("shows no anchor monthly or when the yearly price saves nothing", () => {
        const monthly = planTiers(yearly, "month").map((t) => [t.anchor, t.anchorLabel, t.saving]);
        expect(monthly).toEqual([
            [null, null, null],
            [null, null, null],
        ]);
        const team = planTiers(yearly, "year")[1];
        expect([team?.anchor, team?.saving]).toEqual([null, null]);
    });
});
