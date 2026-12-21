import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import { useBotsNavigation } from "../client/bots/useBotsNavigation";
import { DEFAULT_BOT_LIST_UI } from "../shared/bot";

const native = vi.hoisted(() => ({ back: null as (() => boolean) | null }));
vi.mock("react-native", () => ({
  Platform: { OS: "android", select: (options: Record<string, unknown>) => options.default },
  BackHandler: { addEventListener: (_name: string, handler: () => boolean) => { native.back = handler; return { remove: () => { native.back = null; } }; } },
}));
vi.mock("@getpaseo/plugin/client", () => ({
  defineTranslations: (definition: object) => ({ ...definition, message: (key: string) => key }),
  useTranslation: () => ({ locale: "en" }),
}));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReactTestRenderer | undefined;
afterEach(async () => { if (root) await act(async () => root!.unmount()); root = undefined; native.back = null; });

it("opens and restores a room route, then returns to the list with host Back", async () => {
  const openScreen = vi.fn();
  let navigation: ReturnType<typeof useBotsNavigation> | undefined;
  const base = { hostId: "local", layout: { compact: true }, flush: async () => {}, latest: { current: { status: "loading" } as never }, allBots: [], groups: [], listUi: DEFAULT_BOT_LIST_UI, openTab: null, updateUi: vi.fn(), openScreen };
  function Harness({ screen, params }: { screen: "bots" | "bot-room"; params: Record<string, string> }) {
    navigation = useBotsNavigation({ ...base, screen, params });
    return null;
  }
  await act(async () => { root = create(<Harness screen="bots" params={{}} />); });
  await act(async () => navigation!.openRoom("room-1", "topic-1", "Room"));
  expect(openScreen).toHaveBeenCalledWith({ screenId: "bot-room", params: { roomId: "room-1", threadId: "topic-1", title: "Room" } });
  await act(async () => root!.update(<Harness screen="bot-room" params={{ roomId: "room-1", threadId: "topic-1", title: "Room" }} />));
  expect(navigation!.openGroupChatId).toBe("room-1");
  expect(navigation!.openThreadId).toBe("topic-1");
  expect(native.back).toBeNull();
  await act(async () => navigation!.openRoom("room-1", "topic-2", "Room"));
  expect(navigation!.openThreadId).toBe("topic-2");
  expect(openScreen).toHaveBeenCalledTimes(2);
  expect(openScreen).toHaveBeenLastCalledWith({ screenId: "bot-room", params: { roomId: "room-1", threadId: "topic-2", title: "Room" } });
  await act(async () => root!.update(<Harness screen="bots" params={{}} />));
  expect(navigation!.openGroupChatId).toBeNull();
});

it("handles Android Back for a room when host routing is unavailable", async () => {
  let navigation: ReturnType<typeof useBotsNavigation> | undefined;
  function Harness() {
    navigation = useBotsNavigation({ hostId: "local", layout: { compact: true }, screen: "bots", params: {}, flush: async () => {}, latest: { current: { status: "loading" } as never }, allBots: [], groups: [], listUi: DEFAULT_BOT_LIST_UI, openTab: null, updateUi: vi.fn() });
    return null;
  }
  await act(async () => { root = create(<Harness />); });
  await act(async () => navigation!.openRoom("room-1", "topic-1", "Room"));
  expect(navigation!.openGroupChatId).toBe("room-1");
  let handled = false;
  await act(async () => { handled = native.back!(); });
  expect(handled).toBe(true);
  expect(navigation!.openGroupChatId).toBeNull();
});

it("handles Android Back for a chat when host routing is unavailable", async () => {
  let navigation: ReturnType<typeof useBotsNavigation> | undefined;
  function Harness() {
    navigation = useBotsNavigation({ hostId: "local", layout: { compact: true }, screen: "bots", params: {}, flush: async () => {}, latest: { current: { status: "loading" } as never }, allBots: [], groups: [], listUi: DEFAULT_BOT_LIST_UI, openTab: null, updateUi: vi.fn() });
    return null;
  }
  await act(async () => { root = create(<Harness />); });
  await act(async () => navigation!.select({ botId: "bot-1", chatId: "chat-1" }));
  expect(navigation!.selection).toEqual({ botId: "bot-1", chatId: "chat-1" });
  let handled = false;
  await act(async () => { handled = native.back!(); });
  expect(handled).toBe(true);
  expect(navigation!.selection).toBeNull();
});

it("routes a room on desktop so Paseo can restore it after a remount", async () => {
  const openScreen = vi.fn();
  let navigation: ReturnType<typeof useBotsNavigation> | undefined;
  const base = { hostId: "local", layout: { compact: false }, flush: async () => {}, latest: { current: { status: "loading" } as never }, allBots: [], groups: [], listUi: DEFAULT_BOT_LIST_UI, openTab: null, updateUi: vi.fn(), openScreen };
  function Harness({ screen, params }: { screen: "bots" | "bot-room"; params: Record<string, string> }) {
    navigation = useBotsNavigation({ ...base, screen, params });
    return null;
  }
  await act(async () => { root = create(<Harness screen="bots" params={{}} />); });
  await act(async () => navigation!.openRoom("room-1", "topic-1", "Room"));
  expect(openScreen).toHaveBeenCalledWith({ screenId: "bot-room", params: { roomId: "room-1", threadId: "topic-1", title: "Room" } });
  await act(async () => root!.update(<Harness screen="bot-room" params={{ roomId: "room-1", threadId: "topic-1", title: "Room" }} />));
  expect(navigation!.openGroupChatId).toBe("room-1");
  expect(navigation!.openThreadId).toBe("topic-1");
});
