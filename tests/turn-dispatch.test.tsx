import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GroupChatPane } from "../client/GroupChatPane";
import { Composer } from "../client/chat/Composer";
import { AppI18n } from "../client/i18n";
import { clearGroupQueue, enqueueGroupMessage, pauseGroupQueuedTarget, readGroupQueuedMessages, updateGroupQueuedMessage } from "../client/chat/group-queue";
import { readQueuedMessages } from "../client/chat/composer/drafts";
import { buildRows } from "../client/chat/stream/model";
import type { Bot } from "../shared/bot";
import { makeBot } from "./helpers";

interface AgentState {
  status: string;
  activeTurn?: { turnId?: string } | null;
  pendingPermissions?: { id: string }[];
  loading?: boolean;
  error?: string | null;
}

const ui = vi.hoisted(() => ({
  agents: {} as Record<string, AgentState>,
  refresh: {} as Record<string, unknown>,
  handles: new Map<string, any>(),
  hostQueues: new Map<string, unknown[]>(),
  watchers: new Map<string, (event: { items: unknown[] }) => void>(),
  saves: [] as { key: string; items: unknown[] }[],
  toast: { error: vi.fn(), success: vi.fn(), show: vi.fn() },
  draftStorage: { readItemSync: () => null, readItem: async () => null, subscribe: () => () => {}, writeItem: async () => {} },
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios", select: (options: Record<string, unknown>) => options.ios ?? options.default },
  View: "View", Text: "Text", Image: "Image", Pressable: "Pressable", ActivityIndicator: "ActivityIndicator",
  useWindowDimensions: () => ({ width: 1200, height: 880 }),
}));

vi.mock("@getpaseo/plugin/client", async () => {
  const React = await import("react");
  return {
    useRpc: (contract: { name?: string }) => async (input: any) => {
      if (contract?.name === "bots.chat-queue.put") {
        ui.saves.push(input);
        ui.hostQueues.set(input.key, input.items);
      }
      return { ok: true };
    },
    useSubscription: (contract: { name?: string }, input: { key?: string }, onEvent: (event: { items: unknown[] }) => void) => {
      const key = input?.key;
      React.useEffect(() => {
        if (contract?.name === "bots.chat-queue.watch" && key) {
          ui.watchers.set(key, onEvent);
          const items = ui.hostQueues.get(key) ?? [];
          const timer = setTimeout(() => onEvent({ items }), 0);
          return () => {
            clearTimeout(timer);
            if (ui.watchers.get(key) === onEvent) ui.watchers.delete(key);
          };
        }
      }, [contract?.name, key]);
      return { status: "live" };
    },
    defineTranslations: (definition: object) => ({ ...definition, message: (key: string) => key }),
    useTranslation: () => ({ locale: "zh-CN", t: (key: string) => key }),
  };
});

vi.mock("@getpaseo/plugin/client/ui", async () => {
  const React = await import("react");
  const Plain = ({ children }: { children?: import("react").ReactNode }) => React.createElement("Plain", null, children);
  return {
    Icon: "Icon",
    TextInput: "TextInput",
    ScrollView: React.forwardRef((props: object, ref) => {
      React.useImperativeHandle(ref, () => ({ scrollToEnd() {}, scrollTo() {} }));
      return React.createElement("ScrollView", props);
    }),
    useToast: () => ui.toast,
    SettingsAction: Plain,
    SettingsCard: Plain,
    SettingsRow: Plain,
    Modal: Object.assign(
      ({ children, open, title }: { children?: import("react").ReactNode; open?: boolean; title?: string }) =>
        (open ? React.createElement(React.Fragment, null, title ? React.createElement("Text", null, title) : null, children) : null),
      { Content: ({ children }: { children?: import("react").ReactNode }) => React.createElement(React.Fragment, null, children) },
    ),
  };
});

vi.mock("../client/useBotSettings", () => ({ useBotSettings: () => ({ settings: { status: "loading" }, commit: vi.fn(async () => true) }) }));
vi.mock("../client/useChat", () => ({
  useChat: (_api: unknown, agentId: string | null) => {
    const state = agentId ? ui.agents[agentId] : undefined;
    const loading = state?.loading ?? false;
    const error = state?.error ?? null;
    const agent = !state || loading || error ? null : agentSnapshot(agentId!);
    return { entries: [], agent, loading, error, hasOlder: false, loadingOlder: false, retrying: false, loadOlder: vi.fn(), retry: vi.fn() };
  },
}));
vi.mock("../client/data", () => ({ useBotHost: () => ({ api: api(), key: "local", label: "Test", isLocal: true, online: true }) }));
vi.mock("../client/GroupTasks", () => ({ useGroupTasks: () => ({ data: undefined, isLoading: false }), TasksButton: "TasksButton", TaskStatusPill: "TaskStatusPill", TasksPanel: "TasksPanel" }));
vi.mock("../client/chat/composer/storage", () => ({ useDeviceStorage: () => ui.draftStorage }));
vi.mock("../client/typography", () => ({ ui: (size: number) => size, content: () => 14 }));
vi.mock("../client/Avatar", () => ({ Avatar: "Avatar" }));
vi.mock("../client/GroupChatAvatar", () => ({ GroupChatAvatar: "GroupChatAvatar" }));
vi.mock("../client/AttachmentPill", () => ({ AttachmentPill: "AttachmentPill", PendingAttachmentPill: "PendingAttachmentPill" }));
vi.mock("../client/chat/Permission", () => ({ PermissionCard: "PermissionCard" }));
vi.mock("../client/chat/stream/model", () => ({ buildRows: vi.fn() }));
vi.mock("../client/chat/stream/rows", () => ({ RowFrame: "RowFrame", RowActions: "RowActions", RowContent: "RowContent" }));
vi.mock("../client/chat/stream/ui", () => ({ ScrollToBottomButton: "ScrollToBottomButton" }));
vi.mock("../shared/chat", () => ({ startBotChat: vi.fn() }));
vi.mock("../shared/uuid", () => ({ newUuid: () => "new-agent" }));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function agentSnapshot(id: string) {
  const state = ui.agents[id];
  if (!state || state.loading || state.error) return null;
  return {
    id,
    title: "Chat",
    status: state.status,
    activeTurn: state.activeTurn ?? null,
    pendingPermissions: state.pendingPermissions ?? [],
    archivedAt: null,
    currentModeId: null,
    labels: {},
    cwd: "",
  };
}

function handleFor(id: string) {
  let handle = ui.handles.get(id);
  if (!handle) {
    handle = {
      id,
      refresh: vi.fn(async () => (ui.refresh[id] !== undefined ? ui.refresh[id] : { agent: agentSnapshot(id) })),
      reload: vi.fn(async () => undefined),
      respondToPermission: vi.fn(async () => undefined),
      send: vi.fn(async () => undefined),
      commands: vi.fn(async () => ({ commands: [] })),
      setMetadata: vi.fn(async () => ({ ok: true })),
      subscribe: () => () => undefined,
      current: () => agentSnapshot(id),
      timeline: { subscribe: () => () => undefined, refetch: async () => ({ entries: [], epoch: "one", startCursor: null, endCursor: null, hasOlder: false, hasNewer: false, error: null, agent: agentSnapshot(id) }) },
    };
    ui.handles.set(id, handle);
  }
  return handle;
}

function api() {
  return { agents: { ref: (id: string) => handleFor(id), list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }), subscribe: () => () => undefined } };
}

const colors = {
  surface0: "#fff", surface1: "#eee", surface2: "#e6e6e6", border: "#ccc", accent: "#00f", accentForeground: "#fff",
  foreground: "#111", foregroundMuted: "#444", statusDanger: "#d00", statusSuccess: "#080", statusWarning: "#a60",
} as never;
const at = "2026-01-01T00:00:00.000Z";

let root: ReactTestRenderer | undefined;
let serial = 0;

beforeEach(() => {
  serial += 1;
  ui.agents = {};
  ui.refresh = {};
  ui.handles.clear();
  ui.hostQueues.clear();
  ui.watchers.clear();
  ui.saves = [];
  ui.toast.error.mockReset();
  ui.toast.success.mockReset();
  ui.toast.show.mockReset();
  vi.mocked(buildRows).mockReturnValue([{ key: "old", kind: "assistant", text: "Original task in progress", timestamp: 1 }] as never);
  vi.useFakeTimers();
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  clearGroupQueue(`room-${serial}:topic-${serial}`);
  vi.useRealTimers();
  vi.clearAllMocks();
});

async function advance(ms = 50) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

