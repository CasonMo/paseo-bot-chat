import type { QueueItemBase } from "./memory-queue";

/** Compare JSON fields without allocating copies of inline attachments.
 * Optional fields omitted by the wire schema are equivalent to undefined. */
function sameValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
  if (Array.isArray(left)) return Array.isArray(right) && sameItems(left, right);
  if (Array.isArray(right)) return false;
  const a = left as Record<string, unknown>;
  const b = right as Record<string, unknown>;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    if (!sameValue(a[key], b[key])) return false;
  }
  return true;
}

export function sameItems(left: readonly unknown[], right: readonly unknown[]): boolean {
  return left === right || (left.length === right.length && left.every((item, i) => sameValue(item, right[i])));
}

type Queued = QueueItemBase & {
  messageId?: string;
  paused?: boolean;
  targets?: string[];
  pausedTargets?: string[];
};

function applyFields<T extends Queued>(base: T, local: T, remote: T): T {
  const next = { ...remote };
  for (const field of new Set([...Object.keys(base), ...Object.keys(local)] as (keyof T)[])) {
    if (sameValue(base[field], local[field])) continue;
    if (field === "pausedTargets" || field === "targets") continue;
    if (local[field] === undefined) delete next[field];
    else next[field] = local[field];
  }
  // Deliveries acknowledge individual recipients. A concurrent update must
  // never put a successfully delivered recipient back in the queue.
  if (local.targets) {
    const remaining = new Set(local.targets);
    const recipients = remote.targets ?? base.targets ?? local.targets;
    next.targets = recipients.filter((id) => remaining.has(id));
  }
  if (base.pausedTargets || local.pausedTargets || remote.pausedTargets) {
    const paused = new Set(remote.pausedTargets);
    for (const id of base.pausedTargets ?? []) if (!local.pausedTargets?.includes(id)) paused.delete(id);
    for (const id of local.pausedTargets ?? []) if (!base.pausedTargets?.includes(id)) paused.add(id);
    if (next.targets) {
      for (const id of paused) if (!next.targets.includes(id)) paused.delete(id);
    }
    if (paused.size) next.pausedTargets = [...paused];
    else delete next.pausedTargets;
  }
  return next;
}

/** Replay only local changes since the last acknowledged copy on the current
 * host order. A removal wins over an older edit or a delayed delivery. */
export function mergeQueue<T extends Queued>(host: readonly T[], local: readonly T[], base: readonly T[] | null): T[] {
  const previous = new Map((base ?? []).map((item) => [item.id, item]));
  const pending = new Map(local.map((item) => [item.id, item]));
  const remoteIds = new Set(host.map((item) => item.id));
  const merged: T[] = [];
  for (const remote of host) {
    const before = previous.get(remote.id);
    const edit = pending.get(remote.id);
    if (!before) {
      merged.push(remote);
      continue;
    }
    if (!edit) {
      if (remote.messageId !== before.messageId) merged.push(remote);
      continue;
    }
    if (remote.messageId !== before.messageId && edit.messageId === before.messageId) {
      // An edit replaced this delivery. Only transfer a concurrent Stop or
      // Resume, never an acknowledgement of the original payload.
      const pauseChange = { ...before, paused: edit.paused, pausedTargets: edit.pausedTargets };
      merged.push(applyFields(before, pauseChange, remote));
      continue;
    }
    const item = applyFields(before, edit, remote);
    if (item.targets?.length !== 0) merged.push(item);
  }
  for (const item of local) {
    if (!previous.has(item.id) && !remoteIds.has(item.id)) merged.push(item);
  }
  // A deliberate local priority change moves a single row. Ordinary appends
  // and removals preserve the host's order, including remote priorities.
  const retained = (base ?? []).filter((entry) => pending.has(entry.id));
  const first = local.find((entry) => previous.has(entry.id));
  if (first && retained[0]?.id !== first.id) {
    const index = merged.findIndex((entry) => entry.id === first.id);
    if (index > 0) merged.unshift(...merged.splice(index, 1));
  }
  return merged;
}
