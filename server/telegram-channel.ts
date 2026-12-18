import { t } from "./i18n";
import { randomBytes } from "node:crypto";
import { foldText, redactSecrets } from "../shared/activity";
import type { ChannelState } from "../shared/channels";
import { decodeBotCardAction, type BotCardAction } from "./bot-cards";
import type { ChannelCardAction, ChannelInbound, ChannelMenu } from "./channel-inbound";

const DEFAULT_API_BASE = "https://api.telegram.org";
const DEFAULT_POLL_TIMEOUT_SECONDS = 30;
const DEFAULT_RETRY_DELAY_MS = 2000;
const DEFAULT_CALLBACK_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_CALLBACK_TOKENS = 1000;
const MAX_MESSAGE_LENGTH = 4096;
const MAX_SEEN_UPDATES = 1000;

export interface TelegramChannelOptions {
  apiBaseUrl?: string;
  pollTimeoutSeconds?: number;
  retryDelayMs?: number;
  now?: () => number;
  callbackTtlMs?: number;
  maxCallbackTokens?: number;
}

interface TelegramUser {
  id: number;
  is_bot?: boolean;
  username?: string;
  first_name?: string;
}

interface TelegramMessageEntity {
  type: string;
  offset: number;
  length: number;
}

interface TelegramMessage {
  message_id: number;
  from?: TelegramUser;
  chat: { id: number | string; type: "private" | "group" | "supergroup" | "channel" };
  text?: string;
  caption?: string;
  entities?: TelegramMessageEntity[];
  caption_entities?: TelegramMessageEntity[];
  reply_to_message?: {
    message_id?: number;
    from?: TelegramUser;
    text?: string;
    caption?: string;
  };
}

interface TelegramCallbackQuery {
  id: string;
  from: TelegramUser;
  message?: { chat: { id: number | string }; message_id?: number };
  data?: string;
}

interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
}

interface TelegramApiResponse<T> {
  ok: boolean;
  result?: T;
  description?: string;
  error_code?: number;
}

class TelegramApiError extends Error {
  constructor(
    message: string,
    readonly statusCode?: number,
  ) {
    super(message);
  }
}

export interface TelegramCallbackEntry {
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

