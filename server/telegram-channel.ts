import { telegramRequest } from "./telegram-network";
import { z } from "zod";
import { t } from "./i18n";
import { randomBytes } from "node:crypto";
import { foldText, redactSecrets } from "../shared/activity";
import { parseChannelCommand, type ChannelState } from "../shared/channels";
import { decodeBotCardAction, type BotCardAction } from "./bot-cards";
import type { ChannelCardAction, ChannelInbound, ChannelMenu } from "./channel-inbound";

const DEFAULT_API_BASE = "https://api.telegram.org";
const DEFAULT_POLL_TIMEOUT_SECONDS = 30;
const DEFAULT_RETRY_DELAY_MS = 2000;
const DEFAULT_CALLBACK_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_CALLBACK_TOKENS = 1000;
const MAX_MESSAGE_LENGTH = 4096;

export interface TelegramChannelOptions {
  access?: readonly string[];
  revision?: string;
  offset?: number;
  confirm?: (offset: number) => Promise<void>;
  pollTimeoutSeconds?: number;
  retryDelayMs?: number;
  now?: () => number;
  callbackTtlMs?: number;
  maxCallbackTokens?: number;
}

const User = z.object({ id: z.number().int().positive(), is_bot: z.boolean().optional(), username: z.string().max(64).optional() });
const Entity = z.object({ type: z.string(), offset: z.number().int().nonnegative(), length: z.number().int().positive() });
const Content = z.object({
  from: User.optional(),
  text: z.string().max(16384).optional(),
  caption: z.string().max(16384).optional(),
});
const Message = Content.extend({
  message_id: z.number().int(),
  chat: z.object({ id: z.number().int(), type: z.enum(["private", "group", "supergroup", "channel"]) }),
  entities: z.array(Entity).max(256).optional(),
  caption_entities: z.array(Entity).max(256).optional(),
  reply_to_message: Content.optional(),
});
const Callback = z.object({
  id: z.string().min(1).max(256),
  from: User,
  message: z.object({ chat: z.object({ id: z.number().int() }), message_id: z.number().int() }).optional(),
  data: z.string().max(64).optional(),
});
const Update = z.object({ update_id: z.number().int(), message: Message.optional(), callback_query: Callback.optional() });
const ApiResponse = z.object({ ok: z.boolean(), result: z.unknown(), error_code: z.number().int().optional() });
type TelegramUser = z.infer<typeof User>;
type TelegramMessage = z.infer<typeof Message>;
type TelegramCallbackQuery = z.infer<typeof Callback>;
type TelegramUpdate = z.infer<typeof Update>;

class TelegramApiError extends Error {
  constructor(
    message: string,
    readonly statusCode?: number,
  ) {
    super(message);
  }
}

export interface TelegramCallbackEntry {
  chatId: string;
  messageId?: number;
  menu: boolean;
  actionKey: string;
  botAction: BotCardAction | null;
  createdAt: number;
}

/**
 * In-memory map from short callback_data tokens (<= 64 bytes) to original card
 * or menu actions. Evicts oldest entries beyond maxEntries and expires after ttlMs.
 */
export class TelegramCallbackStore {
  private readonly entries = new Map<string, TelegramCallbackEntry>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly ttlMs: number = DEFAULT_CALLBACK_TTL_MS,
    private readonly maxEntries: number = DEFAULT_MAX_CALLBACK_TOKENS,
  ) {}

  invalidateMenu(chatId: string): void {
    for (const [token, entry] of this.entries) {
      if (entry.chatId === chatId && entry.menu) this.entries.delete(token);
    }
  }

  register(actionKey: string, chatId: string, menu = false): string {
    const token = `tg_${randomBytes(9).toString("base64url")}`;
    this.entries.set(token, {
      chatId, menu, actionKey,
      botAction: decodeBotCardAction(actionKey),
      createdAt: this.now(),
    });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (!oldest) break;
      this.entries.delete(oldest);
    }
    return token;
  }

  resolve(token: string): TelegramCallbackEntry | null {
    const entry = this.entries.get(token);
    if (!entry) return null;
    if (this.now() - entry.createdAt > this.ttlMs) {
      this.entries.delete(token);
      return null;
    }
    return entry;
  }

  get size(): number {
    return this.entries.size;
  }
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function escapeMarkdownV2Text(text: string): string {
  return text.replace(/([_*[\]()~`>#+\-=|{}.!\\])/g, "\\$1");
}

function escapeMarkdownV2Code(text: string): string {
  return text.replace(/([`\\])/g, "\\$1");
}

