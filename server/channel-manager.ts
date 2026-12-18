import { foldText, lastExchange, lastTurn, redactSecrets } from "../shared/activity";
import { ASKED_BY_LABEL } from "../shared/handoff";
import {
  BOT_LABEL,
  FORMER_GROUP_LABEL,
  GROUP_CHAT_LABEL,
  GROUP_THREAD_LABEL,
  LEGACY_GROUP_LABEL,
  type Bot,
  type BotSettingsValues,
  type GroupChat,
} from "../shared/bot";
import {
  CHANNEL_CONVERSATION_LABEL,
  CHANNEL_LABEL,
  CHANNEL_TARGET_LABEL,
  parseChannelCommand,
  type ChannelBinding,
  type ChannelPlatform,
  type ChannelStatus,
  type ChannelTargetKind,
  type ChannelTopic,
  type ExternalButton,
} from "../shared/channels";
import { groupDisplayText, groupPrompt, groupSystemPrompt, mentionedBotIds, mentionsEveryone } from "../shared/group-chat";
import { startChat } from "./chats";
import type { ChannelCardAction, ChannelInbound, ChannelMenu } from "./channel-inbound";
import {
  channelSubscriptionsForAgent,
  listChannelBindings,
  listChannelConversations,
  migrateLegacyChannels,
  readChannelConversation,
  recordChannelSubscription,
  redactedChannelStatuses,
  removeChannelBinding,
  saveChannelBinding,
  writeChannelConversation,
  type ChannelConversation,
  type SaveChannelInput,
} from "./channel-store";
import { FeishuChannel, feishuButtonCard } from "./feishu-channel";
import type { BotsHost } from "./host";
import type { Relay } from "./relay";
import { fetchTelegramBotAccount, TelegramChannel } from "./telegram-channel";
import { WecomChannel, wecomButtonCard } from "./wecom-channel";
import { decodeBotCardAction, encodeBotCardAction, type BotCardAction } from "./bot-cards";

const WAIT_MS = 5 * 60 * 1000;
const CONNECT_SETTLE_MS = 900;
const MAX_TOPICS = 20;
const MENU_PAGE_SIZE = 4;

interface AccountEntry<T> {
  channel: T;
  secret: string;
  targetKey: string;
}

/** One external message routed into a room topic; members that reply get their own push. */
interface RoomDelivery {
  conversation: ChannelConversation;
  roomId: string;
  threadId: string;
  leadAgentId: string | null;
  waiting: boolean;
  members: Map<string, string>;
  started: Set<string>;
  delivered: Set<string>;
  send: (text: string) => Promise<void>;
}

function targetKey(kind: ChannelTargetKind, id: string): string {
  return `${kind}:${id}`;
}

/** A channel-created chat belongs only to the external conversation that started it. */
function ownedByConversation(labels: Record<string, string> | undefined, conversation: ChannelConversation): boolean {
  const channel = labels?.[CHANNEL_LABEL];
  if (!channel) return true;
  if (channel !== conversation.platform) return false;
  if (labels?.[CHANNEL_CONVERSATION_LABEL] !== conversation.externalChatId) return false;
  if (conversation.targetKind === "global") return true;
  if (conversation.targetId && labels?.[CHANNEL_TARGET_LABEL] !== targetKey(conversation.targetKind, conversation.targetId)) return false;
  return true;
}

function platformLabel(platform: ChannelPlatform): string {
  if (platform === "wecom") return "WeCom";
  if (platform === "feishu") return "Feishu";
  return "Telegram";
}

function resolveTarget(values: BotSettingsValues, binding: ChannelBinding): { bot: Bot | null; room: GroupChat | null } {
  if (binding.targetKind === "global") return { bot: null, room: null };
  if (binding.targetKind === "room") {
    const room = (values.groupChats ?? []).find((entry) => entry.id === binding.targetId) ?? null;
    if (!room) throw new Error("这个外部机器人绑定的群聊已不存在。");
    const bot = pickRoomBot(values, room);
    if (!bot) throw new Error("这个群聊没有可回复的 bot。");
    return { bot, room };
  }
  const bot = values.bots.find((entry) => entry.id === binding.targetId && !entry.archived);
  if (!bot) throw new Error("这个外部机器人绑定的 bot 已不存在或已归档。");
  return { bot, room: null };
}

/** The room's lead among its active members, used to decide who routes a room message. */
export function pickRoomBot(values: BotSettingsValues, room: GroupChat): Bot | null {
  const members = room.members
    .map((member) => values.bots.find((bot) => bot.id === member.botId && !bot.archived))
    .filter((bot): bot is Bot => !!bot);
  if (!members.length) return null;
  const team = room.groupId ? (values.groups ?? []).find((group) => group.id === room.groupId) : null;
  return members.find((bot) => bot.id === team?.leadId) ?? members[0] ?? null;
}

function channelSystemSuffix(platform: ChannelPlatform): string {
  return `You are replying through ${platformLabel(platform)}. Your answer is sent back to the user there, so keep it concise and self-contained. Use plain Markdown only. Do not output \`\`\`ui or \`\`\`app blocks and do not call render_ui.`;
}

function outgoingText(message: Pick<ChannelInbound, "text" | "quote">): string {
  const quote = message.quote ? `> 引用消息：\n> ${message.quote.trim().replace(/\n/g, "\n> ")}\n\n` : "";
  return `${quote}${message.text}`.trim() || "（无文字内容）";
}

function topicsHelp(): string {
  return [
    "可用命令：",
    "/chats — 列出群聊",
    "/bots — 列出 bot",
    "/chats 2 或 /bots 2 — 选择范围",
    "/topics — 列出所选范围内的全部话题",
    "/topic 2 — 选择第 2 个话题",
    "/current — 查看当前范围和话题",
    "/new — 在选中的 bot 下开新私聊",
    "",
    "选好话题后直接发消息；换范围重新 /chats 或 /bots，再 /topic。",
  ].join("\n");
}

function topicMenu(topics: readonly ChannelTopic[], current: ChannelTopic | null, intro?: string): string {
  const lines = topics.map((topic, index) => `${index + 1}. ${topic.kind === "room" ? "群聊" : "私聊"} · ${topic.label}`);
  return [
    intro,
    lines.length ? "可选话题：" : undefined,
    ...lines,
    current ? `当前话题：${current.kind === "room" ? "群聊" : "私聊"} · ${current.label}` : "当前：还没有选择话题",
    lines.length ? "直接回复数字 1、2、3 选择；也可以发 /topic 1。" : "这个范围还没有话题；先在 Paseo 里创建聊天或群聊话题。",
  ]
    .filter((line): line is string => !!line)
    .join("\n");
}

function scopeMenu(kind: "chat" | "bot", options: readonly { label: string }[], intro?: string): string {
  return [
    intro,
    kind === "chat" ? "群聊：" : "Bots：",
    ...options.map((option, index) => `${index + 1}. ${option.label}`),
    options.length ? `回复数字或 /${kind === "chat" ? "chats" : "bots"} 数字 选择。` : "没有可选项。",
  ].filter((line): line is string => !!line).join("\n");
}

function buildMenu(kind: ChannelMenu["kind"], title: string, items: readonly string[], page: number): ChannelMenu {
  const totalPages = Math.max(1, Math.ceil(items.length / MENU_PAGE_SIZE));
  return { kind, title, items, page: Math.min(Math.max(0, page), totalPages - 1), pageSize: MENU_PAGE_SIZE };
}

