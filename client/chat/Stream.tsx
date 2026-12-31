import type { PluginTheme } from "@getpaseo/plugin";
import type { PaseoApi } from "../paseo";
import { FlatList, Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Text,
  View,
  type FlatList as NativeFlatList,
  type ScrollView as NativeScrollView,
  type LayoutChangeEvent,
  type ListRenderItemInfo,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from "react-native";
import type { ComposerAttachment } from "../../shared/attachments";
import type { BotAvatar, BotVoice } from "../../shared/bot";
import { bookmarkMatchesRow, type MessageBookmark } from "../../shared/bookmarks";
import { CONTENT_MAX_WIDTH, nativeTokens } from "../native";
import { sentAttachments } from "../sent-attachments";
import { canSpeak, speak, stopSpeaking } from "../speech";
import { ui } from "../typography";
import type { ChatState } from "../useChat";
import { PermissionCard } from "./Permission";
import { FindBar } from "./FindBar";
import { buildRows, chatKeyboardDismissMode, findRows, foldProcessRows, groupToolRows, layoutStream, retainLayout, withPendingUserRows, type PendingUserMessage, type StreamEntry, type StreamLayout, type StreamLayoutItem, type StreamRow } from "./stream/model";
import { CompletedTurnFooter, RowContent, RowFrame, WorkingIndicator, type RowContext } from "./stream/rows";
import { ScrollToBottomButton, SecondaryButton } from "./stream/ui";
import { anchorWebList, measureWebList, scrollWebListBy, scrollWebListToEnd, scrollWebListToRow, watchWebListSize, webListEndDistance, webListRowOffset, type WebReadingAnchor } from "../web";
import { t } from "../i18n";
import { RecommendationSlot } from "./SuggestedReplies";
import type { RecommendationSlotStore, RecommendationTurn } from "./recommendations";
import type { RecommendationWatchScope } from "../../shared/recommendations";

type Colors = PluginTheme["colors"];

// Paseo's agent stream (agent-stream/view.tsx with strategy-web.tsx and
// strategy-native.tsx): a forward list on web that follows new output only while
// you're within 64px of the bottom, an inverted list on phones (32px), older
// history paged in 40 at a time within 96px of the top, and a round
// "scroll to bottom" button when you've scrolled away.
const WEB_NEAR_BOTTOM = 64;
const NATIVE_NEAR_BOTTOM = 32;
const HISTORY_START_THRESHOLD = 96;
/** Each rendered web row is tagged with this prefix and its stable row key. */
const STREAM_ROW_TESTID_PREFIX = "pbc-stream-row:";
const WEB_SCROLL_KEYS = ["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "];
const WEB_UP_KEYS = ["ArrowUp", "PageUp", "Home"];
const EMPTY_ATTACHMENTS: ComposerAttachment[] = [];
const EMPTY_PENDING: readonly PendingUserMessage[] = [];

type WebKeyEvent = { key?: string; shiftKey?: boolean; nativeEvent?: { key?: string; shiftKey?: boolean } };
type WebWheelEvent = { deltaY?: number; nativeEvent?: { deltaY?: number } };

export interface ChatStreamProps {
  colors: Colors;
  chat: ChatState;
  api: PaseoApi | null;
  agentId: string | null;
  compact: boolean;
  platform: "ios" | "android" | "web";
  /** Bumps when Paseo's font sizes change, so rows re-render. */
  typeVersion: number;
  onOpenChat?(chatId: string): void;
  onOpenBotChat?(botId: string, chatId: string): void;
  /** Set for bots on this host, whose approval cards can save commands. */
  botId?: string;
  /** How the bot's turns are read aloud. */
  voice?: BotVoice;
  /** Whether the find bar is open. */
  findOpen?: boolean;
  /** Start folded execution-process rows open. */
  processExpanded?: boolean;
  /** The bot's identity, shown above each reply in a private chat. */
  author?: { name: string; avatar: BotAvatar };
  /** Messages sent here that the daemon has not written to the timeline yet. */
  pending?: readonly PendingUserMessage[];
  onCloseFind?(): void;
  onUseDraft?(text: string): void;
  onQuote?(row: Extract<StreamRow, { kind: "user" | "assistant" }>): void;
  onBookmark?(row: Extract<StreamRow, { kind: "user" | "assistant" }>, saved: boolean): void;
  bookmarkedRows?: ReadonlySet<string>;
  revealBookmark?: MessageBookmark | null;
  onRevealComplete?(): void;
  recommendationScope?: RecommendationWatchScope | null;
  recommendationTurn?: RecommendationTurn | null;
  recommendationHostKey?: string;
  recommendationSlotStore?: RecommendationSlotStore | null;
}

/** Whether a turn is running, as the stream shows it. */
function isTurnRunning(chat: ChatState): boolean {
  return chat.agent?.status === "running" || chat.agent?.status === "initializing";
}

export function ChatStream({ colors, chat, api, agentId, compact, platform, typeVersion, onOpenChat, onOpenBotChat, botId, voice, findOpen = false, processExpanded = false, author, pending = EMPTY_PENDING, onCloseFind, onUseDraft, onQuote, onBookmark, bookmarkedRows, revealBookmark, onRevealComplete, recommendationScope = null, recommendationTurn = null, recommendationHostKey = "", recommendationSlotStore = null }: ChatStreamProps) {
  const toast = useToast();
  const running = isTurnRunning(chat);
  const inverted = platform !== "web";
  const list = useRef<NativeFlatList<StreamLayoutItem>>(null);
  const scroll = useRef<NativeScrollView>(null);
  const scrollRetry = useRef<{ timer: ReturnType<typeof setTimeout> | null; attempts: number }>({ timer: null, attempts: 0 });
  useEffect(() => () => { if (scrollRetry.current.timer) clearTimeout(scrollRetry.current.timer); }, []);
  const previousLayout = useRef<StreamLayout | null>(null);
  const layout = useMemo(() => {
    const rows = withPendingUserRows(buildRows(chat.entries as unknown as StreamEntry[], running), pending);
    const next = retainLayout(previousLayout.current, layoutStream(foldProcessRows(groupToolRows(rows)), running));
    previousLayout.current = next;
    return next;
  }, [chat.entries, running, pending]);
  const data = useMemo(() => (inverted ? [...layout.items].reverse() : layout.items), [layout.items, inverted]);
  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  const recommendationRowKey = useMemo(() => {
    if (!recommendationTurn || recommendationTurn.agentId !== agentId) return null;
    for (let index = layout.items.length - 1; index >= 0; index--) {
      const row = layout.items[index]!.row;
      // Local pending rows are not confirmed timeline messages; keep the suggestion
      // until the send actually succeeds or a real user row arrives.
      if (row.kind === "user") {
        if (row.key.startsWith("pending:")) continue;
        return null;
      }
      if (row.kind !== "assistant") continue;
      if (!row.turnId || !row.text.trim() || row.turnId !== recommendationTurn.turnId) return null;
      return row.key;
    }
    return null;
  }, [layout.items, recommendationTurn, agentId]);
  const renderRecommendations = useCallback((item: StreamLayoutItem) => {
    if (!recommendationScope || !recommendationTurn || !recommendationSlotStore || item.row.key !== recommendationRowKey) return null;
    return (
      <View style={{ width: "100%", maxWidth: CONTENT_MAX_WIDTH, alignSelf: "center", paddingHorizontal: 8 }}>
        <RecommendationSlot
          store={recommendationSlotStore}
          colors={colors}
          compact={compact}
          hostKey={recommendationHostKey}
          scope={recommendationScope}
          currentTurn={recommendationTurn}
        />
      </View>
    );
  }, [recommendationScope, recommendationTurn, recommendationSlotStore, recommendationRowKey, colors, compact, recommendationHostKey]);
  const permissions = chat.agent?.pendingPermissions ?? [];
  const cwd = chat.agent?.cwd;

  // ---------------------------------------------------------------- scrolling

  const [nearBottom, setNearBottom] = useState(true);
  // Opening a web chat starts at the measured end; keep following late layout
  // until the reader deliberately scrolls. Native keeps its inverted list.
  const initialFollow = useRef(!inverted);
  const followBottom = useRef(true);
  /** The first visible row and its viewport offset while reading history. */
  const readingAnchor = useRef<WebReadingAnchor | null>(null);
  /** The last wheel/key direction: -1 toward older history, 1 toward newer. */
  const gestureDirection = useRef<-1 | 0 | 1>(0);
  const userScroll = useRef(false);
  const metrics = useRef({ offset: 0, content: 0, viewport: 0 });
  const fillRequest = useRef<string | null>(null);
  const lastKey = useRef<string | null>(null);

  const updateNearBottom = (value: boolean) => {
    setNearBottom((current) => (current === value ? current : value));
  };

  const webLastRowKey = () => {
    const items = layoutRef.current.items;
    return items.length > 0 ? items[items.length - 1]!.row.key : null;
  };

  /** The mounted newest row proves we reached the newest message; scroll metrics alone cannot. */
  const webAtLatest = () => {
    const key = webLastRowKey();
    if (!key) return true;
    const distance = webListEndDistance(scroll.current, STREAM_ROW_TESTID_PREFIX, key);
    if (distance === null) return false;
    const measured = measureWebList(scroll.current);
    if (!measured) return false;
    // The newest row bottom sits above a footer (working indicator, completed
    // footer); require the real scroll end as well, not just the row's rect.
    const remaining = measured.content - measured.offset - measured.viewport;
    return distance <= WEB_NEAR_BOTTOM && remaining <= WEB_NEAR_BOTTOM;
  };

  const recallWebMetrics = () => {
    const measured = measureWebList(scroll.current);
    if (measured) metrics.current = measured;
  };

  const snapWebToEnd = () => {
    scrollWebListToEnd(scroll.current, false);
    recallWebMetrics();
  };

  const captureWebAnchor = () => {
    if (inverted) return;
    readingAnchor.current = anchorWebList(scroll.current, STREAM_ROW_TESTID_PREFIX);
  };

  const restoreWebAnchor = () => {
    if (inverted || followBottom.current) return;
    const anchor = readingAnchor.current;
    if (!anchor) return;
    const offset = webListRowOffset(scroll.current, STREAM_ROW_TESTID_PREFIX, anchor.key);
    if (offset === null) {
      readingAnchor.current = null;
      return;
    }
    const delta = offset - anchor.offset;
    if (Math.abs(delta) < 0.5) return;
    userScroll.current = false;
    gestureDirection.current = 0;
    if (scrollWebListBy(scroll.current, delta)) recallWebMetrics();
    else metrics.current.offset += delta;
  };

  const scrollToBottom = useCallback(
    (animated: boolean) => {
      updateNearBottom(true);
      if (inverted) {
        initialFollow.current = false;
        list.current?.scrollToOffset({ offset: 0, animated });
        return;
      }
      initialFollow.current = true;
      followBottom.current = true;
      readingAnchor.current = null;
      userScroll.current = false;
      gestureDirection.current = 0;
      scrollWebListToEnd(scroll.current, animated);
      recallWebMetrics();
    },
    [inverted],
  );

  const maybeLoadOlderNative = () => {
    const { offset, content, viewport } = metrics.current;
    const fromStart = content - viewport - offset;
    if (fromStart > HISTORY_START_THRESHOLD || !chat.hasOlder || chat.loadingOlder || content <= 0) return;
    chat.loadOlder();
  };

  const maybeLoadOlderWeb = () => {
    const { offset, content } = metrics.current;
    if (offset > HISTORY_START_THRESHOLD || content <= 0) return;
    if (!chat.hasOlder || chat.loadingOlder) return;
    userScroll.current = false;
    gestureDirection.current = 0;
    chat.loadOlder();
  };

  const fillWebViewport = () => {
    const { content, viewport } = metrics.current;
    if (viewport <= 0 || content <= 0 || content > viewport + HISTORY_START_THRESHOLD) return;
    if (!chat.hasOlder || chat.loadingOlder) return;
    const marker = `${layout.items[0]?.row.key ?? "empty"}:${layout.items.length}`;
    if (fillRequest.current === marker) return;
    fillRequest.current = marker;
    chat.loadOlder();
  };

  const onScroll = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
    const previousOffset = metrics.current.offset;
    metrics.current = { offset: contentOffset.y, content: contentSize.height, viewport: layoutMeasurement.height };
    if (inverted) {
      const distance = contentOffset.y;
      if (!initialFollow.current || distance <= NATIVE_NEAR_BOTTOM) updateNearBottom(distance <= NATIVE_NEAR_BOTTOM);
      if (!initialFollow.current) maybeLoadOlderNative();
      return;
    }
    if (initialFollow.current && !userScroll.current) {
      updateNearBottom(true);
      return;
    }
    if (!userScroll.current) return;
    if (webAtLatest()) {
      followBottom.current = true;
      readingAnchor.current = null;
      updateNearBottom(true);
      return;
    }
    followBottom.current = false;
    updateNearBottom(false);
    captureWebAnchor();
    const movedUp = contentOffset.y < previousOffset - 0.5;
    const movedDown = contentOffset.y > previousOffset + 0.5;
    const direction = gestureDirection.current !== 0 ? gestureDirection.current : movedUp ? -1 : movedDown ? 1 : 0;
    if (direction < 0) maybeLoadOlderWeb();
  };

  const onContentSizeChange = (_width: number, height: number) => {
    metrics.current.content = height;
    if (inverted) {
      maybeLoadOlderNative();
      return;
    }
    if (followBottom.current || initialFollow.current) {
      snapWebToEnd();
      updateNearBottom(true);
    } else {
      restoreWebAnchor();
    }
    fillWebViewport();
  };

  const onLayout = (event: LayoutChangeEvent) => {
    metrics.current.viewport = event.nativeEvent.layout.height;
    if (inverted) return;
    if (followBottom.current || initialFollow.current) snapWebToEnd();
    else restoreWebAnchor();
    fillWebViewport();
  };

  useEffect(() => {
    if (inverted || chat.loading) return;
    return watchWebListSize(scroll.current, () => {
      if (followBottom.current || initialFollow.current) snapWebToEnd();
      else restoreWebAnchor();
    });
  }, [inverted, chat.loading]);

  // Older pages, async appends, spinners and height changes all settle by
  // keeping the same row key at the same viewport offset.
  useLayoutEffect(() => {
    if (inverted) return;
    if (followBottom.current || initialFollow.current) snapWebToEnd();
    else restoreWebAnchor();
  }, [layout, inverted]);

  // Sending a message jumps back to the bottom, like Paseo's bottom anchor on submit.
  useEffect(() => {
    const last = layout.items[layout.items.length - 1]?.row;
    const key = last?.key ?? null;
    // Only this client's pending send jumps to the bottom; a user message that
    // arrives from another device or a refresh must not pull a reader out of history.
    const sentHere = key?.startsWith("pending:") ?? false;
    if (key && key !== lastKey.current && sentHere && last?.kind === "user" && lastKey.current !== null) scrollToBottom(false);
    lastKey.current = key;
  }, [layout.items, scrollToBottom]);

  // ---------------------------------------------------------------- find

  const [query, setQuery] = useState("");
  /** The current match's row key. */
  const [found, setFound] = useState<string | null>(null);
  /** Pages loaded so far looking for an older match; 0 when not looking. */
  const [olderPages, setOlderPages] = useState(0);
  const needle = findOpen ? query.trim().toLowerCase() : "";
  const matches = useMemo(() => findRows(layout.items, needle), [layout.items, needle]);
  const position = matches.findIndex((index) => layout.items[index]?.row.key === found);

  const reveal = (itemIndex: number) => {
    const item = layout.items[itemIndex];
    if (!item) return;
    initialFollow.current = false;
    updateNearBottom(false);
    if (scrollRetry.current.timer) clearTimeout(scrollRetry.current.timer);
    scrollRetry.current = { timer: null, attempts: 0 };
    setFound(item.row.key);
    if (inverted) {
      list.current?.scrollToIndex({ index: layout.items.length - 1 - itemIndex, animated: true, viewPosition: 0.3 });
      return;
    }
    followBottom.current = false;
    if (scrollWebListToRow(scroll.current, STREAM_ROW_TESTID_PREFIX, item.row.key, 0.3)) {
      userScroll.current = false;
      gestureDirection.current = 0;
      recallWebMetrics();
      captureWebAnchor();
    } else {
      readingAnchor.current = null;
    }
  };

  // A new search starts at the newest match.
  useEffect(() => {
    setOlderPages(0);
    const newest = matches[matches.length - 1];
    if (newest === undefined) setFound(null);
    else reveal(newest);
  }, [needle]);

  useEffect(() => {
    if (findOpen) return;
    setQuery("");
    setFound(null);
  }, [findOpen]);

  const findOlder = () => {
    if (position > 0) reveal(matches[position - 1]!);
    else if (needle && chat.hasOlder && !olderPages) {
      setOlderPages(1);
      chat.loadOlder();
    }
  };
  const findNewer = () => {
    if (position >= 0 && position < matches.length - 1) reveal(matches[position + 1]!);
  };

  // Once an older page arrives, go to the closest older match, or look one page further (ten at most).
  useEffect(() => {
    if (!olderPages || chat.loadingOlder) return;
    const current = layout.items.findIndex((item) => item.row.key === found);
    const earlier = matches.filter((index) => current === -1 || index < current);
    if (earlier.length) {
      setOlderPages(0);
      reveal(earlier[earlier.length - 1]!);
    } else if (chat.hasOlder && olderPages < 10) {
      setOlderPages(olderPages + 1);
      chat.loadOlder();
    } else setOlderPages(0);
  }, [olderPages, chat.loadingOlder, layout.items]);

  // Saved messages can be many pages back. Keep the user informed and allow
  // another batch after 25 pages, rather than pretending an incomplete search failed.
  const [bookmarkHighlight, setBookmarkHighlight] = useState<string | null>(null);
  const [bookmarkPages, setBookmarkPages] = useState(0);
  const [bookmarkBudget, setBookmarkBudget] = useState(25);
  const bookmarkPage = useRef<string | null>(null);
  useEffect(() => {
    if (!bookmarkHighlight) return;
    const timer = setTimeout(() => setBookmarkHighlight(null), 2500);
    return () => clearTimeout(timer);
  }, [bookmarkHighlight]);
  useEffect(() => { setBookmarkPages(0); setBookmarkBudget(25); bookmarkPage.current = null; }, [revealBookmark]);
  useEffect(() => {
    if (!revealBookmark || chat.loading || chat.loadingOlder || (!chat.agent && !chat.error)) return;
    const index = layout.items.findIndex((item) => item.row.key === revealBookmark.rowKey);
    if (index >= 0) {
      if (bookmarkMatchesRow(revealBookmark, layout.items[index]!.row)) {
        setBookmarkHighlight(revealBookmark.rowKey);
        reveal(index);
      } else toast.error(t("This chat's history has changed and the original saved message is no longer available."));
      onRevealComplete?.();
      return;
    }
    if (chat.error) { bookmarkPage.current = null; return; }
    if (bookmarkPages >= bookmarkBudget) return;
    if (!chat.hasOlder) {
      toast.error(t("This saved message is no longer in the chat history. You can remove its bookmark from Saved messages."));
      onRevealComplete?.();
      return;
    }
    const first = chat.entries[0]?.seqStart;
    const marker = `${revealBookmark.rowKey}:${first ?? "empty"}`;
    if (bookmarkPage.current === marker) return;
    bookmarkPage.current = marker;
    setBookmarkPages((pages) => pages + 1);
    chat.loadOlder();
  }, [revealBookmark, chat.loading, chat.loadingOlder, chat.entries, chat.hasOlder, chat.error, layout.items, bookmarkPages, bookmarkBudget]);

  // ---------------------------------------------------------------- rows

  const context = useMemo<RowContext>(
    () => ({
      colors,
      compact,
      cwd: cwd ?? undefined,
      attachmentsFor: (row) => {
        const found = sentAttachments(row);
        return found.length > 0 ? found : EMPTY_ATTACHMENTS;
      },
      openChat: onOpenChat,
      openBotChat: onOpenBotChat,
      agentId,
      botId: botId ?? null,
      voice: canSpeak && voice ? voice.name : undefined,
      author,
      highlightKey: findOpen ? found : bookmarkHighlight,
      expandProcess: processExpanded,
      useDraft: onUseDraft,
      quoteMessage: onQuote,
      bookmarkMessage: onBookmark,
      bookmarkedRows,
    }),
    [colors, compact, cwd, onOpenChat, onOpenBotChat, agentId, botId, voice, author, findOpen, found, processExpanded, onUseDraft, onQuote, onBookmark, bookmarkedRows, bookmarkHighlight],
  );

  // A bot that reads its replies aloud reads each one as it finishes, while its chat is open.
  const latestCopy = layout.auxiliaryFooter?.copy ?? "";
  const wasRunning = useRef(running);
  useEffect(() => {
    if (wasRunning.current && !running && voice?.readReplies && latestCopy) speak(latestCopy, latestCopy, voice.name);
    wasRunning.current = running;
  }, [running, voice, latestCopy]);
  useEffect(() => () => stopSpeaking(), []);

  const renderItem = useCallback(({ item }: ListRenderItemInfo<StreamLayoutItem>) => (
    <Fragment>
      <StreamItem item={item} context={context} typeVersion={typeVersion} />
      {renderRecommendations(item)}
    </Fragment>
  ), [context, typeVersion, renderRecommendations]);
  const nativeExtraData = `${typeVersion}:${recommendationRowKey ?? ""}:${recommendationTurn?.turnId ?? ""}`;

  const auxiliary = (
    <View>
      {running ? <WorkingIndicator colors={colors} startedAt={chat.agent?.activeTurn?.startedAt} /> : layout.auxiliaryFooter ? <CompletedTurnFooter colors={colors} compact={compact} footer={layout.auxiliaryFooter} voice={context.voice} /> : null}
      {permissions.length > 0 ? (
        <View style={{ width: "100%", maxWidth: CONTENT_MAX_WIDTH, alignSelf: "center", paddingHorizontal: 8 }}>
          <View style={{ gap: 12 }}>
            <View style={{ gap: 8 }}>
              {permissions.map((permission) => (
                <PermissionCard key={permission.id} colors={colors} permission={permission} api={api} agentId={agentId} compact={compact} botId={botId} cwd={cwd} />
              ))}
            </View>
          </View>
        </View>
      ) : null}
    </View>
  );

  const olderSpinner = chat.loadingOlder ? (
    <View style={{ paddingVertical: 12, alignItems: "center" }}>
      <ActivityIndicator size="small" color={colors.foregroundMuted} />
    </View>
  ) : null;

  const onWheel = (event?: WebWheelEvent) => {
    if (inverted) return;
    initialFollow.current = false;
    userScroll.current = true;
    const delta = event?.deltaY ?? event?.nativeEvent?.deltaY ?? 0;
    gestureDirection.current = delta < 0 ? -1 : delta > 0 ? 1 : 0;
  };
  const onTouchStart = () => {
    if (inverted) return;
    initialFollow.current = false;
    userScroll.current = true;
    gestureDirection.current = 0;
  };
  const onPointerDown = onTouchStart;
  const onPointerUp = () => {
    gestureDirection.current = 0;
  };
  const onKeyDown = (event?: WebKeyEvent) => {
    if (inverted) return;
    const key = event?.key ?? event?.nativeEvent?.key ?? "";
    if (!WEB_SCROLL_KEYS.includes(key)) return;
    const shift = event?.shiftKey ?? event?.nativeEvent?.shiftKey ?? false;
    initialFollow.current = false;
    userScroll.current = true;
    gestureDirection.current = key === " " ? (shift ? -1 : 1) : WEB_UP_KEYS.includes(key) ? -1 : 1;
  };

  return (
    <View
      style={{ flex: 1, backgroundColor: colors.surface0 }}
      {...(platform === "web" ? {
        onWheel,
        onTouchStart,
        onPointerDown,
        onPointerUp,
        onKeyDown,
      } : {})}
    >
      {revealBookmark ? <View style={{ padding: 10, gap: 8, flexDirection: "row", flexWrap: "wrap", alignItems: "center", borderBottomWidth: 1, borderBottomColor: colors.border }}>
        <Text style={{ flex: 1, minWidth: 160, color: colors.foregroundMuted, fontSize: ui(13) }}>{chat.error ? t("Could not load the saved message. Retry the chat sync below.") : bookmarkPages >= bookmarkBudget ? t("Searched {{count}} older pages. The saved message may be further back.", { count: bookmarkPages }) : t("Finding saved message…")}</Text>
        {bookmarkPages >= bookmarkBudget ? <SecondaryButton colors={colors} label={t("Keep looking")} onPress={() => setBookmarkBudget((value) => value + 25)} /> : null}
        <SecondaryButton colors={colors} label={t("Cancel")} onPress={() => onRevealComplete?.()} />
      </View> : null}
      {findOpen ? (
        <FindBar
          colors={colors}
          query={query}
          position={position + 1}
          total={matches.length}
          busy={olderPages > 0}
          onQuery={setQuery}
          onOlder={findOlder}
          onNewer={findNewer}
          onClose={() => onCloseFind?.()}
        />
      ) : null}
      {inverted ? (
        <FlatList
          ref={list}
          data={data}
          extraData={nativeExtraData}
          inverted
          keyExtractor={(item) => item.row.key}
          renderItem={renderItem}
          ListHeaderComponent={auxiliary}
          ListFooterComponent={olderSpinner}
          style={{ flex: 1 }}
          contentContainerStyle={{ flexGrow: 1, paddingHorizontal: compact ? 12 : 16, paddingVertical: 0 }}
          onScroll={onScroll}
          scrollEventThrottle={16}
          onContentSizeChange={onContentSizeChange}
          onLayout={onLayout}
          maintainVisibleContentPosition={platform === "ios" ? { minIndexForVisible: 0, autoscrollToTopThreshold: 0 } : undefined}
          initialNumToRender={12}
          windowSize={10}
          removeClippedSubviews={false}
          onScrollToIndexFailed={({ index, averageItemLength }) => {
            // Rows outside the rendered window: jump near it, then land on it once it renders.
            list.current?.scrollToOffset({ offset: averageItemLength * index, animated: false });
            if (scrollRetry.current.timer) clearTimeout(scrollRetry.current.timer);
            if (scrollRetry.current.attempts >= 3) return;
            scrollRetry.current.attempts += 1;
            scrollRetry.current.timer = setTimeout(() => list.current?.scrollToIndex({ index, animated: true, viewPosition: 0.3 }), 100);
          }}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode={chatKeyboardDismissMode(platform)}
          showsVerticalScrollIndicator
        />
      ) : (
        <ScrollView
          ref={scroll}
          style={{ flex: 1 }}
          contentContainerStyle={{ flexGrow: 1, paddingHorizontal: compact ? 12 : 16, paddingTop: 16, paddingBottom: 16 }}
          onScroll={onScroll}
          scrollEventThrottle={16}
          onContentSizeChange={onContentSizeChange}
          onLayout={onLayout}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode={chatKeyboardDismissMode(platform)}
          showsVerticalScrollIndicator
        >
          {olderSpinner}
          {layout.items.map((item) => (
            <Fragment key={item.row.key}>
              <StreamItem item={item} context={context} typeVersion={typeVersion} testID={`${STREAM_ROW_TESTID_PREFIX}${item.row.key}`} />
              {renderRecommendations(item)}
            </Fragment>
          ))}
          {auxiliary}
        </ScrollView>
      )}
      <ScrollToBottomButton colors={colors} visible={!nearBottom && data.length > 0} onPress={() => scrollToBottom(true)} />
      {chat.error && !chat.loading ? <SyncErrorCallout colors={colors} retrying={chat.retrying} onRetry={chat.retry} /> : null}
      {chat.agent?.archivedAt ? <ArchivedCallout colors={colors} compact={compact} /> : null}
      {chat.loading ? (
        <View accessibilityLiveRegion="polite" style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, backgroundColor: colors.surface0, alignItems: "center", justifyContent: "center", gap: 12, zIndex: 40 }}>
          <ActivityIndicator size="large" color={colors.accent} accessibilityLabel={t("Loading messages…")} />
          <Text style={{ color: colors.foregroundMuted, fontSize: ui(14) }}>{t("Loading messages…")}</Text>
        </View>
      ) : null}
    </View>
  );
}

