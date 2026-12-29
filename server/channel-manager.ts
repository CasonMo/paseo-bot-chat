import { createHash } from "node:crypto";
import { queuedDelivery } from "../shared/message-delivery";
import { foldText, lastExchange, redactSecrets } from "../shared/activity";
import { newUuid } from "../shared/uuid";
import { ChannelReplies, type ReplyRoute } from "./channel-replies";
import { buildMenu, listBotTopics, listPrivateTopics, listRoomTopics, MENU_PAGE_SIZE, ownedByConversation, pickRoomBot, scopeMenu, targetKey, topicMenu, topicsHelp } from "./channel-topics";
export { listBotTopics, listPrivateTopics, listRoomTopics, pickRoomBot } from "./channel-topics";
import {
  BOT_LABEL,
  GROUP_CHAT_LABEL,
  GROUP_THREAD_LABEL,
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
import { isRoomFollowUp, isRoomRouteEligible, JEV_DEBUG_ACTION_PREFIX, planRoomRoute } from "../shared/room-routing";
import { EMPTY_MESSAGE_PLACEHOLDER } from "../shared/route-history";
import { listRoomThreadAgents, startChat } from "./chats";
import { confirmJevDebug, jevDebugEnabled, jevRoutingMode, routeWithJev } from "./jev";
import { loadTopicFollowUpState, loadTopicJevHistory } from "./jev-history";
import { escapeJevDebugMarkdown, getJevDebugCardDetails, getJevDebugRecord, jevDebugRecipientLabel, type JevDebugExternalOrigin } from "./jev-debug";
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
import { listGroupTasks } from "./group-tasks";
import type { BotsHost } from "./host";
import type { Relay } from "./relay";
import { WecomChannel, wecomButtonCard } from "./wecom-channel";
import { decodeBotCardAction, encodeBotCardAction, type BotCardAction } from "./bot-cards";

const WAIT_MS = 5 * 60 * 1000;
const CONNECT_SETTLE_MS = 900;

interface AccountEntry<T> {
  channel: T;
  secret: string;
  targetKey: string;
}

function platformLabel(platform: ChannelPlatform): string {
  return platform === "wecom" ? "WeCom" : "Feishu";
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

function channelSystemSuffix(platform: ChannelPlatform): string {
  return `You are replying through ${platformLabel(platform)}. Your answer is sent back to the user there, so keep it concise and self-contained. Use plain Markdown only. Do not output \`\`\`ui or \`\`\`app blocks and do not call render_ui.`;
}

function inboundId(platform: ChannelPlatform, account: string, chatId: string, id: string) {
  const digest = createHash("sha256").update(JSON.stringify([account, chatId, id])).digest("hex");
  return "channel-" + platform + "-" + digest;
}

function outgoingText(message: Pick<ChannelInbound, "text" | "quote">): string {
  const quote = message.quote ? `> 引用消息：\n> ${message.quote.trim().replace(/\n/g, "\n> ")}\n\n` : "";
  return `${quote}${message.text}`.trim() || EMPTY_MESSAGE_PLACEHOLDER;
}

/** Resolves the unique active room member named in a plugin reply quote (`🤖 Name`); unknown is null. */
function quotedBotIdFromText(quote: string | undefined, members: readonly { id: string; name: string }[]): string | null {
  const first = (quote ?? "").split("\n", 1)[0]?.trim() ?? "";
  const match = /^🤖\s*(.+)$/u.exec(first);
  if (!match) return null;
  const name = match[1]!.trim();
  const matched = members.filter((member) => member.name.trim() === name);
  return matched.length === 1 ? matched[0]!.id : null;
}

type RoomAgentProbe = { state: "none" | "valid" | "invalid" | "unknown"; agentId: string | null };

async function probeRoomAgent(host: BotsHost, room: GroupChat, thread: GroupChat["threads"][number], recipientId: string): Promise<RoomAgentProbe> {
  const paseo = host.paseo;
  const member = thread.members.find((entry) => entry.botId === recipientId);
  let agentId = member?.agentId ?? null;
  if (!agentId) {
    agentId = (await listRoomThreadAgents(host, room.id, recipientId, room.threads.map((entry) => entry.id))).get(thread.id) ?? null;
  }
  if (!agentId) return { state: "none", agentId: null };
  if (!paseo) return { state: "unknown", agentId };
  let snapshot: Awaited<ReturnType<ReturnType<typeof paseo.agents.ref>["refresh"]>>;
  try {
    snapshot = await paseo.agents.ref(agentId).refresh();
  } catch {
    return { state: "unknown", agentId };
  }
  if (!snapshot) return { state: "unknown", agentId };
  const agent = snapshot.agent;
  const labels = agent.labels;
  const threadLabel = labels?.[GROUP_THREAD_LABEL];
  const rightThread = threadLabel === thread.id || (!threadLabel && (room.threads.length === 1 || agentId === member?.agentId));
  if (agent.archivedAt || labels?.[BOT_LABEL] !== recipientId || labels?.[GROUP_CHAT_LABEL] !== room.id || !rightThread) {
    return { state: "invalid", agentId };
  }
  return { state: "valid", agentId };
}

/** Runs every configured WeCom and Feishu account, and routes each conversation to its selected topic. */
export class ChannelManager {
  private readonly wecom = new Map<string, AccountEntry<WecomChannel>>();
  private readonly feishu = new Map<string, AccountEntry<FeishuChannel>>();
  private readonly chains = new Map<string, Promise<void>>();
  private readonly botActionRuns = new Map<string, number>();
  private readonly replies: ChannelReplies;
  private syncQueue: Promise<void> = Promise.resolve();
  private started = false;

  constructor(
    private readonly host: BotsHost,
    private readonly relay: Relay,
  ) {
    this.replies = new ChannelReplies(host, (route, text) =>
      this.sendTextToChat(route.platform, route.account, route.externalChatId, text));
  }

  async start(): Promise<void> {
    this.started = true;
    await migrateLegacyChannels();
    await this.sync();
    await this.migrateSubscriptions();
    if (this.started) await this.replies.start();
  }

  async stop(): Promise<void> {
    this.started = false;
    await this.replies.stop();
    for (const entry of this.wecom.values()) await entry.channel.shutdown();
    for (const entry of this.feishu.values()) entry.channel.stop();
    this.wecom.clear();
    this.feishu.clear();
  }

  async statuses(): Promise<ChannelStatus[]> {
    return redactedChannelStatuses((platform, account) => {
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
    const previous = (await listChannelBindings()).find((entry) =>
      entry.targetKind === input.targetKind && entry.targetId === input.targetId);
    await saveChannelBinding(input);
    await this.sync();
    if (previous?.wecom && input.wecom !== undefined && input.wecom?.botId.trim() !== previous.wecom.botId) {
      await this.replies.forget("wecom", previous.wecom.botId);
    }
    if (previous?.feishu && input.feishu !== undefined && input.feishu?.appId.trim() !== previous.feishu.appId) {
      await this.replies.forget("feishu", previous.feishu.appId);
    }
    await settle();
    return this.status(input.targetKind, input.targetId);
  }

  async remove(kind: ChannelTargetKind, id: string, platform: ChannelPlatform): Promise<ChannelStatus> {
    const binding = (await listChannelBindings()).find((entry) => entry.targetKind === kind && entry.targetId === id);
    const account = platform === "wecom" ? binding?.wecom?.botId : binding?.feishu?.appId;
    await removeChannelBinding(kind, id, platform);
    await this.sync();
    if (account) await this.replies.forget(platform, account);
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
      const entry = target.platform === "wecom" ? this.wecom.get(target.account) : this.feishu.get(target.account);
      if (!entry) {
        skipped += 1;
        continue;
      }
      try {
        await entry.channel.sendText(target.externalChatId, text);
        if (keys.length) {
          if (target.platform === "wecom") await (entry.channel as WecomChannel).sendCard(target.externalChatId, wecomButtonCard("需要你处理", text, keys));
          else await (entry.channel as FeishuChannel).sendCard(target.externalChatId, feishuButtonCard("需要你处理", text, keys));
        }
        sent += 1;
      } catch (error) {
        skipped += 1;
        errors.push(error instanceof Error ? error.message : String(error));
      }
    }
    return { sent, skipped, errors };
  }

  async notifyCardResult(agentId: string, messageId: string): Promise<void> {
    const targets = await channelSubscriptionsForAgent(agentId);
    if (!targets.length) return;
    const routes = targets.map(({ platform, account, externalChatId }) => ({
      agentId, messageId, platform, account, externalChatId, skipExplicit: true,
    }));
    for (const route of routes) await this.replies.reserve(route);
    const result = await this.host.requirePaseo().agents.ref(agentId).waitForFinish(WAIT_MS).catch(() => null);
    if (result?.status === "idle") {
      for (const route of routes) await this.replies.complete(route);
    }
  }

  async followRelay(source: string, prompts: string[], agentId: string, messageId: string, memberName: string) {
    await this.replies.followRelay(source, prompts, agentId, messageId, memberName);
  }

  async turnEnded(agentId: string, turnId?: string | null, outcome?: "completed" | "failed" | "canceled"): Promise<void> {
    await this.replies.finished(agentId, turnId, outcome);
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
    for (const binding of bindings) {
      const key = targetKey(binding.targetKind, binding.targetId);
      if (binding.wecom) {
        const existing = this.wecom.get(binding.wecom.botId);
        if (existing && existing.secret === binding.wecom.secret && existing.targetKey === key) {
          wantedWecom.set(binding.wecom.botId, existing);
          continue;
        }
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
      if (binding.feishu) {
        const existing = this.feishu.get(binding.feishu.appId);
        if (existing && existing.secret === binding.feishu.appSecret && existing.targetKey === key) {
          wantedFeishu.set(binding.feishu.appId, existing);
          continue;
        }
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
    for (const [botId, entry] of this.wecom) {
      if (wantedWecom.get(botId) === entry) continue;
      await entry.channel.shutdown();
    }
    for (const [appId, entry] of this.feishu) {
      if (wantedFeishu.get(appId) === entry) continue;
      entry.channel.stop();
    }
    this.wecom.clear();
    for (const [id, entry] of wantedWecom) this.wecom.set(id, entry);
    this.feishu.clear();
    for (const [id, entry] of wantedFeishu) this.feishu.set(id, entry);
  }

  private route(platform: ChannelPlatform, account: string, binding: ChannelBinding, message: ChannelInbound): void {
    const key = `${platform}:${account}:${targetKey(binding.targetKind, binding.targetId)}:${message.conversationId}`;
    void this.enqueue(key, async () => {
      await message.ack().catch((error: unknown) => console.warn("[paseo-bot-chat] channel ack failed", error));
      try {
        await this.handle(platform, account, binding, message, key);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        console.error("[paseo-bot-chat] external message failed", error);
        await message.reply(`发送失败 — ${reason}`).catch((replyError: unknown) => console.error("[paseo-bot-chat] couldn't report a channel error", replyError));
      }
    });
  }

  private routeCard(platform: ChannelPlatform, account: string, binding: ChannelBinding, action: ChannelCardAction): Promise<void> {
    if (action.actionKey.startsWith(JEV_DEBUG_ACTION_PREFIX)) {
      return this.handleJevDebugCard(platform, account, binding, action);
    }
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
          const reason = error instanceof Error ? error.message : String(error);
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

  /** Shows one stored debug decision only in its original platform account and conversation. */
  private async handleJevDebugCard(platform: ChannelPlatform, account: string, binding: ChannelBinding, action: ChannelCardAction): Promise<void> {
    const reject = async () => {
      action.ok = false;
      action.toast = "详情已失效";
      await action.ack("这条 Jev 路由调试详情已失效。").catch(() => console.warn("[paseo-bot-chat] couldn't acknowledge a stale debug card"));
    };
    try {
      const traceId = action.actionKey.slice(JEV_DEBUG_ACTION_PREFIX.length);
      if (!/^[A-Za-z0-9_-]{8,64}$/.test(traceId)) return reject();
      if (!(await jevDebugEnabled())) return reject();
      const record = getJevDebugRecord(traceId);
      const origin = record?.external;
      if (!record || !origin || origin.platform !== platform || origin.account !== account ||
        origin.externalChatId !== action.conversationId || origin.targetKind !== binding.targetKind || origin.targetId !== binding.targetId) {
        return reject();
      }
      const values = await this.host.values();
      const room = values?.groupChats?.find((entry) => entry.id === record.roomId);
      if (!values || !room || !room.threads.some((entry) => entry.id === record.threadId)) return reject();
      const bindings = await listChannelBindings();
      const activeBinding = bindings.find((entry) => entry.targetKind === binding.targetKind && entry.targetId === binding.targetId);
      const accountBound = activeBinding && (platform === "wecom" ? activeBinding.wecom?.botId === account : activeBinding.feishu?.appId === account);
      if (!accountBound) return reject();
      const key = `${platform}:${account}:${targetKey(binding.targetKind, binding.targetId)}:${action.conversationId}`;
      const conversation = await readChannelConversation(key);
      if (!conversation || conversation.platform !== platform || conversation.account !== account ||
        conversation.externalChatId !== action.conversationId || conversation.targetKind !== binding.targetKind ||
        (conversation.targetId && conversation.targetId !== binding.targetId) || conversation.selected?.roomId !== record.roomId ||
        conversation.selected?.threadId !== record.threadId) {
        return reject();
      }
      const details = getJevDebugCardDetails(traceId);
      if (!details) return reject();
      try {
        await action.ack(platform === "wecom" ? escapeJevDebugMarkdown(details) : details);
        action.ok = true;
        action.toast = "已显示详情";
      } catch {
        action.ok = false;
        action.toast = "详情发送失败";
        console.warn("[paseo-bot-chat] couldn't show Jev debug details");
      }
    } catch {
      await reject();
    }
  }

  /** Confirms the real external recipient and sends a best-effort debug card to that same account and chat. */
  private async confirmJevDebugExternal(
    traceId: string,
    roomId: string,
    threadId: string,
    conversation: ChannelConversation,
    binding: ChannelBinding,
    messageId: string,
    recipientBotId: string,
  ): Promise<void> {
    try {
      if (!(await jevDebugEnabled())) return;
      const external: JevDebugExternalOrigin = {
        platform: conversation.platform,
        account: conversation.account,
        externalChatId: conversation.externalChatId,
        targetKind: binding.targetKind,
        targetId: binding.targetId,
      };
      const result = await confirmJevDebug(this.host, {
        traceId, roomId, threadId, clientMessageId: messageId, recipientBotId, external,
      });
      if (!result.ok || !result.created || !result.view) return;
      if (!(await jevDebugEnabled())) return;
      const live = getJevDebugRecord(traceId);
      const liveOrigin = live?.external;
      if (!live?.view || !liveOrigin || liveOrigin.platform !== external.platform || liveOrigin.account !== external.account ||
        liveOrigin.externalChatId !== external.externalChatId || liveOrigin.targetKind !== external.targetKind ||
        liveOrigin.targetId !== external.targetId) return;
      const entry = conversation.platform === "wecom" ? this.wecom.get(conversation.account) : this.feishu.get(conversation.account);
      if (!entry) return;
      const summary = jevDebugRecipientLabel(live.view);
      const buttons = [{ text: "查看详情", key: `${JEV_DEBUG_ACTION_PREFIX}${traceId}` }];
      if (conversation.platform === "wecom") {
        await (entry.channel as WecomChannel).sendCard(conversation.externalChatId, wecomButtonCard("Jev 路由调试", summary, buttons));
      } else {
        await (entry.channel as FeishuChannel).sendCard(conversation.externalChatId, feishuButtonCard("Jev 路由调试", escapeJevDebugMarkdown(summary), buttons));
      }
    } catch {
      // Debug display is best-effort and never changes delivery, retries or topic selection.
    }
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
    const messageId = inboundId(platform, account, action.conversationId, "action:" + action.id);
    const route = { platform, account, externalChatId: action.conversationId, agentId: agent.id, messageId };
    if (!await this.replies.reserve(route, true)) return;
    try {
      const handle = paseo.agents.ref(botAction.agentId);
      await handle.send(prompt, queuedDelivery(messageId));
      const result = await handle.waitForFinish(2 * 60 * 1000).catch(() => null);
      if (result?.status === "idle" && await this.replies.complete(route)) return;
      await this.sendTextToChat(platform, account, action.conversationId, "已收到操作，正在等待对应的处理结果。");
    } finally {
      this.replies.release(route);
    }
  }

  private async sendTextToChat(platform: ChannelPlatform, account: string, chatId: string, text: string): Promise<void> {
    const entry = platform === "wecom" ? this.wecom.get(account) : this.feishu.get(account);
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
          await this.sendToTopic(bot, values, message, next, topic, binding);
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
    await this.sendToTopic(bot, values, message, conversation, selected, binding);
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

  private async handleCardAction(_platform: ChannelPlatform, _account: string, binding: ChannelBinding, action: ChannelCardAction, key: string): Promise<string> {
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
      const menu = this.menuForConversation(conversation, Number(pageMatch[1]));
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

  private menuForConversation(conversation: ChannelConversation, page: number): ChannelMenu {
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

  private async sendToTopic(bot: Bot | null, values: BotSettingsValues, message: ChannelInbound, conversation: ChannelConversation, topic: ChannelTopic, binding: ChannelBinding): Promise<void> {
    const paseo = this.host.requirePaseo();
    const text = outgoingText(message);
    const messageId = inboundId(conversation.platform, conversation.account, conversation.externalChatId, message.id);
    const images = message.images ?? [];
    let agentId = topic.agentId;
    let primaryRoute: ReplyRoute | undefined;
    const reserve = async (id: string, primary: boolean, memberName?: string, recipient = "direct") => {
      const { platform, account, externalChatId } = conversation;
      const route = { platform, account, externalChatId, agentId: id, messageId, recipient, memberName, skipExplicit: !primary };
      if (!await this.replies.reserve(route, primary)) return false;
      if (primary) primaryRoute = route;
      return true;
    };
    try {

      if (topic.kind === "new") {
        if (!bot) throw new Error("这个话题没有可回复的 bot。");
        const reservedId = newUuid();
        if (!await reserve(reservedId, true)) return;
        agentId = await startChat(this.host, this.relay, bot, {
          agentId: reservedId, clientMessageId: messageId,
          prompt: text,
          title: `${platformLabel(conversation.platform)} · ${foldText(text, 40)}`,
          labels: {
            [CHANNEL_LABEL]: conversation.platform,
            [CHANNEL_TARGET_LABEL]: targetKey(conversation.targetKind, conversation.targetId || bot.id),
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
        const task = thread.taskId ? (await listGroupTasks(room.id)).find((entry) => entry.id === thread.taskId && (!entry.threadId || entry.threadId === thread.id)) ?? null : null;
        const taskMember = thread.taskId ? thread.members.find((member) => values.bots.some((entry) => entry.id === member.botId && !entry.archived)) : null;
        const roomLead = thread.taskId ? (taskMember ? values.bots.find((entry) => entry.id === taskMember.botId) ?? null : null) : pickRoomBot(values, room);
        if (!roomLead) throw new Error("这个群聊没有可回复的 bot。");

        const memberBots = room.members.flatMap((member) => {
          if (thread.taskId && !thread.members.some((entry) => entry.botId === member.botId)) return [];
          const memberBot = values.bots.find((entry) => entry.id === member.botId && !entry.archived);
          return memberBot ? [memberBot] : [];
        });
        const userText = message.userText ?? message.text;
        const hasQuote = Boolean(message.quote || message.quoteId);
        const everyone = mentionsEveryone(userText);
        const mentioned = everyone
          ? memberBots.map((entry) => entry.id)
          : mentionedBotIds(userText, memberBots.map((entry) => ({ botId: entry.id, name: entry.name })), { includeEveryone: false });
        const eligible = isRoomRouteEligible({
          hasContent: message.text.trim().length > 0 || (message.images?.length ?? 0) > 0,
          mentioned: mentioned.length > 0,
          everyone,
          taskTopic: !!thread.taskId,
          retry: false,
          fixedTargets: false,
          peerOrInternal: false,
        });
        let routed = roomLead;
        let routedFallback = false;
        let jevRouted = false;
        let jevDebugTraceId: string | null = null;
        if (eligible) {
          if (await this.replies.accepted(conversation.platform, conversation.account, conversation.externalChatId, messageId)) return;
          const localServerId = await this.host.localServerId();
          const routable = memberBots.filter((entry) => !entry.hostId || entry.hostId === localServerId);
          const previousHandlerId = topic.botId && routable.some((entry) => entry.id === topic.botId) ? topic.botId : null;
          const mode = await jevRoutingMode();
          let followUp: Awaited<ReturnType<typeof loadTopicFollowUpState>> | null = null;
          if (mode === "jev" && routable.length && isRoomFollowUp(userText, hasQuote)) {
            followUp = await loadTopicFollowUpState(
              this.host, room, thread, routable.map((entry) => ({ botId: entry.id })),
              { botId: topic.botId ?? null, agentId: topic.agentId ?? null },
            ).catch(() => null);
          }
          const quotedBotId = hasQuote ? quotedBotIdFromText(message.quote, routable) ?? undefined : undefined;
          const plan = planRoomRoute({
            mode,
            candidates: routable.map((entry) => ({ botId: entry.id, role: entry.title, duty: entry.description })),
            ownerId: roomLead.id,
            eligible,
            text: userText,
            hasQuote,
            lastHandlerId: previousHandlerId,
            quotedBotId,
            pendingDeliveryBotId: followUp?.unansweredDeliveryBotId ?? null,
            lastReplyBotId: followUp?.lastReplyBotId ?? null,
          });
          if (plan?.kind === "direct") {
            routed = routable.find((entry) => entry.id === plan.botId) ?? roomLead;
          } else if (plan?.kind === "jev") {
            const decision = await routeWithJev(
              this.host,
              { roomId: room.id, threadId: thread.id, text: userText, hasQuote },
              undefined,
              {
                loadHistory: ({ room: currentRoom, thread: currentThread, candidates }) =>
                  loadTopicJevHistory(this.host, currentRoom, currentThread, candidates, {
                    botId: topic.botId ?? null,
                    agentId: topic.agentId ?? null,
                  }),
              },
            );
            if (decision.traceId) jevDebugTraceId = decision.traceId;
            const chosen = decision.ok ? routable.find((entry) => entry.id === decision.botId) : null;
            if (chosen && chosen.id !== roomLead.id) jevRouted = true;
            routed = chosen ?? roomLead;
          }
          routedFallback = routed.id !== roomLead.id;
        }
        if (routedFallback) {
          const target = await probeRoomAgent(this.host, room, thread, routed.id);
          if (target.state === "invalid") {
            const owner = await probeRoomAgent(this.host, room, thread, roomLead.id);
            if (owner.state === "invalid" || owner.state === "unknown") throw new Error("这个话题里的 bot 会话暂不可用，请稍后重试。");
            routed = roomLead;
          } else if (target.state === "unknown") {
            throw new Error("这个话题里的 bot 会话暂时无法确认，请稍后重试。");
          }
        }
        const recipients = mentioned.length ? memberBots.filter((entry) => mentioned.includes(entry.id)) : [routed];
        const primary = mentioned.length ? (recipients.find((entry) => entry.id === roomLead.id) ?? recipients[0]!) : routed;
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
            task: task ? { title: task.title, brief: task.brief } : null,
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
                if (routedFallback || jevRouted) throw new Error("这个话题里的 bot 会话暂不可用，请稍后重试。");
                await writeChannelConversation({ ...conversation, selected: null });
                await this.showCurrentTopics(bot, values, message, { ...conversation, selected: null }, "这个话题里的 bot 会话已归档或不存在，请重新选择。", topic.roomId ?? undefined);
                return;
              }
              recipientAgentId = null;
            }
          }
          const targetId = recipientAgentId ?? newUuid();
          if (!await reserve(targetId, recipient.id === primary.id, recipient.name, "room:" + recipient.id)) {
            // A platform retry can have unsent secondary members.
            if (recipient.id === primary.id) primaryAgentId = recipientAgentId ?? topic.agentId;
            continue;
          }
          if (!recipientAgentId) {
            recipientAgentId = await startChat(this.host, this.relay, recipient, {
              agentId: targetId, clientMessageId: messageId,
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
            await paseo.agents.ref(recipientAgentId).send(prompt, queuedDelivery(messageId, { images }));
          }
          if (recipient.id === primary.id) primaryAgentId = recipientAgentId;
          if (jevDebugTraceId && recipient.id === primary.id) {
            void this.confirmJevDebugExternal(jevDebugTraceId, room.id, thread.id, conversation, binding, messageId, recipient.id)
              .catch(() => {});
          }
          await this.subscribe(conversation, topic, recipientAgentId);
        }
        if (!primaryAgentId) return;
        agentId = primaryAgentId;
        const topicsChanged = conversation.topics.some((entry) =>
          entry.kind === "room" && entry.roomId === room.id && entry.threadId === thread.id &&
          (entry.botId !== primary.id || entry.agentId !== primaryAgentId),
        );
        if (topic.agentId !== primaryAgentId || topic.botId !== primary.id || topicsChanged) {
          await writeChannelConversation({
            ...conversation,
            selected: { ...topic, agentId: primaryAgentId, botId: primary.id },
            topics: conversation.topics.map((entry) =>
              entry.kind === "room" && entry.roomId === room.id && entry.threadId === thread.id
                ? { ...entry, botId: primary.id, agentId: primaryAgentId }
                : entry,
            ),
          });
        }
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
        if (!await reserve(agentId, true)) return;
        await paseo.agents.ref(agentId).send(text, queuedDelivery(messageId, { images }));
        await this.subscribe(conversation, topic, agentId);
      }

      if (!primaryRoute) return;
      const result = await paseo.agents.ref(primaryRoute.agentId).waitForFinish(WAIT_MS).catch(() => null);
      if (result?.status === "idle" && await this.replies.complete(primaryRoute, (body) => message.reply(body))) return;
      await message.reply(result?.status === "permission"
        ? "需要先在 Paseo 里处理权限确认，然后我会继续。"
        : "还在处理中，完成后可在 Paseo 的 Bot Chat 里查看。");
    } finally {
      if (primaryRoute) this.replies.release(primaryRoute);
    }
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
  };
}

function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, CONNECT_SETTLE_MS));
}