/** Chats and room topics this bot can be reached in, newest first. With roomId, only that room's topics. */
export async function listBotTopics(host: BotsHost, values: BotSettingsValues, botId: string, roomId?: string, conversation?: ChannelConversation): Promise<ChannelTopic[]> {
  const paseo = host.requirePaseo();
  const topics: { topic: ChannelTopic; at: number }[] = [];
  if (!roomId) {
    try {
      const privateChats = await paseo.agents.list({
        filter: { labels: { [BOT_LABEL]: botId }, includeBackground: true },
        sort: [{ key: "updated_at", direction: "desc" }],
        page: { limit: 100 },
      });
      for (const { agent } of privateChats.entries) {
        const labels = agent.labels ?? {};
        if (agent.archivedAt || labels[GROUP_CHAT_LABEL] || labels[LEGACY_GROUP_LABEL] || labels[FORMER_GROUP_LABEL] || labels[ASKED_BY_LABEL]) continue;
        if (conversation && !ownedByConversation(labels, conversation)) continue;
        topics.push({
          topic: {
            id: `chat:${agent.id}`,
            label: agent.title?.trim() || "未命名聊天",
            kind: "chat",
          botId,
            agentId: agent.id,
            roomId: null,
            threadId: null,
          },
          at: Date.parse(agent.updatedAt) || 0,
        });
      }
    } catch (error) {
      console.warn("[paseo-bot-chat] couldn't list a bot's chats for an external channel", error);
    }
  }

  for (const room of values.groupChats ?? []) {
    if (roomId && room.id !== roomId) continue;
    if (!room.members.some((member) => member.botId === botId)) continue;
    const discovered = await listRoomThreadAgents(host, room.id, botId, room.threads.map((thread) => thread.id));
    for (const thread of room.threads) {
      const member = thread.members.find((entry) => entry.botId === botId);
      if (!member) continue;
      topics.push({
        topic: {
          id: `room:${room.id}:${thread.id}`,
          label: `${room.name || "未命名群聊"} · ${thread.title || "未命名话题"}`,
          kind: "room",
          botId: pickRoomBot(values, room)?.id ?? null,
          agentId: member.agentId ?? discovered.get(thread.id) ?? null,
          roomId: room.id,
          threadId: thread.id,
        },
        at: Date.parse(thread.updatedAt) || Date.parse(room.updatedAt) || 0,
      });
    }
  }

  return topics
    .sort((left, right) => right.at - left.at)
    .slice(0, MAX_TOPICS)
    .map((entry) => entry.topic);
}

/** One bot's private chats only. */
export async function listPrivateTopics(host: BotsHost, values: BotSettingsValues, botId: string, conversation?: ChannelConversation): Promise<ChannelTopic[]> {
  const paseo = host.paseo;
  if (!paseo) return [];
  try {
    const result = await paseo.agents.list({
      filter: { labels: { [BOT_LABEL]: botId }, includeBackground: true },
      sort: [{ key: "updated_at", direction: "desc" }],
      page: { limit: 100 },
    });
    return result.entries.flatMap(({ agent }) => {
      const labels = agent.labels ?? {};
      if (agent.archivedAt || labels[GROUP_CHAT_LABEL] || labels[LEGACY_GROUP_LABEL] || labels[FORMER_GROUP_LABEL] || labels[ASKED_BY_LABEL]) return [];
      if (conversation && !ownedByConversation(labels, conversation)) return [];
      return [{
        id: `chat:${agent.id}`,
        label: agent.title?.trim() || "未命名聊天",
        kind: "chat" as const,
        botId,
        agentId: agent.id,
        roomId: null,
        threadId: null,
      }];
    }).slice(0, MAX_TOPICS);
  } catch (error) {
    console.warn("[paseo-bot-chat] couldn't list a bot's private chats", error);
    return [];
  }
}

/** One room's topics, answered by its lead. */
export async function listRoomTopics(host: BotsHost, values: BotSettingsValues, roomId: string, conversation?: ChannelConversation): Promise<ChannelTopic[]> {
  const room = (values.groupChats ?? []).find((entry) => entry.id === roomId);
  if (!room) return [];
  const lead = pickRoomBot(values, room);
  if (!lead) return [];
  const discovered = await listRoomThreadAgents(host, room.id, lead.id, room.threads.map((thread) => thread.id));
  return room.threads.flatMap((thread) => {
    const member = thread.members.find((entry) => entry.botId === lead.id);
    if (!member) return [];
    return [{
      id: `room:${room.id}:${thread.id}`,
      label: `${room.name || "未命名群聊"} · ${thread.title || "未命名话题"}`,
      kind: "room" as const,
      botId: lead.id,
      agentId: member.agentId ?? discovered.get(thread.id) ?? null,
      roomId: room.id,
      threadId: thread.id,
    }];
  });
}

/** Agents a room topic already started, keyed by thread id; the settings id can lag behind. */
async function listRoomThreadAgents(host: BotsHost, roomId: string, botId: string, threadIds: readonly string[] = []): Promise<Map<string, string>> {
  const paseo = host.paseo;
  const found = new Map<string, string>();
  if (!paseo) return found;
  const loose: string[] = [];
  try {
    const result = await paseo.agents.list({
      filter: { labels: { [GROUP_CHAT_LABEL]: roomId }, includeBackground: true },
      page: { limit: 200 },
    });
    for (const { agent } of result.entries) {
      if (agent.archivedAt || agent.labels?.[BOT_LABEL] !== botId) continue;
      const threadId = agent.labels?.[GROUP_THREAD_LABEL];
      if (threadId && !found.has(threadId)) found.set(threadId, agent.id);
      else if (!threadId) loose.push(agent.id);
    }
    if (threadIds.length === 1 && loose.length === 1 && !found.has(threadIds[0]!)) found.set(threadIds[0]!, loose[0]!);
  } catch (error) {
    console.warn("[paseo-bot-chat] couldn't discover a room topic's started agent", error);
  }
  return found;
}

/** Runs every configured WeCom, Feishu, and Telegram account, and routes each conversation to its selected topic. */
export class ChannelManager {
  private readonly wecom = new Map<string, AccountEntry<WecomChannel>>();
  private readonly feishu = new Map<string, AccountEntry<FeishuChannel>>();
  private readonly telegram = new Map<string, AccountEntry<TelegramChannel>>();
  private readonly chains = new Map<string, Promise<void>>();
  private readonly cardNotified = new Map<string, { text: string; at: number }>();
  private readonly botActionRuns = new Map<string, number>();
  private readonly pendingDeliveries = new Map<string, { agentId: string; conversation: ChannelConversation }>();
  private readonly roomDeliveries = new Map<string, RoomDelivery>();
  private syncQueue: Promise<void> = Promise.resolve();
  private started = false;

  constructor(
    private readonly host: BotsHost,
    private readonly relay: Relay,
  ) {}

  async start(): Promise<void> {
    this.started = true;
    await migrateLegacyChannels();
    await this.sync();
    await this.migrateSubscriptions();
  }

  async stop(): Promise<void> {
    this.started = false;
    for (const entry of this.wecom.values()) await entry.channel.shutdown();
    for (const entry of this.feishu.values()) entry.channel.stop();
    for (const entry of this.telegram.values()) await entry.channel.shutdown();
    this.wecom.clear();
    this.feishu.clear();
    this.telegram.clear();
  }

  private channelEntry(platform: ChannelPlatform, account: string): AccountEntry<WecomChannel | FeishuChannel | TelegramChannel> | undefined {
    if (platform === "wecom") return this.wecom.get(account);
    if (platform === "feishu") return this.feishu.get(account);
    const direct = this.telegram.get(account);
    if (direct) return direct;
    for (const entry of this.telegram.values()) {
      if (entry.channel.account === account) return entry;
    }
    return undefined;
  }

