import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import type { LayoutRectangle } from "react-native";
import { modeAppliesToAgent, TEAM_CONTEXT_METADATA, type Bot, type Library } from "../../shared/bot";
import { startBotChat, syncBotWorkspaceTitle } from "../../shared/chat";
import { ensureBotHomeRpc, mountRpc, setAgentModeRpc, systemPromptRpc } from "../../shared/rpc";
import type { Selection } from "../BotSidebar";
import { ChatPane, type OutgoingMessage } from "../ChatPane";
import { useBotHost, type LocalHost } from "../data";
import { t } from "../i18n";
import { claimAutomaticChat, retryAutomaticChat } from "../screen-navigation";
import { errorText } from "../native";
import type { MenuEntry } from "../ui/Menu";
import { newMessageId } from "../sent-attachments";
import { useChat } from "../useChat";
import { newUuid } from "../../shared/uuid";
import { useDraftStore } from "../chat/composer/drafts";
import { composerDraftKey } from "../chat/composer/logic";
import { beginDraftCreation } from "../chat/composer/draft-creation";

type Colors = PluginTheme["colors"];

interface SelectedChatProps {
  colors: Colors;
  bot: Bot;
  library: Library;
  selection: Selection;
  selectionIdentity: string;
  /** The team tab in view; AdminBot uses it for bots it creates and shows it in its chat. */
  team: { id: string; name: string } | null;
  localHost: LocalHost;
  panelOpen: boolean;
  layout: PluginScreenProps["layout"];
  bottomInset: number;
  typeVersion: number;
  processExpanded?: boolean;
  onBack?(): void;
  onBotMenu(anchor: LayoutRectangle | null, extra?: { title?: string; entries: MenuEntry[] }): void;
  onTogglePanel(): void;
  onStarted(chatId: string): void;
  onOpenChat(chatId: string): void;
  onOpenBotChat?(botId: string, chatId: string): void;
}

