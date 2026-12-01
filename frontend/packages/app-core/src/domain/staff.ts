import { BRAND_PALETTE } from "@clientbridge/tokens";
import { isManager } from "./auth";
import { personMedia, usePeoplePhotos } from "./files";
import { afterReview } from "./previews";
import { useBusinessQuery as useQuery } from "../hooks";

import { useEffect, useRef, useState } from "react";

import { formatShortDay, formatTime, parseTimestamp, useBusinessZone, utcSql } from "../datetime";
import {
    formatList,
    formatMoney,
    formatNumber,
    formatParts,
    parseNumber,
    BUSINESS_CURRENCY,
} from "../format";

import { type Load, useAsyncAction, useRemote } from "../hooks";
import type { Fact, Intent, OccurrenceRow, SelectOption } from "../ui";
import type { Viewer } from "./auth";
import { holdJoinedBusiness, useReplicaLoad } from "./sync";
import { strings } from "../strings";
import {
    type ApiLike,
    type Attempt,
    failedCode,
    failedDetail,
    failedStatus,
    failureMessage,
    sendAttempt,
} from "../api";

export const BRAND_COLOURS = Object.values(BRAND_PALETTE);

export type MemberRole = "owner" | "admin" | "staff" | "contractor";

export const INVITE_ROLES: MemberRole[] = ["admin", "staff", "contractor"];
const ROLE_ORDER: MemberRole[] = ["owner", "admin", "staff", "contractor"];

export function memberRoleIntent(role: string): Intent {
    return role === "owner" ? "accent" : role === "admin" ? "success" : "neutral";
}

interface TeamApiMember {
    id: string;
    email: string | null;
    last_active_at: string | null;
    invited_by_name: string | null;
}

export interface TeamMember {
    id: string;
    userId: string | null;
    name: string;
    title: string | null;
    color: string | null;
    role: MemberRole;
    email: string | null;
    isYou: boolean;
    activeLabel: string;
    activeNow: boolean;
}

export interface TeamInvite {
    id: string;
    email: string;
    role: MemberRole;
    expired: boolean;
    daysLeft: number;
    sentLine: string;
}

export interface TeamView {
    load: Load;
    alone: boolean;
    members: TeamMember[];
    invites: TeamInvite[];
    canManage: boolean;
    viewerRole: MemberRole | null;
    ownerName: string | null;
    busyId: string | null;
    resentIds: string[];
    error: string | null;
    resend: (id: string) => void;
    revoke: (id: string) => void;
    changeRole: (id: string, role: MemberRole) => void;
    refresh: () => void;
}

/** A member's name from their synced account, or the address an open invite went to. */
export function staffNameSql(alias: string): string {
    return `COALESCE((SELECT users.name FROM users WHERE users.id = ${alias}.user_id), CASE ${alias}.status WHEN 'invited' THEN ${alias}.invite_email END)`;
}

export const TEAM_SQL = `
SELECT id, user_id, ${staffNameSql("staff")} AS name, title, role, color, status, invite_email,
       invited_at, created_at
FROM staff WHERE status IN ('active', 'invited') ORDER BY created_at`;

interface TeamRow {
    id: string;
    user_id: string | null;
    name: string | null;
    title: string | null;
    role: string;
    color: string | null;
    status: string;
    invite_email: string | null;
    invited_at: string | null;
    created_at: string;
}

const INVITE_DAYS = 7;
const DAY_MS = 86_400_000;

function sinceLabel(at: string, now: Date): string {
    const mins = (now.getTime() - parseTimestamp(at).getTime()) / 60_000;
    if (mins < 60) return strings.common.relativeTime.minutes(Math.max(1, Math.floor(mins)));
    if (mins < 1440) return strings.common.relativeTime.hours(Math.floor(mins / 60));
    return strings.common.relativeTime.days(Math.floor(mins / 1440));
}

