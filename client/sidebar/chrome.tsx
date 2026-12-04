import { Icon } from "@getpaseo/plugin/client/ui";
import { useRef, useState } from "react";
import { Pressable, Text, View, type LayoutRectangle } from "react-native";
import type { Bot, BotGroup } from "../../shared/bot";
import type { TeamTab } from "../../shared/groups";
import { Avatar, avatarRadius, TeamLogo } from "../Avatar";
import { useBotChats, useBotHost, type LocalHost } from "../data";
import { nativeTokens, useHover, withAlpha } from "../native";
import { useOpenLibrary } from "../navigation";
import { ui } from "../typography";
import { measureAnchor, useMenu, type MenuEntry } from "../ui/Menu";
import { tooltip } from "../ui/Tooltip";
import { t } from "../i18n";
import { RunningDot, UnreadCount } from "./primitives";
import { ChatRow, NewChatGhostRow } from "./rows";
import { noSelect, type BotSidebarProps, type Colors, type Selection } from "./types";

/** The installation's default admin, always at the top of the deck. */
export function AdminBar({ colors, bot, localHost, running, unread, unreadChats, touch, selection, onOpenChat, onOpenSettings, onChatMenu }: { colors: Colors; bot: Bot; localHost: LocalHost; running: boolean; unread: number; unreadChats: Readonly<Record<string, boolean>>; touch: boolean; selection: Selection | null; onOpenChat(chatId: string | null): void; onOpenSettings(chatId: string | null): void; onChatMenu: BotSidebarProps["onChatMenu"] }) {
  const [hovered, setHovered] = useState(false);
  const [chatsOpen, setChatsOpen] = useState(false);
  const host = useBotHost(bot.hostId, localHost);
  const chats = useBotChats(host, bot.id);
  const tokens = nativeTokens(colors);
  const recent = (chats.data ?? []).slice(0, 5);
  const siblings = (chats.data ?? []).map((chat) => chat.id);
  const withLatest = (open: (chatId: string | null) => void) => {
    if (chats.data) return open(chats.data[0]?.id ?? null);
    void chats.refetch().then((result) => open(result.data?.[0]?.id ?? null));
  };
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
      <View pointerEvents="none" style={{ flexDirection: "row", alignItems: "center", gap: 10, padding: 9, paddingRight: 84 }}>
        <View style={{ width: 32, height: 32, borderRadius: avatarRadius(bot.avatar.shape, 30), alignItems: "center", justifyContent: "center", backgroundColor: colors.surface0, borderWidth: 1, borderColor: colors.accent }}>
          <Avatar avatar={bot.avatar} size={30} />
        </View>
        <View style={{ flex: 1, minWidth: 0 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Text numberOfLines={1} style={{ minWidth: 0, flexShrink: 1, fontSize: ui(14), fontWeight: "600", color: colors.foreground }}>{bot.name}</Text>
            {running ? <RunningDot tokens={tokens} /> : null}
            <UnreadCount colors={colors} count={unread} />
          </View>
          <Text numberOfLines={1} style={{ fontSize: ui(9), letterSpacing: 1, color: colors.accent }}>{t("GLOBAL ADMIN")}</Text>
        </View>
        <Icon name="ShieldCheck" size={15} color={colors.accent} />
      </View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("New chat")}
        {...tooltip(t("New chat"), "bottom")}
        onPress={() => onOpenChat(null)}
        style={({ pressed }) => ({ position: "absolute", right: 56, top: 0, bottom: 0, width: 24, alignItems: "center", justifyContent: "center", borderRadius: 6, zIndex: 1, backgroundColor: pressed ? colors.surface2 : "transparent" })}
      >
        <Icon name="Plus" size={14} color={colors.foregroundMuted} />
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={chatsOpen ? t("Hide chats") : t("Show chats")}
        accessibilityState={{ expanded: chatsOpen }}
        onPress={() => setChatsOpen((open) => !open)}
        style={({ pressed }) => ({ position: "absolute", right: 32, top: 0, bottom: 0, width: 24, alignItems: "center", justifyContent: "center", borderRadius: 6, zIndex: 1, backgroundColor: pressed ? colors.surface2 : "transparent", opacity: chats.data?.length ? 1 : 0.4 })}
      >
        <Icon name={chatsOpen ? "ChevronDown" : "ChevronRight"} size={14} color={colors.foregroundMuted} />
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("{{name}} settings", { name: bot.name })}
        {...tooltip(t("Bot settings"), "bottom")}
        onPress={() => onOpenSettings(chats.data?.[0]?.id ?? null)}
        style={({ pressed }) => ({ position: "absolute", right: 8, top: 0, bottom: 0, width: 24, alignItems: "center", justifyContent: "center", borderRadius: 6, zIndex: 1, backgroundColor: pressed ? colors.surface2 : "transparent" })}
      >
        <Icon name="Settings2" size={14} color={colors.foregroundMuted} />
      </Pressable>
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
          <NewChatGhostRow colors={colors} tokens={tokens} indent={24} selected={selection?.botId === bot.id && selection.chatId === null} onPress={() => onOpenChat(null)} />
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
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingRight: 4, paddingTop: 4, paddingBottom: 4 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("Bots")}
        accessibilityState={{ expanded: !collapsed }}
        onPress={onToggle}
        {...label.hoverProps}
        style={[{ minHeight: 28, flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 4, paddingLeft: 8, paddingVertical: 4 }, noSelect]}
      >
        <Icon name="Bot" size={12} color={colors.foregroundMuted} />
        <Text style={{ fontSize: ui(11), letterSpacing: 0.9, color: colors.foregroundMuted }}>BOTS</Text>
        <Text style={{ fontSize: ui(10), color: colors.foregroundMuted, opacity: 0.6 }}>{count}</Text>
        {label.hovered || touch ? <Icon name={collapsed ? "ChevronRight" : "ChevronDown"} size={12} color={colors.foregroundMuted} /> : null}
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("New bot")}
        {...tooltip(t("New bot"), "bottom")}
        onPress={onNewBot}
        {...add.hoverProps}
        style={{ width: 28, height: 28, alignItems: "center", justifyContent: "center", borderRadius: 6, backgroundColor: add.hovered ? colors.surface1 : "transparent" }}
      >
        <Icon name="Plus" size={14} color={colors.foregroundMuted} />
      </Pressable>
      <Pressable
        ref={ref}
        accessibilityRole="button"
        accessibilityLabel={t("Bot list options")}
        {...tooltip(t("Bot list options"), "bottom")}
        onPress={() => void measureAnchor(ref).then((anchor) => anchor && onDisplayMenu(anchor))}
        {...options.hoverProps}
        style={{ width: 28, height: 28, alignItems: "center", justifyContent: "center", borderRadius: 6, backgroundColor: options.hovered ? colors.surface1 : "transparent" }}
      >
        <Icon name="Settings2" size={14} color={colors.foregroundMuted} />
      </Pressable>
    </View>
  );
}

