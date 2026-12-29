import { ASKED_BY_LABEL } from "../shared/handoff";
import { BOT_LABEL, FORMER_GROUP_LABEL, GROUP_CHAT_LABEL, LEGACY_GROUP_LABEL, type Bot, type BotSettingsValues, type GroupChat } from "../shared/bot";
import { CHANNEL_CONVERSATION_LABEL, CHANNEL_LABEL, CHANNEL_TARGET_LABEL, type ChannelTargetKind, type ChannelTopic } from "../shared/channels";
import type { ChannelMenu } from "./channel-inbound";
import type { ChannelConversation } from "./channel-store";
import { listRoomThreadAgents } from "./chats";
import type { BotsHost } from "./host";

const MAX_TOPICS = 20;
export const MENU_PAGE_SIZE = 4;

export function targetKey(kind: ChannelTargetKind, id: string): string {
  return `${kind}:${id}`;
}

/** A channel-created chat belongs only to the external conversation that started it. */
export function ownedByConversation(labels: Record<string, string> | undefined, conversation: ChannelConversation): boolean {
  const channel = labels?.[CHANNEL_LABEL];
  if (!channel) return true;
  if (channel !== conversation.platform) return false;
  if (labels?.[CHANNEL_CONVERSATION_LABEL] !== conversation.externalChatId) return false;
  if (conversation.targetKind === "global") return true;
  if (conversation.targetId && labels?.[CHANNEL_TARGET_LABEL] !== targetKey(conversation.targetKind, conversation.targetId)) return false;
  return true;
}

/** The room's lead among its active members, used to decide who routes a room message. */
export function pickRoomBot(values: BotSettingsValues, room: GroupChat): Bot | null {
  const members = room.members
    .map((member) => values.bots.find((bot) => bot.id === member.botId && !bot.archived))
    .filter((bot): bot is Bot => !!bot);
  if (!members.length) return null;
  const team = room.groupId ? (values.groups ?? []).find((group) => group.id === room.groupId) : null;
  return members.find((bot) => bot.id === team?.leadId) ?? members[0] ?? null;
}

export function topicsHelp(): string {
  return [
    "可用命令：",
    "/chats — 列出群聊",
    "/bots — 列出 bot",
    "/chats 2 或 /bots 2 — 选择范围",
    "/topics — 列出所选范围内的全部话题",
    "/topic 2 — 选择第 2 个话题",
    "/current — 查看当前范围和话题",
    "/new — 在选中的 bot 下开新私聊",
    "",
    "选好话题后直接发消息；换范围重新 /chats 或 /bots，再 /topic。",
  ].join("\n");
}

export function topicMenu(topics: readonly ChannelTopic[], current: ChannelTopic | null, intro?: string): string {
  const lines = topics.map((topic, index) => `${index + 1}. ${topic.kind === "room" ? "群聊" : "私聊"} · ${topic.label}`);
  return [
    intro,
    lines.length ? "可选话题：" : undefined,
    ...lines,
    current ? `当前话题：${current.kind === "room" ? "群聊" : "私聊"} · ${current.label}` : "当前：还没有选择话题",
    lines.length ? "直接回复数字 1、2、3 选择；也可以发 /topic 1。" : "这个范围还没有话题；先在 Paseo 里创建聊天或群聊话题。",
  ]
    .filter((line): line is string => !!line)
    .join("\n");
}

export function scopeMenu(kind: "chat" | "bot", options: readonly { label: string }[], intro?: string): string {
  return [
    intro,
    kind === "chat" ? "群聊：" : "Bots：",
    ...options.map((option, index) => `${index + 1}. ${option.label}`),
    options.length ? `回复数字或 /${kind === "chat" ? "chats" : "bots"} 数字 选择。` : "没有可选项。",
  ].filter((line): line is string => !!line).join("\n");
}

export function buildMenu(kind: ChannelMenu["kind"], title: string, items: readonly string[], page: number): ChannelMenu {
  const totalPages = Math.max(1, Math.ceil(items.length / MENU_PAGE_SIZE));
  return { kind, title, items, page: Math.min(Math.max(0, page), totalPages - 1), pageSize: MENU_PAGE_SIZE };
}

function storedRoomHandler(conversation: ChannelConversation | undefined, roomId: string, thread: GroupChat["threads"][number], values: BotSettingsValues): ChannelTopic | undefined {
  return [
    ...(conversation?.selected?.kind === "room" && conversation.selected.roomId === roomId && conversation.selected.threadId === thread.id ? [conversation.selected] : []),
    ...(conversation?.topics ?? []).filter((entry) => entry.kind === "room" && entry.roomId === roomId && entry.threadId === thread.id),
  ].find((entry) => !!entry.botId && thread.members.some((member) => member.botId === entry.botId) && values.bots.some((bot) => bot.id === entry.botId && !bot.archived));
}