/** Members from the replica; emails and last activity come from the server for managers. */
export function useTeam(api: ApiLike, viewer: Viewer | null): TeamView {
    const t = strings.staff.team;
    const query = useQuery<TeamRow>(TEAM_SQL);
    const rows = query.data;
    const canManage = canManageStaff(viewer?.role ?? null);
    const remote = useRemote(
        () =>
            canManage
                ? api.get<{ members: TeamApiMember[]; invites: TeamApiMember[] }>("/v1/staff/team")
                : Promise.resolve({ members: [], invites: [] }),
        `${String(canManage)}:${String(rows.length)}`,
    );
    const load = useReplicaLoad([query], rows.length === 0);
    const [busyId, setBusyId] = useState<string | null>(null);
    const [resentIds, setResentIds] = useState<string[]>([]);
    const { error, run } = useAsyncAction();
    const extra = new Map(
        [...(remote.data?.members ?? []), ...(remote.data?.invites ?? [])].map((m) => [m.id, m]),
    );
    const now = new Date();
    const members: TeamMember[] = rows
        .filter((r) => r.status === "active")
        .map((r) => {
            const info = extra.get(r.id);
            const last = info?.last_active_at ?? null;
            const recent =
                last !== null && now.getTime() - parseTimestamp(last).getTime() < 15 * 60_000;
            return {
                id: r.id,
                userId: r.user_id,
                name: staffName(r),
                title: r.title,
                color: r.color,
                role: r.role as MemberRole,
                email: info?.email ?? null,
                isYou: r.id === viewer?.staffId,
                activeNow: recent,
                activeLabel:
                    last === null
                        ? canManage
                            ? t.neverSignedIn
                            : ""
                        : recent
                          ? t.activeNow
                          : t.activeAgo(sinceLabel(last, now)),
            };
        })
        .sort(
            (a, b) =>
                ROLE_ORDER.indexOf(a.role) - ROLE_ORDER.indexOf(b.role) ||
                a.name.localeCompare(b.name),
        );
    const invites: TeamInvite[] = canManage
        ? rows
              .filter((r) => r.status === "invited")
              .map((r) => {
                  const sent = parseTimestamp(r.invited_at ?? r.created_at);
                  const leftMs = sent.getTime() + INVITE_DAYS * DAY_MS - now.getTime();
                  const by = extra.get(r.id)?.invited_by_name ?? null;
                  const ago = sinceLabel(r.invited_at ?? r.created_at, now);
                  return {
                      id: r.id,
                      email: r.invite_email ?? "",
                      role: r.role as MemberRole,
                      expired: leftMs <= 0,
                      daysLeft: leftMs <= 0 ? 0 : Math.max(1, Math.floor(leftMs / DAY_MS)),
                      sentLine: by === null ? t.invited(ago) : t.invitedBy(by, ago),
                  };
              })
        : [];
    const act = (id: string, fn: () => Promise<unknown>, after?: () => void): void => {
        setBusyId(id);
        run(fn, {
            errorMessage: t.actionError,
            onSuccess: () => {
                setBusyId(null);
                after?.();
                remote.refresh().catch(() => undefined);
            },
        });
    };
    const owner = members.find((m) => m.role === "owner");
    return {
        load,
        alone: members.length === 1 && invites.length === 0,
        members,
        invites,
        canManage,
        viewerRole: (viewer?.role ?? null) as MemberRole | null,
        ownerName: owner?.name ?? null,
        busyId,
        resentIds,
        error,
        resend: (id) => {
            const email = invites.find((i) => i.id === id)?.email ?? "";
            afterReview(
                {
                    title: strings.staff.review.resendTitle(email),
                    message: strings.staff.review.resendBody,
                    confirmLabel: strings.previews.send,
                },
                () => {
                    act(
                        id,
                        () => api.post(`/v1/staff/invites/${id}/resend`, {}),
                        () => {
                            setResentIds((r) => [...r, id]);
                        },
                    );
                },
            );
        },
        revoke: (id) => {
            act(id, () => api.post(`/v1/staff/invites/${id}/revoke`, {}));
        },
        changeRole: (id, role) => {
            act(id, () => api.patch(`/v1/staff/${id}`, { role }));
        },
        refresh: () => {
            remote.refresh().catch(() => undefined);
        },
    };
}

export const STAFF_TITLE_MAX = 60;

interface StaffProfileForm {
    title: string;
    setTitle: (v: string) => void;
    colour: string;
    setColour: (v: string) => void;
    colours: readonly string[];
    dirty: boolean;
    busy: boolean;
    error: string | null;
    submit: () => void;
}

