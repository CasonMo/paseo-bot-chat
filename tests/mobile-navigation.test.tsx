import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BotsSurface } from "../client/BotsSurface";
import { ChatPane } from "../client/ChatPane";
import { cacheConversation, LAST_CONVERSATION_KEY, parseLastConversation } from "../client/last-conversation";
import { makeBot } from "./helpers";

const state = vi.hoisted(() => {
  const createApi = () => ({
    agents: {
      list: async () => ({ entries: [], pageInfo: { hasMore: false }, subscription: { release: async () => {} } }),
      subscribe: () => () => {},
      ref: () => ({ archive: async () => {}, setMetadata: async () => {}, send: async () => {} }),
    },
    providers: { snapshot: async () => ({ entries: [] }) },
  });
  return {
    ready: true,
    values: {} as Record<string, unknown>,
    deviceItems: {} as Record<string, { value: string; updatedAt: number }>,
    deviceRevision: 0,
    platform: "ios",
    window: { width: 390, height: 844 },
    toast: { error: vi.fn(), show: vi.fn() },
    rpc: vi.fn(async () => ({ ok: true, task: null })),
    chat: null as unknown,
    host: { api: null, key: "local", label: "Test host", isLocal: true, online: true },
    drafts: { get: () => null, set: () => {}, load: async () => {}, subscribe: () => () => {}, flush: async () => {} },
    bookmarks: { bookmarks: [], savedRows: new Set<string>(), ready: true, change: vi.fn(async () => {}) },
    createApi,
    api: createApi(),
  };
});

