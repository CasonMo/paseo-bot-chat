import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GroupChatPane } from "../client/GroupChatPane";
import { AppI18n } from "../client/i18n";
import { buildRows } from "../client/chat/stream/model";
import { clearGroupQueue, enqueueGroupMessage, readGroupQueuedMessages, takeGroupQueuedMessage } from "../client/chat/group-queue";
import { clearPendingRoomDispatches } from "../client/chat/pending-dispatch";
import { BOT_LABEL, GROUP_CHAT_LABEL, GROUP_THREAD_LABEL, type Bot, type GroupChat, type GroupChatThread } from "../shared/bot";
import { makeBot } from "./helpers";

const uiState = vi.hoisted(() => ({
  api: null as unknown, running: false, busyAgents: [] as string[], unknownAgents: [] as string[], errorAgents: [] as string[],
  retry: vi.fn(), hasOlder: false, loadingOlder: false, loadOlder: vi.fn(), scrollToEnd: vi.fn(), scrollTo: vi.fn(),
  loadingOlderAgents: [] as string[],
  entries: [] as unknown[],
  roomAnchor: null as { key: string; offset: number } | null, rowOffset: null as number | null, scrollBy: [] as number[],
  windowHeight: 880,
  measure: vi.fn((_source: unknown, _text: string, _width: number, _fontSize: number): number | null => null),
}));
const draftStore = vi.hoisted(() => ({ get: () => null, set: () => {}, load: async () => {}, subscribe: () => () => {}, flush: async () => {} }));
const hydratedKeys = vi.hoisted(() => new Set<string>());

vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: () => vi.fn(async () => ({ ok: true })),
  useSubscription: (_contract: unknown, input: unknown, onEvent: (event: { items: unknown[] }) => void) => {
    if (input && typeof input === "object" && "key" in input) {
      const key = String((input as { key: string }).key);
      if (!hydratedKeys.has(key)) {
        hydratedKeys.add(key);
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
      React.useImperativeHandle(ref, () => ({ scrollToEnd: uiState.scrollToEnd, scrollTo: uiState.scrollTo }));
      return React.createElement("ScrollView", props);
    }),
  };
});
vi.mock("react-native", () => ({
  Platform: { OS: "web", select: (options: Record<string, unknown>) => options.web ?? options.default },
  Pressable: "Pressable", Text: "Text", View: "View",
  useWindowDimensions: () => ({ width: 1200, height: uiState.windowHeight }),
}));
vi.mock("../client/data", () => ({ useBotHost: () => ({ api: uiState.api as never, key: "local", label: "Mac", isLocal: true, online: true }) }));
vi.mock("../client/useChat", () => ({
  useChat: (_api: unknown, agentId: string | null) => {
    const unknown = !!agentId && uiState.unknownAgents.includes(agentId);
    const running = uiState.running || (!!agentId && uiState.busyAgents.includes(agentId));
    return { entries: uiState.entries, agent: unknown ? null : { status: running ? "running" : "idle", pendingPermissions: [] }, loading: false, error: agentId && uiState.errorAgents.includes(agentId) ? "offline" : null, hasOlder: uiState.hasOlder, loadingOlder: uiState.loadingOlder || (!!agentId && uiState.loadingOlderAgents.includes(agentId)), retrying: false, loadOlder: uiState.loadOlder, retry: uiState.retry };
  },
}));
vi.mock("../client/useBotSettings", () => ({ useBotSettings: () => ({ settings: { status: "loading" }, commit: vi.fn() }) }));
vi.mock("../client/chat/composer/drafts", () => ({ useDraftStore: () => draftStore }));
vi.mock("../client/chat/stream/model", () => ({ buildRows: vi.fn(() => []) }));
vi.mock("../client/chat/stream/rows", () => ({ RowContent: "RowContent", RowFrame: "RowFrame", RowActions: "RowActions" }));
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
  createTextMeasurer: () => ({ measure: uiState.measure, dispose: vi.fn() }),
  anchorWebList: () => uiState.roomAnchor,
  webListRowOffset: () => uiState.rowOffset,
  scrollWebListBy: (_list: unknown, delta: number) => { uiState.scrollBy.push(delta); return true; },
}));
vi.mock("../shared/rpc", () => ({ ensureBotHomeRpc: {}, mountRpc: {}, systemPromptRpc: {}, setAgentModeRpc: {}, uploadRpc: {}, groupTasksRpc: {}, chatQueuePutRpc: {}, chatQueueWatchRpc: {} }));
vi.mock("../shared/chat", () => ({ startBotChat: vi.fn() }));
vi.mock("../shared/uuid", () => ({ newUuid: () => "agent-1" }));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: ReactTestRenderer | undefined;
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  vi.mocked(buildRows).mockReturnValue([]);
  uiState.api = null;
  uiState.running = false;
  uiState.busyAgents = [];
  uiState.unknownAgents = [];
  uiState.errorAgents = [];
  uiState.retry.mockReset();
  uiState.hasOlder = false;
  uiState.loadingOlder = false;
  uiState.loadingOlderAgents = [];
  uiState.loadOlder.mockReset();
  uiState.scrollToEnd.mockReset();
  uiState.scrollTo.mockReset();
  uiState.entries = [];
  uiState.roomAnchor = null;
  uiState.rowOffset = null;
  uiState.scrollBy = [];
  uiState.windowHeight = 880;
  uiState.measure.mockReset();
  hydratedKeys.clear();
  clearGroupQueue("room-1:thread-1");
  clearPendingRoomDispatches("local:room-1:thread-1");
});

const me = makeBot({ id: "bot-1", name: "Alice" });
const tester = makeBot({ id: "bot-2", name: "Tester" });
const thread: GroupChatThread = {
  id: "thread-1",
  title: "主话题",
  members: [
    { botId: me.id, agentId: null },
    { botId: tester.id, agentId: null },
  ],
  createdAt: "2026-12-02T00:00:00.000Z",
  updatedAt: "2026-12-02T00:00:00.000Z",
};
const chat: GroupChat = {
  id: "room-1",
  name: "Example Team 群聊",
  groupId: null,
  members: [{ botId: me.id }, { botId: tester.id }],
  threads: [thread],
  createdAt: "2026-12-02T00:00:00.000Z",
  updatedAt: "2026-12-02T00:00:00.000Z",
};

