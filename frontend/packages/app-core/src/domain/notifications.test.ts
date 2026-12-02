import { describe, expect, it } from "vitest";

import { pushLink } from "./notifications";

describe("pushLink", () => {
    it("opens the thread of a message push", () => {
        expect(pushLink({ type: "message", thread_id: "th_1", client_id: "cl_1" })).toEqual({
            businessId: null,
            target: "inbox",
            refId: "th_1",
        });
    });

    it("opens the visit of a booking push", () => {
        expect(pushLink({ type: "booking", booking_id: "bk_1" })).toEqual({
            businessId: null,
            target: "booking",
            refId: "bk_1",
        });
    });

    it("opens the schedule for a visit its client canceled, which has no record to show", () => {
        expect(pushLink({ type: "booking_canceled", booking_id: "bk_1" })).toEqual({
            businessId: null,
            target: "schedule",
            refId: null,
        });
    });

    it("opens the orders board and payments for the money pushes", () => {
        expect(pushLink({ type: "order", order_id: "or_1" })).toEqual({
            businessId: null,
            target: "orders",
            refId: null,
        });
        expect(pushLink({ type: "payment", payment_id: "pay_1" })).toEqual({
            businessId: null,
            target: "payments",
            refId: null,
        });
    });

    it("opens a dispute push on its case under Disputes", () => {
        expect(pushLink({ type: "dispute", payment_id: "pay_1" })).toEqual({
            businessId: null,
            target: "disputes",
            refId: "pay_1",
        });
        expect(pushLink({ type: "dispute" })).toEqual({
            businessId: null,
            target: "disputes",
            refId: null,
        });
    });

    it("names the business it is about", () => {
        expect(pushLink({ type: "order", business_id: "bz_1" })?.businessId).toBe("bz_1");
        expect(pushLink({ type: "order", business_id: 7 })?.businessId).toBeNull();
    });

    it("ignores pushes it doesn't know and malformed data", () => {
        expect(pushLink({ type: "reminder" })).toBeNull();
        expect(pushLink({ type: "message", thread_id: "" })).toBeNull();
        expect(pushLink({ type: "message", thread_id: 7 })).toBeNull();
        expect(pushLink({ type: "booking" })).toBeNull();
        expect(pushLink(null)).toBeNull();
        expect(pushLink("message")).toBeNull();
    });
});