  async statuses(): Promise<ChannelStatus[]> {
    return redactedChannelStatuses((platform, account, key) => {
      if (platform === "telegram") {
        const entry = this.telegram.get(key) ?? this.channelEntry("telegram", account);
        const error = entry?.channel.error;
        const resolvedAccount = (entry?.channel as TelegramChannel | undefined)?.account ?? undefined;
        return {
          state: entry?.channel.state ?? "connecting",
          error: error ? redactSecrets(error) : null,
          ...(resolvedAccount ? { account: resolvedAccount } : {}),
        };
      }
      const entry = platform === "wecom" ? this.wecom.get(account) : this.feishu.get(account);
      const error = entry?.channel.error;
      return { state: entry?.channel.state ?? "connecting", error: error ? redactSecrets(error) : null };
    });
  }

  async status(kind: ChannelTargetKind, id: string): Promise<ChannelStatus> {
    const found = (await this.statuses()).find((entry) => entry.targetKind === kind && entry.targetId === id);
    return found ?? emptyStatus(kind, id);
  }

  async save(input: SaveChannelInput): Promise<ChannelStatus> {
    let resolvedInput = input;
    if (input.telegram && input.telegram !== null && input.telegram.token !== undefined) {
      const trimmed = input.telegram.token.trim();
      if (!trimmed) throw new Error("Enter the Telegram bot token.");
      const account = input.telegram.account ?? (await fetchTelegramBotAccount(trimmed)) ?? undefined;
      if (account) {
        const selfKey = targetKey(input.targetKind, input.targetId);
        for (const [entryKey, entry] of this.telegram) {
          if (entryKey === selfKey) continue;
          if (input.targetKind === "global" && !entryKey.startsWith("global:")) continue;
          if (entry.channel.account?.toLocaleLowerCase() === account.toLocaleLowerCase()) {
            const [otherKind, ...rest] = entryKey.split(":");
            throw new Error(`This Telegram bot is already bound to ${otherKind} ${rest.join(":")}. One Telegram bot can only run one connection.`);
          }
        }
      }
      resolvedInput = {
        ...input,
        telegram: { token: trimmed, ...(account ? { account } : {}) },
      };
    }
    await saveChannelBinding(resolvedInput);
    await this.sync();
    await settle();
    return this.status(input.targetKind, input.targetId);
  }

  async remove(kind: ChannelTargetKind, id: string, platform: ChannelPlatform): Promise<ChannelStatus> {
    await removeChannelBinding(kind, id, platform);
    await this.sync();
    await settle();
    return this.status(kind, id);
  }

  async test(kind: ChannelTargetKind, id: string): Promise<ChannelStatus> {
    await this.restartTarget(kind, id);
    await settle();
    return this.status(kind, id);
  }

  /** Sends a proactive message to every external chat that has used this agent. */
  async notifyAgent(agentId: string, text: string, buttons: readonly ExternalButton[] = []): Promise<{ sent: number; skipped: number; errors: string[] }> {
    const targets = await channelSubscriptionsForAgent(agentId);
    let sent = 0;
    let skipped = 0;
    const errors: string[] = [];
    const seen = new Set<string>();
    const keys = buttons.slice(0, 6).map((button) => ({ text: button.text, key: encodeBotCardAction(agentId, button) }));
    for (const target of targets) {
      if (seen.has(target.key)) continue;
      seen.add(target.key);
      const entry = this.channelEntry(target.platform, target.account);
      if (!entry) {
        skipped += 1;
        errors.push(redactSecrets(`${platformLabel(target.platform)} connection "${target.account}" is not connected.`));
        continue;
      }
      try {
        if (target.platform === "telegram") {
          const telegram = entry.channel as TelegramChannel;
          if (keys.length) await telegram.sendButtonCard(target.externalChatId, text, keys);
          else await telegram.sendText(target.externalChatId, text);
        } else {
          await entry.channel.sendText(target.externalChatId, text);
          if (keys.length) {
            if (target.platform === "wecom") await (entry.channel as WecomChannel).sendCard(target.externalChatId, wecomButtonCard("需要你处理", text, keys));
            else await (entry.channel as FeishuChannel).sendCard(target.externalChatId, feishuButtonCard("需要你处理", text, keys));
          }
        }
        sent += 1;
      } catch (error) {
        skipped += 1;
        errors.push(redactSecrets(error instanceof Error ? error.message : String(error)));
      }
    }
    return { sent, skipped, errors };
  }

  async notifyCardResult(agentId: string): Promise<void> {
    if (!(await channelSubscriptionsForAgent(agentId)).length) return;
    const paseo = this.host.requirePaseo();
    const result = await paseo.agents.ref(agentId).waitForFinish(WAIT_MS).catch(() => null);
    if (!result || result.status === "timeout" || result.status === "permission" || result.status === "error") return;
    const text = result.lastMessage?.trim();
    if (!text) return;
    const page = await paseo.agents.ref(agentId).timeline.refetch({ direction: "tail", projection: "projected", limit: 80 }).catch(() => null);
    const usedTool = page ? lastTurn(page.entries.map((entry) => entry.item as { type: string; name?: unknown })).tools.includes("bots/send_external_message") : false;
    if (usedTool) return;
    const previous = this.cardNotified.get(agentId);
    if (previous?.text === text && Date.now() - previous.at < 60_000) return;
    this.cardNotified.set(agentId, { text, at: Date.now() });
    if (this.cardNotified.size > 200) {
      const oldest = this.cardNotified.keys().next().value;
      if (oldest) this.cardNotified.delete(oldest);
    }
    await this.notifyAgent(agentId, text);
  }

  /** Marks room members that started a turn while an external delivery is active. */
  turnStarted(agentId: string): void {
    for (const delivery of this.roomDeliveries.values()) {
      if (delivery.members.has(agentId)) delivery.started.add(agentId);
    }
  }

  /** A turn that timed out or waited for permission still needs its final reply delivered. */
  async turnEnded(agentId: string): Promise<void> {
    await this.deliverRoomReply(agentId);
    const pending = [...this.pendingDeliveries.values()].filter((entry) => entry.agentId === agentId);
    if (!pending.length) return;
    const paseo = this.host.paseo;
    if (!paseo) return;
    const page = await paseo.agents.ref(agentId).timeline.refetch({ direction: "tail", projection: "projected", limit: 80 }).catch(() => null);
    const reply = page ? lastTurn(page.entries.map((entry) => entry.item as { type: string; name?: unknown; text?: unknown })).reply.trim() : "";
    if (!reply) return;
    for (const entry of pending) {
      this.pendingDeliveries.delete(this.pendingKey(entry.agentId, entry.conversation.key));
      await this.sendToConversation(entry.conversation, reply).catch((error: unknown) => console.warn("[paseo-bot-chat] couldn't deliver a finished turn", error));
    }
  }

