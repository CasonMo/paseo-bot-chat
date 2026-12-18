import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as dispatch from "../server/task-dispatch";
import { createGroupTask, listGroupTasks, updateGroupTask } from "../server/group-tasks";
import { BOT_LABEL, GROUP_CHAT_LABEL, GROUP_THREAD_LABEL } from "../shared/bot";
import { fakeHost, makeBot } from "./helpers";

let home: string;
const previousHome = process.env.PASEO_HOME;
beforeEach(async () => { home = await mkdtemp(join(tmpdir(), "paseo-task-dispatch-")); process.env.PASEO_HOME = home; });
afterEach(async () => { if (previousHome === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = previousHome; await rm(home, { recursive: true, force: true }); });

async function fixture(sourceAgentId: string | null = "source-agent") {
  const leader = makeBot({ id: "bot-lead", name: "Lead" });
  const worker = makeBot({ id: "bot-worker", name: "Worker" });
  const host = fakeHost([leader, worker]);
  const values = (await host.values())!;
  const at = "2026-09-27T00:00:00.000Z";
  values.groupChats = [{ id: "room-1", name: "Room", groupId: null, members: [{ botId: leader.id }, { botId: worker.id }], threads: [{ id: "source-thread", title: "Source", members: [{ botId: leader.id, agentId: "source-agent" }, { botId: worker.id, agentId: null }], createdAt: at, updatedAt: at }], createdAt: at, updatedAt: at }];
  const agents = new Map<string, { id: string; status: string; pendingPermissions: unknown[]; labels: Record<string, string>; archivedAt: null }>();
  const cards = new Map<string, unknown>();
  let failCard = false;
  let answerAvailable = true;
  agents.set("source-agent", { id: "source-agent", status: "idle", pendingPermissions: [], labels: { [BOT_LABEL]: leader.id, [GROUP_CHAT_LABEL]: "room-1", [GROUP_THREAD_LABEL]: "source-thread" }, archivedAt: null });
  host.attach({ agents: { list: async () => ({ entries: [...agents.values()].map((agent) => ({ agent })) }), ref: (id: string) => ({
    refresh: async () => agents.has(id) ? { agent: agents.get(id) } : null,
    timeline: { refetch: async () => ({ entries: answerAvailable ? [{ turnId: "turn-1", item: { type: "assistant_message", text: "Work finished" } }] : [] }), append: async (card: { id: string }) => { if (failCard) { failCard = false; throw new Error("offline"); } cards.set(card.id, card); } },
  }) } } as never);
  const start = vi.fn(async (_host: unknown, _relay: unknown, bot: typeof worker, input: { agentId?: string; labels: Record<string, string> }) => {
    if (!input.agentId) throw new Error("Expected a reserved agent id");
    agents.set(input.agentId, { id: input.agentId, status: "running", pendingPermissions: [], labels: { [BOT_LABEL]: bot.id, ...input.labels }, archivedAt: null });
    return input.agentId;
  });
  const task = await createGroupTask({ roomId: "room-1", title: "Prepare", brief: "Summarize", assigneeBotId: worker.id, createdBy: "user", start: { requestKey: "request-1", sourceThreadId: "source-thread", sourceAgentId } });
  return { host, task, agents, cards, start, failNextCard: () => { failCard = true; }, setAnswerAvailable: (available: boolean) => { answerAvailable = available; } };
}

describe("room task dispatch", () => {
  it("recovers a queued task with the client closed and never starts it twice", async () => {
    const f = await fixture();
    expect(typeof dispatch.TaskDispatcher).toBe("function");
    const first = new dispatch.TaskDispatcher(f.host, null as never, { start: f.start, autoStart: false });
    await Promise.all([first.sync(), first.sync()]);
    expect(f.start).toHaveBeenCalledTimes(1);
    expect((await listGroupTasks())[0]?.runs[0]?.state).toBe("running");
    await first.stop();
    const restarted = new dispatch.TaskDispatcher(f.host, null as never, { start: f.start, autoStart: false });
    await restarted.sync();
    expect(f.start).toHaveBeenCalledTimes(1);
    await restarted.stop();
  });

  it("recovers a created agent when the launch acknowledgement is lost", async () => {
    const f = await fixture();
    const start = vi.fn(async (...args: Parameters<typeof f.start>) => {
      await f.start(...args);
      throw new Error("connection lost after creation");
    });
    const service = new dispatch.TaskDispatcher(f.host, null as never, { start, autoStart: false });
    await service.sync();
    await service.sync();
    expect(start).toHaveBeenCalledTimes(1);
    expect((await listGroupTasks())[0]?.runs[0]?.state).toBe("running");
    await service.stop();
  });

  it("keeps a running attempt attributed to its original assignee after reassignment", async () => {
    const f = await fixture();
    const service = new dispatch.TaskDispatcher(f.host, null as never, { start: f.start, autoStart: false });
    await service.sync();
    const oldRun = (await listGroupTasks())[0]!.runs[0]!;
    await updateGroupTask({ id: f.task.id, assigneeBotId: "bot-lead", threadId: null, by: "user" });
    await service.finished({ agent: { id: oldRun.agentId }, turnId: "turn-1", outcome: { kind: "completed" } });
    const saved = (await listGroupTasks())[0]!;
    expect(saved.assigneeBotId).toBe("bot-lead");
    expect(saved.runs[0]).toEqual(expect.objectContaining({ assigneeBotId: "bot-worker", state: "finished" }));
    expect(saved.status).toBe("doing");
    await service.stop();
  });

  it("reports permission and completion to the source once and leaves task completion to the user", async () => {
    const f = await fixture();
    const service = new dispatch.TaskDispatcher(f.host, null as never, { start: f.start, autoStart: false });
    await service.sync();
    const run = (await listGroupTasks())[0]!.runs[0]!;
    f.agents.get(run.agentId)!.pendingPermissions = [{}];
    await service.sync();
    expect((await listGroupTasks())[0]?.runs[0]?.state).toBe("permission");
    f.failNextCard();
    await service.finished({ agent: { id: run.agentId }, turnId: "turn-1", outcome: { kind: "completed" } });
    await service.sync();
    await service.finished({ agent: { id: run.agentId }, turnId: "turn-1", outcome: { kind: "completed" } });
    const saved = (await listGroupTasks())[0]!;
    expect(saved.runs[0]).toEqual(expect.objectContaining({ state: "finished", result: "Work finished", noticeVersion: saved.runs[0]?.deliveredVersion }));
    expect(saved.status).toBe("doing");
    expect(f.cards.size).toBe(1);
    expect([...f.cards.values()][0]).toEqual(expect.objectContaining({ data: expect.objectContaining({ state: "finished", result: "Work finished" }) }));
    await service.stop();
  });

  it("recovers a completed turn whose answer reaches the timeline later", async () => {
    const f = await fixture();
    const service = new dispatch.TaskDispatcher(f.host, null as never, { start: f.start, autoStart: false });
    await service.sync();
    const run = (await listGroupTasks())[0]!.runs[0]!;
    f.setAnswerAvailable(false);
    await service.finished({ agent: { id: run.agentId }, turnId: "turn-1", outcome: { kind: "completed" } });
    expect((await listGroupTasks())[0]!.runs[0]).toEqual(expect.objectContaining({ state: "finished", result: null }));
    f.setAnswerAvailable(true);
    await service.sync();
    const saved = (await listGroupTasks())[0]!.runs[0]!;
    expect(saved.result).toBe("Work finished");
    expect(saved.deliveredVersion).toBe(saved.noticeVersion);
    expect([...f.cards.values()][0]).toEqual(expect.objectContaining({ data: expect.objectContaining({ result: "Work finished" }) }));
    await service.stop();
  });

  it("uses an available source member when the original source agent is absent", async () => {
    const f = await fixture(null);
    const values = (await f.host.values())!;
    const source = values.groupChats![0]!.threads[0]!;
    source.members[0]!.agentId = null;
    source.members[1]!.agentId = "source-agent";
    f.agents.get("source-agent")!.labels[BOT_LABEL] = "bot-worker";
    const service = new dispatch.TaskDispatcher(f.host, null as never, { start: f.start, autoStart: false });
    await service.sync();
    expect(f.cards.size).toBe(1);
    expect((await listGroupTasks())[0]!.runs[0]!.deliveredVersion).toBeGreaterThan(0);
    await service.stop();
  });

  it("finds a source agent that has not yet been saved in room settings", async () => {
    const f = await fixture();
    const values = (await f.host.values())!;
    values.groupChats![0]!.threads[0]!.members[0]!.agentId = null;
    const service = new dispatch.TaskDispatcher(f.host, null as never, { start: f.start, autoStart: false });
    await service.sync();
    expect(f.cards.size).toBe(1);
    expect((await listGroupTasks())[0]!.runs[0]!.deliveredVersion).toBeGreaterThan(0);
    await service.stop();
  });

  it("does not start queued work after its assignee changed", async () => {
    const f = await fixture();
    await updateGroupTask({ id: f.task.id, assigneeBotId: "bot-lead", threadId: null, by: "user" });
    const service = new dispatch.TaskDispatcher(f.host, null as never, { start: f.start, autoStart: false });
    await service.sync();
    expect(f.start).not.toHaveBeenCalled();
    expect((await listGroupTasks())[0]?.runs[0]?.state).toBe("canceled");
    await service.stop();
  });
});
