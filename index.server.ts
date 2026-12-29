import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { ensureBotHome, ensureBotsHome, migrateRenamedPluginData, migrateRenamedPluginSettings } from "./server/bot-home";
import { setAgentMode } from "./server/agent-mode";
import { syncBotAgentConfig } from "./server/agent-config";
import { importFromPaseoBots } from "./server/legacy-import";
import { turnEnded, turnStarted } from "./server/activity";
import { CommandAllowlist } from "./server/commands";
import { MemoryJournal } from "./server/journal";
import { deleteLogDay, listLogDays, listMemory, readLogDay, readMemory } from "./server/memory";
import { systemPrompt } from "./server/prompt";
import { RoutineScheduler } from "./server/scheduler";
import { exportBot, exportTeam, importBot, importTeam } from "./server/share";
import { deleteSkill, importSkills, migrateBotSkills, readSkill, writeSkill } from "./server/library";
import { probeMcpServer } from "./server/mcp-probe";
import { mcpSources } from "./server/mcp-sources";
import { McpOAuth } from "./server/mcp-oauth";
import { McpOAuthProxy } from "./server/mcp-oauth-proxy";
import { registerMcpOAuthLifecycle } from "./server/mcp-oauth-lifecycle";
import { mcpOAuthCancelRpc, mcpOAuthDisconnectRpc, mcpOAuthFinishRpc, mcpOAuthStartRpc, mcpOAuthStatusRpc } from "./shared/mcp-oauth";
import { accounts, appTools, catalog, connect, disconnect, removeKey, renameAccount, startLogin, cancelLogin, status as appsStatus } from "./server/composio";
import { BotsHost } from "./server/host";
import { ChannelManager } from "./server/channel-manager";
import { registerInteractions } from "./server/interactions";
import { registerHandoffs } from "./server/handoffs";
import { connectSchedulerHost } from "./server/connection";
import { Relay } from "./server/relay";
import { acceptProposal, dismissProposal, getProposal, prepareProposal, registerProposalNotifications } from "./server/proposals";
import { clearRoomTasks, createGroupTask, deleteGroupTask, listGroupTasks, startGroupTask, unassignBotTasks, updateGroupTask } from "./server/group-tasks";
import { TaskDispatcher } from "./server/task-dispatch";
import { listAgentContexts, saveAgentContexts } from "./server/agent-contexts";
import { putChatQueue, watchChatQueue } from "./server/chat-queue";
import { BOT_TOOLS } from "./server/tools";
import { saveUpload } from "./server/uploads";
import { botSettings, EMPTY_LIBRARY, type Bot, type GroupChat } from "./shared/bot";
import { shellCommand } from "./shared/commands";
import { getLocale, reportInitialLocale } from "./server/i18n";
import { channelRemoveRpc, channelSaveRpc, channelStatusRpc, channelTestRpc } from "./shared/channels";
import {
  jevDebugConfirmRpc,
  jevDebugRpc,
  jevDebugWatchRpc,
  jevRemoveRpc,
  jevRouteRpc,
  jevStatusRpc,
  jevSaveRpc,
  jevModeRpc,
} from "./shared/room-routing";
import { confirmJevDebug, jevStatus, removeJevKey, routeWithJev, saveJevKey, setJevDebug, setJevMode, watchJevDebug } from "./server/jev";
import {
  confirmRecommendationGateway,
  recommendationStatus,
  recommendationTurnStarted,
  removeRecommendationCustom,
  saveRecommendationCustom,
  setRecommendationEnabled,
  setRecommendationSource,
  watchRecommendations,
} from "./server/recommendations";
import {
  recommendationConfirmRpc,
  recommendationCustomRemoveRpc,
  recommendationCustomSaveRpc,
  recommendationEnabledRpc,
  recommendationSourceRpc,
  recommendationStatusRpc,
  recommendationWatchRpc,
} from "./shared/recommendations";
import {
  commandAllowRpc,
  commandListRpc,
  commandRemoveRpc,
  chatQueuePutRpc,
  chatQueueWatchRpc,
  ensureBotHomeRpc,
  exportBotRpc,
  exportTeamRpc,
  groupTaskClearRoomRpc,
  groupTaskCreateRpc,
  groupTaskDeleteRpc,
  groupTaskStartRpc,
  groupTaskUpdateRpc,
  groupTasksRpc,
  agentContextsListRpc,
  agentContextsSaveRpc,
  helloRpc,
  importBotRpc,
  importTeamRpc,
  legacyImportRpc,
  memoryDeleteRpc,
  memoryJournalRpc,
  memoryListRpc,
  memoryLogDeleteRpc,
  memoryLogRpc,
  memoryReadRpc,
  memoryUndoRpc,
  memoryWriteRpc,
  mountRpc,
  mcpProbeRpc,
  mcpSourcesRpc,
  proposalAcceptRpc,
  proposalDismissRpc,
  proposalGetRpc,
  proposalPrepareRpc,
  appsAccountsRpc,
  appsCatalogRpc,
  appsConnectRpc,
  appsDisconnectRpc,
  appsRenameRpc,
  appsToolsRpc,
  appsRemoveKeyRpc,
  appsLoginRpc,
  appsCancelLoginRpc,
  appsStatusRpc,
  routineRunNowRpc,
  routineCancelRunRpc,
  routineStatusRpc,
  routineWebhookRpc,
  skillDeleteRpc,
  skillImportRpc,
  skillReadRpc,
  skillWriteRpc,
  setAgentModeRpc,
  systemPromptRpc,
  uploadRpc,
} from "./shared/rpc";

