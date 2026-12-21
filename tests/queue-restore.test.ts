import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readChatQueue, subscribeChatQueue, writeChatQueue } from "../server/chat-queue";
import { chatQueuePutRpc, chatQueueWatchRpc, type ChatQueueItem } from "../shared/rpc";

let home: string;
const previousHome = process.env.PASEO_HOME;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "paseo-bot-chat-queue-restore-"));
  process.env.PASEO_HOME = home;
});

afterEach(async () => {
  if (previousHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previousHome;
  await rm(home, { recursive: true, force: true });
});

const base = (id: string): ChatQueueItem => ({ id, text: id, attachments: [] });

describe("room queue restore through the real RPC schemas and host store", () => {
  it("keeps per-member prompts, stable ids, targets and pause state across put → store → watch", async () => {
    const original: ChatQueueItem = {
      ...base("saved-id"),
      messageId: "saved-receipt",
      targets: ["planner", "reviewer"],
      prompts: { planner: "original planner prompt", reviewer: "original reviewer prompt" },
      pausedTargets: ["planner"],
    };
    const put = chatQueuePutRpc.input.parse({ key: "demo-topic", items: [original] });
    await writeChatQueue(put.key, put.items);
    const snapshot = chatQueueWatchRpc.event.parse({ items: await readChatQueue(put.key) });
    expect(snapshot.items).toEqual([original]);

    // The subscribe → watch path used by the client keeps the same rendered prompt and id.
    const seen: ChatQueueItem[][] = [];
    const stop = subscribeChatQueue("demo-topic", (items) => seen.push(chatQueueWatchRpc.event.parse({ items }).items));
    const next = chatQueueWatchRpc.event.parse({ items: snapshot.items }).items;
    await writeChatQueue("demo-topic", next);
    stop();
    expect(seen).toEqual([[original]]);
  });

  it("restores a private paused item and a legacy item without inventing new fields", async () => {
    const paused: ChatQueueItem = { ...base("queued-1"), messageId: "receipt-1", paused: true };
    const legacy: ChatQueueItem = base("legacy-1");
    const put = chatQueuePutRpc.input.parse({ key: "agent:local:agent-1", items: [paused, legacy] });
    await writeChatQueue(put.key, put.items);
    const snapshot = chatQueueWatchRpc.event.parse({ items: await readChatQueue(put.key) });
    expect(snapshot.items).toEqual([paused, legacy]);
    expect("messageId" in snapshot.items[1]!).toBe(false);
    expect("paused" in snapshot.items[1]!).toBe(false);
  });

  it("echoes an optional mutation id to watchers while remaining valid without one", async () => {
    const received: Array<{ items: ChatQueueItem[]; mutationId?: string }> = [];
    const stop = subscribeChatQueue("demo-mutation", (items, mutationId) => {
      received.push(chatQueueWatchRpc.event.parse({ items, ...(mutationId ? { mutationId } : {}) }));
    });
    const put = chatQueuePutRpc.input.parse({ key: "demo-mutation", items: [base("m1")], mutationId: "client-1:7" });
    await writeChatQueue(put.key, put.items, put.mutationId);
    await writeChatQueue("demo-mutation", [base("m2")]);
    stop();
    expect(received).toEqual([
      { items: [base("m1")], mutationId: "client-1:7" },
      { items: [base("m2")] },
    ]);
    expect(chatQueueWatchRpc.event.parse({ items: [] })).toEqual({ items: [] });
  });
});
