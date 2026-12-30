import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BOT_LABEL, GROUP_CHAT_LABEL, GROUP_THREAD_LABEL } from "../shared/bot";
import {
  GROUP_MESSAGE_MARKER, GROUP_PEER_MARKER, groupPrompt, parseRelayMessageId,
  relayBlockReason, relayChainStep, relayMessageId, type GroupRelayChain,
} from "../shared/group-chat";
import { fakeHost, makeBot } from "./helpers";

const startChatMock = vi.hoisted(() => vi.fn(async (_host: unknown, _relay: unknown, bot: { id: string }, _input?: { clientMessageId?: string; prompt: string }) => "started-" + bot.id));
vi.mock("../server/chats", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../server/chats")>();
  return { ...actual, startChat: startChatMock };
});

let home: string;
let roomSeq = 0;
const previousHome = process.env.PASEO_HOME;
beforeEach(async () => { home = await mkdtemp(join(tmpdir(), "paseo-forwarding-")); process.env.PASEO_HOME = home; startChatMock.mockClear(); });
afterEach(async () => { if (previousHome === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = previousHome; await rm(home, { recursive: true, force: true }); });

const at = "2026-12-02T00:00:00.000Z";

interface Item { type: string; text?: string; name?: string; messageId?: string; clientMessageId?: string }
interface Entry { turnId?: string; seqStart: number; item: Item }
interface Sent { agentId: string; text: string; messageId: string; activeTurnBehavior?: string }

async function harness(options: { roomId?: string; bots?: { id: string; name: string }[]; noAgent?: string[]; failSend?: string[] } = {}) {
  const { turnEnded } = await import("../server/activity");
  const { MemoryJournal } = await import("../server/journal");
  const specs = options.bots ?? [
    { id: "bot-lead", name: "Lead" },
    { id: "bot-review", name: "Reviewer" },
    { id: "bot-new", name: "Newbie" },
    { id: "bot-ann", name: "Ann" },
    { id: "bot-ben", name: "Ben" },
  ];
  const bots = specs.map((spec) => makeBot({ id: spec.id, name: spec.name }));
  const roomId = options.roomId ?? `room-${++roomSeq}`;
  const agentIdOf = (botId: string) => `agent-${botId.replace(/^bot-/, "")}`;
  const thread = {
    id: `${roomId}-thread`, title: "Main",
    members: bots.map((bot) => ({ botId: bot.id, agentId: (options.noAgent ?? []).includes(bot.id) ? null : agentIdOf(bot.id) })),
    createdAt: at, updatedAt: at,
  };
  const host = fakeHost(bots);
  const values = (await host.values())!;
  values.groupChats = [{ id: roomId, name: "Team", groupId: null, members: bots.map((bot) => ({ botId: bot.id })), threads: [thread], createdAt: at, updatedAt: at }];
  const timelines = new Map<string, Entry[]>();
  const sent: Sent[] = [];
  const notices: Array<{ agentId: string; item: Record<string, unknown> }> = [];
  const failSend = new Set(options.failSend ?? []);
  const agentToBot = new Map(thread.members.flatMap((member) => member.agentId ? [[member.agentId, member.botId] as const] : []));
  host.chatOf = async (agentId: string) => {
    const botId = agentToBot.get(agentId);
    return botId ? { botId, title: "Team", routineId: null, labels: {} } : null;
  };
  host.attach({
    agents: {
      list: async () => ({ entries: [] }),
      ref: (id: string) => ({
        refresh: async () => {
          const botId = id.startsWith("started-") ? id.slice("started-".length) : (agentToBot.get(id) ?? null);
          if (!botId) return null;
          return { agent: { id, status: "idle", labels: { [BOT_LABEL]: botId, [GROUP_CHAT_LABEL]: roomId, [GROUP_THREAD_LABEL]: thread.id }, archivedAt: null, metadata: {}, pendingPermissions: [], title: null, lastError: null } };
        },
        send: async (text: string, sendOptions: { messageId?: string; activeTurnBehavior?: string }) => {
          if (failSend.has(id)) { failSend.delete(id); throw new Error("offline"); }
          sent.push({ agentId: id, text, messageId: sendOptions.messageId ?? "", activeTurnBehavior: sendOptions.activeTurnBehavior });
        },
        setMetadata: async () => {},
        timeline: {
          refetch: async (req: { direction?: string; cursor?: { seq: number }; limit?: number; wholeTurns?: boolean }) => {
            const list = timelines.get(id) ?? [];
            const limit = req.limit ?? 40;
            let selected: Entry[];
            if (req.wholeTurns) {
              let anchor: Entry | undefined;
              if (req.direction === "before") {
                const prior = list.filter((entry) => entry.seqStart < (req.cursor?.seq ?? 0));
                anchor = prior[prior.length - 1];
              } else {
                anchor = list[list.length - 1];
              }
              if (anchor && typeof anchor.turnId === "string") selected = list.filter((entry) => entry.turnId === anchor!.turnId);
              else selected = anchor ? [anchor] : [];
            } else if (req.direction === "before") {
              selected = list.filter((entry) => entry.seqStart < (req.cursor?.seq ?? 0)).slice(-limit);
            } else {
              selected = list.slice(-limit);
            }
            const cursor = (entry: Entry | undefined) => entry ? { epoch: "e1", seq: entry.seqStart } : null;
            return {
              entries: selected, startCursor: cursor(selected[0]), endCursor: cursor(selected.at(-1)),
              hasOlder: selected.length > 0 && list.length > 0 && selected[0]!.seqStart > list[0]!.seqStart,
              hasNewer: false, epoch: "e1", error: null, reset: false, staleCursor: false, gap: false, agent: null,
            };
          },
          append: async (item: Record<string, unknown>) => { notices.push({ agentId: id, item }); },
        },
      }),
    },
  } as never);
  let seq = 0;
  const setTimeline = (agentId: string, entries: Array<{ turnId: string; item: Item }>) => {
    timelines.set(agentId, entries.map((entry) => ({ ...entry, seqStart: ++seq })));
  };
  const humanPrompt = (text: string) => `${GROUP_MESSAGE_MARKER}\n\n${text}`;
  const deliver = (agentId: string, turnId: string, reply: string, input: { prompt?: string; messageId?: string; providerMessageId?: string } = {}) => {
    setTimeline(agentId, [
      { turnId, item: { type: "user_message", text: input.prompt ?? humanPrompt("请处理"), messageId: input.providerMessageId ?? input.messageId, clientMessageId: input.messageId } },
      { turnId, item: { type: "assistant_message", text: reply } },
    ]);
  };
  const lastSentTo = (agentId: string) => [...sent].reverse().find((entry) => entry.agentId === agentId);
  const deliverSent = (agentId: string, turnId: string, reply: string) => {
    const last = lastSentTo(agentId);
    if (!last) throw new Error("no relay sent to " + agentId);
    deliver(agentId, turnId, reply, { prompt: last.text, messageId: last.messageId, providerMessageId: "provider-" + turnId });
  };
  const end = async (agentId: string, turnId: string | null) => {
    await turnEnded(host, new MemoryJournal(), { finished: async () => {} }, {
      agent: { id: agentId, title: null }, turnId, outcome: { kind: "completed" },
    }, {} as never);
  };
  return { host, values, thread, bots, sent, notices, setTimeline, deliver, deliverSent, lastSentTo, end, agentIdOf, roomId, humanPrompt };
}

describe("group relay chain", () => {
  it("allows a member's seventh turn and blocks the next one", () => {
    const chain: GroupRelayChain = {
      chain: "human:review", room: "room-1", source: "agent-lead", turn: "lead-turn",
      target: "bot-review", depth: 1, returns: 0, visits: { "bot-review": 6 }, last: "bot-lead",
    };
    expect(relayBlockReason(chain, "bot-review")).toBeNull();
    const next = relayChainStep(chain, { source: "agent-review", turn: "review-turn", target: "bot-lead", authorBotId: "bot-review" });
    expect(next.visits["bot-review"]).toBe(7);
    expect(parseRelayMessageId(relayMessageId(next))).toEqual(next);
    expect(relayBlockReason(next, "bot-review")).toBe("visits");
    expect(relayBlockReason(next, "bot-review", { relayMaxVisits: 10 })).toBeNull();
    expect(relayBlockReason(next, "bot-review", { relayMaxVisits: 0 })).toBeNull();
    expect(relayBlockReason(next, "bot-review", { relayMaxDepth: 0 })).toBe("visits");
    expect(relayBlockReason({ ...next, returns: 2, visits: {} }, "bot-review", { relayMaxDepth: 0 })).toBe("returns");
    expect(relayBlockReason({ ...next, returns: 2, visits: {} }, "bot-review", { relayMaxReturns: 0 })).toBeNull();
    expect(relayBlockReason(next, "bot-review", { relayMaxReturns: 0 })).toBe("visits");
    expect(relayBlockReason({ ...next, depth: 6 }, "bot-other", { relayMaxReturns: 0 })).toBe("depth");
  });

  it("delivers the real multi-role delegation chain and stops at the return limit with visible feedback", async () => {
    const h = await harness({
      bots: [
        { id: "bot-lead", name: "Lead" },
        { id: "bot-review", name: "Reviewer" },
        { id: "bot-senior", name: "Senior" },
        { id: "bot-engineer", name: "Engineer" },
        { id: "bot-tester", name: "Tester" },
      ],
    });
    const lead = h.agentIdOf("bot-lead");
    const review = h.agentIdOf("bot-review");
    const senior = h.agentIdOf("bot-senior");
    const engineer = h.agentIdOf("bot-engineer");
    const tester = h.agentIdOf("bot-tester");
    h.deliver(lead, "t1", "@Reviewer 请 review");
    await h.end(lead, "t1");
    h.deliverSent(review, "t2", "@Lead 请转给资深");
    await h.end(review, "t2");
    h.deliverSent(lead, "t3", "@Senior 请跟进");
    await h.end(lead, "t3");
    h.deliverSent(senior, "t4", "@Engineer 你来处理");
    await h.end(senior, "t4");
    h.deliverSent(engineer, "t5", "@Tester 请测试");
    await h.end(engineer, "t5");
    expect(h.sent.map((entry) => entry.agentId)).toEqual([review, lead, senior, engineer, tester]);
    const chains = h.sent.map((entry) => parseRelayMessageId(entry.messageId)!);
    expect(chains.map((chain) => [chain.depth, chain.returns])).toEqual([[1, 0], [1, 1], [2, 1], [3, 1], [4, 1]]);
    expect(new Set(h.sent.map((entry) => entry.messageId)).size).toBe(5);

    h.deliverSent(tester, "t6", "@Lead 测试完成");
    await h.end(tester, "t6");
    expect(h.sent).toHaveLength(6);
    h.deliverSent(lead, "t7", "@Tester 请复测");
    await h.end(lead, "t7");
    expect(h.sent).toHaveLength(7);
    h.deliverSent(tester, "t8", "@Lead 复测完成");
    await h.end(tester, "t8");
    expect(h.sent).toHaveLength(7);
    expect(h.notices.at(-1)).toEqual(expect.objectContaining({
      agentId: tester,
      item: expect.objectContaining({ kind: "group-relay-stop", data: expect.objectContaining({ reason: "returns", targetName: "Lead" }) }),
    }));
  });

  it("stops an A↔B loop and a three-bot cycle within bounded relays", async () => {
    const ab = await harness({ roomId: "room-ab", bots: [{ id: "bot-ann", name: "Ann" }, { id: "bot-ben", name: "Ben" }] });
    const ann = ab.agentIdOf("bot-ann");
    const ben = ab.agentIdOf("bot-ben");
    ab.deliver(ann, "t1", "@Ben ping");
    await ab.end(ann, "t1");
    ab.deliverSent(ben, "t2", "@Ann pong");
    await ab.end(ben, "t2");
    ab.deliverSent(ann, "t3", "@Ben ping");
    await ab.end(ann, "t3");
    ab.deliverSent(ben, "t4", "@Ann pong");
    await ab.end(ben, "t4");
    expect(ab.sent.map((entry) => entry.agentId)).toEqual([ben, ann, ben]);
    expect(ab.notices.length).toBe(1);

    const abc = await harness({
      roomId: "room-abc",
      bots: [{ id: "bot-a", name: "Alpha" }, { id: "bot-b", name: "Beta" }, { id: "bot-c", name: "Gamma" }],
    });
    const a = abc.agentIdOf("bot-a");
    const b = abc.agentIdOf("bot-b");
    const c = abc.agentIdOf("bot-c");
    abc.deliver(a, "t1", "@Beta 开始");
    await abc.end(a, "t1");
    abc.deliverSent(b, "t2", "@Gamma 继续");
    await abc.end(b, "t2");
    abc.deliverSent(c, "t3", "@Alpha 继续");
    await abc.end(c, "t3");
    abc.deliverSent(a, "t4", "@Beta 继续");
    await abc.end(a, "t4");
    abc.deliverSent(b, "t5", "@Gamma 继续");
    await abc.end(b, "t5");
    abc.deliverSent(c, "t6", "@Alpha 继续");
    await abc.end(c, "t6");
    abc.deliverSent(a, "t7", "@Beta 继续");
    await abc.end(a, "t7");
    expect(abc.sent.map((entry) => entry.agentId)).toEqual([b, c, a, b, c, a]);
    expect(abc.notices.length).toBe(1);
  });

  it.each([
    { limit: undefined, sentSteps: 6 },
    { limit: 2, sentSteps: 2 },
    { limit: 8, sentSteps: 8 },
    { limit: 0, sentSteps: 9 },
  ])("relays $sentSteps delegation steps with a depth setting of $limit", async ({ limit, sentSteps }) => {
    const others = Array.from({ length: 10 }, (_, index) => ({ id: `bot-n${index + 1}`, name: `N${index + 1}` }));
    const h = await harness({ roomId: "room-depth", bots: [{ id: "bot-lead", name: "Lead" }, ...others] });
    h.values.relayMaxDepth = limit;
    const lead = h.agentIdOf("bot-lead");
    h.deliver(lead, "t1", "@N1 请跟进");
    await h.end(lead, "t1");
    for (let index = 1; index <= (limit === 0 ? sentSteps - 1 : sentSteps); index++) {
      const current = h.agentIdOf(`bot-n${index}`);
      h.deliverSent(current, `t-${index + 1}`, `@N${index + 1} 继续`);
      await h.end(current, `t-${index + 1}`);
    }
    const chains = h.sent.map(({ messageId }) => parseRelayMessageId(messageId)!);
    expect(chains.map(({ depth }) => depth)).toEqual(Array.from({ length: sentSteps }, (_, index) => index + 1));
    expect(new Set(chains.map(({ chain }) => chain)).size).toBe(1);
    if (limit === 0) {
      expect(h.notices).toHaveLength(0);
      h.values.relayMaxDepth = 2;
      const latest = h.agentIdOf(`bot-n${sentSteps}`);
      h.deliverSent(latest, "turn-after-limit-change", `@N${sentSteps + 1} 继续`);
      await h.end(latest, "turn-after-limit-change");
      expect(h.sent).toHaveLength(sentSteps);
    }
    expect(h.notices.at(-1)).toEqual(expect.objectContaining({
      item: expect.objectContaining({ data: expect.objectContaining({ reason: "depth", targetName: `N${sentSteps + 1}` }) }),
    }));
  });

  it("caps one reply's fan-out and reports it", async () => {
    const others = Array.from({ length: 5 }, (_, index) => ({ id: `bot-b${index + 1}`, name: `B${index + 1}` }));
    const h = await harness({ roomId: "room-fanout-one", bots: [{ id: "bot-lead", name: "Lead" }, ...others] });
    h.values.relayMaxDepth = 0;
    h.values.relayMaxReturns = 0;
    const lead = h.agentIdOf("bot-lead");
    h.deliver(lead, "t1", "@B1 @B2 @B3 @B4 @B5 都看");
    await h.end(lead, "t1");
    expect(h.sent).toHaveLength(3);
    expect(h.notices.at(-1)).toEqual(expect.objectContaining({
      item: expect.objectContaining({ data: expect.objectContaining({ reason: "fanout", targetName: null }) }),
    }));
  });

  it.each([
    { limit: undefined, visits: undefined, sent: 3, stop: "returns" },
    { limit: 1, visits: undefined, sent: 2, stop: "returns" },
    { limit: 3, visits: undefined, sent: 4, stop: "returns" },
    { limit: 0, visits: undefined, sent: 13, stop: "visits" },
    { limit: 0, visits: 10, sent: 19, stop: "visits" },
    { limit: 0, visits: 0, sent: 65, stop: null },
  ])("limits returns to $limit and visits to $visits with depth unlimited", async ({ limit, visits, sent, stop }) => {
    const h = await harness({ roomId: "room-returns", bots: [{ id: "bot-ann", name: "Ann" }, { id: "bot-ben", name: "Ben" }] });
    h.values.relayMaxDepth = 0;
    h.values.relayMaxReturns = limit;
    h.values.relayMaxVisits = visits;
    const ann = h.agentIdOf("bot-ann");
    const mention = (agentId: string) => agentId === ann ? "@Ben ping" : "@Ann ping";
    h.deliver(ann, "t1", "@Ben ping");
    await h.end(ann, "t1");
    const turns = stop === null ? sent - 1 : sent;
    for (let step = 1; step <= turns; step++) {
      expect(h.sent).toHaveLength(step);
      const current = h.sent.at(-1)!.agentId;
      const turnId = `turn-${step + 1}`;
      h.deliverSent(current, turnId, mention(current));
      await h.end(current, turnId);
    }
    const chains = h.sent.map(({ messageId }) => parseRelayMessageId(messageId)!);
    expect(chains.map(({ returns: count }) => count)).toEqual(Array.from({ length: sent }, (_, index) => index));
    expect(chains.every(({ depth }) => depth === 1)).toBe(true);
    expect(new Set(chains.map(({ chain }) => chain)).size).toBe(1);
    expect(h.notices).toHaveLength(stop ? 1 : 0);
    if (stop) {
      expect(h.notices.at(-1)).toEqual(expect.objectContaining({
        item: expect.objectContaining({ kind: "group-relay-stop", data: expect.objectContaining({ reason: stop }) }),
      }));
    }
    if (visits === 0) {
      expect(chains.at(-1)!.visits["bot-ann"]).toBe(33);
      h.values.relayMaxVisits = 7;
      const current = h.sent.at(-1)!.agentId;
      h.deliverSent(current, "turn-after-restoring-visits", mention(current));
      await h.end(current, "turn-after-restoring-visits");
      expect(h.sent).toHaveLength(sent);
      expect(h.notices.at(-1)?.item).toMatchObject({ kind: "group-relay-stop", data: { reason: "visits" } });
    }
    if (limit !== 0) {
      h.values.relayMaxReturns = 0;
      const current = h.sent.at(-1)!.agentId;
      h.deliverSent(current, "turn-after-settings-change", mention(current));
      await h.end(current, "turn-after-settings-change");
      expect(h.sent).toHaveLength(sent + 1);
      expect(parseRelayMessageId(h.sent.at(-1)!.messageId)?.returns).toBe(sent);
    }
  });

  it("reads a late turn by id across paginated turns instead of forwarding a newer turn", async () => {
    const h = await harness();
    const lead = h.agentIdOf("bot-lead");
    const review = h.agentIdOf("bot-review");
    h.setTimeline(lead, [
      { turnId: "turn-1", item: { type: "user_message", text: h.humanPrompt("old prompt"), messageId: "msg-old" } },
      { turnId: "turn-1", item: { type: "assistant_message", text: "@Reviewer 旧回复" } },
      { turnId: "turn-2", item: { type: "user_message", text: h.humanPrompt("new prompt"), messageId: "msg-new" } },
      { turnId: "turn-2", item: { type: "assistant_message", text: "@Reviewer 新回复" } },
    ]);
    await h.end(lead, "turn-1");
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.agentId).toBe(review);
    expect(h.sent[0]!.text).toContain("旧回复");
    expect(h.sent[0]!.text).not.toContain("新回复");
    expect(parseRelayMessageId(h.sent[0]!.messageId)?.turn).toContain("turn-1");
  });

  it("does not relay when the turn id is null, entries are untagged, or the turn is missing", async () => {
    const h = await harness();
    const lead = h.agentIdOf("bot-lead");
    h.deliver(lead, "turn-1", "@Reviewer 有回复");
    await h.end(lead, null);
    expect(h.sent).toHaveLength(0);

    h.setTimeline(lead, [{ turnId: undefined as unknown as string, item: { type: "user_message", text: h.humanPrompt("x") } }, { turnId: undefined as unknown as string, item: { type: "assistant_message", text: "@Reviewer 无 turnId" } }]);
    await h.end(lead, "turn-untagged");
    expect(h.sent).toHaveLength(0);

    h.deliver(lead, "turn-new", "@Reviewer 新回复");
    await h.end(lead, "turn-missing");
    expect(h.sent).toHaveLength(0);
  });

  it("prefers the plugin clientMessageId token over a provider message id", async () => {
    const h = await harness();
    const review = h.agentIdOf("bot-review");
    const newbie = h.agentIdOf("bot-new");
    const previous: GroupRelayChain = {
      chain: "human:r:origin", room: h.roomId, source: h.agentIdOf("bot-lead"), turn: "origin:1", target: "bot-review",
      depth: 1, returns: 0, visits: { "bot-lead": 1 }, last: "bot-lead",
    };
    const prompt = groupPrompt({ chat: h.values.groupChats![0]!, self: h.bots[1]!, bots: h.bots, history: [], text: "@Lead 请转给新成员", peer: "Lead" });
    expect(prompt).toContain(GROUP_PEER_MARKER);
    h.deliver(review, "t-review", "@Newbie 接手吧", { prompt, messageId: relayMessageId(previous), providerMessageId: "provider-own-id" });
    await h.end(review, "t-review");
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.agentId).toBe(newbie);
    const next = parseRelayMessageId(h.sent[0]!.messageId);
    expect(next).toEqual(expect.objectContaining({
      chain: previous.chain, depth: 2, target: "bot-new", source: review,
      visits: { "bot-lead": 1, "bot-review": 1 }, last: "bot-review",
    }));
  });

  it("keeps the relay token when a relayed body quotes both markers or nested peer text", async () => {
    const h = await harness();
    const review = h.agentIdOf("bot-review");
    const newbie = h.agentIdOf("bot-new");
    const previous: GroupRelayChain = {
      chain: "human:quote-origin", room: h.roomId, source: h.agentIdOf("bot-lead"), turn: "origin:1", target: "bot-review",
      depth: 1, returns: 0, visits: { "bot-lead": 1 }, last: "bot-lead",
    };
    const nested = `用户原话是 ${GROUP_MESSAGE_MARKER}\n\n以及嵌套的 ${GROUP_PEER_MARKER}\n\n群成员「Lead」@ 了你，下面是它刚在群里说的话：\n\n@Lead 请看`;
    const prompt = groupPrompt({ chat: h.values.groupChats![0]!, self: h.bots[1]!, bots: h.bots, history: [], text: nested, peer: "Lead" });
    h.deliver(review, "turn-quote", "@Newbie 继续处理", { prompt, messageId: relayMessageId(previous), providerMessageId: "provider-quote" });
    await h.end(review, "turn-quote");
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.agentId).toBe(newbie);
    const next = parseRelayMessageId(h.sent[0]!.messageId)!;
    expect(next.chain).toBe(previous.chain);
    expect(next.depth).toBe(2);
  });

  it("keeps a real human prompt quoting markers as a fresh chain", async () => {
    const h = await harness();
    const lead = h.agentIdOf("bot-lead");
    const newbie = h.agentIdOf("bot-new");
    const quoted = h.humanPrompt(`引用 ${GROUP_PEER_MARKER} 和 ${GROUP_MESSAGE_MARKER} 的普通用户文字`);
    h.deliver(lead, "turn-human-quote", "@Newbie 你来处理", { prompt: quoted });
    await h.end(lead, "turn-human-quote");
    expect(h.sent).toHaveLength(1);
    const next = parseRelayMessageId(h.sent[0]!.messageId)!;
    expect(next.chain).toContain("human:");
    expect(next.chain).toContain("turn-human-quote");
    expect(next.depth).toBe(1);
    expect(next.visits).toEqual({ "bot-lead": 1 });
  });

  it("uses the last user message in a steered turn to decide the chain", async () => {
    const h = await harness();
    const review = h.agentIdOf("bot-review");
    const token: GroupRelayChain = {
      chain: "human:r:steer-origin", room: h.roomId, source: h.agentIdOf("bot-lead"), turn: "origin:1", target: "bot-review",
      depth: 1, returns: 0, visits: { "bot-lead": 1 }, last: "bot-lead",
    };
    const relayed = groupPrompt({ chat: h.values.groupChats![0]!, self: h.bots[1]!, bots: h.bots, history: [], text: "@Lead 结论", peer: "Lead" });
    // A human steer after the relayed prompt starts a fresh chain.
    h.setTimeline(review, [
      { turnId: "t-human-last", item: { type: "user_message", text: relayed, clientMessageId: relayMessageId(token) } },
      { turnId: "t-human-last", item: { type: "user_message", text: h.humanPrompt("用户补充"), clientMessageId: "msg-human" } },
      { turnId: "t-human-last", item: { type: "assistant_message", text: "@Newbie 按用户的新要求处理" } },
    ]);
    await h.end(review, "t-human-last");
    expect(h.sent).toHaveLength(1);
    const fresh = parseRelayMessageId(h.sent[0]!.messageId)!;
    expect(fresh.depth).toBe(1);
    expect(fresh.chain).toContain("t-human-last");
    expect(fresh.visits).toEqual({ "bot-review": 1 });

    // A relayed steer after a human prompt continues that relay's chain.
    h.setTimeline(review, [
      { turnId: "t-relay-last", item: { type: "user_message", text: h.humanPrompt("用户最初"), clientMessageId: "msg-first" } },
      { turnId: "t-relay-last", item: { type: "user_message", text: relayed, clientMessageId: relayMessageId(token) } },
      { turnId: "t-relay-last", item: { type: "assistant_message", text: "@Newbie 按转发继续" } },
    ]);
    await h.end(review, "t-relay-last");
    expect(h.sent).toHaveLength(2);
    const continued = parseRelayMessageId(h.sent[1]!.messageId)!;
    expect(continued.chain).toBe(token.chain);
    expect(continued.depth).toBe(2);
  });

  it("reuses the same message id for a duplicate hook and retries only failed targets", async () => {
    const h = await harness({ failSend: ["agent-ann"] });
    const lead = h.agentIdOf("bot-lead");
    h.deliver(lead, "turn-dup", "@Ann @Ben 一起看");
    await h.end(lead, "turn-dup");
    expect(h.sent.map((entry) => entry.agentId)).toEqual(["agent-ben"]);
    await h.end(lead, "turn-dup");
    expect(h.sent.map((entry) => entry.agentId)).toEqual(["agent-ben", "agent-ann"]);
    const ann = parseRelayMessageId(h.sent[1]!.messageId)!;
    const ben = parseRelayMessageId(h.sent[0]!.messageId)!;
    expect(ann.target).toBe("bot-ann");
    expect(ben.target).toBe("bot-ben");
    expect(ann.source).toBe(lead);
    expect(ann.turn).toBe(ben.turn);
    expect(ann.chain).toBe(ben.chain);
    expect(h.sent[0]!.messageId).not.toBe(h.sent[1]!.messageId);
    expect(h.sent.every((entry) => entry.activeTurnBehavior === "steer")).toBe(true);
    await h.end(lead, "turn-dup");
    expect(h.sent).toHaveLength(2);
  });

  it("serializes concurrent duplicate hooks so a new member starts only once", async () => {
    const h = await harness({ noAgent: ["bot-new"] });
    const lead = h.agentIdOf("bot-lead");
    h.deliver(lead, "turn-lock", "@Newbie @Ann 一起看");
    await Promise.all([h.end(lead, "turn-lock"), h.end(lead, "turn-lock")]);
    expect(startChatMock).toHaveBeenCalledTimes(1);
    expect(h.sent.map((entry) => entry.agentId)).toEqual(["agent-ann"]);
  });

  it("gives different turns distinct message ids on the same bot path", async () => {
    const h = await harness();
    const lead = h.agentIdOf("bot-lead");
    h.deliver(lead, "turn-a", "@Ann 第一轮");
    await h.end(lead, "turn-a");
    h.deliver(lead, "turn-b", "@Ann 第二轮");
    await h.end(lead, "turn-b");
    expect(h.sent).toHaveLength(2);
    expect(h.sent[0]!.messageId).not.toBe(h.sent[1]!.messageId);
    expect(parseRelayMessageId(h.sent[0]!.messageId)?.chain).not.toBe(parseRelayMessageId(h.sent[1]!.messageId)?.chain);
  });

  it("relays concurrent out-of-order hooks for their own turns", async () => {
    const h = await harness();
    const lead = h.agentIdOf("bot-lead");
    const review = h.agentIdOf("bot-review");
    h.deliver(lead, "t-lead", "@Ann 来自 lead");
    h.deliver(review, "t-review", "@Ben 来自 review");
    await Promise.all([h.end(review, "t-review"), h.end(lead, "t-lead")]);
    expect(h.sent).toHaveLength(2);
    const byAgent = Object.fromEntries(h.sent.map((entry) => [entry.agentId, entry]));
    expect(byAgent["agent-ann"]!.text).toContain("来自 lead");
    expect(byAgent["agent-ben"]!.text).toContain("来自 review");
    expect(h.sent[0]!.messageId).not.toBe(h.sent[1]!.messageId);
  });

  it("passes the relay token as clientMessageId when starting a new member", async () => {
    const h = await harness({ noAgent: ["bot-new"] });
    const lead = h.agentIdOf("bot-lead");
    h.deliver(lead, "turn-start", "@Newbie 欢迎加入");
    await h.end(lead, "turn-start");
    expect(startChatMock).toHaveBeenCalledTimes(1);
    const input = startChatMock.mock.calls[0]![3]!;
    expect(input.prompt).toContain("群成员「Lead」@ 了你");
    expect(parseRelayMessageId(input.clientMessageId)).toEqual(expect.objectContaining({ target: "bot-new", depth: 1, source: lead }));
  });

  it("retries a failed new-member start with the same message id on the next hook", async () => {
    const h = await harness({ noAgent: ["bot-new"] });
    const lead = h.agentIdOf("bot-lead");
    h.deliver(lead, "turn-start-retry", "@Newbie 欢迎加入");
    startChatMock.mockRejectedValueOnce(new Error("start offline"));
    await h.end(lead, "turn-start-retry");
    expect(startChatMock).toHaveBeenCalledTimes(1);
    await h.end(lead, "turn-start-retry");
    expect(startChatMock).toHaveBeenCalledTimes(2);
    const first = startChatMock.mock.calls[0]![3] as { clientMessageId?: string };
    const second = startChatMock.mock.calls[1]![3] as { clientMessageId?: string };
    expect(first.clientMessageId).toBeTruthy();
    expect(second.clientMessageId).toBe(first.clientMessageId);
  });

  it("starts a fresh chain for a human turn after an exhausted chain", async () => {
    const h = await harness();
    const lead = h.agentIdOf("bot-lead");
    const review = h.agentIdOf("bot-review");
    const exhausted: GroupRelayChain = {
      chain: "human:r:old", room: h.roomId, source: lead, turn: "old", target: "bot-lead",
      depth: 2, returns: 2, visits: { "bot-lead": 2, "bot-review": 2 }, last: "bot-review",
    };
    const relayed = groupPrompt({ chat: h.values.groupChats![0]!, self: h.bots[0]!, bots: h.bots, history: [], text: "旧链", peer: "Reviewer" });
    h.setTimeline(lead, [
      { turnId: "t-old", item: { type: "user_message", text: relayed, clientMessageId: relayMessageId(exhausted) } },
      { turnId: "t-old", item: { type: "assistant_message", text: "@Reviewer 无法继续" } },
    ]);
    await h.end(lead, "t-old");
    expect(h.sent).toHaveLength(0);
    h.deliver(lead, "t-human", "@Newbie 用户刚让我重新安排");
    await h.end(lead, "t-human");
    expect(h.sent.map((entry) => entry.agentId)).toEqual([h.agentIdOf("bot-new")]);
    expect(parseRelayMessageId(h.sent[0]!.messageId)?.depth).toBe(1);
    expect(review).toBeTruthy();
  });

  it("evaluates every source chain of a batched turn and preserves merged constraints across round trips", async () => {
    const h = await harness();
    const lead = h.agentIdOf("bot-lead");
    const review = h.agentIdOf("bot-review");
    const room = h.values.groupChats![0]!;
    const prompt = (text: string) => groupPrompt({ chat: room, self: h.bots[0]!, bots: h.bots, history: [], text, peer: "Peer" });
    const chainA: GroupRelayChain = {
      chain: "human:a", room: h.roomId, source: h.agentIdOf("bot-ann"), turn: "origin-a", target: "bot-lead",
      depth: 4, returns: 1, visits: { "bot-ann": 2, "bot-a1": 2, "bot-a2": 1 }, last: "bot-lead",
    };
    const chainB: GroupRelayChain = {
      chain: "human:b", room: h.roomId, source: h.agentIdOf("bot-ben"), turn: "origin-b", target: "bot-lead",
      depth: 3, returns: 1, visits: { "bot-b1": 2, "bot-b2": 1 }, last: "bot-worker",
    };
    h.setTimeline(lead, [
      { turnId: "batch-merge", item: { type: "user_message", text: prompt("A"), clientMessageId: relayMessageId(chainA) } },
      { turnId: "batch-merge", item: { type: "user_message", text: prompt("B"), clientMessageId: relayMessageId(chainB) } },
      { turnId: "batch-merge", item: { type: "assistant_message", text: "@Reviewer 接手" } },
    ]);
    await h.end(lead, "batch-merge");
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.agentId).toBe(review);
    const merged = parseRelayMessageId(h.sent[0]!.messageId)!;
    expect(merged).toEqual(expect.objectContaining({
      chain: "human:a+human:b", depth: 5, returns: 1, last: "bot-lead", target: "bot-review",
    }));
    expect(merged.visits).toEqual({ "bot-ann": 2, "bot-a1": 2, "bot-a2": 1, "bot-b1": 2, "bot-b2": 1, "bot-lead": 1 });
    expect(Object.values(merged.visits).reduce((sum, count) => sum + count, 0)).toBeGreaterThan(merged.depth + merged.returns);

    h.setTimeline(review, [
      {
        turnId: "review-return",
        item: {
          type: "user_message",
          text: groupPrompt({ chat: room, self: h.bots[1]!, bots: h.bots, history: [], text: "@Lead 回报", peer: "Lead" }),
          clientMessageId: h.sent[0]!.messageId,
        },
      },
      { turnId: "review-return", item: { type: "assistant_message", text: "@Lead 回报" } },
    ]);
    await h.end(review, "review-return");
    expect(h.sent).toHaveLength(2);
    expect(h.sent[1]!.agentId).toBe(lead);
    const back = parseRelayMessageId(h.sent[1]!.messageId)!;
    expect(back).toEqual(expect.objectContaining({ depth: 5, returns: 2, last: "bot-review", target: "bot-lead" }));
    expect(back.visits).toEqual(expect.objectContaining({ "bot-ann": 2, "bot-b1": 2, "bot-lead": 1, "bot-review": 1 }));

    h.setTimeline(lead, [
      {
        turnId: "lead-again",
        item: {
          type: "user_message",
          text: groupPrompt({ chat: room, self: h.bots[0]!, bots: h.bots, history: [], text: "@Reviewer 再来", peer: "Reviewer" }),
          clientMessageId: h.sent[1]!.messageId,
        },
      },
      { turnId: "lead-again", item: { type: "assistant_message", text: "@Reviewer 再来" } },
    ]);
    await h.end(lead, "lead-again");
    expect(h.sent).toHaveLength(2);
    expect(h.notices.at(-1)).toEqual(expect.objectContaining({
      item: expect.objectContaining({ data: expect.objectContaining({ reason: "returns" }) }),
    }));
  });

  it("blocks a batched mention when any single source chain forbids it", async () => {
    const h = await harness();
    const lead = h.agentIdOf("bot-lead");
    const room = h.values.groupChats![0]!;
    const prompt = (text: string) => groupPrompt({ chat: room, self: h.bots[0]!, bots: h.bots, history: [], text, peer: "Peer" });
    const allowed: GroupRelayChain = {
      chain: "human:ok", room: h.roomId, source: lead, turn: "o1", target: "bot-lead",
      depth: 1, returns: 0, visits: { "bot-lead": 1 }, last: "bot-lead",
    };
    const returnsFull: GroupRelayChain = {
      chain: "human:ret", room: h.roomId, source: h.agentIdOf("bot-review"), turn: "o2", target: "bot-lead",
      depth: 2, returns: 2, visits: { "bot-review": 1, "bot-lead": 1 }, last: "bot-review",
    };
    const depthFull: GroupRelayChain = {
      chain: "human:dep", room: h.roomId, source: h.agentIdOf("bot-ann"), turn: "o3", target: "bot-lead",
      depth: 6, returns: 0, visits: { "bot-a": 2, "bot-b": 2, "bot-c": 2 }, last: "bot-worker",
    };
    h.setTimeline(lead, [
      { turnId: "batch-returns", item: { type: "user_message", text: prompt("ok"), clientMessageId: relayMessageId(allowed) } },
      { turnId: "batch-returns", item: { type: "user_message", text: prompt("ret"), clientMessageId: relayMessageId(returnsFull) } },
      { turnId: "batch-returns", item: { type: "assistant_message", text: "@Reviewer 看下" } },
    ]);
    await h.end(lead, "batch-returns");
    expect(h.sent).toHaveLength(0);
    expect(h.notices.at(-1)).toEqual(expect.objectContaining({
      item: expect.objectContaining({ data: expect.objectContaining({ reason: "returns", targetName: "Reviewer" }) }),
    }));

    h.setTimeline(lead, [
      { turnId: "batch-depth", item: { type: "user_message", text: prompt("ok"), clientMessageId: relayMessageId(allowed) } },
      { turnId: "batch-depth", item: { type: "user_message", text: prompt("dep"), clientMessageId: relayMessageId(depthFull) } },
      { turnId: "batch-depth", item: { type: "assistant_message", text: "@Reviewer 再看" } },
    ]);
    await h.end(lead, "batch-depth");
    expect(h.sent).toHaveLength(0);
    expect(h.notices.at(-1)).toEqual(expect.objectContaining({
      item: expect.objectContaining({ data: expect.objectContaining({ reason: "depth", targetName: "Reviewer" }) }),
    }));
  });

  it("starts a fresh human chain when a human steer follows batched peer prompts", async () => {
    const h = await harness();
    const lead = h.agentIdOf("bot-lead");
    const room = h.values.groupChats![0]!;
    const peer = (text: string) => groupPrompt({ chat: room, self: h.bots[0]!, bots: h.bots, history: [], text, peer: "Peer" });
    const a: GroupRelayChain = {
      chain: "human:old", room: h.roomId, source: lead, turn: "old", target: "bot-lead",
      depth: 4, returns: 1, visits: { "bot-lead": 2, "bot-review": 2 }, last: "bot-review",
    };
    const b: GroupRelayChain = { ...a, chain: "human:old2", turn: "old2", visits: { "bot-lead": 1, "bot-ann": 2 } };
    h.setTimeline(lead, [
      { turnId: "t-batched-human", item: { type: "user_message", text: peer("A"), clientMessageId: relayMessageId(a) } },
      { turnId: "t-batched-human", item: { type: "user_message", text: peer("B"), clientMessageId: relayMessageId(b) } },
      { turnId: "t-batched-human", item: { type: "user_message", text: h.humanPrompt("用户补充"), clientMessageId: "human-steer" } },
      { turnId: "t-batched-human", item: { type: "assistant_message", text: "@Newbie 按用户要求" } },
    ]);
    await h.end(lead, "t-batched-human");
    expect(h.sent).toHaveLength(1);
    const fresh = parseRelayMessageId(h.sent[0]!.messageId)!;
    expect(fresh.depth).toBe(1);
    expect(fresh.returns).toBe(0);
    expect(fresh.visits).toEqual({ "bot-lead": 1 });
    expect(fresh.chain).toContain("t-batched-human");
  });

  it("isolates per-turn relay budgets per host even with identical room and turn ids", async () => {
    const hosts = [
      await harness({ roomId: "shared-room" }),
      await harness({ roomId: "shared-room" }),
    ];
    for (const h of hosts) {
      const lead = h.agentIdOf("bot-lead");
      h.deliver(lead, "same-turn", "@Reviewer @Ann @Ben 一起看");
      await h.end(lead, "same-turn");
      expect(h.sent).toHaveLength(3);
    }
  });

  it("only merges peer chains after the last human steer", async () => {
    const h = await harness();
    const lead = h.agentIdOf("bot-lead");
    const room = h.values.groupChats![0]!;
    const prompt = (text: string) => groupPrompt({ chat: room, self: h.bots[0]!, bots: h.bots, history: [], text, peer: "Peer" });
    const stale: GroupRelayChain = {
      chain: "human:stale", room: h.roomId, source: h.agentIdOf("bot-ann"), turn: "stale", target: "bot-lead",
      depth: 6, returns: 0, visits: { "bot-a": 2, "bot-b": 2, "bot-c": 2 }, last: "bot-worker",
    };
    const current: GroupRelayChain = {
      chain: "human:current", room: h.roomId, source: h.agentIdOf("bot-review"), turn: "current", target: "bot-lead",
      depth: 1, returns: 0, visits: { "bot-review": 1 }, last: "bot-worker",
    };
    h.setTimeline(lead, [
      { turnId: "three-stage", item: { type: "user_message", text: prompt("A"), clientMessageId: relayMessageId(stale) } },
      { turnId: "three-stage", item: { type: "user_message", text: h.humanPrompt("用户重置"), clientMessageId: "human-reset" } },
      { turnId: "three-stage", item: { type: "user_message", text: prompt("B"), clientMessageId: relayMessageId(current) } },
      { turnId: "three-stage", item: { type: "assistant_message", text: "@Reviewer 继续" } },
    ]);
    await h.end(lead, "three-stage");
    expect(h.sent).toHaveLength(1);
    const next = parseRelayMessageId(h.sent[0]!.messageId)!;
    expect(next.chain).toBe("human:current");
    expect(next.depth).toBe(2);
    expect(next.visits).toEqual({ "bot-review": 1, "bot-lead": 1 });

    h.setTimeline(lead, [
      { turnId: "after-human", item: { type: "user_message", text: h.humanPrompt("先做"), clientMessageId: "human-start" } },
      { turnId: "after-human", item: { type: "user_message", text: prompt("A"), clientMessageId: relayMessageId(stale) } },
      { turnId: "after-human", item: { type: "user_message", text: prompt("B"), clientMessageId: relayMessageId(current) } },
      { turnId: "after-human", item: { type: "assistant_message", text: "@Reviewer 继续" } },
    ]);
    await h.end(lead, "after-human");
    expect(h.sent).toHaveLength(1);
    expect(h.notices.at(-1)).toEqual(expect.objectContaining({
      item: expect.objectContaining({ data: expect.objectContaining({ reason: "depth" }) }),
    }));
  });
});