async function emitHost(key: string, items: unknown[]) {
  const watcher = ui.watchers.get(key);
  expect(watcher, `missing queue watcher for ${key}`).toBeTruthy();
  ui.hostQueues.set(key, items);
  await act(async () => { watcher!({ items }); });
  await advance(50);
}

function byLabel(label: string) {
  return root!.root.findAll((node) => node.props?.accessibilityLabel === label && typeof node.props.onPress === "function");
}

async function press(label: string, index = 0) {
  const nodes = byLabel(label);
  expect(nodes.length, `missing button "${label}"`).toBeGreaterThan(index);
  await act(async () => { nodes[index]!.props.onPress(); });
  await advance(50);
}

function input() {
  return root!.root.findByType("TextInput" as never);
}

async function type(text: string) {
  await act(async () => { input().props.onChangeText(text); });
}

async function pressEnter(meta = false) {
  const preventDefault = vi.fn();
  await act(async () => { input().props.onKeyPress({ nativeEvent: { key: "Enter", metaKey: meta }, preventDefault }); });
  await advance(50);
}

async function pressEscape() {
  const preventDefault = vi.fn();
  await act(async () => { input().props.onKeyPress({ nativeEvent: { key: "Escape" }, preventDefault }); });
  await advance(50);
}

function allText() {
  return root!.root.findAllByType("Text" as never).map((node) => node.props.children).flat(Infinity).join(" ");
}

const host = () => ({ key: "local", label: "Test", isLocal: true, online: true, api: api() });

function composerElement(bot: Bot, agentId: string) {
  const snapshot = agentSnapshot(agentId);
  const state = ui.agents[agentId];
  return (
    <AppI18n>
      <Composer
        colors={colors}
        bot={bot}
        host={host() as never}
        agentId={agentId}
        agent={snapshot as never}
        snapshotKnown={!(state?.loading || state?.error)}
        running={snapshot?.status === "running" || snapshot?.status === "initializing"}
        layout={{ compact: false, platform: "web" }}
        bottomInset={0}
        onStart={vi.fn()}
      />
    </AppI18n>
  );
}

async function mountComposer() {
  const bot = makeBot({ id: `bot-${serial}`, name: "Inbox" });
  const agentId = `agent-${serial}`;
  ui.agents[agentId] ??= { status: "running", activeTurn: { turnId: "turn-1" } };
  await act(async () => { root = create(composerElement(bot, agentId), { createNodeMock: () => ({ scrollToEnd() {}, scrollTo() {}, focus() {}, blur() {} }) }); });
  await advance(0);
  return { bot, agentId, draftKey: `agent:local:${agentId}`, handle: handleFor(agentId) };
}

async function rerenderComposer(bot: Bot, agentId: string) {
  await act(async () => { root!.update(composerElement(bot, agentId)); });
  await advance(50);
}

function roomProps(bots: Bot[]) {
  const thread = {
    id: `topic-${serial}`,
    title: "Topic",
    members: bots.map((bot) => ({ botId: bot.id, agentId: `agent-${bot.id}` })),
    createdAt: at,
    updatedAt: at,
  };
  const room = {
    id: `room-${serial}`,
    name: "Room",
    groupId: null,
    members: bots.map((bot) => ({ botId: bot.id })),
    threads: [thread],
    createdAt: at,
    updatedAt: at,
  };
  return {
    colors,
    layout: { compact: false, platform: "web" as const },
    bottomInset: 0,
    bots,
    groupChat: room,
    thread,
    leadId: bots[0]!.id,
    library: { skills: [], mcpServers: [] },
    localHost: { id: "local", label: "Test" },
    onThreads: async () => true,
  };
}

async function mountRoom(states: { running?: string[]; idle?: string[] } = {}) {
  const alice = makeBot({ id: `bot-alice-${serial}`, name: "Alice" });
  const bob = makeBot({ id: `bot-bob-${serial}`, name: "Bob" });
  const bots = [alice, bob];
  for (const bot of bots) {
    const agentId = `agent-${bot.id}`;
    ui.agents[agentId] = states.running?.includes(bot.name) ? { status: "running", activeTurn: { turnId: `${bot.name}-turn` } } : { status: "idle", activeTurn: null, pendingPermissions: [] };
  }
  const props = roomProps(bots);
  await act(async () => { root = create(<AppI18n><GroupChatPane {...props} /></AppI18n>, { createNodeMock: () => ({ scrollToEnd() {}, scrollTo() {}, focus() {}, blur() {} }) }); });
  await advance(0);
  const rerender = async () => {
    await act(async () => { root!.update(<AppI18n><GroupChatPane {...roomProps(bots)} /></AppI18n>); });
    await advance(50);
  };
  return {
    alice,
    bob,
    bots,
    props,
    queueKey: `${props.groupChat.id}:${props.thread.id}`,
    agentAlice: `agent-${alice.id}`,
    agentBob: `agent-${bob.id}`,
    handleAlice: handleFor(`agent-${alice.id}`),
    handleBob: handleFor(`agent-${bob.id}`),
    rerender,
  };
}

