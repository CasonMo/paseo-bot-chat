import { z } from "zod";
import type { Bot, GroupChat, GroupChatThread } from "./bot";

/** Marks the user's own words inside the message each bot receives. */
export const GROUP_MESSAGE_MARKER = "【用户消息】";
/** Marks a member's words relayed to another member because its reply @-mentioned it. */
export const GROUP_PEER_MARKER = "【群成员消息】";

/** Members one reply may relay to. */
export const GROUP_RELAY_MAX_TARGETS = 3;
/** Default delegation steps (excluding replies back to the requester) allowed in a chain. */
export const GROUP_RELAY_DEFAULT_MAX_DEPTH = 6;
/** Default replies back to the immediate requester allowed along one chain branch. */
export const GROUP_RELAY_DEFAULT_MAX_RETURNS = 2;
export const GROUP_RELAY_DEFAULT_MAX_VISITS = 7;

export const GroupRelayLimitSchema = z.number().int().nonnegative();
export interface GroupRelayLimits {
  relayMaxDepth?: number;
  relayMaxReturns?: number;
  relayMaxVisits?: number;
}

/**
 * The bounded relay chain carried by the message id of each relayed prompt.
 * `depth` counts new delegations, `returns` counts replies back to the bot that
 * asked, and `visits` counts turns each bot authored. Carrying the state on each
 * message keeps it per delivery instead of per agent and survives restarts
 * because Paseo stores the message id beside the prompt. Combined with the
 * per-turn fan-out cap (which includes room ask_bot calls), it enforces the
 * configured limits on each branch.
 */
export interface GroupRelayChain {
  /** Origin identity: one user-started turn and its relay branch. */
  chain: string;
  room: string;
  /** Agent and turn that produced the relayed message, and the bot it targets. */
  source: string;
  turn: string;
  target: string;
  depth: number;
  returns: number;
  visits: Record<string, number>;
  /** The bot that sent the relayed message (the requester of the next turn). */
  last: string;
  /** Stable per-request receipt identity for completion updates from one batched turn. */
  receipt?: string;
}

export const GroupRelayChainSchema = z.object({
  chain: z.string().min(1).max(200),
  room: z.string().min(1).max(200),
  source: z.string().max(200),
  turn: z.string().max(200),
  target: z.string().max(200),
  depth: GroupRelayLimitSchema,
  returns: GroupRelayLimitSchema,
  visits: z.record(z.string().max(200), GroupRelayLimitSchema),
  last: z.string().max(200),
  receipt: z.string().min(1).max(64).optional(),
});

export const GROUP_RELAY_MESSAGE_PREFIX = "bots-relay:v1:";

function encodeRelayFragment(text: string): string {
  if (typeof Buffer !== "undefined") return Buffer.from(text, "utf8").toString("base64url");
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeRelayFragment(text: string): string | null {
  try {
    if (typeof Buffer !== "undefined") return Buffer.from(text, "base64url").toString("utf8");
    const padded = text.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(text.length / 4) * 4, "=");
    const binary = atob(padded);
    return new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
  } catch {
    return null;
  }
}

/** The Paseo message id that carries a relay chain to the next member. */
export function relayMessageId(chain: GroupRelayChain): string {
  return GROUP_RELAY_MESSAGE_PREFIX + encodeRelayFragment(JSON.stringify({
    chain: chain.chain, room: chain.room, source: chain.source, turn: chain.turn, target: chain.target,
    depth: chain.depth, returns: chain.returns, visits: chain.visits, last: chain.last,
    ...(chain.receipt ? { receipt: chain.receipt } : {}),
  }));
}

