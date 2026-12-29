import type { ComposerAttachment } from "../../shared/attachments";
import type { QuotedMessage } from "./quote";
import { useHostQueue, type QueueError } from "./host-queue";
import { createMemoryQueue } from "./memory-queue";

export interface GroupQueuedMessage {
  id: string;
  /** Shared with the portion sent immediately so the room shows one user message. */
  messageId?: string;
  recommendationTurnKey?: string;
  suggestion?: boolean;
  text: string;
  attachments: ComposerAttachment[];
  quote?: QuotedMessage | null;
  /** A partial send only retries the bots that failed. */
  targets?: string[];
  /** The prompt rendered on the first attempt, reused so a retry keeps the same request fingerprint. */
  prompts?: Record<string, string>;
  /** Members whose queue was paused by an explicit Stop; other members keep moving. */
  pausedTargets?: string[];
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

export function readGroupQueuedMessages(key: string): readonly GroupQueuedMessage[] {
  return queue.read(key);
}

/** Replaces a message in place so editing preserves its queue position. */
export function updateGroupQueuedMessage(key: string, message: GroupQueuedMessage): void {
  queue.update(key, message);
}

/** Puts a failed queued message back at the front. */
export function requeueGroupMessage(key: string, message: GroupQueuedMessage): void {
  queue.requeueFront(key, message);
}

/** Moves one queued message to the front without sending it into a live turn. */
export function prioritizeGroupQueuedMessage(key: string, id: string): void {
  queue.prioritize(key, id);
}

/** Holds delivery to one member after an explicit Stop; other targets keep their place. */
export function pauseGroupQueuedTarget(key: string, botId: string): void {
  queue.map(key, (items) => items.map((item) => {
    if (item.targets && !item.targets.includes(botId)) return item;
    const pausedTargets = item.pausedTargets ?? [];
    return pausedTargets.includes(botId) ? item : { ...item, pausedTargets: [...pausedTargets, botId] };
  }));
}

/** Lets one stopped member's queued messages run again. */
export function resumeGroupQueuedTarget(key: string, botId: string, matches?: (item: GroupQueuedMessage) => boolean): void {
  queue.map(key, (items) => items.map((item) => {
    if (matches && !matches(item)) return item;
    if (!item.pausedTargets?.includes(botId)) return item;
    const pausedTargets = item.pausedTargets.filter((entry) => entry !== botId);
    if (pausedTargets.length) return { ...item, pausedTargets };
    const { pausedTargets: _removed, ...rest } = item;
    return rest;
  }));
}

export function useGroupQueue(key: string, onReady?: () => void, onSaveError?: (reason: QueueError) => void): GroupQueuedMessage[] {
  return useHostQueue(queue, key, onReady, onSaveError);
}

export function clearGroupQueue(key: string): void {
  queue.clear(key);
}
