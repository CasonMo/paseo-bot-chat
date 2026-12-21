import { useSyncExternalStore } from "react";
import { enqueue, takeQueued } from "./composer/logic";

export interface QueueItemBase {
  id: string;
  text: string;
  attachments: readonly unknown[];
}

/** One in-memory, per-key queue with the operations both composers need. */
export function createMemoryQueue<T extends QueueItemBase>() {
  const queues = new Map<string, T[]>();
  const listeners = new Set<() => void>();
  const EMPTY: T[] = [];

  const emit = () => { for (const listener of listeners) listener(); };
  const subscribe = (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); };
  const read = (key: string): T[] => queues.get(key) ?? EMPTY;
  const write = (key: string, next: T[]) => {
    if (next.length === 0) queues.delete(key);
    else queues.set(key, next);
    emit();
  };

  return {
    subscribe,
    read,
    /** Replaces a key with the host's copy when a client reconnects. */
    hydrate(key: string, items: readonly T[]) { write(key, [...items]); },
    clear(key: string) { write(key, []); },
    enqueue(key: string, message: T) { write(key, enqueue(read(key), message)); },
    take(key: string, id: string): T | null {
      const { item, rest } = takeQueued(read(key), id);
      if (item) write(key, rest);
      return item;
    },
    remove(key: string, id: string) { write(key, read(key).filter((entry) => entry.id !== id)); },
    update(key: string, message: T) {
      const current = read(key);
      if (!current.some((entry) => entry.id === message.id)) return;
      write(key, current.map((entry) => (entry.id === message.id ? message : entry)));
    },
    map(key: string, mutate: (items: readonly T[]) => T[]) {
      write(key, mutate(read(key)));
    },
    prioritize(key: string, id: string) {
      const current = read(key);
      const found = current.find((entry) => entry.id === id);
      if (!found || current[0]?.id === id) return;
      write(key, [found, ...current.filter((entry) => entry.id !== id)]);
    },
    requeueFront(key: string, message: T) { write(key, [message, ...read(key).filter((entry) => entry.id !== message.id)]); },
  };
}

export type MemoryQueue<T extends QueueItemBase> = ReturnType<typeof createMemoryQueue<T>>;

export function useMemoryQueue<T extends QueueItemBase>(queue: MemoryQueue<T>, key: string): T[] {
  return useSyncExternalStore(queue.subscribe, () => queue.read(key), () => queue.read(key));
}
