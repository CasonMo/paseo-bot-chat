import type { PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";
import { BOT_TEAM_SIDEBAR_ICON } from "./brand-icon";
import { AppI18n, t } from "./i18n";
import { withAlpha } from "./native";
import { ui } from "./typography";
import { useUnreadCounts } from "./unread";

export { BOT_TEAM_SIDEBAR_ICON };

function UnreadBadge({ count, tone }: { count: number; tone: string }) {
  return (
    <View
      accessibilityLabel={t("{{count}} unread", { count })}
      style={{ minWidth: 18, height: 18, paddingHorizontal: 5, borderRadius: 9, alignItems: "center", justifyContent: "center", backgroundColor: withAlpha(tone, 0.16) }}
    >
      <Text style={{ fontSize: ui(10), fontWeight: "600", color: tone }}>{count > 99 ? "99+" : count}</Text>
    </View>
  );
}

/** Every Bot Chat view belongs to one native Paseo sidebar entry. */
export function PaseoBotTeamSidebar({ currentScreen, openScreen, host, theme }: PluginSidebarItemProps) {
  const unread = useUnreadCounts({ id: host.id, label: host.label });
  const tone = unread.action > 0 ? theme.colors.statusDanger : theme.colors.accent;
  return (
    <AppI18n>
      <SidebarRow
        icon={BOT_TEAM_SIDEBAR_ICON}
        label="Bot Chat"
        active={currentScreen?.screenId === "bots" || currentScreen?.screenId.startsWith("bot-")}
        onPress={() => openScreen({ screenId: "bots" })}
        trailing={unread.total > 0 ? <UnreadBadge count={unread.total} tone={tone} /> : null}
      />
    </AppI18n>
  );
}
