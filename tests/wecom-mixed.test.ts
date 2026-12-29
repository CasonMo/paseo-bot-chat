import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChannelInbound } from "../server/channel-inbound";
import { setLocale } from "../server/i18n";
import { WecomChannel } from "../server/wecom-channel";

const sdk = vi.hoisted(() => ({
  handlers: new Map<string, (frame: unknown) => void>(),
  failUrls: new Set<string>(),
}));

vi.mock("@wecom/aibot-node-sdk", () => ({
  generateReqId: () => "stream-1",
  TemplateCardType: { ButtonInteraction: 1 },
  WSClient: class {
    on(event: string, handler: (frame: unknown) => void) {
      sdk.handlers.set(event, handler);
      return this;
    }
    connect() {}
    disconnect() {}
    async downloadFile(url: string) {
      if (sdk.failUrls.has(url)) throw new Error("download failed");
      return { buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) };
    }
    async replyStream() {}
    async sendMessage() {}
    async replyTemplateCard() {}
  },
}));

let channel: WecomChannel | undefined;
const messages: ChannelInbound[] = [];

beforeEach(() => {
  setLocale("zh");
  sdk.handlers.clear();
  sdk.failUrls.clear();
  messages.length = 0;
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  channel?.stop();
  channel = undefined;
  setLocale("en");
  vi.restoreAllMocks();
});

function startChannel() {
  channel = new WecomChannel("bot-1", "secret", (message) => messages.push(message));
  channel.start();
}

function emitMixed(msgid: string, items: unknown[]) {
  sdk.handlers.get("message.mixed")!({
    headers: { req_id: `req-${msgid}` },
    body: { msgid, chatid: "chat-1", from: { userid: "user-1" }, mixed: { msg_item: items } },
  });
}

async function nextMessage(): Promise<ChannelInbound> {
  await vi.waitFor(() => expect(messages).toHaveLength(1));
  return messages[0]!;
}

describe("WeCom mixed message parsing", () => {
  it("keeps pure-image mixed messages free of user text while retaining the display hint and image", async () => {
    startChannel();
    emitMixed("mixed-image", [{ msgtype: "image", image: { url: "https://example.com/one.png" } }]);
    const message = await nextMessage();
    expect(message.text).toBe("（图片）");
    expect(message.userText).toBe("");
    expect(message.images).toEqual([{ data: expect.any(String), mimeType: "image/png" }]);
  });

  it("separates real text from failed-image hints", async () => {
    sdk.failUrls.add("https://example.com/fail.png");
    startChannel();
    emitMixed("mixed-fail", [
      { msgtype: "text", text: { content: "帮我看下发布" } },
      { msgtype: "image", image: { url: "https://example.com/fail.png" } },
    ]);
    const message = await nextMessage();
    expect(message.text).toBe("帮我看下发布\n（有图片下载失败）");
    expect(message.userText).toBe("帮我看下发布");
    expect(message.images).toBeUndefined();
  });

  it("keeps failed pure-image mixed messages with no user text", async () => {
    sdk.failUrls.add("https://example.com/fail-only.png");
    startChannel();
    emitMixed("mixed-fail-only", [{ msgtype: "image", image: { url: "https://example.com/fail-only.png" } }]);
    const message = await nextMessage();
    expect(message.text).toBe("（收到图片，但下载失败）\n（有图片下载失败）");
    expect(message.userText).toBe("");
    expect(message.images).toBeUndefined();
  });

  it("keeps literal hint-looking text as real user text", async () => {
    startChannel();
    emitMixed("mixed-literal", [{ msgtype: "text", text: { content: "（图片）" } }]);
    const message = await nextMessage();
    expect(message.text).toBe("（图片）");
    expect(message.userText).toBe("（图片）");
  });

  it("sets userText to the message text for plain text messages", () => {
    startChannel();
    sdk.handlers.get("message.text")!({
      headers: { req_id: "req-text" },
      body: { msgid: "text-1", chatid: "chat-1", from: { userid: "user-1" }, text: { content: "你好" } },
    });
    expect(messages[0]).toMatchObject({ text: "你好", userText: "你好" });
  });
});
