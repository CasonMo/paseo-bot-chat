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
  const synced = useRef<{ key: string; items: T[] } | null>(null);

  useSubscription(chatQueueWatchRpc, { key }, (event) => {
    queue.hydrate(key, event.items as unknown as T[]);
    synced.current = { key, items: queue.read(key) };
  });

  useEffect(() => {
    if (synced.current?.key !== key || items === synced.current.items) return;
    void save({ key, items: items as unknown as ChatQueueItem[] }).catch((error: unknown) => {
      console.warn("paseo-bot-chat: couldn't save the queued messages", error);
    });
  }, [items, key, save]);

  return items;
}