/** Owner and admin only; the server enforces it. An empty title clears it. */
export function useStaffProfileForm(
    api: ApiLike,
    member: { id: string; title: string | null; color: string | null },
    onDone: () => void,
): StaffProfileForm {
    const [title, setTitle] = useState(member.title ?? "");
    const [colour, setColour] = useState(member.color ?? "");
    const { busy, error, run } = useAsyncAction();
    const dirty = title.trim() !== (member.title ?? "") || colour !== (member.color ?? "");
    return {
        title,
        setTitle,
        colour,
        setColour,
        colours: BRAND_COLOURS,
        dirty,
        busy,
        error,
        submit: () => {
            run(() => api.patch(`/v1/staff/${member.id}`, { title: title.trim(), color: colour }), {
                onSuccess: onDone,
                errorMessage: strings.staff.team.profileError,
            });
        },
    };
}

export type RemovalChoice = "reassign" | "cancel";

const ANY_MEMBER = "any";

const MEMBER_FUTURE_SQL = `
SELECT b.id, s.starts_at, c.name AS client_name, i.name AS item_name
FROM slots s JOIN bookings b ON b.slot_id = s.id
LEFT JOIN clients c ON c.id = b.client_id
LEFT JOIN items i ON i.id = s.item_id
WHERE s.staff_id = ?1 AND s.status = 'scheduled' AND b.deleted_at IS NULL
  AND b.status IN ('pending', 'confirmed', 'waitlisted')
  AND ${utcSql("s.starts_at")} >= ${utcSql("?2")}
ORDER BY s.starts_at, b.id`;

const MEMBER_UNDERWAY_SQL = `
SELECT b.id
FROM slots s JOIN bookings b ON b.slot_id = s.id
WHERE s.staff_id = ?1 AND s.status = 'scheduled' AND b.deleted_at IS NULL
  AND b.status IN ('pending', 'confirmed', 'waitlisted')
  AND ${utcSql("s.starts_at")} < ${utcSql("?2")} AND ${utcSql("s.ends_at")} > ${utcSql("?2")}`;

const MEMBER_SERIES_SQL = `
SELECT r.id, r.client_id, i.name AS item_name, c.name AS client_name
FROM recurrences r
LEFT JOIN items i ON i.id = r.item_id
LEFT JOIN clients c ON c.id = r.client_id
WHERE r.staff_id = ? AND r.status = 'active'
ORDER BY r.id`;

interface MemberSeriesRow {
    id: string;
    // none for a class schedule, which moves whole or not at all
    client_id: string | null;
    item_name: string | null;
    client_name: string | null;
}

interface FutureVisitRow {
    id: string;
    starts_at: string;
    client_name: string | null;
    item_name: string | null;
}

interface RemovalResult {
    moved: string[];
    canceled: string[];
    series_moved: { recurrence_id: string; staff_id: string }[];
    series_ended: string[];
}

interface RemovalOutcome {
    body: string;
    series: Fact[];
}

/** What the owner is told after a removal; null when it had no visits or series. */
export function removalOutcome(
    result: RemovalResult,
    series: readonly Pick<MemberSeriesRow, "id" | "item_name" | "client_name">[],
    members: readonly Pick<TeamMember, "id" | "name">[],
): RemovalOutcome | null {
    const t = strings.staff.team;
    const moved = result.series_moved;
    const ended = result.series_ended;
    const visits = result.moved.length + result.canceled.length;
    if (visits === 0 && moved.length === 0 && ended.length === 0) return null;
    const known = new Map(series.map((r) => [r.id, r]));
    const title = (id: string): string => {
        const r = known.get(id);
        return formatParts([r?.item_name, r?.client_name]) || t.removedSeries;
    };
    const names = new Map(members.map((m) => [m.id, m.name]));
    const sentences = [
        result.moved.length > 0 ? t.removedMoved(result.moved.length) : null,
        result.canceled.length > 0 ? t.removedCanceled(result.canceled.length) : null,
        moved.length > 0 ? t.removedSeriesMoved(moved.length) : null,
        ended.length > 0 ? t.removedSeriesEnded(ended.length) : null,
    ].filter((line): line is string => line !== null);
    return {
        body: sentences.reduce((all, line) => strings.common.twoSentences(all, line)),
        series: [
            ...moved.map((m): Fact => {
                const name = names.get(m.staff_id);
                return {
                    key: m.recurrence_id,
                    icon: "repeat",
                    title: title(m.recurrence_id),
                    detail:
                        name === undefined
                            ? t.removedSeriesMovedState
                            : t.removedSeriesNowWith(name),
                };
            }),
            ...ended.map((id): Fact => ({
                key: id,
                icon: "repeat",
                title: title(id),
                detail: t.removedSeriesEndedState,
            })),
        ],
    };
}

