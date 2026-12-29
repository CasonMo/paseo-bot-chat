import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useChat, type ChatState } from "../client/useChat";
import type { PaseoApi } from "../client/paseo";

const restoreCards = vi.hoisted(() => vi.fn(async () => ({})));
vi.mock("@getpaseo/plugin/client", () => ({ useRpc: () => restoreCards }));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const entry = (seq: number, type = "tool_call", text = `item ${seq}`) => ({
  provider: "claude", seqStart: seq, seqEnd: seq, timestamp: "2026-11-15T12:00:00Z", item: { type, text },
});

let root: ReactTestRenderer | undefined;
afterEach(async () => { if (root) await act(async () => root!.unmount()); root = undefined; vi.useRealTimers(); restoreCards.mockReset(); });

async function mount(initial: ReturnType<typeof entry>[], agentId = "chat", options: { failBefore?: boolean } = {}) {
  let entries = initial;
  let epoch = "first";
  let listener: (event: unknown) => void = () => {};
  let state!: ChatState;
  let failBefore = options.failBefore ?? false;
  let pauseBefore: Promise<void> | null = null;
  let pauseAfter: Promise<void> | null = null;
  let beforeFlags: { gap?: boolean; epoch?: string } | null = null;
  let afterFlag: "reset" | "staleCursor" | "gap" | null = null;
  let failNext = 0;
  let emptyAfter = false;
  let stallAfter = false;
  let stallAfterCursor: number | null = null;
  let emptyBefore = false;
  let stallBefore = false;
  let failAfterCursor: number | null = null;
  let afterHook: { cursor: number; run: () => void } | null = null;
  let afterOverride: ((cursorSeq: number, selected: ReturnType<typeof entry>[]) => unknown) | null = null;
  const handle = {
    current: () => null,
    subscribe: () => () => {},
    refresh: async () => null,
    timeline: {
      subscribe: (next: typeof listener) => { listener = next; return () => {}; },
      refetch: vi.fn(async (options: { direction: string; cursor?: { epoch: string; seq: number }; limit: number }) => {
        if (failNext > 0) {
          failNext -= 1;
          throw new Error("timeline temporarily unavailable");
        }
        if (failBefore && options.direction === "before") throw new Error("history temporarily unavailable");
        if (options.direction === "before" && pauseBefore) await pauseBefore;
        if (options.direction === "after" && pauseAfter) await pauseAfter;
        if (options.direction === "after" && afterHook && (options.cursor?.seq ?? 0) >= afterHook.cursor) {
          const hook = afterHook;
          afterHook = null;
          hook.run();
        }
        if (options.direction === "after" && failAfterCursor !== null && (options.cursor?.seq ?? 0) >= failAfterCursor) {
          failAfterCursor = null;
          throw new Error("timeline temporarily unavailable");
        }
        if (options.direction === "before" && beforeFlags) {
          const flags = beforeFlags;
          beforeFlags = null;
          return { entries: [entry(1, "assistant_message", "invalid older page")], epoch: flags.epoch ?? epoch, startCursor: { epoch: flags.epoch ?? epoch, seq: 1 }, endCursor: { epoch: flags.epoch ?? epoch, seq: 1 }, hasOlder: false, hasNewer: false, reset: false, staleCursor: false, gap: flags.gap ?? false, error: null, agent: null };
        }
        const flag = options.direction === "after" ? afterFlag : null;
        afterFlag = null;
        const stale = !!flag || (options.cursor && options.cursor.epoch !== epoch);
        const eligible = options.direction === "tail" || stale ? entries : entries.filter(e => options.direction === "before" ? e.seqStart < options.cursor!.seq : e.seqEnd > options.cursor!.seq);
        const selected = options.direction === "after" && !stale ? eligible.slice(0, options.limit) : eligible.slice(-options.limit);
        const cursor = (e: ReturnType<typeof entry> | undefined) => e ? { epoch, seq: e.seqStart } : null;
        if (options.direction === "after" && !stale && emptyAfter) {
          return { entries: [], epoch, startCursor: options.cursor ?? null, endCursor: options.cursor ?? null, hasOlder: true, hasNewer: true, reset: false, staleCursor: false, gap: false, error: null, agent: null };
        }
        if (options.direction === "after" && !stale && (stallAfter || (stallAfterCursor !== null && (options.cursor?.seq ?? 0) >= stallAfterCursor))) {
          return { entries: selected, epoch, startCursor: options.cursor ?? null, endCursor: options.cursor ?? null, hasOlder: true, hasNewer: true, reset: false, staleCursor: false, gap: false, error: null, agent: null };
        }
        if (options.direction === "after" && afterOverride) {
          const overridden = afterOverride(options.cursor?.seq ?? 0, selected);
          if (overridden) return overridden as never;
        }
        if (options.direction === "before" && options.limit === 100 && emptyBefore) {
          return { entries: [], epoch, startCursor: options.cursor ?? null, endCursor: options.cursor ?? null, hasOlder: true, hasNewer: false, reset: false, staleCursor: false, gap: false, error: null, agent: null };
        }
        if (options.direction === "before" && options.limit === 100 && stallBefore) {
          return { entries: selected, epoch, startCursor: options.cursor ?? null, endCursor: options.cursor ?? null, hasOlder: true, hasNewer: false, reset: false, staleCursor: false, gap: false, error: null, agent: null };
        }
        return { entries: selected, epoch, startCursor: cursor(selected[0]), endCursor: cursor(selected.at(-1)), hasOlder: !!selected[0] && selected[0].seqStart > entries[0]!.seqStart, hasNewer: !!selected.at(-1) && selected.at(-1)!.seqEnd < entries.at(-1)!.seqEnd, reset: flag === "reset" || (!flag && !!stale), staleCursor: flag === "staleCursor" || (!flag && !!stale), gap: flag === "gap", error: null, agent: null };
      }),
    },
  };
  const api = { agents: { ref: () => handle } } as unknown as PaseoApi;
  function Harness() { state = useChat(api, agentId); return null; }
  await act(async () => { root = create(<Harness />); });
  return {
    state: () => state,
    replace: async (next = entries, nextEpoch = epoch) => { entries = next; epoch = nextEpoch; await act(async () => listener({ event: { type: "replacement" } })); },
    older: async () => { await act(async () => state.loadOlder()); },
    fail: () => { failBefore = true; },
    setFailBefore: (value: boolean) => { failBefore = value; },
    failNext: (count: number) => { failNext = count; },
    failAfter: (cursorSeq: number) => { failAfterCursor = cursorSeq; },
    afterEmpty: (enabled = true) => { emptyAfter = enabled; },
    afterStall: (enabled = true) => { stallAfter = enabled; },
    afterStallFrom: (cursorSeq: number | null) => { stallAfterCursor = cursorSeq; },
    beforeEmpty: (enabled = true) => { emptyBefore = enabled; },
    beforeStall: (enabled = true) => { stallBefore = enabled; },
    seed: (next: ReturnType<typeof entry>[]) => { entries = next; },
    emitReplace: (next: ReturnType<typeof entry>[]) => { entries = next; listener({ event: { type: "replacement" } }); },
    onAfter: (cursorSeq: number, run: () => void) => { afterHook = { cursor: cursorSeq, run }; },
    setAfterOverride: (handler: ((cursorSeq: number, selected: ReturnType<typeof entry>[]) => unknown) | null) => { afterOverride = handler; },
    append: async () => { await act(async () => listener({ event: { type: "append" } })); },
    requests: handle.timeline.refetch,
    pauseAfter: () => {
      let release!: () => void;
      pauseAfter = new Promise<void>((resolve) => { release = resolve; });
      return async () => { await act(async () => { pauseAfter = null; release(); }); };
    },
    pauseOlder: () => {
      let release!: () => void;
      pauseBefore = new Promise<void>((resolve) => { release = resolve; });
      return async () => { await act(async () => { pauseBefore = null; release(); }); };
    },
    invalidOlder: (flags: NonNullable<typeof beforeFlags>) => { beforeFlags = flags; },
    resetAfter: async (flag: NonNullable<typeof afterFlag>) => {
      afterFlag = flag;
      await act(async () => { listener({ event: { type: "append" } }); await vi.advanceTimersByTimeAsync(80); });
    },
  };
}

