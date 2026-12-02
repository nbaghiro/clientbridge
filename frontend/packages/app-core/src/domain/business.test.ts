// @vitest-environment happy-dom
import { act, renderHook, waitFor } from "@testing-library/react";
import { type ReactNode, createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ApiLike } from "../api";
import { strings } from "../strings";
import {
    BusinessSwitchProvider,
    useBusinessReach,
    useBusinessSwitch,
    brandColourName,
    industryOptions,
    setupTasks,
    useBookingSetupMissing,
    useBrandForm,
    useBusinessForm,
    useOnboardingForm,
    useSetupProgress,
} from "./business";
import { bookingPageUrl } from "../runtime";

const replica = vi.hoisted(() => ({ rows: [] as unknown[] }));
vi.mock("../hooks", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../hooks")>()),
    useBusinessQuery: () => ({ data: replica.rows }),
}));

type Counts = Parameters<typeof setupTasks>[0];

const fresh: Counts = {
    services: 0,
    hours: 0,
    team: 1,
    stripe: 0,
    slug: "birch",
    name: "Birchbark",
    brand: null,
    province: "BC",
    tax_registered: 0,
    pst_number: null,
    dismissed_at: null,
    classes: 0,
    invites: null,
};

describe("setupTasks", () => {
    it("starts a new business with only the business step done", () => {
        const tasks = setupTasks(fresh);
        expect(tasks.map((t) => t.key)).toEqual([
            "business",
            "services",
            "hours",
            "brand",
            "stripe",
            "team",
            "tax",
        ]);
        expect(tasks.filter((t) => t.done).map((t) => t.key)).toEqual(["business"]);
        expect(tasks[0]?.hint).toBe("Birchbark, British Columbia");
    });

    it("sends the brand step to the brand section and offers to edit it once done", () => {
        const before = setupTasks(fresh).find((t) => t.key === "brand");
        expect(before?.target).toBe("brand");
        expect(before?.action).toBe(strings.business.getSetUp.tasks.brand.action);
        const after = setupTasks({ ...fresh, brand: JSON.stringify({ primary: "#2E4A3F" }) }).find(
            (t) => t.key === "brand",
        );
        expect(after?.action).toBe(strings.business.getSetUp.editBrand);
    });

    it("marks each step done from the synced counts", () => {
        const tasks = setupTasks({
            ...fresh,
            services: 3,
            classes: 1,
            hours: 5,
            team: 2,
            stripe: 1,
            brand: JSON.stringify({ primary: "#2E4A3F" }),
            tax_registered: 1,
            pst_number: "PST-1234-5678",
            invites: "amy@birch.test, ben@birch.test",
        });
        expect(tasks.every((t) => t.done)).toBe(true);
        expect(tasks.find((t) => t.key === "services")?.hint).toBe("2 services and 1 class");
        expect(tasks.find((t) => t.key === "team")?.hint).toBe("2 invites waiting");
    });

    it("counts a logo alone as a brand", () => {
        const tasks = setupTasks({ ...fresh, brand: JSON.stringify({ logo_file_id: "fl_1" }) });
        expect(tasks.find((t) => t.key === "brand")?.done).toBe(true);
    });
});

const ROW = {
    id: "bz_1",
    name: "Birch Studio",
    slug: "birch-studio",
    timezone: "America/Vancouver",
    billing_email: null,
    gst_hst_number: null,
    qst_number: null,
    province: "BC",
    unit: null,
    street_number: "1207",
    street_name: "Government Street",
    city: "Victoria",
    postal_code: "V8W 1Y9",
    legal_phone: null,
    brand: null,
};

function recordingApi(reply: object): { api: ApiLike; bodies: Record<string, unknown>[] } {
    const bodies: Record<string, unknown>[] = [];
    const patch = (_path: string, body: unknown) => {
        bodies.push(body as Record<string, unknown>);
        return Promise.resolve(reply);
    };
    return { api: { patch } as unknown as ApiLike, bodies };
}

describe("useBookingSetupMissing", () => {
    const owner = { staffId: "st_1", role: "owner" };

    it.each([
        ["before the replica answers", [], owner, false],
        ["when a service or hours are missing", [{ ...fresh, services: 1 }], owner, true],
        ["once clients can book", [{ ...fresh, services: 1, hours: 1 }], owner, false],
        ["to staff, who can't add them", [fresh], { staffId: "st_2", role: "staff" }, false],
        ["before the viewer is known", [fresh], null, false],
    ])("%s", (_when, rows, viewer, missing) => {
        replica.rows = rows;
        const { result } = renderHook(() => useBookingSetupMissing(viewer));
        expect(result.current).toBe(missing);
    });
});

