import { useRpc } from "@getpaseo/plugin/client";
import { Modal, SettingsAction, SettingsCard, SettingsRow, SettingsSection } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import { botLimits, botMcpServers, botSkills, estimateTokens, utf8Bytes, type Bot } from "../../shared/bot";
import { teamOf } from "../../shared/groups";
import { systemPromptRpc } from "../../shared/rpc";
import { useBotChats, useBotHost } from "../data";
import { MONO_FONT, MONO_PROPS } from "../native";
import { code, codeLine, ui } from "../typography";
import { useAppsCatalog, useAppsStatus } from "../library/apps";
import type { PanelProps } from "./BotPanel";
import { CardNote, DrillRow, SectionMeta } from "./controls";
import { describeScheduleText, relativeTimeText, t } from "../i18n";

function useDebounced<T>(value: T, ms: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return debounced;
}

// ---------------------------------------------------------------- overview

function size(text: string): string {
  return `${(utf8Bytes(text) / 1000).toFixed(1)} KB · ≈${estimateTokens(text).toLocaleString()} tokens`;
}

/** "Chief of Staff of Ops", "On Ops, led by Scout" or "No team". */
function teamLine(bot: Bot, groups: PanelProps["groups"]): string {
  const group = teamOf(bot.id, groups);
  if (!group) return t("No team.");
  if (group.leadId === bot.id) return t("Chief of Staff of {{name}}", { name: group.name });
  return t("On {{name}}", { name: group.name });
}

export function OverviewSection({ colors, bot, library, groups, localHost, onSetup }: PanelProps) {
  const host = useBotHost(bot.hostId, localHost);
  const compose = useRpc(systemPromptRpc);
  const promptBot = useDebounced(bot, 600);
  const prompt = useQuery({
    // The server reads skills and teams from the saved settings, so changes there recompose too.
    queryKey: ["paseo-bot-chat", "prompt", JSON.stringify(promptBot), host.isLocal, JSON.stringify(library.skills), JSON.stringify(groups)],
    queryFn: () => compose({ bot: promptBot, local: host.isLocal }),
    // Keep the previous composition while edits recompose it, so the card doesn't jump.
    placeholderData: (previous) => previous,
  });
  const [sheet, setSheet] = useState<"summary" | "prompt" | null>(null);

  const appsStatus = useAppsStatus();
  const appNames = new Map((useAppsCatalog(appsStatus.data?.configured ?? false).data?.apps ?? []).map((app) => [app.slug, app.name]));
  const tools = [
    ...botMcpServers(bot, library).map((server) => server.name),
    ...botSkills(bot, library).map((skill) => `${skill.id} (skill)`),
    ...(appsStatus.data?.configured && host.isLocal ? bot.apps.map((slug) => `${appNames.get(slug) ?? slug} (app)`) : []),
  ];
  const sections = prompt.data?.sections ?? [];

  return (
    <>
      <SettingsSection title={t("Setup")}>
        <SettingsCard>
          <SettingsAction label={t("Set up with the bot")} hint={t("Starts a chat where the bot interviews you and proposes its own instructions and memory")} actionLabel={t("Start")} onPress={onSetup} />
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title={t("About this bot")}>
        <SettingsCard>
          <DrillRow colors={colors} label={t("Summary")} hint={t("What it does, reaches and won't do")} onPress={() => setSheet("summary")} />
          <DrillRow colors={colors} label={t("System prompt")} hint={prompt.data ? size(prompt.data.systemPrompt) : prompt.isError ? t("Unable to compose the prompt") : t("Loading...")} onPress={() => setSheet("prompt")} />
        </SettingsCard>
      </SettingsSection>
      {sheet === "summary" ? (
        <Modal title={t("Summary")} open onOpenChange={(next) => !next && setSheet(null)}>
          <Modal.Content>
            <SettingsCard>
              <SettingsRow label={t("Does")} hint={t(bot.title || bot.description || t("No title yet. Add one under Identity."))} />
              <SettingsRow label={t("Team")} hint={teamLine(bot, groups)} />
              <SettingsRow label={t("Can reach")} hint={tools.length ? tools.join(", ") : t("Only its provider's built-in tools and Paseo's tools")} />
              <SettingsRow label={t("Runs")} hint={bot.routines.length ? bot.routines.map((routine) => `${routine.name}: ${describeScheduleText(routine.schedule)}${routine.enabled ? "" : t(" (paused)")}`).join("\n") : t("Only when you message it")} />
              <SettingsRow label={t("Won't")} hint={botLimits(bot, { local: host.isLocal, appsConfigured: !!appsStatus.data?.configured }).join("\n")} />
            </SettingsCard>
          </Modal.Content>
        </Modal>
      ) : null}
      {sheet === "prompt" ? (
        <Modal title={t("System prompt")} open onOpenChange={(next) => !next && setSheet(null)}>
          <Modal.Content>
            <Text style={{ fontSize: ui(14), color: colors.foregroundMuted }}>{t(prompt.data ? "Sent with every new chat: {{size}}" : "Sent with every new chat.", prompt.data ? { size: size(prompt.data.systemPrompt) } : undefined)}</Text>
            {sections.length === 0 ? <CardNote colors={colors} text={prompt.isError ? t("Unable to compose the prompt") : t("Loading...")} loading={!prompt.isError} /> : null}
            {sections.map((section) => (
              <View key={section.title} style={{ gap: 8 }}>
                <View style={{ flexDirection: "row", alignItems: "baseline", justifyContent: "space-between", gap: 8 }}>
                  <Text style={{ fontSize: ui(14), color: colors.foreground }}>{section.title}</Text>
                  <SectionMeta colors={colors} text={size(section.text)} />
                </View>
                <View style={{ padding: 12, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 }}>
                  <Text selectable {...MONO_PROPS} style={{ fontFamily: MONO_FONT, fontSize: code(), lineHeight: codeLine(), color: colors.foreground }}>
                    {section.text}
                  </Text>
                </View>
              </View>
            ))}
          </Modal.Content>
        </Modal>
      ) : null}
    </>
  );
}

