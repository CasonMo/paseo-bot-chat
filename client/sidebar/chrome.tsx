import { Icon } from "@getpaseo/plugin/client/ui";
import { useRef, useState } from "react";
import { Pressable, Text, View, type LayoutRectangle } from "react-native";
import type { Bot, BotGroup } from "../../shared/bot";
import type { TeamTab } from "../../shared/groups";
import { Avatar, TeamLogo } from "../Avatar";
import { useBotChats, useBotHost, type LocalHost } from "../data";
import { nativeTokens, useHover, withAlpha } from "../native";
import { useOpenLibrary } from "../navigation";
import { ui } from "../typography";
import { measureAnchor, useMenu, type MenuEntry } from "../ui/Menu";
import { tooltip } from "../ui/Tooltip";
import { t } from "../i18n";
import { KebabButton, UnreadCount } from "./primitives";
import { ChatRow, NewChatGhostRow } from "./rows";
import { StatusBadge } from "./status";
import { noSelect, type BotSidebarProps, type Colors, type Selection } from "./types";

/** The installation's default admin, always at the top of the deck. */
export function AdminBar({ colors, bot, localHost, running, unread, unreadChats, touch, selection, onOpenChat, onOpenSettings, onChatMenu }: { colors: Colors; bot: Bot; localHost: LocalHost; running: boolean; unread: number; unreadChats: Readonly<Record<string, boolean>>; touch: boolean; selection: Selection | null; onOpenChat(chatId: string | null): void; onOpenSettings(chatId: string | null): void; onChatMenu: BotSidebarProps["onChatMenu"] }) {
  const [hovered, setHovered] = useState(false);
  const [chatsOpen, setChatsOpen] = useState(false);
  const kebabRef = useRef<View>(null);
  const menu = useMenu();
  const host = useBotHost(bot.hostId, localHost);
  const chats = useBotChats(host, bot.id);
  const tokens = nativeTokens(colors);
  const recent = (chats.data ?? []).slice(0, 5);
  const siblings = (chats.data ?? []).map((chat) => chat.id);
  const withLatest = (open: (chatId: string | null) => void) => {
    if (chats.data) return open(chats.data[0]?.id ?? null);
    void chats.refetch().then((result) => open(result.data?.[0]?.id ?? null));
  };
  const openAdminMenu = () =>
    void measureAnchor(kebabRef).then((anchor) =>
      anchor &&
      menu.open({
        anchor,
        align: "end",
        width: 200,
        title: t("Bot actions"),
        entries: [
          { label: t("New chat"), icon: "Plus", onSelect: () => onOpenChat(null) },
          { label: t("Bot settings"), icon: "Settings2", onSelect: () => onOpenSettings(chats.data?.[0]?.id ?? null) },
        ],
      }),
    );
  return (
    <View style={{ marginHorizontal: 8, marginTop: 8 }}>
    <View
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      style={{
        position: "relative",
        borderRadius: 14,
        borderWidth: 1,
        borderColor: hovered ? colors.accent : withAlpha(colors.accent, 0.4),
        backgroundColor: withAlpha(colors.accent, 0.08),
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${bot.name}, global admin`}
        onPress={() => withLatest(onOpenChat)}
        style={({ pressed }) => ({ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, borderRadius: 14, backgroundColor: pressed ? colors.surface2 : "transparent" })}
      />
      <View pointerEvents="none" style={{ flexDirection: "row", alignItems: "center", gap: 10, padding: 9, paddingRight: 64 }}>
        <View style={{ position: "relative" }}>
          <Avatar avatar={bot.avatar} size={32} pictureFrame={{ imageSize: 30, backgroundColor: colors.surface0, borderColor: colors.accent }} />
          {running ? <StatusBadge colors={colors} tokens={tokens} bucket="running" backdrop={withAlpha(colors.accent, 0.08)} /> : null}
        </View>
        <View style={{ flex: 1, minWidth: 0 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Text numberOfLines={1} style={{ minWidth: 0, flexShrink: 1, fontSize: ui(14), fontWeight: "600", color: colors.foreground }}>{bot.name}</Text>
            <UnreadCount colors={colors} count={unread} />
          </View>
          <Text numberOfLines={1} style={{ fontSize: ui(11), letterSpacing: 0.3, color: colors.accent }}>{t("GLOBAL ADMIN")}</Text>
        </View>
      </View>
      <View style={{ position: "absolute", right: 8, top: 0, bottom: 0, flexDirection: "row", alignItems: "center", gap: 2, zIndex: 1 }} pointerEvents="auto">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={chatsOpen ? t("Hide chats") : t("Show chats")}
          accessibilityState={{ expanded: chatsOpen }}
          onPress={() => setChatsOpen((open) => !open)}
          hitSlop={12}
          style={({ pressed }) => ({ width: touch ? 36 : 24, height: touch ? 44 : 24, alignItems: "center", justifyContent: "center", borderRadius: 6, backgroundColor: pressed ? colors.surface2 : "transparent", opacity: chats.data?.length ? 1 : 0.4 })}
        >
          <Icon name={chatsOpen ? "ChevronDown" : "ChevronRight"} size={14} color={colors.foregroundMuted} />
        </Pressable>
        <KebabButton colors={colors} buttonRef={kebabRef} label={t("Bot actions")} box onPress={() => void openAdminMenu()} />
      </View>
    </View>
      {chatsOpen ? (
        <View style={{ paddingTop: 2 }}>
          {recent.map((chat) => (
            <ChatRow
              key={chat.id}
              colors={colors}
              tokens={tokens}
              chat={chat}
              bot={bot}
              selected={selection?.botId === bot.id && selection.chatId === chat.id}
              unread={!!unreadChats[chat.id]}
              touch={touch}
              onPress={() => onOpenChat(chat.id)}
              onMenu={(anchor, source) => onChatMenu(bot, chat, anchor, source, { siblings, pinned: false })}
            />
          ))}
          <NewChatGhostRow colors={colors} tokens={tokens} indent={24} selected={selection?.botId === bot.id && selection.chatId === null} touch={touch} onPress={() => onOpenChat(null)} />
        </View>
      ) : null}
    </View>
  );
}

export function SectionHeader({ colors, count, touch, collapsed, onToggle, onDisplayMenu, onNewBot }: { colors: Colors; count: number; touch: boolean; collapsed: boolean; onToggle(): void; onDisplayMenu(anchor: LayoutRectangle): void; onNewBot(): void }) {
  const ref = useRef<View>(null);
  const label = useHover();
  const add = useHover();
  const options = useHover();
  const tokens = nativeTokens(colors);
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingRight: 4, paddingTop: 4, paddingBottom: 4 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("Bots")}
        accessibilityState={{ expanded: !collapsed }}
        onPress={onToggle}
        {...label.hoverProps}
        style={[{ minHeight: touch ? 44 : 28, flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 4, paddingLeft: 8, paddingVertical: 4 }, noSelect]}
      >
        <Icon name="Bot" size={12} color={colors.foregroundMuted} />
        <Text style={{ fontSize: ui(12), fontWeight: "600", color: colors.foregroundMuted }}>{t("Bots")}</Text>
        <Text style={{ fontSize: ui(12), color: colors.foregroundMuted }}>{count}</Text>
        {label.hovered || touch ? <Icon name={collapsed ? "ChevronRight" : "ChevronDown"} size={12} color={colors.foregroundMuted} /> : null}
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("New bot")}
        {...tooltip(t("New bot"), "bottom")}
        onPress={onNewBot}
        {...add.hoverProps}
        style={touch ? { minHeight: 44, paddingHorizontal: 8, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 4, borderRadius: 6, backgroundColor: add.hovered ? tokens.surfaceSidebarHover : "transparent" } : { width: 28, height: 28, alignItems: "center", justifyContent: "center", borderRadius: 6, backgroundColor: add.hovered ? tokens.surfaceSidebarHover : "transparent" }}
      >
        <Icon name="Plus" size={14} color={colors.foregroundMuted} />
        {touch ? <Text style={{ fontSize: ui(12), color: colors.foregroundMuted }}>{t("New bot")}</Text> : null}
      </Pressable>
      <Pressable
        ref={ref}
        accessibilityRole="button"
        accessibilityLabel={t("Bot list options")}
        {...tooltip(t("Bot list options"), "bottom")}
        onPress={() => void measureAnchor(ref).then((anchor) => anchor && onDisplayMenu(anchor))}
        {...options.hoverProps}
        style={touch ? { minHeight: 44, paddingHorizontal: 8, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 4, borderRadius: 6, backgroundColor: options.hovered ? tokens.surfaceSidebarHover : "transparent" } : { width: 28, height: 28, alignItems: "center", justifyContent: "center", borderRadius: 6, backgroundColor: options.hovered ? tokens.surfaceSidebarHover : "transparent" }}
      >
        <Icon name="SlidersHorizontal" size={14} color={colors.foregroundMuted} />
        {touch ? <Text style={{ fontSize: ui(12), color: colors.foregroundMuted }}>{t("Options")}</Text> : null}
      </Pressable>
    </View>
  );
}

export function Footer({ colors, touch = false, tabs, openTab, onTab, onEditTeam, onNewTeam, onTeamFile, onOpenSettings, onTeamMap }: { colors: Colors; touch?: boolean; tabs: readonly TeamTab[]; openTab: TeamTab | null; onTab(tabId: string): void; onEditTeam(group: BotGroup): void; onNewTeam(): void; onTeamFile(): void; onOpenSettings(): void; onTeamMap(): void }) {
  const openLibrary = useOpenLibrary();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 8, paddingVertical: 10, borderTopWidth: 1, borderTopColor: colors.border }}>
      <TeamMenuButton colors={colors} touch={touch} tabs={tabs} openTab={openTab} onTab={onTab} onEditTeam={onEditTeam} onNewTeam={onNewTeam} onTeamFile={onTeamFile} onTeamMap={onTeamMap} />
      <FooterIconButton colors={colors} touch={touch} icon="Blocks" label={t("Skills & Tools")} onPress={() => openLibrary()} />
      <FooterIconButton colors={colors} touch={touch} icon="Settings2" label={t("Settings")} onPress={onOpenSettings} />
    </View>
  );
}

/** The bottom-left team switcher: the open team, its tabs as a menu, and New team. */
function TeamMenuButton({ colors, touch = false, tabs, openTab, onTab, onEditTeam, onNewTeam, onTeamFile, onTeamMap }: { colors: Colors; touch?: boolean; tabs: readonly TeamTab[]; openTab: TeamTab | null; onTab(tabId: string): void; onEditTeam(group: BotGroup): void; onNewTeam(): void; onTeamFile(): void; onTeamMap(): void }) {
  const menu = useMenu();
  const ref = useRef<View>(null);
  const { hovered, hoverProps } = useHover();
  const tokens = nativeTokens(colors);
  const label = openTab?.group ? openTab.group.name || t("Untitled team") : openTab ? t("Other bots") : t("Teams");
  const open = () =>
    void measureAnchor(ref).then((anchor) => {
      if (!anchor) return;
      const entries: MenuEntry[] = [
        ...tabs.map((tab) => ({
          label: tab.group ? tab.group.name || t("Untitled team") : t("Other bots"),
          leading: tab.group ? <TeamLogo group={tab.group} size={16} dark={tokens.dark} /> : <Icon name="Bot" size={14} color={colors.foregroundMuted} />,
          selected: tab.id === openTab?.id,
          onSelect: () => onTab(tab.id),
        })),
        ...(openTab?.group ? [{ kind: "separator" as const }, { label: t("Edit team"), icon: "PencilLine", onSelect: () => onEditTeam(openTab.group!) }] : []),
        { kind: "separator" as const },
        { label: t("Team map"), icon: "Network", onSelect: onTeamMap },
        { label: t("Team file"), icon: "ArrowLeftRight", onSelect: onTeamFile },
        { label: t("New team"), icon: "Plus", onSelect: onNewTeam },
      ];
      menu.open({ anchor, align: "start", width: 220, title: t("Teams"), entries });
    });
  return (
    <Pressable
      ref={ref}
      accessibilityRole="button"
      accessibilityLabel={t("Teams, {{name}} open", { name: label })}
      onPress={open}
      {...hoverProps}
      style={[{ flex: 1, minWidth: 0, height: touch ? 44 : 32, flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 8, borderRadius: 8, backgroundColor: hovered ? tokens.surfaceSidebarHover : "transparent" }, noSelect]}
    >
      {openTab?.group ? <TeamLogo group={openTab.group} size={16} dark={tokens.dark} /> : <Icon name="Bot" size={14} color={hovered ? colors.foreground : colors.foregroundMuted} />}
      <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontSize: ui(13), color: hovered ? colors.foreground : colors.foregroundMuted }}>{label}</Text>
      <Icon name="ChevronDown" size={12} color={colors.foregroundMuted} />
    </Pressable>
  );
}

/** The sidebar footer's trailing icon buttons (Paseo's host, import and settings buttons): 32 box, 16pt icon. */
function FooterIconButton({ colors, touch = false, icon, label, onPress }: { colors: Colors; touch?: boolean; icon: string; label: string; onPress(): void }) {
  const { hovered, hoverProps } = useHover();
  const size = touch ? 44 : 32;
  const tokens = nativeTokens(colors);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      {...tooltip(label)}
      onPress={onPress}
      {...hoverProps}
      style={({ pressed }) => [
        { width: size, height: size, borderRadius: 8, alignItems: "center", justifyContent: "center", backgroundColor: pressed ? colors.surface2 : hovered ? tokens.surfaceSidebarHover : "transparent" },
        noSelect,
      ]}
    >
      <Icon name={icon} size={16} color={hovered ? colors.foreground : colors.foregroundMuted} />
    </Pressable>
  );
}

/** Paseo's SidebarProjectEmptyState (sidebar/empty-states.tsx). */
export function EmptyState({ colors, title, description, action, secondary }: { colors: Colors; title: string; description: string; action: { icon: string; label: string; onPress(): void }; secondary?: { icon: string; label: string; onPress(): void } }) {
  return (
    <View style={{ marginHorizontal: 8, marginTop: 16, paddingTop: 24, paddingBottom: 16, paddingHorizontal: 16, borderRadius: 8, backgroundColor: colors.surface0, alignItems: "center", gap: 12 }}>
      <Text style={{ color: colors.foreground, fontSize: ui(12), fontWeight: "500", textAlign: "center" }}>{title}</Text>
      <Text style={{ color: colors.foregroundMuted, fontSize: ui(12), textAlign: "center" }}>{description}</Text>
      <GhostButton colors={colors} icon={action.icon} label={action.label} onPress={action.onPress} />
      {secondary ? <GhostButton colors={colors} icon={secondary.icon} label={secondary.label} onPress={secondary.onPress} /> : null}
    </View>
  );
}

/** Paseo's Button variant="ghost" size="sm". */
function GhostButton({ colors, icon, label, onPress }: { colors: Colors; icon: string; label: string; onPress(): void }) {
  const { hovered, hoverProps } = useHover();
  const tint = hovered ? colors.foreground : colors.foregroundMuted;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      {...hoverProps}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: 8,
        minHeight: 32,
        paddingHorizontal: 12,
        borderRadius: 12,
        borderWidth: 1,
        borderColor: "transparent",
        opacity: pressed ? 0.85 : 1,
      })}
    >
      <Icon name={icon} size={14} color={tint} />
      <Text style={{ fontSize: ui(14), color: tint }}>{label}</Text>
    </Pressable>
  );
}
