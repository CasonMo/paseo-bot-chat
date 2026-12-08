import type { PaseoApi } from "./paseo";

type AgentHandle = ReturnType<PaseoApi["agents"]["ref"]>;
export type AgentTimelineEntry = Awaited<ReturnType<AgentHandle["timeline"]["refetch"]>>["entries"][number];

/** The whole projected timeline, oldest first, page by page. */
export async function fullAgentTimeline(api: PaseoApi, agentId: string): Promise<AgentTimelineEntry[]> {
  const handle = api.agents.ref(agentId);
  let page = await handle.timeline.refetch({ direction: "tail", projection: "projected", limit: 200 });
  if (page.error) throw new Error(page.error);
  let entries = page.entries;
  for (let pages = 0; pages < 100 && page.hasOlder && page.startCursor; pages++) {
    page = await handle.timeline.refetch({ direction: "before", cursor: page.startCursor, projection: "projected", limit: 200 });
    if (page.error) throw new Error(page.error);
    if (!page.entries.length) break;
    entries = [...page.entries, ...entries];
  }
  return entries;
}
