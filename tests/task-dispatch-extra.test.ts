import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TaskDispatcher } from "../server/task-dispatch";
import { changeGroupTaskRun, createGroupTask, listGroupTasks, updateGroupTask } from "../server/group-tasks";
import { BOT_LABEL, GROUP_CHAT_LABEL, GROUP_THREAD_LABEL } from "../shared/bot";
import { fakeHost, makeBot } from "./helpers";

let home: string;
const previousHome = process.env.PASEO_HOME;
beforeEach(async () => { home = await mkdtemp(join(tmpdir(), "paseo-task-extra-")); process.env.PASEO_HOME = home; });
afterEach(async () => { if (previousHome === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = previousHome; await rm(home, { recursive: true, force: true }); });

type Agent = { id: string; status: string; pendingPermissions: unknown[]; labels: Record<string, string>; archivedAt: string | null };
type Turn = { turnId: string; replies: string[] };

async function fixture(options: { sourceAgentId?: string | null; workerMemberAgentId?: string | null } = {}) {
  process.env.PASEO_HOME = await mkdtemp(join(home, "case-"));
  const leader = makeBot({ id: "bot-lead", name: "Lead" });
  const worker = makeBot({ id: "bot-worker", name: "Worker" });
  const host = fakeHost([leader, worker]);
  const values = (await host.values())!;
  const at = "2026-09-27T00:00:00.000Z";
  const members = [
    { botId: leader.id, agentId: "agent-lead" as string | null },
    { botId: worker.id, agentId: options.workerMemberAgentId === undefined ? null : options.workerMemberAgentId },
  ];
  values.groupChats = [{ id: "room-1", name: "Room", groupId: null, members: [{ botId: leader.id }, { botId: worker.id }], threads: [{ id: "source-thread", title: "Source", members, createdAt: at, updatedAt: at }], createdAt: at, updatedAt: at }];
  const agents = new Map<string, Agent>();
  agents.set("agent-lead", { id: "agent-lead", status: "idle", pendingPermissions: [], labels: { [BOT_LABEL]: leader.id, [GROUP_CHAT_LABEL]: "room-1", [GROUP_THREAD_LABEL]: "source-thread" }, archivedAt: null });
  if (options.sourceAgentId) {
    agents.set(options.sourceAgentId, { id: options.sourceAgentId, status: "idle", pendingPermissions: [], labels: { [BOT_LABEL]: worker.id, [GROUP_CHAT_LABEL]: "room-1", [GROUP_THREAD_LABEL]: "source-thread" }, archivedAt: null });
  }
  const cards: Array<{ agentId: string; value: any }> = [];
  const turns = new Map<string, Turn[]>();
  let refreshGate: Promise<void> | null = null;
  let appendGate: Promise<void> | null = null;
  let failRefresh = false;
  let answerMultiTurn = false;
  let startGate: Promise<void> | null = null;
  host.attach({
    agents: {
      list: async () => ({ entries: [] }),
      ref: (id: string) => ({
        refresh: async () => {
          if (refreshGate) await refreshGate;
          if (failRefresh) { failRefresh = false; throw new Error("network down"); }
          return agents.has(id) ? { agent: agents.get(id) } : null;
        },
        timeline: {
          refetch: async (req: { limit?: number }) => {
            const list = turns.get(id) ?? [];
            const limit = req.limit ?? 40;
            const selected = answerMultiTurn && limit > 1 ? list : list.slice(-Math.max(1, limit));
            return { entries: selected.flatMap((turn) => turn.replies.map((text) => ({ turnId: turn.turnId, item: { type: "assistant_message", text } }))), hasOlder: false, hasNewer: false, error: null };
          },
          append: async (card: { id: string }) => {
            if (appendGate) await appendGate;
            cards.push({ agentId: id, value: card });
          },
        },
      }),
    },
  } as never);
  const start = vi.fn(async (_host: unknown, _relay: unknown, bot: typeof worker, input: { agentId?: string; labels: Record<string, string> }) => {
    if (!input.agentId) throw new Error("Expected a reserved agent id");
    if (startGate) await startGate;
    agents.set(input.agentId, { id: input.agentId, status: "running", pendingPermissions: [], labels: { [BOT_LABEL]: bot.id, ...input.labels }, archivedAt: null });
    return input.agentId;
  });
  const task = await createGroupTask({
    roomId: "room-1", title: "Prepare", brief: "Summarize", assigneeBotId: worker.id, createdBy: "user",
    start: { requestKey: "request-1", sourceThreadId: "source-thread", sourceAgentId: options.sourceAgentId === undefined ? "agent-lead" : options.sourceAgentId },
  });
  return {
    host, task, agents, cards, turns, start, values,
    holdRefresh: () => { let release!: () => void; refreshGate = new Promise<void>((resolve) => { release = resolve; }); return () => { refreshGate = null; release(); }; },
    holdAppend: () => { let release!: () => void; appendGate = new Promise<void>((resolve) => { release = resolve; }); return () => { appendGate = null; release(); }; },
    holdStart: () => { let release!: () => void; startGate = new Promise<void>((resolve) => { release = resolve; }); return () => { startGate = null; release(); }; },
    failNextRefresh: () => { failRefresh = true; },
    multiTurn: () => { answerMultiTurn = true; },
  };
}

describe("task dispatcher resilience", () => {
  it("fails a missing or archived run agent but keeps retrying through a transient refresh error", async () => {
    const f = await fixture({ sourceAgentId: null });
    const service = new TaskDispatcher(f.host, null as never, { start: f.start, autoStart: false });
    await service.sync();
    const run = (await listGroupTasks())[0]!.runs[0]!;
    f.failNextRefresh();
    await service.sync();
    expect((await listGroupTasks())[0]!.runs[0]!.state).toBe("running");
    f.agents.delete(run.agentId);
    await service.sync();
    expect((await listGroupTasks())[0]!.runs[0]).toEqual(expect.objectContaining({ state: "failed", error: expect.stringContaining("no longer available") }));

    const archived = await fixture({ sourceAgentId: null });
    const service2 = new TaskDispatcher(archived.host, null as never, { start: archived.start, autoStart: false });
    await service2.sync();
    const archivedRun = (await listGroupTasks())[0]!.runs[0]!;
    archived.agents.get(archivedRun.agentId)!.archivedAt = "2026-09-28T00:00:00.000Z";
    await service2.sync();
    expect((await listGroupTasks())[0]!.runs[0]).toEqual(expect.objectContaining({ state: "failed", error: expect.stringContaining("archived") }));
    await service.stop();
    await service2.stop();
  });

  it("finishes an idle run with no text and recovers a delayed answer for its own turn", async () => {
    const f = await fixture({ sourceAgentId: null });
    const service = new TaskDispatcher(f.host, null as never, { start: f.start, autoStart: false });
    await service.sync();
    const run = (await listGroupTasks())[0]!.runs[0]!;
    f.agents.get(run.agentId)!.status = "idle";
    f.turns.set(run.agentId, [{ turnId: "turn-1", replies: [] }]);
    await service.sync();
    expect((await listGroupTasks())[0]!.runs[0]).toEqual(expect.objectContaining({ state: "finished", result: null }));

    const delayed = await fixture({ sourceAgentId: null });
    const service2 = new TaskDispatcher(delayed.host, null as never, { start: delayed.start, autoStart: false });
    await service2.sync();
    const delayedRun = (await listGroupTasks())[0]!.runs[0]!;
    await service2.finished({ agent: { id: delayedRun.agentId }, turnId: "turn-1", outcome: { kind: "completed" } });
    expect((await listGroupTasks())[0]!.runs[0]).toEqual(expect.objectContaining({ state: "finished", result: null, resultTurnId: "turn-1" }));
    delayed.turns.set(delayedRun.agentId, [{ turnId: "turn-1", replies: ["answer one"] }, { turnId: "turn-2", replies: ["answer two"] }]);
    delayed.multiTurn();
    await service2.sync();
    const saved = (await listGroupTasks())[0]!.runs[0]!;
    expect(saved.result).toBe("answer one");
    expect(delayed.cards.some((card) => card.value?.data?.result === "answer one")).toBe(true);
    await service.stop();
    await service2.stop();
  });

  it("delivers to the recorded source agent and surfaces undeliverable sources without falling back", async () => {
    const f = await fixture({ sourceAgentId: "agent-worker" });
    const service = new TaskDispatcher(f.host, null as never, { start: f.start, autoStart: false });
    await service.sync();
    expect(f.cards).toHaveLength(1);
    expect(f.cards[0]!.agentId).toBe("agent-worker");

    const missing = await fixture({ sourceAgentId: "agent-missing" });
    missing.agents.delete("agent-missing");
    const missingService = new TaskDispatcher(missing.host, null as never, { start: missing.start, autoStart: false });
    await missingService.sync();
    await missingService.sync();
    expect(missing.cards).toHaveLength(0);
    const failedRun = (await listGroupTasks())[0]!.runs[0]!;
    expect(failedRun.deliveryError).toContain("no longer available");
    // A different member agent is never substituted for the recorded source.
    missing.agents.set("agent-lead", { id: "agent-lead", status: "idle", pendingPermissions: [], labels: { [BOT_LABEL]: "bot-lead", [GROUP_CHAT_LABEL]: "room-1", [GROUP_THREAD_LABEL]: "source-thread" }, archivedAt: null });
    await missingService.sync();
    expect(missing.cards).toHaveLength(0);
    await service.stop();
    await missingService.stop();
  });

  it("records the exact turn id when an idle run finished before the hook and its answer", async () => {
    const f = await fixture({ sourceAgentId: null });
    const service = new TaskDispatcher(f.host, null as never, { start: f.start, autoStart: false });
    await service.sync();
    const run = (await listGroupTasks())[0]!.runs[0]!;
    f.agents.get(run.agentId)!.status = "idle";
    f.turns.set(run.agentId, [{ turnId: "turn-1", replies: [] }]);
    await service.sync();
    expect((await listGroupTasks())[0]!.runs[0]).toEqual(expect.objectContaining({ state: "finished", result: null, resultTurnId: null }));
    await service.finished({ agent: { id: run.agentId }, turnId: "turn-1", outcome: { kind: "completed" } });
    expect((await listGroupTasks())[0]!.runs[0]).toEqual(expect.objectContaining({ state: "finished", result: null, resultTurnId: "turn-1" }));
    f.turns.set(run.agentId, [{ turnId: "turn-1", replies: ["delayed answer"] }, { turnId: "turn-2", replies: ["unrelated later answer"] }]);
    f.multiTurn();
    await service.sync();
    expect((await listGroupTasks())[0]!.runs[0]).toEqual(expect.objectContaining({ result: "delayed answer", resultTurnId: "turn-1" }));
    await service.finished({ agent: { id: run.agentId }, turnId: "turn-2", outcome: { kind: "completed" } });
    expect((await listGroupTasks())[0]!.runs[0]).toEqual(expect.objectContaining({ result: "delayed answer", resultTurnId: "turn-1" }));
    await service.stop();
  });

  it("distinguishes unavailable settings from a deleted room when publishing", async () => {
    const f = await fixture({ sourceAgentId: "agent-lead" });
    const service = new TaskDispatcher(f.host, null as never, { start: f.start, autoStart: false });
    await service.sync();
    const run = (await listGroupTasks())[0]!.runs[0]!;
    await changeGroupTaskRun(f.task.id, run.id, () => ({ state: "finished", result: "done" }));
    const original = f.host.values.bind(f.host);
    (f.host as { values: () => Promise<null> }).values = async () => null;
    await service.sync();
    expect((await listGroupTasks())[0]!.runs[0]!.deliveryError).toBeNull();
    f.values.groupChats = [];
    (f.host as { values: unknown }).values = original;
    await service.sync();
    expect((await listGroupTasks())[0]!.runs[0]!.deliveryError).toContain("room is no longer available");
    await service.stop();
  });

  it("skips hidden runs and lets an in-flight publish finish without a follow-up canceled card", async () => {
    const f = await fixture({ sourceAgentId: "agent-lead" });
    const service = new TaskDispatcher(f.host, null as never, { start: f.start, autoStart: false });
    await service.sync();
    const run = (await listGroupTasks())[0]!.runs[0]!;
    await changeGroupTaskRun(f.task.id, run.id, () => ({ state: "finished", result: "done" }));
    const before = f.cards.length;
    const release = f.holdAppend();
    const publishing = service.sync();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const hiding = service.hideThread(f.task.id, run.threadId);
    release();
    await Promise.all([publishing, hiding]);
    await service.sync();
    expect((await listGroupTasks())[0]!.runs[0]!.hidden).toBe(true);
    expect(f.cards).toHaveLength(before + 1);
    expect(f.cards.at(-1)!.value.data.state).toBe("finished");
    await service.sync();
    expect(f.cards).toHaveLength(before + 1);
    await service.stop();
  });

  it("hides the topic before a publish starts so no card is ever created for it", async () => {
    const f = await fixture({ sourceAgentId: "agent-lead" });
    const service = new TaskDispatcher(f.host, null as never, { start: f.start, autoStart: false });
    await service.sync();
    const before = f.cards.length;
    const run = (await listGroupTasks())[0]!.runs[0]!;
    await changeGroupTaskRun(f.task.id, run.id, () => ({ state: "finished", result: "done" }));
    await service.hideThread(f.task.id, run.threadId);
    await service.sync();
    await service.sync();
    expect(f.cards).toHaveLength(before);
    expect((await listGroupTasks())[0]!.runs[0]!.hidden).toBe(true);
    await service.stop();
  });

  it("runs a requested kick after a slow scan and starts overlapping runs once", async () => {
    const f = await fixture({ sourceAgentId: null });
    const service = new TaskDispatcher(f.host, null as never, { start: f.start, autoStart: false });
    const releaseStart = f.holdStart();
    const first = service.sync();
    await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(1));
    const second = await createGroupTask({ roomId: "room-1", title: "Second", assigneeBotId: "bot-worker", createdBy: "user", start: { requestKey: "request-2", sourceThreadId: null, sourceAgentId: null } });
    service.kick();
    releaseStart();
    await first;
    await vi.waitFor(async () => {
      const tasks = await listGroupTasks();
      expect(tasks.find((task) => task.id === second.id)!.runs[0]!.state).not.toBe("queued");
    });
    expect(f.start).toHaveBeenCalledTimes(2);
    await service.stop();

    const slow = await fixture({ sourceAgentId: null });
    const slowService = new TaskDispatcher(slow.host, null as never, { start: slow.start, autoStart: false });
    await slowService.sync();
    const firstRun = (await listGroupTasks())[0]!.runs[0]!;
    slow.agents.get(firstRun.agentId)!.status = "running";
    const releaseRefresh = slow.holdRefresh();
    const parallel = await createGroupTask({ roomId: "room-1", title: "Parallel", assigneeBotId: "bot-worker", createdBy: "user", start: { requestKey: "request-parallel", sourceThreadId: null, sourceAgentId: null } });
    const pending = slowService.sync();
    await vi.waitFor(async () => {
      const tasks = await listGroupTasks();
      expect(tasks.find((task) => task.id === parallel.id)!.runs[0]!.state).not.toBe("queued");
    });
    releaseRefresh();
    await pending;
    await slowService.stop();
  });
});