describe("group chat pane", () => {
  it("shows a retry for each member whose timeline failed", async () => {
    uiState.errorAgents = ["agent-1"];
    const active = { ...thread, members: [{ botId: me.id, agentId: "agent-1" }, { botId: tester.id, agentId: null }] };
    const props = { colors: {} as never, layout: { compact: false, platform: "web" as const }, groupChat: chat, thread: active, bots: [me, tester] as readonly Bot[], library: { skills: [], mcpServers: [] }, localHost: { id: "local", label: "Mac" }, bottomInset: 0, onThreads: vi.fn() };
    await act(async () => { root = create(<AppI18n><GroupChatPane {...props} /></AppI18n>); });
    const retry = root!.root.findByProps({ accessibilityLabel: "重试 Alice 的聊天同步" });
    await act(async () => { retry.props.onPress(); });
    expect(uiState.retry).toHaveBeenCalledTimes(1);
  });
  it("renders the room and its bots before the first message", async () => {
    const props = {
      colors: {} as never,
      layout: { compact: false, platform: "web" as const },
      groupChat: chat,
      thread,
      bots: [me, tester] as readonly Bot[],
      library: { skills: [], mcpServers: [] },
      localHost: { id: "local", label: "Mac" },
      bottomInset: 0,
      onThreads: vi.fn(),
    };
    await act(async () => {
      root = create(<AppI18n><GroupChatPane {...props} /></AppI18n>);
    });
    const text = root!.root.findAllByType("Text" as never).map((node) => node.props.children).flat().join(" ");
    expect(text).toContain("Example Team 群聊");
    expect(text).toContain("Alice、Tester");
    expect(root!.root.findByType("TextInput" as never).props.placeholder).toBe("发消息给群聊（@everyone 全员）…");
    const input = root!.root.findByType("TextInput" as never);
    await act(async () => { input.props.onChangeText("@"); });
    const mentions = root!.root.findAllByType("Text" as never).map((node) => node.props.children).flat().join(" ");
    expect(mentions).toContain("@everyone");
    expect(mentions).toContain("@Alice");
    expect(mentions).toContain("@Tester");
  });

  it("folds a bot's tool calls until the process is expanded", async () => {
    vi.mocked(buildRows).mockReturnValue([
      { key: "tool-1", kind: "tool", name: "Read", status: "completed", error: null, detail: { type: "unknown", input: null, output: null }, timestamp: 2 },
      { key: "answer-1", kind: "assistant", text: "done", phase: "complete", timestamp: 3 },
    ] as never);
    const active = { ...thread, members: [{ botId: me.id, agentId: "agent-1" }, { botId: tester.id, agentId: null }] };
    const props = {
      colors: {} as never,
      layout: { compact: false, platform: "web" as const },
      groupChat: chat,
      thread: active,
      bots: [me, tester] as readonly Bot[],
      library: { skills: [], mcpServers: [] },
      localHost: { id: "local", label: "Mac" },
      bottomInset: 0,
      onThreads: vi.fn(),
    };
    await act(async () => {
      root = create(<AppI18n><GroupChatPane {...props} /></AppI18n>);
    });
    const text = root!.root.findAllByType("Text" as never).map((node) => node.props.children).flat().join(" ");
    expect(text).toContain("执行过程");
    expect(root!.root.findAllByType("RowContent" as never)).toHaveLength(1);
    const toggle = root!.root.findByProps({ accessibilityLabel: "展开 Alice 的执行过程" });
    await act(async () => toggle.props.onPress());
    expect(root!.root.findAllByType("RowContent" as never)).toHaveLength(2);
  });

  it("shows a proposal card outside the folded process", async () => {
    vi.mocked(buildRows).mockReturnValue([
      { key: "tool-1", kind: "tool", name: "mcp__bots__propose_changes", status: "completed", error: null, detail: { type: "unknown", input: null, output: "Proposal p-abcdefabcd: the user sees the setup changes as a card in this chat and decides whether to save it." }, timestamp: 2 },
      { key: "answer-1", kind: "assistant", text: "出卡片了", phase: "complete", timestamp: 3 },
    ] as never);
    const active = { ...thread, members: [{ botId: me.id, agentId: "agent-1" }, { botId: tester.id, agentId: null }] };
    const props = {
      colors: {} as never,
      layout: { compact: false, platform: "web" as const },
      groupChat: chat,
      thread: active,
      bots: [me, tester] as readonly Bot[],
      library: { skills: [], mcpServers: [] },
      localHost: { id: "local", label: "Mac" },
      bottomInset: 0,
      onThreads: vi.fn(),
    };
    await act(async () => {
      root = create(<AppI18n><GroupChatPane {...props} /></AppI18n>);
    });
    const text = root!.root.findAllByType("Text" as never).map((node) => node.props.children).flat().join(" ");
    expect(text).not.toContain("执行过程");
    expect(root!.root.findAllByType("RowContent" as never)).toHaveLength(2);
  });

  it("folds each bot turn separately", async () => {
    vi.mocked(buildRows).mockReturnValue([
      { key: "tool-1", kind: "tool", name: "Read", status: "completed", error: null, detail: { type: "unknown", input: null, output: null }, timestamp: 1, turnId: "turn-1" },
      { key: "answer-1", kind: "assistant", text: "first", phase: "complete", timestamp: 2, turnId: "turn-1" },
      { key: "tool-2", kind: "tool", name: "Read", status: "completed", error: null, detail: { type: "unknown", input: null, output: null }, timestamp: 3, turnId: "turn-2" },
      { key: "answer-2", kind: "assistant", text: "second", phase: "complete", timestamp: 4, turnId: "turn-2" },
    ] as never);
    const active = { ...thread, members: [{ botId: me.id, agentId: "agent-1" }, { botId: tester.id, agentId: null }] };
    const props = {
      colors: {} as never,
      layout: { compact: false, platform: "web" as const },
      groupChat: chat,
      thread: active,
      bots: [me, tester] as readonly Bot[],
      library: { skills: [], mcpServers: [] },
      localHost: { id: "local", label: "Mac" },
      bottomInset: 0,
      onThreads: vi.fn(),
    };
    await act(async () => {
      root = create(<AppI18n><GroupChatPane {...props} /></AppI18n>);
    });
    expect(root!.root.findAllByProps({ accessibilityLabel: "展开 Alice 的执行过程" })).toHaveLength(2);
    expect(root!.root.findAllByType("RowContent" as never)).toHaveLength(2);
    await act(async () => root!.root.findAllByProps({ accessibilityLabel: "展开 Alice 的执行过程" })[0]!.props.onPress());
    expect(root!.root.findAllByType("RowContent" as never)).toHaveLength(3);
  });

  it("loads older pages when the first page doesn't fill the viewport", async () => {
    uiState.hasOlder = true;
    const active = { ...thread, members: [{ botId: me.id, agentId: "agent-1" }] };
    const props = {
      colors: {} as never,
      layout: { compact: false, platform: "web" as const },
      groupChat: chat,
      thread: active,
      bots: [me, tester] as readonly Bot[],
      library: { skills: [], mcpServers: [] },
      localHost: { id: "local", label: "Mac" },
      bottomInset: 0,
      onThreads: vi.fn(),
    };
    await act(async () => {
      root = create(<AppI18n><GroupChatPane {...props} /></AppI18n>);
    });
    const scroll = root!.root.findByType("ScrollView" as never);
    await act(async () => {
      scroll.props.onLayout({ nativeEvent: { layout: { height: 600 } } });
      scroll.props.onContentSizeChange(800, 200);
    });
    expect(uiState.loadOlder).toHaveBeenCalled();
  });

  it("shows the scroll-to-bottom button after scrolling away", async () => {
    vi.mocked(buildRows).mockReturnValue([
      { key: "answer-1", kind: "assistant", text: "done", phase: "complete", timestamp: 1 },
    ] as never);
    const active = { ...thread, members: [{ botId: me.id, agentId: "agent-1" }] };
    const props = {
      colors: {} as never,
      layout: { compact: false, platform: "web" as const },
      groupChat: chat,
      thread: active,
      bots: [me, tester] as readonly Bot[],
      library: { skills: [], mcpServers: [] },
      localHost: { id: "local", label: "Mac" },
      bottomInset: 0,
      onThreads: vi.fn(),
    };
    await act(async () => {
      root = create(<AppI18n><GroupChatPane {...props} /></AppI18n>);
    });
    const scroll = root!.root.findByType("ScrollView" as never);
    await act(async () => {
      scroll.props.onScrollBeginDrag();
      scroll.props.onScroll({ nativeEvent: { contentOffset: { y: 0 }, contentSize: { height: 1000 }, layoutMeasurement: { height: 500 } } });
    });
    expect(root!.root.findByType("ScrollToBottomButton" as never).props.visible).toBe(true);
  });

  it("follows the latest message while the first page lays out", async () => {
    vi.mocked(buildRows).mockReturnValue([
      { key: "answer-1", kind: "assistant", text: "done", phase: "complete", timestamp: 1 },
    ] as never);
    const active = { ...thread, members: [{ botId: me.id, agentId: "agent-1" }] };
    const props = {
      colors: {} as never,
      layout: { compact: false, platform: "web" as const },
      groupChat: chat,
      thread: active,
      bots: [me, tester] as readonly Bot[],
      library: { skills: [], mcpServers: [] },
      localHost: { id: "local", label: "Mac" },
      bottomInset: 0,
      onThreads: vi.fn(),
    };
    await act(async () => {
      root = create(<AppI18n><GroupChatPane {...props} /></AppI18n>);
    });
    const scroll = root!.root.findByType("ScrollView" as never);
    await act(async () => {
      scroll.props.onLayout({ nativeEvent: { layout: { height: 500 } } });
      scroll.props.onScroll({ nativeEvent: { contentOffset: { y: 0 }, contentSize: { height: 1200 }, layoutMeasurement: { height: 500 } } });
      scroll.props.onContentSizeChange(800, 1200);
    });
    expect(uiState.scrollToEnd).toHaveBeenCalled();
  });

  it("restores the room reading row by key when older history lands and new messages append", async () => {
    uiState.hasOlder = true;
    vi.mocked(buildRows).mockReturnValue([
      { key: "answer-1", kind: "assistant", text: "done", phase: "complete", timestamp: 1 },
      { key: "answer-2", kind: "assistant", text: "more", phase: "complete", timestamp: 2 },
    ] as never);
    const active = { ...thread, members: [{ botId: me.id, agentId: "agent-1" }] };
    const props = {
      colors: {} as never,
      layout: { compact: false, platform: "web" as const },
      groupChat: chat,
      thread: active,
      bots: [me, tester] as readonly Bot[],
      library: { skills: [], mcpServers: [] },
      localHost: { id: "local", label: "Mac" },
      bottomInset: 0,
      onThreads: vi.fn(),
    };
    await act(async () => {
      root = create(<AppI18n><GroupChatPane {...props} /></AppI18n>);
    });
    const scroll = root!.root.findByType("ScrollView" as never);
    uiState.roomAnchor = { key: "answer-1", offset: -20 };
    await act(async () => {
      scroll.props.onScrollBeginDrag();
      scroll.props.onScroll({ nativeEvent: { contentOffset: { y: 300 }, contentSize: { height: 1000 }, layoutMeasurement: { height: 500 } } });
    });
    expect(uiState.loadOlder).not.toHaveBeenCalled();
    // An older page prepends above the reading row: it moves 400px down.
    uiState.rowOffset = 380;
    await act(async () => { scroll.props.onContentSizeChange(800, 1400); });
    expect(uiState.scrollBy).toEqual([400]);
    expect(uiState.scrollToEnd).not.toHaveBeenCalled();
    // After the restore the row is back at the same viewport offset; appends below don't move it.
    uiState.rowOffset = -20;
    await act(async () => { scroll.props.onContentSizeChange(800, 1500); });
    expect(uiState.scrollBy).toEqual([400]);
    expect(uiState.scrollToEnd).not.toHaveBeenCalled();
  });

  it("loads older room history only on an upward gesture near the top", async () => {
    uiState.hasOlder = true;
    vi.mocked(buildRows).mockReturnValue([
      { key: "answer-1", kind: "assistant", text: "done", phase: "complete", timestamp: 1 },
    ] as never);
    const active = { ...thread, members: [{ botId: me.id, agentId: "agent-1" }] };
    const props = {
      colors: {} as never,
      layout: { compact: false, platform: "web" as const },
      groupChat: chat,
      thread: active,
      bots: [me, tester] as readonly Bot[],
      library: { skills: [], mcpServers: [] },
      localHost: { id: "local", label: "Mac" },
      bottomInset: 0,
      onThreads: vi.fn(),
    };
    await act(async () => {
      root = create(<AppI18n><GroupChatPane {...props} /></AppI18n>);
    });
    const scroll = root!.root.findByType("ScrollView" as never);
    const surface = root!.root.findAllByType("View" as never).find((node) => typeof node.props.onWheel === "function")!;
    await act(async () => { scroll.props.onContentSizeChange(800, 1200); });
    expect(uiState.loadOlder).not.toHaveBeenCalled();
    await act(async () => {
      scroll.props.onScroll({ nativeEvent: { contentOffset: { y: 40 }, contentSize: { height: 2000 }, layoutMeasurement: { height: 500 } } });
    });
    await act(async () => {
      surface.props.onWheel({ deltaY: 40 });
      scroll.props.onScroll({ nativeEvent: { contentOffset: { y: 40 }, contentSize: { height: 2000 }, layoutMeasurement: { height: 500 } } });
    });
    expect(uiState.loadOlder).not.toHaveBeenCalled();
    await act(async () => {
      surface.props.onWheel({ deltaY: -40 });
      scroll.props.onScroll({ nativeEvent: { contentOffset: { y: 0 }, contentSize: { height: 2000 }, layoutMeasurement: { height: 500 } } });
    });
    expect(uiState.loadOlder).toHaveBeenCalledOnce();
  });

  it("keeps updating the room reading anchor during pointer-up momentum", async () => {
    uiState.roomAnchor = { key: "answer-1", offset: -20 };
    uiState.rowOffset = 380;
    uiState.scrollBy = [];
    vi.mocked(buildRows).mockReturnValue([
      { key: "answer-1", kind: "assistant", text: "done", phase: "complete", timestamp: 1 },
    ] as never);
    const active = { ...thread, members: [{ botId: me.id, agentId: "agent-1" }] };
    const props = {
      colors: {} as never,
      layout: { compact: false, platform: "web" as const },
      groupChat: chat,
      thread: active,
      bots: [me, tester] as readonly Bot[],
      library: { skills: [], mcpServers: [] },
      localHost: { id: "local", label: "Mac" },
      bottomInset: 0,
      onThreads: vi.fn(),
    };
    await act(async () => { root = create(<AppI18n><GroupChatPane {...props} /></AppI18n>); });
    const scroll = root!.root.findByType("ScrollView" as never);
    const surface = root!.root.findAllByType("View" as never).find((node) => typeof node.props.onPointerDown === "function")!;
    await act(async () => { scroll.props.onContentSizeChange(800, 1000); });
    await act(async () => {
      surface.props.onPointerDown();
      surface.props.onPointerUp();
      scroll.props.onScroll({ nativeEvent: { contentOffset: { y: 300 }, contentSize: { height: 1000 }, layoutMeasurement: { height: 500 } } });
    });
    expect(root!.root.findByType("ScrollToBottomButton" as never).props.visible).toBe(true);
    await act(async () => { scroll.props.onContentSizeChange(800, 1400); });
    expect(uiState.scrollBy).toEqual([400]);
  });

  it("sends on Enter, keeps Shift+Enter and IME Enter from sending, and routes a message with no @ to the lead", async () => {
    const send = vi.fn(async (_prompt: string, _options: unknown) => undefined);
    uiState.api = { agents: { ref: () => ({ send }) } };
    const active = { ...thread, members: [{ botId: me.id, agentId: "agent-1" }, { botId: tester.id, agentId: "agent-2" }] };
    const props = {
      colors: {} as never,
      layout: { compact: false, platform: "web" as const },
      groupChat: { ...chat, threads: [active] },
      thread: active,
      leadId: me.id,
      bots: [me, tester] as readonly Bot[],
      library: { skills: [], mcpServers: [] },
      localHost: { id: "local", label: "Mac" },
      bottomInset: 0,
      onThreads: vi.fn(),
    };
    await act(async () => {
      root = create(<AppI18n><GroupChatPane {...props} /></AppI18n>);
    });
    const type = async (text: string) => {
      await act(async () => root!.root.findByType("TextInput" as never).props.onChangeText(text));
    };
    const press = async (nativeEvent: Record<string, unknown>) => {
      const preventDefault = vi.fn();
      await act(async () => root!.root.findByType("TextInput" as never).props.onKeyPress({ nativeEvent, preventDefault }));
      return preventDefault;
    };
    await type("帮我看一下");
    await press({ key: "Enter", shiftKey: true });
    await press({ key: "Enter", isComposing: true });
    expect(send).not.toHaveBeenCalled();
    const preventDefault = await press({ key: "Enter" });
    expect(preventDefault).toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0]).toContain("你是主智能体");
  });

  it("queues on Enter while the bots are running", async () => {
    uiState.running = true;
    const send = vi.fn(async (_prompt: string, _options: unknown) => undefined);
    uiState.api = { agents: { ref: () => ({ send }) } };
    const active = { ...thread, members: [{ botId: me.id, agentId: "agent-1" }, { botId: tester.id, agentId: "agent-2" }] };
    const props = {
      colors: {} as never,
      layout: { compact: false, platform: "web" as const },
      groupChat: { ...chat, threads: [active] },
      thread: active,
      leadId: me.id,
      bots: [me, tester] as readonly Bot[],
      library: { skills: [], mcpServers: [] },
      localHost: { id: "local", label: "Mac" },
      bottomInset: 0,
      onThreads: vi.fn(),
    };
    await act(async () => {
      root = create(<AppI18n><GroupChatPane {...props} /></AppI18n>);
    });
    const type = async (text: string) => {
      await act(async () => root!.root.findByType("TextInput" as never).props.onChangeText(text));
    };
    const press = async (nativeEvent: Record<string, unknown>) => {
      const preventDefault = vi.fn();
      await act(async () => root!.root.findByType("TextInput" as never).props.onKeyPress({ nativeEvent, preventDefault }));
      return preventDefault;
    };
    await type("第一条排队");
    expect(await press({ key: "Enter" })).toHaveBeenCalled();
    await type("第二条排队");
    await press({ key: "Enter" });
    expect(send).not.toHaveBeenCalled();
    const text = root!.root.findAllByType("Text" as never).map((node) => node.props.children).flat().join(" ");
    expect(text).toContain("第一条排队");
    expect(text).toContain("第二条排队");
  });

  it("sends a room steer only after the explicit confirmation dialog", async () => {
    uiState.running = true;
    const send = vi.fn(async (_prompt: string, _options: unknown) => undefined);
    uiState.api = { agents: { ref: () => ({ send }) } };
    const active = { ...thread, members: [{ botId: me.id, agentId: "agent-1" }, { botId: tester.id, agentId: "agent-2" }] };
    const props = {
      colors: {} as never,
      layout: { compact: false, platform: "web" as const },
      groupChat: { ...chat, threads: [active] },
      thread: active,
      leadId: me.id,
      bots: [me, tester] as readonly Bot[],
      library: { skills: [], mcpServers: [] },
      localHost: { id: "local", label: "Mac" },
      bottomInset: 0,
      onThreads: vi.fn(),
    };
    await act(async () => {
      root = create(<AppI18n><GroupChatPane {...props} /></AppI18n>);
    });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    await act(async () => root!.root.findByType("TextInput" as never).props.onChangeText("第一条引导"));
    await act(async () => root!.root.findByType("TextInput" as never).props.onKeyPress({ nativeEvent: { key: "Enter" }, preventDefault: vi.fn() }));
    await act(async () => root!.root.findByType("TextInput" as never).props.onChangeText("第二条保留"));
    await act(async () => root!.root.findByType("TextInput" as never).props.onKeyPress({ nativeEvent: { key: "Enter" }, preventDefault: vi.fn() }));
    expect(send).not.toHaveBeenCalled();
    const steer = root!.root.findAll((node) => node.props.accessibilityLabel === "引导这条排队消息")[1]!;
    await act(async () => steer!.props.onPress());
    expect(send).not.toHaveBeenCalled();
    const text = root!.root.findAllByType("Text" as never).map((node) => node.props.children).flat().join(" ");
    expect(text).toContain("替换当前轮次");
    expect(text).toContain("权限");
    expect(text).toContain("立即引导");
    expect(text).toContain("保留排队");
    const cancel = root!.root.findAll((node) => node.props.accessibilityLabel === "保留排队")[0];
    await act(async () => cancel!.props.onPress());
    expect(readGroupQueuedMessages("room-1:thread-1").map((entry) => entry.text)).toEqual(["第一条引导", "第二条保留"]);
    const steerAgain = root!.root.findAll((node) => node.props.accessibilityLabel === "引导这条排队消息")[1]!;
    await act(async () => steerAgain.props.onPress());
    const confirm = root!.root.findAll((node) => node.props.accessibilityLabel === "立即引导")[0];
    await act(async () => confirm!.props.onPress());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0]).toContain("第二条保留");
    expect(send.mock.calls[0]![1]).toMatchObject({ activeTurnBehavior: "steer", messageId: "m-1" });
    expect(send.mock.calls[0]![1]).not.toHaveProperty("sourceAgentId");
    expect(readGroupQueuedMessages("room-1:thread-1").map((entry) => entry.text)).toEqual(["第一条引导"]);
    uiState.running = false;
  });

  it("sends to idle bots and queues only the busy ones", async () => {
    uiState.busyAgents = ["agent-1"];
    const send = vi.fn(async (_prompt: string, _options: unknown) => undefined);
    uiState.api = { agents: { ref: () => ({ send }) } };
    const active = { ...thread, members: [{ botId: me.id, agentId: "agent-1" }, { botId: tester.id, agentId: "agent-2" }] };
    const props = {
      colors: {} as never,
      layout: { compact: false, platform: "web" as const },
      groupChat: { ...chat, threads: [active] },
      thread: active,
      leadId: me.id,
      bots: [me, tester] as readonly Bot[],
      library: { skills: [], mcpServers: [] },
      localHost: { id: "local", label: "Mac" },
      bottomInset: 0,
      onThreads: vi.fn(),
    };
    await act(async () => {
      root = create(<AppI18n><GroupChatPane {...props} /></AppI18n>);
    });
    await act(async () => root!.root.findByType("TextInput" as never).props.onChangeText("@everyone 新任务"));
    await act(async () => root!.root.findByType("TextInput" as never).props.onKeyPress({ nativeEvent: { key: "Enter" }, preventDefault: vi.fn() }));
    expect(send).toHaveBeenCalledTimes(1);
    const text = root!.root.findAllByType("Text" as never).map((node) => node.props.children).flat().join(" ");
    expect(text).toContain("等 Alice");
  });

  it("keeps a seed's fixed target even when its text names another bot", async () => {
    const sends: Record<string, ReturnType<typeof vi.fn>> = {
      "agent-1": vi.fn(async () => undefined),
      "agent-2": vi.fn(async () => undefined),
    };
    uiState.api = { agents: { ref: (agentId: string) => ({ send: sends[agentId] }) } };
    const active = { ...thread, members: [{ botId: me.id, agentId: "agent-1" }, { botId: tester.id, agentId: "agent-2" }] };
    const props = {
      colors: {} as never,
      layout: { compact: false, platform: "web" as const },
      groupChat: { ...chat, threads: [active] },
      thread: active,
      leadId: me.id,
      bots: [me, tester] as readonly Bot[],
      library: { skills: [], mcpServers: [] },
      localHost: { id: "local", label: "Mac" },
      bottomInset: 0,
      seed: { id: "seed-1", roomId: chat.id, threadId: thread.id, text: "导入上下文提到 @Tester，但只发给主智能体。" },
      onSeedSent: vi.fn(),
      onThreads: vi.fn(),
    };
    await act(async () => {
      root = create(<AppI18n><GroupChatPane {...props} /></AppI18n>);
    });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)); });
    expect(sends["agent-1"]).toHaveBeenCalledTimes(1);
    expect(sends["agent-2"]).not.toHaveBeenCalled();
  });

  it("clears a seed that is already in the timeline instead of sending it again", async () => {
    vi.mocked(buildRows).mockReturnValue([
      { key: "u", kind: "user", text: "导入上下文", messageId: "seed-1", clientMessageId: "seed-1", timestamp: 1 },
    ] as never);
    const send = vi.fn(async () => undefined);
    uiState.api = { agents: { ref: () => ({ send }) } };
    const active = { ...thread, members: [{ botId: me.id, agentId: "agent-1" }, { botId: tester.id, agentId: "agent-2" }] };
    enqueueGroupMessage("room-1:thread-1", { id: "seed-1", messageId: "seed-1", text: "导入上下文", attachments: [] });
    const onSeedSent = vi.fn();
    const props = {
      colors: {} as never,
      layout: { compact: false, platform: "web" as const },
      groupChat: { ...chat, threads: [active] },
      thread: active,
      leadId: me.id,
      bots: [me, tester] as readonly Bot[],
      library: { skills: [], mcpServers: [] },
      localHost: { id: "local", label: "Mac" },
      bottomInset: 0,
      seed: { id: "seed-1", roomId: chat.id, threadId: thread.id, text: "导入上下文" },
      onSeedSent,
      onThreads: vi.fn(),
    };
    await act(async () => {
      root = create(<AppI18n><GroupChatPane {...props} /></AppI18n>);
    });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)); });
    expect(send).not.toHaveBeenCalled();
    expect(onSeedSent).toHaveBeenCalledWith("seed-1");
    expect(takeGroupQueuedMessage("room-1:thread-1", "seed-1")).toBeNull();
  });

  it("keeps a queued message when its fixed target is no longer in the room", async () => {
    const send = vi.fn(async () => undefined);
    uiState.api = { agents: { ref: () => ({ send }) } };
    const active = { ...thread, members: [{ botId: me.id, agentId: "agent-1" }, { botId: tester.id, agentId: "agent-2" }] };
    enqueueGroupMessage("room-1:thread-1", { id: "stale", messageId: "stale", text: "stale target", attachments: [], targets: ["missing"] });
    const props = {
      colors: {} as never,
      layout: { compact: false, platform: "web" as const },
      groupChat: { ...chat, threads: [active] },
      thread: active,
      leadId: me.id,
      bots: [me, tester] as readonly Bot[],
      library: { skills: [], mcpServers: [] },
      localHost: { id: "local", label: "Mac" },
      bottomInset: 0,
      onThreads: vi.fn(),
    };
    await act(async () => {
      root = create(<AppI18n><GroupChatPane {...props} /></AppI18n>);
    });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)); });
    expect(send).not.toHaveBeenCalled();
    expect(takeGroupQueuedMessage("room-1:thread-1", "stale")).not.toBeNull();
  });

  it("reuses a queued message's rendered prompt and receipt key on retry", async () => {
    const send = vi.fn(async () => undefined);
    uiState.api = { agents: { ref: () => ({ send }) } };
    const active = { ...thread, members: [{ botId: me.id, agentId: "agent-1" }, { botId: tester.id, agentId: "agent-2" }] };
    enqueueGroupMessage("room-1:thread-1", { id: "fixed", messageId: "fixed-message", text: "hello", attachments: [], targets: [me.id], prompts: { [me.id]: "FIXED PROMPT" } });
    const props = {
      colors: {} as never,
      layout: { compact: false, platform: "web" as const },
      groupChat: { ...chat, threads: [active] },
      thread: active,
      leadId: me.id,
      bots: [me, tester] as readonly Bot[],
      library: { skills: [], mcpServers: [] },
      localHost: { id: "local", label: "Mac" },
      bottomInset: 0,
      onThreads: vi.fn(),
    };
    await act(async () => {
      root = create(<AppI18n><GroupChatPane {...props} /></AppI18n>);
    });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)); });
    expect(send).toHaveBeenCalledWith("FIXED PROMPT", expect.objectContaining({ messageId: "fixed-message" }));
  });

  it("keeps a legacy queue item's receipt key while rendering its first prompt", async () => {
    const send = vi.fn(async () => undefined);
    uiState.api = { agents: { ref: () => ({ send }) } };
    const active = { ...thread, members: [{ botId: me.id, agentId: "agent-1" }, { botId: tester.id, agentId: "agent-2" }] };
    enqueueGroupMessage("room-1:thread-1", { id: "legacy", messageId: "legacy-message", text: "legacy text", attachments: [], targets: [me.id] });
    const props = {
      colors: {} as never,
      layout: { compact: false, platform: "web" as const },
      groupChat: { ...chat, threads: [active] },
      thread: active,
      leadId: me.id,
      bots: [me, tester] as readonly Bot[],
      library: { skills: [], mcpServers: [] },
      localHost: { id: "local", label: "Mac" },
      bottomInset: 0,
      onThreads: vi.fn(),
    };
    await act(async () => {
      root = create(<AppI18n><GroupChatPane {...props} /></AppI18n>);
    });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)); });
    expect(send).toHaveBeenCalledWith(expect.stringContaining("legacy text"), expect.objectContaining({ messageId: "legacy-message", activeTurnBehavior: "queue" }));
  });

  it("does not drain a restored queue before the agent status is known", async () => {
    uiState.running = false;
    uiState.unknownAgents = ["agent-1", "agent-2"];
    const send = vi.fn(async (_prompt: string, _options: unknown) => undefined);
    uiState.api = { agents: { ref: () => ({ send }) } };
    const active = { ...thread, members: [{ botId: me.id, agentId: "agent-1" }, { botId: tester.id, agentId: "agent-2" }] };
    const props = {
      colors: {} as never,
      layout: { compact: false, platform: "web" as const },
      groupChat: { ...chat, threads: [active] },
      thread: active,
      leadId: me.id,
      bots: [me, tester] as readonly Bot[],
      library: { skills: [], mcpServers: [] },
      localHost: { id: "local", label: "Mac" },
      bottomInset: 0,
      onThreads: vi.fn(),
    };
    await act(async () => {
      root = create(<AppI18n><GroupChatPane {...props} /></AppI18n>);
    });
    await act(async () => root!.root.findByType("TextInput" as never).props.onChangeText("等状态"));
    await act(async () => root!.root.findByType("TextInput" as never).props.onKeyPress({ nativeEvent: { key: "Enter" }, preventDefault: vi.fn() }));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    expect(send).not.toHaveBeenCalled();
  });

  it("does not send on Enter outside web", async () => {
    const send = vi.fn(async (_prompt: string, _options: unknown) => undefined);
    uiState.api = { agents: { ref: () => ({ send }) } };
    const active = { ...thread, members: [{ botId: me.id, agentId: "agent-1" }, { botId: tester.id, agentId: "agent-2" }] };
    const props = {
      colors: {} as never,
      layout: { compact: false, platform: "ios" as const },
      groupChat: { ...chat, threads: [active] },
      thread: active,
      leadId: me.id,
      bots: [me, tester] as readonly Bot[],
      library: { skills: [], mcpServers: [] },
      localHost: { id: "local", label: "Mac" },
      bottomInset: 0,
      onThreads: vi.fn(),
    };
    await act(async () => {
      root = create(<AppI18n><GroupChatPane {...props} /></AppI18n>);
    });
    await act(async () => root!.root.findByType("TextInput" as never).props.onChangeText("原生回车"));
    await act(async () => root!.root.findByType("TextInput" as never).props.onKeyPress({ nativeEvent: { key: "Enter" }, preventDefault: vi.fn() }));
    expect(send).not.toHaveBeenCalled();
  });
});

