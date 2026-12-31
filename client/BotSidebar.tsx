import { ScrollView } from "@getpaseo/plugin/client/ui";
import { useLayoutEffect, useRef, useState } from "react";
import { View, type ScrollView as NativeScrollView } from "react-native";
import { BotTeamBrand } from "./Brand";
import { nativeTokens } from "./native";
import { SearchField } from "./panel/controls";
import { trackSidebarPosition } from "./web";
import { AdminBar, EmptyState, Footer, SectionHeader } from "./sidebar/chrome";
import { GroupChatSection } from "./sidebar/group-chats";
import { BotGroup, PinnedSection } from "./sidebar/rows";
import { t } from "./i18n";
import type { BotSidebarProps, Selection } from "./sidebar/types";

export type { BotSidebarProps, ChatMenuContext, MenuSource, Selection } from "./sidebar/types";

// Paseo's sidebar, reproduced from components/left-sidebar.tsx, sidebar-workspace-list.tsx
// and components/sidebar/*: bot rows are project rows, chat rows are workspace rows.
export function BotSidebar(props: BotSidebarProps) {
  const { colors, bots, openTab, ui: listUi, hiddenArchivedCount, bottomInset, onNewBot, onShowArchived, onEditTeam } = props;
  const tokens = nativeTokens(colors);
  const [query, setQuery] = useState("");
  const listRef = useRef<NativeScrollView>(null);
  const capturePosition = useRef(() => {});
  // A Chat route gets a fresh list. Only lists with the same host, team and
  // filtering/order preferences share an anchor; Chat identity is deliberately absent.
  const positionKey = JSON.stringify([props.localHost.id, openTab?.id ?? null, query,
    listUi.chatSort, listUi.showArchived, listUi.expandedBots, listUi.expandedRooms, listUi.collapsed, listUi.pinnedCollapsed,
    listUi.pinnedChats, listUi.chatOrder]);
  useLayoutEffect(() => {
    const tracking = trackSidebarPosition(listRef.current, positionKey);
    capturePosition.current = tracking.capture;
    return () => { capturePosition.current = () => {}; tracking.dispose(); };
  }, [positionKey]);
  const rowProps = { ...props, onSelect: (next: Selection) => { capturePosition.current(); props.onSelect(next); } };
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const available = openTab?.bots ?? bots;
  const groupBots = props.adminBot ? [props.adminBot, ...bots] : bots;
  const shown = available.filter((bot) => {
    const text = `${bot.name} ${bot.title} ${bot.description}`.toLocaleLowerCase();
    return terms.every((term) => text.includes(term));
  });
  const shownRooms = terms.length === 0 ? props.groupChats : props.groupChats.filter((chat) => {
    const text = `${chat.name} ${chat.threads.map((thread) => thread.title).join(" ")}`.toLocaleLowerCase();
    return terms.every((term) => text.includes(term));
  });
  const pinnedIds = new Set(listUi.pinnedChats.map((pin) => pin.chatId));
  const listedBots = new Map(shown.map((bot) => [bot.id, bot]));
  const pins = listUi.pinnedChats.filter((pin) => listedBots.has(pin.botId));
  const leadId = openTab?.group?.leadId ?? null;
  const botsCollapsed = listUi.botsCollapsed && terms.length === 0;
  if (props.splash && bots.length === 0 && hiddenArchivedCount === 0 && pins.length === 0 && !openTab && props.groupChats.length === 0 && !props.adminBot) {
    return (
      <View style={{ flex: 1, paddingBottom: bottomInset, backgroundColor: tokens.surfaceSidebar }}>
        <View style={{ borderBottomWidth: 1, borderBottomColor: colors.border, paddingBottom: 8 }}>
          <BotTeamBrand colors={colors} />
        </View>
        <View style={{ flex: 1, justifyContent: "center", paddingBottom: 24 }}>
          <EmptyState
            colors={colors}
            title={t("No bots yet")}
            description={t("Create a bot, or copy the bots and teams from the paseo-bots installation.")}
            action={{ icon: "Plus", label: t("New bot"), onPress: onNewBot }}
            secondary={{ icon: "Download", label: t("Import from Bots"), onPress: props.onImportLegacy }}
          />
        </View>
        <Footer colors={colors} touch={props.touch} tabs={props.tabs} openTab={openTab} onTab={props.onTab} onEditTeam={onEditTeam} onNewTeam={props.onNewTeam} onTeamFile={props.onTeamFile} onOpenSettings={props.onOpenSettings} onTeamMap={props.onTeamMap} />
      </View>
    );
  }
  return (
    <View style={{ flex: 1, paddingBottom: bottomInset, backgroundColor: tokens.surfaceSidebar }}>
      <View style={{ borderBottomWidth: 1, borderBottomColor: colors.border, paddingBottom: 8 }}>
        <BotTeamBrand colors={colors} />
      </View>
      {available.length || query ? <View style={{ paddingHorizontal: 8, paddingTop: 8, paddingBottom: 6 }}><SearchField colors={colors} value={query} onChangeText={setQuery} placeholder={t("Find bots…")} /></View> : null}
      {props.adminBot ? <AdminBar colors={colors} bot={props.adminBot} localHost={props.localHost} running={!!props.unread.runningBots[props.adminBot.id]} unread={props.unread.bots[props.adminBot.id] ?? 0} unreadChats={props.unread.chats} touch={props.touch} selection={props.selection} onOpenChat={props.onOpenAdminChat} onOpenSettings={props.onOpenAdminSettings} onChatMenu={props.onChatMenu} /> : null}
      <ScrollView
        ref={listRef}
        testID="bots-chat-list"
        style={{ flex: 1 }}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        contentContainerStyle={{ paddingHorizontal: 8, paddingTop: 2, paddingBottom: 16 }}
      >
        {pins.length > 0 ? <PinnedSection {...rowProps} pins={pins} botById={listedBots} tokens={tokens} /> : null}
        {shownRooms.length > 0 ? <GroupChatSection {...props} groupChats={shownRooms} bots={groupBots} tokens={tokens} /> : null}
        {available.length > 0 || hiddenArchivedCount > 0 || !!openTab?.group ? <SectionHeader colors={colors} count={available.length} touch={props.touch} collapsed={botsCollapsed} onToggle={props.onToggleBots} onDisplayMenu={props.onDisplayMenu} onNewBot={onNewBot} /> : null}
        {botsCollapsed ? null : (
          <>
            {shown.map((bot) => (
              <BotGroup key={bot.id} {...rowProps} tokens={tokens} bot={bot} lead={bot.id === leadId} pinnedIds={pinnedIds} />
            ))}
            {terms.length > 0 && shown.length === 0 && shownRooms.length === 0 ? <EmptyState colors={colors} title={t("No matching bots or rooms")} description={t("Search bot names, roles, descriptions, rooms and topics.")} action={{ icon: "X", label: t("Clear search"), onPress: () => setQuery("") }} /> : openTab?.group && shown.length === 0 ? (
              <EmptyState colors={colors} title={t("No bots on this team")} description={t("Add bots to it in the team's settings.")} action={{ icon: "Pencil", label: t("Edit team"), onPress: () => onEditTeam(openTab.group!) }} />
            ) : bots.length === 0 ? (
              hiddenArchivedCount > 0 ? (
                <EmptyState
                  colors={colors}
                  title={t("All bots are archived")}
                  description={t("Show archived bots to see them here.")}
                  action={{ icon: "Archive", label: t("Show archived"), onPress: onShowArchived }}
                />
              ) : (
              <EmptyState
                colors={colors}
                title={t("No bots yet")}
                description={t("Create a bot, or copy the bots and teams from the paseo-bots installation.")}
                action={{ icon: "Plus", label: t("New bot"), onPress: onNewBot }}
                secondary={{ icon: "Download", label: t("Import from Bots"), onPress: props.onImportLegacy }}
              />
              )
            ) : null}
          </>
        )}
      </ScrollView>
      <Footer colors={colors} touch={props.touch} tabs={props.tabs} openTab={openTab} onTab={props.onTab} onEditTeam={onEditTeam} onNewTeam={props.onNewTeam} onTeamFile={props.onTeamFile} onOpenSettings={props.onOpenSettings} onTeamMap={props.onTeamMap} />
    </View>
  );
}
