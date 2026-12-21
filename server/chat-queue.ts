import { join } from "node:path";
import { z } from "zod";
import { ChatQueueItemSchema, type ChatQueueItem } from "../shared/rpc";
import { pluginDataPath } from "./bot-home";
import { atomicWrite, readRegularText } from "./files";

// Queues are host work state: one file lets every surface read the same messages
// without putting large attachments into the settings document.
const FILE_LIMIT = 64 * 1024 * 1024;
const QUEUE_BYTES = 32 * 1024 * 1024;
const MAX_ITEMS = 50;

const StoreSchema = z.object({ queues: z.record(z.string(), z.array(ChatQueueItemSchema)) });
type Stored = z.infer<typeof StoreSchema>;

function storePath(): string {
  return join(pluginDataPath(), "chat-queues.json");
}

async function load(): Promise<Stored> {
  const text = await readRegularText(storePath(), FILE_LIMIT);
  if (text === null) return { queues: {} };
  try {
    return StoreSchema.parse(JSON.parse(text));
  } catch (error) {
    throw new Error("Couldn't read the queued messages. The existing file was kept intact.", { cause: error });
  }
}

let pending: Promise<unknown> = Promise.resolve();

function update<T>(change: (queues: Stored["queues"]) => { queues: Stored["queues"]; result: T }): Promise<T> {
  const run = async () => {
    const { queues, result } = change((await load()).queues);
    await atomicWrite(storePath(), JSON.stringify({ queues }, null, 2));
    return result;
  };
  const next = pending.then(run);
  pending = next.catch(() => {});
  return next;
}

const listeners = new Map<string, Set<(items: ChatQueueItem[], mutationId?: string) => void>>();

function notify(key: string, items: ChatQueueItem[], mutationId?: string): void {
  for (const listener of listeners.get(key) ?? []) listener(items, mutationId);
}

export async function readChatQueue(key: string): Promise<ChatQueueItem[]> {
  return (await load()).queues[key] ?? [];
}

export async function writeChatQueue(key: string, items: readonly ChatQueueItem[], mutationId?: string): Promise<void> {
  const parsed = z.array(ChatQueueItemSchema).max(MAX_ITEMS).parse(items);
  if (Buffer.byteLength(JSON.stringify(parsed)) > QUEUE_BYTES) throw new Error("This queue is too large to sync. Send or remove an attachment first.");
  await update((queues) => {
    const next = { ...queues };
    if (parsed.length) next[key] = parsed;
    else delete next[key];
    return { queues: next, result: null };
  });
  notify(key, parsed, mutationId);
}

export function subscribeChatQueue(key: string, listener: (items: ChatQueueItem[], mutationId?: string) => void): () => void {
  const set = listeners.get(key) ?? new Set();
  set.add(listener);
  listeners.set(key, set);
  return () => {
    set.delete(listener);
    if (!set.size) listeners.delete(key);
  };
}
