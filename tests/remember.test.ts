import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemoryJournal } from "../server/journal";
import { MAIN_MEMORY, memoryFilePath } from "../server/memory";
import { remember } from "../server/tools/memory";
import { makeBot } from "./helpers";

const previousHome = process.env.PASEO_HOME;
let home: string;
let journal: MemoryJournal;

beforeEach(async () => {
  const temporary = process.env.HS_TEMP || join(homedir(), "Temp");
  home = await mkdtemp(join(temporary, "paseo-remember-"));
  process.env.PASEO_HOME = home;
  journal = new MemoryJournal();
});

afterEach(async () => {
  if (previousHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previousHome;
  await rm(home, { recursive: true, force: true });
});

describe("remember tool", () => {
  const caller = (bot: ReturnType<typeof makeBot>) => ({
    bot,
    agentId: "chat-1",
    host: { chatOf: async () => ({ title: "Test chat" }), requireMemoryJournal: () => journal },
  }) as never;

  it("appends a dated fact to the bot's MEMORY.md", async () => {
    const bot = makeBot({ id: "bot-1" });
    await expect(remember.run({ fact: "Prefers concise replies" }, caller(bot))).resolves.toContain("Prefers concise replies");
    const text = await readFile(memoryFilePath(bot.id, MAIN_MEMORY), "utf8");
    expect(text).toMatch(/- \d{4}-\d{2}-\d{2}: Prefers concise replies/);
    await expect(remember.run({ fact: "Prefers concise replies" }, caller(bot))).resolves.toContain("already");
    await expect(remember.run({ fact: "concise" }, caller(bot))).resolves.toContain("concise");
    expect((await journal.list(bot.id))[0]).toMatchObject({ file: MAIN_MEMORY, actor: "bot", via: "chat", chat: { id: "chat-1", title: "Test chat" } });
  });

  it("serializes concurrent appends instead of losing one", async () => {
    const bot = makeBot({ id: "bot-2" });
    await Promise.all([
      remember.run({ fact: "fact one" }, caller(bot)),
      remember.run({ fact: "fact two" }, caller(bot)),
    ]);
    const text = await readFile(memoryFilePath(bot.id, MAIN_MEMORY), "utf8");
    expect(text).toContain("fact one");
    expect(text).toContain("fact two");
  });

  it("rejects a fact that would add a new line", async () => {
    const bot = makeBot({ id: "bot-3" });
    await expect(remember.run({ fact: "one\ntwo" }, caller(bot))).rejects.toThrow("one line");
  });
});
