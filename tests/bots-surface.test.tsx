import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { BotsSurface } from "../client/BotsSurface";
import { BotSidebar } from "../client/BotSidebar";
import { SettingsView } from "../client/SettingsView";
import { botSettings, DEFAULT_BOT_LIST_UI } from "../shared/bot";

const host = vi.hoisted(() => ({
  ready: false,
  platform: "web",
  window: { width: 390, height: 844 },
  api: {
    agents: {
      list: async () => ({ entries: [], pageInfo: { hasMore: false }, subscription: { release: async () => {} } }),
      subscribe: () => () => {},
    },
    providers: { snapshot: async () => ({ entries: [] }) },
  },
  rpc: async () => ({}),
  toast: { error: vi.fn() },
}));

vi.mock("@getpaseo/plugin/client", () => ({
  usePaseo: () => host.api,
  useHosts: () => [],
  useRpc: () => host.rpc,
  useSubscription: () => ({ status: "live" }),
  useSettings: (definition: typeof botSettings) => host.ready
    ? { status: "ready", values: definition.schema.parse({}), revision: "test", save: async () => true }
    : { status: "loading" },
  defineTranslations: (definition: { resources: unknown }) => ({ ...definition, message: (key: string) => key }),
  useTranslation: () => ({ locale: "en" }),
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  Icon: "Icon", ScrollView: "ScrollView", FlatList: "FlatList", TextInput: "TextInput",
  SettingsRow: "SettingsRow", SettingsCard: "SettingsCard", SettingsAction: "SettingsAction",
  SettingsSection: "SettingsSection", SettingsSelect: "SettingsSelect", SettingsSwitch: "SettingsSwitch", SettingsInput: "SettingsInput",
  Modal: Object.assign(() => null, { Content: "ModalContent" }),
  useToast: () => host.toast,
}));
vi.mock("react-native", async () => {
  const { createElement } = await import("react");
  return {
    View: "View", Text: "Text", Image: "Image", ActivityIndicator: "ActivityIndicator",
    Pressable: ({ children, ...props }: { children: ReactNode | ((state: { pressed: boolean }) => ReactNode) }) => createElement("Pressable", props, typeof children === "function" ? children({ pressed: false }) : children),
    Platform: { get OS() { return host.platform; }, select: (options: Record<string, unknown>) => options[host.platform] ?? options.default },
    Dimensions: { get: () => host.window },
    Keyboard: { addListener: () => ({ remove() {} }) },
    TurboModuleRegistry: { get: () => null }, NativeModules: {},
    AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
    Animated: {
      Value: class { interpolate() { return {}; } },
      View: "AnimatedView",
      loop: () => ({ start() {}, stop() {} }),
      timing: () => ({}), sequence: () => ({}),
    },
    Easing: { linear() {} },
  };
});

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReactTestRenderer | undefined;
let queryClient: QueryClient | undefined;
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  queryClient?.clear();
  host.ready = false;
  host.platform = "web";
  host.window = { width: 390, height: 844 };
});

describe("native Bot Chat screen insets", () => {
  async function mount(platform: "ios" | "android") {
    host.ready = true;
    host.platform = platform;
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let reserved = 0;
    const frame = {
      measureInWindow(callback: (x: number, y: number, width: number, height: number) => void) {
        callback(0, 111, host.window.width, host.window.height - 111 - reserved);
      },
    };
    await act(async () => {
      root = create(
        <QueryClientProvider client={queryClient!}>
          <BotsSurface
            theme={{ colors: { surface0: "#282c34", surface1: "#333333", surface2: "#444444", foreground: "#ffffff", foregroundMuted: "#eeeeee", accent: "#00ff88", border: "#666666" } } as never}
            host={{ id: "local", label: "Test host" }} layout={{ compact: true, platform }} params={{}} openScreen={vi.fn()}
          />
        </QueryClientProvider>,
        { createNodeMock: () => frame },
      );
    });
    return async (width: number, height: number, hostPadding: number) => {
      host.window = { width, height };
      reserved = hostPadding;
      const view = root!.root.findAll((node) => typeof node.props.onLayout === "function")[0]!;
      await act(async () => view.props.onLayout({ nativeEvent: { layout: host.window } }));
      const list = root!.root.findByType(BotSidebar);
      let edge = height - reserved;
      for (let parent = list.parent; parent; parent = parent.parent) {
        const style = parent.props.style;
        if (style?.position === "absolute") edge -= style.bottom ?? 0;
      }
      return { background: edge, footer: edge - list.props.bottomInset };
    };
  }

  it("paints through the host inset and keeps a single safe area after rotation", async () => {
    const layout = await mount("ios");
    expect(await layout(390, 844, 34)).toEqual({ background: 844, footer: 810 });
    expect(await layout(844, 390, 21)).toEqual({ background: 390, footer: 369 });
    // Older hosts give the plugin the full window.
    expect(await layout(844, 390, 0)).toEqual({ background: 390, footer: 369 });
  });

  it("uses current host measurements when startup insets are missing and rejects keyboard-sized gaps", async () => {
    const layout = await mount("android");
    expect(await layout(412, 915, 24)).toEqual({ background: 915, footer: 891 });
    expect(await layout(412, 915, 300)).toEqual({ background: 615, footer: 615 });
  });
});

