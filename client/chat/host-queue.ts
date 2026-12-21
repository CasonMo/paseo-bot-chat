import { useRpc, useSubscription } from "@getpaseo/plugin/client";
import { useEffect, useRef } from "react";
import { chatQueuePutRpc, chatQueueWatchRpc, type ChatQueueItem } from "../../shared/rpc";
import { useMemoryQueue, type MemoryQueue, type QueueItemBase } from "./memory-queue";

function newInstanceId(): string {
  const uuid = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto?.randomUUID?.();
  if (uuid) return `queue-${uuid}`;
  return `queue-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Stable comparison for JSON queue items, independent of object key order. */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([left], [right]) => left.localeCompare(right));
  return `{${entries.map(([name, entry]) => `${JSON.stringify(name)}:${stableStringify(entry)}`).join(",")}}`;
}

function sameItems(left: readonly unknown[], right: readonly unknown[]): boolean {
  return stableStringify(left) === stableStringify(right);
}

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

/**
 * A remount starts from the host copy, keeping only local edits or additions that
 * were never synchronized. Unchanged cached items must not overwrite remote pauses
 * or clears.
 */
function mergeAfterHostSnapshot<T extends QueueItemBase>(host: readonly T[], local: readonly T[], synced: readonly T[] | null): T[] {
  if (!synced) {
    const localIds = new Set(local.map((entry) => entry.id));
    return [...host.filter((entry) => !localIds.has(entry.id)), ...local];
  }
  const syncedById = new Map(synced.map((entry) => [entry.id, entry]));
  const localById = new Map(local.map((entry) => [entry.id, entry]));
  const merged = host.map((entry) => {
    const localEntry = localById.get(entry.id);
    const syncedEntry = syncedById.get(entry.id);
    if (!localEntry || !syncedEntry) return entry;
    return stableStringify(localEntry) === stableStringify(syncedEntry) ? entry : localEntry;
  });
  const hostIds = new Set(host.map((entry) => entry.id));
  for (const entry of local) {
    if (syncedById.has(entry.id) || hostIds.has(entry.id)) continue;
    hostIds.add(entry.id);
    merged.push(entry);
  }
  return merged;
}

/**
 * Mirrors one composer queue on the host. A put carries a mutation id the host echoes
 * on its watch event, so this surface recognizes its own writes and ignores stale echoes.
 * While a local edit is unconfirmed it wins over host events; without a mutation id
 * (older host) protection lasts only while the edit is unconfirmed.
 */
export function useHostQueue<T extends QueueItemBase>(queue: MemoryQueue<T>, key: string, onReady?: () => void, onSaveError?: () => void): T[] {
  const save = useRpc(chatQueuePutRpc);
  const items = useMemoryQueue(queue, key);
  const ready = useRef(onReady);
  ready.current = onReady;
  const reportError = useRef(onSaveError);
  reportError.current = onSaveError;

  const saveRef = useRef(save);
  saveRef.current = save;
  const keyRef = useRef(key);
  const instanceRef = useRef<string | null>(null);
  if (!instanceRef.current) instanceRef.current = newInstanceId();
  const sequence = useRef(0);
  const ackedSeq = useRef(0);
  const confirmed = useRef<{ key: string; items: readonly T[] } | null>(null);
  const inFlight = useRef<{ key: string; mutationId: string; seq: number; items: readonly T[] } | null>(null);
  const saving = useRef(false);
  const mounted = useRef(true);
  const flushRef = useRef<() => void>(() => {});
  const errorShown = useRef(false);
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryDelay = useRef(0);

  if (keyRef.current !== key) {
    keyRef.current = key;
    instanceRef.current = newInstanceId();
    sequence.current = 0;
    ackedSeq.current = 0;
    confirmed.current = null;
    inFlight.current = null;
    saving.current = false;
    errorShown.current = false;
    retryDelay.current = 0;
    if (retryTimer.current) {
      clearTimeout(retryTimer.current);
      retryTimer.current = null;
    }
  }

  const ownSequence = (mutationId: string | undefined): number | null => {
    if (!mutationId) return null;
    const prefix = `${instanceRef.current}:`;
    if (!mutationId.startsWith(prefix)) return null;
    const parsed = Number(mutationId.slice(prefix.length));
    return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
  };

  flushRef.current = () => {
    if (saving.current || !mounted.current) return;
    const activeKey = keyRef.current;
    const known = confirmed.current?.key === activeKey ? confirmed.current.items : null;
    if (!known) return;
    const current = queue.read(activeKey) as T[];
    if (sameItems(current, known)) return;
    const seq = ++sequence.current;
    const mutationId = `${instanceRef.current}:${seq}`;
    const instance = instanceRef.current;
    const snapshot = current;
    saving.current = true;
    inFlight.current = { key: activeKey, mutationId, seq, items: snapshot };
    void saveRef.current({ key: activeKey, items: snapshot as unknown as ChatQueueItem[], mutationId })
      .then(() => {
        if (!mounted.current || keyRef.current !== activeKey || instanceRef.current !== instance) return;
        if (inFlight.current?.mutationId === mutationId) inFlight.current = null;
        saving.current = false;
        errorShown.current = false;
        retryDelay.current = 0;
        if (retryTimer.current) {
          clearTimeout(retryTimer.current);
          retryTimer.current = null;
        }
        if (ackedSeq.current < seq) {
          confirmed.current = { key: activeKey, items: snapshot };
          writeSynced(queue, activeKey, snapshot);
          ackedSeq.current = seq;
        }
        flushRef.current();
      })
      .catch((error: unknown) => {
        if (!mounted.current || keyRef.current !== activeKey || instanceRef.current !== instance) return;
        if (inFlight.current?.mutationId === mutationId) inFlight.current = null;
        saving.current = false;
        console.warn("paseo-bot-chat: couldn't save the queued messages", error);
        if (!errorShown.current) {
          errorShown.current = true;
          reportError.current?.();
        }
        retryDelay.current = retryDelay.current ? Math.min(30_000, retryDelay.current * 2) : 2_000;
        if (!retryTimer.current) {
          retryTimer.current = setTimeout(() => {
            retryTimer.current = null;
            flushRef.current();
          }, retryDelay.current);
        }
      });
  };

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (retryTimer.current) clearTimeout(retryTimer.current);
    };
  }, []);

  useEffect(() => {
    if (confirmed.current?.key !== key) return;
    flushRef.current();
  }, [items, key]);

  useSubscription(chatQueueWatchRpc, { key }, (event) => {
    if (keyRef.current !== key) return;
    const host = event.items as unknown as T[];
    const mutationId = (event as { mutationId?: string }).mutationId;
    const seq = ownSequence(mutationId);
    const known = confirmed.current?.key === key ? confirmed.current.items : null;
    if (!known) {
      // First host copy (initial subscription or reconnect). Keep only genuinely
      // unsynced local edits/additions; otherwise the host copy is authoritative.
      const local = queue.read(key) as T[];
      const merged = mergeAfterHostSnapshot(host, local, readSynced<T>(queue, key));
      confirmed.current = { key, items: host };
      writeSynced(queue, key, host);
      if (!sameItems(queue.read(key) as T[], merged)) queue.hydrate(key, merged);
      if (!sameItems(merged, host)) flushRef.current();
      ready.current?.();
      return;
    }
    if (seq !== null) {
      // Echo of one of this surface's own writes.
      if (seq <= ackedSeq.current) {
        ready.current?.();
        return;
      }
      ackedSeq.current = seq;
      confirmed.current = { key, items: host };
      writeSynced(queue, key, host);
      // Local edits made after this write are newer; keep them and persist them next.
      if (!sameItems(queue.read(key) as T[], host)) flushRef.current();
      ready.current?.();
      return;
    }
    // Remote change or a host without mutation ids: protect only unconfirmed local edits.
    const local = queue.read(key) as T[];
    const localDirty = saving.current || inFlight.current !== null || !sameItems(local, known);
    if (localDirty) {
      ready.current?.();
      return;
    }
    if (!sameItems(local, host)) queue.hydrate(key, host);
    confirmed.current = { key, items: host };
    writeSynced(queue, key, host);
    ready.current?.();
  });

  return items;
}
