/** A conversation read marker. The key is `kind:host:id`; group topics use the topic id. */
export interface ReadMark {
  key: string;
  at: string;
}

export interface UnreadAgent {
  status?: string | null;
  lastUserMessageAt?: string | null;
  activityAt?: string | null;
  pendingPermissions?: readonly unknown[] | null;
  attentionReason?: string | null;
}

export interface UnreadCounts {
  total: number;
  /** Unread conversations that also need the user to act (permission or error). */
  action: number;
  chats: Record<string, boolean>;
  threads: Record<string, boolean>;
  bots: Record<string, number>;
  rooms: Record<string, number>;
  chatActivity: Record<string, string>;
  threadActivity: Record<string, string>;
  runningBots: Record<string, boolean>;
  runningRooms: Record<string, boolean>;
  runningThreads: Record<string, boolean>;
}

export const MAX_READ_MARKS = 2000;

export const EMPTY_UNREAD: UnreadCounts = {
  total: 0,
  action: 0,
  chats: {},
  threads: {},
  bots: {},
  rooms: {},
  chatActivity: {},
  threadActivity: {},
  runningBots: {},
  runningRooms: {},
  runningThreads: {},
};

export function readKey(hostId: string, kind: "chat" | "thread", id: string): string {
  return `${kind}:${hostId}:${id}`;
}

export function readAtOf(reads: readonly ReadMark[] | undefined, key: string): string | null {
  return reads?.find((entry) => entry.key === key)?.at ?? null;
}

/** Upserts one marker and keeps the newest `MAX_READ_MARKS` keys. */
export function withRead(reads: readonly ReadMark[] | undefined, key: string, at: string): ReadMark[] {
  const next = (reads ?? []).filter((entry) => entry.key !== key);
  next.push({ key, at });
  return next.slice(-MAX_READ_MARKS);
}

export function needsAction(agent: UnreadAgent): boolean {
  return (agent.pendingPermissions?.length ?? 0) > 0 || agent.attentionReason === "permission" || agent.attentionReason === "error" || agent.status === "error";
}

export function isRunning(agent: UnreadAgent): boolean {
  return agent.status === "running" || agent.status === "initializing";
}

/**
 * A finished bot turn after the user's own last message is unread, as is anything
 * waiting on the user. Running turns and chats with no user message yet are not.
 */
export function isUnread(agent: UnreadAgent, readAt: string | null): boolean {
  const action = needsAction(agent);
  if (!action && isRunning(agent)) return false;
  if (!agent.lastUserMessageAt && !action) return false;
  const at = Date.parse(agent.activityAt ?? "") || 0;
  if (at <= (Date.parse(readAt ?? "") || 0)) return false;
  if (action) return true;
  return at > (Date.parse(agent.lastUserMessageAt ?? "") || 0);
}

/** The latest activity across a group topic's member agents. */
export function latestActivity(agents: readonly UnreadAgent[]): string {
  let latest = "";
  let latestMs = 0;
  for (const agent of agents) {
    const at = agent.activityAt ?? "";
    const ms = Date.parse(at) || 0;
    if (ms > latestMs) {
      latest = at;
      latestMs = ms;
    }
  }
  return latest;
}

export function countUnread(input: {
  hostId: string;
  reads?: readonly ReadMark[];
  chats: readonly (UnreadAgent & { id: string; botId: string })[];
  threads: readonly { id: string; roomId: string; agents: readonly UnreadAgent[] }[];
}): UnreadCounts {
  const counts: UnreadCounts = { total: 0, action: 0, chats: {}, threads: {}, bots: {}, rooms: {}, chatActivity: {}, threadActivity: {}, runningBots: {}, runningRooms: {}, runningThreads: {} };
  for (const chat of input.chats) {
    if (chat.activityAt) counts.chatActivity[chat.id] = chat.activityAt;
    if (isRunning(chat)) counts.runningBots[chat.botId] = true;
    if (!isUnread(chat, readAtOf(input.reads, readKey(input.hostId, "chat", chat.id)))) continue;
    counts.chats[chat.id] = true;
    counts.bots[chat.botId] = (counts.bots[chat.botId] ?? 0) + 1;
    counts.total += 1;
    if (needsAction(chat)) counts.action += 1;
  }
  for (const thread of input.threads) {
    const activity = latestActivity(thread.agents);
    if (activity) counts.threadActivity[thread.id] = activity;
    if (thread.agents.some(isRunning)) {
      counts.runningThreads[thread.id] = true;
      counts.runningRooms[thread.roomId] = true;
    }
    const unread = thread.agents.filter((agent) => isUnread(agent, readAtOf(input.reads, readKey(input.hostId, "thread", thread.id))));
    if (!unread.length) continue;
    counts.threads[thread.id] = true;
    counts.rooms[thread.roomId] = (counts.rooms[thread.roomId] ?? 0) + 1;
    counts.total += 1;
    if (unread.some(needsAction)) counts.action += 1;
  }
  return counts;
}
