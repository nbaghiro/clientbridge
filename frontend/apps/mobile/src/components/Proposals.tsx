import {
    batchable,
    type Proposal,
    changeCard,
    strings,
    useApproveMany,
    useAssistantAvailable,
    useProposalReview,
    useProposals,
} from "@clientbridge/app-core";
import { theme } from "@clientbridge/tokens/native";
import {
    Button,
    ChangeCard,
    Checkbox,
    Icon,
    IconBadge,
    ListRow,
    Modal,
    Notice,
    Panel,
    SheetHeader,
    TextField,
} from "@clientbridge/ui";
import { useEffect, useState, useSyncExternalStore } from "react";
import { StyleSheet, Text, View } from "react-native";

import { api } from "../lib/api";
import { useOpenLink } from "../lib/links";
import { draftLabel } from "./Assistant";

const c = theme.colors;
const p = strings.proposals;
const TODAY = { kind: "today" } as const;

let shown: Proposal | null = null;
const listeners = new Set<() => void>();
const show = (next: Proposal | null): void => {
    shown = next;
    for (const listener of listeners) listener();
};
const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
};

/** Opens a proposal's review over whatever screen or record is showing. */
export function openProposal(proposal: Proposal): void {
    show(proposal);
}

/** Mounted once beside the task host: the review sheet a row opened, kept current from the replica. */
export function ProposalHost() {
    const opened = useSyncExternalStore(subscribe, () => shown);
    const available = useAssistantAvailable();
    const list = useProposals(TODAY);
    if (opened === null || !available) return null;
    // a proposal that went stale leaves the lists; the sheet keeps it, and approving says why it can't run
    const live =
        [...list.open, ...list.snoozed, ...list.approved].find((x) => x.id === opened.id) ?? opened;
    return (
        <ProposalSheet
            key={opened.id}
            proposal={live}
            onClose={() => {
                show(null);
            }}
        />
    );
}

function ProposalSheet({ proposal, onClose }: { proposal: Proposal; onClose: () => void }) {
    const review = useProposalReview(api, proposal);
    const openLink = useOpenLink();
    const [snoozing, setSnoozing] = useState(false);
    useEffect(() => {
        if (review.outcome !== null) onClose();
    }, [review.outcome, onClose]);
    const question = proposal.kind === "question";
    const editing = review.canEdit && !question;
    const card = changeCard(proposal, { editing });
    const live = proposal.status === "open";
    return (
        <Modal open onClose={onClose} size="xl">
            <SheetHeader
                title={proposal.title}
                onClose={onClose}
                closeLabel={strings.common.close}
            />
            <ChangeCard
                {...card}
                actions={
                    live ? (
                        <>
                            <Button
                                grow
                                style={styles.approve}
                                busy={review.busy}
                                disabled={!review.canApprove}
                                onPress={review.approve}
                            >
                                {review.approveLabel}
                            </Button>
                            <Button
                                variant="outline"
                                disabled={!review.canDismiss}
                                onPress={review.dismiss}
                            >
                                {p.dismiss}
                            </Button>
                            {proposal.kind === "chat" ? null : (
                                <Button
                                    variant="quiet"
                                    icon="clock"
                                    disabled={!review.canSnooze}
                                    onPress={() => {
                                        setSnoozing((now) => !now);
                                    }}
                                >
                                    {p.snooze}
                                </Button>
                            )}
                        </>
                    ) : undefined
                }
                footer={proposal.approvedBy ?? proposal.snoozeLabel ?? undefined}
            >
                {editing || (question && live) ? (
                    <TextField
                        label={question ? p.answerLabel : draftLabel(proposal)}
                        multiline
                        rows={question ? 3 : 5}
                        maxLength={review.maxLength}
                        hint={review.hint}
                        value={review.text}
                        onChange={review.setText}
                        disabled={review.busy}
                    />
                ) : null}
                {snoozing && live ? (
                    <View style={styles.choices}>
                        {review.snoozeChoices.map((choice) => (
                            <Button
                                key={choice.key}
                                size="sm"
                                variant="outline"
                                onPress={() => {
                                    review.snooze(choice.until);
                                }}
                            >
                                {choice.label}
                            </Button>
                        ))}
                    </View>
                ) : null}
                {review.note !== null ? <Notice tone="info">{review.note}</Notice> : null}
                {review.error !== null ? <Notice tone="danger">{review.error}</Notice> : null}
            </ChangeCard>
            {proposal.sources.length > 0 ? (
                <View style={styles.sources}>
                    <Text style={styles.head}>{p.sourcesTitle}</Text>
                    <Panel flush>
                        {proposal.sources.map((source, i) => (
                            <View key={source.key} style={i > 0 ? styles.divider : undefined}>
                                <ListRow
                                    density="compact"
                                    title={source.label}
                                    meta={<Icon name="chevron" size={15} color={c.muted} />}
                                    onPress={() => {
                                        onClose();
                                        openLink(source.target, source.refId);
                                    }}
                                />
                            </View>
                        ))}
                    </Panel>
                </View>
            ) : null}
        </Modal>
    );
}

