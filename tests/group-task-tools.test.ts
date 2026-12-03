import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTask, listTasks, updateTask } from "../server/tools/tasks";
import { fakeHost, makeBot } from "./helpers";

let home: string;
const previousHome = process.env.PASEO_HOME;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "paseo-bot-chat-task-tools-"));
  process.env.PASEO_HOME = home;
});

afterEach(async () => {
  if (previousHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previousHome;
  await rm(home, { recursive: true, force: true });
});

describe("room task tools", () => {
  it("creates and lists a task, lets the assignee update it, and blocks other members", async () => {
    const scout = makeBot({ id: "bot-scout", name: "Scout" });
    const inbox = makeBot({ id: "bot-inbox", name: "Inbox" });
    const other = makeBot({ id: "bot-other", name: "Other" });
    const host = fakeHost([scout, inbox, other]);
    const values = (await host.values())!;
    const at = "2026-09-27T00:00:00.000Z";
    values.groupChats = [{
      id: "room-1",
      name: "Room",
      groupId: null,
      members: [{ botId: scout.id }, { botId: inbox.id }, { botId: other.id }],
      threads: [{
        id: "thread-1",
        title: "Launch",
        members: [
          { botId: scout.id, agentId: "scout-chat" },
          { botId: inbox.id, agentId: "inbox-chat" },
          { botId: other.id, agentId: "other-chat" },
        ],
        createdAt: at,
        updatedAt: at,
      }],
      createdAt: at,
      updatedAt: at,
    }];
    const caller = (bot: typeof scout, agentId: string) => ({ bot, agentId, host, relay: null as never });

    const created = await createTask.run({ title: "Draft notes", assignee: "Inbox", brief: "Keep it short" }, caller(scout, "scout-chat"));
    const id = /task-[a-z0-9]+/.exec(created)?.[0];
    expect(id).toBeTruthy();
    expect(created).toContain("for Inbox");
    expect(await listTasks.run({}, caller(scout, "scout-chat"))).toContain(`[todo] Draft notes · Inbox`);

    expect(await updateTask.run({ task_id: id!, status: "doing", note: "Started" }, caller(inbox, "inbox-chat"))).toContain("to doing");
    expect(await listTasks.run({}, caller(scout, "scout-chat"))).toContain("latest note: Started");
    await expect(updateTask.run({ task_id: id!, status: "done" }, caller(other, "other-chat"))).rejects.toThrow("Only the assignee");
    await expect(createTask.run({ title: "Not lead", assignee: "Inbox" }, caller(other, "other-chat"))).rejects.toThrow("Only the room lead");
    await expect(updateTask.run({ task_id: "task-nope", status: "done" }, caller(scout, "scout-chat"))).rejects.toThrow("no task");
    await expect(createTask.run({ title: "Missing", assignee: "Nobody" }, caller(scout, "scout-chat"))).rejects.toThrow("no member called");
  });
});
