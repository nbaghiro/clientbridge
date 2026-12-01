import { formatLongDate, formatMonthDay, readDate } from "../datetime";
import { formatList, formatPhone, formatRate, initials } from "../format";
import english from "../../locales/en-CA.json" with { type: "json" };
import { strings } from "../strings";
import { TAX_RATES } from "../taxRates";
import type {
    DocTotalLine,
    PrintedDoc,
    PrintedDocLabels,
    PrintedDocLine,
    PrintedDocTax,
} from "../ui";

type PrintedKind = PrintedDoc["kind"];

/** What a business prints at the top of its documents. */
export interface Letterhead {
    avatarUrl?: string | null;
    name: string;
    tagline: string | null;
    brandColor: string | null;
    email: string | null;
    gstHstNumber: string | null;
    qstNumber: string | null;
    address?: readonly string[];
    phone?: string | null;
}

export interface PostalParts {
    unit: string | null;
    street_number: string | null;
    street_name: string | null;
    city: string | null;
    province: string | null;
    postal_code: string | null;
}

/** A Canadian address as printed: "4-1250 Main St", then "Vancouver, BC, V6B 1A1". */
export function addressLines(a: PostalParts): string[] {
    const clean = (v: string | null): string => v?.trim() ?? "";
    const [unit, number, street] = [clean(a.unit), clean(a.street_number), clean(a.street_name)];
    const line =
        street === ""
            ? ""
            : number === ""
              ? street
              : unit === ""
                ? s.streetLine(number, street)
                : s.unitStreetLine(unit, number, street);
    const place = [a.city, a.province, a.postal_code].map(clean).filter((v) => v !== "");
    return [line, place.length === 0 ? "" : formatList(place, "unit")].filter((l) => l !== "");
}

/** The lines of an address from a public payload, which may leave out the parts not set. */
export function publicAddressLines(a: Partial<PostalParts> | undefined): string[] {
    return addressLines({
        unit: a?.unit ?? null,
        street_number: a?.street_number ?? null,
        street_name: a?.street_name ?? null,
        city: a?.city ?? null,
        province: a?.province ?? null,
        postal_code: a?.postal_code ?? null,
    });
}

const s = strings.printing;

const PRINT_LABELS: PrintedDocLabels = {
    get from() {
        return s.from;
    },
    get item() {
        return s.item;
    },
    get qty() {
        return s.qty;
    },
    get price() {
        return s.price;
    },
    get tax() {
        return s.tax;
    },
    get amount() {
        return s.amount;
    },
    get offered() {
        return s.optionalLine;
    },
    get taxSummary() {
        return s.taxSummary;
    },
    taxBase: s.taxBase,
    get howToPay() {
        return s.howToPay;
    },
    get scanToPay() {
        return s.scanToPay;
    },
    get paymentMethod() {
        return s.paymentMethod;
    },
    forSubject: s.forSubject,
    qtyTimes: strings.billing.qtyTimes,
};

export function registrationLine(gstHst: string | null, qst: string | null): string {
    const gst = gstHst ? s.gstNo(gstHst) : "";
    const quebec = qst ? s.qstNo(qst) : "";
    return gst !== "" && quebec !== "" ? s.registration(gst, quebec) : gst || quebec;
}

/** A document number as printed: "#1002", or "Draft" before it has one. */
export function docReference(number: string | null): string {
    return number === null ? s.draftNumber : s.reference(number);
}

const source: Readonly<Record<string, { message: string }>> = english;
const REASON_KEYS = Object.keys(source).filter((k) => k.startsWith("pos.desk.reasons."));

/** The member discount's reason as stored: English, so it reads the same in every locale. */
export const MEMBER_DISCOUNT_REASON = english["pos.desk.memberDiscount"].message;

/** A stored discount reason; one of the preset reasons, stored as English text, shows in the active locale. */
export function discountReason(stored: string | null | undefined): string | null {
    if (stored === null || stored === undefined || stored === "") return null;
    if (stored === MEMBER_DISCOUNT_REASON) return strings.pos.desk.memberDiscount;
    const preset = REASON_KEYS.findIndex((k) => source[k]?.message === stored);
    return preset === -1 ? stored : (strings.pos.desk.reasons[preset] ?? stored);
}

export interface DocDiscounts {
    lineCents: number;
    docCents: number;
    reason: string | null | undefined;
}

/** The rows that take a document from its items to its subtotal, shown only when something was taken off. */
export function discountTotals(subtotalCents: number, d: DocDiscounts): DocTotalLine[] {
    if (d.lineCents + d.docCents <= 0) return [];
    return [
        {
            key: "gross",
            label: strings.billing.itemsTotal,
            cents: subtotalCents + d.lineCents + d.docCents,
            kind: "subtotal",
        },
        ...(d.lineCents > 0
            ? [
                  {
                      key: "lineDisc",
                      label: strings.billing.lineDiscounts,
                      cents: d.lineCents,
                      kind: "credit" as const,
                  },
              ]
            : []),
        ...(d.docCents > 0
            ? [
                  {
                      key: "docDisc",
                      label: strings.billing.docDiscount,
                      cents: d.docCents,
                      kind: "credit" as const,
                      hint: discountReason(d.reason) ?? undefined,
                  },
              ]
            : []),
    ];
}

