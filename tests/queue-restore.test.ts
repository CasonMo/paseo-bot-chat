import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pluginDataPath } from "../server/bot-home";
import { putChatQueue, readChatQueue, readQueueSnapshot, subscribeChatQueue, watchChatQueue, writeChatQueue } from "../server/chat-queue";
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
      recommendationTurnKey: JSON.stringify(["agent-1", "turn-1"]),
      suggestion: true,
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
    const paused: ChatQueueItem = { ...base("queued-1"), messageId: "receipt-1", paused: true, recommendationTurnKey: JSON.stringify(["agent-2", "turn-1"]) };
    const legacy: ChatQueueItem = base("legacy-1");
    const typed: ChatQueueItem = { ...paused, id: "queued-2", messageId: "receipt-2", suggestion: false };
    const put = chatQueuePutRpc.input.parse({ key: "agent:local:agent-1", items: [paused, legacy, typed] });
    await writeChatQueue(put.key, put.items);
    const snapshot = chatQueueWatchRpc.event.parse({ items: await readChatQueue(put.key) });
    expect(snapshot.items).toEqual([paused, legacy, typed]);
    expect("messageId" in snapshot.items[1]!).toBe(false);
    expect("paused" in snapshot.items[1]!).toBe(false);
    expect("recommendationTurnKey" in snapshot.items[1]!).toBe(false);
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

it("rejects stale versioned and unversioned writes even after a queue was deleted", async () => {
  const key = "shared";
  await writeChatQueue(key, [base("legacy")]);
  const initial = await readQueueSnapshot(key);
  const writes = await Promise.all(["a", "b"].map((id) =>
    putChatQueue(key, [...initial.items, base(id)], id, initial.revision),
  ));
  const revision = initial.revision + 1;
  expect(writes).toEqual([
    { ok: true, revision },
    { ok: false, items: [base("legacy"), base("a")], revision },
  ]);
  expect(await putChatQueue(key, [], "clear", revision)).toEqual({ ok: true, revision: revision + 1 });
  expect(await putChatQueue(key, [base("late")], "late", revision)).toEqual({ ok: false, items: [], revision: revision + 1 });
  await expect(writeChatQueue(key, [base("legacy")])).rejects.toThrow("Reopen");
  expect(await readQueueSnapshot(key)).toEqual({ items: [], revision: revision + 1 });
});

it("retries a failed initial subscription push without advancing the revision", async () => {
  const controller = new AbortController();
  const push = vi.fn(async (_event: unknown) => {}).mockRejectedValueOnce(new Error("offline"));
  await writeChatQueue("retry", [base("a")]);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    watchChatQueue("retry", controller.signal, push);
    await vi.waitFor(() => expect(push).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(3000);
    await vi.waitFor(() => expect(push).toHaveBeenCalledTimes(2));
    expect(push).toHaveBeenLastCalledWith({ items: [base("a")], revision: 1 });
  } finally {
    controller.abort();
    vi.useRealTimers();
  }
});

it("keeps a failed read distinct from an empty queue and retries the first snapshot", async () => {
  const controller = new AbortController();
  const push = vi.fn(async (_event: unknown) => {});
  await mkdir(pluginDataPath(), {recursive: true});
  const path = join(pluginDataPath(), "chat-queues.json");
  await writeFile(path, "{");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    watchChatQueue("retry", controller.signal, push);
    await vi.waitFor(() => expect(push).toHaveBeenCalledWith({ items: [], unavailable: true }));
    await writeFile(path, JSON.stringify({queues: {retry: [base("kept")]}}));
    await vi.advanceTimersByTimeAsync(3000);
    await vi.waitFor(() => expect(push).toHaveBeenLastCalledWith({ items: [base("kept")], revision: 0 }));
  } finally {
    controller.abort();
    vi.useRealTimers();
  }
});