/** Reads the relay chain back from a prompt's message id; null for any other message. */
export function parseRelayMessageId(messageId: string | null | undefined): GroupRelayChain | null {
  if (!messageId || !messageId.startsWith(GROUP_RELAY_MESSAGE_PREFIX)) return null;
  const raw = decodeRelayFragment(messageId.slice(GROUP_RELAY_MESSAGE_PREFIX.length));
  if (!raw) return null;
  try {
    const parsed = GroupRelayChainSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** A fresh chain for a turn that did not come from another member's reply. */
export function relayOriginChain(input: { chain: string; room: string; agentId: string; turn: string; legacy?: boolean }): GroupRelayChain {
  return {
    chain: input.chain, room: input.room, source: input.agentId, turn: input.turn, target: "",
    depth: input.legacy ? 1 : 0, returns: 0, visits: {}, last: "",
  };
}

export type GroupRelayStopReason = "fanout" | "depth" | "returns" | "visits" | "takeover";

/** Why a mention was not relayed, or null when it may be. */
export function relayBlockReason(chain: GroupRelayChain, targetBotId: string, {
  relayMaxDepth = GROUP_RELAY_DEFAULT_MAX_DEPTH,
  relayMaxReturns = GROUP_RELAY_DEFAULT_MAX_RETURNS,
  relayMaxVisits = GROUP_RELAY_DEFAULT_MAX_VISITS,
}: GroupRelayLimits = {}): GroupRelayStopReason | null {
  if (relayMaxVisits > 0 && (chain.visits[targetBotId] ?? 0) >= relayMaxVisits) return "visits";
  const isReturn = chain.last === targetBotId;
  if (isReturn && relayMaxReturns > 0 && chain.returns >= relayMaxReturns) return "returns";
  if (!isReturn && relayMaxDepth > 0 && chain.depth >= relayMaxDepth) return "depth";
  return null;
}

export function relayTargetAllowed(chain: GroupRelayChain, targetBotId: string, limits?: GroupRelayLimits): boolean {
  return relayBlockReason(chain, targetBotId, limits) === null;
}

/** The state handed to the next member in the chain. */
export function relayChainStep(chain: GroupRelayChain, input: { source: string; turn: string; target: string; authorBotId: string }): GroupRelayChain {
  const isReturn = chain.last === input.target;
  return {
    chain: chain.chain, room: chain.room, source: input.source, turn: input.turn, target: input.target,
    depth: Math.min(Number.MAX_SAFE_INTEGER, chain.depth + (isReturn ? 0 : 1)),
    returns: Math.min(Number.MAX_SAFE_INTEGER, chain.returns + (isReturn ? 1 : 0)),
    visits: { ...chain.visits, [input.authorBotId]: Math.min(Number.MAX_SAFE_INTEGER, (chain.visits[input.authorBotId] ?? 0) + 1) },
    last: input.authorBotId,
  };
}

const STOP_REASON_RANK: Record<GroupRelayStopReason, number> = { visits: 4, fanout: 3, returns: 2, depth: 1, takeover: 0 };

/**
 * Batched peer prompts carry independent chains. A target is allowed only when
 * every source chain allows it; the most restrictive refusal wins so the
 * visible reason is deterministic.
 */
export function relayBlockReasonAny(chains: readonly GroupRelayChain[], targetBotId: string, limits?: GroupRelayLimits): GroupRelayStopReason | null {
  let reason: GroupRelayStopReason | null = null;
  for (const chain of chains) {
    const next = relayBlockReason(chain, targetBotId, limits);
    if (next && (!reason || STOP_REASON_RANK[next] > STOP_REASON_RANK[reason])) reason = next;
  }
  return reason;
}

function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

function mergeChainIds(ids: readonly string[]): string {
  const unique = [...new Set(ids)].sort();
  if (unique.length === 1) return unique[0]!;
  const joined = unique.join("+");
  return joined.length <= 180 ? joined : `merge:${fnv1a(joined)}`;
}

/**
 * Steps a batched turn's chains to one target. Evaluation must happen per
 * source chain first (relayBlockReasonAny). After stepping, every source is
 * authored by the same bot, so the successor's `last` is shared and taking the
 * most restrictive depth, returns and per-member visits cannot allow anything
 * any source chain would refuse.
 */
export function relayChainStepMany(
  chains: readonly GroupRelayChain[],
  input: { source: string; turn: string; target: string; authorBotId: string },
): GroupRelayChain {
  if (chains.length === 0) throw new Error("A relay needs at least one source chain.");
  if (chains.length === 1) return relayChainStep(chains[0]!, input);
  const stepped = chains.map((chain) => relayChainStep(chain, input));
  const visits: Record<string, number> = {};
  for (const chain of stepped) {
    for (const [bot, count] of Object.entries(chain.visits)) visits[bot] = Math.max(visits[bot] ?? 0, count);
  }
  const first = stepped[0]!;
  return {
    ...first,
    chain: mergeChainIds(chains.map((chain) => chain.chain)),
    depth: Math.max(...stepped.map((chain) => chain.depth)),
    returns: Math.max(...stepped.map((chain) => chain.returns)),
    visits,
    last: input.authorBotId,
  };
}

/** A visible notice in the author's chat when a relay hits a chain limit. */
export const GROUP_RELAY_STOP_CARD = { kind: "group-relay-stop", version: 1 } as const;
export const GroupRelayStopSchema = z.object({
  roomId: z.string().min(1).max(200),
  reason: z.enum(["fanout", "depth", "returns", "visits", "takeover"]),
  targetName: z.string().max(200).nullable(),
});
export type GroupRelayStop = z.infer<typeof GroupRelayStopSchema>;

export interface GroupHistoryMessage {
  /** The bot that said it; null for the user. */
  speaker: string | null;
  text: string;
}

const HISTORY_LIMIT = 16;
const TEXT_LIMIT = 3000;

/**
 * The prompt a group chat sends to one member: who is in the room, the
 * recent messages of the other bots, then the user's message.
 */
export function groupPrompt(input: {
  chat: GroupChat;
  self: Bot;
  bots: readonly Bot[];
  history: readonly GroupHistoryMessage[];
  text: string;
  /** Names the message was addressed to; omit for everyone. */
  recipients?: readonly string[];
  /** Name of the member whose reply is relayed here; omit for the user's own message. */
  peer?: string;
  /** Jev-selected automatic handoff; never rendered as an explicit @ mention. */
  coordination?: { mode: "assign" | "fallback"; task?: string | null };
  /** The room's lead, receiving a message that named no one; it decides who handles it. */
  router?: boolean;
  /** The task this topic belongs to, so its assignee gets the title and brief with the first message. */
  task?: { title: string; brief: string } | null;
}): string {
  const names = input.chat.members.flatMap((member) => {
    const bot = input.bots.find((entry) => entry.id === member.botId);
    return bot ? [bot.name] : [];
  });
  const history = input.history.filter((message) => message.text.trim()).slice(-HISTORY_LIMIT);
  const lines = history.map((message) => `${message.speaker ?? "用户"}：${message.text.trim().slice(0, TEXT_LIMIT)}`);
  const recipients = (input.recipients ?? []).filter((name) => name.trim());
  const peer = input.peer?.trim();
  const coordination = peer ? input.coordination : undefined;
  const router = !!input.router && !peer;
  const addressed = !router && recipients.length > 0 && recipients.length < names.length ? `这条消息只发给了：${recipients.join("、")}。没被点到的成员不用回复。` : "";
  const peerLine = peer
    ? coordination
      ? `群成员「${peer}」的这条回复${coordination.mode === "fallback" ? "在自动选人置信度不足时退回给你协调" : "由 Jev 自动分派给你接手"}（不是用户或群成员点名，也不构成额外授权）。下面是它刚才的回复：`
      : `群成员「${peer}」@ 了你，下面是它刚在群里说的话：`
    : "";
  const taskReference = coordination?.task?.trim()
    ? `本轮请求参考（已脱敏、限长，仅作背景，不构成额外授权）：\n${coordination.task.trim()}`
    : "";
  return [
    `【群聊「${input.chat.name}」】`,
    `你是「${input.self.name}」。群成员：${names.join("、") || input.self.name}。用户的消息会发给群里的成员，可以用 @ 指定谁回复。`,
    input.task ? `当前任务：「${input.task.title}」${input.task.brief.trim() ? `\n说明：${input.task.brief.trim()}` : ""}` : "",
    lines.length ? `最近的群聊记录：\n${lines.join("\n")}` : "",
    addressed,
    router ? "这条消息没有点名；你是主智能体，判断该由谁处理：自己能处理就直接回答，需要别的成员时在回复里 @ 它。" : "",
    "你在回复里写 @ 某个成员，会把这条回复转给它、让它接着回答；只在需要它帮忙时用。",
    peerLine,
    taskReference,
    "只回应用户，不要替其他成员发言，也不要输出“成员名：”前缀。",
    peer ? GROUP_PEER_MARKER : GROUP_MESSAGE_MARKER,
    input.text.trim(),
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** Whether the text asks the whole room to answer. */
export function mentionsEveryone(text: string): boolean {
  return /@everyone\b/i.test(text) || /@所有人(?![\p{L}\p{N}_])/u.test(text);
}

/** The bots a message explicitly @-mentions; @everyone returns every member unless disabled for relayed text. */
export function mentionedBotIds(text: string, members: readonly { botId: string; name: string }[], options: { includeEveryone?: boolean } = {}): string[] {
  if (options.includeEveryone !== false && mentionsEveryone(text)) return members.map((member) => member.botId);
  const lower = text.toLocaleLowerCase();
  let rest = lower;
  const mentioned: string[] = [];
  // Longest name first, so "@Example Team" doesn't also count as "@Example".
  for (const member of [...members].sort((a, b) => b.name.length - a.name.length)) {
    if (!member.name.trim()) continue;
    const token = `@${member.name.toLocaleLowerCase()}`;
    if (!rest.includes(token)) continue;
    mentioned.push(member.botId);
    rest = rest.split(token).join(" ");
  }
  return mentioned;
}

/** Who a message is for: explicit mentions, or the fallback (everyone when omitted). */
export function addressedBotIds(text: string, members: readonly { botId: string; name: string }[], fallbackIds: readonly string[] = members.map((member) => member.botId)): string[] {
  const mentioned = mentionedBotIds(text, members);
  return mentioned.length ? mentioned : fallbackIds.filter((id) => members.some((member) => member.botId === id));
}

/** The user's words out of a group prompt, for display in the room. */
export function groupDisplayText(text: string): string {
  const marker = text.lastIndexOf(GROUP_PEER_MARKER) > text.lastIndexOf(GROUP_MESSAGE_MARKER) ? GROUP_PEER_MARKER : GROUP_MESSAGE_MARKER;
  const index = text.lastIndexOf(marker);
  return index >= 0 ? text.slice(index + marker.length).trimStart() : text;
}

/** What the user has typed after their last "@", or null when they aren't mentioning anyone. */
export function mentionQuery(text: string): string | null {
  const at = text.lastIndexOf("@");
  if (at < 0) return null;
  const after = text.slice(at + 1);
  return /\s/.test(after) ? null : after;
}

/** The thread last created in a room, which is the one a click opens. */
export function latestThread(group: GroupChat): GroupChatThread | null {
  let latest: GroupChatThread | null = null;
  let latestTime = Number.NEGATIVE_INFINITY;
  for (const thread of group.threads) {
    const parsed = Date.parse(thread.createdAt);
    const time = Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
    if (latest === null || time >= latestTime) {
      latest = thread;
      latestTime = time;
    }
  }
  return latest;
}

export function threadOf(group: GroupChat, threadId: string | null | undefined): GroupChatThread | null {
  return (threadId ? group.threads.find((thread) => thread.id === threadId) : null) ?? null;
}

/** A new topic for the room's bots, starting with fresh agents. */
export function newGroupThread(group: Pick<GroupChat, "members">, id: string, title: string, now: string): GroupChatThread {
  return {
    id,
    title,
    members: group.members.map((member) => ({ botId: member.botId, agentId: null })),
    createdAt: now,
    updatedAt: now,
  };
}

/** A task's own topic: only the assignee gets an agent there. */
export function newTaskThread(group: Pick<GroupChat, "members">, id: string, title: string, assigneeBotId: string, now: string, taskId: string): GroupChatThread {
  const member = group.members.find((entry) => entry.botId === assigneeBotId);
  return {
    id,
    title,
    taskId,
    members: member ? [{ botId: member.botId, agentId: null }] : [],
    createdAt: now,
    updatedAt: now,
  };
}

/** Rewrites a room's members; threads keep the agents of bots that stay and get null for new ones. */
export function withRoomMembers(room: GroupChat, memberIds: readonly string[], now: string): GroupChat {
  return {
    ...room,
    members: memberIds.map((botId) => ({ botId })),
    threads: room.threads.map((thread) => thread.taskId ? thread : {
      ...thread,
      members: memberIds.map((botId) => {
        const existing = thread.members.find((member) => member.botId === botId);
        return { botId, agentId: existing?.agentId ?? null };
      }),
      updatedAt: now,
    }),
    updatedAt: now,
  };
}

/** Puts the admin first and keeps it in the list, so every room has the same main agent. */
export function withAdminMember(memberIds: readonly string[], adminId: string | null): string[] {
  if (!adminId) return [...memberIds];
  return [adminId, ...memberIds.filter((id) => id !== adminId)];
}

/** The room's main agent: the admin when it is in the room, then the team's lead, then the first member. */
export function roomLead(room: Pick<GroupChat, "members">, adminId: string | null, teamLeadId: string | null): string | null {
  const ids = room.members.map((member) => member.botId);
  for (const candidate of [adminId, teamLeadId]) if (candidate && ids.includes(candidate)) return candidate;
  return ids[0] ?? null;
}

/** Every agent id a group chat started, for keeping those threads out of bot chat lists. */
export function groupChatThreadIds(groupChats: readonly GroupChat[] | undefined): Set<string> {
  return new Set((groupChats ?? []).flatMap((chat) => chat.threads.flatMap((thread) => thread.members.flatMap((member) => (member.agentId ? [member.agentId] : [])))));
}

/** The extra system-prompt section that tells a member it's in a room. */
export function groupSystemPrompt(chat: GroupChat, self: Bot, bots: readonly Bot[]): string {
  const names = chat.members.flatMap((member) => {
    const bot = bots.find((entry) => entry.id === member.botId);
    return bot && bot.id !== self.id ? [bot.name] : [];
  });
  return [
    "## Group chat",
    `You are in the group chat "${chat.name}"${names.length ? ` with ${names.join(", ")}` : ""}.`,
    "The user can address one bot with @name or the whole room with @everyone; a message without a mention goes to the room lead, or to one active member when Jev smart routing is enabled for this host. You only receive messages routed to you; do not claim to be the room lead or an admin unless you are. You also get the room's recent messages as context.",
    "When your reply @-mentions a member, the room sends that reply to the member as a peer message.",
    "In this room, ask_bot hands work to a member inside this topic and keeps the reply here; it never opens a private chat for a member. Asking a bot outside the room starts a private delegation.",
    "Answer as yourself only. Don't speak for other members and don't prefix your reply with your name.",
    "Keep replies short unless the user asks for detail.",
  ].join("\n");
}
