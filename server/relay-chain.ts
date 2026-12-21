import { agentMessageIdOf, turnMessageIds } from "./turn-reader";
import {
  GROUP_MESSAGE_MARKER, GROUP_PEER_MARKER, GROUP_RELAY_MAX_TARGETS, GROUP_RELAY_STOP_CARD,
  parseRelayMessageId, relayChainStepMany, relayOriginChain, type GroupRelayChain, type GroupRelayStopReason,
} from "../shared/group-chat";
import { BOT_LABEL, GROUP_CHAT_LABEL, GROUP_THREAD_LABEL } from "../shared/bot";
import { botToolName } from "../shared/bot-tools";
import { findRoomThreadAgents } from "./chats";
import type { BotsHost } from "./host";
import type { PaseoApi } from "./paseo";

/** Prompt facts carried by a turn's last prompting item (a user message or a projected agent message). */
export interface PromptFacts {
  text: string;
  clientMessageId: string | null;
  messageId: string | null;
  turnKey: string;
  /** True when the prompting item came from another agent rather than the user. */
  peer: boolean;
}

type ItemLike = {
  type?: string;
  text?: unknown;
  name?: unknown;
  status?: unknown;
  messageId?: unknown;
  clientMessageId?: unknown;
  callId?: unknown;
  agentMessage?: { text?: unknown };
  detail?: { text?: unknown };
};
type EntryLike = { turnId?: unknown; seqStart?: unknown; item?: ItemLike };

const ROOM_AGENT_CACHE_TTL_MS = 30_000;
const INSTRUCTION_LINE = "只回应用户，不要替其他成员发言，也不要输出“成员名：”前缀。";

/**
 * Classifies a group prompt by the plugin-added framing boundary, not by the
 * last marker anywhere in the body. Quoted markers inside the user's or a
 * peer's text therefore cannot flip the source; tokenless legacy prompts still
 * work (a legacy peer prompt carries the peer boundary before its body).
 */
export function promptSource(text: string): "peer" | "user" {
  const peerBoundary = `\n\n${INSTRUCTION_LINE}\n\n${GROUP_PEER_MARKER}\n\n`;
  const humanBoundary = `\n\n${INSTRUCTION_LINE}\n\n${GROUP_MESSAGE_MARKER}\n\n`;
  const peerAt = text.indexOf(peerBoundary);
  const humanAt = text.indexOf(humanBoundary);
  if (peerAt >= 0 && (humanAt < 0 || peerAt < humanAt)) return "peer";
  if (humanAt >= 0) return "user";
  const trimmed = text.trimStart();
  if (trimmed.startsWith(GROUP_PEER_MARKER)) return "peer";
  if (trimmed.startsWith(GROUP_MESSAGE_MARKER)) return "user";
  return text.lastIndexOf(GROUP_PEER_MARKER) > text.lastIndexOf(GROUP_MESSAGE_MARKER) ? "peer" : "user";
}

/** Register before starting the member so even an immediate reply can be
 * attributed. A channel outage must not prevent the local handoff. */
export async function trackRoomReply(
  host: BotsHost, source: string, entries: readonly EntryLike[], agentId: string, messageId: string, memberName: string,
) {
  if (!host.hasChannels) return;
  const prompts = turnMessageIds(entries);
  if (!prompts.some((id) => id.startsWith("channel-") || parseRelayMessageId(id))) return;
  await host.requireChannels().followRelay?.(source, prompts, agentId, messageId, memberName)
    .catch(() => console.warn("Bot Chat could not register an external room reply."));
}

function agentMessageTextOf(item: ItemLike): string | null {
  if (typeof item.agentMessage?.text === "string") return item.agentMessage.text;
  if (typeof item.detail?.text === "string") return item.detail.text;
  return null;
}

/**
 * Reads the last prompting item in a turn. Agent-sourced prompts (mentions, room
 * ask_bot, completion updates) are projected by Paseo as `tool_call` items named
 * `agent_message` with `callId: paseo-agent-message:<messageId>`; the delivery id
 * there carries the relay token. Older/human prompts stay `user_message` rows.
 */
