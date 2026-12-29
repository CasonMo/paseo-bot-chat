import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readChatQueue, subscribeChatQueue, writeChatQueue } from "../server/chat-queue";
import type { ChatQueueItem } from "../shared/rpc";

let home: string;
const previousHome = process.env.PASEO_HOME;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "paseo-bot-chat-queue-"));
  process.env.PASEO_HOME = home;
});

afterEach(async () => {
  if (previousHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previousHome;
  await rm(home, { recursive: true, force: true });
});

const message = (id: string, text = id): ChatQueueItem => ({ id, text, attachments: [] });

describe("host chat queue", () => {
  it("keeps one queue per key and removes keys that become empty", async () => {
    await writeChatQueue("chat-1", [message("a"), message("b")]);
    await writeChatQueue("room-1:thread-1", [message("c")]);
    expect((await readChatQueue("chat-1")).map((item) => item.id)).toEqual(["a", "b"]);
    expect((await readChatQueue("room-1:thread-1")).map((item) => item.id)).toEqual(["c"]);

    await writeChatQueue("chat-1", [message("b")]);
    expect((await readChatQueue("chat-1")).map((item) => item.id)).toEqual(["b"]);
    await writeChatQueue("chat-1", []);
    expect(await readChatQueue("chat-1")).toEqual([]);
  });

  it("notifies open composers after a write", async () => {
    const seen: string[][] = [];
    const stop = subscribeChatQueue("chat-1", (items) => seen.push(items.map((item) => item.id)));
    await writeChatQueue("chat-1", [message("a")]);
    await writeChatQueue("chat-1", [message("a"), message("b")]);
    stop();
    await writeChatQueue("chat-1", [message("c")]);
    expect(seen).toEqual([["a"], ["a", "b"]]);
  });

  it("rejects a queue that no composer could have produced", async () => {
    await expect(writeChatQueue("chat-1", [{ id: "a", text: "x", attachments: [], extra: true } as never])).resolves.toBeUndefined();
    await expect(writeChatQueue("chat-1", [{ id: "", text: "x", attachments: [] } as never])).rejects.toThrow();
  });

  it("keeps the quoted member id for room routing retries", async () => {
    await writeChatQueue("room-1:thread-1", [{
      id: "a", text: "继续", attachments: [], targets: ["bot-2"],
      quote: { text: "Bob 的回复", role: "assistant", botId: "bot-2" },
    }]);
    expect((await readChatQueue("room-1:thread-1"))[0]?.quote).toEqual({ text: "Bob 的回复", role: "assistant", botId: "bot-2" });
  });
});