/** The visits a refused removal named as ones no member can take, with the problem of each. */
function unplacedVisits(e: unknown): Map<string, string | null> {
    const found = new Map<string, string | null>();
    if (failedCode(e) !== "visits_unplaced") return found;
    const visits = failedDetail(e).visits;
    if (!Array.isArray(visits)) return found;
    for (const visit of visits as unknown[]) {
        if (typeof visit !== "object" || visit === null) continue;
        const { booking_id: id, problem } = visit as Record<string, unknown>;
        if (typeof id === "string") found.set(id, typeof problem === "string" ? problem : null);
    }
    return found;
}

/** Why a removal was refused: visits or a class schedule the member chosen, or anyone, can't take. */
export function removalFailure(
    e: unknown,
    schedules: readonly Pick<MemberSeriesRow, "id" | "item_name">[],
    zone: string,
    taker: string,
): string {
    const t = strings.staff.team;
    const code = failedCode(e);
    if (code === "visits_unplaced") return t.removeUnplaced(unplacedVisits(e).size);
    if (code !== "schedule_clash") return failureMessage(e, t.actionError);
    const d = failedDetail(e);
    const name = schedules.find((r) => r.id === d.recurrence_id)?.item_name ?? t.removeSchedules;
    const anyone = taker === ANY_MEMBER;
    if (d.problem === "not_offered") {
        return anyone ? t.removeScheduleNoTeacher(name) : t.removeScheduleNotTaught(name);
    }
    if (anyone) return t.removeScheduleBusy(name);
    const day = typeof d.starts_at === "string" ? parseTimestamp(d.starts_at) : null;
    return day === null || Number.isNaN(day.getTime())
        ? t.removeScheduleTakerBusy(name)
        : t.removeScheduleClash(name, formatShortDay(day, zone));
}

interface RemoveMemberView {
    hasWork: boolean;
    visits: OccurrenceRow[];
    // the member's class schedules, each moving whole to one member or canceled
    schedules: Fact[];
    scheduleNote: string | null;
    // a visit already under way stays with the member, so the owner is told before removing
    underwayNote: string | null;
    summary: string;
    choice: RemovalChoice;
    setChoice: (choice: RemovalChoice) => void;
    taker: string;
    setTaker: (id: string) => void;
    takers: SelectOption<string>[];
    busy: boolean;
    error: string | null;
    outcome: RemovalOutcome | null;
    submit: () => void;
}

