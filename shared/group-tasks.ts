import { z } from "zod";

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