export function Footer({ colors, tabs, openTab, onTab, onEditTeam, onNewTeam, onTeamFile, onOpenSettings, onTeamMap }: { colors: Colors; tabs: readonly TeamTab[]; openTab: TeamTab | null; onTab(tabId: string): void; onEditTeam(group: BotGroup): void; onNewTeam(): void; onTeamFile(): void; onOpenSettings(): void; onTeamMap(): void }) {
  const openLibrary = useOpenLibrary();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 8, paddingVertical: 10, borderTopWidth: 1, borderTopColor: colors.border }}>
      <TeamMenuButton colors={colors} tabs={tabs} openTab={openTab} onTab={onTab} onEditTeam={onEditTeam} onNewTeam={onNewTeam} onTeamFile={onTeamFile} onTeamMap={onTeamMap} />
      <FooterIconButton colors={colors} icon="Blocks" label={t("Skills & Tools")} onPress={() => openLibrary()} />
      <FooterIconButton colors={colors} icon="Settings2" label={t("Settings")} onPress={onOpenSettings} />
    </View>
  );
}

/** The bottom-left team switcher: the open team, its tabs as a menu, and New team. */
function TeamMenuButton({ colors, tabs, openTab, onTab, onEditTeam, onNewTeam, onTeamFile, onTeamMap }: { colors: Colors; tabs: readonly TeamTab[]; openTab: TeamTab | null; onTab(tabId: string): void; onEditTeam(group: BotGroup): void; onNewTeam(): void; onTeamFile(): void; onTeamMap(): void }) {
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
      style={[{ flex: 1, minWidth: 0, height: 32, flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 8, borderRadius: 8, backgroundColor: hovered ? colors.surface1 : "transparent" }, noSelect]}
    >
      {openTab?.group ? <TeamLogo group={openTab.group} size={16} dark={tokens.dark} /> : <Icon name="Bot" size={14} color={hovered ? colors.foreground : colors.foregroundMuted} />}
      <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontSize: ui(13), color: hovered ? colors.foreground : colors.foregroundMuted }}>{label}</Text>
      <Icon name="ChevronDown" size={12} color={colors.foregroundMuted} />
    </Pressable>
  );
}

/** The sidebar footer's trailing icon buttons (Paseo's host, import and settings buttons): 32 box, 16pt icon. */
function FooterIconButton({ colors, icon, label, onPress }: { colors: Colors; icon: string; label: string; onPress(): void }) {
  const { hovered, hoverProps } = useHover();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      {...tooltip(label)}
      onPress={onPress}
      {...hoverProps}
      style={({ pressed }) => [
        { width: 32, height: 32, borderRadius: 8, alignItems: "center", justifyContent: "center", backgroundColor: pressed ? colors.surface2 : hovered ? colors.surface1 : "transparent" },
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
