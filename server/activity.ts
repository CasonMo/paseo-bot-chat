import { randomUUID } from "node:crypto";
import type { PluginHookEvents } from "@getpaseo/plugin/server";
import { foldText, lastTurn, logLine } from "../shared/activity";
import { GROUP_CHAT_LABEL, GROUP_THREAD_LABEL, type BotSettingsValues, type GroupChat, type GroupChatThread } from "../shared/bot";
import {
  groupPrompt, groupSystemPrompt, mentionedBotIds, relayBlockReasonAny, relayChainStepMany,
  relayMessageId, type GroupRelayChain, type GroupRelayStopReason,
} from "../shared/group-chat";
import { startChat } from "./chats";
import { GROUP_HANDOFF_METADATA, groupHandoffMetadataJson } from "../shared/handoff";
import { listGroupTasks } from "./group-tasks";
import type { BotsHost } from "./host";
import type { MemoryJournal } from "./journal";
import { appendDailyLog } from "./memory";
import type { Relay } from "./relay";
import type { RoutineScheduler } from "./scheduler";
import type { PaseoApi } from "./paseo";
import { resolveAgentRoom } from "./room-agent";
import { appendGroupHandoffRequest, clearGroupHandoffIntent, handoffDeliveryHash, hasGroupHandoffPending, reconcileFailedGroupHandoff, saveGroupHandoffIntent } from "./group-handoff";
import { countAskBotCalls, publishRelayStop, relayScope, releaseTurnDelivery, rememberRoomMemberAgent, reserveTurnDelivery, resolveRoomMemberAgent, trackRoomReply, turnRelayChains, withRelayLock } from "./relay-chain";
import { findTurnEntries, readLatestEntries, turnMessageIds, type TurnEntry } from "./turn-reader";

// What happens around each turn of a bot's chat: the journal notes memory
// changes, and the daily log gets a line saying what the bot did.

const MAX_HANDLED_TURNS = 300;

interface TurnRelayState {
  delivered: Set<string>;
  noticed: Set<string>;
}

/** Per-host, per-turn relay state, so a duplicate turn.after retries only failed targets. */
const handledTurnsByHost = new WeakMap<object, Map<string, TurnRelayState>>();

function turnStates(host: BotsHost): Map<string, TurnRelayState> {
  let states = handledTurnsByHost.get(host as unknown as object);
  if (!states) {
    states = new Map();
    handledTurnsByHost.set(host as unknown as object, states);
  }
  return states;
}

function rememberTurn(states: Map<string, TurnRelayState>, key: string, state: TurnRelayState): void {
  states.set(key, state);
  if (states.size > MAX_HANDLED_TURNS) states.delete(states.keys().next().value!);
}

/**
 * The relay chains for one turn, read from that turn's own prompts. A human
 * prompt last in a steered turn still starts a fresh chain; otherwise every
 * peer prompt batched into the turn contributes its own chain.
 */
function resolveTurnChains(input: {
  room: GroupChat;
  agentId: string;
  botId: string;
  turnId: string;
  entries: readonly TurnEntry[];
}): { chains: GroupRelayChain[]; identity: string } | null {
  const { room, agentId, botId, turnId, entries } = input;
  const chains = turnRelayChains({ roomId: room.id, botId, agentId, turn: turnId, entries });
  if (!chains) {
    console.warn("[paseo-bot-chat] finished turn has no user message; skipping relay", { agentId, turnId });
    return null;
  }
  return { chains, identity: turnId };
}

async function notifyRelayStopped(
  paseo: PaseoApi,
  agentId: string,
  input: {
    turnKey: string;
    roomId: string;
    noticed: Set<string>;
    blocked: Array<{ targetName: string | null; reason: GroupRelayStopReason }>;
  },
): Promise<void> {
  for (const item of input.blocked) {
    const key = item.reason === "fanout" ? "fanout" : `${item.reason}:${item.targetName ?? ""}`;
    if (input.noticed.has(key)) continue;
    input.noticed.add(key);
    await publishRelayStop(paseo, agentId, {
      roomId: input.roomId, reason: item.reason, targetName: item.targetName, turnKey: `${input.turnKey}:${key}`,
    });
  }
}

