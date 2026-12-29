import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatStream, type ChatStreamProps } from "../client/chat/Stream";
import { createRecommendationSlotStore } from "../client/chat/recommendations";
import type { ChatState } from "../client/useChat";
import { FakeWebScroller, STREAM_ROW_PREFIX } from "./fake-web-scroller";

const mocked = vi.hoisted(() => ({
  list: { scrollToOffset: vi.fn(), scrollToIndex: vi.fn(), scrollToEnd: vi.fn() },
  scroller: null as unknown as FakeWebScroller,
}));
const recommendationsWatch = vi.hoisted(() => ({ callback: null as ((event: unknown) => void) | null }));
vi.mock("@getpaseo/plugin/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@getpaseo/plugin/client")>();
  return {
    ...actual,
    useSubscription: (contract: { name?: string }, _input: unknown, onEvent: (event: unknown) => void) => {
      if (contract?.name === "bots.recommendations.watch") recommendationsWatch.callback = onEvent;
      return { status: "live" };
    },
  };
});
const resizeObserver = vi.hoisted(() => {
  const state = { callbacks: [] as Array<() => void>, disconnects: 0 };
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
    constructor(callback: () => void) { state.callbacks.push(callback); }
    observe() {}
    disconnect() { state.disconnects += 1; }
  };
  return state;
});

function collectRowKeys(children: unknown): string[] {
  const keys: string[] = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (!node || typeof node !== "object") return;
    const props = (node as { props?: Record<string, unknown> }).props;
    if (!props) return;
    const testID = props.testID;
    if (typeof testID === "string" && testID.startsWith(STREAM_ROW_PREFIX)) {
      keys.push(testID.slice(STREAM_ROW_PREFIX.length));
      return;
    }
    if (props.children !== undefined) walk(props.children);
  };
  walk(children);
  return keys;
}

vi.mock("react-native", () => ({
  Platform: { OS: "web" }, View: "View", Text: "Text", Pressable: "Pressable", ActivityIndicator: "ActivityIndicator",
  Animated: { Value: class { setValue() {} }, View: "AnimatedView", timing: () => ({ start: (done: (state: { finished: boolean }) => void) => done({ finished: true }), stop: () => {} }) },
}));
vi.mock("@getpaseo/plugin/client/ui", async () => {
  const React = await import("react");
  return {
    FlatList: React.forwardRef((props: object, ref) => { React.useImperativeHandle(ref, () => mocked.list); return React.createElement("FlatList", props); }),
    ScrollView: React.forwardRef((props: { children?: unknown }, ref) => {
      React.useImperativeHandle(ref, () => mocked.scroller.ref());
      mocked.scroller.setRows(collectRowKeys(props.children));
      return React.createElement("ScrollView", props, props.children as never);
    }),
    Icon: "Icon", useToast: () => ({ error: vi.fn() }),
  };
});
vi.mock("../client/chat/Permission", () => ({ PermissionCard: "PermissionCard" }));
vi.mock("../client/chat/FindBar", () => ({ FindBar: "FindBar" }));
vi.mock("../client/chat/stream/rows", () => ({ CompletedTurnFooter: "CompletedTurnFooter", RowContent: "RowContent", RowFrame: "RowFrame", WorkingIndicator: "WorkingIndicator" }));
vi.mock("../client/chat/stream/ui", async () => {
  const React = await import("react");
  return {
    SecondaryButton: "SecondaryButton",
    ScrollToBottomButton: ({ visible, onPress }: { visible: boolean; onPress(): void }) => visible ? React.createElement("ScrollToBottomButton", { accessibilityLabel: "Scroll to bottom", onPress }) : null,
  };
});
vi.mock("../client/native", () => ({ CONTENT_MAX_WIDTH: 800, nativeTokens: () => ({ dark: true }) }));
vi.mock("../client/typography", () => ({ ui: (size: number) => size }));
vi.mock("../client/speech", () => ({ canSpeak: false, speak: vi.fn(), stopSpeaking: vi.fn() }));
vi.mock("../client/sent-attachments", () => ({ sentAttachments: () => [] }));
vi.mock("../client/ui/Tooltip", () => ({ tooltip: () => ({}) }));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReactTestRenderer | undefined;
beforeEach(() => {
  vi.clearAllMocks();
  mocked.scroller = new FakeWebScroller();
  resizeObserver.callbacks.length = 0;
  resizeObserver.disconnects = 0;
});
afterEach(async () => { if (root) await act(async () => root!.unmount()); root = undefined; });

