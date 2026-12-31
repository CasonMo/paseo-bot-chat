import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GroupChatPane } from "../client/GroupChatPane";
import { buildRows } from "../client/chat/stream/model";
import { QuotePreview } from "../client/chat/QuotePreview";
import { AppI18n } from "../client/i18n";
import { clearGroupQueue } from "../client/chat/group-queue";
import type { Bot, GroupChat, GroupChatThread } from "../shared/bot";
import { InteractionSchema } from "../shared/interaction";
import { makeBot, NOW } from "./helpers";

const ROW_COUNT = 480;

const uiState = vi.hoisted(() => ({
  api: null as unknown,
  entries: [] as unknown[],
  rows: [] as { key: string; kind: string; text: string; timestamp: number; phase?: string; clientMessageId?: string }[],
  values: { bots: [], history: [], bookmarks: [] } as { bookmarks?: unknown[]; [key: string]: unknown },
  rowRenders: new Map<string, number>(),
  rowBookmarks: new Map<string, string[] | null>(),
  rowContexts: new Map<string, unknown>(),
  rowRenderLog: [] as { key: string; text?: string; botId: string | null; agentId: string | null }[],
  agentStates: null as Record<string, { entries: unknown[]; agent: Record<string, unknown> }> | null,
  realBuildRows: false,
  lastCommitted: null as Record<string, unknown> | null,
  settingsCalls: 0,
  hydratedKeys: new Set<string>(),
  recommendationWatcher: null as ((event: unknown) => void) | null,
}));

const draftStore = vi.hoisted(() => ({ get: () => null, set: () => {}, load: async () => {}, subscribe: () => () => {}, flush: async () => {} }));

const makeRows = () =>
  Array.from({ length: ROW_COUNT }, (_, index) => ({
    key: `e${index + 1}`,
    kind: "assistant",
    text: `answer ${index + 1}`,
    timestamp: index + 1,
    phase: "complete",
  }));

vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: () => vi.fn(async () => ({ ok: true })),
  useSubscription: (contract: unknown, input: unknown, onEvent: (event: { items: unknown[] }) => void) => {
    if ((contract as { name?: string })?.name === "bots.recommendations.watch") {
      uiState.recommendationWatcher = onEvent as (event: unknown) => void;
      return { status: "live" };
    }
    if (input && typeof input === "object" && "key" in input) {
      const key = String((input as { key: string }).key);
      if (!uiState.hydratedKeys.has(key)) {
        uiState.hydratedKeys.add(key);
        setTimeout(() => onEvent({ items: [] }), 0);
      }
    }
    return { status: "live" };
  },
  defineTranslations: ({ resources }: { resources: unknown }) => ({ resources, message: () => "" }),
  useTranslation: () => ({ locale: "zh-CN", t: () => "" }),
}));
vi.mock("@getpaseo/plugin/client/ui", async () => {
  const React = await import("react");
  return {
    Icon: "Icon",
    TextInput: "TextInput",
    useToast: () => ({ error: vi.fn(), show: vi.fn() }),
    Modal: Object.assign(
      ({ children, open }: { children?: import("react").ReactNode; open?: boolean }) => (open ? React.createElement(React.Fragment, null, children) : null),
      { Content: ({ children }: { children?: import("react").ReactNode }) => React.createElement(React.Fragment, null, children) },
    ),
    ScrollView: React.forwardRef((props: object, ref) => {
      React.useImperativeHandle(ref, () => ({ scrollToEnd: vi.fn(), scrollTo: vi.fn() }));
      return React.createElement("ScrollView", props);
    }),
  };
});
vi.mock("react-native", () => ({
  Platform: { OS: "web", select: (options: Record<string, unknown>) => options.web ?? options.default },
  Pressable: "Pressable", Text: "Text", View: "View",
  useWindowDimensions: () => ({ width: 1200, height: 880 }),
}));
vi.mock("../client/data", () => ({ useBotHost: () => ({ api: uiState.api as never, key: "local", label: "Mac", isLocal: true, online: true }) }));
vi.mock("../client/useChat", () => ({
  useChat: (_api: unknown, agentId: string | null) => {
    const override = agentId ? uiState.agentStates?.[agentId] : undefined;
    return {
      entries: override?.entries ?? uiState.entries,
      agent: override?.agent ?? { status: "idle", pendingPermissions: [] },
      loading: false,
      error: null,
      hasOlder: false,
      loadingOlder: false,
      retrying: false,
      loadOlder: vi.fn(),
      retry: vi.fn(),
    };
  },
}));
vi.mock("../client/useBotSettings", () => ({
  useBotSettings: () => {
    uiState.settingsCalls += 1;
    return {
      settings: { status: "ready", values: uiState.values, revision: "1" },
      commit: async (mutate: (values: Record<string, unknown>) => Record<string, unknown>) => {
        uiState.lastCommitted = mutate({ ...uiState.values });
        return true;
      },
    };
  },
}));
vi.mock("../client/chat/composer/drafts", () => ({ useDraftStore: () => draftStore }));
vi.mock("../client/chat/stream/model", async () => {
  const actual = await vi.importActual<typeof import("../client/chat/stream/model")>("../client/chat/stream/model");
  return {
    ...actual,
    buildRows: vi.fn((entries: unknown, running: boolean) =>
      uiState.realBuildRows ? actual.buildRows(entries as never, running) : uiState.rows),
  };
});
vi.mock("../client/chat/stream/rows", async () => {
  const React = await import("react");
  function RowContent({ row, context }: { row: { key: string; text?: string }; context?: { bookmarkedRows?: Set<string>; botId?: string | null; agentId?: string | null; cwd?: string } }) {
    uiState.rowRenders.set(row.key, (uiState.rowRenders.get(row.key) ?? 0) + 1);
    uiState.rowBookmarks.set(row.key, context?.bookmarkedRows ? [...context.bookmarkedRows] : null);
    uiState.rowContexts.set(row.key, context);
    uiState.rowRenderLog.push({ key: row.key, text: row.text, botId: context?.botId ?? null, agentId: context?.agentId ?? null });
    return React.createElement("RowContent", { row, context });
  }
  return { RowContent, RowFrame: "RowFrame", RowActions: "RowActions" };
});
vi.mock("../client/chat/stream/ui", () => ({ ScrollToBottomButton: "ScrollToBottomButton" }));
vi.mock("../client/chat/Permission", () => ({ PermissionCard: "PermissionCard" }));
vi.mock("../client/GroupTasks", () => ({ useGroupTasks: () => ({ data: undefined, isLoading: false }), TasksButton: "TasksButton", TaskStatusPill: "TaskStatusPill", TasksPanel: "TasksPanel" }));
vi.mock("../client/Avatar", () => ({ Avatar: "Avatar" }));
vi.mock("../client/AttachmentPill", () => ({ AttachmentPill: "AttachmentPill", PendingAttachmentPill: "PendingAttachmentPill" }));
vi.mock("../client/native", () => ({ CONTENT_MAX_WIDTH: 800, errorText: (error: unknown) => String(error), nativeTokens: () => ({ borderAccent: "#000", dark: false }), placeholderColor: () => "#777", useHover: () => ({ hovered: false, hoverProps: {} }) }));
vi.mock("../client/typography", () => ({ ui: (size: number) => size, content: () => 14 }));
vi.mock("../client/sent-attachments", () => ({ newMessageId: () => "m-1", rememberSent: vi.fn(), sentAttachments: () => [] }));
vi.mock("../client/web", () => ({
  pickFileHandles: vi.fn(async () => []), decodeUtf8: () => "", domNode: () => null,
  listenForImagePaste: () => () => {}, listenForQueueShortcut: () => () => {},
  createTextMeasurer: () => null,
  anchorWebList: () => null,
  webListRowOffset: () => null,
  scrollWebListBy: () => false,
}));
vi.mock("../shared/rpc", () => ({ ensureBotHomeRpc: {}, mountRpc: {}, systemPromptRpc: {}, setAgentModeRpc: {}, uploadRpc: {}, groupTasksRpc: {}, chatQueuePutRpc: {}, chatQueueWatchRpc: {} }));
vi.mock("../shared/chat", () => ({ startBotChat: vi.fn() }));
vi.mock("../shared/uuid", () => ({ newUuid: () => "agent-1" }));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const me = makeBot({ id: "bot-1", name: "Alice" });
const thread: GroupChatThread = {
  id: "thread-1",
  title: "主话题",
  members: [{ botId: me.id, agentId: "agent-1" }],
  createdAt: NOW,
  updatedAt: NOW,
};
const room: GroupChat = {
  id: "room-1",
  name: "Example Room",
  groupId: null,
  members: [{ botId: me.id }],
  threads: [thread],
  createdAt: NOW,
  updatedAt: NOW,
};
const props = {
  colors: {} as never,
  layout: { compact: false, platform: "web" as const },
  groupChat: room,
  thread,
  leadId: me.id,
  bots: [me] as readonly Bot[],
  library: { skills: [], mcpServers: [] },
  localHost: { id: "local", label: "Mac" },
  bottomInset: 0,
  onThreads: vi.fn(),
};

