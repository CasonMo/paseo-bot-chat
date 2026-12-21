import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { GroupTaskSchema, type GroupTask, type GroupTaskRun, type GroupTaskStatus } from "../shared/group-tasks";
import { newUuid } from "../shared/uuid";
import { pluginDataPath } from "./bot-home";
import { atomicWrite, readRegularText } from "./files";

// The room task ledger is host-local work state. It lives beside the other
// plugin data so bot tools can update it without writing the settings document.
const KEEP_PER_ROOM = 200;
const NOTE_MAX = 20;
const FILE_LIMIT = 16 * 1024 * 1024;

function storePath(): string {
  return join(pluginDataPath(), "group-tasks.json");
}

async function load(): Promise<GroupTask[]> {
  const text = await readRegularText(storePath(), FILE_LIMIT);
  if (text === null) return [];
  try {
    return GroupTaskSchema.array().parse((JSON.parse(text) as { tasks?: unknown }).tasks);
  } catch (error) {
    throw new Error("Couldn't read the room task ledger. The existing file was kept intact.", { cause: error });
  }
}

let queue: Promise<unknown> = Promise.resolve();

/** One read-modify-write at a time, like the proposal store. */
function update<T>(change: (tasks: GroupTask[]) => { tasks: GroupTask[]; result: T }): Promise<T> {
  const run = async () => {
    const current = await load();
    const { tasks, result } = change(current);
    if (tasks !== current) {
      const text = JSON.stringify({ tasks }, null, 2);
      if (Buffer.byteLength(text, "utf8") > FILE_LIMIT) throw new Error("The room task ledger is full. Delete finished tasks and try again.");
      await atomicWrite(storePath(), text);
    }
    return result;
  };
  const next = queue.then(run);
  queue = next.catch(() => {});
  return next;
}

export async function listGroupTasks(roomId?: string): Promise<GroupTask[]> {
  const tasks = await load();
  return roomId ? tasks.filter((task) => task.roomId === roomId) : tasks;
}

type StartRequest = { requestKey: string; sourceThreadId: string | null; sourceAgentId: string | null; threadId?: string };

function queueTaskRun(task: GroupTask, input: StartRequest, now: string): GroupTask {
  if (!task.assigneeBotId) throw new Error("Assign the task before starting it.");
  const run = {
    id: `run-${randomBytes(12).toString("hex")}`, requestKey: input.requestKey,
    agentId: newUuid(), threadId: input.threadId ?? newUuid(), assigneeBotId: task.assigneeBotId,
    sourceThreadId: input.sourceThreadId, sourceAgentId: input.sourceAgentId,
    state: "queued", createdAt: now, updatedAt: now,
  };
  return GroupTaskSchema.parse({ ...task, threadId: run.threadId, status: "doing", runs: [...task.runs, run], updatedAt: now });
}

export function createGroupTask(input: { roomId: string; title: string; brief?: string; assigneeBotId: string | null; createdBy: string; start?: StartRequest }): Promise<GroupTask> {
  return update((tasks) => {
    const roomTasks = tasks.filter((task) => task.roomId === input.roomId);
    const previous = input.start && roomTasks.find((task) => task.createdBy === input.createdBy && task.runs.some((run) => run.requestKey === input.start!.requestKey));
    if (previous) {
      const originalRun = previous.runs.find((run) => run.requestKey === input.start!.requestKey);
      if (previous.title !== input.title.trim() || previous.brief !== (input.brief ?? "").trim() || originalRun?.assigneeBotId !== input.assigneeBotId) throw new Error("This request key was already used for a different task.");
      return { tasks, result: previous };
    }
    if (roomTasks.length >= KEEP_PER_ROOM) throw new Error(`This room already has ${KEEP_PER_ROOM} tasks. Delete finished ones first.`);
    const now = new Date().toISOString();
    const task = GroupTaskSchema.parse({
      id: `task-${randomBytes(5).toString("hex")}`,
      roomId: input.roomId,
      title: input.title.trim(),
      brief: (input.brief ?? "").trim(),
      assigneeBotId: input.assigneeBotId,
      createdBy: input.createdBy,
      createdAt: now,
      updatedAt: now,
    });
    const result = input.start ? queueTaskRun(task, input.start, now) : task;
    return { tasks: [...tasks, result], result };
  });
}

