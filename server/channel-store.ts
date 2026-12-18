import { join } from "node:path";
import { z } from "zod";
import {
  ChannelBindingSchema,
  ChannelPlatformSchema,
  ChannelTargetKindSchema,
  ChannelTopicSchema,
  validFeishuAppId,
  type ChannelBinding,
  type ChannelPlatform,
  type ChannelStatus,
  type ChannelTargetKind,
  type ChannelTopic,
} from "../shared/channels";
import { pluginDataPath } from "./bot-home";
import { atomicWrite, readRegularText } from "./files";

// External bot credentials must never enter bots.json: that document is shown
// in settings, exported with teams and may travel in bug reports. This file is
// always written 0600 and only the server reads it.
const FILE_LIMIT = 8_000_000;
const MAX_CONVERSATIONS = 500;

const ConversationSchema = z.object({
  key: z.string(),
  botId: z.string(),
  platform: ChannelPlatformSchema,
  account: z.string(),
  targetKind: ChannelTargetKindSchema.default("bot"),
  targetId: z.string().default(""),
  externalChatId: z.string(),
  scope: z.object({ kind: z.enum(["chat", "bot"]), id: z.string(), label: z.string() }).nullable().default(null),
  scopeOptions: z.array(z.object({ kind: z.enum(["chat", "bot"]), id: z.string(), label: z.string() })).default([]),
  menuKind: z.enum(["chats", "bots", "topics"]).nullable().default(null),
  menuPage: z.number().int().nonnegative().default(0),
  selected: ChannelTopicSchema.nullable().default(null),
  topics: z.array(ChannelTopicSchema).default([]),
  menuAt: z.string().nullable().default(null),
  updatedAt: z.string(),
});
export type ChannelConversation = z.infer<typeof ConversationSchema>;

const SubscriptionSchema = z.object({
  agentId: z.string(),
  key: z.string(),
  platform: ChannelPlatformSchema,
  account: z.string(),
  targetKind: ChannelTargetKindSchema,
  targetId: z.string(),
  externalChatId: z.string(),
  label: z.string(),
  updatedAt: z.string(),
});
export type ChannelSubscription = z.infer<typeof SubscriptionSchema>;

const StoreSchema = z.object({
  bindings: z.array(ChannelBindingSchema).default([]),
  conversations: z.array(ConversationSchema).default([]),
  subscriptions: z.array(SubscriptionSchema).default([]),
});
type Store = z.infer<typeof StoreSchema>;

function storePath(): string {
  return join(pluginDataPath(), "channels.json");
}

async function load(): Promise<Store> {
  const text = await readRegularText(storePath(), FILE_LIMIT);
  if (text === null) return { bindings: [], conversations: [], subscriptions: [] };
  try {
    return StoreSchema.parse(JSON.parse(text));
  } catch (error) {
    throw new Error("Couldn't read the external chat settings. The existing file was kept intact.", { cause: error });
  }
}

let pending: Promise<unknown> = Promise.resolve();

function update<T>(change: (store: Store) => { store: Store; result: T }): Promise<T> {
  const run = async () => {
    const { store, result } = change(await load());
    await atomicWrite(storePath(), JSON.stringify(store, null, 2));
    return result;
  };
  const next = pending.then(run);
  pending = next.catch(() => {});
  return next;
}

export async function listChannelBindings(): Promise<ChannelBinding[]> {
  return (await load()).bindings;
}

/**
 * The installation used to bind a different external robot per bot or room.
 * Collapse those bindings into one global WeCom, Feishu, and Telegram account;
 * existing conversations keep their selected topic and move to the global key.
 */
export async function migrateLegacyChannels(): Promise<void> {
  const current = await load();
  const global = current.bindings.find((binding) => binding.targetKind === "global");
  const legacy = current.bindings.filter((binding) => binding.targetKind !== "global");
  if (!legacy.length) return;
  const wecom = global?.wecom ?? legacy.find((binding) => binding.wecom)?.wecom ?? null;
  const feishu = global?.feishu ?? legacy.find((binding) => binding.feishu)?.feishu ?? null;
  const telegram = global?.telegram ?? legacy.find((binding) => binding.telegram)?.telegram ?? null;
  const conversationBot = new Map(current.conversations.map((entry) => [entry.key, entry.botId]));
  const conversations = current.conversations.map((entry) => {
    if (entry.targetKind === "global") return entry;
    const oldBot = conversationBot.get(entry.key) ?? entry.botId;
    const selected = entry.selected ? { ...entry.selected, botId: entry.selected.botId ?? (entry.selected.kind === "chat" ? oldBot : null) } : null;
    const scope = selected?.kind === "chat"
      ? { kind: "bot" as const, id: selected.botId ?? oldBot, label: selected.label }
      : selected?.kind === "room"
        ? { kind: "chat" as const, id: selected.roomId ?? "", label: selected.label }
        : null;
    return {
      ...entry,
      key: `${entry.platform}:${entry.account}:global:global:${entry.externalChatId}`,
      botId: "global",
      targetKind: "global" as const,
      targetId: "global",
      scope,
      scopeOptions: [],
      menuKind: null,
      menuPage: 0,
      selected,
      topics: entry.topics.map((topic) => ({ ...topic, botId: topic.botId ?? (topic.kind === "chat" ? oldBot : null) })),
    };
  });
  const subscriptions = current.subscriptions.map((entry) => {
    const oldBot = conversationBot.get(entry.key) ?? entry.agentId;
    return {
      ...entry,
      key: entry.targetKind === "global" ? entry.key : `${entry.platform}:${entry.account}:global:global:${entry.externalChatId}`,
      targetKind: "global" as const,
      targetId: "global",
    };
  });
  await update((store) => ({
    store: {
      ...store,
      bindings: [{ targetKind: "global", targetId: "global", wecom, feishu, telegram }],
      conversations,
      subscriptions,
    },
    result: undefined,
  }));
}

