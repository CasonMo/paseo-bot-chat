import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GroupChatPane } from "../client/GroupChatPane";
import { AppI18n } from "../client/i18n";
import { clearGroupQueue } from "../client/chat/group-queue";
import type { Bot, GroupChat, GroupChatThread } from "../shared/bot";
import type { JevDebugDecision, JevDebugWatchEvent } from "../shared/room-routing";
import { makeBot, NOW } from "./helpers";

const uiState = vi.hoisted(() => ({
  api: null as unknown,
  entries: [] as unknown[],
  rows: [] as { key: string; kind: string; text: string; timestamp: number; phase?: string; clientMessageId?: string }[],
  values: { bots: [], history: [], bookmarks: [] } as { bookmarks?: unknown[]; [key: string]: unknown },
  rowRenders: new Map<string, number>(),
  debugWatcher: null as ((event: JevDebugWatchEvent) => void) | null,
  debugStatus: "live" as "live" | "error" | "closed" | "connecting",
  hydratedKeys: new Set<string>(),
}));

const draftStore = vi.hoisted(() => ({ get: () => null, set: () => {}, load: async () => {}, subscribe: () => () => {}, flush: async () => {} }));

vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: () => vi.fn(async () => ({ ok: true })),
  useSubscription: (_contract: unknown, input: unknown, onEvent: (event: unknown) => void) => {
    if (input && typeof input === "object" && "key" in input) {
      const key = String((input as { key: string }).key);
      if (!uiState.hydratedKeys.has(key)) {
        uiState.hydratedKeys.add(key);
        setTimeout(() => (onEvent as (event: { items: unknown[] }) => void)({ items: [] }), 0);
      }
    }
    if (input && typeof input === "object" && "roomId" in input) {
      uiState.debugWatcher = onEvent as (event: JevDebugWatchEvent) => void;
    }
    return { status: uiState.debugStatus };
  },
  defineTranslations: ({ resources }: { resources: unknown }) => ({ resources, message: () => "" }),
  useTranslation: () => ({ locale: "en", t: () => "" }),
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
  useChat: () => ({
    entries: uiState.entries,
    agent: { status: "idle", pendingPermissions: [] },
    loading: false,
    error: null,
    hasOlder: false,
    loadingOlder: false,
    retrying: false,
    loadOlder: vi.fn(),
    retry: vi.fn(),
  }),
}));
vi.mock("../client/useBotSettings", () => ({
  useBotSettings: () => ({ settings: { status: "ready", values: uiState.values, revision: "1" }, commit: vi.fn(async () => true) }),
}));
vi.mock("../client/chat/composer/drafts", () => ({ useDraftStore: () => draftStore }));
vi.mock("../client/chat/stream/model", () => ({ buildRows: vi.fn(() => uiState.rows) }));
vi.mock("../client/chat/stream/rows", async () => {
  const React = await import("react");
  function RowContent({ row }: { row: { key: string } }) {
    uiState.rowRenders.set(row.key, (uiState.rowRenders.get(row.key) ?? 0) + 1);
    return React.createElement("RowContent", { row });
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
  anchorWebList: () => null, webListRowOffset: () => null, scrollWebListBy: () => false,
}));
vi.mock("../shared/rpc", () => ({ ensureBotHomeRpc: {}, mountRpc: {}, systemPromptRpc: {}, setAgentModeRpc: {}, uploadRpc: {}, groupTasksRpc: {}, chatQueuePutRpc: {}, chatQueueWatchRpc: {} }));
vi.mock("../shared/chat", () => ({ startBotChat: vi.fn() }));
vi.mock("../shared/uuid", () => ({ newUuid: () => "agent-1" }));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const me = makeBot({ id: "bot-1", name: "Alice" });
const helper = makeBot({ id: "bot-2", name: "Bobby", title: "Tester", description: "Runs tests" });
const thread: GroupChatThread = {
  id: "thread-1",
  title: "Main",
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
  bots: [me, helper] as readonly Bot[],
  library: { skills: [], mcpServers: [] },
  localHost: { id: "local", label: "Mac" },
  bottomInset: 0,
  onThreads: vi.fn(),
};

const decision: JevDebugDecision = {
  clientMessageId: "client-msg-1",
  candidates: [
    { option: "option_1", name: "Alice", dutyConfigured: true },
    { option: "option_2", name: "Bobby", dutyConfigured: false },
  ],
  selected: "option_2",
  confidence: 0.95,
  elapsedMs: 12,
  model: "provider/model",
  recipientName: "Bobby",
  fallback: false,
  fallbackReason: null,
};

let root: ReactTestRenderer | undefined;

beforeEach(() => {
  uiState.api = null;
  uiState.entries = [];
  uiState.rows = [
    { key: "u1", kind: "user", text: "hi", timestamp: 1, clientMessageId: "client-msg-1" },
    { key: "a1", kind: "assistant", text: "answer", timestamp: 2, phase: "complete" },
  ];
  uiState.values = { bots: [], history: [], bookmarks: [] };
  uiState.rowRenders.clear();
  uiState.debugWatcher = null;
  uiState.debugStatus = "live";
  uiState.hydratedKeys.clear();
  clearGroupQueue("room-1:thread-1");
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
});

