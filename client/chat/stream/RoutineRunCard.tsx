import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { RoutineRunCard as RunCard } from "../../../shared/rpc";
import { StatusBadge, type BadgeVariant } from "../../panel/controls";
import { ui } from "../../typography";
import { relativeTimeText, t } from "../../i18n";
import { CardButton } from "./ui";

type Colors = PluginTheme["colors"];

const STATUS: Record<RunCard["status"], { label: string; variant: BadgeVariant }> = {
  running: { label: "Running", variant: "running" },
  succeeded: { label: "Done", variant: "success" },
  failed: { label: "Failed", variant: "error" },
  canceled: { label: "Stopped", variant: "muted" },
  "skipped-busy": { label: "Skipped", variant: "muted" },
  "skipped-missed": { label: "Missed", variant: "warning" },
};

const TRIGGER: Record<RunCard["trigger"], string> = { schedule: "on schedule", manual: "run by you", webhook: "from its webhook" };

/**
 * A routine run's result in the chat the routine reports to (the routine run card): the scheduler posts it when the run starts and replaces it
 * when the run ends. `onOpenChat` is only there where the app can navigate.
 */
export function RoutineRunCard({ colors, card, onOpenChat }: { colors: Colors; card: RunCard; onOpenChat?: (agentId: string) => void }) {
  const status = STATUS[card.status];
  const agentId = card.agentId;
  const [expanded, setExpanded] = useState(false);
  const body = card.error ?? card.output;
  const long = !!body && body.length > 240;
  return (
    <View style={{ marginVertical: 12, padding: 12, borderRadius: 8, borderWidth: 1, backgroundColor: colors.surface1, borderColor: colors.border, gap: 8 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 24 }}>
        <Icon name="CalendarClock" size={16} color={colors.foregroundMuted} />
        <Text numberOfLines={1} style={{ flex: 1, color: colors.foreground, fontSize: ui(14), lineHeight: 22 }}>
          {card.routineName}
        </Text>
        <StatusBadge colors={colors} label={t(status.label)} variant={status.variant} />
      </View>
      <Text style={{ color: colors.foregroundMuted, fontSize: ui(13) }}>{`${new Date(card.scheduledFor).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })} · ${t(TRIGGER[card.trigger])} · ${relativeTimeText(card.scheduledFor)}`}</Text>
      {body ? (
        <Text numberOfLines={expanded ? undefined : 6} style={{ color: card.error ? colors.statusDanger : colors.foreground, fontSize: ui(14), lineHeight: 20 }}>
          {body}
        </Text>
      ) : null}
      {long ? <Pressable accessibilityRole="button" accessibilityState={{ expanded }} onPress={() => setExpanded((value) => !value)} style={{ alignSelf: "flex-start", paddingVertical: 4 }}><Text style={{ color: colors.accent, fontSize: ui(12) }}>{expanded ? t("Show less") : t("Show more")}</Text></Pressable> : null}
      {onOpenChat && agentId ? (
        <View style={{ flexDirection: "row" }}>
          <CardButton colors={colors} label={t("Open run")} icon="ArrowUpRight" onPress={() => onOpenChat(agentId)} />
        </View>
      ) : null}
    </View>
  );
}
