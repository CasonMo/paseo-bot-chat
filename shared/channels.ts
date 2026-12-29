import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { redactSecrets } from "./activity";

/** Credentials and bindings for talking to Bot Chat from WeCom, Feishu, or Telegram. */

export const CHANNEL_LABEL = "paseo-bot-chat.channel";
export const CHANNEL_TARGET_LABEL = "paseo-bot-chat.channel-target";
export const CHANNEL_CONVERSATION_LABEL = "paseo-bot-chat.channel-conversation";

export const ChannelTargetKindSchema = z.enum(["bot", "room", "global"]);
export type ChannelTargetKind = z.infer<typeof ChannelTargetKindSchema>;

export const ChannelPlatformSchema = z.enum(["wecom", "feishu", "telegram"]);
export type ChannelPlatform = z.infer<typeof ChannelPlatformSchema>;

/** One optional button on an external notification card. */
export const ExternalButtonSchema = z.object({
  text: z.string().trim().min(1).max(20),
  action: z.string().trim().min(1).max(500).describe("Opaque action returned to the bot on click; never include secrets."),
});
export type ExternalButton = z.infer<typeof ExternalButtonSchema>;

export const WecomChannelConfigSchema = z.object({
  botId: z.string().min(1).max(200),
  secret: z.string().min(1).max(4096),
});
export type WecomChannelConfig = z.infer<typeof WecomChannelConfigSchema>;

export const FeishuChannelConfigSchema = z.object({
  appId: z.string().min(1).max(200),
  appSecret: z.string().min(1).max(4096),
});
export type FeishuChannelConfig = z.infer<typeof FeishuChannelConfigSchema>;

export const TelegramAccessSchema = z.array(z.string().regex(/^(?:-[1-9][0-9]{0,15}:)?[1-9][0-9]{0,15}$/)).max(100);
export const ExternalLocaleSchema = z.enum(["en", "zh", "pt"]);

export const TelegramChannelConfigSchema = z.object({
  token: z.string().min(1).max(4096),
  account: z.string().min(1).max(200).optional(),
  access: TelegramAccessSchema.default([]),
  revision: z.string().uuid().optional(),
  offset: z.number().int().nonnegative().optional(),
});
export type TelegramChannelConfig = z.infer<typeof TelegramChannelConfigSchema>;

/** One external account bound to one bot or one room. */
export const ChannelBindingSchema = z.object({
  targetKind: ChannelTargetKindSchema,
  targetId: z.string().min(1).max(200),
  wecom: WecomChannelConfigSchema.nullable().default(null),
  feishu: FeishuChannelConfigSchema.nullable().default(null),
  telegram: TelegramChannelConfigSchema.nullable().default(null),
});
export type ChannelBinding = z.infer<typeof ChannelBindingSchema>;

export const ChannelStateSchema = z.enum(["off", "connecting", "connected", "error"]);
export type ChannelState = z.infer<typeof ChannelStateSchema>;

/** Never contains a secret: only the public account id and connection state. */
export const ChannelPlatformStatusSchema = z.object({
  configured: z.boolean(),
  state: ChannelStateSchema,
  account: z.string().nullable(),
  error: z.string().nullable(),
});
export type ChannelPlatformStatus = z.infer<typeof ChannelPlatformStatusSchema>;

export const ChannelStatusSchema = z.object({
  targetKind: ChannelTargetKindSchema,
  targetId: z.string(),
  wecom: ChannelPlatformStatusSchema,
  feishu: ChannelPlatformStatusSchema,
  telegram: ChannelPlatformStatusSchema.extend({ accessCount: z.number().int().optional(), conflict: z.boolean().optional() }),
});
export type ChannelStatus = z.infer<typeof ChannelStatusSchema>;

/** A Paseo chat or room topic the external conversation can talk to. */
export const ChannelTopicSchema = z.object({
  id: z.string().min(1).max(500),
  label: z.string().transform((label) => redactSecrets(label).slice(0, 300).replace(/[\uD800-\uDBFF]$/, "")),
  kind: z.enum(["chat", "room", "new"]),
  botId: z.string().nullable().default(null),
  agentId: z.string().nullable().default(null),
  roomId: z.string().nullable().default(null),
  threadId: z.string().nullable().default(null),
});
export type ChannelTopic = z.infer<typeof ChannelTopicSchema>;

export type ChannelCommand =
  | { kind: "none" }
  | { kind: "list" }
  | { kind: "select"; index: number }
  | { kind: "chats"; index?: number }
  | { kind: "bots"; index?: number }
  | { kind: "current" }
  | { kind: "help" }
  | { kind: "new" };

