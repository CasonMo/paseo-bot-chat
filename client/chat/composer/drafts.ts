import { useSyncExternalStore } from "react";
import { appendDraftText, type QueuedMessage } from "./logic";
import { createMemoryQueue } from "../memory-queue";
import { useDeviceStorage } from "./storage";
import type { DeviceStore } from "../../device-store";
import { ComposerDraftStore } from "./draft-store";
import { mutateDraft } from "./draft-mutations";
import { isDraftAttachmentPending, isDraftCreationPending, subscribeDraftCreation } from "./draft-creation";
import { useHostQueue, type QueueError } from "../host-queue";

// ---------------------------------------------------------------- drafts

const stores = new WeakMap<DeviceStore, ComposerDraftStore>();
export function useDraftStore(): ComposerDraftStore {
  const storage = useDeviceStorage();
  let store = stores.get(storage);
  if (!store) { store = new ComposerDraftStore(storage); stores.set(storage, store); }
  return store;
}

export function useDraftCreationPending(store: ComposerDraftStore, key: string): boolean {
  return useSyncExternalStore(
    (listener) => subscribeDraftCreation(store, key, listener),
    () => isDraftCreationPending(store, key),
    () => isDraftCreationPending(store, key),
  );
}

export function useDraftAttachmentPending(store: ComposerDraftStore, key: string): boolean {
  return useSyncExternalStore(
    (listener) => subscribeDraftCreation(store, key, listener),
    () => isDraftAttachmentPending(store, key),
    () => isDraftAttachmentPending(store, key),
  );
}

export async function insertDraftText(store: ComposerDraftStore, key: string, text: string): Promise<void> {
  if (!text.trim()) return;
  await mutateDraft(store, key, (current) => ({ ...current, text: appendDraftText(current.text, text) }), { focus: true });
}

// ---------------------------------------------------------------- queue

const queue = createMemoryQueue<QueuedMessage>();

export function queueMessage(key: string, message: QueuedMessage): void {
  queue.enqueue(key, message);
}

export function takeQueuedMessage(key: string, id: string): QueuedMessage | null {
  return queue.take(key, id);
}

export function removeQueuedMessage(key: string, id: string): void {
  queue.remove(key, id);
}

export function readQueuedMessages(key: string): readonly QueuedMessage[] {
  return queue.read(key);
}

export function updateQueuedMessage(key: string, message: QueuedMessage): void {
  queue.update(key, message);
}

export function prioritizeQueuedMessage(key: string, id: string): void {
  queue.prioritize(key, id);
}

/** Persist the Stop pause on queued items so a remount cannot send them silently. */
export function setQueuedMessagesPaused(key: string, paused: boolean): void {
  queue.map(key, (items) => {
    if (!items.some((item) => Boolean(item.paused) !== paused)) return [...items];
    return items.map((item) => {
      if (paused) return item.paused ? item : { ...item, paused: true };
      if (!item.paused) return item;
      const { paused: _removed, ...rest } = item;
      return rest;
    });
  });
}

/** Puts a message back at the front after a failed send. */
export function requeueFront(key: string, message: QueuedMessage): void {
  queue.requeueFront(key, message);
}

export function useQueue(key: string, onSaveError?: (reason: QueueError) => void, onReady?: () => void): QueuedMessage[] {
  return useHostQueue(queue, key, onReady, onSaveError);
}
