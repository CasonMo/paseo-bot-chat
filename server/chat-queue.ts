import { join } from "node:path";
import { z } from "zod";
import { ChatQueueItemSchema, type ChatQueueItem } from "../shared/rpc";
import { pluginDataPath } from "./bot-home";
import { jsonStore } from "./json-store";

// Earlier versions could grow a 64 MiB store by a further 32 MiB before
// refusing to read it. Allow that data back in, and bound the final write.
const QUEUE_BYTES = 32 * 1024 * 1024;
const itemsSchema = z.array(ChatQueueItemSchema).max(50);
const revisions = z.record(z.string(), z.number().int().nonnegative().safe());
const storeSchema = z.object({
  queues: z.record(z.string(), itemsSchema),
  revisions: revisions.default({}),
  guarded: z.record(z.string(), z.boolean()).default({}),
});
const store = jsonStore<z.infer<typeof storeSchema>>(
  () => join(pluginDataPath(), "chat-queues.json"),
  128 * 1024 * 1024,
  storeSchema.parse,
  () => ({ queues: {}, revisions: {}, guarded: {} }),
  "the queued messages",
);

type Snapshot = { items: ChatQueueItem[]; revision: number };
type SaveResult = { ok: true; revision: number } | ({ ok: false } & Snapshot);
type Listener = (items: ChatQueueItem[], mutationId?: string, revision?: number) => void;
const listeners = new Map<string, Set<Listener>>();

function snapshot(data: z.infer<typeof storeSchema>, key: string): Snapshot {
  return {
    items: Object.hasOwn(data.queues, key) ? data.queues[key]! : [],
    revision: Object.hasOwn(data.revisions, key) ? data.revisions[key]! : 0,
  };
}

export async function readQueueSnapshot(key: string): Promise<Snapshot> {
  return snapshot(await store.read(), key);
}

export async function readChatQueue(key: string): Promise<ChatQueueItem[]> {
  return (await readQueueSnapshot(key)).items;
}

export async function putChatQueue(key: string, items: readonly ChatQueueItem[], mutationId?: string, expectedRevision?: number): Promise<SaveResult> {
  const parsed = itemsSchema.parse(items);
  if (Buffer.byteLength(JSON.stringify(parsed)) > QUEUE_BYTES) throw new Error("This queue is too large to sync. Send or remove an attachment first.");
  if (new Set(parsed.map((item) => item.id)).size !== parsed.length) throw new Error("Duplicate queue item.");
  const result = await store.update<SaveResult>((data) => {
    const current = snapshot(data, key);
    if (expectedRevision !== undefined && expectedRevision !== current.revision) {
      return { result: { ok: false, ...current } };
    }
    // A legacy client can keep editing a legacy queue until a versioned writer
    // takes ownership. It cannot replace a guarded queue from a stale snapshot.
    if (expectedRevision === undefined && data.guarded[key] === true) {
      throw new Error("Reopen Bot Chat before editing this queue.");
    }
    const revision = current.revision + 1;
    if (!Number.isSafeInteger(revision)) throw new Error("Queue revision limit reached.");
    const queues = { ...data.queues, [key]: parsed };
    if (!parsed.length) delete queues[key];
    // Retain the revision after deletion to fence off delayed writes.
    const next = {
      queues,
      revisions: { ...data.revisions, [key]: revision },
      guarded: expectedRevision === undefined ? data.guarded : { ...data.guarded, [key]: true },
    };
    return { next, result: { ok: true, revision } };
  });
  if (result.ok) {
    for (const listener of listeners.get(key) ?? []) listener(parsed, mutationId, result.revision);
  }
  return result;
}

export async function writeChatQueue(key: string, items: readonly ChatQueueItem[], mutationId?: string): Promise<void> {
  await putChatQueue(key, items, mutationId);
}

export function subscribeChatQueue(key: string, listener: Listener): () => void {
  const set = listeners.get(key) ?? new Set();
  set.add(listener);
  listeners.set(key, set);
  return () => {
    set.delete(listener);
    if (!set.size) listeners.delete(key);
  };
}

type QueueEvent = { items: ChatQueueItem[]; mutationId?: string; revision?: number; unavailable?: true };

/** A failed initial read is unknown. Retry until a real snapshot or a newer
 * notification arrives, keeping the composer gated until then. */
export function watchChatQueue(key: string, signal: AbortSignal, push: (event: QueueEvent) => Promise<unknown>): void {
  if (signal.aborted) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let latest = -1;
  const retry = () => {
    if (signal.aborted || timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      void load();
    }, 3000);
    timer.unref?.();
  };
  const emit = async (event: QueueEvent) => {
    if (signal.aborted || event.revision === undefined || event.revision <= latest) return;
    try {
      await push(event);
      latest = Math.max(latest, event.revision);
    } catch {
      // A failed push must not advance the acknowledged revision.
      retry();
    }
  };
  const load = async () => {
    try {
      await emit(await readQueueSnapshot(key));
    } catch {
      if (signal.aborted) return;
      retry();
      if (latest < 0) await push({ items: [], unavailable: true }).catch(() => {});
    }
  };
  const stop = subscribeChatQueue(key, (items, mutationId, revision) => {
    void emit({ items, mutationId, revision });
  });
  signal.addEventListener("abort", () => { clearTimeout(timer); stop(); }, { once: true });
  void load();
}
