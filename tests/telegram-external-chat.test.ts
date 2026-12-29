import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decodeBotCardAction, encodeBotCardAction } from "../server/bot-cards";
import type { ChannelInbound } from "../server/channel-inbound";
import { ChannelManager } from "../server/channel-manager";
import { getLocale, setLocale } from "../server/i18n";
import {
  channelSubscriptionsForAgent,
  confirmTelegramOffset,
  listChannelBindings,
  listChannelConversations,
  readChannelConversation,
  recordChannelSubscription,
  redactedChannelStatuses,
  removeChannelBinding,
  saveChannelBinding,
  writeChannelConversation,
} from "../server/channel-store";
import { exportTeam } from "../server/share";
import { telegramRequest } from "../server/telegram-network";
vi.mock("../server/telegram-network", () => ({ telegramRequest: vi.fn() }));
import { WecomChannel } from "../server/wecom-channel";
import { TelegramChannel } from "../server/telegram-channel";
import { sendExternalMessage } from "../server/tools/channels";
import { BOT_LABEL, EMPTY_LIBRARY, GROUP_CHAT_LABEL, GROUP_THREAD_LABEL, type BotSettingsValues, type GroupChat } from "../shared/bot";
import { externalChatPrompt } from "../shared/bot-tools";
import {
  CHANNEL_CONVERSATION_LABEL,
  CHANNEL_LABEL,
  CHANNEL_TARGET_LABEL,
  channelRemoveRpc,
  channelSaveRpc,
  channelStatusRpc,
  channelTestRpc,
  parseChannelCommand,
} from "../shared/channels";
import { utf8ByteLength } from "../shared/text";
import { fakeHost, makeBot } from "./helpers";

const TOKEN_A = "123456789:AAH_testTokenAlpha000111222333";
const TOKEN_B = "987654321:BBH_testTokenBeta999888777666";
const TOKEN_ALT_SAME_BOT = "123456789:AAH_rotatedTokenSameBot444555";

let home: string;
const previousHome = process.env.PASEO_HOME;
const activeManagers: ChannelManager[] = [];
const activeChannels: TelegramChannel[] = [];

function replyPage(clientMessageId: string, text: string) {
  return { entries: [
    { turnId: "demo-turn", item: { type: "user_message", messageId: "provider-id", clientMessageId } },
    { turnId: "demo-turn", item: { type: "assistant_message", text } },
  ], hasOlder: false, error: null };
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function abortablePending(signal?: AbortSignal | null): Promise<Response> {
  return new Promise<Response>((_, reject) => {
    const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function mockTelegramFetch(options?: {
  byToken?: Record<string, { id: number; username: string } | { error: number; description: string }>;
  onCall?: (method: string, body: Record<string, unknown>, token: string, signal?: AbortSignal | null) => Promise<Response> | Response;
}) {
  const calls: { token: string; method: string; body: Record<string, unknown> }[] = [];
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const match = /\/bot([^/]+)\/([^/?]+)/.exec(url);
    const token = match?.[1] ?? "";
    const method = match?.[2] ?? "";
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    calls.push({ token, method, body });

    if (options?.onCall) {
      return options.onCall(method, body, token, init?.signal);
    }

    const identity = options?.byToken?.[token];
    if (method === "getMe") {
      if (identity && "error" in identity) {
        return jsonResponse({ ok: false, error_code: identity.error, description: identity.description }, identity.error);
      }
      const user = identity ?? { id: 1001, username: "paseo_test_bot" };
      return jsonResponse({ ok: true, result: { id: user.id, is_bot: true, username: user.username, first_name: "Paseo" } });
    }
    if (method === "getUpdates") {
      return abortablePending(init?.signal);
    }
    return jsonResponse({ ok: true, result: { message_id: 1 } });
  });
  vi.mocked(telegramRequest).mockImplementation(fn);
  return { fn, calls };
}

function createRpcBridge(manager: ChannelManager) {
  return {
    save: async (raw: unknown) => {
      const input = channelSaveRpc.input.parse(raw);
      return channelSaveRpc.output.parse(await manager.save(input));
    },
    remove: async (raw: unknown) => {
      const input = channelRemoveRpc.input.parse(raw);
      return channelRemoveRpc.output.parse(await manager.remove(input.targetKind, input.targetId, input.platform));
    },
    test: async (raw: unknown) => {
      const input = channelTestRpc.input.parse(raw);
      return channelTestRpc.output.parse(await manager.test(input.targetKind, input.targetId, input.platform));
    },
    status: async (raw: unknown = {}) => {
      channelStatusRpc.input.parse(raw);
      return channelStatusRpc.output.parse({ bindings: await manager.statuses() });
    },
  };
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "paseo-bot-chat-tg-"));
  process.env.PASEO_HOME = home;
  // The C-series assertions describe the Chinese wording; English cases set it explicitly.
  setLocale("zh");
});