  /** A non-lead room member that answered this external message gets its own named push. */
  private async deliverRoomReply(agentId: string): Promise<void> {
    const deliveries = [...this.roomDeliveries.values()].filter((delivery) =>
      delivery.members.has(agentId)
      && delivery.started.has(agentId)
      && !delivery.delivered.has(agentId)
      && !(delivery.leadAgentId === agentId && delivery.waiting));
    if (!deliveries.length) return;
    const paseo = this.host.paseo;
    if (!paseo) return;
    const page = await paseo.agents.ref(agentId).timeline.refetch({ direction: "tail", projection: "projected", limit: 80 }).catch(() => null);
    const last = page ? lastTurn(page.entries.map((entry) => entry.item as { type: string; name?: unknown; text?: unknown })) : { reply: "", tools: [] };
    const fallback = last.reply.trim();
    const usedTool = last.tools.includes("bots/send_external_message");
    for (const delivery of deliveries) {
      delivery.delivered.add(agentId);
      if (usedTool || !fallback) continue;
      const name = delivery.members.get(agentId) ?? "Bot";
      await delivery.send(`🤖 ${name}\n${fallback}`).catch((error: unknown) => console.warn("[paseo-bot-chat] couldn't push a room member's reply", error));
    }
  }

  private trackRoomDelivery(conversation: ChannelConversation, room: GroupChat, thread: GroupChat["threads"][number], values: BotSettingsValues, message: ChannelInbound): RoomDelivery {
    const members = new Map<string, string>();
    for (const member of thread.members) {
      const bot = values.bots.find((entry) => entry.id === member.botId);
      if (member.agentId && bot) members.set(member.agentId, bot.name);
    }
    const delivery: RoomDelivery = {
      conversation,
      roomId: room.id,
      threadId: thread.id,
      leadAgentId: null,
      waiting: true,
      members,
      started: new Set(),
      delivered: new Set(),
      send: async (text) => {
        try {
          await this.sendToConversation(conversation, text);
        } catch (error: unknown) {
          console.warn("[paseo-bot-chat] external chat is unavailable; replying on the inbound message", error);
          await message.reply(text);
        }
      },
    };
    const key = `${conversation.key}:${room.id}:${thread.id}`;
    this.roomDeliveries.set(key, delivery);
    const timer = setTimeout(() => {
      if (this.roomDeliveries.get(key) === delivery) this.roomDeliveries.delete(key);
    }, 10 * 60 * 1000);
    timer.unref?.();
    return delivery;
  }

  private async restartTarget(kind: ChannelTargetKind, id: string): Promise<void> {
    const key = targetKey(kind, id);
    for (const [botId, entry] of this.wecom) {
      if (entry.targetKey !== key) continue;
      await entry.channel.shutdown();
      this.wecom.delete(botId);
    }
    for (const [appId, entry] of this.feishu) {
      if (entry.targetKey !== key) continue;
      entry.channel.stop();
      this.feishu.delete(appId);
    }
    for (const [entryKey, entry] of this.telegram) {
      if (entry.targetKey !== key) continue;
      await entry.channel.shutdown();
      this.telegram.delete(entryKey);
    }
    await this.sync();
  }

  private sync(): Promise<void> {
    const next = this.syncQueue.then(() => this.syncOnce());
    this.syncQueue = next.catch(() => {});
    return next;
  }

  private async syncOnce(): Promise<void> {
    if (!this.started) return;
    const bindings = await listChannelBindings();
    if (!this.started) return;
    const wantedWecom = new Map<string, AccountEntry<WecomChannel>>();
    const wantedFeishu = new Map<string, AccountEntry<FeishuChannel>>();
    const wantedTelegram = new Map<string, AccountEntry<TelegramChannel>>();
    for (const binding of bindings) {
      const key = targetKey(binding.targetKind, binding.targetId);
      if (binding.wecom) {
        const existing = this.wecom.get(binding.wecom.botId);
        if (existing && existing.secret === binding.wecom.secret && existing.targetKey === key) {
          wantedWecom.set(binding.wecom.botId, existing);
        } else {
          await existing?.channel.shutdown();
          const channel = new WecomChannel(
            binding.wecom.botId,
            binding.wecom.secret,
            (message) => { this.route("wecom", binding.wecom!.botId, binding, message); },
            (action) => { void this.routeCard("wecom", binding.wecom!.botId, binding, action); },
          );
          channel.start();
          wantedWecom.set(binding.wecom.botId, { channel, secret: binding.wecom.secret, targetKey: key });
        }
      }
      if (binding.feishu) {
        const existing = this.feishu.get(binding.feishu.appId);
        if (existing && existing.secret === binding.feishu.appSecret && existing.targetKey === key) {
          wantedFeishu.set(binding.feishu.appId, existing);
        } else {
          existing?.channel.stop();
          const channel = new FeishuChannel(
            binding.feishu.appId,
            binding.feishu.appSecret,
            (message) => { this.route("feishu", binding.feishu!.appId, binding, message); },
            (action) => this.routeCard("feishu", binding.feishu!.appId, binding, action),
          );
          channel.start();
          wantedFeishu.set(binding.feishu.appId, { channel, secret: binding.feishu.appSecret, targetKey: key });
        }
      }
      if (binding.telegram) {
        const existing = this.telegram.get(key);
        if (existing && existing.secret === binding.telegram.token && existing.targetKey === key) {
          wantedTelegram.set(key, existing);
        } else {
          await existing?.channel.shutdown();
          const channel: TelegramChannel = new TelegramChannel(
            binding.telegram.token,
            (message) => { this.route("telegram", channel.account ?? binding.telegram!.account ?? key, binding, message); },
            (action) => this.routeCard("telegram", channel.account ?? binding.telegram!.account ?? key, binding, action),
          );
          channel.start();
          wantedTelegram.set(key, { channel, secret: binding.telegram.token, targetKey: key });
        }
      }
    }
    for (const [botId, entry] of this.wecom) {
      if (wantedWecom.get(botId) === entry) continue;
      await entry.channel.shutdown();
    }
    for (const [appId, entry] of this.feishu) {
      if (wantedFeishu.get(appId) === entry) continue;
      entry.channel.stop();
    }
    for (const [entryKey, entry] of this.telegram) {
      if (wantedTelegram.get(entryKey) === entry) continue;
      await entry.channel.shutdown();
    }
    this.wecom.clear();
    for (const [id, entry] of wantedWecom) this.wecom.set(id, entry);
    this.feishu.clear();
    for (const [id, entry] of wantedFeishu) this.feishu.set(id, entry);
    this.telegram.clear();
    for (const [id, entry] of wantedTelegram) this.telegram.set(id, entry);
  }

  private route(platform: ChannelPlatform, account: string, binding: ChannelBinding, message: ChannelInbound): void {
    const key = `${platform}:${account}:${targetKey(binding.targetKind, binding.targetId)}:${message.conversationId}`;
    void this.enqueue(key, async () => {
      await message.ack().catch((error: unknown) => console.warn("[paseo-bot-chat] channel ack failed", error));
      try {
        await this.handle(platform, account, binding, message, key);
      } catch (error) {
        const reason = redactSecrets(error instanceof Error ? error.message : String(error));
        console.error("[paseo-bot-chat] external message failed", reason);
        await message.reply(`发送失败 — ${reason}`).catch((replyError: unknown) => console.error("[paseo-bot-chat] couldn't report a channel error", replyError));
      }
    });
  }

