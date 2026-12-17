import type { PluginTheme } from "@getpaseo/plugin";
import { Modal, SettingsAction, SettingsCard, SettingsRow, SettingsSection, SettingsSelect, SettingsSwitch, useToast } from "@getpaseo/plugin/client/ui";
import { useRef, useState } from "react";
import { View } from "react-native";
import { randomSeed } from "../../shared/random";
import type { Bot, BotGroup, TeamLogo as Logo } from "../../shared/bot";
import { teamLogoOf, teamOf, type TeamDraft } from "../../shared/groups";
import { TeamLogo } from "../Avatar";
import { errorText, nativeTokens } from "../native";
import { Button, InputField, SheetActions, TextAreaField } from "../panel/controls";
import { ColourRow, pickPicture, PictureSource } from "../panel/picture";
import { canPickImages } from "../web";
import { t } from "../i18n";

type Colors = PluginTheme["colors"];

/**
 * A team's name, logo, members, Chief of Staff and shared instructions, as
 * Team settings. A bot is on one team at most: adding it here
 * takes it off its other team.
 */
export function TeamSheet({
  colors,
  group,
  groups,
  bots,
  onClose,
  onSave,
  onDelete,
}: {
  colors: Colors;
  /** Null for a new team. */
  group: BotGroup | null;
  groups: readonly BotGroup[];
  bots: readonly Bot[];
  onClose(): void;
  onSave(team: TeamDraft): Promise<boolean>;
  onDelete?: () => void;
}) {
  const toast = useToast();
  const [saving, setSaving] = useState(false);
  const saveLock = useRef(false);
  const admin = bots.find((bot) => bot.isAdmin) ?? null;
  const [name, setName] = useState(group?.name ?? "");
  const [logo, setLogo] = useState<Logo>(() => (group ? teamLogoOf(group) : { seed: randomSeed(), palette: null, imageUrl: null }));
  const [memberIds, setMemberIds] = useState<string[]>(() => {
    const base = group ? [...new Set([...(group.leadId ? [group.leadId] : []), ...group.memberIds])] : [];
    return admin ? [...new Set([admin.id, ...base])] : base;
  });
  const [leadId, setLeadId] = useState<string | null>(admin?.id ?? group?.leadId ?? null);
  const [instructions, setInstructions] = useState(group?.instructions ?? "");
  const live = bots.filter((bot) => !bot.archived);
  const members = live.filter((bot) => memberIds.includes(bot.id));
  const lead = leadId && memberIds.includes(leadId) ? leadId : null;

  const toggle = (botId: string, on: boolean) => {
    if (botId === admin?.id) return;
    setMemberIds((current) => (on ? [...current, botId] : current.filter((id) => id !== botId)));
  };
  const patchLogo = (patch: Partial<Logo>) => setLogo((current) => ({ ...current, ...patch }));
  const upload = () =>
    void pickPicture()
      .then((imageUrl) => imageUrl && patchLogo({ imageUrl }))
      .catch((error: unknown) => toast.error(errorText(error)));
  const save = async () => {
    if (saveLock.current) return;
    saveLock.current = true;
    setSaving(true);
    try {
      if (await onSave({ name: name.trim().slice(0, 60), logo, leadId: admin?.id ?? lead, memberIds: members.map((bot) => bot.id), instructions })) onClose();
    } catch (error) {
      toast.error(errorText(error));
    } finally {
      saveLock.current = false;
      setSaving(false);
    }
  };

  return (
    <Modal title={group ? t("Edit team") : t("New team")} open onOpenChange={(open) => !open && onClose()}>
      <Modal.Content contentContainerStyle={{ gap: 0 }}>
        <View style={{ marginBottom: 24 }}>
          <SettingsCard>
            <InputField colors={colors} label={t("Name")} initialValue={name} placeholder={t("Operations")} onChangeText={setName} />
          </SettingsCard>
        </View>
        <SettingsSection title={t("Logo")}>
          <SettingsCard>
            <SettingsRow label={t("Picture")} hint={logo.imageUrl?.startsWith("data:") ? t("Your picture") : logo.imageUrl ? t("The image from its URL") : t("Geometric mark drawn for this team")}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
                <TeamLogo group={{ id: group?.id ?? "", logo }} size={40} dark={nativeTokens(colors).dark} />
                <Button colors={colors} variant="outline" size="sm" label={t("Reroll")} onPress={() => patchLogo({ seed: randomSeed(), imageUrl: null })} />
              </View>
            </SettingsRow>
            {canPickImages() ? <SettingsAction label={t("Upload a picture")} hint={t("Cropped to a square")} actionLabel={t("Upload")} onPress={upload} /> : null}
            <ColourRow colors={colors} value={logo.palette} onChange={(palette) => patchLogo({ palette })} />
            <PictureSource colors={colors} imageUrl={logo.imageUrl} hint={t("Optional. Replaces the geometric logo")} placeholder="https://example.com/logo.png" onChange={(imageUrl) => patchLogo({ imageUrl })} />
          </SettingsCard>
        </SettingsSection>
        <SettingsSection title={t("Members")} info={t("Every member gets the roster and the shared instructions in its prompt. A bot can be on one team at a time.")}>
          <SettingsCard>
            {live.map((bot) => {
              const other = teamOf(bot.id, groups);
              const elsewhere = other && other.id !== group?.id ? other : null;
              return (
                <SettingsSwitch
                  key={bot.id}
                  label={bot.name}
                  hint={bot.isAdmin ? t("{{name}} is always Chief of Staff", { name: bot.name }) : elsewhere ? t("On {{name}}; adding moves it here", { name: elsewhere.name || t("another team") }) : bot.title ? t(bot.title) : undefined}
                  value={memberIds.includes(bot.id)}
                  onValueChange={(on) => toggle(bot.id, on)}
                />
              );
            })}
          </SettingsCard>
        </SettingsSection>
        <SettingsSection title={t("Chief of Staff")} info={t("Your main contact for the team. It decides what to handle itself and asks teammates for the rest.")}>
          <SettingsCard>
            <SettingsSelect
              label={t("Lead")}
              value={admin?.id ?? lead ?? ""}
              disabled={!!admin || members.length === 0}
              options={admin ? [{ label: admin.name, value: admin.id }] : [{ label: t("None"), value: "" }, ...members.map((bot) => ({ label: bot.name, value: bot.id }))]}
              onValueChange={(value) => setLeadId(value || null)}
            />
          </SettingsCard>
        </SettingsSection>
        <SettingsSection title={t("Shared instructions")} info={t("Added to every member's prompt. Only you edit them.")}>
          <SettingsCard>
            <TextAreaField colors={colors} accessibilityLabel={t("Shared instructions")} value={instructions} onChangeText={setInstructions} minHeight={160} placeholder={t("We handle the family's paperwork. Keep anything with an account number out of replies.")} />
          </SettingsCard>
        </SettingsSection>
        <SheetActions leading={onDelete ? <Button colors={colors} variant="ghost" label={t("Delete team")} icon="Trash2" onPress={onDelete} /> : null}>
          <Button colors={colors} variant="ghost" label={t("Cancel")} onPress={onClose} />
          <Button
            colors={colors}
            variant="default"
            label={group ? t("Save") : t("Create team")}
            disabled={!name.trim()}
            loading={saving}
            onPress={() => void save()}
          />
        </SheetActions>
      </Modal.Content>
    </Modal>
  );
}
