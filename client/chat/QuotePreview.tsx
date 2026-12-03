import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View } from "react-native";
import { t } from "../i18n";
import { ui } from "../typography";
import type { QuotedMessage } from "./quote";

type Colors = PluginTheme["colors"];

/** The quote being prepared above a composer, kept separate from the typed draft. */
export function QuotePreview({ colors, quoted, onClear }: { colors: Colors; quoted: QuotedMessage; onClear(): void }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8, padding: 8, borderRadius: 8, borderLeftWidth: 3, borderLeftColor: colors.accent, backgroundColor: colors.surface2 }}>
      <Icon name="Reply" size={14} color={colors.foregroundMuted} />
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text style={{ fontSize: ui(11), fontWeight: "600", color: colors.foregroundMuted }}>{quoted.role === "assistant" ? t("Bot reply") : t("Your message")}</Text>
        <Text numberOfLines={2} style={{ marginTop: 2, fontSize: ui(12), color: colors.foregroundMuted }}>{quoted.text}</Text>
      </View>
      <Pressable accessibilityRole="button" accessibilityLabel={t("Remove quote")} onPress={onClear} style={{ padding: 2 }}>
        <Icon name="X" size={14} color={colors.foregroundMuted} />
      </Pressable>
    </View>
  );
}