export interface SaveChannelInput {
  targetKind: ChannelTargetKind;
  targetId: string;
  /** Undefined keeps the saved platform; null removes it. */
  wecom?: { botId: string; secret?: string } | null;
  feishu?: { appId: string; appSecret?: string } | null;
  telegram?: { token?: string; account?: string } | null;
}

function bindingKey(kind: ChannelTargetKind, id: string): string {
  return `${kind}:${id}`;
}

function ensureUnique(bindings: ChannelBinding[], binding: ChannelBinding, self: string): void {
  for (const other of bindings) {
    if (bindingKey(other.targetKind, other.targetId) === self) continue;
    if (binding.targetKind === "global" && other.targetKind !== "global") continue;
    if (binding.wecom && other.wecom?.botId === binding.wecom.botId) {
      throw new Error(`This WeCom bot is already bound to ${other.targetKind} ${other.targetId}. One WeCom bot can only run one connection.`);
    }
    if (binding.feishu && other.feishu?.appId === binding.feishu.appId) {
      throw new Error(`This Feishu app is already bound to ${other.targetKind} ${other.targetId}. One Feishu app can only run one connection.`);
    }
    if (binding.telegram && other.telegram) {
      const sameToken = other.telegram.token === binding.telegram.token;
      const sameAccount = Boolean(
        binding.telegram.account
        && other.telegram.account
        && other.telegram.account.toLocaleLowerCase() === binding.telegram.account.toLocaleLowerCase(),
      );
      if (sameToken || sameAccount) {
        throw new Error(`This Telegram bot is already bound to ${other.targetKind} ${other.targetId}. One Telegram bot can only run one connection.`);
      }
    }
  }
}

export async function saveChannelBinding(input: SaveChannelInput): Promise<void> {
  return update((store) => {
    const key = bindingKey(input.targetKind, input.targetId);
    const current = store.bindings.find((entry) => bindingKey(entry.targetKind, entry.targetId) === key);
    let wecom = current?.wecom ?? null;
    let feishu = current?.feishu ?? null;
    let telegram = current?.telegram ?? null;

    if (input.wecom !== undefined) {
      if (input.wecom === null) {
        wecom = null;
      } else {
        const botId = input.wecom.botId.trim();
        if (!botId) throw new Error("Enter the WeCom bot id.");
        const secret = input.wecom.secret?.trim() || (current?.wecom?.botId === botId ? current.wecom.secret : "");
        if (!secret) throw new Error("Enter the WeCom bot secret.");
        wecom = { botId, secret };
      }
    }

    if (input.feishu !== undefined) {
      if (input.feishu === null) {
        feishu = null;
      } else {
        const appId = input.feishu.appId.trim();
        if (!validFeishuAppId(appId)) throw new Error("Feishu app ids look like cli_ followed by 16 hexadecimal characters.");
        const appSecret = input.feishu.appSecret?.trim() || (current?.feishu?.appId === appId ? current.feishu.appSecret : "");
        if (!appSecret) throw new Error("Enter the Feishu app secret.");
        feishu = { appId, appSecret };
      }
    }

    if (input.telegram !== undefined) {
      if (input.telegram === null) {
        telegram = null;
      } else if (input.telegram.token !== undefined) {
        const token = input.telegram.token.trim();
        if (!token) throw new Error("Enter the Telegram bot token.");
        telegram = {
          token,
          ...(input.telegram.account ? { account: input.telegram.account } : {}),
        };
      } else {
        if (!current?.telegram?.token) throw new Error("Enter the Telegram bot token.");
        telegram = input.telegram.account
          ? { token: current.telegram.token, account: input.telegram.account }
          : current.telegram;
      }
    }

    const next: ChannelBinding = { targetKind: input.targetKind, targetId: input.targetId, wecom, feishu, telegram };
    ensureUnique(store.bindings, next, key);
    const bindings = store.bindings.filter((entry) =>
      bindingKey(entry.targetKind, entry.targetId) !== key
      && (input.targetKind !== "global" || entry.targetKind === "global"),
    );
    if (wecom || feishu || telegram) bindings.push(next);
    const telegramBotChanged = Boolean(
      current?.telegram
      && (
        !telegram
        || (current.telegram.account && telegram.account
          ? current.telegram.account.toLocaleLowerCase() !== telegram.account.toLocaleLowerCase()
          : telegram.token !== current.telegram.token)
      ),
    );
    const subscriptions = store.subscriptions.filter((entry) => {
      if (entry.targetKind !== input.targetKind || entry.targetId !== input.targetId) return true;
      if (entry.platform === "wecom" && current?.wecom && wecom?.botId !== current.wecom.botId) return false;
      if (entry.platform === "feishu" && current?.feishu && feishu?.appId !== current.feishu.appId) return false;
      if (entry.platform === "telegram" && telegramBotChanged) {
        if (!current?.telegram?.account) return false;
        return entry.account.toLocaleLowerCase() !== current.telegram.account.toLocaleLowerCase();
      }
      return true;
    });
    return { store: { ...store, bindings, subscriptions }, result: undefined };
  });
}

