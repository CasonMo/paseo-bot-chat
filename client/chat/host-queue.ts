import { mergeQueue, sameItems } from "./queue-merge";
import { useRpc, useSubscription } from "@getpaseo/plugin/client";
import { useEffect, useMemo, useRef } from "react";
import { chatQueuePutRpc, chatQueueWatchRpc, type ChatQueueItem } from "../../shared/rpc";
import { useMemoryQueue, type MemoryQueue, type QueueItemBase } from "./memory-queue";

function newInstanceId(): string {
  const uuid = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto?.randomUUID?.();
  if (uuid) return `queue-${uuid}`;
  return `queue-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export type QueueError = "read" | "write" | "capacity";

const syncedByQueue = new WeakMap<object, Map<string, readonly QueueItemBase[]>>();

function readSynced<T extends QueueItemBase>(queue: object, key: string): readonly T[] | null {
  const synced = syncedByQueue.get(queue)?.get(key);
  return synced ? (synced as readonly T[]) : null;
}

function writeSynced<T extends QueueItemBase>(queue: object, key: string, items: readonly T[]): void {
  let byKey = syncedByQueue.get(queue);
  if (!byKey) {
    byKey = new Map();
    syncedByQueue.set(queue, byKey);
  }
  byKey.set(key, items);
}

/** The host assigns revisions. Client mutation ids only identify local echoes. */
export function useHostQueue<T extends QueueItemBase>(queue: MemoryQueue<T>, key: string, onReady?: () => void, onSaveError?: (reason: QueueError) => void): T[] {
  const save = useRpc(chatQueuePutRpc);
  const items = useMemoryQueue(queue, key);
  const ready = useRef(onReady);
  ready.current = onReady;
  const reportError = useRef(onSaveError);
  reportError.current = onSaveError;

  const saveRef = useRef(save);
  saveRef.current = save;
  const sync = useMemo(() => {
    let mounted = true;
    const prefix = newInstanceId() + ":";
    let sequence = 0;
    let confirmed: readonly T[] | null = null;
    let revision: number | undefined;
    let inFlight: { mutationId: string; snapshot: T[] } | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let retryDelay = 0;
    let readFailed = false;

    function accept(host: T[], version?: number, base = confirmed) {
      if (!mounted || (revision !== undefined && (version === undefined || version <= revision))) return;
      const local = queue.read(key);
      const merged = mergeQueue(host, local, base ?? readSynced<T>(queue, key));
      revision = version;
      confirmed = host;
      writeSynced(queue, key, host);
      if (!sameItems(local, merged)) queue.hydrate(key, merged);
    }

    async function flush() {
      if (!mounted || inFlight || !confirmed) return;
      const snapshot = queue.read(key);
      if (sameItems(snapshot, confirmed)) return;
      const mutationId = prefix + ++sequence;
      inFlight = { mutationId, snapshot };
      try {
        const result = await saveRef.current({
          key, mutationId, items: snapshot as unknown as ChatQueueItem[],
          ...(revision === undefined ? {} : { expectedRevision: revision }),
        });
        if (!mounted) return;
        if (result?.ok === false) {
          accept(result.items as unknown as T[], result.revision);
        } else {
          // A watch event may already have acknowledged or superseded this write.
          accept(snapshot, result?.revision, snapshot);
        }
        clearTimeout(retryTimer);
        retryDelay = 0;
      } catch (error) {
        if (!mounted) return;
        // A matching watch acknowledgement can arrive before a lost RPC
        // response. Only retry when there are still local changes to persist.
        if (sameItems(queue.read(key), confirmed)) {
          retryDelay = 0;
          clearTimeout(retryTimer);
          return;
        }
        const full = snapshot.length > 50 || /too large to sync|not enough space/i.test(String(error));
        if (!retryDelay) reportError.current?.(full ? "capacity" : "write");
        retryDelay = Math.min(30_000, retryDelay * 2 || 2_000);
        clearTimeout(retryTimer);
        retryTimer = setTimeout(flush, retryDelay);
        return;
      } finally {
        inFlight = null;
      }
      void flush();
    }

    function receive(event: { items: unknown[]; mutationId?: string; revision?: number; unavailable?: true }) {
      if (!mounted) return;
      if (event.unavailable) {
        if (!readFailed && !confirmed) reportError.current?.("read");
        readFailed = true;
        return;
      }
      readFailed = false;
      const host = event.items as T[];
      const own = event.mutationId?.startsWith(prefix);
      if (own && event.mutationId !== inFlight?.mutationId) return;
      if (event.revision === undefined && !event.mutationId && confirmed &&
          (inFlight || !sameItems(queue.read(key), confirmed))) return;
      if (!own) accept(host, event.revision);
      // The stream can overtake the RPC. Acknowledge this exact base before
      // merging a later remote update, even when the original RPC times out.
      else if (inFlight && event.revision !== undefined) accept(host, event.revision, inFlight.snapshot);
      ready.current?.();
      void flush();
    }
    return {
      flush, receive,
      mount() { mounted = true; },
      dispose() { mounted = false; clearTimeout(retryTimer); },
    };
  }, [queue, key]);

  useEffect(() => {
    sync.mount();
    return sync.dispose;
  }, [sync]);
  useEffect(() => { void sync.flush(); }, [items, sync]);
  useSubscription(chatQueueWatchRpc, { key }, sync.receive);
  return items;
}
