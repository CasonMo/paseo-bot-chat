import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Composer } from "../client/chat/Composer";
import { MenuProvider } from "../client/ui/Menu";
import { AppI18n } from "../client/i18n";
import { makeBot } from "./helpers";

const state = vi.hoisted(() => ({
  windowHeight: 500,
  measure: vi.fn((_source: unknown, text: string, width: number): number | null => {
    if (!(width > 0)) return null;
    const perLine = Math.max(1, Math.floor(width / 12));
    const lines = text.split("\n").reduce((total, line) => total + Math.max(1, Math.ceil(line.length / perLine)), 0);
    return lines * 20;
  }),
  send: vi.fn(async () => undefined),
}));

vi.mock("react-native", () => ({
  Platform: { OS: "web", select: (options: Record<string, unknown>) => options.web ?? options.default },
  View: "View", Text: "Text", Image: "Image", Pressable: "Pressable", ActivityIndicator: "ActivityIndicator", ScrollView: "ScrollView",
  useWindowDimensions: () => ({ width: 1200, height: state.windowHeight }),
}));
vi.mock("@getpaseo/plugin/client", async () => {
  const React = await import("react");
  return {
    useRpc: () => vi.fn(async () => ({ ok: true })),
    useSubscription: (contract: { name?: string }, _input: unknown, onEvent: (event: { items: unknown[] }) => void) => {
      React.useEffect(() => {
        if (contract?.name === "bots.chat-queue.watch") onEvent({ items: [] });
      }, [contract?.name]);
      return { status: "live" };
    },
    defineTranslations: (definition: object) => ({ ...definition, message: (key: string) => key }),
    useTranslation: () => ({ locale: "en" }),
  };
});
vi.mock("@getpaseo/plugin/client/ui", () => ({
  Icon: "Icon", TextInput: "TextInput", ScrollView: "ScrollView", useToast: () => ({ error: vi.fn(), show: vi.fn() }),
  Modal: Object.assign(({ children }: { children?: React.ReactNode }) => children, { Content: "ModalContent" }),
  SettingsAction: "SettingsAction", SettingsCard: "SettingsCard", SettingsRow: "SettingsRow",
}));
vi.mock("../client/chat/composer/storage", () => ({ useDeviceStorage: () => storage }));
vi.mock("../client/typography", () => ({ ui: (size: number) => size, content: () => 14 }));
vi.mock("../client/web", () => ({
  domNode: () => null,
  focusWithRetries: () => () => {},
  listenForFileDrop: () => () => {},
  listenForImagePaste: () => () => {},
  listenForQueueShortcut: () => () => {},
  surfaceIsVisible: () => true,
  createTextMeasurer: () => ({ measure: state.measure, dispose: vi.fn() }),
  afterMenuDismiss: (action: () => void) => action(),
  canAttachFiles: () => true,
  pickFileHandles: async () => [],
  decodeUtf8: () => "",
  readWebStorage: () => null,
  writeWebStorage: () => {},
  confirmOnWeb: async () => true,
  installWebTooltips: () => () => {},
  webTooltipsShown: () => false,
}));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const bot = makeBot();
const colors = { surface0: "#fff", surface1: "#eee", surface2: "#ddd", border: "#ccc", accent: "#00f", foreground: "#111", foregroundMuted: "#444" } as never;
const host = {
  key: "local", label: "Test", isLocal: true, online: true,
  api: { agents: { ref: () => ({ send: state.send, refresh: async () => ({ agent: { status: "idle" } }) }) } } as never,
};

let storage: object;
let root: ReactTestRenderer | undefined;

beforeEach(() => {
  state.windowHeight = 500;
  state.measure.mockClear();
  state.send.mockClear();
  storage = { readItemSync: () => null, readItem: async () => null, subscribe: () => () => {}, writeItem: async () => {} };
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
});

