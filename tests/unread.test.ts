import { describe, expect, it } from "vitest";
import { countUnread, isUnread, latestActivity, MAX_READ_MARKS, readKey, withRead, type UnreadAgent } from "../shared/unread";

const agent = (overrides: Partial<UnreadAgent> = {}): UnreadAgent => ({
  status: "idle",
  lastUserMessageAt: "2026-01-01T00:00:00.000Z",
  activityAt: "2026-01-01T00:01:00.000Z",
  pendingPermissions: [],
  attentionReason: null,
  ...overrides,
});

describe("unread conversations", () => {
  it("counts a finished bot turn but not a running turn or the user's own message", () => {
    expect(isUnread(agent(), null)).toBe(true);
    expect(isUnread(agent({ status: "running" }), null)).toBe(false);
    expect(isUnread(agent({ status: "initializing" }), null)).toBe(false);
    expect(isUnread(agent({ activityAt: "2026-01-01T00:00:00.000Z" }), null)).toBe(false);
    expect(isUnread(agent(), "2026-01-01T00:01:00.000Z")).toBe(false);
  });

  it("keeps a pending permission unread until it is read", () => {
    const waiting = agent({ pendingPermissions: [{}], attentionReason: "permission", activityAt: "2026-01-01T00:00:00.000Z" });
    expect(isUnread(waiting, null)).toBe(true);
    expect(isUnread({ ...waiting, status: "running" }, null)).toBe(true);
    expect(isUnread(waiting, "2026-01-01T00:00:00.000Z")).toBe(false);
  });

  it("counts one conversation per chat and topic, with per-bot and per-room totals", () => {
    const counts = countUnread({
      hostId: "host",
      chats: [
        { ...agent(), id: "chat-1", botId: "bot-1" },
        { ...agent(), id: "chat-2", botId: "bot-1" },
        { ...agent(), id: "chat-3", botId: "bot-2" },
      ],
      threads: [
        { id: "thread-1", roomId: "room-1", agents: [agent(), agent({ pendingPermissions: [{}] })] },
      ],
      reads: [{ key: readKey("host", "chat", "chat-2"), at: "2026-01-01T00:02:00.000Z" }],
    });
    expect(counts.total).toBe(3);
    expect(counts.action).toBe(1);
    expect(counts.chats).toMatchObject({ "chat-1": true, "chat-3": true });
    expect(counts.chats["chat-2"]).toBeUndefined();
    expect(counts.bots).toEqual({ "bot-1": 1, "bot-2": 1 });
    expect(counts.threads["thread-1"]).toBe(true);
    expect(counts.rooms).toEqual({ "room-1": 1 });
    expect(counts.threadActivity["thread-1"]).toBe("2026-01-01T00:01:00.000Z");
  });

  it("tracks running bots and rooms separately from unread", () => {
    const counts = countUnread({
      hostId: "host",
      chats: [{ ...agent({ status: "running" }), id: "chat-1", botId: "bot-1" }],
      threads: [{ id: "thread-1", roomId: "room-1", agents: [agent({ status: "initializing" })] }],
    });
    expect(counts.total).toBe(0);
    expect(counts.runningBots).toEqual({ "bot-1": true });
    expect(counts.runningThreads).toEqual({ "thread-1": true });
    expect(counts.runningRooms).toEqual({ "room-1": true });
  });
});

describe("read markers", () => {
  it("upserts and prunes old markers", () => {
    let reads = withRead(undefined, "chat:host:a", "2026-01-01T00:00:00.000Z");
    reads = withRead(reads, "chat:host:b", "2026-01-01T00:01:00.000Z");
    reads = withRead(reads, "chat:host:a", "2026-01-01T00:02:00.000Z");
    expect(reads).toEqual([
      { key: "chat:host:b", at: "2026-01-01T00:01:00.000Z" },
      { key: "chat:host:a", at: "2026-01-01T00:02:00.000Z" },
    ]);
    const full = Array.from({ length: MAX_READ_MARKS }, (_, index) => ({ key: `chat:host:${index}`, at: "2026-01-01T00:00:00.000Z" }));
    expect(withRead(full, "chat:host:new", "2026-01-01T00:03:00.000Z")).toHaveLength(MAX_READ_MARKS);
  });

  it("picks the newest activity across a topic's agents", () => {
    expect(latestActivity([agent({ activityAt: "2026-01-01T00:01:00.000Z" }), agent({ activityAt: "2026-01-01T00:03:00.000Z" })])).toBe("2026-01-01T00:03:00.000Z");
  });
});
