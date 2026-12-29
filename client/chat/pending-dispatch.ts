import { useEffect, useState } from "react";
import type { ComposerAttachment } from "../../shared/attachments";
import { parseDrafts } from "./composer/logic";
import { createMemoryQueue, useMemoryQueue } from "./memory-queue";
import type { QuotedMessage } from "./quote";

export type PendingRoomDispatchStatus = "queued" | "dispatching" | "sent" | "failed";

export interface PendingRoomDispatch {
  id: string;
  messageId: string;
  text: string;
  attachments: ComposerAttachment[];
  quote?: QuotedMessage | null;
  status: PendingRoomDispatchStatus;
  /** A determined route kept for a manual retry so it does not ask Jev again. */
  targets?: string[];
  prompts?: Record<string, string>;
  retry?: boolean;
  failure?: "send" | "unavailable";
  /** Members stopped while this submission was already accepted. */
  stoppedTargets?: string[];
  /** A Jev decision kept when the dispatching mount unmounted before delivery. */
  jevDecision?: PendingJevDecision;
  /** Recommendation member turn key current when submitted; a real delivery hides only that turn. */
  recommendationTurnKey?: string;
  /** Submitted from a suggested reply; failures stay retryable and never auto-restore into the composer. */
  suggestion?: boolean;
  sentAt?: number;
  createdAt: number;
}

export interface PendingJevDecision {
  chosenId: string | null;
  traceId?: string;
}

interface PendingLastTarget {
  botId: string | null;
  messageId: string;
  at: number;
}

export const PENDING_DISPATCH_LIMIT = 20;
export const PENDING_SENT_TTL_MS = 60_000;
const PENDING_LAST_TARGET_TTL_MS = 5 * 60_000;

const queue = createMemoryQueue<PendingRoomDispatch>();
const lastTargets = new Map<string, PendingLastTarget>();
const PENDING_STORAGE_KEY_PREFIX = "@paseo-bot-chat:pending-dispatch:";

export interface PendingDispatchStorage {
  readItemSync?(key: string): string | null;
  readItem?(key: string): Promise<string | null>;
  writeItemSync?(key: string, value: string): void;
  writeItem?(key: string, value: string): Promise<void>;
}

export function isActivePendingDispatch(item: PendingRoomDispatch): boolean {
  return item.status === "queued" || item.status === "dispatching";
}

export function readPendingRoomDispatches(key: string): readonly PendingRoomDispatch[] {
  return queue.read(key);
}

/** Claims the FIFO head synchronously so two mounted panes never dispatch the same item or skip it. */
export function claimNextPendingRoomDispatch(key: string): PendingRoomDispatch | null {
  const items = queue.read(key);
  const head = items.find(isActivePendingDispatch);
  if (!head || head.status !== "queued") return null;
  const claimed: PendingRoomDispatch = { ...head, status: "dispatching", failure: undefined };
  queue.update(key, claimed);
  return claimed;
}

export function enqueuePendingRoomDispatch(key: string, item: PendingRoomDispatch): boolean {
  if (queue.read(key).length >= PENDING_DISPATCH_LIMIT) {
    const sent = queue.read(key).find((entry) => entry.status === "sent");
    if (sent) queue.remove(key, sent.id);
  }
  if (queue.read(key).length >= PENDING_DISPATCH_LIMIT) return false;
  queue.enqueue(key, item);
  return true;
}

export function updatePendingRoomDispatch(key: string, item: PendingRoomDispatch): void {
  queue.update(key, item);
}

export function removePendingRoomDispatch(key: string, id: string): void {
  queue.remove(key, id);
}

export function clearPendingRoomDispatches(key: string): void {
  queue.clear(key);
  lastTargets.delete(key);
}

function stringList(value: unknown): string[] | null {
  return Array.isArray(value) && value.length > 0 && value.every((entry) => typeof entry === "string" && entry)
    ? [...value]
    : null;
}

function parseJevDecision(value: unknown): PendingJevDecision | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (raw.chosenId !== null && typeof raw.chosenId !== "string") return undefined;
  if (raw.traceId !== undefined && typeof raw.traceId !== "string") return undefined;
  return { chosenId: raw.chosenId, ...(typeof raw.traceId === "string" ? { traceId: raw.traceId } : {}) };
}

function parsePersistedItem(value: unknown): PendingRoomDispatch | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if ((raw.status !== "queued" && raw.status !== "dispatching" && raw.status !== "failed") ||
    typeof raw.id !== "string" || !raw.id || typeof raw.messageId !== "string" || !raw.messageId ||
    typeof raw.createdAt !== "number" || !Number.isFinite(raw.createdAt)) return null;
  const draft = parseDrafts(JSON.stringify({ pending: {
    text: typeof raw.text === "string" ? raw.text : "",
    attachments: raw.attachments,
    quote: raw.quote,
  } })).pending;
  if (!draft) return null;
  const targets = stringList(raw.targets);
  const stoppedTargets = stringList(raw.stoppedTargets);
  const prompts = raw.prompts && typeof raw.prompts === "object" && !Array.isArray(raw.prompts) &&
    Object.values(raw.prompts).every((entry) => typeof entry === "string")
    ? raw.prompts as Record<string, string>
    : undefined;
  const jevDecision = parseJevDecision(raw.jevDecision);
  const recommendationTurnKey = typeof raw.recommendationTurnKey === "string" && raw.recommendationTurnKey ? raw.recommendationTurnKey : undefined;
  return {
    id: raw.id,
    messageId: raw.messageId,
    text: draft.text,
    attachments: draft.attachments,
    ...(draft.quote ? { quote: draft.quote } : {}),
    status: raw.status === "dispatching" ? "queued" : raw.status,
    ...(targets ? { targets } : {}),
    ...(prompts ? { prompts } : {}),
    ...(raw.retry === true ? { retry: true } : {}),
    ...(raw.failure === "send" || raw.failure === "unavailable" ? { failure: raw.failure } : {}),
    ...(stoppedTargets ? { stoppedTargets } : {}),
    ...(jevDecision ? { jevDecision } : {}),
    ...(recommendationTurnKey ? { recommendationTurnKey } : {}),
    ...(raw.suggestion === true ? { suggestion: true } : {}),
    ...(typeof raw.sentAt === "number" && Number.isFinite(raw.sentAt) ? { sentAt: raw.sentAt } : {}),
    createdAt: raw.createdAt,
  };
}