describe("private composer queue safety", () => {
  it("queues input while busy and drains with an explicit queue behavior once idle", async () => {
    const { bot, agentId, draftKey, handle } = await mountComposer();
    await type("hello");
    await press("排队发送");
    expect(handle.send).not.toHaveBeenCalled();
    expect(readQueuedMessages(draftKey)).toHaveLength(1);
    expect(byLabel("引导这条排队消息")).toHaveLength(1);

    ui.agents[agentId] = { status: "idle", activeTurn: null, pendingPermissions: [] };
    await rerenderComposer(bot, agentId);
    await advance(100);
    expect(handle.send).toHaveBeenCalledTimes(1);
    expect(handle.send.mock.calls[0]![0]).toContain("hello");
    expect(handle.send.mock.calls[0]![1]).toMatchObject({ activeTurnBehavior: "queue", messageId: expect.any(String) });
    expect(handle.send.mock.calls[0]![1]).not.toHaveProperty("sourceAgentId");
    expect(handle.reload).not.toHaveBeenCalled();
    expect(handle.respondToPermission).not.toHaveBeenCalled();
    expect(readQueuedMessages(draftKey)).toHaveLength(0);
  });

  it("keeps a message queued behind a pending permission instead of interrupting it", async () => {
    const mounted = await mountComposer();
    const { bot, agentId, draftKey, handle } = mounted;
    ui.agents[agentId] = { status: "running", activeTurn: { turnId: "turn-1" }, pendingPermissions: [{ id: "p1" }] };
    await rerenderComposer(bot, agentId);
    await type("wait for approval");
    await press("排队发送");
    expect(handle.send).not.toHaveBeenCalled();
    expect(handle.respondToPermission).not.toHaveBeenCalled();
    expect(handle.reload).not.toHaveBeenCalled();
    expect(readQueuedMessages(draftKey)).toHaveLength(1);

    ui.agents[agentId] = { status: "idle", activeTurn: null, pendingPermissions: [] };
    await rerenderComposer(bot, agentId);
    await advance(100);
    expect(handle.send).toHaveBeenCalledTimes(1);
    expect(handle.send.mock.calls[0]![1]).toMatchObject({ activeTurnBehavior: "queue" });
  });

  it("sends immediately with explicit queue when the UI snapshot is stale idle", async () => {
    const { bot, agentId, handle } = await mountComposer();
    ui.agents[agentId] = { status: "idle", activeTurn: null, pendingPermissions: [] };
    ui.refresh[agentId] = { agent: { status: "running", activeTurn: { turnId: "turn-9" }, pendingPermissions: [] } };
    await rerenderComposer(bot, agentId);
    await type("stale ui");
    await press("发送消息");
    expect(handle.send).toHaveBeenCalledTimes(1);
    expect(handle.send.mock.calls[0]![1]).toMatchObject({ activeTurnBehavior: "queue" });
    expect(handle.reload).not.toHaveBeenCalled();
  });

  it("treats an idle status with an activeTurn as busy", async () => {
    const { bot, agentId, draftKey, handle } = await mountComposer();
    ui.agents[agentId] = { status: "idle", activeTurn: { turnId: "turn-1" }, pendingPermissions: [] };
    await rerenderComposer(bot, agentId);
    await type("still running");
    expect(byLabel("排队发送")).toHaveLength(1);
    await press("排队发送");
    expect(handle.send).not.toHaveBeenCalled();
    expect(readQueuedMessages(draftKey)).toHaveLength(1);

    ui.agents[agentId] = { status: "idle", activeTurn: null, pendingPermissions: [] };
    await rerenderComposer(bot, agentId);
    await advance(100);
    expect(handle.send).toHaveBeenCalledTimes(1);
    expect(handle.send.mock.calls[0]![1]).toMatchObject({ activeTurnBehavior: "queue" });
  });

  it("keeps FIFO order when new input arrives while an already dequeued message has not reported running", async () => {
    const { bot, agentId, draftKey, handle } = await mountComposer();
    await type("B");
    await pressEnter();
    await type("C");
    await pressEnter(true);
    expect(handle.send).not.toHaveBeenCalled();
    expect(readQueuedMessages(draftKey).map((entry) => entry.text)).toEqual(["B", "C"]);

    // B drains; the UI still shows idle before the daemon reports running.
    ui.agents[agentId] = { status: "idle", activeTurn: null, pendingPermissions: [] };
    await rerenderComposer(bot, agentId);
    await advance(100);
    expect(handle.send).toHaveBeenCalledTimes(1);
    expect(handle.send.mock.calls[0]![0]).toContain("B");

    await type("D");
    await pressEnter();
    expect(handle.send).toHaveBeenCalledTimes(1);
    expect(readQueuedMessages(draftKey).map((entry) => entry.text)).toEqual(["C", "D"]);

    ui.agents[agentId] = { status: "running", activeTurn: { turnId: "turn-2" } };
    await rerenderComposer(bot, agentId);
    ui.agents[agentId] = { status: "idle", activeTurn: null, pendingPermissions: [] };
    await rerenderComposer(bot, agentId);
    await advance(100);
    expect(handle.send).toHaveBeenCalledTimes(2);
    expect(handle.send.mock.calls[1]![0]).toContain("C");
    expect(readQueuedMessages(draftKey).map((entry) => entry.text)).toEqual(["D"]);
  });

  it("keeps an in-flight queued item in the host queue until the send is confirmed", async () => {
    const bot = makeBot({ id: `bot-${serial}`, name: "Inbox" });
    const agentId = `agent-${serial}`;
    const draftKey = `agent:local:${agentId}`;
    ui.agents[agentId] = { status: "idle", activeTurn: null, pendingPermissions: [] };
    ui.hostQueues.set(draftKey, [{ id: "q1", messageId: "m-stable", text: "queued", attachments: [] }]);
    let confirm!: () => void;
    const handle = handleFor(agentId);
    handle.send.mockImplementation(() => new Promise<void>((resolve) => { confirm = resolve; }));
    await act(async () => { root = create(composerElement(bot, agentId), { createNodeMock: () => ({ scrollToEnd() {}, scrollTo() {}, focus() {}, blur() {} }) }); });
    await advance(50);
    expect(handle.send).toHaveBeenCalledTimes(1);
    expect(handle.send.mock.calls[0]![1]).toMatchObject({ messageId: "m-stable", activeTurnBehavior: "queue" });
    expect(ui.hostQueues.get(draftKey)?.map((entry: any) => entry.id)).toEqual(["q1"]);
    await act(async () => { confirm(); await Promise.resolve(); });
    await advance(50);
    expect(ui.hostQueues.get(draftKey) ?? []).toEqual([]);
  });

  it("does not auto-send a paused queue restored from the host and resumes it with the stored id", async () => {
    const bot = makeBot({ id: `bot-${serial}`, name: "Inbox" });
    const agentId = `agent-${serial}`;
    const draftKey = `agent:local:${agentId}`;
    ui.agents[agentId] = { status: "idle", activeTurn: null, pendingPermissions: [] };
    ui.hostQueues.set(draftKey, [{ id: "q1", messageId: "receipt-1", text: "paused message", attachments: [], paused: true }]);
    const handle = handleFor(agentId);
    await act(async () => { root = create(composerElement(bot, agentId), { createNodeMock: () => ({ scrollToEnd() {}, scrollTo() {}, focus() {} }) }); });
    await advance(100);
    expect(handle.send).not.toHaveBeenCalled();
    expect(byLabel("恢复队列")).toHaveLength(1);
    expect(allText()).toContain("paused message");

    await press("恢复队列");
    await advance(100);
    expect(handle.send).toHaveBeenCalledTimes(1);
    expect(handle.send.mock.calls[0]![0]).toContain("paused message");
    expect(handle.send.mock.calls[0]![1]).toMatchObject({ messageId: "receipt-1", activeTurnBehavior: "queue" });
  });

  it("keeps a failed queue item and retries it with the same messageId only after Resume", async () => {
    const mounted = await mountComposer();
    const { bot, agentId, draftKey, handle } = mounted;
    await type("retry me");
    await pressEnter();
    handle.send.mockRejectedValueOnce(new Error("offline"));
    ui.agents[agentId] = { status: "idle", activeTurn: null, pendingPermissions: [] };
    await rerenderComposer(bot, agentId);
    await advance(100);
    expect(handle.send).toHaveBeenCalledTimes(1);
    const firstId = handle.send.mock.calls[0]![1].messageId;
    expect(readQueuedMessages(draftKey)).toHaveLength(1);
    expect(byLabel("恢复队列")).toHaveLength(1);

    await advance(2000);
    expect(handle.send).toHaveBeenCalledTimes(1);

    await press("恢复队列");
    await advance(100);
    expect(handle.send).toHaveBeenCalledTimes(2);
    expect(handle.send.mock.calls[1]![1].messageId).toBe(firstId);
    expect(handle.send.mock.calls[1]![1]).toMatchObject({ activeTurnBehavior: "queue" });
    expect(readQueuedMessages(draftKey)).toHaveLength(0);
  });

  it("does not let a new input resume a Stop-paused queue", async () => {
    const mounted = await mountComposer();
    const { bot, agentId, draftKey, handle } = mounted;
    await type("old queued");
    await pressEnter();
    await press("停止运行");
    expect(byLabel("停止")).toHaveLength(1);
    await press("停止");
    expect(handle.reload).toHaveBeenCalledTimes(1);
    expect(readQueuedMessages(draftKey)[0]?.paused).toBe(true);

    ui.agents[agentId] = { status: "idle", activeTurn: null, pendingPermissions: [] };
    await rerenderComposer(bot, agentId);
    expect(handle.send).not.toHaveBeenCalled();
    await type("new message");
    await pressEnter();
    expect(handle.send).not.toHaveBeenCalled();
    expect(readQueuedMessages(draftKey).map((entry) => entry.text)).toEqual(["old queued", "new message"]);
    expect(readQueuedMessages(draftKey).every((entry) => entry.paused)).toBe(true);

    await press("恢复队列");
    await advance(100);
    expect(handle.send).toHaveBeenCalledTimes(1);
    expect(handle.send.mock.calls[0]![0]).toContain("old queued");
  });
});

