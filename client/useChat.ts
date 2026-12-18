import type { PaseoAgent, PaseoApi } from "./paseo";
import { useCallback, useEffect, useRef, useState } from "react";
import { useRpc } from "@getpaseo/plugin/client";
import { interactionRestoreRpc } from "../shared/interaction";
import { mergeEntries } from "./chat/stream/model";

type AgentHandle = ReturnType<PaseoApi["agents"]["ref"]>;
type TimelinePage = Awaited<ReturnType<AgentHandle["timeline"]["refetch"]>>;
export type ChatEntry = TimelinePage["entries"][number];
type Cursor = NonNullable<TimelinePage["endCursor"]>;
type VisibilityTarget = {
  visibilityState?: string;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
};

export interface ChatState {
  entries: ChatEntry[];
  agent: PaseoAgent | null;
  /** The first page hasn't arrived yet. */
  loading: boolean;
  /** The last timeline sync failed; `retry()` tries again. */
  error: string | null;
  /** Older history exists before the first entry we hold. */
  hasOlder: boolean;
  loadingOlder: boolean;
  retrying: boolean;
  /** Loads the previous page of history (Paseo pages 40 projected items). */
  loadOlder(): void;
  retry(): void;
}

/** Paseo's TIMELINE_FETCH_PAGE_SIZE (timeline/timeline-fetch-policy.ts). */
const TIMELINE_PAGE_SIZE = 40;
/** Pages fetched per turn before yielding so a long catch-up never blocks the client. */
const SYNC_PAGES_PER_BATCH = 25;
/** Large history pages fetched per turn before yielding while rebuilding a window. */
const REBUILD_PAGES_PER_BATCH = 8;
/** Rebuilding after a replacement reads bigger pages and keeps only the recent window. */
const RESTORE_PAGE_SIZE = 200;
const RESTORE_WINDOW_LIMIT = 400;
/** Coalesce visibility/focus refreshes; a room mounts one useChat per member. */
const visibleRefreshes = new Map<string, number>();

/** A chat's whole timeline, oldest first, page by page (a transcript needs all of it). */
export async function fullTimeline(api: PaseoApi, agentId: string): Promise<ChatEntry[]> {
  const handle = api.agents.ref(agentId);
  let page = await handle.timeline.refetch({ direction: "tail", projection: "projected", limit: 200 });
  if (page.error) throw new Error(page.error);
  let entries = page.entries;
  for (let pages = 0; pages < 100 && page.hasOlder && page.startCursor; pages++) {
    page = await handle.timeline.refetch({ direction: "before", cursor: page.startCursor, projection: "projected", limit: 200 });
    if (page.error) throw new Error(page.error);
    if (page.entries.length === 0) break;
    entries = mergeEntries(entries, page.entries);
  }
  return entries;
}

