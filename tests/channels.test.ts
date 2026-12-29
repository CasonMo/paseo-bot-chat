import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChannelReplies } from "../server/channel-replies";
import { ChannelManager, listBotTopics, listRoomTopics, pickRoomBot } from "../server/channel-manager";
import { setLocale } from "../server/i18n";
import { decodeBotCardAction, encodeBotCardAction } from "../server/bot-cards";
import { FeishuChannel, feishuButtonCard, feishuMenuCard } from "../server/feishu-channel";
import { wecomButtonCard, wecomCardActionKey, wecomMenuCard } from "../server/wecom-channel";
import { BotsHost } from "../server/host";
import { createGroupTask, updateGroupTask } from "../server/group-tasks";
import { sendExternalMessage } from "../server/tools/channels";
import {
  channelSubscriptionsForAgent,
  listChannelBindings,
  migrateLegacyChannels,
  readChannelConversation,
  recordChannelSubscription,
  redactedChannelStatuses,
  removeChannelBinding,
  saveChannelBinding,
  writeChannelConversation,
} from "../server/channel-store";
import { BOT_LABEL, GROUP_CHAT_LABEL, GROUP_THREAD_LABEL, type BotSettingsValues, type GroupChat } from "../shared/bot";
import { CHANNEL_CONVERSATION_LABEL, CHANNEL_LABEL, CHANNEL_TARGET_LABEL, parseChannelCommand } from "../shared/channels";
import { fakeHost, makeBot, NOW } from "./helpers";

let home: string;
const previousHome = process.env.PASEO_HOME;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "paseo-bot-chat-channels-"));
  process.env.PASEO_HOME = home;
  // Existing assertions in this file describe the Chinese wording; keep that
  // locale fixed here. New English cases set it explicitly.
  setLocale("zh");
});

