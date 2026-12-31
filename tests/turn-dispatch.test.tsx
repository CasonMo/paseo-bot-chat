import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GroupChatPane } from "../client/GroupChatPane";
import { ChatPane } from "../client/ChatPane";
import { Composer } from "../client/chat/Composer";
import { AppI18n } from "../client/i18n";
import { clearGroupQueue, enqueueGroupMessage, pauseGroupQueuedTarget, readGroupQueuedMessages, removeGroupQueuedMessage, updateGroupQueuedMessage } from "../client/chat/group-queue";
import { clearPendingRoomDispatches, readPendingLastTarget, readPendingRoomDispatches } from "../client/chat/pending-dispatch";
import { readQueuedMessages } from "../client/chat/composer/drafts";
import { buildRows } from "../client/chat/stream/model";
import { AttachmentButton } from "../client/chat/AttachmentButton";
import type { Bot, GroupChat } from "../shared/bot";
import { makeBot } from "./helpers";

interface AgentState {
  status: string;
  activeTurn?: { turnId?: string } | null;
  pendingPermissions?: { id: string }[];
  loading?: boolean;
  error?: string | null;
  archivedAt?: string | null;
  entries?: unknown[];
}

const ui = vi.hoisted(() => ({
  agents: {} as Record<string, AgentState>,
  alertAnswer: "confirm" as "confirm" | "cancel",
  refresh: {} as Record<string, unknown>,
  handles: new Map<string, any>(),
  hostQueues: new Map<string, unknown[]>(),
  watchers: new Map<string, (event: { items: unknown[] }) => void>(),
  recommendationWatchers: new Map<string, (event: unknown) => void>(),
  recommendationSubscriptions: new Map<string, Set<unknown>>(),
  rowContentRenders: [] as string[],
  saves: [] as { key: string; items: unknown[] }[],
  toast: { error: vi.fn(), success: vi.fn(), show: vi.fn() },
  draftStorage: (() => {
    const items = new Map<string, string>();
    const isPending = (key: string) => key.startsWith("@paseo-bot-chat:pending-dispatch:");
    return {
      items,
      readItemSync: (key: string) => isPending(key) ? items.get(key) ?? null : null,
      readItem: async (key: string) => isPending(key) ? items.get(key) ?? null : null,
      subscribe: () => () => {},
      writeItem: async (key: string, value: string) => { if (isPending(key)) items.set(key, value); },
      writeItemSync: (key: string, value: string) => { if (isPending(key)) items.set(key, value); },
    };
  })(),
  jev: {
    mode: "admin" as "admin" | "jev",
    calls: 0,
    gate: null as Promise<void> | null,
    result: { ok: true, botId: "", confidence: 1 } as { ok: true; botId: string; confidence: number; traceId?: string } | { ok: false; reason: string; traceId?: string },
    results: [] as ({ ok: true; botId: string; confidence: number; traceId?: string } | { ok: false; reason: string; traceId?: string })[],
    confirmCalls: [] as { traceId: string; roomId: string; threadId: string; clientMessageId: string; recipientBotId: string }[],
  },
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios", select: (options: Record<string, unknown>) => options.ios ?? options.default },
  View: "View", Text: "Text", Image: "Image", Pressable: "Pressable", ActivityIndicator: "ActivityIndicator",
  Alert: { alert: (_title: string, _message: string, buttons?: { style?: string; onPress?: () => void }[]) => buttons?.find((button) => (ui.alertAnswer === "cancel" ? button.style === "cancel" : button.style !== "cancel"))?.onPress?.() },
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
      if (contract?.name === "bots.jev.route") {
        ui.jev.calls += 1;
        if (ui.jev.gate) await ui.jev.gate;
        return ui.jev.results.length ? ui.jev.results.shift()! : ui.jev.result;
      }
      if (contract?.name === "bots.jev.status") {
        return { configured: ui.jev.mode === "jev", baseUrl: "http://127.0.0.1:3425/v1", model: "provider/model", mode: ui.jev.mode };
      }
      if (contract?.name === "bots.jev.debug.confirm") {
        ui.jev.confirmCalls.push(input);
        return { ok: true };
      }
      return { ok: true };
    },
    useSubscription: (contract: { name?: string }, input: { key?: string }, onEvent: (event: { items: unknown[] }) => void) => {
      const key = input?.key;
      const recommendationKey = contract?.name === "bots.recommendations.watch" ? `${contract.name}:${JSON.stringify(input)}` : null;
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
      React.useEffect(() => {
        if (!recommendationKey) return;
        ui.recommendationWatchers.set(recommendationKey, onEvent as (event: unknown) => void);
        const subscriptions = ui.recommendationSubscriptions.get(recommendationKey) ?? new Set<unknown>();
        subscriptions.add(onEvent);
        ui.recommendationSubscriptions.set(recommendationKey, subscriptions);
        return () => {
          if (ui.recommendationWatchers.get(recommendationKey) === onEvent) ui.recommendationWatchers.delete(recommendationKey);
          subscriptions.delete(onEvent);
          if (subscriptions.size === 0) ui.recommendationSubscriptions.delete(recommendationKey);
        };
      }, [contract?.name, recommendationKey]);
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
    FlatList: React.forwardRef((props: { data?: unknown[]; renderItem?: (info: { item: unknown; index: number }) => import("react").ReactNode }, ref) => {
      React.useImperativeHandle(ref, () => ({ scrollToOffset() {}, scrollToIndex() {} }));
      const data = Array.isArray(props.data) ? props.data : [];
      return React.createElement("FlatList", props, ...data.map((item, index) => React.createElement("View", { key: index, testID: `flatlist-cell:${index}` }, props.renderItem?.({ item, index }))));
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
    const agent = !state || loading || (error && !state.archivedAt) ? null : agentSnapshot(agentId!, true);
    return { entries: state?.entries ?? [], agent, loading, error, hasOlder: false, loadingOlder: false, retrying: false, loadOlder: vi.fn(), retry: vi.fn() };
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
vi.mock("../client/chat/stream/model", async () => {
  const actual = await vi.importActual<typeof import("../client/chat/stream/model")>("../client/chat/stream/model");
  return { ...actual, buildRows: vi.fn(() => []) };
});
vi.mock("../client/chat/stream/rows", async () => {
  const React = await import("react");
  function RowContent(props: { row?: { key?: string } }) {
    if (props.row?.key) ui.rowContentRenders.push(props.row.key);
    return React.createElement("RowContent", props);
  }
  return { RowFrame: "RowFrame", RowActions: "RowActions", RowContent, CompletedTurnFooter: "CompletedTurnFooter", WorkingIndicator: "WorkingIndicator" };
});
vi.mock("../client/chat/stream/ui", () => ({ ScrollToBottomButton: "ScrollToBottomButton", SecondaryButton: "SecondaryButton" }));
vi.mock("../shared/chat", async () => {
  const actual = await vi.importActual<typeof import("../shared/chat")>("../shared/chat");
  return { ...actual, startBotChat: vi.fn() };
});
vi.mock("../shared/uuid", () => ({ newUuid: () => "new-agent" }));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function agentSnapshot(id: string, includeError = false) {
  const state = ui.agents[id];
  if (!state || state.loading || (state.error && !includeError)) return null;
  return {
    id,
    title: "Chat",
    status: state.status,
    activeTurn: state.activeTurn ?? null,
    pendingPermissions: state.pendingPermissions ?? [],
    archivedAt: state.archivedAt ?? null,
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
  ui.recommendationWatchers.clear();
  ui.recommendationSubscriptions.clear();
  ui.rowContentRenders.length = 0;
  ui.saves = [];
  ui.jev = { mode: "admin", calls: 0, gate: null, result: { ok: true, botId: "", confidence: 1 }, results: [], confirmCalls: [] };
  ui.draftStorage.items.clear();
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
  clearPendingRoomDispatches(`local:room-${serial}:topic-${serial}`);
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

function composerElement(bot: Bot, agentId: string, recommendation?: {
  scope: { kind: "private"; agentId: string };
  turn: { agentId: string; turnId: string };
  layout?: { compact: boolean; platform: "ios" | "android" | "web" };
}) {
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
        layout={recommendation?.layout ?? { compact: false, platform: "web" }}
        bottomInset={0}
        onStart={vi.fn()}
        recommendationScope={recommendation?.scope}
        recommendationTurn={recommendation?.turn}
        recommendationAvailable={!!recommendation}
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

async function mountRoom(states: { running?: string[]; idle?: string[]; mode?: "admin" | "jev" } = {}) {
  const alice = makeBot({ id: `bot-alice-${serial}`, name: "Alice" });
  const bob = makeBot({ id: `bot-bob-${serial}`, name: "Bob" });
  const bots = [alice, bob];
  ui.jev.mode = states.mode ?? "admin";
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

async function remountRoom(room: Awaited<ReturnType<typeof mountRoom>>) {
  await act(async () => { root!.unmount(); });
  root = undefined;
  await act(async () => {
    root = create(<AppI18n><GroupChatPane {...room.props} /></AppI18n>, { createNodeMock: () => ({ scrollToEnd() {}, scrollTo() {}, focus() {}, blur() {} }) });
  });
  await advance(0);
}

function pendingRows() {
  return root!.root.findAll((node) => typeof node.props?.testID === "string" && node.props.testID.startsWith("pending-dispatch:"));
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

  it("keeps a queued room message when its removal is not confirmed", async () => {
    const room = await mountRoom({ running: ["Alice"] });
    await type("@Alice keep this");
    await pressEnter();
    ui.alertAnswer = "cancel";
    try {
      await press("移除排队消息");
      expect(readGroupQueuedMessages(room.queueKey)).toHaveLength(1);
    } finally {
      ui.alertAnswer = "confirm";
    }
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

  it("pauses the queued message when Stop is confirmed for the member Jev selects while still waiting", async () => {
    const room = await mountRoom({ running: ["Alice"], mode: "jev" });
    let release!: () => void;
    ui.jev.gate = new Promise<void>((resolve) => { release = resolve; });
    ui.jev.result = { ok: true, botId: room.alice.id, confidence: 0.95 };
    await type("route this request");
    await press("发送");
    expect(ui.jev.calls).toBe(1);
    await press("停止 Alice");
    await press("停止");
    expect(room.handleAlice.reload).toHaveBeenCalledTimes(1);
    await act(async () => { release(); });
    await advance(800);
    expect(room.handleAlice.send).not.toHaveBeenCalled();
    expect(room.handleBob.send).not.toHaveBeenCalled();
    expect(readGroupQueuedMessages(room.queueKey)).toEqual([
      expect.objectContaining({ targets: [room.alice.id], pausedTargets: [room.alice.id] }),
    ]);
    expect(byLabel("恢复 Alice 的队列")).toHaveLength(1);
  });

  it("delivers to another member after an unrelated Stop and clears the unused Stop marker", async () => {
    const room = await mountRoom({ running: ["Alice"], mode: "jev" });
    let release!: () => void;
    ui.jev.gate = new Promise<void>((resolve) => { release = resolve; });
    ui.jev.result = { ok: true, botId: room.bob.id, confidence: 0.95 };
    await type("route to Bob");
    await press("发送");
    await press("停止 Alice");
    await press("停止");
    await act(async () => { release(); });
    await advance(800);
    expect(room.handleAlice.send).not.toHaveBeenCalled();
    expect(room.handleBob.send).toHaveBeenCalledTimes(1);
    expect(room.handleBob.send.mock.calls[0]![0]).toContain("route to Bob");
    expect(readGroupQueuedMessages(room.queueKey)).toEqual([]);

    ui.jev.gate = null;
    ui.jev.result = { ok: true, botId: room.alice.id, confidence: 0.95 };
    ui.agents[room.agentAlice] = { status: "idle", activeTurn: null, pendingPermissions: [] };
    await room.rerender();
    await type("route to Alice");
    await press("发送");
    await advance(100);
    expect(room.handleAlice.send).toHaveBeenCalledTimes(1);
  });

  it("re-checks the Jev target against the latest agent state before sending and falls back to the owner once", async () => {
    const room = await mountRoom({ mode: "jev" });
    let release!: () => void;
    ui.jev.gate = new Promise<void>((resolve) => { release = resolve; });
    ui.jev.result = { ok: true, botId: room.bob.id, confidence: 0.95 };
    await type("route to Bob");
    await press("发送");
    expect(ui.jev.calls).toBe(1);
    ui.agents[room.agentBob] = { ...ui.agents[room.agentBob]!, archivedAt: "2026-01-02T00:00:00.000Z" };
    await room.rerender();
    await act(async () => { release(); });
    await advance(800);
    expect(room.handleBob.send).not.toHaveBeenCalled();
    expect(room.handleAlice.send).toHaveBeenCalledTimes(1);
    expect(room.handleAlice.send.mock.calls[0]![0]).toContain("route to Bob");
  });

  it("keeps confirmed archival evidence when the same chat also reports a sync error", async () => {
    const room = await mountRoom({ mode: "jev" });
    let release!: () => void;
    ui.jev.gate = new Promise<void>((resolve) => { release = resolve; });
    ui.jev.result = { ok: true, botId: room.bob.id, confidence: 0.95 };
    await type("route to archived Bob with error");
    await press("发送");
    ui.agents[room.agentBob] = { ...ui.agents[room.agentBob]!, archivedAt: "2026-01-02T00:00:00.000Z", error: "sync failed" };
    await room.rerender();
    await act(async () => { release(); });
    await advance(800);
    expect(room.handleBob.send).not.toHaveBeenCalled();
    expect(room.handleAlice.send).toHaveBeenCalledTimes(1);
  });

  it("keeps a Jev-routed message retryable when both the pick and the owner are archived", async () => {
    const room = await mountRoom({ mode: "jev" });
    let release!: () => void;
    ui.jev.gate = new Promise<void>((resolve) => { release = resolve; });
    ui.jev.result = { ok: true, botId: room.bob.id, confidence: 0.95 };
    await type("double invalid request");
    await press("发送");
    const archivedAt = "2026-01-02T00:00:00.000Z";
    ui.agents[room.agentBob] = { ...ui.agents[room.agentBob]!, archivedAt };
    ui.agents[room.agentAlice] = { ...ui.agents[room.agentAlice]!, archivedAt };
    await room.rerender();
    await act(async () => { release(); });
    await advance(800);
    expect(room.handleBob.send).not.toHaveBeenCalled();
    expect(room.handleAlice.send).not.toHaveBeenCalled();
    expect(readGroupQueuedMessages(room.queueKey)).toEqual([]);
    expect(input().props.value).toBe("double invalid request");
  });

  it.each(["running", "error"] as const)("queues a delayed Jev pick that became %s before sending and delivers once after it is idle", async (kind) => {
    const room = await mountRoom({ mode: "jev" });
    let release!: () => void;
    ui.jev.gate = new Promise<void>((resolve) => { release = resolve; });
    ui.jev.result = { ok: true, botId: room.bob.id, confidence: 0.95 };
    await type(`delayed ${kind} request`);
    await press("发送");
    ui.agents[room.agentBob] = kind === "running"
      ? { status: "running", activeTurn: { turnId: "bob-turn" }, pendingPermissions: [] }
      : { status: "idle", activeTurn: null, pendingPermissions: [], error: "sync failed" };
    await room.rerender();
    await act(async () => { release(); });
    await advance(100);
    expect(room.handleBob.send).not.toHaveBeenCalled();
    expect(room.handleAlice.send).not.toHaveBeenCalled();
    expect(readGroupQueuedMessages(room.queueKey)).toEqual([expect.objectContaining({ targets: [room.bob.id] })]);

    ui.agents[room.agentBob] = { status: "idle", activeTurn: null, pendingPermissions: [] };
    await room.rerender();
    await advance(800);
    expect(room.handleBob.send).toHaveBeenCalledTimes(1);
    expect(room.handleAlice.send).not.toHaveBeenCalled();
    expect(readGroupQueuedMessages(room.queueKey)).toEqual([]);
  });

  it("falls back to the owner when the host switches back to AdminBot while Jev is still deciding", async () => {
    const room = await mountRoom({ mode: "jev" });
    let release!: () => void;
    ui.jev.gate = new Promise<void>((resolve) => { release = resolve; });
    ui.jev.result = { ok: true, botId: room.bob.id, confidence: 0.95 };
    await type("switched while waiting");
    await press("发送");
    expect(ui.jev.calls).toBe(1);
    ui.jev.mode = "admin";
    await act(async () => { release(); });
    await advance(800);
    expect(room.handleBob.send).not.toHaveBeenCalled();
    expect(room.handleAlice.send).toHaveBeenCalledTimes(1);
    expect(room.handleAlice.send.mock.calls[0]![0]).toContain("switched while waiting");
  });

  it("shows pending feedback, accepts a same-gesture send once, and accepts a re-typed duplicate twice", async () => {
    const room = await mountRoom({ mode: "jev" });
    let release!: () => void;
    ui.jev.gate = new Promise<void>((resolve) => { release = resolve; });
    ui.jev.results = [
      { ok: true, botId: room.bob.id, confidence: 0.95 },
      { ok: true, botId: room.bob.id, confidence: 0.95 },
    ];
    await type("same text");
    await act(async () => {
      const button = byLabel("发送")[0]!;
      button.props.onPress();
      button.props.onPress();
    });
    await advance(50);
    expect(ui.jev.calls).toBe(1);
    expect(input().props.value).toBe("");
    expect(pendingRows()).toHaveLength(1);
    expect(allText()).toContain("分派中");
    expect(root!.root.findByProps({ testID: "pending-dispatch" }).props.style.maxHeight).toBe(168);

    await type("same text");
    await press("发送");
    expect(ui.jev.calls).toBe(1);
    expect(pendingRows()).toHaveLength(2);
    expect(allText()).toContain("等待发送");

    await act(async () => { release(); });
    await advance(800);
    expect(ui.jev.calls).toBe(2);
    expect(room.handleBob.send).toHaveBeenCalledTimes(2);
    const ids = room.handleBob.send.mock.calls.map((call: unknown[]) => (call[1] as { messageId?: string }).messageId);
    expect(ids[0]).toBeTruthy();
    expect(ids[0]).not.toBe(ids[1]);
  });

  it("keeps FIFO order and one in-flight dispatch when the topic unmounts and remounts during routing", async () => {
    const room = await mountRoom({ mode: "jev" });
    let release!: () => void;
    ui.jev.gate = new Promise<void>((resolve) => { release = resolve; });
    ui.jev.results = [
      { ok: true, botId: room.bob.id, confidence: 0.95, traceId: "trace_first" },
      { ok: true, botId: room.bob.id, confidence: 0.95, traceId: "trace_second" },
    ];
    await type("first request");
    await press("发送");
    await type("second request");
    await press("发送");
    expect(ui.jev.calls).toBe(1);
    expect(pendingRows()).toHaveLength(2);

    await remountRoom(room);
    expect(ui.jev.calls).toBe(1);
    expect(room.handleBob.send).not.toHaveBeenCalled();
    await act(async () => { release(); });
    await advance(800);
    expect(ui.jev.calls).toBe(2);
    expect(room.handleAlice.send).not.toHaveBeenCalled();
    expect(room.handleBob.send).toHaveBeenCalledTimes(2);
    expect(room.handleBob.send.mock.calls[0]![0]).toContain("first request");
    expect(room.handleBob.send.mock.calls[1]![0]).toContain("second request");
    expect(ui.jev.confirmCalls.map((call) => call.recipientBotId)).toEqual([room.bob.id, room.bob.id]);
  });

  it("delivers a remounted pending route, then follows up to the first real target without another Jev call", async () => {
    const room = await mountRoom({ mode: "jev" });
    let release!: () => void;
    ui.jev.gate = new Promise<void>((resolve) => { release = resolve; });
    ui.jev.result = { ok: true, botId: room.bob.id, confidence: 0.95, traceId: "trace_follow" };
    await type("first question");
    await press("发送");
    await type("继续");
    await press("发送");
    expect(ui.jev.calls).toBe(1);

    await remountRoom(room);
    await act(async () => { release(); });
    await advance(800);
    expect(ui.jev.calls).toBe(1);
    expect(room.handleAlice.send).not.toHaveBeenCalled();
    expect(room.handleBob.send).toHaveBeenCalledTimes(2);
    expect(room.handleBob.send.mock.calls[0]![0]).toContain("first question");
    expect(room.handleBob.send.mock.calls[1]![0]).toContain("继续");
    expect(ui.jev.confirmCalls).toHaveLength(1);
    expect(ui.jev.confirmCalls[0]!.recipientBotId).toBe(room.bob.id);
  });

  it("revalidates a delayed Jev pick against the remounted topic and confirms the actual fallback recipient", async () => {
    const room = await mountRoom({ mode: "jev" });
    let release!: () => void;
    ui.jev.gate = new Promise<void>((resolve) => { release = resolve; });
    ui.jev.result = { ok: true, botId: room.bob.id, confidence: 0.95, traceId: "trace_archived" };
    await type("route after remount");
    await press("发送");
    await remountRoom(room);
    ui.agents[room.agentBob] = { ...ui.agents[room.agentBob]!, archivedAt: "2026-01-02T00:00:00.000Z" };
    await room.rerender();
    await act(async () => { release(); });
    await advance(800);
    expect(ui.jev.calls).toBe(1);
    expect(room.handleBob.send).not.toHaveBeenCalled();
    expect(room.handleAlice.send).toHaveBeenCalledTimes(1);
    const sentId = (room.handleAlice.send.mock.calls[0]![1] as { messageId?: string }).messageId;
    expect(ui.jev.confirmCalls).toEqual([{
      traceId: "trace_archived",
      roomId: room.props.groupChat.id,
      threadId: room.props.thread.id,
      clientMessageId: sentId,
      recipientBotId: room.alice.id,
    }]);
  });

  it("snapshots Stop onto accepted pending items across remount and keeps their FIFO pause order", async () => {
    const room = await mountRoom({ running: ["Alice"], mode: "jev" });
    let release!: () => void;
    ui.jev.gate = new Promise<void>((resolve) => { release = resolve; });
    ui.jev.results = [
      { ok: true, botId: room.alice.id, confidence: 0.95 },
      { ok: true, botId: room.alice.id, confidence: 0.95 },
    ];
    await type("first pending");
    await press("发送");
    await type("second pending");
    await press("发送");
    expect(ui.jev.calls).toBe(1);

    await remountRoom(room);
    await press("停止 Alice");
    await press("停止");
    expect(room.handleAlice.reload).toHaveBeenCalledTimes(1);
    await act(async () => { release(); });
    await advance(800);
    expect(room.handleAlice.send).not.toHaveBeenCalled();
    expect(readGroupQueuedMessages(room.queueKey)).toEqual([
      expect.objectContaining({ text: "first pending", targets: [room.alice.id], pausedTargets: [room.alice.id] }),
      expect.objectContaining({ text: "second pending", targets: [room.alice.id], pausedTargets: [room.alice.id] }),
    ]);

    ui.agents[room.agentAlice] = { status: "idle", activeTurn: null, pendingPermissions: [] };
    await room.rerender();
    await advance(800);
    expect(room.handleAlice.send).not.toHaveBeenCalled();
    await press("恢复 Alice 的队列");
    await advance(800);
    expect(room.handleAlice.send).toHaveBeenCalledTimes(1);
    expect(room.handleAlice.send.mock.calls[0]![0]).toContain("first pending");
    ui.agents[room.agentAlice] = { status: "running", activeTurn: { turnId: "next-turn" }, pendingPermissions: [] };
    await room.rerender();
    ui.agents[room.agentAlice] = { status: "idle", activeTurn: null, pendingPermissions: [] };
    await room.rerender();
    await advance(800);
    expect(room.handleAlice.send).toHaveBeenCalledTimes(2);
    expect(room.handleAlice.send.mock.calls[1]![0]).toContain("second pending");
  });

  it("does not pause a message submitted after Stop when an earlier pending route goes elsewhere", async () => {
    const room = await mountRoom({ running: ["Alice"], mode: "jev" });
    let release!: () => void;
    ui.jev.gate = new Promise<void>((resolve) => { release = resolve; });
    ui.jev.result = { ok: true, botId: room.bob.id, confidence: 0.95 };
    await type("first to Bob");
    await press("发送");
    await press("停止 Alice");
    await press("停止");
    expect(room.handleAlice.reload).toHaveBeenCalledTimes(1);
    ui.agents[room.agentAlice] = { status: "idle", activeTurn: null, pendingPermissions: [] };
    await room.rerender();
    await type("@Alice second after stop");
    await press("发送");
    await act(async () => { release(); });
    await advance(800);
    expect(room.handleBob.send).toHaveBeenCalledTimes(1);
    expect(room.handleAlice.send).toHaveBeenCalledTimes(1);
    expect(readGroupQueuedMessages(room.queueKey)).toEqual([]);
    expect(byLabel("恢复 Alice 的队列")).toHaveLength(0);
  });

  it("keeps a determined-target failure for manual retry with the same message id and prompts, without another Jev call", async () => {
    const room = await mountRoom({ mode: "jev" });
    ui.jev.result = { ok: true, botId: room.bob.id, confidence: 0.95, traceId: "trace_retry" };
    room.handleBob.send.mockRejectedValueOnce(new Error("offline"));
    await type("please handle this");
    await press("发送");
    await advance(100);
    expect(ui.jev.calls).toBe(1);
    expect(room.handleBob.send).toHaveBeenCalledTimes(1);
    const firstMessageId = (room.handleBob.send.mock.calls[0]![1] as { messageId?: string }).messageId;
    const firstPrompt = room.handleBob.send.mock.calls[0]![0];
    expect(byLabel("重试发送这条消息")).toHaveLength(1);
    expect(allText()).toContain("未发送");
    expect(input().props.value).toBe("");

    await press("重试发送这条消息");
    await advance(800);
    expect(ui.jev.calls).toBe(1);
    expect(room.handleBob.send).toHaveBeenCalledTimes(2);
    expect(room.handleBob.send.mock.calls[1]![0]).toBe(firstPrompt);
    expect(room.handleBob.send.mock.calls[1]![1]).toMatchObject({ messageId: firstMessageId, activeTurnBehavior: "queue" });
    expect(readPendingRoomDispatches(`local:${room.props.groupChat.id}:${room.props.thread.id}`)).toEqual([
      expect.objectContaining({ messageId: firstMessageId, status: "sent" }),
    ]);
    expect(ui.jev.confirmCalls).toHaveLength(1);
    expect(ui.jev.confirmCalls[0]).toMatchObject({ recipientBotId: room.bob.id, clientMessageId: firstMessageId });
  });

  it("keeps a failed unaccepted message without overwriting a newer draft and never times it out", async () => {
    const room = await mountRoom({ mode: "jev" });
    let release!: () => void;
    ui.jev.gate = new Promise<void>((resolve) => { release = resolve; });
    ui.jev.result = { ok: true, botId: room.bob.id, confidence: 0.95 };
    await type("old failed message");
    await press("发送");
    await type("new draft");
    const archivedAt = "2026-01-02T00:00:00.000Z";
    ui.agents[room.agentAlice] = { ...ui.agents[room.agentAlice]!, archivedAt };
    ui.agents[room.agentBob] = { ...ui.agents[room.agentBob]!, archivedAt };
    await room.rerender();
    await act(async () => { release(); });
    await advance(800);
    expect(input().props.value).toBe("new draft");
    expect(room.handleAlice.send).not.toHaveBeenCalled();
    expect(room.handleBob.send).not.toHaveBeenCalled();
    expect(allText()).toContain("old failed message");
    expect(allText()).toContain("未发送");
    await advance(61_000);
    expect(allText()).toContain("old failed message");
    expect(readPendingRoomDispatches(`local:${room.props.groupChat.id}:${room.props.thread.id}`)).toHaveLength(1);
  });

  it("prunes a delivered echo placeholder after its delay and drops a stale cross-mount last target once echoed", async () => {
    const room = await mountRoom({ mode: "jev" });
    ui.jev.result = { ok: true, botId: room.bob.id, confidence: 0.95 };
    await type("first message");
    await press("发送");
    await advance(100);
    expect(ui.jev.calls).toBe(1);
    expect(room.handleBob.send).toHaveBeenCalledTimes(1);
    const firstId = (room.handleBob.send.mock.calls[0]![1] as { messageId?: string }).messageId!;
    expect(pendingRows()).toHaveLength(1);
    expect(allText()).toContain("已发送");

    await act(async () => { root!.unmount(); });
    root = undefined;
    ui.agents[room.agentBob]!.entries = [{ marker: "bob" }];
    ui.agents[room.agentAlice]!.entries = [{ marker: "alice" }];
    vi.mocked(buildRows).mockImplementation((entries: unknown) => {
      const marker = (entries as { marker?: string }[] | undefined)?.[0]?.marker;
      if (marker === "bob") return [{ key: "echo-bob", kind: "user", text: "first message", timestamp: 10, clientMessageId: firstId }] as never;
      if (marker === "alice") return [{ key: "echo-alice", kind: "user", text: "other device", timestamp: 20, clientMessageId: "other-device-id" }] as never;
      return [] as never;
    });
    await act(async () => {
      root = create(<AppI18n><GroupChatPane {...room.props} /></AppI18n>, { createNodeMock: () => ({ scrollToEnd() {}, scrollTo() {}, focus() {}, blur() {} }) });
    });
    await advance(0);
    expect(readPendingRoomDispatches(`local:${room.props.groupChat.id}:${room.props.thread.id}`)).toEqual([]);

    await type("继续");
    await press("发送");
    await advance(800);
    expect(ui.jev.calls).toBe(1);
    expect(room.handleAlice.send).toHaveBeenCalledTimes(1);
    expect(room.handleBob.send).toHaveBeenCalledTimes(1);
  });

  it("confirms Jev debug only after real delivery and once per message", async () => {
    const room = await mountRoom({ mode: "jev" });
    let release!: () => void;
    ui.jev.gate = new Promise<void>((resolve) => { release = resolve; });
    ui.jev.result = { ok: true, botId: room.bob.id, confidence: 0.95, traceId: "trace_late" };
    await type("confirm after delivery");
    await press("发送");
    expect(ui.jev.confirmCalls).toEqual([]);
    expect(pendingRows()).toHaveLength(1);
    await act(async () => { release(); });
    await advance(800);
    expect(room.handleBob.send).toHaveBeenCalledTimes(1);
    const sentId = (room.handleBob.send.mock.calls[0]![1] as { messageId?: string }).messageId;
    expect(ui.jev.confirmCalls).toEqual([{
      traceId: "trace_late",
      roomId: room.props.groupChat.id,
      threadId: room.props.thread.id,
      clientMessageId: sentId,
      recipientBotId: room.bob.id,
    }]);
    await advance(100);
    expect(ui.jev.confirmCalls).toHaveLength(1);
  });

  it("prunes a delivered pending placeholder after its delay without touching queued work", async () => {
    const room = await mountRoom({});
    await type("delivered message");
    await press("发送");
    await advance(100);
    expect(room.handleAlice.send).toHaveBeenCalledTimes(1);
    expect(pendingRows()).toHaveLength(1);
    await advance(61_000);
    expect(pendingRows()).toHaveLength(0);
    expect(readPendingRoomDispatches(`local:${room.props.groupChat.id}:${room.props.thread.id}`)).toEqual([]);
  });

  it("does not keep a session target when every multi-target recipient fails", async () => {
    const room = await mountRoom({});
    room.handleAlice.send.mockRejectedValueOnce(new Error("alice offline"));
    room.handleBob.send.mockRejectedValueOnce(new Error("bob offline"));
    await type("@everyone nobody receives this");
    await press("发送");
    await advance(100);
    expect(room.handleAlice.send).toHaveBeenCalledTimes(1);
    expect(room.handleBob.send).toHaveBeenCalledTimes(1);
    const pendingKey = `local:${room.props.groupChat.id}:${room.props.thread.id}`;
    expect(readPendingLastTarget(pendingKey)).toBeNull();
  });

  it("keeps the delivered follow-up target across remount after sent pending cleanup", async () => {
    const room = await mountRoom({ mode: "jev" });
    ui.jev.result = { ok: true, botId: room.bob.id, confidence: 0.95 };
    await type("first question");
    await press("发送");
    await advance(100);
    expect(room.handleBob.send).toHaveBeenCalledTimes(1);
    expect(pendingRows()).toHaveLength(1);
    const pendingKey = `local:${room.props.groupChat.id}:${room.props.thread.id}`;
    await remountRoom(room);
    expect(readPendingRoomDispatches(pendingKey)).toEqual([]);
    await type("继续");
    await press("发送");
    await advance(800);
    expect(ui.jev.calls).toBe(1);
    expect(room.handleAlice.send).not.toHaveBeenCalled();
    expect(room.handleBob.send).toHaveBeenCalledTimes(2);
  });

  it("clears a stale session target after pending and stored targets expire without an echo", async () => {
    const room = await mountRoom({ mode: "jev" });
    ui.jev.result = { ok: true, botId: room.bob.id, confidence: 0.95 };
    ui.agents[room.agentAlice]!.entries = [{ marker: "alice" }];
    ui.agents[room.agentBob]!.entries = [{ marker: "bob" }];
    vi.mocked(buildRows).mockImplementation((entries: unknown) => {
      const marker = (entries as { marker?: string }[] | undefined)?.[0]?.marker;
      if (marker === "alice") return [{ key: "echo-alice", kind: "user", text: "earlier", timestamp: 10, clientMessageId: "other-device" }] as never;
      return [] as never;
    });
    await room.rerender();
    await type("first to Bob");
    await press("发送");
    await advance(100);
    expect(room.handleBob.send).toHaveBeenCalledTimes(1);
    const pendingKey = `local:${room.props.groupChat.id}:${room.props.thread.id}`;
    expect(readPendingRoomDispatches(pendingKey)).toHaveLength(1);

    await advance(61_000);
    expect(readPendingRoomDispatches(pendingKey)).toEqual([]);
    await advance(4 * 60_000 + 1_000);
    await type("继续");
    await press("发送");
    await advance(800);
    expect(ui.jev.calls).toBe(1);
    expect(room.handleAlice.send).toHaveBeenCalledTimes(1);
    expect(room.handleBob.send).toHaveBeenCalledTimes(1);
  });

  it("persists a failed pending message and restores it after reload for manual retry", async () => {
    const room = await mountRoom({});
    room.handleBob.send.mockRejectedValueOnce(new Error("offline"));
    await type("@Bob please handle this");
    await press("发送");
    await advance(100);
    const pendingKey = `local:${room.props.groupChat.id}:${room.props.thread.id}`;
    const persistedKey = `@paseo-bot-chat:pending-dispatch:${pendingKey}`;
    const failed = readPendingRoomDispatches(pendingKey);
    expect(failed).toEqual([expect.objectContaining({ status: "failed", text: "@Bob please handle this" })]);
    const saved = JSON.parse(ui.draftStorage.items.get(persistedKey)!) as { items: { id: string; status: string; text: string }[] };
    expect(saved.items).toEqual([expect.objectContaining({ id: failed[0]!.id, status: "failed", text: "@Bob please handle this" })]);

    await act(async () => { root!.unmount(); });
    root = undefined;
    clearPendingRoomDispatches(pendingKey);
    room.handleBob.send.mockClear();
    await act(async () => {
      root = create(<AppI18n><GroupChatPane {...room.props} /></AppI18n>, { createNodeMock: () => ({ scrollToEnd() {}, scrollTo() {}, focus() {}, blur() {} }) });
    });
    await advance(50);
    expect(readPendingRoomDispatches(pendingKey)).toHaveLength(1);
    expect(byLabel("重试发送这条消息")).toHaveLength(1);
    await press("重试发送这条消息");
    await advance(800);
    expect(room.handleBob.send).toHaveBeenCalledTimes(1);
    expect(room.handleBob.send.mock.calls[0]![1]).toMatchObject({ messageId: failed[0]!.messageId, activeTurnBehavior: "queue" });
  });

  it("persists queued and dispatching messages and restores them in order after reload", async () => {
    const room = await mountRoom({ mode: "jev" });
    let release!: () => void;
    ui.jev.gate = new Promise<void>((resolve) => { release = resolve; });
    ui.jev.results = [
      { ok: true, botId: room.bob.id, confidence: 0.95 },
      { ok: true, botId: room.bob.id, confidence: 0.95 },
    ];
    await type("first pending");
    await press("发送");
    await type("second pending");
    await press("发送");
    await advance(100);
    expect(ui.jev.calls).toBe(1);
    const pendingKey = `local:${room.props.groupChat.id}:${room.props.thread.id}`;
    const persistedKey = `@paseo-bot-chat:pending-dispatch:${pendingKey}`;
    const saved = JSON.parse(ui.draftStorage.items.get(persistedKey)!) as { items: { text: string; status: string }[] };
    expect(saved.items.map((item) => [item.text, item.status])).toEqual([
      ["first pending", "queued"],
      ["second pending", "queued"],
    ]);

    await act(async () => { root!.unmount(); });
    root = undefined;
    clearPendingRoomDispatches(pendingKey);
    ui.jev.gate = null;
    await act(async () => {
      root = create(<AppI18n><GroupChatPane {...room.props} /></AppI18n>, { createNodeMock: () => ({ scrollToEnd() {}, scrollTo() {}, focus() {}, blur() {} }) });
    });
    await advance(0);
    expect(readPendingRoomDispatches(pendingKey)).toHaveLength(2);
    await advance(800);
    expect(room.handleBob.send).toHaveBeenCalledTimes(2);
    expect(room.handleBob.send.mock.calls[0]![0]).toContain("first pending");
    expect(room.handleBob.send.mock.calls[1]![0]).toContain("second pending");
    expect(room.handleAlice.send).not.toHaveBeenCalled();
    void release;
  });

  it("rolls back a deferred Stop failure after the pending item has moved to the paused host queue", async () => {
    const room = await mountRoom({ running: ["Alice"], mode: "jev" });
    let releaseJev!: () => void;
    ui.jev.gate = new Promise<void>((resolve) => { releaseJev = resolve; });
    ui.jev.result = { ok: true, botId: room.alice.id, confidence: 0.95 };
    let rejectReload!: (error: Error) => void;
    room.handleAlice.reload.mockImplementationOnce(() => new Promise<void>((_, reject) => { rejectReload = reject; }));
    await type("stop while routing");
    await press("发送");
    await press("停止 Alice");
    await press("停止");
    expect(room.handleAlice.reload).toHaveBeenCalledTimes(1);
    await act(async () => { releaseJev(); });
    await advance(100);
    expect(room.handleAlice.send).not.toHaveBeenCalled();
    expect(readGroupQueuedMessages(room.queueKey)).toEqual([
      expect.objectContaining({ targets: [room.alice.id], pausedTargets: [room.alice.id] }),
    ]);
    expect(byLabel("恢复 Alice 的队列")).toHaveLength(1);

    await act(async () => { rejectReload(new Error("host disconnected")); await Promise.resolve(); });
    await advance(100);
    expect(ui.toast.error).toHaveBeenCalledWith(expect.stringContaining("host disconnected"));
    expect(readGroupQueuedMessages(room.queueKey)[0]?.pausedTargets).toBeUndefined();
    expect(byLabel("恢复 Alice 的队列")).toHaveLength(0);
    ui.agents[room.agentAlice] = { status: "idle", activeTurn: null, pendingPermissions: [] };
    await room.rerender();
    await advance(6000);
    expect(room.handleAlice.send).toHaveBeenCalledTimes(1);
    expect(readGroupQueuedMessages(room.queueKey)).toEqual([]);
  });

  it("keeps the deferred Stop pause when the delayed reload succeeds", async () => {
    const room = await mountRoom({ running: ["Alice"], mode: "jev" });
    let releaseJev!: () => void;
    ui.jev.gate = new Promise<void>((resolve) => { releaseJev = resolve; });
    ui.jev.result = { ok: true, botId: room.alice.id, confidence: 0.95 };
    let resolveReload!: () => void;
    room.handleAlice.reload.mockImplementationOnce(() => new Promise<void>((resolve) => { resolveReload = resolve; }));
    await type("stop while routing succeeds");
    await press("发送");
    await press("停止 Alice");
    await press("停止");
    expect(room.handleAlice.reload).toHaveBeenCalledTimes(1);
    await act(async () => { releaseJev(); });
    await advance(100);
    expect(readGroupQueuedMessages(room.queueKey)).toEqual([
      expect.objectContaining({ targets: [room.alice.id], pausedTargets: [room.alice.id] }),
    ]);
    expect(byLabel("恢复 Alice 的队列")).toHaveLength(1);
    ui.agents[room.agentAlice] = { status: "idle", activeTurn: null, pendingPermissions: [] };
    await room.rerender();
    await advance(6000);
    expect(room.handleAlice.send).not.toHaveBeenCalled();

    await act(async () => { resolveReload(); await Promise.resolve(); });
    await advance(100);
    expect(readGroupQueuedMessages(room.queueKey)[0]?.pausedTargets).toEqual([room.alice.id]);
    expect(byLabel("恢复 Alice 的队列")).toHaveLength(1);
    await press("恢复 Alice 的队列");
    await advance(800);
    expect(room.handleAlice.send).toHaveBeenCalledTimes(1);
    expect(readGroupQueuedMessages(room.queueKey)).toEqual([]);
  });
});

describe("suggested replies integration", () => {
  function recommendationWatcher(scope: object) {
    const watcher = ui.recommendationWatchers.get(`bots.recommendations.watch:${JSON.stringify(scope)}`);
    expect(watcher).toBeTruthy();
    return watcher!;
  }

  const recommendationButton = () => root!.root.findAll((node) => node.props?.testID === "recommended-reply:0" && typeof node.props.onPress === "function")[0];
  const subscriptionCount = (scope: object) => ui.recommendationSubscriptions.get(`bots.recommendations.watch:${JSON.stringify(scope)}`)?.size ?? 0;

  function privateChat(bot: Bot, agentId: string, layout: { compact: boolean; platform: "ios" | "android" | "web" } = { compact: false, platform: "web" }, strict = false) {
    const state = ui.agents[agentId];
    const chat = {
      entries: state?.entries ?? [],
      agent: agentSnapshot(agentId),
      loading: false,
      error: null,
      hasOlder: false,
      loadingOlder: false,
      retrying: false,
      loadOlder: vi.fn(),
      retry: vi.fn(),
    };
    const pane = (
      <AppI18n>
        <ChatPane
          colors={colors}
          bot={bot}
          host={host() as never}
          chat={chat as never}
          chatId={agentId}
          panelOpen={false}
          layout={layout}
          bottomInset={0}
          typeVersion={0}
          onBotMenu={vi.fn()}
          onTogglePanel={vi.fn()}
          onStart={vi.fn(async () => {})}
          onOpenChat={vi.fn()}
        />
      </AppI18n>
    );
    return strict ? <StrictMode>{pane}</StrictMode> : pane;
  }

  it("keeps Web private suggestions visible while drafting, sends only the suggestion and hides after delivery", async () => {
    const bot = makeBot({ id: `bot-${serial}`, name: "Inbox" });
    const agentId = `agent-${serial}`;
    ui.agents[agentId] = {
      status: "idle",
      activeTurn: null,
      pendingPermissions: [],
      entries: [{ item: { type: "assistant_message", text: "Reply" }, turnId: "turn-rec" }],
    };
    vi.mocked(buildRows).mockReturnValue([
      { key: "reply-a", kind: "assistant", text: "First part", timestamp: 2, turnId: "turn-rec", phase: "complete" },
      { key: "reply-b", kind: "assistant", text: "Second part", timestamp: 3, turnId: "turn-rec", phase: "complete" },
      { key: "notice-1", kind: "notification", level: "info", message: "Note", timestamp: 4 },
    ] as never);
    const scope = { kind: "private" as const, agentId };
    await act(async () => {
      root = create(privateChat(bot, agentId), {
        createNodeMock: () => ({ scrollToEnd() {}, scrollTo() {}, focus() {}, blur() {} }),
      });
    });
    await advance(50);
    const watcher = recommendationWatcher(scope);
    const suggestion = {
      id: "suggestion-private-ui-1",
      agentId,
      turnId: "turn-rec",
      replies: ["Sounds good", "Please continue", "Show details"],
      expiresAt: Date.now() + 60_000,
    };
    await act(async () => { watcher({ enabled: true, suggestion }); await Promise.resolve(); });
    await advance(0);
    expect(recommendationButton()).toBeTruthy();
    expect(subscriptionCount(scope)).toBe(1);
    const timeline = () => root!.root.findAll((node) => (
      ((node.type as unknown) === "RowFrame" && typeof node.props?.testID === "string" && node.props.testID.startsWith("pbc-stream-row:"))
      || ((node.type as unknown) === "View" && node.props?.testID === "recommended-replies")
    )).map((node) => node.props.testID as string);
    expect(timeline()).toEqual([
      "pbc-stream-row:reply-a",
      "pbc-stream-row:reply-b",
      "recommended-replies",
      "pbc-stream-row:notice-1",
    ]);
    expect(root!.root.findByType("ScrollView" as never).findAll((node) => node.props?.testID === "recommended-replies")).toHaveLength(1);
    ui.rowContentRenders.length = 0;
    const input = root!.root.findByType("TextInput" as never);
    await act(async () => { input.props.onChangeText("draft"); });
    await advance(0);
    expect(recommendationButton()).toBeTruthy();
    expect(input.props.value).toBe("draft");
    expect(ui.rowContentRenders).toEqual([]);

    let releaseSend!: () => void;
    const handle = handleFor(agentId);
    handle.send.mockImplementationOnce(() => new Promise<void>((resolve) => { releaseSend = resolve; }));
    const press = recommendationButton()!.props.onPress as () => void;
    await act(async () => { press(); press(); });
    await advance(50);
    expect(handle.send).toHaveBeenCalledTimes(1);
    expect(handle.send.mock.calls[0]![0]).toBe("Sounds good");
    expect(handle.send.mock.calls[0]![1]).toMatchObject({ activeTurnBehavior: "queue", messageId: expect.any(String) });
    expect(handle.send.mock.calls[0]![1]).not.toHaveProperty("images");
    expect(handle.send.mock.calls[0]![1]).not.toHaveProperty("attachments");
    expect(recommendationButton()!.props.disabled).toBe(true);
    expect(input.props.value).toBe("draft");
    await act(async () => { releaseSend(); await Promise.resolve(); });
    await advance(50);
    expect(recommendationButton()).toBeUndefined();
    expect(input.props.value).toBe("draft");
    expect(subscriptionCount(scope)).toBe(1);

    await advance(4100);
    await act(async () => { input.props.onKeyPress({ nativeEvent: { key: "Enter" }, preventDefault: vi.fn() }); });
    await advance(50);
    expect(handle.send).toHaveBeenCalledTimes(2);
    expect(handle.send.mock.calls[1]![0]).toBe("draft");
  });

  it("renders compact native suggestions inside the inverted FlatList cell and keeps them clickable with a draft", async () => {
    const bot = makeBot({ id: `bot-${serial}`, name: "Inbox" });
    const agentId = `agent-${serial}`;
    ui.agents[agentId] = {
      status: "idle",
      activeTurn: null,
      pendingPermissions: [],
      entries: [{ item: { type: "assistant_message", text: "Reply" }, turnId: "turn-rec" }],
    };
    vi.mocked(buildRows).mockReturnValue([
      { key: "reply-1", kind: "assistant", text: "Reply", timestamp: 2, turnId: "turn-rec", phase: "complete" },
      { key: "notice-1", kind: "notification", level: "info", message: "Note", timestamp: 3 },
    ] as never);
    const scope = { kind: "private" as const, agentId };
    await act(async () => {
      root = create(privateChat(bot, agentId, { compact: true, platform: "ios" }), {
        createNodeMock: () => ({ scrollToEnd() {}, scrollTo() {}, focus() {}, blur() {} }),
      });
    });
    await advance(50);
    const watcher = recommendationWatcher(scope);
    await act(async () => {
      watcher({
        enabled: true,
        suggestion: {
          id: "suggestion-private-native-1",
          agentId,
          turnId: "turn-rec",
          replies: ["Sounds good", "Please continue", "Show details"],
          expiresAt: Date.now() + 60_000,
        },
      });
      await Promise.resolve();
    });
    await advance(0);
    const flat = root!.root.findByType("FlatList" as never);
    expect(flat.props.inverted).toBe(true);
    const cells = flat.findAll((node) => typeof node.props?.testID === "string" && node.props.testID.startsWith("flatlist-cell:"));
    const target = cells.find((cell) => cell.findAll((node) => node.props?.row?.key === "reply-1").length > 0);
    expect(target).toBeTruthy();
    expect(target!.findAll((node) => node.props?.testID === "recommended-replies")).toHaveLength(1);
    expect(cells.filter((cell) => cell.findAll((node) => node.props?.testID === "recommended-replies").length > 0)).toHaveLength(1);
    const button = recommendationButton();
    expect(button).toBeTruthy();
    const style = (button!.props.style as (state: { pressed: boolean }) => Record<string, unknown>)({ pressed: false });
    expect(style.minHeight).toBe(36);
    const input = root!.root.findByType("TextInput" as never);
    await act(async () => { input.props.onChangeText("draft"); });
    await advance(0);
    expect(recommendationButton()).toBeTruthy();
    expect(input.props.value).toBe("draft");
    const press = recommendationButton()!.props.onPress as () => void;
    await act(async () => { press(); press(); });
    await advance(50);
    const handle = handleFor(agentId);
    expect(handle.send).toHaveBeenCalledTimes(1);
    expect(handle.send.mock.calls[0]![0]).toBe("Sounds good");
    expect(handle.send.mock.calls[0]![1]).not.toHaveProperty("images");
    expect(handle.send.mock.calls[0]![1]).not.toHaveProperty("attachments");
    expect(input.props.value).toBe("draft");
    expect(recommendationButton()).toBeUndefined();
    expect(subscriptionCount(scope)).toBe(1);
  });

  it("keeps a private suggestion through a quote and an uploading attachment without touching them", async () => {
    const bot = makeBot({ id: `bot-${serial}`, name: "Inbox" });
    const agentId = `agent-${serial}`;
    ui.agents[agentId] = {
      status: "idle",
      activeTurn: null,
      pendingPermissions: [],
      entries: [{ item: { type: "assistant_message", text: "Reply" }, turnId: "turn-rec" }],
    };
    vi.mocked(buildRows).mockReturnValue([
      { key: "reply-quote", kind: "assistant", text: "Quoted reply", timestamp: 2, turnId: "turn-rec", phase: "complete" },
    ] as never);
    const scope = { kind: "private" as const, agentId };
    await act(async () => {
      root = create(privateChat(bot, agentId), { createNodeMock: () => ({ scrollToEnd() {}, scrollTo() {}, focus() {}, blur() {} }) });
    });
    await advance(50);
    await act(async () => {
      recommendationWatcher(scope)({
        enabled: true,
        suggestion: { id: "suggestion-private-attachments", agentId, turnId: "turn-rec", replies: ["Sounds good", "Please continue", "Show details"], expiresAt: Date.now() + 60_000 },
      });
      await Promise.resolve();
    });
    await advance(0);
    const row = root!.root.findAll((node) => node.props?.row?.key === "reply-quote")[0];
    await act(async () => { row!.props.context.quoteMessage({ kind: "assistant", text: "Quoted reply", timestamp: 2 }); });
    const input = root!.root.findByType("TextInput" as never);
    await act(async () => { input.props.onChangeText("keep me"); });
    let releaseUpload!: (value: string) => void;
    let uploadStarted!: () => void;
    const started = new Promise<void>((resolve) => { uploadStarted = resolve; });
    const file = { name: "shot.png", mimeType: "image/png", size: 4, readBase64: () => { uploadStarted(); return new Promise<string>((resolve) => { releaseUpload = resolve; }); } };
    const attach = root!.root.findByType(AttachmentButton);
    let adding!: Promise<void>;
    await act(async () => {
      adding = attach.props.onFiles([file]);
      await started;
    });
    expect(recommendationButton()).toBeTruthy();
    let releaseSend!: () => void;
    const handle = handleFor(agentId);
    handle.send.mockImplementationOnce(() => new Promise<void>((resolve) => { releaseSend = resolve; }));
    const press = recommendationButton()!.props.onPress as () => void;
    await act(async () => { press(); });
    await advance(50);
    expect(handle.send).toHaveBeenCalledTimes(1);
    expect(handle.send.mock.calls[0]![0]).toBe("Sounds good");
    expect(handle.send.mock.calls[0]![1]).not.toHaveProperty("images");
    expect(handle.send.mock.calls[0]![1]).not.toHaveProperty("attachments");
    expect(input.props.value).toBe("keep me");
    await act(async () => { releaseSend(); await Promise.resolve(); });
    await advance(50);
    expect(recommendationButton()).toBeUndefined();
    expect(input.props.value).toBe("keep me");
    await act(async () => { releaseUpload("AAAA"); await adding; await Promise.resolve(); });
    await advance(0);
    expect(root!.root.findAll((node) => node.props?.attachment?.name === "shot.png").length).toBeGreaterThan(0);
    await advance(4100);
    await act(async () => { input.props.onKeyPress({ nativeEvent: { key: "Enter" }, preventDefault: vi.fn() }); });
    await advance(50);
    expect(handle.send).toHaveBeenCalledTimes(2);
    expect(handle.send.mock.calls[1]![0]).toContain("keep me");
    expect(handle.send.mock.calls[1]![0]).toContain("Quoted reply");
    expect(handle.send.mock.calls[1]![1]).toMatchObject({ images: [{ data: "AAAA", mimeType: "image/png" }] });
  });

  it("releases a private suggestion after a failed send and hides on a successful manual send", async () => {
    const bot = makeBot({ id: `bot-${serial}`, name: "Inbox" });
    const agentId = `agent-${serial}`;
    ui.agents[agentId] = {
      status: "idle",
      activeTurn: null,
      pendingPermissions: [],
      entries: [{ item: { type: "assistant_message", text: "Reply" }, turnId: "turn-rec" }],
    };
    vi.mocked(buildRows).mockReturnValue([
      { key: "reply-1", kind: "assistant", text: "Reply", timestamp: 2, turnId: "turn-rec", phase: "complete" },
    ] as never);
    const scope = { kind: "private" as const, agentId };
    await act(async () => {
      root = create(privateChat(bot, agentId), { createNodeMock: () => ({ scrollToEnd() {}, scrollTo() {}, focus() {}, blur() {} }) });
    });
    await advance(50);
    await act(async () => {
      recommendationWatcher(scope)({
        enabled: true,
        suggestion: { id: "suggestion-private-failure", agentId, turnId: "turn-rec", replies: ["Sounds good", "Please continue", "Show details"], expiresAt: Date.now() + 60_000 },
      });
      await Promise.resolve();
    });
    await advance(0);
    const input = root!.root.findByType("TextInput" as never);
    await act(async () => { input.props.onChangeText("draft"); });
    const handle = handleFor(agentId);
    handle.send.mockRejectedValueOnce(new Error("offline"));
    await act(async () => { (recommendationButton()!.props.onPress as () => void)(); });
    await advance(50);
    expect(handle.send).toHaveBeenCalledTimes(1);
    expect(recommendationButton()).toBeTruthy();
    expect(recommendationButton()!.props.disabled).toBe(false);
    expect(input.props.value).toBe("draft");
    await act(async () => { (recommendationButton()!.props.onPress as () => void)(); });
    await advance(50);
    expect(handle.send).toHaveBeenCalledTimes(2);
    expect(recommendationButton()).toBeUndefined();
    expect(input.props.value).toBe("draft");
  });

  it("hides a private suggestion only after a manual send succeeds, and keeps it when manual send fails", async () => {
    const bot = makeBot({ id: `bot-${serial}`, name: "Inbox" });
    const agentId = `agent-${serial}`;
    ui.agents[agentId] = {
      status: "idle",
      activeTurn: null,
      pendingPermissions: [],
      entries: [{ item: { type: "assistant_message", text: "Reply" }, turnId: "turn-rec" }],
    };
    vi.mocked(buildRows).mockReturnValue([
      { key: "reply-1", kind: "assistant", text: "Reply", timestamp: 2, turnId: "turn-rec", phase: "complete" },
    ] as never);
    const scope = { kind: "private" as const, agentId };
    await act(async () => {
      root = create(privateChat(bot, agentId), { createNodeMock: () => ({ scrollToEnd() {}, scrollTo() {}, focus() {}, blur() {} }) });
    });
    await advance(50);
    await act(async () => {
      recommendationWatcher(scope)({
        enabled: true,
        suggestion: { id: "suggestion-private-manual", agentId, turnId: "turn-rec", replies: ["Sounds good", "Please continue", "Show details"], expiresAt: Date.now() + 60_000 },
      });
      await Promise.resolve();
    });
    await advance(0);
    const input = root!.root.findByType("TextInput" as never);
    const handle = handleFor(agentId);
    handle.send.mockRejectedValueOnce(new Error("offline"));
    await act(async () => { input.props.onChangeText("manual first"); });
    await act(async () => { input.props.onKeyPress({ nativeEvent: { key: "Enter" }, preventDefault: vi.fn() }); });
    await advance(50);
    expect(handle.send).toHaveBeenCalledTimes(1);
    expect(handle.send.mock.calls[0]![0]).toBe("manual first");
    expect(input.props.value).toBe("manual first");
    expect(recommendationButton()).toBeTruthy();
    expect(recommendationButton()!.props.disabled).toBe(false);

    let releaseSend!: () => void;
    handle.send.mockImplementationOnce(() => new Promise<void>((resolve) => { releaseSend = resolve; }));
    await act(async () => { input.props.onChangeText("manual second"); });
    await act(async () => { input.props.onKeyPress({ nativeEvent: { key: "Enter" }, preventDefault: vi.fn() }); });
    await advance(50);
    expect(handle.send).toHaveBeenCalledTimes(2);
    expect(handle.send.mock.calls[1]![0]).toBe("manual second");
    expect(input.props.value).toBe("");
    expect(recommendationButton()).toBeTruthy();
    expect(recommendationButton()!.props.disabled).toBe(true);
    await act(async () => { releaseSend(); await Promise.resolve(); });
    await advance(50);
    expect(recommendationButton()).toBeUndefined();
  });

  it("does not hide a new private turn's suggestion when an older send settles late", async () => {
    const bot = makeBot({ id: `bot-${serial}`, name: "Inbox" });
    const agentId = `agent-${serial}`;
    ui.agents[agentId] = {
      status: "idle",
      activeTurn: null,
      pendingPermissions: [],
      entries: [{ item: { type: "assistant_message", text: "Old reply" }, turnId: "turn-old" }],
    };
    vi.mocked(buildRows).mockReturnValue([
      { key: "reply-old", kind: "assistant", text: "Old reply", timestamp: 2, turnId: "turn-old", phase: "complete" },
    ] as never);
    const scope = { kind: "private" as const, agentId };
    await act(async () => {
      root = create(privateChat(bot, agentId), { createNodeMock: () => ({ scrollToEnd() {}, scrollTo() {}, focus() {}, blur() {} }) });
    });
    await advance(50);
    const watcher = recommendationWatcher(scope);
    await act(async () => {
      watcher({
        enabled: true,
        suggestion: { id: "suggestion-old-turn", agentId, turnId: "turn-old", replies: ["Old one", "Old two", "Old three"], expiresAt: Date.now() + 60_000 },
      });
      await Promise.resolve();
    });
    await advance(0);
    let releaseSend!: () => void;
    const handle = handleFor(agentId);
    handle.send.mockImplementationOnce(() => new Promise<void>((resolve) => { releaseSend = resolve; }));
    await act(async () => { (recommendationButton()!.props.onPress as () => void)(); });
    await advance(50);
    ui.agents[agentId] = {
      status: "idle",
      activeTurn: null,
      pendingPermissions: [],
      entries: [{ item: { type: "assistant_message", text: "New reply" }, turnId: "turn-new" }],
    };
    vi.mocked(buildRows).mockReturnValue([
      { key: "reply-new", kind: "assistant", text: "New reply", timestamp: 5, turnId: "turn-new", phase: "complete" },
    ] as never);
    await act(async () => { root!.update(privateChat(bot, agentId)); });
    await advance(50);
    const newTurnWatcher = recommendationWatcher(scope);
    await act(async () => {
      newTurnWatcher({
        enabled: true,
        suggestion: { id: "suggestion-new-turn", agentId, turnId: "turn-new", replies: ["New one", "New two", "New three"], expiresAt: Date.now() + 60_000 },
      });
      await Promise.resolve();
    });
    await advance(0);
    expect(recommendationButton()?.props.accessibilityLabel).toBe("New one");
    await act(async () => { releaseSend(); await Promise.resolve(); });
    await advance(50);
    expect(recommendationButton()?.props.accessibilityLabel).toBe("New one");
    expect(recommendationButton()?.props.disabled).toBe(false);
  });

  it.each([false, true])("keeps the private queue link through failure and hides on successful retry (remount: %s)", async (remount) => {
    const bot = makeBot({ id: `bot-${serial}`, name: "Inbox" });
    const agentId = `agent-${serial}`;
    ui.agents[agentId] = {
      status: "idle",
      activeTurn: null,
      pendingPermissions: [],
      entries: [{ item: { type: "assistant_message", text: "First reply" }, turnId: "turn-1" }],
    };
    vi.mocked(buildRows).mockReturnValue([
      { key: "reply-1", kind: "assistant", text: "First reply", timestamp: 2, turnId: "turn-1", phase: "complete" },
    ] as never);
    const scope = { kind: "private" as const, agentId };
    await act(async () => {
      root = create(privateChat(bot, agentId), { createNodeMock: () => ({ scrollToEnd() {}, scrollTo() {}, focus() {}, blur() {} }) });
    });
    await advance(50);
    const watcher = recommendationWatcher(scope);
    const suggestion = (id: string, turnId: string, replies: string[]) => ({
      enabled: true,
      suggestion: { id, agentId, turnId, replies, expiresAt: Date.now() + 60_000 },
    });
    await act(async () => { watcher(suggestion("suggestion-q-1", "turn-1", ["One", "Two", "Three"])); await Promise.resolve(); });
    await advance(0);
    const handle = handleFor(agentId);
    const input = root!.root.findByType("TextInput" as never);
    await act(async () => { input.props.onChangeText("seed"); });
    await act(async () => { input.props.onKeyPress({ nativeEvent: { key: "Enter" }, preventDefault: vi.fn() }); });
    await advance(50);
    expect(handle.send).toHaveBeenCalledTimes(1);
    ui.agents[agentId] = {
      status: "idle",
      activeTurn: null,
      pendingPermissions: [],
      entries: [{ item: { type: "assistant_message", text: "Second reply" }, turnId: "turn-2" }],
    };
    vi.mocked(buildRows).mockReturnValue([
      { key: "reply-2", kind: "assistant", text: "Second reply", timestamp: 5, turnId: "turn-2", phase: "complete" },
    ] as never);
    await act(async () => { root!.update(privateChat(bot, agentId)); });
    await advance(0);
    const secondWatcher = recommendationWatcher(scope);
    const current = suggestion("suggestion-q-2", "turn-2", ["Queued one", "Queued two", "Queued three"]);
    await act(async () => { secondWatcher(current); });
    await advance(0);
    expect(recommendationButton()?.props.accessibilityLabel).toBe("Queued one");
    handle.send.mockRejectedValueOnce(new Error("offline"));
    const select = recommendationButton()!.props.onPress;
    await act(async () => { select(); select(); });
    const draftKey = `agent:local:${agentId}`;
    const queued = readQueuedMessages(draftKey);
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ recommendationTurnKey: JSON.stringify([agentId, "turn-2"]), suggestion: true });
    if (remount) {
      await act(async () => root!.unmount());
      await act(async () => { root = create(privateChat(bot, agentId)); });
      await act(async () => { recommendationWatcher(scope)(current); });
      expect(recommendationButton()?.props.disabled).toBe(true);
      await act(async () => { recommendationButton()!.props.onPress(); });
      expect(readQueuedMessages(draftKey)).toEqual(queued);
    }
    await advance(4100);
    expect(handle.send).toHaveBeenCalledTimes(2);
    expect(handle.send.mock.calls[1]![0]).toBe("Queued one");
    expect(recommendationButton()).toBeTruthy();
    expect(recommendationButton()!.props.disabled).toBe(true);
    await act(async () => { (recommendationButton()!.props.onPress as () => void)(); });
    await advance(50);
    expect(handle.send).toHaveBeenCalledTimes(2);
    expect(readQueuedMessages(`agent:local:${agentId}`)).toHaveLength(1);
    expect(readQueuedMessages(`agent:local:${agentId}`)[0]!.messageId).toBe(handle.send.mock.calls[1]![1].messageId);
    const resume = root!.root.findAll((node) => node.props?.accessibilityLabel === "恢复队列" && typeof node.props.onPress === "function")[0];
    expect(resume).toBeTruthy();
    await act(async () => { resume!.props.onPress(); });
    await advance(150);
    expect(handle.send).toHaveBeenCalledTimes(3);
    expect(handle.send.mock.calls[2]![0]).toBe("Queued one");
    expect(handle.send.mock.calls[2]![1]).toMatchObject({ messageId: handle.send.mock.calls[1]![1].messageId });
    expect(handle.send.mock.calls[2]![1].messageId).toBe(queued[0]!.messageId);
    expect(readQueuedMessages(`agent:local:${agentId}`)).toHaveLength(0);
    expect(root!.root.findAll((node) => node.props?.testID === "recommended-replies")).toHaveLength(0);
  });

  it("restores a queued private suggestion after its failed queue item is removed", async () => {
    const bot = makeBot({ id: `bot-${serial}`, name: "Inbox" });
    const agentId = `agent-${serial}`;
    ui.agents[agentId] = {
      status: "idle",
      activeTurn: null,
      pendingPermissions: [],
      entries: [{ item: { type: "assistant_message", text: "First reply" }, turnId: "turn-1" }],
    };
    vi.mocked(buildRows).mockReturnValue([
      { key: "reply-1", kind: "assistant", text: "First reply", timestamp: 2, turnId: "turn-1", phase: "complete" },
    ] as never);
    const scope = { kind: "private" as const, agentId };
    await act(async () => {
      root = create(privateChat(bot, agentId), { createNodeMock: () => ({ scrollToEnd() {}, scrollTo() {}, focus() {}, blur() {} }) });
    });
    await advance(50);
    const watcher = recommendationWatcher(scope);
    await act(async () => {
      watcher({
        enabled: true,
        suggestion: { id: "suggestion-remove-1", agentId, turnId: "turn-1", replies: ["One", "Two", "Three"], expiresAt: Date.now() + 60_000 },
      });
      await Promise.resolve();
    });
    await advance(0);
    const handle = handleFor(agentId);
    const input = root!.root.findByType("TextInput" as never);
    await act(async () => { input.props.onChangeText("seed"); });
    await act(async () => { input.props.onKeyPress({ nativeEvent: { key: "Enter" }, preventDefault: vi.fn() }); });
    await advance(50);
    expect(handle.send).toHaveBeenCalledTimes(1);
    ui.agents[agentId] = {
      status: "idle",
      activeTurn: null,
      pendingPermissions: [],
      entries: [{ item: { type: "assistant_message", text: "Second reply" }, turnId: "turn-2" }],
    };
    vi.mocked(buildRows).mockReturnValue([
      { key: "reply-2", kind: "assistant", text: "Second reply", timestamp: 5, turnId: "turn-2", phase: "complete" },
    ] as never);
    await act(async () => { root!.update(privateChat(bot, agentId)); });
    await advance(0);
    const secondWatcher = recommendationWatcher(scope);
    await act(async () => {
      secondWatcher({
        enabled: true,
        suggestion: { id: "suggestion-remove-2", agentId, turnId: "turn-2", replies: ["Queued one", "Queued two", "Queued three"], expiresAt: Date.now() + 60_000 },
      });
      await Promise.resolve();
    });
    await advance(0);
    handle.send.mockRejectedValueOnce(new Error("offline"));
    await act(async () => { (recommendationButton()!.props.onPress as () => void)(); });
    await advance(4100);
    expect(handle.send).toHaveBeenCalledTimes(2);
    expect(recommendationButton()).toBeTruthy();
    expect(recommendationButton()!.props.disabled).toBe(true);
    expect(readQueuedMessages(`agent:local:${agentId}`)).toHaveLength(1);
    const editQueued = root!.root.findAll((node) => node.props?.accessibilityLabel === "编辑排队消息" && typeof node.props.onPress === "function")[0];
    expect(editQueued).toBeTruthy();
    await act(async () => { editQueued!.props.onPress(); });
    await advance(50);
    expect(readQueuedMessages(`agent:local:${agentId}`)).toHaveLength(0);
    expect(input.props.value).toBe("Queued one");
    expect(recommendationButton()).toBeTruthy();
    expect(recommendationButton()!.props.disabled).toBe(false);
    await act(async () => { input.props.onChangeText(""); });
    await act(async () => { (recommendationButton()!.props.onPress as () => void)(); });
    await advance(50);
    expect(handle.send).toHaveBeenCalledTimes(3);
    expect(handle.send.mock.calls[2]![0]).toBe("Queued one");
    expect(recommendationButton()).toBeUndefined();
  });

  it("keeps private history rows untouched while typing when recommendations are off", async () => {
    const bot = makeBot({ id: `bot-${serial}`, name: "Inbox" });
    const agentId = `agent-${serial}`;
    ui.agents[agentId] = {
      status: "idle",
      activeTurn: null,
      pendingPermissions: [],
      entries: [{ item: { type: "assistant_message", text: "Reply" }, turnId: "turn-rec" }],
    };
    vi.mocked(buildRows).mockReturnValue([
      { key: "reply-1", kind: "assistant", text: "Reply", timestamp: 2, turnId: "turn-rec", phase: "complete" },
    ] as never);
    await act(async () => {
      root = create(privateChat(bot, agentId), { createNodeMock: () => ({ scrollToEnd() {}, scrollTo() {}, focus() {}, blur() {} }) });
    });
    await advance(50);
    expect(root!.root.findAll((node) => node.props?.testID === "recommended-replies")).toHaveLength(0);
    ui.rowContentRenders.length = 0;
    const input = root!.root.findByType("TextInput" as never);
    await act(async () => { input.props.onChangeText("a"); });
    await act(async () => { input.props.onChangeText("ab"); });
    await act(async () => { input.props.onChangeText(""); });
    await advance(0);
    expect(ui.rowContentRenders).toEqual([]);
  });

  it("ignores an old private suggestion callback after switching chats and keeps the new session separate", async () => {
    const bot = makeBot({ id: `bot-${serial}`, name: "Inbox" });
    const firstAgent = `agent-${serial}-a`;
    const secondAgent = `agent-${serial}-b`;
    ui.agents[firstAgent] = {
      status: "idle",
      activeTurn: null,
      pendingPermissions: [],
      entries: [{ item: { type: "assistant_message", text: "First" }, turnId: "turn-a" }],
    };
    ui.agents[secondAgent] = {
      status: "idle",
      activeTurn: null,
      pendingPermissions: [],
      entries: [{ item: { type: "assistant_message", text: "Second" }, turnId: "turn-b" }],
    };
    vi.mocked(buildRows).mockImplementation((entries: unknown) => {
      const turnId = (entries as { turnId?: string }[] | undefined)?.[0]?.turnId === "turn-b" ? "turn-b" : "turn-a";
      return [{ key: `reply-${turnId}`, kind: "assistant", text: "Reply", timestamp: 2, turnId, phase: "complete" }] as never;
    });
    const firstScope = { kind: "private" as const, agentId: firstAgent };
    const secondScope = { kind: "private" as const, agentId: secondAgent };
    await act(async () => {
      root = create(privateChat(bot, firstAgent), { createNodeMock: () => ({ scrollToEnd() {}, scrollTo() {}, focus() {}, blur() {} }) });
    });
    await advance(50);
    await act(async () => {
      recommendationWatcher(firstScope)({
        enabled: true,
        suggestion: {
          id: "suggestion-switch-a",
          agentId: firstAgent,
          turnId: "turn-a",
          replies: ["Sounds good", "Please continue", "Show details"],
          expiresAt: Date.now() + 60_000,
        },
      });
      await Promise.resolve();
    });
    await advance(0);
    const oldPress = recommendationButton()!.props.onPress as () => void;
    await act(async () => { root!.update(privateChat(bot, secondAgent)); });
    await advance(50);
    expect(root!.root.findAll((node) => node.props?.testID === "recommended-replies")).toHaveLength(0);
    await act(async () => { oldPress(); });
    expect(handleFor(firstAgent).send).not.toHaveBeenCalled();
    expect(handleFor(secondAgent).send).not.toHaveBeenCalled();

    await act(async () => {
      recommendationWatcher(secondScope)({
        enabled: true,
        suggestion: {
          id: "suggestion-switch-b",
          agentId: secondAgent,
          turnId: "turn-b",
          replies: ["Yes", "No", "Later"],
          expiresAt: Date.now() + 60_000,
        },
      });
      await Promise.resolve();
    });
    await advance(0);
    const press = recommendationButton()!.props.onPress as () => void;
    await act(async () => { press(); });
    await advance(50);
    expect(handleFor(firstAgent).send).not.toHaveBeenCalled();
    expect(handleFor(secondAgent).send).toHaveBeenCalledTimes(1);
  });

  it("keeps the private suggestion action registered after a StrictMode remount", async () => {
    const bot = makeBot({ id: `bot-${serial}`, name: "Inbox" });
    const agentId = `agent-${serial}`;
    ui.agents[agentId] = {
      status: "idle",
      activeTurn: null,
      pendingPermissions: [],
      entries: [{ item: { type: "assistant_message", text: "Reply" }, turnId: "turn-rec" }],
    };
    vi.mocked(buildRows).mockReturnValue([
      { key: "reply-1", kind: "assistant", text: "Reply", timestamp: 2, turnId: "turn-rec", phase: "complete" },
    ] as never);
    const scope = { kind: "private" as const, agentId };
    await act(async () => {
      root = create(privateChat(bot, agentId, undefined, true), { createNodeMock: () => ({ scrollToEnd() {}, scrollTo() {}, focus() {}, blur() {} }) });
    });
    await advance(50);
    await act(async () => {
      recommendationWatcher(scope)({
        enabled: true,
        suggestion: {
          id: "suggestion-strict-1",
          agentId,
          turnId: "turn-rec",
          replies: ["Sounds good", "Please continue", "Show details"],
          expiresAt: Date.now() + 60_000,
        },
      });
      await Promise.resolve();
    });
    await advance(0);
    const press = recommendationButton()!.props.onPress as () => void;
    await act(async () => { press(); press(); });
    await advance(50);
    expect(handleFor(agentId).send).toHaveBeenCalledTimes(1);
  });

  it("places a group suggestion once after the last assistant segment and before later non-message rows", async () => {
    const bot = makeBot({ id: `bot-${serial}`, name: "Alice" });
    const agentId = `agent-${bot.id}`;
    ui.agents[agentId] = { status: "idle", activeTurn: null, pendingPermissions: [], entries: [] };
    vi.mocked(buildRows).mockReturnValue([
      { key: "u1", kind: "user", text: "Question", timestamp: 1, turnId: "turn-room", clientMessageId: "u1" },
      { key: "a1", kind: "assistant", text: "First part", timestamp: 2, turnId: "turn-room", phase: "complete" },
      { key: "a2", kind: "assistant", text: "Final part", timestamp: 3, turnId: "turn-room", phase: "complete" },
      { key: "n1", kind: "notification", level: "info", message: "Note", timestamp: 4 },
    ] as never);
    const props = { ...roomProps([bot]), layout: { compact: false, platform: "web" as const } };
    await act(async () => {
      root = create(<AppI18n><GroupChatPane {...props} /></AppI18n>, {
        createNodeMock: () => ({ scrollToEnd() {}, scrollTo() {}, focus() {}, blur() {} }),
      });
    });
    await advance(50);
    const scope = { kind: "group" as const, roomId: props.groupChat.id, threadId: props.thread.id };
    const watcher = recommendationWatcher(scope);
    await act(async () => {
      watcher({
        enabled: true,
        suggestion: {
          id: "suggestion-group-segments-1",
          agentId,
          turnId: "turn-room",
          replies: ["One", "Two", "Three"],
          expiresAt: Date.now() + 60_000,
        },
      });
      await Promise.resolve();
    });
    await advance(0);
    expect(subscriptionCount(scope)).toBe(1);
    const order = root!.root.findAll((node) => (
      (typeof node.props?.testID === "string" && (node.props.testID.startsWith("pbc-room-row:") || node.props.testID === "recommended-replies"))
      || (node.type as unknown) === "RowActions"
    )).map((node) => typeof node.props?.testID === "string" ? node.props.testID as string : "RowActions");
    expect(order).toEqual([
      "pbc-room-row:user:u1",
      "pbc-room-row:0:a1",
      "RowActions",
      "pbc-room-row:0:a2",
      "RowActions",
      "recommended-replies",
      "pbc-room-row:0:n1",
    ]);
    expect(root!.root.findByType("ScrollView" as never).findAll((node) => node.props?.testID === "recommended-replies")).toHaveLength(1);
    expect(root!.root.findByType("ScrollView" as never).props.keyboardShouldPersistTaps).toBe("handled");
    expect(subscriptionCount(scope)).toBe(1);
  });

  it("keeps a compact group suggestion clickable with a draft, sends once and hides after delivery", async () => {
    const bot = makeBot({ id: `bot-${serial}`, name: "Alice" });
    const agentId = `agent-${bot.id}`;
    ui.agents[agentId] = { status: "idle", activeTurn: null, pendingPermissions: [], entries: [] };
    ui.jev.mode = "admin";
    vi.mocked(buildRows).mockReturnValue([{ key: "reply-1", kind: "assistant", text: "Reply", timestamp: 2, turnId: "turn-room" }] as never);
    const props = { ...roomProps([bot]), layout: { compact: true, platform: "ios" as const } };
    await act(async () => {
      root = create(<AppI18n><GroupChatPane {...props} /></AppI18n>, {
        createNodeMock: () => ({ scrollToEnd() {}, scrollTo() {}, focus() {}, blur() {} }),
      });
    });
    await advance(50);
    const queueKey = `${props.groupChat.id}:${props.thread.id}`;
    await emitHost(queueKey, []);
    const scope = { kind: "group" as const, roomId: props.groupChat.id, threadId: props.thread.id };
    const watcher = recommendationWatcher(scope);
    const suggestion = {
      id: "suggestion-group-ui-1",
      agentId,
      turnId: "turn-room",
      replies: ["Sounds good", "Please continue", "Show details"],
      expiresAt: Date.now() + 60_000,
    };
    await act(async () => { watcher({ enabled: true, suggestion }); await Promise.resolve(); });
    await advance(0);
    const button = recommendationButton();
    expect(button).toBeTruthy();
    expect(root!.root.findByType("ScrollView" as never).findAll((node) => node.props?.testID === "recommended-replies")).toHaveLength(1);
    expect(subscriptionCount(scope)).toBe(1);
    const style = (button!.props.style as (state: { pressed: boolean }) => Record<string, unknown>)({ pressed: false });
    expect(style.minHeight).toBe(36);
    const input = root!.root.findByType("TextInput" as never);
    await act(async () => { input.props.onChangeText("draft"); });
    await advance(0);
    expect(recommendationButton()).toBeTruthy();
    expect(input.props.value).toBe("draft");
    let releaseSend!: () => void;
    const handle = handleFor(agentId);
    handle.send.mockImplementationOnce(() => new Promise<void>((resolve) => { releaseSend = resolve; }));
    const press = recommendationButton()!.props.onPress as () => void;
    await act(async () => { press(); press(); });
    await advance(150);
    expect(handle.send).toHaveBeenCalledTimes(1);
    expect(handle.send.mock.calls[0]![0]).toContain("Sounds good");
    expect(handle.send.mock.calls[0]![1]).toMatchObject({ activeTurnBehavior: "queue" });
    expect(input.props.value).toBe("draft");
    expect(recommendationButton()).toBeTruthy();
    expect(recommendationButton()!.props.disabled).toBe(true);
    await act(async () => { releaseSend(); await Promise.resolve(); });
    await advance(150);
    expect(recommendationButton()).toBeUndefined();
    expect(input.props.value).toBe("draft");
  });

  it("keeps a failed group suggestion retryable and reuses the same pending item", async () => {
    const bot = makeBot({ id: `bot-${serial}`, name: "Alice" });
    const agentId = `agent-${bot.id}`;
    ui.agents[agentId] = { status: "idle", activeTurn: null, pendingPermissions: [], entries: [] };
    ui.jev.mode = "admin";
    vi.mocked(buildRows).mockReturnValue([{ key: "reply-1", kind: "assistant", text: "Reply", timestamp: 2, turnId: "turn-room" }] as never);
    const props = { ...roomProps([bot]), layout: { compact: false, platform: "web" as const } };
    await act(async () => {
      root = create(<AppI18n><GroupChatPane {...props} /></AppI18n>, { createNodeMock: () => ({ scrollToEnd() {}, scrollTo() {}, focus() {}, blur() {} }) });
    });
    await advance(50);
    const queueKey = `${props.groupChat.id}:${props.thread.id}`;
    const pendingKey = `local:${props.groupChat.id}:${props.thread.id}`;
    await emitHost(queueKey, []);
    const scope = { kind: "group" as const, roomId: props.groupChat.id, threadId: props.thread.id };
    const watcher = recommendationWatcher(scope);
    await act(async () => {
      watcher({
        enabled: true,
        suggestion: { id: "suggestion-group-failure", agentId, turnId: "turn-room", replies: ["Sounds good", "Please continue", "Show details"], expiresAt: Date.now() + 60_000 },
      });
      await Promise.resolve();
    });
    await advance(0);
    const handle = handleFor(agentId);
    handle.send.mockRejectedValueOnce(new Error("offline"));
    await act(async () => { (recommendationButton()!.props.onPress as () => void)(); });
    await advance(150);
    expect(handle.send).toHaveBeenCalledTimes(1);
    const failed = readPendingRoomDispatches(pendingKey);
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ status: "failed", suggestion: true, retry: true });
    expect(recommendationButton()).toBeTruthy();
    expect(recommendationButton()!.props.disabled).toBe(false);
    expect(root!.root.findAll((node) => node.props?.accessibilityLabel === "把这条消息恢复到输入框")).toHaveLength(0);
    const failedMessageId = failed[0]!.messageId;
    await act(async () => { (recommendationButton()!.props.onPress as () => void)(); });
    await advance(150);
    expect(handle.send).toHaveBeenCalledTimes(2);
    expect(handle.send.mock.calls[1]![1]).toMatchObject({ messageId: failedMessageId });
    expect(readPendingRoomDispatches(pendingKey)).toHaveLength(1);
    expect(recommendationButton()).toBeUndefined();
  });

  it("hides a group suggestion only after a manual room send is delivered", async () => {
    const bot = makeBot({ id: `bot-${serial}`, name: "Alice" });
    const agentId = `agent-${bot.id}`;
    ui.agents[agentId] = { status: "idle", activeTurn: null, pendingPermissions: [], entries: [] };
    ui.jev.mode = "admin";
    vi.mocked(buildRows).mockReturnValue([{ key: "reply-1", kind: "assistant", text: "Reply", timestamp: 2, turnId: "turn-room" }] as never);
    const props = { ...roomProps([bot]), layout: { compact: false, platform: "web" as const } };
    await act(async () => {
      root = create(<AppI18n><GroupChatPane {...props} /></AppI18n>, { createNodeMock: () => ({ scrollToEnd() {}, scrollTo() {}, focus() {}, blur() {} }) });
    });
    await advance(50);
    const queueKey = `${props.groupChat.id}:${props.thread.id}`;
    await emitHost(queueKey, []);
    const scope = { kind: "group" as const, roomId: props.groupChat.id, threadId: props.thread.id };
    const watcher = recommendationWatcher(scope);
    await act(async () => {
      watcher({
        enabled: true,
        suggestion: { id: "suggestion-group-manual", agentId, turnId: "turn-room", replies: ["Sounds good", "Please continue", "Show details"], expiresAt: Date.now() + 60_000 },
      });
      await Promise.resolve();
    });
    await advance(0);
    let releaseSend!: () => void;
    const handle = handleFor(agentId);
    handle.send.mockImplementationOnce(() => new Promise<void>((resolve) => { releaseSend = resolve; }));
    const input = root!.root.findByType("TextInput" as never);
    await act(async () => { input.props.onChangeText("manual note"); });
    await pressEnter();
    await advance(150);
    expect(handle.send).toHaveBeenCalledTimes(1);
    expect(handle.send.mock.calls[0]![0]).toContain("manual note");
    expect(input.props.value).toBe("");
    expect(recommendationButton()).toBeTruthy();
    expect(recommendationButton()!.props.disabled).toBe(true);
    await act(async () => { releaseSend(); await Promise.resolve(); });
    await advance(150);
    expect(recommendationButton()).toBeUndefined();
  });

  it("does not share a group suggestion across members when turn ids repeat", async () => {
    const alice = makeBot({ id: `bot-alice-${serial}`, name: "Alice" });
    const bob = makeBot({ id: `bot-bob-${serial}`, name: "Bob" });
    const agentAlice = `agent-${alice.id}`;
    const agentBob = `agent-${bob.id}`;
    ui.agents[agentAlice] = { status: "idle", activeTurn: null, pendingPermissions: [], entries: [{ marker: "alice" }] };
    ui.agents[agentBob] = { status: "idle", activeTurn: null, pendingPermissions: [], entries: [] };
    vi.mocked(buildRows).mockImplementation((entries: unknown) => {
      const first = (entries as { marker?: string }[] | undefined)?.[0];
      if (first?.marker === "alice") return [{ key: "reply-a", kind: "assistant", text: "Alice reply", timestamp: 2, turnId: "shared-turn", phase: "complete" }] as never;
      if (first?.marker === "bob") return [{ key: "reply-b", kind: "assistant", text: "Bob reply", timestamp: 3, turnId: "shared-turn", phase: "complete" }] as never;
      return [] as never;
    });
    const props = { ...roomProps([alice, bob]), layout: { compact: false, platform: "web" as const } };
    await act(async () => {
      root = create(<AppI18n><GroupChatPane {...props} /></AppI18n>, { createNodeMock: () => ({ scrollToEnd() {}, scrollTo() {}, focus() {}, blur() {} }) });
    });
    await advance(50);
    const queueKey = `${props.groupChat.id}:${props.thread.id}`;
    await emitHost(queueKey, []);
    const scope = { kind: "group" as const, roomId: props.groupChat.id, threadId: props.thread.id };
    const watcher = recommendationWatcher(scope);
    await act(async () => {
      watcher({
        enabled: true,
        suggestion: { id: "suggestion-alice", agentId: agentAlice, turnId: "shared-turn", replies: ["Sounds good", "Please continue", "Show details"], expiresAt: Date.now() + 60_000 },
      });
      await Promise.resolve();
    });
    await advance(0);
    expect(recommendationButton()?.props.accessibilityLabel).toBe("Sounds good");
    let releaseAlice!: () => void;
    const handleAlice = handleFor(agentAlice);
    handleAlice.send.mockImplementationOnce(() => new Promise<void>((resolve) => { releaseAlice = resolve; }));
    await act(async () => { (recommendationButton()!.props.onPress as () => void)(); });
    await advance(150);
    expect(handleAlice.send).toHaveBeenCalledTimes(1);
    ui.agents[agentBob] = { ...ui.agents[agentBob]!, entries: [{ marker: "bob" }] };
    await act(async () => { root!.update(<AppI18n><GroupChatPane {...roomProps([alice, bob])} /></AppI18n>); });
    await advance(50);
    await act(async () => {
      watcher({
        enabled: true,
        suggestion: { id: "suggestion-bob", agentId: agentBob, turnId: "shared-turn", replies: ["Bob one", "Bob two", "Bob three"], expiresAt: Date.now() + 60_000 },
      });
      await Promise.resolve();
    });
    await advance(0);
    expect(recommendationButton()?.props.accessibilityLabel).toBe("Bob one");
    await act(async () => { releaseAlice(); await Promise.resolve(); });
    await advance(150);
    expect(recommendationButton()?.props.accessibilityLabel).toBe("Bob one");
    expect(recommendationButton()?.props.disabled).toBe(false);
  });

  it("does not reuse another member's failed suggestion with the same turn id", async () => {
    const alice = makeBot({ id: `bot-alice-${serial}`, name: "Alice" });
    const bob = makeBot({ id: `bot-bob-${serial}`, name: "Bob" });
    const agentAlice = `agent-${alice.id}`;
    const agentBob = `agent-${bob.id}`;
    ui.agents[agentAlice] = { status: "idle", activeTurn: null, pendingPermissions: [], entries: [{ marker: "alice" }] };
    ui.agents[agentBob] = { status: "idle", activeTurn: null, pendingPermissions: [], entries: [] };
    vi.mocked(buildRows).mockImplementation((entries: unknown) => {
      const first = (entries as { marker?: string }[] | undefined)?.[0];
      if (first?.marker === "alice") return [{ key: "reply-a", kind: "assistant", text: "Alice reply", timestamp: 2, turnId: "shared-turn", phase: "complete" }] as never;
      if (first?.marker === "bob") return [{ key: "reply-b", kind: "assistant", text: "Bob reply", timestamp: 3, turnId: "shared-turn", phase: "complete" }] as never;
      return [] as never;
    });
    const props = { ...roomProps([alice, bob]), layout: { compact: false, platform: "web" as const } };
    await act(async () => {
      root = create(<AppI18n><GroupChatPane {...props} /></AppI18n>, { createNodeMock: () => ({ scrollToEnd() {}, scrollTo() {}, focus() {}, blur() {} }) });
    });
    await advance(50);
    const queueKey = `${props.groupChat.id}:${props.thread.id}`;
    const pendingKey = `local:${props.groupChat.id}:${props.thread.id}`;
    await emitHost(queueKey, []);
    const scope = { kind: "group" as const, roomId: props.groupChat.id, threadId: props.thread.id };
    const watcher = recommendationWatcher(scope);
    await act(async () => {
      watcher({
        enabled: true,
        suggestion: { id: "suggestion-alice-failed", agentId: agentAlice, turnId: "shared-turn", replies: ["Sounds good", "Please continue", "Show details"], expiresAt: Date.now() + 60_000 },
      });
      await Promise.resolve();
    });
    await advance(0);
    const handleAlice = handleFor(agentAlice);
    handleAlice.send.mockRejectedValueOnce(new Error("offline"));
    await act(async () => { (recommendationButton()!.props.onPress as () => void)(); });
    await advance(150);
    const aliceFailed = readPendingRoomDispatches(pendingKey)[0]!;
    expect(aliceFailed).toMatchObject({ status: "failed", suggestion: true });
    ui.agents[agentBob] = { ...ui.agents[agentBob]!, entries: [{ marker: "bob" }] };
    await act(async () => { root!.update(<AppI18n><GroupChatPane {...roomProps([alice, bob])} /></AppI18n>); });
    await advance(50);
    await act(async () => {
      watcher({
        enabled: true,
        suggestion: { id: "suggestion-bob-retry", agentId: agentBob, turnId: "shared-turn", replies: ["Sounds good", "Please continue", "Show details"], expiresAt: Date.now() + 60_000 },
      });
      await Promise.resolve();
    });
    await advance(0);
    expect(recommendationButton()?.props.accessibilityLabel).toBe("Sounds good");
    await act(async () => { (recommendationButton()!.props.onPress as () => void)(); });
    await advance(150);
    const dispatches = readPendingRoomDispatches(pendingKey);
    expect(dispatches).toHaveLength(2);
    expect(new Set(dispatches.map((item) => item.messageId)).size).toBe(2);
    expect(dispatches[0]).toMatchObject({ status: "failed", messageId: aliceFailed.messageId });
    expect(recommendationButton()).toBeUndefined();
  });

  it.each(["mounted", "remounted", "remounted and tapped again"])("keeps a deferred group suggestion locked until actual delivery: %s", async (scenario) => {
    const bot = makeBot({ id: `bot-${serial}`, name: "Alice" });
    const agentId = `agent-${bot.id}`;
    ui.agents[agentId] = { status: "idle", activeTurn: null, pendingPermissions: [], entries: [] };
    ui.jev.mode = "admin";
    vi.mocked(buildRows).mockReturnValue([{ key: "reply-1", kind: "assistant", text: "Reply", timestamp: 2, turnId: "turn-room" }] as never);
    const props = { ...roomProps([bot]), layout: { compact: false, platform: "web" as const } };
    await act(async () => {
      root = create(<AppI18n><GroupChatPane {...props} /></AppI18n>, { createNodeMock: () => ({ scrollToEnd() {}, scrollTo() {}, focus() {}, blur() {} }) });
    });
    await advance(50);
    const queueKey = `${props.groupChat.id}:${props.thread.id}`;
    await emitHost(queueKey, []);
    await act(async () => { enqueueGroupMessage(queueKey, {
      id: "seed-paused",
      messageId: "seed-paused",
      text: "Sounds good",
      attachments: [],
      quote: null,
      targets: [bot.id],
      pausedTargets: [bot.id],
    }); });
    await advance(50);
    const scope = { kind: "group" as const, roomId: props.groupChat.id, threadId: props.thread.id };
    const event = {
      enabled: true,
      suggestion: { id: "suggestion-group-deferred", agentId, turnId: "turn-room", replies: ["Sounds good", "Please continue", "Show details"], expiresAt: Date.now() + 60_000 },
    };
    await act(async () => { recommendationWatcher(scope)(event); });
    await advance(0);
    const handle = handleFor(agentId);
    await act(async () => { (recommendationButton()!.props.onPress as () => void)(); });
    await advance(150);
    expect(handle.send).not.toHaveBeenCalled();
    expect(recommendationButton()).toBeTruthy();
    expect(recommendationButton()!.props.disabled).toBe(true);
    expect(readPendingRoomDispatches(`local:${props.groupChat.id}:${props.thread.id}`)).toHaveLength(0);
    await act(async () => { removeGroupQueuedMessage(queueKey, "seed-paused"); });
    const queued = readGroupQueuedMessages(queueKey);
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ text: "Sounds good", pausedTargets: [bot.id] });
    if (scenario !== "mounted") {
      await act(async () => root!.unmount());
      await act(async () => { root = create(<AppI18n><GroupChatPane {...props} /></AppI18n>); });
      await advance(50);
      await act(async () => { recommendationWatcher(scope)(event); });
      if (scenario === "remounted and tapped again") {
        await act(async () => { recommendationButton()!.props.onPress(); });
        await advance(150);
        expect(readGroupQueuedMessages(queueKey)).toEqual(queued);
      }
      expect(recommendationButton()?.props.disabled).toBe(true);
    }
    expect(queued[0]).toMatchObject({ recommendationTurnKey: JSON.stringify([agentId, "turn-room"]), suggestion: true });
    await press("恢复 Alice 的队列");
    await advance(5000);
    expect(handle.send).toHaveBeenCalledTimes(1);
    expect(handle.send.mock.calls[0]![0]).toContain("Sounds good");
    expect(handle.send.mock.calls[0]![1].messageId).toBe(queued[0]!.messageId);
    expect(readGroupQueuedMessages(queueKey)).toHaveLength(0);
    expect(recommendationButton()).toBeUndefined();
  });

  it.each(["private", "group"])("hides %s suggestions on delivery of a typed message queued before remount, without an echo", async (kind) => {
    const bot = makeBot({ id: `bot-${serial}`, name: "Alice" });
    const agentId = `agent-${bot.id}`;
    const turnId = "typed-turn";
    const props = roomProps([bot]);
    const room = kind === "group";
    const scope = room ? { kind, roomId: props.groupChat.id, threadId: props.thread.id } : { kind, agentId };
    const queueKey = room ? `${props.groupChat.id}:${props.thread.id}` : `agent:local:${agentId}`;
    ui.agents[agentId] = { status: "idle", entries: [{ item: { type: "assistant_message", text: "Reply" }, turnId }] };
    vi.mocked(buildRows).mockReturnValue([{ key: "reply", kind: "assistant", text: "Reply", timestamp: 2, turnId }] as never);
    ui.hostQueues.set(queueKey, [{
      id: "paused", text: "Earlier", attachments: [],
      ...(room ? { targets: [bot.id], pausedTargets: [bot.id] } : { paused: true }),
    }]);
    const mount = async () => {
      await act(async () => { root = create(room ? <AppI18n><GroupChatPane {...props} /></AppI18n> : privateChat(bot, agentId)); });
      await advance(50);
      await act(async () => {
        recommendationWatcher(scope)({
          enabled: true,
          suggestion: { id: "typed-suggestion", agentId, turnId, replies: ["One", "Two", "Three"], expiresAt: Date.now() + 60_000 },
        });
      });
    };
    await mount();
    await type("One");
    await pressEnter();
    const handle = handleFor(agentId);
    expect(handle.send).not.toHaveBeenCalled();
    expect(recommendationButton()?.props.disabled).toBe(!room);
    const queued = room ? readGroupQueuedMessages(queueKey) : readQueuedMessages(queueKey);
    expect(queued).toHaveLength(2);
    const typed = queued[1]!;
    await act(async () => root!.unmount());
    await mount();
    await emitHost(queueKey, [typed]);
    expect(recommendationButton()?.props.disabled).toBe(!room);
    expect(handle.send).not.toHaveBeenCalled();
    let release!: () => void;
    handle.send.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    await press(room ? "恢复 Alice 的队列" : "恢复队列");
    expect(handle.send).toHaveBeenCalledTimes(1);
    expect(handle.send.mock.calls[0]![1].messageId).toBe(typed.messageId);
    expect(recommendationButton()).toBeTruthy();
    await act(async () => { release(); });
    expect(recommendationButton()).toBeUndefined();
    expect(typed).toMatchObject({ recommendationTurnKey: JSON.stringify([agentId, turnId]), suggestion: false });
  });

  it.each(["private", "group"])("gates %s suggestions before the first host snapshot and until a restored send succeeds", async (kind) => {
    const bot = makeBot({ id: `bot-${serial}`, name: "Alice" });
    const agentId = `agent-${bot.id}`;
    const turnId = "cold-turn";
    const props = roomProps([bot]);
    const room = kind === "group";
    const scope = room ? { kind, roomId: props.groupChat.id, threadId: props.thread.id } : { kind, agentId };
    const queueKey = room ? `${props.groupChat.id}:${props.thread.id}` : `agent:local:${agentId}`;
    const read = () => room ? readGroupQueuedMessages(queueKey) : readQueuedMessages(queueKey);
    ui.agents[agentId] = { status: "idle", entries: [{ item: { type: "assistant_message", text: "Reply" }, turnId }] };
    vi.mocked(buildRows).mockReturnValue([{ key: "reply", kind: "assistant", text: "Reply", timestamp: 2, turnId }] as never);
    const saved = {
      id: "saved", messageId: "original", text: "One", attachments: [],
      recommendationTurnKey: JSON.stringify([agentId, turnId]),
      ...(room ? { targets: [bot.id] } : {}),
    };
    ui.hostQueues.set(queueKey, [saved]);
    const handle = handleFor(agentId);
    let release!: () => void;
    handle.send.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    await act(async () => {
      root = create(room ? <AppI18n><GroupChatPane {...props} /></AppI18n> : privateChat(bot, agentId));
    });
    await act(async () => {
      recommendationWatcher(scope)({
        enabled: true,
        suggestion: { id: "cold-suggestion", agentId, turnId, replies: ["One", "Two", "Three"], expiresAt: Date.now() + 60_000 },
      });
    });
    expect(read()).toHaveLength(0);
    expect(recommendationButton()?.props.disabled).toBe(true);
    await act(async () => { recommendationButton()!.props.onPress(); });
    expect(read()).toHaveLength(0);
    expect(readPendingRoomDispatches(`local:${queueKey}`)).toHaveLength(0);
    await advance(50);
    expect(handle.send).toHaveBeenCalledTimes(1);
    expect(handle.send.mock.calls[0]![1].messageId).toBe("original");
    expect(recommendationButton()?.props.disabled).toBe(true);
    await act(async () => { byLabel("Two")[0]!.props.onPress(); });
    expect(read()).toEqual([saved]);
    await act(async () => { release(); });
    expect(recommendationButton()).toBeUndefined();
    await advance(5000);
    expect(handle.send).toHaveBeenCalledTimes(1);
    expect(read()).toHaveLength(0);
  });

  it.each(["edit", "remove"])("releases the restored room suggestion on queue %s", async (action) => {
    const bot = makeBot({ id: `bot-${serial}`, name: "Alice" });
    const agentId = `agent-${bot.id}`;
    const turnId = "edit-turn";
    const props = roomProps([bot]);
    const queueKey = `${props.groupChat.id}:${props.thread.id}`;
    ui.agents[agentId] = { status: "idle", entries: [] };
    vi.mocked(buildRows).mockReturnValue([{ key: "reply", kind: "assistant", text: "Reply", timestamp: 2, turnId }] as never);
    ui.hostQueues.set(queueKey, [{
      id: "item", messageId: "before", text: "One", attachments: [], targets: [bot.id], pausedTargets: [bot.id],
      recommendationTurnKey: JSON.stringify([agentId, turnId]), suggestion: true,
    }]);
    const pendingKey = `local:${queueKey}`;
    ui.draftStorage.items.set(`@paseo-bot-chat:pending-dispatch:${pendingKey}`, JSON.stringify({
      version: 1,
      items: [{
        id: "pending", messageId: "before", text: "One", attachments: [], status: "dispatching", createdAt: Date.now(),
        suggestion: true, recommendationTurnKey: JSON.stringify([agentId, turnId]),
      }],
    }));
    await act(async () => { root = create(<AppI18n><GroupChatPane {...props} /></AppI18n>); });
    await advance(50);
    expect(readPendingRoomDispatches(pendingKey)).toHaveLength(0);
    expect(readGroupQueuedMessages(queueKey)).toHaveLength(1);
    expect(handleFor(agentId).send).not.toHaveBeenCalled();
    await act(async () => {
      recommendationWatcher({ kind: "group", roomId: props.groupChat.id, threadId: props.thread.id })({
        enabled: true,
        suggestion: { id: "edit-suggestion", agentId, turnId, replies: ["One", "Two", "Three"], expiresAt: Date.now() + 60_000 },
      });
    });
    expect(recommendationButton()?.props.disabled).toBe(true);
    if (action === "edit") {
      await press("编辑排队消息");
      await pressEnter();
      expect(recommendationButton()?.props.disabled).toBe(true);
      await press("编辑排队消息");
      await type("Replacement");
      await pressEnter();
      const updated = readGroupQueuedMessages(queueKey)[0]!;
      expect(updated.messageId).not.toBe("before");
      expect(updated).not.toHaveProperty("recommendationTurnKey");
      expect(updated).not.toHaveProperty("suggestion");
      expect(recommendationButton()?.props.disabled).toBe(false);
      await press("恢复 Alice 的队列");
      expect(handleFor(agentId).send.mock.calls[0]![0]).toContain("Replacement");
    } else {
      await press("移除排队消息");
    }
    expect(readGroupQueuedMessages(queueKey)).toHaveLength(0);
    expect(recommendationButton()?.props.disabled).toBe(false);
  });

  it("hides an older group suggestion when the latest visible row is a user message or has no turn id", async () => {
    const bot = makeBot({ id: `bot-${serial}`, name: "Alice" });
    const agentId = `agent-${bot.id}`;
    ui.agents[agentId] = { status: "idle", activeTurn: null, pendingPermissions: [], entries: [] };
    vi.mocked(buildRows).mockReturnValue([{ key: "reply", kind: "assistant", text: "Reply", timestamp: 2, turnId: "turn-room" }] as never);
    const props = { ...roomProps([bot]), layout: { compact: false, platform: "web" as const } };
    await act(async () => {
      root = create(<AppI18n><GroupChatPane {...props} /></AppI18n>, {
        createNodeMock: () => ({ scrollToEnd() {}, scrollTo() {}, focus() {}, blur() {} }),
      });
    });
    await advance(50);
    const scope = { kind: "group" as const, roomId: props.groupChat.id, threadId: props.thread.id };
    const watcher = recommendationWatcher(scope);
    await act(async () => {
      watcher({
        enabled: true,
        suggestion: {
          id: "suggestion-group-turn-old",
          agentId,
          turnId: "turn-room",
          replies: ["One", "Two", "Three"],
          expiresAt: Date.now() + 60_000,
        },
      });
      await Promise.resolve();
    });
    await advance(0);
    expect(recommendationButton()).toBeTruthy();

    vi.mocked(buildRows).mockReturnValue([{ key: "user-latest", kind: "user", text: "next question", timestamp: 3 }] as never);
    ui.agents[agentId] = { ...ui.agents[agentId]!, entries: [{}] };
    await act(async () => {
      root!.update(<AppI18n><GroupChatPane {...roomProps([bot])} /></AppI18n>);
    });
    await advance(0);
    expect(recommendationButton()).toBeUndefined();

    vi.mocked(buildRows).mockReturnValue([{ key: "reply-no-turn", kind: "assistant", text: "Reply", timestamp: 4 }] as never);
    ui.agents[agentId] = { ...ui.agents[agentId]!, entries: [{}, {}] };
    await act(async () => {
      root!.update(<AppI18n><GroupChatPane {...roomProps([bot])} /></AppI18n>);
    });
    await advance(0);
    expect(recommendationButton()).toBeUndefined();
  });
});
