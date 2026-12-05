import io
import zipfile
from calendar import monthrange
from dataclasses import dataclass
from datetime import UTC, date, datetime, time, timedelta
from decimal import ROUND_HALF_UP, Decimal
from zoneinfo import ZoneInfo

from sqlalchemy import ColumnElement, Select, case, func
from sqlalchemy.ext.asyncio import AsyncSession

from clientbridge.core import clock
from clientbridge.core.deps import Principal, assert_role
from clientbridge.core.errors import NotFound
from clientbridge.core.locale import locale_for, message
from clientbridge.core.scoping import scoped
from clientbridge.core.security import spreadsheet_csv
from clientbridge.core.zones import zone
from clientbridge.models.billing import Invoice, Line, Order
from clientbridge.models.business import Business, Staff, User
from clientbridge.models.catalog import Item
from clientbridge.models.ledger import Account, Entry
from clientbridge.models.payments import Payment
from clientbridge.schemas.reports import (
    DashboardSummary,
    ExportKind,
    GstHstReport,
    IncomeSummary,
    MonthNet,
    PayoutRow,
    ProvincialReport,
    ReportRate,
    ReportSummary,
    SalesByItemRow,
    StaffPayRow,
    T4APayee,
)
from clientbridge.services import ledger
from clientbridge.services.business import staff_name
from clientbridge.services.ledger import BUSINESS_CURRENCY
from clientbridge.services.lines import allocate
from clientbridge.services.tax import FAMILY_CODES, rates_on

_CASH = ("stripe", "bank", "cash")
_MONEY_BACK = ("payment", "refund", "dispute")


@dataclass(frozen=True)
class Received:
    refunds_cents: int
    net_cents: int
    by_method: dict[str, int]


def period_bounds(start: date, end: date, tz: ZoneInfo) -> tuple[datetime, datetime]:
    """The [start, end] local days as UTC instants: start included, the day after end excluded."""
    return (
        datetime.combine(start, time.min, tzinfo=tz).astimezone(UTC),
        datetime.combine(end + timedelta(days=1), time.min, tzinfo=tz).astimezone(UTC),
    )


def csv_name(kind: ExportKind, start: date, end: date) -> str:
    """A report's file name, the same in a single download and in the ZIP."""
    return f"t4a-{end.year}.csv" if kind == "t4a" else f"{kind}-{start}-to-{end}.csv"


_PERIOD_MONTHS = {"monthly": 1, "quarterly": 3, "annual": 12}