/** A row renders again only when its layout item (or the type scale) changes. */
const StreamItem = memo(function StreamItem({ item, context, typeVersion, testID }: { item: StreamLayoutItem; context: RowContext; typeVersion: number; testID?: string }) {
  return (
    <>
      {/* Rows read Paseo's font sizes while rendering; a size change remounts them. */}
      <RowFrame key={typeVersion} testID={testID} gapBelow={item.gapBelow} highlight={context.highlightKey === item.row.key ? context.colors.surface2 : undefined}>
        <RowContent row={item.row} context={context} compactBottom={item.compactBottom} />
      </RowFrame>
      {item.footer ? <CompletedTurnFooter colors={context.colors} compact={context.compact} footer={item.footer} voice={context.voice} /> : null}
    </>
  );
});

/** agent-panel.tsx TimelineSyncErrorCallout. */
function SyncErrorCallout({ colors, retrying, onRetry }: { colors: Colors; retrying: boolean; onRetry(): void }) {
  return (
    <View accessibilityRole="alert" style={{ width: "100%", alignItems: "center", paddingHorizontal: 16, paddingTop: 8 }}>
      <View style={{ width: "100%", maxWidth: CONTENT_MAX_WIDTH }}>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "center",
            gap: 12,
            backgroundColor: colors.surface1,
            borderWidth: 1,
            borderColor: colors.statusDanger,
            borderRadius: 16,
            paddingVertical: 8,
            paddingHorizontal: 16,
          }}
        >
          <Text style={{ color: colors.foregroundMuted, fontSize: ui(14) }}>{t("Couldn't refresh agent history.")}</Text>
          <SecondaryButton colors={colors} label={retrying ? t("Retrying…") : t("Retry")} disabled={retrying} onPress={onRetry} />
        </View>
      </View>
    </View>
  );
}

/**
 * archived-agent-callout.tsx. Paseo pairs it with an Unarchive button; the
 * plugin API can't unarchive an agent, so the callout only says so.
 */
function ArchivedCallout({ colors, compact }: { colors: Colors; compact: boolean }) {
  return (
    <View style={{ width: "100%", alignItems: "center", paddingHorizontal: 16, paddingTop: 16 }}>
      <View style={{ width: "100%", maxWidth: CONTENT_MAX_WIDTH }}>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "center",
            gap: 12,
            backgroundColor: colors.surface1,
            borderWidth: 1,
            borderColor: nativeTokens(colors).borderAccent,
            borderRadius: 16,
            paddingVertical: compact ? 12 : 16,
            paddingHorizontal: compact ? 16 : 24,
          }}
        >
          <Text style={{ color: colors.foregroundMuted, fontSize: ui(14) }}>{t("This agent is archived")}</Text>
        </View>
      </View>
    </View>
  );
}

export type { StreamRow };
