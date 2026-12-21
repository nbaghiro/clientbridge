import { describe, expect, it } from "vitest";

import { strings } from "../strings";
import { createActionsFor } from "./navigation";
import { highlight, searchCursor, searchHits } from "./search";

const ZONE = "America/Vancouver";

const data = {
    clients: [
        {
            id: "cl_1",
            name: "Marcus Bennett",
            phone: "+12505550202",
            status: "active",
            tags: '["vip"]',
            subject_names: '["Archie","Côté"]',
        },
        {
            id: "cl_2",
            name: "Olivia Martin",
            phone: null,
            status: "archived",
            tags: null,
            subject_names: null,
        },
        {
            id: "cl_3",
            name: "Émile Côté",
            phone: "+15145550199",
            status: "active",
            tags: null,
            subject_names: null,
        },
    ],
    bookings: [
        {
            id: "bk_1",
            starts_at: "2026-10-06T18:00:00Z",
            item_name: "Full Groom",
            item_color: "#123456",
            client_name: "Marcus Bennett",
            staff_name: "Diego Ramirez",
            staff_title: null,
            staff_role: "staff",
        },
    ],
    invoices: [
        {
            id: "inv_1",
            number: 1146,
            status: "overdue",
            total_cents: 4725,
            client_name: "Ethan Wright",
        },
    ],
    items: [
        {
            id: "it_1",
            kind: "product",
            name: "Slicker Brush",
            category: "Brushes",
            sku: "BR-1",
            duration_min: null,
            price_cents: 1800,
            color: null,
        },
    ],
    actions: createActionsFor("owner"),
};
const now = new Date("2026-10-06T16:00:00Z");

describe("searchHits", () => {
    it("finds clients by name or any phone format, with book and message for the top one", () => {
        const hits = searchHits("mar", data, now, ZONE);
        expect(hits.clients.map((h) => h.id)).toEqual(["cl_1", "cl_2"]);
        expect(hits.clients[1]?.meta).toBe(strings.search.inactiveClient);
        expect(hits.actions.map((h) => h.id)).toEqual(["book-cl_1", "msg-cl_1"]);
        expect(searchHits("250-555-0202", data, now, ZONE).clients.map((h) => h.id)).toEqual([
            "cl_1",
        ]);
    });

    it("finds a phone with or without its country code", () => {
        for (const q of ["12505550202", "+1 250 555 0202", "1-250-555-0202", "(250) 555-0202"])
            expect(searchHits(q, data, now, ZONE).clients.map((h) => h.id)).toEqual(["cl_1"]);
        expect(searchHits("0202", data, now, ZONE).clients.map((h) => h.id)).toEqual(["cl_1"]);
        expect(searchHits("02", data, now, ZONE).clients).toEqual([]);
    });

    it("finds a client by pet or tag, shows the pet on the row and offers no new client", () => {
        const hits = searchHits("archie", data, now, ZONE);
        expect(hits.clients.map((h) => h.id)).toEqual(["cl_1"]);
        expect(hits.clients[0]?.detail).toContain("Archie");
        expect(hits.actions.map((h) => h.id)).not.toContain("add-client");
        expect(searchHits("VIP", data, now, ZONE).clients.map((h) => h.id)).toEqual(["cl_1"]);
    });

    it("ignores accents in either direction", () => {
        for (const q of ["emile", "EMILE", "Émile", "cote"])
            expect(searchHits(q, data, now, ZONE).clients.map((h) => h.id)).toContain("cl_3");
        const invoices = data.invoices.map((i) => ({ ...i, client_name: "Éa" }));
        expect(searchHits("ea", { ...data, invoices }, now, ZONE).invoices).toHaveLength(1);
    });

    it("finds bookings by client, service or staff, and invoices by number", () => {
        expect(searchHits("diego", data, now, ZONE).bookings[0]).toMatchObject({
            id: "bk_1",
            refId: "bk_1",
            target: "booking",
        });
        expect(searchHits("#1146", data, now, ZONE).invoices[0]).toMatchObject({
            title: "#1146",
            metaIntent: "danger",
        });
        expect(searchHits("br-1", data, now, ZONE).items[0]).toMatchObject({
            id: "it_1",
            meta: "$18.00",
        });
    });

    it("offers to add a client when a name matches nothing, and staff get no invoice action", () => {
        const none = searchHits("zed", data, now, ZONE);
        expect(none.actions.map((a) => a.id)).toEqual(["add-client"]);
        expect(searchHits("1146", data, now, ZONE).actions).toEqual([]);
        expect(createActionsFor("staff").map((a) => a.key)).not.toContain("invoice");
    });
});

describe("highlight", () => {
    it("splits around the first match, ignoring case and a leading #", () => {
        expect(highlight("Marcus Bennett", "BEN")).toEqual([
            { text: "Marcus ", match: false },
            { text: "Ben", match: true },
            { text: "nett", match: false },
        ]);
        expect(highlight("#1146", "#11")).toEqual([
            { text: "#", match: false },
            { text: "11", match: true },
            { text: "46", match: false },
        ]);
        expect(highlight("Bella", "")).toEqual([{ text: "Bella", match: false }]);
    });
});

describe("the ⌘K cursor", () => {
    it("opens a typed name on Enter even when it reads like a question", () => {
        const cursor = searchCursor("Will Smith", 1, true, null);
        expect(cursor.offersAsk).toBe(true);
        expect(cursor.askActive).toBe(false);
        expect(cursor.hit).toBe(0);
    });

    it("asks on Enter for a question mark or when nothing matches", () => {
        expect(searchCursor("Will Smith come back?", 2, true, null).askActive).toBe(true);
        expect(searchCursor("which invoices are overdue", 0, true, null).askActive).toBe(true);
    });

    it("reaches the Ask row and every hit with the arrows", () => {
        expect(searchCursor("Will Smith", 2, true, 0).askActive).toBe(true);
        expect(searchCursor("Will Smith", 2, true, 2).hit).toBe(1);
        expect(searchCursor("Will Smith", 2, true, 9).hit).toBe(1);
    });

    it("never asks while the assistant is off", () => {
        const cursor = searchCursor("which invoices are overdue?", 0, false, null);
        expect(cursor.offersAsk).toBe(false);
        expect(cursor.askActive).toBe(false);
    });
});
