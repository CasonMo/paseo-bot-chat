import { describe, expect, it } from "vitest";
import { GroupChatSchema, type GroupChat, type GroupChatThread } from "../shared/bot";
import { GROUP_MESSAGE_MARKER, GROUP_PEER_MARKER, addressedBotIds, groupChatThreadIds, groupDisplayText, groupPrompt, groupSystemPrompt, latestThread, mentionQuery, mentionedBotIds, newGroupThread, roomLead, threadOf, withAdminMember, withRoomMembers } from "../shared/group-chat";
import { makeBot } from "./helpers";

const me = makeBot({ id: "bot-1", name: "Alice" });
const tester = makeBot({ id: "bot-2", name: "Tester" });
const thread: GroupChatThread = {
  id: "thread-1",
  title: "主话题",
  members: [
    { botId: me.id, agentId: null },
    { botId: tester.id, agentId: null },
  ],
  createdAt: "2026-12-02T00:00:00.000Z",
  updatedAt: "2026-12-02T00:00:00.000Z",
};
const chat: GroupChat = {
  id: "room-1",
  name: "Example Team",
  groupId: null,
  members: [{ botId: me.id }, { botId: tester.id }],
  threads: [thread],
  createdAt: "2026-12-02T00:00:00.000Z",
  updatedAt: "2026-12-02T00:00:00.000Z",
};

