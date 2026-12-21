import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BotsSurface } from "../client/BotsSurface";
import { botSettings, type BotSettingsValues, type GroupChat } from "../shared/bot";
import { groupTaskUpdateRpc, groupTasksRpc } from "../shared/rpc";
import { makeBot } from "./helpers";

const host = vi.hoisted(() => ({
  ready: false,
  values: {} as unknown,
  tasks: [] as unknown[],
  saved: [] as unknown[],
  taskUpdates: [] as unknown[],
  openScreen: vi.fn(),
  toastError: vi.fn(),
  api: {
    agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false }, subscription: { release: async () => {} } }), subscribe: () => () => {} },
    providers: { snapshot: async () => ({ entries: [] }) },
  },
}));

vi.mock("@getpaseo/plugin/client", () => ({
  usePaseo: () => host.api,
  useHosts: () => [],
  useRpc: (contract: unknown) => async (input: unknown) => {
    if (contract === groupTasksRpcRef) return { tasks: host.tasks };
    if (contract === groupTaskUpdateRpcRef) {
      host.taskUpdates.push(input);
      return { task: (host.tasks as { id: string }[]).find((task) => task.id === (input as { id: string }).id) ?? null };
    }
    return {};
  },
  useSubscription: () => ({ status: "live" }),
  useSettings: (definition: { id: string; schema: { parse(input: unknown): unknown } }) => host.ready
    ? {
        status: "ready",
        values: definition.schema.parse(definition.id === "bots" ? host.values ?? {} : {}),
        revision: "test",
        save: async (next: unknown) => {
          if (definition.id === "bots") host.saved.push(next);
          return true;
        },
        reload: async () => {},
        set: async () => {},
        write: async () => {},
        reset: async () => {},
      }
    : { status: "loading" },
  defineTranslations: (definition: { resources: unknown }) => ({ ...definition, message: (key: string) => key }),
  useTranslation: () => ({ locale: "en", t: (key: string) => key }),
  getPaseoClient: () => host.api,
  openExternalUrl: () => {},
}));
const groupTaskUpdateRpcRef = groupTaskUpdateRpc;
const groupTasksRpcRef = groupTasksRpc;

vi.mock("@getpaseo/plugin/client/ui", () => ({
  Icon: "Icon", ScrollView: "ScrollView", FlatList: "FlatList", TextInput: "TextInput",
  SettingsRow: "SettingsRow", SettingsCard: "SettingsCard", SettingsAction: "SettingsAction",
  SettingsSection: "SettingsSection", SettingsSelect: "SettingsSelect", SettingsSwitch: "SettingsSwitch", SettingsInput: "SettingsInput",
  Modal: Object.assign(() => null, { Content: "ModalContent" }),
  useToast: () => ({ error: host.toastError }),
}));
vi.mock("react-native", async () => {
  const { createElement } = await import("react");
  return {
    View: "View", Text: "Text", Image: "Image", ActivityIndicator: "ActivityIndicator",
    Pressable: ({ children, ...props }: { children: React.ReactNode | ((state: { pressed: boolean }) => React.ReactNode) }) => createElement("Pressable", props, typeof children === "function" ? children({ pressed: false }) : children),
    Platform: { OS: "web", select: (options: Record<string, unknown>) => options.web ?? options.default },
    Dimensions: { get: () => ({ width: 1200, height: 800 }) },
    Keyboard: { addListener: () => ({ remove() {} }) },
    TurboModuleRegistry: { get: () => null }, NativeModules: {},
    AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
    Animated: { Value: class { interpolate() { return {}; } }, View: "AnimatedView", loop: () => ({ start() {}, stop() {} }), timing: () => ({}), sequence: () => ({}) },
    Easing: { linear() {} },
  };
});
vi.mock("../client/GroupChatPane", async () => {
  const ReactModule = await import("react");
  return { GroupChatPane: (props: Record<string, unknown>) => ReactModule.createElement("GroupChatPaneProbe", props) };
});

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReactTestRenderer | undefined;
let queryClient: QueryClient | undefined;
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  queryClient?.clear();
  host.ready = false;
  host.values = {};
  host.tasks = [];
  host.saved = [];
  host.taskUpdates = [];
  host.openScreen.mockReset();
  host.toastError.mockReset();
});

const at = "2026-12-02T00:00:00.000Z";
const worker = makeBot({ id: "bot-worker", name: "Worker" });
const room: GroupChat = { id: "room-1", name: "Room", groupId: null, members: [{ botId: worker.id }], threads: [{ id: "topic-1", title: "Main", members: [{ botId: worker.id, agentId: "agent-1" }], createdAt: at, updatedAt: at }], createdAt: at, updatedAt: at };
const task = (overrides: Record<string, unknown> = {}) => ({ id: "task-1", roomId: "room-1", threadId: "task-thread", title: "Prepare", brief: "", assigneeBotId: worker.id, status: "doing", createdBy: "user", notes: [], runs: [], createdAt: at, updatedAt: at, ...overrides });