export function parsePendingRoomDispatches(raw: string | null | undefined): PendingRoomDispatch[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as { version?: unknown; items?: unknown } | null;
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.items)) return [];
    const seen = new Set<string>();
    const items: PendingRoomDispatch[] = [];
    for (const value of parsed.items) {
      if (items.length >= PENDING_DISPATCH_LIMIT) break;
      const item = parsePersistedItem(value);
      if (!item || seen.has(item.id)) continue;
      seen.add(item.id);
      items.push(item);
    }
    return items;
  } catch {
    return [];
  }
}

export function serializePendingRoomDispatches(items: readonly PendingRoomDispatch[]): string {
  return JSON.stringify({
    version: 1,
    items: items
      .filter((item) => item.status !== "sent")
      .slice(0, PENDING_DISPATCH_LIMIT)
      .map((item) => item.status === "dispatching" ? { ...item, status: "queued" as const, failure: undefined } : item),
  });
}

/** Restores persisted work without replacing live state; dispatching items become queued for retry. */
export function hydratePendingRoomDispatches(key: string, items: readonly PendingRoomDispatch[]): void {
  const current = queue.read(key);
  if (!current.length) {
    queue.hydrate(key, items.slice(0, PENDING_DISPATCH_LIMIT));
    return;
  }
  const liveIds = new Set(current.map((item) => item.id));
  const missing = items.filter((item) => !liveIds.has(item.id));
  if (!missing.length) return;
  const merged = [...missing, ...current];
  queue.hydrate(key, merged.length > PENDING_DISPATCH_LIMIT ? merged.slice(merged.length - PENDING_DISPATCH_LIMIT) : merged);
}

/** Snapshots a confirmed Stop onto the pending items already accepted at that moment. */
export function stopPendingRoomDispatches(key: string, botId: string): string[] {
  const added: string[] = [];
  queue.map(key, (items) => items.map((item) => {
    if (!isActivePendingDispatch(item) || item.stoppedTargets?.includes(botId)) return item;
    added.push(item.id);
    return { ...item, stoppedTargets: [...(item.stoppedTargets ?? []), botId] };
  }));
  return added;
}

export function removePendingStopTarget(key: string, botId: string, itemIds?: readonly string[]): void {
  queue.map(key, (items) => items.map((item) => {
    if (itemIds && !itemIds.includes(item.id)) return item;
    if (!item.stoppedTargets?.includes(botId)) return item;
    const stoppedTargets = item.stoppedTargets.filter((entry) => entry !== botId);
    if (stoppedTargets.length) return { ...item, stoppedTargets };
    const { stoppedTargets: _removed, ...rest } = item;
    return rest;
  }));
}

export function readPendingLastTarget(key: string): PendingLastTarget | null {
  const stored = lastTargets.get(key);
  if (!stored) return null;
  if (Date.now() - stored.at > PENDING_LAST_TARGET_TTL_MS) {
    lastTargets.delete(key);
    return null;
  }
  return stored;
}

export function savePendingLastTarget(key: string, botId: string | null, messageId: string): void {
  lastTargets.set(key, { botId, messageId, at: Date.now() });
  if (lastTargets.size > 200) {
    const oldest = lastTargets.keys().next().value;
    if (oldest !== undefined) lastTargets.delete(oldest);
  }
}

export function clearPendingLastTarget(key: string, messageId: string): void {
  if (lastTargets.get(key)?.messageId === messageId) lastTargets.delete(key);
}

export function usePendingRoomDispatches(key: string, storage?: PendingDispatchStorage) {
  const items = useMemoryQueue(queue, key);
  const storageKey = PENDING_STORAGE_KEY_PREFIX + key;
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => {
    let alive = true;
    setHydrated(false);
    if (!storage || (!storage.readItemSync && !storage.readItem)) {
      setHydrated(true);
      return () => { alive = false; };
    }
    const restore = (raw: string | null) => {
      if (!alive || !raw) return;
      const restored = parsePendingRoomDispatches(raw);
      if (restored.length) hydratePendingRoomDispatches(key, restored);
    };
    let syncRaw: string | null = null;
    try {
      syncRaw = storage.readItemSync?.(storageKey) ?? null;
    } catch {
      syncRaw = null;
    }
    if (syncRaw !== null) {
      restore(syncRaw);
      setHydrated(true);
      return () => { alive = false; };
    }
    if (!storage.readItem) {
      setHydrated(true);
      return () => { alive = false; };
    }
    void storage.readItem(storageKey).then((raw) => {
      if (!alive) return;
      restore(raw);
      setHydrated(true);
    }).catch(() => {
      if (alive) setHydrated(true);
    });
    return () => { alive = false; };
  }, [key, storage, storageKey]);
  useEffect(() => {
    if (!hydrated || (!storage?.writeItemSync && !storage?.writeItem)) return;
    const raw = serializePendingRoomDispatches(items);
    storage.writeItemSync?.(storageKey, raw);
    if (storage.writeItem) void storage.writeItem(storageKey, raw).catch(() => {});
  }, [hydrated, items, key, storage, storageKey]);
  return { items, hydrated };
}
