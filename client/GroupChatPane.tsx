import { queueErrorMessage } from "./chat/queue-error";
import { useRoomDelivery, type RoomAgentAvailability, type RoomDeliveryPayload } from "./chat/useRoomDelivery";
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc, useSubscription } from "@getpaseo/plugin/client";
import { Icon, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { createContext, memo, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Platform, Pressable, Text, View, type TextInput as NativeTextInput } from "react-native";
import type { ComposerAttachment } from "../shared/attachments";
import { newAttachmentId } from "../shared/attachments";
import { BOT_LABEL, GROUP_CHAT_LABEL, GROUP_THREAD_LABEL, modeAppliesToAgent, type Bot, type GroupChat, type GroupChatThread, type Library } from "../shared/bot";
import { openTaskCount, withTaskThreads, type GroupTask } from "../shared/group-tasks";
import { groupPrompt, mentionQuery } from "../shared/group-chat";
import { setMessageBookmark, type MessageBookmark } from "../shared/bookmarks";
import { jevDebugWatchRpc, type JevDebugDecision, type JevDebugFallbackReason, type JevDebugWatchEvent } from "../shared/room-routing";
import { setAgentModeRpc } from "../shared/rpc";
import { Avatar } from "./Avatar";
import { GroupChatAvatar } from "./GroupChatAvatar";
import { AttachmentPill, PendingAttachmentPill } from "./AttachmentPill";
import { PermissionCard } from "./chat/Permission";
import { enqueueGroupMessage, enqueueGroupMessageOnce, pauseGroupQueuedTarget, readGroupQueuedMessages, removeGroupQueuedMessage, resumeGroupQueuedTarget, updateGroupQueuedMessage, useGroupQueue, type GroupQueuedMessage } from "./chat/group-queue";
import {
  claimNextPendingRoomDispatch, clearPendingLastTarget, enqueuePendingRoomDispatch, isActivePendingDispatch, PENDING_SENT_TTL_MS,
  readPendingLastTarget, readPendingRoomDispatches, removePendingRoomDispatch, removePendingStopTarget, savePendingLastTarget,
  stopPendingRoomDispatches, updatePendingRoomDispatch, usePendingRoomDispatches, type PendingRoomDispatch,
} from "./chat/pending-dispatch";
import { agentHasActiveWork, MAX_INPUT_HEIGHT, MIN_INPUT_HEIGHT_NATIVE, MIN_INPUT_HEIGHT_WEB, shouldDrainQueue } from "./chat/composer/logic";
import { useInputHeight } from "./chat/composer/height";
import { ActionDialog } from "./chat/ActionDialog";
import { useDraftStore } from "./chat/composer/drafts";
import { QuotePreview } from "./chat/QuotePreview";
import { TaskStatusPill, TasksButton, TasksPanel, useGroupTasks } from "./GroupTasks";
import { AttachmentButton } from "./chat/AttachmentButton";
import { useAttachmentUpload } from "./chat/useAttachmentUpload";
import { useQueueDrain } from "./chat/useQueueDrain";
import { type QuotedMessage } from "./chat/quote";
import type { StreamRow } from "./chat/stream/model";
import { RowActions, RowContent, RowFrame, type RowContext } from "./chat/stream/rows";
import { ScrollToBottomButton } from "./chat/stream/ui";
import { useBotHost, type BotHost, type LocalHost } from "./data";
import { CONTENT_MAX_WIDTH, confirmDialog, errorText, nativeTokens, placeholderColor } from "./native";
import { newMessageId, sentAttachments } from "./sent-attachments";
import { stopAgent } from "./stop-agent";
import { content, ui } from "./typography";
import { HeaderButton } from "./ui/HeaderButton";
import { t } from "./i18n";
import type { ChatState } from "./useChat";
import { RoomSubscriptions, useRoomAgents } from "./chat/room-agents";
import { useGroupTimeline, type MemberEntry } from "./chat/group-timeline";
import { useBotSettings } from "./useBotSettings";
import { domNode, listenForImagePaste, listenForQueueShortcut } from "./web";
import { ROOM_ROW_TESTID_PREFIX, useRoomScroll } from "./chat/useRoomScroll";
import { SuggestedReplies } from "./chat/SuggestedReplies";
import type { RecommendationWatchScope } from "../shared/recommendations";
import { isQueuedSuggestion, recommendationTurnKey as turnKeyFor, type RecommendationTurn } from "./chat/recommendations";

type Colors = PluginTheme["colors"];
const EMPTY_ATTACHMENTS: ComposerAttachment[] = [];
const EMPTY_DEBUG_DECISIONS: ReadonlyMap<string, JevDebugDecision> = new Map();

interface GroupRecommendations {
  colors: Colors;
  compact: boolean;
  hostKey: string;
  scope: RecommendationWatchScope;
  currentTurn: RecommendationTurn;
  visible: boolean;
  disabled: boolean;
  onSelect(text: string): void;
}

const GroupRecommendationsContext = createContext<GroupRecommendations | null>(null);

const GroupSuggestedRepliesData = memo(function GroupSuggestedRepliesData() {
  const recommendations = useContext(GroupRecommendationsContext);
  return recommendations ? <SuggestedReplies {...recommendations} /> : null;
});

function debugFallbackReason(reason: JevDebugFallbackReason): string {
  switch (reason) {
    case "cannot_route": return t("cannot route");
    case "low-confidence": return t("low confidence");
    case "invalid": return t("invalid response");
    case "failure": return t("failure");
    case "timeout": return t("timeout");
    case "target-unavailable": return t("target unavailable");
    case "unavailable": return t("configuration changed");
    default: return t("failure");
  }
}

function pendingStatusText(item: PendingRoomDispatch): string {
  switch (item.status) {
    case "queued": return t("Waiting to send");
    case "dispatching": return t("Dispatching…");
    case "sent": return t("Sent");
    default: return t("Not sent");
  }
}

function JevDebugRow({ decision, colors }: { decision: JevDebugDecision; colors: Colors }) {
  const [expanded, setExpanded] = useState(false);
  const candidates = Array.isArray(decision.candidates)
    ? decision.candidates.filter((candidate) => candidate && typeof candidate.option === "string")
    : [];
  const reason = typeof decision.fallbackReason === "string" ? debugFallbackReason(decision.fallbackReason) : null;
  const name = typeof decision.recipientName === "string" && decision.recipientName ? decision.recipientName : t("Unknown");
  const confidence = typeof decision.confidence === "number" && Number.isFinite(decision.confidence) ? String(decision.confidence) : t("Unknown");
  const elapsedMs = typeof decision.elapsedMs === "number" && Number.isFinite(decision.elapsedMs) ? decision.elapsedMs : 0;
  const model = typeof decision.model === "string" ? decision.model : t("Unknown");
  const selected = typeof decision.selected === "string" && decision.selected ? decision.selected : t("Unknown");
  const summary = decision.fallback && reason
    ? t("Jev → {{name}} (fallback: {{reason}})", { name, reason })
    : t("Jev → {{name}}", { name });
  return (
    <View testID={`jev-debug:${decision.clientMessageId}`} style={{ marginTop: 4, marginLeft: 4, marginRight: 8 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={summary}
        accessibilityState={{ expanded }}
        onPress={() => setExpanded((value) => !value)}
        style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 4, alignSelf: "flex-start", paddingVertical: 4, opacity: pressed ? 0.7 : 1 })}
      >
        <Icon name={expanded ? "ChevronDown" : "ChevronRight"} size={11} color={colors.foregroundMuted} />
        <Text style={{ fontSize: ui(11.5), color: colors.foregroundMuted }}>{summary}</Text>
      </Pressable>
      {expanded ? (
        <View style={{ gap: 3, paddingLeft: 15, paddingBottom: 4 }}>
          <Text style={{ fontSize: ui(11.5), color: colors.foregroundMuted }}>{t("Selected: {{option}}", { option: selected })}</Text>
          <Text style={{ fontSize: ui(11.5), color: colors.foregroundMuted }}>{t("Confidence: {{confidence}}", { confidence })}</Text>
          <Text style={{ fontSize: ui(11.5), color: colors.foregroundMuted }}>{t("Duration: {{ms}} ms", { ms: elapsedMs })}</Text>
          <Text style={{ fontSize: ui(11.5), color: colors.foregroundMuted }}>{t("Model: {{model}}", { model })}</Text>
          <Text style={{ fontSize: ui(11.5), color: colors.foregroundMuted }}>{t("Fallback: {{value}}", { value: decision.fallback ? t("Yes") : t("No") })}</Text>
          {decision.fallback && reason ? (
            <Text style={{ fontSize: ui(11.5), color: colors.foregroundMuted }}>{t("Reason: {{reason}}", { reason })}</Text>
          ) : null}
          {candidates.length ? (
            <Text style={{ fontSize: ui(11.5), color: colors.foregroundMuted }}>{t("Candidates ({{count}})", { count: candidates.length })}</Text>
          ) : null}
          {candidates.map((candidate) => (
            <Text key={candidate.option} style={{ fontSize: ui(11.5), color: colors.foregroundMuted, paddingLeft: 8 }}>
              {candidate.option} → {typeof candidate.name === "string" && candidate.name ? candidate.name : t("Unknown")}{candidate.dutyConfigured ? "" : ` · ${t("Responsibility not configured")}`}
            </Text>
          ))}
        </View>
      ) : null}
    </View>
  );
}

