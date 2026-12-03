import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";
import { BRAND_ICON_SVG } from "./brand-icon";
import { ui } from "./typography";

type Colors = PluginTheme["colors"];

/** The designed Bot Chat mark, used everywhere the plugin shows its own logo. */
export function BotTeamMark({ size = 28 }: { colors?: Colors; size?: number }) {
  return <Icon icon={{ svg: BRAND_ICON_SVG }} size={size} />;
}

export function BotTeamBrand({ colors }: { colors: Colors }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 10, paddingTop: 6, paddingBottom: 4 }}>
      <BotTeamMark colors={colors} size={30} />
      <Text style={{ fontSize: ui(17), fontWeight: "600", letterSpacing: -0.2, color: colors.foreground }}>Bot Chat</Text>
    </View>
  );
}