def add_months(day: date, months: int) -> date:
    """The first of the month `months` after day's month."""
    month = day.month - 1 + months
    return date(day.year + month // 12, month % 12 + 1, 1)


def month_end(day: date) -> date:
    return date(day.year, day.month, monthrange(day.year, day.month)[1])


def period_of(day: date, frequency: str) -> tuple[date, date]:
    """The filing period that contains `day` under a monthly, quarterly or annual frequency."""
    months = _PERIOD_MONTHS[frequency]
    first = date(day.year, (day.month - 1) // months * months + 1, 1)
    return first, month_end(add_months(first, months - 1))


def due_date(end: date, frequency: str) -> date:
    """A return is due at the end of the month after the period (three months for annual)."""
    return month_end(add_months(end, 3 if frequency == "annual" else 1))


class ReportService:
    """Read-only CRA-filing aggregates (income, GST/HST, T4A) for owners and admins."""

    def __init__(self, db: AsyncSession, principal: Principal) -> None:
        assert_role(principal, "owner", "admin", message="only an owner or admin can view reports")
        self.db = db
        self.principal = principal
        self.biz = principal.business_id

    async def _business(self) -> Business:
        business = await self.db.get(Business, self.biz)
        if business is None:
            raise NotFound("business not found")
        return business

    async def _locale(self) -> str:
        user = await self.db.get(User, self.principal.user_id)
        return locale_for(business=await self._business(), user=user)

    async def income_summary_between(self, lo: datetime, hi: datetime) -> Received:
        rows = await self.db.execute(
            self._legs(Account.category.in_(_CASH), Entry.event.in_(_MONEY_BACK), lo, hi)
            .with_only_columns(Entry.event, Payment.method, func.sum(Entry.amount_cents))
            .join(Payment, Payment.id == Entry.source_id)
            .group_by(Entry.event, Payment.method)
        )
        refunds = 0
        by_method: dict[str, int] = {}
        for event, method, cents in rows.tuples().all():
            if event != "payment":
                refunds -= int(cents)
            by_method[method] = by_method.get(method, 0) + int(cents)
        return Received(
            refunds_cents=refunds, net_cents=sum(by_method.values()), by_method=by_method
        )

    async def gst_hst_return(self, start: date, end: date) -> GstHstReport:
        business = await self._business()
        lo, hi = period_bounds(start, end, zone(business.timezone))
        tax = await self._tax_by_code(lo, hi)
        return GstHstReport(
            tax_collected_cents=tax.get("GST", 0) + tax.get("HST", 0),
            pst_cents=tax.get("PST", 0) + tax.get("RST", 0),
            qst_cents=tax.get("QST", 0),
            taxable_sales_cents=await self.taxable_sales(lo, hi),
            gst_hst_number=business.gst_hst_number,
        )

    async def taxable_sales(self, lo: datetime, hi: datetime) -> int:
        """Sales before tax booked in the window (GST/HST line 101)."""
        sales = await self.db.execute(
            self._legs(
                Account.category.in_(("revenue", "deferred")),
                # a gift card is sold untaxed, so its sale counts when it pays for something
                Entry.event.in_(
                    ("invoice", "payment", "redemption", "refund", "dispute", "forfeit", "reversal")
                ),
                lo,
                hi,
            ).with_only_columns(func.coalesce(func.sum(Entry.amount_cents), 0))
        )
        return -int(sales.scalar_one())

    def _legs(
        self,
        account: ColumnElement[bool],
        entry: ColumnElement[bool] | None,
        lo: datetime,
        hi: datetime,
    ) -> Select[tuple[Entry]]:
        stmt = (
            scoped(Entry, self.biz)
            .join(Account, Account.id == Entry.account_id)
            .where(
                account,
                Entry.currency == BUSINESS_CURRENCY,
                Entry.occurred_at >= lo,
                Entry.occurred_at < hi,
            )
        )
        return stmt if entry is None else stmt.where(entry)

    async def sales_by_item(self, start: date, end: date) -> list[SalesByItemRow]:
        """Catalog lines on sales paid in the period, and what refunds in the period gave back."""
        lo, hi = period_bounds(start, end, zone((await self._business()).timezone))
        sold: dict[str, tuple[Decimal, int, int]] = {}
        for fk, parent, status, at in (
            (Line.order_id, Order, ledger.order_status_expr(), ledger.order_paid_at_expr()),
            (Line.invoice_id, Invoice, ledger.invoice_status_expr(), Invoice.issued_at),
        ):
            rows = await self.db.execute(
                scoped(Line, self.biz)
                .with_only_columns(
                    Line.item_id,
                    func.sum(Line.quantity),
                    func.sum(Line.amount_cents),
                    func.sum(Line.tax_amount_cents),
                )
                .join(parent, parent.id == fk)
                .where(
                    Line.item_id.isnot(None),
                    status.in_(("paid", "refunded")),
                    at >= lo,
                    at < hi,
                )
                .group_by(Line.item_id)
            )
            for item_id, quantity, amount, tax in rows.tuples().all():
                assert item_id is not None
                units, sales, taxed = sold.get(item_id, (Decimal(0), 0, 0))
                sold[item_id] = (units + Decimal(str(quantity)), sales + amount, taxed + tax)
        refunded = await self._refunded_by_item(lo, hi)
        shown = sold.keys() | {item_id for item_id, cents in refunded.items() if cents}
        if not shown:
            return []
        items = await self.db.execute(scoped(Item, self.biz).where(Item.id.in_(shown)))
        names = {item.id: (item.name, item.kind) for item in items.scalars().all()}
        out: list[SalesByItemRow] = []
        for item_id in shown:
            units, sales, taxed = sold.get(item_id, (Decimal(0), 0, 0))
            out.append(
                SalesByItemRow(
                    item_id=item_id,
                    name=names[item_id][0],
                    kind=names[item_id][1],
                    quantity=float(units),
                    sales_cents=sales,
                    tax_cents=taxed,
                    refunded_cents=refunded.get(item_id, 0),
                )
            )
        return sorted(out, key=lambda r: (-r.sales_cents, r.name, r.item_id))

    async def _refunded_by_item(self, lo: datetime, hi: datetime) -> dict[str, int]:
        """Revenue that refunds and lost disputes in the window gave back, split over the lines."""
        back = await self._given_back(Account.category == "revenue", lo, hi)
        if not back:
            return {}
        lines: dict[str, list[tuple[str | None, int]]] = {}
        for fk in (Line.order_id, Line.invoice_id):
            rows = await self.db.execute(
                scoped(Line, self.biz)
                .with_only_columns(fk, Line.item_id, Line.amount_cents)
                .where(fk.in_(back))
                .order_by(Line.position, Line.id)
            )
            for parent, item_id, cents in rows.tuples().all():
                lines.setdefault(str(parent), []).append((item_id, cents))
        refunded: dict[str, int] = {}
        for subject, (before, by_end) in back.items():
            parts = lines.get(subject, [])
            weights = [max(cents, 0) for _, cents in parts]
            # each window takes the running split at its end less the one at its start
            for (item_id, _), then, now in zip(
                parts, _split(before, weights), _split(by_end, weights), strict=True
            ):
                if item_id is not None:
                    refunded[item_id] = refunded.get(item_id, 0) + now - then
        return refunded

    async def _given_back(
        self, account: ColumnElement[bool], lo: datetime, hi: datetime
    ) -> dict[str, tuple[int, int]]:
        """Per sale with money back in the window: what went back before it, and by its end."""
        before = func.sum(case((Entry.occurred_at < lo, Entry.amount_cents), else_=0))
        rows = await self.db.execute(
            scoped(Entry, self.biz)
            .join(Account, Account.id == Entry.account_id)
            .with_only_columns(Entry.subject_id, before, func.sum(Entry.amount_cents))
            .where(
                account,
                Entry.currency == BUSINESS_CURRENCY,
                Entry.event.in_(("refund", "dispute")),
                Entry.subject_type.in_(("invoice", "order")),
                Entry.occurred_at < hi,
            )
            .group_by(Entry.subject_id)
            .having(func.bool_or(Entry.occurred_at >= lo))
        )
        return {str(subject): (int(a), int(b)) for subject, a, b in rows.tuples().all()}

    async def sales_by_item_csv(self, start: date, end: date) -> str:
        locale = await self._locale()
        return spreadsheet_csv(
            [
                message(locale, "report_csv.item"),
                message(locale, "report_csv.kind"),
                message(locale, "report_csv.quantity"),
                message(locale, "report_csv.sales_cents"),
                message(locale, "report_csv.tax_cents"),
                message(locale, "report_csv.refunded_cents"),
            ],
            [
                [
                    r.name,
                    r.kind,
                    int(r.quantity) if r.quantity.is_integer() else r.quantity,
                    r.sales_cents,
                    r.tax_cents,
                    r.refunded_cents,
                ]
                for r in await self.sales_by_item(start, end)
            ],
        )

    async def income_csv(self, start: date, end: date) -> str:
        """The income report as the screen shows it, then what clients paid by method."""
        lo, hi = period_bounds(start, end, zone((await self._business()).timezone))
        income = await self._income(lo, hi, await self._tax_by_code(lo, hi))
        locale = await self._locale()
        return spreadsheet_csv(
            [message(locale, "report_csv.metric"), message(locale, "report_csv.amount_cents")],
            [
                [message(locale, "report_csv.sales"), income.sales_cents],
                [message(locale, "report_csv.refunds"), income.refunds_cents],
                [message(locale, "report_csv.net_sales"), income.net_cents],
                *(
                    [message(locale, "report_csv.tax", code=code), cents]
                    for code, cents in income.tax_by_code.items()
                ),
                [
                    message(locale, "report_csv.sales_with_tax"),
                    income.net_cents + sum(income.tax_by_code.values()),
                ],
                [message(locale, "report_csv.tips"), income.tips_cents],
                [message(locale, "report_csv.received"), income.received_cents],
                *(
                    [message(locale, "report_csv.by_method", method=method), cents]
                    for method, cents in income.by_method.items()
                ),
            ],
        )

    async def gst_hst_csv(self, start: date, end: date) -> str:
        report = await self.gst_hst_return(start, end)
        locale = await self._locale()
        return spreadsheet_csv(
            [
                message(locale, "report_csv.tax_collected_cents"),
                message(locale, "report_csv.pst_cents"),
                message(locale, "report_csv.qst_cents"),
                message(locale, "report_csv.taxable_sales_cents"),
                message(locale, "report_csv.gst_hst_number"),
            ],
            [
                [
                    report.tax_collected_cents,
                    report.pst_cents,
                    report.qst_cents,
                    report.taxable_sales_cents,
                    report.gst_hst_number,
                ]
            ],
        )

    async def t4a_csv(self, year: int) -> str:
        locale = await self._locale()
        return spreadsheet_csv(
            [
                message(locale, "report_csv.staff_id"),
                message(locale, "report_csv.name"),
                message(locale, "report_csv.fees_cents"),
                message(locale, "report_csv.tips_cents"),
                message(locale, "report_csv.total_cents"),
            ],
            [
                [
                    row.staff_id,
                    row.name,
                    row.total_cents - row.tips_cents,
                    row.tips_cents,
                    row.total_cents,
                ]
                for row in await self.t4a_payees(year)
            ],
        )

    async def summary(self, start: date, end: date) -> ReportSummary:
        """Every report for one period in a single read, plus net sales by month."""
        business = await self._business()
        tz = zone(business.timezone)
        lo, hi = period_bounds(start, end, tz)
        # the period's own rates; a rate that changed within the period has no single value
        rates = rates_on(business.province, min(end, clock.today(tz)))
        opening = {r.jurisdiction: r.rate_bps for r in rates_on(business.province, start)}
        steady = {
            r.jurisdiction: r.rate_bps if opening.get(r.jurisdiction) == r.rate_bps else None
            for r in rates
        }
        provincial = next((r for r in rates if r.jurisdiction in FAMILY_CODES["provincial"]), None)
        tax = await self._tax_by_code(lo, hi)
        return ReportSummary(
            start=start,
            end=end,
            income=await self._income(lo, hi, tax),
            sales_by_item=await self.sales_by_item(start, end),
            gst_hst=await self.gst_hst_return(start, end),
            provincial=ProvincialReport(
                code=provincial.jurisdiction if provincial else None,
                rate_bps=steady[provincial.jurisdiction] if provincial else None,
                taxable_cents=await self.provincial_base(lo, hi) if provincial else 0,
                collected_cents=sum(tax.get(c, 0) for c in FAMILY_CODES["provincial"]),
                number=business.qst_number
                if provincial is not None and provincial.jurisdiction == "QST"
                else None,
            ),
            t4a_year=end.year,
            t4a=await self.t4a_payees(end.year),
            months=await self._months(end, tz),
            payouts=await self.payouts(lo, hi),
            staff_pay=len(await self.staff_payments(start, end)),
            rates=[ReportRate(code=code, rate_bps=bps) for code, bps in steady.items()],
        )

    async def _tax_by_code(self, lo: datetime, hi: datetime) -> dict[str, int]:
        rows = await self.db.execute(
            self._legs(Account.category == "tax", Entry.event != "remittance", lo, hi)
            .with_only_columns(Account.code, func.sum(Entry.amount_cents))
            .group_by(Account.code)
        )
        tax = {code: -int(cents) for code, cents in rows.tuples().all() if cents}
        # federal codes first, then provincial, each by code
        return dict(sorted(tax.items(), key=lambda t: (t[0] in FAMILY_CODES["provincial"], t[0])))

    async def _income(self, lo: datetime, hi: datetime, tax: dict[str, int]) -> IncomeSummary:
        is_refund = Entry.event.in_(("refund", "dispute"))
        revenue = await self.db.execute(
            self._legs(Account.category == "revenue", None, lo, hi)
            .with_only_columns(is_refund, func.sum(Entry.amount_cents))
            .group_by(is_refund)
        )
        net = refunds = 0
        for refund, cents in revenue.tuples().all():
            net -= int(cents)
            if refund:
                refunds += int(cents)
        tips = await self.db.execute(
            self._legs(
                Account.category == "payable", Entry.event == "tip", lo, hi
            ).with_only_columns(func.coalesce(func.sum(Entry.amount_cents), 0))
        )
        received = await self.income_summary_between(lo, hi)
        return IncomeSummary(
            sales_cents=net + refunds,
            refunds_cents=refunds,
            net_cents=net,
            tax_by_code=tax,
            tips_cents=-int(tips.scalar_one()),
            received_cents=received.net_cents,
            by_method={method: cents for method, cents in received.by_method.items() if cents},
        )

    async def provincial_base(self, lo: datetime, hi: datetime) -> int:
        """Lines that carried PST or QST, sold in the period less those refunded in it."""
        total = -await self._provincial_refunded(lo, hi)
        for fk, parent, status, at in (
            (Line.order_id, Order, ledger.order_status_expr(), ledger.order_paid_at_expr()),
            (Line.invoice_id, Invoice, ledger.invoice_status_expr(), Invoice.issued_at),
        ):
            value = await self.db.execute(
                scoped(Line, self.biz)
                .with_only_columns(func.coalesce(func.sum(Line.amount_cents), 0))
                .join(parent, parent.id == fk)
                .where(
                    Line.tax_class == "standard",
                    Line.tax_amount_cents > 0,
                    status.notin_(("draft", "void", "open")),
                    at >= lo,
                    at < hi,
                )
            )
            total += int(value.scalar_one())
        return total

    async def _provincial_refunded(self, lo: datetime, hi: datetime) -> int:
        """The provincial base that refunds and lost disputes in the window gave back."""
        provincial_tax = (Account.category == "tax") & Account.code.in_(FAMILY_CODES["provincial"])
        back = await self._given_back(provincial_tax, lo, hi)
        if not back:
            return 0
        charged = await self.db.execute(
            scoped(Entry, self.biz)
            .join(Account, Account.id == Entry.account_id)
            .with_only_columns(Entry.subject_id, func.sum(Entry.amount_cents))
            .where(
                provincial_tax,
                Entry.currency == BUSINESS_CURRENCY,
                Entry.event.in_(("invoice", "payment")),
                Entry.subject_id.in_(back),
            )
            .group_by(Entry.subject_id)
        )
        sold = {str(subject): -int(cents) for subject, cents in charged.tuples().all()}
        base: dict[str, int] = {}
        for fk in (Line.order_id, Line.invoice_id):
            lines = await self.db.execute(
                scoped(Line, self.biz)
                .with_only_columns(fk, func.sum(Line.amount_cents))
                .where(
                    fk.in_(back),
                    Line.tax_class == "standard",
                    Line.tax_amount_cents > 0,
                )
                .group_by(fk)
            )
            base.update({str(parent): int(cents) for parent, cents in lines.tuples().all()})

        def share(subject: str, cents: int) -> int:
            exact = Decimal(base.get(subject, 0)) * cents / sold[subject]
            return int(exact.quantize(Decimal(1), rounding=ROUND_HALF_UP))

        # the running share at the window's end less the one at its start, so windows add up
        return sum(
            share(subject, by_end) - share(subject, before)
            for subject, (before, by_end) in back.items()
            if sold.get(subject)
        )

    async def _months(self, end: date, tz: ZoneInfo) -> list[MonthNet]:
        lo, hi = period_bounds(date(end.year, 1, 1), end, tz)
        month = func.to_char(func.timezone(tz.key, Entry.occurred_at), "YYYY-MM")
        rows = await self.db.execute(
            self._legs(Account.category == "revenue", None, lo, hi)
            .with_only_columns(month, func.sum(Entry.amount_cents))
            .group_by(month)
        )
        net = {str(key): -int(cents) for key, cents in rows.tuples().all()}
        return [
            MonthNet(month=key, net_cents=net.get(key, 0))
            for key in (f"{end.year}-{m:02d}" for m in range(1, end.month + 1))
        ]

    async def payouts(self, lo: datetime, hi: datetime) -> list[PayoutRow]:
        rows = await self.db.execute(
            self._legs(Account.category == "bank", Entry.event == "payout", lo, hi)
            .with_only_columns(
                Entry.journal_id,
                Entry.ref,
                Entry.amount_cents,
                Entry.available_at,
                Entry.source_type,
                Entry.source_id,
            )
            .order_by(Entry.occurred_at.desc())
        )
        payouts = rows.tuples().all()
        failed = await self.db.execute(
            scoped(Entry, self.biz)
            .with_only_columns(Entry.ref)
            .where(Entry.ref.in_([f"{row[1]}:failed" for row in payouts]))
        )
        returned = set(failed.scalars().all())
        return [
            PayoutRow(
                id=journal_id,
                payout_id=source_id if source_type == "stripe_payout" else None,
                amount_cents=int(cents),
                arrival_at=arrival,
                status="failed" if f"{ref}:failed" in returned else "paid",
            )
            for journal_id, ref, cents, arrival, source_type, source_id in payouts
        ]

    async def export_zip(self, kinds: list[ExportKind], start: date, end: date) -> bytes:
        """One ZIP of CSVs, a file per chosen report, named for the period."""
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
            for kind in dict.fromkeys(kinds):
                zf.writestr(csv_name(kind, start, end), await self.csv(kind, start, end))
        return buf.getvalue()

    async def csv(self, kind: ExportKind, start: date, end: date) -> str:
        if kind == "income":
            return await self.income_csv(start, end)
        if kind == "sales-by-item":
            return await self.sales_by_item_csv(start, end)
        if kind == "gst-hst":
            return await self.gst_hst_csv(start, end)
        if kind == "pst":
            return await self.pst_csv(start, end)
        if kind == "t4a":
            return await self.t4a_csv(end.year)
        if kind == "staff-pay":
            return await self.staff_pay_csv(start, end)
        return await self.payouts_csv(start, end)

    async def staff_payments(
        self, start: date, end: date, run: str | None = None
    ) -> list[StaffPayRow]:
        """Each earning, tip and adjustment paid in the period; an undo nets out when it's made."""
        tz = zone((await self._business()).timezone)
        lo, hi = period_bounds(start, end, tz)
        if run is not None:
            # a run's later undos carry its id, so its CSV nets them out whenever they were made
            hi = datetime.max.replace(tzinfo=UTC)
        earnings = (
            scoped(Entry, self.biz)
            .with_only_columns(
                Entry.journal_id.label("id"),
                func.coalesce(Entry.meta["basis"].astext, Entry.event).label("basis"),
            )
            .where(Entry.owner_type == "staff", Entry.event.in_(("earning", "tip")))
            .distinct()
            .subquery()
        )
        stmt = (
            self._legs(
                (Account.category == "payable") & (Account.code == "approved"),
                Entry.event == "staff_payment",
                lo,
                hi,
            )
            .outerjoin(earnings, earnings.c.id == Entry.source_id)
            .with_only_columns(
                Entry.occurred_at,
                Account.owner_id,
                Entry.source_id,
                earnings.c.basis,
                Entry.meta["run"].astext,
                Entry.amount_cents,
            )
            .order_by(Entry.occurred_at, Entry.journal_id)
        )
        if run is not None:
            stmt = stmt.where(Entry.meta["run"].astext == run)
        found = (await self.db.execute(stmt)).tuples().all()
        names = await self.db.execute(
            scoped(Staff, self.biz)
            .with_only_columns(Staff.id, staff_name())
            .where(Staff.id.in_({row[1] for row in found}))
        )
        named = {staff_id: name for staff_id, name in names.tuples().all()}
        unnamed = message(await self._locale(), "report.unnamed_payee")
        return [
            StaffPayRow(
                paid_on=at.astimezone(tz).date(),
                staff_id=staff_id,
                name=named.get(staff_id) or unnamed,
                earning_id=earning_id or "",
                basis=kind or "",
                run=pay_run or "",
                amount_cents=cents,
            )
            for at, staff_id, earning_id, kind, pay_run, cents in found
        ]

    async def staff_pay_csv(self, start: date, end: date, run: str | None = None) -> str:
        locale = await self._locale()
        return spreadsheet_csv(
            [
                message(locale, "report_csv.paid_on"),
                message(locale, "report_csv.staff_id"),
                message(locale, "report_csv.name"),
                message(locale, "report_csv.earning_id"),
                message(locale, "report_csv.basis"),
                message(locale, "report_csv.run"),
                message(locale, "report_csv.amount_cents"),
            ],
            [
                [
                    row.paid_on.isoformat(),
                    row.staff_id,
                    row.name,
                    row.earning_id,
                    row.basis,
                    row.run,
                    row.amount_cents,
                ]
                for row in await self.staff_payments(start, end, run)
            ],
        )

    async def pst_csv(self, start: date, end: date) -> str:
        provincial = (await self.summary(start, end)).provincial
        locale = await self._locale()
        return spreadsheet_csv(
            [
                message(locale, "report_csv.code"),
                message(locale, "report_csv.rate_bps"),
                message(locale, "report_csv.taxable_sales_cents"),
                message(locale, "report_csv.collected_cents"),
                message(locale, "report_csv.number"),
            ],
            [
                [
                    provincial.code or "",
                    provincial.rate_bps or 0,
                    provincial.taxable_cents,
                    provincial.collected_cents,
                    provincial.number or "",
                ]
            ],
        )

    async def payouts_csv(self, start: date, end: date) -> str:
        lo, hi = period_bounds(start, end, zone((await self._business()).timezone))
        locale = await self._locale()
        return spreadsheet_csv(
            [
                message(locale, "report_csv.payout"),
                message(locale, "report_csv.arrival"),
                message(locale, "report_csv.amount_cents"),
                message(locale, "report_csv.status"),
            ],
            [
                [
                    p.payout_id or p.id,
                    p.arrival_at.date().isoformat() if p.arrival_at else "",
                    p.amount_cents,
                    p.status,
                ]
                for p in await self.payouts(lo, hi)
            ],
        )

    async def t4a_payees(self, year: int) -> list[T4APayee]:
        """What each member but the owner was paid in the calendar year, tips apart."""
        rows = await self.staff_payments(date(year, 1, 1), date(year, 12, 31))
        owners = await self.db.execute(
            scoped(Staff, self.biz).with_only_columns(Staff.id).where(Staff.role == "owner")
        )
        skip = set(owners.scalars().all())
        totals: dict[str, tuple[str, dict[str, int], int]] = {}
        for row in rows:
            if row.staff_id in skip:
                continue
            name, by_earning, tips = totals.get(row.staff_id, (row.name, {}, 0))
            by_earning[row.earning_id] = by_earning.get(row.earning_id, 0) + row.amount_cents
            totals[row.staff_id] = (
                name,
                by_earning,
                tips + (row.amount_cents if row.basis == "tip" else 0),
            )
        return [
            T4APayee(
                staff_id=staff_id,
                name=name,
                payments=sum(1 for cents in by_earning.values() if cents > 0),
                total_cents=sum(by_earning.values()),
                tips_cents=tips,
            )
            for staff_id, (name, by_earning, tips) in sorted(totals.items())
            if sum(by_earning.values())
        ]


class DashboardService:
    """Read-only money aggregates for the Today dashboard, for owners and admins."""

    def __init__(self, db: AsyncSession, principal: Principal) -> None:
        assert_role(principal, "owner", "admin", message="only an owner or admin can view reports")
        self.db = db
        self.principal = principal
        self.biz = principal.business_id

    async def summary(self) -> DashboardSummary:
        # deferred: remittances builds on this module's period helpers
        from clientbridge.services.remittances import RemittanceService

        business = await self.db.get(Business, self.biz)
        if business is None:
            raise NotFound("business not found")
        now = clock.now().astimezone(zone(business.timezone))
        day_start = now.replace(hour=0, minute=0, second=0, microsecond=0)
        received = await self.db.execute(
            scoped(Entry, self.biz)
            .with_only_columns(func.coalesce(func.sum(Entry.amount_cents), 0))
            .join_from(Entry, Account, Account.id == Entry.account_id)
            .where(
                Entry.currency == BUSINESS_CURRENCY,
                Account.category.in_(("stripe", "bank", "cash")),
                Entry.event.in_(_MONEY_BACK),
                ~ledger.orphaned(),
                Entry.occurred_at >= day_start,
            )
        )
        # an open dispute's receivable legs are the bank's case, not money a client owes
        disputed = await self.db.execute(
            scoped(Payment, self.biz)
            .with_only_columns(func.coalesce(func.sum(Entry.amount_cents), 0))
            .join_from(
                Payment, Entry, (Entry.source_type == "payment") & (Entry.source_id == Payment.id)
            )
            .join(Account, Account.id == Entry.account_id)
            .where(
                Payment.dispute_status.in_(("needs_response", "under_review")),
                Entry.event == "dispute",
                Account.category == "receivable",
                Account.currency == BUSINESS_CURRENCY,
            )
        )
        receivable = await ledger.account_total(self.db, self.biz, Account.category == "receivable")
        due = await RemittanceService(self.db, self.principal).next_due()
        return DashboardSummary(
            today_revenue_cents=int(received.scalar_one()),
            awaiting_payment_cents=receivable - int(disputed.scalar_one()),
            gst_hst_set_aside_cents=-await ledger.account_total(
                self.db, self.biz, Account.category == "tax"
            ),
            gst_hst_filing_due=due[0] if due else None,
            gst_hst_filing_due_cents=due[1] if due else 0,
        )


def _split(total: int, weights: list[int]) -> list[int]:
    sign = -1 if total < 0 else 1
    return [sign * part for part in allocate(abs(total), weights)]
