import { BOT_LABEL, FORMER_BOT_LABEL, FORMER_GROUP_LABEL, GROUP_CHAT_LABEL, GROUP_THREAD_LABEL, LEGACY_BOT_LABEL, LEGACY_GROUP_LABEL } from "../shared/bot";
import { ASKED_BY_LABEL } from "../shared/handoff";
import type { PaseoAgent, PaseoApi } from "./paseo";
import { observeChatActivity } from "./chat-activity";
import { orderChats } from "../shared/sidebar";

export type BotChat = PaseoAgent & { activityAt: string };

/** Read every page: the host's default list window is not an agent's entire history. */
async function listLabeledAgents(api: PaseoApi, labels: readonly { label: string; value: string }[], signal?: AbortSignal): Promise<Map<string, PaseoAgent>> {
  const agents = new Map<string, PaseoAgent>();
  for (const { label, value } of labels) {
    const cursors = new Set<string>();
    let cursor: string | null = null;
    do {
      if (signal?.aborted) throw Object.assign(new Error("Loading chats was canceled."), { name: "AbortError" });
      const result: Awaited<ReturnType<PaseoApi["agents"]["list"]>> = await api.agents.list({
        filter: { labels: { [label]: value }, includeBackground: true },
        sort: [{ key: "updated_at", direction: "desc" }],
        page: { limit: 200, ...(cursor ? { cursor } : {}) },
        ...(signal ? { signal } : {}),
      });
      for (const { agent } of result.entries) {
        const previous = agents.get(agent.id);
        if (!previous || (Date.parse(agent.updatedAt) || 0) >= (Date.parse(previous.updatedAt) || 0)) agents.set(agent.id, agent);
      }
      cursor = result.pageInfo?.hasMore ? result.pageInfo.nextCursor : null;
      if (result.pageInfo?.hasMore && (!cursor || cursors.has(cursor))) throw new Error("Paseo could not load the next page of chats. Retry the chat list.");
      if (cursor) cursors.add(cursor);
    } while (cursor);
  }
  return agents;
}

export async function listBotChats(api: PaseoApi, botId: string, signal?: AbortSignal, host = "local"): Promise<BotChat[]> {
  const agents = await listLabeledAgents(api, [BOT_LABEL, LEGACY_BOT_LABEL, FORMER_BOT_LABEL].map((label) => ({ label, value: botId })), signal);
  return orderChats([...agents.values()].filter((agent) => !agent.archivedAt && !agent.labels?.[GROUP_CHAT_LABEL])
    .filter((agent) => !agent.labels?.[LEGACY_GROUP_LABEL])
    .filter((agent) => !agent.labels?.[FORMER_GROUP_LABEL])
    // A delegation chat belongs to the handoff card, not the target bot's own list.
    .filter((agent) => !agent.labels?.[ASKED_BY_LABEL])
    .map((agent) => ({ ...agent, activityAt: observeChatActivity(host, agent) })), "activity");
}

/** Every live agent this bot owns, including group topics and delegated chats. */
export async function listAllBotAgents(api: PaseoApi, botId: string, signal?: AbortSignal): Promise<PaseoAgent[]> {
  const agents = await listLabeledAgents(api, [BOT_LABEL, LEGACY_BOT_LABEL, FORMER_BOT_LABEL].map((label) => ({ label, value: botId })), signal);
  return [...agents.values()].filter((agent) => !agent.archivedAt);
}

/** Every group-topic agent in the given rooms, keyed by agent id. */
export async function listRoomAgents(api: PaseoApi, roomIds: readonly string[], signal?: AbortSignal, host = "local"): Promise<Record<string, BotChat>> {
  const labels = roomIds.flatMap((value) => [GROUP_CHAT_LABEL, LEGACY_GROUP_LABEL, FORMER_GROUP_LABEL].map((label) => ({ label, value })));
  const agents = await listLabeledAgents(api, labels, signal);
  return Object.fromEntries([...agents.values()].filter((agent) => !agent.archivedAt).map((agent) => [agent.id, { ...agent, activityAt: observeChatActivity(host, agent) }]));
}

/** Agents a room topic started, for adopting a member whose agent id wasn't saved. */
export async function listThreadAgents(api: PaseoApi, threadId: string, signal?: AbortSignal): Promise<PaseoAgent[]> {
  const agents = await listLabeledAgents(api, [{ label: GROUP_THREAD_LABEL, value: threadId }], signal);
  return [...agents.values()].filter((agent) => !agent.archivedAt && agent.labels?.[BOT_LABEL]);
}
