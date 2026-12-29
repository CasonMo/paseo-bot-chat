import { BOT_LABEL, GROUP_CHAT_LABEL, GROUP_THREAD_LABEL, type GroupChat } from "../shared/bot";
import { GROUP_PEER_MARKER } from "../shared/group-chat";
import type { RoomRouteCandidate } from "../shared/room-routing";
import { isInternalJevMessageText, isInternalRouteMessageIdExcluded, isRouteHistoryMessageIdExcluded, selectJevRouteHistory, type JevHistoryMessage, type JevRouteHistoryCandidate } from "../shared/route-history";
import type { BotsHost } from "./host";

const HISTORY_TAIL_LIMIT = 40;
const HISTORY_LOAD_TIMEOUT_MS = 1_500;
const HISTORY_CONCURRENCY = 4;

export interface JevHistoryHint {
  botId: string | null;
  agentId: string | null;
}

async function withDeadline<T>(promise: Promise<T>, deadline: number): Promise<T | null> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    void promise.catch(() => {});
    return null;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), remaining);
        timer.unref?.();
      }),
    ]);
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function timestampOf(entry: unknown): number {
  const value = (entry as { timestamp?: unknown } | null)?.timestamp;
  if (typeof value !== "string") return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function turnIdOf(entry: unknown): string | null {
  const value = (entry as { turnId?: unknown } | null)?.turnId;
  return typeof value === "string" && value ? value : null;
}

interface TopicAgentTail {
  botId: string;
  memberIndex: number;
  entries: unknown[];
}

/** Turns prompted by internal notices/card receipts must not leak their assistant reply into follow-up or history logic. */
function excludedTurnIds(tail: TopicAgentTail): Set<string> {
  const excluded = new Set<string>();
  for (const entry of tail.entries) {
    const item = (entry as { item?: Record<string, unknown> } | null)?.item;
    const turnId = turnIdOf(entry);
    if (!item || !turnId || item.type !== "user_message") continue;
    if (
      isInternalRouteMessageIdExcluded(
        typeof item.messageId === "string" ? item.messageId : null,
        typeof item.clientMessageId === "string" ? item.clientMessageId : null,
      )
      || isInternalJevMessageText(typeof item.text === "string" ? item.text : "")
    ) excluded.add(turnId);
  }
  return excluded;
}

async function loadTopicAgentTails(
  host: BotsHost,
  room: GroupChat,
  thread: GroupChat["threads"][number],
  candidates: readonly RoomRouteCandidate[],
  hint?: JevHistoryHint | null,
): Promise<TopicAgentTail[]> {
  const paseo = host.paseo;
  if (!paseo || !candidates.length) return [];
  const deadline = Date.now() + HISTORY_LOAD_TIMEOUT_MS;
  let discovered: Map<string, string> | null = null;
  const needsDiscovery = candidates.some((candidate) => {
    const member = thread.members.find((entry) => entry.botId === candidate.botId);
    return !member?.agentId && !(hint?.agentId && hint.botId === candidate.botId);
  });
  if (needsDiscovery && typeof paseo.agents.list === "function") {
    discovered = new Map();
    const loose = new Map<string, string[]>();
    try {
      const page = await withDeadline(paseo.agents.list({
        filter: { labels: { [GROUP_CHAT_LABEL]: room.id }, includeBackground: true },
        page: { limit: 200 },
      }), deadline);
      for (const entry of page?.entries ?? []) {
        const agent = entry.agent;
        const botId = agent?.labels?.[BOT_LABEL];
        if (!botId || agent.archivedAt || agent.labels?.[GROUP_CHAT_LABEL] !== room.id) continue;
        const threadLabel = agent.labels?.[GROUP_THREAD_LABEL];
        if (threadLabel === thread.id) {
          if (!discovered.has(botId)) discovered.set(botId, agent.id);
        } else if (!threadLabel) {
          const ids = loose.get(botId) ?? [];
          ids.push(agent.id);
          loose.set(botId, ids);
        }
      }
      if (room.threads.length === 1) {
        for (const [botId, ids] of loose) {
          if (!discovered.has(botId) && ids.length === 1) discovered.set(botId, ids[0]!);
        }
      }
    } catch {
      discovered = new Map();
    }
  }
  const loadMember = async (candidate: RoomRouteCandidate, memberIndex: number): Promise<TopicAgentTail | null> => {
    try {
      const member = thread.members.find((entry) => entry.botId === candidate.botId);
      const agentId = member?.agentId
        ?? (hint?.agentId && hint.botId === candidate.botId ? hint.agentId : null)
        ?? discovered?.get(candidate.botId)
        ?? null;
      if (!agentId || Date.now() >= deadline) return null;
      const snapshot = await paseo.agents.ref(agentId).refresh();
      if (Date.now() >= deadline) return null;
      const agent = snapshot?.agent;
      const labels = agent?.labels;
      const threadLabel = labels?.[GROUP_THREAD_LABEL];
      // Older room agents predate the thread label. Trust their thread member entry,
      // and mirror channel-manager's rightThread rule.
      const rightThread = threadLabel === thread.id || (!threadLabel && (room.threads.length === 1 || agentId === member?.agentId));
      if (!agent || agent.archivedAt || labels?.[BOT_LABEL] !== candidate.botId || labels?.[GROUP_CHAT_LABEL] !== room.id || !rightThread) return null;
      if (Date.now() >= deadline) return null;
      const page = await paseo.agents.ref(agentId).timeline.refetch({ direction: "tail", projection: "projected", limit: HISTORY_TAIL_LIMIT });
      if (!page || page.error || !Array.isArray(page.entries)) return null;
      return { botId: candidate.botId, memberIndex, entries: page.entries as unknown[] };
    } catch {
      return null;
    }
  };
  const all: TopicAgentTail[] = [];
  let cursor = 0;
  const worker = async () => {
    while (cursor < candidates.length && Date.now() < deadline) {
      const index = cursor++;
      const loaded = await withDeadline(loadMember(candidates[index]!, index), deadline);
      if (loaded) all.push(loaded);
    }
  };
  await Promise.all(Array.from({ length: Math.min(HISTORY_CONCURRENCY, candidates.length) }, worker));
  return all;
}

/** Reads a bounded projected tail from active local agents in one room topic. Never throws. */
export async function loadTopicJevHistory(
  host: BotsHost,
  room: GroupChat,
  thread: GroupChat["threads"][number],
  candidates: readonly RoomRouteCandidate[],
  hint?: JevHistoryHint | null,
  options?: { excludeStableIds?: ReadonlySet<string> },
): Promise<JevHistoryMessage[]> {
  const tails = await loadTopicAgentTails(host, room, thread, candidates, hint);
  const items: JevRouteHistoryCandidate[] = [];
  for (const tail of tails) {
    const candidate = candidates[tail.memberIndex];
    if (!candidate) continue;
    const excludedTurns = excludedTurnIds(tail);
    const lastAssistantIndexByTurn = new Map<string, number>();
    for (const [entryIndex, entry] of tail.entries.entries()) {
      const item = (entry as { item?: Record<string, unknown> } | null)?.item;
      if (item?.type !== "assistant_message") continue;
      const turnId = turnIdOf(entry);
      if (!turnId || excludedTurns.has(turnId)) continue;
      const messageId = typeof item.messageId === "string" ? item.messageId : null;
      const clientMessageId = typeof item.clientMessageId === "string" ? item.clientMessageId : null;
      if (isRouteHistoryMessageIdExcluded(messageId, clientMessageId)) continue;
      const raw = typeof item.text === "string" ? item.text : "";
      if (!raw.trim() || isInternalJevMessageText(raw)) continue;
      lastAssistantIndexByTurn.set(turnId, entryIndex);
    }
    for (const [entryIndex, entry] of tail.entries.entries()) {
      const item = (entry as { item?: Record<string, unknown> } | null)?.item;
      if (!item) continue;
      const turnId = turnIdOf(entry);
      if (turnId && excludedTurns.has(turnId)) continue;
      const at = timestampOf(entry);
      const order = tail.memberIndex * 100_000 + entryIndex;
      if (item.type === "user_message") {
        if (Array.isArray(item.images) && item.images.length > 0) continue;
        const messageId = typeof item.messageId === "string" ? item.messageId : null;
        const clientMessageId = typeof item.clientMessageId === "string" ? item.clientMessageId : null;
        if (isRouteHistoryMessageIdExcluded(messageId, clientMessageId)) continue;
        if (options?.excludeStableIds && (
          (messageId !== null && options.excludeStableIds.has(messageId))
          || (clientMessageId !== null && options.excludeStableIds.has(clientMessageId))
        )) continue;
        const raw = typeof item.text === "string" ? item.text : "";
        if (isInternalJevMessageText(raw)) continue;
        if (raw.trim()) items.push({ role: "user", text: raw, at, order, stableId: clientMessageId ?? messageId });
      } else if (item.type === "assistant_message") {
        if (turnId && lastAssistantIndexByTurn.get(turnId) !== entryIndex) continue;
        const messageId = typeof item.messageId === "string" ? item.messageId : null;
        const clientMessageId = typeof item.clientMessageId === "string" ? item.clientMessageId : null;
        if (isRouteHistoryMessageIdExcluded(messageId, clientMessageId)) continue;
        const raw = typeof item.text === "string" ? item.text : "";
        if (isInternalJevMessageText(raw)) continue;
        if (raw.trim()) items.push({ role: "assistant", text: raw, at, order, stableId: null, botId: candidate.botId });
      }
    }
  }
  return selectJevRouteHistory(items, candidates);
}

export interface TopicFollowUpState {
  lastReplyBotId: string | null;
  unansweredDeliveryBotId: string | null;
}

/** Derives follow-up hints from the same validated, bounded tails used for routing history. */
export async function loadTopicFollowUpState(
  host: BotsHost,
  room: GroupChat,
  thread: GroupChat["threads"][number],
  candidates: readonly RoomRouteCandidate[],
  hint?: JevHistoryHint | null,
): Promise<TopicFollowUpState> {
  const tails = await loadTopicAgentTails(host, room, thread, candidates, hint);
  const deliveries = new Map<string, {
    at: number;
    order: number;
    botIds: Set<string>;
    memberIndex: number;
    turnIds: Map<string, string | null>;
  }>();
  const lastReplyByBot = new Map<string, { at: number; order: number; turnId: string | null }>();
  const answeredTurnsByBot = new Map<string, Set<string>>();
  let lastReply: { botId: string; at: number; order: number } | null = null;
  for (const tail of tails) {
    const excludedTurns = excludedTurnIds(tail);
    for (const [entryIndex, entry] of tail.entries.entries()) {
      const item = (entry as { item?: Record<string, unknown> } | null)?.item;
      if (!item) continue;
      const turnId = turnIdOf(entry);
      if (turnId && excludedTurns.has(turnId)) continue;
      const at = timestampOf(entry);
      const order = tail.memberIndex * 100_000 + entryIndex;
      if (item.type === "user_message") {
        const messageId = typeof item.messageId === "string" ? item.messageId : null;
        const clientMessageId = typeof item.clientMessageId === "string" ? item.clientMessageId : null;
        if (isRouteHistoryMessageIdExcluded(messageId, clientMessageId)) continue;
        const raw = typeof item.text === "string" ? item.text : "";
        if (raw.includes(GROUP_PEER_MARKER) || isInternalJevMessageText(raw)) continue;
        const stable = clientMessageId || messageId || `${at}:${raw}`;
        const existing = deliveries.get(stable);
        if (existing) {
          const newer = at > existing.at || (at === existing.at && order > existing.order);
          if (newer) {
            existing.at = at;
            existing.order = order;
            existing.memberIndex = tail.memberIndex;
          }
          existing.botIds.add(tail.botId);
          if (newer || !existing.turnIds.has(tail.botId)) existing.turnIds.set(tail.botId, turnId);
        } else {
          deliveries.set(stable, {
            at, order, botIds: new Set([tail.botId]), memberIndex: tail.memberIndex,
            turnIds: new Map([[tail.botId, turnId]]),
          });
        }
      } else if (item.type === "assistant_message") {
        const messageId = typeof item.messageId === "string" ? item.messageId : null;
        const clientMessageId = typeof item.clientMessageId === "string" ? item.clientMessageId : null;
        if (isRouteHistoryMessageIdExcluded(messageId, clientMessageId)) continue;
        const raw = typeof item.text === "string" ? item.text : "";
        if (!raw.trim() || isInternalJevMessageText(raw)) continue;
        if (turnId) {
          const answered = answeredTurnsByBot.get(tail.botId) ?? new Set<string>();
          answered.add(turnId);
          answeredTurnsByBot.set(tail.botId, answered);
        }
        const existing = lastReplyByBot.get(tail.botId);
        if (!existing || at > existing.at || (at === existing.at && order > existing.order)) {
          lastReplyByBot.set(tail.botId, { at, order, turnId });
        }
        if (!lastReply || at > lastReply.at || (at === lastReply.at && order > lastReply.order)) {
          lastReply = { botId: tail.botId, at, order };
        }
      }
    }
  }
  let latestDelivery: { at: number; order: number; botIds: Set<string>; memberIndex: number; turnIds: Map<string, string | null> } | null = null;
  for (const delivery of deliveries.values()) {
    if (!latestDelivery || delivery.at > latestDelivery.at || (delivery.at === latestDelivery.at && delivery.order > latestDelivery.order)) {
      latestDelivery = delivery;
    }
  }
  let unansweredDeliveryBotId: string | null = null;
  if (latestDelivery && latestDelivery.botIds.size === 1) {
    const botId = [...latestDelivery.botIds][0]!;
    const reply = lastReplyByBot.get(botId);
    const deliveryTurnId = latestDelivery.turnIds.get(botId) ?? null;
    const timestampAnswered = !!reply && (reply.at > latestDelivery.at || (reply.at === latestDelivery.at && reply.order > latestDelivery.order));
    const answered = deliveryTurnId
      ? (answeredTurnsByBot.get(botId)?.has(deliveryTurnId) ?? false)
        || (!!reply && reply.turnId === null && timestampAnswered)
      : timestampAnswered;
    if (!answered) unansweredDeliveryBotId = botId;
  }
  return { lastReplyBotId: lastReply?.botId ?? null, unansweredDeliveryBotId };
}