async function relayMentions(input: {
  host: BotsHost;
  relay: Relay | null;
  botId: string;
  agentId: string;
  values: BotSettingsValues;
  room: GroupChat;
  thread: GroupChatThread;
  reply: string;
  chains: readonly GroupRelayChain[];
  turnIdentity: string;
  deliveryTurnKey: string;
  entries: readonly TurnEntry[];
}): Promise<void> {
  const { host, relay, botId, agentId, values, room, thread, reply, chains, turnIdentity, deliveryTurnKey, entries } = input;
  const paseo = host.paseo;
  if (!paseo || !reply.trim()) return;
  const source = values.bots.find((bot) => bot.id === botId);
  if (!source) return;
  const turnKey = `${room.id}:${agentId}:${turnIdentity}`;
  const states = turnStates(host);
  let handled = states.get(turnKey);
  if (!handled) {
    handled = { delivered: new Set(), noticed: new Set() };
    rememberTurn(states, turnKey, handled);
  }
  const task = thread.taskId ? (await listGroupTasks(room.id)).find((entry) => entry.id === thread.taskId) : null;
  const run = task?.runs.find((entry) => entry.threadId === thread.id && entry.agentId === agentId);
  const sourceThread = run?.sourceThreadId ? room.threads.find((entry) => entry.id === run.sourceThreadId) : null;
  const members = room.members.flatMap((member) => {
    const bot = values.bots.find((entry) => entry.id === member.botId);
    return bot ? [{ botId: bot.id, name: bot.name }] : [];
  });
  // @everyone is the user's call; a relaying bot can only relay explicit names.
  const mentioned = mentionedBotIds(reply, members, { includeEveryone: false }).filter((id) => id !== botId);
  const candidates: Array<{ targetId: string; targetName: string; targetThread: GroupChatThread; member: GroupChatThread["members"][number]; target: BotSettingsValues["bots"][number] }> = [];
  const blocked: Array<{ targetName: string | null; reason: GroupRelayStopReason }> = [];
  for (const targetId of mentioned) {
    if (handled.delivered.has(targetId)) continue;
    const target = values.bots.find((bot) => bot.id === targetId && !bot.archived);
    const targetThread = thread.members.some((entry) => entry.botId === targetId) ? thread : sourceThread;
    const member = targetThread?.members.find((entry) => entry.botId === targetId);
    if (!target || !targetThread || !member || (!member.agentId && !relay)) continue;
    const block = relayBlockReasonAny(chains, targetId);
    if (block) {
      blocked.push({ targetName: target.name, reason: block });
      continue;
    }
    candidates.push({ targetId, targetName: target.name, targetThread, member, target });
  }
  // Mentions and room ask_bot calls made from the same turn share one fan-out budget.
  const askCount = countAskBotCalls(entries as unknown as Array<{ item?: { type?: string; name?: unknown; status?: unknown } }>);
  const sending: typeof candidates = [];
  for (const item of candidates) {
    if (reserveTurnDelivery(deliveryTurnKey, askCount)) sending.push(item);
    else blocked.push({ targetName: null, reason: "fanout" });
  }
  for (const item of sending) {
    const { targetId, targetThread, member, target } = item;
    const child = relayChainStepMany(chains, {
      source: agentId, turn: turnIdentity, target: targetId, authorBotId: botId,
    });
    const messageId = relayMessageId(child);
    const prompt = groupPrompt({ chat: room, self: target, bots: values.bots, history: [], text: reply, peer: source.name });
    const handoff = targetThread.id === thread.id ? null : {
      requesterBotId: botId, requesterAgentId: agentId, groupId: room.id, threadId: targetThread.id,
      request: foldText(reply, 600), deliveryHash: handoffDeliveryHash(messageId), at: new Date().toISOString(),
    };
    try {
      await withRelayLock(`room-agent:${room.id}:${targetThread.id}:${target.id}`, async () => {
        // Discovery is required before creating a member chat; a failed list RPC
        // must not look like "no agent", or concurrent mentions start duplicates.
        const lookup = await resolveRoomMemberAgent(host, {
          roomId: room.id, threadId: targetThread.id, botId: target.id,
          knownAgentId: member.agentId, threadIds: [targetThread.id],
        });
        if (lookup.failed) throw new Error("member chat discovery failed");
        let existing = lookup.agentId;
        const recipientId = existing ?? randomUUID();
        if (thread.id === targetThread.id) {
          await trackRoomReply(host, agentId, entries, recipientId, messageId, target.name);
        }
        if (!existing) {
          existing = await startChat(host, relay!, target, {
            agentId: recipientId, prompt,
            title: `${room.name} · ${targetThread.title || "Untitled topic"}`,
            labels: { [GROUP_CHAT_LABEL]: room.id, [GROUP_THREAD_LABEL]: targetThread.id },
            ...(handoff ? { metadata: { [GROUP_HANDOFF_METADATA]: groupHandoffMetadataJson([handoff]) } } : {}),
            systemPromptSuffix: groupSystemPrompt(room, target, values.bots),
            clientMessageId: messageId,
          });
          rememberRoomMemberAgent(host, room.id, targetThread.id, target.id, existing);
        } else {
          if (handoff) {
            await saveGroupHandoffIntent({
              deliveryHash: handoff.deliveryHash!, agentId: existing, roomId: room.id, threadId: targetThread.id,
              targetBotId: target.id, messageId, prompt, sourceAgentId: agentId, createdAt: Date.now(),
            });
            try {
              await appendGroupHandoffRequest(paseo, { agentId: existing, roomId: room.id, entry: handoff });
            } catch (error) {
              const applied = await hasGroupHandoffPending(paseo, {
                agentId: existing, roomId: room.id, deliveryHash: handoff.deliveryHash,
              });
              if (applied === false) await clearGroupHandoffIntent(handoff.deliveryHash).catch(() => {});
              if (applied !== true) throw error;
            }
          }
          try {
            await paseo.agents.ref(existing).send(prompt, { messageId, activeTurnBehavior: "steer", sourceAgentId: agentId });
            if (handoff) await clearGroupHandoffIntent(handoff.deliveryHash!).catch(() => {});
          } catch (error) {
            if (handoff) {
              await reconcileFailedGroupHandoff(paseo, host, {
                agentId: existing, roomId: room.id, threadId: targetThread.id, deliveryHash: handoff.deliveryHash,
              }).catch(() => {});
            }
            throw error;
          }
        }
      });
      handled.delivered.add(targetId);
    } catch (error) {
      releaseTurnDelivery(deliveryTurnKey);
      console.warn(`[paseo-bot-chat] relay to ${target.name} failed:`, error);
    }
  }
  if (blocked.length > 0) {
    await notifyRelayStopped(paseo, agentId, {
      turnKey, roomId: room.id, noticed: handled.noticed, blocked,
    });
  }
}

