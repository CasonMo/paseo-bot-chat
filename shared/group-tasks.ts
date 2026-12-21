import { z } from "zod";
import type { GroupChat } from "./bot";

/** A task's lifecycle in a room's ledger. */
export const GroupTaskStatusSchema = z.enum(["todo", "doing", "review", "done", "blocked"]);
export type GroupTaskStatus = z.infer<typeof GroupTaskStatusSchema>;

/** The order the panel shows groups in: active work first, finished last. */
export const GROUP_TASK_STATUSES: readonly GroupTaskStatus[] = ["doing", "review", "blocked", "todo", "done"];

const GroupTaskNoteSchema = z.object({
  at: z.string(),
  /** "user" or the bot id that wrote it. */
  by: z.string().max(100),
  text: z.string().max(1000),
});
export type GroupTaskNote = z.infer<typeof GroupTaskNoteSchema>;

export const GroupTaskRunSchema = z.object({
  id: z.string().min(1).max(100),
  requestKey: z.string().min(1).max(100),
  agentId: z.string().min(1).max(200),
  threadId: z.string().min(1).max(200),
  assigneeBotId: z.string().min(1).max(100),
  sourceThreadId: z.string().max(200).nullable(),
  sourceAgentId: z.string().max(200).nullable(),
  state: z.enum(["queued", "starting", "running", "permission", "finished", "failed", "canceled"]),
  result: z.string().max(4000).nullable().default(null),
  resultTurnId: z.string().max(200).nullable().default(null),
  /** An idle observation may precede the final hook for the same turn. */
  inferredFinish: z.boolean().optional(),
  error: z.string().max(1000).nullable().default(null),
  /** The last failure to report a notice to the source topic; cleared after success. */
  deliveryError: z.string().max(1000).nullable().default(null),
  noticeVersion: z.number().int().nonnegative().default(0),
  deliveredVersion: z.number().int().nonnegative().default(0),
  hidden: z.boolean().default(false),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type GroupTaskRun = z.infer<typeof GroupTaskRunSchema>;

export const TASK_RUN_CARD = { kind: "room-task-run", version: 1 } as const;
export const TaskRunCardSchema = z.object({
  taskId: z.string(), title: z.string().max(200), roomId: z.string(), threadId: z.string(),
  botId: z.string(), agentId: z.string(),
  state: GroupTaskRunSchema.shape.state, taskStatus: GroupTaskStatusSchema,
  result: z.string().max(4000).nullable(), error: z.string().max(1000).nullable(),
  note: z.string().max(1000).nullable(),
});
export type TaskRunCard = z.infer<typeof TaskRunCardSchema>;

export const GroupTaskSchema = z.object({
  id: z.string().regex(/^task-[a-z0-9]+$/),
  roomId: z.string(),
  /** The topic this task runs in; null until the app has created it. */
  threadId: z.string().nullable().default(null),
  title: z.string().min(1).max(200),
  brief: z.string().max(4000).default(""),
  /** A bot in the room; null for an unassigned task. */
  assigneeBotId: z.string().nullable().default(null),
  status: GroupTaskStatusSchema.default("todo"),
  /** "user" or the bot id that created it. */
  createdBy: z.string().max(100),
  notes: z.array(GroupTaskNoteSchema).default([]),
  runs: z.array(GroupTaskRunSchema).default([]),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type GroupTask = z.infer<typeof GroupTaskSchema>;

/** Open tasks: everything that isn't finished. */
export function openTaskCount(tasks: readonly GroupTask[]): number {
  return tasks.filter((task) => task.status !== "done").length;
}

/** Newest first inside a status group. */
export function sortGroupTasks(tasks: readonly GroupTask[]): GroupTask[] {
  return [...tasks].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}

/** The ledger owns automatically dispatched topics, so they survive a closed client. */
export function withTaskThreads(rooms: readonly GroupChat[], tasks: readonly GroupTask[]): GroupChat[] {
  return rooms.map((room) => {
    const threads = [...room.threads];
    const indexOf = (id: string) => threads.findIndex((thread) => thread.id === id);
    for (const task of tasks) {
      if (task.roomId !== room.id) continue;
      const hiddenThreads = new Set(task.runs.filter((run) => run.hidden).map((run) => run.threadId));
      for (const run of task.runs) {
        if (run.hidden) continue;
        const existing = indexOf(run.threadId);
        if (existing >= 0) {
          const thread = threads[existing]!;
          threads[existing] = { ...thread, members: thread.members.map((member) => member.botId === run.assigneeBotId && !member.agentId ? { ...member, agentId: run.agentId } : member) };
          continue;
        }
        threads.push({
          id: run.threadId, taskId: task.id, title: task.title,
          members: [{ botId: run.assigneeBotId, agentId: run.agentId }],
          createdAt: run.createdAt, updatedAt: run.updatedAt,
        });
      }
      // The ledger's threadId is authoritative: show that topic even before a
      // run exists or if the saved room projection lagged behind.
      if (task.threadId && !hiddenThreads.has(task.threadId) && indexOf(task.threadId) < 0) {
        const run = [...task.runs].reverse().find((entry) => entry.threadId === task.threadId && !entry.hidden);
        const assignee = task.assigneeBotId && room.members.some((member) => member.botId === task.assigneeBotId)
          ? task.assigneeBotId
          : run?.assigneeBotId;
        threads.push({
          id: task.threadId, taskId: task.id, title: task.title,
          members: assignee ? [{ botId: assignee, agentId: run?.agentId ?? null }] : [],
          createdAt: run?.createdAt ?? task.createdAt, updatedAt: run?.updatedAt ?? task.updatedAt,
        });
      }
    }
    // Keep topics ordered by creation and stable for equal timestamps so an
    // injected older task topic never becomes the room's "latest".
    const ordered = threads
      .map((thread, index) => ({ thread, index }))
      .sort((a, b) => (Date.parse(a.thread.createdAt) || 0) - (Date.parse(b.thread.createdAt) || 0) || a.index - b.index)
      .map(({ thread }) => thread);
    return { ...room, threads: ordered };
  });
}
