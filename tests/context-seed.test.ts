import { describe, expect, it } from "vitest";
import type { BotSettingsValues, GroupChat } from "../shared/bot";
import { ensureSeedRoom } from "../shared/context-seed";
import { makeBot, NOW } from "./helpers";

const room = (patch: Partial<GroupChat> = {}): GroupChat => ({
  id: "room-1",
  name: "Existing room",
  groupId: "team-1",
  members: [{ botId: "bot-1" }],
  threads: [{ id: "thread-1", title: "Main", members: [{ botId: "bot-1", agentId: null }], createdAt: NOW, updatedAt: NOW }],
  createdAt: NOW,
  updatedAt: NOW,
  ...patch,
});

function setup(): BotSettingsValues {
  return { bots: [makeBot({ id: "bot-1", name: "Owner" }), makeBot({ id: "bot-2", name: "Helper" })], history: [], groups: [], groupChats: [room()] };
}

describe("context seed room", () => {
  it("uses an existing room and returns its latest topic without creating bots", () => {
    const values = setup();
    const result = ensureSeedRoom(values, { roomId: "room-1", memberIds: ["bot-1"], threadTitle: "Main topic", now: NOW });
    expect(result.roomId).toBe("room-1");
    expect(result.threadId).toBe("thread-1");
    expect(result.values.bots).toEqual(values.bots);
  });

  it("creates a room with the chosen members and one empty topic", () => {
    const values = setup();
    const result = ensureSeedRoom(values, { roomName: "New room", groupId: "team-1", memberIds: ["bot-1", "bot-2"], threadTitle: "Main topic", now: NOW });
    const created = result.values.groupChats!.find((entry) => entry.id === result.roomId)!;
    expect(created).toMatchObject({ name: "New room", groupId: "team-1", members: [{ botId: "bot-1" }, { botId: "bot-2" }] });
    expect(created.threads).toHaveLength(1);
    expect(created.threads[0]).toMatchObject({ id: result.threadId, members: [{ botId: "bot-1", agentId: null }, { botId: "bot-2", agentId: null }] });
    expect(result.values.bots).toEqual(values.bots);
  });

  it("adds a topic to an existing room that has none", () => {
    const values = setup();
    values.groupChats = [room({ threads: [] })];
    const result = ensureSeedRoom(values, { roomId: "room-1", memberIds: ["bot-1"], threadTitle: "Main topic", now: NOW });
    const existing = result.values.groupChats![0]!;
    expect(existing.threads).toHaveLength(1);
    expect(existing.threads[0]).toMatchObject({ id: result.threadId, members: [{ botId: "bot-1", agentId: null }] });
  });
});