export function startGroupTask(input: { id: string } & StartRequest): Promise<GroupTask> {
  return update((tasks) => {
    const index = tasks.findIndex((task) => task.id === input.id);
    if (index < 0) throw new Error("That task no longer exists.");
    const current = tasks[index]!;
    if (current.runs.some((run) => run.requestKey === input.requestKey)) return { tasks, result: current };
    if (!current.assigneeBotId) throw new Error("Assign the task before starting it.");
    if (input.threadId && (input.threadId !== current.threadId || current.runs.some((run) => run.threadId === input.threadId))) throw new Error("The task topic changed before it could be started.");
    if (current.runs.some((run) => run.assigneeBotId === current.assigneeBotId && ["queued", "starting", "running", "permission"].includes(run.state))) {
      throw new Error("This task is already running for its assignee.");
    }
    // A topic the ledger already assigned to this task is authoritative. Reuse
    // it when no earlier run owns it instead of minting a second topic.
    const reusable = current.threadId && !current.runs.some((run) => run.threadId === current.threadId) ? current.threadId : undefined;
    const next = queueTaskRun(current, { ...input, threadId: input.threadId ?? reusable }, new Date().toISOString());
    const copy = [...tasks];
    copy[index] = next;
    return { tasks: copy, result: next };
  });
}

export function updateGroupTask(input: { id: string; status?: GroupTaskStatus; threadId?: string | null; assigneeBotId?: string | null; note?: string; hideThreadId?: string; expectedAssigneeBotId?: string; by: string }): Promise<GroupTask> {
  return update((tasks) => {
    const index = tasks.findIndex((task) => task.id === input.id);
    if (index < 0) throw new Error("That task no longer exists.");
    const current = tasks[index]!;
    if (input.expectedAssigneeBotId && input.expectedAssigneeBotId !== current.assigneeBotId) {
      return { tasks, result: current };
    }
    const now = new Date().toISOString();
    const note = input.note?.trim();
    const notes = note ? [...current.notes, { at: now, by: input.by, text: note.slice(0, 1000) }].slice(-NOTE_MAX) : current.notes;
    const changed = !!note || (!!input.status && input.status !== current.status);
    const runs = current.runs.map((run, index) => {
      if (input.hideThreadId === run.threadId && !run.hidden) {
        const active = ["queued", "starting", "running", "permission"].includes(run.state);
        return { ...run, hidden: true, ...(active ? { state: "canceled", error: "The task topic was deleted.", noticeVersion: run.noticeVersion + 1 } : {}) };
      }
      return changed && index === current.runs.length - 1 ? { ...run, noticeVersion: run.noticeVersion + 1 } : run;
    });
    const threadId = input.threadId && current.threadId && input.threadId !== current.threadId
      ? current.threadId
      : input.threadId === undefined
        ? (input.hideThreadId === current.threadId ? null : current.threadId)
        : input.threadId;
    const next = GroupTaskSchema.parse({
      ...current,
      status: input.status ?? current.status,
      threadId,
      assigneeBotId: input.assigneeBotId === undefined ? current.assigneeBotId : input.assigneeBotId,
      notes,
      runs,
      updatedAt: now,
    });
    const copy = [...tasks];
    copy[index] = next;
    return { tasks: copy, result: next };
  });
}

export function changeGroupTaskRun(id: string, runId: string, change: (run: GroupTaskRun, task: GroupTask) => Partial<GroupTaskRun> | null): Promise<GroupTask | null> {
  return update((tasks) => {
    const index = tasks.findIndex((task) => task.id === id);
    if (index < 0) return { tasks, result: null };
    const task = tasks[index]!;
    const runIndex = task.runs.findIndex((run) => run.id === runId);
    if (runIndex < 0) return { tasks, result: null };
    const run = task.runs[runIndex]!;
    const patch = change(run, task);
    if (!patch) return { tasks, result: task };
    const now = new Date().toISOString();
    const changed = (patch.state !== undefined && patch.state !== run.state)
      || (patch.result !== undefined && patch.result !== run.result)
      || (patch.error !== undefined && patch.error !== run.error);
    const noticeVersion = changed ? run.noticeVersion + 1 : run.noticeVersion;
    const runs = [...task.runs];
    runs[runIndex] = { ...run, ...patch, noticeVersion: patch.noticeVersion ?? noticeVersion, updatedAt: now };
    const next = GroupTaskSchema.parse({ ...task, runs, updatedAt: now });
    const copy = [...tasks];
    copy[index] = next;
    return { tasks: copy, result: next };
  });
}

export function deleteGroupTask(id: string): Promise<boolean> {
  return update((tasks) => {
    const remaining = tasks.filter((task) => task.id !== id);
    return { tasks: remaining, result: remaining.length !== tasks.length };
  });
}

export function clearRoomTasks(roomId: string): Promise<boolean> {
  return update((tasks) => {
    const remaining = tasks.filter((task) => task.roomId !== roomId);
    return { tasks: remaining, result: remaining.length !== tasks.length };
  });
}

/** A deleted bot leaves its tasks unassigned, without a dangling task topic. */
export function unassignBotTasks(botId: string): Promise<number> {
  return update((tasks) => {
    const now = new Date().toISOString();
    let changed = 0;
    const next = tasks.map((task) => {
      if (task.assigneeBotId !== botId) return task;
      changed += 1;
      return { ...task, assigneeBotId: null, threadId: null, updatedAt: now };
    });
    return { tasks: next, result: changed };
  });
}
