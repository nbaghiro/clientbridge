import {
    createPublicReceiptClient,
    formatMoney,
    shortDate,
    strings,
    usePublicReceipt,
    formatParts,
    formatList,
    printedTitle,
    saleNumber,
    taxList,
    taxName,
} from "@clientbridge/app-core/public";
import { cssVar } from "@clientbridge/tokens";
import { Button, DocTotals, PrintedDocument, StatusPill, usePrintSheet } from "@clientbridge/ui";
import { useParams, useSearchParams } from "react-router-dom";

import { PublicDocument } from "../components/PublicDocument";
import { PublicStatus } from "../components/PublicStatus";
import { config } from "../config";

const receipts = createPublicReceiptClient(config.apiUrl);
const r = strings.publicReceipt;

/** A client's receipt for a desk sale: what was bought, tax per code, the tip and how it was paid. */
export function PublicReceipt() {
    const { token = "" } = useParams<{ token: string }>();
    const [query] = useSearchParams();
    const page = usePublicReceipt(receipts, token, query.get("visit"));
    const printing = usePrintSheet();
    const receipt = page.receipt;
    if (page.status === "loading") return <PublicStatus kind="loading" />;
    if (page.status === "not-found")
        return <PublicStatus kind="notFound" title={r.notFoundTitle} body={r.notFoundBody} />;
    const doc = page.printed(cssVar("accent"));
    if (page.status === "error" || receipt === null || doc === null)
        return <PublicStatus kind="error" title={r.errorTitle} body={r.errorBody} />;
    const paid = receipt.payments
        .filter((p) => p.kind !== "refund")
        .reduce((n, p) => n + p.amount_cents, 0);
    const status = r.status[receipt.status] ?? receipt.status;
    return (
        <PublicDocument
            brand={receipt.brand}
            businessName={receipt.business_name}
            contact={null}
            width="narrow"
            hero={
                <>
                    <StatusPill
                        status={status}
                        intent={receipt.status === "paid" ? "success" : "warning"}
                    />
                    <h1 className="mt-3 font-display text-3xl font-bold text-ink sm:text-4xl">
                        {r.title(receipt.business_name)}
                    </h1>
                    <p className="mt-2 text-sm text-ink-soft">
                        {formatParts([
                            shortDate(receipt.created_at, receipt.timezone),
                            receipt.client_name,
                        ])}
                    </p>
                </>
            }
        >
            <main className="mx-auto max-w-3xl px-4 sm:px-6">
                <article className="overflow-hidden rounded-2xl border border-line bg-surface shadow-card">
                    <div className="border-b border-line-soft bg-accent-weak px-6 py-5">
                        <div className="flex items-center justify-between gap-3">
                            <h2 className="text-xs font-semibold uppercase tracking-wide text-muted">
                                {formatParts([
                                    r.title(receipt.business_name),
                                    receipt.number !== null
                                        ? r.sale(saleNumber(receipt.number))
                                        : null,
                                ])}
                            </h2>
                            <StatusPill
                                status={status}
                                intent={receipt.status === "paid" ? "success" : "warning"}
                            />
                        </div>
                        <p className="mt-2 font-display text-4xl font-bold tabular-nums text-ink">
                            {formatMoney(paid, receipt.currency)}
                        </p>
                        <p className="mt-1 text-sm text-muted">
                            {formatParts([
                                shortDate(receipt.created_at, receipt.timezone),
                                receipt.client_name,
                            ])}
                        </p>
                        {receipt.served_by.length > 0 ? (
                            <p className="mt-0.5 text-sm text-muted">
                                {r.servedBy(formatList(receipt.served_by, "unit"))}
                            </p>
                        ) : null}
                    </div>
                    <ul className="divide-y divide-line-soft border-t border-line px-6">
                        {page.lines.map((l) => (
                            <li
                                key={l.id}
                                className="flex items-start justify-between gap-4 py-3 text-sm"
                            >
                                <div className="min-w-0">
                                    <p className="font-medium text-ink">{l.description}</p>
                                    <p className="mt-0.5 text-xs text-muted">
                                        {formatParts([
                                            l.quantity === 1
                                                ? null
                                                : strings.billing.qtyTimes(
                                                      l.quantity,
                                                      formatMoney(l.unitCents, receipt.currency),
                                                  ),
                                            taxList(l.taxCodes.map(taxName)),
                                        ])}
                                    </p>
                                </div>
                                <span className="font-medium tabular-nums text-ink">
                                    {formatMoney(l.amountCents, receipt.currency)}
                                </span>
                            </li>
                        ))}
                    </ul>
                    <div className="border-t border-line px-6 py-4">
                        <DocTotals
                            lines={page.totals}
                            currency={receipt.currency}
                            density="compact"
                        />
                        {page.businessLines.length > 0 ? (
                            <p className="mt-4 text-center text-xs text-muted">
                                {formatParts(page.businessLines)}
                            </p>
                        ) : null}
                    </div>
                    <div className="space-y-3 border-t border-dashed border-line bg-bg px-6 py-5 print:hidden">
                        <Button
                            variant="outline"
                            full
                            icon="printer"
                            onPress={() => {
                                printing.print(printedTitle(doc));
                            }}
                        >
                            {r.print}
                        </Button>
                        {page.taxNumbers.length > 0 ? (
                            <p className="text-center text-xs text-muted">
                                {formatParts(page.taxNumbers)}
                            </p>
                        ) : null}
                    </div>
                </article>
            </main>
            {printing.sheet(<PrintedDocument doc={doc} />)}
        </PublicDocument>
    );
}