const afterIdle = async () => {
  const f = await fixture({ sourceAgentId: null });
  const service = new TaskDispatcher(f.host, null as never, { start: f.start, autoStart: false });
  await service.sync();
  const run = (await listGroupTasks())[0]!.runs[0]!;
  f.agents.get(run.agentId)!.status = "idle";
  f.turns.set(run.agentId, [{ turnId: "task-turn", replies: ["Partial"] }]);
  await service.sync();
  const polled = (await listGroupTasks())[0]!.runs[0]!;
  expect(polled.resultTurnId).toBe("task-turn");
  expect(polled.state).toBe("finished");
  return { service, f, run };
};
it.each(["canceled", "failed"] as const)("late %s for the exact task turn should win over idle inference", async (kind) => {
  const { service, run } = await afterIdle();
  const outcome = kind === "failed" ? { kind, error: { message: "demo failure" } } : { kind, reason: "user" };
  await service.finished({ agent: { id: run.agentId }, turnId: "task-turn", outcome });
  await service.stop();
  const current = (await listGroupTasks())[0]!.runs[0]!;
  expect(current.state).toBe(kind);
});
it("a later unrelated event must not modify that task", async () => {
  const { service, run } = await afterIdle();
  await service.finished({ agent: { id: run.agentId }, turnId: "unrelated-turn", outcome: { kind: "canceled", reason: "user" } });
  await service.stop();
  expect((await listGroupTasks())[0]!.runs[0]!.state).toEqual("finished");
});
it("callback before polling should record cancel", async () => {
  const f = await fixture({ sourceAgentId: null });
  const service = new TaskDispatcher(f.host, null as never, { start: f.start, autoStart: false });
  await service.sync();
  const run = (await listGroupTasks())[0]!.runs[0]!;
  await service.finished({ agent: { id: run.agentId }, turnId: "task-turn", outcome: { kind: "canceled", reason: "user" } });
  f.agents.get(run.agentId)!.status = "idle";
  await service.sync();
  await service.stop();
  expect((await listGroupTasks())[0]!.runs[0]!.state).toBe("canceled");
});
