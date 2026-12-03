import type { PluginTheme } from "@getpaseo/plugin";
import { useMemo } from "react";
import { Text, View } from "react-native";
import { ANIMAL_SPRITE_SIZE, animalAvatar } from "../shared/animal-avatar";
import { luminance, type PixelRun } from "../shared/pixel";
import { PLUGIN_VERSION } from "../shared/version";
import { PixelSprite } from "./Avatar";
import { BotTeamMark } from "./Brand";
import { t } from "./i18n";
import { nativeTokens } from "./native";
import { ui } from "./typography";

type Colors = PluginTheme["colors"];

const AVATAR_SIZE = 48;
const SPLASH_SEEDS = ["splash-cat", "splash-robot", "splash-slime", "splash-bunny", "splash-chick", "splash-ghost"];
const SPLASH_PALETTES = [5, 3, 0, 2, 4, 9];

function graySprite(sprite: { background: string; rows: PixelRun[][] }): { background: string; rows: PixelRun[][] } {
  const gray = (hex: string) => {
    const level = Math.round(luminance(hex) * 255).toString(16).padStart(2, "0");
    return `#${level}${level}${level}`;
  };
  return { background: gray(sprite.background), rows: sprite.rows.map((runs) => runs.map((run) => (run.color ? { ...run, color: gray(run.color) } : run))) };
}
/** Shown in the chat pane before a bot is picked: six generated bots in grayscale over a small name and version footnote. */
export function Splash({ colors, background }: { colors: Colors; background?: string }) {
  const dark = nativeTokens(colors).dark;
  const lineup = useMemo(
    () =>
      SPLASH_SEEDS.map((seed, index) => ({ key: seed, gray: graySprite(animalAvatar(seed, SPLASH_PALETTES[index], { dark })) })),
    [dark],
  );

  return (
    <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 24, gap: 16, backgroundColor: background ?? colors.surface0 }}>
      <View style={{ alignItems: "center", gap: 6, marginBottom: 4 }}>
        <BotTeamMark colors={colors} size={52} />
        <Text style={{ fontSize: ui(22), fontWeight: "600", letterSpacing: -0.4, color: colors.foreground }}>Bot Chat</Text>
        <Text style={{ fontSize: ui(12), color: colors.foregroundMuted }}>{t("Bots & rooms on Paseo")}</Text>
      </View>
      <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "center", gap: 12, maxWidth: 6 * AVATAR_SIZE + 5 * 12 }}>
        {lineup.map((entry) => (
          <PixelSprite key={entry.key} sprite={entry.gray} size={AVATAR_SIZE} grid={ANIMAL_SPRITE_SIZE} inset={false} />
        ))}
      </View>
      <View style={{ alignItems: "center", gap: 2 }}>
        <Text style={{ fontSize: ui(11), color: colors.foregroundMuted, opacity: 0.7 }}>v{PLUGIN_VERSION}</Text>
      </View>
    </View>
  );
}