it("names a brand swatch from the palette, and an unknown colour by its value", () => {
    expect(brandColourName("#2E4A3F")).toBe(strings.business.getSetUp.colourNames.forest);
    expect(brandColourName("#123456")).toBe("#123456");
});

describe("useSetupProgress", () => {
    it("gives the booking link only once the page can take bookings", () => {
        replica.rows = [{ ...fresh, services: 1 }];
        const { result, rerender } = renderHook(() => useSetupProgress());
        expect(result.current.bookingLink("https://book.test")).toBeNull();
        replica.rows = [{ ...fresh, services: 1, hours: 1 }];
        rerender();
        expect(result.current.bookingLink("https://book.test")).toBe(
            bookingPageUrl("https://book.test", "birch"),
        );
    });
});

describe("useBusinessForm", () => {
    it("leaves the address out of a save that did not touch it", async () => {
        replica.rows = [ROW];
        const { api, bodies } = recordingApi(ROW);
        const { result } = renderHook(() => useBusinessForm(api));
        await waitFor(() => {
            expect(result.current.fields).not.toBeNull();
        });
        act(() => {
            result.current.set("name", "Birch & Co");
        });
        act(() => {
            result.current.submit();
        });
        await waitFor(() => {
            expect(result.current.saved).toBe(true);
        });
        expect(bodies).toEqual([{ name: "Birch & Co" }]);
    });

    it("explains a refused field, clears the reason on edit and reports unsaved edits", async () => {
        replica.rows = [ROW];
        const refused = Object.assign(new Error("422"), {
            code: "invalid_request",
            detail: [{ loc: ["body", "postal_code"] }, { loc: ["body", "billing_email"] }],
        });
        const api = { patch: () => Promise.reject(refused) } as unknown as ApiLike;
        const { result } = renderHook(() => useBusinessForm(api));
        await waitFor(() => {
            expect(result.current.fields).not.toBeNull();
        });
        expect(result.current.dirty).toBe(false);
        act(() => {
            result.current.set("postal_code", "12345");
        });
        expect(result.current.dirty).toBe(true);
        act(() => {
            result.current.submit();
        });
        await waitFor(() => {
            expect(result.current.error).toBe(strings.business.checkFields);
        });
        expect(result.current.fieldErrors).toEqual({
            postal_code: strings.business.fieldErrors.postalCode,
            billing_email: strings.business.fieldErrors.email,
        });
        act(() => {
            result.current.set("postal_code", "V8W 1Y4");
        });
        expect(result.current.fieldErrors).toEqual({
            billing_email: strings.business.fieldErrors.email,
        });
    });

    it("sends only the changed address field and shows the value the server stored", async () => {
        replica.rows = [ROW];
        const { api, bodies } = recordingApi({ ...ROW, postal_code: "V8W 1Y4" });
        const { result } = renderHook(() => useBusinessForm(api));
        await waitFor(() => {
            expect(result.current.fields).not.toBeNull();
        });
        act(() => {
            result.current.set("postal_code", "v8w1y4");
        });
        act(() => {
            result.current.submit();
        });
        await waitFor(() => {
            expect(result.current.fields?.postal_code).toBe("V8W 1Y4");
        });
        expect(bodies[0]).toMatchObject({ postal_code: "v8w1y4" });
        expect(Object.keys(bodies[0] ?? {})).not.toContain("city");
    });

    it("types a slug as a subdomain and sends it only when it changed", async () => {
        replica.rows = [ROW];
        const { api, bodies } = recordingApi(ROW);
        const { result } = renderHook(() => useBusinessForm(api));
        await waitFor(() => {
            expect(result.current.fields).not.toBeNull();
        });
        expect(result.current.slugChanged).toBe(false);
        act(() => {
            result.current.set("slug", "Birch Bark ");
        });
        expect(result.current.fields?.slug).toBe("birch-bark-");
        expect(result.current.slugChanged).toBe(true);
        act(() => {
            result.current.submit();
        });
        await waitFor(() => {
            expect(result.current.saved).toBe(true);
        });
        expect(bodies[0]).toMatchObject({ slug: "birch-bark" });
        act(() => {
            result.current.set("slug", "birch-studio");
        });
        expect(result.current.slugChanged).toBe(false);
        act(() => {
            result.current.submit();
        });
        await waitFor(() => {
            expect(bodies).toHaveLength(2);
        });
        expect(Object.keys(bodies[1] ?? {})).not.toContain("slug");
    });

    it("stops warning about the old links once the new address is saved", async () => {
        replica.rows = [ROW];
        const { api } = recordingApi({ ...ROW, slug: "birch-bark" });
        const { result } = renderHook(() => useBusinessForm(api));
        act(() => {
            result.current.set("slug", "birch-bark");
        });
        expect(result.current.slugChanged).toBe(true);
        act(() => {
            result.current.submit();
        });
        await waitFor(() => {
            expect(result.current.saved).toBe(true);
        });
        expect(result.current.fields?.slug).toBe("birch-bark");
        expect(result.current.slugChanged).toBe(false);
    });
});