vi.mock("@getpaseo/plugin/client", () => ({
  usePaseo: () => state.api,
  getPaseoClient: () => state.api,
  useHosts: () => [],
  useRpc: () => state.rpc,
  useSubscription: () => ({ status: "live" }),
  useComposers: () => [],
  useAgent: () => null,
  openExternalUrl: vi.fn(),
  useSettings: (definition: { id: string; schema: { parse(input: unknown): unknown } }) =>
    state.ready
      ? {
          status: "ready",
          values: definition.schema.parse(definition.id === "bots" ? state.values : { items: state.deviceItems }),
          revision: `test:${definition.id}:${state.deviceRevision}`,
          save: async (next: unknown) => {
            if (definition.id !== "bots") {
              state.deviceItems = (next as { items?: Record<string, { value: string; updatedAt: number }> }).items ?? {};
              state.deviceRevision += 1;
            }
            return true;
          },
          reload: async () => {},
          reset: async () => {},
          set: async () => {},
          saveError: null,
        }
      : { status: "loading" },
  defineTranslations: (definition: object) => ({ ...definition, message: (key: string) => key }),
  useTranslation: () => ({ locale: "en" }),
}));
vi.mock("@getpaseo/plugin/client/ui", async () => {
  const React = await import("react");
  const Modal = ({ children, title, open }: { children?: ReactNode; title?: string; open?: boolean }) =>
    open === false ? null : React.createElement("Modal", { title }, children);
  Modal.displayName = "Modal";
  const Plain = ({ children, ...props }: { children?: ReactNode }) => React.createElement("View", props, children);
  return {
    Icon: ({ name, size, color }: { name?: string; size?: number; color?: string }) => React.createElement("Icon", { name, size, color }),
    ScrollView: "ScrollView",
    FlatList: "FlatList",
    TextInput: "TextInput",
    Modal: Object.assign(Modal, { Content: ({ children }: { children?: ReactNode }) => React.createElement("ModalContent", null, children) }),
    useToast: () => state.toast,
    copyText: vi.fn(async () => true),
    SettingsRow: Plain,
    SettingsCard: Plain,
    SettingsAction: Plain,
    SettingsSection: Plain,
    SettingsSelect: Plain,
    SettingsSwitch: Plain,
    SettingsInput: "TextInput",
  };
});
vi.mock("react-native", () => ({
    View: "View",
    Text: "Text",
    Image: "Image",
    ActivityIndicator: "ActivityIndicator",
    Pressable: "Pressable",
    Platform: { get OS() { return state.platform; }, select: (options: Record<string, unknown>) => options[state.platform] ?? options.default },
    Dimensions: { get: () => state.window },
    Keyboard: { addListener: () => ({ remove() {} }) },
    TurboModuleRegistry: { get: () => null },
    NativeModules: {},
    AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
    AccessibilityInfo: { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove() {} }) },
    BackHandler: { addEventListener: () => ({ remove() {} }) },
    PanResponder: { create: () => ({ panHandlers: {} }) },
    Alert: { alert: () => {} },
    LayoutAnimation: { configureNext: () => {}, create: () => ({}), Types: { keyboard: "keyboard", easeInEaseOut: "ease" }, Properties: { opacity: "opacity" } },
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
vi.mock("../client/BotSidebar", async () => {
  const React = await import("react");
  return { BotSidebar: () => React.createElement("BotSidebar") };
});
vi.mock("../client/GroupChatPane", async () => {
  const React = await import("react");
  return {
    GroupChatPane: (props: Record<string, unknown>) => React.createElement("GroupChatPane", props),
  };
});
vi.mock("../client/library/LibraryView", async () => {
  const React = await import("react");
  return { LibraryView: (props: Record<string, unknown>) => React.createElement("LibraryView", props) };
});
vi.mock("../client/useChat", () => ({ useChat: () => state.chat }));
vi.mock("../client/chat/Composer", () => ({ Composer: "Composer" }));
vi.mock("../client/chat/Stream", () => ({ ChatStream: "ChatStream" }));
vi.mock("../client/chat/composer/drafts", () => ({ useDraftStore: () => state.drafts }));
vi.mock("../client/chat/Bookmarks", async () => {
  const React = await import("react");
  return {
    BookmarksSheet: ({ botName }: { botName: string }) => React.createElement("Text", null, `BookmarksSheet:${botName}`),
    useMessageBookmarks: () => state.bookmarks,
  };
});
vi.mock("../client/Avatar", () => ({
  Avatar: "Avatar",
  AvatarTheme: ({ children }: { children: ReactNode }) => children,
  TeamLogo: "TeamLogo",
}));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const colors = { surface0: "#ffffff", surface1: "#eeeeee", surface2: "#dddddd", foreground: "#111111", foregroundMuted: "#666666", accent: "#0000ff", border: "#cccccc", statusDanger: "#cc0000", statusSuccess: "#008800", statusWarning: "#aa6600", accentForeground: "#ffffff" } as never;
const bot = makeBot({ id: "bot-1", name: "Admin Bot", isAdmin: true });
const now = "2026-12-02T00:00:00.000Z";
const thread = { id: "thread-1", title: "Main topic", members: [{ botId: bot.id, agentId: "agent-0" }], createdAt: now, updatedAt: now };
const room = { id: "room-1", name: "Release room", groupId: null, members: [{ botId: bot.id }], threads: [thread], createdAt: now, updatedAt: now };

let root: ReactTestRenderer | undefined;
let query: QueryClient | undefined;
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  query?.clear();
  query = undefined;
  state.toast.error.mockReset();
  state.toast.show.mockReset();
  state.rpc.mockClear();
  state.values = {};
  state.deviceItems = {};
  state.deviceRevision += 1;
  state.api = state.createApi();
  state.chat = null;
  cacheConversation(null);
});

function chatState() {
  return {
    entries: [{ key: "entry", kind: "user", text: "Hello", timestamp: 1 }],
    loading: false,
    error: null,
    agent: { id: "chat-1", status: "idle", pendingPermissions: [], title: "Release notes" },
    hasOlder: false,
    loadingOlder: false,
    retrying: false,
    loadOlder: vi.fn(),
    retry: vi.fn(),
  };
}

async function renderSurface(options: { screen?: "bots" | "bot-chat" | "bot-room" | "bot-library"; params?: Record<string, string>; compact?: boolean; openScreen?: (input: unknown) => void }) {
  state.values = { bots: [bot], groupChats: [room], groups: [], history: [] };
  state.chat = chatState();
  query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root = create(
      <QueryClientProvider client={query!}>
        <BotsSurface
          theme={{ colors } as never}
          host={{ id: "local", label: "Test host" } as never}
          layout={{ compact: options.compact ?? true, platform: "ios" } as never}
          navigation={{} as never}
          screen={options.screen ?? "bot-chat"}
          params={options.params ?? {}}
          openScreen={options.openScreen as never}
        />
      </QueryClientProvider>,
      { createNodeMock: () => ({ measureInWindow: (callback: (x: number, y: number, width: number, height: number) => void) => callback(0, 0, 44, 44) }) },
    );
  });
  return root!;
}

function pressableByLabel(label: string) {
  return root!.root.findByProps({ accessibilityLabel: label });
}

