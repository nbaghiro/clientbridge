import { describe, expect, it } from "vitest";

import { pushLink } from "./notifications";

describe("pushLink", () => {
    it("opens the thread of a message push", () => {
        expect(pushLink({ type: "message", thread_id: "th_1", client_id: "cl_1" })).toEqual({
            target: "inbox",
            refId: "th_1",
        });
    });

    it("opens a dispute push on its case under Disputes", () => {
        expect(pushLink({ type: "dispute", payment_id: "pay_1" })).toEqual({
            target: "disputes",
            refId: "pay_1",
        });
        expect(pushLink({ type: "dispute" })).toEqual({ target: "disputes", refId: null });
    });

    it("ignores other pushes and malformed data", () => {
        expect(pushLink({ type: "payment", payment_id: "pay_1" })).toBeNull();
        expect(pushLink({ type: "message", thread_id: "" })).toBeNull();
        expect(pushLink({ type: "message", thread_id: 7 })).toBeNull();
        expect(pushLink(null)).toBeNull();
        expect(pushLink("message")).toBeNull();
    });
});
