import { useSyncExternalStore } from "react";
import { appendDraftText, type QueuedMessage } from "./logic";
import { createMemoryQueue, useMemoryQueue } from "../memory-queue";
import { useDeviceStorage } from "./storage";
import type { DeviceStore } from "../../device-store";
import { ComposerDraftStore } from "./draft-store";
import { mutateDraft } from "./draft-mutations";
import { isDraftAttachmentPending, isDraftCreationPending, subscribeDraftCreation } from "./draft-creation";
import { isQueuePaused, subscribeQueuePause } from "./queue-pause";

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

// Queued messages live for the session, per chat, like Paseo's session-store queue.
const queue = createMemoryQueue<QueuedMessage>();

export function queueMessage(key: string, message: QueuedMessage): void {
  queue.enqueue(key, message);
}

export function takeQueuedMessage(key: string, id: string): QueuedMessage | null {
  return queue.take(key, id);
}

/** Puts a message back at the front after a failed send. */
export function requeueFront(key: string, message: QueuedMessage): void {
  queue.requeueFront(key, message);
}

export function useQueue(key: string): QueuedMessage[] {
  return useMemoryQueue(queue, key);
}

export function useQueuePaused(key: string): boolean {
  return useSyncExternalStore(subscribeQueuePause, () => isQueuePaused(key), () => isQueuePaused(key));
}
