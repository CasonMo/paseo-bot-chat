import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginScreenProps, PluginOpenScreenInput } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, SettingsAction, SettingsCard, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, type LayoutRectangle, Pressable, Text, View } from "react-native";
import { applyDefaults, DEFAULT_BOT_DEFAULTS, DEFAULT_BOT_LIST_UI, EMPTY_LIBRARY, modeAppliesToAgent, newGroupId, TEAM_CONTEXT_METADATA, type Bot, type BotGroup, type BotListUi, type GroupChat, type GroupChatThread, type Library } from "../shared/bot";
import { roomsForTab, saveTeam, teamTabs } from "../shared/groups";
import { latestThread, roomLead, threadOf, withAdminMember, withRoomMembers } from "../shared/group-chat";
import { withTaskThreads, type GroupTask } from "../shared/group-tasks";
import { addImportedBots } from "../shared/library";
import { startBotChat, syncBotWorkspaceTitle } from "../shared/chat";
import { agentContextsSaveRpc, ensureBotHomeRpc, groupTaskUpdateRpc, groupTasksRpc, mountRpc, exportBotRpc, importBotRpc, importTeamRpc, legacyImportRpc, setAgentModeRpc, systemPromptRpc } from "../shared/rpc";
import { botFromPreset, newAdminBot, newBot } from "../shared/templates";
import { AvatarTheme } from "./Avatar";
import { UserAvatarProvider } from "./UserAvatar";
import { workbenchColors } from "./workbench-theme";
import { ExportDialog, NewBotDialog, RenameDialog } from "./BotDialogs";
import { BotSidebar, type ChatMenuContext, type MenuSource, type Selection } from "./BotSidebar";
import { ChatPane, type OutgoingMessage } from "./ChatPane";
import { GroupChatPane } from "./GroupChatPane";
import { useGroupTasks } from "./GroupTasks";
import { movePendingMessages } from "./chat/pending-store";
import { GroupChatsDialog } from "./GroupChatsDialog";
import { ImportAgentsDialog } from "./ImportAgentsDialog";
import { useBotHost, useHostResolver, useProviders, type LocalHost } from "./data";
import { takeIntent } from "./intent";
import { AppI18n, t } from "./i18n";
import { LibraryView } from "./library/LibraryView";
import { LibraryNavigation, type LibraryTarget } from "./navigation";
import { rememberStartedChat, claimAutomaticChat, retryAutomaticChat, parentScreen, teamMapScreen, type BotScreen } from "./screen-navigation";
import { SettingsView } from "./SettingsView";
import { Splash } from "./Splash";
import { TeamMap } from "./teams/TeamMap";
import { TeamSheet } from "./teams/TeamSheet";
import { TeamFileDialog } from "./teams/TeamFileDialog";
import { ResizeHandle, SlideOver } from "./ui/Columns";
import { hasTouchScreen } from "./web";
import { fitColumns, isTouchLayout } from "../shared/layout";
import { confirmDialog, errorText, nativeTokens } from "./native";
import { measureAnchor, MenuProvider, useMenu, type MenuEntry } from "./ui/Menu";
import { useTooltipTheme } from "./ui/Tooltip";
import { homeIndicatorInset, measureHostBottom, useKeyboardHeight } from "./keyboard";
import { newMessageId } from "./sent-attachments";
import { BotPanel } from "./panel/BotPanel";
import { useBotSettings } from "./useBotSettings";
import { useChat } from "./useChat";
import { useUnreadCounts } from "./unread";
import { readAtOf, readKey, withRead } from "../shared/unread";
import { newUuid } from "../shared/uuid";
import { ui, useTypeScale } from "./typography";
import { mergeBotEdit } from "../shared/bot-edits";
import { contextSeedText, type AgentContextSource } from "../shared/agent-context";
import { ensureSeedRoom } from "../shared/context-seed";
import { useSurfaceVisibility } from "./useSurfaceVisibility";
import { useDraftStore } from "./chat/composer/drafts";
import { useDeviceStorage } from "./chat/composer/storage";
import { composerDraftKey } from "./chat/composer/logic";
import { beginDraftCreation } from "./chat/composer/draft-creation";
import { useRoomCleanupRetry } from "./chat/room-cleanup";
import { useBotDrafts } from "./bots/useBotDrafts";
import { useRoomActions } from "./bots/useRoomActions";
import { createBotMenus } from "./bots/bot-menus";
import { createBotActions } from "./bots/bot-actions";
import { useLegacyImport } from "./bots/useLegacyImport";
import { useBotsNavigation } from "./bots/useBotsNavigation";

type Colors = PluginTheme["colors"];
const PENDING_SEED_KEY = "@paseo-bot-chat:pending-seed";

const SETUP_PROMPT =
  "Let's set you up. Interview me one short question at a time about what I want from you, how I like to work, and what you should never do. " +
  "Then propose standing instructions for yourself and a starting MEMORY.md. Write the memory file once I confirm, and give me the instructions to paste into your Soul settings.";

interface BotsSurfaceProps extends PluginScreenProps {
  screen?: BotScreen;
  openScreen?(input: PluginOpenScreenInput): void;
}

export function BotsSurface(props: BotsSurfaceProps) {
  const colors = workbenchColors(props.theme.colors);
  useTooltipTheme(colors);
  const frame = useRef<View>(null);
  const [hostBottom, setHostBottom] = useState(0);
  const content = (
    <MenuProvider colors={colors} compact={props.layout.compact}>
      <AvatarTheme dark={nativeTokens(colors).dark}>
        <AppI18n>
          <BotsSurfaceContent {...props} hostBottom={hostBottom} theme={{ ...props.theme, colors }} />
        </AppI18n>
      </AvatarTheme>
    </MenuProvider>
  );
  if (props.layout.platform === "web") return content;

  // Paint through Paseo's bottom padding. Only the controls keep the safe inset.
  return (
    <View ref={frame} collapsable={false} onLayout={() => measureHostBottom(frame.current, setHostBottom)} style={{ flex: 1 }}>
      <View style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: -hostBottom }}>
        {content}
      </View>
    </View>
  );
}

