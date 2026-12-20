import { BUSINESS_CURRENCY, formatMoney } from "./format";
import { strings } from "./strings";

interface PostOptions {
    idempotencyKey?: string;
}

// The slice of each app's session client that the shared mutations need (web + mobile build their own).
export interface ApiLike {
    get<T>(path: string): Promise<T>;
    // Authenticated GET returning the raw body (for non-JSON endpoints like report .csv exports).
    getText(path: string): Promise<string>;
    post<T>(path: string, body: unknown, opts?: PostOptions): Promise<T>;
    patch<T>(path: string, body: unknown, opts?: PostOptions): Promise<T>;
    delete<T>(path: string, opts?: PostOptions): Promise<T>;
}

/** A session that can read a binary body, such as the bookkeeper ZIP. */
export interface BinaryApi {
    postBytes(path: string, body: unknown): Promise<Uint8Array<ArrayBuffer>>;
}

const field = (e: unknown, name: "status" | "code" | "detail" | "loc"): unknown =>
    e !== null && typeof e === "object" && name in e ? (e as Record<string, unknown>)[name] : null;

/** The HTTP status of a refused request; the message shown comes from the catalog. */
export function failedStatus(e: unknown): number | null {
    const status = field(e, "status");
    return typeof status === "number" ? status : null;
}

/** The stable `error` code a refused request carried, such as "invalid_timezone". */
export function failedCode(e: unknown): string | null {
    const code = field(e, "code");
    return typeof code === "string" ? code : null;
}

/** The values a refusal names alongside its code, such as how many visits or which day. */
type FailureDetail = Readonly<Record<string, unknown>>;

/** The `detail` a refused request carried; empty when it carried none. */
export function failedDetail(e: unknown): FailureDetail {
    const detail = field(e, "detail");
    return detail !== null && typeof detail === "object" && !Array.isArray(detail)
        ? (detail as FailureDetail)
        : {};
}

/** The request fields a validation refusal named, as paths such as "brand.website". */
export function failedFields(e: unknown): string[] {
    const detail = field(e, "detail");
    if (failedCode(e) !== "invalid_request" || !Array.isArray(detail)) return [];
    return detail.flatMap((entry: unknown) => {
        const loc = field(entry, "loc");
        return Array.isArray(loc) && loc[0] === "body" ? [loc.slice(1).join(".")] : [];
    });
}

/** A refused public request, read the same way as a staff one: status, code and detail, never the text. */
export async function refusal(
    res: Response,
): Promise<Error & { status: number; code: string | null; detail: unknown }> {
    let code: string | null = null;
    let detail: unknown = null;
    try {
        const body = (await res.json()) as { error?: unknown; detail?: unknown };
        if (typeof body.error === "string") code = body.error;
        detail = body.detail ?? null;
    } catch {
        code = null;
    }
    return Object.assign(new Error(`${res.url} → ${String(res.status)}`), {
        status: res.status,
        code,
        detail,
    });
}

const detailCount = (d: FailureDetail): number => (typeof d.count === "number" ? d.count : 0);
const detailStatus = (d: FailureDetail): string => (typeof d.status === "string" ? d.status : "");
const detailNumber = (d: FailureDetail): number => (typeof d.number === "number" ? d.number : 0);
const detailBalance = (d: FailureDetail): number =>
    typeof d.balance_cents === "number" ? d.balance_cents : 0;

