import { Icon } from "@getpaseo/plugin/client/ui";
import { memo, useEffect, useRef, useState, type ReactNode } from "react";
import { Animated, Platform, Pressable, Text, View, type LayoutRectangle } from "react-native";
import type { PaseoAgent } from "../paseo";
import type { Bot, BotListUi } from "../../shared/bot";
import { displayTitle } from "../../shared/chat";
import { aggregateBuckets, BUCKET_LABELS, displayBucket, orderChats, SIDEBAR_GROUP_LIMIT, type ChatBucket } from "../../shared/sidebar";
import { Avatar } from "../Avatar";
import { useBotChats, useBotHost } from "../data";
import { nativeTokens, useHover, withAlpha, type NativeTokens } from "../native";
import { ui } from "../typography";
import { contextMenuProps, measureAnchor } from "../ui/Menu";
import { t } from "../i18n";
import { KebabButton, UnreadCount } from "./primitives";
import { ChatStatusSlot, StatusBadge } from "./status";
import { useReducedMotion } from "../reduced-motion";
import { noSelect, type BotSidebarProps, type Colors, type MenuSource } from "./types";

type PinnedProps = BotSidebarProps & { pins: BotListUi["pinnedChats"]; botById: ReadonlyMap<string, Bot>; tokens: NativeTokens };

