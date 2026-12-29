import { t } from "./i18n";
import { generateReqId, TemplateCardType, WSClient, type TemplateCard, type WsFrame } from "@wecom/aibot-node-sdk";
import { parseChannelCommand, type ChannelState } from "../shared/channels";
import type { ChannelCardAction, ChannelInbound, ChannelMenu } from "./channel-inbound";

interface WecomInboundBody {
  msgid?: string;
  chatid?: string;
  from?: { userid?: string };
  text?: { content?: string };
  image?: { url?: string; aeskey?: string };
  mixed?: { msg_item?: { msgtype?: string; text?: { content?: string }; image?: { url?: string; aeskey?: string } }[] };
  quote?: { msgtype?: string; text?: { content?: string }; voice?: { content?: string } };
}

const STREAM_WATCHDOG_MS = 2 * 60 * 1000;

interface OpenStream {
  client: WSClient;
  frame: WsFrame;
  streamId: string;
  chatid: string;
  timer: ReturnType<typeof setTimeout>;
}

/** One WeCom intelligent robot. Its bot id can only run one WebSocket. */
export class WecomChannel {
  private client: WSClient | null = null;
  private stopped = false;
  private currentState: ChannelState = "off";
  private lastError: string | null = null;
  private readonly streams = new Map<string, OpenStream>();

  constructor(
    readonly botId: string,
    private readonly secret: string,
    private readonly onMessage: (message: ChannelInbound) => void,
    private readonly onCardAction?: (action: ChannelCardAction) => void,
  ) {}

  start(): void {
    this.stop();
    this.stopped = false;
    this.currentState = "connecting";
    this.lastError = null;
    const client = new WSClient({ botId: this.botId, secret: this.secret });
    this.client = client;
    client.on("connected", () => {
      this.currentState = "connecting";
    });
    client.on("authenticated", () => {
      this.currentState = "connected";
      this.lastError = null;
      console.log("[paseo-bot-chat] WeCom authenticated", { botId: `${this.botId.slice(0, 8)}...` });
    });
    client.on("disconnected", (reason) => {
      this.currentState = this.stopped ? "off" : "connecting";
      console.warn("[paseo-bot-chat] WeCom disconnected", reason);
    });
    client.on("reconnecting", (attempt) => {
      this.currentState = "connecting";
      console.log("[paseo-bot-chat] WeCom reconnecting", { attempt });
    });
    client.on("error", (error) => {
      this.currentState = "error";
      this.lastError = error.message;
      console.error("[paseo-bot-chat] WeCom error", error);
    });
    client.on("event.template_card_event", (frame: WsFrame) => {
      const body = frame.body as
        | {
            msgid?: string;
            chatid?: string;
            from?: { userid?: string };
            event?: { event_key?: string; template_card_event?: { event_key?: string; task_id?: string } };
          }
        | undefined;
      const actionKey = wecomCardActionKey(body?.event);
      const conversationId = body?.chatid ?? body?.from?.userid;
      if (!actionKey || !conversationId) return;
      this.onCardAction?.({
        id: body?.msgid ?? frame.headers.req_id,
        conversationId,
        actionKey,
        sendMenu: async (menu) => {
          await client.sendMessage(conversationId, { msgtype: "template_card", template_card: wecomMenuCard(menu) });
          return true;
        },
        ack: async (text) => { await this.sendText(conversationId, text); },
      });
    });
    client.on("message.text", (frame: WsFrame) => {
      const body = frame.body as WecomInboundBody | undefined;
      this.dispatch(client, frame, body, body?.text?.content ?? "", []);
    });
    client.on("message.image", (frame: WsFrame) => {
      void this.dispatchImage(client, frame, frame.body as WecomInboundBody | undefined);
    });
    client.on("message.mixed", (frame: WsFrame) => {
      void this.dispatchMixed(client, frame, frame.body as WecomInboundBody | undefined);
    });
    client.connect();
  }