afterEach(async () => {
  vi.useRealTimers();
  vi.mocked(telegramRequest).mockReset();
  vi.restoreAllMocks();
  while (activeChannels.length) {
    await activeChannels.pop()!.shutdown();
  }
  while (activeManagers.length) {
    await activeManagers.pop()!.stop();
  }
  if (previousHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previousHome;
  await rm(home, { recursive: true, force: true });
});

describe("Telegram external chat", () => {
  it("rejects unpaired senders and checks both group and sender", async () => {
    const inbound = vi.fn();
    const channel = new TelegramChannel(TOKEN_A, inbound, undefined, { access: ["11", "-42:12"] });
    const receive = (chatId: number, sender: number) => {
      const payload = { message_id: 1, from: { id: sender }, chat: { id: chatId, type: chatId < 0 ? "group" : "private" }, text: "/bots" };
      (channel as unknown as { handleMessage(id: number, msg: unknown): void }).handleMessage(1, payload);
    };
    receive(11, 12);
    receive(12, 12);
    receive(-42, 11);
    receive(-43, 12);
    expect(inbound).not.toHaveBeenCalled();
    receive(11, 11);
    receive(-42, 12);
    expect(inbound).toHaveBeenCalledTimes(2);
  });

  it("does not restore revoked subscriptions when another transport remains", async () => {
    const target = { targetKind: "global" as const, targetId: "global" };
    await saveChannelBinding({ ...target, wecom: { botId: "example", secret: "<secret>" }, telegram: { token: TOKEN_A, access: ["11"] } });
    const route = { ...target, platform: "telegram" as const, key: "example", account: "example", externalChatId: "11" };
    const selected = { id: "demo", kind: "chat" as const, agentId: "demo", label: "Demo", botId: null, roomId: null, threadId: null };
    await writeChannelConversation({ ...route, botId: "global", selected, topics: [selected], menuAt: null, scope: null, scopeOptions: [], menuKind: null, menuPage: 0, updatedAt: new Date().toISOString() });
    await recordChannelSubscription({ ...route, agentId: "demo", label: "Demo" });
    await removeChannelBinding("global", "global", "telegram");
    const manager = new ChannelManager(fakeHost([]), {} as never);
    await (manager as unknown as { migrateSubscriptions(): Promise<void> }).migrateSubscriptions();
    expect(await channelSubscriptionsForAgent("demo")).toEqual([]);
    expect(await listChannelConversations()).toEqual([]);
    expect((await listChannelBindings())[0]?.wecom).toBeTruthy();
  });

  it("rejects forwarded, wrong-message, and superseded menu callbacks", async () => {
    const { calls } = mockTelegramFetch();
    const action = vi.fn();
    const channel = new TelegramChannel(TOKEN_A, vi.fn(), action, { access: ["11", "12"] });
    const menu = { kind: "bots" as const, items: ["Demo"], page: 0, pageSize: 4, title: "Choose" };
    await channel.sendMenuCard("11", menu);
    const markup = calls[0]!.body.reply_markup as { inline_keyboard: { callback_data: string }[][] };
    const data = markup.inline_keyboard[0]![0]!.callback_data;
    const click = (chatId: number, messageId: number) => (channel as unknown as { handleCallbackQuery(value: unknown): Promise<void> }).handleCallbackQuery({
      id: "example", data, from: { id: chatId }, message: { message_id: messageId, chat: { id: chatId } },
    });
    await click(12, 1);
    await click(11, 2);
    await channel.sendMenuCard("11", { ...menu, kind: "chats" });
    await click(11, 1);
    expect(action).not.toHaveBeenCalled();
  });

  it("persists an explicit locale across restarts without relying on the last device", async () => {
    await saveChannelBinding({ targetKind: "global", targetId: "global", locale: "pt" });
    setLocale("zh");
    const manager = new ChannelManager(fakeHost([]), {} as never);
    activeManagers.push(manager);
    await manager.start();
    expect(getLocale()).toBe("pt");
  });

  it("denies all Telegram access until approved and after shutdown", async () => {
    const { calls } = mockTelegramFetch();
    const inbound = vi.fn();
    const channel = new TelegramChannel(TOKEN_A, inbound);
    await expect(channel.sendText("11", "demo")).rejects.toThrow(/authorized/);
    const allowed = new TelegramChannel(TOKEN_A, inbound, undefined, { access: ["11"] });
    await allowed.shutdown();
    await expect(allowed.sendText("11", "demo")).rejects.toThrow(/authorized/);
    expect(calls).toHaveLength(0);
    expect(channelSaveRpc.input.safeParse({ targetKind: "global", targetId: "global", telegram: { access: ["-42"] } }).success).toBe(false);
  });

  it("ignores malformed updates without blocking valid messages in the same batch", async () => {
    let delivered = false;
    mockTelegramFetch({ onCall: (method, _body, _token, signal) => {
      if (method === "getMe") return jsonResponse({ ok: true, result: { id: 42, username: "demo_bot" } });
      if (delivered) return abortablePending(signal);
      delivered = true;
      const message = { message_id: 1, from: { id: 11 }, chat: { id: 11, type: "private" } };
      return jsonResponse({ ok: true, result: [
        { update_id: 101, message: { ...message, text: 123 } },
        { update_id: 102, message: { ...message, text: "hello" } },
      ] });
    } });
    const inbound = vi.fn();
    const channel = new TelegramChannel(TOKEN_A, inbound, undefined, { access: ["11"] });
    activeChannels.push(channel);
    channel.start();
    await vi.waitFor(() => expect(inbound).toHaveBeenCalledWith(expect.objectContaining({ text: "hello" })));
    expect(inbound).toHaveBeenCalledTimes(1);
  });

  it("invalidates the entire menu on selection even when no replacement is sent", async () => {
    const { calls } = mockTelegramFetch();
    const action = vi.fn();
    const channel = new TelegramChannel(TOKEN_A, vi.fn(), action, { access: ["11"] });
    await channel.sendMenuCard("11", { kind: "bots", items: ["One", "Two"], page: 0, pageSize: 4, title: "Choose" });
    const markup = calls[0]!.body.reply_markup as { inline_keyboard: { callback_data: string }[][] };
    const first = markup.inline_keyboard[0]![0]!.callback_data;
    const second = markup.inline_keyboard[0]![1]!.callback_data;
    await (channel as unknown as { handleCallbackQuery(value: unknown): Promise<void> }).handleCallbackQuery({
      id: "example", data: first, from: { id: 11 }, message: { message_id: 1, chat: { id: 11 } },
    });
    expect(action).toHaveBeenCalledTimes(1);
    expect(channel.callbacks.resolve(second)).toBeNull();
  });

  it("guards the send and subscription when access is revoked during refresh", async () => {
    mockTelegramFetch();
    const target = { targetKind: "global" as const, targetId: "global" };
    await saveChannelBinding({ ...target, telegram: { token: TOKEN_A, account: "demo", access: ["11"] } });
    const host = fakeHost([makeBot()]);
    const manager = new ChannelManager(host, {} as never);
    activeManagers.push(manager);
    const send = vi.fn();
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => { resume = resolve; });
    const refresh = vi.fn(async () => {
      await gate;
      return { agent: { id: "demo", labels: { [BOT_LABEL]: "bot-1" } } };
    });
    host.attach({ agents: { ref: () => ({ refresh, send, waitForFinish: async () => ({ status: "timeout" }) }) } } as never);
    await manager.start();
    const internals = manager as unknown as { telegram: Map<string, { channel: TelegramChannel }>; chains: Map<string, Promise<void>> };
    const channel = internals.telegram.get("global:global")!.channel;
    await vi.waitFor(() => expect(channel.state).toBe("connected"));
    const key = "telegram:" + channel.account + ":global:global:11";
    const selected = { id: "chat:demo", kind: "chat" as const, label: "Demo", botId: "bot-1", agentId: "demo", threadId: null, roomId: null };
    await writeChannelConversation({ ...target, platform: "telegram", account: channel.account!, key, externalChatId: "11", botId: "global", selected, topics: [selected], menuAt: null, menuKind: null, menuPage: 0, scope: null, scopeOptions: [], updatedAt: new Date().toISOString() });
    (channel as unknown as { handleMessage(id: number, msg: unknown): void }).handleMessage(1, { from: { id: 11 }, chat: { id: 11, type: "private" }, text: "example" });
    await vi.waitFor(() => expect(refresh).toHaveBeenCalled());
    const queued = internals.chains.get(key);
    await manager.remove("global", "global", "telegram");
    resume();
    await queued;
    expect(send).not.toHaveBeenCalled();
    expect(await channelSubscriptionsForAgent("demo")).toEqual([]);
    expect(await listChannelConversations()).toEqual([]);
  });

  it("masks history before folding and omits Telegram group previews", async () => {
    const host = fakeHost([]);
    const widget = String.fromCharCode(96).repeat(3);
    const refetch = vi.fn(async () => ({ entries: [
      { item: { type: "user_message", text: "example " + TOKEN_A } },
      { item: { type: "assistant_message", text: ["summary", widget + "ui", "private-widget", widget].join("\n") } },
    ] }));
    host.attach({ agents: { ref: () => ({ refresh: async () => ({ agent: { labels: {} } }), timeline: { refetch } }) } } as never);
    const manager = new ChannelManager(host, {} as never) as unknown as { topicSummary(topic: unknown, conversation: unknown): Promise<string> };
    const summary = (externalChatId: string) => manager.topicSummary({ agentId: "demo" }, { platform: "telegram", externalChatId });
    expect(await summary("-42")).toBe("");
    expect(refetch).not.toHaveBeenCalled();
    const direct = await summary("11");
    expect(direct).toContain("[redacted]");
    expect(direct).toContain("summary");
    expect(direct).not.toContain("private-widget");
    expect(direct).not.toContain(TOKEN_A);
  });

  it("clamps overlong topic labels before saving and repairs legacy labels on read", async () => {
    const target = { targetKind: "global" as const, targetId: "global" };
    await saveChannelBinding({ ...target, telegram: { token: TOKEN_A } });
    const selected = { id: "demo", kind: "chat" as const, label: "a".repeat(301), botId: null, agentId: "demo", threadId: null, roomId: null };
    const conversation = { ...target, platform: "telegram" as const, account: "demo", key: "example", externalChatId: "11", botId: "global", selected, topics: [selected], menuAt: null, menuKind: null, menuPage: 0, scope: null, scopeOptions: [], updatedAt: new Date().toISOString() };
    await writeChannelConversation(conversation);
    const path = join(home, "plugin-data", "paseo-bot-chat", "channels.json");
    const stored = JSON.parse(await readFile(path, "utf8"));
    expect(stored.conversations[0].selected.label.length).toBeLessThanOrEqual(300);
    await writeFile(path, JSON.stringify({ ...stored, conversations: [conversation] }));
    expect((await listChannelConversations())[0]!.topics[0]!.label.length).toBeLessThanOrEqual(300);
    await removeChannelBinding("global", "global", "telegram");
    expect(await listChannelBindings()).toEqual([]);
  });

  it("never confirms a batch while its message handlers are still queued", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const received = vi.fn(async () => { await gate; });
    const { calls } = mockTelegramFetch({ onCall: (method, body, _token, signal) => {
      if (method === "getMe") return jsonResponse({ ok: true, result: { id: 123 } });
      if (method === "getUpdates" && !body.offset) return jsonResponse({ ok: true, result: [1, 2].map((id) => ({ update_id: id, message: { message_id: id, from: { id: 11 }, chat: { id: 11, type: "private" }, text: "demo" } })) });
      return abortablePending(signal);
    } });
    const channel = new TelegramChannel(TOKEN_A, received, undefined, { access: ["11"] });
    activeChannels.push(channel);
    channel.start();
    await vi.waitFor(() => expect(received).toHaveBeenCalled());
    const premature = calls.some((call) => call.body.offset !== undefined);
    release();
    await vi.waitFor(() => expect(calls.some((call) => call.body.offset === 3)).toBe(true));
    expect(premature).toBe(false);
    expect(received).toHaveBeenCalledTimes(2);
  });

  it("does not restart Telegram when testing another platform", async () => {
    const { calls } = mockTelegramFetch();
    await saveChannelBinding({ targetKind: "global", targetId: "global", telegram: { token: TOKEN_A } });
    const manager = new ChannelManager(fakeHost([]), {} as never);
    activeManagers.push(manager);
    await manager.start();
    await manager.test("global", "global", "feishu");
    expect(calls.filter((call) => call.method === "getMe")).toHaveLength(1);
    expect(channelTestRpc.input.safeParse({ targetKind: "global", targetId: "global" }).success).toBe(false);
  });

  it("ignores paths, unsupported slash commands and other bots in groups", () => {
    const received: string[] = [];
    const channel = new TelegramChannel(TOKEN_A, (message) => received.push(message.text), undefined, { access: ["-42:11"] });
    const adapter = channel as unknown as { botUsername: string; handleMessage(id: number, msg: unknown): void };
    adapter.botUsername = "example";
    for (const text of ["/tmp/example", "/unrelated", "/help@other", "/help", "/bots@example", "@example hello"]) {
      adapter.handleMessage(1, { from: { id: 11 }, chat: { id: -42, type: "group" }, text });
    }
    expect(received).toEqual(["/help", "/bots", "hello"]);
  });

  it("answers menu callbacks before work and still sends success if Telegram rejects the toast", async () => {
    const { calls } = mockTelegramFetch({ onCall: (method) => method === "answerCallbackQuery"
      ? jsonResponse({ ok: false }, 400) : jsonResponse({ ok: true, result: { message_id: 1 } }) });
    let early = false;
    const channel = new TelegramChannel(TOKEN_A, vi.fn(), async (action) => {
      early = calls.some((call) => call.method === "answerCallbackQuery");
      await action.ack("Selected");
    }, { access: ["11"] });
    await channel.sendMenuCard("11", { kind: "bots", items: ["One"], page: 0, pageSize: 4, title: "Choose" });
    const markup = calls[0]!.body.reply_markup as { inline_keyboard: { callback_data: string }[][] };
    const data = markup.inline_keyboard[0]![0]!.callback_data;
    await (channel as unknown as { handleCallbackQuery(value: unknown): Promise<void> }).handleCallbackQuery({
      id: "example", data, from: { id: 11 }, message: { message_id: 1, chat: { id: 11 } },
    });
    expect(early).toBe(true);
    expect(calls.filter((call) => call.method === "answerCallbackQuery")).toHaveLength(1);
    expect(calls.some((call) => call.body.text === "Selected")).toBe(true);
  });

  it("rejects stale selections, subscriptions and checkpoints even after rebinding the same bot", async () => {
    const target = { targetKind: "global" as const, targetId: "global" };
    const telegram = { token: TOKEN_A, access: ["11"] };
    await saveChannelBinding({ ...target, telegram });
    const revision = (await listChannelBindings())[0]!.telegram!.revision!;
    await confirmTelegramOffset(revision, 3);
    await saveChannelBinding({ ...target, telegram });
    expect((await listChannelBindings())[0]?.telegram?.offset).toBe(3);
    await removeChannelBinding("global", "global", "telegram");
    await saveChannelBinding({ ...target, telegram });
    const stale = { ...target, revision, platform: "telegram" as const, account: "demo", key: "demo", externalChatId: "11" };
    await expect(confirmTelegramOffset(revision, 4)).rejects.toThrow(/changed/);
    await expect(recordChannelSubscription({ ...stale, agentId: "demo", label: "test" })).rejects.toThrow(/changed/);
    await expect(writeChannelConversation({ ...stale, botId: "global", selected: null, topics: [], menuAt: null, menuKind: null, menuPage: 0, scope: null, scopeOptions: [], updatedAt: new Date().toISOString() })).rejects.toThrow(/changed/);
    expect((await listChannelBindings())[0]!.telegram!.offset).toBeUndefined();
  });

  it("replays only the unconfirmed tail after restart and does not store inbound text", async () => {
    const target = { targetKind: "global" as const, targetId: "global" };
    await saveChannelBinding({ ...target, telegram: { token: TOKEN_A, access: ["11"] } });
    let interrupted = false;
    const seen: number[] = [];
    const polls: unknown[] = [];
    mockTelegramFetch({ onCall: (method, body, _token, signal) => {
      if (method === "getMe") return jsonResponse({ ok: true, result: { id: 123 } });
      polls.push(body.offset);
      if (body.offset === 3) return abortablePending(signal);
      return jsonResponse({ ok: true, result: [1, 2].map((id) => ({ update_id: id, message: { message_id: id, from: { id: 11 }, chat: { id: 11, type: "private" }, text: "private-inbound-marker" } })) });
    } });
    const start = async () => {
      const { offset, revision } = (await listChannelBindings())[0]!.telegram!;
      const channel = new TelegramChannel(TOKEN_A, (message) => {
        if (!interrupted && message.id === "2") {
          interrupted = true;
          channel.stop();
          return;
        }
        seen.push(Number(message.id));
      }, undefined, { access: ["11"], offset, confirm: (next) => confirmTelegramOffset(revision!, next) });
      activeChannels.push(channel);
      channel.start();
      return channel;
    };
    const first = await start();
    await vi.waitFor(() => expect(interrupted).toBe(true));
    await first.shutdown();
    await start();
    await vi.waitFor(() => expect(polls).toContain(3));
    expect(polls).toEqual([undefined, 2, 3]);
    expect(seen).toEqual([1, 2]);
    expect(await readFile(join(home, "plugin-data", "paseo-bot-chat", "channels.json"), "utf8")).not.toContain("private-inbound-marker");
  });

  it("does not deliver pending replies from an earlier authorization revision", async () => {
    const { ChannelReplies } = await import("../server/channel-replies");
    const host = fakeHost([]);
    const send = vi.fn();
    const route = { agentId: "demo", platform: "telegram" as const, account: "demo", externalChatId: "11", messageId: "demo", revision: crypto.randomUUID() };
    await new ChannelReplies(host, send).reserve(route);
    const restored = new ChannelReplies(host, send);
    await restored.start(crypto.randomUUID());
    try {
      host.attach({ agents: { ref: () => ({ timeline: { refetch: async () => replyPage("demo", "old") } }) } } as never);
      await restored.finished("demo");
      expect(send).not.toHaveBeenCalled();
    } finally {
      await restored.stop();
    }
  });

  it("resumes a Telegram reservation interrupted before submission, but never repeats a submitted turn", async () => {
    const { ChannelReplies } = await import("../server/channel-replies");
    const host = fakeHost([]);
    const route = { agentId: "example", platform: "telegram" as const, account: "demo", externalChatId: "11", messageId: "demo", revision: crypto.randomUUID(), recipient: "direct" };
    const first = new ChannelReplies(host, vi.fn());
    await first.reserve(route, true, () => true);
    await first.stop();
    const second = new ChannelReplies(host, vi.fn());
    await second.start(route.revision);
    try {
      expect(await second.reserve(route, true, () => true)).toBe(true);
      await second.submitted(route);
      expect(await second.reserve(route, true, () => true)).toBe(false);
    } finally {
      await second.stop();
    }
  });

  it("guards card dispatch when revoked during agent lookup", async () => {
    const host = fakeHost([]);
    const manager = new ChannelManager(host, {} as never);
    activeManagers.push(manager);
    const send = vi.fn();
    let valid = true;
    host.attach({ agents: { ref: () => ({ refresh: async () => {
      valid = false;
      return { agent: { id: "demo" } };
    }, send }) } } as never);
    await recordChannelSubscription({ key: "demo", targetKind: "global", targetId: "global", platform: "telegram", account: "demo", externalChatId: "11", agentId: "demo", label: "example" });
    await (manager as unknown as { handleBotCardAction: (...args: unknown[]) => Promise<void> }).handleBotCardAction(
      "telegram", "demo", { id: "test", conversationId: "11", valid: () => valid }, { agentId: "demo", text: "Action", action: "example" },
    );
    expect(send).not.toHaveBeenCalled();
  });

  it("never reinterprets a replayed menu number as an agent prompt", async () => {
    const target = { targetKind: "global" as const, targetId: "global" };
    await saveChannelBinding({ ...target, telegram: { token: TOKEN_A, access: ["11"] } });
    const binding = (await listChannelBindings())[0]!;
    const agent = { id: "demo", title: "Demo", labels: { [BOT_LABEL]: "bot-1" } };
    const send = vi.fn();
    const host = fakeHost([makeBot()]);
    host.attach({ agents: { list: async () => ({ entries: [{ agent }] }), ref: () => ({
      refresh: async () => ({ agent }), send, timeline: { refetch: async () => ({ entries: [] }) }, waitForFinish: async () => ({ status: "idle" }),
    }) } } as never);
    const run = async (id: string, text: string) => {
      const manager = new ChannelManager(host, {} as never);
      activeManagers.push(manager);
      const router = manager as unknown as { handle: (...args: unknown[]) => Promise<void> };
      await router.handle("telegram", "demo", binding, { id, text, conversationId: "11", valid: () => true, reply: async () => {} }, "demo");
    };
    await run("1", "/bots 1");
    await run("2", "1");
    expect((await readChannelConversation("demo"))?.selected?.agentId).toBe("demo");
    await run("2", "1");
    expect(send).not.toHaveBeenCalled();
    expect(await channelSubscriptionsForAgent("demo")).toHaveLength(1);
  });

  it("holds incoming work until Paseo is attached", async () => {
    const host = fakeHost([makeBot()]);
    const manager = new ChannelManager(host, {} as never);
    activeManagers.push(manager);
    const router = manager as unknown as { route: (...args: unknown[]) => Promise<void> };
    const binding = { targetKind: "global", targetId: "global", telegram: { revision: crypto.randomUUID() } };
    const message = { id: "1", text: "question", conversationId: "11", valid: () => true, ack: vi.fn(async () => {}), reply: vi.fn(async () => {}) };
    await expect(router.route("telegram", "demo", binding, message)).rejects.toThrow(/connecting/i);
    expect(message.reply).not.toHaveBeenCalled();
  });

  it("cleans titles before the length limit can split a credential", async () => {
    const { ChannelTopicSchema } = await import("../shared/channels");
    const label = "x".repeat(289) + " " + TOKEN_A;
    const topic = ChannelTopicSchema.parse({ kind: "chat", id: "demo", label });
    expect(topic.label).toContain("[redacted]");
    expect(topic.label.length).toBeLessThanOrEqual(300);
  });

  it("isolates conflicting legacy Telegram bindings without starting either or dropping other platforms", async () => {
    const dir = join(home, "plugin-data", "paseo-bot-chat");
    await mkdir(dir, { recursive: true });
    const bindings = [TOKEN_A, TOKEN_B].map((token, index) => ({ targetKind: "bot", targetId: "legacy-" + index, telegram: { token }, wecom: index ? null : { botId: "example", secret: "<secret>" } }));
    await writeFile(join(dir, "channels.json"), JSON.stringify({ bindings }));
    const wecom = vi.spyOn(WecomChannel.prototype, "start").mockImplementation(() => {});
    const { calls } = mockTelegramFetch();
    const manager = new ChannelManager(fakeHost([]), {} as never);
    activeManagers.push(manager);
    await manager.start();
    expect(wecom).toHaveBeenCalledOnce();
    expect(calls).toHaveLength(0);
    expect((await manager.status("global", "global")).telegram.state).toBe("error");
    expect((await listChannelBindings()).filter((entry) => entry.telegram)).toHaveLength(2);
    await manager.remove("global", "global", "telegram");
    expect((await listChannelBindings()).some((entry) => entry.telegram)).toBe(false);
    expect((await manager.status("global", "global")).wecom.configured).toBe(true);
  });

  it("uses a revision-bound opaque owner label for Telegram agents", async () => {
    const { conversationLabel, ownedByConversation } = await import("../server/channel-topics");
    const conversation = { platform: "telegram", externalChatId: "11", targetKind: "global", revision: crypto.randomUUID() } as import("../server/channel-store").ChannelConversation;
    const marker = conversationLabel(conversation);
    expect(marker).not.toBe(conversation.externalChatId);
    const labels = { [CHANNEL_LABEL]: "telegram", [CHANNEL_CONVERSATION_LABEL]: marker };
    expect(ownedByConversation(labels, conversation)).toBe(true);
    expect(ownedByConversation(labels, { ...conversation, revision: crypto.randomUUID() })).toBe(false);
    expect(ownedByConversation(labels, { ...conversation, externalChatId: "12" })).toBe(false);
  });

  it("skips durable writes for unrelated group traffic and unapproved senders", async () => {
    const confirm = vi.fn(async () => {});
    const { calls } = mockTelegramFetch({ onCall: (method, body, _token, signal) => {
      if (method === "getMe") return jsonResponse({ ok: true, result: { id: 42 } });
      if (body.offset) return abortablePending(signal);
      return jsonResponse({ ok: true, result: [11, 12].map((sender) => ({ update_id: sender, message: {
        message_id: sender, from: { id: sender }, chat: { id: -42, type: "group" }, text: "ordinary message",
      } })) });
    } });
    const channel = new TelegramChannel(TOKEN_A, vi.fn(), undefined, { access: ["-42:11"], confirm });
    activeChannels.push(channel);
    channel.start();
    await vi.waitFor(() => expect(calls.some((call) => call.body.offset === 13)).toBe(true));
    expect(confirm).not.toHaveBeenCalled();
  });

  it.each(["1", "/topic 1", "auto", "send"])("rejects former room owners on %s before subscribing or sending", async (path) => {
    const target = { targetKind: "global" as const, targetId: "global" };
    await saveChannelBinding({ ...target, telegram: { token: TOKEN_A, access: ["11"] } });
    const binding = (await listChannelBindings())[0]!;
    const host = fakeHost([makeBot()]);
    const values = (await host.values())!;
    const member = { botId: "bot-1", agentId: "demo" };
    const now = new Date().toISOString();
    values.groupChats = [{ id: "room", name: "Room", groupId: null, members: [member], createdAt: now, updatedAt: now,
      threads: [{ id: "thread", title: "Example", members: [member], createdAt: now, updatedAt: now }] }];
    const agent = { id: "demo", labels: { [BOT_LABEL]: "bot-1", [GROUP_CHAT_LABEL]: "room", [GROUP_THREAD_LABEL]: "thread", [CHANNEL_LABEL]: "telegram", [CHANNEL_CONVERSATION_LABEL]: "old" } };
    const send = vi.fn();
    host.attach({ agents: { ref: () => ({ refresh: async () => ({ agent }), send, waitForFinish: async () => ({ status: "idle" }) }) } } as never);
    const topic = { id: "room:room:thread", label: "Example", kind: "room" as const, botId: "bot-1", agentId: "demo", roomId: "room", threadId: "thread" };
    await writeChannelConversation({ ...target, platform: "telegram", account: "demo", key: "demo", externalChatId: "11", botId: "global", selected: path === "send" ? topic : null, topics: [topic], menuAt: now, menuKind: "topics", menuPage: 0, scope: { kind: "chat", id: "room", label: "Room" }, scopeOptions: [], updatedAt: now });
    const manager = new ChannelManager(host, {} as never);
    activeManagers.push(manager);
    const router = manager as unknown as { handle: (...args: unknown[]) => Promise<void> };
    const attempt = router.handle("telegram", "demo", binding, { id: "2", text: path, conversationId: "11", valid: () => true, reply: async () => {} }, "demo");
    if (path === "auto") await expect(attempt).resolves.toBeUndefined();
    else await expect(attempt).rejects.toThrow(/不属于/);
    expect(send).not.toHaveBeenCalled();
    expect(await channelSubscriptionsForAgent("demo")).toEqual([]);
  });

  it("C1 legacy channels file loads unchanged and reports Telegram off", async () => {
    const dir = join(home, "plugin-data", "paseo-bot-chat");
    await mkdir(dir, { recursive: true });
    const legacy = JSON.stringify(
      {
        bindings: [
          {
            targetKind: "global",
            targetId: "global",
            wecom: { botId: "wecom-1", secret: "sec-1" },
            feishu: null,
          },
        ],
        conversations: [],
        subscriptions: [],
      },
      null,
      2,
    );
    const filePath = join(dir, "channels.json");
    await writeFile(filePath, legacy, { encoding: "utf8", mode: 0o600 });

    const manager = new ChannelManager(fakeHost([makeBot({ id: "bot-1" })]), {} as never);
    activeManagers.push(manager);
    const rpc = createRpcBridge(manager);

    const bindings = await listChannelBindings();
    expect(bindings[0]?.telegram).toBeNull();

    const status = await rpc.status({});
    expect(status.bindings[0]?.telegram).toEqual({
      configured: false,
      state: "off",
      account: null,
      error: null,
    });

    expect(await readFile(filePath, "utf8")).toBe(legacy);
  });

  it("C2 Telegram token persists only in 0600 channels.json never bots or export", async () => {
    mockTelegramFetch({ byToken: { [TOKEN_A]: { id: 1001, username: "my_paseo_bot" } } });
    const bot = makeBot({ id: "bot-1", name: "Helper" });
    const host = fakeHost([bot]);
    const manager = new ChannelManager(host, {} as never);
    activeManagers.push(manager);
    await manager.start();
    const rpc = createRpcBridge(manager);

    await rpc.save({ targetKind: "global", targetId: "global", telegram: { token: TOKEN_A } });

    const channelsPath = join(home, "plugin-data", "paseo-bot-chat", "channels.json");
    const rawChannels = await readFile(channelsPath, "utf8");
    const parsed = JSON.parse(rawChannels) as { bindings: { telegram?: { token?: string } }[] };
    expect(parsed.bindings[0]?.telegram?.token).toBe(TOKEN_A);
    expect((await stat(channelsPath)).mode & 0o777).toBe(0o600);

    const botsPath = join(home, "plugin-settings", "paseo-bot-chat", "bots.json");
    await mkdir(join(home, "plugin-settings", "paseo-bot-chat"), { recursive: true });
    await writeFile(botsPath, JSON.stringify((await host.values())!), "utf8");
    expect(await readFile(botsPath, "utf8")).not.toContain(TOKEN_A);

    const exported = await exportTeam({ bots: [bot], groups: [], includeMemory: false }, EMPTY_LIBRARY);
    expect(exported.json).not.toContain(TOKEN_A);
  });

  it("C3 save and status return configured Telegram account without token", async () => {
    mockTelegramFetch({ byToken: { [TOKEN_A]: { id: 1001, username: "my_paseo_bot" } } });
    const manager = new ChannelManager(fakeHost([makeBot({ id: "bot-1" })]), {} as never);
    activeManagers.push(manager);
    await manager.start();
    const rpc = createRpcBridge(manager);

    const saved = await rpc.save({ targetKind: "global", targetId: "global", telegram: { token: TOKEN_A } });
    expect(saved.telegram).toEqual({
      configured: true,
      accessCount: 0,
      state: "connected",
      account: "@my_paseo_bot",
      error: null,
    });
    expect(JSON.stringify(saved)).not.toContain(TOKEN_A);

    const listed = await rpc.status({});
    expect(listed.bindings[0]?.telegram).toEqual({
      configured: true,
      accessCount: 0,
      state: "connected",
      account: "@my_paseo_bot",
      error: null,
    });
    expect(JSON.stringify(listed)).not.toContain(TOKEN_A);
  });

  it.each(["bot", "room", "global"] as const)("C4 rejects a noncanonical %s Telegram target before networking", async (targetKind) => {
    const { calls } = mockTelegramFetch();
    const input = { targetKind, targetId: "other", telegram: { token: TOKEN_A } };
    expect(channelSaveRpc.input.safeParse(input).success).toBe(false);
    await expect(saveChannelBinding(input)).rejects.toThrow(/global/i);
    expect(calls).toHaveLength(0);
  });

  it("C5 concurrent global saves leave just one Telegram binding", async () => {
    const target = { targetKind: "global" as const, targetId: "global" };
    await Promise.all([TOKEN_A, TOKEN_ALT_SAME_BOT].map((token) => saveChannelBinding({ ...target, telegram: { token } })));
    expect(await listChannelBindings()).toHaveLength(1);
  });

  it("C6 empty or whitespace Telegram token save is rejected", async () => {
    mockTelegramFetch();
    const manager = new ChannelManager(fakeHost([makeBot({ id: "bot-1" })]), {} as never);
    activeManagers.push(manager);
    await manager.start();
    const rpc = createRpcBridge(manager);

    await expect(rpc.save({ targetKind: "global", targetId: "global", telegram: { token: "" } })).rejects.toThrow(/token/i);
    await expect(rpc.save({ targetKind: "global", targetId: "global", telegram: { token: "   \t\n  " } })).rejects.toThrow(/token/i);
    expect(await listChannelBindings()).toEqual([]);
    expect((await rpc.status({})).bindings).toEqual([]);
  });

  it("C7 removing Telegram clears binding subscriptions conversations and status", async () => {
    mockTelegramFetch({ byToken: { [TOKEN_A]: { id: 1001, username: "remove_bot" } } });
    const manager = new ChannelManager(fakeHost([makeBot({ id: "bot-1" })]), {} as never);
    activeManagers.push(manager);
    await manager.start();
    const rpc = createRpcBridge(manager);

    await rpc.save({ targetKind: "global", targetId: "global", telegram: { token: TOKEN_A } });
    await recordChannelSubscription({
      agentId: "agent-1",
      key: "telegram:@remove_bot:global:global:9001",
      platform: "telegram",
      account: "@remove_bot",
      targetKind: "global",
      targetId: "global",
      externalChatId: "9001",
      label: "Chat 1",
    });
    await writeChannelConversation({
      key: "telegram:@remove_bot:global:global:9001",
      botId: "global",
      platform: "telegram",
      account: "@remove_bot",
      targetKind: "global",
      targetId: "global",
      externalChatId: "9001",
      scope: null,
      scopeOptions: [],
      menuKind: null,
      menuPage: 0,
      selected: null,
      topics: [],
      menuAt: null,
      updatedAt: new Date().toISOString(),
    });

    const removed = await rpc.remove({ targetKind: "global", targetId: "global", platform: "telegram" });
    expect(removed.telegram).toEqual({ configured: false, state: "off", account: null, error: null });
    expect(await listChannelBindings()).toEqual([]);
    expect(await channelSubscriptionsForAgent("agent-1")).toEqual([]);
    expect(await listChannelConversations()).toEqual([]);
  });

  it("C8 replacing Telegram bot drops old bot subscriptions only", async () => {
    mockTelegramFetch({
      byToken: {
        [TOKEN_A]: { id: 1001, username: "old_bot" },
        [TOKEN_B]: { id: 2002, username: "new_bot" },
      },
    });
    const manager = new ChannelManager(fakeHost([makeBot({ id: "bot-1" })]), {} as never);
    activeManagers.push(manager);
    await manager.start();
    const rpc = createRpcBridge(manager);
    vi.spyOn(WecomChannel.prototype, "start").mockImplementation(() => {});

    await rpc.save({
      targetKind: "global",
      targetId: "global",
      wecom: { botId: "wecom-1", secret: "sec-1" },
      telegram: { token: TOKEN_A },
    });
    await recordChannelSubscription({
      agentId: "agent-1",
      key: "telegram:@old_bot:global:global:10",
      platform: "telegram",
      account: "@old_bot",
      targetKind: "global",
      targetId: "global",
      externalChatId: "10",
      label: "Old TG",
    });
    await recordChannelSubscription({
      agentId: "agent-1",
      key: "wecom:wecom-1:global:global:20",
      platform: "wecom",
      account: "wecom-1",
      targetKind: "global",
      targetId: "global",
      externalChatId: "20",
      label: "Keep WeCom",
    });
    await recordChannelSubscription({
      agentId: "agent-1",
      key: "telegram:@other_bot:bot:bot-2:30",
      platform: "telegram",
      account: "@other_bot",
      targetKind: "bot",
      targetId: "bot-2",
      externalChatId: "30",
      label: "Other binding TG",
    });

    await rpc.save({ targetKind: "global", targetId: "global", telegram: { token: TOKEN_B } });

    const remaining = await channelSubscriptionsForAgent("agent-1");
    expect(remaining.map((entry) => entry.key)).toEqual([
      "wecom:wecom-1:global:global:20",
      "telegram:@other_bot:bot:bot-2:30",
    ]);
    expect((await listChannelBindings())[0]?.telegram?.token).toBe(TOKEN_B);
  });

  it("C9 Telegram start confirms getMe then long polls and becomes connected", async () => {
    let releaseGetMe!: () => void;
    const getMeGate = new Promise<void>((resolve) => {
      releaseGetMe = resolve;
    });
    const order: string[] = [];
    mockTelegramFetch({
      onCall: async (method, _body, _token, signal) => {
        order.push(method);
        if (method === "getMe") {
          await getMeGate;
          return jsonResponse({ ok: true, result: { id: 42, is_bot: true, username: "live_bot" } });
        }
        if (method === "getUpdates") {
          return abortablePending(signal);
        }
        return jsonResponse({ ok: true, result: true });
      },
    });

    const channel = new TelegramChannel(TOKEN_A, () => {}, undefined, { access: ["12345", "6001"] });
    activeChannels.push(channel);
    channel.start();
    expect(channel.state).toBe("connecting");
    expect(order).toEqual(["getMe"]);

    releaseGetMe();
    await vi.waitFor(() => expect(channel.state).toBe("connected"));
    await vi.waitFor(() => expect(order).toContain("getUpdates"));
    expect(order.slice(0, 2)).toEqual(["getMe", "getUpdates"]);
    expect(channel.account).toBe("@live_bot");
  });

  it("C10 Telegram only calls getUpdates and never setWebhook", async () => {
    let updated = false;
    const inbound: ChannelInbound[] = [];
    const { calls } = mockTelegramFetch({
      onCall: async (method, _body, _token, signal) => {
        if (method === "getMe") return jsonResponse({ ok: true, result: { id: 42, is_bot: true, username: "poll_bot" } });
        if (method === "getUpdates") {
          if (!updated) {
            updated = true;
            return jsonResponse({
              ok: true,
              result: [{ update_id: 100, message: { message_id: 1, from: { id: 55 }, chat: { id: 55, type: "private" }, text: "ping" } }],
            });
          }
          return abortablePending(signal);
        }
        return jsonResponse({ ok: true, result: true });
      },
    });

    const channel = new TelegramChannel(TOKEN_A, (msg) => inbound.push(msg), undefined, { access: ["55", "77", "987654", "-100123:501"] });
    activeChannels.push(channel);
    channel.start();
    await vi.waitFor(() => expect(inbound).toHaveLength(1));

    expect(calls.some((call) => call.method === "setWebhook")).toBe(false);
    expect(calls.some((call) => call.method === "getUpdates")).toBe(true);
  });

  it("C11 invalid Telegram token enters error without token or setWebhook", async () => {
    const { calls } = mockTelegramFetch({
      byToken: { [TOKEN_A]: { error: 401, description: `Unauthorized bot ${TOKEN_A}` } },
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const channel = new TelegramChannel(TOKEN_A, () => {}, undefined, { access: ["12345", "6001"] });
    activeChannels.push(channel);
    channel.start();

    await vi.waitFor(() => expect(channel.state).toBe("error"));
    expect(channel.error).toBeTruthy();
    expect(channel.error).not.toContain(TOKEN_A);
    expect(calls.some((call) => call.method === "setWebhook")).toBe(false);
    expect(errorSpy.mock.calls.flat().join(" ")).not.toContain(TOKEN_A);
  });

  it("C12 Telegram adapter errors and console output never contain token", async () => {
    const consoleErr = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const consoleLog = vi.spyOn(console, "log").mockImplementation(() => {});
    let step = 0;
    mockTelegramFetch({
      onCall: async (method) => {
        if (method === "getMe") return jsonResponse({ ok: true, result: { id: 42, is_bot: true, username: "safe_bot" } });
        if (method === "getUpdates") {
          step += 1;
          if (step === 1) {
            throw new Error(`request to https://api.telegram.org/bot${TOKEN_A}/getUpdates failed with ${TOKEN_A}`);
          }
          return jsonResponse({ ok: false, error_code: 401, description: `invalid token ${TOKEN_A}` }, 401);
        }
        return jsonResponse({ ok: true, result: true });
      },
    });

    const channel = new TelegramChannel(TOKEN_A, () => {}, undefined, { retryDelayMs: 5 });
    activeChannels.push(channel);
    channel.start();

    await vi.waitFor(() => expect(channel.state).toBe("error"));
    await vi.waitFor(() => expect(consoleWarn).toHaveBeenCalled());
    expect(channel.error).toBeTruthy();
    expect(channel.error).not.toContain(TOKEN_A);
    const logs = [...consoleErr.mock.calls, ...consoleWarn.mock.calls, ...consoleLog.mock.calls].flat().map(String).join("\n");
    expect(logs).not.toContain(TOKEN_A);
  });

  it("C13 private Telegram message emits ChannelInbound with update chat text and quote", async () => {
    let delivered = false;
    const inbound: ChannelInbound[] = [];
    mockTelegramFetch({
      onCall: async (method, _body, _token, signal) => {
        if (method === "getMe") return jsonResponse({ ok: true, result: { id: 42, is_bot: true, username: "dm_bot" } });
        if (method === "getUpdates") {
          if (!delivered) {
            delivered = true;
            return jsonResponse({
              ok: true,
              result: [
                {
                  update_id: 777,
                  message: {
                    message_id: 10,
                    from: { id: 987654, is_bot: false },
                    chat: { id: 987654, type: "private" },
                    text: "Follow up on this",
                    reply_to_message: { message_id: 9, text: "Original message" },
                  },
                },
              ],
            });
          }
          return abortablePending(signal);
        }
        return jsonResponse({ ok: true, result: true });
      },
    });

    const channel = new TelegramChannel(TOKEN_A, (msg) => inbound.push(msg), undefined, { access: ["55", "77", "987654", "-100123:501"] });
    activeChannels.push(channel);
    channel.start();

    await vi.waitFor(() => expect(inbound).toHaveLength(1));
    expect(inbound[0]).toMatchObject({
      id: "777",
      conversationId: "987654",
      text: "Follow up on this",
      quote: "Original message",
    });
  });

  it("C14 group mention is stripped before channel command parsing", async () => {
    let delivered = false;
    const inbound: ChannelInbound[] = [];
    mockTelegramFetch({
      onCall: async (method, _body, _token, signal) => {
        if (method === "getMe") return jsonResponse({ ok: true, result: { id: 42, is_bot: true, username: "helper_bot" } });
        if (method === "getUpdates") {
          if (!delivered) {
            delivered = true;
            return jsonResponse({
              ok: true,
              result: [
                {
                  update_id: 801,
                  message: {
                    message_id: 11,
                    from: { id: 501, is_bot: false },
                    chat: { id: -100123, type: "supergroup" },
                    text: "@helper_bot /chats",
                    entities: [{ type: "mention", offset: 0, length: 11 }],
                  },
                },
                {
                  update_id: 802,
                  message: {
                    message_id: 12,
                    from: { id: 501, is_bot: false },
                    chat: { id: -100123, type: "supergroup" },
                    text: "/topics@helper_bot",
                  },
                },
                {
                  update_id: 803,
                  message: {
                    message_id: 13,
                    from: { id: 501, is_bot: false },
                    chat: { id: -100123, type: "supergroup" },
                    text: "Check @helper_bot status",
                    reply_to_message: { message_id: 5, from: { id: 42, is_bot: true, username: "helper_bot" }, text: "Earlier" },
                  },
                },
              ],
            });
          }
          return abortablePending(signal);
        }
        return jsonResponse({ ok: true, result: true });
      },
    });

    const channel = new TelegramChannel(TOKEN_A, (msg) => inbound.push(msg), undefined, { access: ["55", "77", "987654", "-100123:501"] });
    activeChannels.push(channel);
    channel.start();

    await vi.waitFor(() => expect(inbound).toHaveLength(3));
    expect(inbound[0]?.text).toBe("/chats");
    expect(parseChannelCommand(inbound[0]!.text)).toEqual({ kind: "chats" });
    expect(inbound[1]?.text).toBe("/topics");
    expect(parseChannelCommand(inbound[1]!.text)).toEqual({ kind: "list" });
    expect(inbound[2]?.text).toBe("Check status");
    expect(inbound[2]?.quote).toBe("Earlier");
  });

  it("C15 unaddressed group Telegram message is ignored", async () => {
    let delivered = false;
    const inbound: ChannelInbound[] = [];
    mockTelegramFetch({
      onCall: async (method, _body, _token, signal) => {
        if (method === "getMe") return jsonResponse({ ok: true, result: { id: 42, is_bot: true, username: "helper_bot" } });
        if (method === "getUpdates") {
          if (!delivered) {
            delivered = true;
            return jsonResponse({
              ok: true,
              result: [
                {
                  update_id: 901,
                  message: {
                    message_id: 21,
                    from: { id: 501, is_bot: false },
                    chat: { id: -100123, type: "group" },
                    text: "Hey everyone, lunch time!",
                  },
                },
                {
                  update_id: 902,
                  message: {
                    message_id: 22,
                    from: { id: 501, is_bot: false },
                    chat: { id: -100123, type: "group" },
                    text: "@other_bot hello",
                  },
                },
                {
                  update_id: 903,
                  message: {
                    message_id: 23,
                    from: { id: 501, is_bot: false },
                    chat: { id: -100123, type: "group" },
                    text: "After",
                    reply_to_message: { message_id: 20, from: { id: 502, is_bot: false }, text: "Other user" },
                  },
                },
                {
                  update_id: 904,
                  message: {
                    message_id: 24,
                    from: { id: 501, is_bot: false },
                    chat: { id: -100123, type: "group" },
                    text: "@helper_bot ping",
                  },
                },
              ],
            });
          }
          return abortablePending(signal);
        }
        return jsonResponse({ ok: true, result: true });
      },
    });

    const channel = new TelegramChannel(TOKEN_A, (msg) => inbound.push(msg), undefined, { access: ["55", "77", "987654", "-100123:501"] });
    activeChannels.push(channel);
    channel.start();

    await vi.waitFor(() => expect(inbound).toHaveLength(1));
    expect(inbound[0]?.id).toBe("904");
    expect(inbound[0]?.text).toBe("ping");
  });

  it("C16 repeated Telegram update_id is emitted once", async () => {
    let batch = 0;
    const inbound: ChannelInbound[] = [];
    mockTelegramFetch({
      onCall: async (method, _body, _token, signal) => {
        if (method === "getMe") return jsonResponse({ ok: true, result: { id: 42, is_bot: true, username: "dedup_bot" } });
        if (method === "getUpdates") {
          batch += 1;
          if (batch === 1) {
            return jsonResponse({
              ok: true,
              result: [
                { update_id: 300, message: { message_id: 1, from: { id: 77 }, chat: { id: 77, type: "private" }, text: "first" } },
                { update_id: 300, message: { message_id: 1, from: { id: 77 }, chat: { id: 77, type: "private" }, text: "first" } },
              ],
            });
          }
          if (batch === 2) {
            return jsonResponse({
              ok: true,
              result: [
                { update_id: 300, message: { message_id: 1, from: { id: 77 }, chat: { id: 77, type: "private" }, text: "first" } },
                { update_id: 301, message: { message_id: 2, from: { id: 77 }, chat: { id: 77, type: "private" }, text: "second" } },
              ],
            });
          }
          return abortablePending(signal);
        }
        return jsonResponse({ ok: true, result: true });
      },
    });

    const channel = new TelegramChannel(TOKEN_A, (msg) => inbound.push(msg), undefined, { access: ["55", "77", "987654", "-100123:501"] });
    activeChannels.push(channel);
    channel.start();

    await vi.waitFor(() => expect(inbound).toHaveLength(2));
    expect(inbound.map((entry) => [entry.id, entry.text])).toEqual([
      ["300", "first"],
      ["301", "second"],
    ]);
  });

  it("C17 typing sendChatAction failure is ignored after message accepted", async () => {
    let delivered = false;
    const inbound: ChannelInbound[] = [];
    const { calls } = mockTelegramFetch({
      onCall: async (method, _body, _token, signal) => {
        if (method === "getMe") return jsonResponse({ ok: true, result: { id: 42, is_bot: true, username: "typing_bot" } });
        if (method === "getUpdates") {
          if (!delivered) {
            delivered = true;
            return jsonResponse({
              ok: true,
              result: [{ update_id: 400, message: { message_id: 1, from: { id: 77 }, chat: { id: 77, type: "private" }, text: "hi" } }],
            });
          }
          return abortablePending(signal);
        }
        if (method === "sendChatAction") {
          return jsonResponse({ ok: false, error_code: 400, description: "chat action failed" }, 400);
        }
        return jsonResponse({ ok: true, result: true });
      },
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const channel = new TelegramChannel(TOKEN_A, (msg) => inbound.push(msg), undefined, { access: ["55", "77", "987654", "-100123:501"] });
    activeChannels.push(channel);
    channel.start();

    await vi.waitFor(() => expect(inbound).toHaveLength(1));
    await expect(inbound[0]!.ack()).resolves.toBeUndefined();
    expect(calls.some((call) => call.method === "sendChatAction" && call.body.action === "typing")).toBe(true);
    expect(calls.some((call) => call.method === "sendMessage")).toBe(false);
  });

  it("C18 Telegram sendMessage truncates 4096 and escapes MarkdownV2 without code fences", async () => {
    const { calls } = mockTelegramFetch();
    const channel = new TelegramChannel(TOKEN_A, () => {}, undefined, { access: ["12345", "6001"] });
    activeChannels.push(channel);

    const payloadWithFences = [
      "Status: v1.2-beta (ready)!",
      "```ui",
      '{"card":"confirm"}',
      "```",
      "```app",
      '{"tool":"demo"}',
      "```",
      "A".repeat(5000),
    ].join("\n");

    await channel.sendText("12345", payloadWithFences);

    const sent = calls.find((call) => call.method === "sendMessage");
    expect(sent).toBeDefined();
    expect(sent?.body.chat_id).toBe("12345");
    expect(sent?.body.parse_mode).toBe("MarkdownV2");
    const sentText = String(sent?.body.text ?? "");
    expect(sentText.length).toBeLessThanOrEqual(4096);
    expect(sentText).not.toContain("```ui");
    expect(sentText).not.toContain("```app");
    expect(sentText).not.toContain('{"card":"confirm"}');
    expect(sentText).toContain("v1\\.2\\-beta \\(ready\\)\\!");
  });

  it("C19 Telegram shutdown aborts polling and stops further getUpdates", async () => {
    let pollCount = 0;
    let aborted = false;
    mockTelegramFetch({
      onCall: async (method, _body, _token, signal) => {
        if (method === "getMe") return jsonResponse({ ok: true, result: { id: 42, is_bot: true, username: "stop_bot" } });
        if (method === "getUpdates") {
          pollCount += 1;
          return new Promise<Response>((_, reject) => {
            signal?.addEventListener(
              "abort",
              () => {
                aborted = true;
                reject(new DOMException("Aborted", "AbortError"));
              },
              { once: true },
            );
          });
        }
        return jsonResponse({ ok: true, result: true });
      },
    });

    const channel = new TelegramChannel(TOKEN_A, () => {}, undefined, { access: ["12345", "6001"] });
    activeChannels.push(channel);
    channel.start();
    await vi.waitFor(() => expect(pollCount).toBe(1));

    await channel.shutdown();
    expect(aborted).toBe(true);
    expect(channel.state).toBe("off");
    const countAtShutdown = pollCount;
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(pollCount).toBe(countAtShutdown);
  });

  it("C20 save test remove manage Telegram adapter lifecycle with settled status", async () => {
    let failGetMe = false;
    mockTelegramFetch({
      onCall: async (method, _body, _token, signal) => {
        if (method === "getMe") {
          if (failGetMe) return jsonResponse({ ok: false, error_code: 401, description: `Unauthorized ${TOKEN_A}` }, 401);
          return jsonResponse({ ok: true, result: { id: 42, is_bot: true, username: "lifecycle_bot" } });
        }
        if (method === "getUpdates") return abortablePending(signal);
        return jsonResponse({ ok: true, result: true });
      },
    });

    const manager = new ChannelManager(fakeHost([makeBot({ id: "bot-1" })]), {} as never);
    activeManagers.push(manager);
    await manager.start();
    const rpc = createRpcBridge(manager);

    const saved = await rpc.save({ targetKind: "global", targetId: "global", telegram: { token: TOKEN_A } });
    expect(saved.telegram).toMatchObject({ configured: true, state: "connected", account: "@lifecycle_bot" });

    failGetMe = true;
    const tested = await rpc.test({ targetKind: "global", targetId: "global", platform: "telegram" });
    expect(tested.telegram.state).toBe("error");
    expect(tested.telegram.error).toBeTruthy();
    expect(tested.telegram.error).not.toContain(TOKEN_A);

    const removed = await rpc.remove({ targetKind: "global", targetId: "global", platform: "telegram" });
    expect(removed.telegram).toEqual({ configured: false, state: "off", account: null, error: null });
    expect((await rpc.status({})).bindings).toEqual([]);
  });

  it("C21 Telegram inbound queues by platform account target conversation in order", async () => {
    const order: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const host = fakeHost([makeBot({ id: "bot-1" })]);
    const manager = new ChannelManager(host, {} as never);
    activeManagers.push(manager);

    const binding = { targetKind: "global" as const, targetId: "global", wecom: null, feishu: null, telegram: null };
    const handleSpy = vi.spyOn(manager as unknown as { handle: (...args: unknown[]) => Promise<void> }, "handle").mockImplementation(async (_p, _a, _b, msg, key) => {
      const m = msg as ChannelInbound;
      order.push(`start:${key}:${m.text}`);
      if (m.text === "first") await firstGate;
      order.push(`end:${m.text}`);
    });

    const route = (manager as unknown as { route: (...args: unknown[]) => void }).route.bind(manager);
    const makeInbound = (id: string, text: string): ChannelInbound => ({
      id,
      conversationId: "7001",
      text,
      ack: async () => {},
      reply: async () => {},
    });

    route("telegram", "@queue_bot", binding, makeInbound("1", "first"));
    route("telegram", "@queue_bot", binding, makeInbound("2", "second"));

    await vi.waitFor(() => expect(order).toEqual(["start:telegram:@queue_bot:global:global:7001:first"]));
    releaseFirst();
    await vi.waitFor(() => expect(order).toHaveLength(4));
    expect(order).toEqual([
      "start:telegram:@queue_bot:global:global:7001:first",
      "end:first",
      "start:telegram:@queue_bot:global:global:7001:second",
      "end:second",
    ]);
    handleSpy.mockRestore();
  });

  it("C21 Telegram conversation persists platform account and replies through Telegram branch", async () => {
    let messageId = "";
    const bot = makeBot({ id: "bot-1", name: "Helper" });
    const host = fakeHost([bot]);
    const now = "2026-12-18T00:00:00.000Z";
    host.attach({
      providers: { snapshot: async () => ({ entries: [] }) },
      agents: {
        list: async () => ({
          entries: [{ agent: { id: "agent-1", title: "Inbox", updatedAt: now, archivedAt: null, labels: { [BOT_LABEL]: "bot-1" } } }],
          pageInfo: { hasMore: false },
        }),
        ref: () => ({
          refresh: async () => ({ agent: { id: "agent-1", archivedAt: null, labels: { [BOT_LABEL]: "bot-1" } } }),
          send: async (_text: string, options: { messageId: string }) => { messageId = options.messageId; },
          timeline: { refetch: async () => replyPage(messageId, "Reply from Paseo.") },
          waitForFinish: async () => ({ status: "idle" }),
        }),
      },
    } as never);

    const manager = new ChannelManager(host, {} as never);
    activeManagers.push(manager);
    const replies: string[] = [];
    const binding = { targetKind: "global" as const, targetId: "global", wecom: null, feishu: null, telegram: null };
    const key = "telegram:@tg_bot:global:global:5001";
    const handle = (text: string) =>
      (manager as unknown as { handle: (...args: unknown[]) => Promise<void> }).handle(
        "telegram",
        "@tg_bot",
        binding,
        { id: `m-${replies.length}`, conversationId: "5001", text, ack: async () => {}, reply: async (v: string) => { replies.push(v); } },
        key,
      );

    await handle("/bots 1");
    await handle("1");
    await handle("hello bot");

    const saved = await readChannelConversation(key);
    expect(saved).toMatchObject({ platform: "telegram", account: "@tg_bot", externalChatId: "5001" });
    expect(replies[replies.length - 1]).toBe("Reply from Paseo.");
  });

  it("C21 Telegram chat commands follow existing flows", async () => {
    const bot = makeBot({ id: "bot-1", name: "Alpha" });
    const host = fakeHost([bot]);
    const values = (await host.values())!;
    const room: GroupChat = {
      id: "room-1",
      name: "Ops Room",
      groupId: null,
      members: [{ botId: "bot-1" }],
      threads: [{ id: "t-1", title: "Deploy", members: [{ botId: "bot-1", agentId: "agent-room" }], createdAt: "2026-12-18T00:00:00.000Z", updatedAt: "2026-12-18T00:00:00.000Z" }],
      createdAt: "2026-12-18T00:00:00.000Z",
      updatedAt: "2026-12-18T00:00:00.000Z",
    };
    values.groupChats = [room];
    const now = "2026-12-18T00:00:00.000Z";
    host.attach({
      providers: { snapshot: async () => ({ entries: [] }) },
      agents: {
        list: async () => ({
          entries: [{ agent: { id: "agent-dm", title: "Daily", updatedAt: now, archivedAt: null, labels: { [BOT_LABEL]: "bot-1" } } }],
          pageInfo: { hasMore: false },
        }),
        ref: () => ({
          refresh: async () => ({ agent: { id: "agent-dm", archivedAt: null, labels: { [BOT_LABEL]: "bot-1" } } }),
        }),
      },
    } as never);

    const manager = new ChannelManager(host, {} as never);
    activeManagers.push(manager);
    const replies: string[] = [];
    const binding = { targetKind: "global" as const, targetId: "global", wecom: null, feishu: null, telegram: null };
    const key = "telegram:@cmd_bot:global:global:888";
    const handle = (text: string) =>
      (manager as unknown as { handle: (...args: unknown[]) => Promise<void> }).handle(
        "telegram",
        "@cmd_bot",
        binding,
        { id: `c-${replies.length}`, conversationId: "888", text, ack: async () => {}, reply: async (v: string) => { replies.push(v); } },
        key,
      );

    await handle("/chats");
    expect(replies[0]).toContain("Ops Room");
    await handle("/bots");
    expect(replies[1]).toContain("Alpha");
    await handle("/bots 1");
    expect(replies[2]).toContain("Alpha");
    await handle("/topics");
    expect(replies[3]).toContain("Daily");
    await handle("/topic 1");
    expect(replies[4]).toContain("Daily");
    await handle("/current");
    expect(replies[5]).toContain("Daily");
    await handle("/new");
    expect(replies[6]).toContain("新的私聊");
  });

  it("C21-EN Telegram /new replies in English when Paseo's locale is English", async () => {
    setLocale("en");
    const host = fakeHost([makeBot({ id: "bot-1", name: "Alpha" })]);
    const manager = new ChannelManager(host, {} as never);
    activeManagers.push(manager);
    const replies: string[] = [];
    const binding = { targetKind: "global" as const, targetId: "global", wecom: null, feishu: null, telegram: null };
    const handle = (text: string) =>
      (manager as unknown as { handle: (...args: unknown[]) => Promise<void> }).handle(
        "telegram",
        "@cmd_bot",
        binding,
        { id: `en-${replies.length}`, conversationId: "9001", text, ack: async () => {}, reply: async (v: string) => { replies.push(v); } },
        "telegram:@cmd_bot:global:global:9001",
      );

    await handle("/bots 1");
    await handle("/new");
    expect(replies[replies.length - 1]).toContain("new private chat");
  });

  it("C22 Telegram topic selection records subscription and send_external_message delivers", async () => {
    const { calls } = mockTelegramFetch({ byToken: { [TOKEN_A]: { id: 1001, username: "sub_bot" } } });
    const bot = makeBot({ id: "bot-1", name: "Watcher" });
    const host = fakeHost([bot]);
    const now = "2026-12-18T00:00:00.000Z";
    host.attach({
      providers: { snapshot: async () => ({ entries: [] }) },
      agents: {
        list: async () => ({
          entries: [{ agent: { id: "agent-watch", title: "Watch", updatedAt: now, archivedAt: null, labels: { [BOT_LABEL]: "bot-1" } } }],
          pageInfo: { hasMore: false },
        }),
        ref: () => ({
          refresh: async () => ({ agent: { id: "agent-watch", archivedAt: null, labels: { [BOT_LABEL]: "bot-1" } } }),
        }),
      },
    } as never);

    const manager = new ChannelManager(host, {} as never);
    activeManagers.push(manager);
    host.attachChannels(manager);
    await manager.start();
    await manager.save({ targetKind: "global", targetId: "global", telegram: { token: TOKEN_A, access: ["3030", "9001", "9003", "9004", "6002", "6003", "6004"] } });

    const binding = { targetKind: "global" as const, targetId: "global", wecom: null, feishu: null, telegram: null };
    const key = "telegram:@sub_bot:global:global:3030";
    const handle = (text: string) =>
      (manager as unknown as { handle: (...args: unknown[]) => Promise<void> }).handle(
        "telegram",
        "@sub_bot",
        binding,
        { id: `s-${text}`, conversationId: "3030", text, ack: async () => {}, reply: async () => {} },
        key,
      );

    await handle("/bots 1");
    await handle("/topic 1");

    const subs = await channelSubscriptionsForAgent("agent-watch");
    expect(subs).toEqual([
      expect.objectContaining({
        platform: "telegram",
        account: "@sub_bot",
        targetKind: "global",
        targetId: "global",
        externalChatId: "3030",
        agentId: "agent-watch",
      }),
    ]);

    const result = await sendExternalMessage.run({ text: "Approval updated" }, { bot, agentId: "agent-watch", host, relay: {} as never });
    expect(result).toBe("Sent to 1 external chat.");
    expect(calls.some((call) => call.method === "sendMessage" && call.body.chat_id === "3030" && String(call.body.text).includes("Approval updated"))).toBe(true);
  });

  it("C23 Telegram room reply uses adapter with member prefix", async () => {
    const messages = new Map<string, string>();
    const botLead = makeBot({ id: "bot-lead", name: "LeadBot" });
    const botMember = makeBot({ id: "bot-mem", name: "Reviewer" });
    const host = fakeHost([botLead, botMember]);
    const values = (await host.values())!;
    values.groupChats = [
      {
        id: "room-1",
        name: "Launch",
        groupId: null,
        members: [{ botId: "bot-lead" }, { botId: "bot-mem" }],
        threads: [
          {
            id: "thread-1",
            title: "QA",
            members: [
              { botId: "bot-lead", agentId: "agent-lead" },
              { botId: "bot-mem", agentId: "agent-mem" },
            ],
            createdAt: "2026-12-18T00:00:00.000Z",
            updatedAt: "2026-12-18T00:00:00.000Z",
          },
        ],
        createdAt: "2026-12-18T00:00:00.000Z",
        updatedAt: "2026-12-18T00:00:00.000Z",
      },
    ];
    host.attach({
      providers: { snapshot: async () => ({ entries: [] }) },
      agents: {
        ref: (agentId: string) => ({
          refresh: async () => ({
            agent: {
              id: agentId,
              archivedAt: null,
              labels: {
                [BOT_LABEL]: agentId === "agent-lead" ? "bot-lead" : "bot-mem",
                [GROUP_CHAT_LABEL]: "room-1",
                [GROUP_THREAD_LABEL]: "thread-1",
              },
            },
          }),
          send: async (_text: string, options: { messageId: string }) => { messages.set(agentId, options.messageId); },
          waitForFinish: async () => ({ status: "idle" }),
          timeline: { refetch: async () => replyPage(messages.get(agentId)!, agentId === "agent-lead" ? "Lead done." : "Member review ready.") },
        }),
      },
    } as never);

    const manager = new ChannelManager(host, {} as never);
    activeManagers.push(manager);
    const sent: { chatId: string; text: string }[] = [];
    (manager as unknown as { telegram: Map<string, unknown> }).telegram.set("global:global", {
      channel: {
        account: "@room_bot",
        state: "connected",
        error: null,
        shutdown: async () => {},
        sendText: async (chatId: string, text: string) => {
          sent.push({ chatId, text });
        },
      },
      secret: TOKEN_A,
      targetKey: "global:global",
    });

    const key = "telegram:@room_bot:global:global:4040";
    const topic = {
      id: "room:room-1:thread-1",
      label: "Launch · QA",
      kind: "room" as const,
      botId: "bot-lead",
      agentId: "agent-lead",
      roomId: "room-1",
      threadId: "thread-1",
    };
    await writeChannelConversation({
      key,
      botId: "global",
      platform: "telegram",
      account: "@room_bot",
      targetKind: "global",
      targetId: "global",
      externalChatId: "4040",
      scope: { kind: "chat", id: "room-1", label: "Launch" },
      scopeOptions: [],
      menuKind: null,
      menuPage: 0,
      selected: topic,
      topics: [topic],
      menuAt: null,
      updatedAt: "2026-12-18T00:00:00.000Z",
    });

    const replies: string[] = [];
    const binding = { targetKind: "global" as const, targetId: "global", wecom: null, feishu: null, telegram: null };
    await (manager as unknown as { handle: (...args: unknown[]) => Promise<void> }).handle(
      "telegram",
      "@room_bot",
      binding,
      { id: "r-1", conversationId: "4040", text: "@everyone check", ack: async () => {}, reply: async (v: string) => { replies.push(v); } },
      key,
    );

    expect(replies).toContain("🤖 LeadBot\nLead done.");
    await manager.turnEnded("agent-mem");
    expect(sent).toEqual([{ chatId: "4040", text: "🤖 Reviewer\nMember review ready." }]);
  });

  it("C23 recovers the pending Telegram reply only for its originating turn", async () => {
    const host = fakeHost([]);
    let messageId = "unrelated";
    host.attach({ agents: { ref: () => ({ timeline: { refetch: async () => replyPage(messageId, "Recovered") } }) } } as never);
    const manager = new ChannelManager(host, {} as never);
    activeManagers.push(manager);
    const sendText = vi.fn();
    const internals = manager as unknown as { telegram: Map<string, unknown>; replies: import("../server/channel-replies").ChannelReplies };
    internals.telegram.set("global:global", { channel: { account: "example", shutdown: async () => {}, sendText } });
    await internals.replies.reserve({ agentId: "demo", platform: "telegram", account: "example", externalChatId: "4041", messageId: "original" });
    await manager.turnEnded("demo");
    expect(sendText).not.toHaveBeenCalled();
    messageId = "original";
    await manager.turnEnded("demo");
    expect(sendText).toHaveBeenCalledWith("4041", "Recovered");
  });

  it("C24 notifyAgent sends Telegram text with max six inline buttons", async () => {
    const { calls } = mockTelegramFetch({ byToken: { [TOKEN_A]: { id: 1001, username: "notify_bot" } } });
    const manager = new ChannelManager(fakeHost([makeBot({ id: "bot-1" })]), {} as never);
    activeManagers.push(manager);
    await manager.start();
    await manager.save({ targetKind: "global", targetId: "global", telegram: { token: TOKEN_A, access: ["3030", "9001", "9003", "9004", "6002", "6003", "6004"] } });

    await recordChannelSubscription({
      agentId: "agent-n",
      key: "telegram:@notify_bot:global:global:9001",
      platform: "telegram",
      account: "@notify_bot",
      targetKind: "global",
      targetId: "global",
      externalChatId: "9001",
      label: "Notify",
    });

    const buttons = Array.from({ length: 8 }, (_, index) => ({ text: `Btn ${index + 1}`, action: `act:${index + 1}` }));
    const result = await manager.notifyAgent("agent-n", "Needs decision", buttons);

    expect(result).toEqual({ sent: 1, skipped: 0, errors: [] });
    const sent = calls.find((call) => call.method === "sendMessage" && call.body.chat_id === "9001");
    expect(sent).toBeDefined();
    expect(String(sent?.body.text)).toContain("Needs decision");
    const keyboard = (sent?.body.reply_markup as { inline_keyboard: { text: string; callback_data: string }[][] }).inline_keyboard.flat();
    expect(keyboard).toHaveLength(6);
    expect(keyboard.map((btn) => btn.text)).toEqual(["Btn 1", "Btn 2", "Btn 3", "Btn 4", "Btn 5", "Btn 6"]);
  });

  it("C24 notifyAgent skips missing Telegram adapter with token-free error", async () => {
    const manager = new ChannelManager(fakeHost([makeBot({ id: "bot-1" })]), {} as never);
    activeManagers.push(manager);
    await recordChannelSubscription({
      agentId: "agent-missing",
      key: "telegram:@gone_bot:global:global:9002",
      platform: "telegram",
      account: "@gone_bot",
      targetKind: "global",
      targetId: "global",
      externalChatId: "9002",
      label: "Missing",
    });

    const result = await manager.notifyAgent("agent-missing", "Hello");
    expect(result.sent).toBe(0);
    expect(result.skipped).toBe(1);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("Telegram");
    expect(result.errors[0]).not.toContain(TOKEN_A);
  });

  it("C25 Telegram send failure skips with token-free error and delivers others", async () => {
    mockTelegramFetch({
      onCall: async (method, body, _token, signal) => {
        if (method === "getMe") return jsonResponse({ ok: true, result: { id: 1001, is_bot: true, username: "partial_bot" } });
        if (method === "getUpdates") return abortablePending(signal);
        if (method === "sendMessage" && body.chat_id === "9003") {
          return jsonResponse({ ok: false, error_code: 403, description: `Forbidden bot ${TOKEN_A}` }, 403);
        }
        return jsonResponse({ ok: true, result: { message_id: 2 } });
      },
    });
    const manager = new ChannelManager(fakeHost([makeBot({ id: "bot-1" })]), {} as never);
    activeManagers.push(manager);
    await manager.start();
    await manager.save({ targetKind: "global", targetId: "global", telegram: { token: TOKEN_A, access: ["3030", "9001", "9003", "9004", "6002", "6003", "6004"] } });

    await recordChannelSubscription({
      agentId: "agent-multi",
      key: "telegram:@partial_bot:global:global:9003",
      platform: "telegram",
      account: "@partial_bot",
      targetKind: "global",
      targetId: "global",
      externalChatId: "9003",
      label: "Bad",
    });
    await recordChannelSubscription({
      agentId: "agent-multi",
      key: "telegram:@partial_bot:global:global:9004",
      platform: "telegram",
      account: "@partial_bot",
      targetKind: "global",
      targetId: "global",
      externalChatId: "9004",
      label: "Good",
    });

    const result = await manager.notifyAgent("agent-multi", "Broadcast");
    expect(result.sent).toBe(1);
    expect(result.skipped).toBe(1);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).not.toContain(TOKEN_A);
  });

  it("C26 empty channel status includes Telegram off", async () => {
    await saveChannelBinding({
      targetKind: "global",
      targetId: "global",
      wecom: { botId: "wecom-1", secret: "sec-1" },
    });
    const statuses = await redactedChannelStatuses(() => ({ state: "connected", error: null }));
    expect(statuses[0]?.telegram).toEqual({
      configured: false,
      state: "off",
      account: null,
      error: null,
    });

    const manager = new ChannelManager(fakeHost([makeBot({ id: "bot-1" })]), {} as never);
    activeManagers.push(manager);
    const missingStatus = await manager.status("bot", "nonexistent");
    expect(missingStatus.telegram).toEqual({
      configured: false,
      state: "off",
      account: null,
      error: null,
    });
  });

  it("C27 Telegram platform label and system suffix name Telegram", async () => {
    const bot = makeBot({ id: "bot-1", name: "Builder", model: "claude-sonnet-4" });
    const host = fakeHost([bot]);
    const started: { title?: string; systemPrompt?: string }[] = [];
    const sentPrompts: string[] = [];
    host.attach({
      providers: { snapshot: async () => ({ entries: [] }) },
      projects: { list: async () => ({ projects: [] }) },
      workspaces: {
        list: async () => ({ entries: [] }),
        open: async () => ({ current: () => ({ projectId: "proj-bots" }), archive: async () => {} }),
        create: async () => ({
          agents: {
            create: async (options: { title?: string; config?: { systemPrompt?: string } }) => {
              started.push({ title: options.title, systemPrompt: options.config?.systemPrompt });
              return { id: "new-tg-agent" };
            },
          },
        }),
      },
      agents: {
        list: async () => ({ entries: [], pageInfo: { hasMore: false } }),
        ref: () => ({
          refresh: async () => ({ agent: { id: "new-tg-agent", archivedAt: null, labels: {} } }),
          send: async (prompt: string) => {
            sentPrompts.push(prompt);
          },
          waitForFinish: async () => ({ status: "idle", final: null, error: null, lastMessage: "Clicked." }),
        }),
      },
    } as never);

    const manager = new ChannelManager(host, { mountTools: async () => [], mountApps: async () => null } as never);
    activeManagers.push(manager);
    (manager as unknown as { telegram: Map<string, unknown> }).telegram.set("global:global", {
      channel: { account: "@label_bot", state: "connected", error: null, shutdown: async () => {}, sendText: async () => {} },
      secret: TOKEN_A,
      targetKey: "global:global",
    });

    const key = "telegram:@label_bot:global:global:777";
    const topic = { id: "new:1", label: "New", kind: "new" as const, botId: "bot-1", agentId: null, roomId: null, threadId: null };
    await writeChannelConversation({
      key,
      botId: "global",
      platform: "telegram",
      account: "@label_bot",
      targetKind: "global",
      targetId: "global",
      externalChatId: "777",
      scope: { kind: "bot", id: "bot-1", label: "Builder" },
      scopeOptions: [],
      menuKind: null,
      menuPage: 0,
      selected: topic,
      topics: [topic],
      menuAt: null,
      updatedAt: "2026-12-18T00:00:00.000Z",
    });

    const binding = { targetKind: "global" as const, targetId: "global", wecom: null, feishu: null, telegram: null };
    await (manager as unknown as { handle: (...args: unknown[]) => Promise<void> }).handle(
      "telegram",
      "@label_bot",
      binding,
      { id: "lbl-1", conversationId: "777", text: "Create summary", ack: async () => {}, reply: async () => {} },
      key,
    );

    expect(started[0]?.title).toContain("Telegram ·");
    expect(started[0]?.systemPrompt).toContain("You are replying through Telegram.");

    await (manager as unknown as { handleBotCardAction: (...args: unknown[]) => Promise<void> }).handleBotCardAction(
      "telegram",
      "@label_bot",
      { id: "cb-1", valid: () => true, conversationId: "777", actionKey: "bot:x", ack: async () => {} },
      { agentId: "new-tg-agent", action: "approve:1", text: "Approve" },
    );
    expect(sentPrompts[0]).toContain("用户在 Telegram 点击了按钮");
  });

  it("C28 Telegram card buttons carry opaque callback_data within 64 bytes and six buttons", async () => {
    const { calls } = mockTelegramFetch();
    const channel = new TelegramChannel(TOKEN_A, () => {}, undefined, { access: ["12345", "6001"] });
    activeChannels.push(channel);

    const longButtons = Array.from({ length: 8 }, (_, index) => ({
      text: `Action ${index + 1}`,
      key: encodeBotCardAction("agent-very-long-identifier-1234567890", {
        text: `Action ${index + 1}`,
        action: `approval:approve:${"x".repeat(120)}:${index}`,
      }),
    }));

    await channel.sendButtonCard("6001", "Choose one", longButtons);
    const cardCall = calls.find((call) => call.method === "sendMessage");
    const buttons = (cardCall?.body.reply_markup as { inline_keyboard: { text: string; callback_data: string }[][] }).inline_keyboard.flat();
    expect(buttons).toHaveLength(6);
    for (const button of buttons) {
      const bytes = utf8ByteLength(button.callback_data);
      expect(bytes).toBeGreaterThanOrEqual(1);
      expect(bytes).toBeLessThanOrEqual(64);
      expect(button.callback_data).not.toContain("bot:");
      const stored = channel.callbacks.resolve(button.callback_data);
      expect(stored?.botAction).toEqual({
        agentId: "agent-very-long-identifier-1234567890",
        action: expect.stringContaining("approval:approve:"),
        text: button.text,
      });
    }

    await channel.sendMenuCard("6001", {
      kind: "topics",
      title: "Select Topic",
      items: ["One", "Two", "Three", "Four", "Five"],
      page: 0,
      pageSize: 4,
    });
    const menuCall = calls.filter((call) => call.method === "sendMessage")[1];
    const menuButtons = (menuCall?.body.reply_markup as { inline_keyboard: { text: string; callback_data: string }[][] }).inline_keyboard.flat();
    expect(menuButtons).toHaveLength(5);
    for (const button of menuButtons) {
      expect(utf8ByteLength(button.callback_data)).toBeLessThanOrEqual(64);
      expect(button.callback_data).not.toContain("bot:");
    }
  });

  it("C29 Telegram valid callback callback answers and routes the original action", async () => {
    const sentPrompts: string[] = [];
    let messageId = "";
    const host = fakeHost([makeBot({ id: "bot-1" })]);
    host.attach({
      providers: { snapshot: async () => ({ entries: [] }) },
      agents: {
        ref: () => ({
          refresh: async () => ({ agent: { id: "agent-cb", archivedAt: null, labels: {} } }),
          send: async (prompt: string, options: { messageId: string }) => {
            messageId = options.messageId;
            sentPrompts.push(prompt);
          },
          timeline: { refetch: async () => replyPage(messageId, "Action completed.") },
          waitForFinish: async () => ({ status: "idle" }),
        }),
      },
    } as never);

    let callbackToken = "";
    const queuedUpdates: unknown[][] = [];
    let waitingPoll: ((updates: unknown[]) => void) | null = null;
    const pushUpdates = (batch: unknown[]) => {
      if (waitingPoll) {
        const resolve = waitingPoll;
        waitingPoll = null;
        resolve(batch);
      } else {
        queuedUpdates.push(batch);
      }
    };
    const { calls } = mockTelegramFetch({
      onCall: async (method, body, _token, signal) => {
        if (method === "getMe") return jsonResponse({ ok: true, result: { id: 1001, is_bot: true, username: "cb_bot" } });
        if (method === "getUpdates") {
          if (queuedUpdates.length) return jsonResponse({ ok: true, result: queuedUpdates.shift() });
          return new Promise<Response>((resolve, reject) => {
            const onAbort = () => {
              waitingPoll = null;
              reject(new DOMException("Aborted", "AbortError"));
            };
            if (signal?.aborted) {
              onAbort();
              return;
            }
            signal?.addEventListener("abort", onAbort, { once: true });
            waitingPoll = (batch) => {
              signal?.removeEventListener("abort", onAbort);
              resolve(jsonResponse({ ok: true, result: batch }));
            };
          });
        }
        if (method === "sendMessage" && body.reply_markup) {
          const kb = (body.reply_markup as { inline_keyboard: { callback_data: string }[][] }).inline_keyboard;
          callbackToken = kb[0]![0]!.callback_data;
        }
        return jsonResponse({ ok: true, result: { message_id: 51 } });
      },
    });

    const manager = new ChannelManager(host, {} as never);
    activeManagers.push(manager);
    await manager.start();
    await manager.save({ targetKind: "global", targetId: "global", telegram: { token: TOKEN_A, access: ["3030", "9001", "9003", "9004", "6002", "6003", "6004"] } });
    await recordChannelSubscription({
      agentId: "agent-cb",
      key: "telegram:@cb_bot:global:global:6002",
      platform: "telegram",
      account: "@cb_bot",
      targetKind: "global",
      targetId: "global",
      externalChatId: "6002",
      label: "CB",
    });

    await manager.notifyAgent("agent-cb", "Approve?", [{ text: "Approve", action: "approve:42" }]);
    expect(callbackToken).toBeTruthy();
    pushUpdates([
      {
        update_id: 1200,
        callback_query: {
          id: "cq-1",
          from: { id: 6002, is_bot: false },
          message: { chat: { id: 6002 }, message_id: 51 },
          data: callbackToken,
        },
      },
    ]);

    await vi.waitFor(() => expect(calls.some((call) => call.method === "answerCallbackQuery" && call.body.callback_query_id === "cq-1")).toBe(true));
    await vi.waitFor(() => expect(sentPrompts).toHaveLength(1));
    expect(sentPrompts[0]).toContain("approve:42");
    await vi.waitFor(() =>
      expect(calls.some((call) => call.method === "sendMessage" && call.body.chat_id === "6002" && String(call.body.text).includes("Action completed"))).toBe(true),
    );
  });

  for (const [locale, firstText, duplicateText] of [
    ["en", "Received, working on it…", "Already received; no need to click again."],
    ["zh", "已收到，正在处理…", "这个操作已经收到，无需重复点击。"],
    ["pt", "Recebido, processando…", "Já recebido; não é preciso clicar de novo."],
  ] as const) {
    it(`C30 duplicate Telegram button click within 30s acks duplicate once (${locale})`, async () => {
      setLocale(locale);
    const sentPrompts: string[] = [];
    const host = fakeHost([makeBot({ id: "bot-1" })]);
    host.attach({
      providers: { snapshot: async () => ({ entries: [] }) },
      agents: {
        ref: () => ({
          refresh: async () => ({ agent: { id: "agent-dup", archivedAt: null, labels: {} } }),
          send: async (prompt: string) => {
            sentPrompts.push(prompt);
          },
          waitForFinish: async () => ({ status: "idle", final: null, error: null, lastMessage: "Done once." }),
        }),
      },
    } as never);

    let callbackToken = "";
    const queuedUpdates: unknown[][] = [];
    let waitingPoll: ((updates: unknown[]) => void) | null = null;
    const pushUpdates = (batch: unknown[]) => {
      if (waitingPoll) {
        const resolve = waitingPoll;
        waitingPoll = null;
        resolve(batch);
      } else {
        queuedUpdates.push(batch);
      }
    };
    const { calls } = mockTelegramFetch({
      onCall: async (method, body, _token, signal) => {
        if (method === "getMe") return jsonResponse({ ok: true, result: { id: 1001, is_bot: true, username: "dup_bot" } });
        if (method === "getUpdates") {
          if (queuedUpdates.length) return jsonResponse({ ok: true, result: queuedUpdates.shift() });
          return new Promise<Response>((resolve, reject) => {
            const onAbort = () => {
              waitingPoll = null;
              reject(new DOMException("Aborted", "AbortError"));
            };
            if (signal?.aborted) {
              onAbort();
              return;
            }
            signal?.addEventListener("abort", onAbort, { once: true });
            waitingPoll = (batch) => {
              signal?.removeEventListener("abort", onAbort);
              resolve(jsonResponse({ ok: true, result: batch }));
            };
          });
        }
        if (method === "sendMessage" && body.reply_markup) {
          callbackToken = (body.reply_markup as { inline_keyboard: { callback_data: string }[][] }).inline_keyboard[0]![0]!.callback_data;
        }
        return jsonResponse({ ok: true, result: { message_id: 61 } });
      },
    });

    const manager = new ChannelManager(host, {} as never);
    activeManagers.push(manager);
    await manager.start();
    await manager.save({ targetKind: "global", targetId: "global", telegram: { token: TOKEN_A, access: ["3030", "9001", "9003", "9004", "6002", "6003", "6004"] } });
    await recordChannelSubscription({
      agentId: "agent-dup",
      key: "telegram:@dup_bot:global:global:6003",
      platform: "telegram",
      account: "@dup_bot",
      targetKind: "global",
      targetId: "global",
      externalChatId: "6003",
      label: "Dup",
    });

    await manager.notifyAgent("agent-dup", "Confirm?", [{ text: "Yes", action: "confirm:1" }]);
    pushUpdates([
      {
        update_id: 1301,
        callback_query: { id: "cq-dup-1", from: { id: 6003, is_bot: false }, message: { chat: { id: 6003 }, message_id: 61 }, data: callbackToken },
      },
      {
        update_id: 1302,
        callback_query: { id: "cq-dup-2", from: { id: 6003, is_bot: false }, message: { chat: { id: 6003 }, message_id: 61 }, data: callbackToken },
      },
    ]);
    await vi.waitFor(() =>
      expect(
        calls.some(
          (call) =>
            call.method === "answerCallbackQuery"
            && call.body.callback_query_id === "cq-dup-1"
            && call.body.text === firstText,
        ),
      ).toBe(true),
    );
    await vi.waitFor(() =>
      expect(
        calls.some(
          (call) =>
            call.method === "answerCallbackQuery"
            && call.body.callback_query_id === "cq-dup-2"
            && call.body.text === duplicateText,
        ),
      ).toBe(true),
    );
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(sentPrompts).toHaveLength(1);
    });
  }

  it("C31 Telegram menu button tokens resolve items and pagination", async () => {
    const bot = makeBot({ id: "bot-1", name: "MenuBot" });
    const host = fakeHost([bot]);
    const topics = Array.from({ length: 5 }, (_, index) => ({
      id: `chat:agent-${index + 1}`,
      label: `Topic ${index + 1}`,
      kind: "chat" as const,
      botId: "bot-1",
      agentId: `agent-${index + 1}`,
      roomId: null,
      threadId: null,
    }));
    host.attach({
      providers: { snapshot: async () => ({ entries: [] }) },
      agents: {
        ref: (id: string) => ({
          refresh: async () => ({ agent: { id, archivedAt: null, labels: { [BOT_LABEL]: "bot-1" } } }),
          timeline: { refetch: async () => ({ entries: [] }) },
        }),
      },
    } as never);

    const key = "telegram:@menu_bot:global:global:6004";
    const page1Tokens: string[] = [];
    let nextButtonToken = "";
    let page2ItemToken = "";
    const queuedUpdates: unknown[][] = [];
    let waitingPoll: ((updates: unknown[]) => void) | null = null;
    const pushUpdates = (batch: unknown[]) => {
      if (waitingPoll) {
        const resolve = waitingPoll;
        waitingPoll = null;
        resolve(batch);
      } else {
        queuedUpdates.push(batch);
      }
    };

    const { calls } = mockTelegramFetch({
      onCall: async (method, body, _token, signal) => {
        if (method === "getMe") return jsonResponse({ ok: true, result: { id: 1001, is_bot: true, username: "menu_bot" } });
        if (method === "getUpdates") {
          if (queuedUpdates.length) return jsonResponse({ ok: true, result: queuedUpdates.shift() });
          return new Promise<Response>((resolve, reject) => {
            const onAbort = () => {
              waitingPoll = null;
              reject(new DOMException("Aborted", "AbortError"));
            };
            if (signal?.aborted) {
              onAbort();
              return;
            }
            signal?.addEventListener("abort", onAbort, { once: true });
            waitingPoll = (batch) => {
              signal?.removeEventListener("abort", onAbort);
              resolve(jsonResponse({ ok: true, result: batch }));
            };
          });
        }
        if (method === "sendMessage" && body.reply_markup) {
          const rows = (body.reply_markup as { inline_keyboard: { text: string; callback_data: string }[][] }).inline_keyboard;
          if (!nextButtonToken) {
            page1Tokens.push(...rows.flat().map((b) => b.callback_data));
            nextButtonToken = rows.flat().find((b) => b.text === "下一页")?.callback_data ?? "";
          } else {
            page2ItemToken = rows[0]?.[0]?.callback_data ?? "";
          }
        }
        return jsonResponse({ ok: true, result: { message_id: 71 } });
      },
    });

    const manager = new ChannelManager(host, {} as never);
    activeManagers.push(manager);
    await manager.start();
    await manager.save({ targetKind: "global", targetId: "global", telegram: { token: TOKEN_A, access: ["3030", "9001", "9003", "9004", "6002", "6003", "6004"] } });

    await writeChannelConversation({
      key,
      botId: "global",
      platform: "telegram",
      account: "@menu_bot",
      targetKind: "global",
      targetId: "global",
      externalChatId: "6004",
      scope: { kind: "bot", id: "bot-1", label: "MenuBot" },
      scopeOptions: [],
      menuKind: "topics",
      menuPage: 0,
      selected: null,
      topics,
      menuAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const tgEntry = [...(manager as unknown as { telegram: Map<string, { channel: TelegramChannel }> }).telegram.values()][0]!.channel;
    await tgEntry.sendMenuCard("6004", {
      kind: "topics",
      title: "Select Topic",
      items: topics.map((entry) => entry.label),
      page: 0,
      pageSize: 4,
    });
    expect(page1Tokens).toHaveLength(5);
    expect(nextButtonToken).toBeTruthy();

    pushUpdates([
      { update_id: 1401, callback_query: { id: "cq-next", from: { id: 6004, is_bot: false }, message: { chat: { id: 6004 }, message_id: 71 }, data: nextButtonToken } },
    ]);
    await vi.waitFor(() => expect(page2ItemToken).toBeTruthy());
    expect((await readChannelConversation(key))?.menuPage).toBe(1);

    pushUpdates([
      { update_id: 1402, callback_query: { id: "cq-pick", from: { id: 6004, is_bot: false }, message: { chat: { id: 6004 }, message_id: 71 }, data: page2ItemToken } },
    ]);
    await vi.waitFor(async () => expect((await readChannelConversation(key))?.selected?.label).toBe("Topic 5"));
    expect(calls.some((call) => call.method === "sendMessage" && String(call.body.text).includes("Topic 5"))).toBe(true);
  });

  it("C32 unknown and expired Telegram callback tokens ack expiry without action", async () => {
    let now = 1_000_000;
    let actionCount = 0;
    let step = 0;
    let validThenExpiredToken = "";

    const { calls } = mockTelegramFetch({
      onCall: async (method, body, _token, signal) => {
        if (method === "getMe") return jsonResponse({ ok: true, result: { id: 1001, is_bot: true, username: "exp_bot" } });
        if (method === "getUpdates") {
          step += 1;
          if (step === 1) {
            return jsonResponse({
              ok: true,
              result: [
                { update_id: 1501, callback_query: { id: "cq-unknown", from: { id: 6005 }, message: { chat: { id: 6005 }, message_id: 81 }, data: "tg_unknown_restart_token" } },
              ],
            });
          }
          if (step === 2 && validThenExpiredToken) {
            now += 24 * 60 * 60 * 1000 + 1;
            return jsonResponse({
              ok: true,
              result: [
                { update_id: 1502, callback_query: { id: "cq-expired", from: { id: 6005 }, message: { chat: { id: 6005 }, message_id: 81 }, data: validThenExpiredToken } },
              ],
            });
          }
          return abortablePending(signal);
        }
        if (method === "sendMessage" && body.reply_markup) {
          validThenExpiredToken = (body.reply_markup as { inline_keyboard: { callback_data: string }[][] }).inline_keyboard[0]![0]!.callback_data;
        }
        return jsonResponse({ ok: true, result: { message_id: 81 } });
      },
    });

    const channel = new TelegramChannel(
      TOKEN_A,
      () => {},
      () => {
        actionCount += 1;
      },
      { now: () => now, retryDelayMs: 5, access: ["6005"] },
    );
    activeChannels.push(channel);
    await channel.sendButtonCard("6005", "Pick", [{ text: "Go", key: "bot:abc" }]);
    channel.start();

    await vi.waitFor(() =>
      expect(calls.some((call) => call.method === "answerCallbackQuery" && call.body.callback_query_id === "cq-unknown")).toBe(true),
    );
    await vi.waitFor(() =>
      expect(calls.some((call) => call.method === "answerCallbackQuery" && call.body.callback_query_id === "cq-expired")).toBe(true),
    );

    const ackTexts = calls.filter((call) => call.method === "answerCallbackQuery").map((call) => String(call.body.text));
    expect(ackTexts).toHaveLength(2);
    expect(ackTexts.every((text) => text.includes("过期") && text.includes("重新"))).toBe(true);
    expect(actionCount).toBe(0);
  });

  it("C33 Telegram callback token map evicts oldest beyond 1000 as expired", async () => {
    let actionCount = 0;
    let firstToken = "";
    let delivered = false;
    const { calls } = mockTelegramFetch({
      onCall: async (method, _body, _token, signal) => {
        if (method === "getMe") return jsonResponse({ ok: true, result: { id: 1001, is_bot: true, username: "cap_bot" } });
        if (method === "getUpdates") {
          if (!delivered) {
            delivered = true;
            return jsonResponse({
              ok: true,
              result: [
                { update_id: 1601, callback_query: { id: "cq-evicted", from: { id: 6006 }, message: { chat: { id: 6006 }, message_id: 91 }, data: firstToken } },
              ],
            });
          }
          return abortablePending(signal);
        }
        return jsonResponse({ ok: true, result: { message_id: 91 } });
      },
    });

    const channel = new TelegramChannel(
      TOKEN_A,
      () => {},
      () => {
        actionCount += 1;
      },
      { access: ["6006"] },
    );
    activeChannels.push(channel);

    firstToken = channel.callbacks.register("item:0", "6006");
    let newestToken = "";
    for (let i = 1; i <= 1000; i += 1) {
      newestToken = channel.callbacks.register(`item:${i}`, "6006");
    }
    expect(channel.callbacks.size).toBe(1000);
    expect(channel.callbacks.resolve(firstToken)).toBeNull();
    expect(channel.callbacks.resolve(newestToken)).not.toBeNull();

    channel.start();
    await vi.waitFor(() =>
      expect(calls.some((call) => call.method === "answerCallbackQuery" && call.body.callback_query_id === "cq-evicted")).toBe(true),
    );
    expect(actionCount).toBe(0);
  });

  it("C42 send_external_message description and prompt cite Telegram with unchanged contract", () => {
    expect(sendExternalMessage.name).toBe("send_external_message");
    expect(sendExternalMessage.description).toContain("WeCom");
    expect(sendExternalMessage.description).toContain("Feishu");
    expect(sendExternalMessage.description).toContain("Telegram");

    const parsedInput = sendExternalMessage.input.parse({
      text: "Hello",
      buttons: [{ text: "Ok", action: "do:1" }],
    });
    expect(parsedInput).toEqual({ text: "Hello", buttons: [{ text: "Ok", action: "do:1" }] });

    const prompt = externalChatPrompt();
    expect(prompt).toContain("WeCom");
    expect(prompt).toContain("Feishu");
    expect(prompt).toContain("Telegram");
  });

  it("C43 zero sent send_external_message guides three platforms and keeps first error", async () => {
    const bot = makeBot({ id: "bot-1" });
    const host = fakeHost([bot]);
    host.attachChannels({
      notifyAgent: async () => ({ sent: 0, skipped: 1, errors: ["Telegram sendMessage failed (403)."] }),
      notifyCardResult: async () => {},
    });

    const failure = await sendExternalMessage.run({ text: "Ping" }, { bot, agentId: "agent-1", host, relay: {} as never });
    expect(failure).toContain("WeCom");
    expect(failure).toContain("Feishu");
    expect(failure).toContain("Telegram");
    expect(failure).toContain("Telegram sendMessage failed (403).");

    host.attachChannels({
      notifyAgent: async () => ({ sent: 1, skipped: 0, errors: [] }),
      notifyCardResult: async () => {},
    });
    const success = await sendExternalMessage.run({ text: "Ping" }, { bot, agentId: "agent-1", host, relay: {} as never });
    expect(success).toBe("Sent to 1 external chat.");
  });

  it("C44 EXTERNAL_CHAT guide documents Telegram setup long polling and commands", async () => {
    const guide = await readFile(join(process.cwd(), "docs", "EXTERNAL_CHAT.md"), "utf8");
    expect(guide).toContain("Telegram");
    expect(guide).toContain("@BotFather");
    expect(guide).toContain("long polling");
    expect(guide).toMatch(/no public webhook|without .*webhook/i);
    expect(guide).toContain("group");
    expect(guide).toContain("/chats");
    expect(guide).toContain("/bots");
    expect(guide).toContain("/topics");
    expect(guide).toContain("send_external_message");
    expect(guide).not.toMatch(/only WeCom\/Feishu|WeCom and Feishu\)/i);
  });

  it("C45 keeps channel details in the docs and describes the AI team in every manifest locale", async () => {
    const readme = await readFile(join(process.cwd(), "README.md"), "utf8");
    const overview = await readFile(join(process.cwd(), "OVERVIEW.md"), "utf8");
    const guide = await readFile(join(process.cwd(), "docs", "EXTERNAL_CHAT.md"), "utf8");
    const manifest = JSON.parse(await readFile(join(process.cwd(), "paseo-plugin.json"), "utf8")) as {
      description: string;
      translations: Record<"zh-CN" | "ja" | "ko", { description: string }>;
    };

    for (const doc of [readme, overview, guide]) {
      expect(doc).toContain("WeCom");
      expect(doc).toContain("Feishu");
      expect(doc).toContain("Telegram");
      expect(doc).not.toMatch(/one WeCom intelligent robot and one Feishu app/i);
      expect(doc).not.toMatch(/every WeCom\/Feishu conversation/i);
      expect(doc).not.toMatch(/WeCom\/Feishu chat/i);
    }
    const { translations } = manifest;
    for (const { description } of [manifest, translations["zh-CN"], translations.ja, translations.ko]) {
      expect(description).toContain("Paseo");
      expect(description).toContain("AI");
      expect(description).toMatch(/team|团队|チーム|팀/i);
      expect(description).toMatch(/chat|对话|チャット|대화/i);
      expect(description).not.toMatch(/https?:\/\/|www\.|\.(?:json|ya?ml|toml)\b|Jev|AdminBot|WeCom|Feishu|Telegram|企微|企业微信|飞书/i);
    }
  });
});
