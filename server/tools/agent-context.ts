import { z } from "zod";
import { listAgentContexts } from "../agent-contexts";
import { fullAgentTimeline, type AgentTimelineEntry } from "../agent-timeline";
import { defineTool } from "./mcp";

function entryText(entry: AgentTimelineEntry): { role: string; text: string } | null {
  if (entry.item.type === "user_message") return { role: "user", text: String(entry.item.text ?? "") };
  if (entry.item.type === "assistant_message") return { role: "assistant", text: String(entry.item.text ?? "") };
  if (entry.item.type === "tool_call") {
    const detail = entry.item.detail as { command?: unknown; filePath?: unknown; output?: unknown } | undefined;
    const parts = [detail?.command, detail?.filePath, detail?.output].map((part) => (typeof part === "string" ? part.trim() : "")).filter(Boolean);
    return { role: "tool", text: `${String(entry.item.name ?? "tool")}${parts.length ? `: ${parts.join(" | ").slice(0, 2000)}` : ""}` };
  }
  return null;
}

export const readPaseoAgent = defineTool({
  name: "read_paseo_agent",
  description: "Read the original Paseo agent timeline for an imported context source. Use the agent id shown after [Source: Paseo agent ...] when the compressed context is missing a detail.",
  input: z.object({
    agent_id: z.string().min(1).max(200).describe("The source Paseo agent id from the imported context."),
    query: z.string().max(300).optional().describe("Only return entries containing this text."),
    limit: z.number().int().min(1).max(50).optional().describe("How many matching entries to return; defaults to 12."),
  }),
  async run({ agent_id: agentId, query, limit = 12 }, { host }) {
    const source = (await listAgentContexts()).find((entry) => entry.agentId === agentId);
    if (!source) throw new Error("That Paseo agent is not an imported context source.");
    const entries = await fullAgentTimeline(host.requirePaseo(), agentId);
    const needle = query?.trim().toLocaleLowerCase();
    const matches: string[] = [];
    for (const entry of entries) {
      const parsed = entryText(entry);
      if (!parsed?.text.trim()) continue;
      if (needle && !parsed.text.toLocaleLowerCase().includes(needle)) continue;
      const text = parsed.text.trim();
      matches.push(`[${entry.timestamp}] ${parsed.role}: ${text.length > 4000 ? `${text.slice(0, 4000)}…` : text}`);
    }
    const selected = matches.slice(-limit);
    return [`Source: Paseo agent ${agentId}${source.title ? ` (${source.title})` : ""}`, selected.length ? selected.join("\n\n") : "No matching timeline excerpts."].join("\n\n");
  },
});
