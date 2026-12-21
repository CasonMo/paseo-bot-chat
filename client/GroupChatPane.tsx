import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View, type ScrollView as NativeScrollView, type TextInput as NativeTextInput } from "react-native";
import type { ComposerAttachment } from "../shared/attachments";
import { newAttachmentId, toWire } from "../shared/attachments";
import { BOT_LABEL, GROUP_CHAT_LABEL, GROUP_THREAD_LABEL, modeAppliesToAgent, TEAM_CONTEXT_METADATA, type Bot, type GroupChat, type GroupChatThread, type GroupChatThreadMember, type Library } from "../shared/bot";
import { openTaskCount, withTaskThreads, type GroupTask } from "../shared/group-tasks";
import { startBotChat } from "../shared/chat";
import { addressedBotIds, GROUP_PEER_MARKER, groupDisplayText, groupPrompt, groupSystemPrompt, mentionQuery, mentionedBotIds, type GroupHistoryMessage } from "../shared/group-chat";
import { setMessageBookmark } from "../shared/bookmarks";
import { ensureBotHomeRpc, mountRpc, setAgentModeRpc, systemPromptRpc } from "../shared/rpc";
import { newUuid } from "../shared/uuid";
import { proposalIdOf } from "../shared/proposals";
import { Avatar } from "./Avatar";
import { GroupChatAvatar } from "./GroupChatAvatar";
import { AttachmentPill, PendingAttachmentPill } from "./AttachmentPill";
import { PermissionCard } from "./chat/Permission";
import { enqueueGroupMessage, enqueueGroupMessageOnce, pauseGroupQueuedTarget, prioritizeGroupQueuedMessage, readGroupQueuedMessages, removeGroupQueuedMessage, resumeGroupQueuedTarget, updateGroupQueuedMessage, useGroupQueue, type GroupQueuedMessage } from "./chat/group-queue";
import { agentHasActiveWork, shouldDrainQueue } from "./chat/composer/logic";
import { ActionDialog } from "./chat/ActionDialog";
import { useDraftStore } from "./chat/composer/drafts";
import { QuotePreview } from "./chat/QuotePreview";
import { TaskStatusPill, TasksButton, TasksPanel, useGroupTasks } from "./GroupTasks";
import { AttachmentButton } from "./chat/AttachmentButton";
import { useAttachmentUpload } from "./chat/useAttachmentUpload";
import { useQueueDrain } from "./chat/useQueueDrain";
import { quotePrefix, type QuotedMessage } from "./chat/quote";
import { buildRows, type StreamEntry, type StreamRow } from "./chat/stream/model";
import { RowActions, RowContent, RowFrame, type RowContext } from "./chat/stream/rows";
import { ScrollToBottomButton } from "./chat/stream/ui";
import { useBotHost, type LocalHost } from "./data";
import { listThreadAgents } from "./chat-directory";
import { CONTENT_MAX_WIDTH, errorText, nativeTokens } from "./native";
import { newMessageId, rememberSent, sentAttachments } from "./sent-attachments";
import { stopAgent } from "./stop-agent";
import { content, ui } from "./typography";
import { HeaderButton } from "./ui/HeaderButton";
import { t } from "./i18n";
import { useChat, type ChatState } from "./useChat";
import { useBotSettings } from "./useBotSettings";
import { domNode, listenForImagePaste, listenForQueueShortcut } from "./web";
import { anchorWebList, scrollWebListBy, webListRowOffset, type WebReadingAnchor } from "./web";

type Colors = PluginTheme["colors"];
const EMPTY_ATTACHMENTS: ComposerAttachment[] = [];
const ROOM_ROW_TESTID_PREFIX = "pbc-room-row:";

interface MemberEntry {
  member: GroupChatThreadMember;
  bot: Bot;
}

interface GroupRow {
  key: string;
  /** The original Paseo row key, for bookmarks; merged user rows display a synthetic key. */
  bookmarkKey: string;
  row: StreamRow;
  member: MemberEntry | null;
  /** The member whose chat produced the row, even when it renders as a full-width user message. */
  owner: MemberEntry;
  chat: ChatState;
  /** Tool calls and tool groups: folded by default in the room. */
  process: boolean;
}

type DisplayRow = { kind: "row"; item: GroupRow } | { kind: "process"; turnKey: string; name: string; count: number; key: string };
const displayRowKey = (row: DisplayRow) => (row.kind === "process" ? row.key : row.item.key);

const SHOWN: ReadonlySet<StreamRow["kind"]> = new Set(["assistant", "thought", "todo", "tool", "tool-group", "notification", "relay-stop", "interaction", "handoff", "task-run"]);

/**
 * One room: every member bot gets the user's message in its own thread, and
 * their turns are merged into a single timeline.
 */