describe("useBrandForm", () => {
    const BRAND_ROW = {
        id: "bz_birch",
        name: "Birchbark",
        slug: "birch",
        province: "BC",
        brand: JSON.stringify({ primary: "#2E4A3F", tagline: "Old", website: "https://a.example" }),
    };

    function saving(answer: Record<string, unknown>) {
        const bodies: { brand: Record<string, unknown> }[] = [];
        const finish: (() => void)[] = [];
        const api = {
            patch: (_: string, body: { brand: Record<string, unknown> }) => {
                bodies.push(body);
                return new Promise((resolve) => {
                    finish.push(() => {
                        resolve({ brand: answer });
                    });
                });
            },
        } as unknown as ApiLike;
        return { api, bodies, finish };
    }

    function uploading(api: ApiLike) {
        const done: (() => void)[] = [];
        let next = 0;
        vi.stubGlobal(
            "fetch",
            () =>
                new Promise((resolve) => {
                    done.push(() => {
                        resolve({ ok: true });
                    });
                }),
        );
        const post = (path: string) =>
            Promise.resolve(
                path === "/v1/files"
                    ? { file: { id: `fl_up${String(++next)}` }, upload_url: "https://s3.test/put" }
                    : {},
            );
        return { api: { ...api, post } as ApiLike, done };
    }

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("puts an uploaded logo and cover in the draft, keeping what was edited meanwhile", async () => {
        replica.rows = [BRAND_ROW];
        const { api, bodies } = saving({});
        const files = uploading(api);
        const { result, rerender } = renderHook(() => useBrandForm(files.api));
        act(() => {
            result.current.logo.upload(new Blob(["png"], { type: "image/png" }));
            result.current.cover.upload(new Blob(["jpg"], { type: "image/jpeg" }));
        });
        await waitFor(() => {
            expect(files.done).toHaveLength(2);
        });
        expect(result.current.uploading).toBe(true);
        act(() => {
            result.current.submit();
        });
        expect(bodies).toEqual([]);
        replica.rows = [
            { ...BRAND_ROW, brand: JSON.stringify({ primary: "#2E4A3F", tagline: "Newer" }) },
        ];
        rerender();
        act(() => {
            result.current.setTagline("Old");
        });
        await act(async () => {
            files.done.forEach((finish) => {
                finish();
            });
            await Promise.resolve();
        });
        await waitFor(() => {
            expect(result.current.uploading).toBe(false);
        });
        expect(result.current.tagline).toBe("Old");
        expect(result.current.logo.src("https://api.test")).toBe("https://api.test/media/fl_up1");
        expect(result.current.cover.src("https://api.test")).toBe("https://api.test/media/fl_up2");
        act(() => {
            result.current.submit();
        });
        expect(bodies).toEqual([
            { brand: { tagline: "Old", logo_file_id: "fl_up1", cover_file_id: "fl_up2" } },
        ]);
    });

    it("sends only what changed, so what another device saved stays", async () => {
        replica.rows = [BRAND_ROW];
        const { api, bodies, finish } = saving({});
        const { result, rerender } = renderHook(() => useBrandForm(api));
        act(() => {
            result.current.setTagline("New");
        });
        replica.rows = [
            {
                ...BRAND_ROW,
                brand: JSON.stringify({
                    primary: "#A95C43",
                    tagline: "Old",
                    website: "https://b.example",
                }),
            },
        ];
        rerender();
        expect(result.current.colour).toBe("#A95C43");
        expect(result.current.profile.website).toBe("https://b.example");
        act(() => {
            result.current.submit();
        });
        expect(bodies).toEqual([{ brand: { tagline: "New" } }]);
        await act(async () => {
            finish[0]?.();
            await Promise.resolve();
        });
    });

    it("saves the suggested colour when none was ever chosen", () => {
        replica.rows = [{ ...BRAND_ROW, brand: null }];
        const { api, bodies } = saving({});
        const { result } = renderHook(() => useBrandForm(api));
        act(() => {
            result.current.submit();
        });
        expect(bodies[0]?.brand.primary).toBe(result.current.colour);
    });

    it("removes the logo by sending null", () => {
        replica.rows = [
            { ...BRAND_ROW, brand: JSON.stringify({ primary: "#2E4A3F", logo_file_id: "fl_a" }) },
        ];
        const { api, bodies } = saving({});
        const { result } = renderHook(() => useBrandForm(api));
        act(() => {
            result.current.logo.remove();
        });
        act(() => {
            result.current.submit();
        });
        expect(bodies).toEqual([{ brand: { logo_file_id: null } }]);
    });

    it("removes the cover by sending null", () => {
        replica.rows = [
            { ...BRAND_ROW, brand: JSON.stringify({ primary: "#2E4A3F", cover_file_id: "fl_a" }) },
        ];
        const { api, bodies } = saving({});
        const { result } = renderHook(() => useBrandForm(api));
        expect(result.current.cover.src("https://api.test")).toBe("https://api.test/media/fl_a");
        act(() => {
            result.current.cover.remove();
        });
        expect(result.current.cover.src("https://api.test")).toBeNull();
        act(() => {
            result.current.submit();
        });
        expect(bodies).toEqual([{ brand: { cover_file_id: null } }]);
    });

    it("sends the gallery as a list and pickup numbers as numbers", () => {
        replica.rows = [BRAND_ROW];
        const { api, bodies } = saving({});
        const { result } = renderHook(() => useBrandForm(api));
        act(() => {
            result.current.setProfile(
                "gallery_urls",
                " https://a.example/1.jpg \n\nhttps://a.example/2.jpg",
            );
        });
        act(() => {
            result.current.setProfile("pickup_capacity", "4");
        });
        act(() => {
            result.current.submit();
        });
        expect(bodies).toEqual([
            {
                brand: {
                    gallery_urls: ["https://a.example/1.jpg", "https://a.example/2.jpg"],
                    pickup_capacity: 4,
                },
            },
        ]);
    });

    it("explains a refused brand field and clears the reason on edit", async () => {
        replica.rows = [BRAND_ROW];
        const refused = Object.assign(new Error("422"), {
            code: "invalid_request",
            detail: [{ loc: ["body", "brand", "website"] }],
        });
        const api = { patch: () => Promise.reject(refused) } as unknown as ApiLike;
        const { result } = renderHook(() => useBrandForm(api));
        act(() => {
            result.current.setProfile("website", "not a link");
        });
        act(() => {
            result.current.submit();
        });
        await waitFor(() => {
            expect(result.current.error).toBe(strings.business.checkFields);
        });
        expect(result.current.fieldErrors.website).toBe(strings.business.fieldErrors.website);
        act(() => {
            result.current.setProfile("website", "https://a.example");
        });
        expect(result.current.fieldErrors.website).toBeUndefined();
    });
});