interface RoomProcessRowProps {
  rowKey: string;
  turnKey: string;
  name: string;
  count: number;
  expanded: boolean;
  colors: Colors;
  typeVersion: number;
  toggleProcess(turnKey: string): void;
}

const RoomProcessRow = memo(function RoomProcessRow({ rowKey, turnKey, name, count, expanded, colors, toggleProcess }: RoomProcessRowProps) {
  return (
    <View testID={`${ROOM_ROW_TESTID_PREFIX}${rowKey}`} style={{ width: "100%", maxWidth: CONTENT_MAX_WIDTH, alignSelf: "center", paddingHorizontal: 16, paddingVertical: 4 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={expanded ? t("Collapse {{name}}'s execution process", { name }) : t("Expand {{name}}'s execution process", { name })}
        onPress={() => toggleProcess(turnKey)}
        style={({ pressed }) => ({ alignSelf: "flex-start", flexDirection: "row", alignItems: "center", gap: 4, paddingVertical: 4, opacity: pressed ? 0.7 : 1 })}
      >
        <Icon name={expanded ? "ChevronDown" : "ChevronRight"} size={12} color={colors.foregroundMuted} />
        <Icon name="ListChecks" size={13} color={colors.foregroundMuted} />
        <Text style={{ fontSize: ui(12), color: colors.foregroundMuted }}>{t("{{name}} execution process · {{count}} steps", { name, count })}</Text>
      </Pressable>
    </View>
  );
});

interface RoomRowProps {
  row: StreamRow;
  rowKey: string;
  bookmarkKey: string;
  member: MemberEntry | null;
  owner: MemberEntry;
  process: boolean;
  saved: boolean;
  debugDecision?: JevDebugDecision;
  colors: Colors;
  compact: boolean;
  typeVersion: number;
  cwd?: string;
  chatAgentId?: string;
  bookmarkTitle: string;
  hostKey: string;
  setQuotedValue(next: QuotedMessage | null): void;
  focusComposer(): void;
  saveBookmark(bookmark: MessageBookmark, save: boolean): void;
  openBotChat(botId: string, chatId: string): void;
  adoptRoomAgent(botId: string, agentId: string): void;
  openTaskTopic(roomId: string, threadId: string): void;
}

const RoomRow = memo(function RoomRow(props: RoomRowProps) {
  const {
    row, rowKey, bookmarkKey, member, owner, process, saved, debugDecision,
    colors, compact, cwd, chatAgentId, bookmarkTitle, hostKey,
    setQuotedValue, focusComposer, saveBookmark, openBotChat, adoptRoomAgent, openTaskTopic,
  } = props;
  const bookmarkChatId = owner.member.agentId ?? chatAgentId;
  const bookmarkedRows = useMemo(
    () => (saved ? new Set([row.key, bookmarkKey]) : undefined),
    [saved, row.key, bookmarkKey],
  );
  const context: RowContext = {
    colors,
    compact,
    cwd,
    attachmentsFor: sentAttachments,
    agentId: member?.member.agentId ?? null,
    botId: member?.bot.id ?? null,
    voice: member?.bot.voice.readReplies ? member.bot.voice.name : null,
    bookmarkedRows,
    quoteMessage: (current) => {
      setQuotedValue({ text: current.text, role: current.kind, ...(member ? { botId: member.bot.id } : {}) });
      focusComposer();
    },
    bookmarkMessage: bookmarkChatId
      ? (current, save) => {
          saveBookmark({
            botId: owner.bot.id,
            hostId: hostKey,
            chatId: bookmarkChatId,
            rowKey: bookmarkKey,
            role: current.kind,
            chatTitle: bookmarkTitle,
            messageAt: current.timestamp,
            createdAt: new Date().toISOString(),
          }, save);
        }
      : undefined,
    openBotChat,
    adoptRoomAgent,
    openTaskTopic,
  };
  if (process) {
    return (
      <View testID={`${ROOM_ROW_TESTID_PREFIX}${rowKey}`} style={{ width: "100%", maxWidth: CONTENT_MAX_WIDTH, alignSelf: "center", paddingHorizontal: 8, marginBottom: 2 }}>
        <View style={{ marginLeft: 34, paddingLeft: 14, borderLeftWidth: 1, borderLeftColor: colors.border }}>
          <RowContent row={row} context={context} compactBottom={false} plainAssistant hideActions />
        </View>
      </View>
    );
  }
  return member ? (
    <View testID={`${ROOM_ROW_TESTID_PREFIX}${rowKey}`} style={{ width: "100%", maxWidth: CONTENT_MAX_WIDTH, alignSelf: "center", paddingHorizontal: 8, marginBottom: 10 }}>
      <View style={{ width: "100%", maxWidth: 760, alignSelf: "flex-start", flexDirection: "row", alignItems: "flex-start", gap: 10 }}>
        <View style={{ paddingTop: 2 }}><Avatar avatar={member.bot.avatar} size={28} /></View>
        <View style={{ flex: 1, minWidth: 0 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 4, paddingBottom: 6 }}>
            <Text style={{ flex: 1, minWidth: 0, fontSize: ui(12), fontWeight: "600", color: colors.foreground }}>{member.bot.name}</Text>
          </View>
          <View style={{ borderRadius: 14, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, overflow: "hidden" }}>
            <RowFrame gapBelow={6}>
              <RowContent row={row} context={context} compactBottom={false} hideActions plainAssistant />
            </RowFrame>
          </View>
          {row.kind === "assistant" && (context.quoteMessage || context.bookmarkMessage) ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 4, marginTop: 4, marginLeft: 4 }}>
              <RowActions row={row} context={context} />
            </View>
          ) : null}
        </View>
      </View>
    </View>
  ) : (
    <View testID={`${ROOM_ROW_TESTID_PREFIX}${rowKey}`} style={{ width: "100%", maxWidth: CONTENT_MAX_WIDTH, alignSelf: "center" }}>
      <RowFrame gapBelow={4}>
        <RowContent row={row} context={context} compactBottom={false} plainAssistant />
      </RowFrame>
      {row.kind === "user" && row.clientMessageId && debugDecision
        ? <JevDebugRow decision={debugDecision} colors={colors} />
        : null}
    </View>
  );
});

/**
 * One room: every member bot gets the user's message in its own thread, and
 * their turns are merged into a single timeline.
 */
interface GroupChatProps {
  colors: Colors;
  layout: { compact: boolean; platform: "ios" | "android" | "web" };
  groupChat: GroupChat;
  thread: GroupChatThread;
  /** The room owner (old rooms' lead): the fallback for unnamed messages. */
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
}

