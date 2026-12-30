import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BOT_LABEL, GROUP_CHAT_LABEL, GROUP_THREAD_LABEL } from "../shared/bot";
import {
  GROUP_MESSAGE_MARKER, groupPrompt, parseRelayMessageId, relayMessageId, type GroupRelayChain,
} from "../shared/group-chat";
import { GROUP_HANDOFF_METADATA, groupHandoffRequests } from "../shared/handoff";
import { hasGroupHandoffPending, listGroupHandoffIntents, reconcileFailedGroupHandoff } from "../server/group-handoff";
import { fakeHost, makeBot } from "./helpers";

const startChatMock = vi.hoisted(() => vi.fn(async (_host: unknown, _relay: unknown, bot: { id: string }, _input?: { clientMessageId?: string }) => "started-" + bot.id));
vi.mock("../server/chats", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../server/chats")>();
  return { ...actual, startChat: startChatMock };
});

let home: string;
const previousHome = process.env.PASEO_HOME;
beforeEach(async () => { home = await mkdtemp(join(tmpdir(), "paseo-relay-mixed-")); process.env.PASEO_HOME = home; startChatMock.mockClear(); });
afterEach(async () => { if (previousHome === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = previousHome; await rm(home, { recursive: true, force: true }); });

const at = "2026-12-02T00:00:00.000Z";

interface Item {
  type: string; text?: string; name?: string; status?: string; messageId?: string; clientMessageId?: string;
  callId?: string; agentMessage?: { event?: string; sender?: { id?: string; title?: string }; text?: string }; detail?: { type?: string; text?: string };
}
interface Entry { turnId: string; seqStart: number; item: Item }

async function fixture(bots: { id: string; name: string }[]) {
  const { askBot } = await import("../server/tools/bots");
  const { turnEnded } = await import("../server/activity");
  const { MemoryJournal } = await import("../server/journal");
  const { HandoffNotifications } = await import("../server/handoff-notifications");
  const built = bots.map((spec) => makeBot({ id: spec.id, name: spec.name }));
  const host = fakeHost(built);
  const values = (await host.values())!;
  const agentIdOf = (botId: string) => `agent-${botId.replace(/^bot-/, "")}`;
  values.groupChats = [{
    id: "room-1", name: "Team", groupId: null,
    members: built.map((bot) => ({ botId: bot.id })),
    threads: [{ id: "thread-1", title: "Main", members: built.map((bot) => ({ botId: bot.id, agentId: agentIdOf(bot.id) })), createdAt: at, updatedAt: at }],
    createdAt: at, updatedAt: at,
  }];
  const agents = new Map<string, { id: string; status: string; labels: Record<string, string>; metadata: Record<string, unknown>; archivedAt: string | null; pendingPermissions: unknown[] }>();
  for (const bot of built) {
    const id = agentIdOf(bot.id);
    agents.set(id, { id, status: "idle", labels: { [BOT_LABEL]: bot.id, [GROUP_CHAT_LABEL]: "room-1", [GROUP_THREAD_LABEL]: "thread-1" }, metadata: {}, archivedAt: null, pendingPermissions: [] });
  }
  const timelines = new Map<string, Entry[]>();
  const sent: Array<{ agentId: string; text: string; messageId: string; activeTurnBehavior?: string; sourceAgentId?: string }> = [];
  const attempts: Array<{ agentId: string; text: string; messageId: string; sourceAgentId?: string }> = [];
  const appended: Array<{ agentId: string; item: Record<string, unknown> }> = [];
  let failSendOnce = false;
  let failSendMessage = "send offline";
  let failSendHook: (() => void) | undefined;
  let failAfterAccept: string | null = null;
  let failMetadata: { afterWrite: boolean; message: string } | null = null;
  const deliveredMessageIds = new Set<string>();
  const botOfAgent = new Map([...agents.keys()].map((agentId) => [agentId, botOfAgentId(agentId)]));
  function botOfAgentId(agentId: string) {
    return built.find((bot) => agentIdOf(bot.id) === agentId)?.id ?? "";
  }
  host.chatOf = async (agentId: string) => {
    const botId = botOfAgent.get(agentId);
    return botId ? { botId, title: "Team", routineId: null, labels: { [BOT_LABEL]: botId, [GROUP_CHAT_LABEL]: "room-1", [GROUP_THREAD_LABEL]: "thread-1" } } : null;
  };
  let seq = 0;
  const setTimeline = (agentId: string, entries: Array<{ turnId: string; item: Item }>) => {
    timelines.set(agentId, entries.map((entry) => ({ ...entry, seqStart: ++seq })));
  };
  const paseo = {
    agents: {
      list: async () => ({ entries: [...agents.values()].map((agent) => ({ agent })) }),
      ref: (id: string) => ({
        refresh: async () => agents.has(id) ? { agent: agents.get(id) } : null,
        setMetadata: async (patch: Record<string, unknown>) => {
          const agent = agents.get(id);
          if (failMetadata) {
            const { afterWrite, message } = failMetadata;
            failMetadata = null;
            if (afterWrite && agent) agent.metadata = { ...agent.metadata, ...patch };
            throw new Error(message);
          }
          if (agent) agent.metadata = { ...agent.metadata, ...patch };
        },
        send: async (text: string, options: { messageId?: string; activeTurnBehavior?: string; sourceAgentId?: string }) => {
          attempts.push({ agentId: id, text, messageId: options.messageId ?? "", sourceAgentId: options.sourceAgentId });
          const messageId = options.messageId ?? "";
          if (failAfterAccept) {
            const message = failAfterAccept;
            failAfterAccept = null;
            if (messageId) deliveredMessageIds.add(messageId);
            sent.push({ agentId: id, text, messageId, activeTurnBehavior: options.activeTurnBehavior, sourceAgentId: options.sourceAgentId });
            throw new Error(message);
          }
          if (failSendOnce) {
            failSendOnce = false;
            failSendHook?.();
            failSendHook = undefined;
            throw new Error(failSendMessage);
          }
          if (messageId && deliveredMessageIds.has(messageId)) return;
          if (messageId) deliveredMessageIds.add(messageId);
          // Model Paseo's direct-send semantics: without an agent source a send
          // clears pending permissions; an agent-sourced message preserves them.
          if (!options.sourceAgentId) {
            const agent = agents.get(id);
            if (agent) agent.pendingPermissions = [];
          }
          sent.push({ agentId: id, text, messageId: options.messageId ?? "", activeTurnBehavior: options.activeTurnBehavior, sourceAgentId: options.sourceAgentId });
        },
        waitForFinish: async () => ({ status: "idle", final: null, error: null, lastMessage: null }),
        timeline: {
          append: async (item: Record<string, unknown>) => { appended.push({ agentId: id, item }); },
          refetch: async () => ({ entries: timelines.get(id) ?? [], hasOlder: false, hasNewer: false, epoch: "e1", error: null }),
        },
      }),
    },
  } as never;
  host.attach(paseo);
  const notifications = new HandoffNotifications(host, join(home, "notices"));
  const caller = { bot: built[0]!, agentId: agentIdOf(built[0]!.id), host, relay: null as never };
  const end = async (agentId: string, turnId: string) => {
    await turnEnded(host, new MemoryJournal(), { finished: async () => {} }, {
      agent: { id: agentId, title: null }, turnId, outcome: { kind: "completed" },
    }, {} as never);
  };
  return {
    host, values, built, agents, timelines, sent, attempts, appended, setTimeline, paseo, notifications, caller, askBot, end, agentIdOf,
    failNextSend: (message = "send offline", hook?: () => void) => {
      failSendOnce = true;
      failSendMessage = message;
      failSendHook = hook;
    },
    failNextSendAfterAccept: (message = "agent unavailable") => { failAfterAccept = message; },
    failNextSetMetadata: (afterWrite: boolean, message = "metadata response lost") => { failMetadata = { afterWrite, message }; },
  };
}

describe("room ask_bot and completion relay chain", () => {
  it.each([undefined, 3, 0])("checks depth before a room ask and the latest return limit (%s) before the receipt", async (returnLimit) => {
    const f = await fixture([
      { id: "bot-lead", name: "Lead" },
      { id: "bot-worker", name: "Worker" },
      { id: "bot-review", name: "Reviewer" },
    ]);
    const lead = f.agentIdOf("bot-lead");
    const worker = f.agentIdOf("bot-worker");
    const chain: GroupRelayChain = {
      chain: "human:deep-ask", room: "room-1", source: f.agentIdOf("bot-review"), turn: "prior-turn", target: "bot-lead",
      depth: 6, returns: 2, visits: { "bot-review": 3, "bot-lead": 2, "bot-worker": 3 }, last: "bot-review",
    };
    const text = groupPrompt({ chat: f.values.groupChats![0]!, self: f.built[0]!, bots: f.built, history: [], text: "请检查", peer: "Reviewer" });
    f.setTimeline(lead, [{ turnId: "lead-ask", item: { type: "user_message", text, clientMessageId: relayMessageId(chain) } }]);
    const ask = () => f.askBot.run({ bot: "worker", message: "请检查", wait: false }, f.caller);
    expect(await f.askBot.available!(f.caller)).toBe(false);
    await expect(ask()).rejects.toThrow(/relay chain limit \(depth\)/);
    expect(f.sent).toHaveLength(0);

    f.values.relayMaxDepth = 8;
    await ask();
    const sent = f.sent[0]!;
    expect(parseRelayMessageId(sent.messageId)).toMatchObject({ chain: chain.chain, depth: 7, returns: 2, target: "bot-worker" });
    f.values.relayMaxDepth = 2;
    f.values.relayMaxReturns = returnLimit;
    f.setTimeline(worker, [
      { turnId: "worker-completion", item: { type: "user_message", text: sent.text, clientMessageId: sent.messageId } },
      { turnId: "worker-completion", item: { type: "assistant_message", text: "已检查" } },
    ]);
    await f.notifications.finished({
      agent: { id: worker, metadata: f.agents.get(worker)!.metadata },
      turnId: "worker-completion", outcome: { kind: "completed" },
    }, f.paseo);
    if (returnLimit === undefined) {
      expect(f.sent).toHaveLength(1);
      expect(f.appended.at(-1)?.item).toMatchObject({ kind: "group-relay-stop", data: { reason: "returns" } });
    } else {
      expect(f.sent).toHaveLength(2);
      expect(parseRelayMessageId(f.sent[1]!.messageId)).toMatchObject({ chain: chain.chain, depth: 7, target: "bot-lead", returns: 3 });
    }
    await f.notifications.stop();
  });

  it("propagates the chain through ask_bot, completion updates and explicit mentions", async () => {
    const f = await fixture([
      { id: "bot-lead", name: "Lead" },
      { id: "bot-worker", name: "Worker" },
      { id: "bot-new", name: "Newbie" },
    ]);
    const lead = f.agentIdOf("bot-lead");
    const worker = f.agentIdOf("bot-worker");
    const humanPrompt = groupPrompt({ chat: f.values.groupChats![0]!, self: f.built[0]!, bots: f.built, history: [], text: "请检查", recipients: undefined, router: true });
    f.setTimeline(lead, [{ turnId: "lead-turn-1", item: { type: "user_message", text: humanPrompt, clientMessageId: "msg-human-1", messageId: "msg-human-1" } }]);
    expect(await f.askBot.available!(f.caller)).toBe(true);
    const answer = await f.askBot.run({ bot: "worker", message: "请检查数据", wait: false }, f.caller);
    expect(answer).toContain("Asked Worker");
    expect(f.sent).toHaveLength(1);
    const first = parseRelayMessageId(f.sent[0]!.messageId)!;
    expect(first).toEqual(expect.objectContaining({
      room: "room-1", source: lead, target: "bot-worker", depth: 1, returns: 0,
      visits: { "bot-lead": 1 }, last: "bot-lead", turn: expect.stringContaining("lead-turn-1"),
    }));
    expect(f.agents.get(worker)!.metadata[GROUP_HANDOFF_METADATA]).toBeTruthy();

    // Worker finishes its ask_bot turn; its completion update returns to Lead.
    f.setTimeline(worker, [
      { turnId: "worker-turn-1", item: { type: "user_message", text: f.sent[0]!.text, clientMessageId: f.sent[0]!.messageId, messageId: "provider-worker-1" } },
      { turnId: "worker-turn-1", item: { type: "assistant_message", text: "检查完毕" } },
    ]);
    f.agents.get(lead)!.status = "idle";
    await f.notifications.finished({
      agent: { id: worker, metadata: f.agents.get(worker)!.metadata },
      turnId: "worker-turn-1", outcome: { kind: "completed" },
    }, f.paseo);
    expect(f.sent).toHaveLength(2);
    expect(f.sent[1]!.agentId).toBe(lead);
    const back = parseRelayMessageId(f.sent[1]!.messageId)!;
    expect(back).toEqual(expect.objectContaining({
      depth: 1, returns: 1, visits: { "bot-lead": 1, "bot-worker": 1 }, last: "bot-worker",
      source: worker, turn: "worker-turn-1", target: "bot-lead",
    }));

    // Lead's turn is now a peer completion update, so ask_bot must not be available.
    f.setTimeline(lead, [
      { turnId: "lead-turn-2", item: { type: "user_message", text: f.sent[1]!.text, clientMessageId: f.sent[1]!.messageId, messageId: "provider-lead-2" } },
      { turnId: "lead-turn-2", item: { type: "assistant_message", text: "@Worker 再确认一下" } },
    ]);
    expect(await f.askBot.available!(f.caller)).toBe(false);
    await f.end(lead, "lead-turn-2");
    expect(f.sent).toHaveLength(3);
    const again = parseRelayMessageId(f.sent[2]!.messageId)!;
    expect(again).toEqual(expect.objectContaining({ depth: 1, returns: 2, last: "bot-lead", target: "bot-worker" }));

    f.setTimeline(worker, [
      { turnId: "worker-turn-2", item: { type: "user_message", text: f.sent[2]!.text, clientMessageId: f.sent[2]!.messageId, messageId: "provider-worker-2" } },
      { turnId: "worker-turn-2", item: { type: "assistant_message", text: "@Lead 完成" } },
    ]);
    await f.end(worker, "worker-turn-2");
    expect(f.sent).toHaveLength(3);
    expect(f.appended.at(-1)).toEqual(expect.objectContaining({
      agentId: worker, item: expect.objectContaining({ kind: "group-relay-stop", data: expect.objectContaining({ reason: "returns" }) }),
    }));
    await f.notifications.stop();
  });

  it.each([undefined, 10, 0])("uses the saved speaking limit for ask_bot and the latest limit (%s) for receipts", async (receiptLimit) => {
    const f = await fixture([
      { id: "bot-lead", name: "Lead" },
      { id: "bot-worker", name: "Worker" },
    ]);
    const lead = f.agentIdOf("bot-lead");
    const worker = f.agentIdOf("bot-worker");
    const token: GroupRelayChain = {
      chain: "human:room-1:old", room: "room-1", source: "agent-worker", turn: "old-turn", target: "bot-lead",
      depth: 6, returns: 7, visits: { "bot-lead": 6, "bot-worker": 7 }, last: "bot-worker",
    };
    f.values.relayMaxReturns = 0;
    const prompt = groupPrompt({ chat: f.values.groupChats![0]!, self: f.built[0]!, bots: f.built, history: [], text: "旧请求", peer: "Worker" });
    f.setTimeline(lead, [{ turnId: "lead-turn-x", item: { type: "user_message", text: prompt, clientMessageId: relayMessageId(token), messageId: "provider-x" } }]);
    const ask = () => f.askBot.run({ bot: "worker", message: "再来一次", wait: false }, f.caller);
    await expect(ask()).rejects.toThrow(/relay chain limit \(visits\)/);
    expect(f.sent).toHaveLength(0);
    expect(f.appended.at(-1)).toEqual(expect.objectContaining({
      agentId: lead, item: expect.objectContaining({ kind: "group-relay-stop", data: expect.objectContaining({ reason: "visits", targetName: "Worker" }) }),
    }));
    f.values.relayMaxVisits = 0;
    await ask();
    expect(f.sent).toHaveLength(1);
    const delivery = f.sent[0]!;
    expect(parseRelayMessageId(delivery.messageId)).toMatchObject({
      chain: token.chain, target: "bot-worker", visits: { "bot-lead": 7, "bot-worker": 7 }, returns: 8,
    });
    f.values.relayMaxVisits = receiptLimit;
    f.setTimeline(worker, [
      { turnId: "worker-turn", item: { type: "user_message", text: delivery.text, clientMessageId: delivery.messageId } },
      { turnId: "worker-turn", item: { type: "assistant_message", text: "已检查" } },
    ]);
    await f.notifications.finished({
      agent: { id: worker, metadata: f.agents.get(worker)!.metadata },
      turnId: "worker-turn", outcome: { kind: "completed" },
    }, f.paseo);
    if (receiptLimit === undefined) {
      expect(f.sent).toHaveLength(1);
      expect(f.appended.at(-1)?.item).toMatchObject({ kind: "group-relay-stop", data: { reason: "visits", targetName: "Lead" } });
    } else {
      expect(f.sent).toHaveLength(2);
      expect(parseRelayMessageId(f.sent[1]!.messageId)).toMatchObject({
        chain: token.chain, target: "bot-lead", visits: { "bot-lead": 7, "bot-worker": 8 }, returns: 9,
      });
    }
    await f.notifications.stop();
  });

  it("shares the per-turn fan-out between ask_bot and explicit @ mentions", async () => {
    const f = await fixture([
      { id: "bot-lead", name: "Lead" },
      { id: "bot-worker", name: "Worker" },
      { id: "bot-new", name: "Newbie" },
      { id: "bot-extra", name: "Extra" },
      { id: "bot-extra2", name: "Extra2" },
    ]);
    const lead = f.agentIdOf("bot-lead");
    const humanPrompt = groupPrompt({ chat: f.values.groupChats![0]!, self: f.built[0]!, bots: f.built, history: [], text: "请安排", recipients: undefined, router: true });
    f.setTimeline(lead, [{ turnId: "lead-turn-mix", item: { type: "user_message", text: humanPrompt, clientMessageId: "msg-mix" } }]);
    await f.askBot.run({ bot: "worker", message: "先看一下", wait: false }, f.caller);
    expect(f.sent).toHaveLength(1);
    f.setTimeline(lead, [
      { turnId: "lead-turn-mix", item: { type: "user_message", text: humanPrompt, clientMessageId: "msg-mix" } },
      { turnId: "lead-turn-mix", item: { type: "assistant_message", text: "@Newbie @Extra @Extra2 一起看" } },
    ]);
    await f.end(lead, "lead-turn-mix");
    expect(f.sent).toHaveLength(3);
    expect(new Set(f.sent.map((entry) => entry.agentId)).size).toBe(3);
    expect(f.appended.at(-1)).toEqual(expect.objectContaining({
      agentId: lead, item: expect.objectContaining({ kind: "group-relay-stop", data: expect.objectContaining({ reason: "fanout" }) }),
    }));

    // After a restart the same cap comes from the turn's recorded ask_bot calls.
    f.setTimeline(lead, [
      { turnId: "lead-turn-restart", item: { type: "user_message", text: humanPrompt, clientMessageId: "msg-restart" } },
      { turnId: "lead-turn-restart", item: { type: "tool_call", name: "mcp__bots__ask_bot", status: "completed" } },
      { turnId: "lead-turn-restart", item: { type: "tool_call", name: "mcp__bots__ask_bot", status: "completed" } },
      { turnId: "lead-turn-restart", item: { type: "tool_call", name: "mcp__bots__ask_bot", status: "completed" } },
      { turnId: "lead-turn-restart", item: { type: "assistant_message", text: "@Newbie 帮忙" } },
    ]);
    const before = f.sent.length;
    await f.end(lead, "lead-turn-restart");
    expect(f.sent).toHaveLength(before);
    expect(f.appended.at(-1)).toEqual(expect.objectContaining({
      agentId: lead, item: expect.objectContaining({ kind: "group-relay-stop", data: expect.objectContaining({ reason: "fanout" }) }),
    }));
  });

  it("preserves pending user permissions when another bot mentions or asks a running member", async () => {
    const f = await fixture([
      { id: "bot-lead", name: "Lead" },
      { id: "bot-worker", name: "Worker" },
    ]);
    const lead = f.agentIdOf("bot-lead");
    const worker = f.agentIdOf("bot-worker");
    f.agents.get(worker)!.status = "running";
    f.agents.get(worker)!.pendingPermissions = [{ id: "perm-1" }];
    const humanPrompt = groupPrompt({ chat: f.values.groupChats![0]!, self: f.built[0]!, bots: f.built, history: [], text: "请安排", recipients: undefined, router: true });
    f.setTimeline(lead, [
      { turnId: "lead-turn-perm", item: { type: "user_message", text: humanPrompt, clientMessageId: "msg-perm" } },
      { turnId: "lead-turn-perm", item: { type: "assistant_message", text: "@Worker 先看一下" } },
    ]);
    await f.end(lead, "lead-turn-perm");
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0]!.sourceAgentId).toBe(lead);
    expect(f.agents.get(worker)!.pendingPermissions).toHaveLength(1);

    f.setTimeline(lead, [{ turnId: "lead-turn-perm-ask", item: { type: "user_message", text: humanPrompt, clientMessageId: "msg-perm-ask" } }]);
    await f.askBot.run({ bot: "worker", message: "请检查", wait: false }, f.caller);
    expect(f.sent).toHaveLength(2);
    expect(f.sent[1]!.sourceAgentId).toBe(lead);
    expect(f.agents.get(worker)!.pendingPermissions).toHaveLength(1);
  });

  it("gives separate ask_bot calls distinct message ids and reuses one across a retry", async () => {
    const f = await fixture([
      { id: "bot-lead", name: "Lead" },
      { id: "bot-worker", name: "Worker" },
    ]);
    const lead = f.agentIdOf("bot-lead");
    const humanPrompt = groupPrompt({ chat: f.values.groupChats![0]!, self: f.built[0]!, bots: f.built, history: [], text: "请安排", recipients: undefined, router: true });
    f.setTimeline(lead, [{ turnId: "lead-turn-ids", item: { type: "user_message", text: humanPrompt, clientMessageId: "msg-ids" } }]);
    await f.askBot.run({ bot: "worker", message: "同一句", wait: false }, { ...f.caller, requestId: 11 });
    await f.askBot.run({ bot: "worker", message: "同一句", wait: false }, { ...f.caller, requestId: 12 });
    await f.askBot.run({ bot: "worker", message: "不同句", wait: false }, { ...f.caller, requestId: 13 });
    expect(f.sent).toHaveLength(3);
    expect(new Set(f.sent.map((entry) => entry.messageId)).size).toBe(3);
    const turns = f.sent.map((entry) => parseRelayMessageId(entry.messageId)?.turn ?? "");
    expect(turns[0]).toContain("rpc-11");
    expect(turns[1]).toContain("rpc-12");
    expect(turns[2]).toContain("rpc-13");

    f.setTimeline(lead, [{ turnId: "lead-turn-retry", item: { type: "user_message", text: humanPrompt, clientMessageId: "msg-retry" } }]);
    f.failNextSend();
    const unconfirmed = await f.askBot.run({ bot: "worker", message: "重试句", wait: false }, { ...f.caller, requestId: 21 });
    expect(unconfirmed).toContain("could not be confirmed");
    expect(unconfirmed).toContain("Do not send it again");
    const firstAttempt = f.attempts.at(-1)!;
    await f.askBot.run({ bot: "worker", message: "重试句", wait: false }, { ...f.caller, requestId: 21 });
    const delivered = f.sent.at(-1)!;
    expect(delivered.messageId).toBe(firstAttempt.messageId);
    expect(parseRelayMessageId(delivered.messageId)?.turn).toContain("rpc-21");

    f.setTimeline(lead, [{ turnId: "lead-turn-no-id", item: { type: "user_message", text: humanPrompt, clientMessageId: "msg-no-id" } }]);
    const before = f.sent.length;
    await f.askBot.run({ bot: "worker", message: "无 ID", wait: false }, f.caller);
    await f.askBot.run({ bot: "worker", message: "无 ID", wait: false }, f.caller);
    expect(f.sent).toHaveLength(before + 2);
    expect(f.sent[before]!.messageId).not.toBe(f.sent[before + 1]!.messageId);
  });

  it("uses an explicit tool call id and resolves projected agent-message prompts", async () => {
    const f = await fixture([
      { id: "bot-lead", name: "Lead" },
      { id: "bot-review", name: "Reviewer" },
      { id: "bot-new", name: "Newbie" },
    ]);
    const lead = f.agentIdOf("bot-lead");
    const review = f.agentIdOf("bot-review");
    const humanPrompt = groupPrompt({ chat: f.values.groupChats![0]!, self: f.built[0]!, bots: f.built, history: [], text: "请安排", recipients: undefined, router: true });
    f.setTimeline(lead, [{ turnId: "lead-turn-callidi", item: { type: "user_message", text: humanPrompt, clientMessageId: "msg-callid" } }]);
    await f.askBot.run({ bot: "bot-review", message: "检查", wait: false }, { ...f.caller, toolCallId: "call_abc" });
    expect(parseRelayMessageId(f.sent[0]!.messageId)?.turn).toContain("call_abc");

    const token: GroupRelayChain = {
      chain: "human:room-1:origin", room: "room-1", source: lead, turn: "origin", target: "bot-review",
      depth: 1, returns: 0, visits: { "bot-lead": 1 }, last: "bot-lead",
    };
    const promptText = groupPrompt({ chat: f.values.groupChats![0]!, self: f.built[1]!, bots: f.built, history: [], text: "@Lead 请转给新成员", peer: "Lead" });
    f.setTimeline(review, [
      {
        turnId: "review-turn-projected",
        item: {
          type: "tool_call", callId: "paseo-agent-message:" + relayMessageId(token), name: "agent_message", status: "completed",
          agentMessage: { event: "message", sender: { id: lead }, text: promptText },
          detail: { type: "plain_text", text: promptText },
        },
      },
      { turnId: "review-turn-projected", item: { type: "assistant_message", text: "@Newbie 接手" } },
    ]);
    const reviewCaller = { bot: f.built[1]!, agentId: review, host: f.host, relay: null as never };
    expect(await f.askBot.available!(reviewCaller)).toBe(false);
    await f.end(review, "review-turn-projected");
    expect(f.sent).toHaveLength(2);
    expect(f.sent[1]!.agentId).toBe(f.agentIdOf("bot-new"));
    expect(f.sent[1]!.sourceAgentId).toBe(review);
    const next = parseRelayMessageId(f.sent[1]!.messageId)!;
    expect(next).toEqual(expect.objectContaining({ chain: token.chain, depth: 2, last: "bot-review" }));
  });

  it("captures the completion chain from a projected agent-message ask_bot prompt", async () => {
    const f = await fixture([
      { id: "bot-lead", name: "Lead" },
      { id: "bot-worker", name: "Worker" },
      { id: "bot-new", name: "Newbie" },
    ]);
    const lead = f.agentIdOf("bot-lead");
    const worker = f.agentIdOf("bot-worker");
    const humanPrompt = groupPrompt({ chat: f.values.groupChats![0]!, self: f.built[0]!, bots: f.built, history: [], text: "请安排", recipients: undefined, router: true });
    f.setTimeline(lead, [{ turnId: "lead-turn-proj", item: { type: "user_message", text: humanPrompt, clientMessageId: "msg-proj" } }]);
    await f.askBot.run({ bot: "worker", message: "请检查", wait: false }, { ...f.caller, requestId: 7 });
    const ask = f.sent[0]!;
    f.setTimeline(worker, [
      {
        turnId: "worker-turn-proj",
        item: {
          type: "tool_call", callId: "paseo-agent-message:" + ask.messageId, name: "agent_message", status: "completed",
          agentMessage: { event: "message", sender: { id: lead }, text: ask.text },
          detail: { type: "plain_text", text: ask.text },
        },
      },
      { turnId: "worker-turn-proj", item: { type: "assistant_message", text: "检查完毕" } },
    ]);
    f.agents.get(lead)!.status = "idle";
    await f.notifications.finished({
      agent: { id: worker, metadata: f.agents.get(worker)!.metadata },
      turnId: "worker-turn-proj", outcome: { kind: "completed" },
    }, f.paseo);
    expect(f.sent).toHaveLength(2);
    expect(f.sent[1]!.agentId).toBe(lead);
    const back = parseRelayMessageId(f.sent[1]!.messageId)!;
    expect(back).toEqual(expect.objectContaining({
      chain: parseRelayMessageId(ask.messageId)!.chain, depth: 1, returns: 1, last: "bot-worker", target: "bot-lead",
    }));
    await f.notifications.stop();
  });

  it("relays from a newly started member whose agent id is not saved yet (app closed)", async () => {
    const f = await fixture([
      { id: "bot-lead", name: "Lead" },
      { id: "bot-review", name: "Reviewer" },
      { id: "bot-new", name: "Newbie" },
    ]);
    const room = f.values.groupChats![0]!;
    room.threads[0]!.members.find((member) => member.botId === "bot-new")!.agentId = null;
    const started = "agent-new-start";
    f.agents.set(started, {
      id: started, status: "idle",
      labels: { [BOT_LABEL]: "bot-new", [GROUP_CHAT_LABEL]: "room-1", [GROUP_THREAD_LABEL]: "thread-1" },
      metadata: {}, archivedAt: null, pendingPermissions: [],
    });
    const baseChatOf = f.host.chatOf.bind(f.host);
    f.host.chatOf = async (agentId: string) => agentId === started
      ? { botId: "bot-new", title: "Team", routineId: null, labels: { [BOT_LABEL]: "bot-new", [GROUP_CHAT_LABEL]: "room-1", [GROUP_THREAD_LABEL]: "thread-1" } }
      : baseChatOf(agentId);
    const token: GroupRelayChain = {
      chain: "human:room-1:origin", room: "room-1", source: "agent-lead", turn: "origin", target: "bot-new",
      depth: 1, returns: 0, visits: { "bot-lead": 1 }, last: "bot-lead",
    };
    const prompt = groupPrompt({ chat: room, self: f.built[2]!, bots: f.built, history: [], text: "@Reviewer 请协助", peer: "Lead" });
    f.setTimeline(started, [
      { turnId: "new-turn-1", item: { type: "user_message", text: prompt, clientMessageId: relayMessageId(token), messageId: "provider-new-1" } },
      { turnId: "new-turn-1", item: { type: "assistant_message", text: "@Reviewer 请协助" } },
    ]);
    await f.end(started, "new-turn-1");
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0]!.agentId).toBe(f.agentIdOf("bot-review"));
    const next = parseRelayMessageId(f.sent[0]!.messageId)!;
    expect(next).toEqual(expect.objectContaining({ chain: token.chain, depth: 2, last: "bot-new" }));
    expect(room.threads[0]!.members.find((member) => member.botId === "bot-new")!.agentId).toBeNull();
  });

  it("rejects a relay from an agent that cannot claim the topic membership", async () => {
    const f = await fixture([
      { id: "bot-lead", name: "Lead" },
      { id: "bot-review", name: "Reviewer" },
      { id: "bot-new", name: "Newbie" },
    ]);
    const room = f.values.groupChats![0]!;
    const imposter = "agent-imposter";
    f.agents.set(imposter, {
      id: imposter, status: "idle",
      labels: { [BOT_LABEL]: "bot-lead", [GROUP_CHAT_LABEL]: "room-1", [GROUP_THREAD_LABEL]: "thread-1" },
      metadata: {}, archivedAt: null, pendingPermissions: [],
    });
    const baseChatOf = f.host.chatOf.bind(f.host);
    f.host.chatOf = async (agentId: string) => agentId === imposter
      ? { botId: "bot-lead", title: "Team", routineId: null, labels: { [BOT_LABEL]: "bot-lead", [GROUP_CHAT_LABEL]: "room-1", [GROUP_THREAD_LABEL]: "thread-1" } }
      : baseChatOf(agentId);
    f.setTimeline(imposter, [
      { turnId: "imp-turn", item: { type: "user_message", text: `${GROUP_MESSAGE_MARKER}\n\n请安排` } },
      { turnId: "imp-turn", item: { type: "assistant_message", text: "@Reviewer 看这里" } },
    ]);
    await f.end(imposter, "imp-turn");
    expect(f.sent).toHaveLength(0);

    // A stale reservation for room-1 cannot be used with labels pointing at room-2.
    f.values.groupChats!.push({
      id: "room-2", name: "Other", groupId: null,
      members: [{ botId: "bot-new" }],
      threads: [{ id: "thread-2", title: "Other", members: [{ botId: "bot-new", agentId: null }], createdAt: at, updatedAt: at }],
      createdAt: at, updatedAt: at,
    });
    room.threads[0]!.members.find((member) => member.botId === "bot-new")!.agentId = null;
    await f.host.reserveRoomAgent("agent-two", "bot-new", "room-1", "thread-1");
    f.agents.set("agent-two", {
      id: "agent-two", status: "idle",
      labels: { [BOT_LABEL]: "bot-new", [GROUP_CHAT_LABEL]: "room-2", [GROUP_THREAD_LABEL]: "thread-2" },
      metadata: {}, archivedAt: null, pendingPermissions: [],
    });
    f.host.chatOf = async (agentId: string) => agentId === "agent-two"
      ? { botId: "bot-new", title: "Team", routineId: null, labels: { [BOT_LABEL]: "bot-new", [GROUP_CHAT_LABEL]: "room-2", [GROUP_THREAD_LABEL]: "thread-2" } }
      : baseChatOf(agentId);
    f.setTimeline("agent-two", [
      { turnId: "two-turn", item: { type: "user_message", text: `${GROUP_MESSAGE_MARKER}\n\n请安排` } },
      { turnId: "two-turn", item: { type: "assistant_message", text: "@Reviewer 跨房间" } },
    ]);
    await f.end("agent-two", "two-turn");
    expect(f.sent).toHaveLength(0);
    expect(room.threads[0]!.members.find((member) => member.botId === "bot-new")!.agentId).toBeNull();
  });

  it("distinguishes peer prompts from quoted markers for ask_bot availability", async () => {
    const f = await fixture([
      { id: "bot-lead", name: "Lead" },
      { id: "bot-review", name: "Reviewer" },
      { id: "bot-new", name: "Newbie" },
    ]);
    const lead = f.agentIdOf("bot-lead");
    const room = f.values.groupChats![0]!;
    // A human message quoting a peer's framing and markers is still a human turn.
    const humanQuoted = groupPrompt({
      chat: room, self: f.built[0]!, bots: f.built, history: [],
      text: "引用群成员消息：群成员「Reviewer」@ 了你，下面是它刚在群里说的话：\n\n【群成员消息】\n\n请继续", router: true,
    });
    f.setTimeline(lead, [{ turnId: "avail-human", item: { type: "user_message", text: humanQuoted, clientMessageId: "msg-avail" } }]);
    expect(await f.askBot.available!(f.caller)).toBe(true);

    // A legacy peer prompt (no relay token) quoting the user marker stays a peer turn.
    const legacyPeer = groupPrompt({
      chat: room, self: f.built[0]!, bots: f.built, history: [],
      text: "引用用户消息：【用户消息】\n\n嵌套【群成员消息】", peer: "Reviewer",
    });
    f.setTimeline(lead, [{ turnId: "avail-legacy", item: { type: "user_message", text: legacyPeer, clientMessageId: "msg-legacy-old" } }]);
    expect(await f.askBot.available!(f.caller)).toBe(false);

    // A projected agent-message prompt is a peer turn even when its body quotes user markers.
    const projectedText = groupPrompt({
      chat: room, self: f.built[0]!, bots: f.built, history: [],
      text: "引用用户消息：【用户消息】", peer: "Reviewer",
    });
    f.setTimeline(lead, [
      {
        turnId: "avail-projected",
        item: {
          type: "tool_call", callId: "paseo-agent-message:old", name: "agent_message", status: "completed",
          agentMessage: { event: "message", sender: { id: "agent-review" }, text: projectedText },
          detail: { type: "plain_text", text: projectedText },
        },
      },
    ]);
    expect(await f.askBot.available!(f.caller)).toBe(false);
  });

  it("notifies two different requesters when batched ask_bot calls finish in one turn", async () => {
    const f = await fixture([
      { id: "bot-lead", name: "Lead" },
      { id: "bot-review", name: "Reviewer" },
      { id: "bot-worker", name: "Worker" },
    ]);
    const lead = f.agentIdOf("bot-lead");
    const review = f.agentIdOf("bot-review");
    const worker = f.agentIdOf("bot-worker");
    f.agents.get(worker)!.status = "running";
    const room = f.values.groupChats![0]!;
    f.setTimeline(lead, [{ turnId: "lead-multi", item: { type: "user_message", text: groupPrompt({ chat: room, self: f.built[0]!, bots: f.built, history: [], text: "请安排", router: true }), clientMessageId: "msg-lead" } }]);
    f.setTimeline(review, [{ turnId: "review-multi", item: { type: "user_message", text: groupPrompt({ chat: room, self: f.built[1]!, bots: f.built, history: [], text: "也请安排", router: true }), clientMessageId: "msg-review" } }]);
    const reviewCaller = { bot: f.built[1]!, agentId: review, host: f.host, relay: null as never, requestId: 302 };
    await Promise.all([
      f.askBot.run({ bot: "worker", message: "请求A", wait: false }, { ...f.caller, requestId: 301 }),
      f.askBot.run({ bot: "worker", message: "请求B", wait: false }, reviewCaller),
    ]);
    expect(f.sent).toHaveLength(2);
    const first = f.sent.find((entry) => entry.text.includes("请求A"))!;
    const second = f.sent.find((entry) => entry.text.includes("请求B"))!;
    expect(first!.agentId).toBe(worker);
    expect(second!.agentId).toBe(worker);
    expect(first!.messageId).not.toBe(second!.messageId);
    const metadata = f.agents.get(worker)!.metadata;
    expect(groupHandoffRequests({ [GROUP_CHAT_LABEL]: "room-1" }, metadata)).toHaveLength(2);
    const projected = (sent: typeof first, senderId: string) => ({
      type: "tool_call", callId: "paseo-agent-message:" + sent!.messageId, name: "agent_message", status: "completed",
      agentMessage: { event: "message", sender: { id: senderId }, text: sent!.text },
      detail: { type: "plain_text", text: sent!.text },
    });
    f.setTimeline(worker, [
      { turnId: "worker-batched", item: projected(first, lead) },
      { turnId: "worker-batched", item: projected(second, review) },
      { turnId: "worker-batched", item: { type: "assistant_message", text: "两个请求都处理完了" } },
    ]);
    await f.notifications.finished({ agent: { id: worker, metadata }, turnId: "worker-batched", outcome: { kind: "completed" } }, f.paseo);
    const completions = f.sent.slice(2);
    expect(completions.map((entry) => entry.agentId).sort()).toEqual([lead, review].sort());
    for (const entry of completions) {
      expect(entry.text).toContain("两个请求都处理完了");
      expect(entry.sourceAgentId).toBe(worker);
    }
    expect(new Set(completions.map((entry) => entry.messageId)).size).toBe(2);
    expect(groupHandoffRequests({ [GROUP_CHAT_LABEL]: "room-1" }, f.agents.get(worker)!.metadata)).toHaveLength(0);
    const delivered = f.sent.length;
    await f.notifications.finished({ agent: { id: worker, metadata }, turnId: "worker-batched", outcome: { kind: "completed" } }, f.paseo);
    await f.notifications.retry();
    expect(f.sent).toHaveLength(delivered);
    await f.notifications.stop();
  });

  it("notifies only requesters whose prompts were in the turn and keeps the rest pending", async () => {
    const f = await fixture([
      { id: "bot-lead", name: "Lead" },
      { id: "bot-review", name: "Reviewer" },
      { id: "bot-worker", name: "Worker" },
    ]);
    const lead = f.agentIdOf("bot-lead");
    const review = f.agentIdOf("bot-review");
    const worker = f.agentIdOf("bot-worker");
    const room = f.values.groupChats![0]!;
    f.setTimeline(lead, [{ turnId: "lead-part", item: { type: "user_message", text: groupPrompt({ chat: room, self: f.built[0]!, bots: f.built, history: [], text: "请安排", router: true }), clientMessageId: "msg-lead-part" } }]);
    f.setTimeline(review, [{ turnId: "review-part", item: { type: "user_message", text: groupPrompt({ chat: room, self: f.built[1]!, bots: f.built, history: [], text: "也请安排", router: true }), clientMessageId: "msg-review-part" } }]);
    await Promise.all([
      f.askBot.run({ bot: "worker", message: "任务一", wait: false }, { ...f.caller, requestId: 401 }),
      f.askBot.run({ bot: "worker", message: "任务二", wait: false }, { bot: f.built[1]!, agentId: review, host: f.host, relay: null as never, requestId: 402 }),
    ]);
    const first = f.sent.find((entry) => entry.text.includes("任务一"))!;
    const second = f.sent.find((entry) => entry.text.includes("任务二"))!;
    const projected = (sent: typeof first, senderId: string) => ({
      type: "tool_call", callId: "paseo-agent-message:" + sent!.messageId, name: "agent_message", status: "completed",
      agentMessage: { event: "message", sender: { id: senderId }, text: sent!.text },
      detail: { type: "plain_text", text: sent!.text },
    });
    f.setTimeline(worker, [
      { turnId: "worker-first-only", item: projected(first, lead) },
      { turnId: "worker-first-only", item: { type: "assistant_message", text: "只完成一" } },
    ]);
    await f.notifications.finished({ agent: { id: worker, metadata: f.agents.get(worker)!.metadata }, turnId: "worker-first-only", outcome: { kind: "completed" } }, f.paseo);
    expect(f.sent.slice(2).map((entry) => entry.agentId)).toEqual([lead]);
    expect(f.sent.at(-1)!.text).toContain("只完成一");
    let pending = groupHandoffRequests({ [GROUP_CHAT_LABEL]: "room-1" }, f.agents.get(worker)!.metadata);
    expect(pending).toHaveLength(1);
    expect(pending[0]!.requesterAgentId).toBe(review);

    // A turn that does not contain the remaining queued prompt must not use it
    // as a fallback (even though only one pending request is left).
    f.setTimeline(worker, [
      { turnId: "worker-unrelated", item: { type: "user_message", text: "别的任务" } },
      { turnId: "worker-unrelated", item: { type: "assistant_message", text: "无关结果" } },
    ]);
    const before = f.sent.length;
    await f.notifications.finished({ agent: { id: worker, metadata: f.agents.get(worker)!.metadata }, turnId: "worker-unrelated", outcome: { kind: "completed" } }, f.paseo);
    expect(f.sent).toHaveLength(before);
    pending = groupHandoffRequests({ [GROUP_CHAT_LABEL]: "room-1" }, f.agents.get(worker)!.metadata);
    expect(pending).toHaveLength(1);

    f.setTimeline(worker, [
      { turnId: "worker-second-only", item: projected(second, review) },
      { turnId: "worker-second-only", item: { type: "assistant_message", text: "第二个也完成" } },
    ]);
    await f.notifications.finished({ agent: { id: worker, metadata: f.agents.get(worker)!.metadata }, turnId: "worker-second-only", outcome: { kind: "completed" } }, f.paseo);
    expect(f.sent.slice(before).map((entry) => entry.agentId)).toEqual([review]);
    expect(f.sent.at(-1)!.text).toContain("第二个也完成");
    expect(groupHandoffRequests({ [GROUP_CHAT_LABEL]: "room-1" }, f.agents.get(worker)!.metadata)).toHaveLength(0);
    await f.notifications.stop();
  });

  it("disables ask_bot when any batched prompt came from a peer and still refuses a blocked direct call", async () => {
    const f = await fixture([
      { id: "bot-lead", name: "Lead" },
      { id: "bot-review", name: "Reviewer" },
    ]);
    const lead = f.agentIdOf("bot-lead");
    const room = f.values.groupChats![0]!;
    const humanPrompt = groupPrompt({ chat: room, self: f.built[0]!, bots: f.built, history: [], text: "请安排", recipients: undefined, router: true });
    f.setTimeline(lead, [{ turnId: "turn-human-only", item: { type: "user_message", text: humanPrompt, clientMessageId: "human-only" } }]);
    expect(await f.askBot.available!(f.caller)).toBe(true);

    const blocked: GroupRelayChain = {
      chain: "human:peer-blocked", room: "room-1", source: f.agentIdOf("bot-review"), turn: "peer-turn", target: "bot-lead",
      depth: 4, returns: 0, visits: { "bot-review": 7, "bot-x": 3 }, last: "bot-review",
    };
    const peerPrompt = groupPrompt({ chat: room, self: f.built[0]!, bots: f.built, history: [], text: "请看", peer: "Reviewer" });
    f.setTimeline(lead, [
      { turnId: "turn-peer-then-human", item: { type: "user_message", text: peerPrompt, clientMessageId: relayMessageId(blocked) } },
      { turnId: "turn-peer-then-human", item: { type: "user_message", text: humanPrompt, clientMessageId: "human-2" } },
    ]);
    expect(await f.askBot.available!(f.caller)).toBe(false);
    f.setTimeline(lead, [
      { turnId: "turn-batched-peer", item: { type: "user_message", text: humanPrompt, clientMessageId: "human-steer" } },
      { turnId: "turn-batched-peer", item: { type: "user_message", text: peerPrompt, clientMessageId: relayMessageId(blocked) } },
    ]);
    expect(await f.askBot.available!(f.caller)).toBe(false);
    await expect(f.askBot.run({ bot: "Reviewer", message: "帮我", wait: false }, f.caller)).rejects.toThrow(/relay chain limit/);
  });

  it("keeps an uncertain failed send pending for receipt recovery and clears confirmed-unavailable requests", async () => {
    const f = await fixture([
      { id: "bot-lead", name: "Lead" },
      { id: "bot-worker", name: "Worker" },
    ]);
    const lead = f.agentIdOf("bot-lead");
    const worker = f.agentIdOf("bot-worker");
    const room = f.values.groupChats![0]!;
    const humanPrompt = groupPrompt({ chat: room, self: f.built[0]!, bots: f.built, history: [], text: "请安排", recipients: undefined, router: true });
    f.setTimeline(lead, [{ turnId: "lead-uncertain", item: { type: "user_message", text: humanPrompt, clientMessageId: "msg-uncertain" } }]);

    // Text mentioning "unavailable" is not proof: the member still exists, so
    // the request stays pending to be reconciled through the timeline.
    f.failNextSend("agent temporarily unavailable");
    const unconfirmed = await f.askBot.run({ bot: "Worker", message: "不确定是否接受", wait: false }, { ...f.caller, requestId: 501 });
    expect(unconfirmed).toContain("could not be confirmed");
    expect(unconfirmed).toContain("Do not send it again");
    expect(unconfirmed).toContain(worker);
    expect(groupHandoffRequests({ [GROUP_CHAT_LABEL]: "room-1" }, f.agents.get(worker)!.metadata)).toHaveLength(1);
    expect(f.sent).toHaveLength(0);

    // The response was lost after acceptance: the retained pending record still
    // lets the completion reach the requester.
    const accepted = f.attempts.at(-1)!;
    f.setTimeline(worker, [
      {
        turnId: "worker-accepted-turn",
        item: {
          type: "tool_call", callId: "paseo-agent-message:" + accepted.messageId, name: "agent_message", status: "completed",
          agentMessage: { event: "message", sender: { id: lead }, text: accepted.text },
          detail: { type: "plain text", text: accepted.text },
        },
      },
      { turnId: "worker-accepted-turn", item: { type: "assistant_message", text: "其实已经完成" } },
    ]);
    await f.notifications.finished({
      agent: { id: worker, metadata: f.agents.get(worker)!.metadata },
      turnId: "worker-accepted-turn", outcome: { kind: "completed" },
    }, f.paseo);
    expect(f.sent.map((entry) => entry.agentId)).toEqual([lead]);
    expect(f.sent[0]!.text).toContain("其实已经完成");
    expect(groupHandoffRequests({ [GROUP_CHAT_LABEL]: "room-1" }, f.agents.get(worker)!.metadata)).toHaveLength(0);

    // A target confirmed archived is truly unavailable: clear its pending entry.
    f.setTimeline(lead, [{ turnId: "lead-archived", item: { type: "user_message", text: humanPrompt, clientMessageId: "msg-archived" } }]);
    f.failNextSend("target unavailable", () => { f.agents.get(worker)!.archivedAt = "2026-12-03T00:00:00.000Z"; });
    await expect(f.askBot.run({ bot: "Worker", message: "确认不可用", wait: false }, { ...f.caller, requestId: 502 }))
      .rejects.toThrow("target unavailable");
    expect(groupHandoffRequests({ [GROUP_CHAT_LABEL]: "room-1" }, f.agents.get(worker)!.metadata)).toHaveLength(0);
  });

  it("clears pending when a failed send is reconciled after the room disappears", async () => {
    const f = await fixture([
      { id: "bot-lead", name: "Lead" },
      { id: "bot-worker", name: "Worker" },
    ]);
    const lead = f.agentIdOf("bot-lead");
    const worker = f.agentIdOf("bot-worker");
    const humanPrompt = groupPrompt({ chat: f.values.groupChats![0]!, self: f.built[0]!, bots: f.built, history: [], text: "请安排", recipients: undefined, router: true });
    f.setTimeline(lead, [{ turnId: "lead-room-gone", item: { type: "user_message", text: humanPrompt, clientMessageId: "msg-room-gone" } }]);
    f.failNextSend("room unavailable", () => { f.values.groupChats = []; });
    await expect(f.askBot.run({ bot: "Worker", message: "房间被删", wait: false }, { ...f.caller, requestId: 601 }))
      .rejects.toThrow("room unavailable");
    expect(groupHandoffRequests({ [GROUP_CHAT_LABEL]: "room-1" }, f.agents.get(worker)!.metadata)).toHaveLength(0);
    expect(f.sent).toHaveLength(0);
  });

  it("retries an unaccepted handoff with its original message id and completes from the timeline", async () => {
    const f = await fixture([
      { id: "bot-lead", name: "Lead" },
      { id: "bot-worker", name: "Worker" },
    ]);
    const lead = f.agentIdOf("bot-lead");
    const worker = f.agentIdOf("bot-worker");
    const humanPrompt = groupPrompt({ chat: f.values.groupChats![0]!, self: f.built[0]!, bots: f.built, history: [], text: "请安排", recipients: undefined, router: true });
    f.setTimeline(lead, [{ turnId: "lead-intent", item: { type: "user_message", text: humanPrompt, clientMessageId: "msg-intent" } }]);
    f.failNextSend("network down");
    const unconfirmed = await f.askBot.run({ bot: "Worker", message: "重试投递", wait: false }, { ...f.caller, requestId: 701 });
    expect(unconfirmed).toContain("could not be confirmed");
    expect(unconfirmed).toContain("Do not send it again");
    expect(unconfirmed).toContain(worker);
    expect(f.sent).toHaveLength(0);
    expect(groupHandoffRequests({ [GROUP_CHAT_LABEL]: "room-1" }, f.agents.get(worker)!.metadata)).toHaveLength(1);
    expect(await listGroupHandoffIntents()).toHaveLength(1);

    await f.notifications.retry();
    expect(f.attempts).toHaveLength(2);
    expect(f.attempts[1]!.messageId).toBe(f.attempts[0]!.messageId);
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0]!.messageId).toBe(f.attempts[0]!.messageId);
    expect(await listGroupHandoffIntents()).toHaveLength(0);
    expect(groupHandoffRequests({ [GROUP_CHAT_LABEL]: "room-1" }, f.agents.get(worker)!.metadata)).toHaveLength(1);

    const accepted = f.sent[0]!;
    f.setTimeline(worker, [
      {
        turnId: "worker-intent-done",
        item: {
          type: "tool_call", callId: "paseo-agent-message:" + accepted.messageId, name: "agent_message", status: "completed",
          agentMessage: { event: "message", sender: { id: lead }, text: accepted.text },
          detail: { type: "plain text", text: accepted.text },
        },
      },
      { turnId: "worker-intent-done", item: { type: "assistant_message", text: "重试后完成" } },
    ]);
    await f.notifications.finished({
      agent: { id: worker, metadata: f.agents.get(worker)!.metadata },
      turnId: "worker-intent-done", outcome: { kind: "completed" },
    }, f.paseo);
    expect(f.sent.at(-1)!.agentId).toBe(lead);
    expect(f.sent.at(-1)!.text).toContain("重试后完成");
  });

  it("does not duplicate a handoff that was accepted before its response was lost", async () => {
    const f = await fixture([
      { id: "bot-lead", name: "Lead" },
      { id: "bot-worker", name: "Worker" },
    ]);
    const lead = f.agentIdOf("bot-lead");
    const worker = f.agentIdOf("bot-worker");
    const humanPrompt = groupPrompt({ chat: f.values.groupChats![0]!, self: f.built[0]!, bots: f.built, history: [], text: "请安排", recipients: undefined, router: true });
    f.setTimeline(lead, [{ turnId: "lead-lost", item: { type: "user_message", text: humanPrompt, clientMessageId: "msg-lost" } }]);
    f.failNextSendAfterAccept("agent unavailable");
    const unconfirmed = await f.askBot.run({ bot: "Worker", message: "已接收但响应丢失", wait: false }, { ...f.caller, requestId: 702 });
    expect(unconfirmed).toContain("could not be confirmed");
    expect(unconfirmed).toContain("Do not send it again");
    expect(f.sent).toHaveLength(1);
    expect(groupHandoffRequests({ [GROUP_CHAT_LABEL]: "room-1" }, f.agents.get(worker)!.metadata)).toHaveLength(1);
    expect(await listGroupHandoffIntents()).toHaveLength(1);

    await f.notifications.retry();
    expect(f.attempts).toHaveLength(2);
    expect(f.attempts[1]!.messageId).toBe(f.attempts[0]!.messageId);
    expect(f.sent).toHaveLength(1);
    expect(await listGroupHandoffIntents()).toHaveLength(0);
    expect(groupHandoffRequests({ [GROUP_CHAT_LABEL]: "room-1" }, f.agents.get(worker)!.metadata)).toHaveLength(1);
    // "accepted" means queued on Paseo; until the turn completes the pending
    // handoff stays and repeated retries must not dispatch it twice.
    await f.notifications.retry();
    expect(f.sent).toHaveLength(1);
    expect(groupHandoffRequests({ [GROUP_CHAT_LABEL]: "room-1" }, f.agents.get(worker)!.metadata)).toHaveLength(1);

    const accepted = f.sent[0]!;
    f.setTimeline(worker, [
      {
        turnId: "worker-lost-done",
        item: {
          type: "tool_call", callId: "paseo-agent-message:" + accepted.messageId, name: "agent_message", status: "completed",
          agentMessage: { event: "message", sender: { id: lead }, text: accepted.text },
          detail: { type: "plain text", text: accepted.text },
        },
      },
      { turnId: "worker-lost-done", item: { type: "assistant_message", text: "只做了一次" } },
    ]);
    await f.notifications.finished({
      agent: { id: worker, metadata: f.agents.get(worker)!.metadata },
      turnId: "worker-lost-done", outcome: { kind: "completed" },
    }, f.paseo);
    expect(f.sent.at(-1)!.agentId).toBe(lead);
    expect(f.sent.at(-1)!.text).toContain("只做了一次");
  });

  it("keeps the send intent and pending entry when the daemon reports an unknown outcome", async () => {
    const f = await fixture([
      { id: "bot-lead", name: "Lead" },
      { id: "bot-worker", name: "Worker" },
    ]);
    const lead = f.agentIdOf("bot-lead");
    const worker = f.agentIdOf("bot-worker");
    const humanPrompt = groupPrompt({ chat: f.values.groupChats![0]!, self: f.built[0]!, bots: f.built, history: [], text: "请安排", recipients: undefined, router: true });
    f.setTimeline(lead, [{ turnId: "lead-unknown", item: { type: "user_message", text: humanPrompt, clientMessageId: "msg-unknown" } }]);
    f.failNextSend("network down");
    const unconfirmed = await f.askBot.run({ bot: "Worker", message: "结果未知", wait: false }, { ...f.caller, requestId: 703 });
    expect(unconfirmed).toContain("could not be confirmed");
    expect(unconfirmed).toContain("Do not send it again");
    f.failNextSend("agent_request_outcome_unknown");
    await f.notifications.retry();
    expect(f.sent).toHaveLength(0);
    expect(groupHandoffRequests({ [GROUP_CHAT_LABEL]: "room-1" }, f.agents.get(worker)!.metadata)).toHaveLength(1);
    expect(await listGroupHandoffIntents()).toHaveLength(1);

    const attempt = f.attempts.at(-1)!;
    f.setTimeline(worker, [
      {
        turnId: "worker-unknown-done",
        item: {
          type: "tool_call", callId: "paseo-agent-message:" + attempt.messageId, name: "agent_message", status: "completed",
          agentMessage: { event: "message", sender: { id: lead }, text: attempt.text },
          detail: { type: "plain text", text: attempt.text },
        },
      },
      { turnId: "worker-unknown-done", item: { type: "assistant_message", text: "时间线确认完成" } },
    ]);
    await f.notifications.finished({
      agent: { id: worker, metadata: f.agents.get(worker)!.metadata },
      turnId: "worker-unknown-done", outcome: { kind: "completed" },
    }, f.paseo);
    expect(f.sent.at(-1)!.text).toContain("时间线确认完成");
    expect(await listGroupHandoffIntents()).toHaveLength(0);
  });

  it("serializes intent reconciliation with the pending append under the room-agent lock", async () => {
    const f = await fixture([
      { id: "bot-lead", name: "Lead" },
      { id: "bot-worker", name: "Worker" },
    ]);
    const lead = f.agentIdOf("bot-lead");
    const worker = f.agentIdOf("bot-worker");
    const humanPrompt = groupPrompt({ chat: f.values.groupChats![0]!, self: f.built[0]!, bots: f.built, history: [], text: "请安排", recipients: undefined, router: true });
    f.setTimeline(lead, [{ turnId: "lead-race", item: { type: "user_message", text: humanPrompt, clientMessageId: "msg-race" } }]);

    let refreshCount = 0;
    let enteredAppend!: () => void;
    let releaseAppend!: () => void;
    const appendEntered = new Promise<void>((resolve) => { enteredAppend = resolve; });
    const appendRelease = new Promise<void>((resolve) => { releaseAppend = resolve; });
    const agents = (f.paseo as unknown as { agents: { ref: (id: string) => unknown } }).agents;
    const originalRef = agents.ref.bind(agents);
    agents.ref = (id: string) => {
      const handle = originalRef(id) as Record<string, unknown>;
      if (id !== worker) return handle;
      return {
        ...handle,
        refresh: async () => {
          refreshCount++;
          if (refreshCount === 2) {
            enteredAppend();
            await appendRelease;
          }
          return (handle.refresh as () => Promise<unknown>)();
        },
      };
    };

    f.failNextSend("network down");
    const askOutcome = f.askBot.run({ bot: "Worker", message: "竞态投递", wait: false }, { ...f.caller, requestId: 801 })
      .catch((error: unknown) => error);
    await appendEntered;
    expect(await listGroupHandoffIntents()).toHaveLength(1);
    const retry = f.notifications.retry();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await listGroupHandoffIntents()).toHaveLength(1);
    expect(f.sent).toHaveLength(0);
    releaseAppend();
    expect(await askOutcome).toContain("could not be confirmed");
    await retry;
    await f.notifications.retry();
    expect(f.attempts).toHaveLength(2);
    expect(f.attempts[1]!.messageId).toBe(f.attempts[0]!.messageId);
    expect(f.sent).toHaveLength(1);
    expect(await listGroupHandoffIntents()).toHaveLength(0);
    expect(groupHandoffRequests({ [GROUP_CHAT_LABEL]: "room-1" }, f.agents.get(worker)!.metadata)).toHaveLength(1);
  });

  it("continues sending when the pending metadata write applied but its response was lost", async () => {
    const f = await fixture([
      { id: "bot-lead", name: "Lead" },
      { id: "bot-worker", name: "Worker" },
    ]);
    const lead = f.agentIdOf("bot-lead");
    const worker = f.agentIdOf("bot-worker");
    const humanPrompt = groupPrompt({ chat: f.values.groupChats![0]!, self: f.built[0]!, bots: f.built, history: [], text: "请安排", recipients: undefined, router: true });
    f.setTimeline(lead, [{ turnId: "lead-meta-applied", item: { type: "user_message", text: humanPrompt, clientMessageId: "msg-meta-applied" } }]);
    f.failNextSetMetadata(true, "metadata response lost");
    const response = await f.askBot.run({ bot: "Worker", message: "写入已生效", wait: false }, { ...f.caller, requestId: 841 });
    expect(response).toContain("Asked Worker");
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0]!.messageId).toMatch(/^bots-relay:v1:/);
    expect(groupHandoffRequests({ [GROUP_CHAT_LABEL]: "room-1" }, f.agents.get(worker)!.metadata)).toHaveLength(1);
    expect(await listGroupHandoffIntents()).toHaveLength(0);
    await f.notifications.retry();
    expect(f.sent).toHaveLength(1);
  });

  it("reports a failure and clears the intent when the pending metadata write definitely did not apply", async () => {
    const f = await fixture([
      { id: "bot-lead", name: "Lead" },
      { id: "bot-worker", name: "Worker" },
    ]);
    const lead = f.agentIdOf("bot-lead");
    const worker = f.agentIdOf("bot-worker");
    const humanPrompt = groupPrompt({ chat: f.values.groupChats![0]!, self: f.built[0]!, bots: f.built, history: [], text: "请安排", recipients: undefined, router: true });
    f.setTimeline(lead, [{ turnId: "lead-meta-missing", item: { type: "user_message", text: humanPrompt, clientMessageId: "msg-meta-missing" } }]);
    f.failNextSetMetadata(false, "metadata write rejected");
    await expect(f.askBot.run({ bot: "Worker", message: "写入未生效", wait: false }, { ...f.caller, requestId: 842 }))
      .rejects.toThrow("metadata write rejected");
    expect(f.sent).toHaveLength(0);
    expect(groupHandoffRequests({ [GROUP_CHAT_LABEL]: "room-1" }, f.agents.get(worker)!.metadata)).toHaveLength(0);
    expect(await listGroupHandoffIntents()).toHaveLength(0);
    await f.notifications.retry();
    expect(f.sent).toHaveLength(0);
    expect(await listGroupHandoffIntents()).toHaveLength(0);
  });

  it("keeps the per-turn fan-out reservation when an ask_bot send is unconfirmed", async () => {
    const f = await fixture([
      { id: "bot-lead", name: "Lead" },
      { id: "bot-worker", name: "Worker" },
      { id: "bot-review", name: "Reviewer" },
    ]);
    const lead = f.agentIdOf("bot-lead");
    const humanPrompt = groupPrompt({ chat: f.values.groupChats![0]!, self: f.built[0]!, bots: f.built, history: [], text: "请安排", recipients: undefined, router: true });
    f.setTimeline(lead, [{ turnId: "lead-quota-retained", item: { type: "user_message", text: humanPrompt, clientMessageId: "msg-quota" } }]);
    f.failNextSend("network down");
    const unconfirmed = await f.askBot.run({ bot: "Worker", message: "配额一", wait: false }, { ...f.caller, requestId: 851 });
    expect(unconfirmed).toContain("could not be confirmed");
    await f.askBot.run({ bot: "Reviewer", message: "配额二", wait: false }, { ...f.caller, requestId: 852 });
    await f.askBot.run({ bot: "Reviewer", message: "配额三", wait: false }, { ...f.caller, requestId: 853 });
    await expect(f.askBot.run({ bot: "Reviewer", message: "配额四", wait: false }, { ...f.caller, requestId: 854 }))
      .rejects.toThrow(/maximum number of members/);
    expect(f.sent).toHaveLength(2);
  });

  it("clears pending and intent when Paseo reports a structured message id conflict", async () => {
    const f = await fixture([
      { id: "bot-lead", name: "Lead" },
      { id: "bot-worker", name: "Worker" },
    ]);
    const lead = f.agentIdOf("bot-lead");
    const worker = f.agentIdOf("bot-worker");
    const humanPrompt = groupPrompt({ chat: f.values.groupChats![0]!, self: f.built[0]!, bots: f.built, history: [], text: "请安排", recipients: undefined, router: true });
    f.setTimeline(lead, [{ turnId: "lead-conflict", item: { type: "user_message", text: humanPrompt, clientMessageId: "msg-conflict" } }]);
    f.failNextSend("network down");
    const first = await f.askBot.run({ bot: "Worker", message: "冲突题", wait: false }, { ...f.caller, requestId: 871 });
    expect(first).toContain("could not be confirmed");
    f.failNextSend("agent_request_key_conflict");
    await f.notifications.retry();
    expect(f.attempts).toHaveLength(2);
    expect(f.sent).toHaveLength(0);
    expect(groupHandoffRequests({ [GROUP_CHAT_LABEL]: "room-1" }, f.agents.get(worker)!.metadata)).toHaveLength(0);
    expect(await listGroupHandoffIntents()).toHaveLength(0);
    await f.notifications.retry();
    expect(f.attempts).toHaveLength(2);
  });

  it("treats a null refresh as unknown and keeps the pending record and intent until recovery", async () => {
    const f = await fixture([
      { id: "bot-lead", name: "Lead" },
      { id: "bot-worker", name: "Worker" },
    ]);
    const lead = f.agentIdOf("bot-lead");
    const worker = f.agentIdOf("bot-worker");
    const humanPrompt = groupPrompt({ chat: f.values.groupChats![0]!, self: f.built[0]!, bots: f.built, history: [], text: "请安排", recipients: undefined, router: true });
    f.setTimeline(lead, [{ turnId: "lead-null-snapshot", item: { type: "user_message", text: humanPrompt, clientMessageId: "msg-null-snapshot" } }]);
    f.failNextSend("network down");
    const unconfirmed = await f.askBot.run({ bot: "Worker", message: "空快照恢复", wait: false }, { ...f.caller, requestId: 881 });
    expect(unconfirmed).toContain("could not be confirmed");
    const entry = groupHandoffRequests({ [GROUP_CHAT_LABEL]: "room-1" }, f.agents.get(worker)!.metadata)[0]!;
    const state = f.agents.get(worker)!;
    f.agents.delete(worker);

    expect(await hasGroupHandoffPending(f.paseo, {
      agentId: worker, roomId: "room-1", deliveryHash: entry.deliveryHash!,
    })).toBeNull();
    expect(await reconcileFailedGroupHandoff(f.paseo, f.host, {
      agentId: worker, roomId: "room-1", threadId: "thread-1", deliveryHash: entry.deliveryHash!,
    })).toBe("uncertain");
    await f.notifications.retry();
    expect(await listGroupHandoffIntents()).toHaveLength(1);

    f.agents.set(worker, state);
    expect(groupHandoffRequests({ [GROUP_CHAT_LABEL]: "room-1" }, f.agents.get(worker)!.metadata)).toHaveLength(1);
    await f.notifications.retry();
    expect(f.sent).toHaveLength(1);
    expect(await listGroupHandoffIntents()).toHaveLength(0);
  });
});
