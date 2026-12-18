import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeWebScroller, STREAM_ROW_PREFIX } from "./fake-web-scroller";

const platform = vi.hoisted(() => ({ OS: "web" }));
vi.mock("react-native", () => ({ Platform: platform }));
afterEach(() => { platform.OS = "web"; vi.unstubAllGlobals(); vi.resetModules(); });

describe("web chat list measurements", () => {
  it("uses the browser's measured end instead of React Native Web's scrollTo replacement", async () => {
    const { scrollWebListToEnd } = await import("../client/web");
    const node = { scrollHeight: 950, firstElementChild: {}, scroll: vi.fn(), scrollTo: vi.fn() };
    const list = { getScrollableNode: () => node };
    scrollWebListToEnd(list);
    node.scrollHeight = 1800;
    scrollWebListToEnd(list, true);
    expect(node.scroll.mock.calls).toEqual([[{ top: 950, behavior: "instant" }], [{ top: 1800, behavior: "smooth" }]]);
    expect(node.scrollTo).not.toHaveBeenCalled();
    expect(() => scrollWebListToEnd(null)).not.toThrow();
    expect(() => scrollWebListToEnd({ getScrollableNode: () => null })).not.toThrow();
  });

  it("observes both the viewport and content so late footer layout can reach the bottom", async () => {
    const observed: unknown[] = [];
    const disconnect = vi.fn();
    let resize!: () => void;
    vi.stubGlobal("ResizeObserver", class { constructor(callback: () => void) { resize = callback; } observe(node: unknown) { observed.push(node); } disconnect = disconnect; });
    const { watchWebListSize } = await import("../client/web");
    const content = {}, node = { firstElementChild: content };
    const changed = vi.fn();
    const stop = watchWebListSize({ getScrollableNode: () => node }, changed);
    expect(observed).toEqual([node, content]);
    expect(changed).toHaveBeenCalledOnce();
    resize();
    expect(changed).toHaveBeenCalledTimes(2);
    stop();
    resize();
    expect(changed).toHaveBeenCalledTimes(2);
    expect(disconnect).toHaveBeenCalledOnce();
  });

  it("still aligns once when ResizeObserver is unavailable", async () => {
    vi.stubGlobal("ResizeObserver", undefined);
    const { watchWebListSize } = await import("../client/web");
    const changed = vi.fn();
    const stop = watchWebListSize({ getScrollableNode: () => ({}) }, changed);
    expect(changed).toHaveBeenCalledOnce();
    expect(stop).not.toThrow();
  });

  it("does not inspect a list or install observers on native platforms", async () => {
    platform.OS = "ios";
    const observer = vi.fn();
    vi.stubGlobal("ResizeObserver", observer);
    const { anchorWebList, measureWebList, scrollWebListBy, scrollWebListToEnd, scrollWebListToRow, watchWebListSize, webListEndDistance, webListRowOffset } = await import("../client/web");
    const list = { getScrollableNode: vi.fn(() => { throw new Error("native ref has no DOM node"); }) };
    const changed = vi.fn();
    scrollWebListToEnd(list);
    expect(measureWebList(list)).toBeNull();
    expect(anchorWebList(list, STREAM_ROW_PREFIX)).toBeNull();
    expect(webListRowOffset(list, STREAM_ROW_PREFIX, "e1")).toBeNull();
    expect(webListEndDistance(list, STREAM_ROW_PREFIX, "e1")).toBeNull();
    expect(scrollWebListBy(list, 20)).toBe(false);
    expect(scrollWebListToRow(list, STREAM_ROW_PREFIX, "e1")).toBe(false);
    watchWebListSize(list, changed)();
    expect(list.getScrollableNode).not.toHaveBeenCalled();
    expect(observer).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
  });

  it("anchors the first visible measured row and measures the newest row instead of trusting scrollHeight", async () => {
    const { anchorWebList, measureWebList, scrollWebListBy, scrollWebListToRow, webListEndDistance, webListRowOffset } = await import("../client/web");
    const scroller = new FakeWebScroller();
    scroller.setRows(Array.from({ length: 40 }, (_, i) => `e${i + 1}`));
    expect(measureWebList(scroller.ref())).toEqual({ offset: 0, content: scroller.contentHeight, viewport: 500 });
    // e2 starts at 56 and is partly above the viewport top when scrolled to 70.
    scroller.scrollTop = 70;
    expect(anchorWebList(scroller.ref(), STREAM_ROW_PREFIX)).toEqual({ key: "e2", offset: -14 });
    expect(webListRowOffset(scroller.ref(), STREAM_ROW_PREFIX, "e3")).toBe(26);
    expect(webListRowOffset(scroller.ref(), STREAM_ROW_PREFIX, "missing")).toBeNull();
    // At max scroll the newest row's bottom sits above the viewport bottom by the content padding.
    scroller.scrollTop = scroller.maxScroll;
    expect(webListEndDistance(scroller.ref(), STREAM_ROW_PREFIX, "e40")).toBe(-16);
    // A missing newest row is never reported as the end, whatever scrollHeight says.
    scroller.setRows(Array.from({ length: 39 }, (_, i) => `e${i + 1}`));
    expect(webListEndDistance(scroller.ref(), STREAM_ROW_PREFIX, "e40")).toBeNull();
    scroller.setRows(Array.from({ length: 40 }, (_, i) => `e${i + 1}`));
    scroller.scrollTop = 100;
    expect(scrollWebListBy(scroller.ref(), 40)).toBe(true);
    expect(scroller.scrollTop).toBe(140);
    expect(scrollWebListBy(scroller.ref(), -500)).toBe(true);
    expect(scroller.scrollTop).toBe(0);
    expect(scrollWebListToRow(scroller.ref(), STREAM_ROW_PREFIX, "e15", 0.3)).toBe(true);
    expect(scroller.rowOffsetInViewport("e15")).toBeCloseTo((scroller.viewport - scroller.heightOf("e15")) * 0.3, 0);
    expect(scrollWebListToRow(scroller.ref(), STREAM_ROW_PREFIX, "missing", 0.3)).toBe(false);
  });
});
