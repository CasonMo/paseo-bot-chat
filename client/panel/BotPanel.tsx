import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, Modal, ScrollView } from "@getpaseo/plugin/client/ui";
import { useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { botProblems, type Bot, type BotGroup, type HistoryEntry, type Library } from "../../shared/bot";
import { Avatar, avatarRadius } from "../Avatar";
import { useBotHost, type LocalHost } from "../data";
import { nativeTokens, useHover, withAlpha } from "../native";
import { ui } from "../typography";
import { AccessSection, ModelSection, PermissionsSection } from "./AgentSections";
import { Alert, Button, SearchField, useCompact } from "./controls";
import { IdentitySection } from "./IdentitySection";
import { MemorySection, PlaybooksSection, SkillsSection, SoulSection } from "./KnowledgeSections";
import { HistorySection, OverviewSection, UsageSection } from "./OverviewSections";
import { RoutinesSection } from "./RoutinesSection";
import { tooltip } from "../ui/Tooltip";
import { t } from "../i18n";

type Colors = PluginTheme["colors"];

export type SectionId = "overview" | "identity" | "soul" | "skills" | "playbooks" | "memory" | "routines" | "access" | "model" | "permissions" | "history" | "usage";

interface SectionEntry {
  id: SectionId;
  label: string;
  icon: string;
  /** Setting names inside the section; search matches and lists them. */
  rows: string[];
  keywords: string;
  /** Browsing rather than settings: opens as a modal instead of a page. */
  modal?: boolean;
}

// A fixed order (bot-settings/sections.ts), minus sections Paseo has no equivalent for,
// grouped like Paseo's settings sidebar.
const GROUPS: { label: string; sections: SectionEntry[] }[] = [
  {
    label: "Bot",
    sections: [
      { id: "overview", label: "Overview", icon: "LayoutDashboard", rows: ["Set up with the bot", "System prompt"], keywords: "summary setup prompt preview tokens" },
      { id: "identity", label: "Identity", icon: "IdCard", rows: ["Avatar", "Colour", "Shape", "Image URL", "Name", "Title", "Blurb", "Voice", "Read replies aloud"], keywords: "description picture color face upload generate speech speak tts" },
      { id: "soul", label: "Soul", icon: "ScrollText", rows: ["Standing instructions"], keywords: "system prompt soul behaviour behavior" },
    ],
  },
  {
    label: "Knowledge",
    sections: [
      { id: "skills", label: "Skills", icon: "Puzzle", rows: ["Library skills"], keywords: "skill github SKILL.md library" },
      { id: "playbooks", label: "Playbooks", icon: "BookOpenCheck", rows: ["New playbook", "Trigger words", "Steps"], keywords: "playbook process guidance triggers steps procedure" },
      { id: "memory", label: "Memory", icon: "Brain", rows: ["MEMORY.md", "Topic files", "Changes", "Daily log", "New topic file"], keywords: "memory notes remember undo journal log" },
    ],
  },
  {
    label: "Automation",
    sections: [{ id: "routines", label: "Routines", icon: "CalendarClock", rows: ["New routine", "Cadence", "Run now"], keywords: "schedule routine daily interval cron automation" }],
  },
  {
    label: "Agent",
    sections: [
      { id: "access", label: "Access", icon: "KeyRound", rows: ["Working folder", "Paseo tools", "MCP servers", "Connected apps", "Always allowed"], keywords: "folder directory path mcp tools apps composio gmail slack grants library" },
      { id: "model", label: "Model", icon: "Sparkles", rows: ["Host", "Agent profile", "Provider", "Model", "Thinking"], keywords: "effort reasoning" },
      { id: "permissions", label: "Permissions", icon: "Shield", rows: ["Mode", "Contact other bots", "Allowed commands"], keywords: "approval permissions ask auto bots contact delegate commands allowlist shell" },
    ],
  },
  {
    label: "Activity",
    sections: [
      { id: "history", label: "History", icon: "History", rows: ["Earlier versions"], keywords: "undo restore changes", modal: true },
      { id: "usage", label: "Usage", icon: "ChartNoAxesColumn", rows: ["Chats", "Tokens", "Cost"], keywords: "usage", modal: true },
    ],
  },
];

const SECTIONS = GROUPS.flatMap((group) => group.sections);

const QUICK_HINTS: Record<"soul" | "identity" | "model" | "permissions", string> = {
  soul: "Behavior and standing rules",
  identity: "Name, face and voice",
  model: "Provider, model and effort",
  permissions: "Approvals and commands",
};

export function botSectionTitle(id: string | undefined): string | null {
  const label = SECTIONS.find((entry) => entry.id === id && !entry.modal)?.label;
  return label ? t(label) : null;
}

function AvatarForPanel({ colors, bot }: { colors: Colors; bot: Bot }) {
  return <Avatar avatar={bot.avatar} size={50} dark={nativeTokens(colors).dark} />;
}

function Badge({ colors, label }: { colors: Colors; label: string }) {
  return (
    <View style={{ paddingHorizontal: 7, paddingVertical: 2, borderRadius: 999, backgroundColor: withAlpha(colors.accent, 0.12) }}>
      <Text style={{ fontSize: ui(10), color: colors.accent }}>{label}</Text>
    </View>
  );
}

function QuickCard({ colors, entry, hint, onPress }: { colors: Colors; entry: SectionEntry; hint: string; onPress(): void }) {
  const { hovered, hoverProps } = useHover();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t(entry.label)}
      onPress={onPress}
      {...hoverProps}
      style={({ pressed }) => ({
        flexGrow: 1,
        flexBasis: "46%",
        minWidth: 130,
        padding: 12,
        gap: 6,
        borderRadius: 12,
        borderWidth: 1,
        borderColor: hovered ? colors.accent : colors.border,
        backgroundColor: pressed ? colors.surface2 : colors.surface1,
      })}
    >
      <View style={{ width: 26, height: 26, borderRadius: 8, alignItems: "center", justifyContent: "center", backgroundColor: withAlpha(colors.accent, 0.12) }}>
        <Icon name={entry.icon} size={14} color={colors.accent} />
      </View>
      <Text style={{ fontSize: ui(13), fontWeight: "600", color: colors.foreground }}>{t(entry.label)}</Text>
      <Text numberOfLines={2} style={{ fontSize: ui(11), color: colors.foregroundMuted }}>{hint}</Text>
    </Pressable>
  );
}

