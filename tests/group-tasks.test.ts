import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearRoomTasks, createGroupTask, deleteGroupTask, listGroupTasks, unassignBotTasks, updateGroupTask } from "../server/group-tasks";
import { newTaskThread } from "../shared/group-chat";
import { openTaskCount } from "../shared/group-tasks";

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
