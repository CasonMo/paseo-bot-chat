import type { PluginTheme } from "@getpaseo/plugin";
import { Modal, SettingsCard, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Text, View } from "react-native";
import type { Bot, BotGroup, GroupChat } from "../shared/bot";
import { withAdminMember } from "../shared/group-chat";
import { groupBots } from "../shared/groups";
import { Button, InputField, SheetActions } from "./panel/controls";
import { ui } from "./typography";
import { t } from "./i18n";

type Colors = PluginTheme["colors"];

export interface GroupChatDraft {
  name: string;
  groupId: string | null;
  memberIds: string[];
}

/** A room's name, team and members. The sidebar's + opens this to create; a room's menu to edit. */
export function GroupChatsDialog({
  colors,
  bots,
  defaultGroup,
  room,
  onClose,
  onCreate,
}: {
  colors: Colors;
  bots: readonly Bot[];
  /** The team tab in view: its bots are preselected. */
  defaultGroup: BotGroup | null;
  /** The room being edited; null to create one. */
  room?: GroupChat | null;
  onClose(): void;
  onCreate(draft: GroupChatDraft): Promise<void>;
}) {
  const team = defaultGroup ? groupBots(defaultGroup, bots) : null;
  const admin = bots.find((bot) => bot.isAdmin) ?? null;
  const presetIds = room ? room.members.map((member) => member.botId) : team ? [...(team.lead ? [team.lead.id] : []), ...team.members.map((bot) => bot.id)] : [];
  const [name, setName] = useState(room?.name ?? defaultGroup?.name ?? "");
  const [memberIds, setMemberIds] = useState<string[]>(withAdminMember(presetIds.length ? presetIds : bots.map((bot) => bot.id), admin?.id ?? null));
  const [busy, setBusy] = useState(false);
  const toggle = (botId: string, on: boolean) => {
    if (botId === admin?.id) return;
    setMemberIds((current) => withAdminMember(on ? [...current, botId] : current.filter((id) => id !== botId), admin?.id ?? null));
  };
  const create = async () => {
    if (!name.trim() || memberIds.length === 0 || busy) return;
    setBusy(true);
    try {
      await onCreate({ name: name.trim().slice(0, 60), groupId: defaultGroup?.id ?? null, memberIds: withAdminMember(memberIds, admin?.id ?? null) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={room ? t("Edit room") : t("New room")} open onOpenChange={(open) => !open && onClose()}>
      <Modal.Content contentContainerStyle={{ gap: 0 }}>
        <SettingsCard>
          <InputField colors={colors} label={t("Room name")} initialValue={name} placeholder={t("e.g. Growth team")} onChangeText={setName} />
        </SettingsCard>
        <View style={{ height: 16 }} />
        <View style={{ gap: 4, marginBottom: 8 }}>
          <Text style={{ fontSize: ui(14), color: colors.foreground }}>{t("Members")}</Text>
          <Text style={{ fontSize: ui(12), color: colors.foregroundMuted }}>{t("Messages go to the bots you @-mention; @everyone reaches all. Unnamed messages go to the room lead, or follow the host-wide routing in Bot Chat settings. Only bots on this host.")}</Text>
        </View>
        <SettingsCard>
          {bots.map((bot) => (
            <SettingsSwitch key={bot.id} label={bot.name} hint={bot.isAdmin ? t("{{name}} is always the room owner", { name: bot.name }) : bot.title ? t(bot.title) : undefined} value={memberIds.includes(bot.id)} onValueChange={(on) => toggle(bot.id, on)} />
          ))}
        </SettingsCard>
        <SheetActions>
          <Button colors={colors} variant="ghost" label={t("Cancel")} onPress={onClose} />
          <Button colors={colors} variant="default" label={room ? t("Save") : t("Create room")} disabled={!name.trim() || memberIds.length === 0} loading={busy} onPress={() => void create()} />
        </SheetActions>
      </Modal.Content>
    </Modal>
  );
}