afterEach(async () => {
  if (previousHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previousHome;
  await rm(home, { recursive: true, force: true });
});

describe("external channel store", () => {
  it("saves credentials 0600 and never returns the secrets in status", async () => {
    await saveChannelBinding({
      targetKind: "bot",
      targetId: "bot-1",
      wecom: { botId: "wecom-bot-1", secret: "wecom-test-credential" },
      feishu: { appId: "cli_1234567890abcdef", appSecret: "feishu-test-credential" },
    });

    const bindings = await listChannelBindings();
    expect(bindings[0]?.wecom?.secret).toBe("wecom-test-credential");
    expect(bindings[0]?.feishu?.appSecret).toBe("feishu-test-credential");

    const statuses = await redactedChannelStatuses(() => ({ state: "connected", error: null }));
    expect(statuses[0]).toMatchObject({
      targetKind: "bot",
      targetId: "bot-1",
      wecom: { configured: true, account: "wecom-bot-1", state: "connected" },
      feishu: { configured: true, account: "cli_1234567890abcdef", state: "connected" },
    });
    expect(JSON.stringify(statuses)).not.toContain("wecom-test-credential");
    expect(JSON.stringify(statuses)).not.toContain("feishu-test-credential");

    const info = await stat(join(home, "plugin-data", "paseo-bot-chat", "channels.json"));
    expect(info.mode & 0o777).toBe(0o600);
  });

  it("keeps a saved secret when the id is unchanged and the secret is left blank", async () => {
    await saveChannelBinding({ targetKind: "bot", targetId: "bot-1", wecom: { botId: "wecom-bot-1", secret: "first" } });
    await saveChannelBinding({ targetKind: "bot", targetId: "bot-1", wecom: { botId: "wecom-bot-1" } });
    expect((await listChannelBindings())[0]?.wecom?.secret).toBe("first");
    await expect(saveChannelBinding({ targetKind: "bot", targetId: "bot-1", wecom: { botId: "wecom-bot-2" } })).rejects.toThrow(/secret/i);
  });

  it("keeps one external account on one target and removes one platform at a time", async () => {
    await saveChannelBinding({
      targetKind: "bot",
      targetId: "bot-1",
      wecom: { botId: "wecom-bot-1", secret: "s" },
      feishu: { appId: "cli_1234567890abcdef", appSecret: "f" },
    });
    await expect(saveChannelBinding({ targetKind: "bot", targetId: "bot-2", wecom: { botId: "wecom-bot-1", secret: "s" } })).rejects.toThrow(/already bound/i);
    await expect(saveChannelBinding({ targetKind: "room", targetId: "room-1", wecom: { botId: "wecom-bot-1", secret: "s" } })).rejects.toThrow(/already bound/i);
    await saveChannelBinding({ targetKind: "room", targetId: "room-1", wecom: { botId: "wecom-room-1", secret: "s" } });
    expect((await listChannelBindings()).some((entry) => entry.targetKind === "room" && entry.targetId === "room-1")).toBe(true);

    await removeChannelBinding("bot", "bot-1", "wecom");
    const binding = (await listChannelBindings()).find((entry) => entry.targetKind === "bot" && entry.targetId === "bot-1");
    expect(binding?.wecom).toBeNull();
    expect(binding?.feishu?.appId).toBe("cli_1234567890abcdef");
    await expect(saveChannelBinding({ targetKind: "bot", targetId: "bot-2", feishu: { appId: "not-an-app-id", appSecret: "f" } })).rejects.toThrow(/cli_/);
  });

  it("keeps the selected topic and the last menu per external conversation", async () => {
    const topic = { id: "chat:agent-1", label: "发布检查", kind: "chat" as const, botId: "bot-1", agentId: "agent-1", roomId: null, threadId: null };
    await writeChannelConversation({
      key: "wecom:account:bot:bot-1:chat-1",
      botId: "bot-1",
      platform: "wecom",
      account: "wecom-account",
      targetKind: "bot",
      targetId: "bot-1",
      externalChatId: "chat-1",
      selected: topic,
      topics: [topic],
      scope: { kind: "bot", id: "bot-1", label: "发布检查" },
      scopeOptions: [],
      menuKind: null,
      menuPage: 0,
      menuAt: null,
      updatedAt: "2026-12-15T00:00:00.000Z",
    });
    const saved = await readChannelConversation("wecom:account:bot:bot-1:chat-1");
    expect(saved?.selected).toEqual(topic);
    expect(saved?.topics).toEqual([topic]);
    expect(await readChannelConversation("missing")).toBeNull();
  });

  it("keeps one subscription per agent and external conversation", async () => {
    const base = {
      agentId: "agent-1",
      key: "wecom:account:bot:bot-1:chat-1",
      platform: "wecom" as const,
      account: "account",
      targetKind: "bot" as const,
      targetId: "bot-1",
      externalChatId: "chat-1",
      label: "审批监听",
    };
    await recordChannelSubscription(base);
    await recordChannelSubscription({ ...base, label: "审批监听（更新）" });
    const subscriptions = await channelSubscriptionsForAgent("agent-1");
    expect(subscriptions).toHaveLength(1);
    expect(subscriptions[0]?.label).toBe("审批监听（更新）");
    expect(await channelSubscriptionsForAgent("agent-2")).toEqual([]);
  });

  it("migrates a legacy bot binding to one global binding", async () => {
    await saveChannelBinding({ targetKind: "bot", targetId: "bot-1", wecom: { botId: "legacy-wecom", secret: "legacy-secret" } });
    const topic = { id: "chat:agent-legacy", label: "旧审批", kind: "chat" as const, botId: "bot-1", agentId: "agent-legacy", roomId: null, threadId: null };
    await writeChannelConversation({
      key: "wecom:legacy-wecom:bot:bot-1:legacy-chat",
      botId: "bot-1",
      platform: "wecom",
      account: "legacy-wecom",
      targetKind: "bot",
      targetId: "bot-1",
      externalChatId: "legacy-chat",
      selected: topic,
      topics: [topic],
      scope: { kind: "bot", id: "bot-1", label: "旧审批" },
      scopeOptions: [],
      menuKind: null,
      menuPage: 0,
      menuAt: null,
      updatedAt: "2026-12-15T00:00:00.000Z",
    });
    await migrateLegacyChannels();
    const bindings = await listChannelBindings();
    expect(bindings).toEqual([expect.objectContaining({ targetKind: "global", targetId: "global", wecom: expect.objectContaining({ botId: "legacy-wecom" }) })]);
    expect(await readChannelConversation("wecom:legacy-wecom:bot:bot-1:legacy-chat")).toBeNull();
    expect((await readChannelConversation("wecom:legacy-wecom:global:global:legacy-chat"))?.selected?.botId).toBe("bot-1");
  });
});

/** The SDK distinguishes a provider id from the original client message. */
function replyPage(clientMessageId: string, text: string) {
  return { entries: [
    { turnId: "demo-turn", item: { type: "user_message", messageId: "provider-id", clientMessageId } },
    { turnId: "demo-turn", item: { type: "assistant_message", text } },
  ], hasOlder: false, error: null };
}

describe("external channel routing helpers", () => {
  const now = "2026-12-15T00:00:00.000Z";
  const room = {
    id: "room-1",
    name: "Ops",
    groupId: "team-1",
    members: [{ botId: "bot-1" }, { botId: "bot-2" }, { botId: "bot-3" }],
    threads: [],
    createdAt: now,
    updatedAt: now,
  } satisfies GroupChat;
  const values = {
    bots: [makeBot({ id: "bot-1", name: "First" }), makeBot({ id: "bot-2", name: "Lead" }), makeBot({ id: "bot-3", name: "Archived", archived: true })],
    history: [],
    groups: [{ id: "team-1", name: "Team", logo: null, leadId: "bot-2", memberIds: ["bot-1", "bot-2"], instructions: "", createdAt: now, updatedAt: now }],
    groupChats: [room],
  } satisfies BotSettingsValues;

  it("picks the team lead for a room, falls back to the first active member, and skips archived bots", () => {
    expect(pickRoomBot(values, room)?.id).toBe("bot-2");
    expect(pickRoomBot({ ...values, groups: [] }, room)?.id).toBe("bot-1");
    expect(pickRoomBot(values, { ...room, members: [{ botId: "bot-3" }] })).toBeNull();
  });

  it("lists a task topic assigned to a member other than the room lead", async () => {
    const thread = { id: "task-thread", taskId: "task-1", title: "Task", members: [{ botId: "bot-1", agentId: "task-agent" }], createdAt: now, updatedAt: now };
    const roomValues = { ...values, groupChats: [{ ...room, threads: [thread] }] };
    const host = new BotsHost({ read: async () => ({ status: "ready", values: roomValues, revision: "1" }) } as never);
    host.attach({ agents: { list: async () => ({ entries: [] }) } } as never);

    const topics = await listRoomTopics(host, roomValues, room.id);
    expect(topics).toEqual([expect.objectContaining({ threadId: "task-thread", botId: "bot-1", agentId: "task-agent" })]);
    expect(await listBotTopics(host, roomValues, "bot-1")).toEqual([
      expect.objectContaining({ threadId: "task-thread", botId: "bot-2", agentId: "task-agent" }),
    ]);
  });

  it("keeps a stored topic handler in room and bot topic lists without crossing topics", async () => {
    const threads = [
      { id: "thread-1", title: "One", members: [{ botId: "bot-1", agentId: "a11" }, { botId: "bot-2", agentId: "a12" }], createdAt: now, updatedAt: now },
      { id: "thread-2", title: "Two", members: [{ botId: "bot-1", agentId: "a21" }, { botId: "bot-2", agentId: "a22" }], createdAt: now, updatedAt: now },
    ];
    const roomValues = { ...values, groups: [], groupChats: [{ ...room, threads }] };
    const conversation = {
      selected: { id: "room:room-1:thread-1", label: "Ops · One", kind: "room" as const, botId: "bot-2", agentId: "a12", roomId: "room-1", threadId: "thread-1" },
      topics: [],
    };
    const host = new BotsHost({ read: async () => ({ status: "ready", values: roomValues, revision: "1" }) } as never);
    host.attach({ agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) } } as never);

    const roomTopics = await listRoomTopics(host, roomValues, room.id, conversation as never);
    expect(roomTopics).toEqual([
      expect.objectContaining({ threadId: "thread-1", botId: "bot-2", agentId: "a12" }),
      expect.objectContaining({ threadId: "thread-2", botId: "bot-1", agentId: "a21" }),
    ]);
    const botTopics = await listBotTopics(host, roomValues, "bot-1", undefined, conversation as never);
    expect(botTopics).toEqual([
      expect.objectContaining({ threadId: "thread-1", botId: "bot-2", agentId: "a12" }),
      expect.objectContaining({ threadId: "thread-2", botId: "bot-1", agentId: "a21" }),
    ]);
  });

  it("prefers live or freshly discovered topic agents over a stale stored id", async () => {
    const threads = [
      { id: "thread-1", title: "One", members: [{ botId: "bot-2", agentId: "live-agent" }], createdAt: now, updatedAt: now },
      { id: "thread-2", title: "Two", members: [{ botId: "bot-2", agentId: null }], createdAt: now, updatedAt: now },
      { id: "thread-3", title: "Three", members: [{ botId: "bot-2", agentId: null }], createdAt: now, updatedAt: now },
    ];
    const roomValues = { ...values, groupChats: [{ ...room, threads }] };
    const conversation = {
      selected: { id: "room:room-1:thread-1", label: "Ops · One", kind: "room" as const, botId: "bot-2", agentId: "stale-1", roomId: "room-1", threadId: "thread-1" },
      topics: [
        { id: "room:room-1:thread-2", label: "Ops · Two", kind: "room" as const, botId: "bot-2", agentId: "stale-2", roomId: "room-1", threadId: "thread-2" },
        { id: "room:room-1:thread-3", label: "Ops · Three", kind: "room" as const, botId: "bot-2", agentId: "stale-3", roomId: "room-1", threadId: "thread-3" },
      ],
    };
    const host = new BotsHost({ read: async () => ({ status: "ready", values: roomValues, revision: "1" }) } as never);
    host.attach({ agents: { list: async () => ({
      entries: [{ agent: { id: "fresh-agent", archivedAt: null, labels: { [BOT_LABEL]: "bot-2", [GROUP_CHAT_LABEL]: room.id, [GROUP_THREAD_LABEL]: "thread-2" } } }],
      pageInfo: { hasMore: false },
    }) } } as never);

    const topics = await listRoomTopics(host, roomValues, room.id, conversation as never);
    expect(topics).toEqual([
      expect.objectContaining({ threadId: "thread-1", botId: "bot-2", agentId: "live-agent" }),
      expect.objectContaining({ threadId: "thread-2", botId: "bot-2", agentId: "fresh-agent" }),
      expect.objectContaining({ threadId: "thread-3", botId: "bot-2", agentId: "stale-3" }),
    ]);
  });

  it("sends an external task-topic message to its assignee with the task brief", async () => {
    const task = await createGroupTask({ roomId: room.id, title: "Prepare notes", brief: "Keep the outcome brief", assigneeBotId: "bot-1", createdBy: "user" });
    const thread = { id: "task-thread", taskId: task.id, title: "Task", members: [{ botId: "bot-1", agentId: "task-agent" }], createdAt: now, updatedAt: now };
    await updateGroupTask({ id: task.id, threadId: thread.id, by: "user" });
    const roomValues = { ...values, groupChats: [{ ...room, threads: [thread] }] };
    const host = new BotsHost({ read: async () => ({ status: "ready", values: roomValues, revision: "1" }) } as never);
    const sends: { agentId: string; text: string }[] = [];
    host.attach({ agents: {
      list: async () => ({ entries: [{ agent: { id: "lead-agent", updatedAt: now, archivedAt: null, labels: { [BOT_LABEL]: "bot-2", [GROUP_CHAT_LABEL]: room.id, [GROUP_THREAD_LABEL]: thread.id } } }] }),
      ref: (agentId: string) => ({
        refresh: async () => ({ agent: { id: agentId, archivedAt: null, labels: { [BOT_LABEL]: agentId === "lead-agent" ? "bot-2" : "bot-1", [GROUP_CHAT_LABEL]: room.id, [GROUP_THREAD_LABEL]: thread.id } } }),
        send: async (text: string) => { sends.push({ agentId, text }); },
        waitForFinish: async () => ({ status: "idle", lastMessage: "Done" }),
        timeline: { refetch: async () => ({ entries: [] }) },
      }),
    } } as never);
    const manager = new ChannelManager(host, {} as never);
    const replies: string[] = [];
    const message = (text: string) => ({ id: `test-${replies.length}`, conversationId: "external-group", text, ack: async () => {}, reply: async (value: string) => { replies.push(value); } });
    const binding = { targetKind: "room" as const, targetId: room.id, wecom: null, feishu: null };
    const handle = (text: string) => (manager as unknown as { handle: (...args: unknown[]) => Promise<void> }).handle("wecom", "test-account", binding, message(text), "wecom:test-account:room:room-1:external-group");

    await handle("/话题");
    await handle("/话题 1");
    await handle("Please begin");
    expect(sends).toHaveLength(1);
    expect(sends[0]).toEqual(expect.objectContaining({ agentId: "task-agent", text: expect.stringContaining("Keep the outcome brief") }));
  });

  it("parses topic commands in Chinese and English", () => {
    expect(parseChannelCommand("/话题")).toEqual({ kind: "list" });
    expect(parseChannelCommand("/topic 2")).toEqual({ kind: "select", index: 2 });
    expect(parseChannelCommand("/当前")).toEqual({ kind: "current" });
    expect(parseChannelCommand("/new")).toEqual({ kind: "new" });
    expect(parseChannelCommand("/chats")).toEqual({ kind: "chats" });
    expect(parseChannelCommand("/bots 2")).toEqual({ kind: "bots", index: 2 });
    expect(parseChannelCommand("@AdminBot /话题 3")).toEqual({ kind: "select", index: 3 });
    expect(parseChannelCommand("帮我部署")).toEqual({ kind: "none" });
    expect(parseChannelCommand("/其他命令")).toEqual({ kind: "none" });
  });

  it("builds paginated number menus for WeCom and Feishu", () => {
    const menu = { kind: "topics" as const, title: "选择话题", items: ["a", "b", "c", "d", "e"], page: 0, pageSize: 4 };
    const wecom = wecomMenuCard(menu);
    expect(wecom.task_id).toMatch(/^menu-[a-z0-9-]+$/);
    expect(wecom.button_list?.map((button) => button.key)).toEqual(["item:0", "item:1", "item:2", "item:3", "page:1"]);
    expect(wecom.button_list?.map((button) => button.text)).toEqual(["1", "2", "3", "4", "下一页"]);
    const last = wecomMenuCard({ ...menu, page: 1 });
    expect(last.button_list?.map((button) => button.key)).toEqual(["item:4", "page:0"]);
    expect(last.button_list?.map((button) => button.text)).toEqual(["1", "上一页"]);
    const feishu = feishuMenuCard(menu) as { elements: { text?: { content?: string }; actions?: { value: unknown; text?: { content?: string } }[] }[] };
    expect(feishu.elements[0]?.text?.content).toContain("1、a");
    expect(feishu.elements[0]?.text?.content).toContain("第 1/2 页");
    expect(feishu.elements[1]?.actions?.map((button) => button.value)).toEqual([
      { action: "item", index: 0 },
      { action: "item", index: 1 },
      { action: "item", index: 2 },
      { action: "item", index: 3 },
      { action: "page", page: 1 },
    ]);
  });

  it("builds menu cards in the locale Paseo reports", () => {
    const menu = { kind: "topics" as const, title: "Choose a topic", items: ["a", "b", "c", "d", "e"], page: 0, pageSize: 4 };
    setLocale("en");
    expect(wecomMenuCard(menu).button_list?.map((button) => button.text)).toEqual(["1", "2", "3", "4", "Next"]);
    const feishu = feishuMenuCard(menu) as { elements: { text?: { content?: string } }[] };
    expect(feishu.elements[0]?.text?.content).toContain("Page 1 of 2");

    setLocale("zh");
    expect(wecomMenuCard(menu).button_list?.map((button) => button.text)).toEqual(["1", "2", "3", "4", "下一页"]);
    const chinese = feishuMenuCard(menu) as { elements: { text?: { content?: string } }[] };
    expect(chinese.elements[0]?.text?.content).toContain("第 1/2 页");
  });

  it("round-trips generic card buttons and builds both card formats", () => {
    const button = { text: "同意", action: "approval:approve:12:34" };
    const key = encodeBotCardAction("agent-1", button);
    expect(decodeBotCardAction(key)).toEqual({ agentId: "agent-1", action: button.action, text: button.text });
    expect(decodeBotCardAction("item:0")).toBeNull();

    const wecom = wecomButtonCard("需要你处理", "请选择处理方式", [{ text: button.text, key }]);
    expect(wecom.card_type).toBe("button_interaction");
    expect(wecom.button_list?.[0]).toMatchObject({ text: "同意", key });
    expect(wecom.sub_title_text).toContain("请选择处理方式");

    const feishu = feishuButtonCard("需要你处理", "请选择处理方式", [{ text: button.text, key }]);
    const elements = feishu.elements as { actions?: { value: unknown }[] }[];
    expect(elements[1]?.actions?.[0]?.value).toEqual({ action: "bot", key });
  });

  it("reads the nested WeCom card callback key", () => {
    expect(wecomCardActionKey({ eventtype: "template_card_event", template_card_event: { event_key: "topic:2" } })).toBe("topic:2");
    expect(wecomCardActionKey({ event_key: "topic:1" })).toBe("topic:1");
    expect(wecomCardActionKey({})).toBeNull();
  });

  it("keeps Feishu parent_id as a quote signal without treating root_id as one", () => {
    const messages: Array<{ id: string; text: string; quoteId?: string; quote?: string }> = [];
    const channel = new FeishuChannel("cli_test_app", "secret", (message) => messages.push(message));
    const receive = (channel as unknown as { receive: (event: unknown) => void }).receive.bind(channel);
    receive({
      sender: { sender_type: "user" },
      message: {
        message_id: "om_1", chat_id: "oc_1", chat_type: "p2p", message_type: "text",
        content: JSON.stringify({ text: "回复" }), parent_id: "om_parent", root_id: "om_root",
      },
    });
    expect(messages[0]).toMatchObject({ id: "om_1", text: "回复", quoteId: "om_parent" });
    expect(messages[0]!.quote).toBeUndefined();
    receive({
      sender: { sender_type: "user" },
      message: {
        message_id: "om_2", chat_id: "oc_1", chat_type: "group", message_type: "text",
        content: JSON.stringify({ text: "@_user_1 继续" }), mentions: [{ key: "@_user_1" }], root_id: "om_root_only",
      },
    });
    expect(messages[1]).toMatchObject({ id: "om_2", text: "继续" });
    expect(messages[1]!.quoteId).toBeUndefined();
  });

  it("lists private chats and room topics, skipping archived and room agents", async () => {
    const settings = { read: async () => ({ status: "ready" as const, values, revision: "1" }) };
    const host = new BotsHost(settings as never);
    host.attach({
      agents: {
        list: async () => ({
          entries: [
            { agent: { id: "chat-1", title: "发布检查", updatedAt: now, archivedAt: null, labels: { [BOT_LABEL]: "bot-1" } } },
            { agent: { id: "chat-2", title: "Archived", updatedAt: now, archivedAt: now, labels: { [BOT_LABEL]: "bot-1" } } },
            { agent: { id: "chat-3", title: "Room agent", updatedAt: now, archivedAt: null, labels: { [BOT_LABEL]: "bot-1", [GROUP_CHAT_LABEL]: "room-1" } } },
            { agent: { id: "chat-4", title: "另一个企微会话", updatedAt: now, archivedAt: null, labels: { [BOT_LABEL]: "bot-1", [CHANNEL_LABEL]: "wecom", [CHANNEL_CONVERSATION_LABEL]: "other-chat", [CHANNEL_TARGET_LABEL]: "bot:bot-1" } } },
          ],
          pageInfo: { hasMore: false },
        }),
      },
    } as never);
    const roomWithThread = { ...room, threads: [{ id: "thread-1", title: "发布", members: [{ botId: "bot-1", agentId: "agent-room" }], createdAt: now, updatedAt: now }] };
    const topics = await listBotTopics(host, { ...values, groupChats: [roomWithThread] }, "bot-1");
    expect(topics.map((topic) => topic.id)).toEqual(expect.arrayContaining(["chat:chat-1", "room:room-1:thread-1"]));
    expect(topics.some((topic) => topic.label === "Archived" || topic.label === "Room agent")).toBe(false);
    const roomOnly = await listBotTopics(host, { ...values, groupChats: [roomWithThread] }, "bot-1", "room-1");
    expect(roomOnly.map((topic) => topic.id)).toEqual(["room:room-1:thread-1"]);
    const filtered = await listBotTopics(host, values, "bot-1", undefined, {
      key: "wecom:account:bot:bot-1:chat-1",
      botId: "bot-1",
      platform: "wecom",
      account: "account",
      targetKind: "bot",
      targetId: "bot-1",
      externalChatId: "chat-1",
      selected: null,
      topics: [],
      scope: null,
      scopeOptions: [],
      menuKind: null,
      menuPage: 0,
      menuAt: null,
      updatedAt: now,
    });
    expect(filtered.map((topic) => topic.id)).toContain("chat:chat-1");
    expect(filtered.map((topic) => topic.id)).not.toContain("chat:chat-4");
  });

  it("lists topics, selects one, then sends the next message to that chat", async () => {
    const settings = { read: async () => ({ status: "ready" as const, values, revision: "1" }) };
    const host = new BotsHost(settings as never);
    const sends: { text: string; messageId?: string }[] = [];
    host.attach({
      agents: {
        list: async () => ({
          entries: [{ agent: { id: "chat-1", title: "发布检查", updatedAt: now, archivedAt: null, labels: { [BOT_LABEL]: "bot-1" } } }],
          pageInfo: { hasMore: false },
        }),
        ref: () => ({
          refresh: async () => ({ agent: { id: "chat-1", archivedAt: null, labels: { [BOT_LABEL]: "bot-1" } } }),
          send: async (text: string, options: { messageId?: string }) => { sends.push({ text, messageId: options?.messageId }); },
          waitForFinish: async () => ({ status: "idle", final: null, error: null, lastMessage: "已经处理好了。" }),
          timeline: {
            refetch: async () => sends.length ? replyPage(sends[0]!.messageId!, "已经处理好了。") : ({
              error: null,
              entries: [
                { item: { type: "user_message", text: "上次的发布检查" } },
                { item: { type: "tool_call", name: "Read" } },
                { item: { type: "assistant_message", text: "上次检查完成。" } },
              ],
            }),
          },
        }),
      },
    } as never);
    const manager = new ChannelManager(host, {} as never);
    const replies: string[] = [];
    const message = (text: string) => ({
      id: `m-${replies.length}-${text}`,
      conversationId: "external-chat-1",
      text,
      ack: async () => {},
      reply: async (value: string) => { replies.push(value); },
    });
    const binding = { targetKind: "bot" as const, targetId: "bot-1", wecom: null, feishu: null, telegram: null };
    const handle = (text: string) => (manager as unknown as { handle: (...args: unknown[]) => Promise<void> }).handle("wecom", "account-1", binding, message(text), "wecom:account-1:bot:bot-1:external-chat-1");

    await handle("/话题");
    expect(replies[0]).toContain("1. 私聊 · 发布检查");
    expect(replies[0]).toContain("/topic 1");

    await handle("1");
    expect(replies[1]).toContain("已切换到：私聊 · 发布检查");
    expect(replies[1]).toContain("最近上下文");
    expect(replies[1]).toContain("你：上次的发布检查");
    expect(replies[1]).toContain("回复：上次检查完成。");

    await handle("部署好了吗");
    expect(sends).toEqual([{ text: "部署好了吗", messageId: expect.stringContaining("channel-wecom-") }]);
    expect(replies[2]).toBe("已经处理好了。");
  });

  it("lists only the bound room's topics and sends through the room lead", async () => {
    const thread = { id: "thread-1", title: "发布", members: [{ botId: "bot-2", agentId: "room-agent" }], createdAt: now, updatedAt: now };
    const roomValues = { ...values, groupChats: [{ ...room, threads: [thread] }] };
    const settings = { read: async () => ({ status: "ready" as const, values: roomValues, revision: "1" }) };
    const host = new BotsHost(settings as never);
    const sends: string[] = [];
    let originalId = "";
    host.attach({
      agents: {
        ref: () => ({
          refresh: async () => ({ agent: { id: "room-agent", archivedAt: null, labels: { [BOT_LABEL]: "bot-2", [GROUP_CHAT_LABEL]: "room-1", [GROUP_THREAD_LABEL]: "thread-1" } } }),
          timeline: { refetch: async () => replyPage(originalId, "群里收到。") },
          send: async (text: string, options: { messageId: string; activeTurnBehavior: string }) => {
            expect(options.activeTurnBehavior).toBe("queue");
            originalId = options.messageId;
            sends.push(text);
          },
          waitForFinish: async () => ({ status: "idle", final: null, error: null, lastMessage: "群里收到。" }),
        }),
      },
    } as never);
    const manager = new ChannelManager(host, {} as never);
    const replies: string[] = [];
    const message = (text: string) => ({
      id: `room-${replies.length}-${text}`,
      conversationId: "external-group-1",
      text,
      ack: async () => {},
      reply: async (value: string) => { replies.push(value); },
    });
    const binding = { targetKind: "room" as const, targetId: "room-1", wecom: null, feishu: null, telegram: null };
    const handle = (text: string) => (manager as unknown as { handle: (...args: unknown[]) => Promise<void> }).handle("wecom", "account-2", binding, message(text), "wecom:account-2:room:room-1:external-group-1");

    await handle("/话题");
    expect(replies[0]).toContain("1. 群聊 · Ops · 发布");
    expect(replies[0]).not.toContain("私聊");
    await handle("/话题 1");
    expect(replies[1]).toContain("已切换到：群聊 · Ops · 发布");
    await handle("你好");
    expect(sends[0]).toContain("【群聊「Ops」】");
    expect(sends[0]).toContain("你好");
    expect(replies[2]).toBe("🤖 Lead\n群里收到。");
  });

  it("sends to a room topic whose older agent has no group-thread label", async () => {
    const thread = { id: "thread-1", title: "发布", members: [{ botId: "bot-2", agentId: null }], createdAt: now, updatedAt: now };
    const roomValues = { ...values, groupChats: [{ ...room, threads: [thread] }] };
    const settings = { read: async () => ({ status: "ready" as const, values: roomValues, revision: "1" }) };
    const host = new BotsHost(settings as never);
    const sends: string[] = [];
    let originalId = "";
    host.attach({
      agents: {
        list: async () => ({ entries: [{ agent: { id: "room-agent", updatedAt: now, archivedAt: null, labels: { [BOT_LABEL]: "bot-2", [GROUP_CHAT_LABEL]: "room-1" } } }] }),
        ref: () => ({
          refresh: async () => ({ agent: { id: "room-agent", archivedAt: null, labels: { [BOT_LABEL]: "bot-2", [GROUP_CHAT_LABEL]: "room-1" } } }),
          timeline: { refetch: async () => replyPage(originalId, "群里收到。") },
          send: async (text: string, options: { messageId: string; activeTurnBehavior: string }) => {
            expect(options.activeTurnBehavior).toBe("queue");
            originalId = options.messageId;
            sends.push(text);
          },
          waitForFinish: async () => ({ status: "idle", final: null, error: null, lastMessage: "群里收到。" }),
        }),
      },
    } as never);
    const manager = new ChannelManager(host, {} as never);
    const replies: string[] = [];
    const message = (text: string) => ({
      id: `legacy-room-${replies.length}-${text}`,
      conversationId: "external-group-1",
      text,
      ack: async () => {},
      reply: async (value: string) => { replies.push(value); },
    });
    const binding = { targetKind: "room" as const, targetId: "room-1", wecom: null, feishu: null, telegram: null };
    const handle = (text: string) => (manager as unknown as { handle: (...args: unknown[]) => Promise<void> }).handle("wecom", "account-2", binding, message(text), "wecom:account-2:room:room-1:external-group-1");

    await handle("/话题");
    await handle("/话题 1");
    expect(replies[1]).toContain("已切换到：群聊 · Ops · 发布");
    await handle("你好");
    expect(sends[0]).toContain("你好");
    expect(replies.at(-1)).toBe("🤖 Lead\n群里收到。");
  });

  it("pushes each room member's reply to the external chat with its bot name", async () => {
    const thread = {
      id: "thread-1",
      title: "发布",
      members: [{ botId: "bot-2", agentId: "room-agent" }, { botId: "bot-1", agentId: "peer-agent" }],
      createdAt: now,
      updatedAt: now,
    };
    const roomValues = { ...values, groupChats: [{ ...room, threads: [thread] }] };
    const settings = { read: async () => ({ status: "ready" as const, values: roomValues, revision: "1" }) };
    const host = new BotsHost(settings as never);
    const ids = new Map<string, string>();
    const prompts: { id: string; text: string }[] = [];
    host.attach({
      agents: {
        list: async () => ({ entries: [] }),
        ref: (id: string) => ({
          refresh: async () => ({
            agent: {
              id,
              archivedAt: null,
              labels: id === "room-agent"
                ? { [BOT_LABEL]: "bot-2", [GROUP_CHAT_LABEL]: "room-1", [GROUP_THREAD_LABEL]: "thread-1" }
                : { [BOT_LABEL]: "bot-1", [GROUP_CHAT_LABEL]: "room-1", [GROUP_THREAD_LABEL]: "thread-1" },
            },
          }),
          send: async (text: string, options: { messageId: string; activeTurnBehavior: string }) => {
            expect(options.activeTurnBehavior).toBe("queue");
            ids.set(id, options.messageId);
            prompts.push({ id, text });
          },
          waitForFinish: async () => ({ status: "idle", final: null, error: null, lastMessage: id === "room-agent" ? "收到。" : "审过了。" }),
          timeline: {
            refetch: async () => replyPage(ids.get(id) ?? "", id === "room-agent" ? "收到。" : "审过了。"),
          },
        }),
      },
    } as never);
    const manager = new ChannelManager(host, {} as never);
    const replies: string[] = [];
    const message = (text: string) => ({
      id: `multi-${replies.length}-${text}`,
      conversationId: "external-group-1",
      text,
      ack: async () => {},
      reply: async (value: string) => { replies.push(value); },
    });
    const binding = { targetKind: "room" as const, targetId: "room-1", wecom: null, feishu: null, telegram: null };
    const handle = (text: string) => (manager as unknown as { handle: (...args: unknown[]) => Promise<void> }).handle("wecom", "account-2", binding, message(text), "wecom:account-2:room:room-1:external-group-1");

    await handle("/话题");
    await handle("/话题 1");
    await handle("@everyone 给我发问声好");
    expect(prompts.map((entry) => entry.id).sort()).toEqual(["peer-agent", "room-agent"]);
    expect(prompts.every((entry) => entry.text.includes("@everyone 给我发问声好"))).toBe(true);
    expect(replies.at(-1)).toBe("🤖 Lead\n收到。");

    (manager as unknown as { wecom: Map<string, unknown> }).wecom.set("account-2", {
      channel: { sendText: async (_id: string, text: string) => { replies.push(text); } },
    });
    await manager.turnEnded("peer-agent", "demo-turn", "completed");
    expect(replies).toContain("🤖 First\n审过了。");

    prompts.length = 0;
    await handle("@First 再看一下");
    expect(prompts.map((entry) => entry.id)).toEqual(["peer-agent"]);
    expect(replies.at(-1)).toBe("🤖 First\n审过了。");
  });

  it("sends a normal message straight to a single topic without selecting it first", async () => {
    const settings = { read: async () => ({ status: "ready" as const, values, revision: "1" }) };
    const host = new BotsHost(settings as never);
    const sends: string[] = [];
    let originalId = "";
    host.attach({
      agents: {
        list: async () => ({ entries: [{ agent: { id: "agent-1", title: "审批监听", updatedAt: now, archivedAt: null, labels: { [BOT_LABEL]: "bot-1" } } }] }),
        ref: () => ({
          refresh: async () => ({ agent: { id: "agent-1", archivedAt: null, labels: { [BOT_LABEL]: "bot-1" } } }),
          timeline: { refetch: async () => replyPage(originalId, "收到。") },
          send: async (text: string, options: { messageId: string; activeTurnBehavior: string }) => {
            expect(options.activeTurnBehavior).toBe("queue");
            originalId = options.messageId;
            sends.push(text);
          },
          waitForFinish: async () => ({ status: "idle", final: null, error: null, lastMessage: "收到。" }),
        }),
      },
    } as never);
    const manager = new ChannelManager(host, {} as never);
    const key = "wecom:account-1:global:global:chat-1";
    await writeChannelConversation({
      key,
      botId: "global",
      platform: "wecom",
      account: "account-1",
      targetKind: "global",
      targetId: "global",
      externalChatId: "chat-1",
      scope: { kind: "bot", id: "bot-1", label: "First" },
      scopeOptions: [],
      menuKind: "topics",
      menuPage: 0,
      selected: null,
      topics: [],
      menuAt: now,
      updatedAt: now,
    });
    const replies: string[] = [];
    const message = (text: string) => ({
      id: `auto-${text}`,
      conversationId: "chat-1",
      text,
      ack: async () => {},
      reply: async (value: string) => { replies.push(value); },
    });
    await (manager as unknown as { handle: (...args: unknown[]) => Promise<void> }).handle(
      "wecom",
      "account-1",
      { targetKind: "global" as const, targetId: "global", wecom: null, feishu: null, telegram: null },
      message("你好"),
      key,
    );
    expect(sends[0]).toBe("你好");
    expect(replies.at(-1)).toBe("收到。");
    expect((await readChannelConversation(key))?.selected?.agentId).toBe("agent-1");
  });

  it("forwards images to the selected Paseo chat", async () => {
    const settings = { read: async () => ({ status: "ready" as const, values, revision: "1" }) };
    const host = new BotsHost(settings as never);
    const sends: { text: string; options: Record<string, unknown> }[] = [];
    host.attach({
      agents: {
        list: async () => ({ entries: [{ agent: { id: "agent-1", title: "看图", updatedAt: now, archivedAt: null, labels: { [BOT_LABEL]: "bot-1" } } }] }),
        ref: () => ({
          refresh: async () => ({ agent: { id: "agent-1", archivedAt: null, labels: { [BOT_LABEL]: "bot-1" } } }),
          send: async (text: string, options: Record<string, unknown>) => { sends.push({ text, options }); },
          waitForFinish: async () => ({ status: "idle", final: null, error: null, lastMessage: "看到了。" }),
        }),
      },
    } as never);
    const manager = new ChannelManager(host, {} as never);
    const key = "wecom:account-1:global:global:chat-1";
    await writeChannelConversation({
      key,
      botId: "global",
      platform: "wecom",
      account: "account-1",
      targetKind: "global",
      targetId: "global",
      externalChatId: "chat-1",
      scope: { kind: "bot", id: "bot-1", label: "First" },
      scopeOptions: [],
      menuKind: "topics",
      menuPage: 0,
      selected: null,
      topics: [],
      menuAt: now,
      updatedAt: now,
    });
    const message = {
      id: "image-1",
      conversationId: "chat-1",
      text: "看一下这张图",
      images: [{ data: "aW1n", mimeType: "image/png" }],
      ack: async () => {},
      reply: async () => {},
    };
    await (manager as unknown as { handle: (...args: unknown[]) => Promise<void> }).handle(
      "wecom",
      "account-1",
      { targetKind: "global" as const, targetId: "global", wecom: null, feishu: null, telegram: null },
      message,
      key,
    );
    expect(sends[0]?.text).toBe("看一下这张图");
    expect(sends[0]?.options).toMatchObject({ images: [{ data: "aW1n", mimeType: "image/png" }] });
  });

  it("sends a proactive message to the subscribed external chats", async () => {
    const host = fakeHost([makeBot({ id: "bot-1" })]);
    const notified: { agentId: string; text: string; buttons?: unknown }[] = [];
    host.attachChannels({
      notifyAgent: async (agentId, text, buttons) => {
        notified.push({ agentId, text, buttons });
        return { sent: 2, skipped: 0, errors: [] };
      },
      notifyCardResult: async () => {},
    });
    const buttons = [{ text: "同意", action: "approval:approve:12:34" }];
    await expect(sendExternalMessage.run({ text: "审批通过了。", buttons }, { bot: makeBot({ id: "bot-1" }), agentId: "agent-1", host, relay: {} as never })).resolves.toContain("Sent to 2 external chats");
    expect(notified).toEqual([{ agentId: "agent-1", text: "审批通过了。", buttons }]);
  });

  it("routes a card button back to the bot that sent it", async () => {
    const host = fakeHost([makeBot({ id: "bot-1" })]);
    const prompts: string[] = [];
    let originalId = "";
    host.attach({ agents: { ref: () => ({
      refresh: async () => ({ agent: { id: "agent-1", archivedAt: null, labels: {} } }),
      timeline: { refetch: async () => replyPage(originalId, "已同意。") },
      send: async (text: string, options: { messageId: string; activeTurnBehavior: string }) => {
        expect(options.activeTurnBehavior).toBe("queue");
        originalId = options.messageId;
        prompts.push(text);
      },
      waitForFinish: async () => ({ status: "idle", final: null, error: null, lastMessage: "已同意。" }),
    }) } } as never);
    const manager = new ChannelManager(host, {} as never);
    const sent: { chatId: string; text: string }[] = [];
    (manager as unknown as { wecom: Map<string, unknown> }).wecom.set("account-1", {
      channel: { sendText: async (chatId: string, text: string) => { sent.push({ chatId, text }); } },
      secret: "",
      targetKey: "",
    });
    const action = { id: "card-1", conversationId: "chat-1", actionKey: "bot:x", ack: async () => {} };
    await (manager as unknown as {
      handleBotCardAction: (...args: unknown[]) => Promise<void>;
    }).handleBotCardAction("wecom", "account-1", action, { agentId: "agent-1", action: "approval:approve:12:34", text: "同意" });
    expect(prompts[0]).toContain("approval:approve:12:34");
    expect(sent).toEqual([{ chatId: "chat-1", text: "已同意。" }]);
  });

  it("deduplicates repeated card button clicks", async () => {
    const host = fakeHost([makeBot({ id: "bot-1" })]);
    const prompts: string[] = [];
    let originalId = "";
    host.attach({ agents: { ref: () => ({
      refresh: async () => ({ agent: { id: "agent-1", archivedAt: null, labels: {} } }),
      timeline: { refetch: async () => replyPage(originalId, "已处理。") },
      send: async (text: string, options: { messageId: string; activeTurnBehavior: string }) => {
        expect(options.activeTurnBehavior).toBe("queue");
        originalId = options.messageId;
        prompts.push(text);
      },
      waitForFinish: async () => ({ status: "idle", final: null, error: null, lastMessage: "已处理。" }),
    }) } } as never);
    const manager = new ChannelManager(host, {} as never);
    (manager as unknown as { wecom: Map<string, unknown> }).wecom.set("account-1", {
      channel: { sendText: async () => {} },
      secret: "",
      targetKey: "",
    });
    const key = encodeBotCardAction("agent-1", { text: "同意", action: "approval:approve:1:2" });
    const action = () => ({ id: "card-1", conversationId: "chat-1", actionKey: key, ack: async () => {} });
    const binding = { targetKind: "global" as const, targetId: "global", wecom: null, feishu: null, telegram: null };
    await (manager as unknown as { routeCard: (...args: unknown[]) => Promise<void> }).routeCard("wecom", "account-1", binding, action());
    await (manager as unknown as { routeCard: (...args: unknown[]) => Promise<void> }).routeCard("wecom", "account-1", binding, action());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(prompts).toHaveLength(1);
  });

  it("routes a card's final reply to the external subscribers without switching topics", async () => {
    const settings = { read: async () => ({ status: "ready" as const, values, revision: "1" }) };
    const host = new BotsHost(settings as never);
    host.attach({
      agents: {
        ref: () => ({
          waitForFinish: async () => ({ status: "idle", final: null, error: null, lastMessage: "审批已通过，已更新记录。" }),
          timeline: { refetch: async () => replyPage("card-reply", "审批已通过，已更新记录。") },
        }),
      },
    } as never);
    const manager = new ChannelManager(host, {} as never);
    const sent: { chatId: string; text: string }[] = [];
    (manager as unknown as { wecom: Map<string, unknown> }).wecom.set("account-1", {
      channel: { state: "connected", error: null, sendText: async (chatId: string, text: string) => { sent.push({ chatId, text }); } },
      secret: "",
      targetKey: "bot:bot-1",
    });
    await recordChannelSubscription({
      agentId: "agent-card",
      key: "wecom:account-1:bot:bot-1:chat-1",
      platform: "wecom",
      account: "account-1",
      targetKind: "bot",
      targetId: "bot-1",
      externalChatId: "chat-1",
      label: "审批监听",
    });
    await manager.notifyCardResult("agent-card", "card-reply");
    expect(sent).toEqual([{ chatId: "chat-1", text: "审批已通过，已更新记录。" }]);
  });

  it("replays only the original timed-out turn across restart and failed delivery", async () => {
    const host = fakeHost([makeBot()]);
    host.attach({ agents: { ref: () => ({
      timeline: { refetch: async () => replyPage("long-request", "长任务完成了。") },
    }) } } as never);
    const route = {
      platform: "wecom" as const, account: "account-1", externalChatId: "chat-1",
      agentId: "agent-long", messageId: "long-request",
    };
    const sent: string[] = [];
    const initial = new ChannelReplies(host, async () => { throw new Error("offline"); });
    await initial.reserve(route);
    await initial.finished(route.agentId, "other-turn");
    await expect(initial.finished(route.agentId, "demo-turn")).rejects.toThrow("offline");
    await initial.stop();

    const restored = new ChannelReplies(host, async (_route, text) => { sent.push(text); });
    await restored.start();
    try {
      // The exact turn was persisted before the failed send. Recovery does
      // not need a second hook, and duplicate hooks must not send it again.
      await vi.waitFor(() => expect(sent).toEqual(["长任务完成了。"]));
      await restored.finished(route.agentId, "other-turn");
      await Promise.all([restored.finished(route.agentId, "demo-turn"), restored.finished(route.agentId, "demo-turn")]);
      await restored.finished(route.agentId, "demo-turn");
      expect(sent).toEqual(["长任务完成了。"]);
    } finally {
      await restored.stop();
    }
  });

  it("selects a topic from a card button and subscribes it", async () => {
    const settings = { read: async () => ({ status: "ready" as const, values, revision: "1" }) };
    const host = new BotsHost(settings as never);
    const manager = new ChannelManager(host, {} as never);
    const topic = { id: "chat:agent-1", label: "审批监听", kind: "chat" as const, botId: "bot-1", agentId: "agent-1", roomId: null, threadId: null };
    const key = "wecom:account-1:bot:bot-1:chat-1";
    await writeChannelConversation({
      key,
      botId: "bot-1",
      platform: "wecom",
      account: "account-1",
      targetKind: "bot",
      targetId: "bot-1",
      externalChatId: "chat-1",
      selected: null,
      topics: [topic],
      scope: null,
      scopeOptions: [],
      menuKind: null,
      menuPage: 0,
      menuAt: null,
      updatedAt: "2026-12-15T00:00:00.000Z",
    });
    const action = { id: "card-1", conversationId: "chat-1", actionKey: "topic:0", ack: async () => {} };
    const result = await (manager as unknown as { handleCardAction: (...args: unknown[]) => Promise<string> }).handleCardAction("wecom", "account-1", { targetKind: "bot", targetId: "bot-1", wecom: null, feishu: null, telegram: null }, action, key);
    expect(result).toContain("已切换到：私聊 · 审批监听");
    expect((await readChannelConversation(key))?.selected?.label).toBe("审批监听");
    expect(await channelSubscriptionsForAgent("agent-1")).toEqual([expect.objectContaining({ label: "审批监听", externalChatId: "chat-1" })]);
  });

  it("turns a card page without selecting an item", async () => {
    const settings = { read: async () => ({ status: "ready" as const, values, revision: "1" }) };
    const host = new BotsHost(settings as never);
    const manager = new ChannelManager(host, {} as never);
    const topics = Array.from({ length: 5 }, (_, index) => ({ id: `chat:${index}`, label: `话题 ${index + 1}`, kind: "chat" as const, botId: "bot-1", agentId: `agent-${index}`, roomId: null, threadId: null }));
    const key = "wecom:account-1:global:global:chat-1";
    await writeChannelConversation({
      key,
      botId: "global",
      platform: "wecom",
      account: "account-1",
      targetKind: "global",
      targetId: "global",
      externalChatId: "chat-1",
      scope: { kind: "bot", id: "bot-1", label: "Inbox" },
      scopeOptions: [],
      menuKind: "topics",
      menuPage: 0,
      selected: null,
      topics,
      menuAt: null,
      updatedAt: "2026-12-15T00:00:00.000Z",
    });
    const sent: { page: number; items: readonly string[] }[] = [];
    const action = {
      id: "card-1",
      conversationId: "chat-1",
      actionKey: "page:1",
      ack: async () => {},
      sendMenu: async (menu: { page: number; items: readonly string[] }) => { sent.push(menu); return true; },
    };
    const result = await (manager as unknown as { handleCardAction: (...args: unknown[]) => Promise<string> }).handleCardAction("wecom", "account-1", { targetKind: "global", targetId: "global", wecom: null, feishu: null, telegram: null }, action, key);
    expect(result).toBe("");
    expect(sent[0]).toMatchObject({ page: 1 });
    expect(sent[0]?.items).toHaveLength(5);
    expect((await readChannelConversation(key))?.menuPage).toBe(1);
  });

  it("lists topics across every bot for a global binding", async () => {
    const globalValues = { ...values, bots: [makeBot({ id: "bot-1", name: "Inbox" }), makeBot({ id: "bot-2", name: "Ops" })], groupChats: [] };
    const settings = { read: async () => ({ status: "ready" as const, values: globalValues, revision: "1" }) };
    const host = new BotsHost(settings as never);
    const sends: string[] = [];
    let originalId = "";
    host.attach({
      agents: {
        list: async (args: { filter?: { labels?: Record<string, string> } }) => {
          const botId = args.filter?.labels?.[BOT_LABEL];
          return {
            entries: botId === "bot-1"
              ? [{ agent: { id: "chat-1", title: "收件箱", updatedAt: now, archivedAt: null, labels: { [BOT_LABEL]: "bot-1" } } }]
              : [{ agent: { id: "chat-2", title: "发布", updatedAt: now, archivedAt: null, labels: { [BOT_LABEL]: "bot-2" } } }],
            pageInfo: { hasMore: false },
          };
        },
        ref: (agentId: string) => ({
          refresh: async () => ({ agent: { id: agentId, archivedAt: null, labels: { [BOT_LABEL]: agentId === "chat-1" ? "bot-1" : "bot-2" } } }),
          timeline: { refetch: async () => replyPage(originalId, "已处理。") },
          send: async (text: string, options: { messageId: string; activeTurnBehavior: string }) => {
            expect(options.activeTurnBehavior).toBe("queue");
            originalId = options.messageId;
            sends.push(`${agentId}:${text}`); },
          waitForFinish: async () => ({ status: "idle", final: null, error: null, lastMessage: "已处理。" }),
        }),
      },
    } as never);
    const manager = new ChannelManager(host, {} as never);
    const replies: string[] = [];
    const message = (text: string) => ({
      id: `g-${replies.length}-${text}`,
      conversationId: "global-chat",
      text,
      ack: async () => {},
      reply: async (value: string) => { replies.push(value); },
    });
    const binding = { targetKind: "global" as const, targetId: "global", wecom: null, feishu: null, telegram: null };
    const handle = (text: string) => (manager as unknown as { handle: (...args: unknown[]) => Promise<void> }).handle("wecom", "account-global", binding, message(text), "wecom:account-global:global:global:global-chat");
    await handle("/bots");
    expect(replies[0]).toContain("1. Inbox");
    expect(replies[0]).toContain("2. Ops");
    await handle("1");
    expect(replies[1]).toContain("已选择 bot：Inbox");
    await handle("/topic");
    expect(replies[2]).toContain("1. 私聊 · 收件箱");
    await handle("1");
    expect(replies[3]).toContain("已切换到：私聊 · 收件箱");
    await handle("帮我检查");
    expect(sends).toEqual(["chat-1:帮我检查"]);
    expect(replies[4]).toBe("已处理。");
  });

  it("renders help and scope status in English when Paseo's locale is English", async () => {
    setLocale("en");
    const settings = { read: async () => ({ status: "ready" as const, values, revision: "1" }) };
    const host = new BotsHost(settings as never);
    const manager = new ChannelManager(host, {} as never);
    const replies: string[] = [];
    const message = (text: string) => ({
      id: `en-${text}`,
      conversationId: "en-chat",
      text,
      ack: async () => {},
      reply: async (value: string) => { replies.push(value); },
    });
    const binding = { targetKind: "global" as const, targetId: "global", wecom: null, feishu: null, telegram: null };
    const handle = (text: string) => (manager as unknown as { handle: (...args: unknown[]) => Promise<void> }).handle("wecom", "account-en", binding, message(text), "wecom:account-en:global:global:en-chat");

    await handle("/help");
    expect(replies[0]).toContain("Available commands:");
    expect(replies[0]).toContain("/chats — list rooms");
    await handle("/current");
    expect(replies[1]).toContain("Current scope: No scope selected");
  });

  it("renders help in Brazilian Portuguese when Paseo's locale is pt-BR", async () => {
    setLocale("pt-BR");
    const settings = { read: async () => ({ status: "ready" as const, values, revision: "1" }) };
    const host = new BotsHost(settings as never);
    const manager = new ChannelManager(host, {} as never);
    const replies: string[] = [];
    const message = (text: string) => ({
      id: `pt-${text}`,
      conversationId: "pt-chat",
      text,
      ack: async () => {},
      reply: async (value: string) => { replies.push(value); },
    });
    const binding = { targetKind: "global" as const, targetId: "global", wecom: null, feishu: null, telegram: null };
    const handle = (text: string) => (manager as unknown as { handle: (...args: unknown[]) => Promise<void> }).handle("wecom", "account-pt", binding, message(text), "wecom:account-pt:global:global:pt-chat");

    await handle("/help");
    expect(replies[0]).toContain("Comandos disponíveis:");
    expect(replies[0]).toContain("/chats — listar salas");
  });
});