/** Removing a member: their upcoming visits move to another member (any by default) or cancel. */
export function useRemoveMember(
    api: ApiLike,
    member: TeamMember,
    members: readonly TeamMember[],
    onRemoved: () => void,
    // true while a removal is in flight or done, so the record outlives the member for the summary
    onRemoving: (removing: boolean) => void,
): RemoveMemberView {
    const photos = usePeoplePhotos();
    const t = strings.staff.team;
    const zone = useBusinessZone();
    const [now] = useState(() => new Date().toISOString());
    const rows = useQuery<FutureVisitRow>(MEMBER_FUTURE_SQL, [member.id, now]).data;
    const series = useQuery<MemberSeriesRow>(MEMBER_SERIES_SQL, [member.id]).data;
    const underway = useQuery<{ id: string }>(MEMBER_UNDERWAY_SQL, [member.id, now]).data;
    const [choice, setChoice] = useState<RemovalChoice>("reassign");
    const [taker, setTaker] = useState(ANY_MEMBER);
    const [outcome, setOutcome] = useState<RemovalOutcome | null>(null);
    const [refused, setRefused] = useState<{
        taker: string;
        visits: Map<string, string | null>;
    } | null>(null);
    const attempt = useRef<Attempt | null>(null);
    const release = useRef(onRemoving);
    release.current = onRemoving;
    // a dialog closed mid-removal lets the record go, so it closes once the member leaves
    useEffect(
        () => () => {
            release.current(false);
        },
        [],
    );
    const { busy, error, setError, run } = useAsyncAction();
    const anyone = taker === ANY_MEMBER;
    const unplaced = choice === "reassign" && refused?.taker === taker ? refused.visits : null;
    const why = (problem: string | null): string =>
        problem === "not_offered"
            ? anyone
                ? t.removeNoneOffers
                : t.removeTakerNotOffered
            : anyone
              ? t.removeNoneFree
              : t.removeTakerBusy;
    const row = (r: FutureVisitRow, index: number): OccurrenceRow => {
        const at = parseTimestamp(r.starts_at);
        const stuck = unplaced?.has(r.id) === true;
        return {
            key: r.id,
            index,
            date: formatShortDay(at, zone),
            time: formatTime(at, zone),
            intent: stuck ? "warning" : choice === "cancel" ? "danger" : "accent",
            state: stuck
                ? t.removeUnplacedState
                : choice === "cancel"
                  ? t.removeStateCancel
                  : t.removeStateMove,
            note:
                formatParts([
                    r.client_name,
                    r.item_name,
                    stuck ? why(unplaced.get(r.id) ?? null) : null,
                ]) || null,
        };
    };
    const schedules = series.filter((r) => r.client_id === null);
    // the visits no member can take go to the top, where the refusal says they are
    const ordered =
        unplaced === null
            ? rows
            : [
                  ...rows.filter((r) => unplaced.has(r.id)),
                  ...rows.filter((r) => !unplaced.has(r.id)),
              ];
    return {
        hasWork: rows.length > 0 || series.length > 0,
        visits: ordered.map((r, i) => row(r, i + 1)),
        schedules: schedules.map((r) => ({
            key: r.id,
            icon: "repeat",
            title: r.item_name ?? t.removeSchedules,
            detail: choice === "cancel" ? t.removeScheduleCancels : t.removeScheduleMoves,
        })),
        scheduleNote: schedules.length > 0 && choice === "reassign" ? t.removeScheduleNote : null,
        underwayNote: underway.length > 0 ? t.removeUnderway(underway.length) : null,
        summary:
            rows.length === 0 && series.length === 0
                ? t.removeNoWork
                : series.length === 0
                  ? t.removeWork(rows.length)
                  : strings.common.twoSentences(
                        t.removeWork(rows.length),
                        t.removeSeries(series.length),
                    ),
        choice,
        setChoice: (next) => {
            setChoice(next);
            setError(null);
        },
        taker,
        setTaker: (id) => {
            setTaker(id);
            setError(null);
        },
        takers: [
            { key: ANY_MEMBER, label: t.removeAnyone },
            ...members
                .filter((m) => m.id !== member.id)
                .map((m) => ({
                    key: m.id,
                    label: m.name,
                    media: personMedia(m.name, m.color, photos.staff(m.id)),
                })),
        ],
        busy,
        error,
        outcome,
        submit: () => {
            const body =
                choice === "cancel"
                    ? { future: "cancel" }
                    : { future: "reassign", reassign_to: taker };
            const path = `/v1/staff/${member.id}/remove`;
            run(
                async () => {
                    onRemoving(true);
                    const result = await sendAttempt(attempt, [path, body], (key) =>
                        api.post<RemovalResult>(path, body, { idempotencyKey: key }),
                    ).catch((e: unknown) => {
                        // with no answer the removal may have gone through; a retry replays its summary
                        if (failedStatus(e) !== null) onRemoving(false);
                        const visits = unplacedVisits(e);
                        setRefused(visits.size > 0 ? { taker, visits } : null);
                        throw e;
                    });
                    const told = removalOutcome(result, series, members);
                    if (told === null) {
                        onRemoved();
                        return;
                    }
                    setOutcome(told);
                },
                { errorMessage: (e) => removalFailure(e, schedules, zone, taker) },
            );
        },
    };
}

