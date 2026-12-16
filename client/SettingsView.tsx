import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { ScrollView, SettingsAction, SettingsCard, SettingsSection, SettingsSelect, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { View } from "react-native";
import { useState } from "react";
import type { BotListUi } from "../shared/bot";
import { ChannelsScreen } from "./ChannelsScreen";
import { t } from "./i18n";
import { BackBar, PAGE_STYLE, PageTitle } from "./library/parts";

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
        <SettingsSection title={t("External chat")} info={t("One WeCom robot and one Feishu app for all bots and rooms.")}>
          <SettingsCard>
            <SettingsAction label={t("Connections")} hint={t("Bind once; /chats or /bots chooses which room or bot replies.")} actionLabel={t("Manage")} onPress={() => setConnectionsOpen(true)} />
          </SettingsCard>
        </SettingsSection>
      </ScrollView>
    </View>
  );
}
