import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GroupChatPane } from "../client/GroupChatPane";
import { clearGroupQueue } from "../client/chat/group-queue";
import { clearPendingRoomDispatches } from "../client/chat/pending-dispatch";
import { AppI18n } from "../client/i18n";
import { BotsHost } from "../server/host";
import { routeWithJev, saveJevKey, setJevMode } from "../server/jev";
import { BOT_LABEL, GROUP_CHAT_LABEL, GROUP_THREAD_LABEL, type Bot, type BotSettingsValues, type GroupChat } from "../shared/bot";
import { groupPrompt } from "../shared/group-chat";
import { jevRouteRpc } from "../shared/room-routing";
import { makeBot, NOW } from "./helpers";

const KEY = "ts_test_key_123456";
let home: string;
const previousHome = process.env.PASEO_HOME;

const alice = makeBot({ id: "bot-alice", name: "Alice", title: "Reviewer", description: "Reviews code" });
const bob = makeBot({ id: "bot-bob", name: "Bob", title: "Tester", description: "Runs tests" });
const bots: Bot[] = [alice, bob];
const thread = {
  id: "thread-1",
  title: "Topic",
  members: [{ botId: alice.id, agentId: "agent-alice" }, { botId: bob.id, agentId: "agent-bob" }],
  createdAt: NOW,
  updatedAt: NOW,
};
const room: GroupChat = {
  id: "room-1",
  name: "Room",
  groupId: null,
  members: [{ botId: alice.id }, { botId: bob.id }],
  threads: [thread],
  createdAt: NOW,
  updatedAt: NOW,
};

const labelsFor = (botId: string) => ({
  [BOT_LABEL]: botId,
  [GROUP_CHAT_LABEL]: room.id,
  [GROUP_THREAD_LABEL]: thread.id,
});

function prompt(text: string, self: Bot) {
  return groupPrompt({ chat: room, self, bots, history: [], text });
}

function entry(seq: number, item: Record<string, unknown>, timestampMs: number) {
  return {
    provider: "claude",
    item,
    turnId: `turn-${seq}`,
    timestamp: new Date(timestampMs).toISOString(),
    seqStart: seq,
    seqEnd: seq,
  };
}

interface AgentUi {
  labels?: Record<string, string>;
  archivedAt?: string | null;
  entries: unknown[];
}

const ui = vi.hoisted(() => ({
  api: null as unknown,
  agents: {} as Record<string, AgentUi>,
  jevInputs: [] as unknown[],
  sends: [] as { agentId: string; prompt: unknown }[],
  hydratedKeys: new Set<string>(),
  toast: { error: vi.fn(), show: vi.fn() },
}));

const draftStore = vi.hoisted(() => ({ get: () => null, set: () => {}, load: async () => {}, subscribe: () => () => {}, flush: async () => {} }));

vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: (contract: { name?: string }) => async (input: unknown) => {
    if (contract?.name === "bots.jev.status") {
      return { configured: true, baseUrl: "http://127.0.0.1:3425/v1", model: "provider/model", mode: "jev", debug: false };
    }
    if (contract?.name === "bots.jev.route") {
      ui.jevInputs.push(input);
      return { ok: true, botId: bob.id, confidence: 0.95 };
    }
    if (contract?.name === "bots.jev.debug.confirm") return { ok: true };
    if (contract?.name === "bots.ensure-home") return { root: "/tmp/root", path: "/tmp/bot" };
    if (contract?.name === "bots.system-prompt") return { systemPrompt: "system", sections: [] };
    if (contract?.name === "bots.mount") return { tools: null, apps: null };
    return { ok: true };
  },
  useSubscription: (_contract: unknown, input: unknown, onEvent: (event: unknown) => void) => {
    if (input && typeof input === "object" && "key" in input) {
      const key = String((input as { key: string }).key);
      if (!ui.hydratedKeys.has(key)) {
        ui.hydratedKeys.add(key);
        setTimeout(() => onEvent({ items: [] }), 0);
      }
    }
    return { status: "live" };
  },
  defineTranslations: ({ resources }: { resources: unknown }) => ({ resources, message: (key: string) => key }),
  useTranslation: () => ({ locale: "zh-CN", t: (key: string) => key }),
}));
vi.mock("@getpaseo/plugin/client/ui", async () => {
  const React = await import("react");
  return {
    Icon: "Icon",
    TextInput: "TextInput",
    useToast: () => ui.toast,
    Modal: Object.assign(
      ({ children, open }: { children?: React.ReactNode; open?: boolean }) => (open ? React.createElement(React.Fragment, null, children) : null),
      { Content: ({ children }: { children?: React.ReactNode }) => React.createElement(React.Fragment, null, children) },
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
vi.mock("../client/data", () => ({ useBotHost: () => ({ api: ui.api as never, key: "local", label: "Mac", isLocal: true, online: true }) }));
vi.mock("../client/useChat", () => ({
  useChat: (_api: unknown, agentId: string | null) => {
    const agent = agentId ? ui.agents[agentId] : undefined;
    return {
      entries: agent?.entries ?? [],
      agent: agent ? { id: agentId, status: "idle", archivedAt: agent.archivedAt ?? null, labels: agent.labels } : null,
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
  useBotSettings: () => ({ settings: { status: "ready", values: { bots: [], history: [], bookmarks: [] }, revision: "1" }, commit: vi.fn(async () => true) }),
}));
vi.mock("../client/chat/composer/drafts", () => ({ useDraftStore: () => draftStore }));
vi.mock("../client/chat/stream/rows", () => ({ RowContent: "RowContent", RowFrame: "RowFrame", RowActions: "RowActions" }));
vi.mock("../client/chat/stream/ui", () => ({ ScrollToBottomButton: "ScrollToBottomButton" }));
vi.mock("../client/chat/Permission", () => ({ PermissionCard: "PermissionCard" }));
vi.mock("../client/GroupTasks", () => ({ useGroupTasks: () => ({ data: undefined, isLoading: false }), TasksButton: "TasksButton", TaskStatusPill: "TaskStatusPill", TasksPanel: "TasksPanel" }));
vi.mock("../client/Avatar", () => ({ Avatar: "Avatar" }));
vi.mock("../client/GroupChatAvatar", () => ({ GroupChatAvatar: "GroupChatAvatar" }));
vi.mock("../client/AttachmentPill", () => ({ AttachmentPill: "AttachmentPill", PendingAttachmentPill: "PendingAttachmentPill" }));
vi.mock("../client/native", () => ({ CONTENT_MAX_WIDTH: 800, errorText: (error: unknown) => String(error), nativeTokens: () => ({ borderAccent: "#000", dark: false }), placeholderColor: () => "#777", useHover: () => ({ hovered: false, hoverProps: {} }) }));
vi.mock("../client/typography", () => ({ ui: (size: number) => size, content: () => 14 }));
vi.mock("../client/sent-attachments", () => ({ newMessageId: () => "m-new", rememberSent: vi.fn(), sentAttachments: () => [] }));
vi.mock("../client/web", () => ({
  pickFileHandles: vi.fn(async () => []), decodeUtf8: () => "", domNode: () => null,
  listenForImagePaste: () => () => {}, listenForQueueShortcut: () => () => {},
  createTextMeasurer: () => null,
  anchorWebList: () => null, webListRowOffset: () => null, scrollWebListBy: () => false,
}));
vi.mock("../shared/chat", () => ({ startBotChat: vi.fn() }));
vi.mock("../shared/uuid", () => ({ newUuid: () => "new-agent" }));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const props = {
  colors: {} as never,
  layout: { compact: false, platform: "web" as const },
  groupChat: room,
  thread,
  leadId: alice.id,
  bots: bots as readonly Bot[],
  library: { skills: [], mcpServers: [] },
  localHost: { id: "local", label: "Mac" },
  bottomInset: 0,
  onThreads: vi.fn(),
};

let root: ReactTestRenderer | undefined;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "paseo-bot-chat-routing-history-"));
  process.env.PASEO_HOME = home;
  await saveJevKey(KEY);
  await setJevMode("jev");
  ui.api = {
    agents: {
      ref: (agentId: string) => ({
        send: async (text: string) => { ui.sends.push({ agentId, prompt: text }); },
        commands: async () => ({ commands: [] }),
        subscribe: () => () => undefined,
      }),
      list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
      subscribe: () => () => undefined,
    },
  };
  ui.jevInputs = [];
  ui.sends = [];
  ui.hydratedKeys.clear();
  ui.toast.error.mockReset();
  ui.toast.show.mockReset();
  ui.agents = {
    "agent-alice": {
      labels: labelsFor(alice.id),
      entries: [
        entry(1, { type: "user_message", text: prompt("ALICE-PRIOR", alice), clientMessageId: "alice-prior" }, Date.UTC(2026, 0, 1, 0, 0, 1)),
        entry(2, { type: "assistant_message", text: "ALICE-REPLY" }, Date.UTC(2026, 0, 1, 0, 0, 2)),
      ],
    },
    "agent-bob": {
      labels: labelsFor(bob.id),
      entries: [
        entry(1, { type: "user_message", text: prompt("BOB-PRIOR", bob), clientMessageId: "bob-prior" }, Date.UTC(2026, 0, 1, 0, 0, 3)),
      ],
    },
  };
  clearGroupQueue("room-1:thread-1");
  clearPendingRoomDispatches("local:room-1:thread-1");
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  if (previousHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previousHome;
  await rm(home, { recursive: true, force: true });
});

async function mountPane() {
  await act(async () => { root = create(<AppI18n><GroupChatPane {...props} /></AppI18n>); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

async function submit(text: string) {
  const input = () => root!.root.findByType("TextInput" as never);
  await act(async () => { input().props.onChangeText(text); });
  await act(async () => { input().props.onKeyPress({ nativeEvent: { key: "Enter" }, preventDefault: vi.fn() }); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

function hostForServer(): BotsHost {
  const values: BotSettingsValues = { bots, history: [], groupChats: [room] };
  return new BotsHost({ read: async () => ({ status: "ready" as const, values, revision: "1" }) } as never);
}

async function stateFor(input: unknown): Promise<string> {
  const parsed = jevRouteRpc.input.parse(input);
  const fetchImpl = vi.fn(async (_url: unknown, _init?: RequestInit) =>
    new Response(JSON.stringify({ answers: { route: { type: "choice", choice: "option_2", confidence: 0.95 } } }), { status: 200 }));
  const result = await routeWithJev(hostForServer(), parsed, fetchImpl as never);
  expect(result).toMatchObject({ ok: true, botId: bob.id });
  const body = JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body)) as { state: string };
  return body.state;
}

describe("room routing history through GroupChatPane", () => {
  it("re-checks the latest agent labels and archive state on send without changing entries or status", async () => {
    await mountPane();
    await submit("当前问题一");
    expect(ui.jevInputs).toHaveLength(1);
    const first = await stateFor(ui.jevInputs[0]);
    expect(first).toContain("User: ALICE-PRIOR");
    expect(first).toContain("Assistant (option_1): ALICE-REPLY");
    expect(first).toContain("User: BOB-PRIOR");
    expect(first).toContain("Current user message:\n当前问题一");

    ui.agents["agent-bob"] = { ...ui.agents["agent-bob"]!, labels: { ...labelsFor(bob.id), [GROUP_THREAD_LABEL]: "thread-other" } };
    await act(async () => { root!.update(<AppI18n><GroupChatPane {...props} /></AppI18n>); });
    await submit("当前问题二");
    expect(ui.jevInputs).toHaveLength(2);
    const second = await stateFor(ui.jevInputs[1]);
    expect(second).toContain("User: ALICE-PRIOR");
    expect(second).not.toContain("BOB-PRIOR");
    expect(second).toContain("Current user message:\n当前问题二");

    ui.agents["agent-bob"] = { ...ui.agents["agent-bob"]!, labels: labelsFor(bob.id), archivedAt: NOW };
    await act(async () => { root!.update(<AppI18n><GroupChatPane {...props} /></AppI18n>); });
    await submit("当前问题三");
    const third = await stateFor(ui.jevInputs[2]);
    expect(third).toContain("User: ALICE-PRIOR");
    expect(third).not.toContain("BOB-PRIOR");
  });

  it("sends no topic history when labels are missing or only the bot label is present", async () => {
    ui.agents = {
      "agent-alice": { labels: undefined, entries: ui.agents["agent-alice"]!.entries },
      "agent-bob": { labels: { [BOT_LABEL]: bob.id }, entries: ui.agents["agent-bob"]!.entries },
    };
    await mountPane();
    await submit("无标签问题");
    expect(ui.jevInputs).toHaveLength(1);
    expect(jevRouteRpc.input.parse(ui.jevInputs[0])).toEqual({ roomId: "room-1", threadId: "thread-1", text: "无标签问题", hasQuote: false });
    expect(await stateFor(ui.jevInputs[0])).toBe("无标签问题");
  });

  it("routes follow-ups to a pending single recipient or the latest actual replier without asking Jev", async () => {
    await mountPane();
    await submit("继续");
    expect(ui.jevInputs).toEqual([]);
    expect(ui.sends.map((item) => item.agentId)).toEqual(["agent-bob"]);

    await act(async () => root!.unmount());
    root = undefined;
    ui.sends = [];
    ui.jevInputs = [];
    clearPendingRoomDispatches("local:room-1:thread-1");
    clearGroupQueue("room-1:thread-1");
    ui.hydratedKeys.clear();
    const broadcast = {
      provider: "claude",
      item: { type: "user_message", text: prompt("BROADCAST", alice), clientMessageId: "broadcast-1" },
      turnId: "turn-broadcast",
      timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, 4)).toISOString(),
      seqStart: 3,
      seqEnd: 3,
    };
    ui.agents = {
      "agent-alice": { labels: labelsFor(alice.id), entries: [broadcast] },
      "agent-bob": {
        labels: labelsFor(bob.id),
        entries: [
          broadcast,
          entry(4, { type: "assistant_message", text: "BOB-LATEST-REPLY" }, Date.UTC(2026, 0, 1, 0, 0, 5)),
        ],
      },
    };
    await mountPane();
    await submit("你 reload 了没有？");
    expect(ui.jevInputs).toEqual([]);
    expect(ui.sends.map((item) => item.agentId)).toEqual(["agent-bob"]);

    ui.sends = [];
    await submit("换个话题，帮我查下天气");
    expect(ui.jevInputs).toHaveLength(1);
    expect(ui.sends.map((item) => item.agentId)).toEqual(["agent-bob"]);
  });
});