// Failures the server names that read the same wherever they happen.
const FAILURES: Record<string, (detail: FailureDetail) => string> = {
    invalid_timezone: () => strings.api.invalidTimezone,
    out_of_stock: () => strings.api.outOfStock,
    pickup_window_taken: () => strings.api.pickupWindowTaken,
    shop_not_ready: () => strings.api.shopNotReady,
    mixed_currencies: () => strings.api.mixedCurrencies,
    slot_unavailable: () => strings.api.slotUnavailable,
    phone_taken: () => strings.api.phoneTaken,
    client_archived: () => strings.api.clientArchived,
    merge_has_payments: () => strings.clients.tidy.blockedMoney,
    merge_has_payment_method: () => strings.clients.tidy.blockedMethods,
    class_seat: () => strings.api.classSeat,
    class_move: () => strings.api.classMove,
    recurrence_too_long: () => strings.api.recurrenceTooLong,
    idempotency_key_reused: () => strings.api.idempotencyKeyReused,
    concurrent_change: () => strings.api.concurrentChange,
    earning_moved: () => strings.api.earningMoved,
    pay_negative: () => strings.api.payNegative,
    own_pay: () => strings.api.ownPay,
    visit_not_started: () => strings.api.visitNotStarted,
    estimate_booked: () => strings.api.estimateBooked,
    estimate_on_visit: () => strings.api.estimateOnVisit,
    estimate_changed: () => strings.api.estimateChanged,
    estimate_answered: () => strings.api.estimateAnswered,
    invoice_changed: () => strings.api.invoiceChanged,
    deposit_not_due: () => strings.api.depositNotDue,
    booking_closed: () => strings.api.bookingClosed,
    deposit_unpaid: () => strings.api.depositUnpaid,
    too_many_requests: () => strings.api.tooManyRequests,
    code_locked: () => strings.api.codeLocked,
    codes_limited: (d) =>
        typeof d.minutes === "number"
            ? strings.api.codesLimited(d.minutes)
            : strings.api.tooManyRequests,
    returning_expired: () => strings.api.returningExpired,
    deposit_in_progress: () => strings.api.depositInProgress,
    payment_in_progress: () => strings.api.paymentInProgress,
    payment_method_in_use: () => strings.api.paymentMethodInUse,
    bank_setup_in_progress: () => strings.api.bankSetupInProgress,
    texts_stopped: () => strings.api.textsStopped,
    sms_unassigned: () => strings.api.noTextingNumber,
    number_stopped: () => strings.api.numberStopped,
    pad_link_used: () => strings.api.padLinkUsed,
    pad_unavailable: () => strings.api.padUnavailable,
    payment_method_not_chargeable: () => strings.api.paymentMethodNotChargeable,
    membership_exists: () => strings.api.membershipExists,
    membership_visits_used: () => strings.api.membershipVisitsUsed,
    card_declined: () => strings.api.cardDeclined,
    payment_action_required: () => strings.api.paymentActionRequired,
    checkout_paid: () => strings.api.checkoutPaid,
    card_payments_unavailable: () => strings.api.cardPaymentsUnavailable,
    card_payments_off: () => strings.api.cardPaymentsOff,
    staff_has_future_work: () => strings.api.staffHasFutureWork,
    broadcast_address_missing: () => strings.api.broadcastAddressMissing,
    broadcast_contact_missing: () => strings.api.broadcastContactMissing,
    broadcast_not_scheduled: () => strings.api.broadcastNotScheduled,
    no_mobile_number: () => strings.api.noMobileNumber,
    business_address_incomplete: () => strings.api.businessAddressIncomplete,
    postal_code_province_mismatch: () => strings.api.postalCodeProvinceMismatch,
    province_locked: () => strings.api.provinceLocked,
    plan_required: () => strings.api.planRequired,
    seat_limit: () => strings.api.seatLimit,
    plan_active: () => strings.api.planActive,
    plan_ending: () => strings.api.planEnding,
    plan_not_managed: () => strings.api.planNotManaged,
    business_unavailable: () => strings.api.businessUnavailable,
    review_recently_requested: () => strings.api.reviewRecentlyRequested,
    slug_invalid: () => strings.api.slugInvalid,
    slug_reserved: () => strings.api.slugReserved,
    slug_taken: () => strings.api.slugTaken,
    visit_not_billed: () => strings.api.visitNotBilled,
    visit_not_held: () => strings.api.visitNotHeld,
    service_not_offered: () => strings.api.serviceNotOffered,
    visit_no_room: () => strings.api.visitNoRoom,
    visit_invoiced: () => strings.api.visitInvoiced,
    visit_addons_changed: () => strings.api.visitAddonsChanged,
    crew_busy: () => strings.api.crewBusy,
    resource_busy: () => strings.api.resourceBusy,
    no_resource: () => strings.api.noResource,
    resource_not_in_pool: () => strings.api.resourceNotInPool,
    resource_name_taken: () => strings.api.resourceNameTaken,
    crew_member: () => strings.api.crewMember,
    crew_block: () => strings.api.crewBlock,
    visit_started: () => strings.api.visitStarted,
    package_other_subject: () => strings.api.packageOtherSubject,
    package_other_service: () => strings.api.packageOtherService,
    package_other_client: () => strings.api.packageOtherClient,
    package_expired: () => strings.api.packageExpired,
    package_used_up: () => strings.api.packageUsedUp,
    package_inactive: () => strings.api.packageInactive,
    package_disputed: () => strings.api.packageDisputed,
    package_item_sold: () => strings.api.packageItemSold,
    visit_settled: () => strings.api.visitSettled,
    cover_before_start: () => strings.api.coverBeforeStart,
    visit_covered: () => strings.api.visitCovered,
    visit_already_covered: () => strings.api.visitAlreadyCovered,
    visit_charged: () => strings.api.visitCharged,
    visit_billed: () => strings.api.visitBilled,
    visit_on_sale: (d) => strings.api.visitOnSale(detailNumber(d)),
    visit_sold: () => strings.api.visitSold,
    visit_deposit_paid: () => strings.api.visitDepositPaid,
    visit_unpaid: () => strings.api.visitUnpaid,
    program_full: () => strings.api.programFull,
    already_enrolled: () => strings.api.alreadyEnrolled,
    program_enrol: () => strings.api.programEnrol,
    program_first_day: () => strings.api.programFirstDay,
    program_enrolled: () => strings.api.programEnrolled,
    program_closed: () => strings.api.programClosed,
    program_over: () => strings.api.programOver,
    program_days: () => strings.api.programDays,
    schedule_conflict: () => strings.api.scheduleConflict,
    schedule_past: () => strings.api.schedulePast,
    class_size: () => strings.api.classSize,
    program_size: () => strings.api.programSize,
    class_schedule: () => strings.api.classSchedule,
    addon_length_in_use: (d) => strings.api.addonLengthInUse(detailCount(d)),
    enrolment_paid: () => strings.api.enrolmentPaid,
    payment_disputed: () => strings.api.paymentDisputed,
    amount_too_small: () => strings.api.amountTooSmall,
    idempotency_mismatch: () => strings.api.idempotencyMismatch,
    payment_provider_error: () => strings.api.paymentProviderError,
    unsupported_currency: () => strings.api.unsupportedCurrency,
    gift_card_not_found: () => strings.api.giftCardNotFound,
    gift_card_unusable: (d) => strings.api.giftCardUnusable(detailStatus(d)),
    gift_card_short: (d) =>
        strings.api.giftCardShort(formatMoney(detailBalance(d), BUSINESS_CURRENCY)),
    invalid_phone: () => strings.api.invalidPhone,
    sku_taken: () => strings.api.skuTaken,
    stock_below_zero: () => strings.api.stockBelowZero,
    invoice_has_payments: () => strings.api.invoiceHasPayments,
    file_type_unsupported: () => strings.api.fileTypeUnsupported,
    file_too_large: () => strings.api.fileTooLarge,
    return_filed: () => strings.api.returnFiled,
    return_changed: () => strings.api.returnChanged,
    period_open: () => strings.api.periodOpen,
    assistant_off: () => strings.api.assistantOff,
    assistant_unavailable: () => strings.api.assistantUnavailable,
    assistant_limit: () => strings.api.assistantLimit,
    assistant_turns: () => strings.api.assistantTurns,
    turn_busy: () => strings.api.turnBusy,
    conversation_not_found: () => strings.api.conversationNotFound,
    proposal_stale: () => strings.api.proposalStale,
    proposal_busy: () => strings.api.proposalBusy,
    proposal_not_found: () => strings.api.proposalNotFound,
    proposal_step_timeout: () => strings.api.proposalStepTimeout,
    proposal_started: () => strings.api.proposalStarted,
    proposal_open: () => strings.api.proposalOpen,
    locks_unavailable: () => strings.api.locksUnavailable,
    assistant_timeout: () => strings.api.assistantTimeout,
    snooze_out_of_range: () => strings.api.snoozeOutOfRange,
    memory_limit: () => strings.api.memoryLimit,
    memory_too_long: () => strings.api.memoryTooLong,
    answer_too_long: () => strings.api.answerTooLong,
    no_saved_card: () => strings.api.noSavedCard,
    visit_not_checked_in: () => strings.api.visitNotCheckedIn,
    wrap_up_unknown_item: () => strings.api.wrapUpUnknownItem,
    wrap_up_no_open_time: () => strings.api.wrapUpNoOpenTime,
    wrap_up_empty: () => strings.api.wrapUpEmpty,
    wrap_up_started: () => strings.api.wrapUpStarted,
    dispute_closed: () => strings.api.disputeClosed,
    dispute_past_due: () => strings.api.disputePastDue,
};

