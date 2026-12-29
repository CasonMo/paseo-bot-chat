import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import {
  ChannelBindingSchema,
  ExternalLocaleSchema,
  TelegramAccessSchema,
  ChannelPlatformSchema,
  ChannelTargetKindSchema,
  ChannelTopicSchema,
  validFeishuAppId,
  type ChannelBinding,
  type ChannelPlatform,
  type ChannelStatus,
  type ChannelTargetKind,
} from "../shared/channels";
import { pluginDataPath } from "./bot-home";
import { jsonStore } from "./json-store";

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
  revision: z.string().uuid().optional(),
  scope: z.object({ kind: z.enum(["chat", "bot"]), id: z.string(), label: z.string() }).nullable().default(null),
  scopeOptions: z.array(z.object({ kind: z.enum(["chat", "bot"]), id: z.string(), label: z.string() })).default([]),
  menuKind: z.enum(["chats", "bots", "topics"]).nullable().default(null),
  menuPage: z.number().int().nonnegative().default(0),
  selected: ChannelTopicSchema.nullable().default(null),
  topics: z.array(ChannelTopicSchema).default([]),
  menuAt: z.string().nullable().default(null),
  menuUpdate: z.string().optional(),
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
  revision: z.string().uuid().optional(),
  label: z.string(),
  updatedAt: z.string(),
});
export type ChannelSubscription = z.infer<typeof SubscriptionSchema>;

const StoreSchema = z.object({
  locale: ExternalLocaleSchema.optional(),
  bindings: z.array(ChannelBindingSchema).default([]),
  conversations: z.array(ConversationSchema).default([]),
  subscriptions: z.array(SubscriptionSchema).default([]),
});
type Store = z.infer<typeof StoreSchema>;

function storePath(): string {
  return join(pluginDataPath(), "channels.json");
}

const channels = jsonStore<Store>(
  storePath, FILE_LIMIT, StoreSchema.parse,
  () => ({ bindings: [], conversations: [], subscriptions: [] }),
  "the external chat settings",
);
const load = channels.read;

function update<T>(change: (store: Store) => { store: Store; result: T }): Promise<T> {
  return channels.update((current) => {
    const { store, result } = change(current);
    return { next: StoreSchema.parse(store), result };
  });
}

export async function channelLocale() {
  return (await load()).locale;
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
  await channels.update((current) => {
    const global = current.bindings.find((binding) => binding.targetKind === "global");
    const legacy = current.bindings.filter((binding) => binding.targetKind !== "global");
    const telegramBindings = current.bindings.filter((binding) => binding.telegram);
    const conflict = telegramBindings.length > 1;
    if (!conflict && !legacy.length && !telegramBindings.some((binding) => binding.targetId !== "global" || !binding.telegram?.revision)) return { result: undefined };
    const wecom = global?.wecom ?? legacy.find((binding) => binding.wecom)?.wecom ?? null;
    const feishu = global?.feishu ?? legacy.find((binding) => binding.feishu)?.feishu ?? null;
    const previous = conflict ? null : telegramBindings[0]?.telegram;
    const telegram = previous ? { ...previous, revision: previous.revision ?? randomUUID() } : null;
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
    const subscriptions = current.subscriptions.map((entry) => ({
      ...entry,
      key: entry.targetKind === "global" ? entry.key : `${entry.platform}:${entry.account}:global:global:${entry.externalChatId}`,
      targetKind: "global" as const,
      targetId: "global",
    }));
    const bindings: ChannelBinding[] = [{ targetKind: "global", targetId: "global", wecom, feishu, telegram }];
    if (conflict) {
      for (const [index, entry] of telegramBindings.entries()) {
        bindings.push({ targetKind: "bot", targetId: "telegram-conflict-" + index, telegram: entry.telegram, wecom: null, feishu: null });
      }
    }
    return { next: StoreSchema.parse({ ...current, bindings, conversations, subscriptions }), result: undefined };
  });
}

export interface SaveChannelInput {
  targetKind: ChannelTargetKind;
  targetId: string;
  /** Undefined keeps the saved platform; null removes it. */
  wecom?: { botId: string; secret?: string } | null;
  feishu?: { appId: string; appSecret?: string } | null;
  telegram?: { token?: string; account?: string; access?: string[] } | null;
  locale?: z.infer<typeof ExternalLocaleSchema>;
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
    if (binding.telegram && other.telegram) throw new Error("Telegram requires one global binding.");
  }
}

export async function saveChannelBinding(input: SaveChannelInput): Promise<void> {
  if (input.telegram && (input.targetKind !== "global" || input.targetId !== "global")) throw new Error("Telegram requires the global binding.");
  return update((store) => {
    const conflict = store.bindings.filter((entry) => entry.telegram).length > 1;
    if (conflict && input.telegram !== undefined) throw new Error("Remove conflicting Telegram bindings first.");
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

    if (input.telegram === null) {
      telegram = null;
    } else if (input.telegram) {
      const token = input.telegram.token?.trim() ?? telegram?.token;
      if (!token) throw new Error("Enter the Telegram bot token.");
      const sameToken = token === telegram?.token;
      const account = input.telegram.account ?? (sameToken ? telegram?.account : undefined);
      const access = TelegramAccessSchema.parse(input.telegram.access ?? (sameToken ? telegram?.access : []));
      const approved = [...new Set(access)].sort();
      const unchanged = sameToken && approved.join(",") === telegram?.access.join(",");
      telegram = { token, account, access: approved, offset: sameToken ? telegram?.offset : undefined, revision: unchanged && telegram?.revision ? telegram.revision : randomUUID() };
    }

    const next: ChannelBinding = { targetKind: input.targetKind, targetId: input.targetId, wecom, feishu, telegram };
    ensureUnique(store.bindings, next, key);
    const bindings = store.bindings.filter((entry) =>
      bindingKey(entry.targetKind, entry.targetId) !== key
      && (input.targetKind !== "global" || entry.targetKind === "global" || (conflict && !!entry.telegram)),
    );
    if (wecom || feishu || telegram || (conflict && input.targetKind === "global")) bindings.push(next);
    const resetTelegram = current?.telegram?.revision !== telegram?.revision;
    const keep = (entry: ChannelConversation | ChannelSubscription) => {
      if (entry.targetKind !== input.targetKind || entry.targetId !== input.targetId) return true;
      if (entry.platform === "wecom" && current?.wecom && wecom?.botId !== current.wecom.botId) return false;
      if (entry.platform === "feishu" && current?.feishu && feishu?.appId !== current.feishu.appId) return false;
      return entry.platform !== "telegram" || !resetTelegram;
    };
    const subscriptions = store.subscriptions.filter(keep);
    const conversations = store.conversations.filter(keep);
    return { store: { ...store, locale: input.locale ?? store.locale, bindings, subscriptions, conversations }, result: undefined };
  });
}

