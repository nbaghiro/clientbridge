import {
    INBOX_FILTERS,
    type InboxSegmentKey,
    type InboxThread,
    type MessageDrafts,
    firstName,
    strings,
    useConversation,
    useInbox,
    resolveInboxTarget,
    useMarkThreadRead,
    useNewMessage,
    usePeoplePhotos,
    useThreadComposer,
    visibleInboxSegments,
    quickReplies,
    kindWord,
    useSubjectKind,
    openRecord,
} from "@clientbridge/app-core";
import { theme } from "@clientbridge/tokens/native";
import {
    Backdrop,
    Button,
    Choice,
    ConversationRow,
    Empty,
    IconButton,
    PageHeader,
    SheetHeader,
    MessageBubble,
    Modal,
    Notice,
    SearchField,
    SearchSelect,
    Tabs,
    TextField,
    useTabletLayout,
} from "@clientbridge/ui";
import type { BottomTabNavigationProp } from "@react-navigation/bottom-tabs";
import { type RouteProp, useNavigation, useRoute } from "@react-navigation/native";
import { useEffect, useRef, useState } from "react";
import { FlatList, ScrollView, StyleSheet, Text, View } from "react-native";

import { KeyboardRoom } from "../components/KeyboardRoom";
import { Loaded } from "../components/Loaded";
import { SuggestedReply, useSuggestedReply } from "../components/Proposals";
import { SplitView } from "../components/SplitView";
import { api } from "../lib/api";
import { useRole } from "../lib/auth";
import type { TabParamList } from "../navigation";
import { SafeAreaView } from "react-native-safe-area-context";

import { Broadcasts } from "./Broadcasts";
import { Contracts } from "./Contracts";
import { Forms } from "./Forms";
import { Reviews } from "./Reviews";

const c = theme.colors;
const s = strings.messaging;

export function InboxScreen() {
    const segments = visibleInboxSegments(useRole());
    const params = useRoute<RouteProp<TabParamList, "Inbox">>().params;
    const [segment, setSegment] = useState<InboxSegmentKey>(params?.segment ?? "messages");
    // held above the segments, so a draft waits while staff look at another one
    const inbox = useInbox();

    useEffect(() => {
        if (params?.segment !== undefined) setSegment(params.segment);
    }, [params?.segment, params?.request]);
    const current = segments.some((item) => item.key === segment) ? segment : "messages";

    return (
        <SafeAreaView style={styles.screen} edges={["top"]}>
            <Backdrop />
            <PageHeader style={styles.inboxTitle} title={strings.navigation.inbox} />
            {segments.length > 1 ? (
                <Tabs items={segments} active={current} onSelect={setSegment} />
            ) : null}
            {current === "reviews" ? (
                <Reviews />
            ) : current === "broadcasts" ? (
                <Broadcasts />
            ) : current === "forms" ? (
                <Forms />
            ) : current === "contracts" ? (
                <Contracts
                    linked={
                        params?.segment === "contracts" &&
                        params.open !== undefined &&
                        params.request !== undefined
                            ? { id: params.open, request: params.request }
                            : undefined
                    }
                />
            ) : (
                <Messages inbox={inbox} />
            )}
        </SafeAreaView>
    );
}