function ProposalRow({ proposal, meta }: { proposal: Proposal; meta: string }) {
    return (
        <ListRow
            leading={<IconBadge icon={proposal.icon} intent={proposal.intent} size="sm" />}
            title={proposal.title}
            detail={proposal.detail}
            meta={<Text style={styles.meta}>{meta}</Text>}
            onPress={() => {
                openProposal(proposal);
            }}
        />
    );
}

/** Above Today's list: how many items the assistant prepared, and approving follow-ups together. */
export function PreparedHeader() {
    const list = useProposals(TODAY);
    const [batch, setBatch] = useState(false);
    // the batch sits beside the header, so it stays mounted to say how the approval went
    const sheet = batch ? (
        <ApproveMany
            proposals={list.open}
            onClose={() => {
                setBatch(false);
            }}
        />
    ) : null;
    const followUps = batchable(list.open);
    const head =
        list.open.length === 0 ? null : (
            <View style={[styles.preparedHead, styles.prepared]}>
                <Icon name="sparkle" size={15} color={c.muted} />
                <Text style={[styles.meta, styles.flex]}>{p.preparedCount(list.open.length)}</Text>
                {followUps.length > 1 ? (
                    <Button
                        size="sm"
                        variant="link"
                        onPress={() => {
                            setBatch(true);
                        }}
                    >
                        {p.approveMany}
                    </Button>
                ) : null}
            </View>
        );
    return (
        <>
            {sheet}
            {head}
        </>
    );
}

/** Under Today's list: snoozed work, each with the time it comes back. */
export function SnoozedProposals() {
    const snoozed = useProposals(TODAY).snoozed;
    if (snoozed.length === 0) return null;
    return (
        <View>
            <Text style={styles.head}>{p.snoozed}</Text>
            <Panel flush>
                {snoozed.map((x, i) => (
                    <View key={x.id} style={i > 0 ? styles.divider : undefined}>
                        <ProposalRow proposal={x} meta={x.snoozeLabel ?? ""} />
                    </View>
                ))}
            </Panel>
        </View>
    );
}

function ApproveMany({
    proposals,
    onClose,
}: {
    proposals: readonly Proposal[];
    onClose: () => void;
}) {
    const many = useApproveMany(api, proposals);
    const all = many.candidates.length > 0 && many.selected.size === many.candidates.length;
    return (
        <Modal open onClose={onClose} size="xl">
            <SheetHeader title={p.approveMany} onClose={onClose} />
            <Text style={styles.body}>{p.approveManyBody}</Text>
            <Panel flush>
                <View style={styles.checkRow}>
                    <Checkbox
                        label={p.selectAll}
                        value={all}
                        mixed={!all && many.selected.size > 0}
                        onChange={(on) => {
                            if (on) many.selectAll();
                            else many.clear();
                        }}
                    />
                </View>
                {many.candidates.map((x) => (
                    <View key={x.id} style={[styles.checkRow, styles.divider]}>
                        <Checkbox
                            label={strings.common.titleAndBody(x.title, x.detail)}
                            value={many.selected.has(x.id)}
                            onChange={() => {
                                many.toggle(x.id);
                            }}
                        />
                    </View>
                ))}
            </Panel>
            {many.summary !== null ? <Notice tone="success">{many.summary}</Notice> : null}
            {many.error !== null ? <Notice tone="danger">{many.error}</Notice> : null}
            <View style={styles.submit}>
                <Button
                    size="lg"
                    full
                    busy={many.busy}
                    disabled={!many.canApprove}
                    onPress={many.approve}
                >
                    {many.approveLabel}
                </Button>
            </View>
        </Modal>
    );
}

