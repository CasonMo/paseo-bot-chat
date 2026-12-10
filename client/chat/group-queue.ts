import type { ComposerAttachment } from "../../shared/attachments";
import type { QuotedMessage } from "./quote";
import { useHostQueue } from "./host-queue";
import { createMemoryQueue } from "./memory-queue";

export interface GroupQueuedMessage {
  id: string;
  /** Shared with the portion sent immediately so the room shows one user message. */
  messageId?: string;
  text: string;
  attachments: ComposerAttachment[];
  quote?: QuotedMessage | null;
  /** A partial send only retries the bots that failed. */
  targets?: string[];
  /** The prompt rendered on the first attempt, reused so a retry keeps the same request fingerprint. */
  prompts?: Record<string, string>;
}

const queue = createMemoryQueue<GroupQueuedMessage>();

export function enqueueGroupMessage(key: string, message: GroupQueuedMessage): void {
  queue.enqueue(key, message);
}

/** Adds a message unless its stable id is already queued. */
export function enqueueGroupMessageOnce(key: string, message: GroupQueuedMessage): boolean {
  if (queue.read(key).some((entry) => entry.id === message.id)) return false;
  queue.enqueue(key, message);
  return true;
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

export function useGroupQueue(key: string, onReady?: () => void): GroupQueuedMessage[] {
  return useHostQueue(queue, key, onReady);
}

export function clearGroupQueue(key: string): void {
  queue.clear(key);
}
