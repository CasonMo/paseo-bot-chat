import { Icon } from "@getpaseo/plugin/client/ui";
import { useRef, useState } from "react";
import { Pressable, Text, View, type LayoutRectangle } from "react-native";
import type { Bot, GroupChat, GroupChatThread } from "../../shared/bot";
import { latestThread } from "../../shared/group-chat";
import { GroupChatAvatar } from "../GroupChatAvatar";
import { useHover, type NativeTokens } from "../native";
import { ui } from "../typography";
import { contextMenuProps, measureAnchor } from "../ui/Menu";
import { tooltip } from "../ui/Tooltip";
import { t } from "../i18n";
import { KebabButton, RunningDot, UnreadCount } from "./primitives";
import { StatusBadge } from "./status";
import { NewChatGhostRow } from "./rows";
import { noSelect, type BotSidebarProps, type Colors, type MenuSource } from "./types";

/** Rooms sit above the bots as their own section, each with its topics underneath. */
export function GroupChatSection({ colors, tokens, bots, groupChats, openGroupChatId, openThreadId, onOpenGroupChat, onNewGroupChat, onImportAgents, onNewGroupThread, onGroupChatMenu, onGroupThreadMenu, onToggleGroupChats, onToggleRoom, ui: listUi, unread, touch }: Pick<BotSidebarProps, "colors" | "bots" | "groupChats" | "openGroupChatId" | "openThreadId" | "onOpenGroupChat" | "onNewGroupChat" | "onImportAgents" | "onNewGroupThread" | "onGroupChatMenu" | "onGroupThreadMenu" | "onToggleGroupChats" | "onToggleRoom" | "ui" | "unread" | "touch"> & { tokens: NativeTokens }) {
  const header = useHover();
  const importer = useHover();
  const plus = useHover();
  const collapsed = listUi.groupChatsCollapsed;
  return (
    <View style={{ marginTop: 16 }} role="group" accessibilityLabel={t("Group chats")}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingRight: 4, paddingTop: 4, paddingBottom: 4 }}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("Group chats")}
          accessibilityState={{ expanded: !collapsed }}
          onPress={onToggleGroupChats}
          {...header.hoverProps}
          style={[{ minHeight: touch ? 44 : 28, flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 4, paddingLeft: 8, paddingVertical: 4 }, noSelect]}
        >
          <Icon name="MessagesSquare" size={12} color={colors.foregroundMuted} />
          <Text style={{ fontSize: ui(12), fontWeight: "600", color: colors.foregroundMuted }}>{t("Group chats")}</Text>
          <Text style={{ fontSize: ui(12), color: colors.foregroundMuted }}>{groupChats.length}</Text>
          <Icon name={collapsed ? "ChevronRight" : "ChevronDown"} size={12} color={colors.foregroundMuted} />
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("Import context")}
          {...tooltip(t("Import context"), "bottom")}
          onPress={onImportAgents}
          {...importer.hoverProps}
          style={touch ? { minHeight: 44, paddingHorizontal: 8, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 4, borderRadius: 6, backgroundColor: importer.hovered ? tokens.surfaceSidebarHover : "transparent" } : { width: 28, height: 28, alignItems: "center", justifyContent: "center", borderRadius: 6, backgroundColor: importer.hovered ? tokens.surfaceSidebarHover : "transparent" }}
        >
          <Icon name="Download" size={14} color={importer.hovered ? colors.foreground : colors.foregroundMuted} />
          {touch ? <Text style={{ fontSize: ui(12), color: colors.foregroundMuted }}>{t("Import")}</Text> : null}
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("New room")}
          {...tooltip(t("New room"), "bottom")}
          onPress={onNewGroupChat}
          {...plus.hoverProps}
          style={touch ? { minHeight: 44, paddingHorizontal: 8, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 4, borderRadius: 6, backgroundColor: plus.hovered ? tokens.surfaceSidebarHover : "transparent" } : { width: 28, height: 28, alignItems: "center", justifyContent: "center", borderRadius: 6, backgroundColor: plus.hovered ? tokens.surfaceSidebarHover : "transparent" }}
        >
          <Icon name="Plus" size={14} color={plus.hovered ? colors.foreground : colors.foregroundMuted} />
          {touch ? <Text style={{ fontSize: ui(12), color: colors.foregroundMuted }}>{t("New room")}</Text> : null}
        </Pressable>
      </View>
      {collapsed ? null : groupChats.length === 0 ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("New room")}
          onPress={onNewGroupChat}
          style={({ pressed }) => ({ minHeight: touch ? 44 : 36, marginBottom: 2, paddingVertical: 8, paddingHorizontal: 8, borderRadius: 8, flexDirection: "row", alignItems: "center", gap: 8, backgroundColor: pressed ? colors.surface2 : "transparent" })}
        >
          {({ pressed }) => (
            <>
              <View style={{ width: 16, height: 16, alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
                <Icon name="Plus" size={14} color={pressed ? colors.foreground : colors.foregroundMuted} />
              </View>
              <Text style={{ fontSize: ui(14), color: pressed ? colors.foreground : colors.foregroundMuted }}>{t("New room")}</Text>
            </>
          )}
        </Pressable>
      ) : (
        groupChats.map((chat) => {
          const expanded = listUi.expandedRooms.includes(chat.id);
          return (
            <View key={chat.id} style={{ marginBottom: 4 }}>
              <GroupChatRow
                colors={colors}
                tokens={tokens}
                chat={chat}
                bots={bots}
                running={!!unread.runningRooms[chat.id]}
                unreadCount={unread.rooms[chat.id] ?? 0}
                touch={touch}
                selected={openGroupChatId === chat.id}
                expanded={expanded}
                onPress={() => onOpenGroupChat(chat.id, latestThread(chat)?.id)}
                onToggleTopics={() => onToggleRoom(chat.id)}
                onMenu={(anchor, source) => onGroupChatMenu(chat, anchor, source)}
              />
              {expanded ? (
                <>
                  {chat.threads.map((thread) => (
                    <GroupThreadRow
                      key={thread.id}
                      colors={colors}
                      tokens={tokens}
                      title={thread.title}
                      running={!!unread.runningThreads[thread.id]}
                      unread={!!unread.threads[thread.id]}
                      touch={touch}
                      selected={openGroupChatId === chat.id && openThreadId === thread.id}
                      onPress={() => onOpenGroupChat(chat.id, thread.id)}
                      onMenu={(anchor, source) => onGroupThreadMenu(chat, thread, anchor, source)}
                    />
                  ))}
                  <NewChatGhostRow colors={colors} tokens={tokens} label={t("New topic")} indent={40} selected={false} touch={touch} onPress={() => onNewGroupThread(chat.id)} />
                </>
              ) : null}
            </View>
          );
        })
      )}
    </View>
  );
}

