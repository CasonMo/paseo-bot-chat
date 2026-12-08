import { useEffect, useRef, useState } from "react";

export interface QueueDrainOptions<T extends { id: string }> {
  queue: readonly T[];
  /** The agent (or every room member) is idle and nothing else is sending. */
  canDrain: boolean;
  take: (id: string) => T | null;
  send: (item: T) => Promise<boolean>;
  requeue: (item: T) => void;
  /** A short gap after a send so the next render sees the new turn. */
  cooldownMs?: number;
  /** A room turn is expected to report running before the next queued message goes out. */
  awaitRunning?: boolean;
  running?: boolean;
  awaitTimeoutMs?: number;
  onSent?: (ok: boolean, item: T) => void;
}

/** Send queued messages one at a time, putting a failed send back at the front. */
export function useQueueDrain<T extends { id: string }>({ queue, canDrain, take, send, requeue, cooldownMs = 0, awaitRunning = false, running = false, awaitTimeoutMs = 4_000, onSent }: QueueDrainOptions<T>) {
  const [waiting, setWaiting] = useState(false);
  const [awaiting, setAwaiting] = useState(false);
  const draining = useRef(false);
  const mounted = useRef(true);
  const awaitTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latest = useRef({ queue, canDrain, take, send, requeue, onSent });
  latest.current = { queue, canDrain, take, send, requeue, onSent };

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
    const next = current.take(current.queue[0]!.id);
    if (!next) return;
    draining.current = true;
    setWaiting(true);
    void current.send(next)
      .then((ok) => {
        if (!ok) current.requeue(next);
        if (ok && awaitRunning) {
          setAwaiting(true);
          if (awaitTimer.current) clearTimeout(awaitTimer.current);
          awaitTimer.current = setTimeout(() => { awaitTimer.current = null; if (mounted.current) setAwaiting(false); }, awaitTimeoutMs);
        }
        current.onSent?.(ok, next);
      })
      .catch(() => {
        current.requeue(next);
        current.onSent?.(false, next);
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
