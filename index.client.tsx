import { queuedDelivery } from "./shared/message-delivery";
import type { PluginClientContext, PluginScreenProps } from "@getpaseo/plugin/client";
import { useEffect, type ReactNode } from "react";
import { View } from "react-native";
import { z } from "zod";
import { BotsSurface } from "./client/BotsSurface";
import { BOT_SCREENS, resolveBotScreen, roomScreen } from "./client/screen-navigation";
import { NativeConnectCard } from "./client/chat/stream/ConnectCard";
import { ProposalCard } from "./client/chat/stream/ProposalCard";
import { RoutineRunCard } from "./client/chat/stream/RoutineRunCard";
import { InteractionCard } from "./client/chat/stream/InteractionCard";
import { InteractionRecovery } from "./client/chat/stream/InteractionRecovery";
import { INTERACTION_CARD, InteractionIdSchema, InteractionSchema, interactionIdOf } from "./shared/interaction";
import { HandoffCard } from "./client/chat/stream/HandoffCard";
import { HANDOFF_CARD, HandoffCardSchema } from "./shared/handoff";
import { TASK_RUN_CARD, TaskRunCardSchema } from "./shared/group-tasks";
import { TaskRunCard } from "./client/chat/stream/TaskRunCard";
import { GROUP_RELAY_STOP_CARD, GroupRelayStopSchema } from "./shared/group-chat";
import { RelayStopNotice } from "./client/chat/stream/RelayStopNotice";
import { requestIntent } from "./client/intent";
import { RoutinesScreen } from "./client/RoutinesScreen";
import { BOT_TEAM_SIDEBAR_ICON, PaseoBotTeamSidebar } from "./client/PaseoSidebar";
import { BackBar } from "./client/library/parts";
import { useTypeScale } from "./client/typography";
import { installTooltips } from "./client/ui/Tooltip";
import { AppI18n, screenTitle, t } from "./client/i18n";
import { appSignIns } from "./shared/apps";
import { BOT_LABEL } from "./shared/bot";
import { proposalIdOf } from "./shared/proposals";
import { APP_SIGN_IN_CARD, AppSignInSchema, helloRpc, ROUTINE_RUN_CARD, RoutineRunCardSchema } from "./shared/rpc";
import { LEARN_COMMAND, learnPrompt } from "./shared/skills";

/** The plugin's screen, under the id of the sidebar item it replaced so saved links still open it. */
const BOTS_SCREEN = "bots";

function BotsPage({ props, title, onBack, children }: { props: PluginScreenProps; title: string; onBack(): void; children: ReactNode }) {
  useTypeScale();
  return <AppI18n><BotsPageFrame colors={props.theme.colors} title={title} onBack={onBack}>{children}</BotsPageFrame></AppI18n>;
}

function BotsPageFrame({ colors, title, onBack, children }: { colors: PluginScreenProps["theme"]["colors"]; title: string; onBack(): void; children: ReactNode }) {
  return <View style={{ flex: 1, backgroundColor: colors.surface0 }}><BackBar colors={colors} title={t(title)} backLabel={t("Back to Bot Chat")} onBack={onBack} />{children}</View>;
}

function registerBotScreen(client: PluginClientContext, definition: typeof BOT_SCREENS[number]) {
  const { id, title } = definition;
  function BotScreenPage(props: PluginScreenProps) {
    const screen = resolveBotScreen(id, props.params);
    return <BotsSurface key={`${props.host.id}:${screen}`} {...props} screen={screen} openScreen={(input) => client.openScreen(input)} />;
  }
  client.addScreen({
    id,
    title: (params) => resolveBotScreen(id, params) === "bots" ? screenTitle("Bot Chat") : params.title || screenTitle(title),
    Component: BotScreenPage,
  });
}