  private routeCard(platform: ChannelPlatform, account: string, binding: ChannelBinding, action: ChannelCardAction): Promise<void> {
    const botAction = decodeBotCardAction(action.actionKey);
    if (botAction) {
      const dedupKey = `${platform}\0${account}\0${botAction.agentId}\0${botAction.action}\0${action.conversationId}`;
      const last = this.botActionRuns.get(dedupKey);
      if (last && Date.now() - last < 30_000) {
        return action.ack("这个操作已经收到，无需重复点击。").catch((error: unknown) => console.warn("[paseo-bot-chat] couldn't acknowledge a duplicate card action", error));
      }
      this.botActionRuns.set(dedupKey, Date.now());
      if (this.botActionRuns.size > 500) {
        const cutoff = Date.now() - 10 * 60_000;
        for (const [key, at] of this.botActionRuns) if (at < cutoff) this.botActionRuns.delete(key);
      }
      return (async () => {
        action.ok = true;
        await action.ack("已收到，正在处理…").catch((error: unknown) => console.warn("[paseo-bot-chat] couldn't acknowledge a card action", error));
        void this.handleBotCardAction(platform, account, action, botAction).catch(async (error: unknown) => {
          action.ok = false;
          const reason = redactSecrets(error instanceof Error ? error.message : String(error));
          await action.ack(`处理失败 — ${reason}`).catch((ackError: unknown) => console.error("[paseo-bot-chat] couldn't report a card action error", ackError));
        });
      })();
    }
    const key = `${platform}:${account}:${targetKey(binding.targetKind, binding.targetId)}:${action.conversationId}`;
    return (async () => {
      try {
        action.ok = true;
        const text = await this.handleCardAction(platform, account, binding, action, key);
        if (text) {
          await action.updateCard?.(text).catch((error: unknown) => console.warn("[paseo-bot-chat] couldn't update the topic card", error));
          await action.ack(text);
        }
      } catch (error) {
        action.ok = false;
        const reason = error instanceof Error ? error.message : String(error);
        await action.ack(`切换失败 — ${reason}`).catch((ackError: unknown) => console.error("[paseo-bot-chat] couldn't report a card error", ackError));
      }
    })();
  }

  /** Sends a clicked card button back to the bot that created it, then returns its reply. */
  private async handleBotCardAction(platform: ChannelPlatform, account: string, action: ChannelCardAction, botAction: BotCardAction): Promise<void> {
    const paseo = this.host.requirePaseo();
    const snapshot = await paseo.agents.ref(botAction.agentId).refresh().catch(() => null);
    const agent = snapshot?.agent;
    if (!agent || agent.archivedAt) throw new Error("这个按钮来自的 chat 已不存在。");
    const prompt = [
      "【外部卡片操作】",
      `用户在 ${platformLabel(platform)} 点击了按钮「${botAction.text}」。`,
      `action: ${botAction.action}`,
      "请处理这个操作，并把结果作为回复发回原外部会话。",
    ].join("\n");
    await paseo.agents.ref(botAction.agentId).send(prompt);
    const result = await paseo.agents.ref(botAction.agentId).waitForFinish(2 * 60 * 1000).catch(() => null);
    if (!result || result.status === "timeout" || result.status === "permission") {
      await this.sendTextToChat(platform, account, action.conversationId, "已收到操作，但处理时间较长；完成后可在 Paseo 查看。");
      return;
    }
    if (result.status === "error") throw new Error(result.error || "The bot stopped with an error.");
    await this.sendTextToChat(platform, account, action.conversationId, result.lastMessage?.trim() || "已处理。");
  }

  private async sendTextToChat(platform: ChannelPlatform, account: string, chatId: string, text: string): Promise<void> {
    const entry = this.channelEntry(platform, account);
    if (!entry) throw new Error("External chat is not connected.");
    await entry.channel.sendText(chatId, text);
  }

  private enqueue(key: string, run: () => Promise<void>): Promise<void> {
    const previous = this.chains.get(key) ?? Promise.resolve();
    const next = previous.then(run, run).finally(() => {
      if (this.chains.get(key) === next) this.chains.delete(key);
    });
    this.chains.set(key, next);
    return next;
  }

  private async handle(platform: ChannelPlatform, account: string, binding: ChannelBinding, message: ChannelInbound, key: string): Promise<void> {
    const values = await this.host.values();
    if (!values) throw new Error("Bot Chat settings are not ready.");
    const { bot, room } = resolveTarget(values, binding);

    let conversation: ChannelConversation = (await readChannelConversation(key)) ?? {
      key,
      botId: bot?.id ?? "global",
      platform,
      account,
      targetKind: binding.targetKind,
      targetId: binding.targetId,
      externalChatId: message.conversationId,
      scope: null,
      scopeOptions: [],
      menuKind: null,
      menuPage: 0,
      selected: null,
      topics: [],
      menuAt: null,
      updatedAt: new Date().toISOString(),
    };
    const sameTarget = conversation.targetKind === binding.targetKind && (!conversation.targetId || conversation.targetId === binding.targetId);
    if (conversation.botId !== (bot?.id ?? "global") || !sameTarget) {
      conversation = { ...conversation, botId: bot?.id ?? "global", targetKind: binding.targetKind, targetId: binding.targetId, scope: null, scopeOptions: [], menuKind: null, menuPage: 0, selected: null, topics: [], menuAt: null };
    } else if (!conversation.targetId) {
      conversation = { ...conversation, targetId: binding.targetId };
    }

    const command = parseChannelCommand(message.text);
    const bareIndex = /^\s*(\d{1,2})\s*$/.exec(message.text)?.[1];
    if (command.kind === "none" && bareIndex && conversation.menuAt && Date.now() - Date.parse(conversation.menuAt) < 15 * 60 * 1000) {
      const pageOffset = (conversation.menuPage ?? 0) * MENU_PAGE_SIZE;
      if (conversation.menuKind === "chats" || conversation.menuKind === "bots") {
        await this.selectScope(bot, values, message, conversation, conversation.menuKind === "chats" ? "chat" : "bot", pageOffset + Number(bareIndex));
        return;
      }
      const topic = conversation.topics[pageOffset + Number(bareIndex) - 1];
      if (topic) {
        await writeChannelConversation({ ...conversation, selected: topic, menuAt: null });
        if (topic.agentId) await this.subscribe(conversation, topic, topic.agentId);
        await message.reply(await this.selectionMessage(topic, conversation));
        return;
      }
    }
    if (command.kind === "help") {
      await message.reply(topicsHelp());
      return;
    }
    if (command.kind === "chats") {
      if (command.index) await this.selectScope(bot, values, message, conversation, "chat", command.index);
      else await this.showScopes(values, message, conversation, "chat");
      return;
    }
    if (command.kind === "bots") {
      if (command.index) await this.selectScope(bot, values, message, conversation, "bot", command.index);
      else await this.showScopes(values, message, conversation, "bot");
      return;
    }
    if (command.kind === "list") {
      await this.showCurrentTopics(bot, values, message, conversation, undefined, room?.id);
      return;
    }
    if (command.kind === "current") {
      const scope = conversation.scope ? `${conversation.scope.kind === "chat" ? "群聊" : "bot"} · ${conversation.scope.label}` : "未选择范围";
      await message.reply(conversation.selected ? `当前范围：${scope}\n当前话题：${conversation.selected.kind === "room" ? "群聊" : "私聊"} · ${conversation.selected.label}` : `当前范围：${scope}\n还没有选择话题。发送 /topic 查看列表。`);
      return;
    }
    if (command.kind === "select") {
      const topics = conversation.topics;
      const topic = topics[command.index - 1];
      if (!topic) {
        await this.showCurrentTopics(bot, values, message, conversation, `没有第 ${command.index} 个话题。`, room?.id);
        return;
      }
      await writeChannelConversation({ ...conversation, topics, selected: topic, menuAt: null });
      if (topic.agentId) await this.subscribe(conversation, topic, topic.agentId);
      await message.reply(await this.selectionMessage(topic, conversation));
      return;
    }
    if (command.kind === "new") {
      if (conversation.scope?.kind !== "bot") {
        await message.reply("先用 /bots 选择一个 bot，再发 /new 开新私聊。");
        return;
      }
      const topic: ChannelTopic = { id: `new:${Date.now()}`, label: "新会话", kind: "new", botId: conversation.scope.id, agentId: null, roomId: null, threadId: null };
      await writeChannelConversation({ ...conversation, selected: topic, menuAt: null });
      await message.reply("好的，下一条消息会开一个新的私聊。发送 /topic 可以取消并切换。");
      return;
    }

    if (!conversation.selected) {
      if (conversation.scope) {
        const topics = conversation.scope.kind === "chat"
          ? await listRoomTopics(this.host, values, conversation.scope.id, conversation)
          : await listPrivateTopics(this.host, values, conversation.scope.id, conversation);
        if (topics.length === 1) {
          const topic = topics[0]!;
          const next = { ...conversation, selected: topic, topics, menuKind: null, menuPage: 0, menuAt: null };
          await writeChannelConversation(next);
          if (topic.agentId) await this.subscribe(conversation, topic, topic.agentId);
          await this.sendToTopic(bot, values, message, next, topic);
          return;
        }
        await this.showTopics(message, conversation, topics, "还没有选择话题；请先选一个。");
        return;
      }
      await this.showCurrentTopics(bot, values, message, conversation, "还没有选择话题；请先选一个。", room?.id);
      return;
    }
    const selected = conversation.selected;

    if (conversation.menuAt) {
      conversation = { ...conversation, menuAt: null };
      await writeChannelConversation(conversation);
    }
    await this.sendToTopic(bot, values, message, conversation, selected);
  }

