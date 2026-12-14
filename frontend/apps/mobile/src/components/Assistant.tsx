import {
    AssistantAvailableContext,
    type Proposal,
    type RecordLink,
    changeCard,
    isLive,
    strings,
    useAssistant,
    useAssistantAvailable,
    useAssistantSettings,
    useChat,
    useConversations,
    useMemories,
    useWrapUp,
} from "@clientbridge/app-core";
import { theme } from "@clientbridge/tokens/native";
import {
    Button,
    ChangeCard,
    Empty,
    Icon,
    IconButton,
    ListRow,
    Loading,
    MessageBubble,
    Meter,
    Modal,
    Notice,
    Panel,
    SheetHeader,
    TextField,
    Toggle,
} from "@clientbridge/ui";
import { type RouteProp, useNavigation, useRoute } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import { ExpoSpeechRecognitionModule, useSpeechRecognitionEvent } from "expo-speech-recognition";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { ScrollView, StyleSheet, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { api } from "../lib/api";
import { useUserId, useViewer } from "../lib/auth";
import { useOpenLink } from "../lib/links";
import type { RootStackParamList } from "../navigation";
import { KeyboardRoom } from "./KeyboardRoom";

const c = theme.colors;
const a = strings.assistant;

type Nav = NativeStackNavigationProp<RootStackParamList>;

/** Mounted once around the app: whether the assistant's surfaces and prepared work show. */
export function AssistantAvailability({ children }: { children: ReactNode }) {
    const assistant = useAssistant(api);
    return (
        <AssistantAvailableContext.Provider value={assistant.available}>
            {children}
        </AssistantAvailableContext.Provider>
    );
}

/** The Search row that asks the assistant, or opens the chat when nothing is typed yet. */
export function AskRow({ q }: { q: string }) {
    const available = useAssistantAvailable();
    const nav = useNavigation<Nav>();
    if (!available) return null;
    const question = q.trim();
    return (
        <Panel flush style={styles.card}>
            <ListRow
                density="compact"
                icon="sparkle"
                intent="accent"
                title={question === "" ? a.askTitle : question}
                detail={question === "" ? a.chat.placeholder : a.askTitle}
                onPress={() => {
                    nav.navigate("Assistant", question === "" ? {} : { question });
                }}
                meta={<Icon name="chevron" size={15} color={c.muted} />}
            />
        </Panel>
    );
}

/** "Ask about this" on a record: leaves the record and opens the chat about it. */
export function AskAbout({ record, onLeave }: { record: RecordLink; onLeave: () => void }) {
    const available = useAssistantAvailable();
    const nav = useNavigation<Nav>();
    if (!available) return null;
    return (
        <Button
            size="sm"
            variant="quiet"
            icon="sparkle"
            onPress={() => {
                onLeave();
                nav.navigate("Assistant", { record });
            }}
        >
            {a.askAboutThis}
        </Button>
    );
}

/** The editor is named after the step it edits: a text, a note or the bank's evidence. */
export function draftLabel(proposal: Proposal): string {
    const step = proposal.draftStep === null ? undefined : proposal.steps[proposal.draftStep];
    return step?.title ?? strings.proposals.draftLabel;
}

function ChatCard({
    proposal,
    busy,
    disabled,
    onApprove,
    onDismiss,
}: {
    proposal: Proposal;
    busy: boolean;
    disabled: boolean;
    onApprove: (text: string | undefined) => void;
    onDismiss: () => void;
}) {
    const [text, setText] = useState(proposal.draft ?? "");
    const live = isLive(proposal);
    const editing = live && proposal.draftStep !== null;
    return (
        <ChangeCard
            {...changeCard(proposal, { editing })}
            actions={
                live ? (
                    <>
                        <Button
                            grow
                            busy={busy}
                            disabled={disabled}
                            onPress={() => {
                                onApprove(editing ? text : undefined);
                            }}
                        >
                            {strings.proposals.approve}
                        </Button>
                        <Button variant="outline" disabled={disabled} onPress={onDismiss}>
                            {strings.proposals.dismiss}
                        </Button>
                    </>
                ) : undefined
            }
        >
            {editing ? (
                <TextField
                    label={draftLabel(proposal)}
                    multiline
                    rows={4}
                    value={text}
                    onChange={setText}
                    disabled={busy}
                />
            ) : null}
        </ChangeCard>
    );
}

/** The full-screen chat, opened from Search or a record's "Ask about this". */
export function AssistantScreen() {
    const route = useRoute<RouteProp<RootStackParamList, "Assistant">>();
    const params = route.params ?? {};
    const nav = useNavigation<Nav>();
    const openLink = useOpenLink();
    const userId = useUserId() ?? "";
    const chat = useChat(api, api.authFetchFor(userId), { record: params.record ?? null });
    const [sheet, setSheet] = useState<"history" | "memories" | null>(null);
    const scroll = useRef<ScrollView>(null);
    const asked = useRef(false);
    const first = params.question;
    useEffect(() => {
        if (asked.current || first === undefined) return;
        asked.current = true;
        chat.ask(first);
    }, [first, chat]);
    const lost = chat.error === a.chat.connectionLost;
    return (
        <SafeAreaView style={styles.screen} edges={["top", "bottom"]}>
            <KeyboardRoom>
                <View style={styles.top}>
                    <IconButton
                        icon="chevronLeft"
                        label={strings.common.close}
                        onPress={() => {
                            nav.goBack();
                        }}
                    />
                    <Text style={styles.title} accessibilityRole="header" numberOfLines={1}>
                        {a.title}
                    </Text>
                    <IconButton
                        icon="history"
                        label={a.tabs.history}
                        onPress={() => {
                            setSheet("history");
                        }}
                    />
                    <IconButton
                        icon="pushpin"
                        label={a.tabs.memories}
                        onPress={() => {
                            setSheet("memories");
                        }}
                    />
                    <IconButton
                        icon="plus"
                        label={a.chat.newConversation}
                        disabled={chat.running}
                        onPress={chat.restart}
                    />
                </View>
                <ScrollView
                    ref={scroll}
                    style={styles.flex}
                    contentContainerStyle={styles.thread}
                    keyboardShouldPersistTaps="handled"
                    onContentSizeChange={() => {
                        scroll.current?.scrollToEnd({ animated: true });
                    }}
                >
                    {chat.suggestions.length > 0 ? (
                        <View style={styles.suggestions}>
                            {chat.suggestions.map((s) => (
                                <Button
                                    key={s}
                                    size="sm"
                                    variant="outline"
                                    disabled={chat.offline}
                                    onPress={() => {
                                        chat.ask(s);
                                    }}
                                >
                                    {s}
                                </Button>
                            ))}
                        </View>
                    ) : null}
                    {chat.entries.map((entry) => {
                        switch (entry.kind) {
                            case "question":
                                return (
                                    <MessageBubble
                                        key={entry.key}
                                        body={entry.text}
                                        direction="out"
                                    />
                                );
                            case "answer":
                                return (
                                    <MessageBubble
                                        key={entry.key}
                                        body={entry.text}
                                        direction="in"
                                        meta={entry.label}
                                    />
                                );
                            case "tool": {
                                const link = entry.link;
                                return (
                                    <ListRow
                                        key={entry.key}
                                        density="compact"
                                        icon={
                                            entry.state === "running"
                                                ? "clock"
                                                : entry.state === "refused"
                                                  ? "alert"
                                                  : "check"
                                        }
                                        intent={entry.state === "refused" ? "warning" : "neutral"}
                                        title={entry.label}
                                        detail={entry.detail ?? link?.label}
                                        meta={
                                            link === null ? undefined : (
                                                <Icon name="chevron" size={15} color={c.muted} />
                                            )
                                        }
                                        onPress={
                                            link === null
                                                ? undefined
                                                : () => {
                                                      openLink(link.target, link.refId);
                                                  }
                                        }
                                    />
                                );
                            }
                            case "card":
                                return (
                                    <ChatCard
                                        key={entry.key}
                                        proposal={entry.proposal}
                                        busy={chat.cardBusy === entry.proposal.id}
                                        disabled={
                                            chat.cardBusy !== null || chat.running || chat.offline
                                        }
                                        onApprove={(text) => {
                                            chat.approve(entry.proposal.id, text);
                                        }}
                                        onDismiss={() => {
                                            chat.dismiss(entry.proposal.id);
                                        }}
                                    />
                                );
                            case "notice":
                                return (
                                    <Notice
                                        key={entry.key}
                                        tone={entry.intent === "neutral" ? "info" : "danger"}
                                        banner
                                    >
                                        {entry.text}
                                    </Notice>
                                );
                        }
                    })}
                    {chat.running && !chat.stopping ? <Loading inline /> : null}
                </ScrollView>
                <View style={styles.composer}>
                    {chat.error !== null ? <Notice tone="danger">{chat.error}</Notice> : null}
                    {lost ? (
                        <Button size="sm" variant="outline" onPress={chat.reconnect}>
                            {a.chat.reconnect}
                        </Button>
                    ) : null}
                    {chat.offline ? <Notice tone="info">{a.chat.offline}</Notice> : null}
                    <TextField
                        multiline
                        rows={2}
                        name={chat.placeholder}
                        placeholder={chat.placeholder}
                        value={chat.question}
                        onChange={chat.setQuestion}
                        disabled={chat.running}
                    />
                    <View style={styles.row}>
                        {chat.running ? (
                            <Button
                                variant="outline"
                                busy={chat.stopping}
                                onPress={chat.stop}
                                icon="x"
                            >
                                {chat.stopping ? a.chat.stopping : a.chat.stop}
                            </Button>
                        ) : (
                            <Button
                                icon="send"
                                disabled={!chat.canAsk}
                                onPress={() => {
                                    chat.ask();
                                }}
                            >
                                {a.chat.send}
                            </Button>
                        )}
                    </View>
                </View>
            </KeyboardRoom>
            {sheet === "history" ? (
                <History
                    onOpen={(id) => {
                        setSheet(null);
                        chat.open(id);
                    }}
                    onClose={() => {
                        setSheet(null);
                    }}
                />
            ) : null}
            {sheet === "memories" ? (
                <Modal
                    open
                    size="xl"
                    onClose={() => {
                        setSheet(null);
                    }}
                >
                    <SheetHeader
                        title={a.tabs.memories}
                        closeLabel={strings.common.done}
                        onClose={() => {
                            setSheet(null);
                        }}
                    />
                    <Memories />
                </Modal>
            ) : null}
        </SafeAreaView>
    );
}

function History({ onOpen, onClose }: { onOpen: (id: string) => void; onClose: () => void }) {
    const history = useConversations(api);
    return (
        <Modal open size="xl" onClose={onClose}>
            <SheetHeader
                title={a.tabs.history}
                closeLabel={strings.common.close}
                onClose={onClose}
            />
            {history.error !== null ? <Notice tone="danger">{history.error}</Notice> : null}
            {history.isLoading ? (
                <Loading />
            ) : history.items.length === 0 ? (
                <Empty icon="history" message={a.history.empty} />
            ) : (
                <Panel flush>
                    {history.items.map((item, i) => (
                        <View key={item.id} style={i > 0 ? styles.divider : undefined}>
                            <ListRow
                                title={item.title}
                                detail={item.when}
                                onPress={() => {
                                    onOpen(item.id);
                                }}
                                trailing={
                                    <IconButton
                                        icon="trash"
                                        label={a.history.deleteLabel(item.title)}
                                        disabled={history.busy}
                                        onPress={() => {
                                            history.remove(item.id);
                                        }}
                                    />
                                }
                            />
                        </View>
                    ))}
                </Panel>
            )}
        </Modal>
    );
}

function MemoryRow({
    text,
    canEdit,
    busy,
    onSave,
    onDelete,
}: {
    text: string;
    canEdit: boolean;
    busy: boolean;
    onSave: (text: string, done: () => void) => void;
    onDelete: () => void;
}) {
    const [draft, setDraft] = useState<string | null>(null);
    if (draft !== null) {
        return (
            <View style={styles.memoryEdit}>
                <TextField
                    label={a.memories.editLabel}
                    multiline
                    rows={2}
                    value={draft}
                    onChange={setDraft}
                    autoFocus
                />
                <View style={styles.row}>
                    <Button
                        size="sm"
                        variant="quiet"
                        onPress={() => {
                            setDraft(null);
                        }}
                    >
                        {strings.common.cancel}
                    </Button>
                    <Button
                        size="sm"
                        busy={busy}
                        onPress={() => {
                            onSave(draft, () => {
                                setDraft(null);
                            });
                        }}
                    >
                        {a.memories.save}
                    </Button>
                </View>
            </View>
        );
    }
    return (
        <ListRow
            density="compact"
            title={text}
            label={text}
            onPress={
                canEdit
                    ? () => {
                          setDraft(text);
                      }
                    : undefined
            }
            trailing={
                canEdit ? (
                    <IconButton
                        icon="trash"
                        size="sm"
                        label={a.memories.deleteLabel}
                        disabled={busy}
                        onPress={onDelete}
                    />
                ) : undefined
            }
        />
    );
}

function MemoryGroup({
    title,
    hint,
    example,
    count,
    items,
    canAdd,
    busy,
    maxLength,
    onAdd,
    onSave,
    onDelete,
}: {
    title: string;
    hint: string;
    example: string;
    count: string;
    items: readonly { id: string; text: string; canEdit: boolean }[];
    canAdd: boolean;
    busy: boolean;
    maxLength: number;
    onAdd: (text: string, done: () => void) => void;
    onSave: (id: string, text: string, done: () => void) => void;
    onDelete: (id: string) => void;
}) {
    const [text, setText] = useState("");
    return (
        <Panel
            flush
            title={title}
            subtitle={hint}
            actions={<Text style={styles.about}>{count}</Text>}
        >
            {items.length === 0 ? <Text style={styles.none}>{a.memories.none}</Text> : null}
            {items.map((m, i) => (
                <View key={m.id} style={i > 0 ? styles.divider : undefined}>
                    <MemoryRow
                        text={m.text}
                        canEdit={m.canEdit}
                        busy={busy}
                        onSave={(next, done) => {
                            onSave(m.id, next, done);
                        }}
                        onDelete={() => {
                            onDelete(m.id);
                        }}
                    />
                </View>
            ))}
            {canAdd ? (
                <View style={[styles.memoryEdit, styles.divider]}>
                    <TextField
                        label={a.memories.newLabel}
                        placeholder={example}
                        multiline
                        rows={2}
                        maxLength={maxLength}
                        value={text}
                        onChange={setText}
                    />
                    <View style={styles.row}>
                        <Button
                            size="sm"
                            icon="plus"
                            busy={busy}
                            disabled={text.trim() === ""}
                            onPress={() => {
                                onAdd(text, () => {
                                    setText("");
                                });
                            }}
                        >
                            {a.memories.add}
                        </Button>
                    </View>
                </View>
            ) : null}
        </Panel>
    );
}

/** What the assistant remembers: the business's memories and the person's own. */
function Memories() {
    const assistant = useAssistant(api);
    const memories = useMemories(api, useUserId(), useViewer(), assistant.businessId);
    return (
        <View style={styles.stack}>
            <MemoryGroup
                title={a.memories.businessTitle}
                hint={
                    memories.canEditBusiness
                        ? a.memories.businessHint
                        : a.memories.businessHintStaff
                }
                example={a.memories.businessExample}
                count={memories.businessCount}
                items={memories.business}
                canAdd={memories.canEditBusiness}
                busy={memories.busy}
                maxLength={memories.maxLength}
                onAdd={(text, done) => {
                    memories.add("business", text, done);
                }}
                onSave={memories.update}
                onDelete={memories.remove}
            />
            <MemoryGroup
                title={a.memories.personalTitle}
                hint={a.memories.personalHint}
                example={a.memories.personalExample}
                count={memories.personalCount}
                items={memories.personal}
                canAdd
                busy={memories.busy}
                maxLength={memories.maxLength}
                onAdd={(text, done) => {
                    memories.add("personal", text, done);
                }}
                onSave={memories.update}
                onDelete={memories.remove}
            />
            {memories.error !== null ? <Notice tone="danger">{memories.error}</Notice> : null}
        </View>
    );
}

/** The assistant's section in Business settings: the owner's switch, what's sent, the month's spend and memories. */
export function AssistantSettings() {
    const assistant = useAssistant(api);
    const settings = useAssistantSettings(api, useViewer(), assistant);
    if (!settings.offered) return null;
    return (
        <View style={styles.settings}>
            <Panel title={a.settings.title}>
                <View style={styles.stack}>
                    <Toggle
                        label={a.settings.switchLabel}
                        hint={settings.canTurnOn ? a.settings.switchHint : a.settings.ownerOnly}
                        value={settings.enabled}
                        onChange={settings.setEnabled}
                        disabled={!settings.canTurnOn || settings.busy}
                    />
                    {settings.error !== null ? (
                        <Notice tone="danger">{settings.error}</Notice>
                    ) : null}
                    {settings.about.map((line) => (
                        <Text key={line} style={styles.about}>
                            {line}
                        </Text>
                    ))}
                    {settings.spend !== null ? (
                        <Meter
                            value={Math.round(settings.spend.fraction * 100)}
                            max={100}
                            label={settings.spend.label}
                            detail={settings.spend.detail}
                            intent={settings.spend.intent}
                        />
                    ) : null}
                    {settings.spendError !== null ? (
                        <Notice tone="danger">{settings.spendError}</Notice>
                    ) : null}
                </View>
            </Panel>
            {settings.enabled ? <Memories /> : null}
        </View>
    );
}

const join = (...parts: string[]): string =>
    parts
        .map((part) => part.trim())
        .filter((part) => part !== "")
        .join(" ");

/** Dictation into the transcript: what the phone hears is added after what's already there. */
function useDictation(transcript: string, setTranscript: (text: string) => void) {
    const [listening, setListening] = useState(false);
    const [problem, setProblem] = useState<string | null>(null);
    const before = useRef("");
    const heard = useRef("");
    useSpeechRecognitionEvent("start", () => {
        setListening(true);
    });
    useSpeechRecognitionEvent("end", () => {
        setListening(false);
    });
    useSpeechRecognitionEvent("result", (event) => {
        const said = event.results[0]?.transcript ?? "";
        if (event.isFinal) {
            heard.current = join(heard.current, said);
            setTranscript(join(before.current, heard.current));
        } else {
            setTranscript(join(before.current, heard.current, said));
        }
    });
    useSpeechRecognitionEvent("error", (event) => {
        setListening(false);
        if (event.error === "not-allowed") setProblem(a.wrapUp.micDenied);
        else if (event.error !== "no-speech" && event.error !== "aborted")
            setProblem(a.wrapUp.unavailable);
    });
    return {
        listening,
        problem,
        start: () => {
            setProblem(null);
            if (!ExpoSpeechRecognitionModule.isRecognitionAvailable()) {
                setProblem(a.wrapUp.unavailable);
                return;
            }
            ExpoSpeechRecognitionModule.requestPermissionsAsync()
                .then((permission) => {
                    if (!permission.granted) {
                        setProblem(a.wrapUp.micDenied);
                        return;
                    }
                    before.current = transcript;
                    heard.current = "";
                    ExpoSpeechRecognitionModule.start({
                        interimResults: true,
                        continuous: true,
                        addsPunctuation: true,
                    });
                })
                .catch(() => {
                    setProblem(a.wrapUp.unavailable);
                });
        },
        stop: () => {
            ExpoSpeechRecognitionModule.stop();
        },
    };
}

/** "Wrap up by voice" on a checked-in visit, for its member and managers. */
export function WrapUpButton({ bookingId, onOpen }: { bookingId: string; onOpen: () => void }) {
    const wrap = useWrapUp(api, bookingId, useViewer(), useAssistantAvailable());
    if (!wrap.offered) return null;
    return (
        <Button variant="outline" icon="mic" full onPress={onOpen}>
            {a.wrapUp.title}
        </Button>
    );
}

/** The recorder: the phone transcribes, the person corrects the text, and it becomes one card to approve. */
export function WrapUpSheet({ bookingId, onClose }: { bookingId: string; onClose: () => void }) {
    const wrap = useWrapUp(api, bookingId, useViewer(), useAssistantAvailable());
    const dictation = useDictation(wrap.transcript, wrap.setTranscript);
    const review = wrap.review;
    useEffect(() => {
        if (review.outcome !== null) onClose();
    }, [review.outcome, onClose]);
    const card = wrap.card;
    return (
        <Modal open size="xl" onClose={onClose}>
            <SheetHeader title={a.wrapUp.title} onClose={onClose} />
            {card === null ? (
                <View style={styles.stack}>
                    <Text style={styles.about}>{a.wrapUp.hint}</Text>
                    <Button
                        variant={dictation.listening ? "danger" : "outline"}
                        icon="mic"
                        disabled={wrap.busy}
                        onPress={dictation.listening ? dictation.stop : dictation.start}
                    >
                        {dictation.listening ? a.wrapUp.stopRecording : a.wrapUp.record}
                    </Button>
                    {dictation.listening ? (
                        <Text style={styles.about}>{a.wrapUp.listening}</Text>
                    ) : null}
                    {dictation.problem !== null ? (
                        <Notice tone="info">{dictation.problem}</Notice>
                    ) : null}
                    <TextField
                        label={a.wrapUp.transcript}
                        multiline
                        rows={5}
                        value={wrap.transcript}
                        onChange={wrap.setTranscript}
                        disabled={wrap.busy}
                    />
                    {wrap.error !== null ? <Notice tone="danger">{wrap.error}</Notice> : null}
                    <Button
                        size="lg"
                        full
                        busy={wrap.busy}
                        disabled={!wrap.canSubmit || dictation.listening}
                        onPress={wrap.submit}
                    >
                        {a.wrapUp.prepare}
                    </Button>
                </View>
            ) : (
                <ChangeCard
                    {...changeCard(card, { editing: review.canEdit })}
                    actions={
                        card.status === "open" ? (
                            <>
                                <Button
                                    grow
                                    busy={review.busy}
                                    disabled={!review.canApprove}
                                    onPress={review.approve}
                                >
                                    {review.approveLabel}
                                </Button>
                                <Button
                                    variant="outline"
                                    disabled={review.busy || review.offline}
                                    onPress={review.dismiss}
                                >
                                    {strings.proposals.dismiss}
                                </Button>
                                <Button variant="quiet" disabled={review.busy} onPress={wrap.reset}>
                                    {a.wrapUp.startOver}
                                </Button>
                            </>
                        ) : undefined
                    }
                >
                    {review.canEdit ? (
                        <TextField
                            label={draftLabel(card)}
                            multiline
                            rows={4}
                            value={review.text}
                            onChange={review.setText}
                            disabled={review.busy}
                        />
                    ) : null}
                    {review.note !== null ? <Notice tone="info">{review.note}</Notice> : null}
                    {review.error !== null ? <Notice tone="danger">{review.error}</Notice> : null}
                </ChangeCard>
            )}
        </Modal>
    );
}

const styles = StyleSheet.create({
    screen: { flex: 1, backgroundColor: c.bg },
    flex: { flex: 1 },
    top: {
        flexDirection: "row",
        alignItems: "center",
        gap: 4,
        paddingHorizontal: 8,
        paddingVertical: 6,
        borderBottomColor: c.border,
        borderBottomWidth: StyleSheet.hairlineWidth,
    },
    title: {
        flex: 1,
        color: c.ink,
        fontFamily: theme.fonts.ui,
        fontSize: theme.type.section,
        fontWeight: "700",
        marginLeft: 4,
    },
    thread: { padding: 16, gap: 10 },
    suggestions: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
    composer: {
        paddingHorizontal: 16,
        paddingTop: 8,
        paddingBottom: 12,
        gap: 8,
        borderTopColor: c.border,
        borderTopWidth: StyleSheet.hairlineWidth,
        backgroundColor: c.surface,
    },
    row: { flexDirection: "row", justifyContent: "flex-end", gap: 8 },
    card: { marginTop: 8 },
    divider: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: c.border },
    stack: { gap: 12 },
    settings: { marginTop: 22, gap: 12 },
    about: { color: c.muted, fontFamily: theme.fonts.ui, fontSize: 13, lineHeight: 18 },
    none: {
        color: c.muted,
        fontFamily: theme.fonts.ui,
        fontSize: 13,
        paddingHorizontal: 16,
        paddingVertical: 12,
    },
    memoryEdit: { paddingHorizontal: 16, paddingVertical: 12, gap: 8 },
});