export default function contribute(client: PluginClientContext) {
  // Hands the daemon side its Paseo API so bot routines can run.
  void client.rpc(helloRpc, { locale: client.i18n?.locale }).catch(() => {});
  const removeTooltips = installTooltips();
  for (const screen of BOT_SCREENS) {
    registerBotScreen(client, screen);
  }
  client.addSidebarHeaderItem({ id: "bots", title: screenTitle("Bot Chat"), Component: PaseoBotTeamSidebar });
  const backToBots = () => client.openScreen({ screenId: BOTS_SCREEN });
  // Existing open tabs/bookmarks from the removed settings page return to Bots.
  function PreviousSettingsRoute() {
    useEffect(() => { void backToBots(); }, []);
    return null;
  }
  client.addScreen({ id: "bot-preferences", title: "Bot Chat", Component: PreviousSettingsRoute });
  client.addScreen({ id: "bot-routines", title: "Bot Chat", Component: (props) => <BotsPage props={props} title="Routines" onBack={backToBots}><RoutinesScreen {...props} openScreen={(input) => client.openScreen(input)} /></BotsPage> });
  client.addCommandCenterItem({
    id: "open-bots",
    title: screenTitle("Open Bot Chat"),
    icon: BOT_TEAM_SIDEBAR_ICON,
    keywords: ["bot", "assistant", "persona"],
    context: "global",
    onSelect({ openScreen }) {
      openScreen({ screenId: BOTS_SCREEN, params: { resume: "1" } });
    },
  });
  client.addCommandCenterItem({
    id: "new-bot",
    title: screenTitle("New bot"),
    icon: "Plus",
    keywords: ["bot", "create", "assistant"],
    context: "global",
    onSelect({ openScreen }) {
      requestIntent({ kind: "new-bot" });
      openScreen({ screenId: BOTS_SCREEN });
    },
  });
  // Bot chats opened in Paseo's own agent view get the same /learn and skill cards.
  client.addSlashCommand({
    ...LEARN_COMMAND,
    context: "agent",
    async onSubmit({ agent, args, paseo }) {
      if (!agent.labels[BOT_LABEL]) throw new Error("/learn works in bot chats.");
      await paseo.agents.ref(agent.id).send(learnPrompt(args), queuedDelivery());
    },
  });
  client.addTimelineTransformer({
    id: "proposals",
    query: { itemType: "tool_call" },
    transform({ item }) {
      const proposalId = proposalIdOf(item);
      return proposalId ? { items: [{ type: "plugin", kind: "proposal", version: 1, data: { proposalId } }] } : undefined;
    },
  });
  client.addTimelineRenderer({
    kind: "proposal",
    version: 1,
    schema: z.object({ proposalId: z.string() }),
    Component: ({ item, theme, layout }) => <AppI18n><ProposalCard colors={theme.colors} compact={layout.compact} proposalId={item.data.proposalId} /></AppI18n>,
  });
  // A bot's request to connect an app, in Paseo's view too.
  client.addTimelineTransformer({
    id: "app-sign-ins",
    query: { itemType: "tool_call" },
    transform({ item }) {
      const signIns = appSignIns(item);
      return signIns.length ? { items: signIns.map((data) => ({ type: "plugin", ...APP_SIGN_IN_CARD, data })) } : undefined;
    },
  });
  client.addTimelineRenderer({
    ...APP_SIGN_IN_CARD,
    schema: AppSignInSchema,
    Component: ({ item, agentId, timestamp, theme }) => <AppI18n><NativeConnectCard colors={theme.colors} signIn={item.data} since={timestamp.getTime()} agentId={agentId} /></AppI18n>,
  });
  // A routine's results chat opened in Paseo's view shows its run cards too (no navigation there).
  client.addTimelineRenderer({
    ...ROUTINE_RUN_CARD,
    schema: RoutineRunCardSchema,
    Component: ({ item, theme }) => <AppI18n><RoutineRunCard colors={theme.colors} card={item.data} /></AppI18n>,
  });
  client.addTimelineRenderer({
    ...INTERACTION_CARD,
    schema: InteractionSchema,
    Component: ({ item, theme, layout }) => <AppI18n><InteractionCard colors={theme.colors} compact={layout.compact} initial={item.data} /></AppI18n>,
  });
  client.addTimelineTransformer({ id: "interactive-card-recovery", query: { itemType: "tool_call" }, transform({ item }) {
    const id = interactionIdOf(item);
    return id ? { items: [{ type: "plugin", kind: "interaction-reference", version: 1, data: { id } }] } : undefined;
  } });
  client.addTimelineRenderer({ kind: "interaction-reference", version: 1, schema: z.object({ id: InteractionIdSchema }), Component: ({ item, agentId }) => <AppI18n><InteractionRecovery id={item.data.id} agentId={agentId} /></AppI18n> });
  client.addTimelineRenderer({
    ...HANDOFF_CARD,
    schema: HandoffCardSchema,
    Component: ({ item, theme, layout }) => <AppI18n><HandoffCard colors={theme.colors} compact={layout.compact} card={item.data} onOpenChat={(botId, chatId) => client.openScreen({ screenId: "bot-chat", params: { botId, chatId } })} /></AppI18n>,
  });
  client.addTimelineRenderer({
    ...TASK_RUN_CARD,
    schema: TaskRunCardSchema,
    Component: ({ item, theme }) => <AppI18n><TaskRunCard colors={theme.colors} card={item.data} onOpen={() => client.openScreen(roomScreen(item.data.roomId, item.data.threadId, item.data.title))} /></AppI18n>,
  });
  client.addTimelineRenderer({
    ...GROUP_RELAY_STOP_CARD,
    schema: GroupRelayStopSchema,
    Component: ({ item, theme }) => <AppI18n><RelayStopNotice colors={theme.colors} notice={item.data} /></AppI18n>,
  });
  return removeTooltips;
}