function BotsSurfaceContent({ theme, layout, host, navigation, params, screen = "bots", openScreen, hostBottom }: BotsSurfaceProps & { hostBottom: number }) {
  const { colors } = theme;
  const { settings, latest, commit } = useBotSettings();
  const { drafts, flush, patchBot, updateBot } = useBotDrafts({ latest, commit });
  const toast = useToast();
  const surfaceVisibility = useSurfaceVisibility();
  useRoomCleanupRetry(surfaceVisibility.visible);
  const menu = useMenu();
  const localHost: LocalHost = { id: host.id, label: host.label };
  const unread = useUnreadCounts(localHost);
  const queryClient = useQueryClient();
  const deviceStorage = useDeviceStorage();
  const localBotHost = useBotHost(null, localHost);
  const localProviders = useProviders(localBotHost);
  const resolveHost = useHostResolver(localHost);
  const exportBot = useRpc(exportBotRpc);
  const importBot = useRpc(importBotRpc);
  const importTeam = useRpc(importTeamRpc);
  const importLegacy = useRpc(legacyImportRpc);
  const updateTask = useRpc(groupTaskUpdateRpc);
  const listTasks = useRpc(groupTasksRpc);
  const allTasks = useQuery({
    queryKey: ["paseo-bot-chat", "group-tasks", "all"],
    queryFn: () => listTasks({}),
    enabled: settings.status === "ready" && !!settings.values.groupChats?.length,
    refetchInterval: 4000,
  });
  const saveContexts = useRpc(agentContextsSaveRpc);
  const importFromLegacy = useLegacyImport({ importLegacy: () => importLegacy({}), commit, toast });

  const [creating, setCreating] = useState(false);
  const [editingTeam, setEditingTeam] = useState<BotGroup | "new" | null>(null);
  const [teamFile, setTeamFile] = useState(false);
  const [groupChatsOpen, setGroupChatsOpen] = useState(false);
  const [importAgentsOpen, setImportAgentsOpen] = useState(false);
  const [pendingSeed, setPendingSeed] = useState<{ id: string; roomId: string; threadId: string; text: string } | null>(null);
  const [renamingRoom, setRenamingRoom] = useState<GroupChat | null>(null);
  const [editingRoom, setEditingRoom] = useState<GroupChat | null>(null);
  const [renamingTopic, setRenamingTopic] = useState<{ chat: GroupChat; thread: GroupChatThread } | null>(null);
  const [renaming, setRenaming] = useState<Bot | null>(null);
  const [exporting, setExporting] = useState<Bot | null>(null);
  // List state (collapsed groups, pins, order, display options) applies at once and saves behind.
  const [uiOverride, setUiOverride] = useState<BotListUi | null>(null);
  const uiRef = useRef<BotListUi | null>(null);
  const paneRef = useRef<View>(null);
  const keyboardHeight = useKeyboardHeight();
  /** The home indicator on phones; the keyboard covers it while it's up. */
  const bottomInset = keyboardHeight > 0 ? 0 : hostBottom || homeIndicatorInset();
  const [surfaceWidth, setSurfaceWidth] = useState(0);
  /** Widths while a resize handle is being dragged; saved to the list UI on release. */
  const [dragWidths, setDragWidths] = useState<{ list?: number; panel?: number }>({});
  // Re-renders the whole surface when platform accessibility text scaling changes.
  const typeVersion = useTypeScale();
  const settingsValues = settings.status === "ready" ? settings.values : null;
  const listUi = uiOverride ?? (settings.status === "ready" ? settings.values.ui : undefined) ?? DEFAULT_BOT_LIST_UI;
  const allBots = settings.status === "ready" ? settings.values.bots.map((bot) => drafts[bot.id] ? mergeBotEdit(bot, drafts[bot.id]!) : bot) : [];
  const groups = settings.status === "ready" ? settings.values.groups ?? [] : [];
  const summarizer = (() => {
    const admin = allBots.find((bot) => bot.isAdmin && !bot.archived);
    return admin ? { provider: admin.provider, model: admin.model, modeId: admin.modeId, thinkingOptionId: admin.thinkingOptionId } : null;
  })();
  const listed = allBots
    .filter((bot) => !bot.isAdmin && (listUi.showArchived || !bot.archived))
    .sort((a, b) => Number(b.pinned) - Number(a.pinned));
  const tabs = teamTabs(groups, listed);
  const openTab = tabs.find((tab) => tab.id === listUi.tab) ?? tabs[0] ?? null;

  const currentUi = (): BotListUi =>
    uiRef.current ?? (latest.current.status === "ready" ? latest.current.values.ui : undefined) ?? DEFAULT_BOT_LIST_UI;

  const updateUi = (mutate: (current: BotListUi) => BotListUi) => {
    const next = mutate(currentUi());
    uiRef.current = next;
    setUiOverride(next);
    void commit((values) => ({ ...values, ui: uiRef.current ?? next })).then((saved) => {
      if (!saved && uiRef.current === next) {
        uiRef.current = null;
        setUiOverride(null);
      }
    });
  };

  const {
    routed,
    selection,
    setSelection,
    selectionKey,
    selectionRef,
    panel,
    setPanel,
    panelVersion,
    setPanelVersion,
    teamMap,
    setTeamMap,
    openGroupChatId,
    setOpenGroupChatId,
    openThreadId,
    setOpenThreadId,
    libraryView,
    setLibraryView,
    preferencesOpen,
    setPreferencesOpen,
    select,
    openRoom,
    openPanel,
    enterLibrary,
    goBack,
  } = useBotsNavigation({
    hostId: host.id,
    layout,
    screen,
    params,
    openScreen,
    flush,
    latest,
    allBots,
    groups,
    listUi,
    openTab,
    updateUi,
  });
  const selectionStateRef = useRef(selection);
  selectionStateRef.current = selection;
  // The open room's own task query can land before the all-rooms list; prefer
  // whichever snapshot is fresher so projections never use stale task data.
  const openRoomTasks = useGroupTasks(openGroupChatId);
  const projectedTasks = useMemo(() => {
    const all = allTasks.data?.tasks ?? [];
    const roomTasks = openRoomTasks.data && Array.isArray(openRoomTasks.data.tasks) ? openRoomTasks.data.tasks : null;
    if (!openGroupChatId || !roomTasks) return all;
    if (openRoomTasks.dataUpdatedAt < allTasks.dataUpdatedAt) return all;
    return [...all.filter((task) => task.roomId !== openGroupChatId), ...roomTasks];
  }, [allTasks.data, allTasks.dataUpdatedAt, openRoomTasks.data, openRoomTasks.dataUpdatedAt, openGroupChatId]);
  const groupChats = useMemo(() => withTaskThreads(settingsValues?.groupChats ?? [], projectedTasks), [settingsValues?.groupChats, projectedTasks]);
  const visibleGroupChats = roomsForTab(groupChats, openTab, groups);
  const openGroupChat = openGroupChatId ? groupChats.find((chat) => chat.id === openGroupChatId) ?? null : null;
  // An explicitly requested topic must never silently fall back to another one.
  const openThread = openGroupChat ? (openThreadId ? threadOf(openGroupChat, openThreadId) : latestThread(openGroupChat)) : null;
  // A task topic can be projected from the ledger after its room query lands;
  // wait for that query before declaring an explicitly opened topic missing.
  const missingTopicKey = openGroupChat && openThreadId && !openThread ? `${openGroupChat.id}:${openThreadId}` : null;
  const [, setTopicSettleRevision] = useState(0);
  useEffect(() => {
    if (!missingTopicKey) return;
    let cancelled = false;
    const keys = [
      ["paseo-bot-chat", "group-tasks", "all"] as const,
      ...(openGroupChatId ? [["paseo-bot-chat", "group-tasks", openGroupChatId] as const] : []),
    ];
    const pending = keys
      .map((queryKey) => queryClient.getQueryCache().find({ queryKey })?.promise)
      .filter((promise): promise is Promise<unknown> => promise !== undefined);
    if (pending.length === 0) return;
    void Promise.allSettled(pending).then(() => {
      if (!cancelled) setTopicSettleRevision((value) => value + 1);
    });
    return () => { cancelled = true; };
  }, [missingTopicKey, openGroupChatId, queryClient]);
  const missingTopicLoading = missingTopicKey !== null
    && (allTasks.isLoading || allTasks.isFetching || openRoomTasks.isLoading || openRoomTasks.isFetching);
  const missingTopicError = missingTopicKey !== null && !missingTopicLoading && (allTasks.isError || openRoomTasks.isError);
  const retryMissingTopic = () => {
    void allTasks.refetch();
    void openRoomTasks.refetch();
  };

  const roomActions = useRoomActions({
    groupChats,
    commit,
    toast,
    menu,
    openGroupChatId,
    openThreadId,
    setSelection,
    setTeamMap,
    setOpenGroupChatId,
    setOpenThreadId,
    openRoom,
    setRenamingRoom,
    setEditingRoom,
    setRenamingTopic,
  });

  const openTeamMap = () => routed ? openScreen!(teamMapScreen()) : setTeamMap(true);

  const importPaseoAgents = async (target: { roomId: string | null; roomName: string | null }, sources: readonly AgentContextSource[]) => {
    const seedText = contextSeedText(sources, t("Imported context from existing Paseo sessions. Use read_paseo_agent with the agent id when a detail is missing."));
    if (!seedText) throw new Error("No context to import.");
    await saveContexts({ sources: [...sources] });
    const now = new Date().toISOString();
    const targetTeamId = target.roomId ? groupChats.find((entry) => entry.id === target.roomId)?.groupId ?? null : openTab?.group?.id ?? null;
    const active = allBots.filter((bot) => !bot.archived && (!bot.hostId || bot.hostId === localHost.id));
    const team = targetTeamId ? groups.find((entry) => entry.id === targetTeamId) ?? null : null;
    const teamIds = team ? [...new Set([...(team.leadId ? [team.leadId] : []), ...team.memberIds])].filter((id) => active.some((bot) => bot.id === id)) : active.map((bot) => bot.id);
    const memberIds = withAdminMember(teamIds, active.find((bot) => bot.isAdmin)?.id ?? null);
    let targetRoomId: string | null = null;
    let threadId: string | null = null;
    const saved = await commit((values) => {
      const result = ensureSeedRoom(values, {
        roomId: target.roomId,
        roomName: target.roomName ?? undefined,
        groupId: targetTeamId,
        memberIds,
        threadId: target.roomId === openGroupChatId ? openThreadId : null,
        threadTitle: t("Main topic"),
        now,
      });
      targetRoomId = result.roomId;
      threadId = result.threadId;
      return result.values;
    });
    if (!saved || !targetRoomId || !threadId) return;
    const seed = { id: newUuid(), roomId: targetRoomId, threadId, text: seedText };
    setPendingSeed(seed);
    await deviceStorage.writeItem(PENDING_SEED_KEY, JSON.stringify(seed)).catch(() => {});
    setImportAgentsOpen(false);
    openRoom(targetRoomId, threadId, target.roomName ?? groupChats.find((room) => room.id === targetRoomId)?.name ?? t("Group chat"));
    if (targetTeamId) updateUi((current) => ({ ...current, tab: targetTeamId }));
  };

  useEffect(() => {
    let alive = true;
    void deviceStorage.readItem(PENDING_SEED_KEY).then((raw) => {
      if (!alive || !raw) return;
      try {
        const parsed = JSON.parse(raw) as { id?: unknown; roomId?: unknown; threadId?: unknown; text?: unknown };
        if (typeof parsed.id === "string" && typeof parsed.roomId === "string" && typeof parsed.threadId === "string" && typeof parsed.text === "string") {
          setPendingSeed((current) => current ?? { id: parsed.id as string, roomId: parsed.roomId as string, threadId: parsed.threadId as string, text: parsed.text as string });
        }
      } catch {
        // Ignore a corrupt pending seed; the room is still usable.
      }
    }).catch(() => {});
    return () => {
      alive = false;
    };
  }, [deviceStorage]);

  const markReadState = useRef({ latest, commit });
  markReadState.current = { latest, commit };
  const markRead = useCallback((key: string, at: string) => {
    const current = markReadState.current.latest.current;
    if (current.status !== "ready") return;
    const existing = readAtOf(current.values.reads, key);
    if (existing && (Date.parse(existing) || 0) >= (Date.parse(at) || 0)) return;
    void markReadState.current.commit((values) => ({ ...values, reads: withRead(values.reads, key, at) }));
  }, []);

  // Read the selected conversation's latest activity, including replies that land while it is open.
  useEffect(() => {
    if (!surfaceVisibility.visible || !settingsValues) return;
    const chatId = selection?.chatId;
    const room = openGroupChatId ? groupChats.find((entry) => entry.id === openGroupChatId) : null;
    const threadId = room ? openThreadId ?? latestThread(room)?.id ?? null : null;
    const key = chatId ? readKey(localHost.id, "chat", chatId) : threadId ? readKey(localHost.id, "thread", threadId) : null;
    const at = chatId ? unread.chatActivity[chatId] : threadId ? unread.threadActivity[threadId] : null;
    if (!key || !at || !(chatId ? unread.chats[chatId] : threadId ? unread.threads[threadId] : false)) return;
    const timer = setTimeout(() => markRead(key, at), 750);
    return () => clearTimeout(timer);
  }, [settingsValues, groupChats, selection?.chatId, openGroupChatId, openThreadId, surfaceVisibility.visible, unread.chatActivity, unread.threadActivity, markRead]);

  // "New bot" from the Command Center opens a fresh Bots screen; only that one consumes it.
  useEffect(() => {
    const intent = takeIntent();
    if (intent?.kind === "new-bot") setCreating(true);
  }, []);

  // Hooks must stay above the settings-ready early return: the first render is "loading".
  const adminEnsured = useRef(false);
  const taskThreadsInFlight = useRef(new Map<string, Promise<string | null>>());
  useEffect(() => {
    if (settings.status !== "ready" || adminEnsured.current) return;
    const existing = settings.values.bots.find((bot) => bot.isAdmin);
    if (existing) {
      adminEnsured.current = true;
      if (existing.archived) void commit((values) => ({ ...values, bots: values.bots.map((bot) => (bot.id === existing.id ? { ...bot, archived: false, updatedAt: new Date().toISOString() } : bot)) }));
      return;
    }
    const ready = (localProviders.data ?? []).filter((entry) => entry.status === "ready");
    const provider = (ready.find((entry) => entry.provider === "claude") ?? ready[0])?.provider ?? "";
    if (!provider) return;
    adminEnsured.current = true;
    const bot = newAdminBot(provider);
    void commit((values) => (values.bots.some((entry) => entry.isAdmin) ? values : { ...values, bots: [bot, ...values.bots] })).then((saved) => {
      if (!saved) adminEnsured.current = false;
    });
  }, [settings.status, localProviders.data]);

  if (settings.status !== "ready") {
    return (
      <View style={{ flex: 1, padding: 24, gap: 12, backgroundColor: colors.surface0, justifyContent: settings.status === "loading" ? "center" : "flex-start", alignItems: settings.status === "loading" ? "center" : "stretch" }}>
        {settings.status === "loading" ? (
          <ActivityIndicator size="large" color={colors.foregroundMuted} accessibilityLabel={t("Loading bots")} />
        ) : (
          <Text accessibilityRole="alert" style={{ fontSize: ui(14), color: colors.statusDanger }}>{t("Couldn't read bots:")} {settings.error}</Text>
        )}
        {settings.status === "invalid" ? (
          <SettingsCard>
            <SettingsAction label={t("Reset bots")} hint={t("Replaces the unreadable bot list with an empty one.")} actionLabel={t("Reset")} onPress={() => void confirmDialog({ title: t("Reset bot settings?"), message: t("This replaces all saved bot definitions, teams and preferences on this host with empty settings. Existing chats and memory files stay on the host."), confirmLabel: t("Reset settings"), destructive: true }).then((confirmed) => confirmed && settings.reset())} />
          </SettingsCard>
        ) : null}
      </View>
    );
  }

  const columns = fitColumns(
    surfaceWidth || 1600,
    dragWidths.list ?? listUi.listWidth,
    panel.open && selection ? (dragWidths.panel ?? listUi.panelWidth) : null,
  );
  const commitWidth = (key: "listWidth" | "panelWidth", width: number) => {
    setDragWidths({});
    updateUi((current) => ({ ...current, [key]: Math.round(width) }));
  };
  const library = settings.values.library ?? EMPTY_LIBRARY;
  const ensureTaskThread = (task: GroupTask): Promise<string | null> => {
    // The ledger's threadId is authoritative: never create a second topic for it.
    if (task.threadId) return Promise.resolve(task.threadId);
    const running = taskThreadsInFlight.current.get(task.id);
    if (running) return running;
    const work = (async (): Promise<string | null> => {
      const state = latest.current;
      const values = state.status === "ready" ? state.values : null;
      const room = values?.groupChats?.find((entry) => entry.id === task.roomId) ?? null;
      const assigneeId = task.assigneeBotId;
      const assignee = assigneeId ? values?.bots.find((bot) => bot.id === assigneeId && !bot.archived) : null;
      if (!values || !room || !assignee || !room.members.some((member) => member.botId === assignee.id)) {
        toast.error(t("Assign the task to an active member of this room first."));
        return null;
      }
      const owned = room.threads.find((thread) => thread.taskId === task.id && thread.members.length === 1 && thread.members[0]?.botId === assignee.id);
      if (owned) {
        const linked = await updateTask({ id: task.id, threadId: owned.id }).catch(() => null);
        // The ledger is authoritative: if another writer already linked this
        // task to a different topic, open that one instead of the stale topic.
        return linked?.task?.threadId ?? owned.id;
      }
      // Let the ledger arbitrate the single authoritative topic before writing
      // it to settings; a failed or losing update therefore never leaves an
      // orphan topic behind.
      const proposed = newUuid();
      const linked = await updateTask({ id: task.id, threadId: proposed }).catch(() => null);
      if (!linked) return null;
      const resolved = linked.task?.threadId ?? proposed;
      const effective: GroupTask = linked.task && linked.task.threadId === resolved ? linked.task : { ...task, threadId: resolved };
      const now = new Date().toISOString();
      const projected = withTaskThreads([room], [effective])[0]?.threads.find((thread) => thread.id === resolved);
      const thread: GroupChatThread = projected ?? {
        id: resolved, taskId: task.id, title: t("Task · {{title}}", { title: task.title }).slice(0, 200),
        members: [{ botId: assignee.id, agentId: null }], createdAt: now, updatedAt: now,
      };
      await commit((current) => {
        const target = current.groupChats?.find((entry) => entry.id === task.roomId);
        if (!target || target.threads.some((entry) => entry.id === thread.id)) return current;
        return {
          ...current,
          groupChats: (current.groupChats ?? []).map((chat) => (chat.id === task.roomId ? { ...chat, threads: [...chat.threads, thread], updatedAt: now } : chat)),
        };
      });
      return resolved;
    })();
    taskThreadsInFlight.current.set(task.id, work);
    void work.finally(() => {
      if (taskThreadsInFlight.current.get(task.id) === work) taskThreadsInFlight.current.delete(task.id);
    });
    return work;
  };
  const selectedBot = selection ? allBots.find((bot) => bot.id === selection.botId) : undefined;
  const archivedCount = allBots.filter((bot) => bot.archived).length;

  const defaultProvider = () => {
    const ready = (localProviders.data ?? []).filter((entry) => entry.status === "ready");
    return (ready.find((entry) => entry.provider === "claude") ?? ready[0])?.provider ?? "";
  };

  const botActions = createBotActions({
    listed,
    openTab,
    selection,
    routed,
    commit,
    flush,
    exportBot,
    importBot,
    resolveHost,
    updateUi,
    openPanel,
    select,
    setPanel,
    setSelection,
    toast,
  });

  const botMenus = createBotMenus({
    listUi,
    archivedCount,
    selection,
    selectionRef,
    selectionKey,
    menu,
    toast,
    queryClient,
    resolveHost,
    navigation,
    openScreen,
    updateUi,
    updateBot,
    flush,
    commit,
    openPanel,
    onTeamMap: openTeamMap,
    setRenaming,
    setExporting,
    setSelection,
    remove: botActions.remove,
    moveBot: botActions.moveBot,
    duplicate: botActions.duplicate,
    copy: botActions.copy,
  });

  /** The chat header's bot menu has no anchor of its own; hang it from the pane's top-right corner. */
  const openBotMenuFromPane = (bot: Bot, extra?: { title?: string; entries: MenuEntry[] }) =>
    void measureAnchor(paneRef).then((rect) =>
      botMenus.openBotMenu(bot, rect ? { x: rect.x + rect.width - 44, y: rect.y, width: 36, height: 36 } : { x: 0, y: 0, width: 0, height: 0 }, "kebab", extra),
    );

  const sidebar = (
    <BotSidebar
      colors={colors}
      bots={listed}
      openTab={openTab}
      hiddenArchivedCount={listUi.showArchived ? 0 : archivedCount}
      selection={selection}
      ui={listUi}
      localHost={localHost}
      unread={unread}
      touch={isTouchLayout(layout, hasTouchScreen())}
      splash={layout.compact}
      bottomInset={bottomInset}
      onToggle={(botId) =>
        updateUi((current) => ({
          ...current,
          expandedBots: current.expandedBots.includes(botId) ? current.expandedBots.filter((id) => id !== botId) : [...current.expandedBots, botId],
        }))
      }
      onToggleRoom={(chatId) =>
        updateUi((current) => ({
          ...current,
          expandedRooms: current.expandedRooms.includes(chatId) ? current.expandedRooms.filter((id) => id !== chatId) : [...current.expandedRooms, chatId],
        }))
      }
      onTogglePinnedSection={() => updateUi((current) => ({ ...current, pinnedCollapsed: !current.pinnedCollapsed }))}
      onShowArchived={() => updateUi((current) => ({ ...current, showArchived: true }))}
      onSelect={select}
      onNewBot={() => setCreating(true)}
      onBotMenu={botMenus.openBotMenu}
      onChatMenu={botMenus.openChatMenu}
      onDisplayMenu={botMenus.openDisplayMenu}
      onEditTeam={setEditingTeam}
      tabs={tabs}
      onTab={(tab) => {
        const nextTab = tabs.find((entry) => entry.id === tab) ?? tabs[0] ?? null;
        updateUi((current) => ({ ...current, tab }));
        if (openGroupChatId && !roomsForTab(groupChats, nextTab, groups).some((room) => room.id === openGroupChatId)) {
          setOpenGroupChatId(null);
          setOpenThreadId(null);
        }
      }}
      onNewTeam={() => setEditingTeam("new" as const)}
      onTeamFile={() => { void flush().then(() => setTeamFile(true)); }}
      onTeamMap={openTeamMap}
      onOpenSettings={() => setPreferencesOpen(true)}
      groupChats={visibleGroupChats}
      openGroupChatId={openGroupChatId}
      openThreadId={openThreadId}
      onOpenGroupChat={(chatId, threadId) => {
        openRoom(chatId, threadId ?? null, groupChats.find((chat) => chat.id === chatId)?.name ?? t("Group chat"));
      }}
      onNewGroupChat={() => setGroupChatsOpen(true)}
      onImportAgents={() => setImportAgentsOpen(true)}
      onNewGroupThread={roomActions.addGroupThread}
      onGroupChatMenu={roomActions.openRoomMenu}
      onGroupThreadMenu={roomActions.openTopicMenu}
      onToggleGroupChats={() => updateUi((current) => ({ ...current, groupChatsCollapsed: !current.groupChatsCollapsed }))}
      onToggleBots={() => updateUi((current) => ({ ...current, botsCollapsed: !current.botsCollapsed }))}
      onImportLegacy={importFromLegacy}
      adminBot={allBots.find((bot) => bot.isAdmin) ?? null}
      onOpenAdminChat={(chatId) => {
        const admin = allBots.find((bot) => bot.isAdmin);
        if (admin) select({ botId: admin.id, chatId });
      }}
      onOpenAdminSettings={(chatId) => {
        const admin = allBots.find((bot) => bot.isAdmin);
        if (admin) openPanel(admin, null, chatId);
      }}
    />
  );

  const selectedChat = () => selectedBot && selection ? (
    <SelectedChat
      key={`${selectedBot.hostId ?? host.id}:${selectedBot.id}:${selection.chatId ?? "new"}`}
      colors={colors}
      bot={selectedBot}
      library={library}
      selection={selection}
      selectionIdentity={selectionKey}
      team={openTab?.group ? { id: openTab.group.id, name: openTab.group.name || t("Untitled team") } : null}
      localHost={localHost}
      panelOpen={panel.open}
      layout={layout}
      bottomInset={bottomInset}
      typeVersion={typeVersion}
      processExpanded={listUi.processExpanded}
      onBack={layout.compact ? (routed ? () => openScreen!({ screenId: "bots" }) : () => setSelection(null)) : undefined}
      onBotMenu={(anchor, extra) => (anchor ? botMenus.openBotMenu(selectedBot, anchor, "kebab", extra) : openBotMenuFromPane(selectedBot, extra))}
      onTogglePanel={() => routed ? openPanel(selectedBot, null) : setPanel({ open: !panel.open, section: panel.section })}
      onStarted={(chatId) => {
        const hostKey = selectedBot.hostId ?? localHost.id;
        movePendingMessages(`${hostKey}:${selectedBot.id}:new`, `${hostKey}:${selectedBot.id}:${chatId}`);
        rememberStartedChat(host.id, params.draftId, chatId);
        // Finish the originating draft without interrupting a different bot or chat.
        const live = selectionStateRef.current;
        if (!live || live.botId !== selectedBot.id || live.chatId !== null) return;
        const next = { botId: selectedBot.id, chatId };
        setSelection(next);
      }}
      onOpenChat={(chatId) => select({ botId: selectedBot.id, chatId })}
      onOpenBotChat={(botId, chatId) => select({ botId, chatId })}
    />
  ) : null;

  const pane = openGroupChat && openThread ? (
    <GroupChatPane
      key={`${openGroupChat.id}:${openThread.id}:${openThread.members
        .map((member) => {
          const bot = allBots.find((entry) => entry.id === member.botId);
          return `${member.botId}:${bot ? `${bot.hostId ?? "local"}:${bot.archived ? "archived" : "live"}` : "missing"}`;
        })
        .join(",")}`}
      colors={colors}
      layout={layout}
      groupChat={openGroupChat}
      thread={openThread}
      leadId={roomLead(openGroupChat, allBots.find((bot) => bot.isAdmin)?.id ?? null, groups.find((group) => group.id === openGroupChat.groupId)?.leadId ?? null)}
      bots={allBots}
      library={library}
      localHost={localHost}
      bottomInset={bottomInset}
      typeVersion={typeVersion}
      seed={pendingSeed}
      onSeedSent={async (id) => {
        try {
          await deviceStorage.writeItem(PENDING_SEED_KEY, "null");
        } catch {
          return;
        }
        setPendingSeed((current) => (current?.id === id ? null : current));
      }}
      onBack={layout.compact ? (routed ? () => openScreen!({ screenId: "bots" }) : () => { setOpenGroupChatId(null); setOpenThreadId(null); }) : undefined}
      onOpenBotChat={(botId, chatId) => select({ botId, chatId })}
      onOpenThread={(threadId) => openRoom(openGroupChat.id, threadId, openGroupChat.name)}
      onEnsureTaskThread={ensureTaskThread}
      onPreserveTaskThreads={async (task) => {
        const room = groupChats.find((entry) => entry.id === task.roomId);
        if (!room) return false;
        const topics = withTaskThreads([room], [task])[0]!.threads.filter((thread) => thread.taskId === task.id);
        return commit((values) => ({
          ...values,
          groupChats: (values.groupChats ?? []).map((entry) => entry.id === room.id ? { ...entry, threads: [...entry.threads, ...topics.filter((topic) => !entry.threads.some((thread) => thread.id === topic.id))] } : entry),
        }));
      }}
      onThreads={async (agentIds) =>
        commit((values) => ({
          ...values,
          groupChats: (values.groupChats ?? []).map((chat) =>
            chat.id === openGroupChat.id
              ? {
                  ...chat,
                  threads: chat.threads.map((thread) =>
                    thread.id === openThread.id
                      ? { ...thread, members: thread.members.map((member) => (agentIds[member.botId] ? { ...member, agentId: agentIds[member.botId]! } : member)), updatedAt: new Date().toISOString() }
                      : thread,
                  ),
                  updatedAt: new Date().toISOString(),
                }
              : chat,
          ),
        }))
      }
    />
  ) : openGroupChat && openThreadId ? (
    // An old task card or link can point at a topic deleted afterwards. Never
    // silently switch to another topic; show what happened and offer the latest.
    missingTopicLoading ? (
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 12, padding: 24, backgroundColor: colors.surface0 }}>
        <ActivityIndicator size="large" color={colors.foregroundMuted} accessibilityLabel={t("Loading…")} />
        <Text style={{ fontSize: ui(13), color: colors.foregroundMuted }}>{t("Loading…")}</Text>
      </View>
    ) : missingTopicError ? (
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 12, padding: 24, backgroundColor: colors.surface0 }}>
        <Text accessibilityRole="alert" style={{ fontSize: ui(14), color: colors.foreground, textAlign: "center" }}>{t("Couldn't check this topic.")}</Text>
        <Pressable accessibilityRole="button" accessibilityLabel={t("Retry")} onPress={retryMissingTopic} style={{ paddingHorizontal: 14, paddingVertical: 10, borderRadius: 10, backgroundColor: colors.surface2 }}>
          <Text style={{ fontSize: ui(13), fontWeight: "600", color: colors.accent }}>{t("Retry")}</Text>
        </Pressable>
      </View>
    ) : (
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 12, padding: 24, backgroundColor: colors.surface0 }}>
        <Text accessibilityRole="alert" style={{ fontSize: ui(14), color: colors.foreground, textAlign: "center" }}>{t("This topic is no longer available.")}</Text>
        {latestThread(openGroupChat) ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("Open latest topic")}
            onPress={() => {
              const latest = latestThread(openGroupChat);
              if (latest) openRoom(openGroupChat.id, latest.id, openGroupChat.name);
            }}
            style={{ paddingHorizontal: 14, paddingVertical: 10, borderRadius: 10, backgroundColor: colors.surface2 }}
          >
            <Text style={{ fontSize: ui(13), fontWeight: "600", color: colors.accent }}>{t("Open latest topic")}</Text>
          </Pressable>
        ) : null}
      </View>
    )
  ) : teamMap ? (
    <TeamMap
      colors={colors}
      groups={groups}
      bots={allBots}
      localHost={localHost}
      compact={layout.compact}
      hostHeader={routed}
      bottomInset={bottomInset}
      onBack={layout.compact ? () => setTeamMap(false) : undefined}
      onNewTeam={() => setEditingTeam("new")}
      onTeamFile={() => { void flush().then(() => setTeamFile(true)); }}
      onEditTeam={setEditingTeam}
      onOpenBot={(bot) => {
        if (routed) return openPanel(bot, "overview");
        select({ botId: bot.id, chatId: null }, { open: true, section: "overview" });
        setPanel({ open: true, section: "overview" });
      }}
    />
  ) : selectedBot && selection ? (
    selectedChat()
    ) : (
      <Splash colors={colors} />
    );

  const settingsPanel =
    selectedBot && panel.open && !openGroupChat ? (
      <BotPanel
        key={`${selectedBot.id}:${panelVersion}`}
        colors={colors}
        compact={layout.compact}
        hostHeader={routed}
        bottomInset={bottomInset}
        bot={selectedBot}
        localHost={localHost}
        history={settings.values.history}
        library={library}
        groups={groups}
        section={panel.section}
        onSection={(section) => routed ? openPanel(selectedBot, section) : setPanel({ open: true, section })}
        onClose={() => setPanel({ open: false, section: panel.section })}
        onPatch={(patch) => patchBot(selectedBot.id, patch)}
        flush={flush}
        onRestore={(snapshot) => {
          patchBot(selectedBot.id, snapshot);
          setPanelVersion((version) => version + 1);
          toast.show(t("Restored. Undo it from History if needed."), { variant: "success" });
        }}
        onSetup={() => select({ botId: selectedBot.id, chatId: null, prompt: SETUP_PROMPT, title: "Setup" })}
        onOpenChat={(chatId) => {
          select({ botId: selectedBot.id, chatId });
          // On phones the panel covers the chat.
          if (layout.compact && !routed) setPanel({ open: false, section: panel.section });
        }}
      />
    ) : null;

  const libraryScreen = libraryView ? (
    <LibraryView
      colors={colors}
      layout={layout}
      hostNavigation={routed}
      bottomInset={bottomInset}
      values={settings.values}
      commit={commit}
      target={libraryView.target}
      onTarget={(target) => routed ? enterLibrary(target) : setLibraryView({ target })}
      onBack={() => setLibraryView(null)}
    />
  ) : null;

  const botSettingsScreen = preferencesOpen ? (
    <SettingsView colors={colors} ui={listUi} bottomInset={bottomInset} onChange={(patch) => updateUi((current) => ({ ...current, ...patch }))} onBack={() => setPreferencesOpen(false)} />
  ) : null;

  /** On phones the conversation header owns the list entry; other pages keep the nav row. */
  const conversationVisible = !libraryScreen && !settingsPanel && (
    (screen === "bot-chat" && !!selection && !!selectedBot) ||
    (screen === "bot-room" && !!openGroupChat && !!openThread)
  );

  // On desktop Skills & Tools and Bot Chat's settings take over the screen, like Paseo's settings.
  if ((libraryScreen || botSettingsScreen) && !layout.compact) {
    return <View ref={surfaceVisibility.ref} collapsable={false} style={{ flex: 1, backgroundColor: colors.surface0, paddingBottom: keyboardHeight }}>{libraryScreen ?? botSettingsScreen}</View>;
  }

  return (
    <UserAvatarProvider value={listUi.userAvatar}>
    <LibraryNavigation.Provider value={(target = null) => enterLibrary(target)}>
    {/* The host gives plugin surfaces no keyboard handling; lift everything above the keyboard. */}
    <View
      ref={surfaceVisibility.ref}
      collapsable={false}
      style={{ flex: 1, backgroundColor: colors.surface0, paddingBottom: keyboardHeight }}
      onLayout={(event) => setSurfaceWidth(event.nativeEvent.layout.width)}
    >
      {routed ? (
        <View ref={paneRef} collapsable={false} style={{ flex: 1 }}>
          {screen !== "bots" && !conversationVisible ? <MobileNavigation colors={colors} screen={screen} params={params} openScreen={openScreen!} /> : null}
          {libraryScreen ?? settingsPanel ?? (selection || teamMap || openGroupChat ? pane : (
            sidebar
          ))}
          {botSettingsScreen ? <SlideOver backgroundColor={colors.surface0} onClose={() => setPreferencesOpen(false)}>{botSettingsScreen}</SlideOver> : null}
        </View>
      ) : layout.compact ? (
        <View ref={paneRef} collapsable={false} style={{ flex: 1 }}>
          {sidebar}
          {selection || teamMap || openGroupChat ? <SlideOver backgroundColor={colors.surface0} onClose={() => (openGroupChat ? (setOpenGroupChatId(null), setOpenThreadId(null)) : teamMap ? setTeamMap(false) : setSelection(null))}>{pane}</SlideOver> : null}
          {settingsPanel ? (
            <SlideOver backgroundColor={colors.surface0} onClose={() => setPanel({ open: false, section: null })} onBack={() => (panel.section ? goBack() : false)}>
              {settingsPanel}
            </SlideOver>
          ) : null}
          {libraryScreen ? <SlideOver backgroundColor={colors.surface0} onClose={() => setLibraryView(null)}>{libraryScreen}</SlideOver> : null}
          {botSettingsScreen ? <SlideOver backgroundColor={colors.surface0} onClose={() => setPreferencesOpen(false)}>{botSettingsScreen}</SlideOver> : null}
        </View>
      ) : (
        <>
          <View style={{ flex: 1, flexDirection: "row" }}>
            <View style={{ width: columns.list, borderRightWidth: 1, borderRightColor: colors.border, backgroundColor: nativeTokens(colors).surfaceSidebar }}>
              {sidebar}
              <ResizeHandle side="right" width={columns.list} onResize={(width) => setDragWidths((current) => ({ ...current, list: width }))} onCommit={(width) => commitWidth("listWidth", width)} />
            </View>
            <View ref={paneRef} collapsable={false} style={{ flex: 1, minWidth: 0 }}>{pane}</View>
            {settingsPanel && columns.panel !== null ? (
              <View style={{ width: columns.panel, borderLeftWidth: 1, borderLeftColor: colors.border }}>
                {settingsPanel}
                <ResizeHandle side="left" width={columns.panel} onResize={(width) => setDragWidths((current) => ({ ...current, panel: width }))} onCommit={(width) => commitWidth("panelWidth", width)} />
              </View>
            ) : null}
          </View>
        </>
      )}

      {editingTeam ? (
        <TeamSheet
          colors={colors}
          group={editingTeam === "new" ? null : editingTeam}
          groups={groups}
          bots={allBots}
          onClose={() => setEditingTeam(null)}
          onSave={(draft) => {
            const id = editingTeam === "new" ? null : editingTeam.id;
            const teamId = id ?? newGroupId();
            // A new team opens in its tab.
            return commit((values) => ({ ...values, groups: saveTeam(values.groups ?? [], id, draft, teamId, new Date().toISOString()) })).then((saved) => {
              if (saved && !id) updateUi((current) => ({ ...current, tab: teamId }));
              return saved;
            });
          }}
          onDelete={editingTeam === "new" ? undefined : () => void botActions.deleteTeam(editingTeam).then((deleted) => deleted && setEditingTeam(null))}
        />
      ) : null}
      {groupChatsOpen ? (
        <GroupChatsDialog
          colors={colors}
          bots={allBots.filter((bot) => !bot.archived && (!bot.hostId || bot.hostId === localHost.id))}
          defaultGroup={openTab?.group ?? null}
          onClose={() => setGroupChatsOpen(false)}
          onCreate={async (draft) => {
            const now = new Date().toISOString();
            const thread: GroupChatThread = {
              id: newUuid(),
              title: t("Main topic"),
              members: draft.memberIds.map((botId) => ({ botId, agentId: null })),
              createdAt: now,
              updatedAt: now,
            };
            const chat: GroupChat = {
              id: newUuid(),
              name: draft.name,
              groupId: draft.groupId,
              members: draft.memberIds.map((botId) => ({ botId })),
              threads: [thread],
              createdAt: now,
              updatedAt: now,
            };
            const saved = await commit((values) => ({ ...values, groupChats: [...(values.groupChats ?? []), chat] }));
            if (!saved) return;
            setGroupChatsOpen(false);
            openRoom(chat.id, thread.id, chat.name);
          }}
        />
      ) : null}
      {importAgentsOpen ? (
        <ImportAgentsDialog
          colors={colors}
          api={localBotHost.api}
          rooms={visibleGroupChats}
          defaultRoomId={openGroupChatId}
          summarizer={summarizer}
          onClose={() => setImportAgentsOpen(false)}
          onImport={importPaseoAgents}
        />
      ) : null}
      {editingRoom ? (
        <GroupChatsDialog
          colors={colors}
          bots={allBots.filter((bot) => !bot.archived && (!bot.hostId || bot.hostId === localHost.id))}
          defaultGroup={groups.find((group) => group.id === editingRoom.groupId) ?? null}
          room={editingRoom}
          onClose={() => setEditingRoom(null)}
          onCreate={async (draft) => {
            const now = new Date().toISOString();
            const removedTaskIds = new Set<string>();
            try {
              const { tasks } = await listTasks({ roomId: editingRoom.id });
              for (const task of tasks) {
                if (task.assigneeBotId && !draft.memberIds.includes(task.assigneeBotId)) removedTaskIds.add(task.id);
              }
            } catch {
              // Keep the ledger as-is; the task row still shows its unavailable owner.
            }
            const saved = await commit((values) => ({
              ...values,
              groupChats: (values.groupChats ?? []).map((room) => {
                if (room.id !== editingRoom.id) return room;
                const next = withRoomMembers(room, draft.memberIds, now);
                return { ...next, name: draft.name, threads: next.threads.filter((thread) => !(thread.taskId && removedTaskIds.has(thread.taskId))) };
              }),
            }));
            if (saved) {
              setEditingRoom(null);
              for (const taskId of removedTaskIds) void updateTask({ id: taskId, assigneeBotId: null, threadId: null }).catch(() => {});
            }
          }}
        />
      ) : null}
      {creating ? (
        <NewBotDialog
          colors={colors}
          onClose={() => setCreating(false)}
          presets={settings.status === "ready" ? (settings.values.presets ?? []) : []}
          defaults={settings.values.defaults ?? DEFAULT_BOT_DEFAULTS}
          localHost={localHost}
          onDefaultsChange={(patch) => { void commit((values) => ({ ...values, defaults: { ...(values.defaults ?? DEFAULT_BOT_DEFAULTS), ...patch } })); }}
          onDeletePreset={async (preset) => {
            if (await confirmDialog({ title: t("Delete preset"), message: t("Delete the \"{{name}}\" preset? Bots made from it stay.", { name: preset.name }), confirmLabel: t("Delete"), destructive: true })) {
              await commit((values) => ({ ...values, presets: (values.presets ?? []).filter((entry) => entry.id !== preset.id) }));
            }
          }}
          onCreate={(start, defaults) => {
            setCreating(false);
            const bot = start?.preset ? botFromPreset(defaultProvider(), start.preset) : newBot(defaultProvider(), start?.template);
            void botActions.addBot(applyDefaults(bot, defaults, defaultProvider()), start ? "overview" : "identity");
          }}
          onImport={async (json) => {
            const { bots, teams } = await importTeam({ json });
            setCreating(false);
            const saved = await commit((values) => addImportedBots(values, bots, teams));
            const first = bots[0]?.bot;
            if (saved && first) {
              if (routed) openPanel(first, "overview");
              else {
                select({ botId: first.id, chatId: null }, { open: true, section: "overview" });
                setPanel({ open: true, section: "overview" });
              }
              if (bots.length > 1) toast.show(t("Added {{count}} bots", { count: bots.length }), { variant: "success" });
            }
          }}
        />
      ) : null}

      {teamFile ? <TeamFileDialog colors={colors} onClose={() => setTeamFile(false)} /> : null}

      {renaming ? (
        <RenameDialog
          colors={colors}
          title={t("Rename bot")}
          initialValue={renaming.name}
          placeholder={renaming.name}
          onClose={() => setRenaming(null)}
          onSubmit={async (name) => {
            if (!(await updateBot(renaming.id, { name }, true))) throw new Error(t("Unable to save"));
            // The identity section holds its own copy of the name.
            if (panel.open && selection?.botId === renaming.id) setPanelVersion((version) => version + 1);
          }}
        />
      ) : null}

      {renamingRoom ? (
        <RenameDialog
          colors={colors}
          title={t("Rename room")}
          initialValue={renamingRoom.name}
          placeholder={renamingRoom.name}
          onClose={() => setRenamingRoom(null)}
          onSubmit={async (name) => {
            const saved = await commit((values) => ({ ...values, groupChats: (values.groupChats ?? []).map((chat) => (chat.id === renamingRoom.id ? { ...chat, name, updatedAt: new Date().toISOString() } : chat)) }));
            if (!saved) throw new Error(t("Unable to save"));
          }}
        />
      ) : null}

      {renamingTopic ? (
        <RenameDialog
          colors={colors}
          title={t("Rename topic")}
          initialValue={renamingTopic.thread.title}
          placeholder={renamingTopic.thread.title || t("Untitled topic")}
          onClose={() => setRenamingTopic(null)}
          onSubmit={async (title) => {
            const saved = await commit((values) => ({
              ...values,
              groupChats: (values.groupChats ?? []).map((chat) =>
                chat.id === renamingTopic.chat.id
                  ? { ...chat, threads: chat.threads.some((thread) => thread.id === renamingTopic.thread.id) ? chat.threads.map((thread) => (thread.id === renamingTopic.thread.id ? { ...thread, title, updatedAt: new Date().toISOString() } : thread)) : [...chat.threads, { ...renamingTopic.thread, title, updatedAt: new Date().toISOString() }], updatedAt: new Date().toISOString() }
                  : chat,
              ),
            }));
            if (!saved) throw new Error(t("Unable to save"));
          }}
        />
      ) : null}

      {exporting ? <ExportDialog colors={colors} bot={exporting} onClose={() => setExporting(null)} /> : null}
    </View>
    </LibraryNavigation.Provider>
    </UserAvatarProvider>
  );
}

