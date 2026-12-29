import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useRoomDelivery, type RoomAgentAvailability } from "../client/chat/useRoomDelivery";
import type { MemberEntry } from "../client/chat/group-timeline";
import type { ComposerAttachment } from "../shared/attachments";
import type { Bot, GroupChat, GroupChatThread } from "../shared/bot";
import type { JevRouteResult } from "../shared/room-routing";
import type { JevRouteHistoryCandidate } from "../shared/route-history";
import { makeBot, NOW } from "./helpers";

const state = vi.hoisted(() => ({
  rpcCalls: [] as { name: string; input: unknown }[],
  mode: "admin" as "admin" | "jev",
  configured: false,
  statusError: null as Error | null,
  statusGate: null as Promise<void> | null,
  jevResult: { ok: true, botId: "bot-2", confidence: 0.95 } as JevRouteResult,
  jevError: null as Error | null,
  jevGate: null as Promise<void> | null,
  confirmCalls: [] as { traceId: string; roomId: string; threadId: string; clientMessageId: string; recipientBotId: string }[],
  confirmError: null as Error | null,
  sends: [] as { agentId: string; prompt: string; options: unknown }[],
  failAgentId: null as string | null,
  toastShow: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: (contract: { name: string }) => async (input: unknown) => {
    state.rpcCalls.push({ name: contract.name, input });
    if (contract.name === "bots.jev.status") {
      if (state.statusGate) await state.statusGate;
      if (state.statusError) throw state.statusError;
      return { configured: state.configured, baseUrl: "http://127.0.0.1:3425/v1", model: "provider/model", mode: state.mode, debug: false };
    }
    if (contract.name === "bots.jev.route") {
      if (state.jevGate) await state.jevGate;
      if (state.jevError) throw state.jevError;
      return state.jevResult;
    }
    if (contract.name === "bots.jev.debug.confirm") {
      state.confirmCalls.push(input as (typeof state.confirmCalls)[number]);
      if (state.confirmError) throw state.confirmError;
      return { ok: true };
    }
    if (contract.name === "bots.ensure-home") return { root: "/tmp/root", path: "/tmp/bot" };
    if (contract.name === "bots.system-prompt") return { systemPrompt: "system", sections: [] };
    if (contract.name === "bots.mount") return { tools: null, apps: null };
    return {};
  },
  defineTranslations: ({ resources }: { resources: unknown }) => ({ resources, message: () => "" }),
  useTranslation: () => ({ locale: "en-US", t: () => "" }),
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  useToast: () => ({ show: state.toastShow, error: state.toastError }),
}));
vi.mock("react-native", () => ({ Platform: { OS: "web", select: (options: Record<string, unknown>) => options.web ?? options.default } }));
vi.mock("../client/native", () => ({ errorText: (error: unknown) => error instanceof Error ? error.message : String(error) }));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const bots: Bot[] = [
  makeBot({ id: "bot-1", name: "Alice", title: "Reviewer", description: "Reviews code" }),
  makeBot({ id: "bot-2", name: "Bob", title: "Tester", description: "Runs tests" }),
];

const baseThread: GroupChatThread = {
  id: "thread-1",
  title: "Main",
  members: [
    { botId: "bot-1", agentId: "agent-1" },
    { botId: "bot-2", agentId: "agent-2" },
  ],
  createdAt: NOW,
  updatedAt: NOW,
};

function room(thread: GroupChatThread = baseThread): GroupChat {
  return {
    id: "room-1",
    name: "Room",
    groupId: null,
    members: [{ botId: "bot-1" }, { botId: "bot-2" }],
    threads: [thread],
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function useMode(mode: "admin" | "jev", configured = mode === "jev") {
  state.mode = mode;
  state.configured = configured;
}

let root: ReactTestRenderer | undefined;
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  state.rpcCalls = [];
  state.mode = "admin";
  state.configured = false;
  state.statusError = null;
  state.statusGate = null;
  state.jevResult = { ok: true, botId: "bot-2", confidence: 0.95 };
  state.jevError = null;
  state.jevGate = null;
  state.confirmCalls = [];
  state.confirmError = null;
  state.sends = [];
  state.failAgentId = null;
  state.toastShow.mockReset();
  state.toastError.mockReset();
});

