import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cacheConversation,
  canResumeConversation,
  conversationScreen,
  forgetLastConversation,
  getCachedConversation,
  LAST_CONVERSATION_KEY,
  parseLastConversation,
  readStoredConversation,
  rememberLastConversation,
  type ConversationStorage,
  type LastConversation,
} from "../client/last-conversation";
import { botSettings, type GroupChat } from "../shared/bot";
import { makeBot, NOW } from "./helpers";

vi.mock("react-native", () => ({ Platform: { OS: "ios" } }));
vi.mock("@getpaseo/plugin/client", () => ({
  useSettings: () => ({ status: "loading" }),
  defineTranslations: (definition: object) => definition,
  useTranslation: () => ({ locale: "en" }),
}));

afterEach(() => cacheConversation(null));

const bot = makeBot({ id: "bot-1", name: "Planner" });
const room: GroupChat = {
  id: "room-1",
  name: "Release room",
  groupId: null,
  members: [{ botId: bot.id }],
  threads: [{ id: "topic-1", title: "Main topic", members: [{ botId: bot.id, agentId: null }], createdAt: NOW, updatedAt: NOW }],
  createdAt: NOW,
  updatedAt: NOW,
};
const values = botSettings.schema.parse({ bots: [bot], groupChats: [room] });

const roomEntry: LastConversation = { kind: "room", hostId: "host-a", roomId: "room-1", threadId: "topic-1", title: "Release room" };
const chatEntry: LastConversation = { kind: "chat", hostId: "host-a", botId: "bot-1", chatId: "chat-1", title: "Planner" };

function fakeStorage() {
  const sync = vi.fn();
  const write = vi.fn(async () => {});
  const storage: ConversationStorage = { writeItemSync: sync, writeItem: write };
  return { storage, sync, write };
}

describe("last conversation pointer", () => {
  it("parses valid room and chat pointers and rejects malformed values", () => {
    expect(parseLastConversation(JSON.stringify(roomEntry))).toEqual(roomEntry);
    expect(parseLastConversation(JSON.stringify(chatEntry))).toEqual(chatEntry);
    expect(parseLastConversation("null")).toBeNull();
    expect(parseLastConversation("not json")).toBeNull();
    expect(parseLastConversation(JSON.stringify({ kind: "room", hostId: "host-a", roomId: "room-1" }))).toBeNull();
    expect(parseLastConversation(JSON.stringify({ kind: "chat", hostId: "host-a", botId: "bot-1", chatId: "" }))).toBeNull();
  });

  it("only resumes conversations that still exist on the same host", () => {
    expect(canResumeConversation(roomEntry, values, "host-a")).toBe(true);
    expect(canResumeConversation(roomEntry, values, "host-b")).toBe(false);
    expect(canResumeConversation({ ...roomEntry, roomId: "missing-room" }, values, "host-a")).toBe(false);
    expect(canResumeConversation(chatEntry, values, "host-a")).toBe(true);
    expect(canResumeConversation({ ...chatEntry, botId: "missing-bot" }, values, "host-a")).toBe(false);
    const archived = botSettings.schema.parse({ bots: [makeBot({ id: "bot-1", archived: true })], groupChats: [room] });
    expect(canResumeConversation(chatEntry, archived, "host-a")).toBe(false);
  });

  it("maps a pointer back to its Paseo screen", () => {
    expect(conversationScreen(roomEntry)).toEqual({ screenId: "bot-room", params: { roomId: "room-1", threadId: "topic-1", title: "Release room" } });
    expect(conversationScreen(chatEntry)).toEqual({ screenId: "bot-chat", params: { botId: "bot-1", chatId: "chat-1", title: "Planner" } });
  });

  it("remembering writes the pointer to device storage and the in-session cache", () => {
    const { storage, sync, write } = fakeStorage();
    rememberLastConversation(storage, roomEntry);
    expect(getCachedConversation()).toEqual(roomEntry);
    expect(sync).toHaveBeenCalledWith(LAST_CONVERSATION_KEY, JSON.stringify(roomEntry));
    expect(write).toHaveBeenCalledWith(LAST_CONVERSATION_KEY, JSON.stringify(roomEntry));
  });

  it("forgetting clears the cache and persists null", () => {
    const { storage, sync, write } = fakeStorage();
    rememberLastConversation(storage, chatEntry);
    forgetLastConversation(storage);
    expect(getCachedConversation()).toBeNull();
    expect(sync).toHaveBeenLastCalledWith(LAST_CONVERSATION_KEY, "null");
    expect(write).toHaveBeenLastCalledWith(LAST_CONVERSATION_KEY, "null");
  });

  it("reads another host's persisted pointer instead of this host's cache", () => {
    cacheConversation(roomEntry);
    const otherHost: LastConversation = { kind: "chat", hostId: "host-b", botId: "bot-1", chatId: "chat-2", title: "Planner" };
    expect(readStoredConversation(JSON.stringify(otherHost), "host-b")).toEqual(otherHost);
    expect(readStoredConversation(JSON.stringify(otherHost), "host-a")).toEqual(roomEntry);
    expect(readStoredConversation(null, "host-b")).toBeNull();
  });
});
