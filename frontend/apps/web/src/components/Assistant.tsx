import {
    type Proposal,
    type RecordLink,
    type ShellTarget,
    changeCard,
    chatSuggestions,
    strings,
    useAssistant,
    useAssistantSettings,
    useChat,
    useConversations,
    useMemories,
} from "@clientbridge/app-core";
import {
    Button,
    ChangeCard,
    DetailView,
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
    Tabs,
    TextField,
    Toggle,
} from "@clientbridge/ui";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";

import { api } from "../lib/api";
import { type ChatOpening, AssistantContext, useAssistantShell } from "../lib/assistant";
import { getUserId, useViewer } from "../lib/auth";
import { useOpenLink } from "../lib/links";
import { ProposalDrawer } from "./Proposals";

const a = strings.assistant;
const p = strings.proposals;

type Chat = ReturnType<typeof useChat>;
type Pane = "chat" | "history" | "memories";

/** Mounted once in the shell: whether the assistant shows, and the chat and review drawers. */
export function AssistantProvider({ children }: { children: ReactNode }) {
    const assistant = useAssistant(api);
    const [chat, setChat] = useState<(ChatOpening & { key: number }) | null>(null);
    const [review, setReview] = useState<string | null>(null);
    const shell = useMemo(
        () => ({
            available: assistant.available,
            offered: assistant.offered,
            enabled: assistant.enabled,
            businessId: assistant.businessId,
            ask: (opening: ChatOpening = {}) => {
                setChat({ ...opening, key: Date.now() });
            },
            review: setReview,
        }),
        [assistant.available, assistant.offered, assistant.enabled, assistant.businessId],
    );
    return (
        <AssistantContext.Provider value={shell}>
            {children}
            {chat !== null && assistant.available ? (
                <ChatDrawer
                    key={chat.key}
                    opening={chat}
                    onClose={() => {
                        setChat(null);
                    }}
                />
            ) : null}
            {review !== null && assistant.available ? (
                <ProposalDrawer
                    key={review}
                    proposalId={review}
                    onClose={() => {
                        setReview(null);
                    }}
                />
            ) : null}
        </AssistantContext.Provider>
    );
}

function ToolLine({
    entry,
    onOpen,
}: {
    entry: Extract<Chat["entries"][number], { kind: "tool" }>;
    onOpen: (target: ShellTarget, refId: string) => void;
}) {
    return (
        <div className="flex items-start gap-2 text-xs text-muted">
            <span
                className={
                    entry.state === "refused"
                        ? "mt-px text-danger"
                        : entry.state === "done"
                          ? "mt-px text-success"
                          : "mt-px animate-pulse"
                }
            >
                <Icon
                    name={
                        entry.state === "refused"
                            ? "x"
                            : entry.state === "done"
                              ? "check"
                              : "sparkle"
                    }
                    size={13}
                />
            </span>
            <div className="min-w-0 flex-1">
                <p>{entry.label}</p>
                {entry.detail !== null ? <p className="text-danger">{entry.detail}</p> : null}
            </div>
            {entry.link !== null ? (
                <Button
                    size="sm"
                    variant="link"
                    onPress={() => {
                        if (entry.link !== null) onOpen(entry.link.target, entry.link.refId);
                    }}
                >
                    {entry.link.label}
                </Button>
            ) : null}
        </div>
    );
}

/** A change the chat prepared: its steps, an editor for its words, and approve or dismiss. */
function ChatCard({
    proposal,
    resumed,
    chat,
}: {
    proposal: Proposal;
    resumed: boolean;
    chat: Chat;
}) {
    const [editing, setEditing] = useState(false);
    const [text, setText] = useState(proposal.draft ?? "");
    const live = proposal.status === "open" && !proposal.stale && !resumed;
    const editable = live && proposal.draftStep !== null;
    const busy = chat.cardBusy === proposal.id;
    const steps =
        editing && editable
            ? proposal.steps.map((step, i) =>
                  i === proposal.draftStep ? { ...step, text: null } : step,
              )
            : proposal.steps;
    return (
        <ChangeCard
            {...changeCard(proposal)}
            steps={steps}
            actions={
                live ? (
                    <>
                        <Button
                            size="sm"
                            icon="check"
                            busy={busy}
                            disabled={chat.offline || chat.running || chat.cardBusy !== null}
                            onPress={() => {
                                chat.approve(proposal.id, editing ? text : undefined);
                            }}
                        >
                            {p.approve}
                        </Button>
                        {editable && !editing ? (
                            <Button
                                size="sm"
                                variant="outline"
                                icon="edit"
                                onPress={() => {
                                    setEditing(true);
                                }}
                            >
                                {p.edit}
                            </Button>
                        ) : null}
                        <Button
                            size="sm"
                            variant="quiet"
                            disabled={chat.offline || chat.running || chat.cardBusy !== null}
                            onPress={() => {
                                chat.dismiss(proposal.id);
                            }}
                        >
                            {p.dismiss}
                        </Button>
                    </>
                ) : undefined
            }
        >
            {editing && editable ? (
                <TextField
                    label={p.draftLabel}
                    multiline
                    rows={4}
                    value={text}
                    onChange={setText}
                />
            ) : null}
        </ChangeCard>
    );
}

