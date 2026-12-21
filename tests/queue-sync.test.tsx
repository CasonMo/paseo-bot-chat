import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, create } from "react-test-renderer";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pluginDataPath } from "../server/bot-home";
import { readChatQueue, subscribeChatQueue, writeChatQueue, putChatQueue, readQueueSnapshot } from "../server/chat-queue";
import { chatQueuePutRpc, chatQueueWatchRpc, type ChatQueueItem } from "../shared/rpc";
import { mergeQueue, sameItems } from "../client/chat/queue-merge";
import { useHostQueue } from "../client/chat/host-queue";
import { createMemoryQueue } from "../client/chat/memory-queue";

const rpc = vi.hoisted(() => ({ put: vi.fn(), events: [] as Array<(arg: unknown) => void> }));
vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: () => rpc.put,
  useSubscription: (_a: unknown, _b: unknown, f: (arg: unknown) => void) => {
    rpc.events.push(f);
  },
}));
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "queue-sync-"));
  vi.stubEnv("PASEO_HOME", dir);
  expect(pluginDataPath().startsWith(dir + "/")).toBe(true);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(dir, { recursive: true, force: true });
});
const item = (id: string): ChatQueueItem => ({ id, text: id, messageId: "demo-" + id, attachments: [] });
it.each(["append", "pause"])("same base, two open clients writing %s", async (mode) => {
  rpc.events = [];
  rpc.put.mockReset();
  const key = "demo-queue";
  const clients = [createMemoryQueue<ChatQueueItem>(), createMemoryQueue<ChatQueueItem>()];
  const original = mode === "pause" ? [item("original")] : [];
  await writeChatQueue(key, original);
  const writes: Array<() => Promise<void>> = [];
  rpc.put.mockImplementation(
    (raw) =>
      new Promise((resolve) => {
        const input = chatQueuePutRpc.input.parse(raw);
        writes.push(async () => {
          const result = await putChatQueue(input.key, input.items, input.mutationId, input.expectedRevision);
          resolve(chatQueuePutRpc.output.parse(result));
        });
      }),
  );
  const Probe = ({ index }: { index: number }) => {
    useHostQueue(clients[index]!, key);
    return null;
  };
  let root: ReturnType<typeof create>;
  await act(async () => {
    root = create(
      <>
        <Probe index={0} />
        <Probe index={1} />
      </>,
    );
  });
  const callbacks = rpc.events.slice(0, 2);
  const stop = subscribeChatQueue(key, (items, mutationId, revision) => {
    for (const f of callbacks) f(chatQueueWatchRpc.event.parse({ items, mutationId, revision }));
  });
  try {
    await act(async () => {
      for (const f of callbacks) f(await readQueueSnapshot(key));
    });
    await act(async () => {
      if (mode === "append") clients[0].enqueue(key, item("A"));
      else clients[0].update(key, { ...item("original"), paused: true });
      clients[1].enqueue(key, item("B"));
    });
    expect(writes).toHaveLength(2);
    for (let i = 0; i < 6 && writes.length; i++)
      await act(async () => {
        await writes.shift()!();
      });
    const actual = await readChatQueue(key);
    expect(clients.map((client) => client.read(key))).toEqual([actual, actual]);
    expect(rpc.put).toHaveBeenCalledTimes(3);
    if (mode === "append") expect(actual.map((x) => x.id).sort()).toEqual(["A", "B"]);
    else expect(actual.find((x) => x.id === "original")?.paused).toBe(true);
  } finally {
    stop();
    await act(async () => root!.unmount());
  }
});

it("merges disjoint delivery receipts and a concurrent member pause", () => {
  const original = { ...item("a"), targets: ["one", "two", "three"] };
  const result = mergeQueue<ChatQueueItem>(
    [{ ...original, targets: ["one", "three"], pausedTargets: ["three"] }],
    [{ ...original, targets: ["two", "three"] }],
    [original],
  );
  expect(result).toEqual([{ ...original, targets: ["three"], pausedTargets: ["three"] }]);
  expect(mergeQueue([{ ...original, targets: ["two"] }], [{ ...original, targets: ["one"] }], [original])).toEqual([]);
});

it("keeps the edited payload when an old receipt and a pause arrive", () => {
  const original = item("a");
  const edited = { ...original, text: "new", messageId: "new" };
  expect(mergeQueue([edited], [], [original])).toEqual([edited]);
  expect(mergeQueue([edited], [{ ...original, paused: true }], [original])).toEqual([{ ...edited, paused: true }]);
  expect(mergeQueue([], [edited], [original])).toEqual([]);
});

it("preserves an in-flight edit when the watch acknowledgement precedes the RPC and a remote append", async () => {
  const key = "ahead";
  rpc.events = [];
  const queue = createMemoryQueue<ChatQueueItem>();
  let finish!: (result: { ok: true; revision: number }) => void;
  rpc.put
    .mockReset()
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    )
    .mockResolvedValue({ ok: true, revision: 3 });
  const Probe = () => {
    useHostQueue(queue, key);
    return null;
  };
  let root!: ReturnType<typeof create>;
  await act(async () => {
    root = create(<Probe />);
  });
  const push = rpc.events[0]!;
  try {
    await act(async () => push({ revision: 0, items: [] }));
    await act(async () => queue.enqueue(key, item("A")));
    const sent = rpc.put.mock.calls[0]![0];
    await act(async () => {
      queue.update(key, { ...item("A"), paused: true });
      push({ ...sent, revision: 1 });
      push({ items: [item("A"), item("B")], revision: 2 });
      finish({ ok: true, revision: 1 });
    });
    await act(async () => push({ items: [], revision: 1 }));
    expect(queue.read(key)).toEqual([{ ...item("A"), paused: true }, item("B")]);
    expect(rpc.put).toHaveBeenLastCalledWith(expect.objectContaining({ expectedRevision: 2, items: queue.read(key) }));
  } finally {
    await act(async () => root.unmount());
  }
});

it("compares JSON by content across serialization, including optional fields", () => {
  const before = { ...item("a"), paused: undefined, prompts: { planner: "go", reviewer: "check" } };
  const after = { ...item("a"), prompts: { reviewer: "check", planner: "go" } };
  expect(sameItems([before], [after])).toBe(true);
  expect(sameItems([before], [{ ...after, paused: true }])).toBe(false);
});