describe("private Steer, Send now and Stop dialogs", () => {
  it("sends a human steer only after the explicit confirmation dialog", async () => {
    const { agentId, draftKey, handle } = await mountComposer();
    await type("first");
    await pressEnter();
    await type("second");
    await pressEnter();
    expect(readQueuedMessages(draftKey).map((entry) => entry.text)).toEqual(["first", "second"]);

    const steer = byLabel("引导这条排队消息");
    await act(async () => { steer[1]!.props.onPress(); });
    await advance(50);
    expect(handle.send).not.toHaveBeenCalled();
    expect(allText()).toContain("替换当前轮次");
    expect(allText()).toContain("权限");
    expect(allText()).toContain("立即引导");
    expect(allText()).toContain("保留排队");
    await press("保留排队");
    expect(readQueuedMessages(draftKey).map((entry) => entry.text)).toEqual(["first", "second"]);

    await act(async () => { byLabel("引导这条排队消息")[1]!.props.onPress(); });
    await advance(50);
    await press("立即引导");
    expect(handle.send).toHaveBeenCalledTimes(1);
    expect(handle.send.mock.calls[0]![0]).toContain("second");
    expect(handle.send.mock.calls[0]![1]).toMatchObject({ activeTurnBehavior: "steer", messageId: expect.any(String) });
    expect(handle.send.mock.calls[0]![1]).not.toHaveProperty("sourceAgentId");
    expect(readQueuedMessages(draftKey).map((entry) => entry.text)).toEqual(["first"]);
    expect(ui.agents[agentId]!.status).toBe("running");
  });

  it("keeps a queued message when a confirmed steer fails", async () => {
    const { draftKey, handle } = await mountComposer();
    await type("first");
    await pressEnter();
    handle.send.mockRejectedValueOnce(new Error("offline"));
    await act(async () => { byLabel("引导这条排队消息")[0]!.props.onPress(); });
    await advance(50);
    await press("立即引导");
    expect(handle.send).toHaveBeenCalledTimes(1);
    expect(handle.send.mock.calls[0]![1]).toMatchObject({ activeTurnBehavior: "steer" });
    expect(readQueuedMessages(draftKey).map((entry) => entry.text)).toEqual(["first"]);
    expect(allText()).toContain("offline");
  });

  it("makes Send now safe while busy and resumes the queue when idle", async () => {
    const { draftKey, handle } = await mountComposer();
    await type("a");
    await pressEnter();
    await type("b");
    await pressEnter();
    // While busy, Send now explains that it will only move the message to the front.
    await act(async () => { byLabel("立即发送排队消息")[1]!.props.onPress(); });
    await advance(50);
    expect(handle.send).not.toHaveBeenCalled();
    expect(allText()).toContain("无法安全中断");
    await press("本轮结束后优先发送");
    expect(readQueuedMessages(draftKey).map((entry) => entry.text)).toEqual(["b", "a"]);
    expect(handle.send).not.toHaveBeenCalled();
  });

  it("resumes a paused idle queue through Send now and sends the selected item first", async () => {
    const bot = makeBot({ id: `bot-${serial}`, name: "Inbox" });
    const agentId = `agent-${serial}`;
    const draftKey = `agent:local:${agentId}`;
    ui.agents[agentId] = { status: "idle", activeTurn: null, pendingPermissions: [] };
    ui.hostQueues.set(draftKey, [
      { id: "q1", messageId: "m-a", text: "a", attachments: [], paused: true },
      { id: "q2", messageId: "m-b", text: "b", attachments: [], paused: true },
    ]);
    const handle = handleFor(agentId);
    await act(async () => { root = create(composerElement(bot, agentId), { createNodeMock: () => ({ scrollToEnd() {}, scrollTo() {}, focus() {} }) }); });
    await advance(100);
    expect(handle.send).not.toHaveBeenCalled();
    await act(async () => { byLabel("立即发送排队消息")[1]!.props.onPress(); });
    await advance(100);
    expect(handle.send).toHaveBeenCalledTimes(1);
    expect(handle.send.mock.calls[0]![0]).toContain("b");
    expect(handle.send.mock.calls[0]![1]).toMatchObject({ messageId: "m-b", activeTurnBehavior: "queue" });
  });

  it("requires confirmation for Stop and Escape, checks the turn, pauses and resumes the queue", async () => {
    const { bot, agentId, draftKey, handle } = await mountComposer();
    await type("queued");
    await pressEnter();
    expect(byLabel("停止运行")).toHaveLength(1);
    await press("停止运行");
    expect(handle.reload).not.toHaveBeenCalled();
    expect(handle.respondToPermission).not.toHaveBeenCalled();
    expect(allText()).toContain("停止当前任务");
    expect(allText()).toContain("不会自动续跑");
    expect(allText()).toContain("历史");
    expect(allText()).toContain("撤销");
    expect(allText()).toContain("排队消息");

    await press("取消");
    expect(handle.reload).not.toHaveBeenCalled();

    await pressEscape();
    expect(byLabel("停止")).toHaveLength(1);
    expect(handle.reload).not.toHaveBeenCalled();
    // The turn changed while the confirmation was open: nothing may be stopped.
    ui.agents[agentId] = { status: "running", activeTurn: { turnId: "turn-2" }, pendingPermissions: [] };
    await press("停止");
    expect(handle.reload).not.toHaveBeenCalled();
    expect(ui.toast.show).toHaveBeenCalledWith(expect.stringContaining("未执行停止"));
    expect(readQueuedMessages(draftKey)[0]?.paused).toBeUndefined();

    // A matching confirmation stops and pauses the queue until Resume.
    await rerenderComposer(bot, agentId);
    await press("停止运行");
    await press("停止");
    expect(handle.reload).toHaveBeenCalledTimes(1);
    expect(readQueuedMessages(draftKey)[0]?.paused).toBe(true);
    expect(byLabel("恢复队列")).toHaveLength(1);

    ui.agents[agentId] = { status: "idle", activeTurn: null, pendingPermissions: [] };
    await rerenderComposer(bot, agentId);
    expect(handle.send).not.toHaveBeenCalled();
    await press("恢复队列");
    await advance(100);
    expect(handle.send).toHaveBeenCalledTimes(1);
    expect(handle.send.mock.calls[0]![1]).toMatchObject({ activeTurnBehavior: "queue" });
  });

  it("denies a waiting permission with interrupt only after explicit Stop confirmation", async () => {
    const mounted = await mountComposer();
    const { bot, agentId, handle } = mounted;
    ui.agents[agentId] = { status: "running", activeTurn: { turnId: "turn-1" }, pendingPermissions: [{ id: "p1" }] };
    await rerenderComposer(bot, agentId);
    await press("停止运行");
    expect(handle.respondToPermission).not.toHaveBeenCalled();
    expect(byLabel("停止")).toHaveLength(1);
    await press("停止");
    expect(handle.respondToPermission).toHaveBeenCalledWith({ requestId: "p1", response: { behavior: "deny", interrupt: true, message: "Interrupted by the user." } });
    expect(handle.reload).not.toHaveBeenCalled();
  });

  it("rolls back the Stop pause when stopping fails", async () => {
    const mounted = await mountComposer();
    const { bot, agentId, draftKey, handle } = mounted;
    await type("queued before failure");
    await pressEnter();
    handle.reload.mockRejectedValueOnce(new Error("host disconnected"));
    await press("停止运行");
    await press("停止");
    expect(ui.toast.error).toHaveBeenCalledWith(expect.stringContaining("host disconnected"));
    expect(readQueuedMessages(draftKey)[0]?.paused).toBeUndefined();
    expect(byLabel("恢复队列")).toHaveLength(0);
    ui.agents[agentId] = { status: "idle", activeTurn: null, pendingPermissions: [] };
    await rerenderComposer(bot, agentId);
    await advance(100);
    expect(handle.send).toHaveBeenCalledTimes(1);
    expect(handle.send.mock.calls[0]![1]).toMatchObject({ activeTurnBehavior: "queue" });
  });

  it("does not pause or block the next task when Stop runs with an empty queue", async () => {
    const { bot, agentId, draftKey, handle } = await mountComposer();
    await press("停止运行");
    await press("停止");
    expect(handle.reload).toHaveBeenCalledTimes(1);
    expect(byLabel("恢复队列")).toHaveLength(0);

    ui.agents[agentId] = { status: "idle", activeTurn: null, pendingPermissions: [] };
    await rerenderComposer(bot, agentId);
    await type("Start new request");
    await pressEnter();
    expect(handle.send).toHaveBeenCalledTimes(1);
    expect(handle.send.mock.calls[0]![1]).toMatchObject({ activeTurnBehavior: "queue" });
    expect(readQueuedMessages(draftKey)).toHaveLength(0);
    expect(byLabel("恢复队列")).toHaveLength(0);
  });

  it("clears a queued pause when the host resumes the queue", async () => {
    const { bot, agentId, draftKey, handle } = await mountComposer();
    await type("paused item");
    await pressEnter();
    await press("停止运行");
    await press("停止");
    const paused = readQueuedMessages(draftKey)[0]!;
    expect(paused.paused).toBe(true);
    expect(byLabel("恢复队列")).toHaveLength(1);
    await advance(50);
    await emitHost(draftKey, [{ id: paused.id, messageId: paused.messageId, text: paused.text, attachments: [] }]);
    expect(byLabel("恢复队列")).toHaveLength(0);
    ui.agents[agentId] = { status: "idle", activeTurn: null, pendingPermissions: [] };
    await rerenderComposer(bot, agentId);
    await advance(100);
    expect(handle.send).toHaveBeenCalledTimes(1);
    expect(handle.send.mock.calls[0]![1]).toMatchObject({ activeTurnBehavior: "queue" });
  });

  it("disables editing, steering and Send now only on the in-flight row", async () => {
    const { bot, agentId, draftKey, handle } = await mountComposer();
    await type("first");
    await pressEnter();
    await type("second");
    await pressEnter();
    let confirm!: () => void;
    handle.send.mockImplementationOnce(() => new Promise<void>((resolve) => { confirm = resolve; }));
    ui.agents[agentId] = { status: "idle", activeTurn: null, pendingPermissions: [] };
    await rerenderComposer(bot, agentId);
    await advance(50);
    expect(handle.send).toHaveBeenCalledTimes(1);
    expect(readQueuedMessages(draftKey).map((entry) => entry.text)).toEqual(["first", "second"]);

    await press("编辑排队消息", 0);
    expect(input().props.value).toBe("");
    await press("引导这条排队消息", 0);
    expect(byLabel("保留排队")).toHaveLength(0);
    await press("立即发送排队消息", 0);
    expect(byLabel("保留排队")).toHaveLength(0);

    // The second, not-yet-sent row is still operable.
    await press("引导这条排队消息", 1);
    expect(byLabel("保留排队")).toHaveLength(1);
    await press("保留排队");
    expect(readQueuedMessages(draftKey).map((entry) => entry.text)).toEqual(["first", "second"]);
    await act(async () => { confirm(); await Promise.resolve(); });
    await advance(100);
    expect(readQueuedMessages(draftKey).map((entry) => entry.text)).toEqual(["second"]);
  });

  it("keeps an in-flight row locked while another row is steered", async () => {
    const { bot, agentId, draftKey, handle } = await mountComposer();
    await type("first");
    await pressEnter();
    await type("second");
    await pressEnter();
    let confirm!: () => void;
    handle.send.mockImplementationOnce(() => new Promise<void>((resolve) => { confirm = resolve; }));
    ui.agents[agentId] = { status: "idle", activeTurn: null, pendingPermissions: [] };
    await rerenderComposer(bot, agentId);
    await advance(50);
    expect(handle.send).toHaveBeenCalledTimes(1);
    expect(readQueuedMessages(draftKey).map((entry) => entry.text)).toEqual(["first", "second"]);

    await press("引导这条排队消息", 1);
    await press("立即引导");
    expect(handle.send).toHaveBeenCalledTimes(2);
    expect(handle.send.mock.calls[1]![1]).toMatchObject({ activeTurnBehavior: "steer" });
    expect(readQueuedMessages(draftKey).map((entry) => entry.text)).toEqual(["first"]);

    await press("编辑排队消息", 0);
    expect(input().props.value).toBe("");

    await act(async () => { confirm(); await Promise.resolve(); });
    await advance(100);
    expect(readQueuedMessages(draftKey)).toHaveLength(0);
  });

  it("waits for the host queue snapshot before draining a cached queue after remount", async () => {
    const bot = makeBot({ id: `bot-${serial}`, name: "Inbox" });
    const agentId = `agent-${serial}`;
    const draftKey = `agent:local:${agentId}`;
    const handle = handleFor(agentId);
    const options = { createNodeMock: () => ({ scrollToEnd() {}, scrollTo() {}, focus() {}, blur() {} }) };
    ui.agents[agentId] = { status: "running", activeTurn: { turnId: "turn-1" } };
    await act(async () => { root = create(composerElement(bot, agentId), options); });
    await advance(0);
    await type("cached request");
    await pressEnter();
    const queued = readQueuedMessages(draftKey)[0]!;
    await emitHost(draftKey, [{ id: queued.id, messageId: queued.messageId, text: queued.text, attachments: [] }]);
    await act(async () => root!.unmount());
    root = undefined;

    ui.agents[agentId] = { status: "idle", activeTurn: null, pendingPermissions: [] };
    ui.hostQueues.set(draftKey, [{ ...queued, paused: true }]);
    handle.send.mockClear();
    await act(async () => { root = create(composerElement(bot, agentId), options); });
    expect(handle.send).not.toHaveBeenCalled();
    await advance(250);
    expect(handle.send).not.toHaveBeenCalled();
    expect(readQueuedMessages(draftKey)[0]?.paused).toBe(true);
  });
});