const noop = () => {};
const EMPTY: ChatState = { entries: [], agent: null, loading: false, error: null, hasOlder: false, loadingOlder: false, retrying: false, loadOlder: noop, retry: noop };

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sameEntryContent(a: ChatEntry, b: ChatEntry): boolean {
  if (a.seqStart !== b.seqStart || a.seqEnd !== b.seqEnd || a.timestamp !== b.timestamp) return false;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

interface SeqRange {
  startSeq: number;
  endSeq: number;
}

function sourceRangesOf(entry: ChatEntry): readonly SeqRange[] {
  const ranges = entry.sourceSeqRanges;
  return ranges && ranges.length > 0 ? ranges : [{ startSeq: entry.seqStart, endSeq: entry.seqEnd }];
}

/**
 * A merged projection (for example a tool call start and completion around an
 * interleaved user message) covers only its actual `sourceSeqRanges`, never the
 * raw span between them.
 */
function coveredByIncoming(entry: ChatEntry, incoming: readonly ChatEntry[]): boolean {
  const ranges = sourceRangesOf(entry);
  return incoming.some((candidate) => {
    const cover = sourceRangesOf(candidate);
    return ranges.every((range) => cover.some((candidateRange) => candidateRange.startSeq <= range.startSeq && range.endSeq <= candidateRange.endSeq));
  });
}

/**
 * Merges a fresh tail page into an already loaded window. Overlapping
 * projections replace their old rows (including text/status updates), and rows
 * whose own source ranges are all covered by a newly merged projection are
 * dropped so duplicates disappear without deleting interleaved rows.
 */
function mergeTailEntries(current: readonly ChatEntry[], incoming: readonly ChatEntry[]): ChatEntry[] {
  if (incoming.length === 0) return current as ChatEntry[];
  let changed = false;
  const bySeq = new Map<number, ChatEntry>();
  for (const entry of current) bySeq.set(entry.seqStart, entry);
  for (const [seq, entry] of bySeq) {
    if (coveredByIncoming(entry, incoming)) {
      bySeq.delete(seq);
      changed = true;
    }
  }
  for (const entry of incoming) {
    const existing = bySeq.get(entry.seqStart);
    if (existing && sameEntryContent(existing, entry)) continue;
    bySeq.set(entry.seqStart, entry);
    changed = true;
  }
  if (!changed) return current as ChatEntry[];
  return [...bySeq.values()].sort((a, b) => a.seqStart - b.seqStart);
}

/**
 * Live chat state for one agent, synced the way Paseo's timeline sync does it:
 * the tail page once, then only what's new ("after" the end cursor) on each live
 * event, merged by the projected entry's first seq. Older pages load on demand.
 */
export function useChat(api: PaseoApi | null, agentId: string | null, restoreCards = true): ChatState {
  const restore = useRpc(interactionRestoreRpc);
  const restoreRef = useRef(restore);
  restoreRef.current = restore;
  const [state, setState] = useState<ChatState>(EMPTY);
  const actions = useRef<{ loadOlder(): void; retry(): void }>({ loadOlder: noop, retry: noop });

  useEffect(() => {
    if (!api || !agentId) {
      setState(EMPTY);
      actions.current = { loadOlder: noop, retry: noop };
      return;
    }
    setState({ ...EMPTY, loading: true });
    const handle = api.agents.ref(agentId);
    let disposed = false;
    let endCursor: Cursor | null = null;
    let startCursor: Cursor | null = null;
    let hasOlder = false;
    let busy = false;
    let queued: "tail" | "after" | null = null;
    let cancelCatchUp = false;
    let catchUp = false;
    let olderBusy = false;
    let olderQueued = false;
    let syncFailed = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let batchTimer: ReturnType<typeof setTimeout> | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let retryAttempt = 0;
    /** Cursor where the last failed sync stopped; only progress beyond it resets the retry cap. */
    let retryAnchor: { epoch: string; seq: number } | null = null;
    let entries: ChatEntry[] = [];
    const clearRetry = () => {
      if (!retryTimer) return;
      clearTimeout(retryTimer);
      retryTimer = null;
    };
    const noteRetryProgress = (cursor: Cursor | null) => {
      if (!cursor || !retryAnchor) return;
      if (cursor.epoch !== retryAnchor.epoch || cursor.seq > retryAnchor.seq) {
        retryAttempt = 0;
        retryAnchor = null;
      }
    };
    const yieldToEventLoop = () => new Promise<void>((resolve) => { setTimeout(resolve, 0); });
    const agentFrom = (page: TimelinePage, current: PaseoAgent | null) => (page.agent as PaseoAgent | null) ?? handle.current() ?? current;

    // A tail refresh keeps the loaded window when the same epoch still connects
    // to it. When a rebuild is unavoidable (new epoch, gap, shrunken timeline),
    // fetch as many entries as the reader had loaded, in sequential pages, so a
    // 40-item tail never trims a 1200-row window the reader is scrolled into.
    // Include the first visible prompt on daemons without whole-turn pagination.
    const rebuildWindow = async (tail: TimelinePage, target?: number): Promise<TimelinePage | null> => {
      let result = tail;
      const oldest = target !== undefined && startCursor && startCursor.epoch === tail.startCursor?.epoch ? startCursor.seq : null;
      const requireOldest = oldest !== null;
      const limit = Math.max(target ?? RESTORE_WINDOW_LIMIT, tail.entries.length);
      const count = Math.min(Math.max(entries.length, tail.entries.length), limit);
      // A same-epoch gap rebuild must reach the previously loaded startCursor, not
      // stop at the old row count: the tail may have jumped far past it.
      const maxPages = target === undefined ? 4 : requireOldest ? Number.POSITIVE_INFINITY : Math.ceil(count / RESTORE_PAGE_SIZE) + 4;
      let pagesSinceYield = 0;
      for (let pages = 0; pages < maxPages && !disposed && result.startCursor && result.entries.length > 0; pages++) {
        if (cancelCatchUp) return null;
        const first = result.entries[0]!;
        const covered = requireOldest ? first.seqStart <= oldest! : result.entries.length >= count;
        if (covered) {
          const boundary = requireOldest
            ? result.entries.findLastIndex((entry) => entry.seqStart <= oldest!)
            : result.entries.length - count;
          const prompt = result.entries.findLastIndex((entry, index) => index <= boundary && entry.item.type === "user_message");
          if (prompt >= 0) {
            result = { ...result, entries: result.entries.slice(prompt), startCursor: { ...result.startCursor, seq: result.entries[prompt]!.seqStart }, hasOlder: result.hasOlder || prompt > 0 };
            break;
          }
          if (requireOldest) break;
        }
        if (!requireOldest) {
          if (target === undefined) {
            if (result.entries.length >= RESTORE_WINDOW_LIMIT) break;
          } else if (result.entries.length >= Math.max(target, RESTORE_WINDOW_LIMIT)) {
            // New epoch: rebuild the depth the reader had, not the whole transcript.
            break;
          }
        }
        if (!result.hasOlder) break;
        if (pagesSinceYield >= REBUILD_PAGES_PER_BATCH) {
          pagesSinceYield = 0;
          await yieldToEventLoop();
          if (disposed || cancelCatchUp) return null;
        }
        const before = result.startCursor;
        const older = await handle.timeline.refetch({ direction: "before", cursor: before, projection: "projected", limit: RESTORE_PAGE_SIZE });
        pagesSinceYield += 1;
        if (disposed) return null;
        if (cancelCatchUp) return null;
        if (older.error) throw new Error(older.error);
        if (older.reset || older.staleCursor || older.gap || older.startCursor?.epoch !== before.epoch) {
          throw new Error("Chat history changed while refreshing. Retry to load it again.");
        }
        if (!older.entries.length) {
          // An empty page with more history promised is a broken rebuild, not the beginning.
          if (older.hasOlder) throw new Error("Chat history stopped before the older window could be restored.");
          break;
        }
        if (!older.startCursor || older.startCursor.seq >= before.seq) throw new Error("Chat history did not advance while refreshing.");
        result = { ...result, entries: mergeEntries(result.entries, older.entries), startCursor: older.startCursor, hasOlder: older.hasOlder };
      }
      return result;
    };

    const sync = async (mode: "tail" | "after"): Promise<void> => {
      clearRetry();
      if (busy || olderBusy) {
        if (mode === "tail") {
          queued = "tail";
          cancelCatchUp = true;
        } else if (queued !== "tail") {
          queued = "after";
        }
        return;
      }
      busy = true;
      cancelCatchUp = false;
      catchUp = false;
      syncFailed = false;
      try {
        let recoveryError: string | null = null;
        if (restoreCards && mode === "tail") {
          try { await restoreRef.current({ agentId }); }
          catch (error) { recoveryError = `Could not restore saved cards: ${message(error)}`; }
          if (disposed) return;
        }
        let replace = mode === "tail" || endCursor === null;
        let more = false;
        for (let pages = 0; pages < SYNC_PAGES_PER_BATCH && !disposed; pages++) {
          const requestedTail = replace;
          const previousEnd = endCursor;
          let page = requestedTail
            ? await handle.timeline.refetch({ direction: "tail", projection: "projected", limit: TIMELINE_PAGE_SIZE })
            : await handle.timeline.refetch({ direction: "after", cursor: endCursor!, projection: "projected", limit: TIMELINE_PAGE_SIZE });
          if (disposed) return;
          if (cancelCatchUp) break;
          if (page.error) throw new Error(page.error);

          // A focus/retry/replacement tail refresh can keep the loaded window
          // whenever the same epoch still connects to the new tail.
          if (requestedTail && entries.length > 0 && startCursor && endCursor) {
            const pageEpoch = page.startCursor?.epoch ?? page.endCursor?.epoch ?? page.epoch;
            const sameEpoch = pageEpoch === startCursor.epoch && !page.reset && !page.staleCursor && !page.gap;
            if (sameEpoch && page.entries.length === 0) {
              // A same-epoch tail cannot silently erase a loaded window.
              throw new Error("Chat history returned an empty tail refresh. Retry to load it again.");
            }
            if (sameEpoch && page.startCursor && page.endCursor && page.endCursor.seq >= endCursor.seq) {
              if (page.startCursor.seq <= endCursor.seq + 1) {
                // Validate the whole incremental promise before touching cursor,
                // entries, state or retry progress.
                if (page.hasNewer) {
                  if (page.entries.length === 0) throw new Error("Newer messages stopped before the latest page.");
                  if (page.endCursor.epoch === endCursor.epoch && page.endCursor.seq <= endCursor.seq) {
                    throw new Error("Newer messages did not advance while catching up.");
                  }
                }
                let nextEntries: ChatEntry[];
                let nextStartCursor = startCursor;
                let nextHasOlder = hasOlder;
                if (!page.hasOlder) {
                  // The timeline now fits in this tail page: older loaded rows no longer exist.
                  nextEntries = page.entries;
                  nextStartCursor = page.startCursor;
                  nextHasOlder = false;
                } else {
                  nextEntries = mergeTailEntries(entries, page.entries);
                  if (page.startCursor.seq <= startCursor.seq) {
                    nextStartCursor = page.startCursor;
                    nextHasOlder = page.hasOlder;
                  }
                }
                entries = nextEntries;
                startCursor = nextStartCursor;
                hasOlder = nextHasOlder;
                endCursor = page.endCursor;
                setState((current) => ({
                  ...current,
                  entries,
                  agent: agentFrom(page, current.agent),
                  loading: false,
                  error: recoveryError,
                  retrying: false,
                  hasOlder,
                }));
                noteRetryProgress(endCursor);
                replace = false;
                if (!page.hasNewer) {
                  more = false;
                  break;
                }
                more = true;
                if (olderQueued || cancelCatchUp) break;
                continue;
              }
              // Too many new entries for the tail to connect to the loaded
              // window: fill the gap with after pages instead of dropping rows.
              replace = false;
              pages -= 1;
              continue;
            }
          }

          // A new epoch or a gap means our cursor no longer lines up: the page is a fresh tail.
          const reset = requestedTail || page.reset || page.staleCursor || page.gap;
          if (reset) {
            const target = entries.length > 0 ? entries.length : undefined;
            try {
              const rebuilt = await rebuildWindow(page, target);
              if (rebuilt === null) return;
              page = rebuilt;
            } catch (error) {
              // Keep an already displayed history window. On first load, show
              // the fetched tail so the chat isn't blank, but leave the
              // cursors unset so the retry rebuilds the older window instead
              // of treating this incomplete page as caught up.
              if (entries.length > 0) throw error;
              entries = page.entries;
              startCursor = null;
              endCursor = null;
              hasOlder = page.hasOlder;
              setState((current) => ({
                ...current,
                entries,
                agent: agentFrom(page, current.agent),
                loading: false,
                hasOlder,
              }));
              throw error;
            }
          }
          if (disposed) return;
          if (cancelCatchUp) break;
          // Validate the whole page's promise before committing its cursor, data
          // or retry progress. A broken page must not advance endCursor past rows
          // that were never received.
          if (page.hasNewer) {
            if (page.entries.length === 0) throw new Error("Newer messages stopped before the latest page.");
            if (!page.endCursor) throw new Error("Newer messages returned no cursor to continue from.");
            if (!reset && previousEnd) {
              if (page.endCursor.epoch !== previousEnd.epoch) throw new Error("Chat history changed while catching up. Retry to load it again.");
              if (page.endCursor.seq <= previousEnd.seq) throw new Error("Newer messages did not advance while catching up.");
            }
          } else if (!reset) {
            if (page.entries.length === 0) {
              // A normal empty after page carries a null cursor or echoes the
              // cursor it was given. An empty page claiming a different cursor
              // must not be marked as completed catch-up.
              if (page.endCursor && previousEnd && (page.endCursor.epoch !== previousEnd.epoch || page.endCursor.seq !== previousEnd.seq)) {
                throw new Error("Chat history returned an empty page with an unexpected cursor. Retry to load it again.");
              }
            } else if (!page.endCursor) {
              throw new Error("Chat history returned rows without a cursor. Retry to load it again.");
            }
          }
          let nextEndCursor: Cursor | null;
          if (reset) {
            nextEndCursor = page.endCursor;
          } else if (page.entries.length > 0 && page.endCursor) {
            if (previousEnd) {
              if (page.endCursor.epoch !== previousEnd.epoch) throw new Error("Chat history changed while catching up. Retry to load it again.");
              if (page.endCursor.seq < previousEnd.seq) throw new Error("Newer messages did not advance while catching up.");
            }
            nextEndCursor = page.endCursor;
          } else {
            // An empty incremental page (hasNewer false) carries no rows; keep the
            // cursor where it was instead of trusting an unrelated cursor value.
            nextEndCursor = previousEnd;
          }
          const nextEntries = reset ? page.entries : mergeEntries(entries, page.entries);
          if (reset) {
            startCursor = page.startCursor;
            hasOlder = page.hasOlder;
          }
          endCursor = nextEndCursor;
          entries = nextEntries;
          setState((current) => ({
            ...current,
            entries,
            agent: agentFrom(page, current.agent),
            loading: false,
            error: recoveryError,
            retrying: false,
            hasOlder,
          }));
          noteRetryProgress(endCursor);
          replace = false;
          if (!page.hasNewer) {
            more = false;
            break;
          }
          more = true;
          // Let an older-page read through at the next page boundary, bounded by one fetch.
          if (olderQueued || cancelCatchUp) break;
        }
        catchUp = more && !cancelCatchUp && !disposed;
        if (!catchUp && !cancelCatchUp && !disposed) {
          // The whole sync reached the current tail (not just one page of it).
          retryAttempt = 0;
          retryAnchor = null;
        }
      } catch (error) {
        catchUp = false;
        syncFailed = true;
        if (endCursor) retryAnchor = { epoch: endCursor.epoch, seq: endCursor.seq };
        if (!disposed) {
          const permanent = /archived|not found|permission|unauthorized|forbidden|invalid/i.test(message(error));
          const retry = !permanent && retryAttempt < 4;
          setState((current) => ({ ...current, loading: false, retrying: retry, error: message(error) }));
          if (retry) {
            const delay = Math.min(1_000 * 2 ** retryAttempt, 8_000);
            retryAttempt += 1;
            clearRetry();
            retryTimer = setTimeout(() => {
              retryTimer = null;
              void sync("tail");
            }, delay);
          }
        }
      } finally {
        busy = false;
        drain();
      }
    };

    const scheduleCatchUp = () => {
      if (batchTimer || disposed) return;
      batchTimer = setTimeout(() => {
        batchTimer = null;
        if (!disposed) void sync("after");
      }, 0);
    };

    /** Runs whatever was requested while a sync/older read was busy (tail > older > after > catch-up). */
    const drain = () => {
      if (disposed) return;
      if (queued === "tail") {
        queued = null;
        cancelCatchUp = false;
        catchUp = false;
        void sync("tail");
        return;
      }
      if (olderQueued) {
        olderQueued = false;
        if (hasOlder && startCursor) {
          startOlder();
          return;
        }
        setState((current) => (current.loadingOlder ? { ...current, loadingOlder: false } : current));
      }
      if (queued === "after") {
        queued = null;
        void sync("after");
        return;
      }
      if (catchUp) {
        catchUp = false;
        scheduleCatchUp();
      }
    };

    const schedule = () => {
      clearRetry();
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        void sync("after");
      }, 80);
    };

    const startOlder = () => {
      if (olderBusy || !startCursor || !hasOlder || disposed) return;
      olderBusy = true;
      const before = startCursor;
      setState((current) => (current.hasOlder ? { ...current, loadingOlder: true } : current));
      void handle.timeline
        .refetch({ direction: "before", cursor: before, projection: "projected", limit: TIMELINE_PAGE_SIZE })
        .then((page) => {
          if (disposed) return;
          if (endCursor?.epoch !== before.epoch) {
            setState((current) => ({ ...current, loadingOlder: false }));
            return;
          }
          if (page.error) throw new Error(page.error);
          if (page.staleCursor || page.reset || page.gap || (page.startCursor && page.startCursor.epoch !== before.epoch)) {
            setState((current) => ({ ...current, loadingOlder: false }));
            void sync("tail");
            return;
          }
          if (page.startCursor) startCursor = page.startCursor;
          entries = mergeEntries(entries, page.entries);
          hasOlder = page.hasOlder && page.entries.length > 0;
          setState((current) => ({
            ...current,
            entries,
            hasOlder,
            // An older page must not clear an after/tail failure or its pending retry.
            error: syncFailed ? current.error : null,
            loadingOlder: false,
          }));
        })
        .catch((error: unknown) => {
          if (!disposed) setState((current) => ({ ...current, loadingOlder: false, error: syncFailed && current.error ? current.error : message(error) }));
        })
        .finally(() => {
          olderBusy = false;
          drain();
        });
    };

    const loadOlder = () => {
      if (olderBusy || !startCursor || !hasOlder || disposed) return;
      if (busy) {
        // An incremental sync is catching up: remember the request; the next page
        // boundary hands control to it instead of dropping the reader's scroll.
        if (olderQueued) return;
        olderQueued = true;
        setState((current) => (current.hasOlder && !current.loadingOlder ? { ...current, loadingOlder: true } : current));
        return;
      }
      startOlder();
    };

    const retry = () => {
      clearRetry();
      retryAttempt = 0;
      retryAnchor = null;
      setState((current) => ({ ...current, retrying: true }));
      void sync("tail");
    };
    actions.current = { loadOlder, retry };

    // A cached plugin surface keeps this hook mounted; re-read the tail when the
    // user returns so messages added while it was hidden show up immediately.
    const doc = (globalThis as { document?: VisibilityTarget }).document;
    const win = (globalThis as { window?: VisibilityTarget }).window;
    const refreshWhenVisible = () => {
      if (doc && doc.visibilityState !== "visible") return;
      const now = Date.now();
      if (now - (visibleRefreshes.get(agentId) ?? 0) < 500) return;
      visibleRefreshes.set(agentId, now);
      clearRetry();
      void sync("tail");
    };
    if (doc && typeof doc.addEventListener === "function") doc.addEventListener("visibilitychange", refreshWhenVisible);
    if (win && typeof win.addEventListener === "function") win.addEventListener("focus", refreshWhenVisible);

    const timeline = handle.timeline.subscribe((event) => {
      const kind = (event as { event?: { type?: string } }).event?.type;
      if (kind === "replacement") void sync("tail");
      else schedule();
    });
    void sync("tail");
    const unsubscribeAgent = handle.subscribe(() => {
      const snapshot = handle.current();
      if (snapshot && !disposed) setState((current) => ({ ...current, agent: snapshot }));
    });
    void handle
      .refresh()
      .then((result) => {
        if (result && !disposed) setState((current) => ({ ...current, agent: result.agent }));
      })
      .catch(() => {});

    return () => {
      disposed = true;
      if (timer) clearTimeout(timer);
      if (batchTimer) clearTimeout(batchTimer);
      clearRetry();
      if (doc && typeof doc.removeEventListener === "function") doc.removeEventListener("visibilitychange", refreshWhenVisible);
      if (win && typeof win.removeEventListener === "function") win.removeEventListener("focus", refreshWhenVisible);
      timeline();
      unsubscribeAgent();
    };
  }, [api, agentId, restoreCards]);

  const loadOlder = useCallback(() => actions.current.loadOlder(), []);
  const retry = useCallback(() => actions.current.retry(), []);
  return { ...state, loadOlder, retry };
}
