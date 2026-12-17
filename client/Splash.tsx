import type { PluginTheme } from "@getpaseo/plugin";
import { Text, View } from "react-native";
import { PLUGIN_VERSION } from "../shared/version";
import { Avatar } from "./Avatar";
import { BotTeamMark } from "./Brand";
import { t } from "./i18n";
import { nativeTokens } from "./native";
import { ui } from "./typography";

type Colors = PluginTheme["colors"];

const AVATAR_SIZE = 48;
const SPLASH_SEEDS = ["splash-cat", "splash-robot", "splash-slime", "splash-bunny", "splash-chick", "splash-ghost"];
const SPLASH_PALETTES = [5, 3, 0, 2, 4, 9];

/** Shown in the chat pane before a bot is picked: six generated bots over a small name and version footnote. */
export function Splash({ colors, background }: { colors: Colors; background?: string }) {
  const dark = nativeTokens(colors).dark;

  return (
    <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 24, gap: 16, backgroundColor: background ?? colors.surface0 }}>
      <View style={{ alignItems: "center", gap: 6, marginBottom: 4 }}>
        <BotTeamMark colors={colors} size={52} />
        <Text style={{ fontSize: ui(22), fontWeight: "600", letterSpacing: -0.4, color: colors.foreground }}>Bot Chat</Text>
        <Text style={{ fontSize: ui(12), color: colors.foregroundMuted }}>{t("Bots & rooms on Paseo")}</Text>
      </View>
      <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "center", gap: 12, maxWidth: 6 * AVATAR_SIZE + 5 * 12 }}>
        {SPLASH_SEEDS.map((seed, index) => (
          <Avatar key={seed} avatar={{ seed, palette: SPLASH_PALETTES[index] }} size={AVATAR_SIZE} dark={dark} />
        ))}
      </View>
      <View style={{ alignItems: "center", gap: 2 }}>
        <Text style={{ fontSize: ui(11), color: colors.foregroundMuted, opacity: 0.7 }}>v{PLUGIN_VERSION}</Text>
      </View>
    </View>
  );
}
