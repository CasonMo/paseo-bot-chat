import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { GroupTaskSchema, type GroupTask, type GroupTaskStatus } from "../shared/group-tasks";
import { pluginDataPath } from "./bot-home";
import { atomicWrite, readRegularText } from "./files";

// The room task ledger is host-local work state. It lives beside the other
// plugin data so bot tools can update it without writing the settings document.
const KEEP_PER_ROOM = 200;
const NOTE_MAX = 20;
const FILE_LIMIT = 1_000_000;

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
    const { tasks, result } = change(await load());
    await atomicWrite(storePath(), JSON.stringify({ tasks }, null, 2));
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

export function createGroupTask(input: { roomId: string; title: string; brief?: string; assigneeBotId: string | null; createdBy: string }): Promise<GroupTask> {
  return update((tasks) => {
    const roomTasks = tasks.filter((task) => task.roomId === input.roomId);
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
    return { tasks: [...tasks, task], result: task };
  });
}

export function updateGroupTask(input: { id: string; status?: GroupTaskStatus; threadId?: string | null; assigneeBotId?: string | null; note?: string; by: string }): Promise<GroupTask> {
  return update((tasks) => {
    const index = tasks.findIndex((task) => task.id === input.id);
    if (index < 0) throw new Error("That task no longer exists.");
    const current = tasks[index]!;
    const now = new Date().toISOString();
    const note = input.note?.trim();
    const notes = note ? [...current.notes, { at: now, by: input.by, text: note.slice(0, 1000) }].slice(-NOTE_MAX) : current.notes;
    const next = GroupTaskSchema.parse({
      ...current,
      status: input.status ?? current.status,
      threadId: input.threadId === undefined ? current.threadId : input.threadId,
      assigneeBotId: input.assigneeBotId === undefined ? current.assigneeBotId : input.assigneeBotId,
      notes,
      updatedAt: now,
    });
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
