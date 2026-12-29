import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { ScrollView, SettingsAction, SettingsCard, SettingsRow, SettingsSection, SettingsSelect, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { Platform, Pressable, View } from "react-native";
import { useState } from "react";
import type { BotListUi } from "../shared/bot";
import { ChannelsScreen } from "./ChannelsScreen";
import { JevRoutingSection, RecommendationsSection } from "./panel/ChannelsSection";
import { t } from "./i18n";
import { BackBar, PAGE_STYLE, PageTitle } from "./library/parts";
import { UserAvatar, UserAvatarProvider } from "./UserAvatar";
import { withAlpha } from "./native";

const PORTRAITS = ["1", "2", "3"] as const;
const PORTRAIT_LABELS = ["Portrait 1", "Portrait 2", "Portrait 3"] as const;

/** Bot Chat's own settings: chat display and sidebar preferences, not one bot's settings. */
export function SettingsView({
  colors,
  ui,
  bottomInset,
  onChange,
  onBack,
}: {
  colors: PluginSurfaceProps["theme"]["colors"];
  ui: BotListUi;
  bottomInset: number;
  onChange(patch: Partial<BotListUi>): void;
  onBack(): void;
}) {
  const [connectionsOpen, setConnectionsOpen] = useState(false);
  const [focusedPortrait, setFocusedPortrait] = useState<BotListUi["userAvatar"] | null>(null);
  if (connectionsOpen) {
    return <ChannelsScreen colors={colors} bottomInset={bottomInset} onBack={() => setConnectionsOpen(false)} />;
  }
  return (
    <View style={{ flex: 1, backgroundColor: colors.surface0 }}>
      <BackBar colors={colors} title={t("Settings")} backLabel={t("Back to Bot Chat")} onBack={onBack} />
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ ...PAGE_STYLE, paddingBottom: PAGE_STYLE.paddingBottom + bottomInset }}>
        <PageTitle colors={colors} title={t("Bot Chat settings")} />
        <SettingsSection title={t("Chat")} info={t("How each bot reply shows its work.")}>
          <SettingsCard>
            <SettingsRow label={t("Your avatar")} hint={t("Choose the portrait shown beside your messages.")}>
              <View style={{ flexDirection: "row", gap: 8 }}>
                {PORTRAITS.map((portrait, index) => (
                  <Pressable
                    key={portrait}
                    accessibilityRole="button"
                    accessibilityLabel={t(PORTRAIT_LABELS[index]!)}
                    accessibilityState={{ selected: ui.userAvatar === portrait }}
                    aria-pressed={ui.userAvatar === portrait}
                    onPress={() => onChange({ userAvatar: portrait })}
                    onFocus={() => setFocusedPortrait(portrait)}
                    onBlur={() => setFocusedPortrait(null)}
                    style={{ width: 52, height: 52, borderWidth: 2, borderColor: ui.userAvatar === portrait || focusedPortrait === portrait ? colors.accent : "transparent", backgroundColor: ui.userAvatar === portrait ? withAlpha(colors.accent, 0.12) : "transparent", borderRadius: 12, alignItems: "center", justifyContent: "center", ...(Platform.OS === "web" && focusedPortrait === portrait ? { outlineStyle: "solid", outlineWidth: 2, outlineColor: colors.accent, outlineOffset: 2 } as object : {}) }}
                  >
                    <UserAvatarProvider value={portrait}><UserAvatar size={40} /></UserAvatarProvider>
                  </Pressable>
                ))}
              </View>
            </SettingsRow>
            <SettingsSwitch
              label={t("Expand execution process")}
              hint={t("Show thinking and tool calls under each reply instead of folding them into one collapsible row.")}
              value={ui.processExpanded}
              onValueChange={(value) => onChange({ processExpanded: value })}
            />
            <SettingsSelect
              label={t("Chat order")}
              hint={t("Manual keeps the order you set; activity puts the newest chat first.")}
              value={ui.chatSort}
              options={[
                { label: t("Manual"), value: "manual" },
                { label: t("Activity order"), value: "activity" },
              ]}
              onValueChange={(value) => onChange({ chatSort: value })}
            />
          </SettingsCard>
        </SettingsSection>
        <SettingsSection title={t("Sidebar")} info={t("What the bot list shows.")}>
          <SettingsCard>
            <SettingsSwitch label={t("Show archived bots")} hint={t("Keep archived bots in the list.")} value={ui.showArchived} onValueChange={(value) => onChange({ showArchived: value })} />
            <SettingsSwitch label={t("Fold group chats")} hint={t("Start the Group chats section closed.")} value={ui.groupChatsCollapsed} onValueChange={(value) => onChange({ groupChatsCollapsed: value })} />
            <SettingsSwitch label={t("Fold bots")} hint={t("Start the Bots section closed.")} value={ui.botsCollapsed} onValueChange={(value) => onChange({ botsCollapsed: value })} />
          </SettingsCard>
        </SettingsSection>
        <SettingsSection title={t("External chat")} info={t("One WeCom robot, one Feishu app, and one Telegram bot for all bots and rooms.")}>
          <SettingsCard>
            <SettingsAction label={t("Connections")} hint={t("Bind once; /chats or /bots chooses which room or bot replies.")} actionLabel={t("Manage")} onPress={() => setConnectionsOpen(true)} />
          </SettingsCard>
        </SettingsSection>
        <JevRoutingSection colors={colors} />
        <RecommendationsSection colors={colors} />
      </ScrollView>
    </View>
  );
}
