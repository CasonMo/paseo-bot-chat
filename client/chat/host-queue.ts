import { useRpc, useSubscription } from "@getpaseo/plugin/client";
import { useEffect, useRef } from "react";
import { chatQueuePutRpc, chatQueueWatchRpc, type ChatQueueItem } from "../../shared/rpc";
import { useMemoryQueue, type MemoryQueue, type QueueItemBase } from "./memory-queue";

/**
 * Mirrors one composer queue on the host. The host sends its copy on mount and after
 * every change, so a message queued on one device appears on the others.
 */
export function useHostQueue<T extends QueueItemBase>(queue: MemoryQueue<T>, key: string, onReady?: () => void): T[] {
  const save = useRpc(chatQueuePutRpc);
  const items = useMemoryQueue(queue, key);
  const synced = useRef<{ key: string; items: T[] } | null>(null);
  const ready = useRef(onReady);
  ready.current = onReady;

  useSubscription(chatQueueWatchRpc, { key }, (event) => {
    const host = event.items as unknown as T[];
    if (synced.current?.key !== key) {
      const local = queue.read(key);
      const ids = new Set(host.map((item) => item.id));
      const extra = local.filter((item) => !ids.has(item.id));
      queue.hydrate(key, [...host, ...extra]);
      // Force the save effect to write the merged local items back to the host.
      synced.current = { key, items: extra.length ? host : queue.read(key) };
    } else {
      queue.hydrate(key, host);
      synced.current = { key, items: queue.read(key) };
    }
    ready.current?.();
  });

  useEffect(() => {
    if (synced.current?.key !== key || items === synced.current.items) return;
    void save({ key, items: items as unknown as ChatQueueItem[] }).catch((error: unknown) => {
      console.warn("paseo-bot-chat: couldn't save the queued messages", error);
    });
  }, [items, key, save]);

  return items;
}
