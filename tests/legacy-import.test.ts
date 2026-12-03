import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { importFromPaseoBots, migrateLegacyGroupChats } from "../server/legacy-import";
import { botSettings } from "../shared/bot";
import { makeBot } from "./helpers";

describe("legacy room import", () => {
  it("turns each old room into a room with one topic that keeps its agent ids", () => {
    const rooms = migrateLegacyGroupChats([{
      id: "room-1",
      name: "旧群聊",
      groupId: null,
      members: [{ botId: "bot-1", agentId: "agent-1" }, { botId: "bot-2", agentId: null }],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    }]);
    expect(rooms).toHaveLength(1);
    expect(rooms[0]!.members).toEqual([{ botId: "bot-1" }, { botId: "bot-2" }]);
    expect(rooms[0]!.threads[0]!.members).toEqual([{ botId: "bot-1", agentId: "agent-1" }, { botId: "bot-2", agentId: null }]);
  });

  it("ignores malformed old room data", () => {
    expect(migrateLegacyGroupChats({ nope: true })).toEqual([]);
  });
});

describe("copying the sibling installation", () => {
  const original = process.env.PASEO_HOME;
  afterEach(async () => {
    if (original === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = original;
  });

  it("reads old settings and copies bot folders without touching the source", async () => {
    const home = await mkdtemp(join(tmpdir(), "paseo-bot-chat-import-"));
    process.env.PASEO_HOME = home;
    const bot = makeBot({ id: "bot-1", name: "Imported" });
    await mkdir(join(home, "plugin-settings", "paseo-bots"), { recursive: true });
    await writeFile(join(home, "plugin-settings", "paseo-bots", "bots.json"), JSON.stringify({ version: 3, values: { bots: [bot], groups: [], history: [] } }));
    await mkdir(join(home, "plugin-data", "paseo-bots", "shared", "Bots", bot.id), { recursive: true });
    await writeFile(join(home, "plugin-data", "paseo-bots", "shared", "Bots", bot.id, "MEMORY.md"), "# copied\n");

    const result = await importFromPaseoBots(botSettings.schema.parse({}));
    expect(result.ok).toBe(true);
    expect(result.counts.bots).toBe(1);
    expect(await readFile(join(home, "plugin-data", "paseo-bot-chat", "shared", "Bots", bot.id, "MEMORY.md"), "utf8")).toBe("# copied\n");
    expect(await readFile(join(home, "plugin-data", "paseo-bots", "shared", "Bots", bot.id, "MEMORY.md"), "utf8")).toBe("# copied\n");
    await rm(home, { recursive: true, force: true });
  });
});