/** Always available, including when a phone restores a detail page with no Back history. */
function MobileNavigation({ colors, screen, params, openScreen }: {
  colors: Colors;
  screen: BotScreen;
  params: PluginScreenProps["params"];
  openScreen(input: PluginOpenScreenInput): void;
}) {
  const parent = parentScreen(screen, params);
  const link = (label: string, target: PluginOpenScreenInput) => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label === "Bots" ? t("Back to bots") : label === "Bot settings" ? t("Back to bot settings") : t("Back to Skills & Tools")}
      onPress={() => openScreen(target)}
      style={({ pressed }) => ({ minHeight: 44, paddingHorizontal: 12, flexDirection: "row", alignItems: "center", gap: 6, borderRadius: 8, backgroundColor: pressed ? colors.surface1 : "transparent" })}
    >
      <Icon name="ChevronLeft" size={16} color={colors.foregroundMuted} />
      <Text style={{ color: colors.foregroundMuted, fontSize: ui(14) }}>{t(label)}</Text>
    </Pressable>
  );
  return (
    <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: 4, backgroundColor: colors.surface0 }}>
      {link("Bots", { screenId: "bots" })}
      {parent && parent.target.screenId !== "bots" ? link(parent.label, parent.target) : null}
    </View>
  );
}

interface SelectedChatProps {
  colors: Colors;
  bot: Bot;
  library: Library;
  selection: Selection;
  selectionIdentity: string;
  /** The team tab in view; AdminBot uses it for bots it creates and shows it in its chat. */
  team: { id: string; name: string } | null;
  localHost: LocalHost;
  panelOpen: boolean;
  layout: PluginScreenProps["layout"];
  bottomInset: number;
  typeVersion: number;
  processExpanded?: boolean;
  onBack?(): void;
  onBotMenu(anchor: LayoutRectangle | null, extra?: { title?: string; entries: MenuEntry[] }): void;
  onTogglePanel(): void;
  onStarted(chatId: string): void;
  onOpenChat(chatId: string): void;
  onOpenBotChat?(botId: string, chatId: string): void;
}