let root: ReactTestRenderer | undefined;

beforeEach(() => {
  uiState.api = null;
  uiState.entries = [];
  uiState.rows = makeRows();
  uiState.values = { bots: [], history: [], bookmarks: [] };
  uiState.rowRenders.clear();
  uiState.rowBookmarks.clear();
  uiState.rowContexts.clear();
  uiState.rowRenderLog.length = 0;
  uiState.agentStates = null;
  uiState.realBuildRows = false;
  uiState.lastCommitted = null;
  vi.mocked(buildRows).mockClear();
  uiState.settingsCalls = 0;
  uiState.hydratedKeys.clear();
  uiState.recommendationWatcher = null;
  clearGroupQueue("room-1:thread-1");
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
});

async function mountPane() {
  await act(async () => { root = create(<AppI18n><GroupChatPane {...props} /></AppI18n>); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

describe("room row render stability", () => {
  it("does not re-render message rows while typing even when settings wrappers change every render", async () => {
    await mountPane();
    expect(uiState.rowRenders.size).toBe(ROW_COUNT);
    const before = new Map(uiState.rowRenders);
    const settingsBefore = uiState.settingsCalls;
    const input = () => root!.root.findByType("TextInput" as never);

    await act(async () => { input().props.onChangeText("a"); });
    await act(async () => { input().props.onChangeText("ab"); });
    await act(async () => { input().props.onChangeText("abc"); });

    expect(input().props.value).toBe("abc");
    expect(uiState.settingsCalls).toBeGreaterThan(settingsBefore);
    expect(uiState.rowRenders).toEqual(before);
  });

  it("refreshes message rows when bookmarks change and when a new message arrives", async () => {
    await mountPane();
    expect(uiState.rowRenders.get("e1")).toBe(1);
    expect(uiState.rowBookmarks.get("e1")).toBeNull();

    uiState.values = {
      ...uiState.values,
      bookmarks: [{
        botId: "bot-1",
        hostId: "local",
        chatId: "agent-1",
        rowKey: "e1",
        role: "assistant",
        chatTitle: "Example Room · 主话题",
        messageAt: 1,
        createdAt: NOW,
      }],
    };
    await act(async () => { root!.update(<AppI18n><GroupChatPane {...props} /></AppI18n>); });
    expect(uiState.rowRenders.get("e1")).toBeGreaterThan(1);
    expect(uiState.rowBookmarks.get("e1")).toEqual(["e1"]);
    const totalAfterBookmark = [...uiState.rowRenders.values()].reduce((sum, count) => sum + count, 0);

    uiState.rows = [...uiState.rows, { key: "new-1", kind: "assistant", text: "new answer", timestamp: ROW_COUNT + 1, phase: "complete" }];
    uiState.entries = [{ key: "new-entry" }];
    await act(async () => { root!.update(<AppI18n><GroupChatPane {...props} /></AppI18n>); });
    expect(uiState.rowRenders.get("new-1")).toBe(1);
    expect(uiState.rowBookmarks.get("new-1")).toBeNull();
    expect([...uiState.rowRenders.values()].reduce((sum, count) => sum + count, 0)).toBeGreaterThan(totalAfterBookmark);
  });

  it("renders suggestions under the last assistant segment and keeps every row stable while typing", async () => {
    uiState.api = {} as never;
    uiState.rows = [
      { key: "u1", kind: "user", text: "question", timestamp: 1, clientMessageId: "u1" },
      { key: "a1", kind: "assistant", text: "first segment", timestamp: 2, turnId: "turn-1", phase: "complete" },
      { key: "a2", kind: "assistant", text: "final segment", timestamp: 3, turnId: "turn-1", phase: "complete" },
      { key: "n1", kind: "notification", level: "info", message: "note", timestamp: 4 },
    ] as never;
    await mountPane();
    expect(uiState.recommendationWatcher).toBeTruthy();
    await act(async () => {
      uiState.recommendationWatcher!({
        enabled: true,
        suggestion: {
          id: "suggestion-room-ui-1",
          agentId: "agent-1",
          turnId: "turn-1",
          replies: ["One", "Two", "Three"],
          expiresAt: Date.now() + 60_000,
        },
      });
    });
    const timelineOrder = () => root!.root.findAll((node) => (
      ((node.type as unknown) === "View" && typeof node.props?.testID === "string" && (node.props.testID.startsWith("pbc-room-row:") || node.props.testID === "recommended-replies"))
    )).map((node) => node.props.testID as string);
    expect(timelineOrder()).toEqual([
      "pbc-room-row:user:u1",
      "pbc-room-row:0:a1",
      "pbc-room-row:0:a2",
      "recommended-replies",
      "pbc-room-row:0:n1",
    ]);
    const before = new Map(uiState.rowRenders);
    const input = () => root!.root.findByType("TextInput" as never);
    await act(async () => { input().props.onChangeText("d"); });
    expect(root!.root.findAll((node) => (node.type as unknown) === "View" && node.props?.testID === "recommended-replies")).toHaveLength(1);
    expect(uiState.rowRenders).toEqual(before);
    await act(async () => { input().props.onChangeText("draft"); });
    await act(async () => { input().props.onChangeText(""); });
    expect(root!.root.findAll((node) => (node.type as unknown) === "View" && node.props?.testID === "recommended-replies")).toHaveLength(1);
    expect(uiState.rowRenders).toEqual(before);
  });
});

interface FixtureEntry {
  provider: string;
  item: Record<string, unknown>;
  turnId: string;
  timestamp: string;
  seqStart: number;
  seqEnd: number;
}

const streamEntry = (seq: number, at: number, item: Record<string, unknown>): FixtureEntry => ({
  provider: "claude",
  item,
  turnId: `turn-${seq}`,
  timestamp: new Date(Date.UTC(2026, 0, 1) + at * 1000).toISOString(),
  seqStart: seq,
  seqEnd: seq,
});

function conversationEntries(memberIndex: number, count = 96): FixtureEntry[] {
  return Array.from({ length: count }, (_, index) => {
    const seq = memberIndex * 1000 + index + 100;
    const at = index * 10 + memberIndex;
    if (index % 2 === 0) {
      return streamEntry(seq, at, {
        type: "user_message",
        text: `member-${memberIndex}-user-${index}`,
        clientMessageId: `client-${memberIndex}-${index}`,
        messageId: `message-${memberIndex}-${index}`,
      });
    }
    return streamEntry(seq, at, { type: "assistant_message", text: `member-${memberIndex}-assistant-${index}` });
  });
}

function multiMemberFixture(memberCount: number, entryCount = 96, runningFirst = true) {
  const memberBots = Array.from({ length: memberCount }, (_, index) => makeBot({ id: `bot-${index + 1}`, name: `Bot ${index + 1}` }));
  const memberThread: GroupChatThread = {
    id: "thread-1",
    title: "Main",
    members: memberBots.map((bot, index) => ({ botId: bot.id, agentId: `agent-${index + 1}` })),
    createdAt: NOW,
    updatedAt: NOW,
  };
  const memberRoom: GroupChat = {
    id: "room-1",
    name: "Example Room",
    groupId: null,
    members: memberBots.map((bot) => ({ botId: bot.id })),
    threads: [memberThread],
    createdAt: NOW,
    updatedAt: NOW,
  };
  const agentStates: Record<string, { entries: unknown[]; agent: Record<string, unknown> }> = {};
  for (let index = 0; index < memberCount; index++) {
    agentStates[`agent-${index + 1}`] = {
      entries: conversationEntries(index, entryCount),
      agent: { id: `agent-${index + 1}`, status: index === 0 && runningFirst ? "running" : "idle", pendingPermissions: [] },
    };
  }
  uiState.agentStates = agentStates;
  uiState.realBuildRows = true;
  return {
    memberBots,
    memberThread,
    memberRoom,
    baseProps: {
      ...props,
      groupChat: memberRoom,
      thread: memberThread,
      leadId: memberBots[0]!.id,
      bots: memberBots as readonly Bot[],
    },
  };
}

const clearMeasurement = () => {
  uiState.rowRenderLog.length = 0;
  uiState.rowRenders.clear();
  vi.mocked(buildRows).mockClear();
};

describe("multi-member room timeline reuse", () => {
  type PaneProps = Parameters<typeof GroupChatPane>[0];

  async function mountWith(baseProps: PaneProps, overrides: Partial<PaneProps> = {}) {
    const nextProps = { ...baseProps, ...overrides };
    await act(async () => { root = create(<AppI18n><GroupChatPane {...nextProps} /></AppI18n>); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    return nextProps;
  }

  async function rerenderWith(nextProps: PaneProps) {
    await act(async () => { root!.update(<AppI18n><GroupChatPane {...nextProps} /></AppI18n>); });
  }

  function updateAgent(botIndex: number, entries: unknown[], agentPatch?: Record<string, unknown>) {
    const agentId = `agent-${botIndex + 1}`;
    const current = uiState.agentStates![agentId]!;
    uiState.agentStates = {
      ...uiState.agentStates!,
      [agentId]: {
        ...current,
        entries,
        ...(agentPatch ? { agent: { ...current.agent, ...agentPatch } } : {}),
      },
    };
  }

  it("builds only the changed member while streaming and keeps typing at zero", async () => {
    const fixture = multiMemberFixture(5);
    await mountWith(fixture.baseProps);
    expect(vi.mocked(buildRows).mock.calls).toHaveLength(5);
    expect(vi.mocked(buildRows).mock.calls.every(([entries]) => (entries as unknown[]).length === 96)).toBe(true);
    expect(vi.mocked(buildRows).mock.calls.map(([, running]) => running)).toEqual([true, false, false, false, false]);
    expect(uiState.rowRenderLog).toHaveLength(480);

    let activeEntries = uiState.agentStates!["agent-1"]!.entries;
    for (let step = 1; step <= 3; step++) {
      const next = [...activeEntries];
      const last = next[next.length - 1] as { item: Record<string, unknown>; seqStart: number };
      next[next.length - 1] = { ...last, item: { ...last.item, text: `stream-${step}` } };
      activeEntries = next;
      clearMeasurement();
      updateAgent(0, next);
      await rerenderWith(fixture.baseProps);
      expect(vi.mocked(buildRows).mock.calls).toHaveLength(1);
      expect(vi.mocked(buildRows).mock.calls[0]![0]).toHaveLength(96);
      expect(vi.mocked(buildRows).mock.calls[0]![1]).toBe(true);
      expect(uiState.rowRenderLog).toEqual([
        { key: `e${last.seqStart}`, text: `stream-${step}`, botId: "bot-1", agentId: "agent-1" },
      ]);
    }

    clearMeasurement();
    for (let index = 1; index <= 8; index++) {
      await act(async () => {
        root!.root.findByType("TextInput" as never).props.onChangeText("x".repeat(index));
      });
    }
    expect(vi.mocked(buildRows)).not.toHaveBeenCalled();
    expect(uiState.rowRenderLog).toEqual([]);

    clearMeasurement();
    updateAgent(0, activeEntries, { status: "idle" });
    await rerenderWith(fixture.baseProps);
    expect(vi.mocked(buildRows).mock.calls).toHaveLength(1);
    expect(vi.mocked(buildRows).mock.calls[0]![1]).toBe(false);
    expect(uiState.rowRenderLog).toHaveLength(1);
    expect(uiState.rowRenderLog[0]!.key).toBe("e195");
  });

  it("refreshes cwd for the changed member and keeps the latest onOpenThread callback", async () => {
    const fixture = multiMemberFixture(5);
    const mountedProps = await mountWith(fixture.baseProps);
    const initialContext = uiState.rowContexts.get("e100") as { openTaskTopic?: (roomId: string, threadId: string) => void; cwd?: string };
    expect(initialContext.cwd).toBeUndefined();

    clearMeasurement();
    updateAgent(0, uiState.agentStates!["agent-1"]!.entries, { id: "agent-1", cwd: "/work/new" });
    await rerenderWith(mountedProps);
    expect(vi.mocked(buildRows)).not.toHaveBeenCalled();
    expect(uiState.rowRenderLog).toHaveLength(96);
    expect((uiState.rowContexts.get("e100") as { cwd?: string }).cwd).toBe("/work/new");
    expect((uiState.rowContexts.get("e195") as { cwd?: string }).cwd).toBe("/work/new");
    expect(uiState.rowRenderLog.some((entry) => entry.key.startsWith("e1") && entry.key.length > 4)).toBe(false);

    const onOpenThread = vi.fn();
    clearMeasurement();
    await rerenderWith({ ...mountedProps, onOpenThread });
    expect(vi.mocked(buildRows)).not.toHaveBeenCalled();
    expect(uiState.rowRenderLog).toEqual([]);
    initialContext.openTaskTopic?.("room-1", "thread-2");
    expect(onOpenThread).toHaveBeenCalledWith("thread-2");
    initialContext.openTaskTopic?.("other-room", "thread-3");
    expect(onOpenThread).toHaveBeenCalledTimes(1);
  });

  it("handles append, prepend and middle replacement without rebuilding untouched members", async () => {
    const fixture = multiMemberFixture(2, 8, false);
    const mountedProps = await mountWith(fixture.baseProps);
    let activeEntries = uiState.agentStates!["agent-1"]!.entries;

    clearMeasurement();
    activeEntries = [...activeEntries, streamEntry(108, 100, { type: "assistant_message", text: "appended" })];
    updateAgent(0, activeEntries);
    await rerenderWith(mountedProps);
    expect(vi.mocked(buildRows).mock.calls).toHaveLength(1);
    expect(uiState.rowRenderLog).toEqual([{ key: "e108", text: "appended", botId: "bot-1", agentId: "agent-1" }]);

    clearMeasurement();
    const replaced = [...activeEntries];
    const target = replaced[3] as { item: Record<string, unknown>; seqStart: number };
    replaced[3] = { ...target, item: { ...target.item, text: "middle replaced" } };
    activeEntries = replaced;
    updateAgent(0, activeEntries);
    await rerenderWith(mountedProps);
    expect(vi.mocked(buildRows).mock.calls).toHaveLength(1);
    expect(uiState.rowRenderLog).toHaveLength(1);
    expect(uiState.rowRenderLog[0]).toMatchObject({ key: `e${target.seqStart}`, text: "middle replaced" });

    clearMeasurement();
    activeEntries = [
      streamEntry(98, -20, { type: "user_message", text: "prepend-1", clientMessageId: "pre-1" }),
      streamEntry(99, -10, { type: "user_message", text: "prepend-2", clientMessageId: "pre-2" }),
      ...activeEntries,
    ];
    updateAgent(0, activeEntries);
    await rerenderWith(mountedProps);
    expect(vi.mocked(buildRows).mock.calls).toHaveLength(1);
    expect(uiState.rowRenderLog.map((entry) => entry.key).sort()).toEqual(["e98", "e99"]);
    expect(uiState.rowRenderLog.map((entry) => entry.text).sort()).toEqual(["prepend-1", "prepend-2"]);
  });

  it("does not mix same row keys across members and dedupes broadcasts", async () => {
    const fixture = multiMemberFixture(2, 0);
    const shared = (memberIndex: number, at: number) => ({
      provider: "claude",
      item: {
        type: "user_message",
        text: "shared broadcast",
        clientMessageId: "broadcast-1",
        messageId: "broadcast-1",
      },
      turnId: `broadcast-${memberIndex}`,
      timestamp: new Date(Date.UTC(2026, 0, 1) + at * 1000).toISOString(),
      seqStart: 200,
      seqEnd: 200,
    });
    uiState.agentStates = {
      "agent-1": {
        entries: [
          shared(0, 1),
          streamEntry(201, 2, { type: "assistant_message", text: "A answer" }),
          streamEntry(202, 3, { type: "user_message", text: "A only", clientMessageId: "a-only" }),
        ],
        agent: { id: "agent-1", status: "idle", pendingPermissions: [] },
      },
      "agent-2": {
        entries: [
          shared(1, 1),
          streamEntry(201, 4, { type: "assistant_message", text: "B answer" }),
          streamEntry(202, 5, { type: "user_message", text: "B only", clientMessageId: "b-only" }),
        ],
        agent: { id: "agent-2", status: "idle", pendingPermissions: [] },
      },
    };
    const mountedProps = await mountWith(fixture.baseProps);
    expect(uiState.rowRenderLog).toHaveLength(5);
    expect(uiState.rowRenderLog.filter((entry) => entry.text === "shared broadcast")).toHaveLength(1);

    clearMeasurement();
    updateAgent(1, [uiState.agentStates!["agent-2"]!.entries[0]!, uiState.agentStates!["agent-2"]!.entries[1]!, uiState.agentStates!["agent-2"]!.entries[2]!].map((entry, index) =>
      index === 1 ? { ...(entry as object), item: { type: "assistant_message", text: "B updated" } } : entry));
    await rerenderWith(mountedProps);
    expect(vi.mocked(buildRows).mock.calls).toHaveLength(1);
    expect(uiState.rowRenderLog).toEqual([{ key: "e201", text: "B updated", botId: "bot-2", agentId: "agent-2" }]);
  });

  it("reuses unchanged task-run and interaction cards but refreshes their changed fields", async () => {
    const fixture = multiMemberFixture(2, 4);
    const taskCard = {
      taskId: "task-1", title: "Task card", roomId: "room-1", threadId: "thread-1",
      botId: "bot-1", agentId: "agent-1", state: "finished", taskStatus: "doing",
      result: "initial", error: null, note: null,
    };
    const interaction = InteractionSchema.parse({
      id: `i-${"a".repeat(24)}`,
      botId: "bot-1",
      agentId: "agent-1",
      spec: {
        kind: "choice",
        title: "Choose",
        description: "",
        options: [{ id: "one", label: "One" }, { id: "two", label: "Two" }],
        multiple: false,
        submitLabel: "Send",
      },
      status: "pending",
      response: null,
      createdAt: NOW,
      resolvedAt: null,
      error: null,
    });
    const choiceSpec = interaction.spec as Extract<typeof interaction.spec, { kind: "choice" }>;
    const pluginEntry = (seq: number, at: number, item: Record<string, unknown>) => streamEntry(seq, at, { type: "plugin", pluginId: "paseo-bot-chat", version: 1, ...item });
    const baseEntries = [
      ...conversationEntries(0, 4),
      pluginEntry(110, 3.5, { id: "task-run:1", kind: "room-task-run", data: taskCard }),
      pluginEntry(111, 3.7, { id: "interaction:1", kind: "interaction", data: interaction }),
    ].sort((left, right) => Date.parse(left.timestamp) - Date.parse(right.timestamp));
    uiState.agentStates = {
      "agent-1": { entries: baseEntries, agent: { id: "agent-1", status: "running", pendingPermissions: [] } },
      "agent-2": { entries: conversationEntries(1, 4), agent: { id: "agent-2", status: "idle", pendingPermissions: [] } },
    };
    const mountedProps = await mountWith(fixture.baseProps);

    let activeEntries = baseEntries;
    for (let step = 1; step <= 2; step++) {
      const next = [...activeEntries];
      const last = next.at(-1) as FixtureEntry;
      next[next.length - 1] = { ...last, item: { ...last.item, text: `tail-${step}` } };
      activeEntries = next;
      clearMeasurement();
      updateAgent(0, next);
      await rerenderWith(mountedProps);
      expect(vi.mocked(buildRows).mock.calls).toHaveLength(1);
      expect(uiState.rowRenderLog).toEqual([{ key: `e${last.seqStart}`, text: `tail-${step}`, botId: "bot-1", agentId: "agent-1" }]);
    }

    const taskIndex = activeEntries.findIndex((entry) => (entry as { item: { kind?: string } }).item.kind === "room-task-run");
    const changedTask = [...activeEntries];
    const taskEntry = activeEntries[taskIndex] as FixtureEntry;
    changedTask[taskIndex] = {
      ...taskEntry,
      item: {
        ...taskEntry.item,
        data: { ...taskCard, result: "updated" },
      },
    };
    activeEntries = changedTask;
    clearMeasurement();
    updateAgent(0, changedTask);
    await rerenderWith(mountedProps);
    expect(uiState.rowRenderLog).toHaveLength(1);
    expect(uiState.rowRenderLog[0]!.key).toBe("plugin:task-run:1");

    const interactionIndex = activeEntries.findIndex((entry) => (entry as { item: { kind?: string } }).item.kind === "interaction");
    const changedInteraction = [...activeEntries];
    const interactionEntry = changedInteraction[interactionIndex] as FixtureEntry;
    const updatedInteraction = {
      ...interaction,
      spec: { ...choiceSpec, options: [{ ...choiceSpec.options[0]!, label: "One updated" }, choiceSpec.options[1]!] },
    };
    changedInteraction[interactionIndex] = {
      ...interactionEntry,
      item: { ...interactionEntry.item, data: updatedInteraction },
    };
    activeEntries = changedInteraction;
    clearMeasurement();
    updateAgent(0, changedInteraction);
    await rerenderWith(mountedProps);
    expect(uiState.rowRenderLog).toHaveLength(1);
    expect(uiState.rowRenderLog[0]!.key).toBe(`interaction:${interaction.id}`);

    const answered = [...activeEntries];
    const answeredEntry = activeEntries[interactionIndex] as FixtureEntry;
    answered[interactionIndex] = {
      ...answeredEntry,
      item: {
        ...answeredEntry.item,
        data: { ...updatedInteraction, status: "answered", response: { action: "one", values: {}, selected: ["one"], text: "" } },
      },
    };
    clearMeasurement();
    updateAgent(0, answered);
    await rerenderWith(mountedProps);
    expect(uiState.rowRenderLog).toHaveLength(1);
    expect(uiState.rowRenderLog[0]!.key).toBe(`interaction:${interaction.id}`);
  });

  it("keeps bookmark and quote callbacks bound to the row owner and row key", async () => {
    const fixture = multiMemberFixture(1, 0);
    uiState.agentStates = {
      "agent-1": {
        entries: [{ key: "entry" }],
        agent: { id: "agent-1", status: "idle", pendingPermissions: [] },
      },
    };
    uiState.realBuildRows = false;
    uiState.rows = [
      { key: "e1", kind: "user", text: "hello", timestamp: 1, clientMessageId: "m1" },
      { key: "e2", kind: "assistant", text: "answer", timestamp: 2, phase: "complete" },
    ];
    await mountWith(fixture.baseProps);
    const userContext = uiState.rowContexts.get("e1") as {
      bookmarkMessage?: (row: { kind: "user"; text: string; timestamp: number }, save: boolean) => void;
      quoteMessage?: (row: { kind: "assistant"; text: string; timestamp: number }) => void;
    };
    const assistantContext = uiState.rowContexts.get("e2") as typeof userContext;

    await act(async () => {
      userContext.bookmarkMessage?.({ kind: "user", text: "hello", timestamp: 1 }, true);
      await Promise.resolve();
    });
    expect(uiState.lastCommitted?.bookmarks).toEqual([
      expect.objectContaining({
        botId: "bot-1",
        hostId: "local",
        chatId: "agent-1",
        rowKey: "e1",
        role: "user",
        chatTitle: "Example Room · Main",
        messageAt: 1,
      }),
    ]);

    await act(async () => {
      assistantContext.quoteMessage?.({ kind: "assistant", text: "answer", timestamp: 2 });
      await Promise.resolve();
    });
    expect(root!.root.findByType(QuotePreview).props.quoted).toMatchObject({
      text: "answer",
      role: "assistant",
      botId: "bot-1",
    });
  });
});