interface StopTarget {
  entry: MemberEntry;
  agentId: string;
  turnId: string | null;
  permissionIds: string[];
}

export function GroupChatPane(props: GroupChatProps) {
  return <SubscribedRoom key={`${props.localHost.id}:${props.groupChat.id}:${props.thread.id}`} {...props} />;
}

function SubscribedRoom(props: GroupChatProps) {
  const { thread, bots, localHost } = props;
  const host = useBotHost(null, localHost);
  // The stop operation belongs to the member subscription. A nested dialog
  // may close or unmount before the host has acknowledged the request.
  const [stopping, setStopping] = useState(false);
  const [stopTarget, setStopTarget] = useState<StopTarget | null>(null);
  const entries = useMemo(
    () =>
      thread.members.flatMap((member) => {
        const bot = bots.find((entry) => entry.id === member.botId);
        return bot && !bot.archived && (!bot.hostId || bot.hostId === localHost.id) ? [{ member, bot }] : [];
      }),
    [thread, bots, localHost.id],
  );
  return (
    <RoomSubscriptions api={host.api} members={entries}>
      {(chats) => <RoomPane
        {...props} host={host} entries={entries} chats={chats}
        stopTarget={stopTarget} setStopTarget={setStopTarget}
        stopping={stopping} setStopping={setStopping}
      />}
    </RoomSubscriptions>
  );
}