describe("useOnboardingForm", () => {
    function recordingPost(): { api: ApiLike; posted: unknown[] } {
        const posted: unknown[] = [];
        const post = (_path: string, body: unknown) => {
            posted.push(body);
            return Promise.resolve({ id: "bz_new" });
        };
        return { api: { post } as unknown as ApiLike, posted };
    }

    it("says why the server refused the web address", async () => {
        const reserved = Object.assign(new Error("422"), { code: "slug_reserved" });
        const api = { post: () => Promise.reject(reserved) } as unknown as ApiLike;
        const { result } = renderHook(() => useOnboardingForm(api, vi.fn()));
        act(() => {
            result.current.setName("Birch Studio");
            result.current.setProvince("BC");
            result.current.setIndustry("petCare");
        });
        act(() => {
            result.current.submit();
        });
        await waitFor(() => {
            expect(result.current.busy).toBe(false);
        });
        expect(result.current.error).toBe(strings.api.slugReserved);
    });

    it("starts with no province and will not create a business until one is chosen", async () => {
        const { api, posted } = recordingPost();
        const created = vi.fn();
        const { result } = renderHook(() => useOnboardingForm(api, created));
        expect(result.current.province).toBeNull();
        expect(result.current.taxSummary).toBeNull();
        act(() => {
            result.current.setName("Birch Studio");
            result.current.setIndustry("petCare");
        });
        act(() => {
            result.current.submit();
        });
        expect(result.current.error).toBe("Choose the province or territory where the business is");
        expect(posted).toEqual([]);
        act(() => {
            result.current.setProvince("BC");
        });
        expect(result.current.error).toBeNull();
        expect(result.current.taxSummary).toBe("GST 5% + PST 7%");
        act(() => {
            result.current.submit();
        });
        await waitFor(() => {
            expect(created).toHaveBeenCalled();
        });
        expect(posted).toEqual([
            {
                name: "Birch Studio",
                slug: "birch-studio",
                province: "BC",
                subject: "pet",
                timezone: null,
            },
        ]);
    });

    it("requires an industry and sends the subject kind it maps to", async () => {
        const { api, posted } = recordingPost();
        const created = vi.fn();
        const { result } = renderHook(() => useOnboardingForm(api, created));
        act(() => {
            result.current.setName("Fern Hair");
            result.current.setProvince("ON");
        });
        act(() => {
            result.current.submit();
        });
        expect(result.current.error).toBe("Choose your industry.");
        expect(posted).toEqual([]);
        act(() => {
            result.current.setIndustry("beauty");
        });
        expect(result.current.error).toBeNull();
        act(() => {
            result.current.submit();
        });
        await waitFor(() => {
            expect(created).toHaveBeenCalled();
        });
        expect(posted).toMatchObject([{ subject: null }]);
    });

    it("sends vehicle as the subject kind for mobile car detailing", async () => {
        const { api, posted } = recordingPost();
        const created = vi.fn();
        const { result } = renderHook(() => useOnboardingForm(api, created));
        act(() => {
            result.current.setName("Shine Mobile");
            result.current.setProvince("BC");
            result.current.setIndustry("detailing");
        });
        act(() => {
            result.current.submit();
        });
        await waitFor(() => {
            expect(created).toHaveBeenCalled();
        });
        expect(posted).toMatchObject([{ subject: "vehicle" }]);
    });

    it("sends student as the subject kind for a driving school", async () => {
        const { api, posted } = recordingPost();
        const created = vi.fn();
        const { result } = renderHook(() => useOnboardingForm(api, created));
        act(() => {
            result.current.setName("Lakeshore Driving");
            result.current.setProvince("ON");
            result.current.setIndustry("drivingSchool");
        });
        act(() => {
            result.current.submit();
        });
        await waitFor(() => {
            expect(created).toHaveBeenCalled();
        });
        expect(posted).toMatchObject([{ subject: "student" }]);
    });

    it("lists each industry with its catalog label", () => {
        const options = industryOptions();
        expect(options).toHaveLength(14);
        expect(options).toContainEqual({ key: "detailing", label: "Mobile car detailing" });
        expect(options).toContainEqual({ key: "drivingSchool", label: "Driving school" });
        expect(options[0]).toEqual({ key: "petGrooming", label: "Pet grooming and daycare" });
        expect(options.at(-1)).toEqual({ key: "other", label: "Something else" });
    });
});

