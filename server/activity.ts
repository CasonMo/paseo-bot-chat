import { randomUUID } from "node:crypto";
import type { PluginHookEvents } from "@getpaseo/plugin/server";
import { foldText, lastTurn, logLine } from "../shared/activity";
import { GROUP_CHAT_LABEL, GROUP_THREAD_LABEL, type BotSettingsValues, type GroupChat, type GroupChatThread } from "../shared/bot";
import { botToolName } from "../shared/bot-tools";
import {
  groupDisplayText, groupPrompt, groupSystemPrompt, mentionedBotIds, mentionsEveryone, parseRelayMessageId,
  relayBlockReasonAny, relayChainStepMany, relayMessageId, type GroupRelayChain, type GroupRelayLimits, type GroupRelayStopReason,
} from "../shared/group-chat";
import { INTERACTION_CARD, InteractionSchema } from "../shared/interaction";
import { isInternalJevMessageText, isRouteHistoryMessageIdExcluded, jevPromptBody, sanitizeJevPromptText, sanitizeJevReplyText } from "../shared/route-history";
import { startChat } from "./chats";
import { GROUP_HANDOFF_METADATA, groupHandoffMetadataJson, groupHandoffRequests } from "../shared/handoff";
import { listGroupTasks } from "./group-tasks";
import type { BotsHost } from "./host";
import type { MemoryJournal } from "./journal";
import { appendDailyLog } from "./memory";
import type { Relay } from "./relay";
import type { RoutineScheduler } from "./scheduler";
import type { PaseoApi } from "./paseo";
import { resolveAgentRoom } from "./room-agent";
import { appendGroupHandoffRequest, clearGroupHandoffIntent, handoffDeliveryHash, hasGroupHandoffPending, reconcileFailedGroupHandoff, saveGroupHandoffIntent } from "./group-handoff";
import { countAskBotCalls, factsFromEntries, publishRelayStop, readLatestTurn, relayScope, releaseTurnDelivery, rememberRoomMemberAgent, reserveTurnDelivery, resolveRoomMemberAgent, trackRoomReply, turnRelayChains, withRelayLock } from "./relay-chain";
import { findTurnEntries, readLatestEntries, turnMessageIds, type TurnEntry } from "./turn-reader";
import { evaluateJevTodo, isTodoAuthorAvailable, jevRoutingMode } from "./jev";
import { loadTopicJevHistory } from "./jev-history";
import { noteRecommendationTurnEnded, recommendFinishedTurn } from "./recommendations";
import type { RecommendationWatchScope } from "../shared/recommendations";

// What happens around each turn of a bot's chat: the journal notes memory
// changes, and the daily log gets a line saying what the bot did.

const MAX_HANDLED_TURNS = 300;

