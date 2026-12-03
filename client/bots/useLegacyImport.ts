import type { useToast } from "@getpaseo/plugin/client/ui";
import type { BotSettingsValues } from "../../shared/bot";
import { t } from "../i18n";
import { confirmDialog, errorText } from "../native";

type Imported = Pick<BotSettingsValues, "bots" | "groups" | "groupChats" | "library" | "defaults" | "presets">;
type Commit = (mutate: (values: BotSettingsValues) => BotSettingsValues) => Promise<boolean>;
type Toast = ReturnType<typeof useToast>;

/** Explicit one-way copy from the sibling paseo-bots installation. */
export function useLegacyImport({ importLegacy, commit, toast }: { importLegacy: () => Promise<{ ok: boolean; error: string | null; values: Imported | null; counts: { bots: number; groups: number; rooms: number } }>; commit: Commit; toast: Toast }) {
  return async () => {
    try {
      const result = await importLegacy();
      if (!result.ok || !result.values) {
        toast.error(result.error ?? t("No paseo-bots data was found on this host."));
        return;
      }
      const confirmed = await confirmDialog({
        title: t("Import from Bots?"),
        message: t("Copy {{bots}} bots, {{teams}} teams and {{rooms}} rooms from paseo-bots? The old installation is not changed.", { bots: result.counts.bots, teams: result.counts.groups, rooms: result.counts.rooms }),
        confirmLabel: t("Import"),
        cancelLabel: t("Cancel"),
      });
      if (!confirmed) return;
      const imported = result.values;
      const saved = await commit((values) => {
        const botIds = new Set(values.bots.map((bot) => bot.id));
        return {
          ...values,
          bots: [...values.bots, ...imported.bots.filter((bot) => !botIds.has(bot.id))],
          groups: [...(values.groups ?? []), ...(imported.groups ?? []).filter((group) => !(values.groups ?? []).some((entry) => entry.id === group.id))],
          groupChats: [...(values.groupChats ?? []), ...(imported.groupChats ?? []).filter((room) => !(values.groupChats ?? []).some((entry) => entry.id === room.id))],
          library: values.library ?? imported.library,
          defaults: values.defaults ?? imported.defaults,
          presets: values.presets?.length ? values.presets : imported.presets ?? [],
        };
      });
      if (saved) toast.show(t("Imported {{count}} bots", { count: result.counts.bots }), { variant: "success" });
    } catch (error) {
      toast.error(errorText(error));
    }
  };
}