const LIST_COMMANDS = new Set(["topics", "topic", "t", "话题", "话题列表", "切换话题"]);
const CHAT_COMMANDS = new Set(["chats", "chat", "群聊", "房间"]);
const BOT_COMMANDS = new Set(["bots", "bot", "机器人"]);
const CURRENT_COMMANDS = new Set(["current", "当前", "当前话题"]);
const HELP_COMMANDS = new Set(["help", "帮助", "?"]);
const NEW_COMMANDS = new Set(["new", "新会话", "新聊天"]);

/**
 * `/话题` lists, `/话题 2` selects, `/当前` shows the selection, `/new` starts
 * a new private chat. `/topic` and `/t` are aliases. Anything else is a normal
 * message for the selected topic.
 */
export function parseChannelCommand(text: string): ChannelCommand {
  // WeCom group messages can arrive as "@AdminBot /话题"; Feishu strips the
  // mention key before this, but WeCom includes the visible name.
  const normalized = text.trim().replace(/^@[^\s/]+\s+/, "");
  const match = /^[/／]([^\s]+)(?:\s+(.*))?$/s.exec(normalized);
  if (!match) return { kind: "none" };
  const command = match[1]!.toLocaleLowerCase();
  const rest = (match[2] ?? "").trim();
  if (HELP_COMMANDS.has(command)) return { kind: "help" };
  if (CURRENT_COMMANDS.has(command)) return { kind: "current" };
  if (NEW_COMMANDS.has(command)) return { kind: "new" };
  if (CHAT_COMMANDS.has(command)) {
    if (!rest) return { kind: "chats" };
    return /^\d+$/.test(rest) && Number(rest) > 0 ? { kind: "chats", index: Number(rest) } : { kind: "chats" };
  }
  if (BOT_COMMANDS.has(command)) {
    if (!rest) return { kind: "bots" };
    return /^\d+$/.test(rest) && Number(rest) > 0 ? { kind: "bots", index: Number(rest) } : { kind: "bots" };
  }
  if (!LIST_COMMANDS.has(command)) return { kind: "none" };
  if (!rest) return { kind: "list" };
  if (/^\d+$/.test(rest)) {
    const index = Number(rest);
    return index > 0 ? { kind: "select", index } : { kind: "none" };
  }
  return { kind: "list" };
}

const TargetInput = z.object({
  targetKind: ChannelTargetKindSchema,
  targetId: z.string().min(1).max(200),
});

const WecomInputSchema = z.object({
  botId: z.string().min(1).max(200),
  /** Blank keeps the saved secret; required the first time or when the bot id changes. */
  secret: z.string().max(4096).optional(),
});

const FeishuInputSchema = z.object({
  appId: z.string().min(1).max(200),
  /** Blank keeps the saved secret; required the first time or when the app id changes. */
  appSecret: z.string().max(4096).optional(),
});

const TelegramInputSchema = z.object({
  /** Blank keeps the saved token; required the first time. */
  token: z.string().trim().max(4096).regex(/^[0-9]+:[A-Za-z0-9_-]+$/, "Invalid Telegram token.").optional(),
  access: TelegramAccessSchema.optional(),
});

/** `undefined` leaves a platform unchanged; `null` removes it. */
export const channelSaveRpc = defineRpc({
  name: "bots.channels.save",
  input: TargetInput.extend({
    wecom: WecomInputSchema.nullable().optional(),
    feishu: FeishuInputSchema.nullable().optional(),
    telegram: TelegramInputSchema.nullable().optional(),
    locale: ExternalLocaleSchema.optional(),
  }).refine((value) => !value.telegram || (value.targetKind === "global" && value.targetId === "global"), "Telegram requires the global binding."),
  output: ChannelStatusSchema,
});

export const channelRemoveRpc = defineRpc({
  name: "bots.channels.remove",
  input: TargetInput.extend({ platform: ChannelPlatformSchema }),
  output: ChannelStatusSchema,
});

/** Restarts the bound account and reports its current connection state. */
export const channelTestRpc = defineRpc({
  name: "bots.channels.test",
  input: TargetInput.extend({ platform: ChannelPlatformSchema }),
  output: ChannelStatusSchema,
});

export const channelStatusRpc = defineRpc({
  name: "bots.channels.status",
  input: z.object({}),
  output: z.object({ bindings: z.array(ChannelStatusSchema), locale: ExternalLocaleSchema.optional() }),
});

export const EMPTY_CHANNEL_STATUS: ChannelPlatformStatus = {
  configured: false,
  state: "off",
  account: null,
  error: null,
};

/** Feishu app ids are public and have a fixed shape; reject typos before opening a socket. */
export function validFeishuAppId(appId: string): boolean {
  return /^cli_[0-9a-fA-F]{16}$/.test(appId);
}
