import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BOT_LABEL, GROUP_CHAT_LABEL, GROUP_THREAD_LABEL } from "../shared/bot";
import { GROUP_MESSAGE_MARKER } from "../shared/group-chat";
import { findRoomThreadAgents } from "../server/chats";
import { fakeHost, makeBot } from "./helpers";

const state = vi.hoisted(() => ({
  pages: new Map<string, { entries: Array<{ agent: { id: string; labels: Record<string, string>; archivedAt?: string | null } }>; nextCursor: string | null }>(),
  failCursors: new Set<string>(),
  archivedAgents: new Set<string>(),
  deletedAgents: new Set<string>(),
  refreshErrors: new Set<string>(),
  listCalls: [] as Array<string>,
  created: [] as Array<{ agentId: string; botId: string; input: { clientMessageId?: string; prompt?: string; labels: Record<string, string> } }>,
}));

vi.mock("../server/chats", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../server/chats")>();
  return {
    ...actual,
    startChat: vi.fn(async (_host: unknown, _relay: unknown, bot: { id: string }, input: { clientMessageId?: string; prompt?: string; labels: Record<string, string> }) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      const agentId = `created-${bot.id}-${state.created.length + 1}`;
      state.created.push({ agentId, botId: bot.id, input });
      state.pages.get("first")?.entries.push({
        agent: { id: agentId, labels: { [BOT_LABEL]: bot.id, ...input.labels }, archivedAt: null },
      });
      return agentId;
    }),
  };
});

let home: string;
const previousHome = process.env.PASEO_HOME;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "paseo-discovery-"));
  process.env.PASEO_HOME = home;
  state.pages.clear();
  state.failCursors.clear();
  state.archivedAgents.clear();
  state.deletedAgents.clear();
  state.refreshErrors.clear();
  state.listCalls = [];
  state.created = [];
});
afterEach(async () => {
  if (previousHome === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = previousHome;
  await rm(home, { recursive: true, force: true });
});

const at = "2026-12-02T00:00:00.000Z";
interface Item { type: string; text?: string; messageId?: string; clientMessageId?: string }

function fillerAgents(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    agent: { id: `filler-${index}`, labels: { [BOT_LABEL]: "bot-filler", [GROUP_CHAT_LABEL]: "room-1", [GROUP_THREAD_LABEL]: `other-${index}` }, archivedAt: null },
  }));
}

