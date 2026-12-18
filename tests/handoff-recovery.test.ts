import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BOT_LABEL, GROUP_CHAT_LABEL, GROUP_THREAD_LABEL } from "../shared/bot";
import {
  ASKED_BY_LABEL, GROUP_HANDOFF_METADATA, HANDOFF_REQUEST_METADATA, groupHandoffRequests, type GroupHandoffPending,
} from "../shared/handoff";
import {
  groupPrompt, parseRelayMessageId, relayMessageId, type GroupRelayChain,
} from "../shared/group-chat";
import { handoffDeliveryHash, listGroupHandoffIntents, saveGroupHandoffIntent } from "../server/group-handoff";
import { HandoffNotifications } from "../server/handoff-notifications";
import { fakeHost, makeBot } from "./helpers";

interface Item {
  type: string;
  text?: string;
  name?: string;
  status?: string;
  messageId?: string;
  clientMessageId?: string;
  callId?: string;
  agentMessage?: { text?: string };
  detail?: { type?: string; text?: string };
}

interface Entry {
  turnId: string;
  seqStart: number;
  seqEnd: number;
  item: Item;
}

interface AgentState {
  id: string;
  name: string;
  status: string;
  labels: Record<string, string>;
  metadata: Record<string, unknown>;
  archivedAt: string | null;
  pendingPermissions: unknown[];
  activeTurn: { turnId: string } | null;
  deleted?: boolean;
}

