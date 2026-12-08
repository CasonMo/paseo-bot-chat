import type { PendingUserMessage } from "./stream/model";

/** A pending row older than this is stale even if its timeline row never matched. */
export const PENDING_MAX_AGE_MS = 120_000;
const EMPTY: PendingUserMessage[] = [];
const store = new Map<string, PendingUserMessage[]>();
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function prune(entries: PendingUserMessage[], now = Date.now()): PendingUserMessage[] {
  return entries.filter((entry) => now - entry.timestamp < PENDING_MAX_AGE_MS);
}

function schedulePrune(key: string): void {
  const timer = setTimeout(() => prunePending(key), PENDING_MAX_AGE_MS);
  (timer as { unref?: () => void }).unref?.();
}

export function subscribePending(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function pendingFor(key: string): PendingUserMessage[] {
  return store.get(key) ?? EMPTY;
}

export function setPendingMessage(key: string, message: { messageId: string; text: string }, state: "pending" | "sent" | "failed"): void {
  const current = prune(store.get(key) ?? []);
  let next: PendingUserMessage[];
  if (state === "failed") next = current.filter((entry) => entry.messageId !== message.messageId);
  else if (state === "pending") next = current.some((entry) => entry.messageId === message.messageId) ? current : [...current, { ...message, timestamp: Date.now() }];
  else next = current;
  if (next.length) store.set(key, next);
  else store.delete(key);
  if (next.length) schedulePrune(key);
  emit();
}

export function movePendingMessages(from: string, to: string): void {
  const moving = prune(store.get(from) ?? []);
  if (!moving.length) return;
  const current = prune(store.get(to) ?? []);
  const ids = new Set(current.map((entry) => entry.messageId));
  store.delete(from);
  store.set(to, [...current, ...moving.filter((entry) => !ids.has(entry.messageId))]);
  schedulePrune(to);
  emit();
}

export function prunePending(key: string, now = Date.now()): void {
  const current = store.get(key);
  if (!current) return;
  const next = prune(current, now);
  if (next.length === current.length) return;
  if (next.length) store.set(key, next);
  else store.delete(key);
  emit();
}

export function clearPending(key: string): void {
  if (store.delete(key)) emit();
}