export interface PanelProps {
  colors: Colors;
  bot: Bot;
  localHost: LocalHost;
  history: HistoryEntry[];
  /** The shared skills and MCP servers the bot picks from. */
  library: Library;
  groups: readonly BotGroup[];
  onPatch(patch: Partial<Bot>): void;
  /** Saves pending edits now (routines run from the saved bot). */
  flush(): Promise<void>;
  onRestore(snapshot: Bot): void;
  onSetup(): void;
  /** Shows one of the bot's chats (a routine run). */
  onOpenChat(chatId: string): void;
}

interface BotPanelProps extends PanelProps {
  /** Open section (detail view), or null for the section list. */
  section: SectionId | null;
  onSection(section: SectionId | null): void;
  onClose(): void;
  /** The surface's compact layout; falls back to the window width. */
  compact?: boolean;
  /** The home indicator on phones. */
  bottomInset: number;
  hostHeader?: boolean;
}

/**
 * Bot settings as Paseo's list+detail (docs/design.md §9) in its compact form: a
 * section list, and a pushed detail page whose header carries a back arrow.
 */
export function BotPanel(props: BotPanelProps) {
  const { colors, bot, localHost, section, onSection, onClose, bottomInset } = props;
  const compact = useCompact(props.compact);
  const [query, setQuery] = useState("");
  const host = useBotHost(bot.hostId, localHost);
  const problems = botProblems(bot, host.isLocal);
  const open = section ? SECTIONS.find((entry) => entry.id === section && !entry.modal) : undefined;
  const [sheet, setSheet] = useState<SectionEntry | null>(null);
  const choose = (entry: SectionEntry) => (entry.modal ? setSheet(entry) : onSection(entry.id));

  if (open) {
    return (
      <View style={{ flex: 1, backgroundColor: colors.surface0 }}>
        {props.hostHeader ? null : <PanelHeader colors={colors} compact={compact} icon={open.icon} title={t(open.label)} subtitle="Bot Studio" onBack={() => onSection(null)} onClose={onClose} />}
        <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: 16, paddingTop: 24, paddingBottom: 32 + bottomInset }}>
          {renderSection(open.id, props)}
        </ScrollView>
      </View>
    );
  }

  const needle = query.trim().toLowerCase();
  const matches = needle
    ? SECTIONS.flatMap((entry) => {
        const rows = entry.rows.filter((row) => row.toLowerCase().includes(needle));
        const hit = rows.length > 0 || `${entry.label} ${entry.keywords}`.toLowerCase().includes(needle);
        return hit ? [{ entry, rows }] : [];
      })
    : [];

  return (
    <View style={{ flex: 1, backgroundColor: colors.surface0 }}>
      {props.hostHeader ? null : <PanelHeader colors={colors} compact={compact} icon="Bot" title={bot.name || t("Untitled bot")} subtitle="Bot Studio" onClose={onClose} />}
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingBottom: 24 + bottomInset }}>
        <View style={{ paddingHorizontal: 8, paddingTop: 8, gap: 8 }}>
          <SearchField colors={colors} value={query} onChangeText={setQuery} placeholder={t("Search settings")} />
          {problems.length > 0 ? <Alert colors={colors} variant="warning" title={t("Needs attention")} description={problems} /> : null}
        </View>
        {needle ? null : (
          <View style={{ padding: 12, gap: 10 }}>
            <View style={{ borderRadius: 16, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, padding: 14, flexDirection: "row", alignItems: "center", gap: 12 }}>
              <View style={{ width: 56, height: 56, flexShrink: 0, borderRadius: avatarRadius(bot.avatar.shape, 50), alignItems: "center", justifyContent: "center", backgroundColor: colors.surface0, borderWidth: 1, borderColor: colors.accent }}>
                <AvatarForPanel colors={colors} bot={bot} />
              </View>
              <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                <Text numberOfLines={1} style={{ fontSize: ui(17), fontWeight: "600", letterSpacing: -0.2, color: colors.foreground }}>{bot.name || t("Untitled bot")}</Text>
                <Text numberOfLines={1} style={{ fontSize: ui(12), color: colors.foregroundMuted }}>{t(bot.title || "A Bot Chat member")}</Text>
                <View style={{ flexDirection: "row", gap: 6, flexWrap: "wrap" }}>
                  {bot.model ? <Badge colors={colors} label={bot.model.split("/").pop()!} /> : null}
                  {bot.modeId ? <Badge colors={colors} label={bot.modeId} /> : null}
                </View>
                <Button colors={colors} variant="outline" size="sm" label={t("Set up")} icon="Sparkles" onPress={props.onSetup} style={{ alignSelf: "flex-start", marginTop: 6 }} />
              </View>
            </View>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              {(["soul", "identity", "model", "permissions"] as const).map((id) => {
                const entry = SECTIONS.find((section) => section.id === id)!;
                return <QuickCard key={id} colors={colors} entry={entry} hint={t(QUICK_HINTS[id])} onPress={() => choose(entry)} />;
              })}
            </View>
          </View>
        )}
        {needle ? (
          <View style={{ paddingVertical: 8, paddingHorizontal: 12, gap: 2, borderRadius: 14 }}>
            {matches.map(({ entry, rows }) => (
              <SectionRow key={entry.id} colors={colors} compact={compact} entry={entry} hint={rows.map((row) => t(row)).join(", ")} onPress={() => choose(entry)} />
            ))}
            {matches.length === 0 ? (
              <Text style={{ fontSize: ui(14), color: colors.foregroundMuted, textAlign: "center", paddingVertical: 32 }}>{t("No settings match \"{{query}}\"", { query: query.trim() })}</Text>
            ) : null}
          </View>
        ) : (
          <View style={{ paddingHorizontal: 12, paddingBottom: 8, gap: 12 }}>
            {GROUPS.map((group) => (
              <View key={group.label} style={{ gap: 6 }}>
                <Text style={{ fontSize: ui(10), letterSpacing: 1, color: nativeTokens(colors).foregroundExtraMuted, paddingHorizontal: 4 }}>{t(group.label).toUpperCase()}</Text>
                <View style={{ borderRadius: 14, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, overflow: "hidden" }}>
                  {group.sections.map((entry) => (
                    <SectionRow key={entry.id} colors={colors} compact={compact} entry={entry} onPress={() => choose(entry)} />
                  ))}
                </View>
              </View>
            ))}
          </View>
        )}
      </ScrollView>
      {sheet ? (
        <Modal title={t(sheet.label)} open onOpenChange={(next) => !next && setSheet(null)}>
          <Modal.Content>{renderSection(sheet.id, props)}</Modal.Content>
        </Modal>
      ) : null}
    </View>
  );
}