export function GroupChatPane({
  colors,
  layout,
  groupChat,
  thread,
  leadId,
  bots,
  library,
  localHost,
  bottomInset,
  typeVersion = 0,
  seed,
  onSeedSent,
  onBack,
  onOpenBotChat,
  onOpenThread,
  onEnsureTaskThread,
  onPreserveTaskThreads,
  onThreads,
}: {
  colors: Colors;
  layout: { compact: boolean; platform: "ios" | "android" | "web" };
  groupChat: GroupChat;
  thread: GroupChatThread;
  /** The team's lead: the one bot a message without any @ goes to. */
  leadId?: string | null;
  bots: readonly Bot[];
  library: Library;
  localHost: LocalHost;
  bottomInset: number;
  typeVersion?: number;
  seed?: { id: string; roomId: string; threadId: string; text: string } | null;
  onSeedSent?(id: string): void;
  onBack?(): void;
  onOpenBotChat?(botId: string, chatId: string): void;
  onOpenThread?(threadId: string): void;
  /** Creates and links a task's topic without changing the open topic. */
  onEnsureTaskThread?(task: GroupTask): Promise<string | null>;
  onPreserveTaskThreads?(task: GroupTask): Promise<boolean>;
  /** Saves the agent ids of threads created by the first message. */
  onThreads(agentIds: Record<string, string>): Promise<boolean>;
}) {
  const host = useBotHost(null, localHost);
  const api = host.api;
  const { settings: botSettings, commit } = useBotSettings();
  const savedBookmarks = useMemo(
    () => new Set(
      (botSettings.status === "ready" ? botSettings.values.bookmarks ?? [] : [])
        .filter((bookmark) => bookmark.hostId === host.key)
        .map((bookmark) => `${bookmark.botId}:${bookmark.chatId}:${bookmark.rowKey}`),
    ),
    [botSettings, host.key],
  );
  const tokens = nativeTokens(colors);
  const toast = useToast();
  const drafts = useDraftStore();
  const draftKey = `group:${host.key}:${groupChat.id}:${thread.id}`;
  const ensureHome = useRpc(ensureBotHomeRpc);
  const compose = useRpc(systemPromptRpc);
  const mountServers = useRpc(mountRpc);
  const setMode = useRpc(setAgentModeRpc);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [attachments, setAttachments] = useState<ComposerAttachment[]>([]);
  const [quoted, setQuoted] = useState<QuotedMessage | null>(null);
  const queueKey = `${groupChat.id}:${thread.id}`;
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const [queueReady, setQueueReady] = useState(false);
  const queued = useGroupQueue(queueKey, () => setQueueReady(true), () => toastRef.current.error(t("Couldn't save the queued messages. Retrying shortly.")));
  // Pause is carried by the queued items themselves; only a Stop confirmed while a new
  // submission is in flight needs a short-lived marker until that submission enqueues its
  // remaining targets. With nothing queued or in flight, Stop leaves later input unblocked.
  const submittingTargetsRef = useRef<Set<string>>(new Set());
  const pendingStopRef = useRef<Set<string>>(new Set());
  const pausedMembers = useMemo(() => new Set(queued.flatMap((item) => item.pausedTargets ?? [])), [queued]);
  const isPausedNow = (botId: string) => pendingStopRef.current.has(botId) || readGroupQueuedMessages(queueKey).some((item) => item.pausedTargets?.includes(botId));
  const [blockedTargets, setBlockedTargets] = useState<Set<string>>(() => new Set());
  const [sendingQueueId, setSendingQueueId] = useState<string | null>(null);
  const [priorityDialog, setPriorityDialog] = useState<{ itemId: string } | null>(null);
  const [stopTarget, setStopTarget] = useState<{ entry: MemberEntry; agentId: string; turnId: string | null; permissionIds: string[] } | null>(null);
  const [stopping, setStopping] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const editingIdRef = useRef<string | null>(null);
  const editState = useRef({ draft, attachments, quoted });
  editState.current = { draft, attachments, quoted };
  const seedId = useRef<string | null>(null);
  if (seed) seedId.current = seed.id;
  const seedCleared = useRef<string | null>(null);
  const commitRef = useRef(commit);
  commitRef.current = commit;
  const onThreadsRef = useRef(onThreads);
  onThreadsRef.current = onThreads;
  const onOpenBotChatRef = useRef(onOpenBotChat);
  onOpenBotChatRef.current = onOpenBotChat;
  const openBotChat = useCallback((botId: string, chatId: string) => onOpenBotChatRef.current?.(botId, chatId), []);
  const touchedDraft = useRef(false);
  const setDraftValue = (text: string) => {
    touchedDraft.current = true;
    editState.current = { ...editState.current, draft: text };
    setDraft(text);
    drafts.set(draftKey, { text, attachments: editState.current.attachments, quote: editState.current.quoted });
  };
  const updateDraft = (update: (current: string) => string) => setDraftValue(update(editState.current.draft));
  const setAttachmentsValue = (next: ComposerAttachment[]) => {
    touchedDraft.current = true;
    editState.current = { ...editState.current, attachments: next };
    setAttachments(next);
    drafts.set(draftKey, { text: editState.current.draft, attachments: next, quote: editState.current.quoted });
  };
  const updateAttachments = (update: (current: ComposerAttachment[]) => ComposerAttachment[]) => setAttachmentsValue(update(editState.current.attachments));
  const setQuotedValue = useCallback((next: QuotedMessage | null) => {
    touchedDraft.current = true;
    editState.current = { ...editState.current, quoted: next };
    setQuoted(next);
    drafts.set(draftKey, { text: editState.current.draft, attachments: editState.current.attachments, quote: next });
  }, [drafts, draftKey]);
  const updateQuoted = (update: (current: QuotedMessage | null) => QuotedMessage | null) => setQuotedValue(update(editState.current.quoted));
  useEffect(() => {
    let alive = true;
    touchedDraft.current = false;
    const hydrate = () => {
      if (!alive || touchedDraft.current) return;
      const stored = drafts.get(draftKey);
      const text = stored?.text ?? "";
      const files = stored?.attachments ?? EMPTY_ATTACHMENTS;
      const quote = stored?.quote ?? null;
      if (editState.current.draft === text && editState.current.attachments === files && editState.current.quoted === quote) return;
      editState.current = { ...editState.current, draft: text, attachments: files, quoted: quote };
      setDraft(text);
      setAttachments(files);
      setQuoted(quote);
    };
    hydrate();
    const remove = drafts.subscribe(hydrate);
    void drafts.load().then(hydrate).catch((error) => { if (alive) toastRef.current.error(errorText(error)); });
    return () => {
      alive = false;
      remove();
      if (touchedDraft.current) {
        drafts.set(draftKey, { text: editState.current.draft, attachments: editState.current.attachments, quote: editState.current.quoted });
        void drafts.flush().catch(() => {});
      }
    };
  }, [drafts, draftKey]);
  const adopted = useRef(new Set<string>());
  const reconciled = useRef<string | null>(null);
  const visibleQueued = queued.filter((item) => item.id !== editingId);
  const [approvalBotId, setApprovalBotId] = useState<string | null>(null);
  const [expandedProcess, setExpandedProcess] = useState<Set<string>>(new Set());
  const [tasksOpen, setTasksOpen] = useState(false);
  const [membersOpen, setMembersOpen] = useState(false);
  const tasksQuery = useGroupTasks(groupChat.id);
  const taskCount = openTaskCount(tasksQuery.data?.tasks ?? []);
  // Reconcile the panel's room with its own task snapshot so a fresher room
  // task list can't point at a topic the all-rooms projection hasn't added yet.
  const panelRoom = useMemo(() => {
    const tasks = tasksQuery.data?.tasks;
    if (!tasks || tasks.length === 0) return groupChat;
    return withTaskThreads([groupChat], tasks)[0] ?? groupChat;
  }, [groupChat, tasksQuery.data?.tasks]);
  const roomMembers = useMemo(
    () =>
      groupChat.members.flatMap((member) => {
        const bot = bots.find((entry) => entry.id === member.botId);
        return bot ? [bot] : [];
      }),
    [groupChat.members, bots],
  );
  const currentTask = tasksQuery.data?.tasks.find((task) => task.id === thread.taskId && task.threadId === thread.id) ?? tasksQuery.data?.tasks.find((task) => task.threadId === thread.id) ?? null;
  const ensuringTasks = useRef(new Set<string>());
  const ensureTask = onEnsureTaskThread ?? (async () => null);
  const ensureTaskRef = useRef(ensureTask);
  ensureTaskRef.current = ensureTask;
  // Tasks created by a bot have no topic yet; the open room creates up to three at a time.
  useEffect(() => {
    const orphans = (tasksQuery.data?.tasks ?? []).filter((task) => {
      const key = `${task.id}:${task.updatedAt}`;
      const owner = task.assigneeBotId ? bots.find((bot) => bot.id === task.assigneeBotId && !bot.archived) : null;
      return !task.threadId && !task.runs.length && owner && groupChat.members.some((member) => member.botId === owner.id) && !ensuringTasks.current.has(key);
    });
    for (const task of orphans.slice(0, 3)) {
      const key = `${task.id}:${task.updatedAt}`;
      ensuringTasks.current.add(key);
      void ensureTaskRef.current(task).then((threadId) => { if (!threadId) ensuringTasks.current.delete(key); });
    }
  }, [tasksQuery.data, groupChat.id, bots]);
  const syncedMode = useRef<Set<string>>(new Set());
  const threads = useRef<Record<string, string>>({});
  const inputRef = useRef<NativeTextInput>(null);
  const scrollRef = useRef<NativeScrollView>(null);
  const initialFollow = useRef(true);
  const nearBottom = useRef(true);
  const readingAnchor = useRef<WebReadingAnchor | null>(null);
  const userScroll = useRef(false);
  const gestureDirection = useRef<-1 | 0 | 1>(0);
  /** Native (iOS/Android) height-delta anchor while older history is loading. */
  const nativeAnchor = useRef<{ offset: number; remaining: number } | null>(null);
  /** A render since the last native content-size event actually inserted older rows. */
  const nativePrepend = useRef(false);
  /** A render since the last native content-size event changed rows without prepending (append/stream). */
  const nativeSkipHeight = useRef(false);
  const previousDisplayRows = useRef<readonly DisplayRow[] | null>(null);
  const scrollMetrics = useRef({ height: 0, offset: 0, viewport: 0 });
  const [atBottom, setAtBottom] = useState(true);
  const nativeScroll = layout.platform !== "web";

  // Stable for the lifetime of the pane: BotsSurface keys it by chat id and member list.
  const entries = useMemo(
    () =>
      thread.members.flatMap((member) => {
        const bot = bots.find((entry) => entry.id === member.botId);
        return bot && !bot.archived && (!bot.hostId || bot.hostId === localHost.id) ? [{ member, bot }] : [];
      }),
    [thread, bots, localHost.id],
  );
  const roomLeadId = leadId && entries.some((entry) => entry.bot.id === leadId) ? leadId : (entries[0]?.bot.id ?? null);
  const chats = entries.map((entry) => useChat(api, entry.member.agentId, true));

  const { pending, addFiles, addFilesRef } = useAttachmentUpload({
    botId: entries[0]?.bot.id ?? null,
    canUpload: true,
    onAdd: (attachment) => updateAttachments((current) => [...current, attachment]),
  });

  // A server-started member is labeled with its topic; adopt it if settings missed the id.
  useEffect(() => {
    if (!api || reconciled.current === thread.id) return;
    const missing = thread.members.filter((member) => !member.agentId && entries.some((entry) => entry.bot.id === member.botId));
    if (!missing.length) return;
    reconciled.current = thread.id;
    let cancelled = false;
    void listThreadAgents(api, thread.id)
      .then((agents) => {
        if (cancelled) return;
        const found: Record<string, string> = {};
        for (const agent of agents) {
          const botId = agent.labels?.[BOT_LABEL];
          if (botId && !found[botId] && missing.some((member) => member.botId === botId)) found[botId] = agent.id;
        }
        if (Object.keys(found).length) void onThreads(found).then((ok) => { if (!ok) reconciled.current = null; });
      })
      .catch(() => { reconciled.current = null; });
  }, [api, entries, thread.id, thread.members, onThreads]);

  useEffect(() => {
    for (const entry of entries) if (entry.member.agentId) threads.current[entry.bot.id] = entry.member.agentId;
  }, [groupChat.id, thread.id, thread.members]);

  // Existing member threads follow the bot's current approval mode.
  useEffect(() => {
    entries.forEach((entry, index) => {
      const agentId = entry.member.agentId;
      const desired = entry.bot.modeId;
      const current = chats[index]?.agent?.currentModeId;
      if (!agentId || !desired || !modeAppliesToAgent(chats[index]?.agent, entry.bot) || current === undefined || current === desired) return;
      const key = `${agentId}:${desired}`;
      if (syncedMode.current.has(key)) return;
      syncedMode.current.add(key);
      void setMode({ agentId, modeId: desired })
        .then((result) => {
          if (result.ok) return;
          syncedMode.current.delete(key);
          toast.error(t("{{name}} permission mode didn't refresh: {{error}}", { name: entry.bot.name, error: result.error ?? t("Unknown error") }));
        })
        .catch((error: unknown) => {
          syncedMode.current.delete(key);
          toast.error(t("{{name}} permission mode didn't refresh: {{error}}", { name: entry.bot.name, error: errorText(error) }));
        });
    });
  }, [chats, entries, setMode, toast]);

  // Draft typing re-renders this pane; only rebuild the merged timeline when a member
  // chat actually changed, not on every keystroke.
  const entryVersions = useRef(new WeakMap<object, number>());
  const nextEntryVersion = useRef(0);
  const chatSignature = chats.map((chat, index) => {
    let version = entryVersions.current.get(chat.entries);
    if (version === undefined) {
      version = ++nextEntryVersion.current;
      entryVersions.current.set(chat.entries, version);
    }
    return `${entries[index]?.member.agentId ?? ""}:${version}:${chat.agent?.status ?? ""}`;
  }).join("|");
  const rows = useMemo(() => {
    const merged: GroupRow[] = [];
    const shownUserMessages = new Set<string>();
    chats.forEach((chat, index) => {
      const entry = entries[index];
      if (!entry?.member.agentId) return;
      const running = chat.agent?.status === "running" || chat.agent?.status === "initializing";
      for (const row of buildRows(chat.entries as unknown as StreamEntry[], running)) {
        if (row.kind === "user") {
          // A relayed peer message is already shown as that bot's reply.
          if (row.text.includes(GROUP_PEER_MARKER)) continue;
          // All recipients share one message id; show one copy with the prompt wrapper removed.
          const text = groupDisplayText(row.text);
          const messageKey = row.clientMessageId ?? `${text}|${Math.round(row.timestamp / 5000)}`;
          if (shownUserMessages.has(messageKey)) continue;
          shownUserMessages.add(messageKey);
          merged.push({ key: `user:${messageKey}`, bookmarkKey: row.key, row: { ...row, text }, member: null, owner: entry, chat, process: false });
        } else if (SHOWN.has(row.kind)) {
          // A proposal card is the answer, not process: keep it visible.
          const proposal = row.kind === "tool" && !!proposalIdOf(row);
          const process = !proposal && (row.kind === "thought" || row.kind === "todo" || row.kind === "tool" || row.kind === "tool-group");
          merged.push({ key: `${index}:${row.key}`, bookmarkKey: row.key, row, member: entry, owner: entry, chat, process });
        }
      }
    });
    merged.sort((a, b) => a.row.timestamp - b.row.timestamp || a.key.localeCompare(b.key));
    return merged;
  }, [entries, chatSignature]);

  // A room handoff can start a member's topic agent on the server; take its id from the card.
  const adoptRoomAgent = useCallback((botId: string, agentId: string) => {
    const member = thread.members.find((entry) => entry.botId === botId);
    if (!member || member.agentId || adopted.current.has(botId)) return;
    adopted.current.add(botId);
    void onThreadsRef.current({ [botId]: agentId }).then((ok) => { if (!ok) adopted.current.delete(botId); });
  }, [thread]);

  const turnKeyOf = (item: GroupRow) => (item.member ? `${item.member.bot.id}:${item.row.turnId ?? "turn"}` : item.key);
  const displayRows = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of rows) {
      if (!item.process) continue;
      const key = turnKeyOf(item);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const next: DisplayRow[] = [];
    const seenProcess = new Set<string>();
    for (const item of rows) {
      if (!item.process || !item.member) {
        next.push({ kind: "row", item });
        continue;
      }
      const turnKey = turnKeyOf(item);
      if (!seenProcess.has(turnKey)) {
        seenProcess.add(turnKey);
        next.push({ kind: "process", turnKey, name: item.member.bot.name, count: counts.get(turnKey) ?? 1, key: `process:${turnKey}` });
      }
      if (expandedProcess.has(turnKey)) next.push({ kind: "row", item });
    }
    return next;
  }, [rows, expandedProcess]);
  // Native has no DOM row measurements: remember whether the render that just
  // happened actually inserted older rows above the current window, so only a
  // real prepend gets compensated (not appends or other async height changes).
  if (previousDisplayRows.current !== displayRows) {
    const previous = previousDisplayRows.current;
    previousDisplayRows.current = displayRows;
    if (previous) {
      const previousKeys = previous.map(displayRowKey);
      const currentKeys = displayRows.map(displayRowKey);
      const sameKeys = previousKeys.length === currentKeys.length && previousKeys.every((key, index) => key === currentKeys[index]);
      if (!sameKeys) {
        const previousFirst = previousKeys[0];
        if (previousFirst !== undefined && currentKeys.some((key, index) => index > 0 && key === previousFirst)) {
          nativePrepend.current = true;
          nativeSkipHeight.current = false;
        } else if (nativeAnchor.current) {
          // An append/streaming update below does not prove older rows moved.
          nativeSkipHeight.current = true;
        }
      } else if (previousKeys.length > 0 && nativeAnchor.current) {
        // Same rows with changed content (for example a streaming reply growing)
        // is not a prepend: its height change must not move the reader or spend
        // the pending prepend budget.
        nativeSkipHeight.current = true;
      }
    }
  }
  const toggleProcess = useCallback((turnKey: string) =>
    setExpandedProcess((current) => {
      const next = new Set(current);
      if (next.has(turnKey)) next.delete(turnKey);
      else next.add(turnKey);
      return next;
    }), []);

  const history: GroupHistoryMessage[] = useMemo(
    () => rows
      .filter((item): item is GroupRow & { row: Extract<StreamRow, { kind: "user" | "assistant" }> } => item.row.kind === "user" || item.row.kind === "assistant")
      .map((item) => ({ speaker: item.member?.bot.name ?? null, text: item.row.text })),
    [rows],
  );
  const runningNames = entries.filter((_, index) => {
    const agent = chats[index]?.agent;
    return agent?.status === "running" || agent?.status === "initializing" || Boolean(agent?.activeTurn);
  }).map((entry) => entry.bot.name);
  const activeMembers = entries.flatMap((entry, index) => {
    const chat = chats[index];
    return entry.member.agentId && chat?.agent && agentHasActiveWork(chat.agent) ? [{ entry, chat }] : [];
  });
  // On remount the member chats start empty; don't drain a restored queue until their
  // real agent status is known, or a still-running bot looks idle for a moment.
  const chatsReady = chats.every((chat, index) => {
    const agentId = entries[index]?.member.agentId;
    return !agentId || (!chat.loading && (chat.agent !== null || chat.error !== null));
  });
  const loading = chats.some((chat) => chat.loading);
  const failedChats = entries.flatMap((entry, index) => {
    const chat = chats[index];
    return chat?.error && !chat.loading ? [{ entry, chat }] : [];
  });
  const approvalGroups = entries
    .map((entry, index) => ({ entry, chat: chats[index]!, permissions: chats[index]?.agent?.pendingPermissions ?? [] }))
    .filter((group) => group.permissions.length > 0);
  const selectedApproval = approvalGroups.find((group) => group.entry.bot.id === approvalBotId) ?? approvalGroups[0] ?? null;
  const canSend = !!api && !busy && pending.length === 0 && (draft.trim().length > 0 || attachments.length > 0);
  const query = mentionQuery(draft);
  const mentionOptions =
    query === null
      ? []
      : [
          { key: "everyone", label: "@everyone", names: ["everyone", "所有人", "all"], bot: null },
          ...entries.map((entry) => ({ key: entry.bot.id, label: `@${entry.bot.name}`, names: [entry.bot.name], bot: entry.bot })),
        ].filter((option) => !query || option.names.some((name) => name.toLocaleLowerCase().includes(query.toLocaleLowerCase())));
  const insertMention = (label: string) =>
    updateDraft((current) => {
      const at = current.lastIndexOf("@");
      return `${at >= 0 ? current.slice(0, at) : current}${label} `;
    });

  // Web: pasting a screenshot into the composer attaches it instead of inserting text.
  useEffect(() => listenForImagePaste(domNode(inputRef.current), (files) => void addFilesRef.current(files)), []);

  const startMember = async (entry: MemberEntry, prompt: string, text: string, messageId: string, wire: ReturnType<typeof toWire>) => {
    const home = await ensureHome({ botId: entry.bot.id });
    const placement = entry.bot.cwd ? { path: entry.bot.cwd, projectRoot: null } : { path: home.path, projectRoot: home.root };
    const composed = await compose({ bot: entry.bot, local: true, message: text });
    const agentId = newUuid();
    const plugin = await mountServers({ botId: entry.bot.id, agentId, room: { roomId: groupChat.id, threadId: thread.id } });
    return startBotChat(api!, {
      bot: entry.bot,
      library,
      agentId,
      plugin,
      placement,
      prompt,
      title: `${groupChat.name} · ${thread.title}`.slice(0, 200),
      systemPrompt: `${composed.systemPrompt}\n\n${groupSystemPrompt(groupChat, entry.bot, bots)}`,
      ...(entry.bot.isAdmin && groupChat.groupId ? { metadata: { [TEAM_CONTEXT_METADATA]: groupChat.groupId } } : {}),
      clientMessageId: messageId,
      labels: { [GROUP_CHAT_LABEL]: groupChat.id, [GROUP_THREAD_LABEL]: thread.id },
      ...(wire.images.length ? { images: wire.images } : {}),
      ...(wire.attachments.length ? { attachments: wire.attachments } : {}),
    });
  };

  const isBotBusy = (botId: string) => {
    const index = entries.findIndex((entry) => entry.bot.id === botId);
    const entry = entries[index];
    const chat = chats[index];
    if (!entry?.member.agentId) return false;
    // Unknown or failed sync is never treated as idle.
    if (!chat || chat.loading || chat.error || chat.agent === null) return true;
    return agentHasActiveWork(chat.agent);
  };
  const isEntryBusy = (entry: MemberEntry) => isBotBusy(entry.bot.id);

  interface GroupSendResult { ok: boolean; failed: string[]; deferred: string[]; delivered: number; messageId: string; prompts: Record<string, string>; targets: string[]; }
  const send = async (payload?: { text: string; attachments: ComposerAttachment[]; quote?: QuotedMessage | null; targets?: readonly string[]; messageId?: string; prompts?: Record<string, string> }): Promise<GroupSendResult> => {
    const files = payload?.attachments ?? attachments;
    const text = (payload?.text ?? draft).trim();
    if ((!text && files.length === 0) || !api || busy || (!payload && pending.length > 0)) return { ok: false, failed: [], deferred: [], delivered: 0, messageId: payload?.messageId ?? "", prompts: payload?.prompts ?? {}, targets: [] };
    const typed = text || t("See the attached files.");
    const quote = payload ? payload.quote ?? null : quoted;
    const outgoing = `${quote ? quotePrefix(quote) : ""}${typed}`;
    const members = entries.map((entry) => ({ botId: entry.bot.id, name: entry.bot.name }));
    const mentioned = mentionedBotIds(typed, members);
    const targets = new Set(payload?.targets ?? []);
    const addressed = targets.size ? new Set(targets) : new Set(addressedBotIds(typed, members, roomLeadId ? [roomLeadId] : []));
    if (!addressed.size) return { ok: false, failed: [], deferred: [], delivered: 0, messageId: payload?.messageId ?? "", prompts: payload?.prompts ?? {}, targets: [] };
    if (!payload) {
      setDraftValue("");
      setAttachmentsValue([]);
      setQuotedValue(null);
    }
    const audience = entries.filter((entry) => addressed.has(entry.bot.id));
    const audienceIds = audience.map((entry) => entry.bot.id);
    const requested = payload?.targets ?? null;
    const missingTargets = requested ? requested.filter((botId) => !entries.some((entry) => entry.bot.id === botId)) : [];
    const isSubmit = !payload;
    if (isSubmit) for (const botId of audienceIds) submittingTargetsRef.current.add(botId);
    setBusy(true);
    try {
      const messageId = payload?.messageId ?? newMessageId();
      const wire = toWire(files);
      rememberSent(messageId, outgoing, files);
      const created: Record<string, string> = {};
      const failures: string[] = [];
      const failedIds: string[] = [];
      const deliveredIds: string[] = [];
      let delivered = 0;
      const prompts = payload?.prompts ?? {};
      if (!audience.length) {
        if (!payload) {
          updateDraft((current) => current || text);
          updateAttachments((current) => current.length ? current : files);
          updateQuoted((current) => current ?? quote);
        }
        return { ok: missingTargets.length > 0, failed: [], deferred: missingTargets, delivered: 0, messageId, prompts, targets: [] };
      }
      // A new message joins the tail of each member's existing backlog instead of jumping ahead.
      const backlogTargets = payload ? null : new Set(readGroupQueuedMessages(queueKey).flatMap((item) => item.targets ?? entries.map((entry) => entry.bot.id)));
      const deferred = [
        ...missingTargets,
        ...audience
          .filter((entry) => !queueReady || isPausedNow(entry.bot.id) || stopTarget?.entry.bot.id === entry.bot.id || (!!payload && blockedTargets.has(entry.bot.id)) || (backlogTargets?.has(entry.bot.id) ?? false) || isEntryBusy(entry))
          .map((entry) => entry.bot.id),
      ];
      const deferredSet = new Set(deferred);
      const sending = audience.filter((entry) => !deferredSet.has(entry.bot.id));
      const recipients = mentioned.length ? entries.filter((entry) => addressed.has(entry.bot.id)).map((entry) => entry.bot.name) : undefined;
      for (const entry of audience) {
        if (!prompts[entry.bot.id]) {
          prompts[entry.bot.id] = groupPrompt({ chat: groupChat, self: entry.bot, bots, history, text: outgoing, recipients, router: !mentioned.length && entry.bot.id === roomLeadId, task: currentTask && history.length === 0 ? { title: currentTask.title, brief: currentTask.brief } : null });
        }
      }
      await Promise.all(
        sending.map(async (entry) => {
          try {
            const prompt = prompts[entry.bot.id]!;
            const agentId = threads.current[entry.bot.id] ?? entry.member.agentId;
            if (agentId) {
              await api.agents.ref(agentId).send(prompt, {
                messageId,
                activeTurnBehavior: "queue",
                ...(wire.images.length ? { images: wire.images } : {}),
                ...(wire.attachments.length ? { attachments: wire.attachments } : {}),
              });
            } else created[entry.bot.id] = await startMember(entry, prompt, outgoing, messageId, wire);
            delivered += 1;
            deliveredIds.push(entry.bot.id);
          } catch (error) {
            failures.push(`${entry.bot.name}: ${errorText(error)}`);
            failedIds.push(entry.bot.id);
          }
        }),
      );
      for (const [botId, agentId] of Object.entries(created)) threads.current[botId] = agentId;
      if (Object.keys(created).length) {
        try {
          if (!(await onThreads(created))) toast.error(t("Room chat was created, but saving members failed. Send another message to retry."));
        } catch (error) {
          toast.error(t("Room chat was created, but saving members failed: {{error}}", { error: errorText(error) }));
        }
      }
      if (failedIds.length || deliveredIds.length) {
        setBlockedTargets((current) => {
          const next = new Set(current);
          for (const botId of deliveredIds) next.delete(botId);
          for (const botId of failedIds) next.add(botId);
          return next;
        });
      }
      if (failures.length) toast.error(t("Failed to send — {{failures}}", { failures: failures.join(t("list separator semicolon")) }));
      if (delivered === 0 && deferred.length === 0) {
        if (!payload) {
          updateDraft((current) => current || text);
          updateAttachments((current) => current.length ? current : files);
          updateQuoted((current) => current ?? quote);
        }
        return { ok: false, failed: failedIds, deferred: [], delivered, messageId, prompts, targets: audienceIds };
      }
      return { ok: true, failed: failedIds, deferred, delivered, messageId, prompts, targets: audienceIds };
    } finally {
      if (isSubmit) for (const botId of audienceIds) submittingTargetsRef.current.delete(botId);
      setBusy(false);
    }
  };

  const sendRef = useRef(send);
  sendRef.current = send;
  useEffect(() => {
    if (!seed || seed.roomId !== groupChat.id || seed.threadId !== thread.id) return;
    if (rows.some((item) => item.row.kind === "user" && (item.row.messageId === seed.id || item.row.clientMessageId === seed.id))) {
      removeGroupQueuedMessage(queueKey, seed.id);
      if (seedCleared.current !== seed.id) {
        seedCleared.current = seed.id;
        void onSeedSent?.(seed.id);
      }
      return;
    }
    if (!queueReady || !chatsReady || !roomLeadId) return;
    const lead = entries.find((entry) => entry.bot.id === roomLeadId);
    if (!lead) return;
    const prompt = groupPrompt({ chat: groupChat, self: lead.bot, bots, history, text: seed.text, recipients: undefined, router: true, task: null });
    enqueueGroupMessageOnce(queueKey, {
      id: seed.id,
      messageId: seed.id,
      text: seed.text,
      attachments: [],
      quote: null,
      targets: [roomLeadId],
      prompts: { [roomLeadId]: prompt },
    });
  }, [bots, chatsReady, entries, groupChat, history, onSeedSent, queueKey, queueReady, roomLeadId, rows, seed, thread.id]);
  const submit = async () => {
    if (!api || busy || (!draft.trim() && attachments.length === 0)) return;
    if (editingIdRef.current) {
      // Editing keeps the item in its queue position with its remaining targets and
      // pause state; syncEditing only changes its identity when the content changed.
      syncEditing();
      editingIdRef.current = null;
      setEditingId(null);
      setDraftValue("");
      setAttachmentsValue([]);
      setQuotedValue(null);
      return;
    }
    const text = draft;
    const files = attachments;
    const quote = quoted;
    const result = await send(undefined);
    const remaining = [...new Set([...result.deferred, ...result.failed])];
    if (result.ok && remaining.length) {
      const pausedNow = new Set(pendingStopRef.current);
      for (const item of readGroupQueuedMessages(queueKey)) for (const id of item.pausedTargets ?? []) pausedNow.add(id);
      const pausedTargets = remaining.filter((botId) => pausedNow.has(botId));
      enqueueGroupMessage(queueKey, {
        id: newAttachmentId(),
        messageId: result.messageId,
        text,
        attachments: files,
        quote,
        targets: remaining,
        prompts: result.prompts,
        ...(pausedTargets.length ? { pausedTargets } : {}),
      });
    }
    for (const botId of result.targets) pendingStopRef.current.delete(botId);
  };
  const queuedByKeyDown = useRef(false);
  // Browsers don't fire keypress for Cmd/Ctrl+Enter, so the queue shortcut listens on keydown.
  useEffect(
    () =>
      listenForQueueShortcut(
        domNode(inputRef.current),
        () => !((!draft.trim() && attachments.length === 0) || entries.length === 0 || pending.length > 0),
        () => {
          // keypress may follow keydown; skip that second copy.
          queuedByKeyDown.current = true;
          void submit();
          setTimeout(() => { queuedByKeyDown.current = false; }, 0);
        },
      ),
    [draft, attachments, quoted, pending.length, entries.length, api, busy],
  );
  const removeQueued = (id: string) => removeGroupQueuedMessage(queueKey, id);
  const syncEditing = () => {
    const id = editingIdRef.current;
    if (!id) return;
    const current = editState.current;
    const stored = readGroupQueuedMessages(queueKey).find((entry) => entry.id === id);
    if (!current.draft.trim() && current.attachments.length === 0) {
      removeGroupQueuedMessage(queueKey, id);
      editingIdRef.current = null;
      setEditingId(null);
      return;
    }
    if (!stored) return;
    const same = stored.text === current.draft
      && JSON.stringify(stored.attachments) === JSON.stringify(current.attachments)
      && JSON.stringify(stored.quote ?? null) === JSON.stringify(current.quoted ?? null);
    if (same) return;
    // Only a real edit invalidates rendered prompts and gives the message a new identity.
    const next: GroupQueuedMessage = { ...stored, text: current.draft, attachments: current.attachments, quote: current.quoted ?? null, messageId: newMessageId() };
    delete next.prompts;
    updateGroupQueuedMessage(queueKey, next);
  };
  const editQueued = (item: { id: string; text: string; attachments: ComposerAttachment[]; quote?: QuotedMessage | null; targets?: string[] }) => {
    if (!readGroupQueuedMessages(queueKey).some((entry) => entry.id === item.id)) return;
    if (sendingQueueId === item.id) return;
    if (editingIdRef.current) syncEditing();
    editingIdRef.current = item.id;
    setEditingId(item.id);
    setDraftValue(item.text);
    setAttachmentsValue(item.attachments);
    setQuotedValue(item.quote ?? null);
    inputRef.current?.focus();
  };
  // Keep the queued copy in sync so navigating away mid-edit doesn't lose the changes.
  useEffect(() => {
    if (editingIdRef.current) syncEditing();
  }, [draft, attachments, quoted, queueKey]);

  const requestStop = (entry: MemberEntry) => {
    const agentId = threads.current[entry.bot.id] ?? entry.member.agentId;
    if (!agentId || !api) return;
    const chat = chats[entries.findIndex((item) => item.bot.id === entry.bot.id)];
    const agent = chat?.agent;
    if (!agent || !agentHasActiveWork(agent)) return;
    setStopTarget({
      entry,
      agentId,
      turnId: agent.activeTurn?.turnId ?? null,
      permissionIds: (agent.pendingPermissions ?? []).map((permission) => permission.id),
    });
  };

  const confirmStop = async () => {
    const target = stopTarget;
    setStopTarget(null);
    if (!target || !api || stopping) return;
    setStopping(true);
    const botId = target.entry.bot.id;
    const queuedForMember = readGroupQueuedMessages(queueKey).some((item) => item.targets === undefined || item.targets.includes(botId));
    const inFlightSubmit = submittingTargetsRef.current.has(botId);
    const wasPaused = isPausedNow(botId);
    const needsPause = wasPaused || queuedForMember || inFlightSubmit;
    const pendingAdded = inFlightSubmit && !wasPaused;
    if (needsPause) {
      if (pendingAdded) pendingStopRef.current.add(botId);
      if (queuedForMember) pauseGroupQueuedTarget(queueKey, botId);
    }
    try {
      const result = await stopAgent(api, target.agentId, { turnId: target.turnId, permissionIds: target.permissionIds });
      if (!result.stopped) {
        // The confirmed stop did not run; roll back only the pause this confirmation added.
        if (!wasPaused) {
          if (pendingAdded) pendingStopRef.current.delete(botId);
          resumeGroupQueuedTarget(queueKey, botId);
        }
        toastRef.current.show(t(result.reason === "changed" ? "That turn already ended or changed, so nothing was stopped." : "There was no active turn to stop."));
      }
    } catch (error) {
      if (!wasPaused) {
        if (pendingAdded) pendingStopRef.current.delete(botId);
        resumeGroupQueuedTarget(queueKey, botId);
      }
      toastRef.current.error(t("{{name}} failed to stop: {{error}}", { name: target.entry.bot.name, error: errorText(error) }));
    } finally {
      setStopping(false);
    }
  };

  const requestPrioritize = (item: GroupQueuedMessage) => {
    if (!queued.some((entry) => entry.id === item.id)) return;
    if (sendingQueueId === item.id) return;
    setPriorityDialog({ itemId: item.id });
  };

  const confirmPriority = () => {
    const dialog = priorityDialog;
    setPriorityDialog(null);
    if (!dialog) return;
    prioritizeGroupQueuedMessage(queueKey, dialog.itemId);
  };

  const resumeMember = (botId: string) => {
    pendingStopRef.current.delete(botId);
    resumeGroupQueuedTarget(queueKey, botId);
    setBlockedTargets((current) => {
      if (!current.has(botId)) return current;
      const next = new Set(current);
      next.delete(botId);
      return next;
    });
  };

  const retryMember = (botId: string) => {
    setBlockedTargets((current) => {
      if (!current.has(botId)) return current;
      const next = new Set(current);
      next.delete(botId);
      return next;
    });
  };

  const targetIdsFor = (item: GroupQueuedMessage) => item.targets ?? entries.map((entry) => entry.bot.id);
  const targetBlocked = (botId: string) => pausedMembers.has(botId) || blockedTargets.has(botId) || stopTarget?.entry.bot.id === botId;
  const deliverableTargets = (item: GroupQueuedMessage) => targetIdsFor(item).filter((botId) => entries.some((entry) => entry.bot.id === botId) && !targetBlocked(botId) && !isBotBusy(botId));
  const pickQueued = (items: readonly GroupQueuedMessage[]) => items.find((item) => deliverableTargets(item).length > 0) ?? null;
  const namesFor = (ids: Iterable<string>) => [...ids].map((botId) => entries.find((entry) => entry.bot.id === botId)?.bot.name).filter((name): name is string => !!name);
  const pausedNames = namesFor(pausedMembers);
  const blockedNames = namesFor(blockedTargets);

  // One queued room message goes out at a time, to whichever targets are idle.
  useQueueDrain({
    queue: queued,
    canDrain: shouldDrainQueue({
      busy: busy || !queueReady || !chatsReady || !!editingId || !!priorityDialog || pickQueued(queued) === null,
      queued: queued.length,
      inFlight: false,
      hasAgent: !!api,
    }),
    pick: pickQueued,
    readQueue: () => readGroupQueuedMessages(queueKey),
    send: async (next) => {
      let item = next;
      if (!item.messageId) {
        item = { ...item, messageId: newMessageId() };
        updateGroupQueuedMessage(queueKey, item);
      }
      setSendingQueueId(item.id);
      try {
        const result = await sendRef.current({ text: item.text, attachments: item.attachments, quote: item.quote, targets: item.targets, messageId: item.messageId, prompts: item.prompts ?? {} });
        const liveNow = readGroupQueuedMessages(queueKey).find((entry) => entry.id === item.id);
        if (!liveNow || liveNow.messageId !== item.messageId) {
          // Removed or given a new identity while the RPC was in flight: never overwrite it.
          return result.failed.length ? "failed" : "waiting";
        }
        const remaining = [...new Set([...result.deferred, ...result.failed])];
        if (result.ok && result.delivered > 0 && remaining.length === 0) return "sent";
        // Merge into the live item so a Stop pause or newer targets saved while this RPC
        // was in flight are never overwritten by the stale snapshot.
        if (remaining.length || Object.keys(result.prompts).length) {
          updateGroupQueuedMessage(queueKey, { ...liveNow, prompts: result.prompts, ...(remaining.length ? { targets: remaining } : {}) });
        }
        if (result.failed.length) return "failed";
        if (result.delivered > 0) return "partial";
        return "waiting";
      } finally {
        setSendingQueueId((current) => (current === item.id ? null : current));
      }
    },
    remove: (id) => removeGroupQueuedMessage(queueKey, id),
    cooldownMs: 700,
    awaitRunning: true,
    running: runningNames.length > 0,
    onSent: (result, item) => {
      if (result === "sent" && seedId.current === item.id) void onSeedSent?.(item.id);
    },
  });

  const loadOlder = () => {
    if (chats.some((chat) => chat.loadingOlder)) return;
    const pending = chats.filter((chat) => chat.hasOlder);
    if (!pending.length) return;
    if (nativeScroll && !initialFollow.current && !nearBottom.current) {
      nativeAnchor.current = { offset: scrollMetrics.current.offset, remaining: pending.length };
      nativePrepend.current = false;
      nativeSkipHeight.current = false;
    }
    // useChat queues an older read when a sync is busy; the web anchor restores
    // the row by key and the native anchor compensates the measured prepend.
    for (const chat of pending) chat.loadOlder();
  };
  // A short tail page doesn't scroll, so older history would be unreachable.
  const fillViewport = () => {
    const { height, viewport } = scrollMetrics.current;
    if (height > 0 && height <= viewport + 96) loadOlder();
  };
  const captureRoomAnchor = () => {
    readingAnchor.current = anchorWebList(scrollRef.current, ROOM_ROW_TESTID_PREFIX);
  };
  const restoreRoomAnchor = () => {
    const anchor = readingAnchor.current;
    if (!anchor || nearBottom.current) return;
    const offset = webListRowOffset(scrollRef.current, ROOM_ROW_TESTID_PREFIX, anchor.key);
    if (offset === null) {
      readingAnchor.current = null;
      return;
    }
    const delta = offset - anchor.offset;
    if (Math.abs(delta) < 0.5) return;
    scrollWebListBy(scrollRef.current, delta);
  };
  const onScroll = (event: { nativeEvent: { contentOffset: { y: number }; contentSize: { height: number }; layoutMeasurement: { height: number } } }) => {
    const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
    const previousOffset = scrollMetrics.current.offset;
    scrollMetrics.current = { height: contentSize.height, offset: contentOffset.y, viewport: layoutMeasurement.height };
    const bottom = contentSize.height - contentOffset.y - layoutMeasurement.height < 64;
    if (!initialFollow.current || bottom) {
      nearBottom.current = bottom;
      setAtBottom((current) => (current === bottom ? current : bottom));
    }
    if (nearBottom.current) {
      readingAnchor.current = null;
      nativeAnchor.current = null;
      nativePrepend.current = false;
      nativeSkipHeight.current = false;
    } else if (nativeAnchor.current) {
      // The reader may move while the page loads; compensate from where they are now.
      nativeAnchor.current.offset = contentOffset.y;
    }
    if (initialFollow.current || !userScroll.current) return;
    if (bottom) {
      readingAnchor.current = null;
      return;
    }
    captureRoomAnchor();
    const movedUp = contentOffset.y < previousOffset - 0.5;
    const direction = gestureDirection.current !== 0 ? gestureDirection.current : movedUp ? -1 : 1;
    if (direction < 0 && contentOffset.y < 96 && contentSize.height > layoutMeasurement.height + 96) {
      userScroll.current = false;
      gestureDirection.current = 0;
      loadOlder();
    }
  };
  const onLayout = (event: { nativeEvent: { layout: { height: number } } }) => {
    scrollMetrics.current.viewport = event.nativeEvent.layout.height;
    if (initialFollow.current || nearBottom.current) {
      readingAnchor.current = null;
      nativeAnchor.current = null;
      nativePrepend.current = false;
      nativeSkipHeight.current = false;
      scrollRef.current?.scrollToEnd({ animated: false });
    } else {
      // Keyboard/rotation layout changes are not prepends.
      if (nativeScroll && nativeAnchor.current) nativeSkipHeight.current = true;
      restoreRoomAnchor();
    }
    fillViewport();
  };
  const onContentSizeChange = (_width: number, height: number) => {
    const previousHeight = scrollMetrics.current.height;
    scrollMetrics.current.height = height;
    if (initialFollow.current || nearBottom.current) {
      readingAnchor.current = null;
      nativeAnchor.current = null;
      nativePrepend.current = false;
      nativeSkipHeight.current = false;
      scrollRef.current?.scrollToEnd({ animated: false });
    } else if (nativeScroll) {
      const anchor = nativeAnchor.current;
      const delta = height - previousHeight;
      const prepended = nativePrepend.current;
      const skip = nativeSkipHeight.current && !prepended;
      nativePrepend.current = false;
      nativeSkipHeight.current = false;
      if (anchor && delta > 0 && !skip && prepended) {
        const y = anchor.offset + delta;
        anchor.offset = y;
        anchor.remaining = Math.max(0, anchor.remaining - 1);
        scrollMetrics.current.offset = y;
        scrollRef.current?.scrollTo({ y, animated: false });
        if (anchor.remaining <= 0 && !chats.some((chat) => chat.loadingOlder)) nativeAnchor.current = null;
      }
    } else {
      restoreRoomAnchor();
    }
    fillViewport();
  };

  // Keep row elements stable while the draft changes; only timeline or bookmark changes rebuild them.
  const renderedRows = useMemo(() => displayRows.map((entry) => {
    if (entry.kind === "process") {
      const expanded = expandedProcess.has(entry.turnKey);
      return (
        <View key={entry.key} testID={`${ROOM_ROW_TESTID_PREFIX}${entry.key}`} style={{ width: "100%", maxWidth: CONTENT_MAX_WIDTH, alignSelf: "center", paddingHorizontal: 16, paddingVertical: 4 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={expanded ? t("Collapse {{name}}'s execution process", { name: entry.name }) : t("Expand {{name}}'s execution process", { name: entry.name })}
            onPress={() => toggleProcess(entry.turnKey)}
            style={({ pressed }) => ({ alignSelf: "flex-start", flexDirection: "row", alignItems: "center", gap: 4, paddingVertical: 4, opacity: pressed ? 0.7 : 1 })}
          >
            <Icon name={expanded ? "ChevronDown" : "ChevronRight"} size={12} color={colors.foregroundMuted} />
            <Icon name="ListChecks" size={13} color={colors.foregroundMuted} />
            <Text style={{ fontSize: ui(12), color: colors.foregroundMuted }}>{t("{{name}} execution process · {{count}} steps", { name: entry.name, count: entry.count })}</Text>
          </Pressable>
        </View>
      );
    }
    const item = entry.item;
    const bookmarkChatId = item.owner.member.agentId ?? item.chat.agent?.id;
    const saved = bookmarkChatId ? savedBookmarks.has(`${item.owner.bot.id}:${bookmarkChatId}:${item.bookmarkKey}`) : false;
    const context: RowContext = {
      colors,
      compact: layout.compact,
      cwd: item.chat.agent?.cwd,
      attachmentsFor: (row) => sentAttachments(row),
      agentId: item.member?.member.agentId ?? null,
      botId: item.member?.bot.id ?? null,
      voice: item.member?.bot.voice.readReplies ? item.member.bot.voice.name : null,
      bookmarkedRows: saved ? new Set([item.row.key, item.bookmarkKey]) : undefined,
      quoteMessage: (row) => {
        setQuotedValue({ text: row.text, role: row.kind });
        inputRef.current?.focus();
      },
      bookmarkMessage: bookmarkChatId
        ? (row, save) => {
            const bookmark = {
              botId: item.owner.bot.id,
              hostId: host.key,
              chatId: bookmarkChatId,
              rowKey: item.bookmarkKey,
              role: row.kind,
              chatTitle: `${groupChat.name} · ${thread.title || t("Untitled topic")}`.slice(0, 200),
              messageAt: row.timestamp,
              createdAt: new Date().toISOString(),
            };
            void commitRef.current((values) => ({ ...values, bookmarks: setMessageBookmark(values.bookmarks ?? [], bookmark, save) }))
              .then((ok) => ok && toastRef.current.show(t(save ? "Message saved" : "Bookmark removed"), { variant: "success" }))
              .catch((error) => toastRef.current.error(errorText(error)));
          }
        : undefined,
      openBotChat,
      adoptRoomAgent,
      openTaskTopic: (roomId, threadId) => { if (roomId === groupChat.id) onOpenThread?.(threadId); },
    };
    if (item.process) {
      return (
        <View key={item.key} testID={`${ROOM_ROW_TESTID_PREFIX}${item.key}`} style={{ width: "100%", maxWidth: CONTENT_MAX_WIDTH, alignSelf: "center", paddingHorizontal: 8, marginBottom: 2 }}>
          <View style={{ marginLeft: 34, paddingLeft: 14, borderLeftWidth: 1, borderLeftColor: colors.border }}>
            <RowContent row={item.row} context={context} compactBottom={false} plainAssistant hideActions />
          </View>
        </View>
      );
    }
    return (
      item.member ? (
        <View key={item.key} testID={`${ROOM_ROW_TESTID_PREFIX}${item.key}`} style={{ width: "100%", maxWidth: CONTENT_MAX_WIDTH, alignSelf: "center", paddingHorizontal: 8, marginBottom: 10 }}>
          <View style={{ width: "100%", maxWidth: 760, alignSelf: "flex-start", flexDirection: "row", alignItems: "flex-start", gap: 10 }}>
            <View style={{ paddingTop: 2 }}><Avatar avatar={item.member.bot.avatar} size={28} /></View>
            <View style={{ flex: 1, minWidth: 0 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 4, paddingBottom: 6 }}>
                <Text style={{ flex: 1, minWidth: 0, fontSize: ui(12), fontWeight: "600", color: colors.foreground }}>{item.member.bot.name}</Text>
              </View>
              <View style={{ borderRadius: 14, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, overflow: "hidden" }}>
                <RowFrame gapBelow={6}>
                  <RowContent row={item.row} context={context} compactBottom={false} hideActions plainAssistant />
                </RowFrame>
              </View>
              {item.row.kind === "assistant" && (context.quoteMessage || context.bookmarkMessage) ? (
                <View style={{ flexDirection: "row", alignItems: "center", gap: 4, marginTop: 4, marginLeft: 4 }}>
                  <RowActions row={item.row} context={context} />
                </View>
              ) : null}
            </View>
          </View>
        </View>
      ) : (
        <View key={item.key} testID={`${ROOM_ROW_TESTID_PREFIX}${item.key}`} style={{ width: "100%", maxWidth: CONTENT_MAX_WIDTH, alignSelf: "center" }}>
          <RowFrame gapBelow={4}>
            <RowContent row={item.row} context={context} compactBottom={false} plainAssistant />
          </RowFrame>
        </View>
      )
    );
  }), [displayRows, expandedProcess, savedBookmarks, colors, layout.compact, host.key, groupChat, thread, typeVersion, openBotChat, adoptRoomAgent, setQuotedValue, toggleProcess]);

  return (
    <View style={{ flex: 1, backgroundColor: colors.surface0 }}>
      {layout.compact ? (
        <View testID="room-header" style={{ height: 48, flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 4, borderBottomWidth: 1, borderBottomColor: colors.border }}>
          {onBack ? <HeaderButton colors={colors} compact icon="List" label={t("Open chat list")} onPress={onBack} /> : null}
          <Pressable
            testID="room-members-toggle"
            accessibilityRole="button"
            accessibilityLabel={`${groupChat.name} · ${membersOpen ? t("Hide members") : t("Show members")}`}
            accessibilityState={{ expanded: membersOpen }}
            onPress={() => {
              if (!membersOpen) inputRef.current?.blur();
              setMembersOpen(!membersOpen);
            }}
            style={({ pressed }) => ({ flex: 1, minWidth: 0, height: 44, flexDirection: "row", alignItems: "center", gap: 6, borderRadius: 8, backgroundColor: pressed ? colors.surface1 : "transparent" })}
          >
            <GroupChatAvatar colors={colors} groupChat={groupChat} bots={bots} size={28} />
            <Text testID="room-title" numberOfLines={1} style={{ minWidth: 0, flexShrink: 1, fontSize: ui(15), fontWeight: "600", letterSpacing: -0.1, color: colors.foreground }}>{groupChat.name}</Text>
            <View testID="room-members-chevron" style={{ width: 15, height: 15, flexShrink: 0, alignItems: "center", justifyContent: "center" }}>
              <Icon name={membersOpen ? "ChevronUp" : "ChevronDown"} size={15} color={colors.foregroundMuted} />
            </View>
          </Pressable>
          <TasksButton colors={colors} count={taskCount} compact onPress={() => setTasksOpen(true)} />
        </View>
      ) : (
        <View testID="room-header" style={{ height: 36, flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 12, borderBottomWidth: 1, borderBottomColor: colors.border }}>
          {onBack ? <HeaderButton colors={colors} compact={false} icon="ArrowLeft" label={t("Back to bots")} onPress={onBack} /> : null}
          <GroupChatAvatar colors={colors} groupChat={groupChat} bots={bots} size={26} />
          <Text numberOfLines={1} style={{ minWidth: 0, flexShrink: 1, fontSize: ui(14), fontWeight: "600", letterSpacing: -0.1, color: colors.foreground }}>{groupChat.name}</Text>
          <Text numberOfLines={1} style={{ minWidth: 0, flexShrink: 1, fontSize: ui(13), color: colors.foregroundMuted }}>· {thread.title || t("Untitled topic")}</Text>
          <View style={{ flex: 1 }} />
          <TasksButton colors={colors} count={taskCount} onPress={() => setTasksOpen(true)} />
          <View style={{ flexDirection: "row", borderRadius: 999, padding: 2, backgroundColor: colors.surface1, borderWidth: 1, borderColor: colors.border }}>
            {entries.slice(0, 5).map((entry, index) => (
              <View key={entry.bot.id} style={{ marginLeft: index ? -6 : 0 }}>
                <Avatar avatar={entry.bot.avatar} size={22} />
              </View>
            ))}
          </View>
        </View>
      )}

      {layout.compact && membersOpen ? (
        <View testID="room-members" style={{ borderBottomWidth: 1, borderBottomColor: colors.border, backgroundColor: colors.surface1 }}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingLeft: 12, paddingRight: 2 }}>
            <Text style={{ fontSize: ui(11), fontWeight: "600", letterSpacing: 0.4, color: colors.foregroundMuted }}>{t("Members")} · {roomMembers.length}</Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("Hide members")}
              onPress={() => setMembersOpen(false)}
              style={({ pressed }) => ({ width: 44, height: 44, alignItems: "center", justifyContent: "center", borderRadius: 8, backgroundColor: pressed ? colors.surface2 : "transparent" })}
            >
              <Icon name="ChevronUp" size={16} color={colors.foregroundMuted} />
            </Pressable>
          </View>
          <ScrollView testID="room-members-scroll" style={{ maxHeight: 168 }} contentContainerStyle={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8, paddingHorizontal: 12, paddingBottom: 10 }}>
            {roomMembers.length ? (
              roomMembers.map((bot) => (
                <View key={bot.id} style={{ flexDirection: "row", alignItems: "center", gap: 6, maxWidth: "100%", paddingVertical: 4, paddingHorizontal: 8, borderRadius: 999, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0 }}>
                  <Avatar avatar={bot.avatar} size={20} />
                  <Text numberOfLines={1} style={{ minWidth: 0, flexShrink: 1, fontSize: ui(12.5), color: bot.archived ? colors.foregroundMuted : colors.foreground }}>
                    {bot.name}{bot.archived ? ` · ${t("Archived")}` : ""}
                  </Text>
                </View>
              ))
            ) : (
              <Text style={{ fontSize: ui(12), color: colors.foregroundMuted }}>{t("No members")}</Text>
            )}
          </ScrollView>
        </View>
      ) : null}

      {currentTask ? (
        <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8, paddingHorizontal: layout.compact ? 12 : 16, paddingVertical: 7, borderBottomWidth: 1, borderBottomColor: colors.border, backgroundColor: colors.surface1 }}>
          <Icon name="ListChecks" size={14} color={colors.foregroundMuted} />
          <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
            <Text numberOfLines={1} style={{ fontSize: ui(12.5), color: colors.foreground }}>{currentTask.title}</Text>
            {currentTask.brief ? <Text numberOfLines={2} style={{ fontSize: ui(11.5), color: colors.foregroundMuted }}>{currentTask.brief}</Text> : null}
          </View>
          <TaskStatusPill colors={colors} status={currentTask.status} />
          <Pressable accessibilityRole="button" accessibilityLabel={t("Tasks")} onPress={() => setTasksOpen(true)} style={({ pressed }) => ({ padding: 4, borderRadius: 6, backgroundColor: pressed ? colors.surface2 : "transparent" })}>
            <Icon name="ChevronRight" size={14} color={colors.foregroundMuted} />
          </Pressable>
        </View>
      ) : null}
      {tasksOpen ? (
        <TasksPanel
          colors={colors}
          room={panelRoom}
          sourceThread={thread}
          bots={bots}
          tasks={tasksQuery.data?.tasks ?? []}
          loading={tasksQuery.isLoading}
          error={tasksQuery.isError ? errorText(tasksQuery.error) : null}
          onClose={() => setTasksOpen(false)}
          onOpenThread={onOpenThread ?? (() => {})}
          ensureTaskThread={ensureTask}
          onPreserveTaskThreads={onPreserveTaskThreads ?? (async () => false)}
          onChanged={() => void tasksQuery.refetch()}
        />
      ) : null}

      {entries.length === 0 ? (
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 12, padding: 24 }}>
          <Text style={{ color: colors.foreground, fontSize: ui(16) }}>{t("This room has no available bots")}</Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: ui(14), textAlign: "center" }}>{t("Group rooms only use bots on this host. Deleted or archived bots don't appear here.")}</Text>
        </View>
      ) : (
        <View
          style={{ flex: 1 }}
          {...(layout.platform === "web" ? {
            onWheel: (event?: { deltaY?: number; nativeEvent?: { deltaY?: number } }) => {
              initialFollow.current = false;
              userScroll.current = true;
              const delta = event?.deltaY ?? event?.nativeEvent?.deltaY ?? 0;
              gestureDirection.current = delta < 0 ? -1 : delta > 0 ? 1 : 0;
            },
            onTouchStart: () => { initialFollow.current = false; userScroll.current = true; gestureDirection.current = 0; },
            onPointerDown: () => { initialFollow.current = false; userScroll.current = true; gestureDirection.current = 0; },
            // Momentum scroll events continue after pointerup; keep tracking.
            onPointerUp: () => { gestureDirection.current = 0; },
          } : {})}
        >
        <ScrollView ref={scrollRef} style={{ flex: 1 }} contentContainerStyle={{ paddingVertical: 10 }} onScroll={onScroll} scrollEventThrottle={16} onScrollBeginDrag={() => { initialFollow.current = false; userScroll.current = true; gestureDirection.current = 0; }} onLayout={onLayout} onContentSizeChange={onContentSizeChange}>
          {rows.length === 0 && !loading && failedChats.length === 0 ? (
            <View style={{ alignItems: "center", gap: 12, padding: 32 }}>
              <GroupChatAvatar colors={colors} groupChat={groupChat} bots={bots} size={72} />
              <Text style={{ color: colors.foreground, fontSize: ui(20), fontWeight: "600", letterSpacing: -0.3 }}>{groupChat.name}</Text>
              <Text style={{ color: colors.foregroundMuted, fontSize: ui(13) }}>{thread.title || t("Untitled topic")}</Text>
              <View style={{ flexDirection: "row" }}>
                {entries.map((entry, index) => (
                  <View key={entry.bot.id} style={{ marginLeft: index ? -8 : 0 }}>
                    <Avatar avatar={entry.bot.avatar} size={30} />
                  </View>
                ))}
              </View>
              <Text style={{ color: colors.foregroundMuted, fontSize: ui(14), textAlign: "center", maxWidth: 420 }}>
                {t("{{names}} are ready. Messages go to the lead bot; use @everyone for the whole room.", { names: entries.map((entry) => entry.bot.name).join(t("list separator")) })}
              </Text>
            </View>
          ) : null}
          {loading ? <Text accessibilityLiveRegion="polite" style={{ padding: 16, fontSize: ui(13), color: colors.foregroundMuted }}>{t("Loading…")}</Text> : null}
          {failedChats.map(({ entry, chat }) => (
            <View key={entry.bot.id} accessibilityRole="alert" style={{ width: "100%", maxWidth: CONTENT_MAX_WIDTH, alignSelf: "center", paddingHorizontal: 16, paddingVertical: 8 }}>
              <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 10, padding: 12, borderWidth: 1, borderColor: colors.statusDanger, borderRadius: 12, backgroundColor: colors.surface1 }}>
                <Text style={{ flex: 1, minWidth: 180, color: colors.foreground, fontSize: ui(13) }}>{t("Couldn't refresh {{name}}'s chat history.", { name: entry.bot.name })}</Text>
                <Pressable accessibilityRole="button" accessibilityLabel={t("Retry {{name}}'s chat sync", { name: entry.bot.name })} accessibilityState={{ disabled: chat.retrying }} disabled={chat.retrying} onPress={chat.retry} style={{ minHeight: 44, paddingHorizontal: 12, justifyContent: "center" }}>
                  <Text style={{ color: colors.accent, fontSize: ui(13), fontWeight: "600" }}>{t(chat.retrying ? "Retrying…" : "Retry")}</Text>
                </Pressable>
              </View>
            </View>
          ))}
          {renderedRows}
          {runningNames.length ? (
            <Text accessibilityLiveRegion="polite" style={{ width: "100%", maxWidth: CONTENT_MAX_WIDTH, alignSelf: "center", paddingHorizontal: 16, paddingVertical: 10, fontSize: ui(13), color: colors.foregroundMuted }}>
              {t("{{names}} are replying…", { names: runningNames.join(t("list separator")) })}
            </Text>
          ) : null}
        </ScrollView>
        <ScrollToBottomButton
          colors={colors}
          visible={!atBottom && rows.length > 0}
          onPress={() => {
            initialFollow.current = true;
            nearBottom.current = true;
            readingAnchor.current = null;
            nativeAnchor.current = null;
            nativePrepend.current = false;
            nativeSkipHeight.current = false;
            userScroll.current = false;
            gestureDirection.current = 0;
            setAtBottom(true);
            scrollRef.current?.scrollToEnd({ animated: true });
          }}
        />
        </View>
      )}

      <View style={{ borderTopWidth: 1, borderTopColor: colors.border, padding: 12, paddingBottom: 12 + bottomInset, gap: 8, backgroundColor: colors.surface0 }}>
        <View style={{ width: "100%", maxWidth: CONTENT_MAX_WIDTH, alignSelf: "center", gap: 8 }}>
        {activeMembers.length ? (
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
            {activeMembers.map(({ entry }) => (
              <View key={entry.bot.id} style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingLeft: 8, paddingRight: 2, paddingVertical: 3, borderRadius: 999, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 }}>
                <Avatar avatar={entry.bot.avatar} size={16} />
                <Text style={{ fontSize: ui(12), color: colors.foreground }}>{entry.bot.name}</Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("Stop {{name}}", { name: entry.bot.name })}
                  onPress={() => requestStop(entry)}
                  style={({ pressed }) => ({ paddingHorizontal: 8, paddingVertical: 3, borderRadius: 999, backgroundColor: pressed ? colors.surface2 : "transparent" })}
                >
                  <Text style={{ fontSize: ui(12), color: colors.statusDanger }}>{t("Stop")}</Text>
                </Pressable>
              </View>
            ))}
          </View>
        ) : null}
        {pausedNames.length ? (
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
            <Text style={{ flex: 1, minWidth: 140, fontSize: ui(12), color: colors.foregroundMuted }}>{t("Queue paused for {{names}}", { names: pausedNames.join(t("list separator")) })}</Text>
            {[...pausedMembers].map((botId) => {
              const name = entries.find((entry) => entry.bot.id === botId)?.bot.name;
              return name ? (
                <Pressable key={botId} accessibilityRole="button" accessibilityLabel={t("Resume {{name}}'s queue", { name })} onPress={() => resumeMember(botId)} style={({ pressed }) => ({ paddingHorizontal: 8, paddingVertical: 4, borderRadius: 6, backgroundColor: pressed ? colors.surface2 : "transparent" })}>
                  <Text style={{ fontSize: ui(12), fontWeight: "600", color: colors.accent }}>{t("Resume")}</Text>
                </Pressable>
              ) : null;
            })}
          </View>
        ) : null}
        {blockedNames.length ? (
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
            <Text style={{ flex: 1, minWidth: 140, fontSize: ui(12), color: colors.foregroundMuted }}>{t("Couldn't send to {{names}}", { names: blockedNames.join(t("list separator")) })}</Text>
            {[...blockedTargets].map((botId) => {
              const name = entries.find((entry) => entry.bot.id === botId)?.bot.name;
              return name ? (
                <Pressable key={botId} accessibilityRole="button" accessibilityLabel={t("Retry {{name}}", { name })} onPress={() => retryMember(botId)} style={({ pressed }) => ({ paddingHorizontal: 8, paddingVertical: 4, borderRadius: 6, backgroundColor: pressed ? colors.surface2 : "transparent" })}>
                  <Text style={{ fontSize: ui(12), fontWeight: "600", color: colors.accent }}>{t("Retry")}</Text>
                </Pressable>
              ) : null;
            })}
          </View>
        ) : null}
        {selectedApproval ? (
          <View style={{ gap: 6 }}>
            {approvalGroups.length > 1 ? (
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 4 }}>
                {approvalGroups.map((group) => {
                  const selected = group.entry.bot.id === selectedApproval.entry.bot.id;
                  return (
                    <Pressable
                      key={group.entry.bot.id}
                      accessibilityRole="button"
                      accessibilityLabel={t("{{name}} needs confirmation", { name: group.entry.bot.name })}
                      accessibilityState={{ selected }}
                      onPress={() => setApprovalBotId(group.entry.bot.id)}
                      style={({ pressed }) => ({ paddingHorizontal: 8, paddingVertical: 3, borderRadius: 999, backgroundColor: selected ? colors.surface2 : pressed ? colors.surface1 : "transparent" })}
                    >
                      <Text style={{ fontSize: ui(12), color: selected ? colors.foreground : colors.foregroundMuted }}>
                        {group.entry.bot.name} · {group.permissions.length}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            ) : (
              <Text style={{ fontSize: ui(12), color: colors.foregroundMuted }}>{t("{{name}} needs your confirmation", { name: selectedApproval.entry.bot.name })}</Text>
            )}
            {selectedApproval.permissions.map((permission) => (
              <PermissionCard
                key={permission.id}
                colors={colors}
                permission={permission}
                api={api}
                agentId={selectedApproval.entry.member.agentId}
                compact={layout.compact}
                botId={selectedApproval.entry.bot.id}
                cwd={selectedApproval.chat.agent?.cwd}
              />
            ))}
          </View>
        ) : null}
        {mentionOptions.length ? (
          <View style={{ borderWidth: 1, borderColor: colors.border, borderRadius: 10, overflow: "hidden", backgroundColor: colors.surface1 }}>
            <ScrollView style={{ maxHeight: 220 }} keyboardShouldPersistTaps="handled">
              {mentionOptions.map((option, index) => (
                <Pressable
                  key={option.key}
                  accessibilityRole="button"
                  accessibilityLabel={option.label}
                  onPress={() => insertMention(option.label)}
                  style={({ pressed }) => ({
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 8,
                    paddingHorizontal: 12,
                    paddingVertical: 8,
                    borderTopWidth: index ? 1 : 0,
                    borderTopColor: colors.border,
                    backgroundColor: pressed ? colors.surface2 : "transparent",
                  })}
                >
                  {option.bot ? <Avatar avatar={option.bot.avatar} size={18} /> : <Icon name="Users" size={18} color={colors.foregroundMuted} />}
                  <Text style={{ fontSize: ui(14), color: colors.foreground }}>{option.label}</Text>
                </Pressable>
              ))}
            </ScrollView>
          </View>
        ) : null}
        {visibleQueued.length ? (
          <View style={{ gap: 6 }}>
            {visibleQueued.map((item) => {
              const waiting = item.targets?.flatMap((botId) => {
                const name = entries.find((entry) => entry.bot.id === botId)?.bot.name;
                return name ? [name] : [];
              }) ?? [];
              return (
                <View key={item.id} style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 12, paddingVertical: 8, borderRadius: 10, backgroundColor: colors.surface1, borderWidth: 1, borderColor: colors.border }}>
                  <Icon name="Clock" size={14} color={colors.foregroundMuted} />
                  <Text numberOfLines={2} style={{ flex: 1, minWidth: 0, fontSize: ui(13), color: colors.foregroundMuted }}>
                    {item.text || t("See the attached files.")}{waiting.length ? ` · ${t("Waiting for {{names}}", { names: waiting.join(t("list separator")) })}` : ""}
                  </Text>
                  <Pressable accessibilityRole="button" accessibilityLabel={t("Edit queued message")} disabled={sendingQueueId === item.id} onPress={() => editQueued(item)} style={{ padding: 2, opacity: sendingQueueId === item.id ? 0.4 : 1 }}>
                    <Icon name="Pencil" size={14} color={colors.foregroundMuted} />
                  </Pressable>
                  <Pressable accessibilityRole="button" accessibilityLabel={t("Steer queued message")} disabled={sendingQueueId === item.id} onPress={() => requestPrioritize(item)} style={{ height: 28, paddingHorizontal: 8, borderRadius: 14, flexDirection: "row", alignItems: "center", gap: 4, backgroundColor: colors.surface2, opacity: sendingQueueId === item.id ? 0.4 : 1 }}>
                    <Icon name="CornerUpLeft" size={12} color={colors.accent} />
                    <Text style={{ fontSize: ui(11), color: colors.accent }}>{t("Steer")}</Text>
                  </Pressable>
                  <Pressable accessibilityRole="button" accessibilityLabel={t("Remove queued message")} onPress={() => removeQueued(item.id)} style={{ padding: 2 }}>
                    <Icon name="X" size={14} color={colors.foregroundMuted} />
                  </Pressable>
                </View>
              );
            })}
          </View>
        ) : null}
        <View style={{ gap: 10, backgroundColor: colors.surface1, borderWidth: 1, borderColor: tokens.borderAccent, borderRadius: 16, paddingVertical: layout.compact ? 8 : 16, paddingHorizontal: layout.compact ? 12 : 16 }}>
          {quoted ? <QuotePreview colors={colors} quoted={quoted} onClear={() => setQuotedValue(null)} /> : null}
          {attachments.length > 0 || pending.length > 0 ? (
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              {attachments.map((attachment) => (
                <AttachmentPill
                  key={attachment.id}
                  colors={colors}
                  attachment={attachment}
                  alwaysShowRemove={layout.compact}
                  disabled={busy}
                  onRemove={() => updateAttachments((current) => current.filter((entry) => entry.id !== attachment.id))}
                />
              ))}
              {pending.map((entry) => (
                <PendingAttachmentPill key={entry.id} colors={colors} name={entry.name} />
              ))}
            </View>
          ) : null}
          <TextInput
            ref={inputRef}
            accessibilityLabel={t("Message the room")}
            value={draft}
            onChangeText={setDraftValue}
            onFocus={() => setMembersOpen(false)}
            placeholder={entries.length ? t("Message the lead bot (@everyone for all)…") : t("No available members")}
            placeholderTextColor={colors.foregroundMuted}
            multiline
            editable={entries.length > 0}
            onKeyPress={(event) => {
              if (layout.platform !== "web") return;
              const native = event.nativeEvent as { key?: string; shiftKey?: boolean; metaKey?: boolean; ctrlKey?: boolean; isComposing?: boolean; keyCode?: number };
              if (native.key === "Escape" && !priorityDialog && !stopTarget && activeMembers.length === 1) {
                event.preventDefault?.();
                requestStop(activeMembers[0]!.entry);
                return;
              }
              if (native.key !== "Enter" || native.shiftKey || native.isComposing || native.keyCode === 229) return;
              if ((!draft.trim() && attachments.length === 0) || entries.length === 0) return;
              if (native.metaKey || native.ctrlKey) {
                if (queuedByKeyDown.current) {
                  queuedByKeyDown.current = false;
                  event.preventDefault();
                  return;
                }
                if (pending.length > 0) return;
                event.preventDefault();
                void submit();
                return;
              }
              if (busy || pending.length > 0 || !api) return;
              event.preventDefault();
              void submit();
            }}
            style={{ width: "100%", minHeight: 22, maxHeight: 140, padding: 0, color: colors.foreground, fontSize: content(), textAlignVertical: "top", outlineWidth: 0 }}
          />
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginHorizontal: -6 }}>
            <AttachmentButton colors={colors} compact={layout.compact} disabled={!entries.length || busy} onFiles={addFiles} />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("Send")}
              disabled={!canSend}
              onPress={() => void submit()}
              style={({ pressed }) => ({ width: layout.compact ? 44 : 32, height: layout.compact ? 44 : 32, borderRadius: layout.compact ? 14 : 10, alignItems: "center", justifyContent: "center", backgroundColor: canSend ? colors.accent : colors.surface2, opacity: pressed ? 0.8 : 1 })}
            >
              <Icon name="ArrowUp" size={16} color={canSend ? colors.accentForeground : colors.foregroundMuted} />
            </Pressable>
          </View>
        </View>
        </View>
      </View>
      <ActionDialog
        colors={colors}
        open={!!priorityDialog}
        title={t("Steer after this turn?")}
        message={t("Steering a live turn can replace it on some providers and clear a pending permission. This version only queues safely: the message moves to the front and sends after the current turn ends.")}
        confirmLabel={t("Send after this turn")}
        cancelLabel={t("Keep queued")}
        onConfirm={confirmPriority}
        onCancel={() => setPriorityDialog(null)}
      />
      <ActionDialog
        colors={colors}
        open={!!stopTarget}
        title={t("Stop {{name}}?", { name: stopTarget?.entry.bot.name ?? "" })}
        message={`${t("This cancels the current task. It will not continue automatically. Chat history stays, and actions already completed are not undone. Queued messages stay queued and are paused until you resume them.")}${stopTarget?.permissionIds.length ? ` ${t("The pending permission request will be denied.")}` : ""}`}
        confirmLabel={t("Stop")}
        cancelLabel={t("Cancel")}
        destructive
        busy={stopping}
        onConfirm={confirmStop}
        onCancel={() => setStopTarget(null)}
      />
    </View>
  );
}