function Messages({ inbox }: { inbox: ReturnType<typeof useInbox> }) {
    const photos = usePeoplePhotos();
    const kind = useSubjectKind();
    const nav = useNavigation<BottomTabNavigationProp<TabParamList, "Inbox">>();
    const [openId, setOpenId] = useState<string | null>(null);
    const [composing, setComposing] = useState<string | null>(null);
    const [sentTo, setSentTo] = useState<string | null>(null);
    const params = useRoute<RouteProp<TabParamList, "Inbox">>().params;
    const handled = useRef<number | undefined>(undefined);
    const rows = useRef<FlatList<InboxThread>>(null);
    // a conversation opened from elsewhere may sit far down the list
    const reveal = useRef<string | null>(null);
    useEffect(() => {
        const request = params?.request;
        if (
            params?.segment !== "messages" ||
            request === undefined ||
            handled.current === request ||
            !inbox.load.hasData
        )
            return;
        handled.current = request;
        nav.setParams({
            request: undefined,
            create: undefined,
            open: undefined,
            threadId: undefined,
        });
        setSentTo(null);
        if (params.create !== undefined) {
            setOpenId(null);
            setComposing("");
            return;
        }
        const target = resolveInboxTarget(inbox.threads, {
            threadId: params.threadId,
            clientId: params.open,
        });
        reveal.current = target.threadId;
        setOpenId(target.threadId);
        setComposing(target.clientId);
    }, [params, inbox.load.hasData, inbox.threads, nav]);
    const open = inbox.threads.find((t) => t.id === openId) ?? null;
    const tablet = useTabletLayout();
    useEffect(() => {
        const id = reveal.current;
        if (!tablet || id === null) return;
        const index = inbox.filtered.findIndex((t) => t.id === id);
        if (index < 0) return;
        reveal.current = null;
        rows.current?.scrollToIndex({ index, viewPosition: 0.5 });
    }, [tablet, openId, inbox.filtered]);

    if (open !== null && !tablet)
        return (
            <ThreadView
                key={open.id}
                thread={open}
                drafts={inbox.drafts}
                onBack={() => {
                    setOpenId(null);
                }}
            />
        );

    const list = (
        <>
            <View style={styles.header}>
                <View style={styles.headRow}>
                    <Text style={styles.meta}>{s.unreadCount(inbox.unread)}</Text>
                    <Button
                        style={{ alignSelf: "center" }}
                        size="sm"
                        icon="edit"
                        onPress={() => {
                            // a conversation still on its way must not open over the new message
                            if (open === null) setOpenId(null);
                            setSentTo(null);
                            setComposing("");
                        }}
                    >
                        {s.newShort}
                    </Button>
                </View>
                <SearchField
                    value={inbox.q}
                    onChange={inbox.setQ}
                    placeholder={s.searchPlaceholder(kindWord(kind))}
                />
            </View>
            <Tabs
                variant="pill"
                items={INBOX_FILTERS}
                active={inbox.filter}
                onSelect={inbox.setFilter}
            />
            <Loaded flush load={inbox.load} loading={s.loading} failed={s.loadError} rows={6}>
                <FlatList
                    ref={rows}
                    style={styles.flex}
                    contentContainerStyle={styles.listContent}
                    data={inbox.filtered}
                    keyExtractor={(thread) => thread.id}
                    onScrollToIndexFailed={({ index, averageItemLength }) => {
                        rows.current?.scrollToOffset({ offset: index * averageItemLength });
                    }}
                    ListHeaderComponent={
                        sentTo === null ? null : (
                            <View style={styles.pad}>
                                <Notice tone="success">{s.sentNew(sentTo)}</Notice>
                            </View>
                        )
                    }
                    ListEmptyComponent={
                        <Empty
                            message={
                                inbox.threads.length === 0 ? s.noThreadsTitle : s.noThreadsFiltered
                            }
                            {...(inbox.threads.length === 0 ? { body: s.noThreadsBody } : {})}
                        />
                    }
                    renderItem={({ item: t }) => (
                        <ConversationRow
                            name={t.title}
                            src={photos.client(t.client_id)}
                            preview={t.last_body ?? ""}
                            at={t.ago}
                            unread={t.unread_count}
                            selected={tablet && t.id === openId}
                            tag={
                                t.textsOff
                                    ? { label: s.textsOffShort, intent: "danger" }
                                    : undefined
                            }
                            onPress={() => {
                                setOpenId(t.id);
                            }}
                        />
                    )}
                />
            </Loaded>
        </>
    );
    return (
        <View style={styles.screen}>
            {tablet ? (
                <SplitView
                    list={list}
                    detail={
                        open !== null ? (
                            <ThreadView key={open.id} thread={open} drafts={inbox.drafts} />
                        ) : null
                    }
                    icon="inbox"
                    placeholder={inbox.load.hasData ? s.selectThread : null}
                />
            ) : (
                list
            )}
            {composing !== null ? (
                <NewMessageSheet
                    clientId={composing}
                    onClose={() => {
                        setComposing(null);
                    }}
                    onSent={(sent) => {
                        setComposing(null);
                        const thread = inbox.threads.find((t) => t.client_id === sent.clientId);
                        if (thread === undefined) setSentTo(sent.name);
                        else {
                            reveal.current = thread.id;
                            setOpenId(thread.id);
                        }
                    }}
                />
            ) : null}
        </View>
    );
}

