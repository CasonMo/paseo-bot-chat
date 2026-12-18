import type { QueryClient } from "@tanstack/react-query";
import type { PluginOpenScreenInput, PluginScreenProps } from "@getpaseo/plugin/client";
import { copyText, type useToast } from "@getpaseo/plugin/client/ui";
import type { LayoutRectangle } from "react-native";
import { presetFromBot, type Bot, type BotListUi, type BotSettingsValues } from "../../shared/bot";
import { displayTitle } from "../../shared/chat";
import { chatTranscript } from "../../shared/transcript";
import { moveKey } from "../../shared/sidebar";
import { botMenuEntries, chatMenuEntries } from "../BotDialogs";
import type { PaseoAgent } from "../paseo";
import type { useHostResolver } from "../data";
import { t } from "../i18n";
import { confirmDialog, errorText } from "../native";
import { fullTimeline } from "../useChat";
import type { SectionId } from "../panel/BotPanel";
import type { ChatMenuContext, MenuSource, Selection } from "../sidebar/types";
import type { MenuEntry, useMenu } from "../ui/Menu";

type Commit = (mutate: (values: BotSettingsValues) => BotSettingsValues) => Promise<boolean>;
type Menu = ReturnType<typeof useMenu>;
type Toast = ReturnType<typeof useToast>;
type ResolveHost = ReturnType<typeof useHostResolver>;

interface BotMenusInput {
  listUi: BotListUi;
  archivedCount: number;
  selection: Selection | null;
  selectionRef: { current: string | null };
  selectionKey: string;
  menu: Menu;
  toast: Toast;
  queryClient: QueryClient;
  resolveHost: ResolveHost;
  navigation: PluginScreenProps["navigation"] | undefined;
  openScreen?: (input: PluginOpenScreenInput) => void;
  updateUi: (mutate: (current: BotListUi) => BotListUi) => void;
  updateBot: (botId: string, patch: Partial<Bot>, recordHistory?: boolean) => Promise<boolean>;
  flush: () => Promise<void>;
  commit: Commit;
  openPanel: (bot: Bot, section: SectionId | null, chatId?: string | null) => void;
  onTeamMap(): void;
  setRenaming: (bot: Bot | null) => void;
  setExporting: (bot: Bot | null) => void;
  setSelection: (selection: Selection | null) => void;
  remove: (bot: Bot) => Promise<void>;
  moveBot: (bot: Bot, delta: -1 | 1) => (() => void) | undefined;
  duplicate: (bot: Bot) => Promise<void>;
  copy: (text: string, done: string) => void;
}

