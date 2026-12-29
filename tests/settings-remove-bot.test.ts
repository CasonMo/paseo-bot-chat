import { describe, expect, it } from "vitest";
import { z } from "zod";
import { botSettings } from "../shared/bot";
import { removeBotFromSettings } from "../shared/groups";
import { makeBot } from "./helpers";

describe("removing a bot from settings", () => {
  it("stays JSON-serializable when optional collections are absent", async () => {
    const values = botSettings.schema.parse({
      bots: [makeBot({ id: "bot-1" }), makeBot({ id: "bot-2" })],
      history: [],
      groups: [{ id: "team-1", name: "Team", leadId: "bot-1", memberIds: ["bot-1", "bot-2"], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }],
      groupChats: [{
        id: "room-1",
        name: "Room",
        routing: { mode: "bot", botId: "bot-1" },
        members: [{ botId: "bot-1" }, { botId: "bot-2" }],
        threads: [
          { id: "thread-1", members: [{ botId: "bot-1", agentId: "agent-1" }, { botId: "bot-2", agentId: "agent-2" }], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
          { id: "task-thread", taskId: "task-1", members: [{ botId: "bot-1", agentId: "agent-1" }], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
        ],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }],
      ui: {
        collapsed: ["bot-1"],
        expandedBots: ["bot-1"],
        pinnedChats: [{ botId: "bot-1", chatId: "chat-1" }, { botId: "bot-2", chatId: "chat-2" }],
        chatOrder: { "bot-1": ["chat-1"], "bot-2": ["chat-2"] },
      },
    });

    const next = removeBotFromSettings(values, "bot-1", new Date().toISOString());
    const parsed = await botSettings.schema.parseAsync(next);

    expect(parsed.bots.map((bot) => bot.id)).toEqual(["bot-2"]);
    expect(parsed.groups?.[0]?.leadId).toBeNull();
    expect(parsed.groupChats?.[0]?.members).toEqual([{ botId: "bot-2" }]);
    expect(parsed.groupChats?.[0]).not.toHaveProperty("routing");
    expect(parsed.groupChats?.[0]?.threads.map((thread) => thread.id)).toEqual(["thread-1"]);
    expect(parsed.groupChats?.[0]?.threads[0]?.members).toEqual([{ botId: "bot-2", agentId: "agent-2" }]);
    expect(parsed.ui?.expandedBots).toEqual([]);
    expect(parsed.ui?.pinnedChats).toEqual([{ botId: "bot-2", chatId: "chat-2" }]);
    expect(parsed.ui?.chatOrder).toEqual({ "bot-2": ["chat-2"] });
    expect(() => z.json().parse(parsed)).not.toThrow();
  });
});
