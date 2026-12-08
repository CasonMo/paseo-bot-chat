import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View, type LayoutRectangle } from "react-native";
import type { toWire } from "../shared/attachments";
import type { Bot } from "../shared/bot";
import { displayTitle } from "../shared/chat";
import type { MessageBookmark } from "../shared/bookmarks";
import { Avatar, avatarRadius } from "./Avatar";
import { Composer } from "./chat/Composer";
import { ChatStream } from "./chat/Stream";
import type { PendingUserMessage } from "./chat/stream/model";
import { BookmarksSheet, useMessageBookmarks } from "./chat/Bookmarks";
import { pendingBookmarkReveal, requestBookmarkReveal, takeBookmarkReveal } from "./chat/bookmark-reveal";
import { insertDraftText, useDraftStore } from "./chat/composer/drafts";
import { composerDraftKey } from "./chat/composer/logic";
import type { BotHost } from "./data";
import { errorText, nativeTokens } from "./native";
import { ui } from "./typography";
import { measureAnchor } from "./ui/Menu";
import { listenForFind } from "./web";
import type { ChatState } from "./useChat";
import { HeaderButton } from "./ui/HeaderButton";
import { t } from "./i18n";
import type { QuotedMessage } from "./chat/quote";

type Colors = PluginTheme["colors"];

export interface ChatPaneProps {
  colors: Colors;
  bot: Bot;
  host: BotHost;
  chat: ChatState;
  chatId: string | null;
  panelOpen: boolean;
  hostHeader?: boolean;
  layout: { compact: boolean; platform: "ios" | "android" | "web" };
  keyboardOpen: boolean;
  /** Bumps when Paseo's font sizes change, so list rows re-render. */
  typeVersion: number;
  /** The team the AdminBot chat is currently scoped to. */
  teamBadge?: string | null;
  /** Start each reply's execution process expanded instead of folded. */
  processExpanded?: boolean;
  onBack?(): void;
  /** Opens the bot menu anchored to the header's "···" button. */
  onBotMenu(anchor: LayoutRectangle | null): void;
  onTogglePanel(): void;
  /** Creates the chat with its first message. */
  onStart(message: OutgoingMessage): Promise<void>;
  /** Shows another chat of this bot (a routine run's own chat). */
  onOpenChat(chatId: string): void;
  onOpenBotChat?(botId: string, chatId: string): void;
}

export interface OutgoingMessage {
  text: string;
  messageId: string;
  images: { data: string; mimeType: string }[];
  attachments: ReturnType<typeof toWire>["attachments"];
}