function escapeMarkdownV2Url(url: string): string {
  return url.replace(/([)\\])/g, "\\$1");
}

/** Remove ```ui and ```app blocks so widget fences never reach Telegram users. */
export function externalText(raw: string): string {
  const lines = redactSecrets(raw).replace(/\r\n?/g, "\n").split("\n");
  const kept: string[] = [];
  let skipping: { char: string; length: number } | null = null;
  let regular: { char: string; length: number } | null = null;

  for (const line of lines) {
    if (skipping) {
      if (new RegExp(`^ {0,3}${skipping.char}{${skipping.length},}[ \\t]*$`).test(line)) skipping = null;
      continue;
    }
    if (regular) {
      if (new RegExp(`^ {0,3}${regular.char}{${regular.length},}[ \\t]*$`).test(line)) regular = null;
      kept.push(line);
      continue;
    }
    const opening = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/.exec(line);
    if (opening) {
      const marker = opening[1]!;
      const info = opening[2]!.trim().toLocaleLowerCase();
      if (info === "ui" || info === "app" || /^ui\b|^app\b/.test(info)) {
        skipping = { char: marker[0]!, length: marker.length };
        continue;
      }
      regular = { char: marker[0]!, length: marker.length };
    }
    kept.push(line);
  }
  return kept.join("\n").replace(/```(?:ui|app)\b/gi, "");
}

function convertInlineMarkdownV2(line: string): string {
  const heading = /^ {0,3}#{1,6}\s+(.+)$/.exec(line);
  if (heading) return `*${escapeMarkdownV2Text(heading[1]!.trim())}*`;

  let out = "";
  let index = 0;
  const pattern = /`([^`\n]+)`|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|\*\*([^*\n]+?)\*\*/g;
  for (const match of line.matchAll(pattern)) {
    const start = match.index ?? 0;
    if (start > index) out += escapeMarkdownV2Text(line.slice(index, start));
    if (match[1] !== undefined) {
      out += `\`${escapeMarkdownV2Code(match[1])}\``;
    } else if (match[2] !== undefined && match[3] !== undefined) {
      out += `[${escapeMarkdownV2Text(match[2])}](${escapeMarkdownV2Url(match[3])})`;
    } else if (match[4] !== undefined) {
      out += `*${escapeMarkdownV2Text(match[4])}*`;
    }
    index = start + match[0].length;
  }
  if (index < line.length) out += escapeMarkdownV2Text(line.slice(index));
  return out;
}

function convertMarkdownV2(clean: string): string {
  const lines = clean.split("\n");
  const out: string[] = [];
  let inCode = false;
  let codeLang = "";
  let codeLines: string[] = [];

  for (const line of lines) {
    if (!inCode) {
      const open = /^ {0,3}```([^\s`]*)[ \t]*$/.exec(line);
      if (open) {
        inCode = true;
        codeLang = open[1] ?? "";
        codeLines = [];
        continue;
      }
      out.push(convertInlineMarkdownV2(line));
    } else {
      if (/^ {0,3}```[ \t]*$/.test(line)) {
        const body = escapeMarkdownV2Code(codeLines.join("\n"));
        out.push(`\`\`\`${escapeMarkdownV2Code(codeLang)}\n${body}\n\`\`\``);
        inCode = false;
        codeLang = "";
        codeLines = [];
        continue;
      }
      codeLines.push(line);
    }
  }
  if (inCode) {
    const body = escapeMarkdownV2Code(codeLines.join("\n"));
    out.push(`\`\`\`${escapeMarkdownV2Code(codeLang)}\n${body}\n\`\`\``);
  }
  return out.join("\n");
}