type Send = ReturnType<typeof useRoomDelivery>["send"];

async function mountDelivery(input: {
  thread?: GroupChatThread;
  entries?: MemberEntry[];
  bots?: Bot[];
  roomMembers?: { botId: string }[];
  localHostId?: string;
  legacyRouting?: unknown;
  lastDeliveryBotId?: string | null;
  lastReplyBotId?: string | null;
  pendingDeliveryBotId?: string | null;
  currentTask?: null;
  agentStates?: ReadonlyMap<string, RoomAgentAvailability>;
  routeCandidates?: JevRouteHistoryCandidate[];
  cannotSend?: (botId: string, retry: boolean) => boolean;
} = {}) {
  const thread = input.thread ?? baseThread;
  const roomValue = room(thread);
  if (input.roomMembers) roomValue.members = input.roomMembers;
  const deliveryBots = input.bots ?? bots;
  if (input.legacyRouting !== undefined) (roomValue as unknown as { routing: unknown }).routing = input.legacyRouting;
  const api = {
    agents: {
      ref: (agentId: string) => ({
        send: async (prompt: string, options: unknown) => {
          if (state.failAgentId === agentId) throw new Error("send failed");
          state.sends.push({ agentId, prompt, options });
        },
      }),
    },
  };
  let send!: Send;
  let submittingTargetsRef!: ReturnType<typeof useRoomDelivery>["submittingTargetsRef"];
  const entries = input.entries ?? thread.members.map((member) => ({ member, bot: deliveryBots.find((bot) => bot.id === member.botId)! }));
  function Harness() {
    const delivery = useRoomDelivery({
      api: api as never,
      groupChat: roomValue,
      threadId: "thread-1",
      threadTitle: "Main",
      localHostId: input.localHostId,
      bots: deliveryBots,
      entries,
      library: { skills: [], mcpServers: [] },
      roomLeadId: "bot-1",
      lastDeliveryBotId: input.lastDeliveryBotId ?? null,
      lastReplyBotId: input.lastReplyBotId ?? null,
      pendingDeliveryBotId: input.pendingDeliveryBotId ?? null,
      ...(input.agentStates ? { agentStates: input.agentStates } : {}),
      currentTask: input.currentTask ?? null,
      history: [],
      routeCandidates: input.routeCandidates ?? [],
      threads: { current: {} },
      onThreads: async () => true,
      cannotSend: input.cannotSend ?? (() => false),
    });
    send = delivery.send;
    submittingTargetsRef = delivery.submittingTargetsRef;
    return null;
  }
  await act(async () => { root = create(<Harness />); });
  return {
    submittingTargetsRef,
    send: async (text: string, options: { retry?: boolean; behavior?: "queue" | "steer"; quote?: { text: string; role: "user" | "assistant"; botId?: string } | null; targets?: string[]; prompts?: Record<string, string>; messageId?: string; attachments?: ComposerAttachment[] } = {}) =>
      send({
        text,
        attachments: options.attachments ?? [],
        quote: options.quote ?? null,
        ...(options.targets ? { targets: options.targets } : {}),
        ...(options.prompts ? { prompts: options.prompts } : {}),
        ...(options.messageId ? { messageId: options.messageId } : {}),
      }, options.retry ?? false, options.behavior ?? "queue"),
  };
}

