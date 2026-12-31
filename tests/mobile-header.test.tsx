import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppI18n } from "../client/i18n";
import { ChatPane } from "../client/ChatPane";
import { GroupChatPane } from "../client/GroupChatPane";
import { TasksButton } from "../client/GroupTasks";
import type { Bot, GroupChat, GroupChatThread } from "../shared/bot";
import { makeBot } from "./helpers";

const state = vi.hoisted(() => ({
  tasks: [] as unknown[],
  rows: [] as unknown[],
  rpc: vi.fn(async () => ({ ok: true, task: null })),
  toast: { error: vi.fn(), show: vi.fn() },
  chat: null as unknown,
  host: { api: {}, key: "local", label: "Local", isLocal: true, online: true },
  drafts: null as unknown,
  bookmarks: { bookmarks: [], savedRows: new Set<string>(), ready: true, change: vi.fn(async () => {}) },
  upload: { pending: [], addFiles: vi.fn(), addFilesRef: { current: vi.fn() } },
  settings: { settings: { status: "loading" }, commit: vi.fn(async () => true) },
  blur: vi.fn(),
}));

vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: () => state.rpc,
  useSubscription: () => ({ status: "live" }),
  defineTranslations: (definition: object) => ({ ...definition, message: (key: string) => key }),
  useTranslation: () => ({ locale: "en" }),
}));
vi.mock("@getpaseo/plugin/client/ui", async () => {
  const React = await import("react");
  const ScrollView = React.forwardRef((props: Record<string, unknown>, ref) => {
    React.useImperativeHandle(ref, () => ({ scrollToEnd() {}, scrollTo() {} }));
    return React.createElement("ScrollView", props);
  });
  ScrollView.displayName = "ScrollView";
  const Modal = ({ children, title, open }: { children?: React.ReactNode; title?: string; open?: boolean }) =>
    open === false ? null : React.createElement("Modal", { title }, children);
  Modal.displayName = "Modal";
  return {
    Icon: "Icon",
    TextInput: "TextInput",
    ScrollView,
    useToast: () => state.toast,
    Modal: Object.assign(Modal, { Content: "ModalContent" }),
  };
});
vi.mock("react-native", () => ({
  View: "View",
  Text: "Text",
  Image: "Image",
  ActivityIndicator: "ActivityIndicator",
  Pressable: "Pressable",
  Platform: { OS: "ios", select: (options: Record<string, unknown>) => options.ios ?? options.default },
  Dimensions: { get: () => ({ width: 390, height: 844 }) },
  useWindowDimensions: () => ({ width: 390, height: 844 }),
  Keyboard: { addListener: () => ({ remove() {} }) },
  Animated: {
    Value: class { interpolate() { return {}; } setValue() {} },
    View: "AnimatedView",
    loop: () => ({ start() {}, stop() {} }),
    timing: () => ({ start() {}, stop() {} }),
    spring: () => ({ start() {}, stop() {} }),
    sequence: () => ({}),
  },
  Easing: { linear() {}, out: () => {}, in: () => {}, cubic() {} },
}));
vi.mock("../client/useChat", () => ({ useChat: () => state.chat }));
vi.mock("../client/data", () => ({ useBotHost: () => state.host }));
vi.mock("../client/useBotSettings", () => ({ useBotSettings: () => state.settings }));
vi.mock("../client/GroupTasks", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../client/GroupTasks")>();
  return { ...actual, useGroupTasks: () => ({ data: { tasks: state.tasks }, isLoading: false, isError: false, refetch: vi.fn() }) };
});
vi.mock("../client/chat/stream/model", () => ({ buildRows: () => state.rows }));
vi.mock("../client/chat/stream/rows", () => ({ RowContent: "RowContent", RowFrame: "RowFrame", RowActions: "RowActions" }));
vi.mock("../client/chat/stream/ui", () => ({ ScrollToBottomButton: "ScrollToBottomButton" }));
vi.mock("../client/chat/Permission", () => ({ PermissionCard: "PermissionCard" }));
vi.mock("../client/chat/composer/drafts", () => ({ useDraftStore: () => state.drafts }));
vi.mock("../client/chat/composer/storage", () => ({ useDeviceStorage: () => state.drafts }));
vi.mock("../client/chat/AttachmentButton", () => ({ AttachmentButton: "AttachmentButton" }));
vi.mock("../client/chat/useAttachmentUpload", () => ({ useAttachmentUpload: () => state.upload }));
vi.mock("../client/chat/Composer", () => ({ Composer: "Composer" }));
vi.mock("../client/chat/Stream", () => ({ ChatStream: "ChatStream" }));
vi.mock("../client/chat/Bookmarks", async () => {
  const React = await import("react");
  return {
    BookmarksSheet: ({ botName }: { botName: string }) => React.createElement("Text", null, `BookmarksSheet:${botName}`),
    useMessageBookmarks: () => state.bookmarks,
  };
});
vi.mock("../client/Avatar", () => ({ Avatar: "Avatar", AvatarTheme: ({ children }: { children: unknown }) => children }));
vi.mock("../client/GroupChatAvatar", () => ({ GroupChatAvatar: "GroupChatAvatar" }));
vi.mock("../client/AttachmentPill", () => ({ AttachmentPill: "AttachmentPill", PendingAttachmentPill: "PendingAttachmentPill" }));
vi.mock("../client/panel/controls", () => ({ Button: "Button", InputField: "InputField", TextAreaField: "TextAreaField" }));
vi.mock("../client/native", () => ({
  CONTENT_MAX_WIDTH: 820,
  errorText: (error: unknown) => String(error),
  confirmDialog: async () => true,
  placeholderColor: () => "#777",
  nativeTokens: () => ({ dark: false, borderAccent: "#999", interactionHighlight: "#eee", foregroundExtraMuted: "#777", statusDotRunning: "#00f", statusDotWarning: "#fa0", statusDotSuccess: "#0a0", statusDotDanger: "#f00" }),
  useHover: () => ({ hovered: false, hoverProps: {} }),
}));
vi.mock("../client/typography", () => ({ ui: (size: number) => size, content: () => 14 }));
vi.mock("../client/sent-attachments", () => ({ newMessageId: () => "m-1", rememberSent: vi.fn(), sentAttachments: () => [] }));
vi.mock("../client/web", () => ({
  pickFileHandles: vi.fn(async () => []),
  decodeUtf8: () => "",
  domNode: () => null,
  createTextMeasurer: () => null,
  listenForImagePaste: () => () => {},
  listenForQueueShortcut: () => () => {},
  listenForFind: () => () => {},
  afterMenuDismiss: () => {},
  canAttachFiles: () => false,
  hasTouchScreen: () => false,
}));
vi.mock("../client/ui/Menu", () => ({ measureAnchor: async () => ({ x: 0, y: 0, width: 44, height: 44 }) }));
vi.mock("../shared/rpc", () => ({ ensureBotHomeRpc: {}, mountRpc: {}, systemPromptRpc: {}, setAgentModeRpc: {}, uploadRpc: {}, groupTasksRpc: {}, groupTaskCreateRpc: {}, groupTaskUpdateRpc: {}, groupTaskStartRpc: {}, groupTaskDeleteRpc: {}, chatQueuePutRpc: {}, chatQueueWatchRpc: {} }));
vi.mock("../shared/chat", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../shared/chat")>();
  return { ...actual, startBotChat: vi.fn() };
});
vi.mock("../shared/uuid", () => ({ newUuid: () => "agent-new" }));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const colors = { surface0: "#111", surface1: "#222", surface2: "#333", border: "#444", foreground: "#fff", foregroundMuted: "#999", accent: "#08f", statusDanger: "#f00", accentForeground: "#000" } as never;

