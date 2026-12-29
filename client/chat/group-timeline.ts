import { useMemo, useRef } from "react";
import { BOT_LABEL, GROUP_CHAT_LABEL, GROUP_THREAD_LABEL, type Bot, type GroupChatThreadMember } from "../../shared/bot";
import { GROUP_PEER_MARKER, groupDisplayText, type GroupHistoryMessage } from "../../shared/group-chat";
import { proposalIdOf } from "../../shared/proposals";
import { isInternalJevMessageText, isInternalRouteMessageIdExcluded, isRouteHistoryMessageIdExcluded, type JevRouteHistoryCandidate } from "../../shared/route-history";
import type { ChatState } from "../useChat";
import { buildRows, type StreamEntry, type StreamRow } from "./stream/model";

export interface MemberEntry {
  member: GroupChatThreadMember;
  bot: Bot;
}

interface GroupRow {
  key: string;
  /** The original Paseo row key, for bookmarks; merged user rows display a synthetic key. */
  bookmarkKey: string;
  row: StreamRow;
  member: MemberEntry | null;
  /** The member whose chat produced the row, even when it renders as a full-width user message. */
  owner: MemberEntry;
  chat: ChatState;
  /** Tool calls and tool groups: folded by default in the room. */
  process: boolean;
}

export type DisplayRow = { kind: "row"; item: GroupRow } | { kind: "process"; turnKey: string; name: string; count: number; key: string };
export const displayRowKey = (row: DisplayRow) => (row.kind === "process" ? row.key : row.item.key);

const SHOWN: ReadonlySet<StreamRow["kind"]> = new Set(["assistant", "thought", "todo", "tool", "tool-group", "notification", "relay-stop", "interaction", "handoff", "task-run"]);

export interface GroupTimelineScope {
  roomId: string;
  threadId: string;
  /** Used to apply the single-thread legacy fallback when an old agent has no thread label. */
  threadCount?: number;
}

interface MemberProjection {
  botId: string;
  agentId: string;
  entries: ChatState["entries"];
  running: boolean;
  rows: StreamRow[];
}

interface ProjectionCache {
  scopeKey: string;
  byMember: Map<string, MemberProjection>;
}

function routeAgentValidFor(entry: MemberEntry | undefined, chat: ChatState | undefined, scope: GroupTimelineScope | undefined): boolean {
  const agent = chat?.agent;
  if (!entry?.member.agentId || !agent || !scope || agent.archivedAt) return false;
  const labels = agent.labels;
  if (!labels) return false;
  if (labels[BOT_LABEL] !== entry.bot.id || labels[GROUP_CHAT_LABEL] !== scope.roomId) return false;
  const agentId = (agent as { id?: unknown }).id;
  const sameAgent = typeof agentId !== "string" || agentId === entry.member.agentId;
  const threadLabel = labels[GROUP_THREAD_LABEL];
  const rightThread = threadLabel === scope.threadId || (!threadLabel && (scope.threadCount === 1 || (typeof agentId === "string" && agentId === entry.member.agentId)));
  return sameAgent && rightThread;
}

function chatIsRunning(chat: ChatState | undefined): boolean {
  const status = chat?.agent?.status;
  return status === "running" || status === "initializing";
}

function memberCacheKey(botId: string, agentId: string): string {
  return `${botId}\u0000${agentId}`;
}

/** Bounded comparison for a rebuilt card or todo activity; returns false rather than guessing past the limit. */
function sameBoundedValue(left: unknown, right: unknown, depth = 0): boolean {
  if (Object.is(left, right)) return true;
  if (depth >= 6 || !left || !right || typeof left !== "object" || typeof right !== "object") return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length &&
      left.every((value, index) => sameBoundedValue(value, right[index], depth + 1));
  }
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const keys = Object.keys(leftRecord);
  return keys.length === Object.keys(rightRecord).length &&
    keys.every((key) => Object.prototype.hasOwnProperty.call(rightRecord, key) && sameBoundedValue(leftRecord[key], rightRecord[key], depth + 1));
}

