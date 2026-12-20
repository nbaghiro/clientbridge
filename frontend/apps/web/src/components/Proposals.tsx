import {
    batchable,
    type Proposal,
    changeCard,
    strings,
    useApproveMany,
    useProposalReview,
    useProposals,
} from "@clientbridge/app-core";
import {
    ActionMenu,
    Button,
    ChangeCard,
    Checkbox,
    DetailSection,
    DetailView,
    IconBadge,
    ListRow,
    Modal,
    Notice,
    TextField,
} from "@clientbridge/ui";
import { useEffect, useState } from "react";

import { api } from "../lib/api";
import { useAssistantShell } from "../lib/assistant";
import { useOpenLink } from "../lib/links";

const s = strings.proposals;
const TODAY = { kind: "today" } as const;

interface RecordScope {
    kind: "client" | "booking" | "invoice" | "payment" | "thread";
    id: string;
}

/** Snooze's choices, tomorrow morning or next week, under one button. */
function SnoozeButton({
    choices,
    onSnooze,
    disabled,
}: {
    choices: readonly { key: string; label: string; until: Date }[];
    onSnooze: (until: Date) => void;
    disabled: boolean;
}) {
    const [open, setOpen] = useState(false);
    return (
        <div className="relative">
            <Button
                variant="outline"
                icon="clock"
                disabled={disabled}
                onPress={() => {
                    setOpen(!open);
                }}
            >
                {s.snooze}
            </Button>
            <ActionMenu
                open={open}
                onClose={() => {
                    setOpen(false);
                }}
                placement="above-end"
                title={s.snooze}
                items={choices.map((c) => ({ key: c.key, label: c.label, icon: "clock" }))}
                onSelect={(key) => {
                    setOpen(false);
                    const choice = choices.find((c) => c.key === key);
                    if (choice !== undefined) onSnooze(choice.until);
                }}
            />
        </div>
    );
}

/** Review one prepared change: why, its sources and the draft; approve, edit, dismiss or snooze. */
export function ProposalDrawer({
    proposalId,
    onClose,
}: {
    proposalId: string;
    onClose: () => void;
}) {
    const list = useProposals(TODAY);
    const openLink = useOpenLink();
    const found = [...list.open, ...list.snoozed].find((p) => p.id === proposalId) ?? null;
    const [seen, setSeen] = useState<Proposal | null>(found);
    if (found !== null && found !== seen) setSeen(found);
    // Gone from the replica while open here: someone replied, paid or decided it elsewhere.
    const proposal: Proposal | null =
        found ?? (seen === null ? null : { ...seen, stale: true, intent: "neutral" });
    const review = useProposalReview(api, proposal);
    const [editing, setEditing] = useState(false);
    useEffect(() => {
        if (review.outcome !== null) onClose();
    }, [review.outcome, onClose]);

    if (proposal === null) {
        return list.isLoading ? null : (
            <Modal flow framed={false} size="lg" onClose={onClose}>
                <DetailView open title={s.chatTitle} onClose={onClose}>
                    <Notice tone="info" banner>
                        {s.statusStale}
                    </Notice>
                </DetailView>
            </Modal>
        );
    }
    const question = proposal.kind === "question";
    const showEditor = review.canEdit && (question || editing);
    const card = changeCard(proposal, { editing: showEditor });
    return (
        <Modal flow framed={false} size="lg" onClose={onClose}>
            <DetailView
                open
                title={proposal.title}
                subtitle={proposal.snoozeLabel ?? undefined}
                leading={<IconBadge icon={proposal.icon} intent={proposal.intent} />}
                onClose={onClose}
                footer={
                    review.offline || review.error !== null ? (
                        <div className="space-y-2">
                            {review.offline ? <Notice tone="info">{review.note}</Notice> : null}
                            {review.error !== null ? (
                                <Notice tone="danger">{review.error}</Notice>
                            ) : null}
                        </div>
                    ) : undefined
                }
                actions={
                    <>
                        <Button
                            variant="quiet"
                            disabled={!review.canDismiss}
                            onPress={review.dismiss}
                        >
                            {s.dismiss}
                        </Button>
                        <SnoozeButton
                            choices={review.snoozeChoices}
                            onSnooze={review.snooze}
                            disabled={!review.canSnooze}
                        />
                        {review.canEdit && !question && !editing ? (
                            <Button
                                variant="outline"
                                icon="edit"
                                onPress={() => {
                                    setEditing(true);
                                }}
                            >
                                {s.edit}
                            </Button>
                        ) : null}
                        <Button
                            icon="check"
                            busy={review.busy}
                            disabled={!review.canApprove}
                            onPress={review.approve}
                        >
                            {review.approveLabel}
                        </Button>
                    </>
                }
            >
                <ChangeCard {...card}>
                    {showEditor ? (
                        <TextField
                            label={question ? s.answerLabel : s.draftLabel}
                            multiline
                            rows={question ? 3 : 5}
                            autoFocus
                            maxLength={review.maxLength}
                            hint={review.hint}
                            value={review.text}
                            onChange={review.setText}
                        />
                    ) : null}
                </ChangeCard>
                {proposal.sources.length > 0 ? (
                    <DetailSection title={s.sourcesTitle}>
                        <div className="flex flex-wrap gap-2">
                            {proposal.sources.map((source) => (
                                <Button
                                    key={source.key}
                                    size="sm"
                                    variant="outline"
                                    onPress={() => {
                                        onClose();
                                        openLink(source.target, source.refId);
                                    }}
                                >
                                    {source.label}
                                </Button>
                            ))}
                        </div>
                    </DetailSection>
                ) : null}
            </DetailView>
        </Modal>
    );
}

