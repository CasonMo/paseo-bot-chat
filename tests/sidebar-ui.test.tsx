import { act, create } from "react-test-renderer";
import { describe, expect, it, vi } from "vitest";
import { BotSidebar } from "../client/BotSidebar";
import { DEFAULT_BOT_LIST_UI } from "../shared/bot";
import { EMPTY_UNREAD } from "../shared/unread";
import { makeBot } from "./helpers";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("react-native", () => ({
  Pressable: "Pressable",
  Text: "Text",
  View: "View",
  Animated: {
    Value: class { interpolate() { return {}; } },
    View: "AnimatedView",
    loop: () => ({ start() {}, stop() {} }),
    timing: () => ({}),
    sequence: () => ({}),
  },
  Easing: { linear: () => ({}) },
  Platform: { OS: "web" },
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({ Icon: "Icon", ScrollView: "ScrollView" }));
vi.mock("../client/native", () => ({
  nativeTokens: () => ({
    surfaceSidebar: "#fff",
    surfaceSidebarSelected: "#eee",
    statusDotRunning: "#0f0",
    statusDotSuccess: "#0f0",
    statusDotWarning: "#fa0",
    statusDotDanger: "#f00",
    foregroundExtraMuted: "#999",
    borderAccent: "#000",
    dark: false,
  }),
  useHover: () => ({ hovered: false, hoverProps: {} }),
  withAlpha: (_color: string, alpha: number) => `rgba(0,0,0,${alpha})`,
}));
vi.mock("../client/data", () => ({
  useBotChats: () => ({ data: [], refetch: async () => ({ data: [] }), isLoading: false }),
  useBotHost: () => ({ api: null, key: "local", label: "Mac", online: true }),
}));
vi.mock("../client/navigation", () => ({ useOpenLibrary: () => () => {} }));
vi.mock("../client/web", () => ({ trackSidebarPosition: () => ({ capture: () => {}, dispose: () => {} }) }));
vi.mock("../client/panel/controls", () => ({ SearchField: "SearchField" }));
vi.mock("../client/ui/Menu", () => ({
  useMenu: () => ({ open: vi.fn() }),
  measureAnchor: async () => null,
  contextMenuProps: () => ({}),
}));
vi.mock("../client/ui/Tooltip", () => ({ tooltip: () => ({}) }));
vi.mock("../client/i18n", () => ({ t: (key: string) => key }));
vi.mock("../client/Avatar", () => ({ Avatar: "Avatar", TeamLogo: "TeamLogo" }));
vi.mock("../client/GroupChatAvatar", () => ({ GroupChatAvatar: "GroupChatAvatar" }));
vi.mock("../client/Brand", () => ({ BotTeamBrand: "Brand" }));
vi.mock("../client/Splash", () => ({ Splash: "Splash" }));
vi.mock("../client/typography", () => ({ ui: (size: number) => size }));

const noop = vi.fn();

describe("bot sidebar", () => {
  it("renders the bot list, room section and footer without crashing", async () => {
    const bot = makeBot({ id: "bot-1", name: "Scout", title: "Researcher" });
    const room = {
      id: "room-1",
      name: "Review room",
      groupId: null,
      members: [{ botId: bot.id }],
      threads: [{ id: "thread-1", title: "Main topic", members: [{ botId: bot.id, agentId: null }], createdAt: "2026-12-03T00:00:00.000Z", updatedAt: "2026-12-03T00:00:00.000Z" }],
      createdAt: "2026-12-03T00:00:00.000Z",
      updatedAt: "2026-12-03T00:00:00.000Z",
    };
    let root: ReturnType<typeof create> | undefined;
    await act(async () => {
      root = create(
        <BotSidebar
          colors={{} as never}
          bots={[bot]}
          openTab={null}
          hiddenArchivedCount={0}
          selection={{ botId: bot.id, chatId: null }}
          ui={DEFAULT_BOT_LIST_UI}
          localHost={{ id: "local", label: "Mac" }}
          unread={EMPTY_UNREAD}
          touch={false}
          bottomInset={0}
          onToggle={noop}
          onTogglePinnedSection={noop}
          onShowArchived={noop}
          onSelect={noop}
          onNewBot={noop}
          onBotMenu={noop}
          onChatMenu={noop}
          onDisplayMenu={noop}
          onEditTeam={noop}
          tabs={[]}
          onTab={noop}
          onNewTeam={noop}
          onTeamFile={noop}
          onTeamMap={noop}
          onOpenSettings={noop}
          groupChats={[room]}
          openGroupChatId={room.id}
          openThreadId={null}
          onOpenGroupChat={noop}
          onNewGroupChat={noop}
          onImportAgents={noop}
          onNewGroupThread={noop}
          onGroupChatMenu={noop}
          onGroupThreadMenu={noop}
          onToggleGroupChats={noop}
          onToggleBots={noop}
          onToggleRoom={noop}
          onImportLegacy={noop}
          adminBot={null}
          onOpenAdminChat={noop}
          onOpenAdminSettings={noop}
        />,
      );
    });
    const text = root!.root.findAllByType("Text" as never).map((node) => node.props.children).flat().join(" ");
    expect(text).toContain("Scout");
    expect(text).toContain("Review room");
    const subtitle = root!.root.findAllByType("Text" as never).find((node) => node.props.children === "Researcher");
    expect(subtitle!.props.style.color).toBe("rgba(0,0,0,0.62)");
    expect(root!.root.findAll((node) => node.props.accessibilityLabel === "Skills & Tools").length).toBeGreaterThan(0);
    const botActions = root!.root.findAll((node) => node.props.accessibilityLabel === "Show chats");
    const roomActions = root!.root.findAll((node) => node.props.accessibilityLabel === "Show topics");
    expect(botActions).toHaveLength(1);
    expect(roomActions).toHaveLength(1);
    expect(botActions[0]!.parent!.props.pointerEvents).toBe("auto");
    expect(roomActions[0]!.parent!.props.pointerEvents).toBe("auto");
    const scout = root!.root.findByProps({ testID: "bot-group-bot-1" });
    const openButton = scout.findAllByProps({ accessibilityLabel: "Scout" }).find((node) => node.props.accessibilityRole === "button")!;
    await act(async () => { openButton.props.onFocus(); });
    expect(botActions[0]!.parent!.props.pointerEvents).toBe("auto");
  });
});