function entry(seq: number, type?: "user_message" | "assistant_message") {
  const user = type ? type === "user_message" : seq % 2 === 1;
  return {
    provider: "claude",
    seqStart: seq,
    seqEnd: seq,
    timestamp: new Date(seq * 1000).toISOString(),
    item: { type: user ? "user_message" : "assistant_message", text: `ROW-${seq}` },
  };
}
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => entry(from + i));
const entries = range(361, 400) as ChatState["entries"];

async function mount(overrides: Partial<ChatStreamProps> = {}) {
  const scroller = new FakeWebScroller();
  mocked.scroller = scroller;
  const chat: ChatState = {
    entries, agent: null, loading: false, error: null, hasOlder: true, loadingOlder: false, retrying: false,
    loadOlder: vi.fn(), retry: vi.fn(), ...(overrides.chat ?? {}),
  };
  const props: ChatStreamProps = { colors: {} as ChatStreamProps["colors"], chat, api: null, agentId: "chat", compact: false, platform: "web", typeVersion: 0, ...overrides };
  props.chat = chat;
  await act(async () => { root = create(<ChatStream {...props} />); });
  const scroll = () => root!.root.findByType("ScrollView" as never).props;
  const flat = () => root!.root.findByType("FlatList" as never).props;
  const surface = () => root!.root.findAllByType("View" as never)[0]!.props;
  const view = {
    props,
    scroller,
    scroll,
    flat,
    surface,
    chat: () => props.chat,
    setChat: async (patch: Partial<ChatState>) => {
      props.chat = { ...props.chat, ...patch } as ChatState;
      await act(async () => { root!.update(<ChatStream {...props} />); });
    },
    update: async (patch: Partial<ChatStreamProps>) => {
      Object.assign(props, patch);
      await act(async () => { root!.update(<ChatStream {...props} />); });
    },
    settleLayout: async () => {
      await act(async () => {
        scroll().onContentSizeChange?.(800, scroller.contentHeight);
        for (const callback of [...resizeObserver.callbacks]) callback();
      });
    },
    wheel: async (deltaY: number, nextTop: number) => {
      await act(async () => {
        surface().onWheel?.({ deltaY });
        scroller.scrollTop = Math.max(0, Math.min(nextTop, scroller.maxScroll));
        scroll().onScroll(scroller.scrollEvent());
      });
    },
    settle: async () => {
      await act(async () => { await Promise.resolve(); });
    },
  };
  return view;
}

const scrolled = (offset = 0, height = 2000, viewport = 500) => ({ nativeEvent: { contentOffset: { y: offset }, contentSize: { height }, layoutMeasurement: { height: viewport } } });
const firstVisibleSeq = (scroller: FakeWebScroller) => Number((scroller.firstVisibleKey() ?? "e0").slice(1));
const bottomButton = () => root!.root.findAllByProps({ accessibilityLabel: "Scroll to bottom" });