  private scopeOptions(kind: "chat" | "bot", values: BotSettingsValues) {
    return kind === "chat"
      ? (values.groupChats ?? []).map((room) => ({ kind: "chat" as const, id: room.id, label: room.name || "未命名群聊" }))
      : values.bots.filter((bot) => !bot.archived).map((bot) => ({ kind: "bot" as const, id: bot.id, label: bot.name || "未命名 bot" }));
  }

  private async showScopes(values: BotSettingsValues, message: ChannelInbound, conversation: ChannelConversation, kind: "chat" | "bot"): Promise<void> {
    const options = this.scopeOptions(kind, values);
    const next = { ...conversation, scopeOptions: options, menuKind: kind === "chat" ? "chats" as const : "bots" as const, menuPage: 0, menuAt: new Date().toISOString() };
    await writeChannelConversation(next);
    const menu = buildMenu(kind === "chat" ? "chats" : "bots", kind === "chat" ? "选择群聊" : "选择 Bot", options.map((option) => option.label), 0);
    await this.sendMenu(message, menu, scopeMenu(kind, options));
  }

  private async selectScope(bot: Bot | null, values: BotSettingsValues, message: ChannelInbound, conversation: ChannelConversation, kind: "chat" | "bot", index: number): Promise<void> {
    const stored = conversation.scopeOptions.filter((option) => option.kind === kind);
    const options = stored.length ? stored : this.scopeOptions(kind, values);
    const option = options[index - 1];
    if (!option) {
      await this.showScopes(values, message, { ...conversation, scopeOptions: options }, kind);
      return;
    }
    const scope = { kind, id: option.id, label: option.label };
    const next = { ...conversation, scope, scopeOptions: options, menuKind: null, menuPage: 0, menuAt: null, selected: null, topics: [] };
    await writeChannelConversation(next);
    await this.showCurrentTopics(bot, values, message, next, `已选择${kind === "chat" ? "群聊" : " bot"}：${option.label}`, undefined, `${option.label} · 选择话题`);
  }

  private async showCurrentTopics(bot: Bot | null, values: BotSettingsValues, message: ChannelInbound, conversation: ChannelConversation, intro?: string, roomId?: string, title?: string): Promise<void> {
    let topics: ChannelTopic[] = [];
    if (roomId) {
      topics = await listRoomTopics(this.host, values, roomId, conversation);
    } else if (conversation.scope) {
      topics = conversation.scope.kind === "chat"
        ? await listRoomTopics(this.host, values, conversation.scope.id, conversation)
        : await listPrivateTopics(this.host, values, conversation.scope.id, conversation);
    } else if (bot) {
      topics = await listBotTopics(this.host, values, bot.id, undefined, conversation);
    } else {
      await message.reply("先用 /chats 选择群聊，或用 /bots 选择 bot，再发 /topic。");
      return;
    }
    await this.showTopics(message, conversation, topics, intro, title);
  }

  private async showTopics(message: ChannelInbound, conversation: ChannelConversation, topics: ChannelTopic[], intro?: string, title = "选择话题"): Promise<void> {
    const next = { ...conversation, topics, menuKind: "topics" as const, menuPage: 0, menuAt: new Date().toISOString() };
    await writeChannelConversation(next);
    const menu = buildMenu("topics", title, topics.map((topic) => `${topic.kind === "room" ? "群聊" : "私聊"} · ${topic.label}`), 0);
    await this.sendMenu(message, menu, topicMenu(topics, conversation.selected, intro));
  }

  private async sendMenu(message: ChannelInbound, menu: ChannelMenu, fallback: string): Promise<void> {
    if (menu.items.length && message.sendMenuCard) {
      try {
        if (await message.sendMenuCard(menu)) return;
      } catch (error) {
        console.warn("[paseo-bot-chat] couldn't render the menu card; falling back to text", error);
      }
    }
    await message.reply(fallback);
  }

  private async handleCardAction(platform: ChannelPlatform, account: string, binding: ChannelBinding, action: ChannelCardAction, key: string): Promise<string> {
    const values = await this.host.values();
    if (!values) throw new Error("Bot Chat settings are not ready.");
    const { bot } = resolveTarget(values, binding);
    const conversation = await readChannelConversation(key);
    console.log("[paseo-bot-chat] card action", {
      actionKey: action.actionKey,
      menuKind: conversation?.menuKind ?? null,
      topics: conversation?.topics.length ?? 0,
      selected: conversation?.selected?.label ?? null,
    });
    if (!conversation || conversation.botId !== (bot?.id ?? "global")) throw new Error("话题列表已失效，请重新发送 /topic。");
    const pageMatch = /^page:(\d+)$/.exec(action.actionKey);
    if (pageMatch) {
      const menu = this.menuForConversation(values, conversation, Number(pageMatch[1]));
      await writeChannelConversation({ ...conversation, menuPage: menu.page, menuAt: new Date().toISOString() });
      if (!action.sendMenu || !(await action.sendMenu(menu))) throw new Error("无法翻页，请重新发送 /topics。");
      return "";
    }
    const itemMatch = /^(?:item|topic):(\d+)$/.exec(action.actionKey);
    const index = itemMatch ? Number(itemMatch[1]) : NaN;
    if (!Number.isInteger(index) || index < 0) throw new Error("这个按钮已失效，请重新发送 /topics。");
    if (conversation.menuKind === "chats" || conversation.menuKind === "bots") {
      return this.applyScope(values, conversation, conversation.menuKind === "chats" ? "chat" : "bot", index, action);
    }
    const topic = conversation.topics[index];
    if (!topic) throw new Error("这个话题已不在列表里，请重新发送 /topics。");
    if (topic.agentId && this.host.paseo) {
      let agent: { archivedAt?: unknown; labels?: Record<string, string> } | null = null;
      try {
        agent = (await this.host.paseo?.agents.ref(topic.agentId).refresh())?.agent ?? null;
      } catch {
        agent = null;
      }
      if (!agent || agent.archivedAt || !ownedByConversation(agent.labels, conversation)) throw new Error("这个话题不属于当前外部会话，请重新发送 /topic。");
    }
    await writeChannelConversation({ ...conversation, selected: topic, menuAt: null });
    if (topic.agentId) await this.subscribe(conversation, topic, topic.agentId);
    return this.selectionMessage(topic, conversation);
  }