/** Bot, chat and list menus. Kept out of the surface so their growth stays local. */
export function createBotMenus(input: BotMenusInput) {
  const { listUi, archivedCount, selection, selectionRef, selectionKey, menu, toast, queryClient, resolveHost, navigation, openScreen, updateUi, updateBot, flush, commit, openPanel, onTeamMap, setRenaming, setExporting, setSelection, remove, moveBot, duplicate, copy } = input;

  const openBotMenu = (bot: Bot, anchor: LayoutRectangle, source: MenuSource, extra?: { title?: string; entries: MenuEntry[] }) => {
    const botHost = resolveHost(bot.hostId);
    const chats = queryClient.getQueriesData<PaseoAgent[]>({ queryKey: ["paseo-bot-chat", "chats", botHost.key, bot.id] }).flatMap(([, data]) => data ?? []);
    const workspaceId = chats.find((chat) => chat.workspaceId)?.workspaceId;
    const openWorkspace = navigation?.openWorkspace;
    const entries = botMenuEntries({
      bot,
      onOpenInPaseo: openWorkspace && workspaceId && botHost.online ? () => openWorkspace({ workspaceId, serverId: botHost.key }) : undefined,
      onOpenSettings: () => openPanel(bot, null),
      onTogglePin: () => void updateBot(bot.id, { pinned: !bot.pinned }),
      onMoveUp: moveBot(bot, -1),
      onMoveDown: moveBot(bot, 1),
      onRename: () => setRenaming(bot),
      onDuplicate: () => duplicate(bot).catch((error: unknown) => toast.error(t("Couldn't duplicate: {{error}}", { error: errorText(error) }))),
      onExport: () => setExporting(bot),
      onCopyId: () => copy(bot.id, t("Bot ID copied")),
      onSaveAsPreset: () =>
        void flush()
          .then(() => commit((values) => ({ ...values, presets: [...(values.presets ?? []), presetFromBot(values.bots.find((entry) => entry.id === bot.id) ?? bot)] })))
          .then((saved) => saved && toast.show(t("Saved {{name}} as a preset. It's under New bot.", { name: bot.name }), { variant: "success" })),
      onToggleArchive: () => void updateBot(bot.id, { archived: !bot.archived }),
      onDelete: async () => {
        const confirmed = await confirmDialog({
          title: t("Delete bot?"),
          message: t("Delete \"{{name}}\"?\n\nAll its chats are archived.", { name: bot.name }),
          confirmLabel: t("Delete"),
          cancelLabel: t("Cancel"),
          destructive: true,
        });
        if (confirmed) await remove(bot);
      },
    });
    menu.open({
      anchor,
      align: source === "kebab" ? "end" : "start",
      width: 220,
      title: extra?.title ?? t("Bot actions"),
      entries: extra?.entries.length ? [...extra.entries, { kind: "separator" }, ...entries] : entries,
    });
  };

  const openChatMenu = (bot: Bot, chat: PaseoAgent, anchor: LayoutRectangle, source: MenuSource, context: ChatMenuContext) => {
    const botHost = resolveHost(bot.hostId);
    const move = (delta: -1 | 1) => {
      const order = moveKey(context.siblings, chat.id, delta);
      return order ? () => updateUi((current) => ({ ...current, chatOrder: { ...current.chatOrder, [bot.id]: order } })) : undefined;
    };
    const unpin = (current: BotListUi) => ({ ...current, pinnedChats: current.pinnedChats.filter((pin) => pin.chatId !== chat.id) });
    const openAgent = navigation?.openAgent;
    menu.open({
      anchor,
      align: source === "kebab" ? "end" : "start",
      width: 260,
      title: t("Chat actions"),
      entries: chatMenuEntries({
        pinned: context.pinned,
        onCopyPath: () => (chat.cwd ? copy(chat.cwd, t("Path copied")) : toast.error(t("Chat path not available"))),
        onCopyId: () => copy(chat.id, t("Chat ID copied")),
        onCopyTranscript: async () => {
          if (!botHost.api) {
            toast.error(t("Host is not connected"));
            return;
          }
          try {
            const entries = await fullTimeline(botHost.api, chat.id);
            await copyText(chatTranscript({ title: displayTitle(chat.title), botName: bot.name, entries, exportedAt: new Date() }));
            toast.show(t("Transcript copied"), { variant: "success" });
          } catch (error) {
            toast.error(t("Couldn't copy the transcript: {{error}}", { error: errorText(error) }));
          }
        },
        onTogglePin: () =>
          updateUi((current) =>
            context.pinned ? unpin(current) : { ...current, pinnedChats: [...current.pinnedChats, { botId: bot.id, chatId: chat.id }] },
          ),
        move: context.pinned || listUi.chatSort !== "manual" ? null : { up: move(-1), down: move(1) },
        onOpenInPaseo: openAgent && botHost.online ? () => openAgent({ agentId: chat.id, serverId: botHost.key }) : undefined,
        onArchive: async () => {
          if (!botHost.api) {
            toast.error(t("Host is not connected"));
            return;
          }
          try {
            await botHost.api.agents.ref(chat.id).archive();
            if (selection?.chatId === chat.id && selectionRef.current === selectionKey) setSelection({ botId: bot.id, chatId: null });
            if (context.pinned) updateUi(unpin);
            await queryClient.invalidateQueries({ queryKey: ["paseo-bot-chat", "chats", botHost.key, bot.id] });
          } catch (error) {
            toast.error(t("Failed to archive chat: {{error}}", { error: errorText(error) }));
          }
        },
      }),
    });
  };

  const openDisplayMenu = (anchor: LayoutRectangle) => {
    menu.open({
      anchor,
      align: "end",
      width: 232,
      title: t("Bots"),
      entries: [
        {
          label: t("Archived bots"),
          trailing: listUi.showArchived ? t("Shown") : archivedCount ? t("Hidden ({{count}})", { count: archivedCount }) : t("Hidden"),
          onSelect: () => updateUi((current) => ({ ...current, showArchived: !current.showArchived })),
        },
        {
          label: t("Chat order"),
          trailing: listUi.chatSort === "manual" ? t("Manual") : t("Last activity"),
          onSelect: () => updateUi((current) => ({ ...current, chatSort: current.chatSort === "manual" ? "activity" : "manual" })),
        },
        { label: t("Team map"), icon: "Network", onSelect: onTeamMap },
        ...(openScreen ? [{ kind: "separator" as const }, { label: t("Manage routines"), icon: "Clock", onSelect: () => openScreen({ screenId: "bot-routines" }) }] : []),
      ],
    });
  };

  return { openBotMenu, openChatMenu, openDisplayMenu };
}