export async function turnStarted(host: BotsHost, journal: MemoryJournal, { agent }: { agent: Pick<PluginHookEvents["agent.turn.before"]["agent"], "id"> }): Promise<void> {
  const botId = await host.botIdOf(agent.id);
  if (botId) await journal.begin(botId);
}

export async function turnEnded(host: BotsHost, journal: MemoryJournal, scheduler: Pick<RoutineScheduler, "finished">, { agent, outcome, turnId }: { agent: Pick<PluginHookEvents["agent.turn.after"]["agent"], "id" | "title">; outcome: PluginHookEvents["agent.turn.after"]["outcome"]; turnId?: string | null; timeline?: unknown }, relay: Relay | null = null): Promise<void> {
  const chat = await host.chatOf(agent.id);
  if (!chat) return;
  const { botId } = chat;
  const title = chat.title?.trim() || agent.title?.trim() || "Untitled chat";
  await journal.end(botId, { id: agent.id, title });
  const lookup = await findTurnEntries(host, agent.id, turnId ?? null);
  const entries = lookup.status === "found" ? lookup.entries : null;
  let items: TurnEntry["item"][] = [];
  if (entries !== null) {
    items = entries.map((entry) => entry.item);
  } else if (turnId == null) {
    // Logs and routines keep their old behavior without a turn id, but the
    // latest tail may already include a newer turn; forwarding stays disabled.
    console.warn("[paseo-bot-chat] turn finished without a turn id; keeping the latest timeline for logs only (may read a newer turn)", { agentId: agent.id });
    const latest = await readLatestEntries(host, agent.id, 80);
    if (latest.status === "ok") items = latest.entries.map((entry) => entry.item);
  } else {
    // Never attribute the latest tail reply to a different turn: a newer turn
    // may already have started, so keep the outcome explicitly unknown.
    console.warn("[paseo-bot-chat] couldn't read the finished turn; not attributing its reply", { agentId: agent.id, turnId, reason: lookup.status });
  }
  const exact = entries !== null;
  const unknownReply = turnId != null && !exact;
  const { reply, tools } = lastTurn(items);
  if (chat.routineId) {
    const messageIds = turnMessageIds(entries ?? []);
    if (unknownReply && outcome.kind === "completed") {
      await scheduler.finished(chat.routineId, agent.id, {
        kind: "failed",
        error: { message: "Couldn't read the reply for this finished turn. Check the chat before retrying the run." },
      }, "", messageIds);
    } else {
      await scheduler.finished(chat.routineId, agent.id, outcome, reply, messageIds);
    }
  }
  const values = await host.values().catch(() => null);
  const topic = values ? await resolveAgentRoom(host, values, agent.id, chat) : null;
  const room = topic?.room ?? null;
  const thread = topic?.thread ?? null;
  const resolved = entries !== null && turnId && room && thread && topic ? resolveTurnChains({ room, agentId: agent.id, botId: topic.botId, turnId, entries }) : null;
  if (outcome.kind === "canceled") return;
  const line = logLine({
    at: new Date(), chat: title,
    reply: unknownReply ? "" : reply, tools: unknownReply ? [] : tools,
    failure: outcome.kind === "failed" ? outcome.error.message : null,
    note: unknownReply ? "reply unavailable: couldn't read this finished turn" : null,
  });
  if (line) await appendDailyLog(botId, line);
  if (resolved && values && room && thread && topic) {
    const entriesForTurn = entries ?? [];
    const deliveryTurnKey = `${relayScope(host)}:${room.id}:${agent.id}:${turnId}`;
    await withRelayLock(`${agent.id}:${resolved.identity}`, () => relayMentions({
      host, relay, botId: topic.botId, agentId: agent.id, values, room, thread, reply,
      chains: resolved.chains, turnIdentity: resolved.identity, deliveryTurnKey,
      entries: entriesForTurn,
    })).catch(() => {});
  }
}
