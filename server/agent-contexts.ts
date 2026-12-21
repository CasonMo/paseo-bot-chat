import { join } from "node:path";
import { AgentContextSourceSchema, type AgentContextSource } from "../shared/agent-context";
import { pluginDataPath } from "./bot-home";
import { z } from "zod";
import { jsonStore } from "./json-store";

const MAX_SOURCES = 200;
// Budget for all 200 schema-valid summaries, including UTF-8 and JSON escaping.
const schema = z.object({ sources: z.array(AgentContextSourceSchema).max(MAX_SOURCES) });
const contexts = jsonStore(
  () => join(pluginDataPath(), "agent-contexts.json"),
  100 * 1024 * 1024,
  schema.parse,
  () => ({ sources: [] }),
  "the imported agent contexts",
);

export async function listAgentContexts(): Promise<AgentContextSource[]> {
  return (await contexts.read()).sources;
}

/** Imports replace an earlier source with the same agent id and keep the newest 200. */
export function saveAgentContexts(sources: readonly AgentContextSource[]): Promise<AgentContextSource[]> {
  return contexts.update(({ sources: current }) => {
    const byId = new Map(current.map((source) => [source.agentId, source]));
    for (const source of AgentContextSourceSchema.array().parse(sources)) byId.set(source.agentId, source);
    const merged = [...byId.values()].sort((left, right) => Date.parse(right.importedAt) - Date.parse(left.importedAt)).slice(0, MAX_SOURCES);
    return { next: { sources: merged }, result: merged };
  });
}
