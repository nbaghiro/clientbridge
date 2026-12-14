// @vitest-environment happy-dom
import { renderHook } from "@testing-library/react";
import { type ReactNode, createElement } from "react";
import { describe, expect, it, vi } from "vitest";

import type { ApiLike } from "../api";
import { BusinessZoneContext } from "../datetime";
import { useLoad } from "../hooks";
import { AssistantAvailableContext, PROPOSALS_SQL, type ProposalRow } from "./proposals";
import { TODAY_DISPUTES_SQL, useOwnerToday } from "./today";

const evidence: ProposalRow = {
    id: "prp_evidence",
    subject_type: "payment",
    subject_id: "pay_1",
    status: "open",
    steps: JSON.stringify([
        {
            route: "POST /v1/payments/pay_1/dispute-evidence",
            body: { body: "Ann booked and attended." },
            result: null,
        },
    ]),
    snoozed_until: null,
    decided_by: null,
    decided_by_name: null,
    created_at: "2026-10-13T16:00:00Z",
    updated_at: "2026-10-13T16:00:00Z",
    subject_found: "pay_1",
    client_id: "cl_ann",
    client_name: "Ann Lee",
    invoice_number: null,
    invoice_due_at: null,
    overdue_notified_at: null,
    invoice_owed_cents: 0,
    invoice_currency: null,
    payment_cents: 8000,
    payment_currency: "CAD",
    dispute_respond_by: "2026-10-20T06:59:00Z",
    subject_updated_at: "2026-10-12T00:00:00Z",
    last_message_at: null,
    last_inbound_at: null,
    last_inbound_body: null,
    visit_id: null,
    visit_checked_in_at: null,
    visit_completed_at: null,
    receipt_invoice_id: null,
    receipt_number: null,
    agreement_id: null,
    client_thread_id: null,
    next_visit_at: null,
};

const dispute = {
    id: "pay_1",
    client_name: "Ann Lee",
    amount_cents: 8000,
    dispute_status: "needs_response",
    dispute_respond_by: "2026-10-20T06:59:00Z",
};

vi.mock("../hooks", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../hooks")>()),
    useBusinessQuery: (sql: string) => ({
        data: sql === PROPOSALS_SQL ? [evidence] : sql === TODAY_DISPUTES_SQL ? [dispute] : [],
        isLoading: false,
    }),
}));

vi.mock("./sync", async (importOriginal) => ({
    ...(await importOriginal<typeof import("./sync")>()),
    useReplicaLoad: (sources: Parameters<typeof useLoad>[0], empty: boolean) =>
        useLoad(sources, empty),
}));

vi.mock("./gettingPaid", async (importOriginal) => ({
    ...(await importOriginal<typeof import("./gettingPaid")>()),
    useAccountNotices: () => null,
}));

const api = {
    get: <T>() => new Promise<T>(() => undefined),
    getText: () => Promise.resolve(""),
    post: <T>() => Promise.resolve({} as T),
    patch: <T>() => Promise.resolve({} as T),
    delete: <T>() => Promise.resolve({} as T),
} as ApiLike;

const withAssistant =
    (available: boolean) =>
    ({ children }: { children: ReactNode }) =>
        createElement(
            BusinessZoneContext.Provider,
            { value: "America/Vancouver" },
            createElement(AssistantAvailableContext.Provider, { value: available }, children),
        );

describe("prepared work on Today", () => {
    it("stands in for the dispute it covers while the assistant is on", () => {
        const { result } = renderHook(() => useOwnerToday(api, null), {
            wrapper: withAssistant(true),
        });
        expect(result.current.view.prepared).toBe(1);
        expect(result.current.view.attention.map((a) => a.key)).toEqual(["prp-prp_evidence"]);
    });

    it("gives the dispute back to Today when the assistant is off", () => {
        const { result } = renderHook(() => useOwnerToday(api, null), {
            wrapper: withAssistant(false),
        });
        expect(result.current.view.prepared).toBe(0);
        expect(result.current.view.attention.map((a) => a.key)).toEqual(["dsp-pay_1"]);
    });
});
