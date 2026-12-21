import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearRoomTasks, createGroupTask, deleteGroupTask, listGroupTasks, unassignBotTasks, updateGroupTask } from "../server/group-tasks";
import * as taskStore from "../server/group-tasks";
import * as taskModel from "../shared/group-tasks";
import { latestThread, newTaskThread } from "../shared/group-chat";
import { openTaskCount } from "../shared/group-tasks";
import { groupTaskCreateRpc } from "../shared/rpc";
import { pluginDataPath } from "../server/bot-home";

let home: string;
const previousHome = process.env.PASEO_HOME;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "paseo-bot-chat-tasks-"));
  process.env.PASEO_HOME = home;
});

afterEach(async () => {
  if (previousHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previousHome;
  await rm(home, { recursive: true, force: true });
});

describe("room task ledger", () => {
  it("accepts a create-and-start request without dropping its source", () => {
    const start = { requestKey: "request-1", sourceThreadId: "source-thread", sourceAgentId: "source-agent" };
    const parsed = groupTaskCreateRpc.input.parse({ roomId: "room-1", title: "Prepare", assigneeBotId: "bot-1", start });
    expect(parsed).toEqual(expect.objectContaining({ start }));
  });

  it("atomically creates and queues one task when create-and-start is retried", async () => {
    const input = { roomId: "room-1", title: "Prepare notes", brief: "Summarize", assigneeBotId: "bot-1", createdBy: "user", start: { requestKey: "create-request-1", sourceThreadId: "source-thread", sourceAgentId: "source-agent" } };
    const [first, second] = await Promise.all([createGroupTask(input), createGroupTask(input)]);
    expect(second.id).toBe(first.id);
    expect(first.runs).toHaveLength(1);
    expect(first.runs[0]?.state).toBe("queued");
    expect((await listGroupTasks("room-1"))).toHaveLength(1);
    await updateGroupTask({ id: first.id, assigneeBotId: "bot-2", by: "user" });
    expect((await createGroupTask(input)).id).toBe(first.id);
  });

  it("persists one execution when the same start request is retried concurrently", async () => {
    const task = await createGroupTask({ roomId: "room-1", title: "Prepare notes", brief: "Summarize", assigneeBotId: "bot-1", createdBy: "user" });
    expect(typeof taskStore.startGroupTask).toBe("function");
    const input = { id: task.id, requestKey: "request-1", sourceThreadId: "source-thread", sourceAgentId: "source-agent" };
    const [first, second] = await Promise.all([taskStore.startGroupTask(input), taskStore.startGroupTask(input)]);
    expect(first.runs).toHaveLength(1);
    expect(second.runs).toEqual(first.runs);
    expect(first.status).toBe("doing");
    expect(first.runs[0]).toEqual(expect.objectContaining({ assigneeBotId: "bot-1", state: "queued", sourceThreadId: "source-thread", sourceAgentId: "source-agent" }));
    expect(first.threadId).toBe(first.runs[0]?.threadId);
    expect((await listGroupTasks("room-1"))[0]?.runs).toEqual(first.runs);
  });

  it("keeps a dispatched task topic visible without a saved settings thread", async () => {
    const task = await createGroupTask({ roomId: "room-1", title: "Prepare notes", assigneeBotId: "bot-1", createdBy: "user" });
    expect(typeof taskStore.startGroupTask).toBe("function");
    expect(typeof taskModel.withTaskThreads).toBe("function");
    const started = await taskStore.startGroupTask({ id: task.id, requestKey: "request-1", sourceThreadId: "source-thread", sourceAgentId: null });
    const room = { id: "room-1", name: "Room", groupId: null, members: [{ botId: "bot-1" }], threads: [], createdAt: task.createdAt, updatedAt: task.updatedAt };
    const [projected] = taskModel.withTaskThreads([room], [started]);
    expect(projected?.threads).toEqual([expect.objectContaining({ id: started.threadId, taskId: task.id, members: [{ botId: "bot-1", agentId: started.runs[0]?.agentId }] })]);
    expect(room.threads).toEqual([]);
  });

  it("projects the ledger's authoritative task thread before any run exists", async () => {
    const task = await createGroupTask({ roomId: "room-1", title: "Draft", assigneeBotId: "bot-1", createdBy: "user" });
    const linked = await updateGroupTask({ id: task.id, threadId: "reserved-topic", by: "user" });
    const room = { id: "room-1", name: "Room", groupId: null, members: [{ botId: "bot-1" }], threads: [], createdAt: task.createdAt, updatedAt: task.updatedAt };
    const [projected] = taskModel.withTaskThreads([room], [linked]);
    expect(projected?.threads).toEqual([expect.objectContaining({ id: "reserved-topic", taskId: task.id, members: [{ botId: "bot-1", agentId: null }] })]);
    // A stale caller cannot overwrite the ledger's thread with a different one.
    const conflict = await updateGroupTask({ id: task.id, threadId: "other-topic", by: "user" });
    expect(conflict.threadId).toBe("reserved-topic");
  });

  it("keeps injected task threads ordered by creation so the latest topic stays stable", () => {
    const base = {
      id: "room-1", name: "Room", groupId: null, members: [{ botId: "bot-1" }],
      threads: [
        { id: "main", title: "Main", members: [{ botId: "bot-1", agentId: null }], createdAt: "2026-12-02T00:00:00.000Z", updatedAt: "2026-12-02T09:00:00.000Z" },
        { id: "topic-b", title: "B", members: [{ botId: "bot-1", agentId: null }], createdAt: "2026-12-02T05:00:00.000Z", updatedAt: "2026-12-02T05:00:00.000Z" },
      ],
      createdAt: "2026-12-02T00:00:00.000Z", updatedAt: "2026-12-02T09:00:00.000Z",
    };
    const task = {
      id: "task-a", roomId: "room-1", threadId: "task-thread", title: "Older", brief: "", assigneeBotId: "bot-1", status: "doing" as const, createdBy: "user", notes: [],
      runs: [{ id: "run-a", requestKey: "req-a", agentId: "agent-a", threadId: "task-thread", assigneeBotId: "bot-1", sourceThreadId: null, sourceAgentId: null, state: "running" as const, result: null, resultTurnId: null, error: null, deliveryError: null, noticeVersion: 0, deliveredVersion: 0, hidden: false, createdAt: "2026-12-02T01:00:00.000Z", updatedAt: "2026-12-02T01:00:00.000Z" }],
      createdAt: "2026-12-02T01:00:00.000Z", updatedAt: "2026-12-02T01:00:00.000Z",
    };
    const projected = taskModel.withTaskThreads([base], [task]);
    expect(projected[0]?.threads.map((thread) => thread.id)).toEqual(["main", "task-thread", "topic-b"]);
    expect(latestThread(projected[0]!)?.id).toBe("topic-b");
    expect(base.threads.map((thread) => thread.id)).toEqual(["main", "topic-b"]);
  });

  it("does not recreate a task topic after the user deletes it", async () => {
    const task = await createGroupTask({ roomId: "room-1", title: "Prepare", assigneeBotId: "bot-1", createdBy: "user", start: { requestKey: "request-hide", sourceThreadId: null, sourceAgentId: null } });
    const hidden = await updateGroupTask({ id: task.id, hideThreadId: task.threadId!, by: "user" });
    const room = { id: "room-1", name: "Room", groupId: null, members: [{ botId: "bot-1" }], threads: [], createdAt: task.createdAt, updatedAt: task.updatedAt };
    expect(taskModel.withTaskThreads([room], [hidden])[0]?.threads).toEqual([]);
    expect(hidden.threadId).toBeNull();
    expect(hidden.runs[0]?.state).toBe("canceled");
  });

  it("reuses an existing empty task topic when starting work", async () => {
    const task = await createGroupTask({ roomId: "room-1", title: "Prepare", assigneeBotId: "bot-1", createdBy: "user" });
    await updateGroupTask({ id: task.id, threadId: "empty-topic", by: "user" });
    const started = await taskStore.startGroupTask({ id: task.id, requestKey: "request-existing", sourceThreadId: null, sourceAgentId: null, threadId: "empty-topic" });
    expect(started.threadId).toBe("empty-topic");
    expect(started.runs[0]?.threadId).toBe("empty-topic");
  });

  it("keeps one authoritative topic when a stale link races a start", async () => {
    const linkedFirst = await createGroupTask({ roomId: "room-1", title: "A", assigneeBotId: "bot-1", createdBy: "user" });
    const [linked, started] = await Promise.all([
      updateGroupTask({ id: linkedFirst.id, threadId: "stale-topic", by: "user" }),
      taskStore.startGroupTask({ id: linkedFirst.id, requestKey: "race-1", sourceThreadId: null, sourceAgentId: null }),
    ]);
    expect(linked.threadId).toBe("stale-topic");
    expect(started.threadId).toBe("stale-topic");
    expect(started.runs.map((run) => run.threadId)).toEqual(["stale-topic"]);

    const startedFirst = await createGroupTask({ roomId: "room-1", title: "B", assigneeBotId: "bot-1", createdBy: "user" });
    const startedRun = await taskStore.startGroupTask({ id: startedFirst.id, requestKey: "race-2", sourceThreadId: null, sourceAgentId: null });
    const stale = await updateGroupTask({ id: startedFirst.id, threadId: "other-topic", by: "user" });
    expect(stale.threadId).toBe(startedRun.threadId);
    expect((await listGroupTasks("room-1")).find((task) => task.id === startedFirst.id)?.threadId).toBe(startedRun.threadId);
  });

  it("creates, links, updates and clears tasks per room", async () => {
    const first = await createGroupTask({ roomId: "room-1", title: " Draft notes ", brief: " Keep it short ", assigneeBotId: "bot-1", createdBy: "user" });
    expect(first).toMatchObject({ roomId: "room-1", title: "Draft notes", brief: "Keep it short", status: "todo", threadId: null });
    const second = await createGroupTask({ roomId: "room-2", title: "Review", assigneeBotId: "bot-2", createdBy: "bot-1" });

    expect((await listGroupTasks("room-1")).map((task) => task.id)).toEqual([first.id]);

    const linked = await updateGroupTask({ id: first.id, status: "doing", threadId: "thread-1", note: "Started", by: "bot-1" });
    expect(linked).toMatchObject({ status: "doing", threadId: "thread-1" });
    expect(linked.notes).toEqual([expect.objectContaining({ by: "bot-1", text: "Started" })]);

    expect(await deleteGroupTask(second.id)).toBe(true);
    expect(await deleteGroupTask(second.id)).toBe(false);
    expect(await clearRoomTasks("room-1")).toBe(true);
    expect(await listGroupTasks()).toEqual([]);
  });

  it("keeps only the newest notes", async () => {
    const task = await createGroupTask({ roomId: "room-1", title: "Long runner", assigneeBotId: "bot-1", createdBy: "user" });
    for (let index = 0; index < 25; index++) await updateGroupTask({ id: task.id, note: `note ${index}`, by: "bot-1" });
    const saved = (await listGroupTasks("room-1"))[0]!;
    expect(saved.notes).toHaveLength(20);
    expect(saved.notes.at(-1)?.text).toBe("note 24");
  });

  it("keeps the existing ledger readable when an update would exceed the size limit", async () => {
    const task = await createGroupTask({ roomId: "room-1", title: "Long history", assigneeBotId: "bot-1", createdBy: "user", start: { requestKey: "request-1", sourceThreadId: null, sourceAgentId: null } });
    const run = { ...task.runs[0]!, result: "x".repeat(4000), state: "finished" as const };
    const limit = 16 * 1024 * 1024;
    const one = JSON.stringify({ tasks: [{ ...task, runs: [run] }] }, null, 2);
    const two = JSON.stringify({ tasks: [{ ...task, runs: [run, run] }] }, null, 2);
    const runSize = Buffer.byteLength(two) - Buffer.byteLength(one);
    const count = 1 + Math.floor((limit - Buffer.byteLength(one) - 300) / runSize);
    const tasks = [{ ...task, runs: Array.from({ length: count }, () => run) }];
    let content = JSON.stringify({ tasks }, null, 2);
    const remainder = limit - Buffer.byteLength(content);
    tasks[0]!.brief = "x".repeat(Math.min(4000, Math.max(0, remainder - 300)));
    content = JSON.stringify({ tasks }, null, 2);
    const path = join(pluginDataPath(), "group-tasks.json");
    await writeFile(path, content);
    const result = await updateGroupTask({ id: task.id, note: "n".repeat(1000), by: "user" }).then(() => "saved", (error: Error) => error.message);
    expect(result).toContain("ledger is full");
    expect(await readFile(path, "utf8")).toBe(content);
    expect((await listGroupTasks())[0]?.id).toBe(task.id);
  });

  it("unassigns a deleted bot's tasks and clears their topics", async () => {
    const task = await createGroupTask({ roomId: "room-1", title: "Fix", assigneeBotId: "bot-1", createdBy: "user" });
    await updateGroupTask({ id: task.id, threadId: "thread-1", by: "user" });
    expect(await unassignBotTasks("bot-1")).toBe(1);
    const saved = (await listGroupTasks("room-1"))[0]!;
    expect(saved.assigneeBotId).toBeNull();
    expect(saved.threadId).toBeNull();
    expect(await unassignBotTasks("bot-1")).toBe(0);
  });

  it("gives a task thread only its assignee and counts open work", async () => {
    const thread = newTaskThread({ members: [{ botId: "bot-1" }, { botId: "bot-2" }] }, "thread-1", "Task · Notes", "bot-2", "2026-12-03T00:00:00.000Z", "task-1");
    expect(thread.members).toEqual([{ botId: "bot-2", agentId: null }]);
    expect(thread.taskId).toBe("task-1");
    const tasks = [
      { status: "todo" },
      { status: "doing" },
      { status: "review" },
      { status: "blocked" },
      { status: "done" },
    ] as never;
    expect(openTaskCount(tasks)).toBe(4);
  });
});

it("keeps a reassignment that raced a pending member cleanup", async () => {
  const task = await createGroupTask({ roomId: "room-1", title: "Example", assigneeBotId: "old", createdBy: "user" });
  await updateGroupTask({ id: task.id, assigneeBotId: "new", threadId: "new-topic", by: "user" });
  const after = await updateGroupTask({
    id: task.id, assigneeBotId: null, threadId: null, expectedAssigneeBotId: "old", by: "user",
  });
  expect(after).toMatchObject({ assigneeBotId: "new", threadId: "new-topic" });
});
