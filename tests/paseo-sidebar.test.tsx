import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cacheConversation, getCachedConversation, LAST_CONVERSATION_KEY } from "../client/last-conversation";
import { PaseoBotTeamSidebar } from "../client/PaseoSidebar";
import { botSettings, type BotSettingsValues, type GroupChat } from "../shared/bot";
import { makeBot, NOW } from "./helpers";

const state = vi.hoisted(() => ({
  botReady: true,
  values: {} as BotSettingsValues,
  deviceItems: {} as Record<string, { value: string; updatedAt: number }>,
  deviceRevision: 0,
  openScreen: vi.fn(),
}));

vi.mock("react-native", () => ({ Platform: { OS: "ios" }, View: "View" }));
vi.mock("@getpaseo/plugin/client", () => ({
  useSettings: (definition: { id: string; schema: { parse(input: unknown): unknown } }) => {
    if (definition.id === "bots") {
      return state.botReady
        ? { status: "ready", values: state.values, revision: "bots-1", save: async () => true, reload: async () => {}, reset: async () => {}, saving: false, saveError: null }
        : { status: "loading" };
    }
    return {
      status: "ready",
      values: definition.schema.parse({ items: state.deviceItems }),
      revision: `device-${state.deviceRevision}`,
      save: async () => true,
      reload: async () => {},
      reset: async () => {},
      saving: false,
      saveError: null,
    };
  },
  defineTranslations: (definition: object) => ({ ...definition, message: (key: string) => key }),
  useTranslation: () => ({ locale: "en" }),
}));
vi.mock("@getpaseo/plugin/client/ui", async () => {
  const React = await import("react");
  return { SidebarRow: (props: Record<string, unknown>) => React.createElement("SidebarRow", props) };
});
vi.mock("../client/unread", () => ({
  useUnreadCounts: () => ({ runningBots: {}, runningRooms: {}, action: 0, total: 0 }),
}));
vi.mock("../client/i18n", async () => {
  const React = await import("react");
  return { AppI18n: ({ children }: { children: React.ReactNode }) => React.createElement(React.Fragment, null, children), t: (key: string) => key };
});
vi.mock("../client/native", () => ({ nativeTokens: () => ({ dark: false }) }));
vi.mock("../client/sidebar/status", () => ({ ChatStatusSlot: "ChatStatusSlot" }));
vi.mock("../client/brand-icon", () => ({ BOT_TEAM_SIDEBAR_ICON: "icon" }));
vi.mock("../client/web", () => ({ readWebStorage: () => null }));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: ReactTestRenderer | undefined;
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  cacheConversation(null);
  state.botReady = true;
  state.deviceItems = {};
  state.deviceRevision += 1;
  state.openScreen.mockReset();
});

const bot = makeBot({ id: "bot-1", name: "Admin Bot", isAdmin: true });
const room: GroupChat = {
  id: "room-1",
  name: "Release room",
  groupId: null,
  members: [{ botId: bot.id }],
  threads: [{ id: "topic-1", title: "Main topic", members: [{ botId: bot.id, agentId: null }], createdAt: NOW, updatedAt: NOW }],
  createdAt: NOW,
  updatedAt: NOW,
};

function savePointer(entry: unknown) {
  state.deviceItems = { [LAST_CONVERSATION_KEY]: { value: JSON.stringify(entry), updatedAt: 1 } };
}

async function mount(currentScreen: { screenId: string; params: Record<string, string> } | null = null) {
  state.values = botSettings.schema.parse({ bots: [bot], groupChats: [room] });
  await act(async () => {
    root = create(
      <PaseoBotTeamSidebar
        currentScreen={currentScreen}
        openScreen={state.openScreen}
        host={{ id: "local", label: "Local host" } as never}
        layout={{ compact: false, platform: "web" }}
        theme={{ colors: {} } as never}
        openPopover={() => {}}
      />,
    );
  });
  return root!.root.findByType("SidebarRow" as never);
}

describe("Paseo Bot Chat sidebar entry", () => {
  it("resumes the last room topic when entering from another Paseo view", async () => {
    savePointer({ kind: "room", hostId: "local", roomId: room.id, threadId: "topic-1", title: room.name });
    const row = await mount(null);
    await act(async () => row.props.onPress());
    expect(state.openScreen).toHaveBeenCalledWith({ screenId: "bot-room", params: { roomId: room.id, threadId: "topic-1", title: room.name } });
  });

  it("resumes the last private chat when entering from another Paseo view", async () => {
    savePointer({ kind: "chat", hostId: "local", botId: bot.id, chatId: "chat-1", title: bot.name });
    const row = await mount(null);
    await act(async () => row.props.onPress());
    expect(state.openScreen).toHaveBeenCalledWith({ screenId: "bot-chat", params: { botId: bot.id, chatId: "chat-1", title: bot.name } });
  });

  it("falls back to the list and drops a conversation that no longer exists", async () => {
    savePointer({ kind: "room", hostId: "local", roomId: "missing-room", threadId: "topic-1", title: "Gone" });
    const row = await mount(null);
    await act(async () => row.props.onPress());
    expect(state.openScreen).toHaveBeenCalledWith({ screenId: "bots" });
    expect(getCachedConversation()).toBeNull();
  });

  it("returns to the list when Bot Chat is already open", async () => {
    savePointer({ kind: "room", hostId: "local", roomId: room.id, threadId: "topic-1", title: room.name });
    const row = await mount({ screenId: "bot-chat", params: { botId: bot.id, chatId: "chat-1" } });
    await act(async () => row.props.onPress());
    expect(state.openScreen).toHaveBeenCalledWith({ screenId: "bots" });
  });

  it("opens the list when no conversation has been remembered", async () => {
    const row = await mount(null);
    await act(async () => row.props.onPress());
    expect(state.openScreen).toHaveBeenCalledWith({ screenId: "bots" });
  });

  it("opens the saved conversation while bot settings are still loading", async () => {
    savePointer({ kind: "chat", hostId: "local", botId: bot.id, chatId: "chat-1", title: bot.name });
    state.botReady = false;
    const row = await mount(null);
    await act(async () => row.props.onPress());
    expect(state.openScreen).toHaveBeenCalledWith({ screenId: "bot-chat", params: { botId: bot.id, chatId: "chat-1", title: bot.name } });
  });
});