const at = "2026-12-02T00:00:00.000Z";
let home: string;
let warn: ReturnType<typeof vi.spyOn>;
const previousHome = process.env.PASEO_HOME;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "paseo-handoff-recovery-"));
  process.env.PASEO_HOME = home;
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(async () => {
  warn.mockRestore();
  if (previousHome === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = previousHome;
  await rm(home, { recursive: true, force: true });
});

function fixture() {
  const lead = makeBot({ id: "bot-lead", name: "Lead" });
  const worker = makeBot({ id: "bot-worker", name: "Worker" });
  const review = makeBot({ id: "bot-review", name: "Reviewer" });
  const host = fakeHost([lead, worker, review]);
  return { lead, worker, review, host };
}

function chainFor(input: {
  requesterBotId: string;
  requesterAgentId: string;
  targetBotId?: string;
  target?: string;
  room?: string;
  depth?: number;
  returns?: number;
  visits?: Record<string, number>;
  last?: string;
  turn?: string;
  chain?: string;
}): GroupRelayChain {
  return {
    chain: input.chain ?? "human:room-1:origin",
    room: input.room ?? "room-1",
    source: input.requesterAgentId,
    turn: input.turn ?? "origin",
    target: input.target ?? input.targetBotId ?? "bot-worker",
    depth: input.depth ?? 1,
    returns: input.returns ?? 0,
    visits: input.visits ?? { [input.requesterBotId]: 1 },
    last: input.last ?? input.requesterBotId,
  };
}

async function makeHarness() {
  const { lead, worker, review, host } = fixture();
  const defaultThread = {
    id: "thread-1", title: "Main",
    members: [
      { botId: lead.id, agentId: "agent-lead" },
      { botId: worker.id, agentId: "agent-worker" },
      { botId: review.id, agentId: "agent-review" },
    ],
    createdAt: at, updatedAt: at,
  };
  const values = (await host.values())!;
  values.groupChats = [{
    id: "room-1", name: "Room", groupId: null,
    members: [{ botId: lead.id }, { botId: worker.id }, { botId: review.id }],
    threads: [defaultThread],
    createdAt: at, updatedAt: at,
  }];
  const agents = new Map<string, AgentState>();
  const labelsFor = (botId: string) => ({ [BOT_LABEL]: botId, [GROUP_CHAT_LABEL]: "room-1", [GROUP_THREAD_LABEL]: "thread-1" });
  agents.set("agent-lead", { id: "agent-lead", name: "Lead", status: "idle", labels: labelsFor(lead.id), metadata: {}, archivedAt: null, pendingPermissions: [], activeTurn: null });
  agents.set("agent-worker", { id: "agent-worker", name: "Worker", status: "idle", labels: labelsFor(worker.id), metadata: {}, archivedAt: null, pendingPermissions: [], activeTurn: null });
  agents.set("agent-review", { id: "agent-review", name: "Reviewer", status: "idle", labels: labelsFor(review.id), metadata: {}, archivedAt: null, pendingPermissions: [], activeTurn: null });

  const timelines = new Map<string, Entry[]>();
  let seq = 0;
  const setTurns = (agentId: string, turns: Array<{ turnId: string; items: Item[] }>) => {
    const entries: Entry[] = [];
    for (const turn of turns) {
      for (const item of turn.items) {
        seq += 1;
        entries.push({ turnId: turn.turnId, seqStart: seq, seqEnd: seq, item });
      }
    }
    timelines.set(agentId, entries);
  };
  const addTurn = (agentId: string, turnId: string, items: Item[]) => {
    const entries = timelines.get(agentId) ?? [];
    for (const item of items) {
      seq += 1;
      entries.push({ turnId, seqStart: seq, seqEnd: seq, item });
    }
    timelines.set(agentId, entries);
  };

  let timelineFail: ((agentId: string, options: Record<string, unknown>) => "throw" | "error" | null) | null = null;
  const timelineCalls: Array<{ agentId: string; options: Record<string, unknown> }> = [];
  const refreshHooks = new Map<string, (state: AgentState, call: number) => void | Promise<void>>();
  const refreshCalls = new Map<string, number>();
  const listCalls: Array<Record<string, unknown>> = [];
  let listFail: ((cursor: string | undefined) => boolean) | null = null;
  let sendFail: ((agentId: string, text: string) => unknown) | null = null;
  const sent: Array<{ agentId: string; text: string; options: Record<string, unknown> }> = [];

  const paseo = {
    agents: {
      list: async (options: { page?: { limit?: number; cursor?: string } }) => {
        listCalls.push(options as Record<string, unknown>);
        const cursor = options.page?.cursor;
        if (listFail?.(cursor)) throw new Error("list offline");
        const offset = cursor ? Number(cursor.replace("offset:", "")) : 0;
        const limit = Math.max(1, options.page?.limit ?? 200);
        const all = [...agents.values()];
        const page = all.slice(offset, offset + limit);
        const next = offset + page.length;
        const hasMore = next < all.length;
        return {
          requestId: "r",
          entries: page.map((agent) => ({
            agent: {
              id: agent.id, status: agent.status, labels: agent.labels, metadata: agent.metadata,
              archivedAt: agent.archivedAt, pendingPermissions: agent.pendingPermissions, activeTurn: agent.activeTurn,
            },
          })),
          pageInfo: { hasMore, nextCursor: hasMore ? `offset:${next}` : null, prevCursor: cursor ?? null },
        };
      },
      ref: (id: string) => ({
        refresh: async () => {
          const state = agents.get(id);
          if (!state || state.deleted) return null;
          const call = (refreshCalls.get(id) ?? 0) + 1;
          refreshCalls.set(id, call);
          await refreshHooks.get(id)?.(state, call);
          return {
            agent: {
              id: state.id, status: state.status, labels: { ...state.labels }, metadata: { ...state.metadata },
              archivedAt: state.archivedAt, pendingPermissions: [...state.pendingPermissions],
              activeTurn: state.activeTurn ? { ...state.activeTurn } : null, title: state.name,
            },
          };
        },
        send: async (text: string, options: Record<string, unknown>) => {
          const failure = sendFail?.(id, text);
          if (failure) throw failure;
          sent.push({ agentId: id, text, options });
        },
        setMetadata: async (patch: Record<string, unknown>) => {
          const state = agents.get(id);
          if (!state) return;
          for (const [key, value] of Object.entries(patch)) {
            if (value === null) delete state.metadata[key];
            else state.metadata[key] = value;
          }
        },
        timeline: {
          refetch: async (options: { direction?: string; cursor?: { epoch: string; seq: number }; limit?: number; wholeTurns?: boolean }) => {
            timelineCalls.push({ agentId: id, options: options as Record<string, unknown> });
            const failure = timelineFail?.(id, options as Record<string, unknown>);
            if (failure === "throw") throw new Error("timeline offline");
            if (failure === "error") return { entries: [], hasOlder: false, hasNewer: false, startCursor: null, endCursor: null, error: "timeline offline" };
            const entries = timelines.get(id) ?? [];
            const turns: Array<{ turnId: string; entries: Entry[] }> = [];
            for (const entry of entries) {
              const last = turns.at(-1);
              if (last && last.turnId === entry.turnId) last.entries.push(entry);
              else turns.push({ turnId: entry.turnId, entries: [entry] });
            }
            let selectedTurns: Array<{ turnId: string; entries: Entry[] }>;
            if (options.wholeTurns) {
              const limit = Math.max(1, options.limit ?? 1);
              if (options.direction === "before" && options.cursor) {
                const before = turns.filter((turn) => turn.entries[0]!.seqStart < options.cursor!.seq);
                selectedTurns = before.slice(-limit);
              } else {
                selectedTurns = turns.slice(-limit);
              }
            } else if (options.direction === "before" && options.cursor) {
              selectedTurns = [{ turnId: "raw", entries: entries.filter((entry) => entry.seqStart < options.cursor!.seq).slice(-(options.limit ?? 40)) }];
            } else {
              selectedTurns = [{ turnId: "raw", entries: entries.slice(-(options.limit ?? 40)) }];
            }
            const selected = selectedTurns.flatMap((turn) => turn.entries);
            const firstTurn = selectedTurns[0];
            const firstIndex = firstTurn ? turns.findIndex((turn) => turn.turnId === firstTurn.turnId) : -1;
            return {
              entries: selected,
              startCursor: selected[0] ? { epoch: "e1", seq: selected[0].seqStart } : null,
              endCursor: selected.at(-1) ? { epoch: "e1", seq: selected.at(-1)!.seqEnd } : null,
              hasOlder: firstIndex > 0,
              hasNewer: false, epoch: "e1", error: null, reset: false, staleCursor: false, gap: false,
            };
          },
          append: async () => {},
        },
      }),
    },
  } as never;
  host.attach(paseo);
  const dir = join(home, "notices");
  const setPending = (agentId: string, entries: GroupHandoffPending[]) => {
    const state = agents.get(agentId);
    if (!state) throw new Error("missing agent");
    state.metadata[GROUP_HANDOFF_METADATA] = JSON.stringify(entries);
  };
  const pendingOf = (agentId: string) => groupHandoffRequests(agents.get(agentId)!.labels, agents.get(agentId)!.metadata);
  return {
    host, values, agents, timelines, dir, paseo, sent, listCalls, timelineCalls, refreshCalls,
    setTurns, addTurn, setPending, pendingOf,
    failTimeline: (hook: typeof timelineFail) => { timelineFail = hook; },
    setRefreshHook: (agentId: string, hook: (state: AgentState, call: number) => void | Promise<void>) => refreshHooks.set(agentId, hook),
    clearRefreshHook: (agentId: string) => refreshHooks.delete(agentId),
    setListFail: (hook: typeof listFail) => { listFail = hook; },
    setSendFail: (hook: typeof sendFail) => { sendFail = hook; },
    notifications: () => new HandoffNotifications(host, dir),
  };
}

function pendingRequest(input: {
  requesterBotId: string;
  requesterAgentId: string;
  deliveryId?: string;
  groupId?: string;
  threadId?: string;
  request?: string;
  atTime?: string;
}): GroupHandoffPending {
  return {
    requesterBotId: input.requesterBotId,
    requesterAgentId: input.requesterAgentId,
    groupId: input.groupId ?? "room-1",
    threadId: input.threadId ?? "thread-1",
    request: input.request ?? "please check",
    ...(input.deliveryId ? { deliveryHash: handoffDeliveryHash(input.deliveryId) } : {}),
    at: input.atTime ?? new Date().toISOString(),
  };
}

function projected(deliveryId: string, text = "please check"): Item {
  return {
    type: "tool_call", name: "agent_message", status: "completed",
    callId: "paseo-agent-message:" + deliveryId,
    agentMessage: { text },
    detail: { type: "plain_text", text },
  };
}

function assistant(text: string): Item {
  return { type: "assistant_message", text };
}

describe("room handoff completion recovery", () => {
  it("finds a late turn.after through exact turn pagination instead of reading the newest turn", async () => {
    const h = await makeHarness();
    const chain = chainFor({ requesterBotId: "bot-lead", requesterAgentId: "agent-lead" });
    const deliveryId = relayMessageId(chain);
    h.setPending("agent-worker", [pendingRequest({ requesterBotId: "bot-lead", requesterAgentId: "agent-lead", deliveryId })]);
    h.setTurns("agent-worker", [
      { turnId: "turn-old", items: [projected(deliveryId), assistant("old reply")] },
      { turnId: "turn-new", items: [projected(relayMessageId(chainFor({ requesterBotId: "bot-review", requesterAgentId: "agent-review" }))), assistant("new reply")] },
    ]);
    const notifications = h.notifications();
    await notifications.finished({
      agent: { id: "agent-worker", metadata: h.agents.get("agent-worker")!.metadata },
      turnId: "turn-old", outcome: { kind: "completed" },
    }, h.paseo);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.agentId).toBe("agent-lead");
    expect(h.sent[0]!.text).toContain("old reply");
    expect(h.sent[0]!.text).not.toContain("new reply");
    expect(h.pendingOf("agent-worker")).toHaveLength(0);
    expect(h.timelineCalls.some((call) => call.options.direction === "before")).toBe(true);
    await notifications.stop();
  });

  it.each(["throw", "error"] as const)("persists a timeline %s failure and recovers after restart", async (failure) => {
    const h = await makeHarness();
    const chain = chainFor({ requesterBotId: "bot-lead", requesterAgentId: "agent-lead" });
    const deliveryId = relayMessageId(chain);
    h.setPending("agent-worker", [pendingRequest({ requesterBotId: "bot-lead", requesterAgentId: "agent-lead", deliveryId })]);
    h.setTurns("agent-worker", [{ turnId: "turn-1", items: [projected(deliveryId), assistant("recovered answer")] }]);
    let failed = false;
    h.failTimeline(() => {
      if (failed) return null;
      failed = true;
      return failure;
    });
    const first = h.notifications();
    await expect(first.finished({
      agent: { id: "agent-worker", metadata: h.agents.get("agent-worker")!.metadata },
      turnId: "turn-1", outcome: { kind: "completed" },
    }, h.paseo)).rejects.toThrow(/Couldn't read finished turn/);
    expect((await readdir(h.dir)).some((name) => name.startsWith("capture-"))).toBe(true);
    expect(h.sent).toHaveLength(0);
    await first.stop();

    const restarted = h.notifications();
    await restarted.retry();
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.text).toContain("recovered answer");
    expect((await readdir(h.dir)).some((name) => name.startsWith("capture-"))).toBe(false);
    expect(h.pendingOf("agent-worker")).toHaveLength(0);
    await restarted.stop();
  });

  it("recovers null-turn completions only from settled turns and never reports an active turn early", async () => {
    const h = await makeHarness();
    const leadChain = chainFor({ requesterBotId: "bot-lead", requesterAgentId: "agent-lead" });
    const reviewChain = chainFor({ requesterBotId: "bot-review", requesterAgentId: "agent-review" });
    const leadDelivery = relayMessageId(leadChain);
    const reviewDelivery = relayMessageId(reviewChain);
    h.setPending("agent-worker", [
      pendingRequest({ requesterBotId: "bot-lead", requesterAgentId: "agent-lead", deliveryId: leadDelivery }),
      pendingRequest({ requesterBotId: "bot-review", requesterAgentId: "agent-review", deliveryId: reviewDelivery }),
    ]);
    h.setTurns("agent-worker", [
      { turnId: "turn-settled", items: [projected(leadDelivery), assistant("older reply")] },
      { turnId: "turn-active", items: [projected(reviewDelivery)] },
    ]);
    const worker = h.agents.get("agent-worker")!;
    worker.status = "running";
    worker.activeTurn = { turnId: "turn-active" };
    const notifications = h.notifications();
    await expect(notifications.finished({
      agent: { id: "agent-worker", metadata: worker.metadata },
      turnId: null, outcome: { kind: "completed" },
    }, h.paseo)).rejects.toThrow(/Couldn't attribute/);
    // Only the settled turn was reported; the active turn stays pending.
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.text).toContain("older reply");
    expect(h.sent[0]!.text).toContain("whether its turn completed, failed, or was stopped is unknown");
    expect(h.pendingOf("agent-worker").map((entry) => entry.deliveryHash)).toEqual([handoffDeliveryHash(reviewDelivery)]);

    worker.status = "idle";
    worker.activeTurn = null;
    h.addTurn("agent-worker", "turn-active", [assistant("active reply")]);
    await notifications.retry();
    expect(h.sent).toHaveLength(2);
    expect(h.sent[1]!.text).toContain("active reply");
    expect(h.pendingOf("agent-worker")).toHaveLength(0);
    await notifications.stop();
  });

  it.each(["running", "permission"] as const)("rechecks activeTurn/status before sending a recovered %s reply", async (mode) => {
    const h = await makeHarness();
    const chain = chainFor({ requesterBotId: "bot-lead", requesterAgentId: "agent-lead" });
    const deliveryId = relayMessageId(chain);
    h.setPending("agent-worker", [pendingRequest({ requesterBotId: "bot-lead", requesterAgentId: "agent-lead", deliveryId })]);
    h.setTurns("agent-worker", [{ turnId: "turn-new", items: [projected(deliveryId), assistant("fresh reply")] }]);
    const worker = h.agents.get("agent-worker")!;
    h.setRefreshHook("agent-worker", (state, call) => {
      if (call !== 1) return;
      if (mode === "running") {
        state.status = "running";
        state.activeTurn = { turnId: "turn-new" };
      } else {
        state.pendingPermissions = [{ id: "perm-1" }];
      }
    });
    const notifications = h.notifications();
    await expect(notifications.finished({
      agent: { id: "agent-worker", metadata: worker.metadata },
      turnId: null, outcome: { kind: "completed" },
    }, h.paseo)).rejects.toThrow(/Couldn't attribute/);
    expect(h.sent).toHaveLength(0);
    expect(h.pendingOf("agent-worker")).toHaveLength(1);

    worker.status = "idle";
    worker.activeTurn = null;
    worker.pendingPermissions = [];
    h.clearRefreshHook("agent-worker");
    await notifications.retry();
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.text).toContain("fresh reply");
    expect(h.pendingOf("agent-worker")).toHaveLength(0);
    await notifications.stop();
  });

  it("continues scanning past eight turns across retries and restarts, including new turns and transient errors", async () => {
    const h = await makeHarness();
    const oldChain = chainFor({ requesterBotId: "bot-lead", requesterAgentId: "agent-lead", turn: "old" });
    const newChain = chainFor({ requesterBotId: "bot-review", requesterAgentId: "agent-review", turn: "new" });
    const oldDelivery = relayMessageId(oldChain);
    const newDelivery = relayMessageId(newChain);
    h.setTurns("agent-worker", [
      { turnId: "turn-1", items: [projected(oldDelivery), assistant("old deep reply")] },
      ...Array.from({ length: 10 }, (_, index) => ({ turnId: `turn-${index + 2}`, items: [assistant(`filler ${index + 2}`)] })),
    ]);
    h.setPending("agent-worker", [pendingRequest({ requesterBotId: "bot-lead", requesterAgentId: "agent-lead", deliveryId: oldDelivery })]);
    const first = h.notifications();
    await first.retry();
    expect(h.sent).toHaveLength(0);
    expect((await readdir(h.dir)).some((name) => name.startsWith("scan-"))).toBe(true);
    await first.stop();

    // Restart, add a new matching turn, and fail one older page once.
    const restarted = h.notifications();
    h.addTurn("agent-worker", "turn-13", [projected(newDelivery), assistant("new reply")]);
    h.setPending("agent-worker", [
      pendingRequest({ requesterBotId: "bot-lead", requesterAgentId: "agent-lead", deliveryId: oldDelivery }),
      pendingRequest({ requesterBotId: "bot-review", requesterAgentId: "agent-review", deliveryId: newDelivery }),
    ]);
    let failedOnce = false;
    h.failTimeline((_agentId, options) => {
      if (!failedOnce && options.direction === "before") { failedOnce = true; return "throw"; }
      return null;
    });
    await restarted.retry();
    expect(h.sent.map((entry) => entry.agentId)).toEqual(["agent-review"]);
    expect(h.sent[0]!.text).toContain("new reply");
    for (let step = 0; step < 6 && h.pendingOf("agent-worker").length > 0; step++) await restarted.retry();
    expect(h.sent.map((entry) => entry.agentId)).toContain("agent-lead");
    expect(h.sent.find((entry) => entry.agentId === "agent-lead")!.text).toContain("old deep reply");
    expect(h.pendingOf("agent-worker")).toHaveLength(0);
    expect((await readdir(h.dir)).some((name) => name.startsWith("scan-"))).toBe(false);
    await restarted.stop();
  });

  it("advances past 25 unresolved pending agents instead of starving the next page", async () => {
    const h = await makeHarness();
    const chain = chainFor({ requesterBotId: "bot-lead", requesterAgentId: "agent-lead" });
    const deliveryId = relayMessageId(chain);
    const base = h.agents.get("agent-worker")!;
    for (let index = 0; index < 25; index++) {
      const id = `agent-stale-${index}`;
      h.agents.set(id, {
        ...base, id, metadata: { [GROUP_HANDOFF_METADATA]: JSON.stringify([
          pendingRequest({ requesterBotId: "bot-lead", requesterAgentId: "agent-lead", deliveryId: relayMessageId(chainFor({ requesterBotId: "bot-lead", requesterAgentId: "agent-lead", turn: `stale-${index}` })) }),
        ]) },
      });
    }
    const targetId = "agent-late";
    h.agents.set(targetId, {
      ...base, id: targetId,
      metadata: { [GROUP_HANDOFF_METADATA]: JSON.stringify([
        pendingRequest({ requesterBotId: "bot-lead", requesterAgentId: "agent-lead", deliveryId }),
      ]) },
    });
    h.setTurns(targetId, [{ turnId: "late-turn", items: [projected(deliveryId), assistant("recovered 26")] }]);
    const notifications = h.notifications();
    await notifications.retry();
    expect(h.sent).toHaveLength(0);
    let failedPage = false;
    h.setListFail((cursor) => {
      if (cursor !== "offset:25" || failedPage) return false;
      failedPage = true;
      return true;
    });
    await notifications.retry();
    expect(h.sent).toHaveLength(0);
    h.setListFail(null);
    await notifications.retry();
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.agentId).toBe("agent-lead");
    expect(h.sent[0]!.text).toContain("recovered 26");
    expect(h.listCalls.some((call) => (call.page as { cursor?: string } | undefined)?.cursor === "offset:25")).toBe(true);
    await notifications.stop();
  });

  it("deduplicates concurrent duplicate completions and does not resend after restart", async () => {
    const h = await makeHarness();
    const chain = chainFor({ requesterBotId: "bot-lead", requesterAgentId: "agent-lead" });
    const deliveryId = relayMessageId(chain);
    h.setPending("agent-worker", [pendingRequest({ requesterBotId: "bot-lead", requesterAgentId: "agent-lead", deliveryId })]);
    h.setTurns("agent-worker", [{ turnId: "turn-concurrent", items: [projected(deliveryId), assistant("once only")] }]);
    const notifications = h.notifications();
    const event = {
      agent: { id: "agent-worker", metadata: h.agents.get("agent-worker")!.metadata },
      turnId: "turn-concurrent", outcome: { kind: "completed" as const },
    };
    await Promise.all([notifications.finished(event, h.paseo), notifications.finished(event, h.paseo)]);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.text).toContain("once only");
    expect(h.pendingOf("agent-worker")).toHaveLength(0);
    await notifications.stop();
    const restarted = h.notifications();
    await restarted.retry();
    expect(h.sent).toHaveLength(1);
    await restarted.stop();
  });

  it("converges a stale capture after deep recovery resolved a turn beyond the eight-turn lookup", async () => {
    const h = await makeHarness();
    const deepChain = chainFor({ requesterBotId: "bot-lead", requesterAgentId: "agent-lead", turn: "deep" });
    const deepDelivery = relayMessageId(deepChain);
    const concurrentChain = chainFor({ requesterBotId: "bot-review", requesterAgentId: "agent-review", turn: "concurrent" });
    const concurrentDelivery = relayMessageId(concurrentChain);
    h.setTurns("agent-worker", [
      { turnId: "turn-deep", items: [projected(deepDelivery), assistant("deep recovered reply")] },
      ...Array.from({ length: 10 }, (_, index) => ({ turnId: `turn-fill-${index}`, items: [assistant(`filler ${index}`)] })),
    ]);
    const eventMetadata = { [GROUP_HANDOFF_METADATA]: JSON.stringify([
      pendingRequest({ requesterBotId: "bot-lead", requesterAgentId: "agent-lead", deliveryId: deepDelivery }),
    ]) };
    h.setPending("agent-worker", [pendingRequest({ requesterBotId: "bot-lead", requesterAgentId: "agent-lead", deliveryId: deepDelivery })]);
    const first = h.notifications();
    await expect(first.finished({
      agent: { id: "agent-worker", metadata: eventMetadata },
      turnId: "turn-deep", outcome: { kind: "completed" },
    }, h.paseo)).rejects.toThrow(/Couldn't (?:read|find) finished turn/);
    expect((await readdir(h.dir)).some((name) => name.startsWith("capture-"))).toBe(true);
    await first.stop();

    const restarted = h.notifications();
    for (let step = 0; step < 6 && h.pendingOf("agent-worker").length > 0; step++) await restarted.retry();
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.text).toContain("deep recovered reply");
    expect(h.pendingOf("agent-worker")).toHaveLength(0);

    // A newer request added concurrently must survive the capture replay used
    // to observe that the stale event snapshot no longer has live pending work.
    h.setPending("agent-worker", [
      pendingRequest({ requesterBotId: "bot-review", requesterAgentId: "agent-review", deliveryId: concurrentDelivery }),
    ]);
    await restarted.retry();
    expect((await readdir(h.dir)).some((name) => name.startsWith("capture-"))).toBe(false);
    expect(h.pendingOf("agent-worker").map((entry) => entry.deliveryHash)).toEqual([handoffDeliveryHash(concurrentDelivery)]);
    expect(h.sent).toHaveLength(1);
    await restarted.stop();
  });

  it("sends a persisted handoff intent left between pending append and send after a crash", async () => {
    const h = await makeHarness();
    const chain = chainFor({ requesterBotId: "bot-lead", requesterAgentId: "agent-lead" });
    const deliveryId = relayMessageId(chain);
    h.setPending("agent-worker", [pendingRequest({ requesterBotId: "bot-lead", requesterAgentId: "agent-lead", deliveryId })]);
    await saveGroupHandoffIntent({
      deliveryHash: handoffDeliveryHash(deliveryId), agentId: "agent-worker",
      roomId: "room-1", threadId: "thread-1", messageId: deliveryId, prompt: "crash gap prompt",
      sourceAgentId: "agent-lead", createdAt: Date.now(),
    });
    const notifications = h.notifications();
    await notifications.retry();
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.agentId).toBe("agent-worker");
    expect(h.sent[0]!.options.messageId).toBe(deliveryId);
    expect(h.sent[0]!.options.sourceAgentId).toBe("agent-lead");
    expect(await listGroupHandoffIntents()).toHaveLength(0);
    expect(h.pendingOf("agent-worker")).toHaveLength(1);
    await notifications.stop();
  });

  it("drops an orphan intent when a crash happened after intent write and before pending append", async () => {
    const h = await makeHarness();
    const chain = chainFor({ requesterBotId: "bot-lead", requesterAgentId: "agent-lead" });
    const deliveryId = relayMessageId(chain);
    await saveGroupHandoffIntent({
      deliveryHash: handoffDeliveryHash(deliveryId), agentId: "agent-worker",
      roomId: "room-1", threadId: "thread-1", targetBotId: "bot-worker",
      messageId: deliveryId, prompt: "orphan prompt", sourceAgentId: "agent-lead", createdAt: Date.now(),
    });
    const notifications = h.notifications();
    for (let attempt = 0; attempt < 3; attempt++) await notifications.retry();
    expect(h.sent).toHaveLength(0);
    expect(await listGroupHandoffIntents()).toHaveLength(0);
    await notifications.stop();
  });

  it("advances a private handoff capture beyond the eight-turn lookup across retries", async () => {
    const h = await makeHarness();
    const worker = h.agents.get("agent-worker")!;
    worker.labels = { ...worker.labels, [ASKED_BY_LABEL]: "bot-lead" };
    worker.metadata = {
      [HANDOFF_REQUEST_METADATA]: { requesterBotId: "bot-lead", requesterAgentId: "agent-lead", notify: true },
    };
    h.setTurns("agent-worker", [
      { turnId: "turn-private-deep", items: [assistant("deep private reply")] },
      ...Array.from({ length: 10 }, (_, index) => ({ turnId: `turn-fill-${index}`, items: [assistant(`filler ${index}`)] })),
    ]);
    const notifications = h.notifications();
    const event = {
      agent: { id: "agent-worker", metadata: worker.metadata },
      turnId: "turn-private-deep", outcome: { kind: "completed" as const },
    };
    await expect(notifications.finished(event, h.paseo)).rejects.toThrow(/Couldn't find finished turn/);
    expect((await readdir(h.dir)).some((name) => name.startsWith("capture-"))).toBe(true);
    expect(h.sent).toHaveLength(0);
    await notifications.stop();

    const restarted = h.notifications();
    await restarted.retry();
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.text).toContain("deep private reply");
    expect(h.sent[0]!.text).not.toContain("filler");
    expect((await readdir(h.dir)).some((name) => name.startsWith("capture-") || name.endsWith(".scan.json"))).toBe(false);
    await restarted.stop();
  });

  it("retains capture and scan state while the target snapshot is null and prunes after resolution", async () => {
    const h = await makeHarness();
    const chain = chainFor({ requesterBotId: "bot-lead", requesterAgentId: "agent-lead" });
    const deliveryId = relayMessageId(chain);
    h.setPending("agent-worker", [pendingRequest({ requesterBotId: "bot-lead", requesterAgentId: "agent-lead", deliveryId })]);
    h.setTurns("agent-worker", [{ turnId: "turn-null-snapshot", items: [projected(deliveryId), assistant("resolved")] }]);
    const metadata = h.agents.get("agent-worker")!.metadata;
    h.failTimeline((_agentId, options) => options.direction === "tail" ? "throw" : null);
    const notifications = h.notifications();
    await expect(notifications.finished({
      agent: { id: "agent-worker", metadata },
      turnId: "turn-null-snapshot", outcome: { kind: "completed" },
    }, h.paseo)).rejects.toThrow();
    expect((await readdir(h.dir)).some((name) => name.startsWith("capture-"))).toBe(true);

    const state = h.agents.get("agent-worker")!;
    h.agents.delete("agent-worker");
    await notifications.retry();
    expect((await readdir(h.dir)).some((name) => name.startsWith("capture-"))).toBe(true);

    h.agents.set("agent-worker", state);
    state.metadata[GROUP_HANDOFF_METADATA] = JSON.stringify([]);
    h.failTimeline(() => null);
    await notifications.retry();
    expect((await readdir(h.dir)).some((name) => name.startsWith("capture-"))).toBe(false);
    await notifications.stop();
  });

  it("handles legacy and queued handoffs together without misnotifying a pending requester", async () => {
    const h = await makeHarness();
    const leadChain = chainFor({ requesterBotId: "bot-lead", requesterAgentId: "agent-lead" });
    const reviewChain = chainFor({ requesterBotId: "bot-review", requesterAgentId: "agent-review" });
    const leadDelivery = relayMessageId(leadChain);
    const reviewDelivery = relayMessageId(reviewChain);
    const worker = h.agents.get("agent-worker")!;
    const leadEntry = pendingRequest({ requesterBotId: "bot-lead", requesterAgentId: "agent-lead" });
    delete leadEntry.deliveryHash;
    h.setPending("agent-worker", [leadEntry, pendingRequest({ requesterBotId: "bot-review", requesterAgentId: "agent-review", deliveryId: reviewDelivery })]);
    h.setTurns("agent-worker", [{
      turnId: "turn-both",
      items: [projected(leadDelivery), projected(reviewDelivery), assistant("both done")],
    }]);
    const notifications = h.notifications();
    await notifications.finished({
      agent: { id: "agent-worker", metadata: worker.metadata },
      turnId: "turn-both", outcome: { kind: "completed" },
    }, h.paseo);
    expect(h.sent.map((entry) => entry.agentId).sort()).toEqual(["agent-lead", "agent-review"]);
    expect(h.pendingOf("agent-worker")).toHaveLength(0);
    await notifications.stop();
  });

  it("does not use the legacy fallback for a human turn or a mismatched requester", async () => {
    const h = await makeHarness();
    const worker = h.agents.get("agent-worker")!;
    const legacy = pendingRequest({ requesterBotId: "bot-lead", requesterAgentId: "agent-lead" });
    delete legacy.deliveryHash;
    h.setPending("agent-worker", [legacy]);
    h.setTurns("agent-worker", [{ turnId: "turn-human", items: [{ type: "user_message", text: "用户直接消息" }, assistant("human reply")] }]);
    const notifications = h.notifications();
    await notifications.finished({
      agent: { id: "agent-worker", metadata: worker.metadata },
      turnId: "turn-human", outcome: { kind: "completed" },
    }, h.paseo);
    expect(h.sent).toHaveLength(0);
    expect(h.pendingOf("agent-worker")).toHaveLength(1);

    const room = h.values.groupChats![0]!;
    const wrongPeer = groupPrompt({
      chat: room as never, self: h.values.bots[1] as never, bots: h.values.bots as never,
      history: [], text: "please", peer: "Reviewer",
    });
    h.setTurns("agent-worker", [{ turnId: "turn-wrong-peer", items: [{ type: "user_message", text: wrongPeer }, assistant("wrong")] }]);
    await notifications.finished({
      agent: { id: "agent-worker", metadata: worker.metadata },
      turnId: "turn-wrong-peer", outcome: { kind: "completed" },
    }, h.paseo);
    expect(h.sent).toHaveLength(0);
    expect(h.pendingOf("agent-worker")).toHaveLength(1);
    await notifications.stop();
  });

  it("gives two requests from the same requester distinct stable receipts", async () => {
    const h = await makeHarness();
    const first = chainFor({ requesterBotId: "bot-lead", requesterAgentId: "agent-lead", turn: "one" });
    const second = chainFor({ requesterBotId: "bot-lead", requesterAgentId: "agent-lead", turn: "two" });
    const firstId = relayMessageId(first);
    const secondId = relayMessageId(second);
    h.setPending("agent-worker", [
      pendingRequest({ requesterBotId: "bot-lead", requesterAgentId: "agent-lead", deliveryId: firstId, request: "one" }),
      pendingRequest({ requesterBotId: "bot-lead", requesterAgentId: "agent-lead", deliveryId: secondId, request: "two" }),
    ]);
    h.setTurns("agent-worker", [{
      turnId: "turn-batched",
      items: [projected(firstId), projected(secondId), assistant("both answers")],
    }]);
    const notifications = h.notifications();
    await notifications.finished({
      agent: { id: "agent-worker", metadata: h.agents.get("agent-worker")!.metadata },
      turnId: "turn-batched", outcome: { kind: "completed" },
    }, h.paseo);
    expect(h.sent).toHaveLength(2);
    expect(new Set(h.sent.map((entry) => entry.options.messageId)).size).toBe(2);
    expect(h.pendingOf("agent-worker")).toHaveLength(0);
    await notifications.finished({
      agent: { id: "agent-worker", metadata: h.agents.get("agent-worker")!.metadata },
      turnId: "turn-batched", outcome: { kind: "completed" },
    }, h.paseo);
    await notifications.retry();
    expect(h.sent).toHaveLength(2);
    await notifications.stop();
  });

  it("clears pending handoffs when the member chat or room is confirmed unavailable", async () => {
    const h = await makeHarness();
    const worker = h.agents.get("agent-worker")!;
    const deliveryId = relayMessageId(chainFor({ requesterBotId: "bot-lead", requesterAgentId: "agent-lead" }));
    h.setPending("agent-worker", [pendingRequest({ requesterBotId: "bot-lead", requesterAgentId: "agent-lead", deliveryId })]);
    worker.archivedAt = "2026-12-03T00:00:00.000Z";
    const notifications = h.notifications();
    await notifications.retry();
    expect(h.pendingOf("agent-worker")).toHaveLength(0);
    expect(h.sent).toHaveLength(0);

    h.agents.set("agent-orphan", {
      id: "agent-orphan", name: "Orphan", status: "idle",
      labels: { [BOT_LABEL]: "bot-worker", [GROUP_CHAT_LABEL]: "room-gone", [GROUP_THREAD_LABEL]: "thread-gone" },
      metadata: { [GROUP_HANDOFF_METADATA]: JSON.stringify([
        pendingRequest({ requesterBotId: "bot-lead", requesterAgentId: "agent-lead", deliveryId, groupId: "room-gone", threadId: "thread-gone" }),
      ]) },
      archivedAt: null, pendingPermissions: [], activeTurn: null,
    });
    await notifications.retry();
    expect(groupHandoffRequests(h.agents.get("agent-orphan")!.labels, h.agents.get("agent-orphan")!.metadata)).toHaveLength(0);
    expect(h.sent).toHaveLength(0);

    h.agents.set("agent-closed", {
      id: "agent-closed", name: "Closed", status: "closed",
      labels: { [BOT_LABEL]: "bot-worker", [GROUP_CHAT_LABEL]: "room-1", [GROUP_THREAD_LABEL]: "thread-1" },
      metadata: { [GROUP_HANDOFF_METADATA]: JSON.stringify([
        pendingRequest({ requesterBotId: "bot-lead", requesterAgentId: "agent-lead", deliveryId }),
      ]) },
      archivedAt: null, pendingPermissions: [], activeTurn: null,
    });
    await notifications.retry();
    expect(groupHandoffRequests(h.agents.get("agent-closed")!.labels, h.agents.get("agent-closed")!.metadata)).toHaveLength(0);
    expect(h.sent).toHaveLength(0);
    await notifications.stop();
  });

  it("never uses a relay token whose target bot does not match the finishing member", async () => {
    const h = await makeHarness();
    const wrongTarget = chainFor({ requesterBotId: "bot-lead", requesterAgentId: "agent-lead", target: "bot-review" });
    const deliveryId = relayMessageId(wrongTarget);
    h.setPending("agent-worker", [pendingRequest({ requesterBotId: "bot-lead", requesterAgentId: "agent-lead", deliveryId })]);
    h.setTurns("agent-worker", [{ turnId: "turn-wrong", items: [projected(deliveryId, "peer text"), assistant("ok")] }]);
    const notifications = h.notifications();
    await notifications.finished({
      agent: { id: "agent-worker", metadata: h.agents.get("agent-worker")!.metadata },
      turnId: "turn-wrong", outcome: { kind: "completed" },
    }, h.paseo);
    expect(h.sent).toHaveLength(1);
    const back = parseRelayMessageId(h.sent[0]!.options.messageId as string)!;
    expect(back.target).toBe("bot-lead");
    expect(back.room).toBe("room-1");
    expect(back.depth).toBe(1);
    await notifications.stop();
  });
});
