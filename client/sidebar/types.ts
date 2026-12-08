import type { PluginTheme } from "@getpaseo/plugin";
import type { LayoutRectangle } from "react-native";
import type { Bot, BotGroup, BotListUi, GroupChat, GroupChatThread } from "../../shared/bot";
import type { TeamTab } from "../../shared/groups";
import type { UnreadCounts } from "../../shared/unread";
import type { PaseoAgent } from "../paseo";
import type { LocalHost } from "../data";

export type Colors = PluginTheme["colors"];
export const noSelect = { userSelect: "none" } as object;

export interface Selection {
  botId: string;
  /** Null is a new, not yet started chat. */
  chatId: string | null;
  /** First message to send straight away when starting a new chat. */
  prompt?: string;
  /** Title for the chat that `prompt` starts; Paseo derives one from the prompt otherwise. */
  title?: string;
}

export type MenuSource = "kebab" | "context";

export interface ChatMenuContext {
  /** Every unpinned chat of the bot in list order, for Move up / Move down. */
  siblings: string[];
  pinned: boolean;
}

export interface BotSidebarProps {
  colors: Colors;
  bots: readonly Bot[];
  /** With teams, the open team tab: the list shows its bots. */
  openTab: TeamTab | null;
  /** Archived bots hidden by the display preferences. Keeps the header (and its menu) up when they're all that's left. */
  hiddenArchivedCount: number;
  selection: Selection | null;
  ui: BotListUi;
  localHost: LocalHost;
  unread: UnreadCounts;
  /** Touch devices have no hover: row actions stay visible. */
  touch: boolean;
  /** Phone layout: with no bots at all, show the Paseo Bots splash instead of the empty state. */
  splash?: boolean;
  /** The home indicator: Paseo's mobile sidebar pads its panel by the bottom safe area. */
  bottomInset: number;
  onToggle(botId: string): void;
  onTogglePinnedSection(): void;
  onShowArchived(): void;
  onSelect(selection: Selection): void;
  onNewBot(): void;
  onBotMenu(bot: Bot, anchor: LayoutRectangle, source: MenuSource): void;
  onChatMenu(bot: Bot, chat: PaseoAgent, anchor: LayoutRectangle, source: MenuSource, context: ChatMenuContext): void;
  onDisplayMenu(anchor: LayoutRectangle): void;
  onEditTeam(group: BotGroup): void;
  onTeamMap(): void;
  /** The team tabs: one per team, plus "Other bots" when some bots have no team. */
  tabs: readonly TeamTab[];
  onTab(tabId: string): void;
  onNewTeam(): void;
  onTeamFile(): void;
  onOpenSettings(): void;
  /** Every room shown under "Group chats". */
  groupChats: readonly GroupChat[];
  openGroupChatId: string | null;
  openThreadId: string | null;
  onOpenGroupChat(chatId: string, threadId?: string): void;
  onNewGroupChat(): void;
  onImportAgents(): void;
  onNewGroupThread(groupId: string): void;
  onGroupChatMenu(chat: GroupChat, anchor: LayoutRectangle, source: MenuSource): void;
  onGroupThreadMenu(chat: GroupChat, thread: GroupChatThread, anchor: LayoutRectangle, source: MenuSource): void;
  onToggleGroupChats(): void;
  onToggleBots(): void;
  onToggleRoom(chatId: string): void;
  onImportLegacy(): void;
  adminBot: Bot | null;
  /** Null starts a new chat; otherwise resumes the given chat. */
  onOpenAdminChat(chatId: string | null): void;
  /** Opens the admin's settings panel, keeping the given chat selected. */
  onOpenAdminSettings(chatId: string | null): void;
}
