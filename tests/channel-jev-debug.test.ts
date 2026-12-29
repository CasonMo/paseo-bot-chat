import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChannelManager } from "../server/channel-manager";
import type { ChannelCardAction } from "../server/channel-inbound";
import { BotsHost } from "../server/host";
import { setLocale } from "../server/i18n";
import { saveJevKey, setJevDebug, setJevMode, watchJevDebug } from "../server/jev";
import { clearJevDebug } from "../server/jev-debug";
import { saveChannelBinding } from "../server/channel-store";
import { readChannelConversation } from "../server/channel-store";
import { BOT_LABEL, GROUP_CHAT_LABEL, GROUP_THREAD_LABEL, type BotSettingsValues, type GroupChat } from "../shared/bot";
import { JEV_DEBUG_ACTION_PREFIX } from "../shared/room-routing";
import { makeBot, NOW } from "./helpers";

const KEY = "ts_test_key_123456";
const LOCAL_URL = "http://127.0.0.1:3425/v1";
const MODEL = "typesafe/jev_custom-1";
const PLATFORMS = ["wecom", "feishu"] as const;
type Platform = (typeof PLATFORMS)[number];
const ACCOUNT: Record<Platform, string> = {
  wecom: "account-2",
  feishu: "cli_0123456789abcdef",
};

let home: string;
const previousHome = process.env.PASEO_HOME;
const originalFetch = globalThis.fetch;

beforeEach(async () => {
  setLocale("zh");
  home = await mkdtemp(join(tmpdir(), "paseo-bot-chat-channel-jev-debug-"));
  process.env.PASEO_HOME = home;
  clearJevDebug();
});

