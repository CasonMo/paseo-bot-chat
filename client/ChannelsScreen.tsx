import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { ScrollView, View } from "react-native";
import { ChannelsSection } from "./panel/ChannelsSection";
import { t } from "./i18n";
import { BackBar, PAGE_STYLE, PageTitle } from "./library/parts";

/** Installation-wide WeCom, Feishu, and Telegram connections. */
export function ChannelsScreen({ colors, bottomInset, onBack }: { colors: PluginSurfaceProps["theme"]["colors"]; bottomInset: number; onBack(): void }) {
  return (
    <View style={{ flex: 1, backgroundColor: colors.surface0 }}>
      <BackBar colors={colors} title={t("External chat")} backLabel={t("Back to Bot Chat settings")} onBack={onBack} />
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ ...PAGE_STYLE, paddingBottom: PAGE_STYLE.paddingBottom + bottomInset }}>
        <PageTitle colors={colors} title={t("External chat")} />
        <ChannelsSection colors={colors} targetKind="global" targetId="global" />
      </ScrollView>
    </View>
  );
}
