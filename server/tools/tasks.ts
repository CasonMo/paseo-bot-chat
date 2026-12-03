import { z } from "zod";
import { GROUP_TASK_STATUSES, type GroupTask } from "../../shared/group-tasks";
import { createGroupTask, listGroupTasks, updateGroupTask } from "../group-tasks";
import { roomOf, type RoomAsk } from "./bots";
import { defineTool, type ToolCaller } from "./mcp";

async function requireRoom(host: ToolCaller["host"], agentId: string): Promise<RoomAsk> {
  const room = await roomOf(host, agentId);
  if (!room) throw new Error("This chat isn't in a room. Task tools only work in a room topic.");
  return room;
}

function ownerName(room: RoomAsk, task: GroupTask): string {
  if (!task.assigneeBotId) return "unassigned";
  return room.values.bots.find((bot) => bot.id === task.assigneeBotId)?.name ?? task.assigneeBotId;
}

function describeTask(room: RoomAsk, task: GroupTask): string {
  const note = task.notes.at(-1);
  return `- ${task.id} [${task.status}] ${task.title} · ${ownerName(room, task)} · ${task.threadId ? `thread ${task.threadId}` : "no task thread yet"}${note ? `\n  latest note: ${note.text}` : ""}`;
}

export const listTasks = defineTool({
  name: "list_tasks",
  description: "List this room's task ledger: task id, status, assignee and the task's topic. Use it before creating or updating work.",
  input: z.object({}),
  available: async ({ host, agentId }) => !!(await roomOf(host, agentId)),
  async run(_args, caller) {
    const room = await requireRoom(caller.host, caller.agentId);
    const tasks = await listGroupTasks(room.room.id);
    if (tasks.length === 0) return "This room has no tasks yet.";
    const rank = new Map(GROUP_TASK_STATUSES.map((status, index) => [status, index]));
    return [...tasks]
      .sort((a, b) => (rank.get(a.status)! - rank.get(b.status)!) || Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
      .map((task) => describeTask(room, task))
      .join("\n");
  },
});

export const createTask = defineTool({
  name: "create_task",
  description: "Create a task in this room and assign it to a member bot. The room opens a task topic for it and the user sees it in the task ledger. Use update_task to report progress.",
  input: z.object({
    title: z.string().trim().min(1).max(200).describe("Short task title."),
    assignee: z.string().trim().min(1).max(100).describe("The member bot's name or id."),
    brief: z.string().max(4000).optional().describe("What the assignee should do, with any context it needs."),
  }),
  available: async ({ host, agentId }) => !!(await roomOf(host, agentId)),
  async run({ title, assignee, brief }, caller) {
    const room = await requireRoom(caller.host, caller.agentId);
    const members = room.room.members.flatMap((member) => {
      const bot = room.values.bots.find((entry) => entry.id === member.botId);
      return bot ? [bot] : [];
    });
    const key = assignee.trim().toLocaleLowerCase();
    const exact = members.find((bot) => bot.id === assignee.trim());
    const named = members.filter((bot) => bot.name.trim().toLocaleLowerCase() === key);
    if (!exact && named.length > 1) throw new Error(`More than one member is called "${assignee}". Use one of their ids: ${named.map((bot) => bot.id).join(", ")}.`);
    const target = exact ?? named[0];
    if (!target) throw new Error(members.length ? `There's no member called "${assignee}". Assign one of: ${members.map((bot) => bot.name).join(", ")}.` : "This room has no available bots to assign.");
    const task = await createGroupTask({ roomId: room.room.id, title, brief, assigneeBotId: target.id, createdBy: caller.bot.id });
    return `Created ${task.id} [todo] "${task.title}" for ${target.name}. The room creates its task topic; use list_tasks to see updates.`;
  },
});

export const updateTask = defineTool({
  name: "update_task",
  description: "Update a task in this room's ledger: its status (todo, doing, review, done, blocked) and/or a short progress note. The assignee, the task's creator and the global admin may update it.",
  input: z.object({
    task_id: z.string().regex(/^task-[a-z0-9]+$/).describe("The task id from list_tasks."),
    status: z.enum(["todo", "doing", "review", "done", "blocked"]).optional().describe("The task's new status."),
    note: z.string().max(1000).optional().describe("A short note for the user, such as what finished, what is blocked, or a link to review."),
  }),
  available: async ({ host, agentId }) => !!(await roomOf(host, agentId)),
  async run({ task_id, status, note }, caller) {
    const room = await requireRoom(caller.host, caller.agentId);
    const tasks = await listGroupTasks(room.room.id);
    const task = tasks.find((entry) => entry.id === task_id);
    if (!task) throw new Error(`There's no task ${task_id} in this room. Use list_tasks.`);
    if (task.assigneeBotId !== caller.bot.id && task.createdBy !== caller.bot.id && !caller.bot.isAdmin) throw new Error("Only the assignee, the task's creator or the global admin can update this task.");
    if (!status && !note?.trim()) throw new Error("Give a status, a note, or both.");
    const next = await updateGroupTask({ id: task.id, status, note, by: caller.bot.id });
    return `Updated ${next.id} "${next.title}" to ${next.status}.${note?.trim() ? ` Note: ${note.trim()}` : ""}`;
  },
});