function ThreadView({
    thread,
    drafts,
    onBack,
}: {
    thread: InboxThread;
    drafts: MessageDrafts;
    onBack?: () => void;
}) {
    const conversation = useConversation(api, thread);
    const composer = useThreadComposer(api, thread.client_id, drafts);
    useMarkThreadRead(api, thread);
    const scroll = useRef<ScrollView>(null);
    const suggestion = useSuggestedReply(thread.id);
    const shownSuggestion = composer.smsBlocked ? undefined : suggestion;
    const newest = `${conversation.days.at(-1)?.items.at(-1)?.id ?? ""}:${shownSuggestion?.id ?? ""}`;
    const scrolledTo = useRef<string | null>(null);
    const atEnd = useRef(true);
    return (
        <KeyboardRoom>
            <View style={styles.threadHead}>
                {onBack !== undefined ? (
                    <IconButton icon="chevronLeft" label={s.back} onPress={onBack} />
                ) : null}
                <Text style={[styles.threadTitle, styles.flex]} numberOfLines={1}>
                    {thread.title}
                </Text>
                <Button
                    style={{ alignSelf: "center" }}
                    size="sm"
                    variant="outline"
                    onPress={() => {
                        openRecord("client", thread.client_id);
                    }}
                >
                    {s.details}
                </Button>
            </View>
            {thread.textsOff ? (
                <View style={styles.pad}>
                    <Notice tone="danger" banner>
                        {strings.common.twoSentences(
                            s.textsOffTitle(firstName(thread.title)),
                            s.textsOffBody,
                        )}
                    </Notice>
                </View>
            ) : null}
            <ScrollView
                ref={scroll}
                style={styles.flex}
                contentContainerStyle={styles.messages}
                scrollEventThrottle={100}
                onScroll={({ nativeEvent: { contentOffset, contentSize, layoutMeasurement } }) => {
                    atEnd.current =
                        contentOffset.y + layoutMeasurement.height >= contentSize.height - 24;
                }}
                // the keyboard takes half the conversation; its newest message stays in view
                onLayout={() => {
                    if (atEnd.current) scroll.current?.scrollToEnd({ animated: false });
                }}
                onContentSizeChange={() => {
                    if (scrolledTo.current === newest) return;
                    scrolledTo.current = newest;
                    scroll.current?.scrollToEnd({ animated: false });
                }}
            >
                {conversation.earlier.show ? (
                    <View style={styles.earlier}>
                        <View style={styles.earlierAction}>
                            <Button
                                size="sm"
                                variant="quiet"
                                busy={conversation.earlier.busy}
                                onPress={conversation.earlier.load}
                            >
                                {s.thread.showEarlier}
                            </Button>
                        </View>
                        {conversation.earlier.error !== null ? (
                            <Notice tone="danger">{conversation.earlier.error}</Notice>
                        ) : null}
                    </View>
                ) : null}
                {conversation.days.map((day) => (
                    <View key={day.label} style={styles.day}>
                        <Text style={styles.dayLabel}>{day.label}</Text>
                        {day.items.map((item) => (
                            <MessageBubble
                                key={item.id}
                                body={item.body}
                                direction={item.direction}
                                meta={item.meta}
                                failed={item.failed}
                            />
                        ))}
                    </View>
                ))}
                {shownSuggestion !== undefined ? (
                    <SuggestedReply reply={shownSuggestion} onUse={composer.setBody} />
                ) : null}
            </ScrollView>
            <View style={styles.composer}>
                {composer.smsBlocked ? null : (
                    // one row that scrolls sideways, so a small phone keeps its height for the thread
                    <ScrollView
                        horizontal
                        showsHorizontalScrollIndicator={false}
                        keyboardShouldPersistTaps="handled"
                    >
                        <Choice
                            label={s.quickReplies}
                            options={quickReplies()}
                            value={null}
                            onChange={composer.quickReply}
                            style={styles.quickReplies}
                        />
                    </ScrollView>
                )}
                <View style={styles.reply}>
                    <View style={styles.flex}>
                        <TextField
                            multiline
                            rows={2}
                            name={s.replyPlaceholder}
                            value={composer.body}
                            onChange={composer.setBody}
                            placeholder={s.replyPlaceholder}
                            disabled={composer.smsBlocked}
                        />
                    </View>
                    <Button
                        icon="send"
                        busy={composer.busy}
                        disabled={!composer.canSend}
                        onPress={composer.submit}
                    >
                        {s.send}
                    </Button>
                </View>
                {composer.error !== null ? <Notice tone="danger">{composer.error}</Notice> : null}
                {composer.segmentNote !== null ? (
                    <Notice tone="info">{composer.segmentNote}</Notice>
                ) : null}
                {composer.body.length > 0 ? (
                    <Text style={styles.meta}>
                        {s.smsCount(composer.segments.chars, composer.segments.segments)}
                    </Text>
                ) : null}
            </View>
        </KeyboardRoom>
    );
}

