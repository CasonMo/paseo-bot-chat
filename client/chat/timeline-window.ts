import type { ChatEntry } from "../useChat";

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
export function mergeTailEntries(current: readonly ChatEntry[], incoming: readonly ChatEntry[]): ChatEntry[] {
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
