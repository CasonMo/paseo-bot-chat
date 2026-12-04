import { randomUUID } from "node:crypto";
import type { PluginHookEvents } from "@getpaseo/plugin/server";
import { lastTurn, logLine } from "../shared/activity";
import { GROUP_CHAT_LABEL, GROUP_THREAD_LABEL } from "../shared/bot";
import { groupPrompt, groupSystemPrompt, mentionedBotIds, mentionsEveryone } from "../shared/group-chat";
import { startChat } from "./chats";
import type { BotsHost } from "./host";
import type { MemoryJournal } from "./journal";
import { appendDailyLog } from "./memory";
import type { Relay } from "./relay";
import type { RoutineScheduler } from "./scheduler";

// What happens around each turn of a bot's chat: the journal notes memory
// changes, and the daily log gets a line saying what the bot did.

/** How much of a chat is read back after a turn: enough for a tool-heavy one. */
const TURN_TAIL = 80;

/** Bot-to-bot relays a message may start, so two bots can't @ each other forever. */
const RELAY_LIMIT = 2;
/** Width cap per relayed reply, so one reply can't fan out to a whole big room. */
const MAX_RELAY_TARGETS = 3;

/** Depth of the relayed turn each agent is about to run; absent means the user started it. */
const relayDepth = new Map<string, number>();

/**
 * A room member's reply that @-mentions another member is sent to that member
 * as a peer message. Runs here rather than in the room, so it works with the
 * room closed; "steer" delivers it even while the other bot is still answering.
 */
async function relayMentions(host: BotsHost, relay: Relay | null, botId: string, agentId: string, reply: string): Promise<void> {
  const paseo = host.paseo;
  const values = await host.values().catch(() => null);
  if (!paseo || !values || !reply.trim()) return;
  const room = (values.groupChats ?? []).find((chat) => chat.threads.some((thread) => thread.members.some((member) => member.agentId === agentId)));
  const thread = room?.threads.find((entry) => entry.members.some((member) => member.agentId === agentId));
  if (!room || !thread) return;
  const depth = relayDepth.get(agentId) ?? 0;
  relayDepth.delete(agentId);
  if (depth >= RELAY_LIMIT) return;
  const source = values.bots.find((bot) => bot.id === botId);
  if (!source) return;
  // @everyone is the user's call; a relaying bot can only name members.
  if (mentionsEveryone(reply)) return;
  const members = room.members.flatMap((member) => {
    const bot = values.bots.find((entry) => entry.id === member.botId);
    return bot ? [{ botId: bot.id, name: bot.name }] : [];
  });
  for (const targetId of mentionedBotIds(reply, members).filter((id) => id !== botId).slice(0, MAX_RELAY_TARGETS)) {
    const member = thread.members.find((entry) => entry.botId === targetId);
    const target = values.bots.find((bot) => bot.id === targetId);
    if (!member || !target || (!member.agentId && !relay)) continue;
    const prompt = groupPrompt({ chat: room, self: target, bots: values.bots, history: [], text: reply, peer: source.name });
    try {
      const chatId = member.agentId ?? await startChat(host, relay!, target, {
        prompt,
        title: `${room.name} · ${thread.title || "Untitled topic"}`,
        labels: { [GROUP_CHAT_LABEL]: room.id, [GROUP_THREAD_LABEL]: thread.id },
        systemPromptSuffix: groupSystemPrompt(room, target, values.bots),
      });
      if (member.agentId) await paseo.agents.ref(chatId).send(prompt, { messageId: `bots-relay-${randomUUID()}`, activeTurnBehavior: "steer" });
      relayDepth.set(chatId, depth + 1);
    } catch (error) {
      console.warn(`[paseo-bot-chat] relay to ${target.name} failed:`, error);
    }
  }
}

export async function turnStarted(host: BotsHost, journal: MemoryJournal, { agent }: { agent: Pick<PluginHookEvents["agent.turn.before"]["agent"], "id"> }): Promise<void> {
  const botId = await host.botIdOf(agent.id);
  if (botId) await journal.begin(botId);
}

export async function turnEnded(host: BotsHost, journal: MemoryJournal, scheduler: Pick<RoutineScheduler, "finished">, { agent, outcome }: { agent: Pick<PluginHookEvents["agent.turn.after"]["agent"], "id" | "title">; outcome: PluginHookEvents["agent.turn.after"]["outcome"]; turnId?: string | null; timeline?: unknown }, relay: Relay | null = null): Promise<void> {
  const chat = await host.chatOf(agent.id);
  if (!chat) return;
  const { botId } = chat;
  const title = chat.title?.trim() || agent.title?.trim() || "Untitled chat";
  await journal.end(botId, { id: agent.id, title });
  const { reply, tools } = lastTurn(await latestItems(host, agent.id));
  if (chat.routineId) await scheduler.finished(chat.routineId, agent.id, outcome, reply);
  if (outcome.kind === "canceled") {
    relayDepth.delete(agent.id);
    return;
  }
  const line = logLine({ at: new Date(), chat: title, reply, tools, failure: outcome.kind === "failed" ? outcome.error.message : null });
  if (line) await appendDailyLog(botId, line);
  await relayMentions(host, relay, botId, agent.id, reply).catch(() => {});
}

/**
 * The newest items of a chat, read back from Paseo: since Paseo 0.13 the turn-ended hook's
 * own `timeline` is always empty. Empty when the chat can't be read.
 */
async function latestItems(host: BotsHost, agentId: string): Promise<{ type: string; text?: unknown; name?: unknown }[]> {
  const page = await host.paseo?.agents
    .ref(agentId)
    .timeline.refetch({ direction: "tail", projection: "projected", limit: TURN_TAIL })
    .catch(() => null);
  return (page?.entries ?? []).map((entry) => entry.item as { type: string; text?: unknown; name?: unknown });
}