async function harness(options: { withExistingWorker: boolean; memberAgents?: Record<string, string | null> } = { withExistingWorker: true }) {
  const built = [makeBot({ id: "bot-lead", name: "Lead" }), makeBot({ id: "bot-review", name: "Reviewer" }), makeBot({ id: "bot-worker", name: "Worker" })];
  const host = fakeHost(built);
  const values = (await host.values())!;
  const agentIdOf = (botId: string) => `agent-${botId.replace(/^bot-/, "")}`;
  const memberAgents: Record<string, string | null> = {
    "bot-lead": "agent-lead", "bot-review": "agent-review",
    "bot-worker": options.memberAgents?.worker ?? null,
  };
  values.groupChats = [{
    id: "room-1", name: "Team", groupId: null,
    members: built.map((bot) => ({ botId: bot.id })),
    threads: [{ id: "thread-1", title: "Main", members: built.map((bot) => ({ botId: bot.id, agentId: memberAgents[bot.id] ?? null })), createdAt: at, updatedAt: at }],
    createdAt: at, updatedAt: at,
  }];
  const firstPage = { entries: fillerAgents(200), nextCursor: options.withExistingWorker ? "second" : null };
  state.pages.set("first", firstPage);
  if (options.withExistingWorker) {
    state.pages.set("second", {
      entries: [{ agent: { id: "existing-worker", labels: { [BOT_LABEL]: "bot-worker", [GROUP_CHAT_LABEL]: "room-1", [GROUP_THREAD_LABEL]: "thread-1" }, archivedAt: null } }],
      nextCursor: null,
    });
  }
  const agentBot = new Map<string, string>([["agent-lead", "bot-lead"], ["agent-review", "bot-review"], ["existing-worker", "bot-worker"]]);
  const labelsFor = (agentId: string): Record<string, string> => {
    const created = state.created.find((entry) => entry.agentId === agentId);
    if (created) return { [BOT_LABEL]: created.botId, ...created.input.labels };
    const botId = agentBot.get(agentId);
    return botId ? { [BOT_LABEL]: botId, [GROUP_CHAT_LABEL]: "room-1", [GROUP_THREAD_LABEL]: "thread-1" } : {};
  };
  host.chatOf = async (agentId: string) => {
    const created = state.created.find((entry) => entry.agentId === agentId);
    const botId = created?.botId ?? agentBot.get(agentId);
    return botId ? { botId, title: "Team", routineId: null, labels: labelsFor(agentId) } : null;
  };
  const timelines = new Map<string, Array<{ turnId: string; seqStart: number; item: Item }>>();
  const sent: Array<{ agentId: string; text: string; messageId?: string; sourceAgentId?: string; activeTurnBehavior?: string }> = [];
  let seq = 0;
  const setTimeline = (agentId: string, entries: Array<{ turnId: string; item: Item }>) => {
    timelines.set(agentId, entries.map((entry) => ({ ...entry, seqStart: ++seq })));
  };
  const paseo = {
    agents: {
      list: async (options: { page?: { cursor?: string } }) => {
        const cursor = options.page?.cursor ?? "first";
        state.listCalls.push(cursor);
        if (state.failCursors.has(cursor)) throw new Error("agents list offline");
        const page = state.pages.get(cursor);
        return {
          entries: (page?.entries ?? [])
            .filter(({ agent }) => !state.deletedAgents.has(agent.id))
            .map(({ agent }) => ({
              agent: {
                ...agent,
                ...(state.archivedAgents.has(agent.id) ? { archivedAt: "2026-12-03T00:00:00.000Z" } : {}),
              },
            })),
          pageInfo: { hasMore: Boolean(page?.nextCursor), nextCursor: page?.nextCursor ?? null, prevCursor: null },
          requestId: "r",
        };
      },
      ref: (id: string) => ({
        refresh: async () => {
          if (state.refreshErrors.has(id)) throw new Error("refresh offline");
          if (state.deletedAgents.has(id)) return null;
          const labels = labelsFor(id);
          if (!labels[BOT_LABEL]) return null;
          return { agent: { id, status: "idle", labels, archivedAt: state.archivedAgents.has(id) ? "2026-12-03T00:00:00.000Z" : null, metadata: {}, title: null, pendingPermissions: [], lastError: null } };
        },
        send: async (text: string, options: { messageId?: string; sourceAgentId?: string; activeTurnBehavior?: string }) => {
          sent.push({ agentId: id, text, messageId: options.messageId, sourceAgentId: options.sourceAgentId, activeTurnBehavior: options.activeTurnBehavior });
        },
        setMetadata: async () => {},
        waitForFinish: async () => ({ status: "idle", final: null, error: null, lastMessage: null }),
        timeline: {
          append: async () => {},
          refetch: async () => ({ entries: timelines.get(id) ?? [], hasOlder: false, hasNewer: false, epoch: "e1", error: null }),
        },
      }),
    },
  } as never;
  host.attach(paseo);
  const { turnEnded } = await import("../server/activity");
  const { MemoryJournal } = await import("../server/journal");
  const { askBot } = await import("../server/tools/bots");
  const end = async (agentId: string, turnId: string) => {
    await turnEnded(host, new MemoryJournal(), { finished: async () => {} }, { agent: { id: agentId, title: null }, turnId, outcome: { kind: "completed" } }, {} as never);
  };
  const caller = { bot: built[0]!, agentId: "agent-lead", host, relay: null as never };
  return { host, values, built, sent, setTimeline, end, askBot, caller, agentIdOf };
}

