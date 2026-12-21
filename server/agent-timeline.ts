import { readFullTimeline } from "../shared/timeline";
import type { PaseoApi } from "./paseo";

type AgentHandle = ReturnType<PaseoApi["agents"]["ref"]>;
export type AgentTimelineEntry = Awaited<ReturnType<AgentHandle["timeline"]["refetch"]>>["entries"][number];

/** The whole projected timeline, oldest first, page by page. */
export async function fullAgentTimeline(api: PaseoApi, agentId: string): Promise<AgentTimelineEntry[]> {
  const { timeline } = api.agents.ref(agentId);
  return readFullTimeline<AgentTimelineEntry>((request) => timeline.refetch(request));
}
