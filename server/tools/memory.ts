import { z } from "zod";
import { defineTool } from "./mcp";

export const remember = defineTool({
  name: "remember",
  description: "Append one short, durable fact to your own MEMORY.md, which is injected into your future chats. Use it for user preferences, recurring tasks, decisions and key facts. Never store passwords, tokens or other secrets.",
  input: z.object({
    fact: z.string().trim().min(1).max(2000).refine((value) => !/[\r\n]/.test(value), "Use one line.").describe("One concise fact worth keeping. Do not include credentials or raw private data."),
  }),
  async run({ fact }, { bot, agentId, host }) {
    const chat = await host.chatOf(agentId).catch(() => null);
    const result = await host.requireMemoryJournal().appendFact(bot.id, fact, chat ? { id: agentId, title: chat.title ?? "Bot chat" } : null);
    return result === "duplicate" ? "That fact is already in MEMORY.md." : `Remembered in MEMORY.md: ${fact}`;
  },
});
