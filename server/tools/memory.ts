import { z } from "zod";
import { localDay } from "../../shared/activity";
import { atomicWrite, readRegularText } from "../files";
import { MAIN_MEMORY, MAX_MEMORY_FILE_BYTES, memoryFilePath } from "../memory";
import { defineTool } from "./mcp";

export const remember = defineTool({
  name: "remember",
  description: "Append one short, durable fact to your own MEMORY.md, which is injected into your future chats. Use it for user preferences, recurring tasks, decisions and key facts. Never store passwords, tokens or other secrets.",
  input: z.object({
    fact: z.string().trim().min(1).max(2000).describe("One concise fact worth keeping. Do not include credentials or raw private data."),
  }),
  async run({ fact }, { bot }) {
    const path = memoryFilePath(bot.id, MAIN_MEMORY);
    const before = (await readRegularText(path, MAX_MEMORY_FILE_BYTES)) ?? "";
    if (before.includes(fact)) return "That fact is already in MEMORY.md.";
    const line = `- ${localDay(new Date())}: ${fact}`;
    const next = `${before.trimEnd()}${before.trim() ? "\n" : ""}${line}\n`;
    if (Buffer.byteLength(next, "utf8") > MAX_MEMORY_FILE_BYTES) throw new Error("MEMORY.md is full; remove something before remembering more.");
    await atomicWrite(path, next);
    return `Remembered in MEMORY.md: ${fact}`;
  },
});