describe("chat history synchronization", () => {
  it("keeps loaded prompts and answers when a replacement refreshes the tail", async () => {
    const entries = Array.from({ length: 60 }, (_, i) => entry(i + 1, i % 20 === 0 ? "user_message" : "assistant_message"));
    const chat = await mount(entries);
    await chat.older();
    await chat.older();
    expect(chat.state().entries[0]!.seqStart).toBe(1);
    await chat.replace([...entries, entry(61, "assistant_message", "new answer")]);
    expect(chat.state().entries[0]!.seqStart).toBe(1);
    expect(chat.state().entries.at(-1)!.item).toMatchObject({ text: "new answer" });
  });

  it("loads the prompt when a long tool-heavy turn fills the tail page", async () => {
    const entries = [entry(1, "user_message", "my prompt"), entry(2, "assistant_message", "my answer"), ...Array.from({ length: 85 }, (_, i) => entry(i + 3))];
    const chat = await mount(entries);
    expect(chat.state().entries[0]!.item).toMatchObject({ text: "my prompt" });
    expect(chat.state().entries[1]!.item).toMatchObject({ text: "my answer" });
  });

  it("stops at the relevant prompt instead of loading the whole older transcript", async () => {
    const entries = [...Array.from({ length: 80 }, (_, i) => entry(i + 1, i === 0 ? "user_message" : "tool_call")), entry(81, "user_message", "recent prompt"), ...Array.from({ length: 65 }, (_, i) => entry(i + 82))];
    const chat = await mount(entries);
    expect(chat.state().entries[0]!.seqStart).toBe(81);
    expect(chat.state().hasOlder).toBe(true);
  });

  it("keeps displayed history if rebuilding the visible window fails", async () => {
    const entries = Array.from({ length: 60 }, (_, i) => entry(i + 1, "user_message"));
    const chat = await mount(entries);
    await chat.older();
    await chat.older();
    chat.fail();
    await chat.replace([...entries, entry(61)], "second");
    expect(chat.state().entries[0]!.seqStart).toBe(1);
    expect(chat.state().error).toContain("history temporarily unavailable");
  });

  it("keeps the first tail visible and retries the initial older rebuild", async () => {
    vi.useFakeTimers();
    const entries = [entry(1, "user_message", "prompt"), ...Array.from({ length: 119 }, (_, index) => entry(index + 2))];
    const chat = await mount(entries, "chat", { failBefore: true });
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
    expect(chat.state().entries).toHaveLength(20);
    expect(chat.state().entries[0]!.seqStart).toBe(101);
    expect(chat.state().error).toContain("history temporarily unavailable");
    expect(chat.state().retrying).toBe(true);
    chat.setFailBefore(false);
    for (let step = 0; step < 12 && chat.state().entries[0]?.seqStart !== 1; step++) await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(chat.state().entries[0]!.seqStart).toBe(1);
    expect(chat.state().error).toBeNull();
    expect(chat.state().retrying).toBe(false);
  });

  it("bounds first-screen rebuild retries and recovers on manual retry", async () => {
    vi.useFakeTimers();
    const entries = [entry(1, "user_message", "prompt"), ...Array.from({ length: 119 }, (_, index) => entry(index + 2))];
    const chat = await mount(entries, "chat", { failBefore: true });
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(chat.state().entries).toHaveLength(20);
    expect(chat.state().error).toBeTruthy();
    expect(chat.state().retrying).toBe(false);
    expect(chat.requests.mock.calls.length).toBeLessThan(25);
    chat.setFailBefore(false);
    await act(async () => { chat.state().retry(); });
    for (let step = 0; step < 20 && chat.state().entries[0]?.seqStart !== 1; step++) await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(chat.state().entries[0]!.seqStart).toBe(1);
    expect(chat.state().error).toBeNull();
    expect(chat.state().retrying).toBe(false);
  });

  it("rebuilds a new epoch without mixing old text into reused sequence numbers", async () => {
    const chat = await mount([entry(1, "user_message", "old prompt"), entry(2, "assistant_message", "old answer")]);
    await chat.replace([entry(1, "user_message", "new prompt"), ...Array.from({ length: 50 }, (_, i) => entry(i + 2))], "second");
    expect(chat.state().entries[0]!.item).toMatchObject({ text: "new prompt" });
    expect(JSON.stringify(chat.state().entries)).not.toContain("old answer");
  });

  it.each(["reset", "staleCursor", "gap"] as const)("keeps the loaded window when an incremental page reports %s", async (flag) => {
    vi.useFakeTimers();
    const entries = Array.from({ length: 60 }, (_, i) => entry(i + 1, "user_message"));
    const chat = await mount(entries);
    await chat.older();
    await chat.older();
    await chat.resetAfter(flag);
    expect(chat.state().entries.map((entry) => entry.seqStart)).toEqual(entries.map((entry) => entry.seqStart));
  });

  it("queues a replacement behind an older read instead of racing their cursors", async () => {
    const entries = Array.from({ length: 60 }, (_, i) => entry(i + 1, "user_message"));
    const chat = await mount(entries);
    const release = chat.pauseOlder();
    await chat.older();
    await chat.replace([...entries, entry(61, "assistant_message", "new answer")]);
    expect(chat.requests.mock.calls.filter(([request]) => request.direction === "tail")).toHaveLength(1);
    expect(chat.state().loadingOlder).toBe(true);
    await release();
    expect(chat.requests.mock.calls.filter(([request]) => request.direction === "tail")).toHaveLength(2);
    expect(chat.state().entries[0]!.seqStart).toBe(21);
    expect(chat.state().entries.at(-1)!.item).toMatchObject({ text: "new answer" });
    expect(chat.state().loadingOlder).toBe(false);
  });

  it.each([{ gap: true }, { epoch: "another" }])("rebuilds rather than mixing an invalid older page: %j", async (flags) => {
    const chat = await mount(Array.from({ length: 60 }, (_, i) => entry(i + 1, "user_message")));
    chat.invalidOlder(flags);
    await chat.older();
    expect(JSON.stringify(chat.state().entries)).not.toContain("invalid older page");
    expect(chat.requests.mock.calls.filter(([request]) => request.direction === "tail")).toHaveLength(2);
    expect(chat.state().loadingOlder).toBe(false);
  });

  it("preserves card recovery and keeps the recovered history visible if card restoration fails", async () => {
    restoreCards.mockRejectedValueOnce(new Error("cards unavailable"));
    const chat = await mount([entry(1, "user_message", "keep this prompt")]);
    expect(restoreCards).toHaveBeenCalledWith({ agentId: "chat" });
    expect(chat.state().entries[0]!.item).toMatchObject({ text: "keep this prompt" });
    expect(chat.state().error).toBe("Could not restore saved cards: cards unavailable");
  });

  it("clears old cursors when a replacement empties the timeline", async () => {
    vi.useFakeTimers();
    const chat = await mount([entry(1, "user_message")]);
    await chat.replace([], "second");
    expect(chat.state().entries).toEqual([]);
    await chat.resetAfter("gap");
    expect(chat.requests.mock.calls.at(-1)?.[0]).toMatchObject({ direction: "tail" });
  });

  it("keeps the loaded window when a same-epoch replacement refreshes the tail on a very long transcript", async () => {
    const entries = Array.from({ length: 1200 }, (_, i) => entry(i + 1));
    const chat = await mount(entries);
    for (let pages = 0; pages < 49; pages++) await chat.older();
    expect(chat.state().entries.length).toBe(1200);
    expect(chat.state().entries[0]!.seqStart).toBe(1);
    const before = chat.requests.mock.calls.filter(([request]) => request.direction === "before").length;
    await chat.replace([...entries, entry(1201, "assistant_message", "new answer")]);
    const rebuilt = chat.requests.mock.calls.filter(([request]) => request.direction === "before").length - before;
    expect(rebuilt).toBe(0);
    expect(chat.state().entries.length).toBe(1201);
    expect(chat.state().entries[0]!.seqStart).toBe(1);
    expect(chat.state().entries.at(-1)!.item).toMatchObject({ text: "new answer" });
  });

  it("rebuilds the previously loaded depth in large batches when the epoch changes", async () => {
    const entries = Array.from({ length: 1200 }, (_, i) => entry(i + 1));
    const chat = await mount(entries);
    for (let pages = 0; pages < 49; pages++) await chat.older();
    expect(chat.state().entries.length).toBe(1200);
    const before = chat.requests.mock.calls.filter(([request]) => request.direction === "before" && request.limit === 100).length;
    const next = Array.from({ length: 1200 }, (_, i) => entry(i + 1, "assistant_message", `new ${i + 1}`));
    await chat.replace(next, "second");
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    const rebuilt = chat.requests.mock.calls.filter(([request]) => request.direction === "before" && request.limit === 100).length - before;
    expect(rebuilt).toBeLessThanOrEqual(12);
    expect(chat.state().entries.length).toBeGreaterThanOrEqual(1200);
    expect(chat.state().entries[0]!.seqStart).toBe(1);
    expect(chat.state().entries.at(-1)!.item).toMatchObject({ text: "new 1200" });
    expect(JSON.stringify(chat.state().entries)).not.toContain("item 1");
  });

  it("keeps a 260-row loaded window on focus refresh while reading an old message", async () => {
    let focusListener: (() => void) | null = null;
    vi.stubGlobal("window", {
      addEventListener: (type: string, listener: () => void) => { if (type === "focus") focusListener = listener; },
      removeEventListener: () => {},
    });
    try {
      const items = Array.from({ length: 700 }, (_, i) => entry(i + 1));
      const chat = await mount(items, "focus-chat");
      await chat.older();
      await chat.older();
      expect(chat.state().entries.length).toBe(260);
      expect(chat.state().entries[0]!.seqStart).toBe(441);
      expect(chat.state().entries.some((item) => item.seqStart === 500)).toBe(true);
      chat.seed([...items, entry(701, "assistant_message", "new tail")]);
      const before = chat.requests.mock.calls.length;
      await act(async () => { focusListener?.(); });
      expect(chat.requests.mock.calls.length - before).toBe(1);
      expect(chat.state().entries[0]!.seqStart).toBe(441);
      expect(chat.state().entries.some((item) => item.seqStart === 500)).toBe(true);
      expect(chat.state().entries.at(-1)!.item).toMatchObject({ text: "new tail" });
      expect(chat.state().entries.length).toBe(261);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps the loaded window on a same-epoch replacement while reading an old message", async () => {
    const items = Array.from({ length: 700 }, (_, i) => entry(i + 1));
    const chat = await mount(items);
    await chat.older();
    await chat.older();
    expect(chat.state().entries.length).toBe(260);
    await chat.replace([...items, entry(701, "assistant_message", "same epoch tail")], "first");
    expect(chat.state().entries[0]!.seqStart).toBe(441);
    expect(chat.state().entries.some((item) => item.seqStart === 500)).toBe(true);
    expect(chat.state().entries.at(-1)!.item).toMatchObject({ text: "same epoch tail" });
    expect(chat.state().entries.length).toBe(261);
  });

  it("keeps the old start row when a same-epoch replacement jumps far past the loaded window", async () => {
    const items = Array.from({ length: 700 }, (_, i) => entry(i + 1, "user_message", `msg ${i + 1}`));
    const chat = await mount(items);
    for (let i = 0; i < 12; i++) await chat.older();
    expect(chat.state().entries[0]!.seqStart).toBe(441);
    expect(chat.state().entries.length).toBe(260);
    const next = Array.from({ length: 1700 }, (_, i) => entry(i + 1, "user_message", `msg ${i + 1}`));
    await chat.replace(next, "first");
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(chat.state().entries[0]!.seqStart).toBe(441);
    expect(chat.state().entries.at(-1)!.seqStart).toBe(1700);
    expect(chat.state().entries.length).toBe(1260);
    expect(chat.state().error).toBeNull();
  });

  it("rebuilds a same-epoch gap window back to the old start cursor instead of stopping at the old count", async () => {
    vi.useFakeTimers();
    const items = Array.from({ length: 700 }, (_, i) => entry(i + 1, "user_message", `msg ${i + 1}`));
    const chat = await mount(items);
    for (let i = 0; i < 12; i++) await chat.older();
    expect(chat.state().entries[0]!.seqStart).toBe(441);
    chat.seed(Array.from({ length: 1700 }, (_, i) => entry(i + 1, "user_message", `msg ${i + 1}`)));
    await chat.resetAfter("gap");
    for (let step = 0; step < 4; step++) await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(chat.state().entries[0]!.seqStart).toBe(441);
    expect(chat.state().entries.at(-1)!.seqStart).toBe(1700);
    expect(chat.state().entries.length).toBe(1260);
    expect(chat.state().error).toBeNull();
  });

  it.each(["error", "empty", "stall"] as const)("keeps the old window and a retryable error when a same-epoch gap rebuild fails (%s)", async (kind) => {
    vi.useFakeTimers();
    const items = Array.from({ length: 700 }, (_, i) => entry(i + 1, "user_message", `msg ${i + 1}`));
    const chat = await mount(items);
    for (let i = 0; i < 12; i++) await chat.older();
    expect(chat.state().entries[0]!.seqStart).toBe(441);
    chat.seed(Array.from({ length: 1700 }, (_, i) => entry(i + 1, "user_message", `msg ${i + 1}`)));
    if (kind === "error") chat.setFailBefore(true);
    if (kind === "empty") chat.beforeEmpty();
    if (kind === "stall") chat.beforeStall();
    await chat.resetAfter("gap");
    expect(chat.state().entries[0]!.seqStart).toBe(441);
    expect(chat.state().entries.at(-1)!.seqStart).toBe(700);
    expect(chat.state().error).not.toBeNull();
    expect(chat.state().retrying).toBe(true);
    if (kind === "error") expect(chat.state().error).toContain("history temporarily unavailable");
    if (kind === "empty") expect(chat.state().error).toContain("stopped before the older window");
    if (kind === "stall") expect(chat.state().error).toContain("did not advance");
    chat.setFailBefore(false);
    chat.beforeEmpty(false);
    chat.beforeStall(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(chat.state().error).toBeNull();
    expect(chat.state().retrying).toBe(false);
    expect(chat.state().entries[0]!.seqStart).toBe(441);
    expect(chat.state().entries.at(-1)!.seqStart).toBe(1700);
  });

  it("yields between long rebuild batches and resumes after the event loop turn", async () => {
    vi.useFakeTimers();
    const items = Array.from({ length: 700 }, (_, i) => entry(i + 1, "user_message", `msg ${i + 1}`));
    const chat = await mount(items);
    for (let i = 0; i < 12; i++) await chat.older();
    chat.seed(Array.from({ length: 4000 }, (_, i) => entry(i + 1, "user_message", `msg ${i + 1}`)));
    await chat.resetAfter("gap");
    // The first batch of 8 pages yielded before reaching seq 441; the old window is still displayed.
    const rebuiltPages = () => chat.requests.mock.calls.filter(([request]) => request.direction === "before" && request.limit === 100).length;
    expect(rebuiltPages()).toBe(8);
    expect(chat.state().entries[0]!.seqStart).toBe(441);
    expect(chat.state().entries.at(-1)!.seqStart).toBe(700);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(rebuiltPages()).toBe(16);
    expect(chat.state().entries.at(-1)!.seqStart).toBe(700);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(rebuiltPages()).toBe(24);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(rebuiltPages()).toBe(32);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(chat.state().entries[0]!.seqStart).toBe(441);
    expect(chat.state().entries.at(-1)!.seqStart).toBe(4000);
    expect(rebuiltPages()).toBeGreaterThan(32);
    expect(chat.state().error).toBeNull();
  });

  it("cancels a yielded rebuild on unmount without further requests", async () => {
    vi.useFakeTimers();
    const items = Array.from({ length: 700 }, (_, i) => entry(i + 1, "user_message", `msg ${i + 1}`));
    const chat = await mount(items);
    for (let i = 0; i < 12; i++) await chat.older();
    chat.seed(Array.from({ length: 4000 }, (_, i) => entry(i + 1, "user_message", `msg ${i + 1}`)));
    await chat.resetAfter("gap");
    const requests = chat.requests.mock.calls.length;
    await act(async () => { root!.unmount(); });
    root = undefined;
    await act(async () => { await vi.advanceTimersByTimeAsync(0); await vi.runAllTimersAsync(); });
    expect(chat.requests.mock.calls.length).toBe(requests);
  });

  it("lets a newer replacement cancel an in-flight same-epoch rebuild", async () => {
    vi.useFakeTimers();
    const items = Array.from({ length: 700 }, (_, i) => entry(i + 1, "user_message", `msg ${i + 1}`));
    const chat = await mount(items);
    for (let i = 0; i < 8; i++) await chat.older();
    expect(chat.state().entries[0]!.seqStart).toBe(521);
    const first = Array.from({ length: 1700 }, (_, i) => entry(i + 1, "user_message", `msg ${i + 1}`));
    const second = Array.from({ length: 1800 }, (_, i) => entry(i + 1, "user_message", `msg ${i + 1}`));
    const release = chat.pauseOlder();
    chat.seed(first);
    await chat.resetAfter("gap");
    await act(async () => { chat.emitReplace(second); });
    await release();
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(chat.state().entries[0]!.seqStart).toBe(521);
    expect(chat.state().entries.at(-1)!.seqStart).toBe(1800);
    expect(chat.state().entries.length).toBe(1280);
    expect(chat.state().error).toBeNull();
  });

  it("merges a non-contiguous tool projection without deleting an interleaved user row", async () => {
    const base = Array.from({ length: 45 }, (_, i) => entry(i + 1, "assistant_message"));
    const ranged = (seqs: number[], item: Record<string, unknown>) => ({
      provider: "claude",
      seqStart: seqs[0]!,
      seqEnd: seqs[seqs.length - 1]!,
      timestamp: new Date(1700000000000 + seqs[seqs.length - 1]! * 1000).toISOString(),
      sourceSeqRanges: seqs.map((seq) => ({ startSeq: seq, endSeq: seq })),
      item,
    });
    const toolStart = ranged([38], { type: "tool_call", name: "Bash", callId: "call-1", status: "running", detail: { type: "unknown", input: {} } });
    const user = ranged([39], { type: "user_message", text: "interleaved prompt" });
    const toolEnd = ranged([40], { type: "tool_call", name: "Bash", callId: "call-1", status: "completed", detail: { type: "unknown", input: {} } });
    const oldTimeline = base.map((item, index) => (index === 37 ? toolStart : index === 38 ? user : index === 39 ? toolEnd : item));
    const chat = await mount(oldTimeline as never);
    expect(chat.state().entries).toHaveLength(45);
    const mergedTool = ranged([38, 40], { type: "tool_call", name: "Bash", callId: "call-1", status: "completed", detail: { type: "unknown", input: {} } });
    const mergedTimeline = [
      ...base.slice(0, 37),
      mergedTool,
      user,
      ...base.slice(40),
    ];
    chat.seed(mergedTimeline as never);
    await chat.replace(mergedTimeline as never, "first");
    const entries = chat.state().entries;
    expect(entries.filter((item) => item.seqStart === 38)).toHaveLength(1);
    expect(entries.find((item) => item.seqStart === 38)).toMatchObject({
      seqStart: 38,
      seqEnd: 40,
      sourceSeqRanges: [{ startSeq: 38, endSeq: 38 }, { startSeq: 40, endSeq: 40 }],
    });
    expect(entries.some((item) => item.seqStart === 39 && item.item.type === "user_message")).toBe(true);
    expect(entries.some((item) => item.seqStart === 40)).toBe(false);
  });

  it("keeps an interleaved row that a partial projected tail page omits", async () => {
    const base = Array.from({ length: 45 }, (_, i) => entry(i + 1, "assistant_message"));
    const ranged = (seqs: number[], item: Record<string, unknown>) => ({
      provider: "claude",
      seqStart: seqs[0]!,
      seqEnd: seqs[seqs.length - 1]!,
      timestamp: new Date(1700000000000 + seqs[seqs.length - 1]! * 1000).toISOString(),
      sourceSeqRanges: seqs.map((seq) => ({ startSeq: seq, endSeq: seq })),
      item,
    });
    const toolStart = ranged([38], { type: "tool_call", name: "Bash", callId: "call-1", status: "running", detail: { type: "unknown", input: {} } });
    const user = ranged([39], { type: "user_message", text: "interleaved prompt" });
    const toolEnd = ranged([40], { type: "tool_call", name: "Bash", callId: "call-1", status: "completed", detail: { type: "unknown", input: {} } });
    const oldTimeline = base.map((item, index) => (index === 37 ? toolStart : index === 38 ? user : index === 39 ? toolEnd : item));
    const chat = await mount(oldTimeline as never);
    const mergedTool = ranged([38, 40], { type: "tool_call", name: "Bash", callId: "call-1", status: "completed", detail: { type: "unknown", input: {} } });
    // The projected page has the merged tool call but no row for seq 39.
    const partialTimeline = [...base.slice(0, 37), mergedTool, ...base.slice(40)];
    chat.seed(partialTimeline as never);
    await chat.replace(partialTimeline as never, "first");
    const entries = chat.state().entries;
    expect(entries.find((item) => item.seqStart === 38)).toMatchObject({ seqStart: 38, seqEnd: 40 });
    expect(entries.some((item) => item.seqStart === 40)).toBe(false);
    expect(entries.some((item) => item.seqStart === 39 && item.item.type === "user_message")).toBe(true);
  });

  it("recovers a failed tail on manual retry without dropping the loaded window", async () => {
    vi.useFakeTimers();
    const items = Array.from({ length: 700 }, (_, i) => entry(i + 1));
    const chat = await mount(items);
    await chat.older();
    await chat.older();
    expect(chat.state().entries.length).toBe(260);
    chat.seed([...items, ...Array.from({ length: 5 }, (_, i) => entry(i + 701, "assistant_message", `tail ${i}`))]);
    chat.failNext(1);
    await chat.append();
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    expect(chat.state().error).toContain("timeline temporarily unavailable");
    expect(chat.state().retrying).toBe(true);
    await act(async () => { chat.state().retry(); await Promise.resolve(); });
    expect(chat.state().error).toBeNull();
    expect(chat.state().retrying).toBe(false);
    expect(chat.state().entries[0]!.seqStart).toBe(441);
    expect(chat.state().entries.some((item) => item.seqStart === 500)).toBe(true);
    expect(chat.state().entries.at(-1)!.seqStart).toBe(705);
    expect(chat.state().entries.length).toBe(265);
  });

  it("fills a gap on manual retry with after pages instead of dropping loaded history", async () => {
    vi.useFakeTimers();
    const items = Array.from({ length: 700 }, (_, i) => entry(i + 1));
    const chat = await mount(items);
    await chat.older();
    await chat.older();
    chat.seed([...items, ...Array.from({ length: 100 }, (_, i) => entry(i + 701, "assistant_message", `tail ${i}`))]);
    chat.failNext(1);
    await chat.append();
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    expect(chat.state().error).toContain("timeline temporarily unavailable");
    await act(async () => { chat.state().retry(); await Promise.resolve(); });
    expect(chat.state().error).toBeNull();
    expect(chat.state().entries[0]!.seqStart).toBe(441);
    expect(chat.state().entries.some((item) => item.seqStart === 500)).toBe(true);
    expect(chat.state().entries.at(-1)!.seqStart).toBe(800);
    expect(chat.state().entries.length).toBe(360);
  });

  it("retries a failed timeline sync and recovers the newest tail", async () => {
    vi.useFakeTimers();
    const chat = await mount([entry(1, "user_message", "one")]);
    chat.seed([entry(1, "user_message", "one"), entry(2, "assistant_message", "two")]);
    chat.failNext(1);
    await chat.append();
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(chat.state().error).toContain("timeline temporarily unavailable");
    expect(chat.state().retrying).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(chat.state().retrying).toBe(false);
    expect(chat.state().error).toBeNull();
    expect(chat.state().entries.at(-1)!.item).toMatchObject({ text: "two" });
  });

  it("clears a pending auto-retry when the user retries manually", async () => {
    vi.useFakeTimers();
    const chat = await mount([entry(1, "user_message", "one")]);
    chat.seed([entry(1, "user_message", "one"), entry(2, "assistant_message", "two")]);
    chat.failNext(1);
    await chat.append();
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(chat.state().retrying).toBe(true);
    const before = chat.requests.mock.calls.filter(([request]) => request.direction === "tail").length;
    await act(async () => {
      chat.state().retry();
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    const after = chat.requests.mock.calls.filter(([request]) => request.direction === "tail").length;
    expect(after).toBe(before + 1);
  });

  it("keeps catching up past 25 pages of newer entries after one live event", async () => {
    vi.useFakeTimers();
    const all = Array.from({ length: 1140 }, (_, i) => entry(i + 1));
    const chat = await mount([entry(1), entry(2), entry(3)]);
    chat.seed(all);
    await chat.append();
    await act(async () => { await vi.advanceTimersByTimeAsync(80); await vi.runAllTimersAsync(); });
    const after = chat.requests.mock.calls.filter(([request]) => request.direction === "after");
    expect(after.length).toBeGreaterThan(25);
    expect(chat.state().entries).toHaveLength(1140);
    expect(chat.state().entries.at(-1)!.seqStart).toBe(1140);
    expect(chat.state().error).toBeNull();
  });

  it("yields between catch-up batches instead of blocking the event loop", async () => {
    vi.useFakeTimers();
    const all = Array.from({ length: 1140 }, (_, i) => entry(i + 1));
    const chat = await mount([entry(1), entry(2), entry(3)]);
    chat.seed(all);
    await chat.append();
    // Let the 80ms append debounce run the first batch of 25 pages.
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    const afterFirst = chat.requests.mock.calls.filter(([request]) => request.direction === "after").length;
    const firstLen = chat.state().entries.length;
    expect(firstLen).toBeGreaterThanOrEqual(500);
    expect(firstLen).toBeLessThan(1140);
    expect(afterFirst).toBeGreaterThanOrEqual(25);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(chat.state().entries.length).toBeLessThan(1140);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(chat.state().entries).toHaveLength(1140);
  });

  it("surfaces a retryable error when a newer page is empty but hasNewer stays true", async () => {
    vi.useFakeTimers();
    const chat = await mount([entry(1), entry(2), entry(3)]);
    chat.seed([entry(1), entry(2), entry(3), entry(4), entry(5), entry(6), entry(7), entry(8)]);
    chat.afterEmpty();
    await chat.append();
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    expect(chat.state().error).toContain("stopped before the latest page");
    expect(chat.state().retrying).toBe(true);
    expect(chat.requests.mock.calls.filter(([request]) => request.direction === "after")).toHaveLength(1);
    chat.afterEmpty(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(chat.state().error).toBeNull();
    expect(chat.state().entries.at(-1)!.seqStart).toBe(8);
  });

  it("surfaces a retryable error when a newer cursor no longer advances", async () => {
    vi.useFakeTimers();
    const chat = await mount([entry(1), entry(2), entry(3)]);
    chat.seed([entry(1), entry(2), entry(3), entry(4), entry(5), entry(6), entry(7), entry(8)]);
    chat.afterStall();
    await chat.append();
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    expect(chat.state().error).toContain("did not advance");
    expect(chat.state().retrying).toBe(true);
    expect(chat.requests.mock.calls.filter(([request]) => request.direction === "after")).toHaveLength(1);
    chat.afterStall(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(chat.state().error).toBeNull();
    expect(chat.state().entries.at(-1)!.seqStart).toBe(8);
  });

  it("stops auto-retrying a permanently stalled after page and allows manual retry", async () => {
    vi.useFakeTimers();
    const chat = await mount(Array.from({ length: 60 }, (_, i) => entry(i + 1)));
    chat.seed(Array.from({ length: 180 }, (_, i) => entry(i + 1)));
    chat.afterStall();
    await chat.append();
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    expect(chat.state().error).toContain("did not advance");
    expect(chat.state().retrying).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(chat.state().error).toBeTruthy();
    expect(chat.state().retrying).toBe(false);
    expect(chat.requests.mock.calls.length).toBeLessThan(25);
    chat.afterStall(false);
    await act(async () => { chat.state().retry(); await vi.advanceTimersByTimeAsync(100); });
    expect(chat.state().error).toBeNull();
    expect(chat.state().retrying).toBe(false);
    expect(chat.state().entries.at(-1)!.seqStart).toBe(180);
  });

  it("does not reset the retry limit when valid pages precede the same stalled cursor", async () => {
    vi.useFakeTimers();
    const chat = await mount(Array.from({ length: 60 }, (_, i) => entry(i + 1)));
    chat.seed(Array.from({ length: 260 }, (_, i) => entry(i + 1)));
    chat.afterStallFrom(140);
    await chat.append();
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    expect(chat.state().error).toBeTruthy();
    expect(chat.state().retrying).toBe(true);
    expect(chat.state().entries.at(-1)!.seqStart).toBeGreaterThanOrEqual(140);
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(chat.state().error).toBeTruthy();
    expect(chat.state().retrying).toBe(false);
    expect(chat.requests.mock.calls.length).toBeLessThan(30);
    chat.afterStallFrom(null);
    await act(async () => { chat.state().retry(); await vi.advanceTimersByTimeAsync(100); });
    expect(chat.state().error).toBeNull();
    expect(chat.state().retrying).toBe(false);
    expect(chat.state().entries.at(-1)!.seqStart).toBe(260);
  });

  it("does not advance the cursor for an invalid empty after page that advertises a newer cursor", async () => {
    vi.useFakeTimers();
    const start = Array.from({ length: 60 }, (_, i) => entry(i + 1, "user_message"));
    const chat = await mount(start);
    chat.seed(Array.from({ length: 180 }, (_, i) => entry(i + 1, "user_message")));
    chat.setAfterOverride((cursorSeq) => ({
      entries: [], epoch: "first",
      startCursor: { epoch: "first", seq: cursorSeq },
      endCursor: { epoch: "first", seq: cursorSeq + 40 },
      hasOlder: true, hasNewer: true, reset: false, staleCursor: false, gap: false, error: null, agent: null,
    }));
    await chat.append();
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    expect(chat.state().error).toContain("stopped before the latest page");
    expect(chat.state().retrying).toBe(true);
    expect(chat.state().entries.at(-1)!.seqStart).toBe(60);
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(chat.state().error).toBeTruthy();
    expect(chat.state().retrying).toBe(false);
    expect(chat.state().entries.at(-1)!.seqStart).toBe(60);
    expect(chat.requests.mock.calls.length).toBeLessThan(20);
    chat.setAfterOverride(null);
    await act(async () => { chat.state().retry(); await vi.advanceTimersByTimeAsync(100); });
    expect(chat.state().error).toBeNull();
    expect(chat.state().retrying).toBe(false);
    expect(chat.state().entries.at(-1)!.seqStart).toBe(180);
  });

  it("does not adopt a regressed cursor or commit the rows of an invalid after page", async () => {
    vi.useFakeTimers();
    const start = Array.from({ length: 60 }, (_, i) => entry(i + 1, "user_message"));
    const chat = await mount(start);
    chat.seed(Array.from({ length: 180 }, (_, i) => entry(i + 1, "user_message")));
    chat.setAfterOverride((cursorSeq, selected) => ({
      entries: selected, epoch: "first",
      startCursor: { epoch: "first", seq: cursorSeq },
      endCursor: { epoch: "first", seq: cursorSeq - 10 },
      hasOlder: true, hasNewer: true, reset: false, staleCursor: false, gap: false, error: null, agent: null,
    }));
    await chat.append();
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    expect(chat.state().error).toContain("did not advance");
    expect(chat.state().entries).toHaveLength(20);
    expect(chat.state().entries.at(-1)!.seqStart).toBe(60);
    chat.setAfterOverride(null);
    await act(async () => { chat.state().retry(); await vi.advanceTimersByTimeAsync(100); });
    expect(chat.state().error).toBeNull();
    expect(chat.state().entries.at(-1)!.seqStart).toBe(180);
  });

  it("rejects an after page from another epoch unless the server flags a reset", async () => {
    vi.useFakeTimers();
    const start = Array.from({ length: 60 }, (_, i) => entry(i + 1, "user_message"));
    const chat = await mount(start);
    chat.seed(Array.from({ length: 180 }, (_, i) => entry(i + 1, "user_message")));
    chat.setAfterOverride((cursorSeq, selected) => ({
      entries: selected, epoch: "second",
      startCursor: { epoch: "second", seq: cursorSeq },
      endCursor: { epoch: "second", seq: cursorSeq + 40 },
      hasOlder: true, hasNewer: true, reset: false, staleCursor: false, gap: false, error: null, agent: null,
    }));
    await chat.append();
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    expect(chat.state().error).toContain("Chat history changed");
    expect(chat.state().entries).toHaveLength(20);
    chat.setAfterOverride(null);
    await act(async () => { chat.state().retry(); await vi.advanceTimersByTimeAsync(100); });
    expect(chat.state().error).toBeNull();
    expect(chat.state().entries.at(-1)!.seqStart).toBe(180);
  });

  it("accepts a normal empty final page with a null or unchanged cursor", async () => {
    vi.useFakeTimers();
    const start = Array.from({ length: 60 }, (_, i) => entry(i + 1, "user_message"));
    const chat = await mount(start);
    chat.seed(Array.from({ length: 100 }, (_, i) => entry(i + 1, "user_message")));
    let emptyPage: { entries: never[]; epoch: string; startCursor: null; endCursor: { epoch: string; seq: number } | null; hasOlder: boolean; hasNewer: boolean; reset: boolean; staleCursor: boolean; gap: boolean; error: null; agent: null } | null = null;
    chat.setAfterOverride((cursorSeq) => {
      const page = emptyPage;
      emptyPage = null;
      return page ? page : null;
    });
    emptyPage = {
      entries: [], epoch: "first",
      startCursor: null, endCursor: null,
      hasOlder: true, hasNewer: false, reset: false, staleCursor: false, gap: false, error: null, agent: null,
    };
    await chat.append();
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    expect(chat.state().error).toBeNull();
    expect(chat.state().entries).toHaveLength(20);
    emptyPage = {
      entries: [], epoch: "first",
      startCursor: null, endCursor: { epoch: "first", seq: 60 },
      hasOlder: true, hasNewer: false, reset: false, staleCursor: false, gap: false, error: null, agent: null,
    };
    await chat.append();
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    expect(chat.state().error).toBeNull();
    expect(chat.state().entries).toHaveLength(20);
    await chat.append();
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    expect(chat.state().entries.at(-1)!.seqStart).toBe(100);
    const afterCalls = chat.requests.mock.calls.filter(([request]) => request.direction === "after");
    expect(afterCalls.map(([request]) => request.cursor?.seq)).toEqual([60, 60, 60, 80]);
  });

  it("rejects an empty final page that claims the cursor advanced", async () => {
    vi.useFakeTimers();
    const start = Array.from({ length: 60 }, (_, i) => entry(i + 1, "user_message"));
    const chat = await mount(start);
    chat.seed(Array.from({ length: 180 }, (_, i) => entry(i + 1, "user_message")));
    chat.setAfterOverride((cursorSeq) => ({
      entries: [], epoch: "first",
      startCursor: { epoch: "first", seq: cursorSeq },
      endCursor: { epoch: "first", seq: cursorSeq + 40 },
      hasOlder: true, hasNewer: false, reset: false, staleCursor: false, gap: false, error: null, agent: null,
    }));
    await chat.append();
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    expect(chat.state().error).toContain("empty page with an unexpected cursor");
    expect(chat.state().retrying).toBe(true);
    expect(chat.state().entries).toHaveLength(20);
    expect(chat.state().entries.at(-1)!.seqStart).toBe(60);
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(chat.state().error).toBeTruthy();
    expect(chat.state().retrying).toBe(false);
    expect(chat.state().entries.at(-1)!.seqStart).toBe(60);
    expect(chat.requests.mock.calls.length).toBeLessThan(20);
    chat.setAfterOverride(null);
    await act(async () => { chat.state().retry(); await vi.advanceTimersByTimeAsync(100); });
    expect(chat.state().error).toBeNull();
    expect(chat.state().retrying).toBe(false);
    expect(chat.state().entries.at(-1)!.seqStart).toBe(180);
  });

  it("rejects a non-empty final page that carries no cursor", async () => {
    vi.useFakeTimers();
    const start = Array.from({ length: 60 }, (_, i) => entry(i + 1, "user_message"));
    const chat = await mount(start);
    chat.seed(Array.from({ length: 180 }, (_, i) => entry(i + 1, "user_message")));
    chat.setAfterOverride((_cursorSeq, selected) => ({
      entries: selected, epoch: "first",
      startCursor: null, endCursor: null,
      hasOlder: true, hasNewer: false, reset: false, staleCursor: false, gap: false, error: null, agent: null,
    }));
    await chat.append();
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    expect(chat.state().error).toContain("rows without a cursor");
    expect(chat.state().retrying).toBe(true);
    expect(chat.state().entries).toHaveLength(20);
    expect(chat.state().entries.at(-1)!.seqStart).toBe(60);
    chat.setAfterOverride(null);
    await act(async () => { chat.state().retry(); await vi.advanceTimersByTimeAsync(100); });
    expect(chat.state().error).toBeNull();
    expect(chat.state().entries.at(-1)!.seqStart).toBe(180);
  });

  it("accepts a valid non-contiguous projected after page and advances from its covered range", async () => {
    vi.useFakeTimers();
    const start = Array.from({ length: 60 }, (_, i) => entry(i + 1, "user_message"));
    const chat = await mount(start);
    const ranged = (seqs: number[], item: Record<string, unknown>) => ({
      provider: "claude", seqStart: seqs[0]!, seqEnd: seqs[seqs.length - 1]!,
      timestamp: new Date(1700000000000 + seqs[seqs.length - 1]! * 1000).toISOString(),
      sourceSeqRanges: seqs.map((seq) => ({ startSeq: seq, endSeq: seq })), item,
    });
    const mergedTool = ranged([61, 63], { type: "tool_call", name: "Bash", callId: "call-1", status: "completed", detail: { type: "unknown", input: {} } });
    const user = ranged([62], { type: "user_message", text: "interleaved" });
    let projectedOnce = true;
    chat.setAfterOverride((cursorSeq) => {
      if (!projectedOnce || cursorSeq !== 60) return null;
      projectedOnce = false;
      return {
        entries: [mergedTool, user], epoch: "first",
        startCursor: { epoch: "first", seq: 61 }, endCursor: { epoch: "first", seq: 63 },
        hasOlder: true, hasNewer: false, reset: false, staleCursor: false, gap: false, error: null, agent: null,
      };
    });
    await chat.append();
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    const entries = chat.state().entries;
    expect(entries.some((item) => item.seqStart === 61 && item.seqEnd === 63)).toBe(true);
    expect(entries.some((item) => item.seqStart === 62 && item.item.type === "user_message")).toBe(true);
    expect(chat.state().error).toBeNull();
    chat.seed(Array.from({ length: 65 }, (_, i) => entry(i + 1, "user_message")));
    await chat.append();
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    const afterCalls = chat.requests.mock.calls.filter(([request]) => request.direction === "after");
    expect(afterCalls.at(-1)?.[0].cursor?.seq).toBe(63);
  });

  it("runs an older page at the next page boundary instead of starving it behind a long catch-up", async () => {
    vi.useFakeTimers();
    const items = Array.from({ length: 1200 }, (_, i) => entry(i + 1));
    const all = [...items, ...Array.from({ length: 1300 }, (_, i) => entry(i + 1201))];
    const chat = await mount(items);
    expect(chat.state().entries[0]!.seqStart).toBe(981);
    chat.seed(all);
    const release = chat.pauseAfter();
    await chat.append();
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    await act(async () => { chat.state().loadOlder(); });
    expect(chat.state().loadingOlder).toBe(true);
    await release();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    const calls = chat.requests.mock.calls.map(([request]) => request);
    const firstAfter = calls.findIndex((request) => request.direction === "after");
    const older = calls.findIndex((request) => request.direction === "before" && request.limit === 20 && request.cursor?.seq === 981);
    expect(firstAfter).toBeGreaterThanOrEqual(0);
    expect(older).toBe(firstAfter + 1);
    await act(async () => { await vi.runAllTimersAsync(); });
    expect(chat.state().entries.at(-1)!.seqStart).toBe(2500);
    expect(chat.state().entries[0]!.seqStart).toBe(961);
    expect(chat.state().loadingOlder).toBe(false);
    expect(chat.state().error).toBeNull();
  });

  it("stops continuing newer pages when the chat unmounts mid-catch-up", async () => {
    vi.useFakeTimers();
    const all = Array.from({ length: 1140 }, (_, i) => entry(i + 1));
    const chat = await mount([entry(1), entry(2), entry(3)]);
    chat.seed(all);
    await chat.append();
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    expect(chat.state().entries.length).toBeLessThan(1140);
    await act(async () => { root!.unmount(); });
    root = undefined;
    const requests = chat.requests.mock.calls.length;
    await act(async () => { await vi.runAllTimersAsync(); });
    expect(chat.requests.mock.calls.length).toBe(requests);
  });

  it("stops in-flight newer and queued older reads after unmount", async () => {
    vi.useFakeTimers();
    const items = Array.from({ length: 1000 }, (_, i) => entry(i + 1));
    const chat = await mount(items);
    const release = chat.pauseAfter();
    chat.seed([...items, ...Array.from({ length: 20 }, (_, i) => entry(i + 1001))]);
    await chat.append();
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    await act(async () => { chat.state().loadOlder(); });
    expect(chat.state().loadingOlder).toBe(true);
    const before = chat.requests.mock.calls.length;
    await act(async () => { root!.unmount(); });
    root = undefined;
    await release();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); await vi.runAllTimersAsync(); });
    expect(chat.requests.mock.calls.length).toBe(before);
  });

  it("lets a replacement refresh the tail mid-catch-up without dropping loaded rows", async () => {
    vi.useFakeTimers();
    const all = Array.from({ length: 1200 }, (_, i) => entry(i + 1));
    const chat = await mount([entry(1), entry(2), entry(3)]);
    chat.seed(all);
    chat.onAfter(400, () => {
      chat.emitReplace([...all, entry(1201, "assistant_message", "latest replacement")]);
    });
    await chat.append();
    await act(async () => { await vi.advanceTimersByTimeAsync(80); await vi.runAllTimersAsync(); });
    expect(chat.requests.mock.calls.filter(([request]) => request.direction === "tail").length).toBeGreaterThanOrEqual(2);
    expect(chat.state().entries.length).toBe(1201);
    expect(chat.state().entries[0]!.seqStart).toBe(1);
    expect(chat.state().entries.at(-1)!.item).toMatchObject({ text: "latest replacement" });
    expect(chat.state().error).toBeNull();
  });

  it("retries after a newer-page fetch fails mid-catch-up and recovers the newest tail", async () => {
    vi.useFakeTimers();
    const all = Array.from({ length: 120 }, (_, i) => entry(i + 1));
    const chat = await mount([entry(1), entry(2), entry(3)]);
    chat.seed(all);
    chat.failAfter(43);
    await chat.append();
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    expect(chat.state().error).toContain("timeline temporarily unavailable");
    expect(chat.state().retrying).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(chat.state().retrying).toBe(false);
    expect(chat.state().error).toBeNull();
    expect(chat.state().entries.at(-1)!.seqStart).toBe(120);
  });

  it("queues an older-page request made while a newer-page sync is busy", async () => {
    vi.useFakeTimers();
    const items = Array.from({ length: 1000 }, (_, i) => entry(i + 1));
    const chat = await mount(items);
    expect(chat.state().entries[0]!.seqStart).toBe(781);
    chat.seed([...items, ...Array.from({ length: 20 }, (_, i) => entry(i + 1001))]);
    const release = chat.pauseAfter();
    await chat.append();
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    await act(async () => { chat.state().loadOlder(); });
    expect(chat.state().loadingOlder).toBe(true);
    expect(chat.requests.mock.calls.filter(([request]) => request.direction === "before" && request.limit === 20)).toHaveLength(0);
    await release();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(chat.requests.mock.calls.filter(([request]) => request.direction === "before" && request.limit === 20)).toHaveLength(1);
    expect(chat.state().entries.at(-1)!.seqStart).toBe(1020);
    expect(chat.state().entries[0]!.seqStart).toBe(761);
    expect(chat.state().loadingOlder).toBe(false);
  });

  it("deduplicates concurrent older reads and recovers after an older-page error", async () => {
    const items = Array.from({ length: 1000 }, (_, i) => entry(i + 1));
    const chat = await mount(items);
    expect(chat.state().entries[0]!.seqStart).toBe(781);
    const olderReads = () => chat.requests.mock.calls.filter(([request]) => request.direction === "before" && request.limit === 20);
    const release = chat.pauseOlder();
    await chat.older();
    await chat.older();
    expect(olderReads()).toHaveLength(1);
    await release();
    expect(chat.state().entries[0]!.seqStart).toBe(761);
    chat.setFailBefore(true);
    await chat.older();
    expect(chat.state().error).toContain("history temporarily unavailable");
    expect(chat.state().loadingOlder).toBe(false);
    chat.setFailBefore(false);
    await chat.older();
    expect(chat.state().error).toBeNull();
    expect(chat.state().entries[0]!.seqStart).toBe(741);
  });

  it("keeps an after failure and its retry alive when an older page succeeds first", async () => {
    vi.useFakeTimers();
    const items = Array.from({ length: 1000 }, (_, i) => entry(i + 1));
    const chat = await mount(items);
    chat.seed([...items, ...Array.from({ length: 10 }, (_, i) => entry(i + 1001))]);
    chat.failAfter(1000);
    await chat.append();
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    expect(chat.state().error).toContain("timeline temporarily unavailable");
    expect(chat.state().retrying).toBe(true);
    expect(chat.state().entries.at(-1)!.seqStart).toBe(1000);
    // A successful older page arrives while the after retry is still pending.
    await chat.older();
    expect(chat.state().loadingOlder).toBe(false);
    expect(chat.state().entries[0]!.seqStart).toBe(761);
    expect(chat.state().error).toContain("timeline temporarily unavailable");
    expect(chat.state().retrying).toBe(true);
    // No new live event: the scheduled retry still catches up the newest tail.
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(chat.state().retrying).toBe(false);
    expect(chat.state().error).toBeNull();
    expect(chat.state().entries.at(-1)!.seqStart).toBe(1010);
  });

  it("coalesces live events arriving during a catch-up without losing newer entries", async () => {
    vi.useFakeTimers();
    const items = Array.from({ length: 1000 }, (_, i) => entry(i + 1));
    const chat = await mount(items);
    const first = [...items, ...Array.from({ length: 50 }, (_, i) => entry(i + 1001))];
    chat.seed(first);
    const release = chat.pauseAfter();
    await chat.append();
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    chat.seed([...first, ...Array.from({ length: 30 }, (_, i) => entry(i + 1051))]);
    await chat.append();
    await chat.append();
    await release();
    await act(async () => { await vi.advanceTimersByTimeAsync(200); await vi.runAllTimersAsync(); });
    expect(chat.state().entries.at(-1)!.seqStart).toBe(1080);
    expect(new Set(chat.state().entries.map((item) => item.seqStart)).size).toBe(chat.state().entries.length);
    expect(chat.state().error).toBeNull();
    expect(chat.state().retrying).toBe(false);
  });

  it("does not mark an older load as pending when there is no older history", async () => {
    const chat = await mount([entry(1), entry(2)]);
    expect(chat.state().hasOlder).toBe(false);
    const before = chat.requests.mock.calls.length;
    await chat.older();
    expect(chat.state().loadingOlder).toBe(false);
    expect(chat.requests.mock.calls.length).toBe(before);
  });
});