async function mountPane(overrides: Partial<typeof props> = {}) {
  await act(async () => { root = create(<AppI18n><GroupChatPane {...props} {...overrides} /></AppI18n>); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

const emitDebug = async (event: JevDebugWatchEvent) => {
  await act(async () => { uiState.debugWatcher?.(event); });
};

const debugRow = (id = "client-msg-1") => root!.root.findAll((node) => node.props.testID === `jev-debug:${id}`);
const summaryButton = (label: string) => root!.root.findAllByType("Pressable" as never).find((node) => node.props.accessibilityLabel === label);

describe("Jev debug rows in rooms", () => {
  it("shows a collapsed accessible summary, expands details locally and hides when disabled or unsubscribed", async () => {
    await mountPane();
    expect(debugRow()).toEqual([]);
    await emitDebug({ enabled: true, decisions: [decision] });
    expect(debugRow()).toHaveLength(1);
    const button = summaryButton("Jev → Bobby")!;
    expect(button).toBeDefined();
    expect(button.props.accessibilityRole).toBe("button");
    expect(button.props.accessibilityState).toEqual({ expanded: false });
    expect(root!.root.findAllByType("Text" as never).some((node) => node.props.children === "Selected: option_2")).toBe(false);

    await act(async () => { button.props.onPress(); });
    const texts = root!.root.findAllByType("Text" as never).map((node) => String(node.props.children ?? ""));
    for (const expected of [
      "Selected: option_2",
      "Confidence: 0.95",
      "Duration: 12 ms",
      "Model: provider/model",
      "Fallback: No",
      "Candidates (2)",
    ]) expect(texts).toContain(expected);
    const flatten = (child: unknown): string => {
      if (Array.isArray(child)) return child.map(flatten).join("");
      return typeof child === "string" || typeof child === "number" ? String(child) : "";
    };
    const lineTexts = root!.root.findAllByType("Text" as never).map((node) => flatten(node.props.children));
    expect(lineTexts).toContain("option_1 → Alice");
    expect(lineTexts).toContain("option_2 → Bobby · Responsibility not configured");

    await emitDebug({
      enabled: true,
      decisions: [{ ...decision, recipientName: "Alice", fallback: true, fallbackReason: "low-confidence", confidence: 0.2 }],
    });
    const fallback = summaryButton("Jev → Alice (fallback: low confidence)")!;
    expect(fallback).toBeDefined();
    await emitDebug({
      enabled: true,
      decisions: [{ ...decision, recipientName: "Alice", fallback: true, fallbackReason: "cannot_route", selected: "cannot_route" }],
    });
    expect(summaryButton("Jev → Alice (fallback: cannot route)")).toBeDefined();
    expect(root!.root.findAll((node) => String(node.props.accessibilityLabel ?? "").includes("cannot_route"))).toEqual([]);

    await emitDebug({ enabled: false, decisions: [] });
    expect(root!.root.findAllByType("Pressable" as never).some((node) => String(node.props.accessibilityLabel ?? "").startsWith("Jev →"))).toBe(false);

    await emitDebug({ enabled: true, decisions: [decision] });
    expect(debugRow()).toHaveLength(1);
    uiState.debugStatus = "error";
    await act(async () => { root!.update(<AppI18n><GroupChatPane {...props} /></AppI18n>); });
    expect(debugRow()).toEqual([]);
    uiState.debugStatus = "live";

    await emitDebug({ enabled: true, decisions: [decision] });
    expect(debugRow()).toHaveLength(1);
    const otherRoom = { ...room, id: "room-2" };
    await act(async () => { root!.update(<AppI18n><GroupChatPane {...props} groupChat={otherRoom} /></AppI18n>); });
    expect(debugRow()).toEqual([]);
  });

  it("ignores prototype-like message ids and malformed events without crashing", async () => {
    uiState.rows = [
      { key: "u1", kind: "user", text: "hi", timestamp: 1, clientMessageId: "toString" },
    ];
    await mountPane();
    await act(async () => {
      uiState.debugWatcher?.({ enabled: true, decisions: [{ ...decision, clientMessageId: "constructor" }] } as JevDebugWatchEvent);
      uiState.debugWatcher?.({} as JevDebugWatchEvent);
    });
    expect(debugRow("toString")).toEqual([]);
    expect(debugRow("constructor")).toEqual([]);
  });

  it("keeps message rows stable while typing even with debug decisions shown", async () => {
    await mountPane();
    await emitDebug({ enabled: true, decisions: [decision] });
    const before = new Map(uiState.rowRenders);
    const input = () => root!.root.findByType("TextInput" as never);
    await act(async () => { input().props.onChangeText("a"); });
    await act(async () => { input().props.onChangeText("ab"); });
    await act(async () => { input().props.onChangeText("abc"); });
    expect(input().props.value).toBe("abc");
    expect(uiState.rowRenders).toEqual(before);
  });
});