  private dispatch(client: WSClient, frame: WsFrame, body: WecomInboundBody | undefined, text: string, images: { data: string; mimeType: string }[], userText = text): void {
    const quote =
      body?.quote?.text?.content ??
      body?.quote?.voice?.content ??
      (body?.quote ? `[quoted ${body.quote.msgtype ?? "message"}]` : "");
    if (!text.trim() && !quote.trim() && !images.length) return;
    const fromUser = body?.from?.userid ?? "";
    const chatid = body?.chatid ?? fromUser;
    const msgid = body?.msgid ?? frame.headers.req_id ?? `${fromUser}:${Date.now()}`;
    if (!chatid) return;
    const streamId = generateReqId("stream");
    const command = parseChannelCommand(text);
    this.onMessage({
      id: msgid,
      conversationId: chatid,
      text,
      userText,
      quote: quote.trim() || undefined,
      images: images.length ? images : undefined,
      ack: async () => {
        if (command.kind !== "none") return;
        try {
          await client.replyStream(frame, streamId, t("Received, working on it…"), false);
          const timer = setTimeout(() => { void this.watchdog(streamId); }, STREAM_WATCHDOG_MS);
          timer.unref?.();
          this.streams.set(streamId, { client, frame, streamId, chatid, timer });
        } catch (error) {
          console.warn("[paseo-bot-chat] WeCom stream ack failed; will send the final reply directly", error);
        }
      },
      reply: async (value: string) => {
        const finalText = value.trim().slice(0, 6000) || t("Processed.");
        if (await this.finishStream(streamId, finalText)) return;
        await this.sendText(chatid, finalText);
      },
      sendMenuCard: async (menu) => {
        await client.replyTemplateCard(frame, wecomMenuCard(menu));
        return true;
      },
    });
  }

  private async dispatchImage(client: WSClient, frame: WsFrame, body: WecomInboundBody | undefined): Promise<void> {
    const url = body?.image?.url;
    let images: { data: string; mimeType: string }[] = [];
    let text = "";
    if (url) {
      try {
        images = [await downloadWecomImage(client, url, body?.image?.aeskey)];
      } catch (error) {
        console.warn("[paseo-bot-chat] couldn't download a WeCom image", error);
        text = t("(received an image, but the download failed)");
      }
    } else {
      text = t("(received an image, but the download failed)");
    }
    this.dispatch(client, frame, body, text, images, "");
  }

  private async dispatchMixed(client: WSClient, frame: WsFrame, body: WecomInboundBody | undefined): Promise<void> {
    const items = body?.mixed?.msg_item ?? [];
    const texts: string[] = [];
    const images: { data: string; mimeType: string }[] = [];
    let failed = false;
    for (const item of items) {
      if (item.msgtype === "text" && item.text?.content) texts.push(item.text.content);
      if (item.msgtype !== "image" || !item.image?.url) continue;
      try {
        images.push(await downloadWecomImage(client, item.image.url, item.image.aeskey));
      } catch (error) {
        failed = true;
        console.warn("[paseo-bot-chat] couldn't download a WeCom image", error);
      }
    }
    const userText = texts.join("\n").trim();
    let text = userText;
    if (!text && images.length) text = t("(image)");
    if (!text && failed) text = t("(image download failed)");
    if (text && failed) text += `\n${t("(some images failed to download)")}`;
    this.dispatch(client, frame, body, text, images, userText);
  }

  private async finishStream(streamId: string, text: string): Promise<boolean> {
    const stream = this.streams.get(streamId);
    if (!stream) return false;
    this.streams.delete(streamId);
    clearTimeout(stream.timer);
    try {
      await stream.client.replyStream(stream.frame, stream.streamId, text, true);
      return true;
    } catch (error) {
      console.warn("[paseo-bot-chat] WeCom stream finish failed", error);
      return false;
    }
  }

  private async watchdog(streamId: string): Promise<void> {
    if (!this.streams.has(streamId)) return;
    await this.finishStream(streamId, t("This may take a while; I'll keep you posted when it's done."));
  }

  /** Finishes open streams before a plugin reload disconnects the socket. */
  async shutdown(): Promise<void> {
    const ids = [...this.streams.keys()];
    await Promise.race([
      Promise.allSettled(ids.map((id) => this.finishStream(id, t("The plugin is restarting; I'll continue shortly.")))),
      new Promise((resolve) => setTimeout(resolve, 1500)),
    ]);
    this.stop();
  }

