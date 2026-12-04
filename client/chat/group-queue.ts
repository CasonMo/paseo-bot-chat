import type { ComposerAttachment } from "../../shared/attachments";
import type { QuotedMessage } from "./quote";
import { createMemoryQueue, useMemoryQueue } from "./memory-queue";

export interface GroupQueuedMessage {
  id: string;
  /** Shared with the portion sent immediately so the room shows one user message. */
  messageId?: string;
  text: string;
  attachments: ComposerAttachment[];
  quote?: QuotedMessage | null;
  /** A partial send only retries the bots that failed. */
  targets?: string[];
}

// Like the private composer's queue, room queues live for the app session so switching
// away and back doesn't drop messages.
const queue = createMemoryQueue<GroupQueuedMessage>();

export function enqueueGroupMessage(key: string, message: GroupQueuedMessage): void {
  queue.enqueue(key, message);
}

export function takeGroupQueuedMessage(key: string, id: string): GroupQueuedMessage | null {
  return queue.take(key, id);
}

export function removeGroupQueuedMessage(key: string, id: string): void {
  queue.remove(key, id);
}

/** Replaces a message in place so editing preserves its queue position. */
export function updateGroupQueuedMessage(key: string, message: GroupQueuedMessage): void {
  queue.update(key, message);
}

/** Puts a failed queued message back at the front. */
export function requeueGroupMessage(key: string, message: GroupQueuedMessage): void {
  queue.requeueFront(key, message);
}

export function useGroupQueue(key: string): GroupQueuedMessage[] {
  return useMemoryQueue(queue, key);
}

export function clearGroupQueue(key: string): void {
  queue.clear(key);
}