function GroupChatRow({ colors, tokens, chat, bots, running, unreadCount, touch, selected, expanded, onPress, onToggleTopics, onMenu }: { colors: Colors; tokens: NativeTokens; chat: GroupChat; bots: readonly Bot[]; running: boolean; unreadCount: number; touch: boolean; selected: boolean; expanded: boolean; onPress(): void; onToggleTopics(): void; onMenu(anchor: LayoutRectangle, source: MenuSource): void }) {
  const [hovered, setHovered] = useState(false);
  const kebabRef = useRef<View>(null);
  const members = chat.members.flatMap((member) => {
    const bot = bots.find((entry) => entry.id === member.botId);
    return bot ? [bot.name] : [];
  });
  return (
    <View
      testID={`group-chat-${chat.id}`}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      style={[
        {
          position: "relative",
          minHeight: 52,
          marginBottom: 4,
          paddingVertical: 8,
          paddingHorizontal: 8,
          borderRadius: 12,
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          backgroundColor: selected ? tokens.surfaceSidebarSelected : hovered ? tokens.surfaceSidebarHover : "transparent",
        },
        noSelect,
      ]}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={chat.name}
        accessibilityState={{ selected }}
        onPress={onPress}
        {...contextMenuProps((anchor) => onMenu(anchor, "context"))}
        style={({ pressed }) => ({ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, borderRadius: 12, backgroundColor: pressed ? colors.surface2 : "transparent" })}
      />
      <View pointerEvents="none" style={{ position: "relative", width: 30, height: 30, flexShrink: 0 }}>
        <GroupChatAvatar colors={colors} groupChat={chat} bots={bots} size={30} borderColor={selected ? colors.accent : colors.border} />
        {running ? <StatusBadge colors={colors} tokens={tokens} bucket="running" backdrop={selected ? tokens.surfaceSidebarSelected : hovered ? tokens.surfaceSidebarHover : tokens.surfaceSidebar} /> : null}
      </View>
      <View pointerEvents="none" style={{ flex: 1, minWidth: 0 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Text numberOfLines={1} style={{ minWidth: 0, flexShrink: 1, fontSize: ui(14), fontWeight: "500", lineHeight: 20, color: colors.foreground, opacity: hovered || selected ? 1 : 0.86 }}>
            {chat.name}
          </Text>
          <UnreadCount colors={colors} count={unreadCount} />
        </View>
        <Text numberOfLines={1} style={{ fontSize: ui(12), lineHeight: 16, color: colors.foregroundMuted }}>
          {t("{{count}} topics", { count: chat.threads.length })} · {members.join(t("list separator")) || t("No members")}
        </Text>
      </View>
      <View style={{ position: "relative", zIndex: 1, flexDirection: "row", alignItems: "center", gap: 2 }} pointerEvents="auto">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={expanded ? t("Hide topics") : t("Show topics")}
          accessibilityState={{ expanded }}
          onPress={onToggleTopics}
          hitSlop={12}
          style={({ pressed }) => ({ width: touch ? 36 : 24, height: touch ? 44 : 24, borderRadius: 6, alignItems: "center", justifyContent: "center", backgroundColor: pressed ? colors.surface2 : "transparent" })}
        >
          <Icon name={expanded ? "ChevronDown" : "ChevronRight"} size={14} color={colors.foregroundMuted} />
        </Pressable>
        <KebabButton colors={colors} buttonRef={kebabRef} label={t("Room actions")} box onPress={() => void measureAnchor(kebabRef).then((anchor) => anchor && onMenu(anchor, "kebab"))} />
      </View>
    </View>
  );
}

function GroupThreadRow({ colors, tokens, title, running, unread, touch, selected, onPress, onMenu }: { colors: Colors; tokens: NativeTokens; title: string; running: boolean; unread: boolean; touch: boolean; selected: boolean; onPress(): void; onMenu(anchor: LayoutRectangle, source: MenuSource): void }) {
  const [hovered, setHovered] = useState(false);
  const kebabRef = useRef<View>(null);
  return (
    <View
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      style={[
        {
          position: "relative",
          minHeight: 34,
          marginBottom: 2,
          paddingVertical: 6,
          paddingLeft: 40,
          paddingRight: 12,
          borderRadius: 10,
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          backgroundColor: selected ? tokens.surfaceSidebarSelected : hovered ? tokens.surfaceSidebarHover : "transparent",
          borderLeftWidth: 2,
          borderLeftColor: selected ? colors.accent : "transparent",
        },
        noSelect,
      ]}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${title || t("Untitled topic")}${unread ? `, ${t("Unread")}` : ""}`}
        accessibilityState={{ selected }}
        onPress={onPress}
        {...contextMenuProps((anchor) => onMenu(anchor, "context"))}
        style={({ pressed }) => ({ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, borderRadius: 10, backgroundColor: pressed ? colors.surface2 : "transparent" })}
      />
      <View pointerEvents="none">
        <Icon name="Hash" size={13} color={selected ? colors.accent : colors.foregroundMuted} />
      </View>
      <Text pointerEvents="none" numberOfLines={1} style={{ flex: 1, minWidth: 0, fontSize: ui(13), color: hovered || selected ? colors.foreground : colors.foregroundMuted }}>
        {title || t("Untitled topic")}
      </Text>
      {running ? <RunningDot tokens={tokens} /> : null}
      {!running && unread ? <View accessibilityLabel={t("Unread")} style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: tokens.statusDotSuccess }} /> : null}
      <View style={{ position: "relative", zIndex: 1 }} pointerEvents="auto">
        <KebabButton colors={colors} buttonRef={kebabRef} label={t("Topic actions")} onPress={() => void measureAnchor(kebabRef).then((anchor) => anchor && onMenu(anchor, "kebab"))} />
      </View>
    </View>
  );
}
