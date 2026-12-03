import type { PluginTheme } from "@getpaseo/plugin";
import { openExternalUrl } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsCard, SettingsSection, useToast } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import type { ToolSource } from "../../../shared/tool-results";
import { errorText } from "../../native";
import { t } from "../../i18n";

export function SourceCards({ sources }: { colors: PluginTheme["colors"]; sources: ToolSource[] }) {
  const toast = useToast();
  const [expanded, setExpanded] = useState(false);
  const shown = expanded ? sources : sources.slice(0, 3);
  return <SettingsSection title={t("Sources")}><SettingsCard>
    {shown.map((source) => <SettingsAction key={source.url} label={source.title} hint={[source.domain, source.description].filter(Boolean).join(" · ")} actionLabel={t("Open")} onPress={() => void openExternalUrl(source.url).catch((error) => toast.error(t("Couldn't open the source: {{error}}", { error: errorText(error) })))} />)}
    {sources.length > 3 ? <SettingsAction label={t("{{count}} sources", { count: sources.length })} actionLabel={expanded ? t("Show fewer") : t("Show all")} onPress={() => setExpanded((value) => !value)} /> : null}
  </SettingsCard></SettingsSection>;
}