describe("web private chat measured scrolling", () => {
  it("opens at the measured newest row and keeps following late layout", async () => {
    const view = await mount();
    expect(view.scroller.scrollTop).toBe(view.scroller.maxScroll);
    expect(view.scroller.visibleKeys()).toContain("e400");
    await view.setChat({ entries: [...range(361, 400), entry(401), entry(402)] as ChatState["entries"] });
    await view.settleLayout();
    expect(view.scroller.visibleKeys()).toContain("e402");
    expect(view.chat().loadOlder).not.toHaveBeenCalled();
  });

  it("ignores non-user scroll events while the chat is still opening", async () => {
    const view = await mount();
    expect(view.scroller.scrollTop).toBe(view.scroller.maxScroll);
    await act(async () => {
      view.scroller.scrollTop = 100;
      view.scroll().onScroll(view.scroller.scrollEvent());
      view.scroller.scrollTop = view.scroller.maxScroll;
      view.settleLayout();
    });
    expect(bottomButton()).toHaveLength(0);
    expect(view.chat().loadOlder).not.toHaveBeenCalled();
  });

  it("pages once when wheeling up to the history start and restores the reading row after the prepend", async () => {
    const view = await mount();
    await view.wheel(-1200, 0);
    expect(view.chat().loadOlder).toHaveBeenCalledOnce();
    expect(view.scroller.firstVisibleKey()).toBe("e361");
    await view.setChat({ loadingOlder: true });
    await view.setChat({ loadingOlder: false, entries: range(321, 400) as ChatState["entries"] });
    await view.settleLayout();
    expect(view.scroller.rowOffsetInViewport("e361")).toBeCloseTo(16, 1);
    expect(view.scroller.scrollTop).toBeGreaterThan(1500);
    for (let step = 0; step < 5; step++) await view.wheel(40, view.scroller.scrollTop + 40);
    expect(view.chat().loadOlder).toHaveBeenCalledOnce();
    expect(view.scroller.rowOffsetInViewport("e361")).toBeCloseTo(16 - 200, 0);
    expect(firstVisibleSeq(view.scroller)).toBeGreaterThanOrEqual(361);
    expect(firstVisibleSeq(view.scroller)).toBeLessThanOrEqual(368);
  });

  it("does not treat a downward scroll near the top as a request for older history", async () => {
    const view = await mount();
    await view.wheel(-1200, 0);
    expect(view.chat().loadOlder).toHaveBeenCalledOnce();
    await view.setChat({ loadingOlder: true });
    await view.setChat({ loadingOlder: false, error: "history temporarily unavailable" });
    await view.wheel(40, 40);
    expect(view.chat().loadOlder).toHaveBeenCalledOnce();
    await view.wheel(-40, 0);
    expect(view.chat().loadOlder).toHaveBeenCalledTimes(2);
  });

  it.each(["wheel", "touch", "pointer", "key"] as const)("still loads older history for a deliberate %s scroll", async (kind) => {
    const view = await mount();
    await act(async () => {
      if (kind === "wheel") view.surface().onWheel({ deltaY: -120 });
      if (kind === "touch") view.surface().onTouchStart();
      if (kind === "pointer") view.surface().onPointerDown();
      if (kind === "key") view.surface().onKeyDown({ key: "PageUp" });
      view.scroller.scrollTop = 0;
      view.scroll().onScroll(view.scroller.scrollEvent());
    });
    expect(view.chat().loadOlder).toHaveBeenCalledOnce();
  });

  it("stops initial following for a scrolling key, including React Native event shape", async () => {
    const view = await mount();
    await act(async () => {
      view.surface().onKeyDown({ nativeEvent: { key: "PageUp" } });
      view.scroller.scrollTop = 0;
      view.scroll().onScroll(view.scroller.scrollEvent());
    });
    expect(view.chat().loadOlder).toHaveBeenCalledOnce();
  });

  it("keeps following when pointer-up momentum carries the reader to the bottom", async () => {
    const view = await mount();
    await view.wheel(-1200, 0);
    expect(bottomButton()).toHaveLength(1);
    await act(async () => {
      view.surface().onPointerDown?.();
      view.surface().onPointerUp?.();
      view.scroller.scrollTop = view.scroller.maxScroll;
      view.scroll().onScroll(view.scroller.scrollEvent());
    });
    expect(bottomButton()).toHaveLength(0);
    expect(view.scroller.visibleKeys()).toContain("e400");
    await view.setChat({ entries: [...entries, entry(401)] as ChatState["entries"] });
    await view.settleLayout();
    expect(view.scroller.visibleKeys()).toContain("e401");
    expect(view.scroller.scrollTop).toBe(view.scroller.maxScroll);
  });

  it("counts the real footer height before treating the reader as at the bottom", async () => {
    const view = await mount();
    view.scroller.extraBottom = 98;
    await view.settleLayout();
    expect(view.scroller.scrollTop).toBe(view.scroller.maxScroll);
    await view.wheel(-138, view.scroller.maxScroll - 138);
    expect(bottomButton()).toHaveLength(1);
    const offset = view.scroller.scrollTop;
    await view.setChat({ entries: [...entries, entry(401)] as ChatState["entries"] });
    await view.settleLayout();
    expect(view.scroller.visibleKeys()).not.toContain("e401");
    expect(view.scroller.scrollTop).toBe(offset);
  });

  it("keeps loading older history when a short list cannot fill the viewport", async () => {
    const view = await mount({
      chat: { entries: range(1, 2) as ChatState["entries"], agent: null, loading: false, error: null, hasOlder: true, loadingOlder: false, retrying: false, loadOlder: vi.fn(), retry: vi.fn() },
    });
    await act(async () => {
      view.scroll().onLayout({ nativeEvent: { layout: { height: 500 } } });
      view.scroll().onContentSizeChange(800, view.scroller.contentHeight);
    });
    expect(view.chat().loadOlder).toHaveBeenCalledOnce();
    expect(view.scroller.visibleKeys()).toContain("e2");
  });

  it("keeps the reading row while async messages arrive at the bottom", async () => {
    const view = await mount();
    await view.wheel(-1200, 1000);
    const anchor = view.scroller.firstVisibleKey()!;
    const offset = view.scroller.rowOffsetInViewport(anchor);
    expect(view.chat().loadOlder).not.toHaveBeenCalled();
    await view.setChat({ entries: [...range(361, 400), entry(401), entry(402)] as ChatState["entries"] });
    await view.settleLayout();
    expect(view.scroller.firstVisibleKey()).toBe(anchor);
    expect(view.scroller.rowOffsetInViewport(anchor)).toBeCloseTo(offset, 1);
    expect(view.chat().loadOlder).not.toHaveBeenCalled();
  });

  it("keeps the reading row when rows above grow, shrink or a history spinner appears", async () => {
    const view = await mount();
    await view.wheel(-1200, 1000);
    const anchor = view.scroller.firstVisibleKey()!;
    const anchorOffset = view.scroller.rowOffsetInViewport(anchor);
    const top = view.scroller.scrollTop;
    view.scroller.setHeight("e370", 160);
    await view.settleLayout();
    expect(view.scroller.scrollTop).toBe(top + 120);
    expect(view.scroller.rowOffsetInViewport(anchor)).toBeCloseTo(anchorOffset, 1);
    view.scroller.extraTop = 36;
    await view.settleLayout();
    expect(view.scroller.scrollTop).toBe(top + 156);
    expect(view.scroller.rowOffsetInViewport(anchor)).toBeCloseTo(anchorOffset, 1);
    view.scroller.setHeight("e370", 40);
    await view.settleLayout();
    expect(view.scroller.scrollTop).toBe(top + 36);
    expect(view.scroller.rowOffsetInViewport(anchor)).toBeCloseTo(anchorOffset, 1);
  });

  it("keeps the reading row when a folded step above it expands", async () => {
    const view = await mount();
    await view.wheel(-1200, 1200);
    const anchor = view.scroller.firstVisibleKey()!;
    const anchorOffset = view.scroller.rowOffsetInViewport(anchor);
    const anchorIndex = view.scroller.rowOrder.indexOf(anchor);
    view.scroller.setHeight(view.scroller.rowOrder[anchorIndex - 2]!, 320);
    await view.settleLayout();
    expect(view.scroller.firstVisibleKey()).toBe(anchor);
    expect(view.scroller.rowOffsetInViewport(anchor)).toBeCloseTo(anchorOffset, 1);
  });

  it("prioritizes Scroll to bottom over an in-flight older page and resumes following", async () => {
    const view = await mount();
    await view.wheel(-1200, 0);
    expect(view.chat().loadOlder).toHaveBeenCalledOnce();
    await view.setChat({ loadingOlder: true });
    expect(bottomButton()).toHaveLength(1);
    await act(async () => { bottomButton()[0]!.props.onPress(); });
    expect(view.scroller.scrollTop).toBe(view.scroller.maxScroll);
    await view.setChat({ loadingOlder: false, entries: range(321, 400) as ChatState["entries"] });
    await view.settleLayout();
    expect(view.scroller.scrollTop).toBe(view.scroller.maxScroll);
    expect(view.scroller.visibleKeys()).toContain("e400");
    await view.setChat({ entries: range(321, 404) as ChatState["entries"] });
    await view.settleLayout();
    expect(view.scroller.visibleKeys()).toContain("e404");
    expect(view.scroller.scrollTop).toBe(view.scroller.maxScroll);
  });

  it("jumps to the bottom and cancels the reading anchor when the user sends a message", async () => {
    const view = await mount();
    await view.wheel(-1200, 500);
    expect(firstVisibleSeq(view.scroller)).toBeLessThan(400);
    await view.update({ pending: [{ messageId: "m-1", text: "sent here", timestamp: 999_999 }] });
    await view.settle();
    expect(view.scroller.visibleKeys()).toContain("pending:m-1");
    expect(view.scroller.scrollTop).toBe(view.scroller.maxScroll);
    await view.settleLayout();
    expect(view.scroller.visibleKeys()).toContain("pending:m-1");
  });

  it("keeps the reading position when a user message arrives from elsewhere", async () => {
    const view = await mount();
    await view.wheel(-1200, 1000);
    const anchor = view.scroller.firstVisibleKey()!;
    const top = view.scroller.scrollTop;
    await view.setChat({ entries: [...range(361, 400), entry(401, "user_message")] as ChatState["entries"] });
    await view.settleLayout();
    expect(view.scroller.firstVisibleKey()).toBe(anchor);
    expect(view.scroller.scrollTop).toBe(top);
  });

  it("does not page or jump when loadOlder is declined while an anchor is being read", async () => {
    const view = await mount();
    await view.wheel(-1200, 0);
    expect(view.chat().loadOlder).toHaveBeenCalledOnce();
    await view.setChat({ entries: [...range(361, 400), entry(401, "assistant_message")] as ChatState["entries"] });
    await view.settleLayout();
    expect(view.scroller.scrollTop).toBeLessThan(16);
    expect(view.scroller.firstVisibleKey()).toBe("e361");
  });

  it("reveals a find match by row key and keeps it visible through late layout", async () => {
    const view = await mount({ findOpen: true });
    await act(async () => { root!.root.findByType("FindBar" as never).props.onQuery("ROW-365"); });
    expect(view.scroller.visibleKeys()).toContain("e365");
    const offset = view.scroller.rowOffsetInViewport("e365");
    expect(offset).toBeGreaterThan(50);
    await view.settleLayout();
    expect(view.scroller.visibleKeys()).toContain("e365");
    expect(view.scroller.rowOffsetInViewport("e365")).toBeCloseTo(offset, 0);
    expect(view.scroller.scrollTop).toBeLessThan(view.scroller.maxScroll);
  });

  it("loads an older page when find looks further back, then reveals the match", async () => {
    const view = await mount({ findOpen: true });
    await act(async () => {
      const findBar = root!.root.findByType("FindBar" as never).props;
      findBar.onQuery("ROW-330");
    });
    await view.setChat({ loadingOlder: true });
    await act(async () => { root!.root.findByType("FindBar" as never).props.onOlder(); });
    expect(view.chat().loadOlder).toHaveBeenCalledOnce();
    await view.setChat({ loadingOlder: false, entries: range(321, 400) as ChatState["entries"] });
    await view.settle();
    expect(view.scroller.visibleKeys()).toContain("e330");
    expect(view.chat().loadOlder).toHaveBeenCalledOnce();
  });

  it("reveals a saved-message bookmark by row key and completes the reveal", async () => {
    const complete = vi.fn();
    const bookmark = { botId: "bot", hostId: "host", chatId: "chat", rowKey: "e372", role: "assistant" as const, messageAt: 372_000, chatTitle: "chat", createdAt: new Date(0).toISOString() };
    const view = await mount({
      revealBookmark: bookmark,
      onRevealComplete: complete,
      chat: {
        entries, agent: { status: "idle", pendingPermissions: [] } as unknown as NonNullable<ChatState["agent"]>,
        loading: false, error: null, hasOlder: true, loadingOlder: false, retrying: false, loadOlder: vi.fn(), retry: vi.fn(),
      },
    });
    expect(complete).toHaveBeenCalled();
    expect(view.scroller.visibleKeys()).toContain("e372");
    const offset = view.scroller.rowOffsetInViewport("e372");
    await view.settleLayout();
    expect(view.scroller.visibleKeys()).toContain("e372");
    expect(view.scroller.rowOffsetInViewport("e372")).toBeCloseTo(offset, 0);
  });

  it("handles 1200 loaded rows with a stable anchor and does not call an unmounted newest row the end", async () => {
    const view = await mount({
      chat: { entries: range(1, 1200) as ChatState["entries"], agent: null, loading: false, error: null, hasOlder: true, loadingOlder: false, retrying: false, loadOlder: vi.fn(), retry: vi.fn() },
    });
    expect(view.scroller.scrollTop).toBe(view.scroller.maxScroll);
    expect(view.scroller.visibleKeys()).toContain("e1200");
    await view.wheel(-5000, 20_000);
    const anchor = view.scroller.firstVisibleKey()!;
    const anchorOffset = view.scroller.rowOffsetInViewport(anchor);
    expect(anchor).not.toBe("e1");
    await view.setChat({ entries: range(1, 1240) as ChatState["entries"] });
    await view.settleLayout();
    expect(view.scroller.firstVisibleKey()).toBe(anchor);
    expect(view.scroller.rowOffsetInViewport(anchor)).toBeCloseTo(anchorOffset, 1);
    expect(view.chat().loadOlder).not.toHaveBeenCalled();
    view.scroller.setRows(view.scroller.rowOrder.filter((key) => key !== "e1240"));
    await view.wheel(40, view.scroller.maxScroll);
    expect(bottomButton()).toHaveLength(1);
  });

  it("re-enables bottom following when the reader presses Scroll to bottom", async () => {
    const view = await mount();
    await view.wheel(-1200, 0);
    expect(bottomButton()).toHaveLength(1);
    await act(async () => { bottomButton()[0]!.props.onPress(); });
    expect(view.scroller.scrollTop).toBe(view.scroller.maxScroll);
    await view.setChat({ entries: [...range(361, 400), entry(401)] as ChatState["entries"] });
    await view.settleLayout();
    expect(view.scroller.visibleKeys()).toContain("e401");
  });
});