/** Approving several overdue follow-ups at once, each reminded once even after a double click. */
function ApproveFollowUps({
    proposals,
    onClose,
}: {
    proposals: readonly Proposal[];
    onClose: () => void;
}) {
    const many = useApproveMany(api, proposals);
    const all = many.candidates.length > 0 && many.selected.size === many.candidates.length;
    return (
        <Modal open onClose={onClose}>
            <h2 className="font-display text-lg font-bold text-ink">{s.approveMany}</h2>
            <p className="mt-1 text-sm text-muted">{s.approveManyBody}</p>
            <div className="mt-4 space-y-3">
                <Checkbox
                    label={s.selectAll}
                    value={all}
                    mixed={many.selected.size > 0 && !all}
                    onChange={(on) => {
                        if (on) many.selectAll();
                        else many.clear();
                    }}
                />
                <ul className="divide-y divide-line-soft rounded-md border border-line">
                    {many.candidates.map((p) => (
                        <li key={p.id} className="px-3 py-2.5">
                            <Checkbox
                                label={p.title}
                                value={many.selected.has(p.id)}
                                onChange={() => {
                                    many.toggle(p.id);
                                }}
                            />
                            <p className="ml-7 mt-0.5 text-xs text-muted">{p.detail}</p>
                        </li>
                    ))}
                </ul>
                {many.summary !== null ? <Notice tone="success">{many.summary}</Notice> : null}
                {many.error !== null ? <Notice tone="danger">{many.error}</Notice> : null}
                <div className="flex justify-end gap-2 pt-1">
                    <Button variant="quiet" onPress={onClose}>
                        {strings.common.close}
                    </Button>
                    <Button
                        icon="check"
                        busy={many.busy}
                        disabled={!many.canApprove}
                        onPress={many.approve}
                    >
                        {many.approveLabel}
                    </Button>
                </div>
            </div>
        </Modal>
    );
}