function RoomPane({
  colors,
  layout,
  groupChat,
  thread,
  localHost,
  leadId,
  bots,
  library,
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
  host,
  entries,
  chats,
  stopTarget,
  setStopTarget,
  stopping,
  setStopping,
}: GroupChatProps & {
  host: BotHost;
  entries: MemberEntry[];
  chats: ChatState[];
  stopTarget: StopTarget | null;
  setStopTarget(target: StopTarget | null): void;
  stopping: boolean;
  setStopping(value: boolean): void;
}) {
  const api = host.api;
  const { settings: botSettings, commit } = useBotSettings();
  const bookmarks = botSettings.status === "ready" ? botSettings.values.bookmarks : undefined;
  const savedBookmarks = useMemo(
    () => new Set(
      (bookmarks ?? [])
        .filter((bookmark) => bookmark.hostId === host.key)
        .map((bookmark) => `${bookmark.botId}:${bookmark.chatId}:${bookmark.rowKey}`),
    ),
    [bookmarks, host.key],
  );
  const tokens = nativeTokens(colors);
  const toast = useToast();
  const drafts = useDraftStore();
  const draftKey = `group:${host.key}:${groupChat.id}:${thread.id}`;
  const setMode = useRpc(setAgentModeRpc);
  const [draft, setDraft] = useState("");
  const [attachments, setAttachments] = useState<ComposerAttachment[]>([]);
  const [quoted, setQuoted] = useState<QuotedMessage | null>(null);
  const queueKey = `${groupChat.id}:${thread.id}`;
  const pendingKey = `${host.key}:${groupChat.id}:${thread.id}`;
  const { items: pendingDispatches, hydrated: pendingReady } = usePendingRoomDispatches(pendingKey, drafts);
  const pendingActive = pendingDispatches.some(isActivePendingDispatch);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const pendingDispatchingRef = useRef(false);
  const dispatchingItemRef = useRef<string | null>(null);
  const pendingUploadsRef = useRef(0);
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const [queueReady, setQueueReady] = useState(false);
  const queued = useGroupQueue(queueKey, () => setQueueReady(true), (reason) => toastRef.current.error(queueErrorMessage(reason)));
  const pausedMembers = useMemo(() => new Set(queued.flatMap((item) => item.pausedTargets ?? [])), [queued]);
  const isPausedNow = (botId: string) =>
    readGroupQueuedMessages(queueKey).some((item) => item.pausedTargets?.includes(botId)) ||
    (() => {
      const itemId = dispatchingItemRef.current;
      return !!itemId && readPendingRoomDispatches(pendingKey).some((item) => item.id === itemId && item.stoppedTargets?.includes(botId));
    })();
  const [blockedTargets, setBlockedTargets] = useState<Set<string>>(() => new Set());
  const [sendingQueueIds, setSendingQueueIds] = useState<ReadonlySet<string>>(() => new Set());
  const beginSending = (id: string) => setSendingQueueIds((current) => new Set(current).add(id));
  const endSending = (id: string) => setSendingQueueIds((current) => {
    if (!current.has(id)) return current;
    const next = new Set(current);
    next.delete(id);
    return next;
  });
  const [priorityDialog, setPriorityDialog] = useState<{ itemId: string } | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const editingIdRef = useRef<string | null>(null);
  const editState = useRef({ draft, attachments, quoted });
  editState.current = { draft, attachments, quoted };
  const seedId = useRef<string | null>(null);
  if (seed) seedId.current = seed.id;
  const seedCleared = useRef<string | null>(null);
  const commitRef = useRef(commit);
  commitRef.current = commit;
  const onOpenBotChatRef = useRef(onOpenBotChat);
  onOpenBotChatRef.current = onOpenBotChat;
  const openBotChat = useCallback((botId: string, chatId: string) => onOpenBotChatRef.current?.(botId, chatId), []);
  const onOpenThreadRef = useRef(onOpenThread);
  onOpenThreadRef.current = onOpenThread;
  const openTaskTopic = useCallback((roomId: string, threadId: string) => {
    if (roomId === groupChat.id) onOpenThreadRef.current?.(threadId);
  }, [groupChat.id]);
  const saveBookmark = useCallback((bookmark: MessageBookmark, save: boolean) => {
    void commitRef.current((values) => ({ ...values, bookmarks: setMessageBookmark(values.bookmarks ?? [], bookmark, save) }))
      .then((ok) => ok && toastRef.current.show(t(save ? "Message saved" : "Bookmark removed"), { variant: "success" }))
      .catch((error) => toastRef.current.error(errorText(error)));
  }, []);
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
  const resetComposer = () => {
    touchedDraft.current = true;
    editState.current = { draft: "", attachments: [], quoted: null };
    setDraft("");
    setAttachments([]);
    setQuoted(null);
    drafts.set(draftKey, { text: "", attachments: [], quote: null });
  };
  const restoreComposer = (item: PendingRoomDispatch) => {
    touchedDraft.current = true;
    editState.current = { draft: item.text, attachments: item.attachments, quoted: item.quote ?? null };
    setDraft(item.text);
    setAttachments(item.attachments);
    setQuoted(item.quote ?? null);
    drafts.set(draftKey, { text: item.text, attachments: item.attachments, quote: item.quote ?? null });
  };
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
  const visibleQueued = queued.filter((item) => item.id !== editingId);
  const [approvalBotId, setApprovalBotId] = useState<string | null>(null);
  const [expandedProcess, setExpandedProcess] = useState<Set<string>>(new Set());
  const debugScope = `${groupChat.id}:${thread.id}`;
  const [debugState, setDebugState] = useState<{ scope: string; decisions: ReadonlyMap<string, JevDebugDecision> }>(() => ({ scope: debugScope, decisions: EMPTY_DEBUG_DECISIONS }));
  const onDebugEvent = useCallback((event: JevDebugWatchEvent) => {
    if (!event || typeof event !== "object" || !Array.isArray(event.decisions)) return;
    const scope = debugScope;
    if (!event.enabled) {
      setDebugState((current) => current.scope === scope && current.decisions.size === 0 ? current : { scope, decisions: EMPTY_DEBUG_DECISIONS });
      return;
    }
    const next = new Map<string, JevDebugDecision>();
    for (const decision of event.decisions) {
      if (decision && typeof decision.clientMessageId === "string" && decision.clientMessageId) next.set(decision.clientMessageId, decision);
    }
    setDebugState((current) => {
      if (current.scope === scope && current.decisions.size === next.size) {
        let same = true;
        for (const [key, value] of next) {
          if (current.decisions.get(key) !== value) { same = false; break; }
        }
        if (same) return current;
      }
      return { scope, decisions: next };
    });
  }, [debugScope]);
  const debugSubscription = useSubscription(jevDebugWatchRpc, { roomId: groupChat.id, threadId: thread.id }, onDebugEvent);
  useEffect(() => {
    if (debugSubscription.status !== "live") {
      setDebugState((current) => current.decisions.size ? { scope: current.scope, decisions: EMPTY_DEBUG_DECISIONS } : current);
    }
  }, [debugSubscription.status]);
  const debugDecisions = debugSubscription.status === "live" && debugState.scope === debugScope ? debugState.decisions : EMPTY_DEBUG_DECISIONS;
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
  const inputRef = useRef<NativeTextInput>(null);
  const focusComposer = useCallback(() => inputRef.current?.focus(), []);
  const web = Platform.OS === "web";
  const webInputStyle = web ? ({ lineHeight: content() * 1.4, outlineStyle: "none", outlineWidth: 0 } as object) : null;
  const inputHeight = useInputHeight(
    inputRef,
    draft,
    web ? MIN_INPUT_HEIGHT_WEB : MIN_INPUT_HEIGHT_NATIVE,
    MAX_INPUT_HEIGHT,
    content(),
  );
  const roomLeadId = leadId && entries.some((entry) => entry.bot.id === leadId) ? leadId : (entries[0]?.bot.id ?? null);
  const recommendationScope = useMemo<RecommendationWatchScope>(
    () => ({ kind: "group", roomId: groupChat.id, threadId: thread.id }),
    [groupChat.id, thread.id],
  );

  const { pending, addFiles, addFilesRef } = useAttachmentUpload({
    botId: entries[0]?.bot.id ?? null,
    canUpload: true,
    onAdd: (attachment) => updateAttachments((current) => [...current, attachment]),
  });
  pendingUploadsRef.current = pending.length;

  const { threads, adoptRoomAgent } = useRoomAgents(api, thread.id, entries, onThreads);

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

  const { rows, displayRows, history, routeCandidates, lastDeliveryBotId, lastReplyBotId, unansweredDeliveryBotId } = useGroupTimeline(entries, chats, expandedProcess, {
    roomId: groupChat.id, threadId: thread.id, threadCount: groupChat.threads.length,
  });
  const recommendationTarget = useMemo(() => {
    for (let index = rows.length - 1; index >= 0; index--) {
      const item = rows[index]!;
      if (item.row.kind === "user") return null;
      if (item.row.kind !== "assistant") continue;
      const agentId = item.member?.member.agentId;
      if (!agentId || !item.row.turnId) return null;
      return { agentId, turnId: item.row.turnId, rowKey: item.key };
    }
    return null;
  }, [rows]);
  const recommendationTurn = useMemo(() => (
    recommendationTarget ? { agentId: recommendationTarget.agentId, turnId: recommendationTarget.turnId } : null
  ), [recommendationTarget]);
  const recommendationRowKey = recommendationTarget?.rowKey ?? null;
  const recommendationTurnKey = turnKeyFor(recommendationTurn);
  const recommendationTurnKeyRef = useRef(recommendationTurnKey);
  recommendationTurnKeyRef.current = recommendationTurnKey;
  const [consumedTurnKey, setConsumedTurnKey] = useState<string | null>(null);
  const markTurnDelivered = useCallback((turnKey: string | null | undefined) => {
    if (!turnKey || recommendationTurnKeyRef.current !== turnKey) return;
    setConsumedTurnKey((existing) => existing === turnKey ? existing : turnKey);
  }, []);
  const timelineEchoIds = useMemo(() => {
    const ids = new Set<string>();
    for (const entry of displayRows) {
      if (entry.kind !== "row" || entry.item.row.kind !== "user") continue;
      if (entry.item.row.clientMessageId) ids.add(entry.item.row.clientMessageId);
      if (entry.item.row.messageId) ids.add(entry.item.row.messageId);
    }
    return ids;
  }, [displayRows]);
  const [sessionTarget, setSessionTarget] = useState<{ botId: string | null; messageId: string } | undefined>(undefined);
  const storedLastTarget = readPendingLastTarget(pendingKey);
  const storedUsable = storedLastTarget && storedLastTarget.messageId && !timelineEchoIds.has(storedLastTarget.messageId) ? storedLastTarget : undefined;
  const queuedMessageIds = useMemo(() => new Set(queued.flatMap((item) => item.messageId ? [item.messageId] : [])), [queued]);
  const pendingMessageIds = useMemo(() => new Set(pendingDispatches.map((item) => item.messageId)), [pendingDispatches]);
  const sessionUsable = sessionTarget && (
    !sessionTarget.messageId
    || (!timelineEchoIds.has(sessionTarget.messageId) && (pendingMessageIds.has(sessionTarget.messageId) || queuedMessageIds.has(sessionTarget.messageId)))
  ) ? sessionTarget : undefined;
  const effectiveTarget = sessionUsable ?? storedUsable;
  const lastDeliveryId = effectiveTarget === undefined ? lastDeliveryBotId : effectiveTarget.botId;
  const pendingDeliveryId = effectiveTarget !== undefined ? effectiveTarget.botId : unansweredDeliveryBotId;
  useEffect(() => {
    if (sessionTarget && !sessionUsable) setSessionTarget(undefined);
    const stored = readPendingLastTarget(pendingKey);
    if (stored?.messageId && timelineEchoIds.has(stored.messageId)) clearPendingLastTarget(pendingKey, stored.messageId);
  }, [sessionTarget, sessionUsable, timelineEchoIds, pendingKey]);
  const agentStates = useMemo(() => {
    const states = new Map<string, RoomAgentAvailability>();
    entries.forEach((entry, index) => {
      if (!entry.member.agentId) return states.set(entry.bot.id, "available");
      const chat = chats[index];
      const agent = chat?.agent ?? null;
      const labels = agent?.labels;
      const invalid = Boolean(agent?.archivedAt) || (labels !== undefined && (
        (labels[BOT_LABEL] !== undefined && labels[BOT_LABEL] !== entry.bot.id) ||
        (labels[GROUP_CHAT_LABEL] !== undefined && labels[GROUP_CHAT_LABEL] !== groupChat.id) ||
        (labels[GROUP_THREAD_LABEL] !== undefined && labels[GROUP_THREAD_LABEL] !== thread.id)
      ));
      if (invalid) return states.set(entry.bot.id, "invalid");
      if (!chat || chat.loading || chat.error || agent === null) return states.set(entry.bot.id, "unknown");
      states.set(entry.bot.id, "available");
    });
    return states;
  }, [entries, chats, groupChat.id, thread.id]);

  const scroll = useRoomScroll(chats, displayRows, layout.platform !== "web");

  const toggleProcess = useCallback((turnKey: string) =>
    setExpandedProcess((current) => {
      const next = new Set(current);
      if (next.has(turnKey)) next.delete(turnKey);
      else next.add(turnKey);
      return next;
    }), []);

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
  const recommendationAvailable = host.isLocal
    && !!api
    && !!recommendationTurn
    && !loading
    && failedChats.length === 0
    && chatsReady
    && activeMembers.length === 0
    && !stopTarget
    && !priorityDialog;
  const approvalGroups = entries
    .map((entry, index) => ({ entry, chat: chats[index]!, permissions: chats[index]?.agent?.pendingPermissions ?? [] }))
    .filter((group) => group.permissions.length > 0);
  const selectedApproval = approvalGroups.find((group) => group.entry.bot.id === approvalBotId) ?? approvalGroups[0] ?? null;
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

  const isBotBusy = (botId: string) => {
    const index = entries.findIndex((entry) => entry.bot.id === botId);
    const entry = entries[index];
    const chat = chats[index];
    if (!entry?.member.agentId) return false;
    // Unknown or failed sync is never treated as idle.
    if (!chat || chat.loading || chat.error || chat.agent === null) return true;
    return agentHasActiveWork(chat.agent);
  };

  const { send: deliverRoom, busy, deliveringRef } = useRoomDelivery({
    api, groupChat, threadId: thread.id, threadTitle: thread.title, localHostId: localHost.id, bots, entries, library,
    roomLeadId, lastDeliveryBotId: lastDeliveryId, lastReplyBotId, pendingDeliveryBotId: pendingDeliveryId,
    agentStates, currentTask, history, routeCandidates, threads, onThreads,
    cannotSend: (id, retry) => !queueReady || isPausedNow(id) || stopTarget?.entry.bot.id === id ||
      (retry && blockedTargets.has(id)) || isBotBusy(id),
    stillActive: () => mountedRef.current,
  });
  const clearBlockedFor = useCallback((targets?: readonly string[]) => {
    if (!targets?.length) return;
    setBlockedTargets((current) => {
      if (!targets.some((botId) => current.has(botId))) return current;
      const next = new Set(current);
      for (const botId of targets) next.delete(botId);
      return next;
    });
  }, []);
  const canSend = !!api && pending.length === 0 && (draft.trim().length > 0 || attachments.length > 0);
  const send = async (message: RoomDeliveryPayload, retry: boolean, behavior: "queue" | "steer" = "queue", turnKey?: string | null) => {
    const result = await deliverRoom(message, retry, behavior);
    const { failed: failedIds, deliveredIds } = result;
    const targetMessageId = result.messageId || message.messageId || "";
    if (result.ok && result.targets.length === 1 && !failedIds.includes(result.targets[0]!)) {
      savePendingLastTarget(pendingKey, result.targets[0]!, targetMessageId);
      if (mountedRef.current) setSessionTarget({ botId: result.targets[0]!, messageId: targetMessageId });
    } else if (result.ok && result.targets.length > 1) {
      savePendingLastTarget(pendingKey, null, targetMessageId);
      if (mountedRef.current) setSessionTarget({ botId: null, messageId: targetMessageId });
    }
    if (mountedRef.current && (failedIds.length || deliveredIds.length)) {
      setBlockedTargets((current) => {
        const next = new Set(current);
        for (const botId of deliveredIds) next.delete(botId);
        for (const botId of failedIds) next.add(botId);
        return next;
      });
    }
    if (result.delivered > 0 && targetMessageId) {
      const origin = turnKey ?? readGroupQueuedMessages(queueKey).find((item) => item.messageId === targetMessageId)?.recommendationTurnKey;
      markTurnDelivered(origin);
    }
    return result;
  };
  const sendRef = useRef(send);
  sendRef.current = send;

  useEffect(() => {
    if (!mountedRef.current || !api || !queueReady || pendingDispatchingRef.current || busy || deliveringRef.current) return;
    const next = claimNextPendingRoomDispatch(pendingKey);
    if (!next) return;
    if (next.suggestion && readGroupQueuedMessages(queueKey).some((item) => item.messageId === next.messageId)) {
      removePendingRoomDispatch(pendingKey, next.id);
      return;
    }
    pendingDispatchingRef.current = true;
    dispatchingItemRef.current = next.id;
    const id = next.id;
    const payload = {
      messageId: next.messageId,
      text: next.text,
      attachments: next.attachments,
      quote: next.quote ?? null,
      ...(next.targets?.length ? { targets: next.targets } : {}),
      ...(next.prompts ? { prompts: next.prompts } : {}),
      ...(next.jevDecision ? { presetJev: next.jevDecision } : {}),
    };
    const retry = Boolean(next.retry && next.targets?.length);
    void (async () => {
      try {
        const result = await sendRef.current(payload, retry, "queue", next.recommendationTurnKey);
        const live = readPendingRoomDispatches(pendingKey).find((entry) => entry.id === id) ?? next;
        const delivered = result.delivered > 0;
        const messageId = result.messageId || next.messageId;
        if (result.aborted) {
          updatePendingRoomDispatch(pendingKey, {
            ...live,
            status: "queued",
            failure: undefined,
            ...(result.jevDecision ? { jevDecision: result.jevDecision } : {}),
          });
        } else if (result.ok) {
          const remaining = [...new Set([...result.deferred, ...result.failed])];
          if (remaining.length) {
            const pausedNow = new Set(live.stoppedTargets ?? []);
            for (const item of readGroupQueuedMessages(queueKey)) for (const botId of item.pausedTargets ?? []) pausedNow.add(botId);
            const pausedTargets = remaining.filter((botId) => pausedNow.has(botId));
            enqueueGroupMessage(queueKey, {
              id: newAttachmentId(),
              messageId,
              ...(next.recommendationTurnKey ? { recommendationTurnKey: next.recommendationTurnKey, suggestion: next.suggestion === true } : {}),
              text: next.text,
              attachments: next.attachments,
              quote: next.quote ?? null,
              targets: remaining,
              prompts: result.prompts,
              ...(pausedTargets.length ? { pausedTargets } : {}),
            });
            removePendingRoomDispatch(pendingKey, id);
          } else if (delivered && mountedRef.current) {
            updatePendingRoomDispatch(pendingKey, {
              ...live, status: "sent", sentAt: Date.now(), failure: undefined, targets: undefined, prompts: undefined,
              retry: undefined, stoppedTargets: undefined, jevDecision: undefined,
            });
          } else if (delivered) {
            removePendingRoomDispatch(pendingKey, id);
          } else {
            updatePendingRoomDispatch(pendingKey, {
              ...live, status: "failed", failure: "send", retry: true,
              targets: result.targets.length ? result.targets : live.targets,
              prompts: Object.keys(result.prompts).length ? result.prompts : live.prompts,
              stoppedTargets: undefined, jevDecision: result.jevDecision ?? live.jevDecision ?? next.jevDecision,
            });
          }
        } else if (result.targets.length > 0 || result.failed.length > 0) {
          const failedTargets = result.failed.length ? result.failed : result.targets;
          const prompts = Object.fromEntries(failedTargets.flatMap((botId) => result.prompts[botId] !== undefined ? [[botId, result.prompts[botId]!]] : []));
          updatePendingRoomDispatch(pendingKey, {
            ...live, status: "failed", failure: "send", targets: failedTargets, prompts, retry: true,
            messageId: result.messageId || live.messageId, stoppedTargets: undefined,
            jevDecision: result.jevDecision ?? live.jevDecision ?? next.jevDecision,
          });
        } else {
          const current = editState.current;
          const composerFree = mountedRef.current && pendingUploadsRef.current === 0 && !editingIdRef.current &&
            !current.draft && current.attachments.length === 0 && !current.quoted;
          if (composerFree && !live.suggestion) {
            restoreComposer(live);
            removePendingRoomDispatch(pendingKey, id);
          } else {
            updatePendingRoomDispatch(pendingKey, {
              ...live, status: "failed", failure: "unavailable", targets: undefined, prompts: undefined,
              retry: false, stoppedTargets: undefined, jevDecision: undefined,
            });
          }
        }
      } catch {
        const live = readPendingRoomDispatches(pendingKey).find((entry) => entry.id === id) ?? next;
        updatePendingRoomDispatch(pendingKey, {
          ...live, status: "failed", failure: "send", retry: false, stoppedTargets: undefined, jevDecision: undefined,
        });
      } finally {
        pendingDispatchingRef.current = false;
        if (dispatchingItemRef.current === id) dispatchingItemRef.current = null;
      }
    })();
  }, [api, busy, pendingDispatches, pendingKey, deliveringRef, queueKey, queueReady]);
  const retryPending = useCallback((id: string) => {
    const item = readPendingRoomDispatches(pendingKey).find((entry) => entry.id === id);
    if (!item || item.status !== "failed" || !mountedRef.current) return;
    clearBlockedFor(item.targets);
    updatePendingRoomDispatch(pendingKey, { ...item, status: "queued", failure: undefined });
  }, [pendingKey, clearBlockedFor]);
  const restorePending = (id: string) => {
    const item = readPendingRoomDispatches(pendingKey).find((entry) => entry.id === id);
    if (!item || item.status !== "failed" || !mountedRef.current || pendingUploadsRef.current > 0 || editingIdRef.current) return;
    const current = editState.current;
    if (current.draft || current.attachments.length > 0 || current.quoted) return;
    clearBlockedFor(item.targets);
    restoreComposer(item);
    removePendingRoomDispatch(pendingKey, id);
  };
  const removePending = (id: string) => {
    const item = readPendingRoomDispatches(pendingKey).find((entry) => entry.id === id);
    if (!item || item.status !== "failed") return;
    clearBlockedFor(item.targets);
    removePendingRoomDispatch(pendingKey, id);
  };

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
    const current = editState.current;
    if (!api || (!current.draft.trim() && current.attachments.length === 0)) return;
    if (editingIdRef.current) {
      // Editing keeps the item in its queue position with its remaining targets and
      // pause state; syncEditing only changes its identity when the content changed.
      syncEditing();
      editingIdRef.current = null;
      setEditingId(null);
      resetComposer();
      return;
    }
    if (pendingUploadsRef.current > 0) return;
    const turnKey = recommendationTurnKeyRef.current;
    const item: PendingRoomDispatch = {
      id: newAttachmentId(),
      messageId: newMessageId(),
      text: current.draft,
      attachments: [...current.attachments],
      quote: current.quoted,
      status: "queued",
      createdAt: Date.now(),
      ...(turnKey ? { recommendationTurnKey: turnKey } : {}),
    };
    if (!enqueuePendingRoomDispatch(pendingKey, item)) {
      toast.error(t("Too many messages are waiting to send. Wait for one to finish."));
      return;
    }
    resetComposer();
  };
  const sendShortcut = useRef(submit);
  sendShortcut.current = submit;
  const queuedByKeyDown = useRef(false);
  // Browsers don't fire keypress for Cmd/Ctrl+Enter, so the queue shortcut listens on keydown.
  useEffect(
    () =>
      listenForQueueShortcut(
        domNode(inputRef.current),
        () => !((!editState.current.draft.trim() && editState.current.attachments.length === 0) || entries.length === 0 || pendingUploadsRef.current > 0),
        () => {
          // keypress may follow keydown; skip that second copy.
          queuedByKeyDown.current = true;
          void sendShortcut.current();
          setTimeout(() => { queuedByKeyDown.current = false; }, 0);
        },
      ),
    [entries.length, api],
  );
  const removeQueued = async (id: string) => {
    const confirmed = await confirmDialog({
      title: t("Remove queued message?"),
      message: t("This deletes the unsent message from the queue. This cannot be undone."),
      confirmLabel: t("Remove"),
      cancelLabel: t("Cancel"),
      destructive: true,
    });
    if (confirmed) removeGroupQueuedMessage(queueKey, id);
  };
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
    delete next.recommendationTurnKey;
    delete next.suggestion;
    updateGroupQueuedMessage(queueKey, next);
  };
  const editQueued = (item: { id: string; text: string; attachments: ComposerAttachment[]; quote?: QuotedMessage | null; targets?: string[] }) => {
    if (!readGroupQueuedMessages(queueKey).some((entry) => entry.id === item.id)) return;
    if (sendingQueueIds.has(item.id)) return;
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
    const botId = target.entry.bot.id;
    const memberIndex = entries.findIndex((entry) => entry.bot.id === botId);
    if (memberIndex < 0 || threads.current[botId] !== target.agentId) return;
    setStopping(true);
    const hostItems = readGroupQueuedMessages(queueKey);
    const queuedForMember = hostItems.some((item) => item.targets === undefined || item.targets.includes(botId));
    const wasHostPaused = hostItems.some((item) => item.pausedTargets?.includes(botId));
    const hostPauseIds = new Set(
      hostItems
        .filter((item) => (item.targets === undefined || item.targets.includes(botId)) && !item.pausedTargets?.includes(botId))
        .map((item) => item.id),
    );
    const addedPendingIds = stopPendingRoomDispatches(pendingKey, botId);
    const pendingMessageIds = new Set(
      readPendingRoomDispatches(pendingKey)
        .filter((item) => addedPendingIds.includes(item.id))
        .map((item) => item.messageId)
        .filter((id): id is string => !!id),
    );
    if (queuedForMember) pauseGroupQueuedTarget(queueKey, botId);
    const rollback = () => {
      if (addedPendingIds.length) removePendingStopTarget(pendingKey, botId, addedPendingIds);
      if (hostPauseIds.size || (pendingMessageIds.size && !wasHostPaused)) {
        resumeGroupQueuedTarget(queueKey, botId, (item) =>
          hostPauseIds.has(item.id) || (!wasHostPaused && !!item.messageId && pendingMessageIds.has(item.messageId)),
        );
      }
    };
    try {
      const result = await stopAgent(api, target.agentId, { turnId: target.turnId, permissionIds: target.permissionIds });
      if (!result.stopped) {
        // The confirmed stop did not run; roll back only the pause this confirmation added.
        rollback();
        toastRef.current.show(t(result.reason === "changed" ? "That turn already ended or changed, so nothing was stopped." : "There was no active turn to stop."));
      }
    } catch (error) {
      rollback();
      toastRef.current.error(t("{{name}} failed to stop: {{error}}", { name: target.entry.bot.name, error: errorText(error) }));
    } finally {
      // Refresh this member even if the confirmed turn changed while the
      // dialog was open. The next action needs the latest permission snapshot.
      chats[memberIndex]?.retry();
      setStopping(false);
    }
  };

  const requestPrioritize = (item: GroupQueuedMessage) => {
    if (!queued.some((entry) => entry.id === item.id)) return;
    if (sendingQueueIds.has(item.id)) return;
    if (!queueReady) return;
    setPriorityDialog({ itemId: item.id });
  };

  const confirmPriority = async () => {
    const dialog = priorityDialog;
    setPriorityDialog(null);
    if (!dialog) return;
    let item = readGroupQueuedMessages(queueKey).find((entry) => entry.id === dialog.itemId);
    if (!item) return;
    if (!item.messageId) {
      item = { ...item, messageId: newMessageId() };
      updateGroupQueuedMessage(queueKey, item);
    }
    const { id: _id, ...payload } = item;
    const targets = item.targets ?? entries.map((entry) => entry.bot.id);
    const itemId = item.id;
    beginSending(itemId);
    try {
      const result = await send({ ...payload, targets }, true, "steer");
      const delivered = new Set(result.deliveredIds);
      const current = readGroupQueuedMessages(queueKey).find((entry) => entry.id === itemId);
      if (!current) return;
      const remaining = (current.targets ?? entries.map((entry) => entry.bot.id)).filter((botId) => !delivered.has(botId));
      if (remaining.length === 0) {
        removeGroupQueuedMessage(queueKey, itemId);
        return;
      }
      const { pausedTargets, ...rest } = current;
      const remainingPaused = pausedTargets?.filter((botId) => remaining.includes(botId));
      updateGroupQueuedMessage(queueKey, {
        ...rest,
        targets: remaining,
        prompts: { ...current.prompts, ...result.prompts },
        ...(remainingPaused?.length ? { pausedTargets: remainingPaused } : {}),
      });
    } finally {
      endSending(itemId);
    }
  };

  const resumeMember = (botId: string) => {
    removePendingStopTarget(pendingKey, botId);
    resumeGroupQueuedTarget(queueKey, botId);
    retryMember(botId);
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
      busy: busy || pendingActive || !queueReady || !chatsReady || !!editingId || !!priorityDialog || sendingQueueIds.size > 0 || pickQueued(queued) === null,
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
      beginSending(item.id);
      try {
        const result = await send(item, true);
        const liveNow = readGroupQueuedMessages(queueKey).find((entry) => entry.id === item.id);
        if (!liveNow || liveNow.messageId !== item.messageId) {
          // Removed or given a new identity while the RPC was in flight: never overwrite it.
          return result.failed.length ? "failed" : "waiting";
        }
        const remaining = [...new Set([...result.deferred, ...result.failed])]
          .filter((id) => !liveNow.targets || liveNow.targets.includes(id));
        if (result.delivered > 0 && remaining.length === 0) return "sent";
        // Merge into the live item so a Stop pause or newer targets saved while this RPC
        // was in flight are never overwritten by the stale snapshot.
        if (remaining.length || Object.keys(result.prompts).length) {
          updateGroupQueuedMessage(queueKey, { ...liveNow, prompts: result.prompts, ...(remaining.length ? { targets: remaining } : {}) });
        }
        if (result.failed.length) return "failed";
        if (result.delivered > 0) return "partial";
        return "waiting";
      } finally {
        endSending(item.id);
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

  const bookmarkTitle = `${groupChat.name} · ${thread.title || t("Untitled topic")}`.slice(0, 200);
  const renderedRows = useMemo(() => {
    const nodes: ReactNode[] = [];
    for (const entry of displayRows) {
      if (entry.kind === "process") {
        nodes.push(
          <RoomProcessRow
            key={entry.key}
            rowKey={entry.key}
            turnKey={entry.turnKey}
            name={entry.name}
            count={entry.count}
            expanded={expandedProcess.has(entry.turnKey)}
            colors={colors}
            typeVersion={typeVersion}
            toggleProcess={toggleProcess}
          />,
        );
        continue;
      }
      const item = entry.item;
      const bookmarkChatId = item.owner.member.agentId ?? item.chat.agent?.id;
      const saved = bookmarkChatId ? savedBookmarks.has(`${item.owner.bot.id}:${bookmarkChatId}:${item.bookmarkKey}`) : false;
      const debugDecision = !item.member && item.row.kind === "user" && item.row.clientMessageId
        ? debugDecisions.get(item.row.clientMessageId)
        : undefined;
      nodes.push(
        <RoomRow
          key={item.key}
          rowKey={item.key}
          bookmarkKey={item.bookmarkKey}
          row={item.row}
          member={item.member}
          owner={item.owner}
          process={item.process}
          saved={saved}
          debugDecision={debugDecision}
          colors={colors}
          compact={layout.compact}
          typeVersion={typeVersion}
          cwd={item.chat.agent?.cwd}
          chatAgentId={item.chat.agent?.id}
          bookmarkTitle={bookmarkTitle}
          hostKey={host.key}
          setQuotedValue={setQuotedValue}
          focusComposer={focusComposer}
          saveBookmark={saveBookmark}
          openBotChat={openBotChat}
          adoptRoomAgent={adoptRoomAgent}
          openTaskTopic={openTaskTopic}
        />,
      );
      if (item.key === recommendationRowKey) {
        nodes.push(
          <View key="suggested-replies" style={{ width: "100%", maxWidth: CONTENT_MAX_WIDTH, alignSelf: "center", paddingHorizontal: 8 }}>
            <View style={{ width: "100%", maxWidth: 760, alignSelf: "flex-start", paddingLeft: 38 }}>
              <GroupSuggestedRepliesData />
            </View>
          </View>,
        );
      }
    }
    return nodes;
  }, [displayRows, recommendationRowKey, expandedProcess, savedBookmarks, debugDecisions, colors, layout.compact, host.key, bookmarkTitle, typeVersion, setQuotedValue, focusComposer, saveBookmark, openBotChat, adoptRoomAgent, openTaskTopic, toggleProcess]);
  const echoedMessageIds = useMemo(() => {
    const ids = new Set(timelineEchoIds);
    for (const item of queued) if (item.messageId) ids.add(item.messageId);
    return ids;
  }, [timelineEchoIds, queued]);
  const visiblePending = pendingDispatches.filter((item) => !echoedMessageIds.has(item.messageId));
  const composerEmpty = !draft && attachments.length === 0 && !quoted && pending.length === 0 && !editingId;
  const recommendationsVisible = recommendationAvailable && !editingId && consumedTurnKey !== recommendationTurnKey;
  const recommendationsDisabled = !queueReady || !pendingReady || pendingActive
    || queued.some((item) => isQueuedSuggestion(item, recommendationTurnKey));
  const sendSuggestedReply = useCallback((text: string) => {
    if (!mountedRef.current || !recommendationsVisible || recommendationsDisabled || editingIdRef.current) return;
    if (!recommendationTurnKey || recommendationTurnKeyRef.current !== recommendationTurnKey || !text.trim()) return;
    const dispatches = readPendingRoomDispatches(pendingKey);
    if (dispatches.some(isActivePendingDispatch) || readGroupQueuedMessages(queueKey).some((item) => isQueuedSuggestion(item, recommendationTurnKey))) return;
    const failed = dispatches.find((item) => item.status === "failed" && item.suggestion && item.recommendationTurnKey === recommendationTurnKey && item.text === text);
    if (failed) return retryPending(failed.id);
    const item: PendingRoomDispatch = {
      id: newAttachmentId(),
      messageId: newMessageId(),
      text,
      attachments: [],
      quote: null,
      status: "queued",
      createdAt: Date.now(),
      recommendationTurnKey,
      suggestion: true,
    };
    if (!enqueuePendingRoomDispatch(pendingKey, item)) {
      toastRef.current.error(t("Too many messages are waiting to send. Wait for one to finish."));
    }
  }, [recommendationsVisible, recommendationsDisabled, recommendationTurnKey, pendingKey, queueKey, retryPending]);
  const groupRecommendations = useMemo<GroupRecommendations | null>(() => (
    recommendationTurn ? {
      colors,
      compact: layout.compact,
      hostKey: host.key,
      scope: recommendationScope,
      currentTurn: recommendationTurn,
      visible: recommendationsVisible,
      disabled: recommendationsDisabled,
      onSelect: sendSuggestedReply,
    } : null
  ), [colors, layout.compact, host.key, recommendationScope, recommendationTurn, recommendationsVisible, recommendationsDisabled, sendSuggestedReply]);
  useEffect(() => {
    for (const item of pendingDispatches) {
      if (timelineEchoIds.has(item.messageId)) markTurnDelivered(item.recommendationTurnKey);
      if (item.status === "sent" && echoedMessageIds.has(item.messageId)) removePendingRoomDispatch(pendingKey, item.id);
    }
    for (const item of queued) {
      if (item.messageId && timelineEchoIds.has(item.messageId)) markTurnDelivered(item.recommendationTurnKey);
    }
  }, [echoedMessageIds, timelineEchoIds, pendingDispatches, pendingKey, queued, markTurnDelivered]);
  useEffect(() => {
    const prune = () => {
      const now = Date.now();
      for (const item of readPendingRoomDispatches(pendingKey)) {
        if (item.status === "sent" && now - (item.sentAt ?? item.createdAt) >= PENDING_SENT_TTL_MS) removePendingRoomDispatch(pendingKey, item.id);
      }
    };
    prune();
    const sent = pendingDispatches.filter((item) => item.status === "sent");
    if (!sent.length) return;
    const delay = Math.max(0, Math.min(...sent.map((item) => (item.sentAt ?? item.createdAt) + PENDING_SENT_TTL_MS)) - Date.now()) + 1;
    const timer = setTimeout(prune, delay);
    return () => clearTimeout(timer);
  }, [pendingDispatches, pendingKey]);
  useEffect(() => () => {
    for (const item of readPendingRoomDispatches(pendingKey)) {
      if (item.status === "sent") removePendingRoomDispatch(pendingKey, item.id);
    }
  }, [pendingKey]);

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
        <View testID="room-header" style={{ height: 48, flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 12, borderBottomWidth: 1, borderBottomColor: colors.border }}>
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
          <Pressable accessibilityRole="button" accessibilityLabel={t("Tasks")} hitSlop={10} onPress={() => setTasksOpen(true)} style={({ pressed }) => ({ padding: 4, borderRadius: 6, backgroundColor: pressed ? colors.surface2 : "transparent" })}>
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
          {...scroll.webGestures}
        >
        <ScrollView ref={scroll.scrollRef} style={{ flex: 1 }} contentContainerStyle={{ paddingVertical: 10 }} keyboardShouldPersistTaps="handled"
          onScroll={scroll.onScroll} scrollEventThrottle={16} onScrollBeginDrag={scroll.startDrag}
          onLayout={scroll.onLayout} onContentSizeChange={scroll.onContentSizeChange}>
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
                {t("{{names}} are ready. Messages without an @ go to the room lead, or follow the host-wide routing in Bot Chat settings; use @everyone for the whole room.", { names: entries.map((entry) => entry.bot.name).join(t("list separator")) })}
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
          <GroupRecommendationsContext.Provider value={groupRecommendations}>
            {renderedRows}
          </GroupRecommendationsContext.Provider>
          {runningNames.length ? (
            <Text accessibilityLiveRegion="polite" style={{ width: "100%", maxWidth: CONTENT_MAX_WIDTH, alignSelf: "center", paddingHorizontal: 16, paddingVertical: 10, fontSize: ui(13), color: colors.foregroundMuted }}>
              {t("{{names}} are replying…", { names: runningNames.join(t("list separator")) })}
            </Text>
          ) : null}
        </ScrollView>
        <ScrollToBottomButton
          colors={colors}
          visible={!scroll.atBottom && rows.length > 0}
          onPress={scroll.scrollToBottom}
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
                  hitSlop={8}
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
                <Pressable key={botId} accessibilityRole="button" accessibilityLabel={t("Resume {{name}}'s queue", { name })} hitSlop={8} onPress={() => resumeMember(botId)} style={({ pressed }) => ({ paddingHorizontal: 8, paddingVertical: 4, borderRadius: 6, backgroundColor: pressed ? colors.surface2 : "transparent" })}>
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
                <Pressable key={botId} accessibilityRole="button" accessibilityLabel={t("Retry {{name}}", { name })} hitSlop={8} onPress={() => retryMember(botId)} style={({ pressed }) => ({ paddingHorizontal: 8, paddingVertical: 4, borderRadius: 6, backgroundColor: pressed ? colors.surface2 : "transparent" })}>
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
        {visiblePending.length ? (
          <View testID="pending-dispatch" accessibilityLiveRegion="polite" style={{ maxHeight: layout.compact ? 132 : 168 }}>
            <ScrollView keyboardShouldPersistTaps="handled" style={{ maxHeight: layout.compact ? 132 : 168 }}>
              <View style={{ gap: 6 }}>
                {visiblePending.map((item) => {
              const summary = item.text || t("See the attached files.");
              const status = pendingStatusText(item);
              return (
                <View
                  key={item.id}
                  testID={`pending-dispatch:${item.messageId}`}
                  accessibilityLabel={`${summary} · ${status}`}
                  style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 12, paddingVertical: 8, borderRadius: 10, backgroundColor: colors.surface1, borderWidth: 1, borderColor: colors.border }}
                >
                  <Icon name="Clock" size={14} color={item.status === "failed" ? colors.statusDanger : colors.foregroundMuted} />
                  <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
                    <Text numberOfLines={2} style={{ fontSize: ui(13), color: colors.foregroundMuted }}>{summary}</Text>
                    <Text style={{ fontSize: ui(11), color: item.status === "failed" ? colors.statusDanger : colors.foregroundMuted }}>{status}</Text>
                  </View>
                  {item.status === "failed" ? (
                    <>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={t("Retry sending this message")}
                        onPress={() => retryPending(item.id)}
                        style={{ height: 28, paddingHorizontal: 8, borderRadius: 14, justifyContent: "center", backgroundColor: colors.surface2 }}
                      >
                        <Text style={{ fontSize: ui(11), color: colors.accent }}>{t("Retry")}</Text>
                      </Pressable>
                      {composerEmpty && !item.suggestion ? (
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={t("Restore this message to the composer")}
                          onPress={() => restorePending(item.id)}
                          style={{ padding: 2 }}
                        >
                          <Text style={{ fontSize: ui(11), fontWeight: "600", color: colors.accent }}>{t("Restore")}</Text>
                        </Pressable>
                      ) : null}
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={t("Remove this pending message")}
                        onPress={() => removePending(item.id)}
                        style={{ padding: 2 }}
                      >
                        <Icon name="X" size={14} color={colors.foregroundMuted} />
                      </Pressable>
                    </>
                  ) : null}
                </View>
              );
                })}
              </View>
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
                  <Pressable accessibilityRole="button" accessibilityLabel={t("Edit queued message")} hitSlop={8} disabled={sendingQueueIds.has(item.id)} onPress={() => editQueued(item)} style={{ width: layout.compact ? 44 : 24, height: layout.compact ? 44 : 24, alignItems: "center", justifyContent: "center", opacity: sendingQueueIds.has(item.id) ? 0.4 : 1 }}>
                    <Icon name="Pencil" size={14} color={colors.foregroundMuted} />
                  </Pressable>
                  <Pressable accessibilityRole="button" accessibilityLabel={t("Steer queued message")} hitSlop={8} disabled={sendingQueueIds.has(item.id) || !queueReady} onPress={() => requestPrioritize(item)} style={{ height: layout.compact ? 44 : 28, paddingHorizontal: layout.compact ? 12 : 8, borderRadius: layout.compact ? 22 : 14, flexDirection: "row", alignItems: "center", gap: 4, backgroundColor: colors.surface2, opacity: sendingQueueIds.has(item.id) || !queueReady ? 0.4 : 1 }}>
                    <Icon name="CornerUpLeft" size={12} color={colors.accent} />
                    <Text style={{ fontSize: ui(11), color: colors.accent }}>{t("Steer")}</Text>
                  </Pressable>
                  <Pressable accessibilityRole="button" accessibilityLabel={t("Remove queued message")} hitSlop={8} onPress={() => removeQueued(item.id)} style={{ width: layout.compact ? 44 : 24, height: layout.compact ? 44 : 24, alignItems: "center", justifyContent: "center" }}>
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
            placeholder={entries.length ? t("Message the room (@everyone for all)…") : t("No available members")}
            placeholderTextColor={placeholderColor(colors)}
            multiline
            scrollEnabled={inputHeight.scrollEnabled}
            onLayout={inputHeight.onLayout}
            editable={entries.length > 0}
            onKeyPress={(event) => {
              if (layout.platform !== "web") return;
              const current = editState.current;
              const native = event.nativeEvent as { key?: string; shiftKey?: boolean; metaKey?: boolean; ctrlKey?: boolean; isComposing?: boolean; keyCode?: number };
              if (native.key === "Escape" && !priorityDialog && !stopTarget && activeMembers.length === 1) {
                event.preventDefault?.();
                requestStop(activeMembers[0]!.entry);
                return;
              }
              if (native.key !== "Enter" || native.shiftKey || native.isComposing || native.keyCode === 229) return;
              if ((!current.draft.trim() && current.attachments.length === 0) || entries.length === 0) return;
              if (native.metaKey || native.ctrlKey) {
                if (queuedByKeyDown.current) {
                  queuedByKeyDown.current = false;
                  event.preventDefault();
                  return;
                }
                if (pendingUploadsRef.current > 0) return;
                event.preventDefault();
                void submit();
                return;
              }
              if (pendingUploadsRef.current > 0 || !api) return;
              event.preventDefault();
              void submit();
            }}
            style={[
              { width: "100%", padding: 0, color: colors.foreground, fontSize: content(), textAlignVertical: "top" },
              webInputStyle,
              inputHeight.style,
            ]}
          />
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginHorizontal: -6 }}>
            <AttachmentButton colors={colors} compact={layout.compact} disabled={!entries.length} onFiles={addFiles} />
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
        title={t("Steer this message?")}
        message={t("The message is sent now. If a turn is running, the bot reads it at its next step; on providers that cannot steer, or when a pending permission is cleared, the current turn may be replaced.")}
        confirmLabel={t("Steer now")}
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