describe("native room scroll anchor", () => {
  const event = (y: number, height = 1000) => ({ nativeEvent: { contentOffset: { y }, contentSize: { height }, layoutMeasurement: { height: 500 } } });
  const propsFor = (platform: "ios" | "android", members = 1) => ({
    colors: {} as never,
    layout: { compact: true, platform },
    groupChat: chat,
    thread: {
      ...thread,
      members: Array.from({ length: members }, (_, index) => ({ botId: index === 0 ? me.id : tester.id, agentId: `agent-${index + 1}` })),
    },
    bots: [me, tester] as readonly Bot[],
    library: { skills: [], mcpServers: [] },
    localHost: { id: "local", label: "Test" },
    bottomInset: 0,
    onThreads: vi.fn(),
  });
  const row = (key: string, timestamp: number) => ({ key, kind: "assistant", text: key, phase: "complete", timestamp });
  const setRows = (keys: string[], text?: (key: string) => string) => {
    uiState.entries = keys.map(() => ({}));
    vi.mocked(buildRows).mockReturnValue(keys.map((key, index) => ({ ...row(key, index + 1), text: text?.(key) ?? key })) as never);
  };
  const render = async (props: ReturnType<typeof propsFor>) => {
    await act(async () => { root = create(<AppI18n><GroupChatPane {...props} /></AppI18n>); });
    return root!.root.findByType("ScrollView" as never);
  };
  const rerender = async (props: ReturnType<typeof propsFor>) => {
    await act(async () => { root!.update(<AppI18n><GroupChatPane {...props} /></AppI18n>); });
    return root!.root.findByType("ScrollView" as never);
  };

  it.each(["ios", "android"] as const)("compensates a prepended older page on %s", async (platform) => {
    uiState.hasOlder = true;
    setRows(["a", "b"]);
    const props = propsFor(platform);
    let scroll = await render(props);
    await act(async () => {
      scroll.props.onLayout({ nativeEvent: { layout: { height: 500 } } });
      scroll.props.onContentSizeChange(800, 1000);
      scroll.props.onScroll(event(500));
    });
    uiState.scrollTo.mockClear();
    uiState.scrollToEnd.mockClear();
    await act(async () => {
      scroll.props.onScrollBeginDrag();
      scroll.props.onScroll(event(50));
    });
    expect(uiState.loadOlder).toHaveBeenCalled();
    setRows(["z1", "z2", "a", "b"]);
    scroll = await rerender(props);
    await act(async () => { scroll.props.onContentSizeChange(800, 1400); });
    expect(uiState.scrollTo).toHaveBeenCalledWith({ y: 450, animated: false });
    expect(uiState.scrollToEnd).not.toHaveBeenCalled();
  });

  it("compensates from the reader's new position after a native downward scroll", async () => {
    uiState.hasOlder = true;
    setRows(["a", "b"]);
    const props = propsFor("ios");
    let scroll = await render(props);
    await act(async () => {
      scroll.props.onLayout({ nativeEvent: { layout: { height: 500 } } });
      scroll.props.onContentSizeChange(800, 1000);
      scroll.props.onScroll(event(500));
    });
    uiState.scrollTo.mockClear();
    await act(async () => {
      scroll.props.onScrollBeginDrag();
      scroll.props.onScroll(event(50));
    });
    await act(async () => { scroll.props.onScroll(event(150)); });
    setRows(["z1", "z2", "a", "b"]);
    scroll = await rerender(props);
    await act(async () => { scroll.props.onContentSizeChange(800, 1400); });
    expect(uiState.scrollTo).toHaveBeenCalledWith({ y: 550, animated: false });
  });

  it.each(["ios", "android"] as const)("compensates cumulative older pages from several members on %s", async (platform) => {
    uiState.hasOlder = true;
    setRows(["a", "b"]);
    const props = propsFor(platform, 2);
    let scroll = await render(props);
    await act(async () => {
      scroll.props.onLayout({ nativeEvent: { layout: { height: 500 } } });
      scroll.props.onContentSizeChange(800, 1000);
      scroll.props.onScroll(event(500));
    });
    uiState.scrollTo.mockClear();
    uiState.scrollToEnd.mockClear();
    await act(async () => {
      scroll.props.onScrollBeginDrag();
      scroll.props.onScroll(event(50));
    });
    expect(uiState.loadOlder).toHaveBeenCalledTimes(2);
    uiState.loadingOlderAgents = ["agent-1", "agent-2"];
    scroll = await rerender(props);
    uiState.loadingOlderAgents = ["agent-2"];
    scroll = await rerender(props);
    setRows(["y1", "y2", "a", "b"]);
    scroll = await rerender(props);
    await act(async () => { scroll.props.onContentSizeChange(800, 1400); });
    expect(uiState.scrollTo).toHaveBeenLastCalledWith({ y: 450, animated: false });
    uiState.loadingOlderAgents = [];
    setRows(["x1", "x2", "y1", "y2", "a", "b"]);
    scroll = await rerender(props);
    await act(async () => { scroll.props.onContentSizeChange(800, 1750); });
    expect(uiState.scrollTo).toHaveBeenLastCalledWith({ y: 800, animated: false });
    expect(uiState.scrollToEnd).not.toHaveBeenCalled();
  });

  it("returns to following when the native reader reaches the bottom while waiting", async () => {
    uiState.hasOlder = true;
    const props = propsFor("android");
    const scroll = await render(props);
    await act(async () => {
      scroll.props.onLayout({ nativeEvent: { layout: { height: 500 } } });
      scroll.props.onContentSizeChange(800, 1000);
      scroll.props.onScroll(event(500));
    });
    uiState.scrollTo.mockClear();
    uiState.scrollToEnd.mockClear();
    await act(async () => {
      scroll.props.onScrollBeginDrag();
      scroll.props.onScroll(event(50));
      scroll.props.onScroll(event(500));
    });
    await act(async () => { scroll.props.onContentSizeChange(800, 1400); });
    expect(uiState.scrollTo).not.toHaveBeenCalled();
    expect(uiState.scrollToEnd).toHaveBeenCalledWith({ animated: false });
  });

  it("does not compensate appends or unrelated height changes, then compensates the real prepend", async () => {
    uiState.hasOlder = true;
    uiState.entries = [{}, {}];
    vi.mocked(buildRows).mockReturnValue([row("a", 100), row("b", 200)] as never);
    const props = propsFor("ios");
    let scroll = await render(props);
    await act(async () => {
      scroll.props.onLayout({ nativeEvent: { layout: { height: 500 } } });
      scroll.props.onContentSizeChange(800, 1000);
      scroll.props.onScroll(event(500));
    });
    uiState.scrollTo.mockClear();
    await act(async () => {
      scroll.props.onScrollBeginDrag();
      scroll.props.onScroll(event(50));
    });
    expect(uiState.loadOlder).toHaveBeenCalled();
    // A new message appends below: not a prepend, so the reader stays put.
    uiState.entries = [{}, {}, {}];
    vi.mocked(buildRows).mockReturnValue([row("a", 100), row("b", 200), row("c", 300)] as never);
    scroll = await rerender(props);
    await act(async () => { scroll.props.onContentSizeChange(800, 1300); });
    expect(uiState.scrollTo).not.toHaveBeenCalled();
    // Older rows really arrive above the previous first row.
    uiState.entries = [{}, {}, {}, {}, {}];
    vi.mocked(buildRows).mockReturnValue([row("z1", 1), row("z2", 2), row("a", 100), row("b", 200), row("c", 300)] as never);
    scroll = await rerender(props);
    await act(async () => { scroll.props.onContentSizeChange(800, 1500); });
    expect(uiState.scrollTo).toHaveBeenCalledWith({ y: 250, animated: false });
    // A later height change with no new rows is not compensated again.
    await act(async () => { scroll.props.onContentSizeChange(800, 1600); });
    expect(uiState.scrollTo).toHaveBeenCalledTimes(1);
  });

  it("does not misread a layout change while waiting as a prepend", async () => {
    uiState.hasOlder = true;
    setRows(["a", "b"]);
    const props = propsFor("ios");
    let scroll = await render(props);
    await act(async () => {
      scroll.props.onLayout({ nativeEvent: { layout: { height: 500 } } });
      scroll.props.onContentSizeChange(800, 1000);
      scroll.props.onScroll(event(500));
    });
    uiState.scrollTo.mockClear();
    await act(async () => {
      scroll.props.onScrollBeginDrag();
      scroll.props.onScroll(event(50));
    });
    await act(async () => { scroll.props.onLayout({ nativeEvent: { layout: { height: 320 } } }); });
    await act(async () => { scroll.props.onContentSizeChange(800, 1100); });
    expect(uiState.scrollTo).not.toHaveBeenCalled();
    // A real prepend afterwards still compensates from the original position.
    setRows(["z1", "z2", "a", "b"]);
    scroll = await rerender(props);
    await act(async () => { scroll.props.onContentSizeChange(800, 1500); });
    expect(uiState.scrollTo).toHaveBeenCalledWith({ y: 450, animated: false });
  });

  it.each(["ios", "android"] as const)("does not shift or spend the anchor when an existing reply streams taller while older history is pending on %s", async (platform) => {
    uiState.hasOlder = true;
    uiState.entries = [{}];
    const base = { key: "reply", kind: "assistant", text: "first chunk", phase: "streaming", timestamp: 10 };
    vi.mocked(buildRows).mockReturnValue([base] as never);
    const props = propsFor(platform);
    let scroll = await render(props);
    await act(async () => {
      scroll.props.onLayout({ nativeEvent: { layout: { height: 500 } } });
      scroll.props.onContentSizeChange(800, 1000);
      scroll.props.onScroll(event(500));
      scroll.props.onScrollBeginDrag();
      scroll.props.onScroll(event(50));
    });
    expect(uiState.loadOlder).toHaveBeenCalled();
    uiState.scrollTo.mockClear();
    uiState.loadingOlderAgents = ["agent-1"];
    uiState.entries = [{ updated: true }];
    vi.mocked(buildRows).mockReturnValue([{ ...base, text: "first chunk and more output" }] as never);
    scroll = await rerender(props);
    await act(async () => { scroll.props.onContentSizeChange(800, 1100); });
    expect(uiState.scrollTo).not.toHaveBeenCalled();
    // A real older-page prepend afterwards still compensates from the untouched offset (50 + 400).
    uiState.entries = [{}, {}];
    vi.mocked(buildRows).mockReturnValue([row("z1", 1), { ...base, text: "first chunk and more output" }] as never);
    scroll = await rerender(props);
    await act(async () => { scroll.props.onContentSizeChange(800, 1500); });
    expect(uiState.scrollTo).toHaveBeenCalledWith({ y: 450, animated: false });
  });

  it("keeps a prepend compensation when a streaming update lands before the height change", async () => {
    uiState.hasOlder = true;
    setRows(["a", "b"]);
    const props = propsFor("ios");
    let scroll = await render(props);
    await act(async () => {
      scroll.props.onLayout({ nativeEvent: { layout: { height: 500 } } });
      scroll.props.onContentSizeChange(800, 1000);
      scroll.props.onScroll(event(500));
      scroll.props.onScrollBeginDrag();
      scroll.props.onScroll(event(50));
    });
    uiState.scrollTo.mockClear();
    setRows(["z1", "a", "b"]);
    scroll = await rerender(props);
    setRows(["z1", "a", "b"], (key) => (key === "b" ? "b streaming more" : key));
    scroll = await rerender(props);
    await act(async () => { scroll.props.onContentSizeChange(800, 1400); });
    expect(uiState.scrollTo).toHaveBeenCalledWith({ y: 450, animated: false });
  });

  it("clears the native anchor when Scroll to bottom is pressed while an older page is loading", async () => {
    uiState.hasOlder = true;
    const props = propsFor("android");
    const scroll = await render(props);
    await act(async () => {
      scroll.props.onLayout({ nativeEvent: { layout: { height: 500 } } });
      scroll.props.onContentSizeChange(800, 1000);
      scroll.props.onScroll(event(500));
    });
    uiState.scrollTo.mockClear();
    uiState.scrollToEnd.mockClear();
    await act(async () => {
      scroll.props.onScrollBeginDrag();
      scroll.props.onScroll(event(50));
    });
    const button = root!.root.findByType("ScrollToBottomButton" as never);
    await act(async () => { button.props.onPress(); });
    await act(async () => { scroll.props.onContentSizeChange(800, 1400); });
    expect(uiState.scrollTo).not.toHaveBeenCalled();
    expect(uiState.scrollToEnd).toHaveBeenCalled();
  });
});