  private menuForConversation(values: BotSettingsValues, conversation: ChannelConversation, page: number): ChannelMenu {
    if (conversation.menuKind === "topics") {
      return buildMenu("topics", "选择话题", conversation.topics.map((topic) => `${topic.kind === "room" ? "群聊" : "私聊"} · ${topic.label}`), page);
    }
    if (conversation.menuKind === "chats" || conversation.menuKind === "bots") {
      const kind = conversation.menuKind === "chats" ? "chat" : "bot";
      const options = conversation.scopeOptions.filter((option) => option.kind === kind);
      return buildMenu(conversation.menuKind, kind === "chat" ? "选择群聊" : "选择 Bot", options.map((option) => option.label), page);
    }
    throw new Error("菜单已失效，请重新发送 /chats 或 /bots。");
  }

  private async applyScope(values: BotSettingsValues, conversation: ChannelConversation, kind: "chat" | "bot", index: number, action?: ChannelCardAction): Promise<string> {
    const options = conversation.scopeOptions.filter((option) => option.kind === kind);
    const option = options[index];
    if (!option) throw new Error("这个选项已失效，请重新发送 /chats 或 /bots。");
    const scope = { kind, id: option.id, label: option.label };
    const topics = kind === "chat"
      ? await listRoomTopics(this.host, values, option.id, conversation)
      : await listPrivateTopics(this.host, values, option.id, conversation);
    const next = { ...conversation, scope, menuKind: "topics" as const, menuPage: 0, menuAt: new Date().toISOString(), selected: null, topics };
    await writeChannelConversation(next);
    if (topics.length && action?.sendMenu) {
      const menu = buildMenu("topics", `${option.label} · 选择话题`, topics.map((topic) => `${topic.kind === "room" ? "群聊" : "私聊"} · ${topic.label}`), 0);
      if (await action.sendMenu(menu)) return "";
    }
    if (topics.length) return `已选择${kind === "chat" ? "群聊" : " bot"}：${option.label}\n发送 /topics 查看话题。`;
    return `已选择${kind === "chat" ? "群聊" : " bot"}：${option.label}\n这个范围还没有话题。`;
  }

  private async selectionMessage(topic: ChannelTopic, conversation: ChannelConversation): Promise<string> {
    const context = await this.topicSummary(topic, conversation);
    return [
      `已切换到：${topic.kind === "room" ? "群聊" : "私聊"} · ${topic.label}`,
      context ? `最近上下文：\n${context}` : "",
      "现在直接发消息即可；发送 /chats 或 /bots 可以换范围。",
    ].filter(Boolean).join("\n\n");
  }

  private async topicSummary(topic: ChannelTopic, conversation: ChannelConversation): Promise<string> {
    if (!topic.agentId) return "";
    const paseo = this.host.paseo;
    if (!paseo) return "";
    let snapshot = null;
    try {
      snapshot = await paseo.agents.ref(topic.agentId).refresh();
    } catch {
      return "";
    }
    const agent = snapshot?.agent;
    if (!agent || agent.archivedAt || !ownedByConversation(agent.labels, conversation)) return "";
    let page: Awaited<ReturnType<ReturnType<typeof paseo.agents.ref>["timeline"]["refetch"]>> | null = null;
    try {
      page = await paseo.agents.ref(topic.agentId).timeline.refetch({ direction: "tail", projection: "projected", limit: 60 });
    } catch {
      return "";
    }
    if (!page || page.error) return "";
    const exchange = lastExchange(page.entries.map((entry) => entry.item as { type: string; text?: unknown }));
    const user = foldText(groupDisplayText(exchange.user), 220);
    const reply = foldText(exchange.reply, 420);
    return [user ? `你：${user}` : "", reply ? `回复：${reply}` : ""].filter(Boolean).join("\n");
  }