export function ChatPane({ colors, bot, host, chat, chatId, panelOpen, layout, keyboardOpen, typeVersion, teamBadge = null, processExpanded = false, hostHeader = false, onBack, onBotMenu, onTogglePanel, onStart, onOpenChat, onOpenBotChat }: ChatPaneProps) {
  const running = chat.agent?.status === "running" || chat.agent?.status === "initializing";
  const empty = chat.entries.length === 0 && !chat.loading && !chat.error && (chat.agent?.pendingPermissions.length ?? 0) === 0;
  const title = chatId ? displayTitle(chat.agent?.title) : t("New chat");
  const canFind = chatId !== null && !empty;
  const toast = useToast();
  const saved = useMessageBookmarks(bot.id, host.key, chatId);
  const [bookmarksOpen, setBookmarksOpen] = useState(false);
  const [revealBookmark, setRevealBookmark] = useState(() => pendingBookmarkReveal(host.key, bot.id, chatId));
  useEffect(() => { takeBookmarkReveal(host.key, bot.id, chatId); }, [host.key, bot.id, chatId]);
  const [findOpen, setFindOpen] = useState(false);
  const [quoted, setQuoted] = useState<QuotedMessage | null>(null);
  const [pending, setPending] = useState<PendingUserMessage[]>([]);
  const onMessageState = (message: { messageId: string; text: string }, state: "pending" | "sent" | "failed") => {
    if (state === "failed") {
      setPending((current) => current.filter((entry) => entry.messageId !== message.messageId));
      return;
    }
    setPending((current) => current.some((entry) => entry.messageId === message.messageId) ? current : [...current, { ...message, timestamp: Date.now() }]);
    if (state === "sent") chat.retry();
  };
  const draftStore = useDraftStore();
  useEffect(() => setFindOpen(false), [chatId]);
  useEffect(() => setQuoted(null), [chatId]);
  useEffect(() => setPending([]), [chatId]);
  // ⌘F / Ctrl+F finds in the open chat on the desktop.
  useEffect(() => (canFind ? listenForFind(() => setFindOpen(true)) : undefined), [canFind]);
  const useDraft = async (text: string) => {
    try { await insertDraftText(draftStore, composerDraftKey(host.key, bot.id, chatId), text); }
    catch (error) { toast.error(errorText(error)); }
  };
  const openBookmark = (bookmark: MessageBookmark) => {
    setBookmarksOpen(false);
    setFindOpen(false);
    if (bookmark.chatId === chatId) setRevealBookmark(bookmark);
    else { requestBookmarkReveal(bookmark); onOpenChat(bookmark.chatId); }
  };

  return (
    <View style={{ flex: 1, backgroundColor: colors.surface0 }}>
      <Header
        colors={colors}
        bot={bot}
        hostHeader={hostHeader}
        title={title}
        subtitle={bot.name}
        teamBadge={teamBadge}
        hostBadge={host.isLocal ? null : host.label}
        compact={layout.compact}
        panelOpen={panelOpen}
        onBack={onBack}
        onMenu={onBotMenu}
        onTogglePanel={onTogglePanel}
        onFind={canFind ? () => setFindOpen((open) => !open) : undefined}
        onBookmarks={() => setBookmarksOpen(true)}
      />
      {chatId === null || (empty && !revealBookmark) ? (
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 14, padding: 24 }}>
          <View style={{ width: 84, height: 84, borderRadius: avatarRadius(bot.avatar.shape, 80), alignItems: "center", justifyContent: "center", backgroundColor: colors.surface1, borderWidth: 2, borderColor: colors.accent }}>
            <Avatar avatar={bot.avatar} size={80} />
          </View>
          <Text style={{ color: colors.foreground, fontSize: ui(22), fontWeight: "600", letterSpacing: -0.3 }}>{bot.name}</Text>
          {bot.description ? (
            <Text style={{ color: colors.foregroundMuted, fontSize: ui(14), textAlign: "center", maxWidth: 420 }}>{t(bot.description)}</Text>
          ) : null}
          <View style={{ paddingHorizontal: 10, paddingVertical: 4, borderRadius: 999, backgroundColor: colors.surface1, borderWidth: 1, borderColor: colors.border }}>
            <Text style={{ fontSize: ui(11), letterSpacing: 0.6, color: colors.foregroundMuted }}>{t("BOT CHAT · READY")}</Text>
          </View>
        </View>
      ) : (
        <ChatStream key={chatId} colors={colors} chat={chat} api={host.api} agentId={chatId} compact={layout.compact} platform={layout.platform} typeVersion={typeVersion} processExpanded={processExpanded} author={{ name: bot.name, avatar: bot.avatar }} pending={pending} onOpenChat={onOpenChat} onOpenBotChat={onOpenBotChat} voice={bot.voice} findOpen={findOpen} onCloseFind={() => setFindOpen(false)} onUseDraft={(text) => void useDraft(text)}
          onQuote={(row) => setQuoted({ text: row.text, role: row.kind })}
          bookmarkedRows={saved.savedRows}
          onBookmark={saved.ready ? (row, keep) => void saved.change({ botId: bot.id, hostId: host.key, chatId, rowKey: row.key, role: row.kind, chatTitle: title.slice(0, 200), messageAt: row.timestamp, createdAt: new Date().toISOString() }, keep) : undefined}
          revealBookmark={revealBookmark} onRevealComplete={() => setRevealBookmark(null)}
          {...(host.isLocal ? { botId: bot.id } : {})} />
      )}
      <Composer colors={colors} bot={bot} host={host} agentId={chatId} agent={chat.agent} running={running} layout={layout} keyboardOpen={keyboardOpen} quoted={quoted} onClearQuote={() => setQuoted(null)} onStart={onStart} onMessageState={onMessageState} />
      {bookmarksOpen ? <BookmarksSheet colors={colors} botName={bot.name} bookmarks={saved.bookmarks} onOpen={openBookmark} onRemove={(bookmark) => void saved.change(bookmark, false)} onClose={() => setBookmarksOpen(false)} /> : null}
    </View>
  );
}

// ---------------------------------------------------------------- header

interface HeaderProps {
  colors: Colors;
  bot: Bot;
  title: string;
  subtitle: string;
  /** A small badge next to the title, such as the AdminBot's current team. */
  teamBadge?: string | null;
  /** Host label when the bot runs on another host (Paseo shows it as a badge in the subtitle). */
  hostBadge: string | null;
  compact: boolean;
  panelOpen: boolean;
  hostHeader?: boolean;
  onBack?(): void;
  onMenu(anchor: LayoutRectangle | null): void;
  onTogglePanel(): void;
  /** Opens or closes find in chat; absent while there's nothing to find. */
  onFind?: () => void;
  onBookmarks(): void;
}