describe("group room queue safety", () => {
  it("sends to idle members with explicit queue and defers busy members with their original prompt and id", async () => {
    const room = await mountRoom({ running: ["Alice"] });
    await type("@everyone hello");
    await press("发送");
    expect(room.handleAlice.send).not.toHaveBeenCalled();
    expect(room.handleBob.send).toHaveBeenCalledTimes(1);
    const bobPrompt = room.handleBob.send.mock.calls[0]![0];
    expect(bobPrompt).toContain("hello");
    expect(room.handleBob.send.mock.calls[0]![1]).toMatchObject({ activeTurnBehavior: "queue", messageId: expect.any(String) });
    expect(room.handleBob.send.mock.calls[0]![1]).not.toHaveProperty("sourceAgentId");
    const messageId = room.handleBob.send.mock.calls[0]![1].messageId as string;
    const queued = readGroupQueuedMessages(room.queueKey);
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ messageId, targets: [room.alice.id] });
    expect(queued[0]!.pausedTargets).toBeUndefined();
    expect(queued[0]!.prompts?.[room.alice.id]).toContain("hello");

    ui.agents[room.agentAlice] = { status: "idle", activeTurn: null, pendingPermissions: [] };
    await room.rerender();
    await advance(800);
    expect(room.handleAlice.send).toHaveBeenCalledTimes(1);
    expect(room.handleAlice.send.mock.calls[0]![0]).toBe(queued[0]!.prompts![room.alice.id]);
    expect(room.handleAlice.send.mock.calls[0]![1]).toMatchObject({ messageId, activeTurnBehavior: "queue" });
    expect(readGroupQueuedMessages(room.queueKey)).toHaveLength(0);
  });

  it.each(["loading", "error"] as const)("treats a %s member sync as busy and waits for a known idle snapshot", async (kind) => {
    const room = await mountRoom({});
    ui.agents[room.agentAlice] = kind === "loading" ? { status: "idle", loading: true } : { status: "idle", error: "offline", loading: false };
    await room.rerender();
    await type("@Alice hi");
    await press("发送");
    expect(room.handleAlice.send).not.toHaveBeenCalled();
    expect(readGroupQueuedMessages(room.queueKey)).toHaveLength(1);

    ui.agents[room.agentAlice] = { status: "idle", activeTurn: null, pendingPermissions: [] };
    await room.rerender();
    await advance(800);
    expect(room.handleAlice.send).toHaveBeenCalledTimes(1);
    expect(room.handleAlice.send.mock.calls[0]![1]).toMatchObject({ activeTurnBehavior: "queue" });
  });

  it("keeps per-member FIFO when new input arrives for a member with a backlog while another member proceeds", async () => {
    const room = await mountRoom({ running: ["Alice"] });
    await type("@Alice backlog");
    await press("发送");
    expect(room.handleAlice.send).not.toHaveBeenCalled();
    expect(readGroupQueuedMessages(room.queueKey).map((item) => item.targets)).toEqual([[room.alice.id]]);

    // Bob is idle with no backlog, so he proceeds immediately while Alice stays deferred.
    await type("@everyone immediate");
    await press("发送");
    expect(room.handleBob.send).toHaveBeenCalledTimes(1);
    expect(room.handleBob.send.mock.calls[0]![0]).toContain("@everyone immediate");
    expect(room.handleAlice.send).not.toHaveBeenCalled();
    expect(readGroupQueuedMessages(room.queueKey).map((item) => item.text)).toEqual(["@Alice backlog", "@everyone immediate"]);

    // A second new message for Alice joins the tail while an earlier dequeued message has not reported running.
    ui.agents[room.agentAlice] = { status: "idle", activeTurn: null, pendingPermissions: [] };
    await room.rerender();
    await advance(100);
    expect(room.handleAlice.send).toHaveBeenCalledTimes(1);
    expect(room.handleAlice.send.mock.calls[0]![0]).toContain("@Alice backlog");
    await type("@Alice tail");
    await press("发送");
    expect(room.handleAlice.send).toHaveBeenCalledTimes(1);
    expect(readGroupQueuedMessages(room.queueKey).map((item) => item.text)).toEqual(["@everyone immediate", "@Alice tail"]);

    ui.agents[room.agentAlice] = { status: "running", activeTurn: { turnId: "turn-2" } };
    await room.rerender();
    ui.agents[room.agentAlice] = { status: "idle", activeTurn: null, pendingPermissions: [] };
    await room.rerender();
    await advance(800);
    expect(room.handleAlice.send).toHaveBeenCalledTimes(2);
    expect(room.handleAlice.send.mock.calls[1]![0]).toContain("@everyone immediate");
    expect(readGroupQueuedMessages(room.queueKey).map((item) => item.text)).toEqual(["@Alice tail"]);
  });

  it("retains partial-failure targets, prompts and messageId for an explicit retry", async () => {
    const room = await mountRoom({});
    let aliceAttempts = 0;
    room.handleAlice.send.mockImplementation(async () => {
      aliceAttempts += 1;
      if (aliceAttempts === 1) throw new Error("offline");
    });
    await type("@everyone retry");
    await press("发送");
    expect(room.handleBob.send).toHaveBeenCalledTimes(1);
    expect(room.handleAlice.send).toHaveBeenCalledTimes(1);
    const messageId = room.handleBob.send.mock.calls[0]![1].messageId as string;
    expect(room.handleAlice.send.mock.calls[0]![1]).toMatchObject({ messageId, activeTurnBehavior: "queue" });
    const queued = readGroupQueuedMessages(room.queueKey);
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ messageId, targets: [room.alice.id] });
    expect(queued[0]!.prompts?.[room.alice.id]).toContain("retry");
    expect(byLabel("重试 Alice")).toHaveLength(1);

    await advance(2000);
    expect(room.handleAlice.send).toHaveBeenCalledTimes(1);
    await press("重试 Alice");
    await advance(100);
    expect(room.handleAlice.send).toHaveBeenCalledTimes(2);
    expect(room.handleAlice.send.mock.calls[1]![0]).toBe(queued[0]!.prompts![room.alice.id]);
    expect(room.handleAlice.send.mock.calls[1]![1]).toMatchObject({ messageId, activeTurnBehavior: "queue" });
    expect(readGroupQueuedMessages(room.queueKey)).toHaveLength(0);
  });

  it("sends a room steer only after the explicit confirmation dialog", async () => {
    const room = await mountRoom({ running: ["Alice"] });
    await type("@Alice first");
    await pressEnter();
    await type("@Alice second");
    await pressEnter();
    expect(readGroupQueuedMessages(room.queueKey).map((item) => item.text)).toEqual(["@Alice first", "@Alice second"]);
    await act(async () => { byLabel("引导这条排队消息")[1]!.props.onPress(); });
    await advance(50);
    expect(room.handleAlice.send).not.toHaveBeenCalled();
    expect(allText()).toContain("替换当前轮次");
    await press("保留排队");
    expect(readGroupQueuedMessages(room.queueKey).map((item) => item.text)).toEqual(["@Alice first", "@Alice second"]);
    await act(async () => { byLabel("引导这条排队消息")[1]!.props.onPress(); });
    await advance(50);
    await press("立即引导");
    expect(room.handleAlice.send).toHaveBeenCalledTimes(1);
    expect(room.handleAlice.send.mock.calls[0]![0]).toContain("@Alice second");
    expect(room.handleAlice.send.mock.calls[0]![1]).toMatchObject({ activeTurnBehavior: "steer", messageId: expect.any(String) });
    expect(room.handleAlice.send.mock.calls[0]![1]).not.toHaveProperty("sourceAgentId");
    expect(readGroupQueuedMessages(room.queueKey).map((item) => item.text)).toEqual(["@Alice first"]);
  });

  it("shows Stop for an active member before any reply row exists", async () => {
    vi.mocked(buildRows).mockReturnValue([] as never);
    const room = await mountRoom({ running: ["Alice"] });
    expect(byLabel("停止 Alice")).toHaveLength(1);
    await press("停止 Alice");
    expect(byLabel("停止")).toHaveLength(1);
    expect(allText()).toContain("停止 Alice");
    expect(room.handleAlice.reload).not.toHaveBeenCalled();
    expect(byLabel("中断运行")).toHaveLength(0);
  });

  it("confirms a member Stop, pauses only that member and lets other members continue", async () => {
    const room = await mountRoom({ running: ["Alice", "Bob"] });
    await type("@everyone queued");
    await press("发送");
    expect(readGroupQueuedMessages(room.queueKey)).toHaveLength(1);

    await press("停止 Alice");
    expect(room.handleAlice.reload).not.toHaveBeenCalled();
    expect(allText()).toContain("不会自动续跑");
    await press("取消");
    expect(room.handleAlice.reload).not.toHaveBeenCalled();
    expect(readGroupQueuedMessages(room.queueKey)[0]?.pausedTargets).toBeUndefined();

    await press("停止 Alice");
    await press("停止");
    expect(room.handleAlice.reload).toHaveBeenCalledTimes(1);
    expect(room.handleBob.reload).not.toHaveBeenCalled();
    expect(byLabel("恢复 Alice 的队列")).toHaveLength(1);
    expect(readGroupQueuedMessages(room.queueKey)[0]?.pausedTargets).toEqual([room.alice.id]);

    // Bob becomes idle: the paused member must not block his delivery.
    ui.agents[room.agentBob] = { status: "idle", activeTurn: null, pendingPermissions: [] };
    await room.rerender();
    await advance(800);
    expect(room.handleBob.send).toHaveBeenCalledTimes(1);
    expect(room.handleBob.send.mock.calls[0]![1]).toMatchObject({ activeTurnBehavior: "queue" });
    expect(room.handleAlice.send).not.toHaveBeenCalled();
    expect(readGroupQueuedMessages(room.queueKey)[0]).toMatchObject({ targets: [room.alice.id], pausedTargets: [room.alice.id] });

    ui.agents[room.agentAlice] = { status: "idle", activeTurn: null, pendingPermissions: [] };
    await room.rerender();
    await press("恢复 Alice 的队列");
    await advance(800);
    expect(room.handleAlice.send).toHaveBeenCalledTimes(1);
    expect(room.handleAlice.send.mock.calls[0]![1]).toMatchObject({ activeTurnBehavior: "queue" });
    expect(readGroupQueuedMessages(room.queueKey)).toHaveLength(0);
  });

  it("takes a fresh member snapshot on the next Stop after a changed turn", async () => {
    const room = await mountRoom({ running: ["Alice", "Bob"] });
    await press("停止 Alice");
    ui.agents[room.agentAlice] = { status: "running", activeTurn: { turnId: "next" }, pendingPermissions: [] };
    await press("停止");
    expect(room.handleAlice.reload).not.toHaveBeenCalled();
    await press("停止 Alice");
    await press("停止");
    expect(room.handleAlice.reload).toHaveBeenCalledTimes(1);
    expect(room.handleBob.reload).not.toHaveBeenCalled();
  });

  it("rolls back the pause it added when the confirmed Stop is stale or fails", async () => {
    const room = await mountRoom({ running: ["Alice"] });
    await type("@Alice later");
    await press("发送");
    expect(readGroupQueuedMessages(room.queueKey)).toHaveLength(1);

    // Stale confirmation: the turn ends while the dialog is open.
    await press("停止 Alice");
    ui.agents[room.agentAlice] = { status: "idle", activeTurn: null, pendingPermissions: [] };
    await room.rerender();
    await press("停止");
    expect(room.handleAlice.reload).not.toHaveBeenCalled();
    expect(ui.toast.show).toHaveBeenCalledWith(expect.stringContaining("未执行停止"));
    expect(byLabel("恢复 Alice 的队列")).toHaveLength(0);
    await advance(800);
    expect(room.handleAlice.send).toHaveBeenCalledTimes(1);
    expect(room.handleAlice.send.mock.calls[0]![1]).toMatchObject({ activeTurnBehavior: "queue" });
  });

  it("rolls back the member pause when stopping fails and still lets that member resume delivery", async () => {
    const room = await mountRoom({ running: ["Alice"] });
    await type("@Alice retry after failure");
    await press("发送");
    room.handleAlice.reload.mockRejectedValueOnce(new Error("host disconnected"));
    await press("停止 Alice");
    await press("停止");
    expect(ui.toast.error).toHaveBeenCalledWith(expect.stringContaining("host disconnected"));
    expect(byLabel("恢复 Alice 的队列")).toHaveLength(0);
    ui.agents[room.agentAlice] = { status: "idle", activeTurn: null, pendingPermissions: [] };
    await room.rerender();
    await advance(800);
    expect(room.handleAlice.send).toHaveBeenCalledTimes(1);
    expect(room.handleAlice.send.mock.calls[0]![1]).toMatchObject({ activeTurnBehavior: "queue" });
  });

  it("opens the same Stop confirmation from Escape when one member is active", async () => {
    const room = await mountRoom({ running: ["Alice"] });
    await pressEscape();
    expect(byLabel("停止")).toHaveLength(1);
    expect(allText()).toContain("停止 Alice");
    expect(room.handleAlice.reload).not.toHaveBeenCalled();
  });

  it("does not auto-send a paused room queue restored on remount and keeps its prompt and id", async () => {
    const room = await mountRoom({});
    const item = {
      id: "saved-room-item",
      messageId: "saved-room-receipt",
      text: "@Alice saved",
      attachments: [],
      targets: [room.alice.id],
      prompts: { [room.alice.id]: "SAVED ROOM PROMPT" },
      pausedTargets: [room.alice.id],
    };
    await emitHost(room.queueKey, [item]);
    expect(room.handleAlice.send).not.toHaveBeenCalled();
    expect(byLabel("恢复 Alice 的队列")).toHaveLength(1);
    expect(allText()).toContain("@Alice saved");

    await act(async () => root!.unmount());
    root = undefined;
    await act(async () => { root = create(<AppI18n><GroupChatPane {...room.props} /></AppI18n>, { createNodeMock: () => ({ scrollToEnd() {}, scrollTo() {}, focus() {}, blur() {} }) }); });
    await advance(100);
    expect(room.handleAlice.send).not.toHaveBeenCalled();
    expect(byLabel("恢复 Alice 的队列")).toHaveLength(1);

    await press("恢复 Alice 的队列");
    await advance(100);
    expect(room.handleAlice.send).toHaveBeenCalledTimes(1);
    expect(room.handleAlice.send.mock.calls[0]![0]).toBe("SAVED ROOM PROMPT");
    expect(room.handleAlice.send.mock.calls[0]![1]).toMatchObject({ messageId: "saved-room-receipt", activeTurnBehavior: "queue" });
  });

  it("keeps remaining targets, position, id and prompts when a queued edit is submitted unchanged", async () => {
    const room = await mountRoom({ running: ["Alice"] });
    await type("@everyone pending launch request");
    await pressEnter();
    expect(room.handleBob.send).toHaveBeenCalledTimes(1);
    expect(room.handleAlice.send).not.toHaveBeenCalled();
    const original = readGroupQueuedMessages(room.queueKey)[0]!;
    expect(original.targets).toEqual([room.alice.id]);

    await press("编辑排队消息");
    expect(input().props.value).toContain("pending launch request");
    await pressEnter();
    // B already received it; submitting the unchanged edit must not target B again.
    expect(room.handleBob.send).toHaveBeenCalledTimes(1);
    expect(room.handleAlice.send).not.toHaveBeenCalled();
    const kept = readGroupQueuedMessages(room.queueKey)[0]!;
    expect(kept).toMatchObject({ id: original.id, messageId: original.messageId, targets: [room.alice.id], prompts: original.prompts });

    ui.agents[room.agentAlice] = { status: "idle", activeTurn: null, pendingPermissions: [] };
    await room.rerender();
    await advance(800);
    expect(room.handleBob.send).toHaveBeenCalledTimes(1);
    expect(room.handleAlice.send).toHaveBeenCalledTimes(1);
    expect(room.handleAlice.send.mock.calls[0]![0]).toBe(original.prompts![room.alice.id]);
    expect(room.handleAlice.send.mock.calls[0]![1]).toMatchObject({ messageId: original.messageId, activeTurnBehavior: "queue" });
  });

  it("gives only undelivered targets a new identity when an edited queued message changes", async () => {
    const room = await mountRoom({ running: ["Alice"] });
    await type("@everyone original request");
    await pressEnter();
    await type("@Alice second request");
    await pressEnter();
    expect(room.handleBob.send).toHaveBeenCalledTimes(1);
    const [first, second] = readGroupQueuedMessages(room.queueKey);
    expect(first!.targets).toEqual([room.alice.id]);
    expect(second!.targets).toEqual([room.alice.id]);
    pauseGroupQueuedTarget(room.queueKey, room.alice.id);
    await room.rerender();

    await press("编辑排队消息");
    await type("@everyone changed request");
    await pressEnter();
    expect(room.handleBob.send).toHaveBeenCalledTimes(1);
    expect(room.handleAlice.send).not.toHaveBeenCalled();
    const queued = readGroupQueuedMessages(room.queueKey);
    expect(queued.map((item) => item.text)).toEqual(["@everyone changed request", "@Alice second request"]);
    expect(queued[0]).toMatchObject({ id: first!.id, targets: [room.alice.id], pausedTargets: [room.alice.id] });
    expect(queued[0]!.messageId).not.toBe(first!.messageId);
    expect(queued[0]!.prompts).toBeUndefined();
    expect(queued[1]).toMatchObject({ id: second!.id, messageId: second!.messageId, targets: [room.alice.id] });

    ui.agents[room.agentAlice] = { status: "idle", activeTurn: null, pendingPermissions: [] };
    await room.rerender();
    await press("恢复 Alice 的队列");
    await advance(800);
    expect(room.handleAlice.send).toHaveBeenCalledTimes(1);
    expect(room.handleAlice.send.mock.calls[0]![0]).toContain("changed request");
    expect(room.handleAlice.send.mock.calls[0]![1]).toMatchObject({ messageId: queued[0]!.messageId, activeTurnBehavior: "queue" });
    expect(room.handleBob.send).toHaveBeenCalledTimes(1);
  });

  it("does not let an in-flight send overwrite a removed or newer queued item", async () => {
    const room = await mountRoom({ running: ["Alice"] });
    await type("@Alice queued once");
    await pressEnter();
    expect(readGroupQueuedMessages(room.queueKey)).toHaveLength(1);
    let confirm!: () => void;
    room.handleAlice.send.mockImplementationOnce(() => new Promise<void>((resolve) => { confirm = resolve; }));
    ui.agents[room.agentAlice] = { status: "idle", activeTurn: null, pendingPermissions: [] };
    await room.rerender();
    await advance(100);
    expect(room.handleAlice.send).toHaveBeenCalledTimes(1);
    const sent = readGroupQueuedMessages(room.queueKey)[0]!;

    // Editing is disabled while this item is being sent.
    await press("编辑排队消息");
    expect(input().props.value).toBe("");
    // A newer local edit with its own identity must not be overwritten by the old RPC result.
    updateGroupQueuedMessage(room.queueKey, { ...sent, text: "@Alice edited while sending", messageId: "new-identity", prompts: undefined });
    await room.rerender();
    await act(async () => { confirm(); await Promise.resolve(); });
    await advance(100);
    const live = readGroupQueuedMessages(room.queueKey);
    expect(live).toHaveLength(1);
    expect(live[0]).toMatchObject({ text: "@Alice edited while sending", messageId: "new-identity" });
    expect(live[0]!.prompts).toBeUndefined();
  });

  it("does not resurrect a queued item removed while its send was in flight", async () => {
    const room = await mountRoom({ running: ["Alice"] });
    await type("@Alice removed mid-send");
    await pressEnter();
    let confirm!: () => void;
    room.handleAlice.send.mockImplementationOnce(() => new Promise<void>((resolve) => { confirm = resolve; }));
    ui.agents[room.agentAlice] = { status: "idle", activeTurn: null, pendingPermissions: [] };
    await room.rerender();
    await advance(100);
    expect(room.handleAlice.send).toHaveBeenCalledTimes(1);
    await press("移除排队消息");
    expect(readGroupQueuedMessages(room.queueKey)).toHaveLength(0);
    await act(async () => { confirm(); await Promise.resolve(); });
    await advance(100);
    expect(readGroupQueuedMessages(room.queueKey)).toHaveLength(0);
  });

  it("keeps a Stop pause made while a slow partial send has not enqueued the busy target yet", async () => {
    const room = await mountRoom({ running: ["Alice"] });
    let releaseBob!: () => void;
    room.handleBob.send.mockImplementationOnce(() => new Promise<void>((resolve) => { releaseBob = resolve; }));
    await type("@everyone please review");
    await pressEnter();
    // Bob's send is still in flight, so Alice's deferred target is not in the queue yet.
    expect(room.handleBob.send).toHaveBeenCalledTimes(1);
    expect(readGroupQueuedMessages(room.queueKey)).toHaveLength(0);

    await press("停止 Alice");
    await press("停止");
    expect(room.handleAlice.reload).toHaveBeenCalledTimes(1);
    await act(async () => { releaseBob(); await Promise.resolve(); });
    await advance(100);
    const queued = readGroupQueuedMessages(room.queueKey);
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ targets: [room.alice.id], pausedTargets: [room.alice.id] });
    expect(byLabel("恢复 Alice 的队列")).toHaveLength(1);

    ui.agents[room.agentAlice] = { status: "idle", activeTurn: null, pendingPermissions: [] };
    await room.rerender();
    await advance(800);
    expect(room.handleAlice.send).not.toHaveBeenCalled();
    await press("恢复 Alice 的队列");
    await advance(800);
    expect(room.handleAlice.send).toHaveBeenCalledTimes(1);
    expect(room.handleAlice.send.mock.calls[0]![1]).toMatchObject({ activeTurnBehavior: "queue" });
  });

  it("merges an in-flight drain result into the live item so a member Stop pause survives", async () => {
    const room = await mountRoom({ running: ["Alice", "Bob"] });
    await type("@everyone queued together");
    await press("发送");
    expect(readGroupQueuedMessages(room.queueKey)).toHaveLength(1);
    let releaseBob!: () => void;
    room.handleBob.send.mockImplementationOnce(() => new Promise<void>((resolve) => { releaseBob = resolve; }));
    ui.agents[room.agentBob] = { status: "idle", activeTurn: null, pendingPermissions: [] };
    await room.rerender();
    await advance(50);
    expect(room.handleBob.send).toHaveBeenCalledTimes(1);
    expect(room.handleAlice.send).not.toHaveBeenCalled();

    await press("停止 Alice");
    await press("停止");
    expect(room.handleAlice.reload).toHaveBeenCalledTimes(1);
    await act(async () => { releaseBob(); await Promise.resolve(); });
    await advance(100);
    const queued = readGroupQueuedMessages(room.queueKey);
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ targets: [room.alice.id], pausedTargets: [room.alice.id] });

    ui.agents[room.agentAlice] = { status: "idle", activeTurn: null, pendingPermissions: [] };
    await room.rerender();
    await advance(800);
    expect(room.handleAlice.send).not.toHaveBeenCalled();
    await press("恢复 Alice 的队列");
    await advance(800);
    expect(room.handleAlice.send).toHaveBeenCalledTimes(1);
    expect(room.handleAlice.send.mock.calls[0]![1]).toMatchObject({ activeTurnBehavior: "queue" });
  });

  it("does not pause or block the next message when Stop runs with an empty queue", async () => {
    const room = await mountRoom({ running: ["Alice"] });
    await press("停止 Alice");
    await press("停止");
    expect(room.handleAlice.reload).toHaveBeenCalledTimes(1);
    expect(byLabel("恢复 Alice 的队列")).toHaveLength(0);

    ui.agents[room.agentAlice] = { status: "idle", activeTurn: null, pendingPermissions: [] };
    await room.rerender();
    await type("@Alice Start new request");
    await pressEnter();
    await advance(800);
    expect(room.handleAlice.send).toHaveBeenCalledTimes(1);
    expect(room.handleAlice.send.mock.calls[0]![1]).toMatchObject({ activeTurnBehavior: "queue" });
    expect(byLabel("恢复 Alice 的队列")).toHaveLength(0);
  });

  it("clears a member pause when the host resumes the queued items", async () => {
    const room = await mountRoom({ running: ["Alice"] });
    await type("@everyone paused");
    await pressEnter();
    const queued = readGroupQueuedMessages(room.queueKey)[0]!;
    expect(queued.targets).toEqual([room.alice.id]);
    await press("停止 Alice");
    await press("停止");
    expect(readGroupQueuedMessages(room.queueKey)[0]?.pausedTargets).toEqual([room.alice.id]);
    expect(byLabel("恢复 Alice 的队列")).toHaveLength(1);
    await advance(50);
    const { pausedTargets: _paused, ...resumed } = queued;
    await emitHost(room.queueKey, [resumed]);
    expect(byLabel("恢复 Alice 的队列")).toHaveLength(0);
    ui.agents[room.agentAlice] = { status: "idle", activeTurn: null, pendingPermissions: [] };
    await room.rerender();
    await advance(800);
    expect(room.handleAlice.send).toHaveBeenCalledTimes(1);
    expect(room.handleAlice.send.mock.calls[0]![1]).toMatchObject({ activeTurnBehavior: "queue" });
  });

  it("keeps unsent members when a queued target no longer exists", async () => {
    const room = await mountRoom({});
    await act(async () => {
      enqueueGroupMessage(room.queueKey, {
        id: "stale-targets",
        messageId: "stale-receipt",
        text: "@everyone stale",
        attachments: [],
        targets: ["missing-member", room.alice.id],
        prompts: { "missing-member": "MISSING PROMPT", [room.alice.id]: "ALICE PROMPT" },
      });
    });
    await room.rerender();
    await advance(100);
    expect(room.handleAlice.send).toHaveBeenCalledTimes(1);
    expect(room.handleAlice.send.mock.calls[0]![0]).toBe("ALICE PROMPT");
    expect(room.handleAlice.send.mock.calls[0]![1]).toMatchObject({ messageId: "stale-receipt", activeTurnBehavior: "queue" });
    const remaining = readGroupQueuedMessages(room.queueKey);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]).toMatchObject({ id: "stale-targets", messageId: "stale-receipt", targets: ["missing-member"] });
    expect(remaining[0]!.prompts?.["missing-member"]).toBe("MISSING PROMPT");
    await advance(1500);
    expect(room.handleAlice.send).toHaveBeenCalledTimes(1);
  });

  it("only disables the in-flight queued row and lets another row be prioritized", async () => {
    const room = await mountRoom({ running: ["Alice"] });
    await type("@Alice first");
    await pressEnter();
    await type("@Alice second");
    await pressEnter();
    let confirm!: () => void;
    room.handleAlice.send.mockImplementationOnce(() => new Promise<void>((resolve) => { confirm = resolve; }));
    ui.agents[room.agentAlice] = { status: "idle", activeTurn: null, pendingPermissions: [] };
    await room.rerender();
    await advance(50);
    expect(room.handleAlice.send).toHaveBeenCalledTimes(1);
    expect(readGroupQueuedMessages(room.queueKey).map((entry) => entry.text)).toEqual(["@Alice first", "@Alice second"]);

    await press("编辑排队消息", 0);
    expect(input().props.value).toBe("");
    await press("引导这条排队消息", 0);
    expect(byLabel("保留排队")).toHaveLength(0);
    await press("引导这条排队消息", 1);
    expect(byLabel("保留排队")).toHaveLength(1);
    await press("保留排队");
    await act(async () => { confirm(); await Promise.resolve(); });
    await advance(100);
    expect(readGroupQueuedMessages(room.queueKey).map((entry) => entry.text)).toEqual(["@Alice second"]);
  });

  it("keeps an in-flight room row locked while another row is steered", async () => {
    const room = await mountRoom({ running: ["Alice"] });
    await type("@Alice first");
    await pressEnter();
    await type("@Alice second");
    await pressEnter();
    let confirm!: () => void;
    room.handleAlice.send.mockImplementationOnce(() => new Promise<void>((resolve) => { confirm = resolve; }));
    ui.agents[room.agentAlice] = { status: "idle", activeTurn: null, pendingPermissions: [] };
    await room.rerender();
    await advance(50);
    expect(room.handleAlice.send).toHaveBeenCalledTimes(1);
    expect(readGroupQueuedMessages(room.queueKey).map((entry) => entry.text)).toEqual(["@Alice first", "@Alice second"]);

    await act(async () => { byLabel("引导这条排队消息")[1]!.props.onPress(); });
    await advance(50);
    await press("立即引导");
    expect(room.handleAlice.send).toHaveBeenCalledTimes(2);
    expect(room.handleAlice.send.mock.calls[1]![1]).toMatchObject({ activeTurnBehavior: "steer" });
    expect(readGroupQueuedMessages(room.queueKey).map((entry) => entry.text)).toEqual(["@Alice first"]);

    await press("编辑排队消息", 0);
    expect(input().props.value).toBe("");

    await act(async () => { confirm(); await Promise.resolve(); });
    await advance(800);
    expect(readGroupQueuedMessages(room.queueKey)).toHaveLength(0);
  });

  it("waits for the host queue snapshot before draining a cached member queue after remount", async () => {
    const room = await mountRoom({ running: ["Alice"] });
    await type("@Alice cached request");
    await press("发送");
    const queued = readGroupQueuedMessages(room.queueKey)[0]!;
    await emitHost(room.queueKey, [queued]);
    await act(async () => root!.unmount());
    root = undefined;

    ui.agents[room.agentAlice] = { status: "idle", activeTurn: null, pendingPermissions: [] };
    ui.hostQueues.set(room.queueKey, [{ ...queued, pausedTargets: [room.alice.id] }]);
    room.handleAlice.send.mockClear();
    await act(async () => { root = create(<AppI18n><GroupChatPane {...room.props} /></AppI18n>, { createNodeMock: () => ({ scrollToEnd() {}, scrollTo() {}, focus() {}, blur() {} }) }); });
    expect(room.handleAlice.send).not.toHaveBeenCalled();
    await advance(250);
    expect(room.handleAlice.send).not.toHaveBeenCalled();
    expect(readGroupQueuedMessages(room.queueKey)[0]?.pausedTargets).toEqual([room.alice.id]);
  });
});
