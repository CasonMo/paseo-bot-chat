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
    });

    const next = removeBotFromSettings(values, "bot-1", new Date().toISOString());
    const parsed = await botSettings.schema.parseAsync(next);

    expect(parsed.bots.map((bot) => bot.id)).toEqual(["bot-2"]);
    expect(parsed.groups?.[0]?.leadId).toBeNull();
    expect(() => z.json().parse(parsed)).not.toThrow();
  });
});