interface RecordScope {
    kind: "client" | "booking" | "invoice" | "payment";
    id: string;
}

/** A record's line: its open proposals to review and who approved past changes. */
export function RecordProposals({ scope }: { scope: RecordScope }) {
    const list = useProposals(scope);
    if (list.line === null && list.approved.length === 0) return null;
    return (
        <View style={styles.record}>
            {list.line !== null ? (
                <View style={styles.preparedHead}>
                    <Icon name="sparkle" size={15} color={c.muted} />
                    <Text style={styles.meta}>{list.line}</Text>
                </View>
            ) : null}
            {list.open.length > 0 ? (
                <Panel flush>
                    {list.open.map((x, i) => (
                        <View key={x.id} style={i > 0 ? styles.divider : undefined}>
                            <ProposalRow
                                proposal={x}
                                meta={x.kind === "question" ? p.answer : p.review}
                            />
                        </View>
                    ))}
                </Panel>
            ) : null}
            {list.approved.map((x) => (
                <Text key={x.id} style={styles.approved}>
                    {strings.common.labelColonValue(x.title, x.approvedBy ?? p.statusApproved)}
                </Text>
            ))}
        </View>
    );
}

export function useSuggestedReply(threadId: string): Proposal | undefined {
    return useProposals({ kind: "thread", id: threadId }).open.find(
        (x) => x.kind === "reply" || x.kind === "question",
    );
}

/** At the end of a thread: the prepared reply, which can be put in the composer or reviewed. */
export function SuggestedReply({
    reply,
    onUse,
}: {
    reply: Proposal;
    onUse: (text: string) => void;
}) {
    const draft = reply.draft;
    return (
        <View style={styles.suggested}>
            <View style={styles.preparedHead}>
                <Icon name="sparkle" size={15} color={c.muted} />
                <Text style={[styles.meta, styles.flex]}>
                    {reply.kind === "question" ? reply.title : p.suggestedReply}
                </Text>
            </View>
            <Text style={styles.draft} numberOfLines={4}>
                {reply.kind === "question" ? (reply.question ?? "") : (draft ?? "")}
            </Text>
            <View style={styles.choices}>
                {reply.kind === "reply" && draft !== null ? (
                    <Button
                        size="sm"
                        onPress={() => {
                            onUse(draft);
                        }}
                    >
                        {p.useReply}
                    </Button>
                ) : null}
                <Button
                    size="sm"
                    variant="outline"
                    onPress={() => {
                        openProposal(reply);
                    }}
                >
                    {reply.kind === "question" ? p.answer : p.review}
                </Button>
            </View>
        </View>
    );
}

const styles = StyleSheet.create({
    flex: { flex: 1 },
    // grow alone starts from no width, so on a small phone Approve was squeezed beside the others
    approve: { flexBasis: "auto" },
    choices: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
    sources: { marginTop: 18 },
    head: {
        color: c.muted,
        fontFamily: theme.fonts.ui,
        fontSize: 12,
        fontWeight: "700",
        letterSpacing: 0.5,
        textTransform: "uppercase",
        marginTop: 14,
        marginBottom: 8,
        marginLeft: 4,
    },
    divider: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: c.border },
    meta: { color: c.muted, fontFamily: theme.fonts.ui, fontSize: 13 },
    prepared: { marginBottom: 8 },
    preparedHead: { flexDirection: "row", alignItems: "center", gap: 6 },
    checkRow: { paddingHorizontal: 16, paddingVertical: 12 },
    submit: { marginTop: 18 },
    record: { gap: 8, marginBottom: 14 },
    approved: { color: c.muted, fontFamily: theme.fonts.ui, fontSize: 13, lineHeight: 18 },
    suggested: {
        gap: 8,
        padding: 12,
        borderRadius: theme.radius,
        backgroundColor: c.accentWeak,
    },
    body: {
        color: c.muted,
        fontFamily: theme.fonts.ui,
        fontSize: 13,
        lineHeight: 18,
        marginBottom: 12,
    },
    draft: { color: c.ink, fontFamily: theme.fonts.ui, fontSize: 14, lineHeight: 20 },
});
