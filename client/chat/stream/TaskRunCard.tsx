import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";
import type { TaskRunCard as Card } from "../../../shared/group-tasks";
import { StatusBadge, type BadgeVariant } from "../../panel/controls";
import { t } from "../../i18n";
import { ui } from "../../typography";
import { CardButton, ExpandableText } from "./ui";

const STATES: Record<Card["state"], { label: string; variant: BadgeVariant }> = {
  queued: { label: "Queued", variant: "muted" },
  starting: { label: "Starting", variant: "running" },
  running: { label: "Running", variant: "running" },
  permission: { label: "Waiting for permission", variant: "warning" },
  finished: { label: "Result ready", variant: "success" },
  failed: { label: "Failed", variant: "error" },
  canceled: { label: "Stopped", variant: "muted" },
};

export function TaskRunCard({ colors, card, onOpen }: { colors: PluginTheme["colors"]; card: Card; onOpen?: () => void }) {
  const state = STATES[card.state];
  const body = card.error ?? card.result ?? card.note;
  return (
    <View style={{ marginVertical: 12, padding: 12, borderRadius: 8, borderWidth: 1, backgroundColor: colors.surface1, borderColor: colors.border, gap: 8 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Icon name="ListChecks" size={16} color={colors.foregroundMuted} />
        <Text numberOfLines={2} style={{ flex: 1, color: colors.foreground, fontSize: ui(14) }}>{card.title}</Text>
        <StatusBadge colors={colors} label={t(state.label)} variant={state.variant} />
      </View>
      {body ? <ExpandableText colors={colors} text={body} error={!!card.error} /> : null}
      {card.state === "finished" ? <Text style={{ color: colors.foregroundMuted, fontSize: ui(12) }}>{t("Confirm the task status when ready.")}</Text> : null}
      {onOpen ? <View style={{ flexDirection: "row" }}><CardButton colors={colors} label={t("Open task")} icon="ArrowUpRight" onPress={onOpen} /></View> : null}
    </View>
  );
}
