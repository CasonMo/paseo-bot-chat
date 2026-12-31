import { Icon, SettingsCard, SettingsSection } from "@getpaseo/plugin/client/ui";
import type { Bot } from "../../shared/bot";
import { mcpServerTested, mcpTarget, setBotUses, type LibraryKind } from "../../shared/library";
import { useOpenLibrary } from "../navigation";
import type { PanelProps } from "./BotPanel";
import { CardNote, PressableRow, RowText, SectionLink, Switch } from "./controls";
import { t } from "../i18n";

interface LibraryPickerProps extends Pick<PanelProps, "colors" | "bot" | "library" | "onPatch"> {
  kind: LibraryKind;
  title: string;
  info: string;
}

/**
 * The library's skills or MCP servers with a switch each for this bot, like
 * Per-bot Access cards. Items are added and edited on the
 * Skills & Tools page; a row opens its page there.
 */
export function LibraryPicker({ colors, bot, library, onPatch, kind, title, info }: LibraryPickerProps) {
  const openLibrary = useOpenLibrary();
  const items =
    kind === "skill"
      ? library.skills.map((skill) => ({
          id: skill.id,
          label: skill.id,
          hint: skill.description || skill.source,
          enabled: skill.enabled && skill.reviewedSha !== null,
          offHint: skill.reviewedSha === null ? t("Needs review in Skills & Tools") : t("Turned off in Skills & Tools"),
        }))
      : library.mcpServers.map((server) => ({
          id: server.id,
          label: server.name,
          hint: server.description || mcpTarget(server.config),
          enabled: server.enabled,
          offHint: mcpServerTested(server) ? t("Turned off in Skills & Tools") : t("Needs a test in Skills & Tools"),
        }));
  const used = kind === "skill" ? bot.skillIds : bot.mcpServerIds;
  const toggle = (id: string, on: boolean) => {
    const next: Bot = setBotUses(bot, kind, id, on);
    onPatch(kind === "skill" ? { skillIds: next.skillIds } : { mcpServerIds: next.mcpServerIds });
  };
  const noun = kind === "skill" ? t("skills") : t("MCP servers");

  return (
    <SettingsSection title={title} info={info} trailing={<SectionLink colors={colors} icon="ArrowUpRight" label={t("Skills & Tools")} onPress={() => openLibrary()} />}>
      <SettingsCard>
        {items.length === 0 ? <CardNote colors={colors} text={t("No {{noun}} in Skills & Tools yet", { noun })} /> : null}
        {items.map((item) => (
          <PressableRow key={item.id} colors={colors} accessibilityLabel={t("Open {{name}} in Skills & Tools", { name: item.label })} onPress={() => openLibrary({ kind, id: item.id })}>
            {({ hovered }) => (
              <>
                <RowText colors={colors} label={item.label} hint={item.enabled ? item.hint : item.offHint} hintLines={2} />
                <Switch colors={colors} label={t("Use {{name}}", { name: item.label })} value={item.enabled && used.includes(item.id)} disabled={!item.enabled} onValueChange={(on) => toggle(item.id, on)} />
                <Icon name="ChevronRight" size={14} color={hovered ? colors.foreground : colors.foregroundMuted} />
              </>
            )}
          </PressableRow>
        ))}
      </SettingsCard>
    </SettingsSection>
  );
}
