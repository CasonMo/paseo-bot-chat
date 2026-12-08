import type { Bot, GroupChat, GroupChatThread } from "./bot";

/** Marks the user's own words inside the message each bot receives. */
export const GROUP_MESSAGE_MARKER = "【用户消息】";
/** Marks a member's words relayed to another member because its reply @-mentioned it. */
export const GROUP_PEER_MARKER = "【群成员消息】";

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
  const router = !!input.router && !peer;
  const addressed = !router && recipients.length > 0 && recipients.length < names.length ? `这条消息只发给了：${recipients.join("、")}。没被点到的成员不用回复。` : "";
  return [
    `【群聊「${input.chat.name}」】`,
    `你是「${input.self.name}」。群成员：${names.join("、") || input.self.name}。用户的消息会发给群里的成员，可以用 @ 指定谁回复。`,
    input.task ? `当前任务：「${input.task.title}」${input.task.brief.trim() ? `\n说明：${input.task.brief.trim()}` : ""}` : "",
    lines.length ? `最近的群聊记录：\n${lines.join("\n")}` : "",
    addressed,
    router ? "这条消息没有点名；你是主智能体，判断该由谁处理：自己能处理就直接回答，需要别的成员时在回复里 @ 它。" : "",
    "你在回复里写 @ 某个成员，会把这条回复转给它、让它接着回答；只在需要它帮忙时用。",
    peer ? `群成员「${peer}」@ 了你，下面是它刚在群里说的话：` : "",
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

/** The thread last added to a room, which is the one a click opens. */
export function latestThread(group: GroupChat): GroupChatThread | null {
  return group.threads[group.threads.length - 1] ?? null;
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
    "The user can address one bot with @name or the whole room with @everyone; a message without a mention goes to the room's lead, who hands it to a member when it can't handle it. You also get the room's recent messages as context.",
    "When your reply @-mentions a member, the room sends that reply to the member as a peer message.",
    "In this room, ask_bot hands work to a member inside this topic and keeps the reply here; it never opens a private chat for a member. Asking a bot outside the room starts a private delegation.",
    "Answer as yourself only. Don't speak for other members and don't prefix your reply with your name.",
    "Keep replies short unless the user asks for detail.",
  ].join("\n");
}
