import { describe, expect, it, vi } from "vitest";
import { BOT_LABEL, GROUP_CHAT_LABEL, GROUP_THREAD_LABEL, type GroupChat } from "../shared/bot";
import { contextSeedText } from "../shared/agent-context";
import { groupPrompt } from "../shared/group-chat";
import { interactionReplyText, type Interaction } from "../shared/interaction";
import { loadTopicFollowUpState, loadTopicJevHistory } from "../server/jev-history";
import type { BotsHost } from "../server/host";
import { makeBot, NOW } from "./helpers";

const bot1 = makeBot({ id: "bot-1", name: "Alice" });
const bot2 = makeBot({ id: "bot-2", name: "Bob" });
const bots = [bot1, bot2];

function makeRoom(memberAgentIds: [string | null, string | null] = ["agent-1", null]): GroupChat {
  return {
    id: "room-1",
    name: "Ops",
    groupId: null,
    members: [{ botId: bot1.id }, { botId: bot2.id }],
    threads: [{
      id: "thread-1",
      title: "Main",
      members: [{ botId: bot1.id, agentId: memberAgentIds[0] }, { botId: bot2.id, agentId: memberAgentIds[1] }],
      createdAt: NOW,
      updatedAt: NOW,
    }],
    createdAt: NOW,
    updatedAt: NOW,
  };
}

interface AgentDef {
  labels?: Record<string, string>;
  archivedAt?: string | null;
  refresh?: () => Promise<unknown>;
  entries?: Array<{ timestamp?: string; turnId?: string; item: Record<string, unknown> }>;
}

function hostFor(agents: Record<string, AgentDef>, listImpl: (input: unknown) => Promise<unknown> = async () => ({ entries: [], pageInfo: { hasMore: false } })) {
  const refetch = new Map<string, { count: number }>();
  const list = vi.fn(listImpl);
  const paseo = {
    agents: {
      list,
      ref: (agentId: string) => ({
        refresh: async () => {
          const def = agents[agentId];
          if (!def) return { agent: null };
          if (def.refresh) return def.refresh();
          return {
            agent: {
              id: agentId,
              archivedAt: def.archivedAt ?? null,
              labels: def.labels ?? { [BOT_LABEL]: "bot-1", [GROUP_CHAT_LABEL]: "room-1", [GROUP_THREAD_LABEL]: "thread-1" },
            },
          };
        },
        timeline: {
          refetch: async () => {
            const entry = refetch.get(agentId) ?? { count: 0 };
            entry.count += 1;
            refetch.set(agentId, entry);
            return { error: null, entries: agents[agentId]?.entries ?? [] };
          },
        },
      }),
    },
  };
  return { host: { paseo } as unknown as BotsHost, list, refetch };
}