function makeChatStore() {
  return {
    get: () => null,
    set: () => {},
    load: async () => {},
    subscribe: () => () => {},
    flush: async () => {},
  };
}

function chatState(title: string) {
  return {
    entries: [{ key: "entry", kind: "user", text: "Hello", timestamp: 1 }],
    loading: false,
    error: null,
    agent: { id: "agent-0", status: "idle", pendingPermissions: [], title },
    hasOlder: false,
    loadingOlder: false,
    retrying: false,
    loadOlder: vi.fn(),
    retry: vi.fn(),
  };
}

let root: ReactTestRenderer | undefined;
let query: QueryClient | undefined;
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  query?.clear();
  query = undefined;
  state.tasks = [];
  state.rows = [];
  state.toast.error.mockReset();
  state.toast.show.mockReset();
  state.rpc.mockClear();
  state.upload.addFiles.mockClear();
  state.blur.mockReset();
});

const bots: Bot[] = Array.from({ length: 12 }, (_, index) =>
  makeBot({
    id: `bot-${index}`,
    name: index === 5 ? "A very long member name that should stay inside the scrollable member list" : `Member ${index}`,
    avatar: { seed: `seed-${index}`, palette: null, shape: "circle", imageUrl: null },
  }),
);
const now = "2026-12-02T00:00:00.000Z";
const thread: GroupChatThread = {
  id: "thread-1",
  title: "Main topic",
  members: [{ botId: "bot-0", agentId: "agent-0" }],
  createdAt: now,
  updatedAt: now,
};
const room: GroupChat = {
  id: "room-1",
  name: "A very long release room name that needs ellipsis",
  groupId: null,
  members: bots.map((bot) => ({ botId: bot.id })),
  threads: [thread],
  createdAt: now,
  updatedAt: now,
};

