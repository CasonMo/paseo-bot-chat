import { useRef, useState } from "react";
import type { ScrollView as NativeScrollView } from "react-native";
import type { ChatState } from "../useChat";
import { anchorWebList, scrollWebListBy, webListRowOffset, type WebReadingAnchor } from "../web";
import { displayRowKey, type DisplayRow } from "./group-timeline";

export const ROOM_ROW_TESTID_PREFIX = "pbc-room-row:";

/** Preserve the reader's position across pagination, streaming and layout changes. */
export function useRoomScroll(chats: readonly ChatState[], displayRows: readonly DisplayRow[], nativeScroll: boolean) {
  const scrollRef = useRef<NativeScrollView>(null);
  const initialFollow = useRef(true);
  const nearBottom = useRef(true);
  const readingAnchor = useRef<WebReadingAnchor | null>(null);
  const userScroll = useRef(false);
  const gestureDirection = useRef<-1 | 0 | 1>(0);
  /** Native (iOS/Android) height-delta anchor while older history is loading. */
  const nativeAnchor = useRef<{ offset: number; remaining: number } | null>(null);
  /** A render since the last native content-size event actually inserted older rows. */
  const nativePrepend = useRef(false);
  /** A render since the last native content-size event changed rows without prepending (append/stream). */
  const nativeSkipHeight = useRef(false);
  const previousDisplayRows = useRef<readonly DisplayRow[] | null>(null);
  const scrollMetrics = useRef({ height: 0, offset: 0, viewport: 0 });
  const [atBottom, setAtBottom] = useState(true);

  const resetAnchor = () => {
    readingAnchor.current = null;
    nativeAnchor.current = null;
    nativePrepend.current = false;
    nativeSkipHeight.current = false;
  };

  // Native has no DOM row measurements: remember whether the render that just
  // happened actually inserted older rows above the current window, so only a
  // real prepend gets compensated (not appends or other async height changes).
  if (previousDisplayRows.current !== displayRows) {
    const previous = previousDisplayRows.current;
    previousDisplayRows.current = displayRows;
    if (previous) {
      const previousKeys = previous.map(displayRowKey);
      const currentKeys = displayRows.map(displayRowKey);
      const sameKeys = previousKeys.length === currentKeys.length && previousKeys.every((key, index) => key === currentKeys[index]);
      if (!sameKeys) {
        const previousFirst = previousKeys[0];
        if (previousFirst !== undefined && currentKeys.some((key, index) => index > 0 && key === previousFirst)) {
          nativePrepend.current = true;
          nativeSkipHeight.current = false;
        } else if (nativeAnchor.current) {
          // An append/streaming update below does not prove older rows moved.
          nativeSkipHeight.current = true;
        }
      } else if (previousKeys.length > 0 && nativeAnchor.current) {
        // Same rows with changed content (for example a streaming reply growing)
        // is not a prepend: its height change must not move the reader or spend
        // the pending prepend budget.
        nativeSkipHeight.current = true;
      }
    }
  }

  const loadOlder = () => {
    if (chats.some((chat) => chat.loadingOlder)) return;
    const pending = chats.filter((chat) => chat.hasOlder);
    if (!pending.length) return;
    if (nativeScroll && !initialFollow.current && !nearBottom.current) {
      nativeAnchor.current = { offset: scrollMetrics.current.offset, remaining: pending.length };
      nativePrepend.current = false;
      nativeSkipHeight.current = false;
    }
    // useChat queues an older read when a sync is busy; the web anchor restores
    // the row by key and the native anchor compensates the measured prepend.
    for (const chat of pending) chat.loadOlder();
  };
  // A short tail page doesn't scroll, so older history would be unreachable.
  const fillViewport = () => {
    const { height, viewport } = scrollMetrics.current;
    if (height > 0 && height <= viewport + 96) loadOlder();
  };
  const captureRoomAnchor = () => {
    readingAnchor.current = anchorWebList(scrollRef.current, ROOM_ROW_TESTID_PREFIX);
  };
  const restoreRoomAnchor = () => {
    const anchor = readingAnchor.current;
    if (!anchor || nearBottom.current) return;
    const offset = webListRowOffset(scrollRef.current, ROOM_ROW_TESTID_PREFIX, anchor.key);
    if (offset === null) {
      readingAnchor.current = null;
      return;
    }
    const delta = offset - anchor.offset;
    if (Math.abs(delta) < 0.5) return;
    scrollWebListBy(scrollRef.current, delta);
  };
  const onScroll = (event: { nativeEvent: { contentOffset: { y: number }; contentSize: { height: number }; layoutMeasurement: { height: number } } }) => {
    const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
    const previousOffset = scrollMetrics.current.offset;
    scrollMetrics.current = { height: contentSize.height, offset: contentOffset.y, viewport: layoutMeasurement.height };
    const bottom = contentSize.height - contentOffset.y - layoutMeasurement.height < 64;
    if (!initialFollow.current || bottom) {
      nearBottom.current = bottom;
      setAtBottom((current) => (current === bottom ? current : bottom));
    }
    if (nearBottom.current) {
      resetAnchor();
    } else if (nativeAnchor.current) {
      // The reader may move while the page loads; compensate from where they are now.
      nativeAnchor.current.offset = contentOffset.y;
    }
    if (initialFollow.current || !userScroll.current) return;
    if (bottom) {
      readingAnchor.current = null;
      return;
    }
    captureRoomAnchor();
    const movedUp = contentOffset.y < previousOffset - 0.5;
    const direction = gestureDirection.current !== 0 ? gestureDirection.current : movedUp ? -1 : 1;
    if (direction < 0 && contentOffset.y < 96 && contentSize.height > layoutMeasurement.height + 96) {
      userScroll.current = false;
      gestureDirection.current = 0;
      loadOlder();
    }
  };
  const onLayout = (event: { nativeEvent: { layout: { height: number } } }) => {
    scrollMetrics.current.viewport = event.nativeEvent.layout.height;
    if (initialFollow.current || nearBottom.current) {
      resetAnchor();
      scrollRef.current?.scrollToEnd({ animated: false });
    } else {
      // Keyboard/rotation layout changes are not prepends.
      if (nativeScroll && nativeAnchor.current) nativeSkipHeight.current = true;
      restoreRoomAnchor();
    }
    fillViewport();
  };
  const onContentSizeChange = (_width: number, height: number) => {
    const previousHeight = scrollMetrics.current.height;
    scrollMetrics.current.height = height;
    if (initialFollow.current || nearBottom.current) {
      resetAnchor();
      scrollRef.current?.scrollToEnd({ animated: false });
    } else if (nativeScroll) {
      const anchor = nativeAnchor.current;
      const delta = height - previousHeight;
      const prepended = nativePrepend.current;
      const skip = nativeSkipHeight.current && !prepended;
      nativePrepend.current = false;
      nativeSkipHeight.current = false;
      if (anchor && delta > 0 && !skip && prepended) {
        const y = anchor.offset + delta;
        anchor.offset = y;
        anchor.remaining = Math.max(0, anchor.remaining - 1);
        scrollMetrics.current.offset = y;
        scrollRef.current?.scrollTo({ y, animated: false });
        if (anchor.remaining <= 0 && !chats.some((chat) => chat.loadingOlder)) nativeAnchor.current = null;
      }
    } else {
      restoreRoomAnchor();
    }
    fillViewport();
  };

  const startDrag = () => {
    initialFollow.current = false;
    userScroll.current = true;
    gestureDirection.current = 0;
  };
  const webGestures = nativeScroll ? {} : {
    onWheel(event?: { deltaY?: number; nativeEvent?: { deltaY?: number } }) {
      startDrag();
      const delta = event?.deltaY ?? event?.nativeEvent?.deltaY ?? 0;
      gestureDirection.current = delta < 0 ? -1 : delta > 0 ? 1 : 0;
    },
    onTouchStart: startDrag,
    onPointerDown: startDrag,
    // Momentum scroll events continue after pointerup.
    onPointerUp() { gestureDirection.current = 0; },
  };
  const scrollToBottom = () => {
    initialFollow.current = true;
    nearBottom.current = true;
    resetAnchor();
    userScroll.current = false;
    gestureDirection.current = 0;
    setAtBottom(true);
    scrollRef.current?.scrollToEnd({ animated: true });
  };

  return { scrollRef, atBottom, webGestures, startDrag, onScroll, onLayout, onContentSizeChange, scrollToBottom };
}
