import type { BotsHost } from "./host";
import type { PaseoApi } from "./paseo";

export interface TimelineItemLike {
  type: string;
  text?: unknown;
  name?: unknown;
  status?: unknown;
  messageId?: unknown;
  clientMessageId?: unknown;
  callId?: unknown;
  agentMessage?: { text?: unknown };
  detail?: { text?: unknown };
}

export interface TurnEntry {
  turnId?: string | null;
  seqStart?: number;
  seqEnd?: number;
  item: TimelineItemLike;
}

const AGENT_MESSAGE_CALL_PREFIX = "paseo-agent-message:";

/** The SDK projects agent-sourced prompts as tool calls. */
export function agentMessageIdOf(item: { callId?: unknown }): string | null {
  if (typeof item.callId !== "string" || !item.callId.startsWith(AGENT_MESSAGE_CALL_PREFIX)) return null;
  return item.callId.slice(AGENT_MESSAGE_CALL_PREFIX.length) || null;
}

/** A provider may assign a different messageId after accepting the client request. */
export function turnMessageIds(entries: readonly { item?: Partial<TimelineItemLike> }[]): string[] {
  return entries.flatMap(({ item }) => {
    if (!item) return [];
    if (item.type === "tool_call" && (item.name === "agent_message" || item.agentMessage)) {
      const id = agentMessageIdOf(item);
      return id ? [id] : [];
    }
    const id = item.clientMessageId ?? item.messageId;
    return item.type === "user_message" && typeof id === "string" && id ? [id] : [];
  });
}

export interface WholeTurn {
  turnId: string;
  entries: TurnEntry[];
}

export interface TimelineCursor {
  epoch: string;
  seq: number;
}

type TimelinePage = Awaited<ReturnType<ReturnType<PaseoApi["agents"]["ref"]>["timeline"]["refetch"]>> & { error?: unknown };

export type TurnLookup =
  | { status: "found"; entries: TurnEntry[] }
  | { status: "no-paseo" | "no-turn-id" | "rpc-error" | "untagged" | "not-found" };

export type TurnSearch =
  | { status: "found"; entries: TurnEntry[] }
  | { status: "not-found"; nextCursor: TimelineCursor | null }
  | { status: "no-paseo" | "no-turn-id" | "rpc-error" | "untagged" };

export type RecentTurns =
  | { status: "ok"; turns: WholeTurn[]; nextCursor: TimelineCursor | null }
  | { status: "rpc-error"; turns: WholeTurn[] }
  | { status: "no-paseo" }
  | { status: "untagged" };

export type LatestEntries =
  | { status: "ok"; entries: TurnEntry[] }
  | { status: "no-paseo" | "rpc-error" };

/** How many whole turns one lookup scans backwards. */
export const TURN_LOOKUP_PAGES = 8;

function timelineOf(host: BotsHost, agentId: string) {
  const timeline = host.paseo?.agents.ref(agentId)?.timeline;
  if (!timeline || typeof timeline.refetch !== "function") return null;
  return timeline;
}

function pageFailed(page: TimelinePage | null | undefined): boolean {
  return !page || Boolean((page as { error?: unknown }).error);
}

function hasTurnId(entry: TurnEntry): boolean {
  return typeof entry.turnId === "string" && entry.turnId.length > 0;
}

async function refetchPage(
  timeline: NonNullable<ReturnType<typeof timelineOf>>,
  options: Parameters<typeof timeline.refetch>[0],
): Promise<{ page: TimelinePage } | { error: unknown }> {
  try {
    const page = (await timeline.refetch(options)) as TimelinePage;
    if (pageFailed(page)) return { error: page?.error ?? new Error("Timeline page failed") };
    return { page };
  } catch (error) {
    return { error };
  }
}

/**
 * Reads one turn by its exact id. A late turn.after hook can arrive after a
 * newer turn started, so the latest whole turn is checked first and older
 * whole turns are scanned with cursor pagination.
 */
export async function findTurnEntries(
  host: BotsHost,
  agentId: string,
  turnId: string | null,
  pages = TURN_LOOKUP_PAGES,
): Promise<TurnLookup> {
  const result = await searchTurnEntries(host, agentId, turnId, { pages });
  if (result.status === "found") return result;
  if (result.status === "not-found") return { status: "not-found" };
  return result;
}

/**
 * Searches for a turn by id, optionally continuing from a persisted cursor.
 * Returns the cursor for the next older page when the turn has not been found
 * yet, so callers can advance across bounded retries instead of re-reading the
 * same window.
 */