async function mountGroup(compact: boolean, onBack = vi.fn()) {
  state.drafts = state.drafts ?? makeChatStore();
  state.chat = state.chat ?? chatState("");
  state.rows = [{ kind: "user", key: "row-1", text: "Hello", timestamp: 1 }];
  state.chat = chatState("");
  query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root = create(
      <QueryClientProvider client={query!}>
        <AppI18n>
          <GroupChatPane
            colors={colors}
            layout={{ compact, platform: "ios" }}
            groupChat={room}
            thread={thread}
            bots={bots}
            library={{ skills: [], mcpServers: [] }}
            localHost={{ id: "local", label: "Local" }}
            bottomInset={0}
            onBack={onBack}
            onThreads={async () => true}
          />
        </AppI18n>
      </QueryClientProvider>,
      { createNodeMock: () => ({ blur: state.blur, scrollToEnd() {}, scrollTo() {} }) },
    );
  });
  return onBack;
}

describe("group chat mobile header", () => {
  it("is one 48pt row with a 44pt list button, room toggle and task count", async () => {
    const onBack = await mountGroup(true);
    expect(root!.root.findByProps({ testID: "room-header" }).props.style.height).toBe(48);
    const title = root!.root.findByProps({ testID: "room-title" });
    expect(title.props.numberOfLines).toBe(1);
    expect(title.props.style).toMatchObject({ minWidth: 0, flexShrink: 1 });

    expect(root!.root.findAllByProps({ accessibilityLabel: "Back to bots" })).toHaveLength(0);
    const back = root!.root.findByProps({ accessibilityLabel: "Open chat list" });
    expect(back.props.style({ pressed: false })).toMatchObject({ width: 44, height: 44 });
    await act(async () => back.props.onPress());
    expect(onBack).toHaveBeenCalledTimes(1);

    const tasks = root!.root.findByProps({ accessibilityLabel: "Tasks · 0 open tasks" });
    expect(tasks.props.style({ pressed: false })).toMatchObject({ minWidth: 44, height: 44 });
    expect(tasks.findAll((node) => (node.type as unknown) === "Text" && node.props.children === "0").length).toBe(1);
    await act(async () => tasks.props.onPress());
    expect(root!.root.findByType("Modal" as never).props.title).toBe("Tasks");
  });

  it("opens a height-limited scrollable member list from the room configuration and closes it", async () => {
    await mountGroup(true);
    const toggle = root!.root.findByProps({ testID: "room-members-toggle" });
    expect(toggle.props.accessibilityLabel).toBe(`${room.name} · Show members`);
    expect(toggle.props.accessibilityState).toEqual({ expanded: false });
    expect(root!.root.findAllByProps({ testID: "room-members" })).toHaveLength(0);

    await act(async () => toggle.props.onPress());
    const panel = root!.root.findByProps({ testID: "room-members" });
    expect(panel.findAllByType("Avatar" as never)).toHaveLength(12);
    const names = panel.findAllByType("Text" as never).map((node) => node.props.children).flat().join(" ");
    expect(names).toContain("A very long member name that should stay inside the scrollable member list");
    expect(names).toContain("Member 11");
    const scroll = root!.root.findByProps({ testID: "room-members-scroll" });
    expect(scroll.props.style).toMatchObject({ maxHeight: 168 });

    const collapsedToggle = root!.root.findByProps({ testID: "room-members-toggle" });
    expect(collapsedToggle.props.accessibilityLabel).toBe(`${room.name} · Hide members`);
    expect(collapsedToggle.props.accessibilityState).toEqual({ expanded: true });
    await act(async () => root!.root.findByProps({ accessibilityLabel: "Hide members" }).props.onPress());
    expect(root!.root.findAllByProps({ testID: "room-members" })).toHaveLength(0);
    expect(root!.root.findByProps({ testID: "room-members-toggle" }).props.accessibilityState).toEqual({ expanded: false });
  });

  it("keeps the chevron at 15pt and collapses members when the composer focuses", async () => {
    await mountGroup(true);
    state.blur.mockClear();
    expect(root!.root.findByProps({ testID: "room-members-chevron" }).props.style).toMatchObject({ width: 15, height: 15, flexShrink: 0 });
    await act(async () => root!.root.findByProps({ testID: "room-members-toggle" }).props.onPress());
    expect(root!.root.findAllByProps({ testID: "room-members" })).toHaveLength(1);
    expect(state.blur).toHaveBeenCalledTimes(1);

    const input = root!.root.findByProps({ accessibilityLabel: "Message the room" });
    await act(async () => input.props.onFocus());
    expect(root!.root.findAllByProps({ testID: "room-members" })).toHaveLength(0);
  });

  it("shows the open task count including zero", async () => {
    state.tasks = [{ id: "task-1", roomId: room.id, title: "Ship", status: "doing", assigneeBotId: "bot-0", createdBy: "user", threadId: "task-topic", notes: [], runs: [], createdAt: now, updatedAt: now }];
    await mountGroup(true);
    const tasks = root!.root.findByProps({ accessibilityLabel: "Tasks · 1 open task" });
    expect(tasks.findAll((node) => (node.type as unknown) === "Text" && node.props.children === "1").length).toBe(1);
    await act(async () => tasks.props.onPress());
    expect(root!.root.findAll((node) => (node.type as unknown) === "Text" && node.props.children === "1 open task")).toHaveLength(1);
  });

  it("keeps desktop at 48pt with the member avatar strip and icon-only zero count", async () => {
    await mountGroup(false);
    const header = root!.root.findByProps({ testID: "room-header" });
    expect(header.props.style.height).toBe(48);
    expect(header.findAllByType("Avatar" as never)).toHaveLength(1);
    const tasks = root!.root.findByProps({ accessibilityLabel: "Tasks · 0 open tasks" });
    expect(tasks.findAll((node) => (node.type as unknown) === "Text" && node.props.children === "0")).toHaveLength(0);
  });
});