it("delayed channel reply should belong to the original message", async () => {
  const host = fakeHost([makeBot()]);
  const agent = { id: "chat-1", title: "Demo", updatedAt: NOW, archivedAt: null, labels: { [BOT_LABEL]: "bot-1" } };
  let pendingId = "";
  const sent: string[] = [],
    replies: string[] = [];
  host.attach({
    agents: {
      list: async () => ({ entries: [{ agent }], pageInfo: { hasMore: false } }),
      ref: () => ({
        refresh: async () => ({ agent }),
        send: async (_text: string, opts: { messageId: string; activeTurnBehavior: string }) => {
          pendingId = opts.messageId;
          expect(opts.activeTurnBehavior).toBe("queue");
        },
        waitForFinish: async () => ({ status: "timeout" }),
        timeline: {
          refetch: async () => ({
            error: null,
            entries: pendingId
              ? [
                  { turnId: "tA", item: { type: "user_message", clientMessageId: pendingId, text: "Question A" } },
                  { turnId: "tA", item: { type: "assistant_message", text: "Answer A" } },
                  { turnId: "tB", item: { type: "user_message", clientMessageId: "other", text: "Question B" } },
                  { turnId: "tB", item: { type: "assistant_message", text: "Answer B" } },
                ]
              : [],
          }),
        },
      }),
    },
  } as never);
  const manager = new ChannelManager(host, {} as never);
  const harness = manager as unknown as { wecom: Map<string, unknown>; handle: (...args: unknown[]) => Promise<void> };
  harness.wecom.set("account-1", {
    channel: {
      state: "connected",
      sendText: async (_chat: string, text: string) => {
        sent.push(text);
      },
    },
    targetKey: "bot:bot-1",
  });
  const handle = (text: string) =>
    harness.handle(
      "wecom",
      "account-1",
      { targetKind: "bot", targetId: "bot-1", wecom: null, feishu: null },
      {
        id: "demo-" + replies.length,
        conversationId: "external-demo",
        text,
        ack: async () => {},
        reply: async (t: string) => {
          replies.push(t);
        },
      },
      "wecom:account-1:bot:bot-1:external-demo",
    );
  await handle("/话题");
  await handle("1");
  await handle("Question A");
  expect(pendingId).toContain("channel-wecom-");
  await manager.turnEnded("chat-1");
  expect(sent).toEqual(["Answer A"]);
});