function element(compact: boolean) {
  return (
    <AppI18n>
      <MenuProvider colors={colors} compact={compact}>
        <Composer colors={colors} layout={{ compact, platform: "web" }} bottomInset={0} bot={bot} host={host as never} agentId="agent" running={false} onStart={vi.fn()} />
      </MenuProvider>
    </AppI18n>
  );
}

async function mount(compact: boolean) {
  await act(async () => {
    root = create(element(compact), { createNodeMock: () => ({ scrollToEnd() {}, scrollTo() {}, focus() {}, blur() {} }) });
    await Promise.resolve();
  });
  const input = () => root!.root.findByType("TextInput" as never);
  const style = () => {
    const value = input().props.style as unknown;
    return (Array.isArray(value) ? Object.assign({}, ...value.filter(Boolean)) : value) as Record<string, unknown>;
  };
  await act(async () => { input().props.onLayout({ nativeEvent: { layout: { width: 300 } } }); });
  return {
    input,
    style,
    update: async (nextCompact: boolean) => {
      await act(async () => { root!.update(element(nextCompact)); });
    },
  };
}

describe("private chat web input height", () => {
  it("grows with text, newlines and narrower width, caps at 160, and falls back when shortened, cleared or sent", async () => {
    const { input, style, update } = await mount(false);
    expect(input().props.scrollEnabled).toBe(false);
    expect(style()).toMatchObject({ height: 46, minHeight: 46, maxHeight: 160 });

    await act(async () => { input().props.onChangeText("x".repeat(120)); });
    expect(style().height).toBe(100);
    expect(input().props.scrollEnabled).toBe(false);

    await act(async () => { input().props.onChangeText(`${"x".repeat(120)}\n${"y".repeat(30)}`); });
    expect(style().height).toBe(140);
    expect(input().props.scrollEnabled).toBe(false);

    await act(async () => { input().props.onLayout({ nativeEvent: { layout: { width: 120 } } }); });
    expect(style().height).toBe(160);
    expect(input().props.scrollEnabled).toBe(true);
    await act(async () => { input().props.onLayout({ nativeEvent: { layout: { width: 300 } } }); });
    expect(style().height).toBe(140);
    expect(input().props.scrollEnabled).toBe(false);

    await act(async () => { input().props.onChangeText("x".repeat(1000)); });
    expect(style().height).toBe(160);
    expect(input().props.scrollEnabled).toBe(true);

    await act(async () => { input().props.onChangeText("x".repeat(120)); });
    expect(style().height).toBe(100);
    expect(input().props.scrollEnabled).toBe(false);
    state.windowHeight = 1200;
    await update(false);
    expect(style()).toMatchObject({ height: 100, maxHeight: 160 });

    await act(async () => { input().props.onChangeText(""); });
    expect(style()).toMatchObject({ height: 46, maxHeight: 160 });
    expect(input().props.scrollEnabled).toBe(false);

    await act(async () => { input().props.onChangeText("y".repeat(120)); });
    expect(style().height).toBe(100);
    const preventDefault = vi.fn();
    await act(async () => {
      input().props.onKeyPress({ nativeEvent: { key: "Enter" }, preventDefault });
      for (let index = 0; index < 5; index++) await Promise.resolve();
    });
    expect(preventDefault).toHaveBeenCalled();
    expect(state.send).toHaveBeenCalledTimes(1);
    expect(input().props.value).toBe("");
    expect(style().height).toBe(46);
    expect(input().props.scrollEnabled).toBe(false);
  });

  it("keeps compact web composers on the 46/160 web policy", async () => {
    const { input, style, update } = await mount(true);
    expect(style()).toMatchObject({ height: 46, minHeight: 46, maxHeight: 160 });
    await act(async () => { input().props.onChangeText("x".repeat(100)); });
    expect(style().height).toBe(80);
    await act(async () => { input().props.onChangeText("x".repeat(1000)); });
    expect(style().height).toBe(160);
    expect(input().props.scrollEnabled).toBe(true);
    state.windowHeight = 300;
    await update(true);
    expect(style()).toMatchObject({ height: 160, maxHeight: 160 });
  });
});