/** The catalog message for a failure the server named, else the action's own message. */
export function failureMessage(e: unknown, fallback: string): string {
    const code = failedCode(e);
    const known = code === null ? undefined : FAILURES[code];
    return known === undefined ? fallback : known(failedDetail(e));
}

/** One key per write attempt, reused across its retries so the server dedups instead of double-charging. */
export function newIdempotencyKey(): string {
    return crypto.randomUUID();
}

export interface Attempt {
    key: string;
    request: string;
}

/** The attempt's key: kept across retries of the same request, renewed when the request changes. */
export function attemptKey(ref: { current: Attempt | null }, request: unknown): string {
    const fingerprint = JSON.stringify(request);
    if (ref.current?.request !== fingerprint) {
        ref.current = { key: newIdempotencyKey(), request: fingerprint };
    }
    return ref.current.key;
}

/** Sends the attempt, and once more with a fresh key if the server saved it for other details. */
export async function sendAttempt<T>(
    ref: { current: Attempt | null },
    request: unknown,
    send: (key: string) => Promise<T>,
): Promise<T> {
    try {
        return await send(attemptKey(ref, request));
    } catch (e) {
        if (failedCode(e) !== "idempotency_key_reused") throw e;
        ref.current = null;
        return send(attemptKey(ref, request));
    }
}