function SelectedChat({ colors, bot, library, selection, selectionIdentity, team, localHost, panelOpen, layout, bottomInset, typeVersion, processExpanded = false, onBack, onBotMenu, onTogglePanel, onStarted, onOpenChat, onOpenBotChat }: SelectedChatProps) {
  const host = useBotHost(bot.hostId, localHost);
  const chat = useChat(host.api, selection.chatId, host.isLocal);
  const ensureHome = useRpc(ensureBotHomeRpc);
  const compose = useRpc(systemPromptRpc);
  const mountServers = useRpc(mountRpc);
  const setMode = useRpc(setAgentModeRpc);
  const queryClient = useQueryClient();
  const toast = useToast();
  const composerDrafts = useDraftStore();
  const syncedMode = useRef<string | null>(null);
  const teamSync = useRef({ version: 0, chain: Promise.resolve() });

  const start = async (message: OutgoingMessage, title?: string) => {
    if (!host.api) throw new Error(`${host.label} is offline.`);
    const release = beginDraftCreation(composerDrafts, composerDraftKey(host.key, bot.id, null));
    try {
      // The bot's folder holds its memory and skills even when it works elsewhere.
      const home = await ensureHome({ botId: bot.id });
      const placement = bot.cwd ? { path: bot.cwd, projectRoot: null } : { path: home.path, projectRoot: home.root };
      const { systemPrompt } = await compose({ bot, local: host.isLocal, message: message.text });
      // The plugin's tools and connected apps go through this host's relay, so only bots here get them.
      const agentId = newUuid();
      const plugin = host.isLocal ? await mountServers({ botId: bot.id, agentId }) : {};
      const id = await startBotChat(host.api, {
        bot,
        library,
        ...(host.isLocal ? { agentId } : {}),
        plugin,
        placement,
        prompt: message.text,
        title,
        systemPrompt,
        ...(bot.isAdmin && team ? { metadata: { [TEAM_CONTEXT_METADATA]: team.id } } : {}),
        images: message.images,
        attachments: message.attachments,
        clientMessageId: message.messageId,
      });
      await queryClient.invalidateQueries({ queryKey: ["paseo-bot-chat", "chats", host.key, bot.id] });
      onStarted(id);
    } finally {
      release();
    }
  };

  // Keep the chat's team context current when the user switches team tabs.
  useEffect(() => {
    if (!host.api || !bot.isAdmin || !selection.chatId) return;
    const api = host.api;
    const chatId = selection.chatId;
    const version = ++teamSync.current.version;
    const teamId = team?.id ?? null;
    teamSync.current.chain = teamSync.current.chain.then(async () => {
      if (teamSync.current.version !== version) return;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await api.agents.ref(chatId).setMetadata({ [TEAM_CONTEXT_METADATA]: teamId });
          return;
        } catch {
          if (teamSync.current.version !== version) return;
          if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 400));
        }
      }
    }).catch(() => {});
  }, [bot.isAdmin, host.api, selection.chatId, team?.id]);

  // Keep the bot's workspace named after the bot.
  useEffect(() => {
    if (!host.api || bot.cwd || !bot.name.trim()) return;
    const api = host.api;
    const timer = setTimeout(() => {
      void ensureHome({ botId: bot.id })
        .then((home) => syncBotWorkspaceTitle(api, bot, { path: home.path, projectRoot: home.root }))
        .catch(() => {});
    }, 1000);
    return () => clearTimeout(timer);
    // Only the name matters here.
  }, [bot.name, host.api]);

  // Bot settings are the source of truth: move an already-open chat onto its current mode.
  useEffect(() => {
    const current = chat.agent?.currentModeId;
    const desired = bot.modeId;
    if (!host.isLocal || !selection.chatId || !desired || !modeAppliesToAgent(chat.agent, bot) || current === undefined || current === desired) return;
    const key = `${selection.chatId}:${desired}`;
    if (syncedMode.current === key) return;
    syncedMode.current = key;
    void setMode({ agentId: selection.chatId, modeId: desired })
      .then((result) => {
        if (result.ok) return;
        syncedMode.current = null;
        toast.error(t("{{name}} permission mode didn't refresh: {{error}}", { name: bot.name, error: result.error ?? t("Unknown error") }));
      })
      .catch((error: unknown) => {
        syncedMode.current = null;
        toast.error(t("{{name}} permission mode didn't refresh: {{error}}", { name: bot.name, error: errorText(error) }));
      });
  }, [bot.modeId, bot.name, chat.agent?.currentModeId, host.isLocal, selection.chatId, setMode, toast]);

  // "Set up with the bot" opens a new chat that sends its first message straight away.
  const autoStartedSelection = useRef<string | null>(null);
  useEffect(() => {
    if (selection.chatId !== null || !selection.prompt || autoStartedSelection.current === selectionIdentity || !host.api) return;
    autoStartedSelection.current = selectionIdentity;
    if (!claimAutomaticChat(selectionIdentity)) return;
    start({ text: selection.prompt, messageId: newMessageId(), images: [], attachments: [] }, selection.title).catch((error: unknown) => {
      retryAutomaticChat(selectionIdentity);
      toast.error(t("Couldn't start: {{error}}", { error: errorText(error) }));
    });
  }, [host.api, selection, selectionIdentity]);

  return (
    <ChatPane
      colors={colors}
      bot={bot}
      host={host}
      chat={chat}
      chatId={selection.chatId}
      panelOpen={panelOpen}
      layout={layout}
      bottomInset={bottomInset}
      typeVersion={typeVersion}
      teamBadge={bot.isAdmin ? (team ? t("Team: {{name}}", { name: team.name }) : t("No team")) : null}
      processExpanded={processExpanded}
      onBack={onBack}
      onBotMenu={onBotMenu}
      onTogglePanel={onTogglePanel}
      onStart={start}
      onOpenChat={onOpenChat}
      onOpenBotChat={onOpenBotChat}
    />
  );
}