  stop(): void {
    this.stopped = true;
    this.currentState = "off";
    for (const stream of this.streams.values()) clearTimeout(stream.timer);
    this.streams.clear();
    if (!this.client) return;
    try {
      this.client.disconnect();
    } catch {
      // The socket is already gone.
    }
    this.client = null;
  }

  get state(): ChannelState {
    return this.currentState;
  }

  get error(): string | null {
    return this.lastError;
  }

  async sendText(chatid: string, markdown: string): Promise<void> {
    if (!this.client) throw new Error("WeCom is not connected.");
    await this.client.sendMessage(chatid, { msgtype: "markdown", markdown: { content: markdown } });
  }

  async sendCard(chatid: string, card: TemplateCard): Promise<void> {
    if (!this.client) throw new Error("WeCom is not connected.");
    await this.client.sendMessage(chatid, { msgtype: "template_card", template_card: card });
  }
}

async function downloadWecomImage(client: WSClient, url: string, aesKey?: string): Promise<{ data: string; mimeType: string }> {
  const { buffer } = await client.downloadFile(url, aesKey);
  if (!buffer.length) throw new Error("The image is empty.");
  if (buffer.length > 8_000_000) throw new Error("The image is larger than 8 MB.");
  return { data: buffer.toString("base64"), mimeType: imageMimeType(buffer) };
}

function imageMimeType(buffer: Buffer): string {
  if (buffer[0] === 0x89 && buffer[1] === 0x50) return "image/png";
  if (buffer[0] === 0xff && buffer[1] === 0xd8) return "image/jpeg";
  if (buffer.subarray(0, 3).toString() === "GIF") return "image/gif";
  if (buffer.subarray(0, 4).toString() === "RIFF" && buffer.subarray(8, 12).toString() === "WEBP") return "image/webp";
  return "image/jpeg";
}

/** WeCom nests the clicked button under event.template_card_event in the current callback shape. */
export function wecomCardActionKey(event: unknown): string | null {
  if (!event || typeof event !== "object") return null;
  const value = event as { event_key?: unknown; template_card_event?: { event_key?: unknown } };
  const key = value.template_card_event?.event_key ?? value.event_key;
  return typeof key === "string" && key ? key : null;
}

/** Four numbered rows plus previous/next, matching the six-button card limit. */
export function wecomMenuCard(menu: ChannelMenu): TemplateCard {
  const taskId = `menu-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const start = menu.page * menu.pageSize;
  const items = menu.items.slice(start, start + menu.pageSize);
  const totalPages = Math.max(1, Math.ceil(menu.items.length / menu.pageSize));
  return {
    card_type: TemplateCardType.ButtonInteraction,
    task_id: taskId,
    main_title: { title: menu.title, desc: `Bot Chat · ${menu.page + 1}/${totalPages}` },
    sub_title_text: t("Tap a number to choose; use Previous/Next to page."),
    horizontal_content_list: items.map((label, index) => ({ keyname: String(index + 1), value: label.slice(0, 26) })),
    button_list: [
      ...items.map((_, index) => ({ text: String(index + 1), key: `item:${start + index}`, style: 1 })),
      ...(menu.page > 0 ? [{ text: t("Previous"), key: `page:${menu.page - 1}`, style: 2 }] : []),
      ...((menu.page + 1) * menu.pageSize < menu.items.length ? [{ text: t("Next"), key: `page:${menu.page + 1}`, style: 2 }] : []),
    ],
  };
}

/** A generic notification card: short context plus up to six action buttons. */
export function wecomButtonCard(title: string, text: string, buttons: readonly { text: string; key: string }[]): TemplateCard {
  return {
    card_type: TemplateCardType.ButtonInteraction,
    task_id: `notify-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    main_title: { title: title.slice(0, 26), desc: "Bot Chat" },
    sub_title_text: text.replace(/\s+/g, " ").trim().slice(0, 112),
    button_list: buttons.slice(0, 6).map((button, index) => ({
      text: button.text.slice(0, 10),
      key: button.key.slice(0, 1024),
      style: index === 0 ? 1 : 2,
    })),
  };
}