function promptFactsOfEntry(entry: EntryLike): PromptFacts | null {
  const item = entry.item;
  if (!item) return null;
  const turnId = typeof entry.turnId === "string" && entry.turnId ? entry.turnId : null;
  const seq = typeof entry.seqStart === "number" ? `seq:${entry.seqStart}` : null;
  if (item.type === "user_message" && typeof item.text === "string") {
    const clientMessageId = typeof item.clientMessageId === "string" ? item.clientMessageId : null;
    const messageId = typeof item.messageId === "string" ? item.messageId : null;
    const token = parseRelayMessageId(clientMessageId ?? undefined) ?? parseRelayMessageId(messageId ?? undefined);
    const peer = token !== null || promptSource(item.text) === "peer";
    return { text: item.text, clientMessageId, messageId, turnKey: turnId ?? messageId ?? clientMessageId ?? seq ?? "latest", peer };
  }
  if (item.type === "tool_call") {
    const id = agentMessageIdOf(item);
    const direct = typeof item.agentMessage?.text === "string" ? item.agentMessage.text : null;
    const isAgentMessage = direct !== null || item.name === "agent_message";
    const text = id && isAgentMessage ? direct ?? agentMessageTextOf(item) : null;
    if (id && text !== null) {
      return { text, clientMessageId: id, messageId: id, turnKey: turnId ?? id ?? seq ?? "latest", peer: true };
    }
  }
  return null;
}

/** Every prompting item in a turn (batched agent prompts and human steers), oldest first. */
export function promptFactsList(entries: readonly EntryLike[]): PromptFacts[] {
  const facts: PromptFacts[] = [];
  for (const entry of entries) {
    const next = promptFactsOfEntry(entry);
    if (next) facts.push(next);
  }
  return facts;
}

export function factsFromEntries(entries: readonly EntryLike[]): PromptFacts | null {
  return promptFactsList(entries).at(-1) ?? null;
}

/** Completed room ask_bot calls made in a turn (the current running call is not counted). */
export function countAskBotCalls(entries: readonly EntryLike[]): number {
  let count = 0;
  for (const entry of entries) {
    const item = entry.item;
    if (!item || item.type !== "tool_call" || typeof item.name !== "string") continue;
    if (botToolName(item.name) !== "ask_bot" || item.status === "running") continue;
    count += 1;
  }
  return count;
}

/** Reads the latest whole turn's prompting messages and entries. */
export async function readLatestTurn(host: BotsHost, agentId: string): Promise<{ facts: PromptFacts | null; factsList: PromptFacts[]; entries: EntryLike[] } | null> {
  const paseo = host.paseo;
  if (!paseo) return null;
  const timeline = paseo.agents.ref(agentId)?.timeline;
  if (!timeline || typeof timeline.refetch !== "function") return null;
  const page = await timeline
    .refetch({ direction: "tail", projection: "projected", limit: 1, wholeTurns: true })
    .catch(() => null);
  if (!page || page.error) return null;
  const entries = (page.entries ?? []) as unknown as EntryLike[];
  const factsList = promptFactsList(entries);
  return { facts: factsList.at(-1) ?? null, factsList, entries };
}

export async function readLatestPrompt(host: BotsHost, agentId: string): Promise<PromptFacts | null> {
  return (await readLatestTurn(host, agentId))?.facts ?? null;
}

/**
 * Chains carried by one finished turn. When the last prompt is human (for
 * example a human steer), it starts a fresh human chain as before. When the
 * last prompt came from a peer, every peer prompt batched into the turn
 * contributes its own chain so a later mention must satisfy all of them.
 */
export function turnRelayChains(input: {
  roomId: string;
  botId: string;
  agentId: string;
  turn: string;
  entries: readonly EntryLike[];
}): GroupRelayChain[] | null {
  const factsList = promptFactsList(input.entries);
  const last = factsList.at(-1);
  if (!last) return null;
  const chainFor = (facts: PromptFacts) => chainFromPrompt({
    roomId: input.roomId, botId: input.botId, agentId: input.agentId, turn: input.turn,
    text: facts.text, clientMessageId: facts.clientMessageId, messageId: facts.messageId,
  });
  if (!last.peer) return [chainFor(last)];
  // A human message resets the relay chain: only peer prompts after the last
  // human prompt contribute to this turn's relay constraints.
  let lastHuman = -1;
  for (let index = factsList.length - 1; index >= 0; index--) {
    if (!factsList[index]!.peer) { lastHuman = index; break; }
  }
  const peerFacts = factsList.slice(lastHuman + 1).filter((facts) => facts.peer);
  const chains: GroupRelayChain[] = [];
  const seen = new Set<string>();
  for (const facts of peerFacts) {
    const chain = chainFor(facts);
    const key = JSON.stringify(chain);
    if (seen.has(key)) continue;
    seen.add(key);
    chains.push(chain);
  }
  return chains.length > 0 ? chains : null;
}