// Matches api-client's IdentityClient; kept local so app-core needn't depend on api-client.
type FlowKind = "login" | "registration" | "recovery" | "verification" | "settings";

export interface FlowMessage {
    id: number;
    type: string;
    text: string;
}

export interface FlowNode {
    group: string;
    name: string;
    kind: string;
    type?: string;
    value: unknown;
    src?: string;
    text?: string;
    label?: string;
    context?: Record<string, unknown>;
    messages: FlowMessage[];
}

export interface Flow {
    id: string;
    kind: FlowKind;
    state: string | null;
    messages: FlowMessage[];
    nodes: FlowNode[];
    exchangeCode?: string;
}

export type FlowStep =
    | {
          kind: "done";
          sessionToken?: string;
          next?: { flow: "verification" | "settings"; id: string };
      }
    | { kind: "flow"; flow: Flow }
    | { kind: "redirect"; url: string }
    | { kind: "reauth" }
    /** The flow can't go on; `tooOften` when wrong codes used up its attempts. */
    | { kind: "restart"; tooOften?: boolean };

// The slice of the auth service client the auth hooks drive (web: browser flows; mobile: native flows).
export interface IdentityLike {
    start(
        kind: FlowKind,
        opts?: {
            secondFactor?: boolean | undefined;
            refresh?: boolean | undefined;
            returnTo?: string | undefined;
            sessionToken?: string | undefined;
        },
    ): Promise<Flow>;
    resume(kind: FlowKind, id: string, sessionToken?: string): Promise<Flow>;
    submit(flow: Flow, body: Record<string, unknown>, sessionToken?: string): Promise<FlowStep>;
    session(sessionToken?: string): Promise<"active" | "second_factor" | "none">;
    whoami(
        sessionToken?: string,
    ): Promise<{ id: string; sessionId: string; email: string; verified: boolean } | null>;
    exchange(flow: Flow, returnToCode: string): Promise<string>;
    signOut(sessionToken?: string): Promise<void>;
}

// WebAuthn needs the browser's credential API; mobile leaves it out (TOTP and backup codes only).
export interface WebAuthnLike {
    register(options: string): Promise<string>;
    login(options: string): Promise<string>;
}
