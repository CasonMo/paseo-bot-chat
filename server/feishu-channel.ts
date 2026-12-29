import { t } from "./i18n";
import type { Client as LarkClient, WSClient as LarkSocket } from "@larksuiteoapi/node-sdk";
import type { ChannelState } from "../shared/channels";
import type { ChannelCardAction, ChannelInbound, ChannelMenu } from "./channel-inbound";

interface FeishuMessageEvent {
  sender?: { sender_type?: string };
  message?: {
    message_id?: string;
    chat_id?: string;
    chat_type?: string;
    message_type?: string;
    content?: string;
    parent_id?: string;
    root_id?: string;
    mentions?: { key?: string; name?: string }[];
  };
}

interface FeishuCardActionEvent {
  context?: { open_message_id?: string; open_chat_id?: string };
  open_message_id?: string;
  open_chat_id?: string;
  action?: { value?: unknown };
}

/** One Feishu app bot, connected through the long-connection event channel. */
export class FeishuChannel {
  private ws: LarkSocket | null = null;
  private api: LarkClient | null = null;
  private stopped = false;
  private currentState: ChannelState = "off";
  private lastError: string | null = null;
  private readonly seen = new Set<string>();
  private readonly seenOrder: string[] = [];

  constructor(
    readonly appId: string,
    private readonly appSecret: string,
    private readonly onMessage: (message: ChannelInbound) => void,
    private readonly onCardAction?: (action: ChannelCardAction) => void | Promise<void>,
  ) {}

  start(): void {
    this.stop();
    this.stopped = false;
    this.currentState = "connecting";
    this.lastError = null;
    void this.connect();
  }

  private async connect(): Promise<void> {
    // Feishu's ESM build reads __dirname for its user-agent version. Paseo
    // loads plugin servers as ESM, where that global is missing. The value is
    // only used to find the package version, so the working directory is a safe
    // fallback; the SDK returns "unknown" when it can't find package.json.
    (globalThis as { __dirname?: string }).__dirname ??= process.cwd();
    const { Client, EventDispatcher, LoggerLevel, WSClient } = await import("@larksuiteoapi/node-sdk");
    if (this.stopped) return;
    this.api = new Client({ appId: this.appId, appSecret: this.appSecret });
    const dispatcher = new EventDispatcher({ loggerLevel: LoggerLevel.warn }).register({
      "im.message.receive_v1": async (event: FeishuMessageEvent) => {
        this.receive(event);
      },
      "card.action.trigger": async (event: FeishuCardActionEvent) => {
        const value = event.action?.value as { action?: unknown; index?: unknown; page?: unknown; key?: unknown } | undefined;
        const conversationId = event.context?.open_chat_id ?? event.open_chat_id;
        if (!conversationId) return {};
        const actionKey = value?.action === "item" && typeof value.index === "number"
          ? `item:${value.index}`
          : value?.action === "page" && typeof value.page === "number"
            ? `page:${value.page}`
            : value?.action === "topic" && typeof value.index === "number"
              ? `topic:${value.index}`
              : value?.action === "bot" && typeof value.key === "string"
                ? value.key
              : null;
        if (!actionKey) return {};
        const action: ChannelCardAction = {
          id: event.context?.open_message_id ?? event.open_message_id ?? `card:${Date.now()}`,
          conversationId,
          actionKey,
          sendMenu: async (menu) => {
            const api = this.api;
            if (!api) throw new Error("Feishu is not connected.");
            await api.im.message.create({
              params: { receive_id_type: "chat_id" },
              data: { receive_id: conversationId, msg_type: "interactive", content: JSON.stringify(feishuMenuCard(menu)) },
            });
            return true;
          },
          ack: async (text) => { await this.sendText(conversationId, text); },
        };
        await this.onCardAction?.(action);
        const fallbackToast = action.ok === false ? t("Action failed") : value?.action === "page" ? t("Page changed") : t("Switched");
        return { toast: { type: action.ok === false ? "error" : "success", content: action.toast ?? fallbackToast } };
      },
    } as never);
    const ws = new WSClient({
      appId: this.appId,
      appSecret: this.appSecret,
      loggerLevel: LoggerLevel.warn,
      onReady: () => {
        this.currentState = "connected";
        this.lastError = null;
        console.log("[paseo-bot-chat] Feishu connected", { appId: this.appId });
      },
      onError: (error) => {
        this.currentState = "error";
        this.lastError = error.message;
        console.error("[paseo-bot-chat] Feishu error", error);
      },
      onReconnecting: () => {
        this.currentState = "connecting";
      },
      onReconnected: () => {
        this.currentState = "connected";
        this.lastError = null;
      },
    });
    this.ws = ws;
    void ws.start({ eventDispatcher: dispatcher }).catch((error: unknown) => {
      this.currentState = "error";
      this.lastError = error instanceof Error ? error.message : String(error);
      console.error("[paseo-bot-chat] Feishu couldn't start", error);
    });
  }

  stop(): void {
    this.stopped = true;
    this.currentState = "off";
    try {
      this.ws?.close({ force: true });
    } catch {
      // The socket is already gone.
    }
    this.ws = null;
    this.api = null;
  }

  get state(): ChannelState {
    const live = this.ws?.getConnectionStatus().state;
    if (this.stopped) return "off";
    if (live === "connected") return "connected";
    if (live === "failed") return "error";
    return this.currentState;
  }