export { relayChainStepMany };

/**
 * Resolves the chain a prompt belongs to. The plugin's own relay token always
 * wins first (and must name this room and target bot), so markers quoted in a
 * relayed reply body can never reset depth. Only tokenless prompts fall back to
 * legacy peer framing or a fresh human chain.
 */
export function chainFromPrompt(input: {
  roomId: string;
  botId?: string | null;
  agentId: string;
  text: string;
  clientMessageId?: string | null;
  messageId?: string | null;
  turn: string;
}): GroupRelayChain {
  const token = parseRelayMessageId(input.clientMessageId ?? undefined) ?? parseRelayMessageId(input.messageId ?? undefined);
  if (token && token.room === input.roomId && (!input.botId || token.target === input.botId)) return token;
  const origin = (legacy: boolean) => relayOriginChain({
    chain: `${legacy ? "peer" : "human"}:${input.roomId}:${input.turn}`, room: input.roomId, agentId: input.agentId, turn: input.turn, legacy,
  });
  return origin(promptSource(input.text) === "peer");
}

/** Per-key serial queue (single-flight relay deliveries, room member creation and handoffs). */
const locks = new Map<string, Promise<unknown>>();
export function withRelayLock<T>(key: string, work: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(work);
  const settled = next.then(() => {}, () => {});
  locks.set(key, settled);
  void settled.finally(() => { if (locks.get(key) === settled) locks.delete(key); });
  return next;
}

/**
 * Deliveries made from one turn (mentions plus room ask_bot calls) share the
 * same three-target fan-out budget. The map covers in-flight tool calls while
 * the timeline count keeps the limit after a restart.
 */
const turnDeliveries = new Map<string, { count: number; at: number }>();
const TURN_DELIVERY_TTL_MS = 30 * 60_000;

const hostScopes = new WeakMap<object, number>();
let nextHostScope = 0;

/** Isolates per-host in-memory budgets so two hosts or tests never share a turn key. */
export function relayScope(host: BotsHost): string {
  let scope = hostScopes.get(host as unknown as object);
  if (scope === undefined) {
    scope = ++nextHostScope;
    hostScopes.set(host as unknown as object, scope);
  }
  return `h${scope}`;
}

export function reserveTurnDelivery(key: string, alreadyUsed = 0): boolean {
  const now = Date.now();
  const existing = turnDeliveries.get(key);
  const stored = existing && now - existing.at < TURN_DELIVERY_TTL_MS ? existing.count : 0;
  const used = Math.max(stored, alreadyUsed);
  if (used >= GROUP_RELAY_MAX_TARGETS) return false;
  turnDeliveries.set(key, { count: used + 1, at: now });
  if (turnDeliveries.size > 500) turnDeliveries.delete(turnDeliveries.keys().next().value!);
  return true;
}

export function releaseTurnDelivery(key: string): void {
  const existing = turnDeliveries.get(key);
  if (!existing) return;
  if (existing.count <= 1) turnDeliveries.delete(key);
  else turnDeliveries.set(key, { count: existing.count - 1, at: Date.now() });
}

/** Fallback per-turn ordinal when a direct call has no request identity (never collapses two calls). */
const askOrdinals = new Map<string, number>();
export function nextAskBotOrdinal(key: string): number {
  const next = (askOrdinals.get(key) ?? 0) + 1;
  askOrdinals.set(key, next);
  if (askOrdinals.size > 500) askOrdinals.delete(askOrdinals.keys().next().value!);
  return next;
}

/**
 * Room member agent lookup with a short-lived cache for freshly created agents.
 * A failed discovery RPC is reported separately so callers never create a
 * duplicate agent just because the list call failed.
 */
const roomAgentCaches = new WeakMap<object, Map<string, { agentId: string; at: number }>>();

function roomAgentKey(roomId: string, threadId: string, botId: string): string {
  return `${roomId}:${threadId}:${botId}`;
}

export function rememberRoomMemberAgent(host: BotsHost, roomId: string, threadId: string, botId: string, agentId: string): void {
  let cache = roomAgentCaches.get(host as unknown as object);
  if (!cache) {
    cache = new Map();
    roomAgentCaches.set(host as unknown as object, cache);
  }
  cache.set(roomAgentKey(roomId, threadId, botId), { agentId, at: Date.now() });
  if (cache.size > 500) cache.delete(cache.keys().next().value!);
}