  register(actionKey: string): string {
    const token = `tg_${randomBytes(9).toString("base64url")}`;
    this.entries.set(token, {
      actionKey,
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
function stripUiAndAppFences(raw: string): string {
  const lines = raw.replace(/\r\n?/g, "\n").split("\n");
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
  const clean = stripUiAndAppFences(raw).trim() || t("Finished.");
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
  apiBaseUrl: string,
  token: string,
  method: string,
  body?: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<T> {
  const url = `${apiBaseUrl.replace(/\/+$/, "")}/bot${token}/${method}`;
  let response: Response;
  try {
    response = await globalThis.fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : "{}",
      signal,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new TelegramApiError(redactToken(token, error));
  }
  let payload: TelegramApiResponse<T> | null = null;
  try {
    payload = (await response.json()) as TelegramApiResponse<T>;
  } catch {
    payload = null;
  }
  if (!response.ok || !payload?.ok) {
    const code = payload?.error_code ?? response.status;
    const detail = payload?.description || response.statusText || `HTTP ${response.status}`;
    throw new TelegramApiError(redactToken(token, `Telegram ${method} failed (${code}): ${detail}`), code);
  }
  return payload.result as T;
}

/** Resolves the public @username (or numeric id) for a Telegram bot token via getMe. */
export async function fetchTelegramBotAccount(token: string, apiBaseUrl = DEFAULT_API_BASE): Promise<string | null> {
  const trimmed = token.trim();
  if (!trimmed) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  timer.unref?.();
  try {
    const me = await callTelegramApi<TelegramUser>(apiBaseUrl, trimmed, "getMe", undefined, controller.signal);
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
  private readonly seen = new Set<string>();
  private readonly seenOrder: string[] = [];
  readonly callbacks: TelegramCallbackStore;

  private readonly apiBaseUrl: string;
  private readonly pollTimeoutSeconds: number;
  private readonly retryDelayMs: number;

  constructor(
    private readonly token: string,
    private readonly onMessage: (message: ChannelInbound) => void,
    private readonly onCardAction?: (action: ChannelCardAction) => void | Promise<void>,
    options?: TelegramChannelOptions,
  ) {
    this.apiBaseUrl = options?.apiBaseUrl ?? DEFAULT_API_BASE;
    this.pollTimeoutSeconds = options?.pollTimeoutSeconds ?? DEFAULT_POLL_TIMEOUT_SECONDS;
    this.retryDelayMs = options?.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
    this.callbacks = new TelegramCallbackStore(options?.now, options?.callbackTtlMs, options?.maxCallbackTokens);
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
    await this.api("sendMessage", {
      chat_id: chatId,
      text: formatTelegramMarkdownV2(text),
      parse_mode: "MarkdownV2",
    });
  }

  async sendButtonCard(chatId: string, text: string, buttons: readonly { text: string; key: string }[]): Promise<void> {
    const capped = buttons.slice(0, 6);
    const inline_keyboard: { text: string; callback_data: string }[][] = [];
    for (let i = 0; i < capped.length; i += 2) {
      inline_keyboard.push(
        capped.slice(i, i + 2).map((button) => ({
          text: button.text.slice(0, 64),
          callback_data: this.callbacks.register(button.key),
        })),
      );
    }
    await this.api("sendMessage", {
      chat_id: chatId,
      text: formatTelegramMarkdownV2(text),
      parse_mode: "MarkdownV2",
      reply_markup: { inline_keyboard },
    });
  }

  async sendMenuCard(chatId: string, menu: ChannelMenu): Promise<void> {
    const start = menu.page * menu.pageSize;
    const items = menu.items.slice(start, start + menu.pageSize);
    const totalPages = Math.max(1, Math.ceil(menu.items.length / menu.pageSize));
    const body = `${menu.title}\n${items.map((label, index) => `${index + 1}. ${label}`).join("\n")}\n\n${t("Page {{page}} of {{total}}", { page: menu.page + 1, total: totalPages })}`;
    const row1 = items.map((_, index) => ({
      text: String(index + 1),
      callback_data: this.callbacks.register(`item:${start + index}`),
    }));
    const row2: { text: string; callback_data: string }[] = [];
    if (menu.page > 0) {
      row2.push({ text: t("Previous"), callback_data: this.callbacks.register(`page:${menu.page - 1}`) });
    }
    if ((menu.page + 1) * menu.pageSize < menu.items.length) {
      row2.push({ text: t("Next"), callback_data: this.callbacks.register(`page:${menu.page + 1}`) });
    }
    const inline_keyboard = [row1, ...(row2.length ? [row2] : [])].filter((row) => row.length > 0);
    await this.api("sendMessage", {
      chat_id: chatId,
      text: formatTelegramMarkdownV2(body),
      parse_mode: "MarkdownV2",
      reply_markup: { inline_keyboard },
    });
  }

  private async api<T>(method: string, body?: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    return callTelegramApi<T>(this.apiBaseUrl, this.token, method, body, signal);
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
        console.log("[paseo-bot-chat] Telegram connected", { account: this.resolvedAccount });
        break;
      } catch (error) {
        if (this.stopped || controller.signal.aborted) return;
        this.currentState = "error";
        this.lastError = this.redact(error) || "Telegram authentication failed.";
        console.error("[paseo-bot-chat] Telegram error", this.lastError);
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
        for (const update of updates ?? []) {
          this.offset = Math.max(this.offset ?? 0, update.update_id + 1);
          if (!this.remember(String(update.update_id))) continue;
          this.handleUpdate(update);
        }
      } catch (error) {
        if (this.stopped || controller.signal.aborted) return;
        this.currentState = "error";
        this.lastError = this.redact(error) || "Telegram polling failed.";
        console.warn("[paseo-bot-chat] Telegram polling error", this.lastError);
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

  private handleUpdate(update: TelegramUpdate): void {
    if (this.stopped) return;
    if (update.callback_query) {
      void this.handleCallbackQuery(update.callback_query);
      return;
    }
    if (update.message) {
      this.handleMessage(update.update_id, update.message);
    }
  }

  private handleMessage(updateId: number, message: TelegramMessage): void {
    if (message.from?.is_bot) return;
    if (this.botUserId !== null && message.from?.id === this.botUserId) return;
    if (message.chat.type === "channel") return;

    const rawText = (message.text ?? message.caption ?? "").trim();
    const quote = (message.reply_to_message?.text ?? message.reply_to_message?.caption ?? "").trim() || undefined;
    if (!rawText) return;

    let text = rawText;
    if (message.chat.type === "group" || message.chat.type === "supergroup") {
      const normalized = this.acceptGroupMessage(message, rawText);
      if (normalized === null) return;
      text = normalized;
      if (!text) return;
    }

    const chatId = String(message.chat.id);
    this.onMessage({
      id: String(updateId),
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
    const isCommandForBot = Boolean(
      cmdMatch && (!cmdMatch[2] || (username && cmdMatch[2].toLocaleLowerCase() === username.toLocaleLowerCase())),
    );

    if (!isReplyToBot && !mentionsBot && !isCommandForBot) return null;

    let cleaned = rawText;
    if (username) {
      cleaned = cleaned
        .replace(new RegExp(`(^|\\s)([/／][^\\s@]+)@${escapeRegex(username)}(?=$|\\s)`, "gi"), "$1$2")
        .replace(new RegExp(`(?:^|(?<=[^\\w]))@${escapeRegex(username)}(?=$|[^\\w])`, "gi"), "")
        .replace(/[ \t]{2,}/g, " ")
        .replace(/[ \t]+\n/g, "\n")
        .trim();
    }
    return cleaned;
  }

  private async handleCallbackQuery(query: TelegramCallbackQuery): Promise<void> {
    const data = query.data ?? "";
    const resolved = this.callbacks.resolve(data);
    if (!resolved) {
      await this.answerCallbackQuery(query.id, t("This button has expired; send a new message to get fresh buttons.")).catch(() => {});
      return;
    }

    const conversationId = String(query.message?.chat.id ?? query.from.id);
    let answered = false;
    const answerOnce = async (text?: string) => {
      if (answered) return;
      answered = true;
      await this.answerCallbackQuery(query.id, text);
    };

    const action: ChannelCardAction = {
      id: query.id,
      conversationId,
      actionKey: resolved.actionKey,
      sendMenu: async (menu) => {
        await this.sendMenuCard(conversationId, menu);
        return true;
      },
      ack: async (text) => {
        if (!answered) {
          await answerOnce(foldText(text, 180));
          if (text !== t("Received, working on it…") && text !== t("Already received; no need to click again.")) {
            await this.sendText(conversationId, text);
          }
          return;
        }
        await this.sendText(conversationId, text);
      },
    };

    await this.onCardAction?.(action);
    if (!answered) {
      await answerOnce(action.ok === false ? t("Action failed") : t("Page changed")).catch(() => {});
    }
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

  private remember(id: string): boolean {
    if (this.seen.has(id)) return false;
    this.seen.add(id);
    this.seenOrder.push(id);
    while (this.seenOrder.length > MAX_SEEN_UPDATES) {
      const oldest = this.seenOrder.shift();
      if (oldest) this.seen.delete(oldest);
    }
    return true;
  }
}
