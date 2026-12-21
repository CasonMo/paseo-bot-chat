import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useHostQueue } from "../client/chat/host-queue";
import { createMemoryQueue } from "../client/chat/memory-queue";

const rpc = vi.hoisted(() => ({
  put: vi.fn(async (_input: unknown) => ({ ok: true })),
  onEvent: null as ((event: { items: unknown[]; mutationId?: string }) => void) | null,
}));

vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: () => rpc.put,
  useSubscription: (_contract: unknown, _input: unknown, onEvent: (event: { items: unknown[]; mutationId?: string }) => void) => {
    rpc.onEvent = onEvent;
    return { status: "live" };
  },
}));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Item = { id: string; text: string; attachments: { id: string }[]; paused?: boolean };
const item = (id: string): Item => ({ id, text: id, attachments: [] });
const queue = createMemoryQueue<Item>();
let view: Item[] = [];

function Probe({ queueKey, onReady, onSaveError }: { queueKey: string; onReady?: () => void; onSaveError?: () => void }) {
  view = useHostQueue(queue, queueKey, onReady, onSaveError);
  return null;
}

let root: ReactTestRenderer | undefined;
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  rpc.put.mockReset();
  rpc.put.mockImplementation(async () => ({ ok: true }));
  rpc.onEvent = null;
  vi.useRealTimers();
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
    expect(rpc.put).toHaveBeenCalledWith(expect.objectContaining({ key: "chat", items: [item("host"), item("local")], mutationId: expect.any(String) }));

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
    expect(rpc.put).toHaveBeenCalledWith(expect.objectContaining({ key: "chat-early", items: [item("local-early")], mutationId: expect.any(String) }));
  });

  it("accepts a later remote clear even when the initial host queue was empty", async () => {
    const key = "remote-clear";
    await act(async () => { root = create(<Probe queueKey={key} />); });
    await act(async () => rpc.onEvent!({ items: [] }));
    await act(async () => rpc.onEvent!({ items: [item("pending")] }));
    expect(view.map((entry) => entry.id)).toEqual(["pending"]);
    await act(async () => rpc.onEvent!({ items: [] }));
    expect(view).toEqual([]);
  });

  it("applies a remote resume even if the same message was queued before Stop", async () => {
    const key = "remote-resume";
    const one = item("pending");
    await act(async () => { root = create(<Probe queueKey={key} />); });
    await act(async () => rpc.onEvent!({ items: [one] }));
    await act(async () => rpc.onEvent!({ items: [{ ...one, paused: true }] }));
    expect(view).toEqual([{ ...one, paused: true }]);
    await act(async () => rpc.onEvent!({ items: [one] }));
    expect(view).toEqual([one]);
  });

  it.each(["pause", "clear", "resume"] as const)("does not clobber a remote %s made while a previously synced pane was unmounted", async (change) => {
    const key = `away-${change}`;
    await act(async () => { root = create(<Probe queueKey={key} />); });
    const before = change === "resume" ? [{ ...item("old"), paused: true }] : [item("old")];
    const after = change === "clear" ? [] : change === "pause" ? [{ ...item("old"), paused: true }] : [item("old")];
    await act(async () => rpc.onEvent!({ items: before }));
    expect(view).toEqual(before);
    await act(async () => root!.unmount());
    root = undefined;
    await act(async () => { root = create(<Probe queueKey={key} />); });
    await act(async () => rpc.onEvent!({ items: after }));
    expect(view).toEqual(after);
    expect(rpc.put).not.toHaveBeenCalled();
  });

  it("keeps only unsaved local edits and additions against a newer host copy after remounting", async () => {
    const key = "away-merge";
    const first = item("first");
    const second = item("second");
    await act(async () => { root = create(<Probe queueKey={key} />); });
    await act(async () => rpc.onEvent!({ items: [first, second] }));
    await act(async () => root!.unmount());
    root = undefined;

    const edited = { ...first, text: "locally edited" };
    const added = item("added");
    queue.update(key, edited);
    queue.enqueue(key, added);
    await act(async () => { root = create(<Probe queueKey={key} />); });
    await act(async () => rpc.onEvent!({ items: [first, { ...second, paused: true }] }));
    expect(view).toEqual([edited, { ...second, paused: true }, added]);
    expect(rpc.put).toHaveBeenCalledWith(expect.objectContaining({ key, items: [edited, { ...second, paused: true }, added] }));
  });

  it("protects an unconfirmed local edit without mutation ids only until the write settles", async () => {
    const key = "legacy-host";
    const pending: Array<() => void> = [];
    rpc.put.mockImplementation(() => new Promise((resolve) => { pending.push(() => resolve({ ok: true })); }));
    await act(async () => { root = create(<Probe queueKey={key} />); });
    await act(async () => rpc.onEvent!({ items: [] }));
    await act(async () => { queue.enqueue(key, item("local")); });
    // An old echo without a mutation id arrives while the local write is still unconfirmed.
    await act(async () => rpc.onEvent!({ items: [] }));
    expect(view.map((entry) => entry.id)).toEqual(["local"]);
    await act(async () => { pending.shift()!(); await Promise.resolve(); });
    // Once confirmed, a remote value (even one seen before) is applied.
    await act(async () => rpc.onEvent!({ items: [] }));
    expect(view).toEqual([]);
  });

  it("recognizes its own echoes and never lets a delayed older write undo a Stop pause or resume", async () => {
    const key = "chat-race";
    const puts: Array<{ input: { items: Item[]; mutationId?: string }; resolve: () => void }> = [];
    rpc.put.mockImplementation((input: unknown) => new Promise((resolve) => {
      puts.push({ input: input as { items: Item[]; mutationId?: string }, resolve: () => resolve({ ok: true }) });
    }));

    await act(async () => { root = create(<Probe queueKey={key} />); });
    await act(async () => rpc.onEvent!({ items: [] }));

    await act(async () => { queue.enqueue(key, { ...item("b"), paused: false }); });
    expect(puts).toHaveLength(1);
    const first = puts[0]!.input;

    // A Stop pause lands while the earlier unpaused write is still in flight.
    await act(async () => { queue.update(key, { ...item("b"), paused: true }); });
    // The delayed echo of the unpaused queue (no mutation id) must not clear the local pause.
    await act(async () => rpc.onEvent!({ items: [{ ...item("b"), paused: false }] }));
    expect(view[0]?.paused).toBe(true);

    // Finish the first write and persist the newer paused state.
    await act(async () => { puts[0]!.resolve(); await Promise.resolve(); });
    expect(puts).toHaveLength(2);
    const second = puts[1]!.input;
    // A late echo of the first write is recognized and ignored.
    await act(async () => rpc.onEvent!({ items: first.items, mutationId: first.mutationId }));
    expect(view[0]?.paused).toBe(true);
    // Resolve the pause write and echo it.
    await act(async () => { puts[1]!.resolve(); await Promise.resolve(); });
    await act(async () => rpc.onEvent!({ items: second.items, mutationId: second.mutationId }));
    expect(view[0]?.paused).toBe(true);

    rpc.put.mockClear();
    // Resume locally; echoes of the paused write before and after confirmation are ignored.
    await act(async () => { queue.update(key, item("b")); });
    expect(rpc.put).toHaveBeenCalledTimes(1);
    const resume = (rpc.put.mock.calls[0]![0] as { mutationId?: string }).mutationId;
    await act(async () => rpc.onEvent!({ items: second.items, mutationId: second.mutationId }));
    expect(view[0]?.paused).toBeUndefined();
    await act(async () => { puts[2]!.resolve(); await Promise.resolve(); });
    await act(async () => rpc.onEvent!({ items: second.items, mutationId: second.mutationId }));
    expect(view[0]?.paused).toBeUndefined();
    // The confirmed echo is harmless and causes no extra write.
    await act(async () => rpc.onEvent!({ items: [item("b")], mutationId: resume }));
    expect(view[0]?.paused).toBeUndefined();
    expect(rpc.put).toHaveBeenCalledTimes(1);
  });

  it("does not mistake another client's mutation id with the same sequence number for its own echo", async () => {
    const key = "external-mutation";
    await act(async () => { root = create(<Probe queueKey={key} />); });
    await act(async () => rpc.onEvent!({ items: [] }));
    await act(async () => { queue.enqueue(key, item("mine")); });
    const ownMutation = (rpc.put.mock.calls[0]![0] as { mutationId: string }).mutationId;
    expect(ownMutation.endsWith(":1")).toBe(true);
    await act(async () => rpc.onEvent!({ items: [item("remote")], mutationId: "q1:1" }));
    expect(view.map((entry) => entry.id)).toEqual(["remote"]);
    // Our next local write still uses a distinct prefix.
    await act(async () => { queue.enqueue(key, item("second")); });
    expect((rpc.put.mock.calls[1]![0] as { mutationId: string }).mutationId).not.toBe("q1:1");
  });

  it("shows visible feedback and retries a failed queue save without losing local changes", async () => {
    const key = "save-failure";
    const onSaveError = vi.fn();
    vi.useFakeTimers();
    let attempts = 0;
    rpc.put.mockImplementation(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("offline");
      return { ok: true };
    });
    await act(async () => { root = create(<Probe queueKey={key} onSaveError={onSaveError} />); });
    await act(async () => rpc.onEvent!({ items: [] }));
    await act(async () => { queue.enqueue(key, item("kept")); });
    expect(attempts).toBe(1);
    expect(onSaveError).toHaveBeenCalledTimes(1);
    expect(view.map((entry) => entry.id)).toEqual(["kept"]);
    // An old echo cannot wipe the unconfirmed local change while the save is failing.
    await act(async () => rpc.onEvent!({ items: [] }));
    expect(view.map((entry) => entry.id)).toEqual(["kept"]);
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(attempts).toBe(2);
    expect(onSaveError).toHaveBeenCalledTimes(1);
    expect(view.map((entry) => entry.id)).toEqual(["kept"]);
  });
});