describe("room member agent discovery", () => {
  it("pages past 200 agents and stops once the target thread is found", async () => {
    const h = await harness({ withExistingWorker: true });
    const found = await findRoomThreadAgents(h.host, "room-1", "bot-worker", ["thread-1"]);
    expect(found.get("thread-1")).toBe("existing-worker");
    expect(state.listCalls).toEqual(["first", "second"]);

    state.listCalls = [];
    state.pages.set("first", {
      entries: [...fillerAgents(10), { agent: { id: "fast-worker", labels: { [BOT_LABEL]: "bot-worker", [GROUP_CHAT_LABEL]: "room-1", [GROUP_THREAD_LABEL]: "thread-1" }, archivedAt: null } }],
      nextCursor: "second",
    });
    const early = await findRoomThreadAgents(h.host, "room-1", "bot-worker", ["thread-1"]);
    expect(early.get("thread-1")).toBe("fast-worker");
    expect(state.listCalls).toEqual(["first"]);
  });

  it("sends a same-thread mention to the page-2 agent without creating a duplicate", async () => {
    const h = await harness({ withExistingWorker: true });
    h.setTimeline("agent-lead", [
      { turnId: "lead-turn-1", item: { type: "user_message", text: `${GROUP_MESSAGE_MARKER}\n\n请安排` } },
      { turnId: "lead-turn-1", item: { type: "assistant_message", text: "@Worker 帮忙" } },
    ]);
    await h.end("agent-lead", "lead-turn-1");
    expect(state.created).toHaveLength(0);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.agentId).toBe("existing-worker");
    expect(h.sent[0]!.sourceAgentId).toBe("agent-lead");
  });

  it("does not create an agent when discovery fails, and recovers on the next hook", async () => {
    const h = await harness({ withExistingWorker: true });
    state.failCursors.add("second");
    h.setTimeline("agent-lead", [
      { turnId: "lead-turn-2", item: { type: "user_message", text: `${GROUP_MESSAGE_MARKER}\n\n请安排` } },
      { turnId: "lead-turn-2", item: { type: "assistant_message", text: "@Worker 帮忙" } },
    ]);
    await h.end("agent-lead", "lead-turn-2");
    expect(state.created).toHaveLength(0);
    expect(h.sent).toHaveLength(0);
    state.failCursors.delete("second");
    await h.end("agent-lead", "lead-turn-2");
    expect(state.created).toHaveLength(0);
    expect(h.sent.map((entry) => entry.agentId)).toEqual(["existing-worker"]);
  });

  it("serializes concurrent mentions of an unstarted member into one created agent", async () => {
    const h = await harness({ withExistingWorker: false });
    h.setTimeline("agent-lead", [
      { turnId: "concurrent-lead", item: { type: "user_message", text: `${GROUP_MESSAGE_MARKER}\n\n请安排` } },
      { turnId: "concurrent-lead", item: { type: "assistant_message", text: "@Worker 一起看" } },
    ]);
    h.setTimeline("agent-review", [
      { turnId: "concurrent-review", item: { type: "user_message", text: `${GROUP_MESSAGE_MARKER}\n\n请安排` } },
      { turnId: "concurrent-review", item: { type: "assistant_message", text: "@Worker 也请看" } },
    ]);
    await Promise.all([h.end("agent-lead", "concurrent-lead"), h.end("agent-review", "concurrent-review")]);
    expect(state.created).toHaveLength(1);
    expect(state.created[0]!.input.clientMessageId).toMatch(/^bots-relay:v1:/);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.agentId).toBe(state.created[0]!.agentId);
  });

  it("discovers a page-2 ask_bot target and treats discovery failure as retryable", async () => {
    const h = await harness({ withExistingWorker: true });
    h.setTimeline("agent-lead", [{ turnId: "ask-turn-1", item: { type: "user_message", text: `${GROUP_MESSAGE_MARKER}\n\n请安排` } }]);
    await h.askBot.run({ bot: "worker", message: "请检查", wait: false }, h.caller);
    expect(state.created).toHaveLength(0);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.agentId).toBe("existing-worker");
    expect(h.sent[0]!.sourceAgentId).toBe("agent-lead");

    const failing = await harness({ withExistingWorker: true });
    state.failCursors.add("second");
    failing.setTimeline("agent-lead", [{ turnId: "ask-turn-2", item: { type: "user_message", text: `${GROUP_MESSAGE_MARKER}\n\n请安排` } }]);
    await expect(failing.askBot.run({ bot: "worker", message: "请检查", wait: false }, failing.caller)).rejects.toThrow(/Couldn't check whether this member already has a room chat/);
    expect(state.created).toHaveLength(0);
    state.failCursors.delete("second");
    await failing.askBot.run({ bot: "worker", message: "请检查", wait: false }, failing.caller);
    expect(state.created).toHaveLength(0);
    expect(failing.sent.map((entry) => entry.agentId)).toEqual(["existing-worker"]);
  });

  it("does not reuse an archived known member chat and finds its live replacement", async () => {
    const h = await harness({ withExistingWorker: true, memberAgents: { worker: "existing-worker" } });
    h.setTimeline("agent-lead", [
      { turnId: "archive-turn-1", item: { type: "user_message", text: `${GROUP_MESSAGE_MARKER}\n\n请安排` } },
      { turnId: "archive-turn-1", item: { type: "assistant_message", text: "@Worker 帮忙" } },
    ]);
    await h.end("agent-lead", "archive-turn-1");
    expect(h.sent.map((entry) => entry.agentId)).toEqual(["existing-worker"]);

    state.archivedAgents.add("existing-worker");
    state.pages.get("second")!.entries.push({
      agent: {
        id: "replacement-worker",
        labels: { [BOT_LABEL]: "bot-worker", [GROUP_CHAT_LABEL]: "room-1", [GROUP_THREAD_LABEL]: "thread-1" },
        archivedAt: null,
      },
    });
    h.setTimeline("agent-lead", [
      { turnId: "archive-turn-2", item: { type: "user_message", text: `${GROUP_MESSAGE_MARKER}\n\n请安排` } },
      { turnId: "archive-turn-2", item: { type: "assistant_message", text: "@Worker 再来" } },
    ]);
    await h.end("agent-lead", "archive-turn-2");
    expect(h.sent.map((entry) => entry.agentId)).toEqual(["existing-worker", "replacement-worker"]);
  });

  it("treats a failed known-member refresh as retryable instead of creating a duplicate", async () => {
    const h = await harness({ withExistingWorker: true, memberAgents: { worker: "existing-worker" } });
    state.refreshErrors.add("existing-worker");
    h.setTimeline("agent-lead", [
      { turnId: "known-error-1", item: { type: "user_message", text: `${GROUP_MESSAGE_MARKER}\n\n请安排` } },
      { turnId: "known-error-1", item: { type: "assistant_message", text: "@Worker 帮忙" } },
    ]);
    await h.end("agent-lead", "known-error-1");
    expect(state.created).toHaveLength(0);
    expect(h.sent).toHaveLength(0);
    state.refreshErrors.delete("existing-worker");
    h.setTimeline("agent-lead", [
      { turnId: "known-error-2", item: { type: "user_message", text: `${GROUP_MESSAGE_MARKER}\n\n请安排` } },
      { turnId: "known-error-2", item: { type: "assistant_message", text: "@Worker 帮忙" } },
    ]);
    await h.end("agent-lead", "known-error-2");
    expect(state.created).toHaveLength(0);
    expect(h.sent.map((entry) => entry.agentId)).toEqual(["existing-worker"]);
  });
});
