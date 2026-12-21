import { useEffect, useRef, useState } from "react";
import { BackHandler, Platform } from "react-native";
import type { PluginOpenScreenInput, PluginScreenProps } from "@getpaseo/plugin/client";
import type { Bot, BotGroup, BotListUi } from "../../shared/bot";
import { tabOf, type TeamTab } from "../../shared/groups";
import type { BotSettingsState } from "../useBotSettings";
import { chatScreen, chatSelectionKey, libraryScreen as libraryRoute, libraryTarget, roomScreen, startedChat, type BotScreen } from "../screen-navigation";
import { botSectionTitle, type SectionId } from "../panel/BotPanel";
import type { LibraryTarget } from "../navigation";
import type { Selection } from "../sidebar/types";
import { t } from "../i18n";

interface BotsNavigationInput {
  hostId: string;
  layout: { compact: boolean };
  screen: BotScreen;
  params: PluginScreenProps["params"];
  openScreen?: (input: PluginOpenScreenInput) => void;
  flush: () => Promise<void>;
  latest: { current: BotSettingsState };
  allBots: readonly Bot[];
  groups: readonly BotGroup[];
  listUi: BotListUi;
  openTab: TeamTab | null;
  updateUi: (mutate: (current: BotListUi) => BotListUi) => void;
}

