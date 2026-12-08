import { join } from "node:path";
import { AgentContextSourceSchema, type AgentContextSource } from "../shared/agent-context";
import { pluginDataPath } from "./bot-home";
import { atomicWrite, readRegularText } from "./files";

const FILE_LIMIT = 8_000_000;
const MAX_SOURCES = 200;

function storePath(): string {
  return join(pluginDataPath(), "agent-contexts.json");
}

async function load(): Promise<AgentContextSource[]> {
  const text = await readRegularText(storePath(), FILE_LIMIT);
  if (text === null) return [];
  try {
    const saved = JSON.parse(text) as { sources?: unknown };
    return AgentContextSourceSchema.array().parse(saved.sources);
  } catch (error) {
    throw new Error("Couldn't read the imported agent contexts. The existing file was kept intact.", { cause: error });
  }
}

let queue: Promise<unknown> = Promise.resolve();

function update<T>(change: (sources: AgentContextSource[]) => { sources: AgentContextSource[]; result: T }): Promise<T> {
  const run = async () => {
    const { sources, result } = change(await load());
    await atomicWrite(storePath(), JSON.stringify({ sources }, null, 2));
    return result;
  };
  const next = queue.then(run);
  queue = next.catch(() => {});
  return next;
}

export async function listAgentContexts(): Promise<AgentContextSource[]> {
  return load();
}

/** Imports replace an earlier source with the same agent id and keep the newest 200. */
export function saveAgentContexts(sources: readonly AgentContextSource[]): Promise<AgentContextSource[]> {
  return update((current) => {
    const byId = new Map(current.map((source) => [source.agentId, source]));
    for (const source of sources) byId.set(source.agentId, source);
    const merged = [...byId.values()].sort((left, right) => Date.parse(right.importedAt) - Date.parse(left.importedAt)).slice(0, MAX_SOURCES);
    return { sources: merged, result: merged };
  });
}