/**
 * Strips ```ui/```app blocks, escapes/converts Markdown to valid Telegram MarkdownV2,
 * and ensures the encoded payload stays within the 4096-character Bot API limit.
 */
export function formatTelegramMarkdownV2(raw: string): string {
  const clean = externalText(raw).trim() || t("Finished.");
  const full = convertMarkdownV2(clean);
  if (full.length <= MAX_MESSAGE_LENGTH) return full;

  let low = 1;
  let high = clean.length;
  let best = "";
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    let end = mid;
    const code = clean.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
    const candidate = `${convertMarkdownV2(clean.slice(0, Math.max(1, end)))}…`;
    if (candidate.length <= MAX_MESSAGE_LENGTH) {
      best = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best || escapeMarkdownV2Text("…");
}

function redactToken(token: string, error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return redactSecrets(raw.split(token).join("[redacted]"));
}

async function callTelegramApi<T>(
  token: string,
  method: string,
  body?: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<T> {
  const url = `${DEFAULT_API_BASE}/bot${token}/${method}`;
  let response: Response;
  try {
    response = await telegramRequest(url, {
      body: body ? JSON.stringify(body) : "{}",
      signal,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new TelegramApiError(redactToken(token, error));
  }
  const payload = ApiResponse.safeParse(await response.json().catch(() => null)).data;
  if (!response.ok || !payload?.ok) {
    const code = payload?.error_code ?? response.status;
    throw new TelegramApiError(`Telegram ${method} failed (${code}).`, code);
  }
  if (method === "getMe") {
    const bot = User.safeParse(payload.result).data;
    if (!bot || (bot.username && !/^[a-zA-Z0-9_]+$/.test(bot.username))) throw new TelegramApiError("Invalid Telegram identity.");
    return bot as T;
  }
  if (method === "getUpdates" && !Array.isArray(payload.result)) throw new TelegramApiError("Invalid Telegram updates.");
  return payload.result as T;
}

/** Resolves the public @username (or numeric id) for a Telegram bot token via getMe. */
export async function fetchTelegramBotAccount(token: string): Promise<string | null> {
  const trimmed = token.trim();
  if (!trimmed) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  timer.unref?.();
  try {
    const me = await callTelegramApi<TelegramUser>(trimmed, "getMe", undefined, controller.signal);
    return me.username ? `@${me.username}` : String(me.id);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** One Telegram bot connected strictly via Bot API long polling (getUpdates). */
export class TelegramChannel {
  private stopped = false;
  private currentState: ChannelState = "off";
  private lastError: string | null = null;
  private abortController: AbortController | null = null;
  private loopPromise: Promise<void> | null = null;
  private botUserId: number | null = null;
  private botUsername: string | null = null;
  private resolvedAccount: string | null = null;
  private offset: number | undefined = undefined;
  private processedId?: number;
  readonly callbacks: TelegramCallbackStore;

  readonly revision?: string;
  private readonly confirm?: (offset: number) => Promise<void>;
  private readonly access: readonly string[];
  private readonly pollTimeoutSeconds: number;
  private readonly retryDelayMs: number;

  constructor(
    private readonly token: string,
    private readonly onMessage: (message: ChannelInbound) => unknown,
    private readonly onCardAction?: (action: ChannelCardAction) => void | Promise<void>,
    options?: TelegramChannelOptions,
  ) {
    this.revision = options?.revision;
    this.offset = options?.offset;
    this.confirm = options?.confirm;
    this.access = options?.access ?? [];
    this.pollTimeoutSeconds = options?.pollTimeoutSeconds ?? DEFAULT_POLL_TIMEOUT_SECONDS;
    this.retryDelayMs = options?.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
    this.callbacks = new TelegramCallbackStore(options?.now, options?.callbackTtlMs, options?.maxCallbackTokens);
  }

  private authorized(chatId: string, sender?: TelegramUser): boolean {
    if (this.stopped || !sender || sender.is_bot || !Number.isSafeInteger(sender.id) || sender.id <= 0) return false;
    return this.access.includes(chatId.startsWith("-") ? chatId + ":" + sender.id : String(sender.id))
      && (chatId.startsWith("-") || chatId === String(sender.id));
  }

  private requireDestination(chatId: string) {
    if (this.stopped || !this.access.some((entry) => entry.split(":")[0] === chatId)) {
      throw new Error("Telegram destination is not authorized.");
    }
  }

  start(): void {
    this.stop();
    this.stopped = false;
    this.currentState = "connecting";
    this.lastError = null;
    const controller = new AbortController();
    this.abortController = controller;
    this.loopPromise = this.run(controller);
  }

  stop(): void {
    this.stopped = true;
    this.currentState = "off";
    this.abortController?.abort();
    this.abortController = null;
  }

  async shutdown(): Promise<void> {
    this.stop();
    const pending = this.loopPromise;
    this.loopPromise = null;
    if (!pending) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      pending.catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 1500);
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);
  }

  get state(): ChannelState {
    return this.currentState;
  }

  get error(): string | null {
    return this.lastError;
  }

  get account(): string | null {
    return this.resolvedAccount;
  }

  async sendText(chatId: string, text: string): Promise<void> {
    this.requireDestination(chatId);
    await this.api("sendMessage", { chat_id: chatId, text: formatTelegramMarkdownV2(text), parse_mode: "MarkdownV2" });
  }

  async sendButtonCard(chatId: string, text: string, buttons: readonly { text: string; key: string }[]): Promise<void> {
    this.requireDestination(chatId);
    const capped = buttons.slice(0, 6);
    const inline_keyboard: { text: string; callback_data: string }[][] = [];
    for (let i = 0; i < capped.length; i += 2) {
      inline_keyboard.push(
        capped.slice(i, i + 2).map((button) => ({
          text: externalText(button.text).slice(0, 64),
          callback_data: this.callbacks.register(button.key, chatId),
        })),
      );
    }
    await this.sendKeyboard(chatId, text, inline_keyboard);
  }

  async sendMenuCard(chatId: string, menu: ChannelMenu): Promise<void> {
    this.requireDestination(chatId);
    this.callbacks.invalidateMenu(chatId);
    const start = menu.page * menu.pageSize;
    const items = menu.items.slice(start, start + menu.pageSize);
    const totalPages = Math.max(1, Math.ceil(menu.items.length / menu.pageSize));
    const body = `${menu.title}\n${items.map((label, index) => `${index + 1}. ${label}`).join("\n")}\n\n${t("Page {{page}} of {{total}}", { page: menu.page + 1, total: totalPages })}`;
    const row1 = items.map((_, index) => ({
      text: String(index + 1),
      callback_data: this.callbacks.register(`item:${start + index}`, chatId, true),
    }));
    const row2: { text: string; callback_data: string }[] = [];
    if (menu.page > 0) {
      row2.push({ text: t("Previous"), callback_data: this.callbacks.register(`page:${menu.page - 1}`, chatId, true) });
    }
    if ((menu.page + 1) * menu.pageSize < menu.items.length) {
      row2.push({ text: t("Next"), callback_data: this.callbacks.register(`page:${menu.page + 1}`, chatId, true) });
    }
    const inline_keyboard = [row1, ...(row2.length ? [row2] : [])].filter((row) => row.length > 0);
    await this.sendKeyboard(chatId, body, inline_keyboard);
  }

  private async sendKeyboard(chatId: string, text: string, rows: { text: string; callback_data: string }[][]) {
    const sent = await this.api<{ message_id: number }>("sendMessage", {
      chat_id: chatId, text: formatTelegramMarkdownV2(text), parse_mode: "MarkdownV2",
      reply_markup: { inline_keyboard: rows },
    });
    for (const button of rows.flat()) {
      const entry = this.callbacks.resolve(button.callback_data);
      if (entry) entry.messageId = sent.message_id;
    }
  }

  private async api<T>(method: string, body?: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    return callTelegramApi<T>(this.token, method, body, signal ?? this.abortController?.signal);
  }

  private redact(error: unknown): string {
    return redactToken(this.token, error);
  }

  private isAuthFailure(error: unknown): boolean {
    if (error instanceof TelegramApiError) {
      return error.statusCode === 401 || error.statusCode === 403 || error.statusCode === 404;
    }
    return false;
  }

  private async run(controller: AbortController): Promise<void> {
    while (!this.stopped && !controller.signal.aborted) {
      try {
        const me = await this.api<TelegramUser>("getMe", undefined, controller.signal);
        if (this.stopped || controller.signal.aborted) return;
        this.botUserId = me.id;
        this.botUsername = me.username ?? null;
        this.resolvedAccount = me.username ? `@${me.username}` : String(me.id);
        this.currentState = "connected";
        this.lastError = null;
        break;
      } catch (error) {
        if (this.stopped || controller.signal.aborted) return;
        this.currentState = "error";
        this.lastError = this.redact(error) || "Telegram authentication failed.";
        console.error("[paseo-bot-chat] Telegram authentication failed");
        if (this.isAuthFailure(error)) return;
        await this.sleep(this.retryDelayMs, controller.signal);
      }
    }

    while (!this.stopped && !controller.signal.aborted) {
      try {
        const updates = await this.api<TelegramUpdate[]>(
          "getUpdates",
          {
            ...(this.offset !== undefined ? { offset: this.offset } : {}),
            timeout: this.pollTimeoutSeconds,
            allowed_updates: ["message", "callback_query"],
          },
          controller.signal,
        );
        if (this.stopped || controller.signal.aborted) return;
        if (this.currentState !== "connected") {
          this.currentState = "connected";
          this.lastError = null;
        }
        for (const update of updates) {
          if (controller.signal.aborted) return;
          if (!Number.isSafeInteger(update?.update_id) || update.update_id < (this.offset ?? 0)) continue;
          const parsed = Update.safeParse(update);
          const next = update.update_id + 1;
          if (parsed.success && (this.processedId === update.update_id || await this.handleUpdate(parsed.data))) {
            if (controller.signal.aborted) return;
            this.processedId = update.update_id;
            await this.confirm?.(next);
          }
          this.offset = next;
        }
      } catch (error) {
        if (this.stopped || controller.signal.aborted) return;
        this.currentState = "error";
        this.lastError = this.redact(error) || "Telegram polling failed.";
        console.warn("[paseo-bot-chat] Telegram polling error");
        if (this.isAuthFailure(error)) return;
        await this.sleep(this.retryDelayMs, controller.signal);
      }
    }
  }

  private sleep(ms: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted || this.stopped) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      timer.unref?.();
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  private async handleUpdate(update: TelegramUpdate): Promise<boolean> {
    if (this.stopped) return false;
    if (update.callback_query) return this.handleCallbackQuery(update.callback_query);
    return update.message ? this.handleMessage(update.update_id, update.message) : false;
  }

  private async handleMessage(updateId: number, message: TelegramMessage): Promise<boolean> {
    if (!message.chat || !this.authorized(String(message.chat.id), message.from)) return false;
    if (this.botUserId !== null && message.from?.id === this.botUserId) return false;
    if (message.chat.type === "channel") return false;

    const rawText = (message.text ?? message.caption ?? "").trim();
    const quote = (message.reply_to_message?.text ?? message.reply_to_message?.caption ?? "").trim() || undefined;
    if (!rawText) return false;

    let text = rawText;
    if (message.chat.type === "group" || message.chat.type === "supergroup") {
      const normalized = this.acceptGroupMessage(message, rawText);
      if (normalized === null) return false;
      text = normalized;
      if (!text) return false;
    }

    const chatId = String(message.chat.id);
    await this.onMessage({
      id: String(updateId),
      valid: () => !this.stopped,
      invalidateMenu: () => this.callbacks.invalidateMenu(chatId),
      conversationId: chatId,
      text,
      quote,
      ack: async () => {
        if (this.stopped) return;
        try {
          await this.api("sendChatAction", { chat_id: chatId, action: "typing" }, this.abortController?.signal);
        } catch (error) {
          console.warn("[paseo-bot-chat] Telegram sendChatAction failed", this.redact(error));
        }
      },
      reply: async (value: string) => {
        await this.sendText(chatId, value);
      },
      sendMenuCard: async (menu) => {
        await this.sendMenuCard(chatId, menu);
        return true;
      },
    });
    return true;
  }

  private acceptGroupMessage(message: TelegramMessage, rawText: string): string | null {
    const username = this.botUsername;
    const isReplyToBot = Boolean(
      message.reply_to_message?.from
      && (
        (this.botUserId !== null && message.reply_to_message.from.id === this.botUserId)
        || (username && message.reply_to_message.from.username?.toLocaleLowerCase() === username.toLocaleLowerCase())
      ),
    );

    const entities = message.entities ?? message.caption_entities ?? [];
    const mentionsViaEntity = Boolean(
      username
      && entities.some(
        (entity) =>
          entity.type === "mention"
          && rawText.slice(entity.offset, entity.offset + entity.length).toLocaleLowerCase() === `@${username.toLocaleLowerCase()}`,
      ),
    );
    const mentionsViaText = Boolean(
      username && new RegExp(`(?:^|(?<=[^\\w]))@${escapeRegex(username)}(?=$|[^\\w])`, "i").test(rawText),
    );
    const mentionsBot = mentionsViaEntity || mentionsViaText;

    const strippedLeadMention = username
      ? rawText.replace(new RegExp(`^@${escapeRegex(username)}(?=$|\\s)\\s*`, "i"), "")
      : rawText;
    const cmdMatch = /^[/／]([^\s@]+)(?:@([^\s]+))?/.exec(strippedLeadMention);
    if (cmdMatch?.[2] && cmdMatch[2].toLowerCase() !== username?.toLowerCase()) return null;
    if (!isReplyToBot && !mentionsBot && !cmdMatch) return null;

    let cleaned = rawText;
    if (username) {
      cleaned = cleaned
        .replace(new RegExp(`(^|\\s)([/／][^\\s@]+)@${escapeRegex(username)}(?=$|\\s)`, "gi"), "$1$2")
        .replace(new RegExp(`(?:^|(?<=[^\\w]))@${escapeRegex(username)}(?=$|[^\\w])`, "gi"), "")
        .replace(/[ \t]{2,}/g, " ")
        .replace(/[ \t]+\n/g, "\n")
        .trim();
    }
    if (!isReplyToBot && !mentionsBot && parseChannelCommand(cleaned).kind === "none") return null;
    return cleaned;
  }

  private async handleCallbackQuery(query: TelegramCallbackQuery): Promise<boolean> {
    const data = query.data ?? "";
    const resolved = this.callbacks.resolve(data);
    const conversationId = String(query.message?.chat.id ?? "");
    if (!this.authorized(conversationId, query.from) || !resolved || resolved.chatId !== conversationId
      || !resolved.messageId || resolved.messageId !== query.message?.message_id) {
      void this.answerCallbackQuery(query.id, t("This button has expired; send a new message to get fresh buttons.")).catch(() => {});
      return false;
    }

    if (resolved.menu) void this.answerCallbackQuery(query.id).catch(() => {});
    let answered = resolved.menu;
    const action: ChannelCardAction = {
      id: query.id,
      revision: this.revision,
      conversationId,
      actionKey: resolved.actionKey,
      valid: () => !this.stopped && this.callbacks.resolve(data) === resolved,
      sendMenu: async (menu) => {
        await this.sendMenuCard(conversationId, menu);
        return true;
      },
      ack: async (text) => {
        if (answered) return this.sendText(conversationId, text);
        answered = true;
        void this.answerCallbackQuery(query.id, foldText(externalText(text), 180)).catch(() => {});
      },
    };

    await this.onCardAction?.(action);
    if (resolved.menu && this.callbacks.resolve(data) === resolved) this.callbacks.invalidateMenu(conversationId);
    if (!answered) {
      await this.answerCallbackQuery(query.id).catch(() => {});
    }
    return true;
  }

  private async answerCallbackQuery(callbackQueryId: string, text?: string): Promise<void> {
    await this.api(
      "answerCallbackQuery",
      {
        callback_query_id: callbackQueryId,
        ...(text ? { text } : {}),
      },
      this.abortController?.signal,
    );
  }

}
