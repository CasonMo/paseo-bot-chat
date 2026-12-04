import type { PluginTheme } from "@getpaseo/plugin";
import { Pressable, Text, View } from "react-native";
import { t } from "../i18n";
import { ui } from "../typography";
import type { SendMode } from "./composer/logic";

/** Two choices while a turn is running: hold the message, or guide that turn. */
export function SendModePicker({ colors, mode, onChange }: { colors: PluginTheme["colors"]; mode: SendMode; onChange(mode: SendMode): void }) {
  const options: { id: SendMode; label: string; hint: string }[] = [
    { id: "queue", label: t("Queue"), hint: t("Send after the current turn") },
    { id: "steer", label: t("Steer"), hint: t("Add this message to the current turn") },
  ];
  return (
    <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
      <Text style={{ fontSize: ui(11), color: colors.foregroundMuted }}>{t("Send while working")}</Text>
      {options.map((option) => {
        const selected = option.id === mode;
        return (
          <Pressable
            key={option.id}
            accessibilityRole="button"
            accessibilityLabel={option.hint}
            accessibilityState={{ selected }}
            onPress={() => onChange(option.id)}
            style={({ pressed }) => ({
              paddingHorizontal: 8,
              paddingVertical: 4,
              borderRadius: 999,
              borderWidth: 1,
              borderColor: selected ? colors.accent : colors.border,
              backgroundColor: selected ? colors.surface2 : pressed ? colors.surface1 : "transparent",
            })}
          >
            <Text style={{ fontSize: ui(11), fontWeight: selected ? "600" : "400", color: selected ? colors.accent : colors.foregroundMuted }}>{option.label}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}