interface OpenMember {
    open: TeamMember | undefined;
    setOpen: (id: string | null) => void;
    // while a removal it sent is in flight or done, the record stays open after the member leaves
    keepOpen: (keep: boolean) => void;
}

/** The member whose record is open; it closes when they leave the team, unless it removed them. */
export function useOpenMember(members: readonly TeamMember[]): OpenMember {
    const [held, setHeld] = useState<TeamMember | null>(null);
    const [kept, setKept] = useState(false);
    const found = held === null ? undefined : members.find((m) => m.id === held.id);
    return {
        open: found ?? (kept && held !== null ? held : undefined),
        setOpen: (id) => {
            setKept(false);
            setHeld(id === null ? null : (members.find((m) => m.id === id) ?? null));
        },
        keepOpen: setKept,
    };
}

export interface InviteTeammatesForm {
    emails: string;
    setEmails: (v: string) => void;
    role: MemberRole;
    setRole: (r: MemberRole) => void;
    error: string | null;
    busy: boolean;
    sent: Invite[];
    // every address was tried, so the dialog shows what went out (and any refusal) instead of the form
    done: boolean;
    // what went out before a failure stopped the rest, while the form stays open to retry them
    sentSoFar: string | null;
    submit: () => void;
    reset: () => void;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function inviteRefusal(e: unknown, email: string): string | null {
    const t = strings.staff.team;
    switch (failedCode(e)) {
        case "already_invited":
            return t.alreadyInvited(email);
        case "already_member":
            return t.alreadyMember(email);
        default:
            return null;
    }
}

/** Several emails at once, each invited with the same role; each opening starts empty, as staff. */
export function useInviteTeammatesForm(
    api: ApiLike,
    team: Pick<TeamView, "members" | "invites">,
): InviteTeammatesForm {
    const t = strings.staff.team;
    const [emails, setEmails] = useState("");
    const [role, setRole] = useState<MemberRole>("staff");
    const [sent, setSent] = useState<Invite[]>([]);
    const [done, setDone] = useState(false);
    // a refusal from an attempt that then failed, named once the batch goes through
    const [held, setHeld] = useState<string | null>(null);
    const { busy, error, setError, run } = useAsyncAction();
    const taken = (email: string): string | null => {
        if (team.members.some((m) => m.email?.toLowerCase() === email))
            return t.alreadyMember(email);
        if (team.invites.some((i) => i.email.toLowerCase() === email))
            return t.alreadyInvited(email);
        return null;
    };
    return {
        emails,
        setEmails: (v) => {
            setEmails(v);
            setError(null);
        },
        role,
        setRole,
        error,
        busy,
        sent,
        done,
        sentSoFar:
            !done && sent.length > 0
                ? t.sentSoFar(sent.length, formatList(sent.map((i) => i.email)))
                : null,
        submit: () => {
            const list = [
                ...new Set(
                    emails
                        .split(/[\s,;]+/)
                        .map((e) => e.trim().toLowerCase())
                        .filter((e) => e !== ""),
                ),
            ];
            if (list.length === 0) {
                setError(t.emailRequired);
                return;
            }
            const bad = list.find((e) => !EMAIL.test(e));
            if (bad !== undefined) {
                setError(t.emailInvalid(bad));
                return;
            }
            // an address the team already holds is skipped like a server refusal, so the rest still go
            const refusals = list.map(taken);
            const open = list.filter((_, i) => refusals[i] === null);
            const skipped = refusals.find((m) => m !== null) ?? null;
            if (open.length === 0) {
                setError(skipped);
                return;
            }
            run(
                async () => {
                    setDone(false);
                    let firstRefusal = held ?? skipped;
                    for (const [at, email] of open.entries()) {
                        try {
                            const made = await inviteStaff(api, { email, role });
                            setSent((before) => [...before, made]);
                        } catch (e) {
                            const refused = inviteRefusal(e, email);
                            if (refused === null) {
                                // the ones before it hold their invites, so it and the rest stay to retry
                                setHeld(firstRefusal);
                                setEmails(open.slice(at).join(" "));
                                throw e;
                            }
                            firstRefusal ??= refused;
                        }
                    }
                    setHeld(null);
                    setEmails("");
                    setDone(true);
                    if (firstRefusal !== null) setError(firstRefusal);
                },
                { errorMessage: (e) => failureMessage(e, t.inviteError) },
            );
        },
        reset: () => {
            setSent([]);
            setHeld(null);
            setDone(false);
            setEmails("");
            setRole("staff");
            setError(null);
        },
    };
}

export interface StaffRow {
    id: string;
    user_id: string | null;
    name: string | null;
    title: string | null;
    role: string;
    color: string | null;
    status: string;
    invite_email: string | null;
}

export const STAFF_SQL = `
SELECT id, user_id, ${staffNameSql("staff")} AS name, title, role, color, status, invite_email
FROM staff WHERE status = 'active' ORDER BY role`;

export function useStaff(): StaffRow[] {
    return useQuery<StaffRow>(STAFF_SQL).data;
}

/** A member's name for the schedule and Today: their name, else their title, invite email or role. */
export function staffName(s: {
    name: string | null;
    title: string | null;
    role: string;
    invite_email?: string | null;
}): string {
    return s.name ?? s.title ?? s.invite_email ?? s.role;
}

export function canManageStaff(role: string | null): boolean {
    return isManager(role);
}

type StaffRole = "admin" | "staff" | "contractor";

/** Matches the backend InviteOut; `invite_token` is the raw token, returned once to the inviter. */
interface Invite {
    id: string;
    email: string;
    role: string;
    status: string;
    invite_token: string;
}

interface InviteInput {
    email: string;
    role: StaffRole | MemberRole;
}

function inviteStaff(api: ApiLike, input: InviteInput): Promise<Invite> {
    return api.post<Invite>("/v1/staff/invites", {
        email: input.email.trim(),
        role: input.role,
    });
}

export function acceptInviteUrl(base: string, token: string): string {
    return `${base.replace(/\/+$/, "")}/accept-invite?token=${encodeURIComponent(token)}`;
}

interface InvitePreview {
    business_name: string;
    email: string;
    role: string;
    expires_at: string;
}

type InviteProblem =
    "invalid" | "expired" | "accepted" | "mismatch" | "unverified" | "member" | "paused" | "full";

const INVITE_PROBLEMS: Record<string, InviteProblem> = {
    invite_invalid: "invalid",
    invite_expired: "expired",
    invite_accepted: "accepted",
    invite_email_mismatch: "mismatch",
    email_unverified: "unverified",
    already_member: "member",
    plan_required: "paused",
    seat_limit: "full",
};

interface AcceptInvite {
    preview: InvitePreview | null;
    problem: InviteProblem | null;
    busy: boolean;
    error: string | null;
    accept: () => void;
}

/** Shows who invited whom, joins the signed-in user to that team, then has it opened once it syncs. */
export function useAcceptInvite(api: ApiLike, token: string, onJoined: () => void): AcceptInvite {
    const [preview, setPreview] = useState<InvitePreview | null>(null);
    const [problem, setProblem] = useState<InviteProblem | null>(token ? null : "invalid");
    const { busy, error, run } = useAsyncAction();

    useEffect(() => {
        if (!token) return;
        api.post<InvitePreview>("/v1/staff/invites/preview", { token })
            .then(setPreview)
            .catch((e: unknown) => {
                setProblem(INVITE_PROBLEMS[failedCode(e) ?? ""] ?? "invalid");
            });
    }, [api, token]);

    return {
        preview,
        problem,
        busy,
        error,
        accept: () => {
            run(
                async () => {
                    try {
                        const joined = await api.post<{ business_id: string }>(
                            "/v1/staff/invites/accept",
                            { token },
                        );
                        // a member of another business would otherwise stay on that one
                        holdJoinedBusiness(joined.business_id);
                        onJoined();
                    } catch (e) {
                        const known = INVITE_PROBLEMS[failedCode(e) ?? ""];
                        if (!known) throw e;
                        setProblem(known);
                    }
                },
                { errorMessage: strings.staff.acceptInviteError },
            );
        },
    };
}

export interface StaffPayRow {
    id: string;
    title: string | null;
    role: string;
    invite_email: string | null;
    payee: number | null;
    rate_type: string | null;
    rate_bps: number | null;
    rate_cents: number | null;
    retail_rate_bps: number | null;
}

// Pay columns reach owner/admin devices only (business_full); staff devices read them as NULL.
export const STAFF_PAY_SQL = `
SELECT id, title, role, invite_email, payee, rate_type, rate_bps, rate_cents, retail_rate_bps
FROM staff WHERE status = 'active' ORDER BY role`;

export function useStaffPay(): StaffPayRow[] {
    return useQuery<StaffPayRow>(STAFF_PAY_SQL).data;
}

export const RATE_TYPES: { value: string; label: string }[] = [
    {
        value: "percent",
        get label() {
            return strings.staff.ratePercent;
        },
    },
    {
        value: "fixed",
        get label() {
            return strings.staff.rateFixed;
        },
    },
    {
        value: "hourly",
        get label() {
            return strings.staff.rateHourly;
        },
    },
];

/** The service rate as typed: percentage points for `percent`, dollars for `fixed` and `hourly`. */
function rateValue(row: StaffPayRow): number | null {
    const stored = row.rate_type === "percent" ? row.rate_bps : row.rate_cents;
    return stored === null ? null : stored / 100;
}

export function staffPaySummary(row: StaffPayRow): string {
    if (row.payee !== 1) return strings.staff.notPaid;
    const rate = rateValue(row) ?? 0;
    const service =
        row.rate_type === "percent"
            ? strings.staff.payPercent(rate)
            : row.rate_type === "hourly"
              ? strings.staff.payHourly(formatMoney(row.rate_cents, BUSINESS_CURRENCY))
              : strings.staff.payFixed(formatMoney(row.rate_cents, BUSINESS_CURRENCY));
    const retail = row.retail_rate_bps ?? 0;
    return retail > 0 ? strings.staff.payWithRetail(service, retail / 100) : service;
}

interface StaffPayForm {
    isPayee: boolean;
    setIsPayee: (v: boolean) => void;
    rateType: string;
    setRateType: (v: string) => void;
    rate: string;
    setRate: (v: string) => void;
    rateHint: string | undefined;
    retailPercent: string;
    setRetailPercent: (v: string) => void;
    busy: boolean;
    error: string | null;
    submit: () => void;
}

/** Owner and admin only; the server enforces it. */
export function useStaffPayForm(api: ApiLike, row: StaffPayRow, onDone: () => void): StaffPayForm {
    const [isPayee, setIsPayee] = useState(row.payee === 1);
    const [rateType, setRateType] = useState(row.rate_type ?? "percent");
    const [rate, setRate] = useState(() => {
        const value = rateValue(row);
        return value === null ? "" : formatNumber(value, { useGrouping: false });
    });
    const [retailPercent, setRetailPercent] = useState(
        row.retail_rate_bps === null
            ? ""
            : formatNumber(row.retail_rate_bps / 100, { useGrouping: false }),
    );
    const { busy, error, setError, run } = useAsyncAction();

    const submit = (): void => {
        const amount = rate.trim() === "" ? null : (parseNumber(rate) ?? NaN);
        const retail = retailPercent.trim() === "" ? 0 : (parseNumber(retailPercent) ?? NaN);
        const badRate = amount !== null && (!Number.isFinite(amount) || amount < 0);
        if (badRate || (rateType === "percent" && amount !== null && amount > 100)) {
            setError(strings.staff.rateInvalid);
            return;
        }
        if (!Number.isFinite(retail) || retail < 0 || retail > 100) {
            setError(strings.staff.retailInvalid);
            return;
        }
        run(
            () =>
                api.patch(`/v1/staff/${row.id}/pay`, {
                    payee: isPayee,
                    rate_type: rateType,
                    rate_bps:
                        rateType === "percent" && amount !== null ? Math.round(amount * 100) : null,
                    rate_cents:
                        rateType !== "percent" && amount !== null ? Math.round(amount * 100) : null,
                    retail_rate_bps: Math.round(retail * 100),
                }),
            { onSuccess: onDone, errorMessage: strings.staff.payError },
        );
    };

    return {
        isPayee,
        setIsPayee,
        rateType,
        setRateType,
        rate,
        setRate,
        rateHint: rateType === "fixed" ? strings.staff.rateFixedHint : undefined,
        retailPercent,
        setRetailPercent,
        busy,
        error,
        submit,
    };
}
