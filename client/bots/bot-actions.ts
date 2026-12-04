import { copyText, type useToast } from "@getpaseo/plugin/client/ui";
import { newBotId, type Bot, type BotGroup, type BotListUi, type BotSettingsValues } from "../../shared/bot";
import type { TeamTab } from "../../shared/groups";
import { withoutBot } from "../../shared/groups";
import { randomSeed } from "../../shared/random";
import { listAllBotAgents } from "../chat-directory";
import type { BotHost } from "../data";
import { confirmDialog, errorText } from "../native";
import { t } from "../i18n";
import type { SectionId } from "../panel/BotPanel";
import type { Selection } from "../sidebar/types";

type Commit = (mutate: (values: BotSettingsValues) => BotSettingsValues) => Promise<boolean>;
type Toast = ReturnType<typeof useToast>;

interface BotActionsInput {
  listed: readonly Bot[];
  openTab: TeamTab | null;
  selection: Selection | null;
  routed: boolean;
  commit: Commit;
  flush: () => Promise<void>;
  exportBot: (input: { bot: Bot; includeMemory: boolean }) => Promise<{ json: string }>;
  importBot: (input: { botId: string; json: string }) => Promise<{ bot: Bot }>;
  resolveHost: (hostId: string | null) => BotHost;
  updateUi: (mutate: (current: BotListUi) => BotListUi) => void;
  openPanel: (bot: Bot, section: SectionId | null, chatId?: string | null) => void;
  select: (next: Selection, nextPanel?: { open: boolean; section: SectionId | null }) => void;
  setPanel: (panel: { open: boolean; section: SectionId | null }) => void;
  setSelection: (selection: Selection | null) => void;
  toast: Toast;
}

/** Create, duplicate, reorder and delete bots and teams. */
export function createBotActions({ listed, openTab, selection, routed, commit, flush, exportBot, importBot, resolveHost, updateUi, openPanel, select, setPanel, setSelection, toast }: BotActionsInput) {
  /** Saves a new bot and opens it with its settings. */
  const addBot = async (bot: Bot, section: SectionId = "identity") => {
    const saved = await commit((values) => ({ ...values, bots: [...values.bots, bot] }));
    if (saved) {
      if (routed) openPanel(bot, section);
      else {
        select({ botId: bot.id, chatId: null }, { open: true, section });
        setPanel({ open: true, section });
      }
    }
  };

  const duplicate = async (bot: Bot) => {
    await flush();
    const { json } = await exportBot({ bot, includeMemory: false });
    const { bot: copy } = await importBot({ botId: newBotId(), json });
    // Same library items as the original; the copy's own file only carries redacted server settings.
    await addBot({
      ...copy,
      isAdmin: false,
      name: `${bot.name} copy`,
      hostId: bot.hostId,
      cwd: bot.cwd,
      alwaysAllow: bot.alwaysAllow,
      skillIds: bot.skillIds,
      mcpServerIds: bot.mcpServerIds,
      avatar: { ...bot.avatar, seed: randomSeed() },
    });
  };

  const remove = async (bot: Bot) => {
    if (bot.isAdmin) {
      toast.error(t("The global admin can't be deleted."));
      return;
    }
    const host = resolveHost(bot.hostId);
    if (!host.api) {
      toast.error(t("Host is not connected"));
      return;
    }
    try {
      const chats = await listAllBotAgents(host.api, bot.id);
      await Promise.all(chats.map((chat) => host.api!.agents.ref(chat.id).archive()));
    } catch (error) {
      toast.error(t("Failed to archive the bot's chats: {{error}}", { error: errorText(error) }));
      return;
    }
    const ok = await commit((values) => ({
      ...values,
      bots: values.bots.filter((entry) => entry.id !== bot.id),
      history: values.history.filter((entry) => entry.botId !== bot.id),
      bookmarks: values.bookmarks?.filter((entry) => entry.botId !== bot.id),
      groups: withoutBot(values.groups ?? [], bot.id, new Date().toISOString()),
    }));
    if (!ok) return;
    if (selection?.botId === bot.id) setSelection(null);
    updateUi((current) => {
      const { [bot.id]: _order, ...chatOrder } = current.chatOrder;
      return {
        ...current,
        collapsed: current.collapsed.filter((id) => id !== bot.id),
        expandedBots: current.expandedBots.filter((id) => id !== bot.id),
        pinnedChats: current.pinnedChats.filter((pin) => pin.botId !== bot.id),
        chatOrder,
      };
    });
  };

  /**
   * Swaps a bot with its neighbour as the list shows it: on a team's tab within the team,
   * whose Chief of Staff stays first; otherwise among the listed bots, where pinned and
   * unpinned bots keep their own runs.
   */
  const moveBot = (bot: Bot, delta: -1 | 1): (() => void) | undefined => {
    const shown = openTab?.bots ?? listed;
    const index = shown.findIndex((entry) => entry.id === bot.id);
    const neighbour = shown[index + delta];
    if (index === -1 || !neighbour) return undefined;
    const swap = (ids: readonly string[]) => ids.map((id) => (id === bot.id ? neighbour.id : id === neighbour.id ? bot.id : id));
    const group = openTab?.group;
    if (group) {
      if (bot.id === group.leadId || neighbour.id === group.leadId) return undefined;
      return () =>
        void commit((values) => ({
          ...values,
          groups: (values.groups ?? []).map((entry) => (entry.id === group.id ? { ...entry, memberIds: swap(entry.memberIds), updatedAt: new Date().toISOString() } : entry)),
        }));
    }
    if (neighbour.pinned !== bot.pinned) return undefined;
    return () =>
      void commit((values) => {
        const order = swap(values.bots.map((entry) => entry.id));
        return { ...values, bots: order.map((id) => values.bots.find((entry) => entry.id === id)!) };
      });
  };

  const copy = (text: string, done: string) =>
    void copyText(text)
      .then(() => toast.show(done, { variant: "success" }))
      .catch(() => toast.error(t("Unable to copy")));

  const deleteTeam = async (group: BotGroup) => {
    const confirmed = await confirmDialog({ title: t("Delete team?"), message: t("Delete the \"{{name}}\" team? Its bots stay, without a team.", { name: group.name }), confirmLabel: t("Delete"), cancelLabel: t("Cancel"), destructive: true });
    if (!confirmed) return false;
    await commit((values) => ({ ...values, groups: (values.groups ?? []).filter((entry) => entry.id !== group.id) }));
    return true;
  };

  return { addBot, duplicate, remove, moveBot, copy, deleteTeam };
}