it.each(["stable", "updated"])("binding search survives parent render %s", async (variant) => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const list = vi.fn(async () => {
    await pending;
    return {
      entries: [
        {
          agent: {
            id: "demo-agent",
            archivedAt: null,
            labels: { [BOT_LABEL]: me.id, [GROUP_THREAD_LABEL]: thread.id, [GROUP_CHAT_LABEL]: chat.id },
            updatedAt: thread.updatedAt,
          },
        },
      ],
      pageInfo: { hasMore: false },
    };
  });
  uiState.api = { agents: { list } };
  const adoption = vi.fn(async (_ids: Record<string, string>) => true);
  const props = {
    colors: {} as never,
    layout: { compact: false, platform: "web" as const },
    groupChat: chat,
    thread,
    bots: [me, tester],
    library: { skills: [], mcpServers: [] },
    localHost: { id: "local", label: "Demo" },
    bottomInset: 0,
  };
  const view = () => (
    <AppI18n>
      <GroupChatPane {...props} onThreads={variant === "stable" ? adoption : (ids) => adoption(ids)} />
    </AppI18n>
  );
  await act(async () => {
    root = create(view());
  });
  expect(list).toHaveBeenCalledTimes(1);
  await act(async () => root!.update(view()));
  await act(async () => {
    release();
    await pending;
  });
  expect(adoption).toHaveBeenCalledWith({ [me.id]: "demo-agent" });
});