const ts = (seconds: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString();
const room = makeRoom();
const candidates = [{ botId: "bot-1" }, { botId: "bot-2" }];

describe("server Jev topic history loader", () => {
  it("reads valid same-topic agents, strips quotes/wrappers, skips seeds/cards/placeholders and dedupes broadcasts", async () => {
    const wrappedQuote = groupPrompt({ chat: room, self: bot1, bots, history: [], text: "> 引用消息：\n> BLOCK-QUOTE\n\nFOUR-7" });
    const seed = contextSeedText([{
      agentId: "dummy", title: "Importer", provider: "claude", cwd: "/tmp", projectName: "Demo", workspaceName: "Main",
      updatedAt: NOW, summary: "BLOCK-SEED", recentSummary: "BLOCK-SEED-RECENT", summarySource: "local", importedAt: NOW,
    }]);
    const agents: Record<string, AgentDef> = {
      "agent-1": {
        labels: { [BOT_LABEL]: "bot-1", [GROUP_CHAT_LABEL]: "room-1", [GROUP_THREAD_LABEL]: "thread-1" },
        entries: [
          { timestamp: ts(1), item: { type: "user_message", text: wrappedQuote, clientMessageId: "m-quote" } },
          { timestamp: ts(2), item: { type: "user_message", text: groupPrompt({ chat: room, self: bot1, bots, history: [], text: seed }), clientMessageId: "m-seed" } },
          { timestamp: ts(3), item: { type: "user_message", text: "BLOCK-CARD", clientMessageId: "bots-card-test" } },
          { timestamp: ts(4), item: { type: "user_message", text: "（无文字内容）", clientMessageId: "m-empty" } },
          { timestamp: ts(5), item: { type: "user_message", text: groupPrompt({ chat: room, self: bot1, bots, history: [], text: "（图片）" }), clientMessageId: "m-image" } },
          { timestamp: ts(6), item: { type: "user_message", text: "SAME-TEXT", clientMessageId: "same-1" } },
          { timestamp: ts(7), item: { type: "user_message", text: "SHARED-BROADCAST", clientMessageId: "broadcast-1" } },
          { timestamp: ts(8), item: { type: "tool_call", name: "read", text: "BLOCK-TOOL" } },
          { timestamp: ts(9), item: { type: "reasoning", text: "BLOCK-REASONING" } },
          { timestamp: ts(10), item: { type: "assistant_message", text: "reply-A" } },
        ],
      },
      "agent-2": {
        labels: { [BOT_LABEL]: "bot-2", [GROUP_CHAT_LABEL]: "room-1", [GROUP_THREAD_LABEL]: "thread-1" },
        entries: [
          { timestamp: ts(7), item: { type: "user_message", text: "SHARED-BROADCAST", clientMessageId: "broadcast-1" } },
          { timestamp: ts(11), item: { type: "user_message", text: "SAME-TEXT", clientMessageId: "same-2" } },
          { timestamp: ts(12), item: { type: "user_message", text: "> 引用消息：\n> BLOCK-QUOTE-2\n\nMIXED\n（有图片下载失败）", clientMessageId: "m-mixed" } },
        ],
      },
    };
    const { host, list } = hostFor(agents);
    const history = await loadTopicJevHistory(host, room, room.threads[0]!, candidates, { botId: "bot-2", agentId: "agent-2" });
    expect(list).not.toHaveBeenCalled();
    expect(history).toEqual([
      { role: "user", text: "FOUR-7" },
      { role: "user", text: "SAME-TEXT" },
      { role: "user", text: "SHARED-BROADCAST" },
      { role: "assistant", text: "reply-A", option: "option_1" },
      { role: "user", text: "SAME-TEXT" },
      { role: "user", text: "MIXED" },
    ]);
    expect(JSON.stringify(history)).not.toContain("BLOCK-");
    expect(JSON.stringify(history)).not.toContain("无文字内容");
    expect(JSON.stringify(history)).not.toContain("（图片）");
  });

  it("uses one bounded list for members without agent ids and skips archived or mismatched labels", async () => {
    const roomWithoutAgents = makeRoom([null, null]);
    const agents: Record<string, AgentDef> = {
      "agent-1": {
        labels: { [BOT_LABEL]: "bot-1", [GROUP_CHAT_LABEL]: "room-1", [GROUP_THREAD_LABEL]: "thread-1" },
        entries: [{ timestamp: ts(1), item: { type: "user_message", text: "VALID-ONE", clientMessageId: "m-1" } }],
      },
      "agent-2": {
        labels: { [BOT_LABEL]: "bot-2", [GROUP_CHAT_LABEL]: "room-1", [GROUP_THREAD_LABEL]: "thread-other" },
        entries: [{ timestamp: ts(2), item: { type: "user_message", text: "WRONG-THREAD", clientMessageId: "m-2" } }],
      },
      "agent-3": {
        labels: { [BOT_LABEL]: "bot-2", [GROUP_CHAT_LABEL]: "room-1", [GROUP_THREAD_LABEL]: "thread-1" },
        archivedAt: NOW,
        entries: [{ timestamp: ts(3), item: { type: "user_message", text: "ARCHIVED", clientMessageId: "m-3" } }],
      },
    };
    const { host, list } = hostFor(agents, async () => ({
      entries: [
        { agent: { id: "agent-1", archivedAt: null, labels: agents["agent-1"]!.labels } },
        { agent: { id: "agent-2", archivedAt: null, labels: agents["agent-2"]!.labels } },
      ],
      pageInfo: { hasMore: true, nextCursor: "should-not-follow" },
    }));
    const history = await loadTopicJevHistory(host, roomWithoutAgents, roomWithoutAgents.threads[0]!, candidates);
    expect(list).toHaveBeenCalledTimes(1);
    expect(list.mock.calls[0]![0]).toMatchObject({
      filter: { labels: { [GROUP_CHAT_LABEL]: "room-1" } },
      page: { limit: 200 },
    });
    expect(history).toEqual([{ role: "user", text: "VALID-ONE" }]);
  });

  it("accepts legacy room agents without a thread label via member binding or single-thread discovery", async () => {
    const legacyLabels = (botId: string) => ({ [BOT_LABEL]: botId, [GROUP_CHAT_LABEL]: "room-1" });
    const multiThreadRoom: GroupChat = {
      ...makeRoom(["agent-1", "agent-2"]),
      threads: [
        { id: "thread-1", title: "One", members: [{ botId: "bot-1", agentId: "agent-1" }, { botId: "bot-2", agentId: "agent-2" }], createdAt: NOW, updatedAt: NOW },
        { id: "thread-2", title: "Two", members: [], createdAt: NOW, updatedAt: NOW },
      ],
    };
    const legacyAgents: Record<string, AgentDef> = {
      "agent-1": {
        labels: legacyLabels("bot-1"),
        entries: [{ timestamp: ts(1), item: { type: "user_message", text: "LEGACY-MULTI", clientMessageId: "m-1" } }],
      },
      "agent-2": {
        labels: legacyLabels("bot-2"),
        entries: [{ timestamp: ts(2), item: { type: "user_message", text: "OTHER-BOT", clientMessageId: "m-2" } }],
      },
    };
    const history = await loadTopicJevHistory(hostFor(legacyAgents).host, multiThreadRoom, multiThreadRoom.threads[0]!, candidates);
    expect(history.map((entry) => entry.text)).toEqual(["LEGACY-MULTI", "OTHER-BOT"]);

    const singleThreadRoom = makeRoom([null, null]);
    const singleAgents: Record<string, AgentDef> = {
      "agent-1": {
        labels: legacyLabels("bot-1"),
        entries: [{ timestamp: ts(3), item: { type: "user_message", text: "LEGACY-SINGLE", clientMessageId: "m-3" } }],
      },
    };
    const discovered = hostFor(singleAgents, async () => ({
      entries: [{ agent: { id: "agent-1", archivedAt: null, labels: legacyLabels("bot-1") } }],
      pageInfo: { hasMore: false },
    }));
    const singleHistory = await loadTopicJevHistory(discovered.host, singleThreadRoom, singleThreadRoom.threads[0]!, [{ botId: "bot-1" }]);
    expect(discovered.list).toHaveBeenCalledTimes(1);
    expect(singleHistory).toEqual([{ role: "user", text: "LEGACY-SINGLE" }]);

    const multiWithoutMembers: GroupChat = { ...multiThreadRoom, threads: multiThreadRoom.threads.map((thread) => ({ ...thread, members: thread.members.map((member) => ({ ...member, agentId: null })) })) };
    const ambiguous = hostFor(singleAgents, async () => ({
      entries: [{ agent: { id: "agent-1", archivedAt: null, labels: legacyLabels("bot-1") } }],
      pageInfo: { hasMore: false },
    }));
    expect(await loadTopicJevHistory(ambiguous.host, multiWithoutMembers, multiWithoutMembers.threads[0]!, [{ botId: "bot-1" }])).toEqual([]);
  });

  it("stops before refetching when the history budget expires", async () => {
    vi.useFakeTimers();
    try {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const agents: Record<string, AgentDef> = {
        "agent-1": {
          labels: { [BOT_LABEL]: "bot-1", [GROUP_CHAT_LABEL]: "room-1", [GROUP_THREAD_LABEL]: "thread-1" },
          refresh: async () => {
            await gate;
            return {
              agent: {
                id: "agent-1", archivedAt: null,
                labels: { [BOT_LABEL]: "bot-1", [GROUP_CHAT_LABEL]: "room-1", [GROUP_THREAD_LABEL]: "thread-1" },
              },
            };
          },
        },
      };
      const { host, refetch } = hostFor(agents);
      const pending = loadTopicJevHistory(host, room, room.threads[0]!, [{ botId: "bot-1" }]);
      await vi.advanceTimersByTimeAsync(1_600);
      release();
      await vi.advanceTimersByTimeAsync(100);
      expect(await pending).toEqual([]);
      expect(refetch.get("agent-1")).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns an empty history on refresh errors without throwing", async () => {
    const agents: Record<string, AgentDef> = {
      "agent-1": {
        refresh: async () => { throw new Error("BLOCK-ERROR"); },
      },
    };
    const { host } = hostFor(agents);
    await expect(loadTopicJevHistory(host, room, room.threads[0]!, [{ botId: "bot-1" }])).resolves.toEqual([]);
  });

  it("drops proposal notices and card receipts from both roles and skips their assistant turns", async () => {
    const room2 = makeRoom(["agent-1", "agent-2"]);
    const card: Interaction = {
      id: "i-0123456789abcdef01234567", botId: "bot-1", agentId: "agent-1",
      spec: {
        kind: "draft", title: "Draft", description: "", text: "DRAFT-CONTENT", submitLabel: "Approve",
        fields: [{ id: "note", label: "Note", kind: "text", required: false, value: "FIELD-VALUE" }],
      },
      status: "answered", response: { action: "submit", values: { note: "FIELD-VALUE" }, selected: [], text: "DRAFT-CONTENT" },
      createdAt: NOW, resolvedAt: NOW, error: null,
    };
    const cardReply = interactionReplyText(card, card.response!);
    const proposal = "Proposal p-0123456789 applied by the user (1 change).";
    const labels1 = { [BOT_LABEL]: "bot-1", [GROUP_CHAT_LABEL]: "room-1", [GROUP_THREAD_LABEL]: "thread-1" };
    const agents: Record<string, AgentDef> = {
      "agent-1": {
        labels: labels1,
        entries: [
          { timestamp: ts(1), turnId: "t-proposal", item: { type: "user_message", text: groupPrompt({ chat: room2, self: bot1, bots, history: [], text: proposal }), clientMessageId: "bots-proposal-p-0123456789" } },
          { timestamp: ts(2), turnId: "t-proposal", item: { type: "assistant_message", text: "收到，我会处理" } },
          { timestamp: ts(3), turnId: "t-normal", item: { type: "user_message", text: "NORMAL-1", clientMessageId: "n-1" } },
          { timestamp: ts(4), turnId: "t-normal", item: { type: "assistant_message", text: "NORMAL-REPLY" } },
          { timestamp: ts(5), turnId: "t-card", item: { type: "user_message", text: cardReply, clientMessageId: "bots-card-i-0123456789abcdef01234567" } },
          { timestamp: ts(6), turnId: "t-card", item: { type: "assistant_message", text: "CARD-REPLY-ASSISTANT" } },
          { timestamp: ts(7), item: { type: "assistant_message", text: proposal } },
        ],
      },
    };
    const { host } = hostFor(agents);
    const history = await loadTopicJevHistory(host, room2, room2.threads[0]!, candidates);
    expect(history).toEqual([
      { role: "user", text: "NORMAL-1" },
      { role: "assistant", text: "NORMAL-REPLY", option: "option_1" },
    ]);
    expect(JSON.stringify(history)).not.toContain("Proposal");
    expect(JSON.stringify(history)).not.toContain("DRAFT");
    expect(JSON.stringify(history)).not.toContain("FIELD-VALUE");
    const followUp = await loadTopicFollowUpState(host, room2, room2.threads[0]!, candidates);
    expect(followUp).toEqual({ lastReplyBotId: "bot-1", unansweredDeliveryBotId: null });
  });

  it("does not count an older turn's late reply as answering a newer question, and keeps the timestamp fallback", async () => {
    const room2 = makeRoom(["agent-1", "agent-2"]);
    const labels = (botId: string) => ({ [BOT_LABEL]: botId, [GROUP_CHAT_LABEL]: "room-1", [GROUP_THREAD_LABEL]: "thread-1" });
    const withTurns: Record<string, AgentDef> = {
      "agent-1": {
        labels: labels("bot-1"),
        entries: [
          { timestamp: ts(40), turnId: "turn-new", item: { type: "assistant_message", text: "B-LATEST" } },
        ],
      },
      "agent-2": {
        labels: labels("bot-2"),
        entries: [
          { timestamp: ts(20), turnId: "turn-new", item: { type: "user_message", text: "NEW-Q", clientMessageId: "new-q" } },
          { timestamp: ts(30), turnId: "turn-old", item: { type: "assistant_message", text: "OLD-LATE" } },
        ],
      },
    };
    const { host } = hostFor(withTurns);
    expect(await loadTopicFollowUpState(host, room2, room2.threads[0]!, candidates)).toEqual({
      lastReplyBotId: "bot-1",
      unansweredDeliveryBotId: "bot-2",
    });

    const withoutTurns: Record<string, AgentDef> = {
      "agent-1": { labels: labels("bot-1"), entries: withTurns["agent-1"]!.entries },
      "agent-2": {
        labels: labels("bot-2"),
        entries: [
          { timestamp: ts(20), item: { type: "user_message", text: "NEW-Q", clientMessageId: "new-q" } },
          { timestamp: ts(30), item: { type: "assistant_message", text: "OLD-LATE" } },
        ],
      },
    };
    const fallback = await loadTopicFollowUpState(hostFor(withoutTurns).host, room2, room2.threads[0]!, candidates);
    expect(fallback).toEqual({ lastReplyBotId: "bot-1", unansweredDeliveryBotId: null });
  });

  it("counts any valid answer in the delivery turn even after a later old-turn reply or internal notice", async () => {
    const room2 = makeRoom(["agent-1", "agent-2"]);
    const labels = (botId: string) => ({ [BOT_LABEL]: botId, [GROUP_CHAT_LABEL]: "room-1", [GROUP_THREAD_LABEL]: "thread-1" });
    const agentOne: AgentDef = {
      labels: labels("bot-1"),
      entries: [{ timestamp: ts(40), turnId: "turn-a", item: { type: "assistant_message", text: "A-LATEST" } }],
    };
    const answered: Record<string, AgentDef> = {
      "agent-1": agentOne,
      "agent-2": {
        labels: labels("bot-2"),
        entries: [
          { timestamp: ts(20), turnId: "turn-new", item: { type: "user_message", text: "NEW-Q", clientMessageId: "new-q" } },
          { timestamp: ts(25), turnId: "turn-new", item: { type: "assistant_message", text: "ANSWER-NEW" } },
          { timestamp: ts(30), turnId: "turn-old", item: { type: "assistant_message", text: "OLD-LATE" } },
        ],
      },
    };
    expect(await loadTopicFollowUpState(hostFor(answered).host, room2, room2.threads[0]!, candidates)).toEqual({
      lastReplyBotId: "bot-1",
      unansweredDeliveryBotId: null,
    });
    const internalReply: Record<string, AgentDef> = {
      "agent-1": agentOne,
      "agent-2": {
        labels: labels("bot-2"),
        entries: [
          { timestamp: ts(20), turnId: "turn-new", item: { type: "user_message", text: "NEW-Q", clientMessageId: "new-q" } },
          { timestamp: ts(25), turnId: "turn-new", item: { type: "assistant_message", text: "Proposal p-0123456789 dismissed by the user." } },
          { timestamp: ts(30), turnId: "turn-old", item: { type: "assistant_message", text: "OLD-LATE" } },
        ],
      },
    };
    expect(await loadTopicFollowUpState(hostFor(internalReply).host, room2, room2.threads[0]!, candidates)).toEqual({
      lastReplyBotId: "bot-1",
      unansweredDeliveryBotId: "bot-2",
    });
  });

  it("keeps a real final reply prompted by a peer relay message id", async () => {
    const room2 = makeRoom(["agent-1", "agent-2"]);
    const relayId = "bots-relay:v1:abc";
    const agents: Record<string, AgentDef> = {
      "agent-1": {
        labels: { [BOT_LABEL]: "bot-1", [GROUP_CHAT_LABEL]: "room-1", [GROUP_THREAD_LABEL]: "thread-1" },
        entries: [
          { timestamp: ts(1), turnId: "peer-turn", item: { type: "user_message", text: "PEER-PROMPT", messageId: relayId, clientMessageId: relayId } },
          { timestamp: ts(2), turnId: "peer-turn", item: { type: "assistant_message", text: "REAL-PEER-REPLY" } },
        ],
      },
    };
    const { host } = hostFor(agents);
    const history = await loadTopicJevHistory(host, room2, room2.threads[0]!, candidates);
    expect(history).toEqual([{ role: "assistant", text: "REAL-PEER-REPLY", option: "option_1" }]);
    expect(await loadTopicFollowUpState(host, room2, room2.threads[0]!, candidates)).toEqual({
      lastReplyBotId: "bot-1",
      unansweredDeliveryBotId: null,
    });
  });

  it("keeps only the last valid assistant message per member in one turn", async () => {
    const room2 = makeRoom(["agent-1", "agent-2"]);
    const labels = (botId: string) => ({ [BOT_LABEL]: botId, [GROUP_CHAT_LABEL]: "room-1", [GROUP_THREAD_LABEL]: "thread-1" });
    const agents: Record<string, AgentDef> = {
      "agent-1": {
        labels: labels("bot-1"),
        entries: [
          { timestamp: ts(1), turnId: "same-turn", item: { type: "user_message", text: "question", clientMessageId: "q-1" } },
          { timestamp: ts(2), turnId: "same-turn", item: { type: "assistant_message", text: "SYNTHETIC-INTERMEDIATE" } },
          { timestamp: ts(3), turnId: "same-turn", item: { type: "assistant_message", text: "SYNTHETIC-FINAL" } },
        ],
      },
      "agent-2": {
        labels: labels("bot-2"),
        entries: [
          { timestamp: ts(2), turnId: "same-turn", item: { type: "assistant_message", text: "OTHER-MEMBER-REPLY" } },
        ],
      },
    };
    const history = await loadTopicJevHistory(hostFor(agents).host, room2, room2.threads[0]!, candidates);
    expect(history).toEqual([
      { role: "user", text: "question" },
      { role: "assistant", text: "OTHER-MEMBER-REPLY", option: "option_2" },
      { role: "assistant", text: "SYNTHETIC-FINAL", option: "option_1" },
    ]);
    expect(JSON.stringify(history)).not.toContain("SYNTHETIC-INTERMEDIATE");

    const untagged: Record<string, AgentDef> = {
      "agent-1": {
        labels: labels("bot-1"),
        entries: [
          { timestamp: ts(1), item: { type: "assistant_message", text: "NO-TURN-1" } },
          { timestamp: ts(2), item: { type: "assistant_message", text: "NO-TURN-2" } },
        ],
      },
    };
    expect(await loadTopicJevHistory(hostFor(untagged).host, room2, room2.threads[0]!, [{ botId: "bot-1" }])).toEqual([
      { role: "assistant", text: "NO-TURN-1", option: "option_1" },
      { role: "assistant", text: "NO-TURN-2", option: "option_1" },
    ]);
  });
});