// Paseo's workspace header (components/headers/screen-header.tsx, workspace-screen.tsx):
// 36 high on desktop with the title (weight 300) and project name inline; 56 on phones
// with the title (weight 400) over a 12pt subtitle row. Icon buttons are 26 (desktop) or
// 32 (phones) with 16pt glyphs; the back arrow is Paseo's BackHeader (ArrowLeft 20, 44pt box).
function Header({ colors, bot, title, subtitle, teamBadge, hostBadge, compact, panelOpen, onBack, onMenu, onTogglePanel, onFind, onBookmarks, hostHeader }: HeaderProps) {
  const tokens = nativeTokens(colors);
  const menuButton = useRef<View>(null);
  const openMenu = () => void measureAnchor(menuButton).then(onMenu);
  const separator = <Text style={{ fontSize: ui(12), color: tokens.foregroundExtraMuted }}> · </Text>;
  return (
    <View style={{ height: compact ? (hostHeader ? 48 : 58) : 48, flexDirection: "row", alignItems: "center", gap: compact ? 6 : 10, paddingHorizontal: compact ? (hostHeader ? 12 : 6) : 12, borderBottomWidth: 1, borderBottomColor: colors.border, backgroundColor: colors.surface0 }}>
      {onBack && !hostHeader ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("Back to bots")}
          onPress={onBack}
          style={({ pressed }) => ({ padding: compact ? 12 : 8, borderRadius: 8, backgroundColor: pressed ? tokens.interactionHighlight : "transparent" })}
        >
          <Icon name="ArrowLeft" size={20} color={colors.foregroundMuted} />
        </Pressable>
      ) : null}
      <View style={{ width: 30, height: 30, borderRadius: avatarRadius(bot.avatar.shape, 28), alignItems: "center", justifyContent: "center", backgroundColor: colors.surface1, borderWidth: 1, borderColor: colors.border }}>
        <Avatar avatar={bot.avatar} size={28} />
      </View>
      <View style={{ minWidth: 0, flexShrink: 1, gap: 1 }}>
        <View style={{ minWidth: 0, flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Text numberOfLines={1} style={{ minWidth: 0, flexShrink: 1, fontSize: ui(15), fontWeight: "600", letterSpacing: -0.1, color: colors.foreground }}>
            {title}
          </Text>
          {teamBadge ? (
            <View style={{ minWidth: 0, maxWidth: compact ? 120 : 240, flexShrink: 1, paddingHorizontal: 7, paddingVertical: 1, borderRadius: 999, backgroundColor: colors.surface1, borderWidth: 1, borderColor: colors.border }}>
              <Text numberOfLines={1} style={{ fontSize: ui(10), letterSpacing: 0.2, color: colors.accent }}>{teamBadge}</Text>
            </View>
          ) : null}
        </View>
        {hostHeader ? null : (
          <Text numberOfLines={1} style={{ fontSize: ui(12), color: colors.foregroundMuted }}>
            {subtitle}
            {hostBadge ? separator : null}
            {hostBadge}
            {bot.model ? ` · ${bot.model.split("/").pop()}` : ""}
          </Text>
        )}
      </View>
      {compact ? null : (
        <View ref={menuButton} collapsable={false}>
          <HeaderButton colors={colors} compact={false} icon="Ellipsis" label={t("Bot actions")} onPress={openMenu} />
        </View>
      )}
      <View style={{ flex: 1 }} />
      {compact ? (
        <View ref={menuButton} collapsable={false}>
          <HeaderButton colors={colors} compact icon="Ellipsis" label={t("Bot actions")} onPress={openMenu} />
        </View>
      ) : null}
      {onFind ? <HeaderButton colors={colors} compact={compact} icon="Search" label={t("Find in chat")} onPress={onFind} /> : null}
      <HeaderButton colors={colors} compact={compact} icon="Bookmark" label={t("Saved messages")} onPress={onBookmarks} />
      {/* On desktop the open panel owns its close button, so the toggle hides (workspace-explorer-toggle.tsx). */}
      {compact || !panelOpen ? (
        <HeaderButton colors={colors} compact={compact} icon="PanelRight" label={t("Show bot settings")} expanded={panelOpen} onPress={onTogglePanel} />
      ) : null}
    </View>
  );
}
