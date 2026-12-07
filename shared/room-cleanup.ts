import type { BotSettingsValues } from "./bot";
import type { Proposal } from "./proposals";

export const ROOM_CLEANUPS_KEY = "@paseo-bot-chat:room-cleanups";

export interface RoomCleanupTask {
  id: string;
  assigneeBotId: string | null;
}

export interface RoomCleanupDeps {
  clearRoomTasks(input: { roomId: string }): Promise<unknown>;
  listTasks(input: { roomId: string }): Promise<{ tasks: readonly RoomCleanupTask[] }>;
  updateTask(input: { id: string; assigneeBotId: null; threadId: null }): Promise<unknown>;
  archiveAgent(agentId: string): Promise<unknown>;
}

export interface RoomCleanupStorage {
  readItem(key: string): Promise<string | null>;
  writeItem(key: string, value: string): Promise<void>;
}

export type RoomCleanupJob =
  | { id: string; kind: "delete_room"; roomId: string; agentIds: string[]; tasks: boolean }
  | { id: string; kind: "update_room"; roomId: string; removedBotIds: string[] };

function findRoom(before: BotSettingsValues, ref: string) {
  return (before.groupChats ?? []).find((room) => room.id === ref || room.name.trim().toLowerCase() === ref.trim().toLowerCase());
}

function findBotId(before: BotSettingsValues, ref: string): string | undefined {
  return before.bots.find((bot) => bot.id === ref || bot.name.trim().toLowerCase() === ref.trim().toLowerCase())?.id;
}

/** The cleanup work implied by an accepted room proposal, resolved against the pre-apply settings. */
export function roomCleanupJobs(proposal: Proposal, before: BotSettingsValues): RoomCleanupJob[] {
  if (proposal.kind !== "changes") return [];
  const jobs: RoomCleanupJob[] = [];
  for (const change of proposal.data.changes) {
    if (change.type === "delete_room") {
      const room = findRoom(before, change.room);
      if (!room) continue;
      const agentIds = [...new Set(room.threads.flatMap((thread) => thread.members.flatMap((member) => (member.agentId ? [member.agentId] : []))))];
      jobs.push({ id: `${proposal.id}:${room.id}:delete`, kind: "delete_room", roomId: room.id, agentIds, tasks: true });
    }
    if (change.type === "update_room" && change.remove_members?.length) {
      const room = findRoom(before, change.room);
      const removedBotIds = [...new Set(change.remove_members.map((ref) => findBotId(before, ref)).filter((id): id is string => !!id))];
      if (room && removedBotIds.length) jobs.push({ id: `${proposal.id}:${room.id}:update`, kind: "update_room", roomId: room.id, removedBotIds });
    }
  }
  return jobs;
}

/** Runs one job; returns what still needs a retry, or null when it is done. */
export async function runRoomCleanup(job: RoomCleanupJob, deps: RoomCleanupDeps): Promise<RoomCleanupJob | null> {
  if (job.kind === "delete_room") {
    let tasks = job.tasks;
    if (tasks) {
      try {
        await deps.clearRoomTasks({ roomId: job.roomId });
        tasks = false;
      } catch {
        // Keep the task cleanup for the next retry.
      }
    }
    const results = await Promise.allSettled(job.agentIds.map((agentId) => deps.archiveAgent(agentId)));
    const agentIds = job.agentIds.filter((_, index) => results[index]?.status === "rejected");
    return tasks || agentIds.length ? { ...job, tasks, agentIds } : null;
  }
  try {
    const { tasks } = await deps.listTasks({ roomId: job.roomId });
    const removed = new Set(job.removedBotIds);
    let failed = false;
    for (const task of tasks) {
      if (!task.assigneeBotId || !removed.has(task.assigneeBotId)) continue;
      try {
        await deps.updateTask({ id: task.id, assigneeBotId: null, threadId: null });
      } catch {
        failed = true;
      }
    }
    return failed ? job : null;
  } catch {
    return job;
  }
}

function parseJobs(raw: string | null): RoomCleanupJob[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((entry): RoomCleanupJob[] => {
      if (!entry || typeof entry !== "object") return [];
      const value = entry as Partial<RoomCleanupJob> & Record<string, unknown>;
      if (typeof value.id !== "string" || typeof value.roomId !== "string") return [];
      if (value.kind === "delete_room" && typeof value.tasks === "boolean" && Array.isArray(value.agentIds)) {
        return [{ id: value.id, kind: "delete_room", roomId: value.roomId, agentIds: value.agentIds.filter((id): id is string => typeof id === "string"), tasks: value.tasks }];
      }
      if (value.kind === "update_room" && Array.isArray(value.removedBotIds)) {
        return [{ id: value.id, kind: "update_room", roomId: value.roomId, removedBotIds: value.removedBotIds.filter((id): id is string => typeof id === "string") }];
      }
      return [];
    });
  } catch {
    return [];
  }
}

export async function readRoomCleanupJobs(storage: RoomCleanupStorage): Promise<RoomCleanupJob[]> {
  return parseJobs(await storage.readItem(ROOM_CLEANUPS_KEY));
}

export async function writeRoomCleanupJobs(storage: RoomCleanupStorage, jobs: readonly RoomCleanupJob[]): Promise<void> {
  await storage.writeItem(ROOM_CLEANUPS_KEY, JSON.stringify(jobs));
}

function mergeJobs(existing: readonly RoomCleanupJob[], added: readonly RoomCleanupJob[]): RoomCleanupJob[] {
  const merged = new Map(existing.map((job) => [job.id, job]));
  for (const job of added) merged.set(job.id, job);
  return [...merged.values()];
}

let tail: Promise<unknown> = Promise.resolve();

/**
 * Adds jobs and runs the persisted queue in order. A failed job stays in device
 * storage, so opening Bot Chat again retries it.
 */
export function flushRoomCleanups(storage: RoomCleanupStorage, deps: RoomCleanupDeps, added: readonly RoomCleanupJob[] = []): Promise<number> {
  const run = tail.then(async () => {
    let jobs: RoomCleanupJob[];
    try {
      jobs = mergeJobs(await readRoomCleanupJobs(storage), added);
      if (added.length) await writeRoomCleanupJobs(storage, jobs);
    } catch {
      if (!added.length) throw new Error("Couldn't read the room cleanup queue.");
      jobs = [...added];
    }
    let failed = 0;
    for (const job of [...jobs]) {
      const remaining = await runRoomCleanup(job, deps);
      jobs = jobs.filter((entry) => entry.id !== job.id);
      if (remaining) {
        jobs.push(remaining);
        failed++;
      }
      await writeRoomCleanupJobs(storage, jobs).catch(() => {});
    }
    return failed;
  });
  tail = run.catch(() => 0);
  return run;
}