  private async sendToTopic(bot: Bot | null, values: BotSettingsValues, message: ChannelInbound, conversation: ChannelConversation, topic: ChannelTopic): Promise<void> {
    const paseo = this.host.requirePaseo();
    const text = outgoingText(message);
    const messageId = `channel-${conversation.platform}-${message.id}`;
    const images = message.images ?? [];
    let agentId = topic.agentId;
    let roomDelivery: RoomDelivery | null = null;

    if (topic.kind === "new") {
      const chatBot = topic.botId ? values.bots.find((entry) => entry.id === topic.botId && !entry.archived) ?? null : bot;
      if (!chatBot) throw new Error("这个话题没有可回复的 bot。");
      agentId = await startChat(this.host, this.relay, chatBot, {
        prompt: text,
        title: `${platformLabel(conversation.platform)} · ${foldText(text, 40)}`,
        labels: {
          [CHANNEL_LABEL]: conversation.platform,
          [CHANNEL_TARGET_LABEL]: targetKey(conversation.targetKind, conversation.targetId || chatBot.id),
          [CHANNEL_CONVERSATION_LABEL]: conversation.externalChatId,
        },
        systemPromptSuffix: channelSystemSuffix(conversation.platform),
        images,
      });
      await writeChannelConversation({
        ...conversation,
        selected: { ...topic, id: `chat:${agentId}`, label: foldText(text, 40), kind: "chat", agentId },
      });
      await this.subscribe(conversation, topic, agentId);
    } else if (topic.kind === "room") {
      const room = (values.groupChats ?? []).find((entry) => entry.id === topic.roomId);
      const thread = room?.threads.find((entry) => entry.id === topic.threadId);
      if (!room || !thread) {
        await writeChannelConversation({ ...conversation, selected: null });
        await this.showCurrentTopics(bot, values, message, { ...conversation, selected: null }, "这个话题已经不存在了，请重新选择。", topic.roomId ?? undefined);
        return;
      }
      const roomLead = pickRoomBot(values, room);
      if (!roomLead) throw new Error("这个群聊没有可回复的 bot。");
      roomDelivery = this.trackRoomDelivery(conversation, room, thread, values, message);

      const memberBots = room.members.flatMap((member) => {
        const memberBot = values.bots.find((entry) => entry.id === member.botId && !entry.archived);
        return memberBot ? [memberBot] : [];
      });
      const everyone = mentionsEveryone(message.text);
      const mentioned = everyone
        ? memberBots.map((entry) => entry.id)
        : mentionedBotIds(message.text, memberBots.map((entry) => ({ botId: entry.id, name: entry.name })), { includeEveryone: false });
      const recipients = mentioned.length ? memberBots.filter((entry) => mentioned.includes(entry.id)) : [roomLead];
      const primary = mentioned.length ? (recipients.find((entry) => entry.id === roomLead.id) ?? recipients[0]!) : roomLead;
      const addressed = !everyone && mentioned.length ? recipients.map((entry) => entry.name) : undefined;

      let primaryAgentId: string | null = null;
      for (const recipient of recipients) {
        const member = thread.members.find((entry) => entry.botId === recipient.id);
        const prompt = groupPrompt({
          chat: room,
          self: recipient,
          bots: values.bots,
          history: [],
          text,
          recipients: addressed,
          router: !mentioned.length && recipient.id === roomLead.id,
          task: null,
        });
        let recipientAgentId = member?.agentId ?? null;
        if (!recipientAgentId) {
          recipientAgentId = (await listRoomThreadAgents(this.host, room.id, recipient.id, room.threads.map((entry) => entry.id))).get(thread.id) ?? null;
        }
        if (recipientAgentId) {
          const snapshot = await paseo.agents.ref(recipientAgentId).refresh().catch(() => null);
          const agent = snapshot?.agent;
          const threadLabel = agent?.labels?.[GROUP_THREAD_LABEL];
          // Older room agents predate the thread label. Trust their thread member entry.
          const rightThread = threadLabel === thread.id || (!threadLabel && (room.threads.length === 1 || recipientAgentId === member?.agentId));
          if (!agent || agent.archivedAt || agent.labels?.[BOT_LABEL] !== recipient.id || agent.labels?.[GROUP_CHAT_LABEL] !== room.id || !rightThread) {
            if (recipient.id === primary.id) {
              await writeChannelConversation({ ...conversation, selected: null });
              await this.showCurrentTopics(bot, values, message, { ...conversation, selected: null }, "这个话题里的 bot 会话已归档或不存在，请重新选择。", topic.roomId ?? undefined);
              return;
            }
            recipientAgentId = null;
          }
        }
        if (!recipientAgentId) {
          recipientAgentId = await startChat(this.host, this.relay, recipient, {
            prompt,
            title: `${room.name} · ${thread.title || "未命名话题"}`,
            labels: {
              [GROUP_CHAT_LABEL]: room.id,
              [GROUP_THREAD_LABEL]: thread.id,
              [CHANNEL_LABEL]: conversation.platform,
              [CHANNEL_TARGET_LABEL]: targetKey(conversation.targetKind, conversation.targetId || recipient.id),
              [CHANNEL_CONVERSATION_LABEL]: conversation.externalChatId,
            },
            systemPromptSuffix: `${groupSystemPrompt(room, recipient, values.bots)}\n\n${channelSystemSuffix(conversation.platform)}`,
            images,
          });
        } else {
          await paseo.agents.ref(recipientAgentId).send(prompt, { messageId, activeTurnBehavior: "steer", ...(images.length ? { images } : {}) });
        }
        if (recipient.id === primary.id) primaryAgentId = recipientAgentId;
        roomDelivery.members.set(recipientAgentId, recipient.name);
        roomDelivery.started.add(recipientAgentId);
        await this.subscribe(conversation, topic, recipientAgentId);
      }
      if (!primaryAgentId) {
        await writeChannelConversation({ ...conversation, selected: null });
        await this.showCurrentTopics(bot, values, message, { ...conversation, selected: null }, "这个话题里的 bot 会话已归档或不存在，请重新选择。", topic.roomId ?? undefined);
        return;
      }
      agentId = primaryAgentId;
      roomDelivery.leadAgentId = primaryAgentId;
      if (topic.agentId !== primaryAgentId) await writeChannelConversation({ ...conversation, selected: { ...topic, agentId: primaryAgentId } });
    } else {
      const chatBot = topic.botId ? values.bots.find((entry) => entry.id === topic.botId && !entry.archived) ?? null : bot;
      if (!chatBot) throw new Error("这个话题没有可回复的 bot。");
      if (!agentId) {
        await writeChannelConversation({ ...conversation, selected: null });
        await this.showCurrentTopics(bot, values, message, { ...conversation, selected: null }, "这个聊天已经不存在了，请重新选择。");
        return;
      }
      const snapshot = await paseo.agents.ref(agentId).refresh().catch(() => null);
      const agent = snapshot?.agent;
      if (!agent || agent.archivedAt || agent.labels?.[BOT_LABEL] !== chatBot.id || !ownedByConversation(agent.labels, conversation)) {
        await writeChannelConversation({ ...conversation, selected: null });
        await this.showCurrentTopics(bot, values, message, { ...conversation, selected: null }, "这个聊天已归档或不属于这个 bot，请重新选择。");
        return;
      }
      await paseo.agents.ref(agentId).send(text, { messageId, activeTurnBehavior: "steer", ...(images.length ? { images } : {}) });
      await this.subscribe(conversation, topic, agentId);
    }

    const result = await paseo.agents.ref(agentId!).waitForFinish(WAIT_MS).catch(() => null);
    if (!result) {
      if (roomDelivery) roomDelivery.waiting = false;
      if (!roomDelivery) await this.queuePending(agentId!, conversation);
      await message.reply("还在处理中，完成后可在 Paseo 的 Bot Chat 里查看。");
      return;
    }
    if (result.status === "timeout") {
      if (roomDelivery) roomDelivery.waiting = false;
      if (!roomDelivery) await this.queuePending(agentId!, conversation);
      await message.reply("还在处理中，完成后可在 Paseo 的 Bot Chat 里查看。");
      return;
    }
    if (result.status === "permission") {
      if (roomDelivery) roomDelivery.waiting = false;
      if (!roomDelivery) await this.queuePending(agentId!, conversation);
      await message.reply("需要先在 Paseo 里处理权限确认，然后我会继续。");
      return;
    }
    if (result.status === "error") {
      if (roomDelivery) roomDelivery.waiting = false;
      throw new Error(result.error || "The bot stopped with an error.");
    }
    if (roomDelivery) {
      const reply = result.lastMessage?.trim();
      if (reply && agentId && !roomDelivery.delivered.has(agentId)) {
        roomDelivery.delivered.add(agentId);
        const name = roomDelivery.members.get(agentId) ?? "Bot";
        await message.reply(`🤖 ${name}\n${reply}`);
      }
      roomDelivery.waiting = false;
      return;
    }
    await message.reply(result.lastMessage?.trim() || "已完成。");
  }

  private async subscribe(conversation: ChannelConversation, topic: ChannelTopic, agentId: string): Promise<void> {
    await recordChannelSubscription({
      agentId,
      key: conversation.key,
      platform: conversation.platform,
      account: conversation.account,
      targetKind: conversation.targetKind,
      targetId: conversation.targetId,
      externalChatId: conversation.externalChatId,
      label: topic.label,
    });
  }

  private async queuePending(agentId: string, conversation: ChannelConversation): Promise<void> {
    this.pendingDeliveries.set(this.pendingKey(agentId, conversation.key), { agentId, conversation });
  }

  private pendingKey(agentId: string, conversationKey: string): string {
    return `${agentId}\0${conversationKey}`;
  }

  private async sendToConversation(conversation: ChannelConversation, text: string): Promise<void> {
    await this.sendTextToChat(conversation.platform, conversation.account, conversation.externalChatId, text);
  }

  /** Existing conversations had a selection before subscriptions existed; keep those notifications alive. */
  private async migrateSubscriptions(): Promise<void> {
    for (const conversation of await listChannelConversations()) {
      const topic = conversation.selected;
      if (!topic?.agentId) continue;
      const targetId = conversation.targetId || (conversation.targetKind === "bot" ? conversation.botId : "");
      if (!targetId) continue;
      await recordChannelSubscription({
        agentId: topic.agentId,
        key: conversation.key,
        platform: conversation.platform,
        account: conversation.account,
        targetKind: conversation.targetKind,
        targetId,
        externalChatId: conversation.externalChatId,
        label: topic.label,
      });
    }
  }
}

function emptyStatus(kind: ChannelTargetKind, id: string): ChannelStatus {
  return {
    targetKind: kind,
    targetId: id,
    wecom: { configured: false, state: "off", account: null, error: null },
    feishu: { configured: false, state: "off", account: null, error: null },
    telegram: { configured: false, state: "off", account: null, error: null },
  };
}

function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, CONNECT_SETTLE_MS));
}