export async function searchTurnEntries(
  host: BotsHost,
  agentId: string,
  turnId: string | null,
  options: { cursor?: TimelineCursor; pages?: number } = {},
): Promise<TurnSearch> {
  if (!turnId) return { status: "no-turn-id" };
  const timeline = timelineOf(host, agentId);
  if (!timeline) return { status: "no-paseo" };
  const first = options.cursor
    ? await refetchPage(timeline, { direction: "before", cursor: options.cursor, projection: "projected", limit: 1, wholeTurns: true })
    : await refetchPage(timeline, { direction: "tail", projection: "projected", limit: 1, wholeTurns: true });
  if ("error" in first) return { status: "rpc-error" };
  if (options.cursor && ((first.page as { staleCursor?: boolean }).staleCursor || (first.page as { reset?: boolean }).reset)) {
    return searchTurnEntries(host, agentId, turnId, { pages: options.pages });
  }
  if (options.cursor && first.page.startCursor && first.page.startCursor.seq >= options.cursor.seq) {
    return { status: "not-found", nextCursor: null };
  }
  let page = first.page;
  const seenCursors = new Set<string>();
  if (options.cursor) seenCursors.add(`${options.cursor.epoch}:${options.cursor.seq}`);
  const pages = options.pages ?? TURN_LOOKUP_PAGES;
  for (let scanned = 0; scanned < pages; scanned++) {
    const entries = (page.entries ?? []) as unknown as TurnEntry[];
    if (!entries.some(hasTurnId)) return { status: "untagged" };
    const matching = entries.filter((entry) => entry.turnId === turnId);
    if (matching.length > 0) return { status: "found", entries: matching };
    if (!page.hasOlder || !page.startCursor) return { status: "not-found", nextCursor: null };
    const before = page.startCursor;
    if (scanned === pages - 1) return { status: "not-found", nextCursor: before };
    const beforeKey = `${before.epoch}:${before.seq}`;
    if (seenCursors.has(beforeKey)) return { status: "not-found", nextCursor: null };
    seenCursors.add(beforeKey);
    const older = await refetchPage(timeline, {
      direction: "before", cursor: before, projection: "projected", limit: 1, wholeTurns: true,
    });
    if ("error" in older) return { status: "rpc-error" };
    if (!older.page.entries?.length) {
      return { status: "not-found", nextCursor: older.page.hasOlder ? before : null };
    }
    if (older.page.startCursor && older.page.startCursor.seq >= before.seq) {
      return { status: "not-found", nextCursor: null };
    }
    page = older.page;
  }
  return { status: "not-found", nextCursor: null };
}

/**
 * Scans recent whole turns newest first. Used for recovery where a specific
 * turnId is unavailable: each pending delivery is matched by its own message
 * id inside a concrete turn, never by guessing from the agent's current state.
 */
export async function readRecentWholeTurns(
  host: BotsHost,
  agentId: string,
  options: { pages?: number; cursor?: TimelineCursor } = {},
): Promise<RecentTurns> {
  const pages = options.pages ?? TURN_LOOKUP_PAGES;
  const timeline = timelineOf(host, agentId);
  if (!timeline) return { status: "no-paseo" };
  const first = options.cursor
    ? await refetchPage(timeline, { direction: "before", cursor: options.cursor, projection: "projected", limit: 1, wholeTurns: true })
    : await refetchPage(timeline, { direction: "tail", projection: "projected", limit: 1, wholeTurns: true });
  if ("error" in first) return { status: "rpc-error", turns: [] };
  if (options.cursor && ((first.page as { staleCursor?: boolean }).staleCursor || (first.page as { reset?: boolean }).reset)) {
    return readRecentWholeTurns(host, agentId, { pages });
  }
  let page = first.page;
  const seenCursors = new Set<string>();
  if (options.cursor) seenCursors.add(`${options.cursor.epoch}:${options.cursor.seq}`);
  if (options.cursor && page.startCursor && page.startCursor.seq >= options.cursor.seq) {
    return { status: "ok", turns: [], nextCursor: null };
  }
  const seenTurns = new Set<string>();
  const turns: WholeTurn[] = [];
  let nextCursor: TimelineCursor | null = null;
  const collect = (entries: TurnEntry[]): boolean => {
    if (entries.length > 0 && !entries.some(hasTurnId)) return false;
    const groups = new Map<string, TurnEntry[]>();
    for (const entry of entries) {
      if (!hasTurnId(entry)) continue;
      const id = entry.turnId!;
      const group = groups.get(id);
      if (group) group.push(entry);
      else groups.set(id, [entry]);
    }
    for (const [turnId, group] of [...groups.entries()].reverse()) {
      if (seenTurns.has(turnId)) continue;
      seenTurns.add(turnId);
      turns.push({ turnId, entries: group });
    }
    return true;
  };
  for (let scanned = 0; scanned < pages; scanned++) {
    const rawEntries = (page.entries ?? []) as unknown as TurnEntry[];
    if (rawEntries.length === 0 && page.hasOlder) return { status: "rpc-error", turns };
    if (!collect(rawEntries)) return { status: "untagged" };
    if (!page.hasOlder || !page.startCursor) { nextCursor = null; break; }
    const before = page.startCursor;
    if (scanned === pages - 1) { nextCursor = before; break; }
    const beforeKey = `${before.epoch}:${before.seq}`;
    if (seenCursors.has(beforeKey)) { nextCursor = null; break; }
    seenCursors.add(beforeKey);
    const older = await refetchPage(timeline, {
      direction: "before", cursor: before, projection: "projected", limit: 1, wholeTurns: true,
    });
    if ("error" in older) return { status: "rpc-error", turns };
    if (!older.page.entries?.length) {
      if (older.page.hasOlder) return { status: "rpc-error", turns };
      nextCursor = null;
      break;
    }
    if (older.page.startCursor && older.page.startCursor.seq >= before.seq) { nextCursor = null; break; }
    page = older.page;
  }
  return { status: "ok", turns, nextCursor };
}

/** Latest raw timeline entries for the legacy no-turn-id fallback (not for attribution). */
export async function readLatestEntries(host: BotsHost, agentId: string, limit = 80): Promise<LatestEntries> {
  const timeline = timelineOf(host, agentId);
  if (!timeline) return { status: "no-paseo" };
  const result = await refetchPage(timeline, { direction: "tail", projection: "projected", limit });
  if ("error" in result) return { status: "rpc-error" };
  return { status: "ok", entries: (result.page.entries ?? []) as unknown as TurnEntry[] };
}