/** Chats and room topics this bot can be reached in, newest first. With roomId, only that room's topics. */
export async function listBotTopics(host: BotsHost, values: BotSettingsValues, botId: string, roomId?: string, conversation?: ChannelConversation): Promise<ChannelTopic[]> {
  const paseo = host.requirePaseo();
  const topics: { topic: ChannelTopic; at: number }[] = [];
  if (!roomId) {
    try {
      const privateChats = await paseo.agents.list({
        filter: { labels: { [BOT_LABEL]: botId }, includeBackground: true },
        sort: [{ key: "updated_at", direction: "desc" }],
        page: { limit: 100 },
      });
      for (const { agent } of privateChats.entries) {
        const labels = agent.labels ?? {};
        if (agent.archivedAt || labels[GROUP_CHAT_LABEL] || labels[LEGACY_GROUP_LABEL] || labels[FORMER_GROUP_LABEL] || labels[ASKED_BY_LABEL]) continue;
        if (conversation && !ownedByConversation(labels, conversation)) continue;
        topics.push({
          topic: {
            id: `chat:${agent.id}`,
            label: agent.title?.trim() || "未命名聊天",
            kind: "chat",
            botId,
            agentId: agent.id,
            roomId: null,
            threadId: null,
          },
          at: Date.parse(agent.updatedAt) || 0,
        });
      }
    } catch (error) {
      console.warn("[paseo-bot-chat] couldn't list a bot's chats for an external channel", error);
    }
  }

  for (const room of values.groupChats ?? []) {
    if (roomId && room.id !== roomId) continue;
    if (!room.members.some((member) => member.botId === botId)) continue;
    const discovered = await listRoomThreadAgents(host, room.id, botId, room.threads.map((thread) => thread.id));
    for (const thread of room.threads) {
      const member = thread.members.find((entry) => entry.botId === botId);
      if (!member) continue;
      const stored = thread.taskId ? undefined : storedRoomHandler(conversation, room.id, thread, values);
      const handlerId = stored?.botId ?? pickRoomBot(values, room)?.id ?? null;
      const handler = thread.members.find((entry) => entry.botId === handlerId);
      topics.push({
        topic: {
          id: `room:${room.id}:${thread.id}`,
          label: `${room.name || "未命名群聊"} · ${thread.title || "未命名话题"}`,
          kind: "room",
          botId: handlerId,
          agentId: stored?.agentId ?? handler?.agentId ?? member.agentId ?? discovered.get(thread.id) ?? null,
          roomId: room.id,
          threadId: thread.id,
        },
        at: Date.parse(thread.updatedAt) || Date.parse(room.updatedAt) || 0,
      });
    }
  }

  return topics
    .sort((left, right) => right.at - left.at)
    .slice(0, MAX_TOPICS)
    .map((entry) => entry.topic);
}

/** One bot's private chats only. */
export async function listPrivateTopics(host: BotsHost, _values: BotSettingsValues, botId: string, conversation?: ChannelConversation): Promise<ChannelTopic[]> {
  const paseo = host.paseo;
  if (!paseo) return [];
  try {
    const result = await paseo.agents.list({
      filter: { labels: { [BOT_LABEL]: botId }, includeBackground: true },
      sort: [{ key: "updated_at", direction: "desc" }],
      page: { limit: 100 },
    });
    return result.entries.flatMap(({ agent }) => {
      const labels = agent.labels ?? {};
      if (agent.archivedAt || labels[GROUP_CHAT_LABEL] || labels[LEGACY_GROUP_LABEL] || labels[FORMER_GROUP_LABEL] || labels[ASKED_BY_LABEL]) return [];
      if (conversation && !ownedByConversation(labels, conversation)) return [];
      return [{
        id: `chat:${agent.id}`,
        label: agent.title?.trim() || "未命名聊天",
        kind: "chat" as const,
        botId,
        agentId: agent.id,
        roomId: null,
        threadId: null,
      }];
    }).slice(0, MAX_TOPICS);
  } catch (error) {
    console.warn("[paseo-bot-chat] couldn't list a bot's private chats", error);
    return [];
  }
}

/** One room's topics, answered by their assignee, stored handler, or the room lead. */
export async function listRoomTopics(host: BotsHost, values: BotSettingsValues, roomId: string, conversation?: ChannelConversation): Promise<ChannelTopic[]> {
  const room = (values.groupChats ?? []).find((entry) => entry.id === roomId);
  if (!room) return [];
  const lead = pickRoomBot(values, room);
  if (!lead) return [];
  const discovered = new Map<string, Promise<Map<string, string>>>();
  const topics = await Promise.all(room.threads.map(async (thread): Promise<ChannelTopic | null> => {
    const stored = thread.taskId ? undefined : storedRoomHandler(conversation, room.id, thread, values);
    const member = thread.taskId
      ? thread.members.find((entry) => values.bots.some((bot) => bot.id === entry.botId && !bot.archived))
      : thread.members.find((entry) => entry.botId === (stored?.botId ?? lead.id));
    if (!member) return null;
    let agentId = member.agentId ?? null;
    if (!agentId) {
      let agents = discovered.get(member.botId);
      if (!agents) {
        agents = listRoomThreadAgents(host, room.id, member.botId, room.threads.map((entry) => entry.id));
        discovered.set(member.botId, agents);
      }
      agentId = (await agents).get(thread.id) ?? stored?.agentId ?? null;
    }
    return {
      id: `room:${room.id}:${thread.id}`,
      label: `${room.name || "未命名群聊"} · ${thread.title || "未命名话题"}`,
      kind: "room" as const,
      botId: member.botId,
      agentId,
      roomId: room.id,
      threadId: thread.id,
    };
  }));
  return topics.filter((topic): topic is ChannelTopic => topic !== null);
}
