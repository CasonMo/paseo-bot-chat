import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("react-native", () => {
  const ReactModule = require("react");
  const make = (name: string) => (props: { children?: React.ReactNode }) => ReactModule.createElement(name, props, props?.children);
  return { View: make("View"), Text: make("Text"), Pressable: make("Pressable"), Platform: { OS: "web", select: (options: Record<string, unknown>) => options.web ?? options.default }, Dimensions: { get: () => ({ width: 800, height: 600 }) }, Keyboard: { addListener: () => ({ remove() {} }) }, AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) } };
});
vi.mock("@getpaseo/plugin/client", () => ({
  usePaseo: () => null, getPaseoClient: () => null, useHosts: () => [], useRpc: () => async () => ({}),
  useSubscription: () => ({ status: "live" }), useComposers: () => [], useAgent: () => null,
  useSettings: () => ({ status: "loading" }), defineTranslations: (d: object) => ({ ...d, message: (k: string) => k }),
  useTranslation: () => ({ locale: "en", t: (k: string) => k }), openExternalUrl: () => {},
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({ Icon: "Icon", Modal: Object.assign(() => null, { Content: "ModalContent" }), useToast: () => ({ error: () => {} }), TextInput: "TextInput", ScrollView: "ScrollView", FlatList: "FlatList", SettingsAction: "SettingsAction", SettingsCard: "SettingsCard", SettingsSection: "SettingsSection", SettingsInput: "SettingsInput", SettingsRow: "SettingsRow", SettingsSelect: "SettingsSelect", SettingsSwitch: "SettingsSwitch", SidebarRow: "SidebarRow" }));
vi.mock("../client/BotsSurface", () => ({ BotsSurface: "BotsSurface" }));
vi.mock("../client/RoutinesScreen", () => ({ RoutinesScreen: "RoutinesScreen" }));
vi.mock("../client/PaseoSidebar", () => ({ BOT_TEAM_SIDEBAR_ICON: "bot", PaseoBotTeamSidebar: "PaseoBotTeamSidebar" }));
vi.mock("../client/library/parts", () => ({ BackBar: "BackBar" }));
vi.mock("../client/chat/stream/ConnectCard", () => ({ NativeConnectCard: "NativeConnectCard" }));
vi.mock("../client/chat/stream/ProposalCard", () => ({ ProposalCard: "ProposalCard" }));
vi.mock("../client/chat/stream/RoutineRunCard", () => ({ RoutineRunCard: "RoutineRunCard" }));
vi.mock("../client/chat/stream/InteractionCard", () => ({ InteractionCard: "InteractionCard" }));
vi.mock("../client/chat/stream/InteractionRecovery", () => ({ InteractionRecovery: "InteractionRecovery" }));
vi.mock("../client/chat/stream/HandoffCard", () => ({ HandoffCard: "HandoffCard" }));
vi.mock("../client/chat/stream/TaskRunCard", () => ({ TaskRunCard: "TaskRunCard" }));
vi.mock("../client/ui/Tooltip", () => ({ installTooltips: () => () => {} }));
vi.mock("../client/typography", () => ({ useTypeScale: () => 0 }));
vi.mock("../client/i18n", () => ({ AppI18n: ({ children }: { children: React.ReactNode }) => children, screenTitle: (key: string) => key, t: (key: string) => key }));
vi.mock("../client/intent", () => ({ requestIntent: () => {} }));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReactTestRenderer | undefined;
afterEach(async () => { if (root) await act(async () => root!.unmount()); root = undefined; });

it("opens a task run card in its room and topic instead of the bot chat", async () => {
  const { default: contribute } = await import("../index.client");
  const { TASK_RUN_CARD } = await import("../shared/group-tasks");
  const renderers: { kind?: string; version?: number; Component?: React.ComponentType<never> }[] = [];
  const openScreen = vi.fn();
  const fakeClient = {
    rpc: async () => ({}),
    addScreen: () => {}, addSidebarHeaderItem: () => {}, addCommandCenterItem: () => {}, addSlashCommand: () => {},
    addTimelineTransformer: () => {}, addTimelineRenderer: (renderer: { kind?: string; version?: number; Component?: React.ComponentType<never> }) => { renderers.push(renderer); },
    openScreen,
  };
  contribute(fakeClient as never);
  const renderer = renderers.find((entry) => entry.kind === TASK_RUN_CARD.kind && entry.version === TASK_RUN_CARD.version);
  expect(renderer).toBeTruthy();
  const card = { taskId: "task-1", title: "Prepare", roomId: "room-1", threadId: "task-thread", botId: "bot-1", agentId: "task-agent", state: "finished", taskStatus: "doing", result: "done", error: null, note: null };
  await act(async () => {
    root = create(React.createElement(renderer!.Component!, { item: { data: card }, theme: { colors: {} }, layout: { compact: false } } as never));
  });
  const cardNode = root!.root.findByType("TaskRunCard" as never);
  await act(async () => { cardNode.props.onOpen(); });
  expect(openScreen).toHaveBeenCalledWith({ screenId: "bot-room", params: expect.objectContaining({ roomId: "room-1", threadId: "task-thread" }) });
});
