import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useHostQueue } from "../client/chat/host-queue";
import { createMemoryQueue } from "../client/chat/memory-queue";

const rpc = vi.hoisted(() => ({
  put: vi.fn(async (_input: unknown) => ({ ok: true })),
  onEvent: null as ((event: { items: unknown[] }) => void) | null,
}));

vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: () => rpc.put,
  useSubscription: (_contract: unknown, _input: unknown, onEvent: (event: { items: unknown[] }) => void) => {
    rpc.onEvent = onEvent;
    return { status: "live" };
  },
}));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Item = { id: string; text: string; attachments: { id: string }[] };
const item = (id: string): Item => ({ id, text: id, attachments: [] });
const queue = createMemoryQueue<Item>();
let view: Item[] = [];

function Probe({ queueKey, onReady }: { queueKey: string; onReady?: () => void }) {
  view = useHostQueue(queue, queueKey, onReady);
  return null;
}

let root: ReactTestRenderer | undefined;
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  rpc.put.mockClear();
  rpc.onEvent = null;
});

describe("host chat queue hook", () => {
  it("adopts the host copy and writes later local changes back", async () => {
    await act(async () => { root = create(<Probe queueKey="chat" />); });
    expect(view).toEqual([]);
    expect(rpc.put).not.toHaveBeenCalled();

    await act(async () => rpc.onEvent!({ items: [item("host")] }));
    expect(view.map((entry) => entry.id)).toEqual(["host"]);
    expect(rpc.put).not.toHaveBeenCalled();

    await act(async () => { queue.enqueue("chat", item("local")); });
    expect(rpc.put).toHaveBeenCalledWith({ key: "chat", items: [item("host"), item("local")] });

    rpc.put.mockClear();
    await act(async () => rpc.onEvent!({ items: [item("host"), item("local")] }));
    expect(rpc.put).not.toHaveBeenCalled();

    await act(async () => rpc.onEvent!({ items: [] }));
    expect(view).toEqual([]);
    expect(rpc.put).not.toHaveBeenCalled();
  });

  it("reports readiness only after the host copy arrives", async () => {
    const ready = vi.fn();
    await act(async () => { root = create(<Probe queueKey="chat-ready" onReady={ready} />); });
    expect(ready).not.toHaveBeenCalled();
    await act(async () => rpc.onEvent!({ items: [] }));
    expect(ready).toHaveBeenCalledTimes(1);
  });

  it("keeps a local item queued before the first host copy arrives", async () => {
    queue.enqueue("chat-early", item("local-early"));
    await act(async () => { root = create(<Probe queueKey="chat-early" />); });
    await act(async () => rpc.onEvent!({ items: [] }));
    expect(view.map((entry) => entry.id)).toEqual(["local-early"]);
    expect(rpc.put).toHaveBeenCalledWith({ key: "chat-early", items: [item("local-early")] });
  });
});