export default function contribute(server: PluginServerContext) {
  try {
    migrateRenamedPluginSettings();
  } catch (error) {
    console.error("paseo-bot-chat: couldn't copy the old plugin settings", error);
  }
  try {
    migrateRenamedPluginData();
  } catch (error) {
    console.error("paseo-bot-chat: couldn't move the data of an old plugin", error);
  }
  // Moves the old folder if needed and writes the Bots project icon.
  void ensureBotsHome()
    .then(migrateBotSkills)
    .catch((error: unknown) => console.error("paseo-bot-chat: couldn't prepare the Bots folder", error));
  const settings = server.registerSettings(botSettings);
  // Keep existing chats on the bot's current model. Same-provider changes apply in
  // place; a provider change is left to new chats because the plugin SDK cannot switch it.
  let syncedBotConfig: Map<string, string> | null = null;
  const snapshotBotConfig = (bots: readonly Bot[]) => new Map(bots.map((bot) => [bot.id, `${bot.provider}|${bot.model ?? ""}|${bot.thinkingOptionId ?? ""}`]));
  void settings.read().then((state) => {
    if (state.status === "ready" && !syncedBotConfig) syncedBotConfig = snapshotBotConfig(state.values.bots);
  });
  const stopConfigSync = settings.subscribe((state) => {
    if (state.status !== "ready") return;
    const next = snapshotBotConfig(state.values.bots);
    const previous = syncedBotConfig;
    syncedBotConfig = next;
    if (!previous) return;
    for (const id of previous.keys()) {
      if (next.has(id)) continue;
      void unassignBotTasks(id).catch((error: unknown) => console.warn("paseo-bot-chat: couldn't unassign a deleted bot's tasks", error));
    }
    for (const bot of state.values.bots) {
      const before = previous.get(bot.id);
      if (!before || before === next.get(bot.id) || bot.archived) continue;
      void syncBotAgentConfig(bot).then((result) => {
        if (result.error === "unexpected") console.warn("paseo-bot-chat: couldn't update existing chats after a model change", result.detail);
        else if (result.failed) console.warn("paseo-bot-chat: some existing chats didn't switch model");
      }).catch((error: unknown) => console.warn("paseo-bot-chat: couldn't update existing chats after a model change", error));
    }
  });
  const library = async () => {
    const state = await settings.read();
    return state.status === "ready" ? (state.values.library ?? EMPTY_LIBRARY) : EMPTY_LIBRARY;
  };
  const host = new BotsHost(settings);
  const stopInteractions = registerInteractions(server, host);
  const stopHandoffs = registerHandoffs(server, host);
  const stopProposalNotifications = registerProposalNotifications(server, host);
  const disconnectSchedulerHost = connectSchedulerHost(host);
  // Bots' tools and connected apps go through this relay; it reads the saved settings on every call.
  const relay = new Relay(host, BOT_TOOLS);
  const taskDispatcher = new TaskDispatcher(host, relay);
  const detachTaskDispatcher = host.attachTaskDispatcher(taskDispatcher);
  const channels = new ChannelManager(host, relay);
  host.attachChannels(channels);
  const oauth = new McpOAuth(host, () => relay.start());
  const oauthProxy = new McpOAuthProxy(host, relay, oauth);
  registerMcpOAuthLifecycle(server, host, oauthProxy);
  void relay.start().catch((error: unknown) => console.error("paseo-bot-chat: couldn't start the relay", error));
  void channels.start().catch((error: unknown) => console.error("paseo-bot-chat: couldn't start the external chat channels", error));
  const scheduler = new RoutineScheduler(host, relay);
  const journal = new MemoryJournal();
  host.attachMemoryJournal(journal);
  const commands = new CommandAllowlist();
  // Every handler and hook receives the plugin's Paseo API; features that start chats need it.
  const attach = ({ paseo }: PluginHandlerContext) => host.attach(paseo);

  server.handle(helloRpc, ({ locale }, context) => {
    if (locale) reportInitialLocale(locale);
    attach(context);
    return { scheduler: scheduler.running };
  });
  server.handle(channelStatusRpc, async () => ({ bindings: await channels.statuses(), locale: getLocale() }));
  server.handle(channelSaveRpc, (input) => channels.save(input));
  server.handle(channelRemoveRpc, ({ targetKind, targetId, platform }) => channels.remove(targetKind, targetId, platform));
  server.handle(channelTestRpc, ({ targetKind, targetId, platform }) => channels.test(targetKind, targetId, platform));
  server.handle(jevStatusRpc, () => jevStatus());
  server.handle(jevSaveRpc, ({ apiKey, baseUrl, model }) => saveJevKey({ apiKey, baseUrl, model }));
  server.handle(jevRemoveRpc, () => removeJevKey());
  server.handle(jevModeRpc, ({ mode }) => setJevMode(mode));
  server.handle(jevDebugRpc, ({ enabled }) => setJevDebug(enabled));
  server.handle(jevDebugConfirmRpc, async (input, context) => {
    attach(context);
    return { ok: (await confirmJevDebug(host, input)).ok };
  });
  server.handle(jevDebugWatchRpc, ({ roomId, threadId }, context) => {
    watchJevDebug(roomId, threadId, context.signal, (event) => context.push(event));
  });
  server.handle(jevRouteRpc, (input, context) => {
    attach(context);
    return routeWithJev(host, input);
  });
  server.handle(recommendationStatusRpc, (_input, context) => {
    attach(context);
    return recommendationStatus(host);
  });
  server.handle(recommendationEnabledRpc, ({ enabled }, context) => {
    attach(context);
    return setRecommendationEnabled(host, enabled);
  });
  server.handle(recommendationSourceRpc, ({ source }, context) => {
    attach(context);
    return setRecommendationSource(host, source);
  });
  server.handle(recommendationCustomSaveRpc, (input, context) => {
    attach(context);
    return saveRecommendationCustom(host, input);
  });
  server.handle(recommendationCustomRemoveRpc, (_input, context) => {
    attach(context);
    return removeRecommendationCustom(host);
  });
  server.handle(recommendationConfirmRpc, ({ baseUrl }, context) => {
    attach(context);
    return confirmRecommendationGateway(host, baseUrl);
  });
  server.handle(recommendationWatchRpc, (scope, context) => {
    attach(context);
    watchRecommendations(host, scope, context.signal, (event) => context.push(event));
  });
  server.handle(ensureBotHomeRpc, (input, context) => {
    attach(context);
    return ensureBotHome(input);
  });
  server.handle(setAgentModeRpc, (input) => setAgentMode(input));
  server.handle(legacyImportRpc, async (_input, context) => {
    attach(context);
    const values = await host.values();
    if (!values) return { ok: false, error: "Bot Chat settings are not ready.", values: null, counts: { bots: 0, groups: 0, rooms: 0 } };
    return importFromPaseoBots(values);
  });
  server.handle(systemPromptRpc, async (input, context) => systemPrompt(input, await library(), context.paseo, await host.values()));
  server.handle(memoryListRpc, ({ botId }) => listMemory(botId));
  server.handle(memoryReadRpc, ({ botId, name }) => readMemory(botId, name));
  server.handle(memoryWriteRpc, async ({ botId, name, text, expectedRevision }) => {
    await journal.write(botId, name, text, "app", expectedRevision);
    return { ok: true };
  });
  server.handle(memoryDeleteRpc, async ({ botId, name, expectedRevision }) => {
    await journal.write(botId, name, null, "app", expectedRevision);
    return { ok: true };
  });
  server.handle(memoryJournalRpc, async ({ botId }) => ({
    entries: (await journal.list(botId)).map(({ before, ...entry }) => ({ ...entry, canUndo: entry.kind === "created" || before !== null })),
  }));
  server.handle(memoryUndoRpc, async ({ botId, id }) => {
    await journal.undo(botId, id);
    return { ok: true };
  });
  server.handle(memoryLogRpc, async ({ botId, day }) => ({ ...(await listLogDays(botId)), text: day ? (await readLogDay(botId, day)).text : null }));
  server.handle(memoryLogDeleteRpc, ({ botId, day }) => deleteLogDay(botId, day));
  server.handle(skillImportRpc, importSkills);
  server.handle(skillReadRpc, readSkill);
  server.handle(skillWriteRpc, writeSkill);
  server.handle(skillDeleteRpc, deleteSkill);
  server.handle(mcpProbeRpc, async ({ config, serverId }) => {
    if (config.type === "stdio" || !config.oauth) return probeMcpServer({ config });
    if (!serverId) return { ok: false as const, error: "Save this OAuth server before testing it." };
    const saved = await oauth.server(serverId);
    if (JSON.stringify(saved.config) !== JSON.stringify(config)) return { ok: false as const, error: "The connection changed. Wait for it to save before testing." };
    return probeMcpServer({ config: await oauthProxy.mount(serverId, "probe", "probe") });
  });
  server.handle(mcpOAuthStatusRpc, ({ serverId }) => oauth.status(serverId));
  server.handle(mcpOAuthStartRpc, ({ serverId, ...input }) => oauth.start(serverId, input));
  server.handle(mcpOAuthFinishRpc, ({ serverId, callbackUrl }) => oauth.finish(serverId, callbackUrl));
  server.handle(mcpOAuthCancelRpc, ({ serverId }) => oauth.cancel(serverId));
  server.handle(mcpOAuthDisconnectRpc, ({ serverId }) => oauth.disconnect(serverId));
  server.handle(mcpSourcesRpc, () => mcpSources());
  server.handle(appsStatusRpc, () => appsStatus());
  server.handle(appsLoginRpc, () => startLogin());
  server.handle(appsCancelLoginRpc, () => cancelLogin());
  server.handle(appsRemoveKeyRpc, () => removeKey());
  server.handle(appsCatalogRpc, () => catalog());
  server.handle(appsAccountsRpc, accounts);
  server.handle(appsConnectRpc, connect);
  server.handle(appsDisconnectRpc, disconnect);
  server.handle(appsRenameRpc, renameAccount);
  server.handle(appsToolsRpc, appTools);
  server.handle(mountRpc, async ({ botId, agentId, room }) => {
    const bot = await host.bot(botId);
    return { tools: await relay.mountTools(botId, agentId, room), apps: bot?.apps.length ? await relay.mountApps(botId) : null };
  });
  server.handle(proposalGetRpc, async ({ id }) => ({ proposal: await getProposal(id) }));
  server.handle(proposalPrepareRpc, ({ id, receiptIds }) => prepareProposal(id, receiptIds));
  server.handle(proposalAcceptRpc, ({ id }, context) => { attach(context); return acceptProposal(id, host); });
  server.handle(proposalDismissRpc, async ({ id }, context) => { attach(context); return { proposal: await dismissProposal(id, host) }; });
  server.handle(routineStatusRpc, (_input, context) => {
    attach(context);
    return scheduler.status();
  });
  server.handle(routineRunNowRpc, ({ botId, routineId }, context) => {
    attach(context);
    return scheduler.runNow(botId, routineId);
  });
  server.handle(routineCancelRunRpc, ({ botId, routineId, runId }, context) => {
    attach(context);
    return scheduler.cancelRun(botId, routineId, runId);
  });
  server.handle(routineWebhookRpc, ({ routineId, rotate }) => scheduler.webhookUrl(routineId, rotate));
  server.handle(commandListRpc, async ({ botId }) => ({ rules: await commands.list(botId) }));
  server.handle(commandAllowRpc, async ({ botId, command, cwd }) => ({ rule: await commands.add(botId, command, cwd) }));
  server.handle(commandRemoveRpc, async ({ botId, id }) => ({ ok: await commands.remove(botId, id) }));
  server.handle(groupTasksRpc, async ({ roomId }) => ({ tasks: await listGroupTasks(roomId) }));
  server.handle(agentContextsListRpc, async () => ({ sources: await listAgentContexts() }));
  server.handle(agentContextsSaveRpc, async ({ sources }) => {
    await saveAgentContexts(sources);
    return { ok: true };
  });
  const validateTaskSource = (room: GroupChat, source: { sourceThreadId: string | null; sourceAgentId: string | null }) => {
    const thread = source.sourceThreadId ? room.threads.find((entry) => entry.id === source.sourceThreadId) : null;
    if ((source.sourceThreadId && !thread) || (source.sourceAgentId && !thread?.members.some((entry) => entry.agentId === source.sourceAgentId))) throw new Error("The source topic is no longer available.");
  };
  server.handle(groupTaskCreateRpc, async ({ roomId, title, brief, assigneeBotId, start }, context) => {
    attach(context);
    const values = await host.values();
    if (!values) throw new Error("Bot settings are not ready.");
    const room = (values.groupChats ?? []).find((entry) => entry.id === roomId);
    if (!room) throw new Error("That room no longer exists.");
    if (assigneeBotId && (!room.members.some((member) => member.botId === assigneeBotId) || !values.bots.some((bot) => bot.id === assigneeBotId && !bot.archived))) throw new Error("Assign the task to an active member of this room.");
    if (start) validateTaskSource(room, start);
    const task = await createGroupTask({ roomId, title, brief, assigneeBotId, createdBy: "user", start });
    if (start) taskDispatcher.kick();
    return { task };
  });
  server.handle(groupTaskStartRpc, async ({ id, ...start }, context) => {
    attach(context);
    const task = (await listGroupTasks()).find((entry) => entry.id === id);
    const values = await host.values();
    const room = values?.groupChats?.find((entry) => entry.id === task?.roomId);
    if (!task || !room || !task.assigneeBotId || !room.members.some((member) => member.botId === task.assigneeBotId) || !values?.bots.some((bot) => bot.id === task.assigneeBotId && !bot.archived)) throw new Error("Assign the task to an active member of this room.");
    validateTaskSource(room, start);
    const thread = room.threads.find((entry) => entry.id === task.threadId);
    const member = thread?.members.length === 1 ? thread.members[0] : null;
    const unusedTaskThread = task.threadId && !task.runs.some((run) => run.threadId === task.threadId) ? task.threadId : undefined;
    const reusableThreadId = unusedTaskThread ?? (member?.botId === task.assigneeBotId && !member.agentId ? thread?.id : undefined);
    const started = await startGroupTask({ id, ...start, threadId: reusableThreadId });
    taskDispatcher.kick();
    return { task: started };
  });
  server.handle(groupTaskUpdateRpc, async ({ id, status, threadId, assigneeBotId, note, hideThreadId, expectedAssigneeBotId }) => {
    if (expectedAssigneeBotId) {
      const values = await host.values();
      if (!values) throw new Error("Room settings are unavailable.");
      const task = (await listGroupTasks()).find((entry) => entry.id === id);
      const room = values.groupChats?.find((entry) => entry.id === task?.roomId);
      // A cleanup retry can arrive after the member was added back.
      if (task && (!room || room.members.some((member) => member.botId === expectedAssigneeBotId))) return { task };
    }
    if (assigneeBotId) {
      const values = await host.values();
      const task = (await listGroupTasks()).find((entry) => entry.id === id);
      const room = task ? values?.groupChats?.find((entry) => entry.id === task.roomId) : null;
      if (!values || !room || !room.members.some((member) => member.botId === assigneeBotId) || !values.bots.some((bot) => bot.id === assigneeBotId && !bot.archived)) throw new Error("Assign the task to an active member of this room.");
    }
    if (hideThreadId && status === undefined && threadId === undefined && assigneeBotId === undefined && !note) {
      return { task: await taskDispatcher.hideThread(id, hideThreadId) };
    }
    return { task: await updateGroupTask({ id, status, threadId, assigneeBotId, note, hideThreadId, expectedAssigneeBotId, by: "user" }) };
  });
  server.handle(groupTaskDeleteRpc, async ({ id }) => ({ ok: await deleteGroupTask(id) }));
  server.handle(groupTaskClearRoomRpc, async ({ roomId }) => ({ ok: await clearRoomTasks(roomId) }));
  server.handle(chatQueuePutRpc, ({ key, items, mutationId, expectedRevision }) =>
    putChatQueue(key, items, mutationId, expectedRevision));
  server.handle(chatQueueWatchRpc, ({ key }, context) => {
    watchChatQueue(key, context.signal, async (event) => context.push(event));
  });
  server.handle(exportBotRpc, async (input) => exportBot(input, await library()));
  server.handle(importBotRpc, importBot);
  server.handle(exportTeamRpc, async (input) => exportTeam(input, await library()));
  server.handle(importTeamRpc, importTeam);
  server.handle(uploadRpc, saveUpload);
  server.addHook("agent.turn.before", async (event, context) => {
    host.attach(context.paseo);
    recommendationTurnStarted(host, event.agent.id, event.turnId);
    await turnStarted(host, journal, event).catch((error: unknown) => console.error("paseo-bot-chat: couldn't check memory before a turn", error));
  });
  // A bot's saved commands (exact command, exact folder) are approved here instead of asking.
  server.addHook("agent.permission.before", async ({ agent, request }, context) => {
    host.attach(context.paseo);
    const shell = shellCommand(request, agent.cwd);
    if (!shell) return;
    const chat = await host.chatOf(agent.id);
    if (!chat || !(await commands.matches(chat.botId, shell.command, shell.cwd))) return;
    await context.paseo.agents
      .ref(agent.id)
      .respondToPermission({ requestId: request.id, response: { behavior: "allow" } })
      .catch((error: unknown) => console.error("paseo-bot-chat: couldn't approve an allowed command", error));
  });
  server.addHook("agent.turn.after", async (event, context) => {
    host.attach(context.paseo);
    await taskDispatcher.finished(event).catch((error: unknown) => console.error("paseo-bot-chat: could not record a task result", error));
    await turnEnded(host, journal, scheduler, event, relay).catch((error: unknown) => console.error("paseo-bot-chat: couldn't record a turn", error));
    await channels.turnEnded(event.agent.id, event.turnId, event.outcome.kind).catch((error: unknown) => console.error("paseo-bot-chat: couldn't deliver a finished external turn", error));
  });

  return async () => {
    await stopConfigSync();
    oauthProxy.stop();
    await oauth.stop();
    cancelLogin();
    stopInteractions();
    await stopHandoffs();
    await stopProposalNotifications();
    detachTaskDispatcher();
    await taskDispatcher.stop();
    await scheduler.stop();
    await disconnectSchedulerHost();
    await channels.stop();
    relay.stop();
  };
}
