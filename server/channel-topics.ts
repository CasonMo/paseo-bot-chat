import { createHmac } from "node:crypto";
import { t } from "./i18n";
import { ASKED_BY_LABEL } from "../shared/handoff";
import { BOT_LABEL, FORMER_GROUP_LABEL, GROUP_CHAT_LABEL, LEGACY_GROUP_LABEL, type Bot, type BotSettingsValues, type GroupChat } from "../shared/bot";
import { ChannelTopicSchema, CHANNEL_CONVERSATION_LABEL, CHANNEL_LABEL, CHANNEL_TARGET_LABEL, type ChannelTargetKind, type ChannelTopic } from "../shared/channels";
import type { ChannelMenu } from "./channel-inbound";
import type { ChannelConversation } from "./channel-store";
import { listRoomThreadAgents } from "./chats";
import type { BotsHost } from "./host";

const MAX_TOPICS = 20;
export const MENU_PAGE_SIZE = 4;

export function targetKey(kind: ChannelTargetKind, id: string): string {
  return `${kind}:${id}`;
}

export function conversationLabel(conversation: ChannelConversation): string {
  if (conversation.platform !== "telegram" || !conversation.revision) return conversation.externalChatId;
  return createHmac("sha256", conversation.revision).update(conversation.externalChatId).digest("hex");
}

/** A channel-created chat belongs only to the external conversation that started it. */
export function ownedByConversation(labels: Record<string, string> | undefined, conversation: ChannelConversation): boolean {
  const channel = labels?.[CHANNEL_LABEL];
  if (!channel) return true;
  if (channel !== conversation.platform) return false;
  if (labels?.[CHANNEL_CONVERSATION_LABEL] !== conversationLabel(conversation)) return false;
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
    t("Available commands:"),
    t("/chats — list rooms"),
    t("/bots — list bots"),
    t("/chats 2 or /bots 2 — choose a scope"),
    t("/topics — list all topics in the chosen scope"),
    t("/topic 2 — choose topic 2"),
    t("/current — show the current scope and topic"),
    t("/new — start a new private chat with the selected bot"),
    "",
    t("Once you've picked a topic, just send a message. To change scope, send /chats or /bots again, then /topic."),
  ].join("\n");
}

export function topicMenu(topics: readonly ChannelTopic[], current: ChannelTopic | null, intro?: string): string {
  const lines = topics.map((topic, index) => `${index + 1}. ${topic.kind === "room" ? t("Room") : t("Private chat")} · ${topic.label}`);
  return [
    intro,
    lines.length ? t("Available topics:") : undefined,
    ...lines,
    current ? `${t("Current topic:")} ${current.kind === "room" ? t("Room") : t("Private chat")} · ${current.label}` : t("Current: no topic selected"),
    lines.length ? t("Reply with a number such as 1, 2 or 3 to choose, or send /topic 1.") : t("This scope has no topics yet; create a chat or room topic in Paseo first."),
  ]
    .filter((line): line is string => !!line)
    .join("\n");
}

export function scopeMenu(kind: "chat" | "bot", options: readonly { label: string }[], intro?: string): string {
  return [
    intro,
    kind === "chat" ? t("Rooms:") : t("Bots:"),
    ...options.map((option, index) => `${index + 1}. ${option.label}`),
    options.length ? t("Reply with a number or /{{command}} <number> to choose.", { command: kind === "chat" ? "chats" : "bots" }) : t("No options available."),
  ].filter((line): line is string => !!line).join("\n");
}

export function buildMenu(kind: ChannelMenu["kind"], title: string, items: readonly string[], page: number): ChannelMenu {
  const totalPages = Math.max(1, Math.ceil(items.length / MENU_PAGE_SIZE));
  return { kind, title, items, page: Math.min(Math.max(0, page), totalPages - 1), pageSize: MENU_PAGE_SIZE };
}

function storedRoomHandler(conversation: ChannelConversation | undefined, roomId: string, thread: GroupChat["threads"][number], values: BotSettingsValues): ChannelTopic | undefined {
  if (conversation?.platform === "telegram") return undefined;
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
            label: ChannelTopicSchema.shape.label.parse(agent.title?.trim() || t("Untitled chat")),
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
          label: ChannelTopicSchema.shape.label.parse(`${room.name || t("Untitled room")} · ${thread.title || t("Untitled topic")}`),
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
        label: ChannelTopicSchema.shape.label.parse(agent.title?.trim() || t("Untitled chat")),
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
    if (agentId && conversation?.revision) {
      const snapshot = await host.requirePaseo().agents.ref(agentId).refresh().catch(() => null);
      if (!snapshot?.agent || snapshot.agent.archivedAt || !ownedByConversation(snapshot.agent.labels, conversation)) return null;
    }
    return {
      id: `room:${room.id}:${thread.id}`,
      label: ChannelTopicSchema.shape.label.parse(`${room.name || t("Untitled room")} · ${thread.title || t("Untitled topic")}`),
      kind: "room" as const,
      botId: member.botId,
      agentId,
      roomId: room.id,
      threadId: thread.id,
    };
  }));
  return topics.filter((topic): topic is ChannelTopic => topic !== null);
}