describe("TasksButton", () => {
  it("shows zero on phones and only the icon on desktop", async () => {
    await act(async () => {
      root = create(
        <AppI18n>
          <TasksButton colors={colors} count={0} compact onPress={() => {}} />
          <TasksButton colors={colors} count={0} onPress={() => {}} />
        </AppI18n>,
      );
    });
    const buttons = root!.root.findAllByProps({ accessibilityLabel: "Tasks · 0 open tasks" });
    expect(buttons).toHaveLength(2);
    expect(buttons[0]!.props.style({ pressed: false })).toMatchObject({ minWidth: 44, height: 44 });
    expect(buttons[0]!.findAll((node) => (node.type as unknown) === "Text" && node.props.children === "0")).toHaveLength(1);
    expect(buttons[1]!.findAll((node) => (node.type as unknown) === "Text" && node.props.children === "0")).toHaveLength(0);
    expect(buttons[1]!.findAllByProps({ name: "ListChecks" })).toHaveLength(1);
  });
});

describe("private chat mobile header", () => {
  const bot = makeBot({ id: "bot-admin", name: "Admin Bot", isAdmin: true, model: "provider/model-x" });
  const longTitle = "A very long conversation title that has to truncate before it reaches the header controls";
  const teamBadge = "Team: A very long team identifier";

  async function mountChat(compact = true, onBack?: () => void, onBotMenu = vi.fn()) {
    state.drafts = state.drafts ?? makeChatStore();
    state.chat = chatState(longTitle);
    await act(async () => {
      root = create(
        <AppI18n>
          <ChatPane
            colors={colors}
            bot={bot}
            host={{ api: null, key: "local", label: "Local", isLocal: true, online: true }}
            chat={state.chat as never}
            chatId="chat-1"
            panelOpen={false}
            layout={{ compact, platform: "ios" }}
            bottomInset={0}
            typeVersion={0}
            teamBadge={teamBadge}
            onBack={onBack}
            onBotMenu={onBotMenu}
            onTogglePanel={vi.fn()}
            onStart={async () => {}}
            onOpenChat={vi.fn()}
          />
        </AppI18n>,
      );
    });
    return { onBack, onBotMenu };
  }

  it("is a 48pt row with list, avatar, title, search and more; saved messages opens from more", async () => {
    const onBack = vi.fn();
    const { onBotMenu } = await mountChat(true, onBack);
    expect(root!.root.findByProps({ testID: "chat-header" }).props.style.height).toBe(48);
    expect(root!.root.findAllByType("Avatar" as never).length).toBeGreaterThan(0);
    expect(root!.root.findByProps({ testID: "chat-title" }).props.numberOfLines).toBe(1);
    expect(root!.root.findByProps({ testID: "chat-title" }).props.style).toMatchObject({ minWidth: 0, flexShrink: 1 });
    expect(root!.root.findByProps({ testID: "chat-team-badge" }).props.style).toMatchObject({ maxWidth: "42%", minWidth: 0, flexShrink: 1 });
    expect(root!.root.findAllByProps({ accessibilityLabel: "Saved messages" })).toHaveLength(0);
    expect(root!.root.findAllByProps({ accessibilityLabel: "Show bot settings" })).toHaveLength(0);
    expect(root!.root.findAllByProps({ accessibilityLabel: "Bot actions" })).toHaveLength(0);

    expect(root!.root.findAllByProps({ accessibilityLabel: "Back to bots" })).toHaveLength(0);
    const back = root!.root.findByProps({ accessibilityLabel: "Open chat list" });
    expect(back.props.style({ pressed: false })).toMatchObject({ width: 44, height: 44 });
    await act(async () => back.props.onPress());
    expect(onBack).toHaveBeenCalledTimes(1);

    const search = root!.root.findByProps({ accessibilityLabel: "Find in chat" });
    const more = root!.root.findByProps({ accessibilityLabel: "More" });
    expect(search.props.style({ pressed: false })).toMatchObject({ width: 44, height: 44 });
    expect(more.props.style({ pressed: false })).toMatchObject({ width: 44, height: 44 });
    await act(async () => {
      more.props.onPress();
      await Promise.resolve();
    });
    expect(onBotMenu).toHaveBeenCalledTimes(1);
    const [anchor, extra] = onBotMenu.mock.calls[0]!;
    expect(anchor).toEqual({ x: 0, y: 0, width: 44, height: 44 });
    expect(extra).toMatchObject({ title: "More", entries: [{ label: "Saved messages", icon: "Bookmark" }] });
    await act(async () => extra.entries[0].onSelect());
    expect(root!.root.findAll((node) => (node.type as unknown) === "Text" && node.props.children === "BookmarksSheet:Admin Bot")).toHaveLength(1);
  });

  it("keeps the desktop actions alongside search, bookmark and settings", async () => {
    await mountChat(false, undefined);
    expect(root!.root.findByProps({ testID: "chat-header" }).props.style.height).toBe(48);
    expect(root!.root.findAllByProps({ accessibilityLabel: "Bot actions" })).toHaveLength(1);
    expect(root!.root.findAllByProps({ accessibilityLabel: "Find in chat" })).toHaveLength(1);
    expect(root!.root.findAllByProps({ accessibilityLabel: "Saved messages" })).toHaveLength(1);
    expect(root!.root.findAllByProps({ accessibilityLabel: "Show bot settings" })).toHaveLength(1);
    expect(root!.root.findAllByProps({ accessibilityLabel: "More" })).toHaveLength(0);
    expect(root!.root.findAllByProps({ accessibilityLabel: "Back to bots" })).toHaveLength(0);
    expect(root!.root.findAllByProps({ accessibilityLabel: "Open chat list" })).toHaveLength(0);
  });
});
