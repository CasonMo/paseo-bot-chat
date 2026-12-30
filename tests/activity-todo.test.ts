import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { turnEnded } from "../server/activity";
import { BotsHost } from "../server/host";
import { saveJevKey, setJevMode } from "../server/jev";
import { MemoryJournal } from "../server/journal";
import { BOT_LABEL, GROUP_CHAT_LABEL, GROUP_THREAD_LABEL, type BotSettingsValues, type GroupChat } from "../shared/bot";
import { groupPrompt, parseRelayMessageId, relayChainStep, relayMessageId } from "../shared/group-chat";
import { GROUP_HANDOFF_METADATA, groupHandoffMetadataJson } from "../shared/handoff";
import { interactionReplyText, type Interaction } from "../shared/interaction";
import { makeBot, NOW } from "./helpers";

const KEY = "ts_test_key_123456";
const originalFetch = globalThis.fetch;
let home: string;
const previousHome = process.env.PASEO_HOME;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "paseo-bot-chat-activity-todo-"));
  process.env.PASEO_HOME = home;
});

afterEach(async () => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
  if (previousHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previousHome;
  await rm(home, { recursive: true, force: true });
});

const dev = makeBot({ id: "bot-dev", name: "Dev", title: "Developer", description: "Builds features" });
const tester = makeBot({ id: "bot-tester", name: "Tester", title: "Tester", description: "Runs tests" });
const reviewer = makeBot({ id: "bot-reviewer", name: "Reviewer", title: "Reviewer", description: "Reviews changes" });
const finisher = makeBot({ id: "bot-finisher", name: "Finisher", title: "Finisher", description: "Closes out tasks" });
const bots = [dev, tester, reviewer, finisher];
const agents = {
  [dev.id]: "agent-dev",
  [tester.id]: "agent-tester",
  [reviewer.id]: "agent-reviewer",
  [finisher.id]: "agent-finisher",
} as const;

function makeRoom(): GroupChat {
  return {
    id: "room-1",
    name: "Team",
    groupId: null,
    members: bots.map((bot) => ({ botId: bot.id })),
    threads: [{
      id: "thread-1",
      title: "Main",
      members: bots.map((bot) => ({ botId: bot.id, agentId: agents[bot.id as keyof typeof agents] })),
      createdAt: NOW,
      updatedAt: NOW,
    }],
    createdAt: NOW,
    updatedAt: NOW,
  };
}

interface Sent { agentId: string; prompt: string; messageId: string; options: unknown }
interface Harness {
  host: BotsHost;
  values: BotSettingsValues;
  sends: Sent[];
  notices: Array<{ agentId: string; item: Record<string, unknown> }>;
  journal: MemoryJournal;
  turns: Record<string, unknown[]>;
}

function makeHarness(): Harness {
  const values: BotSettingsValues = { bots, history: [], groupChats: [makeRoom()] };
  const host = new BotsHost({ read: async () => ({ status: "ready" as const, values, revision: "1" }) } as never);
  const turns: Record<string, unknown[]> = {};
  const sends: Sent[] = [];
  const notices: Array<{ agentId: string; item: Record<string, unknown> }> = [];
  host.chatOf = async (agentId: string) => {
    const botId = Object.entries(agents).find(([, id]) => id === agentId)?.[0];
    return botId ? { botId, title: "Team", routineId: null, labels: {} } : null;
  };
  host.attach({
    hosts: { list: async () => ({ self: { serverId: "local-host", label: "Local" }, hosts: [] }) },
    agents: {
      ref: (agentId: string) => ({
        send: async (prompt: string, options: { messageId: string }) => {
          sends.push({ agentId, prompt, messageId: options.messageId, options });
        },
        timeline: {
          refetch: async () => ({ error: null, entries: turns[agentId] ?? [], hasOlder: false }),
          append: async (item: Record<string, unknown>) => { notices.push({ agentId, item }); },
        },
      }),
    },
  } as never);
  return { host, values, sends, notices, journal: new MemoryJournal(), turns };
}

function setUserTurn(harness: Harness, agentId: string, turnId: string, text: string, reply: string) {
  harness.turns[agentId] = [
    { turnId, seqStart: 1, item: { type: "user_message", text, clientMessageId: `user-${turnId}` } },
    { turnId, seqStart: 2, item: { type: "assistant_message", text: reply } },
  ];
}

function setPeerTurn(harness: Harness, agentId: string, turnId: string, sent: Sent, reply: string) {
  harness.turns[agentId] = [
    {
      turnId, seqStart: 1,
      item: {
        type: "tool_call", name: "agent_message", status: "completed",
        callId: `paseo-agent-message:${sent.messageId}`, agentMessage: { text: sent.prompt },
      },
    },
    { turnId, seqStart: 2, item: { type: "assistant_message", text: reply } },
  ];
}

async function endTurn(harness: Harness, agentId: string, turnId: string, options: {
  outcome?: { kind: "completed" } | { kind: "canceled"; reason: string } | { kind: "failed"; error: { message: string } };
  metadata?: Record<string, unknown>;
} = {}) {
  await turnEnded(harness.host, harness.journal, { finished: async () => {} }, {
    agent: { id: agentId, title: null, ...(options.metadata ? { metadata: options.metadata } : {}) },
    turnId,
    outcome: options.outcome ?? { kind: "completed" },
  }, null);
}

function todoAnswer(todo: "done" | "waiting_user" | "needs_action", todoConfidence: number, assignee = "cannot_route", assigneeConfidence = 0.9) {
  return new Response(JSON.stringify({
    answers: {
      todo: { type: "choice", choice: todo, confidence: todoConfidence },
      assignee: { type: "choice", choice: assignee, confidence: assigneeConfidence },
    },
  }), { status: 200, headers: { "content-type": "application/json" } });
}