  get error(): string | null {
    return this.lastError;
  }

  async sendText(chatId: string, text: string): Promise<void> {
    if (!this.api) throw new Error("Feishu is not connected.");
    await this.api.im.message.create({
      params: { receive_id_type: "chat_id" },
      data: { receive_id: chatId, msg_type: "text", content: JSON.stringify({ text: text.trim().slice(0, 12_000) }) },
    });
  }

  async sendCard(chatId: string, card: Record<string, unknown>): Promise<void> {
    if (!this.api) throw new Error("Feishu is not connected.");
    await this.api.im.message.create({
      params: { receive_id_type: "chat_id" },
      data: { receive_id: chatId, msg_type: "interactive", content: JSON.stringify(card) },
    });
  }

  private receive(event: FeishuMessageEvent): void {
    if (this.stopped) return;
    const message = event.message;
    if (!message?.message_id || !message.chat_id || message.message_type !== "text") return;
    if (event.sender?.sender_type === "app") return;
    if (!this.remember(message.message_id)) return;
    if (message.chat_type === "group" && !message.mentions?.length) return;

    let text = "";
    try {
      text = String((JSON.parse(message.content ?? "{}") as { text?: unknown }).text ?? "");
    } catch {
      return;
    }
    for (const mention of message.mentions ?? []) {
      if (mention.key) text = text.split(mention.key).join("");
    }
    text = text.replace(/[ \t]+\n/g, "\n").trim();
    if (!text) return;

    this.onMessage({
      id: message.message_id,
      conversationId: message.chat_id,
      text,
      ...(typeof message.parent_id === "string" && message.parent_id.trim() ? { quoteId: message.parent_id } : {}),
      ack: async () => {},
      reply: async (value: string) => {
        const finalText = value.trim().slice(0, 12_000) || t("Finished.");
        const content = JSON.stringify({ text: finalText });
        const api = this.api;
        if (!api) throw new Error("Feishu is not connected.");
        try {
          await api.im.message.reply({
            path: { message_id: message.message_id! },
            data: { content, msg_type: "text" },
          });
        } catch (error) {
          console.warn("[paseo-bot-chat] Feishu reply failed; trying a direct message", error);
          await api.im.message.create({
            params: { receive_id_type: "chat_id" },
            data: { receive_id: message.chat_id!, msg_type: "text", content },
          });
        }
      },
      sendMenuCard: async (menu) => {
        if (!this.api) throw new Error("Feishu is not connected.");
        await this.api.im.message.create({
          params: { receive_id_type: "chat_id" },
          data: { receive_id: message.chat_id!, msg_type: "interactive", content: JSON.stringify(feishuMenuCard(menu)) },
        });
        return true;
      },
    });
  }

  private remember(id: string): boolean {
    if (this.seen.has(id)) return false;
    this.seen.add(id);
    this.seenOrder.push(id);
    while (this.seenOrder.length > 1000) {
      const oldest = this.seenOrder.shift();
      if (oldest) this.seen.delete(oldest);
    }
    return true;
  }
}

/** Four numbered rows plus previous/next, matching the six-button card limit. */
export function feishuMenuCard(menu: ChannelMenu): Record<string, unknown> {
  const start = menu.page * menu.pageSize;
  const items = menu.items.slice(start, start + menu.pageSize);
  const totalPages = Math.max(1, Math.ceil(menu.items.length / menu.pageSize));
  return {
    config: { wide_screen_mode: true },
    header: { title: { tag: "plain_text", content: menu.title }, template: "blue" },
    elements: [
      { tag: "div", text: { tag: "lark_md", content: `${items.map((label, index) => `${index + 1}、${label}`).join("\n")}\n\n${t("Page {{page}} of {{total}}", { page: menu.page + 1, total: totalPages })}` } },
      {
        tag: "action",
        layout: "flow",
        actions: [
          ...items.map((_, index) => ({
            tag: "button",
            text: { tag: "plain_text", content: String(index + 1) },
            type: "default",
            value: { action: "item", index: start + index },
          })),
          ...(menu.page > 0 ? [{ tag: "button", text: { tag: "plain_text", content: t("Previous") }, type: "default", value: { action: "page", page: menu.page - 1 } }] : []),
          ...((menu.page + 1) * menu.pageSize < menu.items.length ? [{ tag: "button", text: { tag: "plain_text", content: t("Next") }, type: "default", value: { action: "page", page: menu.page + 1 } }] : []),
        ],
      },
    ],
  };
}

/** A generic notification card with up to six action buttons. */
export function feishuButtonCard(title: string, text: string, buttons: readonly { text: string; key: string }[]): Record<string, unknown> {
  return {
    config: { wide_screen_mode: true },
    header: { title: { tag: "plain_text", content: title.slice(0, 80) }, template: "blue" },
    elements: [
      { tag: "div", text: { tag: "lark_md", content: text.slice(0, 4000) } },
      {
        tag: "action",
        layout: "flow",
        actions: buttons.slice(0, 6).map((button, index) => ({
          tag: "button",
          text: { tag: "plain_text", content: button.text.slice(0, 20) },
          type: index === 0 ? "primary" : "default",
          value: { action: "bot", key: button.key },
        })),
      },
    ],
  };
}
