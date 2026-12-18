import type { PluginTheme } from "@getpaseo/plugin";
import { Text, View } from "react-native";
import type { GroupRelayStop } from "../../../shared/group-chat";
import { relayStopMessage } from "./relay-stop-text";
import { ui } from "../../typography";

export function RelayStopNotice({ colors, notice }: { colors: PluginTheme["colors"]; notice: GroupRelayStop }) {
  return (
    <View style={{ marginVertical: 8, padding: 10, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 }}>
      <Text style={{ color: colors.foregroundMuted, fontSize: ui(12.5), lineHeight: 18 }}>
        {relayStopMessage(notice.reason, notice.targetName)}
      </Text>
    </View>
  );
}
