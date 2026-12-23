import { BOT_LABEL, GROUP_CHAT_LABEL, GROUP_THREAD_LABEL, type Bot } from "../shared/bot";
import { startBotChat } from "../shared/chat";
import { newUuid } from "../shared/uuid";
import { ensureBotHome } from "./bot-home";
import type { BotsHost } from "./host";
import { systemPrompt } from "./prompt";
import type { Relay } from "./relay";

/** Agents a room topic already started, keyed by thread id; the settings id can lag behind. Throws when the list RPC fails. */
export async function findRoomThreadAgents(host: BotsHost, roomId: string, botId: string, threadIds: readonly string[] = []): Promise<Map<string, string>> {
  const paseo = host.paseo;
  const found = new Map<string, string>();
  if (!paseo) return found;
  if (typeof paseo.agents.list !== "function") return found;
  const loose: string[] = [];
  let cursor: string | undefined;
  const seenCursors = new Set<string>();
  let complete = false;
  for (let pages = 0; pages < 100; pages++) {
    const result = await paseo.agents.list({
      filter: { labels: { [GROUP_CHAT_LABEL]: roomId }, includeBackground: true },
      page: { limit: 200, ...(cursor ? { cursor } : {}) },
    });
    for (const { agent } of result.entries ?? []) {
      if (agent.archivedAt || agent.labels?.[BOT_LABEL] !== botId) continue;
      const threadId = agent.labels?.[GROUP_THREAD_LABEL];
      if (threadId && !found.has(threadId)) found.set(threadId, agent.id);
      else if (!threadId) loose.push(agent.id);
    }
    if (threadIds.length > 0 && threadIds.every((threadId) => found.has(threadId))) {
      complete = true;
      break;
    }
    const pageInfo = result.pageInfo;
    if (!pageInfo?.hasMore) {
      complete = true;
      break;
    }
    if (!pageInfo.nextCursor || seenCursors.has(pageInfo.nextCursor)) break;
    seenCursors.add(pageInfo.nextCursor);
    cursor = pageInfo.nextCursor;
  }
  if (!complete && threadIds.length > 0) throw new Error("Room agent discovery stopped before every page was read.");
  if (threadIds.length === 1 && loose.length === 1 && !found.has(threadIds[0]!)) found.set(threadIds[0]!, loose[0]!);
  return found;
}

/** Tolerant discovery for display paths: an RPC failure reads as "none discovered yet". */
export async function listRoomThreadAgents(host: BotsHost, roomId: string, botId: string, threadIds: readonly string[] = []): Promise<Map<string, string>> {
  try {
    return await findRoomThreadAgents(host, roomId, botId, threadIds);
  } catch (error) {
    console.warn("[paseo-bot-chat] couldn't discover a room topic's started agent", error);
    return new Map();
  }
}

/**
 * Starts a chat for a bot on this host, the way the app does: its system
 * prompt, its folder, and the plugin's tools and connected apps. Routines and
 * requests from other bots start chats with it.
 */
export async function startChat(host: BotsHost, relay: Relay, bot: Bot, input: { valid?(): boolean; prompt: string; title: string; labels: Record<string, string>; metadata?: Record<string, string>; agentId?: string; systemPromptSuffix?: string; images?: { data: string; mimeType: string }[]; clientMessageId?: string }): Promise<string> {
  const paseo = host.requirePaseo();
  if (bot.hostId) throw new Error(`${bot.name} runs on another host, so its chats can't be started from here.`);
  const library = await host.library();
  const home = await ensureBotHome({ botId: bot.id });
  const { systemPrompt: system } = await systemPrompt({ bot, local: true, message: input.prompt }, library, paseo, await host.values());
  const agentId = input.agentId ?? newUuid();
  const roomId = input.labels[GROUP_CHAT_LABEL];
  const threadId = input.labels[GROUP_THREAD_LABEL];
  return startBotChat(paseo, {
    bot,
    library,
    agentId,
    plugin: { tools: await relay.mountTools(bot.id, agentId, roomId && threadId ? { roomId, threadId } : undefined), apps: bot.apps.length ? await relay.mountApps(bot.id) : null },
    placement: bot.cwd ? { path: bot.cwd, projectRoot: null } : { path: home.path, projectRoot: home.root },
    prompt: input.prompt,
    systemPrompt: input.systemPromptSuffix ? `${system}\n\n${input.systemPromptSuffix}` : system,
    title: input.title,
    labels: input.labels,
    metadata: input.metadata,
    images: input.images,
    clientMessageId: input.clientMessageId,
    valid: input.valid,
  });
}