async function mountSurface(compact = false, params: Record<string, string> = { roomId: "room-1", threadId: "topic-1", title: "Room" }) {
  host.ready = true;
  host.values = botSettings.schema.parse({ bots: [worker], groupChats: [room] });
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root = create(
      <QueryClientProvider client={queryClient!}>
        <BotsSurface
          theme={{ colors: { surface0: "#ffffff", surface1: "#eeeeee", surface2: "#dddddd", foreground: "#111111", foregroundMuted: "#666666", accent: "#0000ff", border: "#cccccc" } } as never}
          host={{ id: "local", label: "Test host" } as never}
          layout={{ compact, platform: "web" } as never}
          navigation={{} as never}
          params={params}
          screen="bot-room"
          openScreen={host.openScreen}
        />
      </QueryClientProvider>,
    );
  });
  return root!.root;
}

async function mount(compact = false, params: Record<string, string> = { roomId: "room-1", threadId: "topic-1", title: "Room" }) {
  const surface = await mountSurface(compact, params);
  return surface.findByType("GroupChatPaneProbe" as never);
}

describe("room task topic authority", () => {
  it("keeps an existing ledger threadId without minting a second topic", async () => {
    const pane = await mount();
    let result: string | null = null;
    await act(async () => { result = await pane.props.onEnsureTaskThread(task()); });
    expect(result === "task-thread" || result === null).toBe(true);
    expect(host.saved).toHaveLength(0);
    expect(host.taskUpdates).toHaveLength(0);
  });

  it("links the ledger before idempotently saving the new topic", async () => {
    const pane = await mount();
    let result: string | null = null;
    await act(async () => { result = await pane.props.onEnsureTaskThread(task({ threadId: null })); });
    expect(typeof result).toBe("string");
    const saved = host.saved[0] as BotSettingsValues;
    expect(saved.groupChats![0]!.threads.some((thread) => thread.id === result)).toBe(true);
    expect(host.taskUpdates).toContainEqual({ id: "task-1", threadId: result });
  });

  it("returns the ledger's thread when a stale owned topic conflicts with it", async () => {
    host.tasks = [task({ threadId: "ledger-thread" })];
    const pane = await mount();
    let result: string | null = null;
    await act(async () => { result = await pane.props.onEnsureTaskThread(task({ threadId: null })); });
    expect(result).toBe("ledger-thread");
  });

  it("pushes a routed room route when switching topic in the same room", async () => {
    const pane = await mount(true);
    await act(async () => { pane.props.onOpenThread("topic-2"); });
    expect(host.openScreen).toHaveBeenCalledWith(expect.objectContaining({
      screenId: "bot-room",
      params: expect.objectContaining({ roomId: "room-1", threadId: "topic-2" }),
    }));
  });

  it("shows an explicit unavailable state for a deleted topic instead of silently switching", async () => {
    const surface = await mountSurface(true, { roomId: "room-1", threadId: "deleted-thread", title: "Room" });
    expect(surface.findAllByType("GroupChatPaneProbe" as never)).toHaveLength(0);
    const alert = surface.findByProps({ accessibilityRole: "alert" });
    expect(alert.props.children).toBe("This topic is no longer available.");
    await act(async () => { surface.findByProps({ accessibilityLabel: "Open latest topic" }).props.onPress(); });
    expect(host.openScreen).toHaveBeenCalledWith(expect.objectContaining({
      screenId: "bot-room",
      params: expect.objectContaining({ roomId: "room-1", threadId: "topic-1" }),
    }));
  });

  it("preserves a task topic once without duplicating threads", async () => {
    const pane = await mount();
    const value = task({
      runs: [{ id: "run-1", requestKey: "k", agentId: "agent-task", threadId: "task-thread", assigneeBotId: worker.id, sourceThreadId: "topic-1", sourceAgentId: "agent-1", state: "finished", result: "done", resultTurnId: null, error: null, noticeVersion: 0, deliveredVersion: 0, hidden: false, createdAt: at, updatedAt: at }],
      status: "done",
    });
    await act(async () => { await pane.props.onPreserveTaskThreads(value); });
    await act(async () => { await pane.props.onPreserveTaskThreads(value); });
    const saved = host.saved.at(-1) as BotSettingsValues;
    expect(saved.groupChats![0]!.threads.filter((thread) => thread.id === "task-thread")).toHaveLength(1);
  });
});