function Conversation({
    chat,
    onOpen,
}: {
    chat: Chat;
    onOpen: (target: ShellTarget, refId: string) => void;
}) {
    const end = useRef<HTMLDivElement>(null);
    useEffect(() => {
        end.current?.scrollIntoView({ block: "end" });
    }, [chat.entries]);
    if (chat.entries.length === 0)
        return (
            <div className="space-y-4">
                <p className="text-sm text-muted">{a.chat.intro}</p>
                {chat.suggestions.length > 0 ? (
                    <div className="flex flex-col items-start gap-2">
                        {chat.suggestions.map((q) => (
                            <Button
                                key={q}
                                size="sm"
                                variant="outline"
                                disabled={chat.offline}
                                onPress={() => {
                                    chat.ask(q);
                                }}
                            >
                                {q}
                            </Button>
                        ))}
                    </div>
                ) : null}
                {chat.running ? <Loading inline label={a.chat.loading} /> : null}
            </div>
        );
    return (
        <div className="space-y-3" aria-live="polite">
            {chat.entries.map((entry) => {
                switch (entry.kind) {
                    case "question":
                        return <MessageBubble key={entry.key} body={entry.text} direction="out" />;
                    case "answer":
                        return (
                            <MessageBubble
                                key={entry.key}
                                body={entry.text}
                                direction="in"
                                meta={entry.label}
                                width="full"
                            />
                        );
                    case "tool":
                        return <ToolLine key={entry.key} entry={entry} onOpen={onOpen} />;
                    case "card":
                        return (
                            <ChatCard
                                key={entry.key}
                                proposal={entry.proposal}
                                resumed={entry.resumed}
                                chat={chat}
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
            {chat.running && chat.entries.at(-1)?.kind === "question" ? (
                <Loading inline label={a.chat.loading} />
            ) : null}
            <div ref={end} />
        </div>
    );
}

function History({ onOpen }: { onOpen: (id: string) => void }) {
    const history = useConversations(api);
    if (history.isLoading) return <Loading inline label={strings.common.loading} />;
    return (
        <div className="space-y-3">
            {history.error !== null ? <Notice tone="danger">{history.error}</Notice> : null}
            {history.items.length === 0 ? (
                <Empty icon="history" message={a.history.empty} body={a.history.kept} />
            ) : (
                <div className="divide-y divide-line-soft rounded-md border border-line">
                    {history.items.map((c) => (
                        <ListRow
                            key={c.id}
                            density="compact"
                            icon="history"
                            title={c.title}
                            detail={c.when}
                            onPress={() => {
                                onOpen(c.id);
                            }}
                            trailing={
                                <IconButton
                                    icon="trash"
                                    size="sm"
                                    label={a.history.deleteLabel(c.title)}
                                    disabled={history.busy}
                                    onPress={() => {
                                        history.remove(c.id);
                                    }}
                                />
                            }
                        />
                    ))}
                </div>
            )}
        </div>
    );
}

function MemoryItem({
    text,
    canEdit,
    busy,
    maxLength,
    onSave,
    onDelete,
}: {
    text: string;
    canEdit: boolean;
    busy: boolean;
    maxLength: number;
    onSave: (text: string, done: () => void) => void;
    onDelete: () => void;
}) {
    const [draft, setDraft] = useState<string | null>(null);
    if (draft !== null)
        return (
            <li className="space-y-2 px-3 py-2.5">
                <TextField
                    label={a.memories.editLabel}
                    multiline
                    rows={2}
                    maxLength={maxLength}
                    value={draft}
                    onChange={setDraft}
                />
                <div className="flex justify-end gap-2">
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
                </div>
            </li>
        );
    return (
        <li className="flex items-start gap-2 px-3 py-2.5">
            <p className="min-w-0 flex-1 whitespace-pre-wrap text-sm text-ink [overflow-wrap:anywhere]">
                {text}
            </p>
            {canEdit ? (
                <span className="flex shrink-0 gap-1">
                    <IconButton
                        icon="edit"
                        size="sm"
                        label={a.memories.editLabel}
                        onPress={() => {
                            setDraft(text);
                        }}
                    />
                    <IconButton
                        icon="trash"
                        size="sm"
                        label={a.memories.deleteLabel}
                        disabled={busy}
                        onPress={onDelete}
                    />
                </span>
            ) : null}
        </li>
    );
}

function MemoryGroup({
    title,
    hint,
    count,
    items,
    canAdd,
    memories,
    scope,
}: {
    title: string;
    hint: string;
    count: string;
    items: readonly { id: string; text: string; canEdit: boolean }[];
    canAdd: boolean;
    memories: ReturnType<typeof useMemories>;
    scope: "business" | "personal";
}) {
    const [adding, setAdding] = useState("");
    return (
        <section className="space-y-2">
            <div className="flex items-baseline justify-between gap-3">
                <h3 className="text-sm font-semibold text-ink">{title}</h3>
                <span className="text-xs text-muted">{count}</span>
            </div>
            <p className="text-xs text-muted">{hint}</p>
            {items.length === 0 ? (
                <p className="text-sm text-muted">{a.memories.none}</p>
            ) : (
                <ul className="divide-y divide-line-soft rounded-md border border-line">
                    {items.map((m) => (
                        <MemoryItem
                            key={m.id}
                            text={m.text}
                            canEdit={m.canEdit}
                            busy={memories.busy}
                            maxLength={memories.maxLength}
                            onSave={(text, done) => {
                                memories.update(m.id, text, done);
                            }}
                            onDelete={() => {
                                memories.remove(m.id);
                            }}
                        />
                    ))}
                </ul>
            )}
            {canAdd ? (
                <div className="flex items-end gap-2">
                    <div className="min-w-0 flex-1">
                        <TextField
                            label={a.memories.newLabel}
                            placeholder={
                                scope === "business"
                                    ? a.memories.businessExample
                                    : a.memories.personalExample
                            }
                            maxLength={memories.maxLength}
                            value={adding}
                            onChange={setAdding}
                            onSubmit={() => {
                                memories.add(scope, adding, () => {
                                    setAdding("");
                                });
                            }}
                        />
                    </div>
                    <Button
                        variant="outline"
                        icon="plus"
                        busy={memories.busy}
                        onPress={() => {
                            memories.add(scope, adding, () => {
                                setAdding("");
                            });
                        }}
                    >
                        {a.memories.add}
                    </Button>
                </div>
            ) : null}
        </section>
    );
}

/** What the assistant remembers: the business's memories and the person's own. */
function Memories() {
    const shell = useAssistantShell();
    const memories = useMemories(api, getUserId(), useViewer(), shell.businessId);
    return (
        <div className="space-y-6">
            {memories.error !== null ? (
                <Notice tone="danger" banner>
                    {memories.error}
                </Notice>
            ) : null}
            <MemoryGroup
                title={a.memories.businessTitle}
                hint={
                    memories.canEditBusiness
                        ? a.memories.businessHint
                        : a.memories.businessHintStaff
                }
                count={memories.businessCount}
                items={memories.business}
                canAdd={memories.canEditBusiness}
                memories={memories}
                scope="business"
            />
            <MemoryGroup
                title={a.memories.personalTitle}
                hint={a.memories.personalHint}
                count={memories.personalCount}
                items={memories.personal}
                canAdd
                memories={memories}
                scope="personal"
            />
        </div>
    );
}

/** The chat drawer: the conversation, past conversations and memories. */
function ChatDrawer({ opening, onClose }: { opening: ChatOpening; onClose: () => void }) {
    const userId = getUserId();
    const stream = useMemo(() => api.authFetchFor(userId ?? ""), [userId]);
    const chat = useChat(api, stream, { record: opening.record ?? null });
    const openLink = useOpenLink();
    const [pane, setPane] = useState<Pane>("chat");
    const started = useRef(false);
    useEffect(() => {
        if (started.current) return;
        started.current = true;
        if (opening.question !== undefined) chat.ask(opening.question);
    }, [chat, opening]);
    const go = (target: ShellTarget, refId: string): void => {
        onClose();
        openLink(target, refId);
    };
    return (
        <Modal flow framed={false} size="lg" onClose={onClose}>
            <DetailView
                open
                title={a.title}
                subtitle={
                    opening.record === undefined || opening.record === null
                        ? undefined
                        : a.chat.aboutRecord
                }
                leading={<Icon name="sparkle" size={20} />}
                onClose={onClose}
                footer={
                    pane === "chat" ? (
                        <div className="space-y-2">
                            {chat.error !== null ? (
                                <Notice tone="danger">
                                    <span className="flex flex-wrap items-center gap-2">
                                        {chat.error}
                                        {chat.error === a.chat.connectionLost ? (
                                            <Button
                                                size="sm"
                                                variant="link"
                                                onPress={chat.reconnect}
                                            >
                                                {a.chat.reconnect}
                                            </Button>
                                        ) : null}
                                    </span>
                                </Notice>
                            ) : chat.offline ? (
                                <Notice tone="info">{a.chat.offline}</Notice>
                            ) : null}
                            <div className="flex items-end gap-2">
                                <div className="min-w-0 flex-1">
                                    <TextField
                                        name={chat.placeholder}
                                        placeholder={chat.placeholder}
                                        autoFocus
                                        value={chat.question}
                                        onChange={chat.setQuestion}
                                        onSubmit={() => {
                                            chat.ask();
                                        }}
                                        disabled={chat.offline}
                                    />
                                </div>
                                {chat.running ? (
                                    <Button
                                        variant="outline"
                                        busy={chat.stopping}
                                        onPress={chat.stop}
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
                            </div>
                        </div>
                    ) : undefined
                }
                actions={
                    <Button
                        variant="outline"
                        icon="plus"
                        disabled={chat.running}
                        onPress={() => {
                            chat.restart();
                            setPane("chat");
                        }}
                    >
                        {a.chat.newConversation}
                    </Button>
                }
            >
                <Tabs
                    label={a.title}
                    variant="pill"
                    items={[
                        { key: "chat", label: a.tabs.chat },
                        { key: "history", label: a.tabs.history },
                        { key: "memories", label: a.tabs.memories },
                    ]}
                    active={pane}
                    onSelect={setPane}
                />
                {pane === "chat" ? (
                    <Conversation chat={chat} onOpen={go} />
                ) : pane === "history" ? (
                    <History
                        onOpen={(id) => {
                            chat.open(id);
                            setPane("chat");
                        }}
                    />
                ) : (
                    <Memories />
                )}
            </DetailView>
        </Modal>
    );
}

/** A record's way into the chat, about that record. */
export function AskAboutThis({ record }: { record: RecordLink }) {
    const shell = useAssistantShell();
    if (!shell.available) return null;
    return (
        <Button
            size="sm"
            variant="outline"
            icon="sparkle"
            onPress={() => {
                shell.ask({ record });
            }}
        >
            {a.askAboutThis}
        </Button>
    );
}

/** ⌘K's assistant rows: the typed question to ask, or questions to start from. */
export function AskRows({
    query,
    active,
    onAsk,
}: {
    query: string;
    active: boolean;
    onAsk: (question: string) => void;
}) {
    const shell = useAssistantShell();
    if (!shell.available) return null;
    const q = query.trim();
    const rows =
        q === ""
            ? chatSuggestions(null).map((s) => ({ key: s, title: s, detail: undefined, ask: s }))
            : [{ key: "ask", title: a.askTitle, detail: q, ask: q }];
    return (
        <section>
            <h3 className="px-4 pb-1 pt-3 text-[11px] font-semibold uppercase tracking-wide text-muted">
                {a.title}
            </h3>
            {rows.map((row) => (
                <ListRow
                    key={row.key}
                    density="compact"
                    icon="sparkle"
                    intent="accent"
                    selected={active && row.key === "ask"}
                    title={row.title}
                    detail={row.detail}
                    onPress={() => {
                        onAsk(row.ask);
                    }}
                />
            ))}
        </section>
    );
}

/** The settings section: the owner's switch, what is sent, the month's use and the memories. */
export function AssistantSettingsPanel() {
    const shell = useAssistantShell();
    const settings = useAssistantSettings(api, useViewer(), shell);
    if (!settings.offered) return null;
    const t = a.settings;
    return (
        <Panel title={t.title} subtitle={t.subtitle}>
            <ul className="list-disc space-y-1.5 pl-5 text-sm text-ink-soft">
                {settings.about.map((line) => (
                    <li key={line}>{line}</li>
                ))}
            </ul>
            <Toggle
                label={t.switchLabel}
                hint={settings.canTurnOn ? t.switchHint : t.ownerOnly}
                value={settings.enabled}
                disabled={!settings.canTurnOn || settings.busy}
                onChange={settings.setEnabled}
            />
            {settings.error !== null ? <Notice tone="danger">{settings.error}</Notice> : null}
            {settings.spend !== null ? (
                <Meter
                    label={settings.spend.label}
                    detail={settings.spend.detail}
                    value={settings.spend.fraction}
                    max={1}
                    intent={settings.spend.intent}
                />
            ) : null}
            {settings.spendError !== null ? (
                <Notice tone="danger">{settings.spendError}</Notice>
            ) : null}
            {shell.available ? (
                <div className="border-t border-line-soft pt-4">
                    <Memories />
                </div>
            ) : null}
        </Panel>
    );
}