it.each(["new-binding", "unmount"])("ignore a late lookup after %s", async (variant) => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const list = vi.fn(async () => {
    await pending;
    return {
      entries: [
        {
          agent: {
            id: "earlier-agent",
            archivedAt: null,
            labels: { [BOT_LABEL]: me.id, [GROUP_THREAD_LABEL]: thread.id, [GROUP_CHAT_LABEL]: chat.id },
            updatedAt: thread.updatedAt,
          },
        },
      ],
      pageInfo: { hasMore: false },
    };
  });
  uiState.api = { agents: { list } };
  const adoption = vi.fn(async (_ids: Record<string, string>) => true);
  const props = {
    colors: {} as never,
    layout: { compact: false, platform: "web" as const },
    groupChat: chat,
    bots: [me, tester],
    library: { skills: [], mcpServers: [] },
    localHost: { id: "local", label: "Demo" },
    bottomInset: 0,
  };
  const view = (t: GroupChatThread) => (
    <AppI18n>
      <GroupChatPane {...props} thread={t} onThreads={(ids) => adoption(ids)} />
    </AppI18n>
  );
  await act(async () => {
    root = create(view(thread));
  });
  expect(list).toHaveBeenCalledTimes(1);
  if (variant === "unmount") {
    await act(async () => root!.unmount());
    root = undefined;
  } else {
    const newer = { ...thread, members: [{ botId: me.id, agentId: "ready-agent" }, thread.members[1]!] };
    await act(async () => root!.update(view(newer)));
  }
  await act(async () => {
    release();
    await pending;
  });
  expect(adoption).not.toHaveBeenCalled();
});

