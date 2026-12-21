import { useSettings, type PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { View } from "react-native";
import { botSettings } from "../shared/bot";
import { BOT_TEAM_SIDEBAR_ICON } from "./brand-icon";
import { AppI18n } from "./i18n";
import { cacheConversation, canResumeConversation, conversationScreen, getCachedConversation, useLastConversation } from "./last-conversation";
import { nativeTokens } from "./native";
import { ChatStatusSlot } from "./sidebar/status";
import { useUnreadCounts } from "./unread";

export { BOT_TEAM_SIDEBAR_ICON };

/** Every Bot Chat view belongs to one native Paseo sidebar entry. */
export function PaseoBotTeamSidebar({ currentScreen, openScreen, host, theme }: PluginSidebarItemProps) {
  const unread = useUnreadCounts({ id: host.id, label: host.label });
  const settings = useSettings(botSettings);
  const last = useLastConversation(host.id);
  const tokens = nativeTokens(theme.colors);
  const running = Object.keys(unread.runningBots).length > 0 || Object.keys(unread.runningRooms).length > 0;
  const needsInput = unread.action > 0;
  const completed = Math.max(0, unread.total - unread.action);
  const openBotChat = () => {
    if (currentScreen) {
      openScreen({ screenId: "bots" });
      return;
    }
    const cached = getCachedConversation();
    const saved = cached?.hostId === host.id ? cached : last;
    if (!saved) {
      openScreen({ screenId: "bots" });
      return;
    }
    if (settings.status !== "ready" || canResumeConversation(saved, settings.values, host.id)) {
      openScreen(conversationScreen(saved));
      return;
    }
    cacheConversation(null);
    openScreen({ screenId: "bots" });
  };
  return (
    <AppI18n>
      <SidebarRow
        icon={BOT_TEAM_SIDEBAR_ICON}
        label="Bot Chat"
        active={currentScreen?.screenId === "bots" || currentScreen?.screenId.startsWith("bot-")}
        onPress={openBotChat}
        trailing={running || needsInput || completed > 0 ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
            {running ? <ChatStatusSlot colors={theme.colors} tokens={tokens} bucket="running" /> : null}
            {needsInput ? <ChatStatusSlot colors={theme.colors} tokens={tokens} bucket="needs_input" /> : completed > 0 ? <ChatStatusSlot colors={theme.colors} tokens={tokens} bucket="attention" /> : null}
          </View>
        ) : null}
      />
    </AppI18n>
  );
}