const calls = (name: string) => state.rpcCalls.filter((call) => call.name === name);
const jevCalls = () => calls("bots.jev.route");
const statusCalls = () => calls("bots.jev.status");
const confirmRequests = () => state.confirmCalls;
const flushConfirm = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("local room routing delivery", () => {
  it("keeps AdminBot on the owner without calling Jev even when a key is saved", async () => {
    useMode("admin", true);
    const { send } = await mountDelivery();
    const result = await send("帮我看下");
    expect(statusCalls()).toHaveLength(1);
    expect(jevCalls()).toEqual([]);
    expect(state.sends.map((entry) => entry.agentId)).toEqual(["agent-1"]);
    expect(state.sends[0]!.prompt).toContain("你是主智能体");
    expect(result.targets).toEqual(["bot-1"]);
  });

  it("ignores legacy per-room routing fields in both directions", async () => {
    useMode("admin", true);
    const first = await mountDelivery({ legacyRouting: { mode: "bot", botId: "bot-2" } });
    await first.send("帮我跑测试");
    expect(jevCalls()).toEqual([]);
    expect(state.sends.map((entry) => entry.agentId)).toEqual(["agent-1"]);

    await act(async () => root!.unmount());
    root = undefined;
    state.sends = [];
    state.rpcCalls = [];
    useMode("jev");
    const second = await mountDelivery({ legacyRouting: { mode: "owner" } });
    await second.send("帮我看下发布");
    expect(jevCalls()).toHaveLength(1);
    expect(state.sends.map((entry) => entry.agentId)).toEqual(["agent-2"]);
  });

  it("asks Jev only in global Jev mode for eligible text, sends one winner and shows the recipient", async () => {
    useMode("jev");
    const { send } = await mountDelivery();
    const result = await send("帮我看下发布", { quote: null });
    expect(jevCalls()).toHaveLength(1);
    expect(jevCalls()[0]!.input).toEqual({ roomId: "room-1", threadId: "thread-1", text: "帮我看下发布", hasQuote: false });
    expect(state.sends.map((entry) => entry.agentId)).toEqual(["agent-2"]);
    expect(state.sends[0]!.prompt).not.toContain("你是主智能体");
    expect(state.toastShow).toHaveBeenCalledWith("Routed to Bob");
    expect(result.targets).toEqual(["bot-2"]);
  });

  it("sends only the latest same-topic route history with Jev and never for AdminBot or follow-ups", async () => {
    useMode("jev");
    const candidates: JevRouteHistoryCandidate[] = [
      { role: "user", text: "> 引用消息：\n> BLOCK-QUOTE\n\nearlier question", at: 1, order: 1, stableId: "m-1" },
      { role: "assistant", text: "earlier reply", at: 2, order: 2, stableId: null, botId: "bot-2" },
    ];
    const { send } = await mountDelivery({ routeCandidates: candidates });
    const result = await send("帮我看下发布");
    expect(jevCalls()).toHaveLength(1);
    expect(jevCalls()[0]!.input).toEqual({
      roomId: "room-1", threadId: "thread-1", text: "帮我看下发布", hasQuote: false,
      history: [{ role: "user", text: "earlier question" }, { role: "assistant", text: "earlier reply", option: "option_2" }],
    });
    expect(result.targets).toEqual(["bot-2"]);

    state.sends = [];
    state.rpcCalls = [];
    await act(async () => { root!.unmount(); });
    root = undefined;
    useMode("admin", true);
    const admin = await mountDelivery({ routeCandidates: candidates });
    await admin.send("帮我看下发布");
    expect(jevCalls()).toEqual([]);
    expect(state.sends.map((entry) => entry.agentId)).toEqual(["agent-1"]);

    await act(async () => { root!.unmount(); });
    root = undefined;
    state.sends = [];
    state.rpcCalls = [];
    useMode("jev");
    const followUp = await mountDelivery({ routeCandidates: candidates, lastDeliveryBotId: "bot-2" });
    await followUp.send("再跑一次");
    expect(jevCalls()).toEqual([]);
    expect(state.sends.map((entry) => entry.agentId)).toEqual(["agent-2"]);
  });

  it("maps Jev history options with the server's active room and thread member order", async () => {
    useMode("jev");
    const alice = bots[0]!;
    const bob = bots[1]!;
    const carol = makeBot({ id: "bot-3", name: "Carol", archived: true });
    const dave = makeBot({ id: "bot-4", name: "Dave", hostId: "remote-host" });
    const customThread: GroupChatThread = {
      ...baseThread,
      members: [
        { botId: "bot-4", agentId: "agent-4" },
        { botId: "bot-2", agentId: "agent-2" },
        { botId: "bot-1", agentId: "agent-1" },
        { botId: "bot-3", agentId: "agent-3" },
      ],
    };
    const entries: MemberEntry[] = [
      { member: { botId: "bot-3", agentId: "agent-3" }, bot: carol },
      { member: { botId: "bot-4", agentId: "agent-4" }, bot: dave },
      { member: { botId: "bot-1", agentId: "agent-1" }, bot: alice },
      { member: { botId: "bot-2", agentId: "agent-2" }, bot: bob },
    ];
    const candidates: JevRouteHistoryCandidate[] = [
      { role: "user", text: "question", at: 1, order: 1, stableId: "m-1" },
      { role: "assistant", text: "BOB-REPLY", at: 2, order: 2, stableId: null, botId: "bot-2" },
      { role: "assistant", text: "ALICE-REPLY", at: 3, order: 3, stableId: null, botId: "bot-1" },
      { role: "assistant", text: "HIDDEN-CAROL", at: 4, order: 4, stableId: null, botId: "bot-3" },
      { role: "assistant", text: "HIDDEN-DAVE", at: 5, order: 5, stableId: null, botId: "bot-4" },
    ];
    const { send } = await mountDelivery({
      thread: customThread,
      entries,
      bots: [alice, bob, carol, dave],
      localHostId: "local",
      routeCandidates: candidates,
    });
    await send("帮我看下发布");
    expect(jevCalls()).toHaveLength(1);
    expect(jevCalls()[0]!.input).toMatchObject({
      history: [
        { role: "user", text: "question" },
        { role: "assistant", text: "BOB-REPLY", option: "option_1" },
        { role: "assistant", text: "ALICE-REPLY", option: "option_2" },
      ],
    });
    expect(JSON.stringify(jevCalls()[0]!.input)).not.toContain("HIDDEN-");
  });

  it("applies a host mode switch to subsequent messages in an already open room", async () => {
    useMode("jev");
    const { send } = await mountDelivery();
    await send("帮我看下发布");
    expect(state.sends.map((entry) => entry.agentId)).toEqual(["agent-2"]);

    state.sends = [];
    state.rpcCalls = [];
    useMode("admin", true);
    await send("再来一条");
    expect(jevCalls()).toEqual([]);
    expect(state.sends.map((entry) => entry.agentId)).toEqual(["agent-1"]);
  });

  it("keeps single-candidate rooms, attachment-only messages and empty text local without calling Jev", async () => {
    const attachment: ComposerAttachment = { kind: "text", id: "file-1", name: "notes.txt", size: 2, text: "hi" };
    useMode("jev");
    const single = await mountDelivery({ thread: { ...baseThread, members: [{ botId: "bot-1", agentId: "agent-1" }] } });
    await single.send("帮我看下");
    expect(jevCalls()).toEqual([]);
    expect(state.sends.map((entry) => entry.agentId)).toEqual(["agent-1"]);

    await act(async () => root!.unmount());
    root = undefined;
    state.sends = [];
    state.rpcCalls = [];
    const noText = await mountDelivery();
    await noText.send("", { attachments: [attachment] });
    expect(jevCalls()).toEqual([]);
    expect(state.sends.map((entry) => entry.agentId)).toEqual(["agent-1"]);

    await act(async () => root!.unmount());
    root = undefined;
    state.sends = [];
    state.rpcCalls = [];
    useMode("admin", true);
    const adminAttachment = await mountDelivery();
    await adminAttachment.send("", { attachments: [attachment] });
    expect(jevCalls()).toEqual([]);
    expect(state.sends.map((entry) => entry.agentId)).toEqual(["agent-1"]);
  });

  it("falls back to the owner when Jev is low confidence, fails or picks a non-member", async () => {
    useMode("jev");
    const { send } = await mountDelivery();
    state.jevResult = { ok: false, reason: "low-confidence" };
    await send("帮我看下");
    expect(state.sends.map((entry) => entry.agentId)).toEqual(["agent-1"]);

    state.sends = [];
    state.jevResult = { ok: true, botId: "bot-gone", confidence: 0.99 };
    await send("再看下");
    expect(state.sends.map((entry) => entry.agentId)).toEqual(["agent-1"]);

    state.sends = [];
    state.jevError = new Error("offline");
    await send("请看下这个");
    expect(state.sends.map((entry) => entry.agentId)).toEqual(["agent-1"]);
  });

  it("falls back to the owner without calling Jev when the host mode read fails", async () => {
    useMode("jev");
    state.statusError = new Error("offline");
    const { send } = await mountDelivery();
    await send("帮我看下发布");
    expect(statusCalls()).toHaveLength(1);
    expect(jevCalls()).toEqual([]);
    expect(state.sends.map((entry) => entry.agentId)).toEqual(["agent-1"]);
  });

  it("never reads routing policy or reroutes mentions, @everyone, task topics, retries, fixed targets or steering", async () => {
    useMode("jev");
    const { send } = await mountDelivery();
    await send("@Bob 帮我看下");
    expect(jevCalls()).toEqual([]);
    expect(statusCalls()).toEqual([]);
    expect(state.sends.map((entry) => entry.agentId)).toEqual(["agent-2"]);

    state.sends = [];
    await send("@everyone 帮我看下");
    expect(jevCalls()).toEqual([]);
    expect(statusCalls()).toEqual([]);
    expect(state.sends.map((entry) => entry.agentId)).toEqual(["agent-1", "agent-2"]);

    state.sends = [];
    await send("帮我看下", { targets: ["bot-2"] });
    expect(jevCalls()).toEqual([]);
    expect(statusCalls()).toEqual([]);
    expect(state.sends.map((entry) => entry.agentId)).toEqual(["agent-2"]);

    state.sends = [];
    await send("帮我看下", { retry: true, targets: ["bot-2"] });
    expect(jevCalls()).toEqual([]);
    expect(statusCalls()).toEqual([]);
    expect(state.sends.map((entry) => entry.agentId)).toEqual(["agent-2"]);

    state.sends = [];
    await send("帮我看下", { behavior: "steer" });
    expect(jevCalls()).toEqual([]);
    expect(statusCalls()).toEqual([]);
    expect(state.sends.map((entry) => entry.agentId)).toEqual(["agent-1"]);

    await act(async () => root!.unmount());
    root = undefined;
    state.sends = [];
    const taskThread = { ...baseThread, taskId: "task-1", members: [{ botId: "bot-1", agentId: "agent-1" }] };
    const taskSend = await mountDelivery({ thread: taskThread });
    await taskSend.send("帮我看下");
    expect(jevCalls()).toEqual([]);
    expect(statusCalls()).toEqual([]);
    expect(state.sends.map((entry) => entry.agentId)).toEqual(["agent-1"]);
  });

  it("reuses the last delivery target and a valid quote author for Jev follow-ups, while AdminBot keeps the owner", async () => {
    useMode("jev");
    const { send } = await mountDelivery({ lastDeliveryBotId: "bot-2" });
    await send("再跑一次");
    expect(jevCalls()).toEqual([]);
    expect(state.sends.map((entry) => entry.agentId)).toEqual(["agent-2"]);
    expect(state.toastShow).toHaveBeenCalledWith("Routed to Bob");

    state.sends = [];
    await send("这个呢", { quote: { text: "Bob 的回复", role: "assistant", botId: "bot-2" } });
    expect(jevCalls()).toEqual([]);
    expect(state.sends.map((entry) => entry.agentId)).toEqual(["agent-2"]);

    await act(async () => root!.unmount());
    root = undefined;
    state.sends = [];
    const quoted = await mountDelivery({ lastDeliveryBotId: "bot-1" });
    await quoted.send("这个呢", { quote: { text: "Bob 的回复", role: "assistant", botId: "bot-2" } });
    expect(jevCalls()).toEqual([]);
    expect(state.sends.map((entry) => entry.agentId)).toEqual(["agent-2"]);

    await act(async () => root!.unmount());
    root = undefined;
    state.sends = [];
    const unknownQuote = await mountDelivery({ lastDeliveryBotId: "bot-2" });
    await unknownQuote.send("这个呢", { quote: { text: "某人的回复", role: "assistant", botId: "bot-gone" } });
    expect(jevCalls()).toEqual([]);
    expect(state.sends.map((entry) => entry.agentId)).toEqual(["agent-1"]);

    await act(async () => root!.unmount());
    root = undefined;
    state.sends = [];
    state.rpcCalls = [];
    useMode("admin", true);
    const adminFollowUp = await mountDelivery({ lastDeliveryBotId: "bot-2" });
    await adminFollowUp.send("这个呢", { quote: { text: "Bob 的回复", role: "assistant", botId: "bot-2" } });
    expect(jevCalls()).toEqual([]);
    expect(state.sends.map((entry) => entry.agentId)).toEqual(["agent-1"]);
  });

  it("prefers a pending recipient, then the latest actual replier, and sends clear topic changes to Jev", async () => {
    useMode("jev");
    const pending = await mountDelivery({ lastDeliveryBotId: "bot-2", lastReplyBotId: "bot-1", pendingDeliveryBotId: "bot-2" });
    await pending.send("继续");
    expect(jevCalls()).toEqual([]);
    expect(state.sends.map((entry) => entry.agentId)).toEqual(["agent-2"]);

    await act(async () => root!.unmount());
    root = undefined;
    state.sends = [];
    state.rpcCalls = [];
    const replied = await mountDelivery({ lastDeliveryBotId: "bot-1", lastReplyBotId: "bot-2", pendingDeliveryBotId: null });
    await replied.send("你 reload 了没有？");
    expect(jevCalls()).toEqual([]);
    expect(state.sends.map((entry) => entry.agentId)).toEqual(["agent-2"]);

    await act(async () => root!.unmount());
    root = undefined;
    state.sends = [];
    state.rpcCalls = [];
    const switched = await mountDelivery({ lastDeliveryBotId: "bot-1", lastReplyBotId: "bot-2", pendingDeliveryBotId: null });
    await switched.send("换个话题，帮我查下发布");
    expect(jevCalls()).toHaveLength(1);
    expect(state.sends.map((entry) => entry.agentId)).toEqual(["agent-2"]);

    state.sends = [];
    state.rpcCalls = [];
    await switched.send("为什么");
    expect(jevCalls()).toHaveLength(1);
    expect(state.sends.map((entry) => entry.agentId)).toEqual(["agent-2"]);
  });

  it("covers the Stop window before the first routing read with all members", async () => {
    useMode("jev");
    let release!: () => void;
    state.statusGate = new Promise<void>((resolve) => { release = resolve; });
    const { send, submittingTargetsRef } = await mountDelivery();
    const pending = send("帮我看下发布");
    await act(async () => { await Promise.resolve(); });
    expect([...submittingTargetsRef.current].sort()).toEqual(["bot-1", "bot-2"]);
    release();
    await act(async () => { await pending; });
    expect(jevCalls()).toHaveLength(1);
    expect(state.sends.map((entry) => entry.agentId)).toEqual(["agent-2"]);
  });

  it("discards an old Jev pick when the host switches back to AdminBot while waiting", async () => {
    useMode("jev");
    let release!: () => void;
    state.jevGate = new Promise<void>((resolve) => { release = resolve; });
    const { send } = await mountDelivery();
    const pending = send("帮我看下发布");
    await act(async () => { await Promise.resolve(); });
    expect(jevCalls()).toHaveLength(1);
    state.mode = "admin";
    release();
    await act(async () => { await pending; });
    expect(state.sends.map((entry) => entry.agentId)).toEqual(["agent-1"]);
    expect(state.toastShow).not.toHaveBeenCalledWith("Routed to Bob");
    expect(statusCalls()).toHaveLength(2);
  });

  it("ignores a concurrent duplicate submission while routing is in flight", async () => {
    useMode("jev");
    const { send } = await mountDelivery();
    let release!: () => void;
    state.jevGate = new Promise<void>((resolve) => { release = resolve; });
    const first = send("帮我看下");
    await act(async () => { await Promise.resolve(); });
    const second = await send("帮我看下");
    expect(second.ok).toBe(false);
    expect(jevCalls()).toHaveLength(1);
    release();
    await act(async () => { await first; });
    expect(jevCalls()).toHaveLength(1);
    expect(state.sends).toHaveLength(1);
  });

  it("does not forward to a second member when the chosen send fails", async () => {
    useMode("jev");
    const { send } = await mountDelivery();
    state.failAgentId = "agent-2";
    const result = await send("帮我看下");
    expect(jevCalls()).toHaveLength(1);
    expect(state.sends).toEqual([]);
    expect(result.delivered).toBe(0);
    expect(result.failed).toEqual(["bot-2"]);
  });

  it("falls back to an available owner only for a known-invalid pick and keeps uncertain targets", async () => {
    useMode("jev");
    const availableOwner = new Map<string, RoomAgentAvailability>([["bot-1", "available"], ["bot-2", "invalid"]]);
    const fallback = await mountDelivery({ agentStates: availableOwner });
    await fallback.send("帮我看下发布");
    expect(jevCalls()).toHaveLength(1);
    expect(state.sends.map((entry) => entry.agentId)).toEqual(["agent-1"]);
    expect(state.toastShow).not.toHaveBeenCalledWith("Routed to Bob");

    await act(async () => root!.unmount());
    root = undefined;
    state.sends = [];
    state.toastShow.mockReset();
    const uncertain = await mountDelivery({ agentStates: new Map([["bot-1", "available"], ["bot-2", "unknown"]]) });
    await uncertain.send("帮我看下发布");
    expect(state.sends.map((entry) => entry.agentId)).toEqual(["agent-2"]);

    await act(async () => root!.unmount());
    root = undefined;
    state.sends = [];
    const doubleInvalid = await mountDelivery({ agentStates: new Map([["bot-1", "invalid"], ["bot-2", "invalid"]]) });
    const blocked = await doubleInvalid.send("帮我看下发布");
    expect(state.sends).toEqual([]);
    expect(blocked.ok).toBe(false);

    await act(async () => root!.unmount());
    root = undefined;
    state.sends = [];
    const unknownOwner = await mountDelivery({ agentStates: new Map([["bot-1", "unknown"], ["bot-2", "invalid"]]) });
    const failed = await unknownOwner.send("帮我看下发布");
    expect(state.sends).toEqual([]);
    expect(failed.ok).toBe(false);
  });

  it("confirms the real recipient once after delivery without blocking on debug failures", async () => {
    useMode("jev");
    state.jevResult = { ok: true, botId: "bot-2", confidence: 0.95, traceId: "trace_12345678" };
    const { send } = await mountDelivery();
    const result = await send("帮我看下发布");
    await flushConfirm();
    expect(result.targets).toEqual(["bot-2"]);
    expect(state.sends.map((entry) => entry.agentId)).toEqual(["agent-2"]);
    const sentMessageId = (state.sends[0]!.options as { messageId?: string }).messageId;
    expect(confirmRequests()).toEqual([{
      traceId: "trace_12345678",
      roomId: "room-1",
      threadId: "thread-1",
      clientMessageId: sentMessageId,
      recipientBotId: "bot-2",
    }]);

    state.sends = [];
    state.confirmError = new Error("debug confirm offline");
    state.jevResult = { ok: true, botId: "bot-2", confidence: 0.95, traceId: "trace_failure_1" };
    const withFailure = await send("再看下发布");
    await flushConfirm();
    expect(withFailure.targets).toEqual(["bot-2"]);
    expect(state.sends.map((entry) => entry.agentId)).toEqual(["agent-2"]);
    expect(state.toastError).not.toHaveBeenCalled();
  });

  it("confirms the actual owner when the Jev pick is invalid and confirms queued acceptance once", async () => {
    useMode("jev");
    state.jevResult = { ok: true, botId: "bot-2", confidence: 0.95, traceId: "trace_fallback_1" };
    const invalid = await mountDelivery({ agentStates: new Map([["bot-1", "available"], ["bot-2", "invalid"]]) });
    await invalid.send("帮我看下发布");
    await flushConfirm();
    expect(state.sends.map((entry) => entry.agentId)).toEqual(["agent-1"]);
    expect(confirmRequests().map((entry) => entry.recipientBotId)).toEqual(["bot-1"]);

    await act(async () => root!.unmount());
    root = undefined;
    state.sends = [];
    state.confirmCalls = [];
    state.rpcCalls = [];
    state.jevResult = { ok: true, botId: "bot-2", confidence: 0.95, traceId: "trace_queue_1" };
    const queued = await mountDelivery({ cannotSend: (botId) => botId === "bot-2" });
    const result = await queued.send("帮我看下发布");
    await flushConfirm();
    expect(result.deferred).toEqual(["bot-2"]);
    expect(state.sends).toEqual([]);
    expect(confirmRequests().map((entry) => entry.recipientBotId)).toEqual(["bot-2"]);

    await queued.send("帮我看下发布", { retry: true, targets: ["bot-2"] });
    await flushConfirm();
    expect(confirmRequests()).toHaveLength(1);
    expect(jevCalls()).toHaveLength(1);
  });

  it("does not confirm when Jev was not called or the send failed", async () => {
    useMode("jev");
    state.jevResult = { ok: true, botId: "bot-2", confidence: 0.95 };
    const withoutTrace = await mountDelivery();
    await withoutTrace.send("帮我看下发布");
    await flushConfirm();
    expect(confirmRequests()).toEqual([]);

    await act(async () => root!.unmount());
    root = undefined;
    state.sends = [];
    state.rpcCalls = [];
    state.jevResult = { ok: true, botId: "bot-2", confidence: 0.95, traceId: "trace_failed_send" };
    state.failAgentId = "agent-2";
    const failed = await mountDelivery();
    const result = await failed.send("帮我看下发布");
    await flushConfirm();
    expect(result.failed).toEqual(["bot-2"]);
    expect(confirmRequests()).toEqual([]);
  });

  it("keeps the client message id and rendered prompts when retrying a determined target without another Jev call", async () => {
    useMode("jev");
    state.jevResult = { ok: true, botId: "bot-2", confidence: 0.95, traceId: "trace_fixed_1" };
    const { send } = await mountDelivery();
    state.failAgentId = "agent-2";
    const failed = await send("帮我看下发布", { messageId: "msg-fixed-1" });
    expect(failed.failed).toEqual(["bot-2"]);
    expect(failed.targets).toEqual(["bot-2"]);
    expect(failed.messageId).toBe("msg-fixed-1");
    expect(jevCalls()).toHaveLength(1);
    const prompt = failed.prompts["bot-2"]!;
    expect(prompt).toContain("帮我看下发布");

    state.failAgentId = null;
    const retried = await send("帮我看下发布", {
      messageId: "msg-fixed-1", retry: true, targets: ["bot-2"], prompts: { "bot-2": prompt },
    });
    expect(retried.failed).toEqual([]);
    expect(retried.targets).toEqual(["bot-2"]);
    expect(jevCalls()).toHaveLength(1);
    expect(state.sends).toHaveLength(1);
    expect(state.sends[0]!.agentId).toBe("agent-2");
    expect(state.sends[0]!.prompt).toBe(prompt);
    expect(state.sends[0]!.options).toMatchObject({ messageId: "msg-fixed-1", activeTurnBehavior: "queue" });
  });
});
