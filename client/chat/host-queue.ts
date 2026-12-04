import { useRpc, useSubscription } from "@getpaseo/plugin/client";
import { useEffect, useRef } from "react";
import { chatQueuePutRpc, chatQueueWatchRpc, type ChatQueueItem } from "../../shared/rpc";
import { useMemoryQueue, type MemoryQueue, type QueueItemBase } from "./memory-queue";

/**
 * Mirrors one composer queue on the host. The host sends its copy on mount and after
 * every change, so a message queued on one device appears on the others.
 */
export function useHostQueue<T extends QueueItemBase>(queue: MemoryQueue<T>, key: string): T[] {
  const save = useRpc(chatQueuePutRpc);
  const items = useMemoryQueue(queue, key);
  const synced = useRef<{ key: string; value: string } | null>(null);

  useSubscription(chatQueueWatchRpc, { key }, (event) => {
    synced.current = { key, value: JSON.stringify(event.items) };
    queue.hydrate(key, event.items as unknown as T[]);
  });

  useEffect(() => {
    if (synced.current?.key !== key) return;
    const value = JSON.stringify(items);
    if (value === synced.current.value) return;
    void save({ key, items: items as unknown as ChatQueueItem[] }).catch((error: unknown) => {
      console.warn("paseo-bot-chat: couldn't save the queued messages", error);
    });
  }, [items, key, save]);

  return items;
}