describe("conversation header routing on phones", () => {
  it("returns straight to bots from a directly opened chat without history", async () => {
    const openScreen = vi.fn();
    const view = await renderSurface({ screen: "bot-chat", params: { botId: bot.id, chatId: "chat-1", title: "Chat" }, openScreen });
    const pane = view.root.findByType(ChatPane);
    expect(pane.findAllByProps({ accessibilityLabel: "Open chat list" })).toHaveLength(1);
    expect(view.root.findAllByProps({ accessibilityLabel: "Open chat list" })).toHaveLength(1);
    expect(view.root.findAllByProps({ accessibilityLabel: "Back to bots" })).toHaveLength(0);
    expect(view.root.findAllByType("BotSidebar" as never)).toHaveLength(0);
    await act(async () => pressableByLabel("Open chat list").props.onPress());
    expect(openScreen).toHaveBeenCalledWith({ screenId: "bots" });
  });

  it("returns straight to bots from a directly opened room without history", async () => {
    const openScreen = vi.fn();
    const view = await renderSurface({ screen: "bot-room", params: { roomId: room.id, threadId: thread.id, title: room.name }, openScreen });
    const pane = view.root.findByType("GroupChatPane" as never);
    expect(view.root.findAllByProps({ accessibilityLabel: "Back to bots" })).toHaveLength(0);
    await act(async () => pane.props.onBack());
    expect(openScreen).toHaveBeenCalledWith({ screenId: "bots" });
  });

  it("keeps a way back when a notification opens a missing bot or room", async () => {
    const openScreen = vi.fn();
    await renderSurface({ screen: "bot-chat", params: { botId: "missing-bot" }, openScreen });
    expect(root!.root.findAllByType(ChatPane)).toHaveLength(0);
    expect(pressableByLabel("Back to bots")).toBeDefined();
    await act(async () => pressableByLabel("Back to bots").props.onPress());
    expect(openScreen).toHaveBeenCalledWith({ screenId: "bots" });

    await act(async () => root!.unmount());
    root = undefined;
    const roomOpen = vi.fn();
    await renderSurface({ screen: "bot-room", params: { roomId: "missing-room" }, openScreen: roomOpen });
    expect(pressableByLabel("Back to bots")).toBeDefined();
    await act(async () => pressableByLabel("Back to bots").props.onPress());
    expect(roomOpen).toHaveBeenCalledWith({ screenId: "bots" });
  });

  it("keeps the navigation row on other screens", async () => {
    const openScreen = vi.fn();
    const view = await renderSurface({ screen: "bot-library", params: {}, openScreen });
    expect(view.root.findAllByType("LibraryView" as never)).toHaveLength(1);
    expect(pressableByLabel("Back to bots")).toBeDefined();
    await act(async () => pressableByLabel("Back to bots").props.onPress());
    expect(openScreen).toHaveBeenCalledWith({ screenId: "bots" });
  });

  it("keeps the slide-over back path when the host has no screen routing", async () => {
    await renderSurface({ screen: "bot-chat", params: { botId: bot.id, chatId: "chat-1" } });
    expect(root!.root.findAllByType(ChatPane)).toHaveLength(1);
    expect(root!.root.findAllByProps({ accessibilityLabel: "Back to bots" })).toHaveLength(0);
    await act(async () => pressableByLabel("Open chat list").props.onPress());
    expect(root!.root.findAllByType(ChatPane)).toHaveLength(0);
    expect(root!.root.findAllByType("BotSidebar" as never)).toHaveLength(1);

    await act(async () => root!.unmount());
    root = undefined;
    await renderSurface({ screen: "bot-room", params: { roomId: room.id, threadId: thread.id } });
    const group = root!.root.findByType("GroupChatPane" as never);
    expect(typeof group.props.onBack).toBe("function");
    await act(async () => group.props.onBack());
    expect(root!.root.findAllByType("GroupChatPane" as never)).toHaveLength(0);
  });

  it("leaves desktop without a list entry and with the sidebar visible", async () => {
    const view = await renderSurface({ screen: "bot-chat", params: { botId: bot.id, chatId: "chat-1" }, compact: false });
    expect(view.root.findAllByType(ChatPane)).toHaveLength(1);
    expect(view.root.findByType(ChatPane).props.onBack).toBeUndefined();
    expect(view.root.findAllByProps({ accessibilityLabel: "Open chat list" })).toHaveLength(0);
    expect(view.root.findAllByProps({ accessibilityLabel: "Back to bots" })).toHaveLength(0);
    expect(view.root.findAllByType("BotSidebar" as never)).toHaveLength(1);
  });
});