const settle = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms));

describe("turn.after Jev pending-todo dispatch", () => {
  it.each([undefined, 0])("honors the configured depth of %s for automatic assignments", async (limit) => {
    await saveJevKey(KEY);
    await setJevMode("jev");
    const harness = makeHarness();
    harness.values.relayMaxDepth = limit;
    globalThis.fetch = vi.fn(async () => todoAnswer("needs_action", 0.9, "option_1", 0.9)) as never;
    const chain = {
      chain: "human:deep-todo", room: "room-1", source: agents[finisher.id], turn: "prior-turn",
      target: dev.id, depth: 6, returns: 0, visits: { [finisher.id]: 1 }, last: finisher.id,
    };
    const prompt = groupPrompt({ chat: harness.values.groupChats![0]!, self: dev, bots, history: [], text: "实现后还要测试", peer: finisher.name });
    setPeerTurn(harness, agents[dev.id], "turn-deep-todo", {
      agentId: agents[dev.id], prompt, messageId: relayMessageId(chain), options: {},
    }, "实现完成，等待测试");
    await endTurn(harness, agents[dev.id], "turn-deep-todo");
    if (limit === 0) {
      await vi.waitFor(() => expect(harness.sends).toHaveLength(1));
      expect(parseRelayMessageId(harness.sends[0]!.messageId)).toMatchObject({ chain: chain.chain, depth: 7 });
      expect(harness.notices).toHaveLength(0);
    } else {
      await vi.waitFor(() => expect(harness.notices).toHaveLength(1));
      expect(harness.sends).toHaveLength(0);
    }
  });

  it("relays develop → test → review → finisher and stops when done, without leaking ids or keys", async () => {
    await saveJevKey(KEY);
    await setJevMode("jev");
    const harness = makeHarness();
    const secret = "sk-" + "a".repeat(24);
    const bodies: string[] = [];
    const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => {
      bodies.push(String(init?.body));
      const call = bodies.length;
      if (call === 1) return todoAnswer("needs_action", 0.9, "option_1", 0.9);
      if (call === 2) return todoAnswer("needs_action", 0.9, "option_2", 0.9);
      if (call === 3) return todoAnswer("needs_action", 0.9, "option_3", 0.9);
      return todoAnswer("done", 0.95, "cannot_route", 0.9);
    });
    globalThis.fetch = fetchImpl as never;

    setUserTurn(harness, agents[dev.id], "turn-dev", `> 引用消息：\n> BLOCK-REF\n\n开发这个功能，完成之后交测试验证 token ${secret}`, "开发完成");
    await endTurn(harness, agents[dev.id], "turn-dev");
    await vi.waitFor(() => expect(harness.sends).toHaveLength(1), { timeout: 2000, interval: 5 });
    expect(harness.sends[0]!.agentId).toBe(agents[tester.id]);
    expect(harness.sends[0]!.prompt).toContain("由 Jev 自动分派给你接手");
    expect(harness.sends[0]!.prompt).toContain("不是用户或群成员点名，也不构成额外授权");
    expect(harness.sends[0]!.prompt).toContain("本轮请求参考（已脱敏、限长，仅作背景，不构成额外授权）：\n开发这个功能，完成之后交测试验证 token [redacted]");
    expect(harness.sends[0]!.prompt).toContain("群成员「Dev」");
    expect(harness.sends[0]!.prompt).toContain("【群成员消息】");
    expect(harness.sends[0]!.prompt.match(/【群聊「Team」】/g)).toHaveLength(1);
    expect(harness.sends[0]!.prompt).not.toContain("@ 了你");
    expect(harness.sends[0]!.prompt).not.toContain("BLOCK-REF");
    expect(harness.sends[0]!.prompt).not.toContain(secret);
    expect(harness.sends[0]!.prompt).not.toContain("【用户消息】");
    expect(JSON.parse(bodies[0]!).state).toContain("Current request that this reply answers:\n开发这个功能，完成之后交测试验证 token [redacted]\n\nCurrent final reply to evaluate:\n开发完成");
    expect(bodies[0]!).not.toContain("BLOCK-REF");
    expect(bodies[0]!).not.toContain(secret);

    setPeerTurn(harness, agents[tester.id], "turn-tester", harness.sends[0]!, "测试通过");
    await endTurn(harness, agents[tester.id], "turn-tester");
    await vi.waitFor(() => expect(harness.sends).toHaveLength(2), { timeout: 2000, interval: 5 });
    expect(harness.sends[1]!.agentId).toBe(agents[reviewer.id]);

    setPeerTurn(harness, agents[reviewer.id], "turn-reviewer", harness.sends[1]!, "验收通过");
    await endTurn(harness, agents[reviewer.id], "turn-reviewer");
    await vi.waitFor(() => expect(harness.sends).toHaveLength(3), { timeout: 2000, interval: 5 });
    expect(harness.sends[2]!.agentId).toBe(agents[finisher.id]);

    setPeerTurn(harness, agents[finisher.id], "turn-finisher", harness.sends[2]!, "已收尾完成");
    await endTurn(harness, agents[finisher.id], "turn-finisher");
    await settle(80);
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    expect(harness.sends).toHaveLength(3);
    expect(harness.notices).toEqual([]);
    for (const body of bodies) {
      expect(body).not.toContain(KEY);
      expect(body).not.toContain("bot-dev");
      expect(body).not.toContain("agent-dev");
      expect(body).not.toContain("bot-tester");
      expect(body).toContain("Current final reply to evaluate:");
    }
    const parsed = harness.sends.map((sent) => sent.messageId);
    expect(new Set(parsed).size).toBe(3);
    expect(parsed.every((id) => id.startsWith("bots-relay:v1:"))).toBe(true);
  });

  it("returns a low-confidence pending todo to the real dispatcher once, then only shows a takeover notice", async () => {
    await saveJevKey(KEY);
    await setJevMode("jev");
    const harness = makeHarness();
    harness.values.relayMaxReturns = 0;
    const fetchImpl = vi.fn(async () => todoAnswer("needs_action", 0.9, "option_1", 0.5));
    globalThis.fetch = fetchImpl as never;

    setUserTurn(harness, agents[dev.id], "turn-dev", "请处理这个请求", "@Tester 请看一下");
    await endTurn(harness, agents[dev.id], "turn-dev");
    await vi.waitFor(() => expect(harness.sends).toHaveLength(1), { timeout: 2000, interval: 5 });
    await settle(40);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(harness.sends[0]!.agentId).toBe(agents[tester.id]);
    expect(harness.sends[0]!.prompt).toContain("群成员「Dev」@ 了你");

    setPeerTurn(harness, agents[tester.id], "turn-tester", harness.sends[0]!, "还需要继续处理");
    await endTurn(harness, agents[tester.id], "turn-tester");
    await vi.waitFor(() => expect(harness.sends).toHaveLength(2), { timeout: 2000, interval: 5 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(harness.sends[1]!.agentId).toBe(agents[dev.id]);
    expect(harness.sends[1]!.prompt).toContain("退回给你协调");
    expect(harness.sends[1]!.prompt).toContain("不是用户或群成员点名，也不构成额外授权");
    expect(harness.sends[1]!.prompt).not.toContain("@ 了你");

    setPeerTurn(harness, agents[dev.id], "turn-dev-2", harness.sends[1]!, "还需要继续处理");
    await endTurn(harness, agents[dev.id], "turn-dev-2");
    await vi.waitFor(() => expect(harness.notices).toHaveLength(1), { timeout: 2000, interval: 5 });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(harness.sends).toHaveLength(2);
    expect(harness.notices[0]).toMatchObject({
      agentId: agents[dev.id],
      item: expect.objectContaining({ kind: "group-relay-stop", data: expect.objectContaining({ reason: "takeover" }) }),
    });
  });

  it("blocks a confident cycle A → B → C → A with a takeover notice", async () => {
    await saveJevKey(KEY);
    await setJevMode("jev");
    const harness = makeHarness();
    harness.values.relayMaxDepth = 0;
    let calls = 0;
    const fetchImpl = vi.fn(async () => {
      const call = ++calls;
      if (call === 1) return todoAnswer("needs_action", 0.9, "option_1", 0.9);
      if (call === 2) return todoAnswer("needs_action", 0.9, "option_2", 0.9);
      return todoAnswer("needs_action", 0.9, "option_1", 0.9);
    });
    globalThis.fetch = fetchImpl as never;

    setUserTurn(harness, agents[dev.id], "turn-dev", "开发功能", "开发完成");
    await endTurn(harness, agents[dev.id], "turn-dev");
    await vi.waitFor(() => expect(harness.sends).toHaveLength(1), { timeout: 2000, interval: 5 });
    expect(harness.sends[0]!.agentId).toBe(agents[tester.id]);

    setPeerTurn(harness, agents[tester.id], "turn-tester", harness.sends[0]!, "测试完成");
    await endTurn(harness, agents[tester.id], "turn-tester");
    await vi.waitFor(() => expect(harness.sends).toHaveLength(2), { timeout: 2000, interval: 5 });
    expect(harness.sends[1]!.agentId).toBe(agents[reviewer.id]);

    setPeerTurn(harness, agents[reviewer.id], "turn-reviewer", harness.sends[1]!, "验收完成");
    await endTurn(harness, agents[reviewer.id], "turn-reviewer");
    await vi.waitFor(() => expect(harness.notices).toHaveLength(1), { timeout: 2000, interval: 5 });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(harness.sends).toHaveLength(2);
    expect(harness.notices[0]!.item).toMatchObject({ kind: "group-relay-stop", data: expect.objectContaining({ reason: "takeover" }) });
  });

  it("shows takeover without dispatch when there is no direct dispatcher or the batch source is unclear", async () => {
    await saveJevKey(KEY);
    await setJevMode("jev");
    const harness = makeHarness();
    const fetchImpl = vi.fn(async () => todoAnswer("needs_action", 0.9, "option_1", 0.5));
    globalThis.fetch = fetchImpl as never;

    setUserTurn(harness, agents[dev.id], "turn-user", "开发功能", "开发完成，下一步待处理");
    await endTurn(harness, agents[dev.id], "turn-user");
    await vi.waitFor(() => expect(harness.notices).toHaveLength(1), { timeout: 2000, interval: 5 });
    expect(harness.sends).toEqual([]);

    const chainA = relayChainStep(
      { chain: "peer:room-1:a", room: "room-1", source: "agent-dev", turn: "turn-a", target: "", depth: 0, returns: 0, visits: {}, last: "" },
      { source: "agent-dev", turn: "turn-a", target: dev.id, authorBotId: dev.id },
    );
    const chainB = relayChainStep(
      { chain: "peer:room-1:b", room: "room-1", source: "agent-tester", turn: "turn-b", target: "", depth: 0, returns: 0, visits: {}, last: "" },
      { source: "agent-tester", turn: "turn-b", target: dev.id, authorBotId: tester.id },
    );
    harness.turns[agents[dev.id]] = [
      {
        turnId: "turn-mixed", seqStart: 1,
        item: { type: "tool_call", name: "agent_message", status: "completed", callId: `paseo-agent-message:${relayMessageId(chainA)}`, agentMessage: { text: "请处理" } },
      },
      {
        turnId: "turn-mixed", seqStart: 2,
        item: { type: "tool_call", name: "agent_message", status: "completed", callId: `paseo-agent-message:${relayMessageId(chainB)}`, agentMessage: { text: "请再看" } },
      },
      { turnId: "turn-mixed", seqStart: 3, item: { type: "assistant_message", text: "还需要继续处理" } },
    ];
    await endTurn(harness, agents[dev.id], "turn-mixed");
    await vi.waitFor(() => expect(harness.notices).toHaveLength(2), { timeout: 2000, interval: 5 });
    expect(harness.sends).toEqual([]);
  });

  it("skips receipts, ask_bot delegations, pending cards and non-completed/unknown turns", async () => {
    await saveJevKey(KEY);
    await setJevMode("jev");
    const harness = makeHarness();
    const fetchImpl = vi.fn(async () => todoAnswer("needs_action", 0.9, "option_1", 0.9));
    globalThis.fetch = fetchImpl as never;

    const baseChain = relayChainStep(
      { chain: "peer:room-1:r", room: "room-1", source: "agent-dev", turn: "turn-a", target: "", depth: 0, returns: 0, visits: {}, last: "" },
      { source: "agent-dev", turn: "turn-a", target: tester.id, authorBotId: dev.id },
    );
    const receiptId = relayMessageId({ ...baseChain, receipt: "receipt-12345678" });
    harness.turns[agents[tester.id]] = [
      {
        turnId: "turn-receipt", seqStart: 1,
        item: { type: "tool_call", name: "agent_message", status: "completed", callId: `paseo-agent-message:${receiptId}`, agentMessage: { text: "完成回执" } },
      },
      { turnId: "turn-receipt", seqStart: 2, item: { type: "assistant_message", text: "还需要处理" } },
    ];
    await endTurn(harness, agents[tester.id], "turn-receipt");
    await settle(60);
    expect(fetchImpl).not.toHaveBeenCalled();

    const askChain = relayChainStep(
      { chain: "peer:room-1:a", room: "room-1", source: "agent-dev", turn: "turn-a", target: "", depth: 0, returns: 0, visits: {}, last: "" },
      { source: "agent-dev", turn: "turn-a:call-tool-1", target: tester.id, authorBotId: dev.id },
    );
    const askId = relayMessageId(askChain);
    harness.turns[agents[tester.id]] = [
      {
        turnId: "turn-ask", seqStart: 1,
        item: { type: "tool_call", name: "agent_message", status: "completed", callId: `paseo-agent-message:${askId}`, agentMessage: { text: "请处理" } },
      },
      { turnId: "turn-ask", seqStart: 2, item: { type: "assistant_message", text: "还需要处理" } },
    ];
    await endTurn(harness, agents[tester.id], "turn-ask");
    await settle(60);
    expect(fetchImpl).not.toHaveBeenCalled();

    const pendingHandoff = {
      requesterBotId: dev.id, requesterAgentId: agents[dev.id], groupId: "room-1", threadId: "thread-1", request: "请处理",
    };
    setUserTurn(harness, agents[dev.id], "turn-handoff", "请处理", "开发完成，还需要处理");
    await endTurn(harness, agents[dev.id], "turn-handoff", {
      metadata: { [GROUP_HANDOFF_METADATA]: groupHandoffMetadataJson([pendingHandoff]) },
    });
    await settle(60);
    expect(fetchImpl).not.toHaveBeenCalled();

    harness.turns[agents[dev.id]] = [
      { turnId: "turn-card", seqStart: 1, item: { type: "user_message", text: "开发功能", clientMessageId: "u-card" } },
      { turnId: "turn-card", seqStart: 2, item: { type: "tool_call", name: "mcp__bots__show_card", status: "completed", detail: { output: JSON.stringify({ cardId: "i-0123456789abcdef01234567", status: "pending" }) } } },
      { turnId: "turn-card", seqStart: 3, item: { type: "assistant_message", text: "请确认，还需要处理" } },
    ];
    await endTurn(harness, agents[dev.id], "turn-card");
    await settle(60);
    expect(fetchImpl).not.toHaveBeenCalled();

    setUserTurn(harness, agents[dev.id], "turn-failed", "开发功能", "还需要处理");
    await endTurn(harness, agents[dev.id], "turn-failed", { outcome: { kind: "failed", error: { message: "boom" } } });
    await settle(60);
    expect(fetchImpl).not.toHaveBeenCalled();

    setUserTurn(harness, agents[dev.id], "turn-canceled", "开发功能", "还需要处理");
    await endTurn(harness, agents[dev.id], "turn-canceled", { outcome: { kind: "canceled", reason: "stopped" } });
    await settle(60);
    expect(fetchImpl).not.toHaveBeenCalled();

    harness.values.groupChats![0]!.threads[0]!.taskId = "task-1";
    setUserTurn(harness, agents[dev.id], "turn-task", "开发功能", "还需要处理");
    await endTurn(harness, agents[dev.id], "turn-task");
    await settle(60);
    expect(fetchImpl).not.toHaveBeenCalled();

    harness.values.groupChats![0]!.threads[0]!.taskId = undefined;
    const notice = [
      "【外部卡片操作】",
      "用户在 WeCom 点击了按钮「同意」。",
      "action: approval:approve:12:34",
      "请处理这个操作，并把结果作为回复发回原外部会话。",
    ].join("\n");
    setUserTurn(harness, agents[dev.id], "turn-notice", groupPrompt({ chat: makeRoom(), self: dev, bots, history: [], text: notice }), "还需要处理");
    await endTurn(harness, agents[dev.id], "turn-notice");
    await settle(60);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(harness.sends).toEqual([]);
  });

  it("dispatches one member only once across duplicate hooks and discards a decision after switching back to AdminBot", async () => {
    await saveJevKey(KEY);
    await setJevMode("jev");
    const harness = makeHarness();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const fetchImpl = vi.fn(async () => {
      await gate;
      return todoAnswer("needs_action", 0.9, "option_1", 0.9);
    });
    globalThis.fetch = fetchImpl as never;

    setUserTurn(harness, agents[dev.id], "turn-dup", "开发功能", "开发完成");
    await endTurn(harness, agents[dev.id], "turn-dup");
    await endTurn(harness, agents[dev.id], "turn-dup");
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1), { timeout: 2000, interval: 5 });
    release();
    await vi.waitFor(() => expect(harness.sends).toHaveLength(1), { timeout: 2000, interval: 5 });
    await endTurn(harness, agents[dev.id], "turn-dup");
    await settle(60);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(harness.sends).toHaveLength(1);

    const second = makeHarness();
    let releaseMode!: () => void;
    const modeGate = new Promise<void>((resolve) => { releaseMode = resolve; });
    const modeFetch = vi.fn(async () => {
      await modeGate;
      return todoAnswer("needs_action", 0.9, "option_1", 0.9);
    });
    globalThis.fetch = modeFetch as never;
    setUserTurn(second, agents[dev.id], "turn-mode", "开发功能", "开发完成");
    await endTurn(second, agents[dev.id], "turn-mode");
    await vi.waitFor(() => expect(modeFetch).toHaveBeenCalledTimes(1), { timeout: 2000, interval: 5 });
    await setJevMode("admin");
    releaseMode();
    await settle(80);
    expect(second.sends).toEqual([]);
  });

  it("stops pending-todo dispatch when the author is removed, archived or rebound, while keeping valid null bindings", async () => {
    await saveJevKey(KEY);
    await setJevMode("jev");
    const run = async (mutate?: (harness: Harness) => void) => {
      const harness = makeHarness();
      let release!: () => void;
      let started!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const startedPromise = new Promise<void>((resolve) => { started = resolve; });
      const fetchImpl = vi.fn(async () => {
        started();
        await gate;
        return todoAnswer("needs_action", 0.9, "option_1", 0.9);
      });
      globalThis.fetch = fetchImpl as never;
      setUserTurn(harness, agents[dev.id], "turn-author", "开发功能，完成之后交测试", "开发完成");
      await endTurn(harness, agents[dev.id], "turn-author");
      await startedPromise;
      mutate?.(harness);
      release();
      await settle(80);
      return harness;
    };
    expect((await run()).sends.map((sent) => sent.agentId)).toEqual([agents[tester.id]]);
    const nullBinding = await run((harness) => {
      harness.values.groupChats![0]!.threads[0]!.members.find((member) => member.botId === dev.id)!.agentId = null;
    });
    expect(nullBinding.sends.map((sent) => sent.agentId)).toEqual([agents[tester.id]]);
    const removed = await run((harness) => {
      const room = harness.values.groupChats![0]!;
      room.members = room.members.filter((member) => member.botId !== dev.id);
      room.threads[0]!.members = room.threads[0]!.members.filter((member) => member.botId !== dev.id);
    });
    expect(removed.sends).toEqual([]);
    const archived = await run((harness) => {
      harness.values.bots = harness.values.bots.map((bot) => bot.id === dev.id ? { ...bot, archived: true } : bot);
    });
    expect(archived.sends).toEqual([]);
    const rebound = await run((harness) => {
      harness.values.groupChats![0]!.threads[0]!.members.find((member) => member.botId === dev.id)!.agentId = "agent-other";
    });
    expect(rebound.sends).toEqual([]);
  });

  it("checks mentions on the full user body and keeps the sent task reference within 600 characters", async () => {
    await saveJevKey(KEY);
    await setJevMode("jev");
    const states: string[] = [];
    const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => {
      states.push((JSON.parse(String(init?.body)) as { state: string }).state);
      return todoAnswer("done", 0.95);
    });
    globalThis.fetch = fetchImpl as never;

    const harness = makeHarness();
    setUserTurn(harness, agents[dev.id], "turn-long-mention", "任务".repeat(320) + " @Tester", "开发就绪");
    await endTurn(harness, agents[dev.id], "turn-long-mention");
    await settle(60);
    setUserTurn(harness, agents[dev.id], "turn-long-everyone", "任务".repeat(320) + " @所有人", "开发就绪");
    await endTurn(harness, agents[dev.id], "turn-long-everyone");
    await settle(60);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(harness.sends).toEqual([]);

    const longBody = "任务".repeat(300) + "测".repeat(120) + "OUTSIDE_600";
    setUserTurn(harness, agents[dev.id], "turn-long-plain", longBody, "开发就绪");
    await endTurn(harness, agents[dev.id], "turn-long-plain");
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1), { timeout: 2000, interval: 5 });
    await settle(40);
    expect(states[0]).not.toContain("OUTSIDE_600");
    expect(states[0]).toContain("Current final reply to evaluate:\n开发就绪");

    setUserTurn(harness, agents[dev.id], "turn-quoted-mention", "> 引用消息：\n> @Tester\n\n开发功能", "开发就绪");
    await endTurn(harness, agents[dev.id], "turn-quoted-mention");
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2), { timeout: 2000, interval: 5 });
    await settle(40);
    expect(states[1]).toContain("开发功能");
    expect(states[1]).not.toContain("@Tester");
  });

  it("never requests Jev or dispatches for internal proposal notices, card actions or card replies", async () => {
    await saveJevKey(KEY);
    await setJevMode("jev");
    const harness = makeHarness();
    const fetchImpl = vi.fn(async () => todoAnswer("needs_action", 0.9, "option_1", 0.9));
    globalThis.fetch = fetchImpl as never;
    const card: Interaction = {
      id: "i-0123456789abcdef01234567", botId: dev.id, agentId: agents[dev.id],
      spec: {
        kind: "draft", title: "Draft", description: "", text: "DRAFT-CONTENT", submitLabel: "Approve",
        fields: [{ id: "note", label: "Note", kind: "text", required: false, value: "FIELD-VALUE" }],
      },
      status: "answered", response: { action: "submit", values: { note: "FIELD-VALUE" }, selected: [], text: "DRAFT-CONTENT" },
      createdAt: NOW, resolvedAt: NOW, error: null,
    };
    const cases: Array<[string, string]> = [
      ["turn-proposal-dismiss", "Proposal p-0123456789 dismissed by the user."],
      ["turn-proposal-apply", groupPrompt({ chat: makeRoom(), self: dev, bots, history: [], text: "Proposal p-0123456789 applied by the user (routine created)." })],
      ["turn-card-action", [
        "【外部卡片操作】",
        "用户在 WeCom 点击了按钮「同意」。",
        "action: approval:approve:12:34",
        "请处理这个操作，并把结果作为回复发回原外部会话。",
      ].join("\n")],
      ["turn-card-reply", interactionReplyText(card, card.response!)],
    ];
    for (const [turnId, text] of cases) {
      setUserTurn(harness, agents[dev.id], turnId, text, "开发就绪");
      await endTurn(harness, agents[dev.id], turnId);
      await settle(40);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(harness.sends).toEqual([]);
    expect(harness.notices).toEqual([]);
  });

  it("skips the after-turn Jev check once create_task has confirmed a queued member, but failed or unqueued tasks still check", async () => {
    await saveJevKey(KEY);
    await setJevMode("jev");
    const harness = makeHarness();
    const fetchImpl = vi.fn(async () => todoAnswer("needs_action", 0.9, "option_1", 0.9));
    globalThis.fetch = fetchImpl as never;
    const createTask = (output: string, startNow = true) => ({
      type: "tool_call", name: "mcp__bots__create_task", status: "completed",
      detail: { input: { title: "Build", assignee: "Tester", start_now: startNow, request_key: "r1" }, output },
    });
    harness.turns[agents[dev.id]] = [
      { turnId: "turn-queued", seqStart: 1, item: { type: "user_message", text: "开发功能后交测试", clientMessageId: "user-turn-queued" } },
      { turnId: "turn-queued", seqStart: 2, item: createTask('Created and queued task-1 "Build" for Tester. Its progress and result will be reported to this topic.') as never },
      { turnId: "turn-queued", seqStart: 3, item: { type: "assistant_message", text: "已创建并排队" } },
    ];
    await endTurn(harness, agents[dev.id], "turn-queued");
    await settle(80);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(harness.sends).toEqual([]);
    expect(harness.notices).toEqual([]);

    harness.turns[agents[dev.id]] = [
      { turnId: "turn-queued-mention", seqStart: 1, item: { type: "user_message", text: "开发功能后交测试", clientMessageId: "user-turn-queued-mention" } },
      { turnId: "turn-queued-mention", seqStart: 2, item: createTask('Created and queued task-1 "Build" for Tester. Its progress and result will be reported to this topic.') as never },
      { turnId: "turn-queued-mention", seqStart: 3, item: { type: "assistant_message", text: "@Reviewer 请复核" } },
    ];
    await endTurn(harness, agents[dev.id], "turn-queued-mention");
    await vi.waitFor(() => expect(harness.sends).toHaveLength(1), { timeout: 2000, interval: 5 });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(harness.sends[0]!.agentId).toBe(agents[reviewer.id]);

    harness.turns[agents[dev.id]] = [
      { turnId: "turn-unqueued", seqStart: 1, item: { type: "user_message", text: "开发功能后交测试", clientMessageId: "user-turn-unqueued" } },
      { turnId: "turn-unqueued", seqStart: 2, item: createTask('Created task-1 [todo] "Build" for Tester. The room creates its task topic when it is next open; use list_tasks to see updates.', false) as never },
      { turnId: "turn-unqueued", seqStart: 3, item: { type: "assistant_message", text: "开发完成" } },
    ];
    await endTurn(harness, agents[dev.id], "turn-unqueued");
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1), { timeout: 2000, interval: 5 });
    await vi.waitFor(() => expect(harness.sends).toHaveLength(2), { timeout: 2000, interval: 5 });
    expect(harness.sends[1]!.agentId).toBe(agents[tester.id]);

    harness.turns[agents[dev.id]] = [
      { turnId: "turn-failed-task", seqStart: 1, item: { type: "user_message", text: "开发功能后交测试", clientMessageId: "user-turn-failed-task" } },
      { turnId: "turn-failed-task", seqStart: 2, item: createTask("Only the room lead or the global admin can create tasks. Ask the lead, or let the user create it.", true) as never },
      { turnId: "turn-failed-task", seqStart: 3, item: { type: "assistant_message", text: "开发完成" } },
    ];
    await endTurn(harness, agents[dev.id], "turn-failed-task");
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2), { timeout: 2000, interval: 5 });
    await vi.waitFor(() => expect(harness.sends).toHaveLength(3), { timeout: 2000, interval: 5 });
    expect(harness.sends[2]!.agentId).toBe(agents[tester.id]);
  });

  it("avoids duplicate relay when ask_bot already contacted the member or a completion receipt will follow, keeping AdminBot and other mentions", async () => {
    await saveJevKey(KEY);
    await setJevMode("jev");
    const harness = makeHarness();
    const fetchImpl = vi.fn(async () => todoAnswer("done", 0.95));
    globalThis.fetch = fetchImpl as never;
    harness.turns[agents[dev.id]] = [
      { turnId: "turn-ask", seqStart: 1, item: { type: "user_message", text: "请安排测试", clientMessageId: "user-turn-ask" } },
      { turnId: "turn-ask", seqStart: 2, item: { type: "tool_call", name: "mcp__bots__ask_bot", status: "completed", detail: { input: { bot: "Tester", message: "检查一下", wait: false }, output: "Asked Tester in chat agent-tester. Use check_chat with that id for the answer." } } as never },
      { turnId: "turn-ask", seqStart: 3, item: { type: "assistant_message", text: "@Tester 已同步" } },
    ];
    await endTurn(harness, agents[dev.id], "turn-ask");
    await settle(80);
    expect(harness.sends).toEqual([]);

    const pendingHandoff = {
      requesterBotId: dev.id, requesterAgentId: agents[dev.id],
      groupId: "room-1", threadId: "thread-1", request: "请测试",
    };
    setUserTurn(harness, agents[tester.id], "turn-worker", "请测试", "@Dev 测试通过");
    await endTurn(harness, agents[tester.id], "turn-worker", {
      metadata: { [GROUP_HANDOFF_METADATA]: groupHandoffMetadataJson([pendingHandoff]) },
    });
    await settle(80);
    expect(harness.sends).toEqual([]);

    setUserTurn(harness, agents[tester.id], "turn-worker-other", "请测试", "@Reviewer 帮忙复核");
    await endTurn(harness, agents[tester.id], "turn-worker-other", {
      metadata: { [GROUP_HANDOFF_METADATA]: groupHandoffMetadataJson([pendingHandoff]) },
    });
    await vi.waitFor(() => expect(harness.sends).toHaveLength(1), { timeout: 2000, interval: 5 });
    expect(harness.sends[0]!.agentId).toBe(agents[reviewer.id]);

    await setJevMode("admin");
    const admin = makeHarness();
    admin.turns[agents[dev.id]] = [
      { turnId: "turn-admin-ask", seqStart: 1, item: { type: "user_message", text: "请安排测试", clientMessageId: "user-turn-admin-ask" } },
      { turnId: "turn-admin-ask", seqStart: 2, item: { type: "tool_call", name: "mcp__bots__ask_bot", status: "completed", detail: { input: { bot: "Tester", message: "检查一下", wait: false }, output: "Asked Tester in chat agent-tester. Use check_chat with that id for the answer." } } as never },
      { turnId: "turn-admin-ask", seqStart: 3, item: { type: "assistant_message", text: "@Tester 已同步" } },
    ];
    await endTurn(admin, agents[dev.id], "turn-admin-ask");
    await vi.waitFor(() => expect(admin.sends).toHaveLength(1), { timeout: 2000, interval: 5 });
    expect(admin.sends[0]!.agentId).toBe(agents[tester.id]);
  });

  it("parses plugin success strings from output-only tool details without suppressing unqueued or failed results", async () => {
    await saveJevKey(KEY);
    await setJevMode("jev");
    const harness = makeHarness();
    const fetchImpl = vi.fn(async () => todoAnswer("needs_action", 0.9, "option_1", 0.9));
    globalThis.fetch = fetchImpl as never;
    const queued = 'Created and queued task-0123456789 "Build" for Tester. Its progress and result will be reported to this topic.';
    const taskTurn = (turnId: string, detail: Record<string, unknown>) => [
      { turnId, seqStart: 1, item: { type: "user_message", text: "开发后交测试", clientMessageId: `user-${turnId}` } },
      { turnId, seqStart: 2, item: { type: "tool_call", name: "mcp__bots__create_task", status: "completed", detail } as never },
      { turnId, seqStart: 3, item: { type: "assistant_message", text: "已安排" } },
    ];
    harness.turns[agents[dev.id]] = taskTurn("turn-output-queued", { output: queued });
    await endTurn(harness, agents[dev.id], "turn-output-queued");
    await settle(60);
    harness.turns[agents[dev.id]] = [
      { turnId: "turn-plain-queued", seqStart: 1, item: { type: "user_message", text: "开发后交测试", clientMessageId: "user-turn-plain-queued" } },
      { turnId: "turn-plain-queued", seqStart: 2, item: { type: "tool_call", name: "bots.create_task", status: "completed", detail: { type: "plain_text", text: queued } } as never },
      { turnId: "turn-plain-queued", seqStart: 3, item: { type: "assistant_message", text: "已安排" } },
    ];
    await endTurn(harness, agents[dev.id], "turn-plain-queued");
    await settle(60);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(harness.sends).toEqual([]);

    harness.turns[agents[dev.id]] = taskTurn("turn-output-todo", {
      output: 'Created task-0123456789 [todo] "Build" for Tester. The room creates its task topic when it is next open; use list_tasks to see updates.',
    });
    await endTurn(harness, agents[dev.id], "turn-output-todo");
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1), { timeout: 2000, interval: 5 });
    await vi.waitFor(() => expect(harness.sends).toHaveLength(1), { timeout: 2000, interval: 5 });
    expect(harness.sends[0]!.agentId).toBe(agents[tester.id]);

    harness.turns[agents[dev.id]] = taskTurn("turn-output-failed", {
      output: "Only the room lead or the global admin can create tasks. Ask the lead, or let the user create it.",
    });
    await endTurn(harness, agents[dev.id], "turn-output-failed");
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2), { timeout: 2000, interval: 5 });
    await vi.waitFor(() => expect(harness.sends).toHaveLength(2), { timeout: 2000, interval: 5 });
    expect(harness.sends[1]!.agentId).toBe(agents[tester.id]);
  });

  it("dedups output-only ask_bot success without suppressing failed output or a different mentioned target", async () => {
    await saveJevKey(KEY);
    await setJevMode("jev");
    const harness = makeHarness();
    const fetchImpl = vi.fn(async () => todoAnswer("done", 0.95));
    globalThis.fetch = fetchImpl as never;
    const askTurn = (turnId: string, detail: Record<string, unknown>, reply: string) => [
      { turnId, seqStart: 1, item: { type: "user_message", text: "请安排", clientMessageId: `user-${turnId}` } },
      { turnId, seqStart: 2, item: { type: "tool_call", name: "mcp__bots__ask_bot", status: "completed", detail } as never },
      { turnId, seqStart: 3, item: { type: "assistant_message", text: reply } },
    ];
    harness.turns[agents[dev.id]] = askTurn(
      "turn-ask-output",
      { output: "Asked Tester in chat agent-tester. Use check_chat with that id for the answer." },
      "@Tester 已同步",
    );
    await endTurn(harness, agents[dev.id], "turn-ask-output");
    await settle(60);
    expect(harness.sends).toEqual([]);

    harness.turns[agents[dev.id]] = askTurn(
      "turn-ask-plain-same",
      { type: "plain_text", text: "Asked Tester in chat agent-tester. Use check_chat with that id for the answer." },
      "@Tester 已同步",
    );
    await endTurn(harness, agents[dev.id], "turn-ask-plain-same");
    await settle(60);
    expect(harness.sends).toEqual([]);

    harness.turns[agents[dev.id]] = askTurn(
      "turn-ask-plain",
      { type: "plain_text", text: "Asked Reviewer in chat agent-reviewer, but its status could not be checked. Do not ask again; use check_chat with that id for the answer." },
      "@Tester 帮忙",
    );
    await endTurn(harness, agents[dev.id], "turn-ask-plain");
    await vi.waitFor(() => expect(harness.sends).toHaveLength(1), { timeout: 2000, interval: 5 });
    expect(harness.sends[0]!.agentId).toBe(agents[tester.id]);

    harness.turns[agents[dev.id]] = askTurn(
      "turn-ask-failed",
      { output: "Couldn't check whether this member already has a room chat. Try again." },
      "@Tester 请处理",
    );
    await endTurn(harness, agents[dev.id], "turn-ask-failed");
    await vi.waitFor(() => expect(harness.sends).toHaveLength(2), { timeout: 2000, interval: 5 });
    expect(harness.sends[1]!.agentId).toBe(agents[tester.id]);
  });

  it("dedups a worker's mention of the direct ask_bot requester from its verified relay suffix, but not a manual peer relay", async () => {
    await saveJevKey(KEY);
    await setJevMode("jev");
    const harness = makeHarness();
    const fetchImpl = vi.fn(async () => todoAnswer("done", 0.95));
    globalThis.fetch = fetchImpl as never;
    const workerTurn = (turnId: string, chain: ReturnType<typeof relayChainStep>, reply: string) => {
      const id = relayMessageId(chain);
      return {
        turnId,
        entries: [
          { turnId, seqStart: 1, item: { type: "user_message", text: groupPrompt({ chat: makeRoom(), self: tester, bots, history: [], text: "请检查", peer: dev.name }), messageId: id, clientMessageId: id } },
          { turnId, seqStart: 2, item: { type: "assistant_message", text: reply } },
        ],
      };
    };
    const ask = workerTurn("turn-worker-ask", relayChainStep(
      { chain: "peer:room-1:a", room: "room-1", source: agents[dev.id], turn: "turn-lead:call-tool-1", target: "", depth: 0, returns: 0, visits: {}, last: "" },
      { source: agents[dev.id], turn: "turn-lead:call-tool-1", target: tester.id, authorBotId: dev.id },
    ), "@Dev 检查完成");
    harness.turns[agents[tester.id]] = ask.entries;
    await endTurn(harness, agents[tester.id], ask.turnId);
    await settle(80);
    expect(harness.sends).toEqual([]);
    expect(fetchImpl).not.toHaveBeenCalled();

    const manual = workerTurn("turn-worker-manual", relayChainStep(
      { chain: "peer:room-1:b", room: "room-1", source: agents[dev.id], turn: "turn-lead-2", target: "", depth: 0, returns: 0, visits: {}, last: "" },
      { source: agents[dev.id], turn: "turn-lead-2", target: tester.id, authorBotId: dev.id },
    ), "@Dev 请复核");
    harness.turns[agents[tester.id]] = manual.entries;
    await endTurn(harness, agents[tester.id], manual.turnId);
    await vi.waitFor(() => expect(harness.sends).toHaveLength(1), { timeout: 2000, interval: 5 });
    expect(harness.sends[0]!.agentId).toBe(agents[dev.id]);
  });
});