function renderSection(id: SectionId, props: PanelProps): ReactNode {
  switch (id) {
    case "overview":
      return <OverviewSection {...props} />;
    case "identity":
      return <IdentitySection {...props} />;
    case "soul":
      return <SoulSection {...props} />;
    case "skills":
      return <SkillsSection {...props} />;
    case "playbooks":
      return <PlaybooksSection {...props} />;
    case "memory":
      return <MemorySection {...props} />;
    case "routines":
      return <RoutinesSection {...props} />;
    case "access":
      return <AccessSection {...props} />;
    case "model":
      return <ModelSection {...props} />;
    case "permissions":
      return <PermissionsSection {...props} />;
    case "history":
      return <HistorySection {...props} />;
    case "usage":
      return <UsageSection {...props} />;
  }
}

/**
 * Paseo's settings sidebar item (settings-screen.tsx sidebarStyles.item: 28 min height, 4/8
 * padding, radius 8, 16pt icon, muted 14pt label, surfaceSidebarHover on hover) with a
 * drill-in chevron when the detail replaces the list. Touch-sized (36) on compact.
 */
function SectionRow({ colors, compact, entry, hint, onPress }: { colors: Colors; compact: boolean; entry: SectionEntry; hint?: string; onPress(): void }) {
  const { hovered, hoverProps } = useHover();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t(entry.label)}
      onPress={onPress}
      {...hoverProps}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        minHeight: compact ? 48 : 46,
        paddingVertical: 8,
        paddingHorizontal: 12,
        backgroundColor: hovered || pressed ? colors.surface2 : "transparent",
      })}
    >
      <View style={{ width: 28, height: 28, borderRadius: 8, alignItems: "center", justifyContent: "center", backgroundColor: withAlpha(colors.accent, 0.1) }}>
        <Icon name={entry.icon} size={15} color={colors.accent} />
      </View>
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text numberOfLines={1} style={{ fontSize: ui(14), fontWeight: "500", color: colors.foreground }}>
          {t(entry.label)}
        </Text>
        {hint ? (
          <Text numberOfLines={1} style={{ fontSize: ui(11), color: colors.foregroundMuted }}>
            {hint}
          </Text>
        ) : null}
      </View>
      {entry.modal ? <Icon name="ArrowUpRight" size={14} color={colors.foregroundMuted} /> : <Icon name="ChevronRight" size={14} color={hovered ? colors.accent : colors.foregroundMuted} />}
    </Pressable>
  );
}