describe("group chat input height", () => {
  function measuredHeight() {
    uiState.measure.mockImplementation((_source: unknown, text: string, width: number) => {
      if (!(width > 0)) return null;
      const perLine = Math.max(1, Math.floor(width / 12));
      const lines = text.split("\n").reduce((total, line) => total + Math.max(1, Math.ceil(line.length / perLine)), 0);
      return lines * 20;
    });
  }

  function inputStyle() {
    const style = root!.root.findByType("TextInput" as never).props.style as unknown;
    return (Array.isArray(style) ? Object.assign({}, ...style.filter(Boolean)) : style) as Record<string, unknown>;
  }

  async function mountRoomInput(compact = false, windowHeight = 1000) {
    uiState.windowHeight = windowHeight;
    uiState.api = { agents: { ref: () => ({ send: vi.fn(async () => undefined) }) } };
    const active = { ...thread, members: [{ botId: me.id, agentId: "agent-1" }, { botId: tester.id, agentId: "agent-2" }] };
    const props = {
      colors: {} as never,
      layout: { compact, platform: "web" as const },
      groupChat: { ...chat, threads: [active] },
      thread: active,
      leadId: me.id,
      bots: [me, tester] as readonly Bot[],
      library: { skills: [], mcpServers: [] },
      localHost: { id: "local", label: "Mac" },
      bottomInset: 0,
      onThreads: vi.fn(),
    };
    await act(async () => { root = create(<AppI18n><GroupChatPane {...props} /></AppI18n>); });
    const input = () => root!.root.findByType("TextInput" as never);
    await act(async () => { input().props.onLayout({ nativeEvent: { layout: { width: 300 } } }); });
    return { props, input };
  }

  it("grows with text, newlines and narrower width, then caps and scrolls at 160", async () => {
    measuredHeight();
    const { input } = await mountRoomInput(false, 1000);
    expect(input().props.scrollEnabled).toBe(false);
    expect(inputStyle()).toMatchObject({ height: 46, minHeight: 46, maxHeight: 160 });

    await act(async () => { input().props.onChangeText("x".repeat(120)); });
    expect(inputStyle().height).toBe(100);
    expect(input().props.scrollEnabled).toBe(false);

    await act(async () => { input().props.onChangeText(`${"x".repeat(120)}\n${"y".repeat(30)}`); });
    expect(inputStyle().height).toBe(140);
    expect(input().props.scrollEnabled).toBe(false);

    await act(async () => { input().props.onLayout({ nativeEvent: { layout: { width: 120 } } }); });
    expect(inputStyle().height).toBe(160);
    expect(input().props.scrollEnabled).toBe(true);
    await act(async () => { input().props.onLayout({ nativeEvent: { layout: { width: 300 } } }); });
    expect(inputStyle().height).toBe(140);
    expect(input().props.scrollEnabled).toBe(false);

    await act(async () => { input().props.onChangeText("x".repeat(1000)); });
    expect(inputStyle().height).toBe(160);
    expect(input().props.scrollEnabled).toBe(true);
  });

  it("keeps the 160 cap when the window grows and falls back when shortened, cleared or sent", async () => {
    measuredHeight();
    const { props, input } = await mountRoomInput(false, 400);
    expect(inputStyle()).toMatchObject({ height: 46, maxHeight: 160 });

    await act(async () => { input().props.onChangeText("x".repeat(1000)); });
    expect(inputStyle()).toMatchObject({ height: 160, maxHeight: 160 });
    expect(input().props.scrollEnabled).toBe(true);

    uiState.windowHeight = 1000;
    await act(async () => { root!.update(<AppI18n><GroupChatPane {...props} /></AppI18n>); });
    expect(inputStyle()).toMatchObject({ height: 160, maxHeight: 160 });
    expect(input().props.scrollEnabled).toBe(true);

    await act(async () => { input().props.onChangeText("x".repeat(120)); });
    expect(inputStyle().height).toBe(100);
    expect(input().props.scrollEnabled).toBe(false);

    await act(async () => { input().props.onChangeText(""); });
    expect(inputStyle()).toMatchObject({ height: 46, maxHeight: 160 });
    expect(input().props.scrollEnabled).toBe(false);

    await act(async () => { input().props.onChangeText("y".repeat(120)); });
    expect(inputStyle().height).toBe(100);
    const preventDefault = vi.fn();
    await act(async () => {
      input().props.onKeyPress({ nativeEvent: { key: "Enter" }, preventDefault });
      await Promise.resolve();
    });
    expect(preventDefault).toHaveBeenCalled();
    expect(input().props.value).toBe("");
    expect(inputStyle().height).toBe(46);
    expect(input().props.scrollEnabled).toBe(false);
  });

  it("keeps compact web rooms on the web input height policy", async () => {
    measuredHeight();
    const { props, input } = await mountRoomInput(true, 1000);
    expect(inputStyle()).toMatchObject({ height: 46, minHeight: 46, maxHeight: 160 });
    await act(async () => { input().props.onChangeText("x".repeat(100)); });
    expect(inputStyle().height).toBe(80);
    await act(async () => { input().props.onChangeText("x".repeat(1000)); });
    expect(inputStyle().height).toBe(160);
    expect(input().props.scrollEnabled).toBe(true);
    uiState.windowHeight = 300;
    await act(async () => { root!.update(<AppI18n><GroupChatPane {...props} /></AppI18n>); });
    expect(inputStyle()).toMatchObject({ height: 160, maxHeight: 160 });
  });
});
