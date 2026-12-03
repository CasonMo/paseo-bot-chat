import { describe, expect, it } from "vitest";
import { migrateV3, type BotGroup, type GroupChat } from "../shared/bot";
import { adminPrompt } from "../shared/groups";
import { newAdminBot } from "../shared/templates";
import { makeBot } from "./helpers";

const at = "2026-12-02T00:00:00.000Z";
const admin = makeBot({ id: "admin-1", name: "Admin", isAdmin: true, title: "Global admin" });
const worker = makeBot({ id: "bot-2", name: "Tester" });
const team: BotGroup = { id: "team-1", name: "Delivery", logo: null, leadId: worker.id, memberIds: [worker.id], instructions: "", createdAt: at, updatedAt: at };
const room: GroupChat = {
  id: "room-1",
  name: "Delivery room",
  groupId: team.id,
  members: [{ botId: worker.id }],
  threads: [{ id: "thread-1", title: "Launch", members: [{ botId: worker.id, agentId: null }], createdAt: at, updatedAt: at }],
  createdAt: at,
  updatedAt: at,
};

describe("default global admin", () => {
  it("is a pinned, deletable-by-nobody bot that may contact the team", () => {
    const bot = newAdminBot("codex");
    expect(bot).toMatchObject({ name: "AdminBot", isAdmin: true, pinned: true, contactBots: "allow", provider: "codex" });
  });

  it("gets the whole installation laid out and manages through proposals", () => {
    const prompt = adminPrompt({ bots: [admin, worker], groups: [team], groupChats: [room] });
    expect(prompt).toContain("global admin");
    expect(prompt).toContain("propose_changes");
    expect(prompt).toContain("Admin (admin-1)");
    expect(prompt).toContain("Delivery (team-1): Tester");
    expect(prompt).toContain("Delivery room (room-1): 1 topics · Tester");
  });

  it("renames the legacy Admin once without touching other bots", () => {
    const legacy = makeBot({ id: "legacy", name: "Admin", isAdmin: true });
    const other = makeBot({ id: "other", name: "Admin" });
    const migrated = migrateV3({ bots: [legacy, other] }) as { bots: { name: string }[] };
    expect(migrated.bots.map((bot) => bot.name)).toEqual(["AdminBot", "Admin"]);
    const again = migrateV3(migrated) as { bots: { name: string }[] };
    expect(again.bots.map((bot) => bot.name)).toEqual(["AdminBot", "Admin"]);
  });
});
