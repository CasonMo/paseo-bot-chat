import { BOT_LABEL, GROUP_CHAT_LABEL, GROUP_THREAD_LABEL, type BotSettingsValues, type GroupChat, type GroupChatThread } from "../shared/bot";
import type { BotsHost } from "./host";

export interface AgentRoomTopic {
  room: GroupChat;
  thread: GroupChatThread;
  botId: string;
}

/**
 * Finds the room topic an agent belongs to. Saved thread members are
 * authoritative; a newly started member whose agent id was not saved yet (the
 * app was closed) resolves through the start reservation or the agent's room
 * labels, with the same member/bot/thread validation used by room tools. An
 * agent cannot claim a topic whose saved member agent id belongs to another
 * chat.
 */
export async function resolveAgentRoom(
  host: BotsHost,
  values: BotSettingsValues | null,
  agentId: string,
  chat?: { labels?: Record<string, string> } | null,
): Promise<AgentRoomTopic | null> {
  if (!values) return null;
  const rooms = values.groupChats ?? [];
  for (const room of rooms) {
    for (const thread of room.threads) {
      const member = thread.members.find((entry) => entry.agentId === agentId);
      if (member) return { room, thread, botId: member.botId };
    }
  }
  const reservation = host.roomAgentReservation(agentId);
  const fromChat = chat === undefined ? await host.chatOf(agentId).catch(() => null) : chat;
  const labels = fromChat?.labels ?? {};
  const labelRoomId = labels[GROUP_CHAT_LABEL] ?? null;
  const labelThreadId = labels[GROUP_THREAD_LABEL] ?? null;
  const labelBotId = labels[BOT_LABEL] ?? null;
  if (reservation) {
    if (labelRoomId && labelRoomId !== reservation.roomId) return null;
    if (labelThreadId && labelThreadId !== reservation.threadId) return null;
    if (labelBotId && labelBotId !== reservation.botId) return null;
  }
  const roomId = reservation?.roomId ?? labelRoomId;
  const threadId = reservation?.threadId ?? labelThreadId;
  const botId = reservation?.botId ?? labelBotId;
  if (!roomId || !threadId || !botId) return null;
  const room = rooms.find((entry) => entry.id === roomId);
  const thread = room?.threads.find((entry) => entry.id === threadId);
  if (!room || !thread) return null;
  if (!room.members.some((member) => member.botId === botId)) return null;
  const member = thread.members.find((entry) => entry.botId === botId);
  if (!member) return null;
  if (member.agentId && member.agentId !== agentId) return null;
  return { room, thread, botId };
}