describe("group chat prompts", () => {
  it("names the room, its members, recent messages and the user's words", () => {
    const prompt = groupPrompt({
      chat,
      self: me,
      bots: [me, tester],
      history: [{ speaker: null, text: "先看测试报告" }, { speaker: tester.name, text: "报告在 /tmp/report.md" }],
      text: "那就发我结论",
    });
    expect(prompt).toContain("【群聊「Example Team」】");
    expect(prompt).toContain("你是「Alice」");
    expect(prompt).toContain("群成员：Alice、Tester");
    expect(prompt).toContain("用户：先看测试报告");
    expect(prompt).toContain("Tester：报告在 /tmp/report.md");
    expect(prompt).toContain(`${GROUP_MESSAGE_MARKER}\n\n那就发我结论`);
  });

  it("strips the wrapper for display and leaves ordinary text alone", () => {
    expect(groupDisplayText(`【群聊「x」】\n\n${GROUP_MESSAGE_MARKER}\n\n  你好  `)).toBe("你好  ");
    expect(groupDisplayText("你好")).toBe("你好");
  });

  it("defaults a stored room's optional fields", () => {
    const parsed = GroupChatSchema.parse({ id: "r", name: "Room", createdAt: "a", updatedAt: "b", members: [{ botId: "bot-1" }] });
    expect(parsed.groupId).toBeNull();
    expect(parsed.threads).toEqual([]);
  });

  it("routes @mentions, @everyone and plain messages", () => {
    const members = [
      { botId: "bot-1", name: "Code" },
      { botId: "bot-2", name: "Code Review" },
      { botId: "bot-3", name: "Tester" },
    ];
    expect(addressedBotIds("帮我看一下", members)).toEqual(["bot-1", "bot-2", "bot-3"]);
    expect(addressedBotIds("@everyone 帮我看一下", members)).toEqual(["bot-1", "bot-2", "bot-3"]);
    expect(addressedBotIds("@所有人 帮我看一下", members)).toEqual(["bot-1", "bot-2", "bot-3"]);
    expect(addressedBotIds("@Code Review 帮我看一下", members)).toEqual(["bot-2"]);
    expect(addressedBotIds("@Tester 帮我看一下", members)).toEqual(["bot-3"]);
    expect(addressedBotIds("帮我看一下", members, ["bot-1"])).toEqual(["bot-1"]);
    expect(addressedBotIds("@everyonefoo @Tester 帮我看一下", members)).toEqual(["bot-3"]);
    expect(addressedBotIds("@所有人foo @Tester 帮我看一下", members)).toEqual(["bot-3"]);
  });

  it("relays explicit names even when the reply quotes @everyone", () => {
    const members = [{ botId: "bot-1", name: "AdminBot" }, { botId: "bot-2", name: "Code Review" }];
    const reply = "建议文案写 @everyone，但这条结论请 @AdminBot 处理。";
    expect(mentionedBotIds(reply, members)).toEqual(["bot-1", "bot-2"]);
    expect(mentionedBotIds(reply, members, { includeEveryone: false })).toEqual(["bot-1"]);
  });

  it("tells the lead it routes messages that name no one", () => {
    const prompt = groupPrompt({ chat, self: me, bots: [me, tester], history: [], text: "帮我看一下", router: true });
    expect(prompt).toContain("这条消息没有点名；你是主智能体");
    expect(prompt).not.toContain("只发给了");
  });

  it("tells members that unnamed messages go to the lead or host-wide Jev routing without claiming to be the lead", () => {
    const prompt = groupSystemPrompt(chat, tester, [me, tester]);
    expect(prompt).toContain("goes to the room lead, or to one active member when Jev smart routing is enabled for this host");
    expect(prompt).not.toContain("room's message routing");
    expect(prompt).toContain("do not claim to be the room lead or an admin unless you are");
  });

  it("gives a task topic its title and brief", () => {
    const prompt = groupPrompt({ chat, self: me, bots: [me, tester], history: [], text: "开始", task: { title: "Draft notes", brief: "Keep it short" } });
    expect(prompt).toContain("当前任务：「Draft notes」");
    expect(prompt).toContain("说明：Keep it short");
  });

  it("marks a member's reply relayed by an @mention as a peer message", () => {
    const prompt = groupPrompt({ chat, self: tester, bots: [me, tester], history: [], text: "看下这个 diff @Tester", peer: me.name });
    expect(prompt).toContain("群成员「Alice」@ 了你");
    expect(prompt).toContain(`${GROUP_PEER_MARKER}\n\n看下这个 diff @Tester`);
    expect(prompt).not.toContain(GROUP_MESSAGE_MARKER);
    expect(groupDisplayText(prompt)).toBe("看下这个 diff @Tester");
  });

  it("tells a bot when only some members were addressed", () => {
    const prompt = groupPrompt({ chat, self: me, bots: [me, tester], history: [], text: "看一下", recipients: [tester.name] });
    expect(prompt).toContain("这条消息只发给了：Tester");
  });

  it("opens a mention list only while @ is being typed", () => {
    expect(mentionQuery("看一下")).toBeNull();
    expect(mentionQuery("看一下 @")).toBe("");
    expect(mentionQuery("看一下 @Tes")).toBe("Tes");
    expect(mentionQuery("看一下 @Tes ")).toBeNull();
  });

  it("lists the agent ids group chats started", () => {
    const withThreads = { ...chat, threads: [{ ...thread, members: [{ botId: me.id, agentId: "agent-1" }, { botId: tester.id, agentId: null }] }] };
    expect([...groupChatThreadIds([withThreads])]).toEqual(["agent-1"]);
    expect(groupChatThreadIds(undefined).size).toBe(0);
  });

  it("adds a fresh topic for the room's bots and switches between topics", () => {
    const next = newGroupThread(chat, "thread-2", "话题 2", "2026-12-02T01:00:00.000Z");
    expect(next.members).toEqual([
      { botId: me.id, agentId: null },
      { botId: tester.id, agentId: null },
    ]);
    const room = { ...chat, threads: [thread, next] };
    expect(latestThread(room)?.id).toBe("thread-2");
    expect(threadOf(room, "thread-1")?.title).toBe("主话题");
    expect(threadOf(room, "missing")).toBeNull();
  });

  it("picks the last-created topic even when an older task topic was appended last", () => {
    const older = { ...thread, id: "task-topic", createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-03T00:00:00.000Z" };
    const newer = { ...thread, id: "newer", createdAt: "2026-12-02T00:00:00.000Z", updatedAt: "2026-12-02T00:00:00.000Z" };
    const olderUpdated = { ...thread, id: "old-updated", createdAt: "2026-11-30T00:00:00.000Z", updatedAt: "2026-12-04T00:00:00.000Z" };
    expect(latestThread({ ...chat, threads: [olderUpdated, newer, older] })?.id).toBe("newer");
    // Equal timestamps keep the historical "last added wins" rule.
    expect(latestThread({ ...chat, threads: [{ ...newer, id: "first" }, { ...newer, id: "second" }] })?.id).toBe("second");
  });

  it("keeps task topics out of room member rewrites", () => {
    const taskThread = { ...thread, id: "task-thread", taskId: "task-1", members: [{ botId: tester.id, agentId: null }] };
    const next = withRoomMembers({ ...chat, threads: [thread, taskThread] }, [me.id, tester.id, "bot-3"], "2026-12-03T00:00:00.000Z");
    expect(next.threads.find((entry) => entry.id === "task-thread")!.members).toEqual([{ botId: tester.id, agentId: null }]);
    expect(next.threads[0]!.members.map((member) => member.botId)).toEqual([me.id, tester.id, "bot-3"]);
  });

  it("edits a room's members and keeps the agents of bots that stay", () => {
    const before = {
      ...chat,
      members: [{ botId: me.id }, { botId: tester.id }],
      threads: [{ ...thread, members: [{ botId: me.id, agentId: "agent-1" }, { botId: tester.id, agentId: "agent-2" }] }],
    };
    const after = withRoomMembers(before, [tester.id, "bot-admin"], "2026-12-02T02:00:00.000Z");
    expect(after.members).toEqual([{ botId: tester.id }, { botId: "bot-admin" }]);
    expect(after.threads[0]!.members).toEqual([
      { botId: tester.id, agentId: "agent-2" },
      { botId: "bot-admin", agentId: null },
    ]);
  });

  it("keeps the admin first in every room and makes it the room's lead", () => {
    expect(withAdminMember([tester.id, "bot-admin"], "bot-admin")).toEqual(["bot-admin", tester.id]);
    expect(withAdminMember([tester.id], null)).toEqual([tester.id]);
    expect(roomLead({ members: [{ botId: tester.id }, { botId: "bot-admin" }] }, "bot-admin", me.id)).toBe("bot-admin");
    expect(roomLead({ members: [{ botId: me.id }, { botId: tester.id }] }, "bot-admin", me.id)).toBe(me.id);
    expect(roomLead({ members: [{ botId: tester.id }] }, null, null)).toBe(tester.id);
  });
});