interface TurnRelayState {
  delivered: Set<string>;
  noticed: Set<string>;
  todoStarted?: boolean;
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

function turnState(host: BotsHost, key: string): TurnRelayState {
  const states = turnStates(host);
  let state = states.get(key);
  if (!state) {
    state = { delivered: new Set(), noticed: new Set() };
    rememberTurn(states, key, state);
  }
  return state;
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

async function deliverRoomMemberRelay(input: {
  host: BotsHost;
  relay: Relay | null;
  room: GroupChat;
  values: BotSettingsValues;
  sourceBotId: string;
  sourceAgentId: string;
  sourceName: string;
  target: BotSettingsValues["bots"][number];
  targetThread: GroupChatThread;
  member: GroupChatThread["members"][number];
  messageId: string;
  prompt: string;
  replyText: string;
  currentThreadId: string;
  entries: readonly TurnEntry[];
}): Promise<void> {
  const { host, relay, room, values, sourceBotId, sourceAgentId, sourceName, target, targetThread, member, messageId, prompt, replyText, currentThreadId, entries } = input;
  const paseo = host.paseo;
  if (!paseo) throw new Error("Paseo is unavailable");
  const handoff = targetThread.id === currentThreadId ? null : {
    requesterBotId: sourceBotId, requesterAgentId: sourceAgentId, groupId: room.id, threadId: targetThread.id,
    request: foldText(replyText, 600), deliveryHash: handoffDeliveryHash(messageId), at: new Date().toISOString(),
  };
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
    if (targetThread.id === currentThreadId) {
      await trackRoomReply(host, sourceAgentId, entries, recipientId, messageId, target.name);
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
      return;
    }
    if (handoff) {
      await saveGroupHandoffIntent({
        deliveryHash: handoff.deliveryHash!, agentId: existing, roomId: room.id, threadId: targetThread.id,
        targetBotId: target.id, messageId, prompt, sourceAgentId, createdAt: Date.now(),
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
      await paseo.agents.ref(existing).send(prompt, { messageId, activeTurnBehavior: "steer", sourceAgentId });
      if (handoff) await clearGroupHandoffIntent(handoff.deliveryHash!).catch(() => {});
    } catch (error) {
      if (handoff) {
        await reconcileFailedGroupHandoff(paseo, host, {
          agentId: existing, roomId: room.id, threadId: targetThread.id, deliveryHash: handoff.deliveryHash,
        }).catch(() => {});
      }
      throw error;
    }
  });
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
  agentMetadata?: Readonly<Record<string, unknown>>;
}): Promise<void> {
  const { host, relay, botId, agentId, values, room, thread, reply, chains, turnIdentity, deliveryTurnKey, entries, agentMetadata } = input;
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
  let alreadyHandled = new Set<string>();
  if (mentioned.length > 0 && (await jevRoutingMode()) === "jev") {
    const handoffRequesters = agentMetadata
      ? groupHandoffRequests({ [GROUP_CHAT_LABEL]: room.id }, agentMetadata)
        .filter((request) => request.threadId === thread.id)
        .map((request) => request.requesterBotId)
      : [];
    alreadyHandled = new Set([
      ...queuedTaskTargetsOf(entries, members),
      ...askedTargetsOf(entries, members),
      ...handoffRequesters,
      ...askBotDelegationInitiators(chains, botId),
    ]);
  }
  const candidates: Array<{ targetId: string; targetName: string; targetThread: GroupChatThread; member: GroupChatThread["members"][number]; target: BotSettingsValues["bots"][number] }> = [];
  const blocked: Array<{ targetName: string | null; reason: GroupRelayStopReason }> = [];
  for (const targetId of mentioned) {
    if (handled.delivered.has(targetId) || alreadyHandled.has(targetId)) continue;
    const target = values.bots.find((bot) => bot.id === targetId && !bot.archived);
    const targetThread = thread.members.some((entry) => entry.botId === targetId) ? thread : sourceThread;
    const member = targetThread?.members.find((entry) => entry.botId === targetId);
    if (!target || !targetThread || !member || (!member.agentId && !relay)) continue;
    const block = relayBlockReasonAny(chains, targetId, values);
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
    try {
      await deliverRoomMemberRelay({
        host, relay, room, values, sourceBotId: botId, sourceAgentId: agentId, sourceName: source.name,
        target, targetThread, member, messageId, prompt, replyText: reply, currentThreadId: thread.id, entries,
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

const CONFIRM_WAIT_TOOLS: ReadonlySet<string> = new Set([
  "show_card", "propose_skill", "propose_routine", "propose_changes", "propose_soul", "connect_app",
]);

function turnHasPendingCard(entries: readonly TurnEntry[]): boolean {
  for (const entry of entries) {
    const item = entry.item as unknown as Record<string, unknown> | undefined;
    if (!item) continue;
    if (item.type === "tool_call" && typeof item.name === "string") {
      const tool = botToolName(item.name);
      if (tool && CONFIRM_WAIT_TOOLS.has(tool) && item.status === "completed" && !item.error) return true;
    }
    if (item.type === "plugin" && item.kind === INTERACTION_CARD.kind) {
      const card = InteractionSchema.safeParse(item.data);
      if (card.success && (card.data.status === "pending" || card.data.status === "submitting")) return true;
    }
  }
  return false;
}

function trustedTodoDispatcher(
  chains: readonly GroupRelayChain[],
  values: BotSettingsValues,
  room: GroupChat,
  thread: GroupChatThread,
  botId: string,
  localServerId: string | null,
): string | null {
  if (!chains.length || chains.some((chain) => chain.room !== room.id || !chain.last)) return null;
  const senders = new Set(chains.map((chain) => chain.last));
  if (senders.size !== 1) return null;
  const dispatcher = [...senders][0]!;
  if (dispatcher === botId) return null;
  const bot = values.bots.find((entry) => entry.id === dispatcher && !entry.archived && (!entry.hostId || entry.hostId === localServerId));
  const inThread = thread.members.length ? thread.members.some((member) => member.botId === dispatcher) : room.members.some((member) => member.botId === dispatcher);
  return bot && inThread ? dispatcher : null;
}

/** Keeps automatic follow-up handoffs acyclic and stops ping-pong after one return to the requester. */
function todoDispatchBlocked(chains: readonly GroupRelayChain[], targetId: string, mode: "assign" | "fallback", limits: GroupRelayLimits): boolean {
  if (!chains.length) return true;
  for (const chain of chains) {
    const visits = chain.visits[targetId] ?? 0;
    if (mode === "assign") {
      if (visits > 0) return true;
    } else if (chain.last === targetId) {
      if (chain.returns >= 1) return true;
    } else if (visits > 0) {
      return true;
    }
    if (relayBlockReasonAny([chain], targetId, limits)) return true;
  }
  return false;
}

/** ask_bot room delegations carry an invocation suffix on the relay chain turn; their completion reports back separately. */
function promptWasAskBotDelegation(chains: readonly GroupRelayChain[]): boolean {
  return chains.some((chain) => /(?:^|:)(?:call|rpc|ordinal)-/.test(chain.turn));
}

interface NamedMember {
  botId: string;
  name: string;
}

function toolInputOf(detail: unknown): Record<string, unknown> | null {
  const input = (detail as { input?: unknown } | null)?.input;
  if (typeof input === "string") {
    try {
      const parsed = JSON.parse(input) as unknown;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
    } catch {
      return null;
    }
  }
  return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null;
}

function toolOutputTextOf(detail: unknown): string {
  const flatten = (value: unknown, depth = 0): string => {
    if (depth > 4 || value == null) return "";
    if (typeof value === "string") return value;
    if (Array.isArray(value)) return value.map((entry) => flatten(entry, depth + 1)).filter(Boolean).join("\n");
    if (typeof value === "object") {
      const record = value as { text?: unknown; content?: unknown };
      if (typeof record.text === "string") return record.text;
      if (record.content !== undefined) return flatten(record.content, depth + 1);
    }
    return "";
  };
  if (typeof detail === "string") return detail;
  if (!detail || typeof detail !== "object") return "";
  const record = detail as { output?: unknown; text?: unknown };
  if (record.output !== undefined) return flatten(record.output);
  return typeof record.text === "string" ? record.text : "";
}

function resolveNamedMember(members: readonly NamedMember[], value: string, allowPrefix = false): string | null {
  const wanted = value.trim();
  if (!wanted) return null;
  const exactId = members.find((member) => member.botId === wanted);
  if (exactId) return exactId.botId;
  const lower = wanted.toLocaleLowerCase();
  const named = members.filter((member) => member.name.trim().toLocaleLowerCase() === lower);
  if (named.length === 1) return named[0]!.botId;
  if (named.length > 1 || !allowPrefix) return null;
  const prefixes = members.filter((member) => {
    const shortId = member.botId.toLocaleLowerCase().replace(/^bot-/, "");
    return shortId.startsWith(lower) || member.name.trim().toLocaleLowerCase().startsWith(lower);
  });
  return prefixes.length === 1 ? prefixes[0]!.botId : null;
}

function completedToolCall(entry: TurnEntry, tool: string): { input: Record<string, unknown> | null; output: string } | null {
  const item = entry.item as unknown as { type?: string; name?: unknown; status?: unknown; error?: unknown; detail?: unknown };
  if (item.type !== "tool_call" || item.status !== "completed" || item.error || typeof item.name !== "string") return null;
  if (botToolName(item.name) !== tool) return null;
  return { input: toolInputOf(item.detail), output: toolOutputTextOf(item.detail) || toolOutputTextOf(item) };
}

function queuedTaskTargetFromOutput(output: string, members: readonly NamedMember[]): string | null {
  const prefix = "Created and queued ";
  const suffix = ". Its progress and result will be reported to this topic.";
  const text = output.trim();
  if (!text.startsWith(prefix) || !text.endsWith(suffix)) return null;
  const body = text.slice(prefix.length, -suffix.length);
  const matched = members.filter((member) => {
    if (!member.name) return false;
    const marker = ` for ${member.name}`;
    if (!body.endsWith(marker)) return false;
    return /^task-[a-z0-9]+ "[\s\S]*"$/.test(body.slice(0, -marker.length));
  });
  return matched.length === 1 ? matched[0]!.botId : null;
}

function askedTargetFromOutput(output: string, members: readonly NamedMember[]): string | null {
  const text = output.trim();
  const matched = new Set<string>();
  for (const member of members) {
    const name = member.name;
    if (!name) continue;
    const asked = text.startsWith(`Asked ${name} in chat `) && (
      /\. Use check_chat with that id for the answer\.$/u.test(text)
      || /, but its status could not be checked\. Do not ask again; use check_chat with that id for the answer\.$/u.test(text)
    );
    const described = text.startsWith(`${name} is still working in chat `)
      || text.startsWith(`${name} is waiting for the user to approve something in chat `)
      || text.startsWith(`${name} answered (chat `)
      || text.startsWith(`${name} finished in chat `)
      || text.startsWith(`${name}'s chat `);
    if (asked || described) matched.add(member.botId);
  }
  return matched.size === 1 ? [...matched][0]! : null;
}

/** Room members already queued by a successful create_task call in this turn. */
function queuedTaskTargetsOf(entries: readonly TurnEntry[], members: readonly NamedMember[]): Set<string> {
  const targets = new Set<string>();
  for (const entry of entries) {
    const call = completedToolCall(entry, "create_task");
    if (!call) continue;
    const fromOutput = call.output ? queuedTaskTargetFromOutput(call.output, members) : null;
    if (fromOutput) {
      targets.add(fromOutput);
      continue;
    }
    if (!call.input || call.input.start_now !== true || typeof call.input.assignee !== "string") continue;
    if (!call.output.includes("Created and queued")) continue;
    const botId = resolveNamedMember(members, call.input.assignee);
    if (botId) targets.add(botId);
  }
  return targets;
}

/** Room members already contacted by a completed ask_bot call in this turn. */
function askedTargetsOf(entries: readonly TurnEntry[], members: readonly NamedMember[]): Set<string> {
  const targets = new Set<string>();
  for (const entry of entries) {
    const call = completedToolCall(entry, "ask_bot");
    if (!call) continue;
    const output = call.output.trim();
    const fromOutput = output ? askedTargetFromOutput(output, members) : null;
    if (fromOutput) {
      targets.add(fromOutput);
      continue;
    }
    if (!call.input || typeof call.input.bot !== "string") continue;
    if (output && /^(?:There's no |There are no |More than one bot |This bot runs on another host|Couldn't |This member |You can only |This turn |This room request |In a room, |Give )/i.test(output)) continue;
    const botId = resolveNamedMember(members, call.input.bot, true);
    if (botId) targets.add(botId);
  }
  return targets;
}

/** Validated ask_bot relay chains name the direct requester that will receive its completion receipt. */
function askBotDelegationInitiators(chains: readonly GroupRelayChain[], selfBotId: string): string[] {
  const initiators: string[] = [];
  for (const chain of chains) {
    if (!/(?:^|:)(?:call|rpc|ordinal)-/.test(chain.turn)) continue;
    if (chain.last && chain.last !== selfBotId) initiators.push(chain.last);
  }
  return initiators;
}

async function sendTodoRelay(input: {
  host: BotsHost;
  relay: Relay | null;
  botId: string;
  agentId: string;
  values: BotSettingsValues;
  room: GroupChat;
  thread: GroupChatThread;
  reply: string;
  taskReference: string;
  targetId: string;
  chains: readonly GroupRelayChain[];
  turnIdentity: string;
  deliveryTurnKey: string;
  entries: readonly TurnEntry[];
  handled: TurnRelayState;
  mode: "assign" | "fallback";
}): Promise<boolean> {
  const { host, relay, botId, agentId, values, room, thread, reply, targetId, chains, turnIdentity, deliveryTurnKey, entries, handled, mode } = input;
  if (targetId === botId || handled.delivered.has(targetId)) return false;
  const target = values.bots.find((entry) => entry.id === targetId && !entry.archived);
  const member = thread.members.find((entry) => entry.botId === targetId);
  if (!target || !member) return false;
  if (todoDispatchBlocked(chains, targetId, mode, values)) return false;
  const askCount = countAskBotCalls(entries as unknown as Array<{ item?: { type?: string; name?: unknown; status?: unknown } }>);
  if (!reserveTurnDelivery(deliveryTurnKey, askCount)) return false;
  const source = values.bots.find((entry) => entry.id === botId);
  const paseo = host.paseo;
  if (!source || !paseo) {
    releaseTurnDelivery(deliveryTurnKey);
    return false;
  }
  const child = relayChainStepMany(chains, { source: agentId, turn: turnIdentity, target: targetId, authorBotId: botId });
  const messageId = relayMessageId(child);
  const prompt = groupPrompt({
    chat: room, self: target, bots: values.bots, history: [], text: reply, peer: source.name,
    coordination: { mode, task: input.taskReference },
  });
  try {
    if (!relay && !member.agentId) {
      releaseTurnDelivery(deliveryTurnKey);
      return false;
    }
    await deliverRoomMemberRelay({
      host, relay, room, values, sourceBotId: botId, sourceAgentId: agentId, sourceName: source.name,
      target, targetThread: thread, member, messageId, prompt, replyText: reply, currentThreadId: thread.id, entries,
    });
    handled.delivered.add(targetId);
    return true;
  } catch {
    releaseTurnDelivery(deliveryTurnKey);
    console.warn("[paseo-bot-chat] todo relay could not be delivered", { roomId: room.id, targetBotId: target.id });
    return false;
  }
}

/** Runs detached after turn.after: never blocks the finished reply or external delivery. */
async function runTurnTodo(input: {
  host: BotsHost;
  relay: Relay | null;
  botId: string;
  agentId: string;
  values: BotSettingsValues;
  room: GroupChat;
  thread: GroupChatThread;
  reply: string;
  turnId: string;
  turnIdentity: string;
  deliveryTurnKey: string;
  entries: readonly TurnEntry[];
  chains: readonly GroupRelayChain[];
  handled: TurnRelayState;
  agentMetadata?: Readonly<Record<string, unknown>>;
}): Promise<void> {
  const { host, relay, botId, agentId, values, room, thread, reply, turnId, turnIdentity, deliveryTurnKey, entries, chains, handled, agentMetadata } = input;
  const paseo = host.paseo;
  if (!paseo) return;
  if ((await jevRoutingMode()) !== "jev") return;
  if (thread.taskId) return;
  const initialServerId = await host.localServerId().catch(() => null);
  if (!isTodoAuthorAvailable(values, room, thread, botId, agentId, initialServerId)) return;
  const facts = factsFromEntries(entries);
  if (!facts) return;
  if (isInternalJevMessageText(facts.text)) return;
  if (!facts.peer && isRouteHistoryMessageIdExcluded(facts.clientMessageId, facts.messageId)) return;
  const promptChain = parseRelayMessageId(facts.clientMessageId) ?? parseRelayMessageId(facts.messageId);
  if (promptChain?.receipt || chains.some((chain) => chain.receipt)) return;
  if (promptWasAskBotDelegation(chains)) return;
  if (groupHandoffRequests({ [GROUP_CHAT_LABEL]: room.id }, agentMetadata).length > 0) return;
  const prompt = sanitizeJevPromptText(facts.text);
  if (!prompt) return;
  const members = room.members.flatMap((member) => {
    const bot = values.bots.find((entry) => entry.id === member.botId);
    return bot ? [{ botId: bot.id, name: bot.name }] : [];
  });
  if (queuedTaskTargetsOf(entries, members).size > 0) return;
  if (isInternalJevMessageText(reply)) return;
  const userBody = facts.peer ? "" : jevPromptBody(facts.text);
  if (!facts.peer && (mentionsEveryone(userBody) || mentionedBotIds(userBody, members, { includeEveryone: false }).length > 0)) return;
  if (mentionsEveryone(reply) || mentionedBotIds(reply, members, { includeEveryone: false }).length > 0) return;
  const replyText = sanitizeJevReplyText(reply, 4000).trim();
  if (!replyText) return;
  if (countAskBotCalls(entries as unknown as Array<{ item?: { type?: string; name?: unknown; status?: unknown } }>) > 0) return;
  if (turnHasPendingCard(entries)) return;
  if (entries.some((entry) => {
    const item = entry.item;
    return item.type === "tool_call" && (item.status === "running" || item.status === "pending");
  })) return;
  const excludeStableIds = new Set([facts.clientMessageId, facts.messageId].filter((id): id is string => !!id));
  const result = await evaluateJevTodo(host, {
    roomId: room.id,
    threadId: thread.id,
    botId,
    agentId,
    reply: replyText,
    prompt: facts.text,
  }, undefined, {
    loadHistory: ({ room: currentRoom, thread: currentThread, candidates }) =>
      loadTopicJevHistory(host, currentRoom, currentThread, candidates, { botId, agentId }, { excludeStableIds }),
  });
  if (!result.ok) return;
  if ((await jevRoutingMode()) !== "jev") return;
  const latestTurn = await readLatestTurn(host, agentId).catch(() => null);
  if (!latestTurn || latestTurn.facts?.turnKey !== turnId) return;
  const latestValues = await host.values().catch(() => null);
  if (!latestValues) return;
  const latestRoom = (latestValues.groupChats ?? []).find((entry) => entry.id === room.id);
  const latestThread = latestRoom?.threads.find((entry) => entry.id === thread.id);
  if (!latestRoom || !latestThread || latestThread.taskId) return;
  const latestServerId = await host.localServerId().catch(() => null);
  if (!isTodoAuthorAvailable(latestValues, latestRoom, latestThread, botId, agentId, latestServerId)) return;
  const takeOver = () => notifyRelayStopped(paseo, agentId, {
    turnKey: `${room.id}:${agentId}:${turnIdentity}`,
    roomId: room.id,
    noticed: handled.noticed,
    blocked: [{ targetName: null, reason: "takeover" }],
  });
  let targetId: string | null = null;
  if (result.kind === "assign") {
    targetId = result.botId;
  } else {
    targetId = facts.peer ? trustedTodoDispatcher(chains, latestValues, latestRoom, latestThread, botId, latestServerId) : null;
  }
  if (!targetId) {
    await takeOver();
    return;
  }
  const sent = await sendTodoRelay({
    host, relay, botId, agentId, values: latestValues, room: latestRoom, thread: latestThread, reply: replyText,
    taskReference: prompt, targetId,
    chains, turnIdentity, deliveryTurnKey, entries, handled,
    mode: result.kind,
  });
  if (!sent) await takeOver();
}

export async function turnStarted(host: BotsHost, journal: MemoryJournal, { agent }: { agent: Pick<PluginHookEvents["agent.turn.before"]["agent"], "id"> }): Promise<void> {
  const botId = await host.botIdOf(agent.id);
  if (botId) await journal.begin(botId);
}

export async function turnEnded(host: BotsHost, journal: MemoryJournal, scheduler: Pick<RoutineScheduler, "finished">, { agent, outcome, turnId }: { agent: Pick<PluginHookEvents["agent.turn.after"]["agent"], "id" | "title"> & { metadata?: Readonly<Record<string, unknown>> }; outcome: PluginHookEvents["agent.turn.after"]["outcome"]; turnId?: string | null; timeline?: unknown }, relay: Relay | null = null): Promise<void> {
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
  const privateBot = !topic && values && chat.botId && !chat.labels?.[GROUP_CHAT_LABEL] && !chat.labels?.[GROUP_THREAD_LABEL]
    ? values.bots.find((entry) => entry.id === chat.botId && !entry.archived) ?? null
    : null;
  const recommendationScope: RecommendationWatchScope | null = topic
    ? { kind: "group", roomId: topic.room.id, threadId: topic.thread.id }
    : privateBot
      ? { kind: "private", agentId: agent.id }
      : null;
  const recommendationTurnId = turnId ?? null;
  if (recommendationScope && recommendationTurnId) {
    noteRecommendationTurnEnded(host, recommendationScope, agent.id, recommendationTurnId);
  }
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
      ...(agent.metadata ? { agentMetadata: agent.metadata } : {}),
    })).catch(() => {});
    if (outcome.kind === "completed" && !chat.routineId && !thread.taskId && reply.trim()) {
      const turnKey = `${room.id}:${agent.id}:${resolved.identity}`;
      const handled = turnState(host, turnKey);
      if (!handled.todoStarted) {
        handled.todoStarted = true;
        void runTurnTodo({
          host, relay, botId: topic.botId, agentId: agent.id, values, room, thread, reply,
          turnId: turnId!, turnIdentity: resolved.identity, deliveryTurnKey,
          entries: entriesForTurn, chains: resolved.chains, handled,
          ...(agent.metadata ? { agentMetadata: agent.metadata } : {}),
        }).catch(() => {});
      }
    }
  }
  if (
    recommendationScope
    && recommendationTurnId
    && outcome.kind === "completed"
    && !chat.routineId
    && entries !== null
    && reply.trim()
  ) {
    void recommendFinishedTurn(host, {
      scope: recommendationScope,
      agentId: agent.id,
      turnId: recommendationTurnId,
      reply,
      entries,
    }).catch(() => {});
  }
}
