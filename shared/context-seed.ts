import type { BotSettingsValues, GroupChat } from "./bot";
import { latestThread, newGroupThread } from "./group-chat";
import { newUuid } from "./uuid";

export interface SeedRoomInput {
  /** Existing room, or null/undefined to create one. */
  roomId?: string | null;
  roomName?: string;
  groupId?: string | null;
  memberIds: readonly string[];
  threadId?: string | null;
  threadTitle: string;
  now: string;
}

export interface SeedRoomResult {
  values: BotSettingsValues;
  roomId: string;
  threadId: string;
}

/**
 * Ensures the target room and topic exist. The caller sends the compressed
 * context as one normal user message after opening this room and topic.
 */
export function ensureSeedRoom(values: BotSettingsValues, input: SeedRoomInput): SeedRoomResult {
  const existing = input.roomId ? (values.groupChats ?? []).find((entry) => entry.id === input.roomId) : null;
  if (input.roomId && !existing) throw new Error("The target room no longer exists.");

  if (existing) {
    const thread = (input.threadId ? existing.threads.find((entry) => entry.id === input.threadId) : null)
      ?? latestThread(existing)
      ?? newGroupThread(existing, newUuid(), input.threadTitle, input.now);
    const room: GroupChat = existing.threads.some((entry) => entry.id === thread.id)
      ? { ...existing, updatedAt: input.now }
      : { ...existing, threads: [...existing.threads, thread], updatedAt: input.now };
    return {
      values: { ...values, groupChats: (values.groupChats ?? []).map((entry) => (entry.id === room.id ? room : entry)) },
      roomId: room.id,
      threadId: thread.id,
    };
  }

  const name = (input.roomName ?? "").trim().slice(0, 60);
  if (!name) throw new Error("Name the new room.");
  const members = [...new Set(input.memberIds)];
  if (!members.length) throw new Error("Choose at least one room member.");
  const room: GroupChat = {
    id: newUuid(),
    name,
    groupId: input.groupId ?? null,
    members: members.map((botId) => ({ botId })),
    threads: [],
    createdAt: input.now,
    updatedAt: input.now,
  };
  const thread = newGroupThread(room, newUuid(), input.threadTitle, input.now);
  room.threads = [thread];
  return {
    values: { ...values, groupChats: [...(values.groupChats ?? []), room] },
    roomId: room.id,
    threadId: thread.id,
  };
}