export function SelectedChat({ colors, bot, library, selection, selectionIdentity, team, localHost, panelOpen, layout, bottomInset, typeVersion, processExpanded = false, onBack, onBotMenu, onTogglePanel, onStarted, onOpenChat, onOpenBotChat }: SelectedChatProps) {
  const host = useBotHost(bot.hostId, localHost);
  const chat = useChat(host.api, selection.chatId, host.isLocal);
  const ensureHome = useRpc(ensureBotHomeRpc);
  const compose = useRpc(systemPromptRpc);
  const mountServers = useRpc(mountRpc);
  const setMode = useRpc(setAgentModeRpc);
  const queryClient = useQueryClient();
  const toast = useToast();
  const composerDrafts = useDraftStore();
  const syncedMode = useRef<string | null>(null);
  const teamSync = useRef({ version: 0, chain: Promise.resolve() });

  const start = async (message: OutgoingMessage, title?: string) => {
    if (!host.api) throw new Error(`${host.label} is offline.`);
    const release = beginDraftCreation(composerDrafts, composerDraftKey(host.key, bot.id, null));
    try {
      // The bot's folder holds its memory and skills even when it works elsewhere.
      const home = await ensureHome({ botId: bot.id });
      const placement = bot.cwd ? { path: bot.cwd, projectRoot: null } : { path: home.path, projectRoot: home.root };
      const { systemPrompt } = await compose({ bot, local: host.isLocal, message: message.text });
      // The plugin's tools and connected apps go through this host's relay, so only bots here get them.
      const agentId = newUuid();
      const plugin = host.isLocal ? await mountServers({ botId: bot.id, agentId }) : {};
      const id = await startBotChat(host.api, {
        bot,
        library,
        ...(host.isLocal ? { agentId } : {}),
        plugin,
        placement,
        prompt: message.text,
        title,
        systemPrompt,
        ...(bot.isAdmin && team ? { metadata: { [TEAM_CONTEXT_METADATA]: team.id } } : {}),
        images: message.images,
        attachments: message.attachments,
        clientMessageId: message.messageId,
      });
      await queryClient.invalidateQueries({ queryKey: ["paseo-bot-chat", "chats", host.key, bot.id] });
      onStarted(id);
    } finally {
      release();
    }
  };

  // Keep the chat's team context current when the user switches team tabs.
  useEffect(() => {
    if (!host.api || !bot.isAdmin || !selection.chatId) return;
    const api = host.api;
    const chatId = selection.chatId;
    const version = ++teamSync.current.version;
    const teamId = team?.id ?? null;
    teamSync.current.chain = teamSync.current.chain.then(async () => {
      if (teamSync.current.version !== version) return;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await api.agents.ref(chatId).setMetadata({ [TEAM_CONTEXT_METADATA]: teamId });
          return;
        } catch {
          if (teamSync.current.version !== version) return;
          if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 400));
        }
      }
    }).catch(() => {});
  }, [bot.isAdmin, host.api, selection.chatId, team?.id]);

  // Keep the bot's workspace named after the bot.
  useEffect(() => {
    if (!host.api || bot.cwd || !bot.name.trim()) return;
    const api = host.api;
    const timer = setTimeout(() => {
      void ensureHome({ botId: bot.id })
        .then((home) => syncBotWorkspaceTitle(api, bot, { path: home.path, projectRoot: home.root }))
        .catch(() => {});
    }, 1000);
    return () => clearTimeout(timer);
    // Only the name matters here.
  }, [bot.name, host.api]);

  // Bot settings are the source of truth: move an already-open chat onto its current mode.
  useEffect(() => {
    const current = chat.agent?.currentModeId;
    const desired = bot.modeId;
    if (!host.isLocal || !selection.chatId || !desired || !modeAppliesToAgent(chat.agent, bot) || current === undefined || current === desired) return;
    const key = `${selection.chatId}:${desired}`;
    if (syncedMode.current === key) return;
    syncedMode.current = key;
    void setMode({ agentId: selection.chatId, modeId: desired })
      .then((result) => {
        if (result.ok) return;
        syncedMode.current = null;
        toast.error(t("{{name}} permission mode didn't refresh: {{error}}", { name: bot.name, error: result.error ?? t("Unknown error") }));
      })
      .catch((error: unknown) => {
        syncedMode.current = null;
        toast.error(t("{{name}} permission mode didn't refresh: {{error}}", { name: bot.name, error: errorText(error) }));
      });
  }, [bot.modeId, bot.name, chat.agent?.currentModeId, host.isLocal, selection.chatId, setMode, toast]);

  // "Set up with the bot" opens a new chat that sends its first message straight away.
  const autoStartedSelection = useRef<string | null>(null);
  useEffect(() => {
    if (selection.chatId !== null || !selection.prompt || autoStartedSelection.current === selectionIdentity || !host.api) return;
    autoStartedSelection.current = selectionIdentity;
    if (!claimAutomaticChat(selectionIdentity)) return;
    start({ text: selection.prompt, messageId: newMessageId(), images: [], attachments: [] }, selection.title).catch((error: unknown) => {
      retryAutomaticChat(selectionIdentity);
      toast.error(t("Couldn't start: {{error}}", { error: errorText(error) }));
    });
  }, [host.api, selection, selectionIdentity]);

  return (
    <ChatPane
      colors={colors}
      bot={bot}
      host={host}
      chat={chat}
      chatId={selection.chatId}
      panelOpen={panelOpen}
      layout={layout}
      bottomInset={bottomInset}
      typeVersion={typeVersion}
      teamBadge={bot.isAdmin ? (team ? t("Team: {{name}}", { name: team.name }) : t("No team")) : null}
      processExpanded={processExpanded}
      onBack={onBack}
      onBotMenu={onBotMenu}
      onTogglePanel={onTogglePanel}
      onStart={start}
      onOpenChat={onOpenChat}
      onOpenBotChat={onOpenBotChat}
    />
  );
}