function sameRowField(field: string, left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((value, index) => Object.is(value, right[index]));
  }
  return (field === "card" || field === "activity") && sameBoundedValue(left, right);
}

/** Keeps row references that buildRows produced unchanged for the same member. */
function retainMemberRows(previous: readonly StreamRow[] | undefined, next: StreamRow[]): StreamRow[] {
  if (!previous?.length || previous === next) return next;
  const previousByKey = new Map(previous.map((row) => [row.key, row]));
  return next.map((row) => {
    const old = previousByKey.get(row.key);
    if (!old || old.kind !== row.kind) return row;
    const oldFields = old as unknown as Record<string, unknown>;
    const fields = row as unknown as Record<string, unknown>;
    const keys = Object.keys(oldFields);
    if (keys.length !== Object.keys(fields).length) return row;
    return keys.every((key) => sameRowField(key, oldFields[key], fields[key])) ? old : row;
  });
}

export function useGroupTimeline(entries: readonly MemberEntry[], chats: readonly ChatState[], expandedProcess: ReadonlySet<string>, scope?: GroupTimelineScope) {
  // Draft typing re-renders this pane; only rebuild the merged timeline when a member
  // chat actually changed, not on every keystroke.
  const entryVersions = useRef(new WeakMap<object, number>());
  const nextEntryVersion = useRef(0);
  const projectionCache = useRef<ProjectionCache>({ scopeKey: "", byMember: new Map() });
  const displayRowCache = useRef(new WeakMap<StreamRow, { text: string; row: StreamRow }>());
  const scopeKey = `${scope?.roomId ?? ""}\u0000${scope?.threadId ?? ""}`;
  const routeValid = chats.map((chat, index) => routeAgentValidFor(entries[index], chat, scope));
  const chatSignature = chats.map((chat, index) => {
    let version = entryVersions.current.get(chat.entries);
    if (version === undefined) {
      version = ++nextEntryVersion.current;
      entryVersions.current.set(chat.entries, version);
    }
    const entry = entries[index];
    const agent = chat.agent;
    return [
      entry?.bot.id ?? "",
      entry?.member.agentId ?? "",
      version,
      chatIsRunning(chat) ? 1 : 0,
      routeValid[index] ? 1 : 0,
      agent?.cwd ?? "",
      agent?.id ?? "",
    ].join("\u0000");
  }).join("\u0001");
  const timeline = useMemo(() => {
    const cache = projectionCache.current;
    if (cache.scopeKey !== scopeKey) {
      cache.scopeKey = scopeKey;
      cache.byMember.clear();
      displayRowCache.current = new WeakMap();
    }
    const activeKeys = new Set<string>();
    const projections = chats.map((chat, index): readonly StreamRow[] | null => {
      const entry = entries[index];
      const agentId = entry?.member.agentId;
      if (!entry || !agentId) return null;
      const key = memberCacheKey(entry.bot.id, agentId);
      activeKeys.add(key);
      const running = chatIsRunning(chat);
      const previous = cache.byMember.get(key);
      if (
        previous &&
        previous.botId === entry.bot.id &&
        previous.agentId === agentId &&
        previous.entries === chat.entries &&
        previous.running === running
      ) return previous.rows;
      const rows = retainMemberRows(previous?.rows, buildRows(chat.entries as unknown as StreamEntry[], running));
      cache.byMember.set(key, { botId: entry.bot.id, agentId, entries: chat.entries, running, rows });
      return rows;
    });
    for (const key of cache.byMember.keys()) {
      if (!activeKeys.has(key)) cache.byMember.delete(key);
    }
    const merged: GroupRow[] = [];
    const shownUserMessages = new Set<string>();
    const deliveries = new Map<string, { at: number; order: number; members: Set<string>; turnIds: Map<string, string> }>();
    const routeItems: JevRouteHistoryCandidate[] = [];
    let rowOrder = 0;
    let lastReplyBotId: string | null = null;
    let lastReplyAt = Number.NEGATIVE_INFINITY;
    let lastReplyOrder = -1;
    const lastReplyByBot = new Map<string, { at: number; order: number; turnId: string | null }>();
    const answeredTurnsByBot = new Map<string, Set<string>>();
    chats.forEach((chat, index) => {
      const entry = entries[index];
      if (!entry?.member.agentId) return;
      const memberRows = projections[index];
      if (!memberRows) return;
      const routeAgentValid = routeValid[index] === true;
      const excludedTurns = new Set<string>();
      for (const row of memberRows) {
        if (row.kind !== "user" || !row.turnId) continue;
        if (row.cardReply || isInternalRouteMessageIdExcluded(row.clientMessageId, row.messageId) || isInternalJevMessageText(row.text)) {
          excludedTurns.add(row.turnId);
        }
      }
      const lastAssistantByTurn = new Map<string, StreamRow>();
      for (const row of memberRows) {
        if (row.kind !== "assistant" || !row.turnId || excludedTurns.has(row.turnId)) continue;
        if (row.text.trim() && !isInternalJevMessageText(row.text)) lastAssistantByTurn.set(row.turnId, row);
      }
      for (const row of memberRows) {
        const order = rowOrder++;
        if (row.kind === "user") {
          // A relayed peer message is already shown as that bot's reply.
          if (row.text.includes(GROUP_PEER_MARKER)) continue;
          // All recipients share one message id; show one copy with the prompt wrapper removed.
          const text = groupDisplayText(row.text);
          const excluded = Boolean(
            row.internal
            || row.cardReply
            || isRouteHistoryMessageIdExcluded(row.clientMessageId, row.messageId)
            || isInternalJevMessageText(row.text),
          );
          if (routeAgentValid && !excluded && !row.hasImages) {
            if (row.text.trim()) {
              routeItems.push({
                role: "user",
                text: row.text,
                at: row.timestamp,
                order,
                stableId: row.clientMessageId ?? row.messageId ?? null,
              });
            }
          }
          const messageKey = row.clientMessageId ?? `${text}|${Math.round(row.timestamp / 5000)}`;
          if (routeAgentValid && !excluded) {
            const delivery = deliveries.get(messageKey) ?? { at: row.timestamp, order, members: new Set<string>(), turnIds: new Map<string, string>() };
            if (row.timestamp > delivery.at || (row.timestamp === delivery.at && order > delivery.order)) {
              delivery.at = row.timestamp;
              delivery.order = order;
            }
            delivery.members.add(entry.bot.id);
            if (row.turnId) delivery.turnIds.set(entry.bot.id, row.turnId);
            deliveries.set(messageKey, delivery);
          }
          if (shownUserMessages.has(messageKey)) continue;
          shownUserMessages.add(messageKey);
          const cachedDisplay = displayRowCache.current.get(row);
          const displayRow = cachedDisplay && cachedDisplay.text === text ? cachedDisplay.row : { ...row, text };
          if (displayRow !== cachedDisplay?.row) displayRowCache.current.set(row, { text, row: displayRow });
          merged.push({ key: `user:${messageKey}`, bookmarkKey: row.key, row: displayRow, member: null, owner: entry, chat, process: false });
        } else if (SHOWN.has(row.kind)) {
          // A proposal card is the answer, not process: keep it visible.
          const proposal = row.kind === "tool" && !!proposalIdOf(row);
          const process = !proposal && (row.kind === "thought" || row.kind === "todo" || row.kind === "tool" || row.kind === "tool-group");
          merged.push({ key: `${index}:${row.key}`, bookmarkKey: row.key, row, member: entry, owner: entry, chat, process });
        }
        if (routeAgentValid && row.kind === "assistant") {
          const excludedTurn = !!row.turnId && excludedTurns.has(row.turnId);
          if (!excludedTurn && row.text.trim() && !isInternalJevMessageText(row.text)) {
            if (!row.turnId || lastAssistantByTurn.get(row.turnId) === row) {
              routeItems.push({ role: "assistant", text: row.text, at: row.timestamp, order, stableId: null, botId: entry.bot.id });
            }
            if (row.turnId) {
              const answered = answeredTurnsByBot.get(entry.bot.id) ?? new Set<string>();
              answered.add(row.turnId);
              answeredTurnsByBot.set(entry.bot.id, answered);
            }
            const existingReply = lastReplyByBot.get(entry.bot.id);
            if (!existingReply || row.timestamp > existingReply.at || (row.timestamp === existingReply.at && order > existingReply.order)) {
              lastReplyByBot.set(entry.bot.id, { at: row.timestamp, order, turnId: row.turnId ?? null });
            }
            if (row.timestamp > lastReplyAt || (row.timestamp === lastReplyAt && order > lastReplyOrder)) {
              lastReplyAt = row.timestamp;
              lastReplyOrder = order;
              lastReplyBotId = entry.bot.id;
            }
          }
        }
      }
    });
    merged.sort((a, b) => a.row.timestamp - b.row.timestamp || a.key.localeCompare(b.key));
    let latestDelivery: { at: number; order: number; members: Set<string>; turnIds: Map<string, string> } | null = null;
    for (const delivery of deliveries.values()) {
      if (!latestDelivery || delivery.at > latestDelivery.at || (delivery.at === latestDelivery.at && delivery.order > latestDelivery.order)) {
        latestDelivery = delivery;
      }
    }
    const lastMembers = latestDelivery ? [...latestDelivery.members] : [];
    const lastDeliveryBotId = lastMembers.length === 1 ? lastMembers[0]! : null;
    let unansweredDeliveryBotId: string | null = null;
    if (latestDelivery && lastDeliveryBotId) {
      const reply = lastReplyByBot.get(lastDeliveryBotId);
      const deliveryTurnId = latestDelivery.turnIds.get(lastDeliveryBotId) ?? null;
      const timestampAnswered = !!reply && (reply.at > latestDelivery.at || (reply.at === latestDelivery.at && reply.order > latestDelivery.order));
      const answered = deliveryTurnId
        ? (answeredTurnsByBot.get(lastDeliveryBotId)?.has(deliveryTurnId) ?? false)
          || (!!reply && reply.turnId === null && timestampAnswered)
        : timestampAnswered;
      if (!answered) unansweredDeliveryBotId = lastDeliveryBotId;
    }
    return { rows: merged, lastDeliveryBotId, lastReplyBotId, unansweredDeliveryBotId, routeCandidates: routeItems };
  }, [entries, chatSignature, scopeKey]);
  const rows = timeline.rows;

  const turnKeyOf = (item: GroupRow) => (item.member ? `${item.member.bot.id}:${item.row.turnId ?? "turn"}` : item.key);
  const displayRows = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of rows) {
      if (!item.process) continue;
      const key = turnKeyOf(item);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const next: DisplayRow[] = [];
    const seenProcess = new Set<string>();
    for (const item of rows) {
      if (!item.process || !item.member) {
        next.push({ kind: "row", item });
        continue;
      }
      const turnKey = turnKeyOf(item);
      if (!seenProcess.has(turnKey)) {
        seenProcess.add(turnKey);
        next.push({ kind: "process", turnKey, name: item.member.bot.name, count: counts.get(turnKey) ?? 1, key: `process:${turnKey}` });
      }
      if (expandedProcess.has(turnKey)) next.push({ kind: "row", item });
    }
    return next;
  }, [rows, expandedProcess]);
  const history: GroupHistoryMessage[] = useMemo(
    () => rows
      .filter((item): item is GroupRow & { row: Extract<StreamRow, { kind: "user" | "assistant" }> } => item.row.kind === "user" || item.row.kind === "assistant")
      .map((item) => ({ speaker: item.member?.bot.name ?? null, text: item.row.text })),
    [rows],
  );
  return {
    rows, displayRows, history, routeCandidates: timeline.routeCandidates,
    lastDeliveryBotId: timeline.lastDeliveryBotId,
    lastReplyBotId: timeline.lastReplyBotId,
    unansweredDeliveryBotId: timeline.unansweredDeliveryBotId,
  };
}
