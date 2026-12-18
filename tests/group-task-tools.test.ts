import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTask, listTasks, updateTask } from "../server/tools/tasks";
import { createGroupTask, listGroupTasks } from "../server/group-tasks";
import { BOT_LABEL, GROUP_CHAT_LABEL, GROUP_THREAD_LABEL } from "../shared/bot";
import { askBot } from "../server/tools/bots";
import { fakeHost, makeBot } from "./helpers";

vi.mock("../server/chats", async (original) => ({ ...(await original<typeof import("../server/chats")>()), startChat: vi.fn(async () => "private-agent") }));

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
  it.each([true, false])("hands a task owner's request through the source topic when the target is saved=%s", async (alreadyLinked) => {
    const worker = makeBot({ id: "bot-worker", name: "Worker" });
    const reviewer = makeBot({ id: "bot-reviewer", name: "Reviewer" });
    const host = fakeHost([worker, reviewer]);
    const values = (await host.values())!;
    const at = "2026-09-27T00:00:00.000Z";
    values.groupChats = [{ id: "room-1", name: "Room", groupId: null, members: [{ botId: worker.id }, { botId: reviewer.id }], threads: [{ id: "source-thread", title: "Source", members: [{ botId: worker.id, agentId: "source-worker" }, { botId: reviewer.id, agentId: alreadyLinked ? "source-reviewer" : null }], createdAt: at, updatedAt: at }], createdAt: at, updatedAt: at }];
    const task = await createGroupTask({ roomId: "room-1", title: "Prepare", assigneeBotId: worker.id, createdBy: "user", start: { requestKey: "request-handoff", sourceThreadId: "source-thread", sourceAgentId: "source-worker" } });
    const workerAgent = task.runs[0]!.agentId;
    const sends: string[] = [];
    const cards: unknown[] = [];
    host.attach({ agents: { list: async () => ({ entries: [{ agent: { id: "source-reviewer", labels: { [BOT_LABEL]: reviewer.id, [GROUP_CHAT_LABEL]: "room-1", [GROUP_THREAD_LABEL]: "source-thread" } } }] }), ref: (id: string) => ({
      refresh: async () => ({ agent: { id, status: "idle", pendingPermissions: [], labels: { [BOT_LABEL]: id === workerAgent ? worker.id : reviewer.id, [GROUP_CHAT_LABEL]: "room-1", [GROUP_THREAD_LABEL]: id === workerAgent ? task.threadId : "source-thread" } } }),
      setMetadata: async () => {},
      send: async () => { sends.push(id); },
      timeline: { append: async (card: unknown) => { cards.push(card); } },
    }) } } as never);
    const result = await askBot.run({ bot: "Reviewer", message: "Please review", wait: false }, { bot: worker, agentId: workerAgent, host, relay: null as never });
    expect(result).toContain("source-reviewer");
    expect(sends).toEqual(["source-reviewer"]);
    expect(cards).toContainEqual(expect.objectContaining({ data: expect.objectContaining({ groupId: "room-1", threadId: "source-thread", targetAgentId: "source-reviewer" }) }));
  });

  it("creates and starts a task with the calling topic as its source", async () => {
    const lead = makeBot({ id: "bot-lead", name: "Lead" });
    const worker = makeBot({ id: "bot-worker", name: "Worker" });
    const host = fakeHost([lead, worker]);
    const values = (await host.values())!;
    const at = "2026-09-27T00:00:00.000Z";
    values.groupChats = [{ id: "room-1", name: "Room", groupId: null, members: [{ botId: lead.id }, { botId: worker.id }], threads: [{ id: "source-thread", title: "Source", members: [{ botId: lead.id, agentId: "lead-agent" }], createdAt: at, updatedAt: at }], createdAt: at, updatedAt: at }];
    const kick = vi.fn();
    expect(typeof host.attachTaskDispatcher).toBe("function");
    host.attachTaskDispatcher({ kick });
    const caller = { bot: lead, agentId: "lead-agent", host, relay: null as never };
    const result = await createTask.run({ title: "Prepare", assignee: "Worker", brief: "Summarize", start_now: true, request_key: "request-1" }, caller);
    const task = (await listGroupTasks("room-1"))[0]!;
    expect(result).toContain(task.id);
    expect(task.runs[0]).toEqual(expect.objectContaining({ state: "queued", sourceThreadId: "source-thread", sourceAgentId: "lead-agent" }));
    expect(kick).toHaveBeenCalled();
  });

  it("discovers a dispatched topic from the ledger before any client opens it", async () => {
    const member = makeBot({ id: "bot-member", name: "Member" });
    const host = fakeHost([member]);
    const values = (await host.values())!;
    const at = "2026-09-27T00:00:00.000Z";
    values.groupChats = [{ id: "room-1", name: "Room", groupId: null, members: [{ botId: member.id }], threads: [], createdAt: at, updatedAt: at }];
    const task = await createGroupTask({ roomId: "room-1", title: "Prepare", assigneeBotId: member.id, createdBy: "user", start: { requestKey: "request-1", sourceThreadId: null, sourceAgentId: null } });

    await host.reserveRoomAgent(task.runs[0]!.agentId, member.id, "room-1", task.runs[0]!.threadId);
    const caller = { bot: member, agentId: task.runs[0]!.agentId, host, relay: null as never };
    expect(await listTasks.available!(caller)).toBe(true);
    expect(await listTasks.run({}, caller)).toContain("Prepare");
    expect(values.groupChats[0]!.threads).toEqual([]);
  });

  it("offers task tools before a new room agent is created", async () => {
    const member = makeBot({ id: "bot-member", name: "Member" });
    const host = fakeHost([member]);
    const values = (await host.values())!;
    const at = "2026-09-27T00:00:00.000Z";
    values.groupChats = [{
      id: "room-1", name: "Room", groupId: null, members: [{ botId: member.id }],
      threads: [{ id: "thread-1", title: "Task", members: [{ botId: member.id, agentId: null }], createdAt: at, updatedAt: at }],
      createdAt: at, updatedAt: at,
    }];
    expect(typeof host.reserveRoomAgent).toBe("function");
    await host.reserveRoomAgent("member-chat", member.id, "room-1", "thread-1");
    const caller = { bot: member, agentId: "member-chat", host, relay: null as never };

    expect(await listTasks.available!(caller)).toBe(true);
    expect(await listTasks.run({}, caller)).toContain("no tasks yet");
    values.groupChats[0]!.threads[0]!.members = [];
    expect(await listTasks.available!(caller)).toBe(false);
  });

  it("offers room tools while a new member session is being associated", async () => {
    const member = makeBot({ id: "bot-member", name: "Member" });
    const host = fakeHost([member]);
    const values = (await host.values())!;
    const at = "2026-09-27T00:00:00.000Z";
    values.groupChats = [{
      id: "room-1", name: "Room", groupId: null, members: [{ botId: member.id }],
      threads: [{ id: "thread-1", title: "Task", members: [{ botId: member.id, agentId: null }], createdAt: at, updatedAt: at }],
      createdAt: at, updatedAt: at,
    }];
    host.attach({ agents: { ref: () => ({ refresh: async () => ({ agent: {
      id: "member-chat", labels: { [BOT_LABEL]: member.id, [GROUP_CHAT_LABEL]: "room-1", [GROUP_THREAD_LABEL]: "thread-1" },
    } }) }) } } as never);
    const caller = { bot: member, agentId: "member-chat", host, relay: null as never };

    expect(await listTasks.available!(caller)).toBe(true);
    expect(await listTasks.run({}, caller)).toContain("no tasks yet");

    values.groupChats[0]!.threads[0]!.members = [];
    expect(await listTasks.available!(caller)).toBe(false);
  });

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