export async function resolveRoomMemberAgent(host: BotsHost, input: {
  roomId: string;
  threadId: string;
  botId: string;
  knownAgentId: string | null;
  threadIds: readonly string[];
}): Promise<{ agentId: string | null; failed: boolean }> {
  let fallbackKnown: string | null = null;
  if (input.knownAgentId) {
    const handle = host.paseo?.agents.ref(input.knownAgentId);
    if (!handle || typeof handle.refresh !== "function") return { agentId: input.knownAgentId, failed: false };
    let snapshot: Awaited<ReturnType<typeof handle.refresh>>;
    try {
      snapshot = await handle.refresh();
    } catch (error) {
      console.warn("[paseo-bot-chat] couldn't verify a room member chat", error);
      return { agentId: null, failed: true };
    }
    const labels = snapshot?.agent.labels;
    if (
      snapshot && !snapshot.agent.archivedAt
      && labels?.[BOT_LABEL] === input.botId
      && labels[GROUP_CHAT_LABEL] === input.roomId
      && (!labels[GROUP_THREAD_LABEL] || labels[GROUP_THREAD_LABEL] === input.threadId)
    ) {
      return { agentId: input.knownAgentId, failed: false };
    }
    // A null refresh is ambiguous: it can mean a deleted agent or a host that
    // cannot resolve pre-existing agents. Try discovery first, then keep the
    // configured id rather than creating a duplicate. An explicit archived or
    // mismatched snapshot is never revived and falls through to discovery.
    if (!snapshot) fallbackKnown = input.knownAgentId;
  }
  const cache = roomAgentCaches.get(host as unknown as object);
  const cached = cache?.get(roomAgentKey(input.roomId, input.threadId, input.botId));
  if (cached && Date.now() - cached.at < ROOM_AGENT_CACHE_TTL_MS) {
    const handle = host.paseo?.agents.ref(cached.agentId);
    if (!handle || typeof handle.refresh !== "function") return { agentId: cached.agentId, failed: false };
    let snapshot: Awaited<ReturnType<typeof handle.refresh>>;
    try {
      snapshot = await handle.refresh();
    } catch (error) {
      console.warn("[paseo-bot-chat] couldn't verify a cached room member chat", error);
      return { agentId: null, failed: true };
    }
    const labels = snapshot?.agent.labels;
    if (
      snapshot && !snapshot.agent.archivedAt
      && labels?.[BOT_LABEL] === input.botId
      && labels[GROUP_CHAT_LABEL] === input.roomId
      && (!labels[GROUP_THREAD_LABEL] || labels[GROUP_THREAD_LABEL] === input.threadId)
    ) {
      return { agentId: cached.agentId, failed: false };
    }
    cache!.delete(roomAgentKey(input.roomId, input.threadId, input.botId));
  }
  try {
    const found = await findRoomThreadAgents(host, input.roomId, input.botId, input.threadIds);
    const agentId = found.get(input.threadId) ?? fallbackKnown;
    if (agentId) rememberRoomMemberAgent(host, input.roomId, input.threadId, input.botId, agentId);
    return { agentId, failed: false };
  } catch (error) {
    console.warn("[paseo-bot-chat] couldn't check a room member's started chat", error);
    return { agentId: null, failed: true };
  }
}

/** Appends a visible warning in the author's chat (and logs it) when a relay hits a limit. */
export async function publishRelayStop(
  paseo: PaseoApi,
  agentId: string,
  input: { roomId: string; reason: GroupRelayStopReason; targetName: string | null; turnKey: string },
): Promise<void> {
  console.warn("[paseo-bot-chat] relay stopped by its chain limit", {
    agentId, roomId: input.roomId, reason: input.reason, target: input.targetName ?? undefined,
  });
  try {
    await paseo.agents.ref(agentId).timeline.append({
      type: "plugin",
      id: `relay-stop:${input.turnKey}:${input.reason}:${input.targetName ?? ""}`,
      ...GROUP_RELAY_STOP_CARD,
      data: { roomId: input.roomId, reason: input.reason, targetName: input.targetName },
    });
  } catch (error) {
    console.warn("[paseo-bot-chat] couldn't record a relay limit notice", error);
  }
}