/** Under Today's list: approve several follow-ups, and what's snoozed with its time. */
export function PreparedExtras() {
    const shell = useAssistantShell();
    const list = useProposals(TODAY);
    const [batch, setBatch] = useState(false);
    const [showSnoozed, setShowSnoozed] = useState(false);
    const followUps = batchable(list.open);
    // the batch sits beside the extras, so it stays mounted to say how the approval went
    const dialog = batch ? (
        <ApproveFollowUps
            proposals={list.open}
            onClose={() => {
                setBatch(false);
            }}
        />
    ) : null;
    const extras =
        followUps.length < 2 && list.snoozed.length === 0 ? null : (
            <div className="border-t border-line-soft">
                <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5">
                    {list.snoozed.length > 0 ? (
                        <Button
                            size="sm"
                            variant="link"
                            icon={showSnoozed ? "chevronUp" : "chevronDown"}
                            onPress={() => {
                                setShowSnoozed(!showSnoozed);
                            }}
                        >
                            {strings.common.withCount(s.snoozed, list.snoozed.length)}
                        </Button>
                    ) : (
                        <span />
                    )}
                    {followUps.length >= 2 ? (
                        <Button
                            size="sm"
                            variant="outline"
                            icon="check"
                            onPress={() => {
                                setBatch(true);
                            }}
                        >
                            {s.approveMany}
                        </Button>
                    ) : null}
                </div>
                {showSnoozed ? (
                    <div className="divide-y divide-line-soft border-t border-line-soft">
                        {list.snoozed.map((p) => (
                            <ListRow
                                key={p.id}
                                density="compact"
                                leading={<IconBadge icon={p.icon} intent="neutral" size="sm" />}
                                title={p.title}
                                detail={p.snoozeLabel ?? undefined}
                                meta={
                                    <span className="text-xs font-medium text-accent">
                                        {s.review}
                                    </span>
                                }
                                onPress={() => {
                                    shell.review(p.id);
                                }}
                            />
                        ))}
                    </div>
                ) : null}
            </div>
        );
    return (
        <>
            {dialog}
            {extras}
        </>
    );
}

/** Above Inbox's composer: the reply the assistant prepared for this thread, or its question. */
export function SuggestedReply({
    threadId,
    onUse,
}: {
    threadId: string;
    onUse: (text: string) => void;
}) {
    const shell = useAssistantShell();
    const prepared = useProposals({ kind: "thread", id: threadId }).open[0];
    if (prepared === undefined) return null;
    const question = prepared.kind === "question";
    const draft = prepared.draft;
    return (
        <div className="border-t border-line bg-surface px-5 pt-3">
            <section
                aria-label={s.suggestedReply}
                className="rounded-md border border-accent-line bg-accent-weak/40 px-3 py-2.5"
            >
                <p className="text-xs font-semibold text-accent">
                    {question ? prepared.title : s.suggestedReply}
                </p>
                <p className="mt-1 whitespace-pre-wrap text-sm text-ink [overflow-wrap:anywhere]">
                    {question ? prepared.question : draft}
                </p>
                <div className="mt-2 flex flex-wrap items-center gap-2">
                    {!question && draft !== null && draft !== "" ? (
                        <Button
                            size="sm"
                            onPress={() => {
                                onUse(draft);
                            }}
                        >
                            {s.useReply}
                        </Button>
                    ) : null}
                    <Button
                        size="sm"
                        variant="outline"
                        onPress={() => {
                            shell.review(prepared.id);
                        }}
                    >
                        {question ? s.answer : s.review}
                    </Button>
                    <span className="ml-auto text-[11px] text-muted">{s.writtenByAssistant}</span>
                </div>
            </section>
        </div>
    );
}

/** On a record: its prepared changes to review, and who approved past ones. */
export function RecordProposals({ scope }: { scope: RecordScope }) {
    const shell = useAssistantShell();
    const list = useProposals(scope);
    if (list.open.length === 0 && list.approved.length === 0) return null;
    return (
        <DetailSection title={list.line ?? s.approvedTitle}>
            <div className="divide-y divide-line-soft rounded-md border border-line">
                {list.open.map((p) => (
                    <ListRow
                        key={p.id}
                        density="compact"
                        leading={<IconBadge icon={p.icon} intent={p.intent} size="sm" />}
                        title={p.title}
                        detail={p.detail}
                        meta={
                            <span className="text-xs font-medium text-accent">
                                {p.kind === "question" ? s.answer : s.review}
                            </span>
                        }
                        onPress={() => {
                            shell.review(p.id);
                        }}
                    />
                ))}
                {list.approved.map((p) => (
                    <ListRow
                        key={p.id}
                        density="compact"
                        leading={<IconBadge icon="check" intent="success" size="sm" />}
                        title={p.title}
                        detail={p.approvedBy ?? undefined}
                    />
                ))}
            </div>
        </DetailSection>
    );
}