afterEach(async () => {
  setLocale("en");
  vi.restoreAllMocks();
  clearJevDebug();
  globalThis.fetch = originalFetch;
  if (previousHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previousHome;
  await rm(home, { recursive: true, force: true });
});

const thread = (id = "thread-1", title = "发布") => ({
  id, title, members: [
    { botId: "bot-1", agentId: `${id}-agent-1` },
    { botId: "bot-2", agentId: `${id}-agent-2` },
  ], createdAt: NOW, updatedAt: NOW,
});

function valuesFor(threads: ReturnType<typeof thread>[] = [thread()]): BotSettingsValues {
  const room: GroupChat = {
    id: "room-1",
    name: "Ops",
    groupId: null,
    members: [{ botId: "bot-1" }, { botId: "bot-2" }, { botId: "bot-3" }],
    threads,
    createdAt: NOW,
    updatedAt: NOW,
  };
  return {
    bots: [
      makeBot({ id: "bot-1", name: "Alice", title: "Reviewer", description: "Reviews code" }),
      makeBot({ id: "bot-2", name: "Bobby", title: "Tester", description: "Runs tests" }),
      makeBot({ id: "bot-3", name: "Helper_Bot", title: "", description: "" }),
    ],
    history: [],
    groupChats: [room],
  };
}

interface TestAgent {
  botId: string;
  threadId: string;
  archivedAt?: string | null;
}

const defaultAgents = (): Record<string, TestAgent> => ({
  "thread-1-agent-1": { botId: "bot-1", threadId: "thread-1" },
  "thread-1-agent-2": { botId: "bot-2", threadId: "thread-1" },
  "thread-2-agent-1": { botId: "bot-1", threadId: "thread-2" },
  "thread-2-agent-2": { botId: "bot-2", threadId: "thread-2" },
});

type Sent = { agentId: string; prompt: string; messageId: string };

function makeHost(values: BotSettingsValues, sends: Sent[], agents: Record<string, TestAgent> = defaultAgents()) {
  const host = new BotsHost({ read: async () => ({ status: "ready" as const, values, revision: "1" }) } as never);
  const messageIds = new Map<string, string>();
  host.attach({
    hosts: { list: async () => ({ self: { serverId: "local-host", label: "Local" }, hosts: [] }) },
    agents: {
      list: async () => ({ entries: [], pageInfo: { hasMore: false } }),
      ref: (agentId: string) => ({
        refresh: async () => {
          const state = agents[agentId];
          return {
            agent: {
              id: agentId,
              archivedAt: state?.archivedAt ?? null,
              labels: {
                [BOT_LABEL]: state?.botId,
                [GROUP_CHAT_LABEL]: "room-1",
                [GROUP_THREAD_LABEL]: state?.threadId,
              },
            },
          };
        },
        send: async (prompt: string, options: { messageId: string }) => {
          sends.push({ agentId, prompt, messageId: options.messageId });
          messageIds.set(agentId, options.messageId);
        },
        waitForFinish: async () => ({ status: "idle", final: null, error: null, lastMessage: "收到。" }),
        timeline: {
          refetch: async () => ({
            error: null,
            hasOlder: false,
            entries: [
              { turnId: "turn-1", item: { type: "user_message", clientMessageId: messageIds.get(agentId) ?? "" } },
              { turnId: "turn-1", item: { type: "assistant_message", text: "收到。" } },
            ],
          }),
        },
      }),
    },
  } as never);
  return host;
}

function inbound(id: string, text: string, replies: string[] = []) {
  return {
    id, conversationId: "external-group-1", text,
    ack: async () => {},
    reply: async (value: string) => { replies.push(value); },
  };
}

const bindingFor = () => ({ targetKind: "room" as const, targetId: "room-1", wecom: null, feishu: null });
const conversationKey = (platform: Platform) => `${platform}:${ACCOUNT[platform]}:room:room-1:external-group-1`;
const handleIn = (manager: ChannelManager, message: ReturnType<typeof inbound>, platform: Platform) =>
  (manager as unknown as { handle: (...args: unknown[]) => Promise<void> })
    .handle(platform, ACCOUNT[platform], bindingFor(), message, conversationKey(platform));

function jevResponse(choice: string, confidence: number): Response {
  return new Response(JSON.stringify({ answers: { route: { type: "choice", choice, confidence } } }), { status: 200 });
}

async function enableDebug() {
  await saveJevKey({ apiKey: KEY, baseUrl: LOCAL_URL, model: MODEL });
  await setJevMode("jev");
  await setJevDebug(true);
}

async function seedBinding(platform: Platform) {
  await saveChannelBinding({
    targetKind: "room",
    targetId: "room-1",
    ...(platform === "wecom"
      ? { wecom: { botId: ACCOUNT.wecom, secret: "secret" } }
      : { feishu: { appId: ACCOUNT.feishu, appSecret: "secret" } }),
  });
}

interface CardSent { chatId: string; card: Record<string, unknown> }

function installFakeChannel(manager: ChannelManager, platform: Platform, options: { failCard?: Error } = {}) {
  const cards: CardSent[] = [];
  const entry = {
    channel: {
      state: "connected",
      error: null,
      sendText: async () => {},
      sendCard: async (chatId: string, card: Record<string, unknown>) => {
        if (options.failCard) throw options.failCard;
        cards.push({ chatId, card });
      },
    },
    secret: "",
    targetKey: "room:room-1",
  };
  if (platform === "wecom") (manager as unknown as { wecom: Map<string, unknown> }).wecom.set(ACCOUNT.wecom, entry);
  else (manager as unknown as { feishu: Map<string, unknown> }).feishu.set(ACCOUNT.feishu, entry);
  return cards;
}

function cardSummary(platform: Platform, card: Record<string, unknown>): string {
  if (platform === "wecom") return String(card.sub_title_text ?? "");
  const elements = card.elements as { tag?: string; text?: { content?: string } }[];
  return String(elements?.find((element) => element.tag === "div")?.text?.content ?? "");
}

function cardButtonKey(platform: Platform, card: Record<string, unknown>): string {
  if (platform === "wecom") {
    const buttons = card.button_list as { key?: string }[];
    return String(buttons?.[0]?.key ?? "");
  }
  const elements = card.elements as { tag?: string; actions?: { value?: { key?: string; action?: string } }[] }[];
  const action = elements?.find((element) => element.tag === "action")?.actions?.[0];
  expect(action?.value?.action).toBe("bot");
  return String(action?.value?.key ?? "");
}

async function selectTopic(manager: ChannelManager, platform: Platform, index = 1) {
  await handleIn(manager, inbound(`menu-1-${platform}-${index}`, "/话题"), platform);
  await handleIn(manager, inbound(`menu-2-${platform}-${index}`, `/话题 ${index}`), platform);
}

describe.each(PLATFORMS)("Jev routing debug cards over %s", (platform) => {
  it.each(["en", "pt-BR"])("localizes the card and its authorized, failed and stale actions in %s", async (locale) => {
    await enableDebug();
    await seedBinding(platform);
    setLocale(locale);
    const portuguese = locale === "pt-BR";
    const sends: Sent[] = [];
    const fetchImpl = vi.fn(async () => jevResponse("option_2", 0.2));
    globalThis.fetch = fetchImpl;
    const manager = new ChannelManager(makeHost(valuesFor(), sends), {} as never);
    const cards = installFakeChannel(manager, platform);
    await selectTopic(manager, platform);
    await handleIn(manager, inbound("localized", "Check this release"), platform);
    await vi.waitFor(() => expect(cards).toHaveLength(1));
    const { card, chatId } = cards[0]!;
    expect(JSON.stringify(card)).toContain(portuguese ? "Depuração de rotas do Jev" : "Jev routing debug");
    expect(JSON.stringify(card)).toContain(portuguese ? "Detalhes" : "Details");
    expect(cardSummary(platform, card)).toBe(portuguese ? "Jev → Alice (alternativa: baixa confiança)" : "Jev → Alice (fallback: low confidence)");
    const router = manager as unknown as { routeCard: (...args: unknown[]) => Promise<void> };
    const acks: string[] = [];
    const action: ChannelCardAction = {
      id: "localized-card", conversationId: chatId, actionKey: cardButtonKey(platform, card),
      ack: async (text) => { acks.push(text); },
    };
    await router.routeCard(platform, ACCOUNT[platform], bindingFor(), action);
    expect(action).toMatchObject({ ok: true, toast: portuguese ? "Detalhes exibidos" : "Details shown" });
    expect(acks[0]).toContain(portuguese ? "Motivo: baixa confiança" : "Reason: low confidence");
    expect(acks[0]).toContain(portuguese ? "Confiança: 0.2" : "Confidence: 0.2");
    expect(acks[0]).toContain(platform === "wecom" ? "option\\_2" : "option_2");

    vi.spyOn(console, "warn").mockImplementation(() => {});
    const failed = { ...action, ack: async () => { throw new Error("mock"); } };
    await router.routeCard(platform, ACCOUNT[platform], bindingFor(), failed);
    expect(failed).toMatchObject({ ok: false, toast: portuguese ? "Falha ao enviar os detalhes" : "Failed to send details" });
    const stale = { ...action, conversationId: "another-chat" };
    await router.routeCard(platform, ACCOUNT[platform], bindingFor(), stale);
    expect(stale).toMatchObject({ ok: false, toast: portuguese ? "Detalhes expirados" : "Details expired" });
    expect(acks.at(-1)).toBe(portuguese ? "Estes detalhes de roteamento do Jev expiraram." : "These Jev routing details have expired.");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(sends).toHaveLength(1);
  });

  it("sends a summary card to the same account and chat, and shows details only from that card", async () => {
    await enableDebug();
    await seedBinding(platform);
    const sends: Sent[] = [];
    const fetchImpl = vi.fn(async () => jevResponse("option_2", 0.95));
    globalThis.fetch = fetchImpl as never;
    const replies: string[] = [];
    const manager = new ChannelManager(makeHost(valuesFor(), sends), {} as never);
    const cards = installFakeChannel(manager, platform);
    const notifySpy = vi.spyOn(manager, "notifyAgent");
    const controller = new AbortController();
    const watchEvents: { enabled: boolean; decisions: { clientMessageId: string; recipientName: string }[] }[] = [];
    watchJevDebug("room-1", "thread-1", controller.signal, async (event) => { watchEvents.push(event); });
    await selectTopic(manager, platform);
    await handleIn(manager, inbound("debug-1", "帮我看下发布", replies), platform);
    await vi.waitFor(() => expect(cards).toHaveLength(1));
    await vi.waitFor(() => expect(watchEvents.at(-1)?.decisions).toHaveLength(1));
    expect(watchEvents.at(-1)!.decisions[0]).toMatchObject({
      recipientName: "Bobby",
      clientMessageId: expect.stringMatching(new RegExp(`^channel-${platform}-`)),
    });
    controller.abort();
    const afterSend = await readChannelConversation(conversationKey(platform));
    expect(sends.map((entry) => entry.agentId)).toEqual(["thread-1-agent-2"]);
    expect(cards[0]!.chatId).toBe("external-group-1");
    expect(notifySpy).not.toHaveBeenCalled();
    expect(afterSend?.selected).toMatchObject({ botId: "bot-2", agentId: "thread-1-agent-2" });
    expect(replies.join("")).toContain("收到。");

    const summary = cardSummary(platform, cards[0]!.card);
    expect(JSON.stringify(cards[0]!.card)).toContain("Jev 路由调试");
    expect(JSON.stringify(cards[0]!.card)).toContain("查看详情");
    expect(summary).toContain("Jev → Bobby");
    expect(summary).not.toContain(KEY);
    expect(summary).not.toContain(LOCAL_URL);
    expect(summary).not.toContain("帮我看下发布");
    const key = cardButtonKey(platform, cards[0]!.card);
    expect(key).toMatch(new RegExp(`^${JEV_DEBUG_ACTION_PREFIX}[A-Za-z0-9_-]{8,64}$`));

    const acks: string[] = [];
    const action: ChannelCardAction = {
      id: "card-1", conversationId: "external-group-1", actionKey: key,
      ack: async (text: string) => { acks.push(text); },
    };
    await (manager as unknown as { routeCard: (...args: unknown[]) => Promise<void> })
      .routeCard(platform, ACCOUNT[platform], bindingFor(), action);
    expect(await readChannelConversation(conversationKey(platform))).toEqual(afterSend);
    expect(action.ok).toBe(true);
    expect(action.toast).toBe("已显示详情");
    expect(acks).toHaveLength(1);
    expect(acks[0]).toContain("Jev → Bobby");
    expect(acks[0]).toContain("置信度：0.95");
    expect(acks[0]).toContain("模型：");
    expect(acks[0]).not.toContain(KEY);
    if (platform === "feishu") {
      expect(acks[0]).toContain("选中：option_2");
      expect(acks[0]).toContain(`模型：${MODEL}`);
      expect(acks[0]).not.toContain("\\_");
    } else {
      expect(acks[0]).toContain("选中：option\\_2");
      expect(acks[0]).toContain("模型：typesafe/jev\\_custom-1");
    }
  });

  it("shows the real fallback recipient and safe reasons when the Jev pick is unavailable", async () => {
    await enableDebug();
    await seedBinding(platform);
    const agents = defaultAgents();
    agents["thread-1-agent-2"] = { ...agents["thread-1-agent-2"]!, archivedAt: NOW };
    const sends: Sent[] = [];
    globalThis.fetch = vi.fn(async () => jevResponse("option_2", 0.95)) as never;
    const manager = new ChannelManager(makeHost(valuesFor(), sends, agents), {} as never);
    const cards = installFakeChannel(manager, platform);
    await selectTopic(manager, platform);
    await handleIn(manager, inbound("debug-fallback-1", "帮我看下发布"), platform);
    await vi.waitFor(() => expect(cards).toHaveLength(1));
    expect(sends.map((entry) => entry.agentId)).toEqual(["thread-1-agent-1"]);
    expect(cardSummary(platform, cards[0]!.card)).toContain("Jev → Alice（回退：目标不可用）");

    const lowSends: Sent[] = [];
    globalThis.fetch = vi.fn(async () => jevResponse("option_2", 0.2)) as never;
    const lowManager = new ChannelManager(makeHost(valuesFor(), lowSends), {} as never);
    const lowCards = installFakeChannel(lowManager, platform);
    await selectTopic(lowManager, platform);
    await handleIn(lowManager, inbound("debug-fallback-2", "再帮我看下发布"), platform);
    await vi.waitFor(() => expect(lowCards).toHaveLength(1));
    expect(lowSends.map((entry) => entry.agentId)).toEqual(["thread-1-agent-1"]);
    expect(cardSummary(platform, lowCards[0]!.card)).toContain("Jev → Alice（回退：低置信度）");
    const key = cardButtonKey(platform, lowCards[0]!.card);
    const acks: string[] = [];
    const action: ChannelCardAction = { id: "card-low", conversationId: "external-group-1", actionKey: key, ack: async (text: string) => { acks.push(text); } };
    await (lowManager as unknown as { routeCard: (...args: unknown[]) => Promise<void> })
      .routeCard(platform, ACCOUNT[platform], bindingFor(), action);
    expect(acks[0]).toContain(platform === "wecom" ? "选中：option\\_2" : "选中：option_2");
    expect(acks[0]).toContain("置信度：0.2");
    expect(acks[0]).toContain("原因：低置信度");

    const noRouteSends: Sent[] = [];
    globalThis.fetch = vi.fn(async () => jevResponse("cannot_route", 0.9)) as never;
    const noRouteManager = new ChannelManager(makeHost(valuesFor(), noRouteSends), {} as never);
    const noRouteCards = installFakeChannel(noRouteManager, platform);
    await selectTopic(noRouteManager, platform);
    await handleIn(noRouteManager, inbound("debug-fallback-3", "看不懂"), platform);
    await vi.waitFor(() => expect(noRouteCards).toHaveLength(1));
    expect(noRouteSends.map((entry) => entry.agentId)).toEqual(["thread-1-agent-1"]);
    expect(cardSummary(platform, noRouteCards[0]!.card)).toContain("Jev → Alice（回退：无法判断）");
    expect(cardSummary(platform, noRouteCards[0]!.card)).not.toContain("cannot_route");
    const noRouteKey = cardButtonKey(platform, noRouteCards[0]!.card);
    const noRouteAction: ChannelCardAction = { id: "card-no-route", conversationId: "external-group-1", actionKey: noRouteKey, ack: async (text: string) => { acks.push(text); } };
    await (noRouteManager as unknown as { routeCard: (...args: unknown[]) => Promise<void> })
      .routeCard(platform, ACCOUNT[platform], bindingFor(), noRouteAction);
    expect(acks.at(-1)).toContain("原因：无法判断");
  });

  it("isolates debug card failures without changing delivery or logging raw SDK errors", async () => {
    await enableDebug();
    await seedBinding(platform);
    const sends: Sent[] = [];
    const replies: string[] = [];
    globalThis.fetch = vi.fn(async () => jevResponse("option_2", 0.95)) as never;
    const manager = new ChannelManager(makeHost(valuesFor(), sends), {} as never);
    const rawError = new Error("sdk failure with authorization header Bearer secret");
    installFakeChannel(manager, platform, { failCard: rawError });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await selectTopic(manager, platform);
    await handleIn(manager, inbound("debug-fail-card", "帮我看下发布", replies), platform);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sends.map((entry) => entry.agentId)).toEqual(["thread-1-agent-2"]);
    expect(replies.join("")).toContain("收到。");
    for (const spy of [warn, error, log]) {
      for (const call of spy.mock.calls) expect(JSON.stringify(call)).not.toContain("authorization header");
    }
  });

  it("rejects card details after switching topics, across accounts or bindings, after expiry, and after disabling", async () => {
    await enableDebug();
    await seedBinding(platform);
    const sends: Sent[] = [];
    globalThis.fetch = vi.fn(async () => jevResponse("option_2", 0.95)) as never;
    const manager = new ChannelManager(makeHost(valuesFor([thread("thread-1"), thread("thread-2")]), sends), {} as never);
    const cards = installFakeChannel(manager, platform);
    await selectTopic(manager, platform, 1);
    await handleIn(manager, inbound("debug-reject-1", "帮我看下发布"), platform);
    await vi.waitFor(() => expect(cards).toHaveLength(1));
    const key = cardButtonKey(platform, cards[0]!.card);
    const reject = async (actionKey: string, conversationId = "external-group-1", binding = bindingFor(), account = ACCOUNT[platform]) => {
      const acks: string[] = [];
      const action: ChannelCardAction = { id: "card", conversationId, actionKey, ack: async (text: string) => { acks.push(text); } };
      await (manager as unknown as { routeCard: (...args: unknown[]) => Promise<void> })
        .routeCard(platform, account, binding, action);
      expect(action.ok).toBe(false);
      expect(action.toast).toBe("详情已失效");
      expect(acks.join("")).not.toContain("Jev →");
      expect(acks.join("")).not.toContain("option_2");
    };
    await reject(key, "other-chat");
    await reject(key, "external-group-1", { ...bindingFor(), targetId: "room-other" });
    await reject(key, "external-group-1", bindingFor(), "other-account");
    await selectTopic(manager, platform, 2);
    await reject(key);

    await selectTopic(manager, platform, 1);
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31 * 60_000);
    await reject(key);
    nowSpy.mockRestore();

    const secondCards = cards.length;
    await setJevDebug(false);
    await reject(key);
    await handleIn(manager, inbound("debug-after-off", "帮我看下发布"), platform);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(cards).toHaveLength(secondCards);
    await setJevDebug(true);
    await reject(key);
    await handleIn(manager, inbound("debug-after-on", "再看下发布"), platform);
    await vi.waitFor(() => expect(cards).toHaveLength(secondCards + 1));
  });

  it("replays the same inbound message without sending a second card or calling Jev again", async () => {
    await enableDebug();
    await seedBinding(platform);
    const sends: Sent[] = [];
    const fetchImpl = vi.fn(async () => jevResponse("option_2", 0.95));
    globalThis.fetch = fetchImpl as never;
    const first = new ChannelManager(makeHost(valuesFor(), sends), {} as never);
    const firstCards = installFakeChannel(first, platform);
    await selectTopic(first, platform);
    await handleIn(first, inbound("debug-replay-1", "帮我看下发布"), platform);
    await vi.waitFor(() => expect(firstCards).toHaveLength(1));
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    const second = new ChannelManager(makeHost(valuesFor(), sends), {} as never);
    const secondCards = installFakeChannel(second, platform);
    await selectTopic(second, platform);
    await handleIn(second, inbound("debug-replay-1", "帮我看下发布"), platform);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(secondCards).toEqual([]);
    expect(sends).toHaveLength(1);
  });
});