describe("external reply ownership", () => {
  const route = {
    platform: "feishu" as const, account: "demo-account", externalChatId: "demo-inbox",
    agentId: "lead", memberName: "Lead", messageId: "channel-feishu-request",
  };

  it("follows one room relay through an SDK agent message and skips unrelated and mixed prompts", async () => {
    const host = fakeHost([makeBot()]);
    const sent: string[] = [];
    const relay = new ChannelReplies(host, async (_route, text) => { sent.push(text); });
    const peerTurn = (messageId: string) => ({
      entries: [
        { turnId: "peer-turn", item: { type: "tool_call", name: "agent_message", callId: "paseo-agent-message:" + messageId } },
        { turnId: "peer-turn", item: { type: "assistant_message", text: "Done" } },
      ],
    });
    host.attach({ agents: { ref: (id: string) => ({ timeline: { refetch: async () => peerTurn(id) } }) } } as never);
    await relay.reserve(route);
    await relay.followRelay("lead", ["unrelated"], "other", "other", "Other");
    await relay.followRelay("lead", [route.messageId, "unrelated"], "mixed", "mixed", "Mixed");
    await relay.followRelay("lead", [route.messageId], "peer", "peer", "Peer");
    await relay.finished("mixed", "peer-turn", "completed");
    await relay.finished("other", "peer-turn", "completed");
    await relay.finished("peer", "peer-turn", "completed");
    await relay.finished("peer", "peer-turn", "completed");
    expect(sent).toEqual(["🤖 Peer\nDone"]);
    await relay.stop();
  });

  it("deduplicates replayed starts, and drops pending routes after unbinding", async () => {
    const host = fakeHost([makeBot()]);
    const send = vi.fn(async () => {});
    host.attach({ agents: { ref: () => ({ timeline: { refetch: async () => replyPage(route.messageId, "done") } }) } } as never);
    const replies = new ChannelReplies(host, send);
    expect(await replies.reserve({ ...route, recipient: "direct" })).toBe(true);
    expect(await replies.reserve({ ...route, recipient: "direct", agentId: "new-reservation" })).toBe(false);
    await replies.forget(route.platform, route.account);
    await replies.finished(route.agentId, "demo-turn", "completed");
    expect(send).not.toHaveBeenCalled();
    await replies.stop();
  });

  it("continues searching older pages rather than using a newer reply", async () => {
    const host = fakeHost([makeBot()]);
    const sent: string[] = [];
    const replies = new ChannelReplies(host, async (_route, text) => { sent.push(text); });
    const refetch = async ({cursor}: {cursor?: { seq: number }}) => {
      const seq = (cursor?.seq ?? 10) - 1;
      const page = replyPage(seq === 1 ? route.messageId : "later-" + seq, "answer " + seq);
      return { ...page, entries: page.entries.map((row) => ({ ...row, turnId: "turn-" + seq })),
        hasOlder: seq > 1, startCursor: { epoch: "demo", seq } };
    };
    host.attach({ agents: { ref: () => ({ timeline: { refetch } }) } } as never);
    await replies.reserve(route);
    expect(await replies.complete(route)).toBe(false);
    expect(sent).toEqual([]);
    expect(await replies.complete(route)).toBe(true);
    expect(sent).toEqual(["🤖 Lead\nanswer 1"]);
    await replies.stop();
  });

  it("keeps the original cancellation if a newer turn is already visible", async () => {
    const host = fakeHost([makeBot()]);
    const sent: string[] = [];
    const replies = new ChannelReplies(host, async (_route, text) => { sent.push(text); });
    host.attach({ agents: { ref: () => ({ timeline: { refetch: async () => replyPage(route.messageId, "partial") } }) } } as never);
    await replies.reserve(route, true);
    await replies.finished(route.agentId, "demo-turn", "canceled");
    expect(sent).toEqual([]);
    await replies.complete(route);
    expect(sent).toEqual(["🤖 Lead\n任务已停止。"]);
    await replies.stop();
  });
});
