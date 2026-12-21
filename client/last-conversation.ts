import { useSettings, type PluginOpenScreenInput } from "@getpaseo/plugin/client";
import { useEffect, useState } from "react";
import type { BotSettingsValues } from "../shared/bot";
import { deviceStorage } from "../shared/device-storage";
import { chatScreen, roomScreen } from "./screen-navigation";
import { readWebStorage } from "./web";

export const LAST_CONVERSATION_KEY = "@paseo-bot-chat:last-conversation";

export type LastConversation =
  | { kind: "chat"; hostId: string; botId: string; chatId: string; title: string }
  | { kind: "room"; hostId: string; roomId: string; threadId: string; title: string };

export interface ConversationStorage {
  writeItem(key: string, value: string): Promise<void>;
  writeItemSync?(key: string, value: string): void;
}

let cached: LastConversation | null = null;

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

export function parseLastConversation(raw: string | null | undefined): LastConversation | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    if (!value || typeof value !== "object") return null;
    if (value.kind === "room" && nonEmpty(value.hostId) && nonEmpty(value.roomId) && nonEmpty(value.threadId) && typeof value.title === "string") {
      return { kind: "room", hostId: value.hostId, roomId: value.roomId, threadId: value.threadId, title: value.title };
    }
    if (value.kind === "chat" && nonEmpty(value.hostId) && nonEmpty(value.botId) && nonEmpty(value.chatId) && typeof value.title === "string") {
      return { kind: "chat", hostId: value.hostId, botId: value.botId, chatId: value.chatId, title: value.title };
    }
  } catch {
    // Ignore a corrupt pointer; the workbench stays the fallback.
  }
  return null;
}

export function getCachedConversation(): LastConversation | null {
  return cached;
}

export function cacheConversation(entry: LastConversation | null): void {
  cached = entry;
}

export function conversationScreen(entry: LastConversation): PluginOpenScreenInput {
  return entry.kind === "room"
    ? roomScreen(entry.roomId, entry.threadId, entry.title)
    : chatScreen({ botId: entry.botId, chatId: entry.chatId }, entry.title);
}

export function canResumeConversation(entry: LastConversation, values: BotSettingsValues, hostId: string): boolean {
  if (entry.hostId !== hostId) return false;
  if (entry.kind === "room") return (values.groupChats ?? []).some((room) => room.id === entry.roomId);
  return values.bots.some((bot) => bot.id === entry.botId && !bot.archived && (!bot.hostId || bot.hostId === hostId));
}

export function rememberLastConversation(storage: ConversationStorage, entry: LastConversation): void {
  cached = entry;
  const raw = JSON.stringify(entry);
  storage.writeItemSync?.(LAST_CONVERSATION_KEY, raw);
  void storage.writeItem(LAST_CONVERSATION_KEY, raw).catch(() => {});
}

export function forgetLastConversation(storage: ConversationStorage): void {
  cached = null;
  storage.writeItemSync?.(LAST_CONVERSATION_KEY, "null");
  void storage.writeItem(LAST_CONVERSATION_KEY, "null").catch(() => {});
}

/** Reads the in-session pointer first, then the persisted pointer for this device. */
export function readStoredConversation(persisted?: string | null, hostId?: string): LastConversation | null {
  const matchesHost = (entry: LastConversation | null) => entry !== null && (!hostId || entry.hostId === hostId);
  if (matchesHost(cached)) return cached;
  const stored = parseLastConversation(persisted);
  if (matchesHost(stored)) return stored;
  const legacy = parseLastConversation(readWebStorage(LAST_CONVERSATION_KEY));
  return matchesHost(legacy) ? legacy : null;
}

/** The last room topic or private chat remembered on this device for a host. */
export function useLastConversation(hostId: string): LastConversation | null {
  const settings = useSettings(deviceStorage);
  const storedRaw = settings.status === "ready" ? settings.values.items[LAST_CONVERSATION_KEY]?.value ?? null : null;
  const [entry, setEntry] = useState<LastConversation | null>(() => {
    const current = getCachedConversation();
    if (current?.hostId === hostId) return current;
    const stored = parseLastConversation(storedRaw) ?? parseLastConversation(readWebStorage(LAST_CONVERSATION_KEY));
    return stored?.hostId === hostId ? stored : null;
  });
  useEffect(() => {
    const current = getCachedConversation();
    if (current?.hostId === hostId) {
      setEntry(current);
      return;
    }
    const stored = parseLastConversation(storedRaw) ?? parseLastConversation(readWebStorage(LAST_CONVERSATION_KEY));
    if (stored?.hostId === hostId && !current) cached = stored;
    setEntry(stored?.hostId === hostId ? stored : null);
  }, [hostId, storedRaw]);
  return entry;
}