describe("bot surface settings loading", () => {
  it.each([false, true])("renders after settings load and reload with compact=%s", async (compact) => {
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const screen = () => (
      <QueryClientProvider client={queryClient!}>
        <BotsSurface
          theme={{ colors: { surface0: "#ffffff", surface1: "#eeeeee", surface2: "#dddddd", foreground: "#111111", foregroundMuted: "#666666", accent: "#0000ff", border: "#cccccc" } } as never}
          host={{ id: "local", label: "Test host" } as never}
          layout={{ compact, platform: "web" } as never}
          navigation={{} as never}
          params={{}}
        />
      </QueryClientProvider>
    );
    await act(async () => { root = create(screen()); });
    expect(root!.root.findAllByProps({ accessibilityLabel: "Loading bots" })).toHaveLength(1);

    host.ready = true;
    await act(async () => { root!.update(screen()); });
    expect(root!.root.findAllByProps({ accessibilityLabel: "Loading bots" })).toHaveLength(0);
    expect(root!.root.findAll((node) => node.props.accessibilityLabel === "Skills & Tools").length).toBeGreaterThan(0);

    host.ready = false;
    await act(async () => { root!.update(screen()); });
    expect(root!.root.findAllByProps({ accessibilityLabel: "Loading bots" })).toHaveLength(1);
    host.ready = true;
    await act(async () => { root!.update(screen()); });
    expect(root!.root.findAll((node) => node.props.accessibilityLabel === "Skills & Tools").length).toBeGreaterThan(0);
  });
});

describe("relay limit settings", () => {
  it("saves all three relay limits independently or unlimited", async () => {
    const save = vi.fn(async () => true);
    const screen = (relayMaxDepth?: number, relayMaxReturns?: number, relayMaxVisits?: number) => (
      <SettingsView
        colors={{ surface0: "#ffffff", surface1: "#eeeeee", surface2: "#dddddd", foreground: "#111111", foregroundMuted: "#666666", accent: "#0000ff", border: "#cccccc" } as never}
        ui={DEFAULT_BOT_LIST_UI}
        relayMaxDepth={relayMaxDepth}
        relayMaxReturns={relayMaxReturns}
        relayMaxVisits={relayMaxVisits}
        bottomInset={0}
        onChange={vi.fn()}
        onSaveRelayLimits={save}
        onBack={vi.fn()}
      />
    );
    await act(async () => { root = create(screen()); });
    const section = () => root!.root.findByProps({ title: "Group chats" });
    const depths = () => ({ field: section().findAllByType("SettingsInput" as never)[0]!, action: section().findAllByType("SettingsAction" as never)[0]! });
    const returns = () => ({ field: section().findAllByType("SettingsInput" as never)[1]!, action: section().findAllByType("SettingsAction" as never)[1]! });
    const visits = () => ({ field: section().findAllByType("SettingsInput" as never)[2]!, action: section().findAllByType("SettingsAction" as never)[2]! });
    expect(depths().field.props.initialValue).toBe("6");
    expect(returns().field.props.initialValue).toBe("2");
    expect(visits().field.props.initialValue).toBe("7");
    expect([depths().action.props.disabled, returns().action.props.disabled, visits().action.props.disabled]).toEqual([true, true, true]);

    for (const { field, action } of [depths(), returns(), visits()]) {
      for (const invalid of ["", "-1", "1.5", "1e2", "9007199254740992"]) {
        await act(async () => { field.props.onChangeText(invalid); });
        expect(action.props.disabled).toBe(true);
        await act(async () => { action.props.onPress(); });
      }
    }
    expect(save).not.toHaveBeenCalled();

    for (const limit of [12, 0]) {
      await act(async () => { depths().field.props.onChangeText(String(limit)); });
      expect(depths().action.props.disabled).toBe(false);
      expect(returns().action.props.disabled).toBe(true);
      await act(async () => { depths().action.props.onPress(); });
      expect(save).toHaveBeenLastCalledWith({ relayMaxDepth: limit });
      await act(async () => { root!.update(screen(limit, 2)); });
      expect(depths().field.props.initialValue).toBe(String(limit));
      expect(depths().action.props.disabled).toBe(true);
    }
    expect(depths().action.props.label).toBe("No relay depth limit");

    for (const limit of [5, 0]) {
      await act(async () => { returns().field.props.onChangeText(String(limit)); });
      expect(returns().action.props.disabled).toBe(false);
      expect(depths().action.props.disabled).toBe(true);
      await act(async () => { returns().action.props.onPress(); });
      expect(save).toHaveBeenLastCalledWith({ relayMaxReturns: limit });
      await act(async () => { root!.update(screen(0, limit)); });
      expect(returns().field.props.initialValue).toBe(String(limit));
      expect(returns().action.props.disabled).toBe(true);
    }
    expect(returns().action.props.label).toBe("No relay return limit");
    expect(depths().action.props.label).toBe("No relay depth limit");

    for (const limit of [20, 0]) {
      await act(async () => { visits().field.props.onChangeText(String(limit)); });
      expect(visits().action.props.disabled).toBe(false);
      await act(async () => { visits().action.props.onPress(); });
      expect(save).toHaveBeenLastCalledWith({ relayMaxVisits: limit });
      await act(async () => { root!.update(screen(0, 0, limit)); });
      expect(visits().field.props.initialValue).toBe(String(limit));
    }
    expect(visits().action.props.label).toBe("No per-bot speaking limit");
    expect(returns().action.props.label).toBe("No relay return limit");
    expect(depths().action.props.label).toBe("No relay depth limit");
  });
});