export function removeChannelBinding(kind: ChannelTargetKind, targetId: string, platform: ChannelPlatform): Promise<void> {
  return update((store) => {
    const key = bindingKey(kind, targetId);
    const current = store.bindings.find((entry) => bindingKey(entry.targetKind, entry.targetId) === key);
    if (!current) return { store, result: undefined };
    const next: ChannelBinding = { ...current, [platform]: null };
    const hasAny = Boolean(next.wecom || next.feishu || next.telegram);
    const bindings = store.bindings.filter((entry) => bindingKey(entry.targetKind, entry.targetId) !== key);
    const subscriptions = store.subscriptions.filter((entry) => {
      if (entry.targetKind !== kind || entry.targetId !== targetId) return true;
      if (!hasAny) return false;
      return entry.platform !== platform;
    });
    if (hasAny) bindings.push(next);
    const conversations = !hasAny
      ? store.conversations.filter((entry) => entry.targetKind !== kind || entry.targetId !== targetId)
      : store.conversations;
    return { store: { ...store, bindings, subscriptions, conversations }, result: undefined };
  });
}

export async function readChannelConversation(key: string): Promise<ChannelConversation | null> {
  return (await load()).conversations.find((entry) => entry.key === key) ?? null;
}

export async function listChannelConversations(): Promise<ChannelConversation[]> {
  return (await load()).conversations;
}

export function writeChannelConversation(conversation: ChannelConversation): Promise<void> {
  return update((store) => {
    const conversations = store.conversations.filter((entry) => entry.key !== conversation.key);
    conversations.push({ ...conversation, updatedAt: new Date().toISOString() });
    return { store: { ...store, conversations: conversations.slice(-MAX_CONVERSATIONS) }, result: undefined };
  });
}

export function recordChannelSubscription(subscription: Omit<ChannelSubscription, "updatedAt">): Promise<void> {
  return update((store) => {
    const rest = store.subscriptions.filter((entry) => entry.key !== subscription.key || entry.agentId !== subscription.agentId);
    rest.push({ ...subscription, updatedAt: new Date().toISOString() });
    return { store: { ...store, subscriptions: rest.slice(-MAX_CONVERSATIONS) }, result: undefined };
  });
}

export async function channelSubscriptionsForAgent(agentId: string): Promise<ChannelSubscription[]> {
  return (await load()).subscriptions.filter((entry) => entry.agentId === agentId);
}

/** Status entries for every configured binding; secrets stay on this side. */
export async function redactedChannelStatuses(
  runtime: (platform: ChannelPlatform, account: string, targetKey: string) => { state: ChannelStatus["wecom"]["state"]; error: string | null; account?: string | null },
): Promise<ChannelStatus[]> {
  const bindings = await listChannelBindings();
  return bindings.map((binding) => {
    const key = bindingKey(binding.targetKind, binding.targetId);
    const wecom = binding.wecom
      ? { configured: true, account: binding.wecom.botId, ...runtime("wecom", binding.wecom.botId, key) }
      : { configured: false, state: "off" as const, account: null, error: null };
    const feishu = binding.feishu
      ? { configured: true, account: binding.feishu.appId, ...runtime("feishu", binding.feishu.appId, key) }
      : { configured: false, state: "off" as const, account: null, error: null };
    const telegramRuntime = binding.telegram ? runtime("telegram", binding.telegram.account ?? "", key) : null;
    const telegram = binding.telegram
      ? {
          configured: true,
          state: telegramRuntime!.state,
          error: telegramRuntime!.error,
          account: telegramRuntime!.account !== undefined ? telegramRuntime!.account : (binding.telegram.account ?? null),
        }
      : { configured: false, state: "off" as const, account: null, error: null };
    return { targetKind: binding.targetKind, targetId: binding.targetId, wecom, feishu, telegram };
  });
}