export function removeChannelBinding(kind: ChannelTargetKind, targetId: string, platform: ChannelPlatform): Promise<void> {
  return update((store) => {
    if (platform === "telegram" && kind === "global" && targetId === "global") {
      const bindings = store.bindings.map((entry) => ({ ...entry, telegram: null })).filter((entry) => entry.wecom || entry.feishu);
      const conversations = store.conversations.filter((entry) => entry.platform !== "telegram");
      const subscriptions = store.subscriptions.filter((entry) => entry.platform !== "telegram");
      return { store: { ...store, bindings, subscriptions, conversations }, result: undefined };
    }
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
    const conversations = store.conversations.filter((entry) =>
      entry.targetKind !== kind || entry.targetId !== targetId || (hasAny && entry.platform !== platform),
    );
    return { store: { ...store, bindings, subscriptions, conversations }, result: undefined };
  });
}

export async function readChannelConversation(key: string): Promise<ChannelConversation | null> {
  return (await load()).conversations.find((entry) => entry.key === key) ?? null;
}

export async function listChannelConversations(): Promise<ChannelConversation[]> {
  return (await load()).conversations;
}

export async function confirmTelegramOffset(revision: string, offset: number): Promise<void> {
  await channels.update((current) => {
    const telegram = current.bindings.find((binding) => binding.telegram?.revision === revision)?.telegram;
    if (!telegram) throw new Error("Telegram access changed.");
    if ((telegram.offset ?? 0) >= offset) return { result: undefined };
    telegram.offset = z.number().int().nonnegative().parse(offset);
    return { next: current, result: undefined };
  });
}

function checkRevision(store: Store, entry: ChannelConversation | Omit<ChannelSubscription, "updatedAt">) {
  if (entry.revision && !store.bindings.some((binding) => binding.telegram?.revision === entry.revision)) {
    throw new Error("Telegram access changed.");
  }
}

export function writeChannelConversation(conversation: ChannelConversation, subscribeAgent?: string): Promise<void> {
  return update((store) => {
    checkRevision(store, conversation);
    const conversations = store.conversations.filter((entry) => entry.key !== conversation.key);
    conversations.push({ ...conversation, updatedAt: new Date().toISOString() });
    if (subscribeAgent && conversation.selected) {
      const { key, platform, revision, account, targetKind, targetId, externalChatId } = conversation;
      addSubscription(store, { key, platform, revision, account, targetKind, targetId, externalChatId, agentId: subscribeAgent, label: conversation.selected.label });
    }
    return { store: { ...store, conversations: conversations.slice(-MAX_CONVERSATIONS) }, result: undefined };
  });
}

function addSubscription(store: Store, subscription: Omit<ChannelSubscription, "updatedAt">) {
  const rest = store.subscriptions.filter((entry) => entry.key !== subscription.key || entry.agentId !== subscription.agentId);
  rest.push({ ...subscription, updatedAt: new Date().toISOString() });
  store.subscriptions = rest.slice(-MAX_CONVERSATIONS);
}

export function recordChannelSubscription(subscription: Omit<ChannelSubscription, "updatedAt">): Promise<void> {
  return update((store) => {
    checkRevision(store, subscription);
    addSubscription(store, subscription);
    return { store, result: undefined };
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
  const conflict = bindings.filter((entry) => entry.telegram).length > 1;
  return bindings.filter((binding) => !conflict || !binding.telegram).map((binding) => {
    const key = bindingKey(binding.targetKind, binding.targetId);
    const wecom = binding.wecom
      ? { configured: true, account: binding.wecom.botId, ...runtime("wecom", binding.wecom.botId, key) }
      : { configured: false, state: "off" as const, account: null, error: null };
    const feishu = binding.feishu
      ? { configured: true, account: binding.feishu.appId, ...runtime("feishu", binding.feishu.appId, key) }
      : { configured: false, state: "off" as const, account: null, error: null };
    const telegramRuntime = binding.telegram && runtime("telegram", binding.telegram.account ?? "", key);
    const telegram = binding.telegram && telegramRuntime
      ? {
          configured: true,
          accessCount: binding.telegram.access.length,
          state: telegramRuntime.state,
          error: telegramRuntime.error,
          account: telegramRuntime.account ?? binding.telegram.account ?? null,
        }
      : { configured: false, state: "off" as const, account: null, error: null };
    if (conflict && binding.targetKind === "global") {
      return { targetKind: binding.targetKind, targetId: binding.targetId, wecom, feishu,
        telegram: { configured: true, state: "error" as const, account: null, conflict: true, error: null } };
    }
    return { targetKind: binding.targetKind, targetId: binding.targetId, wecom, feishu, telegram };
  });
}