describe("native inverted list", () => {
  it("leaves inverted native scrolling unchanged and releases the web observer on unmount", async () => {
    const webView = await mount();
    expect(webView.flat).toThrow();
    await act(async () => { root!.unmount(); });
    root = undefined;
    expect(resizeObserver.disconnects).toBeGreaterThan(0);
    const nativeView = await mount({ platform: "ios" });
    expect(nativeView.flat().inverted).toBe(true);
    await act(async () => { nativeView.flat().onScroll(scrolled(100)); });
    expect(mocked.list.scrollToOffset).not.toHaveBeenCalled();
  });
});

describe("timeline suggested replies", () => {
  const turnEntry = (seq: number, type: "user_message" | "assistant_message" | "notification", turnId: string, text: string) => ({
    provider: "claude",
    seqStart: seq,
    seqEnd: seq,
    timestamp: new Date(seq * 1000).toISOString(),
    turnId,
    item: type === "notification" ? { type, level: "info", message: text } : { type, text },
  });

  it("renders only under the last assistant segment, before later rows, and leaves the reader's position alone while reading history", async () => {
    const store = createRecommendationSlotStore();
    store.setVisible(true);
    const suggestionEntries = [
      turnEntry(1, "user_message", "turn-1", "first question"),
      turnEntry(2, "assistant_message", "turn-1", "old reply"),
      turnEntry(3, "user_message", "turn-2", "second question"),
      turnEntry(4, "assistant_message", "turn-2", "FINAL-1"),
      turnEntry(5, "assistant_message", "turn-2", "FINAL-2"),
      turnEntry(6, "notification", "turn-2", "later notice"),
    ] as unknown as ChatState["entries"];
    recommendationsWatch.callback = null;
    const view = await mount({
      chat: { entries: suggestionEntries, agent: null, loading: false, error: null, hasOlder: false, loadingOlder: false, retrying: false, loadOlder: vi.fn(), retry: vi.fn() },
      recommendationScope: { kind: "private", agentId: "chat" },
      recommendationTurn: { agentId: "chat", turnId: "turn-2" },
      recommendationHostKey: "local",
      recommendationSlotStore: store,
    });
    expect(recommendationsWatch.callback).toBeTruthy();
    view.scroller.viewport = 160;
    await view.settleLayout();
    await view.wheel(-80, 20);
    expect(view.scroller.scrollTop).toBe(20);

    await act(async () => {
      recommendationsWatch.callback!({
        enabled: true,
        suggestion: {
          id: "suggestion-scroll-1",
          agentId: "chat",
          turnId: "turn-2",
          replies: ["Sounds good", "Please continue", "Show details"],
          expiresAt: Date.now() + 60_000,
        },
      });
    });
    view.scroller.setHeight("e5", 100);
    await view.settleLayout();
    expect(view.scroller.scrollTop).toBe(20);
    const order = root!.root.findAll((node) => (
      ((node.type as unknown) === "RowFrame" && typeof node.props?.testID === "string" && node.props.testID.startsWith(STREAM_ROW_PREFIX))
      || ((node.type as unknown) === "View" && node.props?.testID === "recommended-replies")
    )).map((node) => typeof node.props.testID === "string" && node.props.testID.startsWith(STREAM_ROW_PREFIX)
      ? node.props.testID.slice(STREAM_ROW_PREFIX.length)
      : node.props.testID as string);
    expect(order).toEqual(["e1", "e2", "e3", "e4", "e5", "recommended-replies", "e6"]);
    expect(root!.root.findAll((node) => (node.type as unknown) === "View" && node.props?.testID === "recommended-replies")).toHaveLength(1);

    const bottomButton = root!.root.findAllByType("ScrollToBottomButton" as never)[0]!;
    await act(async () => { bottomButton.props.onPress(); });
    expect(view.scroller.scrollTop).toBe(view.scroller.maxScroll);
    await act(async () => { recommendationsWatch.callback!({ enabled: false, suggestion: null }); });
    view.scroller.setHeight("e5", 40);
    await view.settleLayout();
    expect(view.scroller.scrollTop).toBe(view.scroller.maxScroll);
  });
});