export function PinnedSection(props: PinnedProps) {
  const { colors, pins, ui: listUi, touch, onTogglePinnedSection } = props;
  const collapsed = listUi.pinnedCollapsed;
  const [expanded, setExpanded] = useState(false);
  const visible = expanded ? pins : pins.slice(0, SIDEBAR_GROUP_LIMIT);
  const { hovered, hoverProps } = useHover();
  return (
    <View style={{ marginBottom: 4 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("Pinned")}
        accessibilityState={{ expanded: !collapsed }}
        onPress={onTogglePinnedSection}
        {...hoverProps}
        style={[{ minHeight: 36, flexDirection: "row", alignItems: "center", alignSelf: "flex-start", gap: 4, paddingHorizontal: 8, paddingVertical: 4 }, noSelect]}
      >
        <Text style={{ fontSize: ui(12), color: colors.foregroundMuted }}>{t("Pinned")}</Text>
        {hovered || touch ? <Icon name={collapsed ? "ChevronRight" : "ChevronDown"} size={12} color={colors.foregroundMuted} /> : null}
      </Pressable>
      {collapsed ? null : (
        <>
          {visible.map((pin) => (
            <PinnedChatRow key={pin.chatId} {...props} bot={props.botById.get(pin.botId)!} chatId={pin.chatId} />
          ))}
          {pins.length > SIDEBAR_GROUP_LIMIT ? <ShowMoreRow colors={colors} expanded={expanded} onPress={() => setExpanded(!expanded)} /> : null}
        </>
      )}
    </View>
  );
}

function PinnedChatRow({ colors, tokens, bot, chatId, selection, localHost, unread, touch, onSelect, onChatMenu }: PinnedProps & { bot: Bot; chatId: string }) {
  const host = useBotHost(bot.hostId, localHost);
  const chats = useBotChats(host, bot.id);
  const chat = chats.data?.find((entry) => entry.id === chatId);
  if (!chat) return null;
  return (
    <ChatRow
      colors={colors}
      tokens={tokens}
      chat={chat}
      bot={bot}
      hoisted
      unread={!!unread.chats[chat.id]}
      touch={touch}
      selected={selection?.botId === bot.id && selection.chatId === chat.id}
      onPress={() => onSelect({ botId: bot.id, chatId: chat.id })}
      onMenu={(anchor, source) => onChatMenu(bot, chat, anchor, source, { siblings: [], pinned: true })}
    />
  );
}

type GroupProps = BotSidebarProps & { bot: Bot; tokens: NativeTokens; pinnedIds: ReadonlySet<string>; /** The team's Chief of Staff. */ lead?: boolean };

export function BotGroup(props: GroupProps) {
  const { colors, tokens, bot, selection, ui: listUi, localHost, touch, pinnedIds, onSelect, onChatMenu } = props;
  const host = useBotHost(bot.hostId, localHost);
  const chats = useBotChats(host, bot.id);
  const [expanded, setExpanded] = useState(false);
  const isOpen = listUi.expandedBots.includes(bot.id);
  const botSelected = selection?.botId === bot.id;
  const draftSelected = botSelected && selection?.chatId === null;

  const unpinned = (chats.data ?? []).filter((chat) => !pinnedIds.has(chat.id));
  const ordered = orderChats(unpinned, listUi.chatSort, listUi.chatOrder[bot.id]);
  const latest = chats.data?.[0] ?? null;
  const siblings = ordered.map((chat) => chat.id);
  const visible = expanded ? ordered : ordered.slice(0, SIDEBAR_GROUP_LIMIT);
  const loading = !!host.api && chats.isLoading;
  const openLatest = () => {
    if (chats.data) return onSelect({ botId: bot.id, chatId: latest?.id ?? null });
    void chats.refetch().then((result) => { if (!result.isError) onSelect({ botId: bot.id, chatId: result.data?.[0]?.id ?? null }); });
  };
  // Collapsed rows carry their chats' most urgent status; open ones leave it to the rows.
  const aggregate = isOpen ? null : aggregateBuckets(unpinned.map((chat) => displayBucket(chat, !!props.unread.chats[chat.id])));

  let children: ReactNode = null;
  if (isOpen) {
    if (loading) children = <SkeletonRows colors={colors} />;
    else if (host.api && chats.isError) {
      children = (
        <Pressable accessibilityRole="button" accessibilityLabel={t("Retry")} onPress={() => void chats.refetch()} style={({ pressed }) => ({ minHeight: touch ? 44 : 36, flexDirection: "row", alignItems: "center", gap: 8, paddingLeft: 24, paddingRight: 12, borderRadius: 8, backgroundColor: pressed ? colors.surface2 : "transparent" })}>
          <Icon name="TriangleAlert" size={14} color={colors.statusDanger} />
          <Text numberOfLines={1} style={{ flex: 1, fontSize: ui(13), color: colors.foregroundMuted }}>{t("Couldn't load chats")}</Text>
          <Text style={{ fontSize: ui(12), fontWeight: "600", color: colors.accent }}>{t("Retry")}</Text>
        </Pressable>
      );
    }
    else if (ordered.length > 0 || draftSelected) {
      children = (
        <>
          {visible.map((chat) => (
            <ChatRow
              key={chat.id}
              colors={colors}
              tokens={tokens}
              chat={chat}
              bot={bot}
              unread={!!props.unread.chats[chat.id]}
              touch={touch}
              selected={botSelected && selection?.chatId === chat.id}
              onPress={() => onSelect({ botId: bot.id, chatId: chat.id })}
              onMenu={(anchor, source) => onChatMenu(bot, chat, anchor, source, { siblings, pinned: false })}
            />
          ))}
          {ordered.length > SIDEBAR_GROUP_LIMIT ? <ShowMoreRow colors={colors} expanded={expanded} onPress={() => setExpanded(!expanded)} /> : null}
          <NewChatGhostRow colors={colors} tokens={tokens} selected={draftSelected} touch={touch} onPress={() => onSelect({ botId: bot.id, chatId: null })} />
        </>
      );
    } else if (host.api) {
      children = <NewChatGhostRow colors={colors} tokens={tokens} selected={false} touch={touch} onPress={() => onSelect({ botId: bot.id, chatId: null })} />;
    }
  }

  return (
    <View testID={`bot-group-${bot.id}`} role="group" accessibilityLabel={bot.name} style={{ paddingBottom: children ? 12 : 0 }}>
      <BotRow {...props} selected={botSelected} isOpen={isOpen} aggregate={aggregate} unreadCount={props.unread.bots[bot.id] ?? 0} hostLabel={host.online ? null : host.label} onOpenLatest={openLatest} />
      {children}
    </View>
  );
}

function BotRow({ colors, tokens, bot, lead, touch, selected, isOpen, aggregate, unreadCount, hostLabel, onToggle, onBotMenu, onOpenLatest }: GroupProps & { selected: boolean; isOpen: boolean; aggregate: ChatBucket | null; unreadCount: number; hostLabel: string | null; onOpenLatest(): void }) {
  const [hovered, setHovered] = useState(false);
  const kebabRef = useRef<View>(null);
  const backdrop = selected ? tokens.surfaceSidebarSelected : hovered ? tokens.surfaceSidebarHover : tokens.surfaceSidebar;
  // The row's press target sits behind its content and the + / ⋮ buttons are its siblings,
  // not children: nested pressables let a button press leak into the row on react-native-web.
  return (
    <View
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      style={[
        {
          position: "relative",
          minHeight: 48,
          paddingVertical: 8,
          paddingHorizontal: 8,
          borderRadius: 12,
          marginBottom: 6,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          backgroundColor: selected ? tokens.surfaceSidebarSelected : hovered ? tokens.surfaceSidebarHover : "transparent",
        },
        noSelect,
      ]}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={bot.name}
        accessibilityState={{ selected }}
        onFocus={() => setHovered(true)}
        onBlur={() => setHovered(false)}
        onPress={onOpenLatest}
        {...contextMenuProps((anchor) => onBotMenu(bot, anchor, "context"))}
        style={({ pressed }) => ({ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, borderRadius: 12, backgroundColor: pressed ? colors.surface2 : "transparent" })}
      />
      <View pointerEvents="none" style={{ flexDirection: "row", alignItems: "center", gap: 8, flex: 1, minWidth: 0 }}>
        <View style={{ width: 20, height: 32, flexShrink: 0, alignItems: "center", justifyContent: "center" }}>
          <View style={{ position: "relative" }}>
            <Avatar avatar={bot.avatar} size={30} pictureFrame={{ imageSize: 28, backgroundColor: colors.surface1, borderColor: selected ? colors.accent : colors.border }} />
            {aggregate ? <StatusBadge colors={colors} tokens={tokens} bucket={aggregate} backdrop={backdrop} /> : null}
          </View>
        </View>
        <View style={{ flex: 1, minWidth: 0 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
            <Text numberOfLines={1} style={{ minWidth: 0, flexShrink: 1, fontSize: ui(14), fontWeight: "500", color: colors.foreground, opacity: bot.archived ? 0.6 : 1 }}>
              {bot.name}
            </Text>
            <UnreadCount colors={colors} count={unreadCount} />
            {lead ? <Icon name="Crown" size={12} color={colors.accent} /> : null}
          </View>
          <Text numberOfLines={1} style={{ fontSize: ui(12), color: withAlpha(colors.foreground, tokens.dark ? 0.78 : 0.62) }}>
            {hostLabel ? t("{{host}} offline", { host: hostLabel }) : t(bot.title || bot.model?.split("/").pop() || "Bot")}
          </Text>
        </View>
      </View>
      <View style={{ position: "relative", zIndex: 1, flexDirection: "row", alignItems: "center", gap: 2, flexShrink: 0, marginRight: -6 }} pointerEvents="auto">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={isOpen ? t("Hide chats") : t("Show chats")}
          accessibilityState={{ expanded: isOpen }}
          onPress={() => onToggle(bot.id)}
          hitSlop={8}
          style={({ pressed }) => ({ width: 24, height: 24, borderRadius: 6, alignItems: "center", justifyContent: "center", backgroundColor: pressed ? colors.surface1 : "transparent" })}
        >
          <Icon name={isOpen ? "ChevronDown" : "ChevronRight"} size={14} color={colors.foregroundMuted} />
        </Pressable>
        <KebabButton
          colors={colors}
          buttonRef={kebabRef}
          label={t("Bot actions")}
          box
          onPress={() => void measureAnchor(kebabRef).then((anchor) => anchor && onBotMenu(bot, anchor, "kebab"))}
        />
      </View>
    </View>
  );
}

interface ChatRowProps {
  colors: Colors;
  tokens: NativeTokens;
  chat: PaseoAgent;
  bot: Bot;
  selected: boolean;
  unread: boolean;
  touch: boolean;
  /** Pinned rows sit outside their bot, so they lead with its avatar and name it underneath. */
  hoisted?: boolean;
  onPress(): void;
  onMenu(anchor: LayoutRectangle, source: MenuSource): void;
}

/** Paseo's workspace row (sidebar-workspace-list.tsx workspaceRow + sidebar-workspace-row-content.tsx). */
export const ChatRow = memo(function ChatRow({ colors, tokens, chat, bot, selected, unread, touch, hoisted, onPress, onMenu }: ChatRowProps) {
  const [hovered, setHovered] = useState(false);
  const kebabRef = useRef<View>(null);
  const bucket = displayBucket(chat, unread);
  const title = displayTitle(chat.title);
  const background = selected ? tokens.surfaceSidebarSelected : hovered ? tokens.surfaceSidebarHover : "transparent";
  // As in BotRow: the press target sits behind the content and the ⋮ is its sibling, so a
  // kebab press can't also select the chat.
  return (
    <View
      testID={`bot-chat-${chat.id}`}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      style={[
        {
          position: "relative",
          minHeight: 34,
          marginBottom: 2,
          paddingVertical: 8,
          paddingLeft: 40,
          paddingRight: 12,
          borderRadius: 10,
          justifyContent: "center",
          backgroundColor: background,
          borderLeftWidth: 2,
          borderLeftColor: selected ? colors.accent : "transparent",
        },
        noSelect,
      ]}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${title}, ${t(BUCKET_LABELS[bucket])}${unread ? `, ${t("Unread")}` : ""}`}
        accessibilityState={{ selected }}
        onPress={onPress}
        {...contextMenuProps((anchor) => onMenu(anchor, "context"))}
        style={({ pressed }) => ({ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, borderRadius: 10, backgroundColor: pressed ? colors.surface2 : "transparent" })}
      />
      <View pointerEvents="none" style={{ flexDirection: "row", alignItems: "flex-start", gap: 8, width: "100%" }}>
        {hoisted ? (
          <View style={{ width: 16, height: 20, flexShrink: 0, alignItems: "center", justifyContent: "center" }}>
            <View style={{ position: "relative", width: 16, height: 16 }}>
              <Avatar avatar={bot.avatar} size={16} variant="chat" />
              {bucket !== "done" ? <StatusBadge colors={colors} tokens={tokens} bucket={bucket} backdrop={selected ? tokens.surfaceSidebarSelected : hovered ? tokens.surfaceSidebarHover : tokens.surfaceSidebar} /> : null}
            </View>
          </View>
        ) : (
          <ChatStatusSlot colors={colors} tokens={tokens} bucket={bucket} />
        )}
        <View style={{ flex: 1, minWidth: 0 }}>
          <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
            <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontSize: ui(13), fontWeight: selected ? "500" : "400", lineHeight: 20, color: colors.foreground, opacity: hovered || selected ? 1 : 0.78 }}>
              {title}
            </Text>
            {touch ? <View style={{ width: 18, height: 20 }} /> : null}
          </View>
          {hoisted ? (
            <Text numberOfLines={1} style={{ fontSize: ui(12), lineHeight: 16, color: colors.foregroundMuted }}>
              {bot.name}
            </Text>
          ) : null}
        </View>
      </View>
      <View style={{ position: "absolute", top: 8, right: 12, flexDirection: "row" }}>
          <View style={{ backgroundColor: background }}>
            <KebabButton colors={colors} buttonRef={kebabRef} label={t("Chat actions")} onPress={() => void measureAnchor(kebabRef).then((anchor) => anchor && onMenu(anchor, "kebab"))} />
          </View>
      </View>
    </View>
  );
});

/** Paseo's NewWorkspaceGhostRow: the one row indented 16 so it reads as belonging to its bot. */
export function NewChatGhostRow({ colors, tokens, label = t("New chat"), indent = 16, selected, touch = false, onPress }: { colors: Colors; tokens: NativeTokens; label?: string; indent?: number; selected: boolean; touch?: boolean; onPress(): void }) {
  const { hovered, hoverProps } = useHover();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected }}
      onPress={onPress}
      {...hoverProps}
      style={({ pressed }) => [
        {
          minHeight: touch ? 44 : 36,
          marginBottom: 2,
          paddingVertical: 8,
          paddingLeft: indent,
          paddingRight: 12,
          borderRadius: 8,
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          backgroundColor: pressed ? colors.surface2 : selected ? tokens.surfaceSidebarSelected : hovered ? tokens.surfaceSidebarHover : "transparent",
        },
        noSelect,
      ]}
    >
      {({ pressed }) => (
        <>
          <View style={{ width: 16, height: 16, alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
            <Icon name="Plus" size={14} color={hovered || pressed || selected ? colors.foreground : colors.foregroundMuted} />
          </View>
          <Text numberOfLines={1} style={{ minWidth: 0, flexShrink: 1, fontSize: ui(14), color: hovered || pressed || selected ? colors.foreground : colors.foregroundMuted }}>
            {label}
          </Text>
        </>
      )}
    </Pressable>
  );
}

/** Paseo's SidebarGroupToggleRow. */
function ShowMoreRow({ colors, expanded, onPress }: { colors: Colors; expanded: boolean; onPress(): void }) {
  const { hovered, hoverProps } = useHover();
  const tokens = nativeTokens(colors);
  const label = expanded ? t("Show less") : t("Show more");
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ expanded }}
      onPress={onPress}
      {...hoverProps}
      style={({ pressed }) => [
        {
          minHeight: 36,
          marginBottom: 2,
          paddingVertical: 8,
          paddingLeft: 8,
          paddingRight: 12,
          borderRadius: 8,
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          backgroundColor: pressed ? colors.surface2 : hovered ? tokens.surfaceSidebarHover : "transparent",
        },
        noSelect,
      ]}
    >
      {({ pressed }) => (
        <>
          <View style={{ width: 16, height: 16, alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
            <Icon name={expanded ? "ChevronUp" : "ChevronDown"} size={14} color={hovered || pressed ? colors.foreground : colors.foregroundMuted} />
          </View>
          <Text numberOfLines={1} style={{ minWidth: 0, flexShrink: 1, fontSize: ui(14), color: hovered || pressed ? colors.foreground : colors.foregroundMuted }}>
            {label}
          </Text>
        </>
      )}
    </Pressable>
  );
}

/** Paseo's SidebarAgentListSkeleton rows, pulsing 0.4–0.8 over a second each way. */
function SkeletonRows({ colors }: { colors: Colors }) {
  const reduced = useReducedMotion();
  const pulse = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    if (reduced) return;
    const native = Platform.OS !== "web";
    const animation = Animated.loop(
      Animated.sequence([
        Animated.timing(pulse, { toValue: 1, duration: 1000, useNativeDriver: native }),
        Animated.timing(pulse, { toValue: 0, duration: 1000, useNativeDriver: native }),
      ]),
    );
    animation.start();
    return () => animation.stop();
  }, [pulse, reduced]);
  const opacity = pulse.interpolate({ inputRange: [0, 1], outputRange: [0.4, 0.8] });
  return (
    <View accessibilityLabel={t("Loading chats")} style={{ gap: 4 }}>
      {[1, 0.7].map((rowOpacity) => (
        <View key={rowOpacity} style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 8, paddingHorizontal: 12, marginLeft: 4, opacity: rowOpacity }}>
          <Animated.View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: colors.surface2, opacity }} />
          <Animated.View style={{ flex: 1, height: 12, borderRadius: 2, backgroundColor: colors.surface2, opacity }} />
        </View>
      ))}
    </View>
  );
}
