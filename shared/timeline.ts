interface Cursor { epoch: string; seq: number }
interface HistoryPage<T> {
  entries: readonly T[];
  hasOlder: boolean;
  startCursor?: Cursor | null;
  error?: string | null;
  epoch?: string;
  gap?: boolean;
  staleCursor?: boolean;
  reset?: boolean;
}

type PageRequest = { projection: "projected"; limit: number } & (
  | { direction: "tail" }
  | { direction: "before"; cursor: Cursor }
);

/** Exports and context imports need the complete history, including the first prompt.
 * Keep the tail version of overlapping rows. A reset requires a new snapshot. */
export async function readFullTimeline<T extends { seqStart: number }>(
  fetchPage: (request: PageRequest) => Promise<HistoryPage<T>>,
): Promise<T[]> {
  const options = { limit: 200, projection: "projected" } as const;
  const entries = new Map<number, T>();
  let cursor: Cursor | undefined;
  for (;;) {
    const page: HistoryPage<T> = await fetchPage(cursor
      ? { ...options, direction: "before", cursor }
      : { ...options, direction: "tail" });
    if (page.error) throw new Error(page.error);
    if (page.gap || page.staleCursor || page.reset ||
        (cursor && (page.epoch ?? page.startCursor?.epoch ?? cursor.epoch) !== cursor.epoch)) {
      throw new Error("The chat changed while reading its history. Try again.");
    }
    for (const entry of page.entries) {
      if (!entries.has(entry.seqStart)) entries.set(entry.seqStart, entry);
    }
    if (!page.hasOlder) return [...entries.values()].sort((a, b) => a.seqStart - b.seqStart);
    const before = page.startCursor;
    if (!before || !page.entries.length || (cursor && (before.epoch !== cursor.epoch || before.seq >= cursor.seq))) {
      throw new Error("Could not load the next page of chat history. Try again.");
    }
    cursor = before;
  }
}
