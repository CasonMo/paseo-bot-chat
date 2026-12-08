import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAIN_MEMORY, memoryFilePath } from "../server/memory";
import { remember } from "../server/tools/memory";
import { makeBot } from "./helpers";

const previousHome = process.env.PASEO_HOME;
let home: string;

beforeEach(async () => {
  const temporary = process.env.HS_TEMP || join(homedir(), "Temp");
  home = await mkdtemp(join(temporary, "paseo-remember-"));
  process.env.PASEO_HOME = home;
});

afterEach(async () => {
  if (previousHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previousHome;
  await rm(home, { recursive: true, force: true });
});

describe("remember tool", () => {
  it("appends a dated fact to the bot's MEMORY.md", async () => {
    const bot = makeBot({ id: "bot-1" });
    await expect(remember.run({ fact: "Prefers concise replies" }, { bot } as never)).resolves.toContain("Prefers concise replies");
    const text = await readFile(memoryFilePath(bot.id, MAIN_MEMORY), "utf8");
    expect(text).toMatch(/- \d{4}-\d{2}-\d{2}: Prefers concise replies/);
    await expect(remember.run({ fact: "Prefers concise replies" }, { bot } as never)).resolves.toContain("already");
  });
});