/** A sale's number as printed: "S-1044", or empty before it has one. */
export function saleNumber(n: number | null): string {
    return n === null ? "" : s.saleNumber(n);
}

/** A long date for a document ("October 14, 2026"). */
export function longDate(iso: string | null, zone: string): string {
    return iso === null ? "" : formatLongDate(readDate(iso, zone), zone);
}

export function shortDate(iso: string | null, zone: string): string {
    return iso === null ? "" : formatMonthDay(readDate(iso, zone), zone);
}

interface PrintSource {
    kind: PrintedKind;
    currency: string;
    number: string | null;
    // what an unnumbered document goes by instead of a number, such as a membership charge's plan
    reference?: string | null;
    partyName: string;
    meta: readonly { label: string; value: string }[];
    lines: readonly PrintedDocLine[];
    taxes: readonly PrintedDocTax[];
    totals: readonly DocTotalLine[];
    headline: { label: string; cents: number };
    payment?: PrintedDoc["payment"];
    stamp?: string | null;
    payUrl?: string | null;
    instructions?: readonly string[];
    message?: string | null;
}

const PARTY_LABEL: Record<PrintedKind, string> = {
    get invoice() {
        return s.billTo;
    },
    get estimate() {
        return s.preparedFor;
    },
    get receipt() {
        return s.receivedFrom;
    },
};

/** One printed document, the same model the in-app preview and the Connect pages draw. */
export function printedDoc(
    src: PrintSource,
    letterhead: Letterhead,
    fallbackColor: string,
): PrintedDoc {
    const title = s.kinds[src.kind];
    const named = src.reference ?? null;
    const reference = named ?? docReference(src.number);
    return {
        kind: src.kind,
        currency: src.currency,
        title,
        number: src.number ?? src.reference ?? s.draftNumber,
        reference,
        heading: named === null ? s.heading(title, reference) : s.headingFor(title, named),
        business: {
            name: letterhead.name,
            initials: initials(letterhead.name),
            avatarUrl: letterhead.avatarUrl ?? null,
            tagline: letterhead.tagline ?? "",
            brandColor: letterhead.brandColor ?? fallbackColor,
            address: letterhead.address ?? [],
            phone: formatPhone(letterhead.phone),
            email: letterhead.email ?? "",
            website: "",
            registration: registrationLine(letterhead.gstHstNumber, letterhead.qstNumber),
        },
        partyLabel: PARTY_LABEL[src.kind],
        partyName: src.partyName,
        meta: src.meta,
        lines: src.lines,
        taxes: src.taxes,
        totals: src.totals,
        headline: src.headline,
        payment: src.payment ?? null,
        stamp: src.stamp ?? null,
        payUrl: src.payUrl ?? null,
        instructions: src.instructions ?? [],
        message: src.message ?? null,
        footer: s.thanks,
        labels:
            src.kind === "estimate"
                ? { ...PRINT_LABELS, howToPay: s.howToAccept, scanToPay: s.scanToAccept }
                : PRINT_LABELS,
    };
}

/** The name Save as PDF offers for a printed document ("Birchbark-Pet-Studio-Invoice-1002"). */
export function printedTitle(doc: PrintedDoc): string {
    const business = doc.business.name.replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "");
    return business === ""
        ? s.fileTitleUnnamed(doc.title, doc.number)
        : s.fileTitle(business, doc.title, doc.number);
}

/** A tax's name from its jurisdiction code ("GST", "QST"). */
export function taxName(code: string): string {
    return strings.taxes.names[code] ?? code;
}

/** Taxes charged together: "GST + PST", or "GST 5% + PST 7%" from rate labels. */
export function taxList(labels: readonly string[]): string {
    const [first = "", ...rest] = labels;
    return rest.reduce((all, next) => strings.taxes.plus(all, next), first);
}

/** A tax and the rate it is printed with: "GST 5%", "QST 9.975%". */
export function taxRateLabel(code: string, rateBps: number): string {
    return strings.taxes.rate(taxName(code), ratePct(code, rateBps));
}

/** The rate a tax code is printed with ("5%", "9.975%"); the API rounds rates to whole basis points. */
export function ratePct(code: string, rateBps: number): string {
    const exact = TAX_RATES.find((r) => r.code === code && Math.round(r.ppm / 100) === rateBps);
    return formatRate(exact === undefined ? rateBps : exact.ppm / 100);
}