// ---------------------------------------------------------------- history

function summarize(before: Bot, after: Bot): string {
  const labels: [keyof Bot, string][] = [
    ["name", "name"],
    ["title", "title"],
    ["description", "blurb"],
    ["avatar", "avatar"],
    ["soul", "standing instructions"],
    ["skillIds", "skills"],
    ["routines", "routines"],
    ["playbooks", "playbooks"],
    ["mcpServerIds", "MCP servers"],
    ["apps", "connected apps"],
    ["alwaysAllow", "always-allowed tools"],
    ["contactBots", "contact with other bots"],
    ["cwd", "folder"],
    ["hostId", "host"],
    ["provider", "provider"],
    ["model", "model"],
    ["modeId", "mode"],
    ["thinkingOptionId", "thinking"],
  ];
  const changed = labels.filter(([key]) => JSON.stringify(before[key]) !== JSON.stringify(after[key])).map(([, label]) => t(label));
  return changed.length ? t("Changed since: {{fields}}", { fields: changed.join(t("list separator")) }) : t("Same as now");
}

export function HistorySection({ colors, bot, history, onRestore }: PanelProps) {
  const mine = history.filter((entry) => entry.botId === bot.id).reverse();
  return (
    <SettingsSection title={t("Earlier versions")} info={t("Each burst of edits is kept so you can undo it. Restoring keeps the current version here too.")}>
      <SettingsCard>
        {mine.length === 0 ? <CardNote colors={colors} text={t("No earlier versions yet")} /> : null}
        {mine.map((entry) => (
          <SettingsAction key={entry.at} label={t("Version from {{time}}", { time: relativeTimeText(entry.at) })} hint={summarize(entry.snapshot, bot)} actionLabel={t("Restore")} onPress={() => onRestore(entry.snapshot)} />
        ))}
      </SettingsCard>
    </SettingsSection>
  );
}

// ---------------------------------------------------------------- usage

export function UsageSection({ bot, localHost }: PanelProps) {
  const host = useBotHost(bot.hostId, localHost);
  const chats = useBotChats(host, bot.id);
  const list = chats.data ?? [];
  const sum = (pick: (usage: NonNullable<(typeof list)[number]["lastUsage"]>) => number | undefined) =>
    list.reduce((total, chat) => total + (chat.lastUsage ? (pick(chat.lastUsage) ?? 0) : 0), 0);
  const input = sum((usage) => usage.inputTokens);
  const output = sum((usage) => usage.outputTokens);
  const cost = sum((usage) => usage.totalCostUsd);
  const working = list.filter((chat) => chat.status === "running").length;
  const loading = chats.isLoading;
  return (
    <SettingsSection title={t("All chats")} info={t("From each chat's latest turn as reported by the provider. Archived chats aren't counted.")}>
      <SettingsCard>
        <SettingsRow label={t("Chats")} hint={loading ? t("Loading...") : t("{{count}} open", { count: list.length }) + (working ? t(", {{count}} working now", { count: working }) : "")} />
        <SettingsRow label={t("Tokens")} hint={loading ? t("Loading...") : t("{{input}} in · {{output}} out", { input: input.toLocaleString(), output: output.toLocaleString() })} />
        <SettingsRow label={t("Cost")} hint={loading ? t("Loading...") : cost > 0 ? `$${cost.toFixed(2)}` : t("Not reported by this provider")} />
      </SettingsCard>
    </SettingsSection>
  );
}