function NewMessageSheet({
    clientId,
    onClose,
    onSent,
}: {
    clientId: string;
    onClose: () => void;
    onSent: (sent: { clientId: string; name: string }) => void;
}) {
    const msg = useNewMessage(api, onSent, clientId);
    return (
        <Modal open size="xl" onClose={onClose}>
            <ScrollView contentContainerStyle={styles.gap} keyboardShouldPersistTaps="handled">
                <SheetHeader title={s.newMessageTitle} />
                <SearchSelect
                    label={s.clientLabel}
                    value={msg.clientId}
                    placeholder={s.chooseClient}
                    emptyLabel={s.noClientsYet}
                    options={msg.clients}
                    onChange={msg.setClientId}
                />
                {msg.smsBlocked ? <Notice tone="danger">{s.smsBlockedNew}</Notice> : null}
                <TextField
                    label={s.newMessageTitle}
                    multiline
                    rows={4}
                    value={msg.body}
                    onChange={msg.setBody}
                    placeholder={s.newMessagePlaceholder}
                    disabled={msg.smsBlocked}
                />
                {msg.error !== null ? <Notice tone="danger">{msg.error}</Notice> : null}
                {msg.segmentNote !== null ? <Notice tone="info">{msg.segmentNote}</Notice> : null}
                <View style={styles.headRow}>
                    <View style={styles.flex}>
                        <Button full variant="outline" onPress={onClose}>
                            {s.cancel}
                        </Button>
                    </View>
                    <View style={styles.flex}>
                        <Button full busy={msg.busy} disabled={msg.smsBlocked} onPress={msg.submit}>
                            {s.sendMessage}
                        </Button>
                    </View>
                </View>
            </ScrollView>
        </Modal>
    );
}

const styles = StyleSheet.create({
    earlier: { gap: 8 },
    earlierAction: { flexDirection: "row", justifyContent: "center" },
    inboxTitle: { paddingHorizontal: 20, paddingVertical: 8 },
    screen: { flex: 1 },
    flex: { flex: 1, minWidth: 0 },
    header: { paddingHorizontal: 16, paddingTop: 10, paddingBottom: 6, gap: 10 },
    headRow: {
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 10,
    },
    meta: { color: c.muted, fontFamily: theme.fonts.ui, fontSize: 13, lineHeight: 18 },
    pad: { paddingHorizontal: 16, paddingTop: 8 },
    listContent: {
        paddingBottom: 24,
        borderTopColor: c.borderSoft,
        borderTopWidth: StyleSheet.hairlineWidth,
    },
    threadHead: {
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingHorizontal: 12,
        paddingVertical: 8,
        borderBottomColor: c.border,
        borderBottomWidth: StyleSheet.hairlineWidth,
        backgroundColor: c.surface,
    },
    threadTitle: {
        color: c.ink,
        fontFamily: theme.fonts.ui,
        fontSize: theme.type.section,
        fontWeight: "700",
    },
    messages: { padding: 16, gap: 12 },
    day: { gap: 10 },
    dayLabel: {
        color: c.muted,
        fontFamily: theme.fonts.ui,
        fontSize: 11,
        fontWeight: "600",
        textAlign: "center",
        textTransform: "uppercase",
    },
    composer: {
        gap: 8,
        padding: 12,
        borderTopColor: c.border,
        borderTopWidth: StyleSheet.hairlineWidth,
        backgroundColor: c.surface,
    },
    gap: { gap: 12 },
    quickReplies: { flexWrap: "nowrap" },
    reply: { flexDirection: "row", alignItems: "flex-end", gap: 8 },
});