describe("chat More menu", () => {
  it("opens Saved messages and bot settings from the phone header", async () => {
    const openScreen = vi.fn();
    await renderSurface({ screen: "bot-chat", params: { botId: bot.id, chatId: "chat-1", title: "Chat" }, openScreen });
    await act(async () => {
      pressableByLabel("More").props.onPress();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(root!.root.findByType("Modal" as never).props.title).toBe("More");
    await act(async () => pressableByLabel("Saved messages").props.onPress());
    expect(root!.root.findAll((node) => (node.type as unknown) === "Text" && node.props.children === "BookmarksSheet:Admin Bot")).toHaveLength(1);

    await act(async () => {
      pressableByLabel("More").props.onPress();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await act(async () => pressableByLabel("Open bot settings").props.onPress());
    expect(openScreen).toHaveBeenCalledWith(expect.objectContaining({ screenId: "bot-settings", params: expect.objectContaining({ botId: bot.id }) }));
  });
});

describe("remembering the last conversation", () => {
  const savePointer = (entry: unknown) => {
    state.deviceItems = { [LAST_CONVERSATION_KEY]: { value: JSON.stringify(entry), updatedAt: 1 } };
  };
  const saved = () => parseLastConversation(state.deviceItems[LAST_CONVERSATION_KEY]?.value);

  it("remembers an open room topic for the next entry", async () => {
    await renderSurface({ screen: "bot-room", params: { roomId: room.id, threadId: thread.id, title: room.name }, openScreen: vi.fn() });
    expect(saved()).toEqual({ kind: "room", hostId: "local", roomId: room.id, threadId: thread.id, title: room.name });
  });

  it("remembers an open private chat", async () => {
    await renderSurface({ screen: "bot-chat", params: { botId: bot.id, chatId: "chat-1", title: "Chat" }, openScreen: vi.fn() });
    expect(saved()).toEqual({ kind: "chat", hostId: "local", botId: bot.id, chatId: "chat-1", title: bot.name });
  });

  it("keeps the previous conversation while a new chat is only a draft", async () => {
    savePointer({ kind: "room", hostId: "local", roomId: room.id, threadId: thread.id, title: room.name });
    await renderSurface({ screen: "bot-chat", params: { botId: bot.id, draftId: "draft-1", title: bot.name }, openScreen: vi.fn() });
    expect(saved()).toEqual({ kind: "room", hostId: "local", roomId: room.id, threadId: thread.id, title: room.name });
  });

  it("resumes the saved room from the command center", async () => {
    savePointer({ kind: "room", hostId: "local", roomId: room.id, threadId: thread.id, title: room.name });
    const openScreen = vi.fn();
    await renderSurface({ screen: "bots", params: { resume: "1" }, openScreen });
    expect(openScreen).toHaveBeenCalledWith({ screenId: "bot-room", params: { roomId: room.id, threadId: thread.id, title: room.name } });
  });

  it("resumes the saved private chat from the command center", async () => {
    savePointer({ kind: "chat", hostId: "local", botId: bot.id, chatId: "chat-1", title: bot.name });
    const openScreen = vi.fn();
    await renderSurface({ screen: "bots", params: { resume: "1" }, openScreen });
    expect(openScreen).toHaveBeenCalledWith({ screenId: "bot-chat", params: { botId: bot.id, chatId: "chat-1", title: bot.name } });
  });

  it("falls back to the list and clears a stale saved conversation", async () => {
    savePointer({ kind: "room", hostId: "local", roomId: "missing-room", threadId: "topic-1", title: "Gone" });
    const openScreen = vi.fn();
    await renderSurface({ screen: "bots", params: { resume: "1" }, openScreen });
    expect(openScreen).toHaveBeenCalledWith({ screenId: "bots" });
    expect(saved()).toBeNull();
  });

  it("does not auto-resume when the list is opened directly", async () => {
    savePointer({ kind: "room", hostId: "local", roomId: room.id, threadId: thread.id, title: room.name });
    const openScreen = vi.fn();
    await renderSurface({ screen: "bots", params: {}, openScreen });
    expect(openScreen).not.toHaveBeenCalled();
  });
});
