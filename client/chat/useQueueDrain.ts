import { useEffect, useRef, useState } from "react";

export type QueueDrainResult = "sent" | "partial" | "failed" | "waiting";

export interface QueueDrainOptions<T extends { id: string }> {
  queue: readonly T[];
  /** The agent (or every room member) is idle and nothing else is sending. */
  canDrain: boolean;
  /** Chooses the next item; defaults to the front of the queue. */
  pick?: (queue: readonly T[]) => T | null;
  /** Reads the live queue so an item removed earlier in the same commit is never sent. */
  readQueue?: () => readonly T[];
  send: (item: T) => Promise<QueueDrainResult>;
  /** Removes an item only after the send was confirmed. */
  remove: (id: string) => void;
  /** A short gap after a send so the next render sees the new turn. */
  cooldownMs?: number;
  /** A room turn is expected to report running before the next queued message goes out. */
  awaitRunning?: boolean;
  running?: boolean;
  awaitTimeoutMs?: number;
  onSent?: (result: QueueDrainResult, item: T) => void;
}

/**
 * Send queued messages one at a time. The item stays in the queue until the send
 * is confirmed, so a remount or crash never loses it; retries reuse its id.
 */
export function useQueueDrain<T extends { id: string }>({ queue, canDrain, pick, readQueue, send, remove, cooldownMs = 0, awaitRunning = false, running = false, awaitTimeoutMs = 4_000, onSent }: QueueDrainOptions<T>) {
  const [waiting, setWaiting] = useState(false);
  const [awaiting, setAwaiting] = useState(false);
  const draining = useRef(false);
  const mounted = useRef(true);
  const awaitTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latest = useRef({ queue, canDrain, pick, readQueue, send, remove, onSent });
  latest.current = { queue, canDrain, pick, readQueue, send, remove, onSent };

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (awaitTimer.current) clearTimeout(awaitTimer.current);
    };
  }, []);

  useEffect(() => {
    if (!awaiting || (awaitRunning && !running)) return;
    if (awaitTimer.current) {
      clearTimeout(awaitTimer.current);
      awaitTimer.current = null;
    }
    setAwaiting(false);
  }, [awaiting, awaitRunning, running]);

  useEffect(() => {
    const current = latest.current;
    if (!current.canDrain || waiting || awaiting || draining.current || current.queue.length === 0) return;
    const live = current.readQueue ? current.readQueue() : current.queue;
    if (live.length === 0) return;
    const next = current.pick ? current.pick(live) : (live[0] ?? null);
    if (!next) return;
    draining.current = true;
    setWaiting(true);
    void current.send(next)
      .then((result) => {
        if (result === "sent") current.remove(next.id);
        if ((result === "sent" || result === "partial") && awaitRunning) {
          setAwaiting(true);
          if (awaitTimer.current) clearTimeout(awaitTimer.current);
          awaitTimer.current = setTimeout(() => { awaitTimer.current = null; if (mounted.current) setAwaiting(false); }, awaitTimeoutMs);
        }
        current.onSent?.(result, next);
      })
      .catch(() => {
        current.onSent?.("failed", next);
      })
      .finally(() => {
        setTimeout(() => {
          draining.current = false;
          if (mounted.current) setWaiting(false);
        }, cooldownMs);
      });
  }, [queue, canDrain, waiting, awaiting, cooldownMs, awaitRunning, awaitTimeoutMs]);

  return waiting;
}