/** The Bots screen's selection, panels, phone back stack and route sync. */
export function useBotsNavigation({ hostId, layout, screen, params, openScreen, flush, latest, allBots, groups, listUi, openTab, updateUi }: BotsNavigationInput) {
  const routed = layout.compact && !!openScreen;
  const initialSelection = (): Selection | null => params.botId ? { botId: params.botId, chatId: params.chatId || startedChat(hostId, params.draftId), ...(params.prompt ? { prompt: params.prompt, title: params.chatTitle } : {}) } : null;
  const initialPanel = () => ({ open: screen === "bot-settings" || screen === "bot-section" || (!layout.compact && params.panel === "open"), section: botSectionTitle(params.section) ? params.section as SectionId : null });
  const [selection, setSelection] = useState<Selection | null>(initialSelection);
  const selectionKey = chatSelectionKey(hostId, selection, params.draftId);
  const selectionRef = useRef(selectionKey);
  selectionRef.current = selectionKey;
  const [panel, setPanel] = useState<{ open: boolean; section: SectionId | null }>(initialPanel);
  const [panelVersion, setPanelVersion] = useState(0);
  /** The team map replaces the chat pane while open. */
  const [teamMap, setTeamMap] = useState(screen === "bot-teams");
  const [openGroupChatId, setOpenGroupChatId] = useState<string | null>(() => screen === "bot-room" ? params.roomId || null : null);
  const [openThreadId, setOpenThreadId] = useState<string | null>(() => screen === "bot-room" ? params.threadId || null : null);
  /** Skills & Tools replaces the bot list and chat while open; `target` is its page (null: the list, on compact). */
  const [libraryView, setLibraryView] = useState<{ target: LibraryTarget | null } | null>(() => screen === "bot-library" || screen === "bot-library-item" ? { target: libraryTarget(params) } : null);
  /** Bot Chat's own settings page. */
  const [preferencesOpen, setPreferencesOpen] = useState(false);
  const routeKey = JSON.stringify([screen, params, layout.compact]);
  const previousRoute = useRef(routeKey);
  useEffect(() => {
    if (previousRoute.current === routeKey) return;
    previousRoute.current = routeKey;
    setSelection(initialSelection());
    setPanel(initialPanel());
    setTeamMap(screen === "bot-teams");
    setOpenGroupChatId(screen === "bot-room" ? params.roomId || null : null);
    setOpenThreadId(screen === "bot-room" ? params.threadId || null : null);
    setPreferencesOpen(false);
    setLibraryView(screen === "bot-library" || screen === "bot-library-item" ? { target: libraryTarget(params) } : null);
  }, [routeKey]);

  /** Opens a chat, showing its bot in the list: expanded, and its team's tab open. */
  const select = (next: Selection, nextPanel = panel) => {
    const bot = allBots.find((entry) => entry.id === next.botId);
    const tab = bot?.isAdmin ? null : openTab && tabOf(next.botId, groups) !== openTab.id ? tabOf(next.botId, groups) : null;
    if (tab) updateUi((current) => ({ ...current, tab: tab ?? current.tab }));
    if (openScreen) {
      void flush();
      openScreen(chatScreen(next, bot?.name || t("Chat"), layout.compact ? undefined : nextPanel));
      return;
    }
    setSelection(next);
    setTeamMap(false);
    setOpenGroupChatId(null);
    setOpenThreadId(null);
  };

  const openRoom = (roomId: string, threadId: string | null, title: string) => {
    if (openScreen && (screen !== "bot-room" || openGroupChatId !== roomId || openThreadId !== threadId)) {
      void flush();
      setSelection(null);
      setTeamMap(false);
      setOpenGroupChatId(roomId);
      setOpenThreadId(threadId);
      openScreen(roomScreen(roomId, threadId, title));
      return;
    }
    setSelection(null);
    setTeamMap(false);
    setOpenGroupChatId(roomId);
    setOpenThreadId(threadId);
  };

  const openPanel = (bot: Bot, section: SectionId | null, chatId: string | null = null) => {
    if (routed) {
      void flush();
      openScreen!({ screenId: section ? "bot-section" : "bot-settings", params: { botId: bot.id, section: section ?? "", title: section ? botSectionTitle(section)! : `${bot.name} settings`, ...(chatId ? { chatId } : {}) } });
      return;
    }
    if (selection?.botId !== bot.id) select({ botId: bot.id, chatId }, { open: true, section });
    setPanel({ open: true, section });
  };

  /** Opens Skills & Tools. Unsaved bot edits are saved first so the library sees them. */
  const enterLibrary = (target: LibraryTarget | null) => {
    void flush();
    if (routed) {
      const values = latest.current.status === "ready" ? latest.current.values : null;
      const title = target?.kind === "mcp" ? values?.library?.mcpServers.find((entry) => entry.id === target.id)?.name : undefined;
      openScreen!(libraryRoute(target, title));
      return;
    }
    setLibraryView({ target });
  };

  // One step back through the Bots screen, as Paseo's own screens go back: a settings page to
  // the settings list, then the settings, Skills & Tools (page, then list), and on phones the
  // team map or a chat back to the bot list. Android's Back and the phone swipes use it; with
  // nothing left to step back from, Back leaves the plugin.
  const back = useRef({ panel, compact: layout.compact, selection, teamMap, groupChat: openGroupChatId, libraryView, preferencesOpen });
  back.current = { panel, compact: layout.compact, selection, teamMap, groupChat: openGroupChatId, libraryView, preferencesOpen };
  const goBack = (): boolean => {
    const state = back.current;
    if (state.preferencesOpen) {
      setPreferencesOpen(false);
      return true;
    }
    if (state.libraryView) {
      setLibraryView(state.compact && state.libraryView.target ? { target: null } : null);
      return true;
    }
    if (state.panel.open) {
      setPanel(state.panel.section ? { open: true, section: null } : { open: false, section: null });
      return true;
    }
    if (!state.compact) return false;
    if (state.groupChat) {
      setOpenGroupChatId(null);
      setOpenThreadId(null);
      return true;
    }
    if (state.teamMap) {
      setTeamMap(false);
      return true;
    }
    if (state.selection) {
      setSelection(null);
      return true;
    }
    return false;
  };
  const goBackRef = useRef(goBack);
  goBackRef.current = goBack;
  useEffect(() => {
    if (Platform.OS !== "android" || routed) return;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => goBackRef.current());
    return () => subscription.remove();
  }, [routed]);

  return {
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
  };
}