describe("useBusinessSwitch", () => {
    const picker = (n: number) => ({
        options: Array.from({ length: n }, (_, i) => ({
            key: `bz_${String(i)}`,
            label: `Biz ${String(i)}`,
        })),
        selectedId: "bz_0",
        choose: vi.fn(),
        busy: false,
        error: null,
    });
    const within = (value: ReturnType<typeof picker> | null) => ({
        wrapper: ({ children }: { children: ReactNode }) =>
            createElement(BusinessSwitchProvider, { value }, children),
    });

    it("offers the picker only to someone on more than one team", () => {
        expect(renderHook(() => useBusinessSwitch(), within(picker(1))).result.current).toBeNull();
        expect(renderHook(() => useBusinessSwitch(), within(null)).result.current).toBeNull();
        const two = picker(2);
        expect(renderHook(() => useBusinessSwitch(), within(two)).result.current).toBe(two);
    });

    it("tells the open business from the viewer's others and from no business of theirs", () => {
        const two = picker(2);
        const { of, choose } = renderHook(() => useBusinessReach(), within(two)).result.current;
        expect([of("bz_0"), of(null), of("bz_1"), of("bz_9")]).toEqual([
            "open",
            "open",
            "other",
            "none",
        ]);
        choose("bz_1");
        expect(two.choose).toHaveBeenCalledWith("bz_1");
        const outside = renderHook(() => useBusinessReach(), within(null)).result.current;
        expect(outside.of("bz_1")).toBe("open");
        expect(() => {
            outside.choose("bz_1");
        }).not.toThrow();
    });
});