/**
 * One header row: the bot name on the list, a back arrow and the section title on a
 * detail page (BackHeader), and the close button. 36 high on desktop, 48 on compact;
 * the title is ScreenTitle (14pt, weight 300 desktop / 400 compact).
 */
function PanelHeader({ colors, compact, icon, title, subtitle, onBack, onClose }: { colors: Colors; compact: boolean; icon: string; title: string; subtitle: string; onBack?: () => void; onClose(): void }) {
  return (
    <View
      style={{
        height: compact ? 58 : 48,
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingLeft: onBack ? 4 : compact ? 16 : 12,
        paddingRight: compact ? 8 : 4,
        borderBottomWidth: 1,
        borderBottomColor: colors.border,
        backgroundColor: colors.surface0,
      }}
    >
      {onBack ? <HeaderButton colors={colors} compact={compact} icon="ArrowLeft" label={t("Back to bot settings")} iconSize={20} onPress={onBack} /> : null}
      <View style={{ width: 28, height: 28, borderRadius: 8, alignItems: "center", justifyContent: "center", backgroundColor: withAlpha(colors.accent, 0.1) }}>
        <Icon name={icon} size={15} color={colors.accent} />
      </View>
      <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
        <Text numberOfLines={1} style={{ fontSize: ui(14), fontWeight: "600", color: colors.foreground }}>
          {title}
        </Text>
        <Text numberOfLines={1} style={{ fontSize: ui(10), letterSpacing: 0.7, color: colors.foregroundMuted }}>{subtitle.toUpperCase()}</Text>
      </View>
      <HeaderButton colors={colors} compact={compact} icon="X" label={t("Close bot settings")} iconSize={18} onPress={onClose} />
    </View>
  );
}

/** Header control: 34 box on desktop, 32 on compact; interactionHighlight on hover and press. */
function HeaderButton({ colors, compact, icon, label, iconSize, onPress }: { colors: Colors; compact: boolean; icon: string; label: string; iconSize: number; onPress(): void }) {
  const { hovered, hoverProps } = useHover();
  const box = compact ? 32 : 34;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      {...tooltip(label, "bottom")}
      hitSlop={8}
      onPress={onPress}
      {...hoverProps}
      style={({ pressed }) => ({
        width: box,
        height: box,
        borderRadius: 8,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: hovered || pressed ? nativeTokens(colors).interactionHighlight : "transparent",
      })}
    >
      <Icon name={icon} size={iconSize} color={hovered ? colors.foreground : colors.foregroundMuted} />
    </Pressable>
  );
}
